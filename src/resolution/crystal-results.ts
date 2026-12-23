/**
 * What a Crystal class method called with nothing returns, for a call on it:
 * `App.conf.go`, where `def self.conf` has a constant for its whole body and the
 * constant's type sets it to `T.new(…)`. Then it is a T, and the only fact used
 * of either is what the syntax tree states (extraction/crystal-call-record.ts).
 * The type a def declares is not used: Crystal only checks it, and the call
 * keeps the type of the body.
 *
 * A name is followed only where the index can't have mistaken the type it
 * means. The index files a type under the path it is written at, and Crystal
 * may mean another: an `alias`, a relative or absolute opening inside another
 * type (`module Oth; class Ns::C`), a superclass found through the enclosing
 * type's parent, a type parameter an ancestor binds, a class private to a file.
 * All of those need a second declaration of the name. So each type here (the
 * one called, those asked for the method before it is found, the constant's,
 * the class made and all it inherits) must be the only one of its last name in
 * what the calling file runs with (soleType), or the call links nothing.
 */
import type { Node } from '../types';
import type { ResolutionContext } from './types';
import { readCrystalMade, readCrystalResult } from '../extraction/crystal-call-record';
import { readCrystalTypeRecord } from '../extraction/crystal-type-record';
import { isRubyDeclarationVisible, rubyRunOf } from './name-matcher';
import {
  CRYSTAL_BARE_NAME, CRYSTAL_WRITTEN_ON, crystalAncestry, crystalMethodOf, defsNamed, onSide, ordersOf, PROGRAM, privateTo, topLevelOwners, visible,
} from './crystal-lookup';

const TYPE_KINDS = ['class', 'struct', 'enum', 'module'] as const;

/** A type that is the only one of its name; `file` is the one it is private to, if any. */
interface Sole {
  type: Node | null;
  file: string | null;
}

interface Memo {
  /** The types and aliases by the last name of their path, every type parameter's name, and an enum's values by its last name. */
  names: { types: Map<string, Node[]>; parameters: Set<string>; values: Map<string, Set<string>> } | null;
  /** `names.types` that a run has, by the run and the last name. */
  types: Map<string, Node[]>;
  sole: Map<string, Sole | null>;
  makesItself: Map<string, boolean>;
  results: Map<string, Node | null>;
  constants: Map<string, Node | null>;
}

const MEMOS = new WeakMap<ResolutionContext, Memo>();

function memoOf(context: ResolutionContext): Memo {
  let memo = MEMOS.get(context);
  if (!memo) MEMOS.set(context, (memo = { names: null, types: new Map(), sole: new Map(), makesItself: new Map(), results: new Map(), constants: new Map() }));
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

/** The last name of the type a def's header declares it returns. */
const DECLARED = /:\s*(?:::)?(?:[A-Z]\w*::)*([A-Z]\w*)\s*$/;

/** Every def the call may run must return the same class, and none an alias, as one of Nil makes it nil. */
function resultOf(owner: Node, name: string, from: string, context: ResolutionContext): Node | null {
  const found = crystalMethodOf(name, CRYSTAL_BARE_NAME, { type: owner.qualifiedName, onType: true }, false, context, from);
  if (!found) return null;
  const type = oneType(found.nodes.map((def) => {
    const path = readCrystalResult(def.typeParameters);
    const declared = DECLARED.exec(def.signature ?? '');
    return path === null || (declared && isAlias(declared[1]!, from, context)) ? null : constantType(path, found.owner, def.filePath, from, context);
  }));
  if (!type) return null;
  // The owners asked for the method, up to the one that has it.
  const asked = new Set<string>();
  for (const sides of ordersOf(owner.qualifiedName, true, context, from)) {
    for (const side of sides) {
      asked.add(side.owner);
      if (side.owner === found.owner) break;
    }
  }
  return areOwn(asked, name, owner.filePath, from, context) ? type : null;
}

/**
 * The class the constant `path`, read in a def of the type `scope`, is made
 * from. The constant must be one the type it is read from declares itself,
 * `scope` for a bare `X`: an outer or inherited one may be shadowed by one that
 * macro code declares, which the index doesn't have.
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
  const owner = names.length > 0 ? typeAt(names.join('::'), absolute, scope, file, from, context)?.qualifiedName : absolute ? undefined : scope;
  if (!owner) return null;
  const declared = context.getNodesByQualifiedName(`${owner}::${constant}`).filter((n) => n.language === 'crystal' && isRubyDeclarationVisible(n, from));
  return oneType(declared.map((n) => {
    const made = n.kind === 'constant' ? readCrystalMade(n.typeParameters) : null;
    if (made === null) return null;
    const type = made === '' ? soleType(owner, n.filePath, from, context)
      : typeAt(made.replace(/^::/, ''), made.startsWith('::'), owner, n.filePath, from, context);
    return type && (type.kind === 'class' || type.kind === 'struct') && makesItself(type, made === '', from, context) ? type : null;
  }));
}

/** The type all of them are; null for none, or when one is unknown or they differ. */
function oneType(types: (Node | null)[]): Node | null {
  const [first] = types;
  return first && types.every((t) => t?.qualifiedName === first.qualifiedName) ? first : null;
}

/**
 * Whether `type.new`, or a `bare` new in its body, can only make a `type`: none
 * of the types asked has a `new`, a def or a macro, and all are in the index, as
 * one that isn't may have it. A bare one is asked of the program as well.
 */
function makesItself(type: Node, bare: boolean, from: string, context: ResolutionContext): boolean {
  const { makesItself: memo } = memoOf(context);
  const qn = type.qualifiedName;
  const key = `${rubyRunOf(from)}\0${bare ? 'bare' : ''}\0${qn}`;
  let answer = memo.get(key);
  if (answer === undefined) {
    const { byOwner } = defsNamed('new', context);
    const news = (owner: string) => visible(byOwner.get(owner), from);
    const sides = ordersOf(qn, true, context, from).flat();
    const ancestry = crystalAncestry(qn, context, from);
    answer = areOwn(new Set([...sides.map((s) => s.owner), ...ancestry]), 'new', type.filePath, from, context) &&
      !sides.some((side) => news(side.owner).some((d) => onSide(d, side.isStatic))) &&
      ![...ancestry].some((owner) => news(owner).some((d) => d.takes.form === 'macro')) &&
      !(bare && [PROGRAM, privateTo(type.filePath), ...topLevelOwners(context, from).flat()].some((owner) => news(owner).length > 0));
    memo.set(key, answer);
  }
  return answer;
}

/**
 * Whether what the index has of a method `name` on the types `owners` is all
 * they have of it, and theirs: each is the only type of its name, and no def
 * of the name is written on one of them from elsewhere, in one of them on
 * another type, or on an alias: what that stands for isn't in the index.
 */
function areOwn(owners: ReadonlySet<string>, name: string, file: string, from: string, context: ResolutionContext): boolean {
  for (const owner of owners) if (!soleType(owner, file, from, context)) return false;
  const names = new Set([...owners].map(lastName));
  return defsNamed(name, context).onNamed.every((def) => {
    if (!isRubyDeclarationVisible(def, from)) return true;
    const [, path, on] = CRYSTAL_WRITTEN_ON.exec(def.signature ?? '')! as unknown as [string, string, string];
    const around = lastName(def.qualifiedName.slice(0, Math.max(def.qualifiedName.lastIndexOf('::'), 0)));
    if (on === around) return true;
    if (names.has(on) || names.has(around)) return false;
    // At the top level only an alias of the very path is meant.
    return !typesOf(on, from, context).some((n) => n.kind === 'type_alias' && (around !== '' || n.qualifiedName === path));
  });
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
  typesOf(last, from, context).some((n) => n.kind === 'type_alias');

function namesOf(context: ResolutionContext): NonNullable<Memo['names']> {
  const memo = memoOf(context);
  if (!memo.names) {
    memo.names = { types: new Map(), parameters: new Set(), values: new Map() };
    const { values } = memo.names;
    for (const kind of [...TYPE_KINDS, 'type_alias'] as const) {
      for (const n of context.iterateNodesByKind?.(kind) ?? context.getNodesByKind(kind)) {
        if (n.language !== 'crystal') continue;
        const last = lastName(n.name);
        const named = memo.names.types.get(last);
        if (named) named.push(n);
        else memo.names.types.set(last, [n]);
        if (kind !== 'type_alias') for (const p of readCrystalTypeRecord(n.signature).parameters) memo.names.parameters.add(p);
      }
    }
    for (const n of context.iterateNodesByKind?.('enum_member') ?? context.getNodesByKind('enum_member')) {
      if (n.language !== 'crystal') continue;
      const owner = lastName(outerOf(n.qualifiedName));
      const of = values.get(owner);
      if (of) of.add(n.name);
      else values.set(owner, new Set([n.name]));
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
  const around = outer ? soleOf(outer, from, context) : { type: null, file: null };
  const last = lastName(qn);
  const types = typesOf(last, from, context);
  if (!around || namesOf(context).parameters.has(last) || types.some((n) => n.qualifiedName !== qn || n.kind === 'type_alias')) return null;
  if (context.getNodesByName(last).some((n) => n.language === 'crystal' && n.kind === 'constant' && isRubyDeclarationVisible(n, from))) return null;
  if (outer || !types.some((n) => n.visibility === 'private')) return { type: types[0] ?? null, file: around.file };
  const file = types[0]!.filePath;
  return types.every((n) => n.filePath === file) ? { type: types[0]!, file } : null;
}

/**
 * The type a path written in the type `scope` of `file` names: the only one of
 * its last name, when a scope outward or an ancestor of one has the path. In an
 * enum, a value of a name in the path comes first.
 */
function typeAt(path: string, absolute: boolean, scope: string, file: string, from: string, context: ResolutionContext): Node | null {
  const qn = typesOf(lastName(path), from, context)[0]?.qualifiedName;
  const type = qn === undefined ? null : soleType(qn, file, from, context);
  if (!type || (absolute && qn !== path)) return null;
  const values = absolute ? undefined : namesOf(context).values.get(lastName(scope));
  if (values && path.split('::').some((name) => values.has(name))) return null;
  if (qn === path) return type;
  for (let q = scope; q; q = outerOf(q)) {
    for (const owner of crystalAncestry(q, context, from)) if (`${owner}::${path}` === qn) return type;
  }
  return null;
}
