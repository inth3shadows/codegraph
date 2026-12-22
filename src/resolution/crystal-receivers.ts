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
 * - a parameter of the calling def, `def m(x : T)`, whose type the extractor
 *   records on the call itself;
 * - an instance variable: the declarations of the first of the class and
 *   its ancestors that types it, `@x : T`, `getter x : T` / `property x :
 *   T`, `def initialize(@x : T)` (which the extractor records on the class,
 *   extraction/crystal-type-record.ts); an untyped one (`getter x`,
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
 * one, from the tree, and it gets no edge, as it marks every call on a name in
 * a def whose header the parser could not read. Nor does a type that is not a
 * plain path (`Logger.class`, `Logger ->`, a union), one the project doesn't
 * declare (`HTTP::Client`), one an `alias` or a type parameter around the
 * declaration names (`class Box(T)`, `forall T`), or one a superclass's
 * namespace declares as well as the lexical scope: silent beats wrong.
 */
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { CRYSTAL_LOCAL_RECEIVER_MARK, recordedCrystalParamType } from '../extraction/import-type-record';
import { readCrystalTypeRecord, type CrystalTypeRecord } from '../extraction/crystal-type-record';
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
/** A type written as a plain constant path, and where it is written: its lookup starts there. */
interface WrittenType {
  path: string;
  absolute: boolean;
  filePath: string;
  line: number;
}

/** A declaration of a type: the type when it is a plain path (else null), and the file it is written in. */
interface Declared {
  type: WrittenType | null;
  filePath: string;
}

const IVAR_TYPES = new WeakMap<ResolutionContext, Map<string, Node | null>>();
const TYPE_RECORDS = new WeakMap<ResolutionContext, Map<string, CrystalTypeRecord>>();
const TYPE_PARAMETERS = new WeakMap<ResolutionContext, Map<string, ReadonlySet<string>>>();

/** Drops what was read of the declarations of a context whose caches are cleared. */
export function clearCrystalReceiverMemos(context: ResolutionContext): void {
  IVAR_TYPES.delete(context);
  TYPE_RECORDS.delete(context);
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
      const param = recordedCrystalParamType(ref);
      if (param !== null) return onInstance(typeNamed(writtenPath(param, ref.filePath, ref.line), context), local[3]!, ref, context);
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
    if (around && typeParametersAround(around.qualifiedName, context).has(first)) return null;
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

/** What the type `decl` records of itself, read once. */
function typeRecord(decl: Node, context: ResolutionContext): CrystalTypeRecord {
  let memo = TYPE_RECORDS.get(context);
  if (!memo) TYPE_RECORDS.set(context, (memo = new Map()));
  let record = memo.get(decl.id);
  if (!record) memo.set(decl.id, (record = readCrystalTypeRecord(decl.signature)));
  return record;
}

/** The declarations of the class, struct, enum or module `qn`: each place that opens it. */
function typesNamed(qn: string, context: ResolutionContext): Node[] {
  return context.getNodesByQualifiedName(qn).filter((n) => n.language === 'crystal' &&
    (n.kind === 'class' || n.kind === 'struct' || n.kind === 'enum' || n.kind === 'module'));
}

/** The type parameters of the namespace `qn` and of those around it (`class Box(T)`). */
function typeParametersAround(qn: string, context: ResolutionContext): ReadonlySet<string> {
  let memo = TYPE_PARAMETERS.get(context);
  if (!memo) TYPE_PARAMETERS.set(context, (memo = new Map()));
  const hit = memo.get(qn);
  if (hit) return hit;
  const names = new Set<string>();
  for (let q = qn; q; q = q.includes('::') ? q.slice(0, q.lastIndexOf('::')) : '') {
    for (const decl of typesNamed(q, context)) for (const p of typeRecord(decl, context).parameters) names.add(p);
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
 * code makes none. An `initialize` the parser could not read may type any
 * variable: where nothing else here does, `@name` has a type no one can
 * name, which an ancestor's declaration says nothing of.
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
  const unread: Declared[] = [];
  for (const decl of typesNamed(owner, context)) {
    if (!isRubyDeclarationVisible(decl, from)) continue;
    const record = typeRecord(decl, context);
    for (const type of record.initialized.get(name) ?? []) {
      out.push({ type: type === null ? null : writtenPath(type, decl.filePath, decl.startLine), filePath: decl.filePath });
    }
    if (record.unreadInitialize) unread.push({ type: null, filePath: decl.filePath });
  }
  return productionFirst(out.length > 0 ? out : unread);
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

/** The index past the group opening at `open`, -1 when it doesn't close. */
function closingParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i + 1;
  }
  return -1;
}

/** A path the extractor recorded, `A::Store` or `::A::Store`, where it is written. */
function writtenPath(path: string, filePath: string, line: number): WrittenType {
  const absolute = path.startsWith('::');
  return { path: absolute ? path.slice(2) : path, absolute, filePath, line };
}

/**
 * The type a type expression names when it is a plain constant path, with
 * type arguments (`Box(Int32)`) or nilable (`Logger?`), and nothing after it
 * but a default value: null for anything else (`Logger.class`, `Logger ->`,
 * `A | B`, `Pointer(A)*`).
 */
function writtenType(text: string, filePath: string, line: number): WrittenType | null {
  const m = /^\s*((?:::)?[A-Z]\w*(?:::[A-Z]\w*)*)/.exec(text);
  if (!m) return null;
  let i = m[0].length;
  if (text[i] === '(') {
    i = closingParen(text, i);
    if (i < 0) return null;
  }
  if (text[i] === '?') i++;
  return /^\s*(?:=(?![=~>])[\s\S]*)?$/.test(text.slice(i)) ? writtenPath(m[1]!, filePath, line) : null;
}
