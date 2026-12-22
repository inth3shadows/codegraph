/**
 * C# source as its syntax tree has it, for what resolution needs and the
 * index does not keep: a name as it is written (its whole path, the type
 * arguments on each part), where it stands, and what is declared around it.
 * A Razor file is read as the C# class Razor compiles it to (./razor-csharp).
 *
 * Trees are native memory: a few are kept per resolution context, and
 * `releaseCsharpUnits` frees the rest between references. Nothing read from a
 * tree outlives the lookup of the reference it was read for.
 */

import type { Node as SyntaxNode, Tree } from 'web-tree-sitter';
import { getParser, isGrammarLoaded, loadGrammarsForLanguages } from '../extraction/grammars';
import { blankCsharpPreprocessorDirectives } from '../extraction/languages/csharp';
import { indexParseBudgetMs, parseWithinBudget } from '../extraction/parse-budget';
import { razorRootNamespace } from './dotnet-projects';
import { razorAsCsharp, type RazorCsharp } from './razor-csharp';
import type { ResolutionContext } from './types';

export type { SyntaxNode };

/** One file's C#. */
export interface CsharpUnit {
  /** The file, project-relative. */
  file: string;
  root: SyntaxNode;
  /**
   * The smallest node at a position the extractor reported for a reference
   * (`line` 1-based): several where a Razor line holds more than one piece of
   * C#, none where it holds no C# code.
   */
  nodesAt(line: number, column: number): SyntaxNode[];
  /** The identifiers spelled `name` among what a Razor directive or tag on `line` names; none in a C# file. */
  identifiersOn(line: number, name: string): SyntaxNode[];
  /** Whether the type written at `node` may take type arguments it does not write: a Razor component tag. */
  typeArgumentsUnwritten(node: SyntaxNode): boolean;
}

/** Loads the C# grammar: asynchronous, so it runs before resolution starts reading C#. */
export async function loadCsharpGrammar(): Promise<void> {
  await loadGrammarsForLanguages(['csharp']);
}

/** Whether the C# grammar is loaded in this process (see `loadCsharpGrammar`). */
export function isCsharpGrammarLoaded(): boolean {
  return isGrammarLoaded('csharp');
}

interface HeldUnit {
  unit: CsharpUnit;
  tree: Tree;
}

const UNITS = new WeakMap<ResolutionContext, Map<string, HeldUnit | null>>();

/** How many trees stay parsed between references. */
const KEPT_UNITS = 24;

function isRazorFile(file: string): boolean {
  return /\.(razor|cshtml)$/i.test(file);
}

/** The tree of C# `text`, or null when its parse runs past indexing's budget for a source that long (#3274): then the file is not read. */
function parseCsharp(text: string): Tree | null {
  const parser = getParser('csharp');
  if (!parser) throw new Error('The C# grammar is not loaded: ReferenceResolver.prepare() runs before a C# or Razor name is looked up in F#.');
  const source = blankCsharpPreprocessorDirectives(text);
  return parseWithinBudget(parser, source, 'csharp', indexParseBudgetMs(source.length));
}

function csharpFileUnit(file: string, tree: Tree): CsharpUnit {
  const root = tree.rootNode;
  return {
    file,
    root,
    nodesAt: (line, column) => [root.descendantForPosition({ row: line - 1, column })].filter((n): n is SyntaxNode => n !== null),
    identifiersOn: () => [],
    typeArgumentsUnwritten: () => false,
  };
}

function razorUnit(file: string, tree: Tree, razor: RazorCsharp): CsharpUnit {
  const root = tree.rootNode;
  return {
    file,
    root,
    nodesAt: (line, column) => (razor.codeRows.get(line) ?? [])
      .map((row) => root.descendantForPosition({ row, column }))
      .filter((n): n is SyntaxNode => n !== null),
    identifiersOn: (line, name) => (razor.directiveRows.get(line) ?? []).flatMap((row) => syntaxIndexOf(root).identifiersOnRow(row, name)),
    typeArgumentsUnwritten: (node) => razor.tagRows.has(node.startPosition.row),
  };
}

/** The C# of project file `file` (a `.cs`, or a Razor file as the class it compiles to); null for a file that cannot be read. */
export function csharpUnitOf(file: string, context: ResolutionContext): CsharpUnit | null {
  let units = UNITS.get(context);
  if (!units) UNITS.set(context, (units = new Map()));
  const held = units.get(file);
  if (held !== undefined) {
    // Most recently read last.
    units.delete(file);
    units.set(file, held);
    return held?.unit ?? null;
  }
  let made: HeldUnit | null = null;
  if (isRazorFile(file)) {
    if (context.readFile(file) !== null) {
      const razor = razorAsCsharp(file, (p) => context.readFile(p), (dir) => razorRootNamespace(dir, context));
      const tree = parseCsharp(razor.text);
      made = tree ? { tree, unit: razorUnit(file, tree, razor) } : null;
    }
  } else {
    const text = context.readFile(file);
    if (text !== null) {
      const tree = parseCsharp(text);
      made = tree ? { tree, unit: csharpFileUnit(file, tree) } : null;
    }
  }
  units.set(file, made);
  return made?.unit ?? null;
}

/** Frees all but the trees read last. Called between references: no node of a freed tree may be in use. */
export function releaseCsharpUnits(context: ResolutionContext, keep = KEPT_UNITS): void {
  const units = UNITS.get(context);
  if (!units) return;
  while (units.size > keep) {
    const oldest = units.keys().next().value as string;
    units.get(oldest)?.tree.delete();
    units.delete(oldest);
  }
}

/** Forget every tree; called when the resolver drops its caches. */
export function clearCsharpUnits(context: ResolutionContext): void {
  releaseCsharpUnits(context, 0);
  UNITS.delete(context);
}

// ------------------------------------------------------------------ the tree's index

/** Syntax that declares a C# type. */
export const TYPE_DECLARATIONS: ReadonlySet<string> = new Set([
  'class_declaration', 'struct_declaration', 'interface_declaration', 'record_declaration', 'enum_declaration',
]);

/** Syntax whose names are not in scope after it: a search for what is declared before a name does not enter it. */
export const CLOSED_SCOPES: ReadonlySet<string> = new Set([
  'block', 'lambda_expression', 'anonymous_method_expression', 'local_function_statement', 'for_statement', 'foreach_statement',
  'using_statement', 'fixed_statement', 'catch_clause', 'switch_section', 'switch_expression_arm', 'query_expression',
  ...TYPE_DECLARATIONS,
]);

/** What the index holds for one node. */
interface NodeFacts {
  parent: SyntaxNode | null;
  /** Its place in a walk of the tree, entered and left: an ancestor enters before and leaves after. */
  enter: number;
  leave: number;
  /** The nearest ancestor (not the node) of `CLOSED_SCOPES`: where a local the node declares is seen. */
  region: SyntaxNode | null;
  /** The nearest ancestor declaring a type. */
  type: SyntaxNode | null;
  /** The nearest ancestor declaring type parameters. */
  generic: SyntaxNode | null;
  /** The nearest ancestor that binds a local name itself (`localNamesBoundBy`). */
  binder: SyntaxNode | null;
  /** The nearest `namespace_declaration` at or around the node. */
  namespace: SyntaxNode | null;
  /** The `using` directive the node is or is in. */
  using: SyntaxNode | null;
  /** The node's own facts, read once as the walk passes it. */
  bindsNames: readonly string[];
  hasTypeParameters: boolean;
}

/**
 * What one syntax tree holds that a lookup reads by position, read in one walk
 * of the tree when the tree is first read for a name: no lookup walks up
 * through `parent` (which the runtime answers by descending from the root and
 * scanning each level's children) or across what a scope declares. A lookup
 * reads the nearest enclosing node of a kind it needs, and the locals declared
 * where it is looked up, from here (see ./dotnet-lookup).
 */
export interface SyntaxIndex {
  parentOf(node: SyntaxNode): SyntaxNode | null;
  /** Whether `outer` is a proper ancestor of `inner`. */
  encloses(outer: SyntaxNode, inner: SyntaxNode): boolean;
  /** The walk's entering order of a node: deeper of two ancestors of one node enters later. */
  order(node: SyntaxNode): number;
  /** The nearest proper ancestor of `CLOSED_SCOPES`; null at the top. */
  regionOf(node: SyntaxNode): SyntaxNode | null;
  /** The nearest proper ancestor declaring a type. */
  enclosingType(node: SyntaxNode): SyntaxNode | null;
  /** The nearest proper ancestor declaring type parameters. */
  enclosingGeneric(node: SyntaxNode): SyntaxNode | null;
  /** The nearest proper ancestor that binds a local name itself. */
  enclosingBinder(node: SyntaxNode): SyntaxNode | null;
  /** The nearest `namespace_declaration` at or around `node`. */
  enclosingNamespace(node: SyntaxNode): SyntaxNode | null;
  /** The `using` directive `node` is or is written in. */
  usingDirectiveOf(node: SyntaxNode): SyntaxNode | null;
  /** The local names `node` binds (`localNamesBoundBy`). */
  namesBoundBy(node: SyntaxNode): readonly string[];
  /**
   * The nodes binding local `name` that code after them in `region` sees, in
   * source order: those whose nearest `CLOSED_SCOPES` ancestor is `region`
   * (null: none), less what closes its own scope (a local function's name excepted).
   */
  bindersIn(region: SyntaxNode | null, name: string): readonly SyntaxNode[];
  /** The identifiers spelled `name` on row `row`. */
  identifiersOnRow(row: number, name: string): SyntaxNode[];
  /** Tables a lookup derives from the tree, by its own key: built once per tree. */
  memo<T>(key: string, build: () => T): T;
}

/** The local names a node binds for the code its scope covers (a field's declarator binds none: it is a member). */
export function localNamesBoundBy(node: SyntaxNode, parentOf: (n: SyntaxNode) => SyntaxNode | null): string[] {
  const named = (n: SyntaxNode | null | undefined): string[] => (n ? [n.text] : []);
  switch (node.type) {
    case 'variable_declarator': {
      const holder = parentOf(node);
      const declaration = holder ? parentOf(holder) : null;
      return declaration?.type !== 'field_declaration' && declaration?.type !== 'event_field_declaration' ? named(fieldOf(node, 'name')) : [];
    }
    case 'parameter':
    case 'declaration_pattern':
    case 'recursive_pattern':
    case 'declaration_expression':
    case 'catch_declaration':
    case 'local_function_statement':
    case 'from_clause':
      return named(fieldOf(node, 'name'));
    case 'foreach_statement':
      return named(fieldOf(node, 'left'));
    case 'implicit_parameter':
      return [node.text];
    case 'var_pattern':
    case 'tuple_pattern':
    case 'parenthesized_variable_designation':
      return node.childrenForFieldName('name').flatMap((c) => named(c));
    case 'let_clause':
    case 'join_clause':
    case 'join_into_clause': {
      // The range variable is the first name the clause writes.
      const first = namedChildrenOf(node)[0];
      return first?.type === 'identifier' ? [first.text] : [];
    }
    default:
      return [];
  }
}

const NO_NAMES: readonly string[] = [];
const NO_NODES: readonly SyntaxNode[] = [];
const SYNTAX_INDEXES = new WeakMap<object, SyntaxIndex>();

/** The index of the tree `node` is in (see `SyntaxIndex`), built on first use. */
export function syntaxIndexOf(node: SyntaxNode): SyntaxIndex {
  let index = SYNTAX_INDEXES.get(node.tree);
  if (!index) SYNTAX_INDEXES.set(node.tree, (index = buildSyntaxIndex(node.tree.rootNode)));
  return index;
}

function buildSyntaxIndex(root: SyntaxNode): SyntaxIndex {
  const facts = new Map<number, NodeFacts>();
  const binders = new Map<number, Map<string, SyntaxNode[]>>();
  const identifiers = new Map<number, SyntaxNode[]>();
  const memos = new Map<string, unknown>();
  let clock = 0;
  const parentOfIndexed = (n: SyntaxNode): SyntaxNode | null => facts.get(n.id)?.parent ?? null;

  /** What a child of `parent` (whose facts are `above`) inherits from it. */
  const derive = (node: SyntaxNode, parent: SyntaxNode | null, above: NodeFacts | null): NodeFacts => ({
    parent,
    enter: 0,
    leave: 0,
    region: !parent ? null : CLOSED_SCOPES.has(parent.type) ? parent : above!.region,
    type: !parent ? null : TYPE_DECLARATIONS.has(parent.type) ? parent : above!.type,
    generic: !parent ? null : above!.hasTypeParameters ? parent : above!.generic,
    binder: !parent ? null : above!.bindsNames.length > 0 ? parent : above!.binder,
    namespace: node.type === 'namespace_declaration' ? node : above?.namespace ?? null,
    using: above?.using ?? (node.type === 'using_directive' ? node : null),
    bindsNames: NO_NAMES,
    hasTypeParameters: false,
  });

  // One walk, each node entered with its facts and left once its children are.
  const stack: Array<{ node: SyntaxNode; facts: NodeFacts; children: SyntaxNode[] | null; next: number }> = [];
  const enter = (node: SyntaxNode, parent: SyntaxNode | null, above: NodeFacts | null): void => {
    const own = derive(node, parent, above);
    own.enter = clock++;
    facts.set(node.id, own);
    const children = namedChildrenOf(node);
    own.hasTypeParameters = children.some((c) => c.type === 'type_parameter_list');
    const names = localNamesBoundBy(node, parentOfIndexed);
    if (names.length > 0) {
      own.bindsNames = names;
      // Code after it in its region sees it, unless it closes its own scope (a local function's name excepted).
      if (!CLOSED_SCOPES.has(node.type) || node.type === 'local_function_statement') {
        const key = own.region?.id ?? -1;
        let byName = binders.get(key);
        if (!byName) binders.set(key, (byName = new Map()));
        for (const name of names) {
          let list = byName.get(name);
          if (!list) byName.set(name, (list = []));
          list.push(node);
        }
      }
    }
    if (node.type === 'identifier') {
      const row = node.startPosition.row;
      let list = identifiers.get(row);
      if (!list) identifiers.set(row, (list = []));
      list.push(node);
    }
    stack.push({ node, facts: own, children, next: 0 });
  };
  enter(root, null, null);
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    const child = top.children![top.next++];
    if (child) {
      enter(child, top.node, top.facts);
      continue;
    }
    top.facts.leave = clock++;
    top.children = null;
    stack.pop();
  }

  /** A node the walk did not enter (an anonymous token): its facts, from its parent's. */
  const factsOf = (node: SyntaxNode): NodeFacts => {
    const known = facts.get(node.id);
    if (known) return known;
    const parent = node.parent;
    const above = parent ? factsOf(parent) : null;
    const derived = derive(node, parent, above);
    derived.enter = above ? above.enter : 0;
    derived.leave = above ? above.leave : 0;
    derived.bindsNames = localNamesBoundBy(node, (n) => factsOf(n).parent);
    facts.set(node.id, derived);
    return derived;
  };

  return {
    parentOf: (node) => factsOf(node).parent,
    encloses: (outer, inner) => {
      const o = factsOf(outer);
      const i = factsOf(inner);
      return o.enter < i.enter && i.leave < o.leave;
    },
    order: (node) => factsOf(node).enter,
    regionOf: (node) => factsOf(node).region,
    enclosingType: (node) => factsOf(node).type,
    enclosingGeneric: (node) => factsOf(node).generic,
    enclosingBinder: (node) => factsOf(node).binder,
    enclosingNamespace: (node) => factsOf(node).namespace,
    usingDirectiveOf: (node) => factsOf(node).using,
    namesBoundBy: (node) => factsOf(node).bindsNames,
    bindersIn: (region, name) => binders.get(region?.id ?? -1)?.get(name) ?? NO_NODES,
    identifiersOnRow: (row, name) => (identifiers.get(row) ?? []).filter((n) => n.text === name),
    memo: <T>(key: string, build: () => T): T => {
      if (memos.has(key)) return memos.get(key) as T;
      const built = build();
      memos.set(key, built);
      return built;
    },
  };
}

/** A node's child in field `field`, or null. */
export function fieldOf(node: SyntaxNode, field: string): SyntaxNode | null {
  return node.childForFieldName(field);
}

/** The named children of a node. */
export function namedChildrenOf(node: SyntaxNode): SyntaxNode[] {
  return node.namedChildren.filter((c): c is SyntaxNode => c !== null);
}

/** Whether a node has a child token of type `token` (`static`, `global`, `this`). */
export function hasToken(node: SyntaxNode, token: string): boolean {
  for (let i = 0; i < node.childCount; i++) if (node.child(i)?.type === token) return true;
  return false;
}

export function samePosition(a: SyntaxNode, b: SyntaxNode): boolean {
  return a.startPosition.row === b.startPosition.row && a.startPosition.column === b.startPosition.column;
}

/** Whether `inner` is `outer` or inside it. */
export function isWithin(inner: SyntaxNode, outer: SyntaxNode): boolean {
  return inner.startIndex >= outer.startIndex && inner.endIndex <= outer.endIndex;
}
