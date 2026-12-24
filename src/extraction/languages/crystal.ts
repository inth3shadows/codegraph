import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getChildByField, namedChildrenOf } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';
import type { Node } from '../../types';
import { CRYSTAL_CALL_MARK, CRYSTAL_LOCAL_RECEIVER_MARK, CRYSTAL_PARAM_RECEIVER_MARK } from '../import-type-record';
import { CRYSTAL_TAKES_UNKNOWN, crystalMadeRecord, crystalShapeRecord, crystalTakesRecord, type CrystalCallShape, type CrystalParameter, type CrystalTakes } from '../crystal-call-record';
import {
  addToCrystalRecord, CRYSTAL_PATH, crystalInitializedPart, crystalMixinPart, crystalTypeHead, crystalUnreadInitializePart,
} from '../crystal-type-record';

/**
 * Accessor-generating macros. These are how a Crystal type declares almost all
 * of its public attributes (`getter name : String`), so without them a class
 * looks like it has no members at all. `?`/`!` suffixed variants exist for
 * every form (`getter?` generates a `name?` predicate), and the `class_*`
 * family generates class-level accessors.
 */
const ACCESSOR_MACROS = new Set([
  'getter', 'getter?', 'getter!',
  'setter', 'setter?', 'setter!',
  'property', 'property?', 'property!',
  'class_getter', 'class_getter?', 'class_getter!',
  'class_setter', 'class_setter?', 'class_setter!',
  'class_property', 'class_property?', 'class_property!',
]);

/** Keywords and pseudo-variables that must never be mistaken for a bare call. */
const BARE_CALL_SKIP = new Set([
  'true', 'false', 'nil', 'self', 'super', 'previous_def', 'yield',
  '__FILE__', '__LINE__', '__DIR__', '__END_LINE__',
]);

/** Declaration forms that open a new scope — the walk up in `insideBlock` stops here. */
const SCOPE_BOUNDARIES = new Set([
  'method_def', 'abstract_method_def', 'macro_def', 'fun_def',
  'class_def', 'struct_def', 'c_struct_def', 'module_def', 'enum_def', 'lib_def',
]);

/**
 * True when the node sits inside a `do ... end` / `{ }` block that is itself at
 * file scope. Crystal puts a great deal of real code there — Kemal's
 * `get "/" do … end` routes, every `describe`/`it` spec — and its locals are
 * NOT file-level declarations: recording them would bury the file's actual
 * symbols under hundreds of one-shot names (57% of Kemal's nodes before this).
 * Asked of an assignment (see syntaxFacts).
 */
function insideBlock(node: SyntaxNode): boolean {
  return syntaxFacts(node.tree).inBlock.has(node.startIndex);
}

/**
 * Assignment forms: their `lhs` field(s) introduce a local (`x = 1`, `x ||= 1`,
 * `a, b = …`) and their `rhs` is a value. A `const_assign` lhs is a constant,
 * never a local, so it only contributes the value position.
 */
const ASSIGN_TYPES = new Set(['assign', 'op_assign', 'const_assign']);

/**
 * Type bodies. Walking out of a def or block and into one of these ends the
 * search for a local: an accessor default (`getter base = 1`) parses as an
 * assignment in the class body, but it declares a method, not a local.
 */
const TYPE_SCOPES = new Set([
  'class_def', 'struct_def', 'c_struct_def', 'module_def', 'enum_def', 'lib_def',
]);

/** True when a def or block declares `name` among its parameters (plain, splat, block). */
function declaresParam(scope: SyntaxNode, name: string): boolean {
  const params = getChildByField(scope, 'params');
  if (!params) return false;
  for (const param of params.namedChildren) {
    if (param && getChildByField(param, 'name')?.text === name) return true;
  }
  return false;
}

/**
 * The identifiers `node` itself binds as locals of the scope it is written
 * in: an assignment's targets, a splat one among them (`a, *rest = xs`; an
 * assignment the parser could not finish leaves its targets on an ERROR), the
 * variable of `x : T`, of `out x` and of an `asm` output, and the one a
 * `rescue` names. A block's or a proc's parameters are its own scope's, and
 * are read from its `params` (declaresParam). Every walk that asks what is
 * local goes through here, so that no two disagree.
 */
function boundBy(node: SyntaxNode): SyntaxNode[] {
  switch (node.type) {
    case 'assign':
    case 'op_assign':
    case 'ERROR':
      return identifiersIn(node.childrenForFieldName('lhs'));
    case 'type_declaration':
      return identifiersIn([getChildByField(node, 'var')]);
    case 'rescue':
      return identifiersIn([getChildByField(node, 'variable')]);
    case 'out':
      return identifiersIn(node.namedChildren);
    case 'asm':
      return identifiersIn(node.childrenForFieldName('outputs')
        .flatMap((outputs: SyntaxNode | null) => outputs?.namedChildren ?? [])
        .map((operand: SyntaxNode | null) => operand && getChildByField(operand, 'expression')));
    default:
      return [];
  }
}

/** The identifiers among binding targets, a splat's (`*rest`) included; an attribute, an element or an instance variable is none. */
function identifiersIn(targets: (SyntaxNode | null)[]): SyntaxNode[] {
  return targets.map((t) => (t?.type === 'splat' ? t.namedChildren[0] : t))
    .filter((t): t is SyntaxNode => t?.type === 'identifier');
}

/**
 * Per-tree cache of each scope's locals: container node id → name → offset of
 * the first assignment. Built once per scope so a spec file with thousands of
 * bare identifiers is walked once, not once per identifier.
 */
const localsCache = new WeakMap<object, Map<number, Map<string, number>>>();

/**
 * Locals bound directly in `container` (boundBy), not descending into nested blocks or
 * defs/types: each of those is its own scope, and a block's locals are not
 * visible after it or in a sibling block.
 */
function localsOf(container: SyntaxNode): Map<string, number> {
  let byContainer = localsCache.get(container.tree);
  if (!byContainer) {
    byContainer = new Map();
    localsCache.set(container.tree, byContainer);
  }
  const cached = byContainer.get(container.id);
  if (cached) return cached;

  const locals = new Map<string, number>();
  const stack: SyntaxNode[] = [container];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const bound of boundBy(current)) {
      const seen = locals.get(bound.text);
      if (seen === undefined || bound.startIndex < seen) locals.set(bound.text, bound.startIndex);
    }
    for (const child of current.namedChildren) {
      if (child && child.type !== 'block' && !SCOPE_BOUNDARIES.has(child.type)) stack.push(child);
    }
  }
  byContainer.set(container.id, locals);
  return locals;
}

/** Node types whose direct children are statements (see extractBareCall). */
const BLOCK_PARENTS = new Set([
  'expressions', 'then', 'else', 'begin', 'rescue', 'ensure', 'when', 'in',
]);

/**
 * What the extractor asks of a node's ancestors, read for the whole tree in
 * one walk down it. `node.parent` walks down from the root on every read,
 * past every sibling before the node's ancestor at each level: asked for each
 * identifier, an assignment and a declaration, a module-wrapped file of n
 * types read the module's body n times over.
 *
 * - `bareCalls`: each identifier that is a parenthesis-less, receiver-less
 *   call, by its offset (see bareCallName).
 * - `inBlock`: each assignment inside a block (see insideBlock).
 * - `visibility`: the `private`/`protected` of each declaration a
 *   `visibility_modifier` wraps, by its offset and type.
 * - `enumMembers`: each `const_assign` written directly in an enum's body.
 * - `receivers`: each identifier that is a call's receiver and names a local
 *   or a parameter, with what its call records (see receiverRecord).
 * - `yields`: each def with a `yield` in its body, by its offset: false when
 *   only text a macro would paste there has one, which may be a comment's.
 * - `initializer`: from and to where the value lies that an accessor being
 *   extracted starts with, null outside one (see walkInitializer).
 */
interface SyntaxFacts {
  bareCalls: Map<number, string>;
  inBlock: Set<number>;
  visibility: Map<number, { type: string; visibility: 'private' | 'protected' }>;
  enumMembers: Set<number>;
  receivers: Map<number, string[]>;
  yields: Map<number, boolean>;
  initializer: [from: number, to: number] | null;
}

const syntaxFactsCache = new WeakMap<object, SyntaxFacts>();

/** The ancestor types a walk keeps the node of (isLocalName and the value checks read them). */
const KEPT_ANCESTORS = new Set([
  ...SCOPE_BOUNDARIES, 'block', 'proc', 'rescue', 'type_declaration', 'visibility_modifier',
]);

function syntaxFacts(tree: SyntaxNode['tree']): SyntaxFacts {
  const cached = syntaxFactsCache.get(tree);
  if (cached) return cached;
  const facts: SyntaxFacts = {
    bareCalls: new Map(), inBlock: new Set(), visibility: new Map(), enumMembers: new Set(), receivers: new Map(), yields: new Map(), initializer: null,
  };
  syntaxFactsCache.set(tree, facts);

  // The ancestors of the cursor's node, outermost first: their types, and the
  // node itself for the kinds KEPT_ANCESTORS names (null for the rest).
  const types: string[] = [];
  const kept: (SyntaxNode | null)[] = [];
  const cursor = tree.walk();
  try {
    for (;;) {
      const type = cursor.nodeType;
      if (cursor.nodeIsNamed && types.length > 0) record(facts, cursor, type, types, kept);
      const keep = types.length === 0 || KEPT_ANCESTORS.has(type) ? cursor.currentNode : null;
      if (cursor.gotoFirstChild()) {
        types.push(type);
        kept.push(keep);
        continue;
      }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return facts;
        types.pop();
        kept.pop();
      }
    }
  } finally {
    cursor.delete();
  }
}

/** What syntaxFacts keeps of the named node the cursor is on, its ancestors given. */
function record(
  facts: SyntaxFacts,
  cursor: ReturnType<SyntaxNode['walk']>,
  type: string,
  types: string[],
  kept: (SyntaxNode | null)[],
): void {
  const start = cursor.startIndex;
  const parentType = types[types.length - 1]!;
  const parent = kept[kept.length - 1];
  if (parentType === 'visibility_modifier' && parent && cursor.currentFieldName !== 'visibility') {
    const text = getChildByField(parent, 'visibility')?.text;
    if (text === 'private' || text === 'protected') facts.visibility.set(start, { type, visibility: text });
  }
  if (ASSIGN_TYPES.has(type)) {
    for (let i = types.length - 1; i >= 0; i--) {
      if (types[i] === 'block') {
        facts.inBlock.add(start);
        break;
      }
      if (SCOPE_BOUNDARIES.has(types[i]!)) break;
    }
    if (type === 'const_assign' && types[types.length - 2] === 'enum_def') facts.enumMembers.add(start);
    return;
  }
  if (type === 'yield' || (type === 'macro_content' && /\byield\b/.test(cursor.nodeText))) {
    for (let i = types.length - 1; i >= 0; i--) {
      if (!SCOPE_BOUNDARIES.has(types[i]!)) continue;
      const def = kept[i]!.startIndex;
      facts.yields.set(def, type === 'yield' || facts.yields.get(def) === true);
      break;
    }
    return;
  }
  if (type !== 'identifier') return;

  // `x.m`: a receiver is never a bare call, and the resolver types it only
  // when it is no local (see receiverRecord).
  if (parentType === 'call' && cursor.currentFieldName === 'receiver') {
    const recorded = receiverRecord(cursor.currentNode.text, types, kept);
    if (recorded) facts.receivers.set(start, recorded);
    return;
  }

  // A call is a statement, or a value: an assignment's right-hand side, a
  // typed declaration's initializer (`property cache : Int32 = build_cache`),
  // what a `return` hands back.
  let position = BLOCK_PARENTS.has(parentType);
  if (!position) {
    if (ASSIGN_TYPES.has(parentType)) position = cursor.currentFieldName === 'rhs';
    else if (parentType === 'type_declaration') position = !!parent && getChildByField(parent, 'value')?.startIndex === start;
    else position = parentType === 'argument_list' && types[types.length - 2] === 'return';
  }
  if (!position) return;
  // The `ex` of `rescue ex` is a declaration, not a statement.
  if (parentType === 'rescue' && parent && getChildByField(parent, 'variable')?.startIndex === start) return;

  const node = cursor.currentNode;
  const name = node.text;
  if (BARE_CALL_SKIP.has(name)) return;
  // A leading uppercase means a constant/type reference, not a call.
  const first = name.charCodeAt(0);
  if (first >= 65 && first <= 90) return;
  if (isLocalName(node, name, types, kept)) return;
  facts.bareCalls.set(start, name);
}

/**
 * True when the bare identifier names a local rather than a method: a parameter
 * of an enclosing def or block, or a variable assigned earlier in an enclosing
 * scope. Crystal code routinely ends a method on a bare local (`result`), which
 * the grammar parses exactly like a parenthesis-less call. Scopes are checked
 * from the innermost block outwards to the def (or the file), which is what a
 * block sees: its own locals and every enclosing one, never a sibling's.
 * `types` and `kept` are the node's ancestors (see syntaxFacts).
 */
function isLocalName(node: SyntaxNode, name: string, types: string[], kept: (SyntaxNode | null)[]): boolean {
  const assignedBefore = (scope: SyntaxNode): boolean => {
    const assignedAt = localsOf(scope).get(name);
    return assignedAt !== undefined && assignedAt < node.startIndex;
  };
  for (let i = types.length - 1; i >= 0; i--) {
    const type = types[i]!;
    const p = kept[i];
    if (TYPE_SCOPES.has(type)) return false;
    if (!p) continue;
    // `rescue ex : Exception` binds `ex` for the rescue body.
    if (type === 'rescue' && getChildByField(p, 'variable')?.text === name) return true;
    // A proc literal `->(v) { v }` carries its parameters like a block does.
    const isScope = type === 'block' || type === 'proc' || SCOPE_BOUNDARIES.has(type);
    if (isScope && (declaresParam(p, name) || assignedBefore(p))) return true;
    if (SCOPE_BOUNDARIES.has(type)) return false;
  }
  // No enclosing def: the file itself is the outermost scope.
  return !!kept[0] && assignedBefore(kept[0]);
}

/** What a call on a local records: its receiver has no type the resolver may read. */
const LOCAL_RECEIVER = [CRYSTAL_LOCAL_RECEIVER_MARK];

/**
 * What a call records of its receiver `name`, read from the tree where it is
 * written: LOCAL_RECEIVER for a local, the type's path for a parameter of the
 * enclosing def declared with one, nothing for a name neither binds, which is
 * a method of self.
 *
 * A local is a parameter of an enclosing block or proc, or a name one binds,
 * or one the enclosing def (or, outside any def, the file) binds anywhere,
 * its blocks included, which reassigns a parameter as well. So a block's
 * scope, a binding on the call's own line and text in a string all count as
 * Crystal counts them; a name bound anywhere in the def is a local all
 * through it, which gives up a call before the assignment rather than type a
 * value the code replaced. A parameter with no type, or one that is no plain
 * path, is a local too, and so is every name in a def whose header the parser
 * could not read: any of them may be its parameter. `types` and `kept` are
 * the receiver's ancestors (see syntaxFacts).
 */
function receiverRecord(name: string, types: string[], kept: (SyntaxNode | null)[]): string[] | undefined {
  for (let i = types.length - 1; i >= 0; i--) {
    const type = types[i]!;
    const p = kept[i];
    if (TYPE_SCOPES.has(type)) return undefined;
    if (!p) continue;
    if (type === 'rescue' && getChildByField(p, 'variable')?.text === name) return LOCAL_RECEIVER;
    if (type === 'block' || type === 'proc') {
      if (declaresParam(p, name) || localsOf(p).has(name)) return LOCAL_RECEIVER;
      continue;
    }
    if (SCOPE_BOUNDARIES.has(type)) {
      if (assignedAnywhere(p).has(name)) return LOCAL_RECEIVER;
      const params = paramsOf(p);
      if (!params) return LOCAL_RECEIVER;
      const param = params.get(name);
      if (!param) return undefined;
      if (param.type) return [CRYSTAL_PARAM_RECEIVER_MARK, param.type];
      // `def m(@x)` binds `x` to what the instance variable is given: with no
      // type of its own, it has the variable's, which the getter `x` has too.
      return param.ivar && !param.typed ? undefined : LOCAL_RECEIVER;
    }
  }
  return kept[0] && assignedAnywhere(kept[0]).has(name) ? LOCAL_RECEIVER : undefined;
}

/** A def's parameter: whether it sets an instance variable (`@x`), whether a type is written, and that type's path when it is a plain one. */
interface DefParam {
  ivar: boolean;
  typed: boolean;
  type: string | null;
}

/** Per-tree cache of paramsOf, by def node id. */
const paramsCache = new WeakMap<object, Map<number, Map<string, DefParam> | null>>();

/**
 * A def's parameters by the name its body calls them, `@x` by `x`; null when
 * the parser could not read the header, whose parameters are then unknown.
 */
function paramsOf(def: SyntaxNode): Map<string, DefParam> | null {
  let byDef = paramsCache.get(def.tree);
  if (!byDef) paramsCache.set(def.tree, (byDef = new Map()));
  const cached = byDef.get(def.id);
  if (cached !== undefined) return cached;
  let params: Map<string, DefParam> | null = null;
  if (isHeaderRead(def)) {
    params = new Map();
    // `forall T`: a type of the call's, which names no class.
    const free = new Set((getChildByField(def, 'forall')?.namedChildren ?? []).map((n: SyntaxNode | null) => n?.text));
    for (const param of getChildByField(def, 'params')?.namedChildren ?? []) {
      const name = param && getChildByField(param, 'name');
      if (!name || (name.type !== 'identifier' && name.type !== 'instance_var')) continue;
      const written = param.childrenForFieldName('type').find((n) => n?.isNamed) ?? null;
      const type = param.type === 'param' || param.type === 'fun_param' ? plainTypePath(written) : null;
      params.set(name.text.replace(/^@/, ''), {
        ivar: name.type === 'instance_var',
        typed: written !== null,
        type: type !== null && !free.has(type.split('::')[0]!) ? type : null,
      });
    }
  }
  byDef.set(def.id, params);
  return params;
}

/** The path a constant writes, `A::Store`, or the generic one's of `Box(Int32)`; null for anything else. */
function constantPath(node: SyntaxNode | null): string | null {
  if (node?.type === 'generic_instance_type') return constantPath(node.namedChildren[0] ?? null);
  return node?.type === 'constant' && CRYSTAL_PATH.test(node.text) ? node.text : null;
}

/** The path a type names when it is one class's, its arguments and a `?` aside: null for a union, a metaclass, a proc, a pointer. */
function plainTypePath(node: SyntaxNode | null): string | null {
  return node?.type === 'nilable_type' ? plainTypePath(node.namedChildren[0] ?? null) : constantPath(node);
}

/** Whether the parser could read all of a def's header. */
function isHeaderRead(def: SyntaxNode): boolean {
  return headerNodes(def).every((n) => n.type !== 'ERROR' && !n.isMissing && !n.hasError);
}

/** The fields of a def that are no part of its header. */
const DEF_BODY_FIELDS = new Set(['body', 'rescue', 'else', 'ensure']);

/** The parts of a def's header, tokens and comments included, in order: all that comes before its body and its `end`. */
function headerNodes(def: SyntaxNode): SyntaxNode[] {
  const nodes: SyntaxNode[] = [];
  const cursor = def.walk();
  try {
    if (!cursor.gotoFirstChild()) return nodes;
    do {
      if (DEF_BODY_FIELDS.has(cursor.currentFieldName ?? '') || (cursor.nodeType === 'end' && !cursor.nodeIsNamed)) break;
      nodes.push(cursor.currentNode);
    } while (cursor.gotoNextSibling());
  } finally {
    cursor.delete();
  }
  return nodes;
}

/** Per-tree cache of assignedAnywhere, by scope node id. */
const assignedCache = new WeakMap<object, Map<number, Set<string>>>();

/**
 * Every local name `scope` (a def, or the file) binds (boundBy) or gives a
 * block as a parameter, in its own code and its blocks', not in the defs and
 * types inside it. Walked once per scope.
 */
function assignedAnywhere(scope: SyntaxNode): Set<string> {
  let byScope = assignedCache.get(scope.tree);
  if (!byScope) assignedCache.set(scope.tree, (byScope = new Map()));
  const cached = byScope.get(scope.id);
  if (cached) return cached;
  const names = new Set<string>();
  const stack: SyntaxNode[] = [scope];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const bound of boundBy(current)) names.add(bound.text);
    if (current.type === 'block' || current.type === 'proc') {
      const params = getChildByField(current, 'params');
      for (const param of params?.namedChildren ?? []) {
        const n = param && getChildByField(param, 'name');
        if (n) names.add(n.text);
      }
    }
    for (const child of current.namedChildren) {
      if (child && !SCOPE_BOUNDARIES.has(child.type)) stack.push(child);
    }
  }
  byScope.set(scope.id, names);
  return names;
}

/**
 * What a call records for the resolver, as its reference's `candidates`: what
 * its receiver is, when a local or a parameter (see receiverRecord), and what
 * it passes (extraction/crystal-call-record.ts). `node` is the call, or the
 * identifier a call without arguments or a receiver is.
 */
export function crystalCallRecord(node: SyntaxNode): string[] {
  const receiver = node.type === 'identifier' ? null : getChildByField(node, 'receiver');
  const facts = syntaxFacts(node.tree);
  const recorded = receiver?.type === 'identifier' ? facts.receivers.get(receiver.startIndex) : undefined;
  if (recorded === LOCAL_RECEIVER) return recorded;
  const shape: CrystalCallShape = {
    ...(node.type === 'identifier' ? NO_ARGUMENTS : argumentsOf(node)),
    onSelf: receiver?.type === 'self',
    onProgram: node.type === 'call' && node.firstChild?.type === '::',
    initializer: facts.initializer !== null && node.startIndex >= facts.initializer[0] && node.endIndex <= facts.initializer[1],
  };
  return [...(recorded ?? [CRYSTAL_CALL_MARK]), ...crystalShapeRecord(shape)];
}

type Arguments = Omit<CrystalCallShape, 'onSelf' | 'onProgram' | 'initializer'>;
const NO_ARGUMENTS: Arguments = { positional: 0, names: [], splats: 0, doubleSplats: 0, block: false };

/** What the call `node` passes, read from its argument list and block. */
function argumentsOf(node: SyntaxNode): Arguments {
  const list = getChildByField(node, 'arguments');
  const passed = { ...NO_ARGUMENTS, names: [] as string[], block: getChildByField(node, 'block') !== null };
  let positional = 0;
  for (const arg of list ? namedChildrenOf(list) : []) {
    switch (arg.type) {
      case 'comment':
      // The text of a `<<-HEREDOC` argument, which is the argument already counted.
      case 'heredoc_body':
        break;
      case 'block_argument':
        passed.block = true;
        break;
      case 'named_expr': {
        const name = getChildByField(arg, 'name');
        // `"two words": 1` is named by what the string holds.
        passed.names.push((name?.type === 'string' ? name.namedChildren[0]?.text : name?.text) ?? '');
        break;
      }
      case 'splat':
        passed.splats++;
        break;
      case 'double_splat':
        passed.doubleSplats++;
        break;
      default:
        positional++;
    }
  }
  return { ...passed, positional: list?.hasError ? null : positional };
}

/** The node types that declare something a call fits or not, by what they declare. */
const TAKES_FORMS: Record<string, CrystalTakes['form']> = {
  method_def: 'def', abstract_method_def: 'abstract', macro_def: 'macro', fun_def: 'fun',
};

/**
 * What the def, macro or fun `node` takes (extraction/crystal-call-record.ts),
 * for the `typeParameters` of its graph node; undefined for any other node.
 */
export function crystalDefRecord(node: SyntaxNode): string[] | undefined {
  const form = TAKES_FORMS[node.type];
  return form && crystalTakesRecord(takesOf(node, form), form === 'def' ? resultOf(node) : null);
}

/**
 * The constant path a def returns when its body is that and nothing else. A
 * `rescue` or `else` returns something else as well; an `ensure` doesn't. The
 * type a def declares is not its result's, as Crystal only checks it, but for
 * `Nil`, which discards the body's value: only `self`, or one path of another
 * name, `Box(Int32)` too, is sure not to be that. With `forall K`, a `K` in the body is no constant.
 */
function resultOf(def: SyntaxNode): string | null {
  const body = getChildByField(def, 'body');
  if (!body || getChildByField(def, 'rescue') || getChildByField(def, 'else') || getChildByField(def, 'forall')) return null;
  if (def.childrenForFieldName('type').some((n) => n?.isNamed && !/^(?:self|(?:::)?(?!(?:Nil|Void|NoReturn|Union)\b(?!::))[A-Z]\w*(?:::[A-Z]\w*)*(?:\([^|?]*\))?)$/.test(n.text))) return null;
  let only: SyntaxNode | null = null;
  for (const child of namedChildrenOf(body)) {
    if (child.type === 'comment') continue;
    if (only || child.type !== 'constant') return null;
    only = child;
  }
  return constantPath(only);
}

/** The path of the class a constant's value makes, `A::Store` of `A::Store.new(1)`, '' for a bare `new`; null for any other value, the program's `::new` too, and a block's `break`, which is what the call then gives. */
function madePath(value: SyntaxNode | null): string | null {
  if (value?.type === 'identifier') return value.text === 'new' ? '' : null;
  if (value?.type !== 'call' || getChildByField(value, 'method')?.text !== 'new' || /\bbreak\b/.test(getChildByField(value, 'block')?.text ?? '')) return null;
  const receiver = getChildByField(value, 'receiver');
  return receiver ? constantPath(receiver) : value.firstChild?.type === '::' ? null : '';
}

function takesOf(node: SyntaxNode, form: CrystalTakes['form']): CrystalTakes {
  // A lib's `fun` takes C's arguments, whose count and types are C's to judge.
  if (form === 'fun' || !isHeaderRead(node)) return { ...CRYSTAL_TAKES_UNKNOWN, form };
  const yields = syntaxFacts(node.tree).yields.get(node.startIndex);
  const takes: CrystalTakes = {
    known: true, form, positional: [], splat: null, named: [], doubleSplat: null,
    block: yields === undefined ? false : yields ? true : null,
  };
  // `x : T` with `forall T` takes anything; what a T of the type's, or two
  // parameters of one T, take depends on more than the call.
  const free = new Set((getChildByField(node, 'forall')?.namedChildren ?? []).map((n: SyntaxNode | null) => n?.text));
  const types = (getChildByField(node, 'params')?.namedChildren ?? []).map((p: SyntaxNode | null) => p && restrictionOf(p));
  (getChildByField(node, 'params')?.namedChildren ?? []).forEach((param: SyntaxNode | null, i: number) => {
    if (!param) return;
    if (param.type === 'block_param') {
      takes.block = true;
      return;
    }
    const type = types[i] ?? '';
    const name = getChildByField(param, 'extern_name') ?? getChildByField(param, 'name');
    const p: CrystalParameter = {
      name: name?.text.replace(/^@@?/, '') ?? '',
      optional: param.childrenForFieldName('default').length > 0,
      type: type === '_' || (free.has(type) && types.filter((t) => t === type).length === 1) ? '' : type,
    };
    if (param.type === 'splat_param') takes.splat = p;
    else if (param.type === 'double_splat_param') takes.doubleSplat = p;
    else if (param.type === 'param') (takes.splat ? takes.named : takes.positional).push(p);
  });
  return takes;
}

/** A parameter's restriction as written, on one line; '' for none. */
function restrictionOf(param: SyntaxNode): string {
  return param.childrenForFieldName('type').find((n) => n?.isNamed)?.text.replace(/\s+/g, ' ') ?? '';
}

/**
 * Per-extraction index of nodes by id, keyed by the context's node list.
 * The list only grows during a file's extraction, so the index catches up on
 * the nodes appended since the last lookup: every assignment and every call —
 * including each infix operator, which this grammar parses as a call — asks
 * for its enclosing kind, and a linear scan per ask made a large file quadratic.
 */
const nodeIndex = new WeakMap<object, { byId: Map<string, Node>; scanned: number }>();

/** The innermost enclosing scope node: the file's at file scope. */
function enclosingNode(ctx: ExtractorContext): Node | undefined {
  const parentId = ctx.nodeStack[ctx.nodeStack.length - 1];
  if (!parentId) return undefined;
  let index = nodeIndex.get(ctx.nodes);
  if (!index) {
    index = { byId: new Map(), scanned: 0 };
    nodeIndex.set(ctx.nodes, index);
  }
  for (; index.scanned < ctx.nodes.length; index.scanned++) {
    const node = ctx.nodes[index.scanned]!;
    // First wins, as the `find` this replaces did.
    if (!index.byId.has(node.id)) index.byId.set(node.id, node);
  }
  return index.byId.get(parentId);
}

/** True when no declaration encloses the node — it sits directly in the file. */
function atFileScope(ctx: ExtractorContext): boolean {
  const kind = enclosingNode(ctx)?.kind;
  return kind === undefined || kind === 'file';
}

/** True when the innermost scope is a type or module body (not a file/function). */
function inTypeBody(ctx: ExtractorContext): boolean {
  const kind = enclosingNode(ctx)?.kind;
  return (
    kind === 'class' || kind === 'struct' || kind === 'module' ||
    kind === 'interface' || kind === 'trait' || kind === 'enum'
  );
}

/**
 * The declared name of a type. A generic declaration (`class Box(T)`,
 * `module Enumerable(T)`) carries a `generic_type` whose first child is the bare
 * constant; references never repeat the parameters (`Box(Int32).new`,
 * `include Enumerable(String)`), so the name must not either.
 */
function typeName(nameNode: SyntaxNode, source: string): string {
  const bare = nameNode.type === 'generic_type' ? nameNode.namedChild(0) ?? nameNode : nameNode;
  return getNodeText(bare, source);
}

/**
 * Records on the node of a type what its header declares, its type parameters
 * and superclass (extraction/crystal-type-record.ts); its mixins and what its
 * `initialize` types join them as the walk of its body reaches each.
 */
export function recordCrystalTypeHead(decl: Pick<Node, 'kind' | 'name' | 'signature'>, node: SyntaxNode): void {
  const head = typeHead(getChildByField(node, 'name'), getChildByField(node, 'superclass'));
  if (head) decl.signature = `${decl.kind} ${decl.name}${head}`;
}

/** `(T) < Base` of a type named by `nameNode`: '' for a plain `class Foo`. */
function typeHead(nameNode: SyntaxNode | null, superclass: SyntaxNode | null): string {
  const generic = nameNode?.type === 'generic_type' || nameNode?.type === 'generic_instance_type';
  const list = generic ? getChildByField(nameNode, 'params') : null;
  // `T`, or the constant of `*T`.
  const parameters = (list?.namedChildren ?? [])
    .map((p: SyntaxNode | null) => (p?.type === 'constant' ? p : p?.namedChildren[0])?.text ?? '')
    .filter((p: string) => CRYSTAL_PATH.test(p));
  return crystalTypeHead(parameters, constantPath(superclass));
}

/** Records what an `initialize` types: each parameter `@x : T`, or that its header could not be read. */
function recordInitialize(node: SyntaxNode, decl: Node): void {
  const params = paramsOf(node);
  if (!params) addToCrystalRecord(decl, crystalUnreadInitializePart());
  for (const [name, p] of params ?? []) if (p.ivar && p.typed) addToCrystalRecord(decl, crystalInitializedPart(name, p.type));
}

/**
 * Create a named container node (module / lib / annotation), then walk its body
 * with the container on the scope stack so members get qualified names.
 */
function extractContainer(
  node: SyntaxNode,
  ctx: ExtractorContext,
  kind: 'module' | 'class',
): boolean {
  const nameNode = getChildByField(node, 'name');
  if (!nameNode) return false;

  // Only a private one says so: what a file keeps to itself isn't another file's of the name.
  const visibility = visibilityOf(node);
  const created = ctx.createNode(kind, typeName(nameNode, ctx.source), node, visibility === 'private' ? { visibility } : {});
  if (!created) return false;
  if (kind === 'module') recordCrystalTypeHead(created, node);

  const body = getChildByField(node, 'body');
  if (body) {
    ctx.pushScope(created.id);
    for (const child of namedChildrenOf(body)) ctx.visitNode(child);
    ctx.popScope();
  }
  return true;
}

/**
 * A file-scope `VERSION = "1.0"` / `server = HTTP::Server.new do … end`.
 * Declares the LEFT-hand side only — the generic fallback takes every
 * identifier child, so `foo = bar` also declared a phantom `bar` and a
 * constant-named lhs declared nothing — then walks the right-hand side with the
 * new symbol on the scope stack, because a top-level assignment is where a
 * Crystal app wires its entry point (the server and the handler it runs).
 */
function extractFileAssignment(
  node: SyntaxNode,
  ctx: ExtractorContext,
  kind: 'constant' | 'variable',
): boolean {
  const signature = getNodeText(node, ctx.source).split('\n')[0]?.trim();
  // `a, b = 1, 2` carries one `lhs` field per target. Only a plain name is a
  // declaration: `Kemal.config.port = 3000` / `ENV["X"] = "y"` set an attribute
  // or an element, so they declare nothing and are walked like any expression.
  const created = node.childrenForFieldName('lhs')
    .filter((lhs: SyntaxNode | null): lhs is SyntaxNode =>
      lhs?.type === 'identifier' || lhs?.type === 'constant')
    .map((lhs: SyntaxNode) => ctx.createNode(kind, getNodeText(lhs, ctx.source), node, { signature }))
    .find((n) => !!n);
  if (!created) {
    for (const child of namedChildrenOf(node)) ctx.visitNode(child);
    return true;
  }

  // Refs in the value belong to the (first) declared symbol.
  for (const rhs of node.childrenForFieldName('rhs')) {
    if (rhs?.isNamed) walkValue(rhs, ctx, created.id);
  }
  return true;
}

/**
 * The callee of a parenthesis-less, receiver-less call (`helper`), which parses
 * as a bare `identifier` exactly as in Ruby — or undefined when the identifier
 * is not a call: not in statement or value position, a keyword, a constant, the
 * variable a `rescue` binds, or a local/parameter in scope.
 */
function bareCallName(node: SyntaxNode): string | undefined {
  if (node.type !== 'identifier') return undefined;
  return syntaxFacts(node.tree).bareCalls.get(node.startIndex);
}

/**
 * Walk a declaration's initializer (`= Registry.new`) with the declared symbol
 * on the scope stack, so the calls and constructions it makes are attributed
 * to that symbol rather than lost.
 */
function walkValue(value: SyntaxNode | null, ctx: ExtractorContext, ownerId: string): void {
  if (!value) return;
  // Outside a function body the core never asks for bare calls, so a value
  // that IS one (`property cache : T = build_cache`) is recorded here.
  if (recordBareCall(value, ctx, ownerId)) return;
  ctx.pushScope(ownerId);
  ctx.visitNode(value);
  ctx.popScope();
}

/** Records the call `node` is when it is a bare one (bareCallName), made by the symbol `callerId`; whether it is. */
function recordBareCall(node: SyntaxNode, ctx: ExtractorContext, callerId: string | undefined): boolean {
  const name = bareCallName(node);
  if (!name || !callerId) return false;
  ctx.addUnresolvedReference({
    fromNodeId: callerId,
    referenceName: name,
    referenceKind: 'calls',
    filePath: ctx.filePath,
    line: node.startPosition.row + 1,
    column: node.startPosition.column,
    candidates: crystalCallRecord(node),
  });
  return true;
}

/**
 * walkValue for the value an accessor starts with, `getter x : T = m`: a call
 * in it runs on the type, where one in the accessor's block runs on the
 * instance, so each records that it is one (crystalCallRecord).
 */
function walkInitializer(value: SyntaxNode | null, ctx: ExtractorContext, ownerId: string): void {
  if (!value) return;
  const facts = syntaxFacts(value.tree);
  facts.initializer = [value.startIndex, value.endIndex];
  walkValue(value, ctx, ownerId);
  facts.initializer = null;
}

/**
 * `private def x` / `private getter x` wrap the declaration in a
 * `visibility_modifier` whose `visibility` field carries the keyword.
 */
function visibilityOf(node: SyntaxNode): 'public' | 'private' | 'protected' {
  const wrapped = syntaxFacts(node.tree).visibility.get(node.startIndex);
  return wrapped && wrapped.type === node.type ? wrapped.visibility : 'public';
}

/**
 * Emit the `property` nodes declared by an accessor macro call.
 * Handles every argument shape the macros accept:
 *   `getter name : String`        → type_declaration (var: identifier)
 *   `getter name`                 → identifier
 *   `getter name = "default"`     → assign (lhs: identifier)
 *   `getter a, b`                 → several arguments in one call
 */
function extractAccessorMacro(node: SyntaxNode, ctx: ExtractorContext, macro: string): boolean {
  const args = getChildByField(node, 'arguments');
  if (!args) return false;

  const visibility = visibilityOf(node);
  const accessors: string[] = [];
  for (const arg of namedChildrenOf(args)) {
    const accessor = extractAccessor(arg, ctx, macro, visibility);
    if (accessor) accessors.push(accessor);
  }
  // `getter cache : Cache { Cache.build }` computes the value on first read:
  // the block is the accessor's body.
  const block = getChildByField(node, 'block');
  const body = block ? getChildByField(block, 'body') : null;
  if (body && accessors.length === 1) {
    for (const child of namedChildrenOf(body)) walkValue(child, ctx, accessors[0]!);
  }
  return accessors.length > 0;
}

/**
 * One accessor argument (see extractAccessorMacro) → one `property` node per
 * reader the macro defines (the id of the first is returned), under the name
 * it is called by: `getter? x` defines
 * only `x?`, and `getter! x` both `x` and the nilable `x?`. Named after the bare
 * argument, `property? cross_compile` could not be found by its callers'
 * `cross_compile?`, and took the calls to a method `cross_compile`.
 */
function extractAccessor(
  arg: SyntaxNode,
  ctx: ExtractorContext,
  macro: string,
  visibility: 'public' | 'private' | 'protected',
): string | undefined {
  let nameNode: SyntaxNode | null = null;
  let signature: string | undefined;
  if (arg.type === 'type_declaration') {
    nameNode = getChildByField(arg, 'var');
    signature = getNodeText(arg, ctx.source);
  } else if (arg.type === 'assign') {
    nameNode = getChildByField(arg, 'lhs');
  } else if (arg.type === 'identifier' || arg.type === 'instance_var') {
    nameNode = arg;
  }
  if (!nameNode) return undefined;

  // `getter @name` declares the accessor for the ivar `name`.
  const raw = getNodeText(nameNode, ctx.source);
  const name = raw.startsWith('@') ? raw.slice(1) : raw;
  const extra = { isStatic: macro.startsWith('class_'), visibility };
  // `getter? x : T` reads `x? : T`.
  const query = `${name}?`;
  const created = macro.endsWith('?')
    ? ctx.createNode('property', query, arg, { ...extra, signature: signature && query + signature.slice(raw.length) })
    : ctx.createNode('property', name, arg, { ...extra, signature });
  if (!created) return undefined;
  if (macro.endsWith('!')) {
    // The query form is nil while the value is unset: `x? : T?`.
    const typeNode = arg.type === 'type_declaration' ? getChildByField(arg, 'type') : null;
    const type = typeNode && getNodeText(typeNode, ctx.source);
    ctx.createNode('property', query, arg, {
      ...extra,
      signature: type ? `${query} : ${type.includes('|') ? `(${type})` : type}?` : undefined,
    });
  }
  // `getter client = HTTP::Client.new(host)` / `property cache : T = build`.
  const value = arg.type === 'assign' ? getChildByField(arg, 'rhs')
    : arg.type === 'type_declaration' ? getChildByField(arg, 'value')
    : null;
  walkInitializer(value, ctx, created.id);
  return created.id;
}

/**
 * `record Point, x : Int32, y : Int32 do … end` — the standard macro for a
 * value type: it defines a struct with a getter per field (and an initializer),
 * and the optional block's defs are that struct's methods. Without this, every
 * record type was missing and the macro read as a call to a method `record`.
 */
function extractRecord(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const args = getChildByField(node, 'arguments');
  const nameArg = args?.namedChild(0);
  if (!args || !nameArg) return false;
  // `record Pair(K, V), …` names the bare type, like `struct Pair(K, V)`.
  const nameNode = nameArg.type === 'generic_type' || nameArg.type === 'generic_instance_type'
    ? nameArg.namedChild(0)
    : nameArg;
  if (nameNode?.type !== 'constant') return false;

  const record = ctx.createNode('struct', getNodeText(nameNode, ctx.source), node, {
    visibility: visibilityOf(node),
  });
  if (!record) return false;
  const head = typeHead(nameArg, null);
  if (head) record.signature = `${record.kind} ${record.name}${head}`;

  ctx.pushScope(record.id);
  let field = 0;
  for (const arg of namedChildrenOf(args)) {
    // The first argument is the record's name.
    if (field++ > 0) extractAccessor(arg, ctx, 'getter', 'public');
  }
  const block = getChildByField(node, 'block');
  const body = block ? getChildByField(block, 'body') : null;
  if (body) {
    for (const child of namedChildrenOf(body)) ctx.visitNode(child);
  }
  ctx.popScope();
  return true;
}

/**
 * A def's header on one line, from `def` to the last token before its body
 * (headerNodes), each comment in it left out and each run of whitespace read
 * as one space.
 */
function defHeader(node: SyntaxNode, source: string): string {
  let end = node.startIndex;
  const comments: [number, number][] = [];
  const parts = headerNodes(node);
  for (const part of parts) if (part.type !== 'comment' && part.endIndex > end) end = part.endIndex;
  while (parts.length > 0) {
    const current = parts.pop()!;
    if (current.type === 'comment') comments.push([current.startIndex, current.endIndex]);
    else if (current.isNamed) for (const child of namedChildrenOf(current)) parts.push(child);
  }
  comments.sort((x, y) => x[0] - y[0]);
  let text = '';
  let at = node.startIndex;
  for (const [from, to] of comments) {
    if (from >= end) break;
    text += source.substring(at, from);
    at = to;
  }
  text += source.substring(at, Math.max(at, end));
  return text.replace(/\s+/g, ' ').trim();
}

export const crystalExtractor: LanguageExtractor = {
  functionTypes: ['method_def', 'macro_def', 'fun_def'],
  classTypes: ['class_def'],
  // `abstract_method_def` only ever appears in a type body, so it needs no
  // functionTypes entry — the methodTypes branch picks it up.
  methodTypes: ['method_def', 'abstract_method_def', 'macro_def', 'fun_def'],
  // Crystal has no `interface` keyword: modules are the mixin/contract
  // mechanism, and they're extracted as `module` nodes by the visitNode hook.
  interfaceTypes: [],
  structTypes: ['struct_def', 'c_struct_def'],
  // Crystal has no forward declarations: `struct Marker < Base; end` defines a
  // type, so a bodiless struct is kept like a bodiless class.
  allowBodilessStruct: true,
  enumTypes: ['enum_def'],
  // A valueless member (`Green`) is a bare `constant`; a valued one
  // (`Red = 1`) is a `const_assign` handled in visitNode, because the core's
  // member walk keys off a `name` field this grammar spells `lhs`.
  enumMemberTypes: ['constant'],
  typeAliasTypes: ['alias'],
  importTypes: ['require'],
  callTypes: ['call'],
  variableTypes: ['assign', 'const_assign'],
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'params',
  returnField: 'type',

  /** `class Box(T)` / `struct Pair(K, V)` are named `Box` / `Pair`. */
  resolveName: (node, source) => {
    const nameNode = getChildByField(node, 'name');
    return nameNode?.type === 'generic_type' ? typeName(nameNode, source) : undefined;
  },

  visitNode: (node, ctx) => {
    switch (node.type) {
      // `module Foo` — namespace AND mixin contract. `lib LibC` is the C-binding
      // namespace; both wrap a body whose members need qualified names.
      case 'module_def':
      case 'lib_def':
        return extractContainer(node, ctx, 'module');

      // `annotation Route; end` declares a named type used as a decorator.
      case 'annotation_def':
        return extractContainer(node, ctx, 'class');

      // `include Mod` / `extend Mod` — the composition mechanism. Emit an
      // `implements` edge (enclosing type → module) so editing a module
      // surfaces every type mixing it in, mirroring the Ruby extractor.
      case 'include':
      case 'extend': {
        const parentId = ctx.nodeStack[ctx.nodeStack.length - 1];
        if (!parentId) return false;
        // A file-scope `include Helpers` mixes the module into the top level:
        // the file depends on it, but a file implements nothing.
        const referenceKind = atFileScope(ctx) ? 'references' : 'implements';
        // The enclosing type's record, or the file's, keeps the mixin: the
        // reference is an edge, or a failed row, once it is resolved.
        const recorded = atFileScope(ctx) || inTypeBody(ctx) ? enclosingNode(ctx) : undefined;
        for (const arg of namedChildrenOf(node)) {
          // `extend self`, and a module by its whole path, its arguments aside.
          const mixin = arg.type === 'self' ? 'self' : constantPath(arg);
          if (recorded && mixin) addToCrystalRecord(recorded, crystalMixinPart(node.type, mixin));
          // `Mod` is `constant`; `Enumerable(String)` is `generic_instance_type`
          // — reference the bare constant so it matches the module's own name.
          const target = arg.type === 'generic_instance_type' ? arg.namedChild(0) : arg;
          if (!target || target.type !== 'constant') continue;
          ctx.addUnresolvedReference({
            fromNodeId: parentId,
            referenceName: getNodeText(target, ctx.source),
            referenceKind,
            filePath: ctx.filePath,
            line: node.startPosition.row + 1,
            column: node.startPosition.column,
          });
        }
        return true; // handled — never record a call to a method named "include"
      }

      // `def initialize(@db : Database)` types an instance variable of its
      // class: recorded there, and the def itself extracted as any other.
      case 'method_def': {
        if (getChildByField(node, 'name')?.text === 'initialize' && !getChildByField(node, 'class') && inTypeBody(ctx)) {
          recordInitialize(node, enclosingNode(ctx)!);
        }
        return false;
      }

      // `Red = 1` inside an enum body. Reached only via the core's enum walk
      // (enumMemberTypes covers the valueless `Green` form).
      case 'const_assign': {
        const lhs = getChildByField(node, 'lhs');
        if (!lhs) return false;
        if (syntaxFacts(node.tree).enumMembers.has(node.startIndex)) {
          return !!ctx.createNode('enum_member', getNodeText(lhs, ctx.source), node);
        }
        if (atFileScope(ctx) && !insideBlock(node)) {
          return extractFileAssignment(node, ctx, 'constant');
        }
        if (!inTypeBody(ctx)) {
          // Inside a block (`describe … do LIMIT = compute end`) the constant
          // declares nothing at file level, but its value is still flow.
          if (!insideBlock(node)) return false;
          for (const child of namedChildrenOf(node)) ctx.visitNode(child);
          return true;
        }
        // `CONST = 42` at type scope — the core only extracts variables at file
        // scope, so a type-level constant would otherwise be dropped.
        const value = getChildByField(node, 'rhs');
        const made = madePath(value);
        const constant = ctx.createNode('constant', getNodeText(lhs, ctx.source), node, {
          signature: getNodeText(node, ctx.source),
          ...(made === null ? {} : { typeParameters: crystalMadeRecord(made) }),
        });
        if (!constant) return false;
        walkValue(value, ctx, constant.id);
        return true;
      }

      // `@cache : Hash(String, Int32)` — a typed instance-variable declaration.
      case 'type_declaration': {
        if (!inTypeBody(ctx)) return false;
        const varNode = getChildByField(node, 'var');
        if (!varNode || (varNode.type !== 'instance_var' && varNode.type !== 'class_var')) {
          return false;
        }
        const field = ctx.createNode('field', getNodeText(varNode, ctx.source), node, {
          signature: getNodeText(node, ctx.source),
          isStatic: varNode.type === 'class_var',
        });
        if (!field) return false;
        // `@conn : DB::Connection = DB.open(url)`
        walkValue(getChildByField(node, 'value'), ctx, field.id);
        return true;
      }

      // `@@count = 0` / `@state = :idle` at type scope. `x ||= 1` has the same
      // lhs/rhs shape and the same meaning for what it declares.
      case 'op_assign':
      case 'assign': {
        if (!inTypeBody(ctx)) {
          // A block-local (`get "/" do; name = …; end`) is not a file-level
          // declaration. Skip the node but keep walking, because the calls in
          // these blocks ARE the flow — Kemal's whole routing table lives here.
          if (!insideBlock(node)) {
            return atFileScope(ctx) ? extractFileAssignment(node, ctx, 'variable') : false;
          }
          for (const child of namedChildrenOf(node)) ctx.visitNode(child);
          return true;
        }
        const lhs = getChildByField(node, 'lhs');
        if (!lhs || (lhs.type !== 'instance_var' && lhs.type !== 'class_var')) return false;
        const field = ctx.createNode('field', getNodeText(lhs, ctx.source), node, {
          signature: getNodeText(node, ctx.source),
          isStatic: lhs.type === 'class_var',
        });
        if (!field) return false;
        // `@@pool = build_pool(3)`
        walkValue(getChildByField(node, 'rhs'), ctx, field.id);
        return true;
      }

      // `helper` as a statement of a type's body or of a file: the core asks
      // for bare calls in a def's body alone.
      case 'identifier':
        return recordBareCall(node, ctx, ctx.nodeStack[ctx.nodeStack.length - 1]);

      // `getter name : String` and friends, and `record Point, x : Int32`.
      case 'call': {
        if (getChildByField(node, 'receiver')) return false;
        const method = getChildByField(node, 'method');
        if (!method) return false;
        const macro = getNodeText(method, ctx.source);
        if (macro === 'record') return extractRecord(node, ctx);
        if (!ACCESSOR_MACROS.has(macro) || !inTypeBody(ctx)) return false;
        return extractAccessorMacro(node, ctx, macro);
      }

      default:
        return false;
    }
  },

  /**
   * `private def x` / `protected def x` wrap the def in a `visibility_modifier`
   * whose `visibility` field carries the keyword.
   */
  getVisibility: (node) => visibilityOf(node),

  /** `def self.build` carries the receiver on the `class` field. */
  isStatic: (node) => !!getChildByField(node, 'class'),

  /** Everything not explicitly `private` is reachable from outside the type. */
  isExported: (node) => visibilityOf(node) !== 'private',

  /**
   * The declaration line: everything up to the body (or the whole node if
   * bodiless). A def's whole header, which may take several lines (`def
   * initialize(\n @db : Database,\n …)`), on one line without its comments.
   */
  getSignature: (node, source) => {
    if (node.type === 'method_def' || node.type === 'abstract_method_def') return defHeader(node, source);
    const body = getChildByField(node, 'body');
    const header = source.substring(node.startIndex, body ? body.startIndex : node.endIndex).trim();
    return (header.split('\n')[0] ?? '').trim();
  },

  /**
   * `def find(id) : User?` — the declared return type lives on the `type` field.
   * The grammar tags the `:` token with that same field, ahead of the type, so
   * the first match is the colon: take the named child instead.
   */
  getReturnType: (node, source) => {
    const type = node.childrenForFieldName('type').find((c: SyntaxNode | null) => c?.isNamed);
    if (!type) return undefined;
    const text = getNodeText(type, source).trim();
    // Generic/union/nilable forms resolve to their base constant so the name
    // matches the type's own declaration (`User?` → `User`, `Array(User)` → `Array`).
    const base = (text.replace(/[?!].*$/, '').split(/[(|]/)[0] ?? '').trim();
    if (!base || base === 'Nil' || base === 'Void' || base === 'NoReturn') return undefined;
    return base;
  },

  /** `require "http/server"` / `require "./models/user"`. */
  extractImport: (node, source) => {
    if (node.type !== 'require') return null;
    const str = node.namedChildren.find((c: SyntaxNode) => c.type === 'string');
    const content = str?.namedChildren.find((c: SyntaxNode) => c.type === 'literal_content');
    if (!content) return null;
    return {
      moduleName: getNodeText(content, source),
      signature: source.substring(node.startIndex, node.endIndex).trim(),
    };
  },

  /**
   * A parenthesis-less, receiver-less call (`helper`) parses as a bare
   * `identifier`, exactly as in Ruby — without this, method-to-method edges
   * inside a type would only exist for calls that happen to use parens.
   */
  extractBareCall: (node) => bareCallName(node),
};
