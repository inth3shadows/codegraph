/**
 * A Crystal call on a receiver — `x.m`, `@x.m`, `getter_name.m`,
 * `A::Store.new.m`, `Foo.m` — reaches a method of the type a declaration
 * gives that receiver, or nothing. Crystal, like Ruby, writes no type at most
 * call sites, and a method found by its name alone is any class's: so a
 * receiver is typed only by a declaration the syntax tree states with an
 * unambiguous scope, and every type name is read one way, by its whole
 * constant path through Crystal's lookup from where it is written
 * (constantsNamed):
 *
 * - a parameter of the calling def, `def m(x : T)`, read from the def's own
 *   header (the extractor writes the whole header, over as many lines as it
 *   takes, as the def's signature);
 * - an instance variable: the declarations of the first of the class and
 *   its ancestors that types it, `@x : T`, `getter x : T` / `property x :
 *   T`, `def initialize(@x : T)`; an untyped one (`getter x`,
 *   `initialize(@x)`) is no declaration of a type, and is passed over;
 * - a bare name the calling def doesn't bind, or `self.x`: the getter of
 *   the first of the class and its ancestors that defines a method of the
 *   name — its declared type, or an untyped getter's instance variable's —
 *   and nothing when that method is a `def` (an override says nothing of
 *   its value here);
 * - what `T.new` made (`new T().m`, as the extractor records it);
 * - a constant path itself, `Foo.m` / `A::B.m`: a class-side method,
 *   up the superclasses' `def self.` methods and the modules extended
 *   (crystalClassMethodOf), never an instance method or a getter.
 *
 * A local or a block's parameter types nothing: the extractor marks a call on
 * one, from the tree, and it gets no edge. Nor does a type that is not a
 * plain path (`Logger.class`, `Logger ->`, a union), one the project doesn't
 * declare (`HTTP::Client`), one an `alias` or a type parameter around the
 * declaration names (`class Box(T)`, `forall T`), or one a superclass's
 * namespace declares as well as the lexical scope: silent beats wrong.
 */
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { CRYSTAL_LOCAL_RECEIVER_MARK } from '../extraction/import-type-record';
import { constantsNamed, innermostNamespace } from './ruby-constant-paths';
import { crystalClassMethodOf, isRubyDeclarationVisible, isRubySuiteFile, rubyAncestry, rubyMethodsOf } from './name-matcher';

/** A method name as Crystal writes one, `save`, `ready?`, `flush!`, `name=`. */
const METHOD = '[A-Za-z_]\\w*[?!=]?';
/** `new A::B().m`: a call on what `A::B.new(…)` made (the extractor's shape). */
const CONSTRUCTED_CALL = new RegExp(`^new (::)?([A-Z]\\w*(?:::[A-Z]\\w*)*)\\(\\)\\.(${METHOD})$`);
/** `@x.m`. */
const IVAR_CALL = new RegExp(`^@([a-z_]\\w*)\\.(${METHOD})$`);
/** `x.m`, `self.x.m`. Group 1 is `self.`. */
const NAME_CALL = new RegExp(`^(self\\.)?([a-z_]\\w*)\\.(${METHOD})$`);
/** `Foo.m`, `::A::B.m`. */
const CONSTANT_CALL = new RegExp(`^(::)?([A-Z]\\w*(?:::[A-Z]\\w*)*)\\.(${METHOD})$`);
/** `class Box(K, V)`, `abstract struct Pair(T) < Base`: group 1 is the type parameters. */
const GENERIC_HEADER = /^\s*(?:(?:private|abstract)\s+)*(?:class|struct|module)\s+[\w:]+\(([^)]*)\)/;

/**
 * A type written as a plain constant path, where it is written (its lookup
 * starts there), and the type parameters of the def it is written in
 * (`forall T`), which name no class.
 */
interface WrittenType {
  path: string;
  absolute: boolean;
  filePath: string;
  line: number;
  free?: ReadonlySet<string>;
}

/** A def's parameter: its name, whether it assigns an instance variable (`@x : T`), whether a type is written, and that type when it is a plain path. */
interface Parameter {
  name: string;
  ivar: boolean;
  typed: boolean;
  type: WrittenType | null;
}

/** A declaration of a type: the type when it is a plain path (else null), and the file it is written in. */
interface Declared {
  type: WrittenType | null;
  filePath: string;
}

const IVAR_TYPES = new WeakMap<ResolutionContext, Map<string, Node | null>>();
const DEF_PARAMETERS = new WeakMap<ResolutionContext, Map<string, Parameter[] | null>>();
const TYPE_PARAMETERS = new WeakMap<ResolutionContext, Map<string, ReadonlySet<string>>>();

/** Drops what was read from the files of a context whose caches are cleared. */
export function clearCrystalReceiverMemos(context: ResolutionContext): void {
  IVAR_TYPES.delete(context);
  DEF_PARAMETERS.delete(context);
  TYPE_PARAMETERS.delete(context);
}

/**
 * The method a Crystal call on a receiver reaches (see the file comment), or
 * null for none. Undefined for a bare call and for anything but Crystal.
 */
export function matchCrystalReceiverCall(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null | undefined {
  if (ref.language !== 'crystal' || ref.referenceKind !== 'calls') return undefined;
  const name = ref.referenceName;
  if (!name.includes('.')) return undefined;
  const made = CONSTRUCTED_CALL.exec(name);
  if (made) {
    const at = { path: made[2]!, absolute: made[1] !== undefined, filePath: ref.filePath, line: ref.line };
    return onInstance(typeNamed(at, context), made[3]!, ref, context);
  }
  const ivar = IVAR_CALL.exec(name);
  if (ivar) return onInstance(ivarType(ivar[1]!, ref, context), ivar[2]!, ref, context);
  const local = NAME_CALL.exec(name);
  if (local) {
    if (!local[1]) {
      // A local or a block's parameter, as the extractor read it from the tree.
      if (ref.candidates?.[0] === CRYSTAL_LOCAL_RECEIVER_MARK) return null;
      const caller = context.getNodeById?.(ref.fromNodeId);
      // A macro's parameters are code, typed by nothing here.
      if (caller && /^macro\s/.test(caller.signature ?? '')) return null;
      const param = caller ? parameterOf(caller, local[2]!, context) : undefined;
      if (param !== undefined) return onInstance(param && typeNamed(param, context), local[3]!, ref, context);
    }
    return onInstance(getterType(local[2]!, ref, context), local[3]!, ref, context);
  }
  const constant = CONSTANT_CALL.exec(name);
  if (constant) {
    const at = { path: constant[2]!, absolute: constant[1] !== undefined, filePath: ref.filePath, line: ref.line };
    const owner = typeNamed(at, context);
    const method = owner ? crystalClassMethodOf(owner.qualifiedName, constant[3]!, context, ref.filePath) : null;
    return method ? { original: ref, targetNodeId: method.node.id, confidence: method.own ? 0.9 : 0.85, resolvedBy: 'qualified-name' } : null;
  }
  // A receiver of any other shape (a chain, a literal, a call's result) has no type here.
  return null;
}

/** The instance method `name` of `type` or of the first of its ancestors that declares one, as a resolved ref; null for none. */
function onInstance(type: Node | null | undefined, name: string, ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  if (!type) return null;
  for (const owner of rubyAncestry(type.qualifiedName, context, true, ref.filePath, 'crystal')) {
    const methods = rubyMethodsOf(owner, name, context, ref.filePath, 'crystal').filter((n) => n.isStatic !== true);
    if (methods.length === 0) continue;
    const method = methods.find((n) => n.filePath === ref.filePath) ?? methods[0]!;
    return { original: ref, targetNodeId: method.id, confidence: owner === type.qualifiedName ? 0.9 : 0.85, resolvedBy: 'instance-method' };
  }
  return null;
}

/**
 * The class, struct, enum or module a written type names, found from where
 * it is written; null when the project declares none, when what the lookup
 * finds first is an `alias` (constantsNamed stops there), when its first
 * name is a type parameter in scope there, or when an ancestor of the type
 * around it declares the same path, which the lexical lookup does not see.
 */
function typeNamed(type: WrittenType, context: ResolutionContext): Node | null {
  const at: UnresolvedRef = {
    fromNodeId: '', referenceName: type.path, referenceKind: 'references',
    line: type.line, column: 0, filePath: type.filePath, language: 'crystal',
  };
  const around = type.absolute ? undefined : innermostNamespace(at, context);
  if (!type.absolute) {
    const first = type.path.split('::')[0]!;
    if (type.free?.has(first) || (around && typeParametersAround(around.qualifiedName, context).has(first))) return null;
  }
  const found = constantsNamed(type.path, type.absolute, at, context)[0];
  if (!found || (found.kind !== 'class' && found.kind !== 'struct' && found.kind !== 'enum' && found.kind !== 'module')) return null;
  if (around) {
    const lexical = new Set<string>();
    for (let q = around.qualifiedName; q; q = q.includes('::') ? q.slice(0, q.lastIndexOf('::')) : '') lexical.add(q);
    for (const ancestor of rubyAncestry(around.qualifiedName, context, true, type.filePath, 'crystal')) {
      if (lexical.has(ancestor)) continue;
      const other = `${ancestor}::${type.path}`;
      if (other !== found.qualifiedName && context.getNodesByQualifiedName(other).some((n) => n.language === 'crystal')) return null;
    }
  }
  return found;
}

/** The type parameters of the namespace `qn` and of those around it (`class Box(T)`), read from each declaration's header. */
function typeParametersAround(qn: string, context: ResolutionContext): ReadonlySet<string> {
  let memo = TYPE_PARAMETERS.get(context);
  if (!memo) TYPE_PARAMETERS.set(context, (memo = new Map()));
  const hit = memo.get(qn);
  if (hit) return hit;
  const names = new Set<string>();
  for (let q = qn; q; q = q.includes('::') ? q.slice(0, q.lastIndexOf('::')) : '') {
    for (const decl of context.getNodesByQualifiedName(q)) {
      if (decl.language !== 'crystal' || (decl.kind !== 'class' && decl.kind !== 'struct' && decl.kind !== 'module')) continue;
      const lines = context.getFileLines?.(decl.filePath) ?? context.readFile(decl.filePath)?.split(/\r?\n/) ?? [];
      const generic = GENERIC_HEADER.exec(lines[decl.startLine - 1] ?? '');
      if (generic) for (const p of generic[1]!.split(',')) names.add(p.trim().replace(/^\*/, ''));
    }
  }
  memo.set(qn, names);
  return names;
}

/**
 * The type of the instance variable `@name` where `ref` is written, in an
 * instance method, a getter's block or an initializer of a type: from the
 * typed declarations of the first of the type and its ancestors that has
 * one, when they name one class. Null when none is typed, or they differ.
 */
function ivarType(name: string, ref: UnresolvedRef, context: ResolutionContext): Node | null {
  const owner = instanceOwner(ref, context);
  if (!owner) return null;
  let memo = IVAR_TYPES.get(context);
  if (!memo) IVAR_TYPES.set(context, (memo = new Map()));
  const key = `${isRubySuiteFile(ref.filePath) ? ref.filePath : ''}\0${owner.qualifiedName}\0@${name}`;
  let found = memo.get(key);
  if (found === undefined) {
    found = null;
    for (const qn of rubyAncestry(owner.qualifiedName, context, true, ref.filePath, 'crystal')) {
      const declared = ivarDeclarations(qn, name, ref.filePath, context);
      if (declared.length === 0) continue;
      found = agreed(declared, context);
      break;
    }
    memo.set(key, found);
  }
  return found;
}

/**
 * The typed declarations `owner` makes of `@name` that a file `from` runs
 * with: a field `@name : T`, a getter or property `name : T`, an
 * `initialize` parameter `@name : T`. A spec's counts only where production
 * code makes none.
 */
function ivarDeclarations(owner: string, name: string, from: string, context: ResolutionContext): Declared[] {
  const out: Declared[] = [];
  const nodes = [
    ...context.getNodesByQualifiedName(`${owner}::@${name}`),
    ...context.getNodesByQualifiedName(`${owner}::${name}`),
    ...context.getNodesByQualifiedName(`${owner}::${name}?`),
  ];
  for (const n of nodes) {
    if (n.language !== 'crystal' || n.isStatic === true || (n.kind !== 'field' && n.kind !== 'property') || !isRubyDeclarationVisible(n, from)) continue;
    const declared = declaredType(n);
    if (declared !== undefined) out.push({ type: declared, filePath: n.filePath });
  }
  for (const init of context.getNodesByQualifiedName(`${owner}::initialize`)) {
    if (init.language !== 'crystal' || init.kind !== 'method' || init.isStatic === true || !isRubyDeclarationVisible(init, from)) continue;
    for (const p of defParameters(init, context) ?? []) if (p.ivar && p.name === name && p.typed) out.push({ type: p.type, filePath: init.filePath });
  }
  return productionFirst(out);
}

/**
 * The type of the getter `name` called where `ref` is written, in an
 * instance scope of a type: found at the first of the type and its
 * ancestors that defines a method of the name. Its declared type, or an
 * untyped getter's instance variable's (ivarType); null when that method is
 * a `def`, or the types differ.
 */
function getterType(name: string, ref: UnresolvedRef, context: ResolutionContext): Node | null {
  const owner = instanceOwner(ref, context);
  if (!owner) return null;
  for (const qn of rubyAncestry(owner.qualifiedName, context, true, ref.filePath, 'crystal')) {
    const methods = rubyMethodsOf(qn, name, context, ref.filePath, 'crystal').filter((n) => n.isStatic !== true);
    if (methods.length === 0) continue;
    const kept = productionFirst(methods.map((node) => ({ node, filePath: node.filePath })));
    if (kept.some((m) => m.node.kind !== 'property')) return null;
    const typed: Declared[] = [];
    for (const m of kept) {
      const declared = declaredType(m.node);
      if (declared !== undefined) typed.push({ type: declared, filePath: m.filePath });
    }
    return typed.length > 0 ? agreed(typed, context) : ivarType(name, ref, context);
  }
  return null;
}

/** The one class the declarations' types name, each found from where it is written; null when one is not a plain path or they differ. */
function agreed(declared: Declared[], context: ResolutionContext): Node | null {
  let found: Node | null = null;
  for (const d of declared) {
    const node = d.type && typeNamed(d.type, context);
    if (!node || (found && found.id !== node.id)) return null;
    found = node;
  }
  return found;
}

/** Of declarations production code makes, those; else all of them: a spec reopening a class declares for itself only where nothing else does. */
function productionFirst<T extends { filePath: string }>(declared: T[]): T[] {
  const production = declared.filter((d) => !isRubySuiteFile(d.filePath));
  return production.length > 0 ? production : declared;
}

/**
 * What the field or property `n` declares its type as, from its signature
 * (`@x : T = v`, `x : T`): the type, null when it is not a plain path, or
 * undefined when it declares none.
 */
function declaredType(n: Node): WrittenType | null | undefined {
  const sig = (n.signature ?? '').replace(/^@?[A-Za-z_]\w*[?!]?/, '');
  if (!/^\s*:\s/.test(sig)) return undefined;
  return writtenType(sig.replace(/^\s*:\s*/, ''), n.filePath, n.startLine);
}

/** The type around `ref` when it is written in an instance scope of one (an instance method, a getter's block, an instance variable's initializer), else null. */
function instanceOwner(ref: UnresolvedRef, context: ResolutionContext): Node | null {
  const caller = context.getNodeById?.(ref.fromNodeId);
  if (!caller || caller.isStatic === true || (caller.kind !== 'method' && caller.kind !== 'property' && caller.kind !== 'field')) return null;
  return innermostNamespace(ref, context) ?? null;
}

/** The parameter `name` of the def `caller`: its type (null when none, or not a plain path); undefined when it has no such parameter. */
function parameterOf(caller: Node, name: string, context: ResolutionContext): WrittenType | null | undefined {
  if (caller.kind !== 'method' && caller.kind !== 'function') return undefined;
  const p = defParameters(caller, context)?.find((q) => !q.ivar && q.name === name);
  return p ? p.type : undefined;
}

/**
 * A def's parameters, read from its signature, which the extractor writes as
 * the def's whole header on one line; null for a signature that is no def's.
 */
function defParameters(def: Node, context: ResolutionContext): Parameter[] | null {
  let memo = DEF_PARAMETERS.get(context);
  if (!memo) DEF_PARAMETERS.set(context, (memo = new Map()));
  const hit = memo.get(def.id);
  if (hit !== undefined) return hit;
  const params = readParameters(def);
  memo.set(def.id, params);
  return params;
}

function readParameters(def: Node): Parameter[] | null {
  const header = withoutLiterals(def.signature ?? '');
  const head = /^(?:(?:private|protected|abstract)\s+)*def\s+[^\s(]+/.exec(header);
  if (!head) return null;
  const params: Parameter[] = [];
  const open = /^\s*\(/.exec(header.slice(head[0].length));
  if (!open) return params;
  const start = head[0].length + open[0].length - 1;
  const close = closingParen(header, start);
  if (close < 0) return null;
  const forall = /\bforall\s+([A-Z]\w*(?:\s*,\s*[A-Z]\w*)*)\s*$/.exec(header.slice(close));
  const free = forall ? new Set(forall[1]!.split(',').map((s) => s.trim())) : undefined;
  for (const raw of splitTopLevel(header.slice(start + 1, close - 1))) {
    const p = raw.replace(/\s+/g, ' ').trim();
    if (/^[*&]/.test(p)) {
      const splat = /^[*&]{1,2}([a-z_]\w*)/.exec(p);
      if (splat) params.push({ name: splat[1]!, ivar: false, typed: false, type: null });
      continue;
    }
    // `external internal : T`: the internal name is the one bound.
    const named = /^(?:[a-z_]\w* )?(@{1,2})?([a-z_]\w*)/.exec(p);
    if (!named) continue;
    const rest = p.slice(named[0].length);
    const typed = /^ ?: /.test(rest);
    params.push({
      name: named[2]!,
      ivar: named[1] === '@',
      typed,
      type: typed ? writtenType(rest.replace(/^ ?: /, ''), def.filePath, def.startLine, free) : null,
    });
  }
  return params;
}

/** The parts of a parameter list between its top-level commas. */
function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts.filter((p) => p.trim() !== '');
}

/** The index past the group opening at `open`, -1 when it doesn't close. */
function closingParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * The type a type expression names when it is a plain constant path, with
 * type arguments (`Box(Int32)`) or nilable (`Logger?`), and nothing after it
 * but a default value: null for anything else (`Logger.class`, `Logger ->`,
 * `A | B`, `Pointer(A)*`).
 */
function writtenType(text: string, filePath: string, line: number, free?: ReadonlySet<string>): WrittenType | null {
  const m = /^\s*(::)?([A-Z]\w*(?:::[A-Z]\w*)*)/.exec(text);
  if (!m) return null;
  let i = m[0].length;
  if (text[i] === '(') {
    i = closingParen(text, i);
    if (i < 0) return null;
  }
  if (text[i] === '?') i++;
  return /^\s*(?:=(?![=~>])[\s\S]*)?$/.test(text.slice(i)) ? { path: m[2]!, absolute: m[1] !== undefined, filePath, line, free } : null;
}

/** A header with its string and char literals emptied, so a `,` or `(` in a default value splits nothing. */
function withoutLiterals(text: string): string {
  if (!text.includes('"') && !text.includes("'")) return text;
  return text.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, (s) => `${s[0]}${s[0]}`);
}
