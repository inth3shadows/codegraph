/**
 * Where a Crystal call lands. One on a receiver — `x.m`, `@x.m`, `getter_name.m`,
 * `A::Store.new.m`, `Foo.m`, `Foo.m1.m` — reaches a method of the type a declaration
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
 *   up the superclasses' `def self.` methods and the modules extended,
 *   never an instance method or a getter;
 * - what a class method called with nothing returns, `App.conf.m`, when its
 *   whole body is a constant its type sets to `T.new` (resultType).
 *
 * A bare call, `m` or `self.m`, is on what the code around it runs on
 * (selfOf). Which method of that type a call reaches, whatever it is written
 * on, is one lookup's to say (./crystal-lookup).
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
import { readCrystalMade, readCrystalResult } from '../extraction/crystal-call-record';
import { constantsNamed, CRYSTAL_CONSTANT_KINDS, innermostNamespace } from './ruby-constant-paths';
import { isRubyDeclarationVisible, isRubySuiteFile, rubyRunOf } from './name-matcher';
import { clearCrystalLookupMemos, CRYSTAL_BARE_NAME, crystalAncestry, crystalMakesItself, crystalMethodOf, crystalShapeOf, crystalTypeNames, crystalWrittenOutside, type CrystalSelf } from './crystal-lookup';

/** A method name as Crystal writes one, `save`, `ready?`, `flush!`, `name=`. */
const METHOD = '[A-Za-z_]\\w*[?!=]?';
/** `new A::B().m`: a call on what `A::B.new(…)` made (the extractor's shape). */
const CONSTRUCTED_CALL = new RegExp(`^new (::)?([A-Z]\\w*(?:::[A-Z]\\w*)*)\\(\\)\\.(${METHOD})$`);
/** `@x.m`. */
const IVAR_CALL = new RegExp(`^@([a-z_]\\w*)\\.(${METHOD})$`);
/** `x.m`, `self.x.m`. Group 1 is `self.`. */
const NAME_CALL = new RegExp(`^(self\\.)?([a-z_]\\w*)\\.(${METHOD})$`);
/** `m`. */
const BARE_CALL = new RegExp(`^${METHOD}$`);
/** `Foo.m`, `::A::B.m`. */
const CONSTANT_CALL = new RegExp(`^(::)?([A-Z]\\w*(?:::[A-Z]\\w*)*)\\.(${METHOD})$`);
/** `Foo.m1.m2`: a call on what a class method, called with nothing, returns. */
const RESULT_CALL = new RegExp(`^(::)?([A-Z]\\w*(?:::[A-Z]\\w*)*)\\.(${METHOD})\\.(${METHOD})$`);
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
const RESULT_TYPES = new WeakMap<ResolutionContext, Map<string, Node | null>>();
/** What a lookup of a type by its path found, each step of one read once: a type may be reopened as often as it has members. */
interface PathMemo {
  types: Map<string, Node | null>;
  /** '' for nothing found. */
  inside: Map<string, string | null>;
  ofOneFile: Map<string, Node | null>;
}
const PATHS = new WeakMap<ResolutionContext, PathMemo>();
const TYPE_RECORDS = new WeakMap<ResolutionContext, Map<string, CrystalTypeRecord>>();
const TYPE_PARAMETERS = new WeakMap<ResolutionContext, Map<string, ReadonlySet<string>>>();

/** Drops what was read of the declarations of a context whose caches are cleared. */
export function clearCrystalReceiverMemos(context: ResolutionContext): void {
  clearCrystalLookupMemos(context);
  IVAR_TYPES.delete(context);
  RESULT_TYPES.delete(context);
  PATHS.delete(context);
  TYPE_RECORDS.delete(context);
  TYPE_PARAMETERS.delete(context);
}

/**
 * The method a Crystal call reaches (see the file comment), or null for none.
 * Undefined for anything but a Crystal call, and for the one left to the
 * general rules: a bare call in a module's instance method, which runs on
 * whatever includes the module, when the module's own ancestry has no method
 * of the name.
 */
export function matchCrystalCall(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null | undefined {
  if (ref.language !== 'crystal' || ref.referenceKind !== 'calls') return undefined;
  const name = ref.referenceName;
  if (!name.includes('.')) return BARE_CALL.test(name) ? bareCall(ref, context) : undefined;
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
    return onType(owner, true, constant[3]!, ref, context);
  }
  const result = RESULT_CALL.exec(name);
  if (result) {
    const scope = innermostNamespace(ref, context)?.qualifiedName ?? '';
    const owner = typeAt(result[2]!, result[1] !== undefined, scope, ref.filePath, context);
    return owner && onInstance(resultType(owner, result[3]!, ref.filePath, context), result[4]!, ref, context);
  }
  // A receiver of any other shape (a longer chain, a literal, another call's result) has no type here.
  return null;
}

/** What a call of `name` on `type`, or on an instance of it, reaches, as a resolved ref; null for none. */
function onType(type: Node | null, itself: boolean, name: string, ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  if (!type) return null;
  const self = { type: type.qualifiedName, onType: itself };
  const found = crystalMethodOf(name, crystalShapeOf(ref), self, false, context, ref.filePath);
  return found && {
    original: ref, targetNodeId: found.node.id,
    confidence: found.owner === type.qualifiedName ? 0.9 : 0.85,
    resolvedBy: itself ? 'qualified-name' : 'instance-method',
  };
}

function onInstance(type: Node | null, name: string, ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  return onType(type, false, name, ref, context);
}

/** What a bare call, or one on `self`, reaches. */
function bareCall(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null | undefined {
  const name = ref.referenceName;
  const caller = context.getNodeById?.(ref.fromNodeId);
  if (!caller) return null;
  const self = selfOf(ref, caller);
  if (caller.kind === 'method' && !self.onType && !crystalTypeNames(name, self, context, ref.filePath) &&
      context.getNodesByQualifiedName(self.type ?? '').some((n) => n.language === 'crystal' && n.kind === 'module')) return undefined;
  const found = crystalMethodOf(name, crystalShapeOf(ref), self, true, context, ref.filePath);
  return found && { original: ref, targetNodeId: found.node.id, confidence: 0.9, resolvedBy: 'exact-match' };
}

/** The kinds of a type, whose body runs on the type. */
const TYPE_KINDS: ReadonlySet<string> = new Set(['class', 'struct', 'enum', 'module']);

/**
 * What the code of `caller` runs on. A method runs on an instance, and so
 * does an accessor's block. A `def self.` runs on the type, as do its body,
 * its `class_getter`s, and the value a constant, a class variable or an
 * instance variable starts with, `@x : T = m` and `getter x : T = m` alike.
 * A top-level def, a file and a block written in one run on the program, and
 * `::m` is asked of it from anywhere.
 */
function selfOf(ref: UnresolvedRef, caller: Node): CrystalSelf {
  if (crystalShapeOf(ref).onProgram) return { type: null, onType: false };
  if (TYPE_KINDS.has(caller.kind)) return { type: caller.qualifiedName, onType: true };
  const cut = caller.qualifiedName.lastIndexOf('::');
  if (cut < 0 || caller.kind === 'file' || caller.kind === 'function') return { type: null, onType: false };
  const onInstance = caller.isStatic !== true &&
    (caller.kind === 'method' || (caller.kind === 'property' && !crystalShapeOf(ref).initializer));
  return { type: caller.qualifiedName.slice(0, cut), onType: !onInstance };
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
    for (const ancestor of crystalAncestry(around.qualifiedName, context, type.filePath)) {
      if (lexical.has(ancestor)) continue;
      const other = `${ancestor}::${type.path}`;
      if (other !== found.qualifiedName && context.getNodesByQualifiedName(other).some((n) => n.language === 'crystal')) return null;
    }
  }
  return found;
}

/** What a constant path may name: an enum's member hides a type of its name in the enum. */
const PATH_KINDS: ReadonlySet<string> = new Set([...CRYSTAL_CONSTANT_KINDS, 'enum_member']);

/** What the project declares as the constant `qn`, for code in `from`. */
function constantsAt(qn: string, from: string, context: ResolutionContext): Node[] {
  return context.getNodesByQualifiedName(qn).filter((n) => n.language === 'crystal' && PATH_KINDS.has(n.kind) && isRubyDeclarationVisible(n, from));
}

/** The type `qn`; null when a top-level `private` one is its root and another file has one of that name, as the two are not one type. */
function oneFilesType(qn: string, context: ResolutionContext): Node | null {
  const root = qn.split('::')[0]!;
  const memo = pathsOf(context).ofOneFile;
  let first = memo.get(root);
  if (first === undefined) {
    const roots = typesNamed(root, context);
    const split = roots.some((n) => n.visibility === 'private') && roots.some((n) => n.filePath !== roots[0]!.filePath);
    memo.set(root, (first = split ? null : roots[0] ?? null));
  }
  return first && (qn === root ? first : typesNamed(qn, context)[0] ?? null);
}

function pathsOf(context: ResolutionContext): PathMemo {
  let memo = PATHS.get(context);
  if (!memo) PATHS.set(context, (memo = { types: new Map(), inside: new Map(), ofOneFile: new Map() }));
  return memo;
}

/**
 * The type a path names for code in the type `scope` ('' for the top level),
 * found as Crystal finds it: its first name in each scope outward, in the
 * scope's own type and then that type's ancestors, and each name after it in
 * the type found and its ancestors. Null when that is no type the project
 * declares (an `alias`, a constant, a type parameter), or nothing, or when two
 * ancestors have the name: which comes first may hang on which file loads first.
 */
function typeAt(path: string, absolute: boolean, scope: string, from: string, context: ResolutionContext): Node | null {
  const memo = pathsOf(context).types;
  const key = `${rubyRunOf(from)}\0${absolute ? '::' : scope}\0${path}`;
  let type = memo.get(key);
  if (type === undefined) memo.set(key, (type = findType(path, absolute, scope, from, context)));
  return type;
}

function findType(path: string, absolute: boolean, scope: string, from: string, context: ResolutionContext): Node | null {
  const [first, ...rest] = path.split('::') as [string, ...string[]];
  if (!absolute && typeParametersAround(scope, context).has(first)) return null;
  /** The qualified name of what `name` is in `owner` or an ancestor; null for two ancestors', undefined for none. */
  const inside = (owner: string, name: string): string | null | undefined => {
    const memo = pathsOf(context).inside;
    const key = `${rubyRunOf(from)}\0${owner}\0${name}`;
    let found = memo.get(key);
    if (found === undefined) {
      const seen = look(owner, name);
      memo.set(key, (found = seen === undefined ? '' : seen));
    }
    return found === '' ? undefined : found;
  };
  const look = (owner: string, name: string): string | null | undefined => {
    if (!owner) return constantsAt(name, from, context).length > 0 ? name : undefined;
    const [own, ...inherited] = [...crystalAncestry(owner, context, from)].map((q) => `${q}::${name}`)
      .filter((q, i) => i === 0 || constantsAt(q, from, context).length > 0);
    if (constantsAt(own!, from, context).length > 0) return own;
    return inherited.length > 1 ? null : inherited[0];
  };
  let found: string | null | undefined;
  for (let q = absolute ? '' : scope; ; q = q.includes('::') ? q.slice(0, q.lastIndexOf('::')) : '') {
    found = inside(q, first);
    if (found !== undefined || !q) break;
  }
  for (const name of rest) found = found && inside(found, name);
  return found && constantsAt(found, from, context).every((n) => TYPE_KINDS.has(n.kind)) ? oneFilesType(found, context) : null;
}

/**
 * The class of what `owner.name` returns, called with nothing (`App.conf`):
 * the one its body's constant is made from, `X` where `X = Conf.new`. Every def
 * the call may run must give the same class, or it is null, as it is for a def
 * with any other body, whatever type it declares: Crystal only checks that one.
 */
function resultType(owner: Node, name: string, from: string, context: ResolutionContext): Node | null {
  let memo = RESULT_TYPES.get(context);
  if (!memo) RESULT_TYPES.set(context, (memo = new Map()));
  const key = `${rubyRunOf(from)}\0${owner.qualifiedName}\0${name}`;
  let type = memo.get(key);
  if (type === undefined) {
    const found = crystalMethodOf(name, CRYSTAL_BARE_NAME, { type: owner.qualifiedName, onType: true }, false, context, from);
    type = !found || crystalWrittenOutside(name, owner.qualifiedName, context, from) ? null : oneType(found.nodes.map((def) => {
      const path = readCrystalResult(def.typeParameters);
      return path === null ? null : constantType(path, found.owner, from, context);
    }));
    memo.set(key, type);
  }
  return type;
}

/**
 * The class the constant `path`, read in a def of the type `scope`, is made
 * from. The constant must be one the type it is read from declares itself,
 * `scope` for a bare `X`: an outer or inherited one may be shadowed by one that
 * macro code declares, which the index doesn't have. And the class must be one
 * whose `new` makes it.
 */
function constantType(path: string, scope: string, from: string, context: ResolutionContext): Node | null {
  const absolute = path.startsWith('::');
  const names = path.split('::').slice(absolute ? 1 : 0);
  const constant = names.pop()!;
  const owner = names.length > 0 ? typeAt(names.join('::'), absolute, scope, from, context)?.qualifiedName : absolute ? undefined : scope;
  if (!owner) return null;
  return oneType(constantsAt(`${owner}::${constant}`, from, context).map((n) => {
    const made = n.kind === 'constant' ? readCrystalMade(n.typeParameters) : null;
    if (made === null) return null;
    const type = made === '' ? oneFilesType(owner, context)
      : typeAt(made.replace(/^::/, ''), made.startsWith('::'), owner, from, context);
    return type && (type.kind === 'class' || type.kind === 'struct') &&
      crystalMakesItself(type.qualifiedName, made === '', context, from) ? type : null;
  }));
}

/** The type all of them are; null for none, or when one is unknown or they differ. */
function oneType(types: (Node | null)[]): Node | null {
  const [first] = types;
  return first && types.every((t) => t?.qualifiedName === first.qualifiedName) ? first : null;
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
  // Each namespace is read once, however many are written in it.
  const around = qn.includes('::') ? typeParametersAround(qn.slice(0, qn.lastIndexOf('::')), context) : [];
  const names = new Set<string>(around);
  for (const decl of typesNamed(qn, context)) for (const p of typeRecord(decl, context).parameters) names.add(p);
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
  const caller = context.getNodeById?.(ref.fromNodeId);
  const self = caller && selfOf(ref, caller);
  if (!self || self.type === null || self.onType) return null;
  const owner = self.type;
  let memo = IVAR_TYPES.get(context);
  if (!memo) IVAR_TYPES.set(context, (memo = new Map()));
  const key = `${isRubySuiteFile(ref.filePath) ? ref.filePath : ''}\0${owner}\0@${name}`;
  let found = memo.get(key);
  if (found === undefined) {
    found = null;
    for (const qn of crystalAncestry(owner, context, ref.filePath)) {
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
 * The type of the getter `name` called where `ref` is written: of the first
 * of the type around it and its ancestors with a method of the name that
 * takes nothing, as any bare call finds it (crystalMethodOf). Its declared
 * type, or an untyped getter's instance variable's (ivarType); null when that
 * method is a `def`, or the types differ.
 */
function getterType(name: string, ref: UnresolvedRef, context: ResolutionContext): Node | null {
  const caller = context.getNodeById?.(ref.fromNodeId);
  if (!caller) return null;
  const call = { ...CRYSTAL_BARE_NAME, onSelf: ref.referenceName.startsWith('self.') };
  const found = crystalMethodOf(name, call, selfOf(ref, caller), true, context, ref.filePath);
  const kept = productionFirst(found?.nodes ?? []);
  if (kept.length === 0 || kept.some((n) => n.kind !== 'property')) return null;
  const typed: Declared[] = [];
  for (const n of kept) {
    const declared = declaredType(n);
    if (declared !== undefined) typed.push({ type: declared, filePath: n.filePath });
  }
  return typed.length > 0 ? agreed(typed, context) : ivarType(name, ref, context);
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
