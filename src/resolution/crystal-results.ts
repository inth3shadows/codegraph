/**
 * What a Crystal class method called with nothing returns, for a call on it:
 * `App.conf.go`, where `def self.conf` has a constant for its whole body, set
 * to `T.new(…)`. Then it is a T. The type a def declares is not used: Crystal
 * only checks it, and the call keeps the type of the body.
 *
 * The constant must be of the type that has the method, or of one declared
 * directly in it, and T the constant's own type or one declared directly in
 * that: the shape of a class that keeps its one instance, or of a module that
 * keeps one of its classes'. Those come first wherever Crystal looks a name
 * up. A name from further off may mean a type the index files elsewhere or
 * doesn't have, as one a library's superclass declares.
 *
 * The index also files a type under the path it is written at, where Crystal
 * may mean another (`module Oth; module ::Ns`, a superclass an alias names).
 * That takes a second declaration of the name, so each type here must be the
 * only one of its last name in what the calling file runs with (soleOf). What
 * is reopened through an alias is known by the alias and the type of one path.
 */
import type { Node } from '../types';
import type { ResolutionContext } from './types';
import { readCrystalMade, readCrystalResult } from '../extraction/crystal-call-record';
import { readCrystalTypeRecord } from '../extraction/crystal-type-record';
import { isRubyDeclarationVisible, rubyMixinsOf, rubyRunOf } from './name-matcher';
import {
  CRYSTAL_BARE_NAME, crystalAncestry, crystalMethodOf, defsNamed, onSide, ordersOf, PROGRAM, privateTo, topLevelOwners, visible,
} from './crystal-lookup';

const TYPE_KINDS = ['class', 'struct', 'enum', 'module'] as const;

/** A type that is the only one of its name; `file` is the one it is private to, if any. */
interface Sole {
  type: Node | null;
  file: string | null;
  /** By the file, the last names of the superclass and the mixins an opening names. */
  heads: { file: string; names: string[] }[];
}

interface Memo {
  /** The types and aliases by the last name of their path, and those with a type parameter by its name. */
  names: { types: Map<string, Node[]>; parameters: Map<string, Node[]> } | null;
  /** `names.types` that a run has, by the run and the last name. */
  types: Map<string, Node[]>;
  sole: Map<string, Sole | null>;
  makesItself: Map<string, boolean>;
  results: Map<string, Node | null>;
  constants: Map<string, Node | null>;
  /** By the run, whether an alias has a type of its path; by the run and a method's name, whether a def of it is written on an alias. */
  aliases: Map<string, boolean>;
}

const MEMOS = new WeakMap<ResolutionContext, Memo>();

function memoOf(context: ResolutionContext): Memo {
  let memo = MEMOS.get(context);
  if (!memo) MEMOS.set(context, (memo = { names: null, types: new Map(), sole: new Map(), makesItself: new Map(), results: new Map(), constants: new Map(), aliases: new Map() }));
  return memo;
}

/** Drops what was read of the declarations of a context whose caches are cleared. */
export function clearCrystalResultMemos(context: ResolutionContext): void {
  MEMOS.delete(context);
}

/**
 * The class of what `path.name` returns, written in the type `scope` ('' for
 * the top level) of the file `from`; null for none that is known.
 */
export function crystalResultType(path: string, absolute: boolean, scope: string, name: string, from: string, context: ResolutionContext): Node | null {
  const { results } = memoOf(context);
  const owner = typeAt(path, absolute, scope, from, from, context);
  if (!owner) return null;
  const key = `${rubyRunOf(from)}\0${owner.qualifiedName}\0${name}`;
  let type = results.get(key);
  if (type === undefined) results.set(key, (type = resultOf(owner, name, from, context)));
  return type;
}

/** The last name of the type a def's header declares it returns, when it is a plain path (resultOf in extraction/languages/crystal.ts). */
const DECLARED = /:\s*(?:::)?(?:[A-Z]\w*::)*([A-Z]\w*)\s*$/;

/** Every def the call may run must return the same class, and declare no alias or type parameter: one that is Nil makes it nil. */
function resultOf(owner: Node, name: string, from: string, context: ResolutionContext): Node | null {
  const found = crystalMethodOf(name, CRYSTAL_BARE_NAME, { type: owner.qualifiedName, onType: true }, false, context, from);
  if (!found) return null;
  const type = oneType(found.nodes.map((def) => {
    const path = readCrystalResult(def.typeParameters);
    const declared = DECLARED.exec(def.signature ?? '');
    return path === null || (declared && (isAlias(declared[1]!, from, context) || isParameter(declared[1]!, from, context))) ? null : constantType(path, found.owner, def.filePath, from, context);
  }));
  if (!type) return null;
  // The owners asked for the method up to the one that has it, a macro of the name by the instance side.
  const asked = new Set(crystalAncestry(owner.qualifiedName, context, from));
  for (const sides of ordersOf(owner.qualifiedName, true, context, from)) {
    for (const side of sides) {
      asked.add(side.owner);
      if (side.owner === found.owner) break;
    }
  }
  return areOwn(asked, name, from, context) ? type : null;
}

/**
 * The class the constant `path`, read in a def of the type `scope`, is made
 * from. The constant must be one the type it is read from declares itself: an
 * outer or inherited one may be shadowed by one that macro code declares,
 * which the index doesn't have.
 */
function constantType(path: string, scope: string, file: string, from: string, context: ResolutionContext): Node | null {
  const { constants } = memoOf(context);
  const key = `${rubyRunOf(from)}\0${file}\0${scope}\0${path}`;
  let type = constants.get(key);
  if (type === undefined) constants.set(key, (type = findConstantType(path, scope, file, from, context)));
  return type;
}

function findConstantType(path: string, scope: string, file: string, from: string, context: ResolutionContext): Node | null {
  const absolute = path.startsWith('::');
  const names = path.split('::').slice(absolute ? 1 : 0);
  const constant = names.pop()!;
  const owner = names.length > 0 ? ownType(names.join('::'), absolute, scope, file, from, context)?.qualifiedName : absolute ? undefined : scope;
  if (!owner) return null;
  const declared = context.getNodesByQualifiedName(`${owner}::${constant}`).filter((n) => n.language === 'crystal' && isRubyDeclarationVisible(n, from));
  return oneType(declared.map((n) => {
    const made = n.kind === 'constant' ? readCrystalMade(n.typeParameters) : null;
    if (made === null) return null;
    const type = made === '' ? soleType(owner, n.filePath, from, context)
      : ownType(made.replace(/^::/, ''), made.startsWith('::'), owner, n.filePath, from, context);
    return type && (type.kind === 'class' || type.kind === 'struct') && makesItself(type, made === '' ? n.filePath : null, from, context) ? type : null;
  }));
}

/** The type all of them are; null for none, or when one is unknown or they differ. */
function oneType(types: (Node | null)[]): Node | null {
  const [first] = types;
  return first && types.every((t) => t?.qualifiedName === first.qualifiedName) ? first : null;
}

/**
 * Whether `type.new`, or a bare `new` in its body in the file `bareIn`, can only make a `type`: none
 * of the types asked has a `new`, a def or a macro, and all are in the index, as
 * one that isn't may have it. A bare one is asked of the program as well.
 */
function makesItself(type: Node, bareIn: string | null, from: string, context: ResolutionContext): boolean {
  const { makesItself: memo } = memoOf(context);
  const qn = type.qualifiedName;
  const key = `${rubyRunOf(from)}\0${bareIn ?? ''}\0${qn}`;
  let answer = memo.get(key);
  if (answer === undefined) {
    const { byOwner } = defsNamed('new', context);
    const news = (owner: string) => visible(byOwner.get(owner), from);
    const sides = ordersOf(qn, true, context, from).flat();
    const ancestry = crystalAncestry(qn, context, from);
    answer = areOwn(new Set([...sides.map((s) => s.owner), ...ancestry]), 'new', from, context) &&
      [...ancestry].every((owner) => inheritsFromNear(owner, from, context)) &&
      !sides.some((side) => news(side.owner).some((d) => onSide(d, side.isStatic))) &&
      ![...ancestry].some((owner) => news(owner).some((d) => d.takes.form === 'macro')) &&
      !(bareIn !== null && [PROGRAM, privateTo(bareIn), ...topLevelOwners(context, from).flat()].some((owner) => news(owner).length > 0));
    memo.set(key, answer);
  }
  return answer;
}

/**
 * Whether each superclass and mixin the type `qn` names is found where Crystal
 * looks first, beside the type (a mixin in it, too), or the type is a
 * top-level one. Past that come what the types around inherit, and types a
 * library declares in a namespace the project reopens: `module HTTP; class Kit
 * < Client` is HTTP's, and the index has the project's Client alone.
 */
function inheritsFromNear(qn: string, from: string, context: ResolutionContext): boolean {
  const around = outerOf(qn);
  return !around || typesOf(lastName(qn), from, context).every((n) => {
    const { superclass, included, extended } = rubyMixinsOf(n, context);
    // `class A::B < C` looks C up where it is written, and not in A.
    const written = outerOf(n.name) ? qn.slice(0, -n.name.length).replace(/::$/, '') : around;
    return (superclass === null || !written || outerOf(superclass) === written) &&
      [...included, ...extended].every((m) => m === qn || outerOf(m) === around || outerOf(m) === qn);
  });
}

/**
 * Whether what the index has of a method `name` on the types `owners` is all
 * they have of it, and theirs: each is the only type of its name, and no def
 * of the name is written on one of them from elsewhere, in one of them on
 * another type, or on an alias: what that stands for isn't in the index.
 */
function areOwn(owners: ReadonlySet<string>, name: string, from: string, context: ResolutionContext): boolean {
  const { onNamed } = defsNamed(name, context);
  let file: string | null = null;
  for (const owner of owners) {
    const sole = soleOf(owner, from, context);
    if (!sole?.type || (sole.file !== null && file !== null && sole.file !== file)) return false;
    if (onNamed.get(lastName(owner))?.some((d) => isRubyDeclarationVisible(d.node, from))) return false;
    file ??= sole.file;
  }
  // One private to a file is what a superclass or mixin names in that file alone.
  if (file !== null) {
    const soles = [...owners].map((owner) => ({ last: lastName(owner), sole: soleOf(owner, from, context)! }));
    const kept = new Set(soles.filter((s) => s.sole.file !== null).map((s) => s.last));
    if (soles.some(({ sole }) => sole.heads.some((h) => h.file !== file && h.names.some((n) => kept.has(n))))) return false;
  }
  return !isWrittenOnAlias(name, from, context) && !isAliasReopened(from, context);
}

/** Whether a def `name` may be written on an alias, `alias C2 = C; def C2.new`. */
function isWrittenOnAlias(name: string, from: string, context: ResolutionContext): boolean {
  return onceFor(memoOf(context).aliases, `${rubyRunOf(from)}\0${name}`, () =>
    [...defsNamed(name, context).onNamed.values()].some((defs) => defs.some(({ node, path, topLevel }) => {
      if (!isRubyDeclarationVisible(node, from)) return false;
      if (!isAlias(lastName(path), from, context)) return false;
      // At the top level a type of the very path is the one meant.
      const meant = topLevel ? context.getNodesByQualifiedName(path).filter((n) => n.language === 'crystal' && isRubyDeclarationVisible(n, from)) : [];
      return meant.length === 0 || meant.some((n) => n.kind === 'type_alias');
    })));
}

/**
 * Whether a type is reopened through an alias, `alias C2 = C; class C2`: the
 * index has both, of one path, which `class ::C2` in another type has from its
 * `::` on. A class private to another file is not the alias's.
 */
function isAliasReopened(from: string, context: ResolutionContext): boolean {
  return onceFor(memoOf(context).aliases, rubyRunOf(from), () => {
    for (const last of namesOf(context).types.keys()) {
      if (!isAlias(last, from, context)) continue;
      const types = typesOf(last, from, context);
      const files = new Map<string, Set<string | null>>();
      for (const n of types) {
        if (n.kind === 'type_alias') continue;
        const path = n.qualifiedName.slice(n.qualifiedName.lastIndexOf('::::') + 1).replace(/^:+/, '');
        const file = n.visibility === 'private' ? n.filePath : null;
        const seen = files.get(path);
        if (seen) seen.add(file);
        else files.set(path, new Set([file]));
      }
      if (types.some((a) => a.kind === 'type_alias' && [null, a.filePath].some((file) => files.get(a.qualifiedName)?.has(file)))) return true;
    }
    return false;
  });
}

function onceFor<T>(memo: Map<string, T>, key: string, make: () => T): T {
  let value = memo.get(key);
  if (value === undefined) memo.set(key, (value = make()));
  return value;
}

const lastName = (path: string): string => path.slice(path.lastIndexOf(':') + 1);
const outerOf = (qn: string): string => (qn.includes('::') ? qn.slice(0, qn.lastIndexOf('::')) : '');

/** The types and aliases with the last name `last` that code in `from` runs with. */
function typesOf(last: string, from: string, context: ResolutionContext): Node[] {
  const { types } = memoOf(context);
  const key = `${rubyRunOf(from)}\0${last}`;
  let found = types.get(key);
  if (!found) types.set(key, (found = (namesOf(context).types.get(last) ?? []).filter((n) => isRubyDeclarationVisible(n, from))));
  return found;
}

const isAlias = (last: string, from: string, context: ResolutionContext): boolean =>
  onceFor(memoOf(context).aliases, `${rubyRunOf(from)}\0alias ${last}`, () => typesOf(last, from, context).some((n) => n.kind === 'type_alias'));

const isParameter = (name: string, from: string, context: ResolutionContext): boolean =>
  namesOf(context).parameters.get(name)?.some((n) => isRubyDeclarationVisible(n, from)) === true;

function namesOf(context: ResolutionContext): NonNullable<Memo['names']> {
  const memo = memoOf(context);
  if (!memo.names) {
    memo.names = { types: new Map(), parameters: new Map() };
    const add = (to: Map<string, Node[]>, name: string, n: Node): void => {
      const named = to.get(name);
      if (named) named.push(n);
      else to.set(name, [n]);
    };
    for (const kind of [...TYPE_KINDS, 'type_alias'] as const) {
      for (const n of context.iterateNodesByKind?.(kind) ?? context.getNodesByKind(kind)) {
        if (n.language !== 'crystal') continue;
        add(memo.names.types, lastName(n.name), n);
        if (kind !== 'type_alias') for (const p of readCrystalTypeRecord(n.signature).parameters) add(memo.names.parameters, p, n);
      }
    }
  }
  return memo.names;
}

/**
 * The type `qn`, named in `file`, when nothing else is of its last name, nor of
 * those of the types around it: no other type, alias or constant, and no type
 * parameter. One private to a file is that file's alone.
 */
function soleType(qn: string, file: string, from: string, context: ResolutionContext): Node | null {
  const sole = soleOf(qn, from, context);
  return sole && (sole.file === null || sole.file === file) ? sole.type : null;
}

function soleOf(qn: string, from: string, context: ResolutionContext): Sole | null {
  const memo = memoOf(context).sole;
  const key = `${rubyRunOf(from)}\0${qn}`;
  let sole = memo.get(key);
  if (sole === undefined) memo.set(key, (sole = findSole(qn, from, context)));
  return sole;
}

function findSole(qn: string, from: string, context: ResolutionContext): Sole | null {
  // The types around may be declared nowhere, as for a lone `class App::Conf`.
  const outer = outerOf(qn);
  const around = outer ? soleOf(outer, from, context) : { type: null, file: null, heads: [] };
  const last = lastName(qn);
  const types = typesOf(last, from, context);
  if (!around || isParameter(last, from, context) || types.some((n) => n.qualifiedName !== qn || n.kind === 'type_alias')) return null;
  if (context.getNodesByName(last).some((n) => n.language === 'crystal' && n.kind === 'constant' && isRubyDeclarationVisible(n, from))) return null;
  const heads = types.map((n) => {
    const { superclass, mixins } = readCrystalTypeRecord(n.signature);
    return { file: n.filePath, names: [...(superclass ? [superclass] : []), ...mixins.map((m) => m.name)].map(lastName) };
  });
  if (outer || !types.some((n) => n.visibility === 'private')) return { type: types[0] ?? null, file: around.file, heads };
  const file = types[0]!.filePath;
  return types.every((n) => n.filePath === file) ? { type: types[0]!, file, heads } : null;
}

/**
 * The type a path written in the type `scope` of `file` names: the only one of
 * its last name, when a scope outward or an ancestor of one has the path. In an
 * enum its values come first, and `All` and `None`, which Flags adds.
 */
function typeAt(path: string, absolute: boolean, scope: string, file: string, from: string, context: ResolutionContext): Node | null {
  const qn = typesOf(lastName(path), from, context)[0]?.qualifiedName;
  const type = qn === undefined ? null : soleType(qn, file, from, context);
  if (!type || (absolute && qn !== path) || (!absolute && isEnumValue(scope, path.split('::')[0]!, from, context))) return null;
  if (qn === path) return type;
  for (let q = scope; q; q = outerOf(q)) {
    for (const owner of crystalAncestry(q, context, from)) if (`${owner}::${path}` === qn) return type;
  }
  return null;
}

/** The type a path written in the type `scope` of `file` names, when it is `scope` itself or one declared directly in it. */
function ownType(path: string, absolute: boolean, scope: string, file: string, from: string, context: ResolutionContext): Node | null {
  const type = typeAt(path, absolute, scope, file, from, context);
  return type && (type.qualifiedName === scope || outerOf(type.qualifiedName) === scope) ? type : null;
}

/** Whether code in `scope` may read `name` as a value of the enum `scope`. */
function isEnumValue(scope: string, name: string, from: string, context: ResolutionContext): boolean {
  const has = (qn: string, kind: Node['kind']): boolean =>
    context.getNodesByQualifiedName(qn).some((n) => n.kind === kind && n.language === 'crystal' && isRubyDeclarationVisible(n, from));
  return scope !== '' && (has(`${scope}::${name}`, 'enum_member') || ((name === 'All' || name === 'None') && has(scope, 'enum')));
}
