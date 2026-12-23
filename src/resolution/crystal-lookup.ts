/**
 * Which method a Crystal call reaches, once it is known what it is called on:
 * the one lookup behind a bare call, a call on a typed receiver
 * (./crystal-receivers) and a call on a constant, so that they cannot disagree.
 *
 * Crystal asks a type's owners in one order: the type itself, the modules it
 * mixes in, the last one first, each with its own, then its superclass the
 * same way. On an instance those are the modules it includes; on the type
 * itself (`Foo.m`, a `def self.`, a type's body, the value a variable starts
 * with) its `def self.` methods and the modules it extends. The program comes
 * last, for a bare call alone: a file's own private defs, the top-level ones,
 * those of the modules a top-level `include` mixes in. At each owner,
 *
 * - a def answers only a call it fits (fitOf), by the count and names of what
 *   the call passes and by whether it gives a block; one that doesn't fit is
 *   passed over for the next owner's;
 * - an `abstract def` answers only where none that runs does. A def its owner
 *   itself inherits does not count alone: a type with that owner must define
 *   the method anew, or get it from elsewhere, or it doesn't compile;
 * - a macro is asked for first, on the whole way up, and stops at the first
 *   owner with any def of the name (macroOf).
 *
 * Nothing here says what type an argument has. Where the nearest def that
 * fits restricts a parameter the call fills, or takes something the parser
 * could not read, and an owner after it has one that fits and asks for
 * anything else, which one runs is not known, and the call links nothing. So
 * it does where a type mixes modules in from two files and the answer hangs
 * on which file loads first. Of several overloads of one owner that only the
 * arguments' types tell apart, the first is linked, in the calling file or in
 * the nearest one with any (chosen).
 */
import type { Node } from '../types';
import type { ResolutionContext, UnresolvedRef } from './types';
import { recordedCrystalShape } from '../extraction/import-type-record';
import { CRYSTAL_TAKES_NOTHING, readCrystalShape, readCrystalTakes, type CrystalCallShape, type CrystalParameter, type CrystalTakes } from '../extraction/crystal-call-record';
import { readCrystalTypeRecord } from '../extraction/crystal-type-record';
import { computePathProximity, isRubyDeclarationVisible, rubyConstantQn, rubyMixinsOf, rubyNamespacesNamed, rubyRunOf } from './name-matcher';

/** What a call is made on: an instance of the type `type`, the type itself, or the program (null). */
export interface CrystalSelf {
  type: string | null;
  onType: boolean;
}

/** A method, macro or top-level def, with what it takes. */
interface Def {
  node: Node;
  takes: CrystalTakes;
}

/** One place a call looks: `owner`'s `def self.` methods, or its instance methods. */
interface Side {
  owner: string;
  isStatic: boolean;
}

/** The defs that answer, all of one owner; whether they do whatever the arguments' types are; and what they ask for. */
interface Answer {
  owner: string;
  defs: Def[];
  settled: boolean;
  asks: Set<string>;
}

/** An answer, null for none, or that which one runs can't be told. */
type Outcome = Answer | null | 'unknown';

/** The defs of one name. */
interface Named {
  byOwner: Map<string, Def[]>;
  /** Whether a macro is among them. */
  macros: boolean;
  /**
   * The last names of the types whose defs `byOwner` has wrong: for a `def A::Foo.m`
   * written in Bar, Foo, which lacks it, and Bar, which has it instead.
   */
  outside: Set<string>;
}

interface Memo {
  named: Map<string, Named>;
  orders: Map<string, Side[][]>;
  ancestry: Map<string, Set<string>>;
  answers: Map<string, Outcome>;
  included: Map<string, string[][]> | null;
  topLevel: Map<string, string[][]>;
  makesItself: Map<string, boolean>;
}

const MEMOS = new WeakMap<ResolutionContext, Memo>();

function memoOf(context: ResolutionContext): Memo {
  let memo = MEMOS.get(context);
  if (!memo) {
    MEMOS.set(context, (memo = {
      named: new Map(), orders: new Map(), ancestry: new Map(), answers: new Map(), included: null, topLevel: new Map(), makesItself: new Map(),
    }));
  }
  return memo;
}

/** Drops what was read of the declarations of a context whose caches are cleared. */
export function clearCrystalLookupMemos(context: ResolutionContext): void {
  MEMOS.delete(context);
}

/** The value `make` gives for `key`, made once. */
function once<T>(memo: Map<string, T>, key: string, make: () => T): T {
  let value = memo.get(key);
  if (value === undefined) memo.set(key, (value = make()));
  return value;
}

/** What a call passes, as its reference records it. */
export function crystalShapeOf(ref: UnresolvedRef): CrystalCallShape {
  return readCrystalShape(recordedCrystalShape(ref));
}

/** A bare name read as a call: no arguments, no block. */
export const CRYSTAL_BARE_NAME: CrystalCallShape = {
  positional: 0, names: [], splats: 0, doubleSplats: 0, block: false, onSelf: false, onProgram: false, initializer: false,
};

/** The owner of a top-level def, and of one private to `file`. */
const PROGRAM = '';
const privateTo = (file: string): string => `private ${file}`;

/** The last name of the type a def is written on, `Foo` of `def A::Foo.m`. */
const WRITTEN_ON = /^(?:\w+\s+)*def\s+(?:::)?(?:[A-Z]\w*::)*([A-Z]\w*)\./;
const lastName = (qn: string): string => (qn.includes('::') ? qn.slice(qn.lastIndexOf('::') + 2) : qn);

/** The Crystal defs of the name, by the owner's qualified name, in the order of their files and lines. */
function defsNamed(name: string, context: ResolutionContext): Named {
  return once(memoOf(context).named, name, () => {
    const byOwner = new Map<string, Def[]>();
    let macros = false;
    const outside = new Set<string>();
    const nodes = context.getNodesByName(name)
      .filter((n) => n.language === 'crystal' && (n.kind === 'method' || n.kind === 'property' || n.kind === 'function'))
      .sort((a, b) => (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : a.startLine - b.startLine || a.startColumn - b.startColumn));
    for (const node of nodes) {
      const cut = node.qualifiedName.lastIndexOf('::');
      let owner = cut < 0 ? PROGRAM : node.qualifiedName.slice(0, cut);
      const writtenOn = WRITTEN_ON.exec(node.signature ?? '')?.[1];
      if (writtenOn && writtenOn !== lastName(owner)) outside.add(writtenOn).add(lastName(owner));
      if (node.kind === 'function') {
        // `def Foo.m` at the top of a file is Foo's, and not the program's.
        if (node.isStatic === true) continue;
        owner = node.visibility === 'private' ? privateTo(node.filePath) : PROGRAM;
      } else if (cut < 0) continue;
      const def = { node, takes: node.kind === 'property' ? CRYSTAL_TAKES_NOTHING : readCrystalTakes(node.typeParameters) };
      if (def.takes.form === 'macro') macros = true;
      const defs = byOwner.get(owner);
      if (defs) defs.push(def);
      else byOwner.set(owner, [def]);
    }
    return { byOwner, macros, outside };
  });
}

/** The declarations of the type `qn` that code in `from` runs with, by file, each file's in the order written. */
function openingsOf(qn: string, context: ResolutionContext, from: string): Node[][] {
  const byFile = new Map<string, Node[]>();
  for (const decl of rubyNamespacesNamed(qn, context, 'crystal')) {
    if (!isRubyDeclarationVisible(decl, from)) continue;
    const decls = byFile.get(decl.filePath);
    if (decls) decls.push(decl);
    else byFile.set(decl.filePath, [decl]);
  }
  return [...byFile.values()].map((decls) => decls.sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn));
}

/** At most this many owners are asked, and this many orders of a type's files tried. */
const MAX_OWNERS = 250;
const MAX_ORDERS = 16;

/**
 * The places a call on an instance of `qn`, or on `qn` itself (`onType`),
 * looks, in Crystal's order. A type whose files each mix modules in is asked
 * in the order they load, which nothing here knows: there is one order for
 * each file that could be the last, and an answer must be theirs all.
 */
function ordersOf(qn: string, onType: boolean, context: ResolutionContext, from: string): Side[][] {
  return once(memoOf(context).orders, `${rubyRunOf(from)}\0${onType ? 'type' : ''}\0${qn}`, () => {
    let files = 1;
    const order = (last: number): Side[] => {
      const sides: Side[] = [];
      const seen = new Set<string>();
      const visit = (owner: string, isStatic: boolean): void => {
        const key = `${isStatic ? 'static ' : ''}${owner}`;
        if (seen.has(key) || seen.size >= MAX_OWNERS) return;
        seen.add(key);
        sides.push({ owner, isStatic });
        const openings = openingsOf(owner, context, from).map((decls) => decls.map((d) => rubyMixinsOf(d, context)));
        // A module mixed in again stays where it was; the last new one is asked first.
        const mixed = openings.map((decls) => [...new Set(decls.flatMap((m) => [...(isStatic ? m.extended : m.included)].reverse()))].reverse())
          .filter((modules) => modules.length > 0);
        files = Math.max(files, mixed.length);
        mixed.forEach((_, i) => mixed[(i + last) % mixed.length]!.forEach((module) => visit(module, false)));
        const up = openings.flat().find((m) => m.superclass !== null);
        if (up) visit(up.superclass!, isStatic);
      };
      visit(qn, onType);
      return sides;
    };
    const orders = [order(0)];
    for (let last = 1; last < Math.min(files, MAX_ORDERS); last++) orders.push(order(last));
    return orders;
  });
}

/** The type `qn`, the modules it includes and its superclasses with theirs, nearest first. */
export function crystalAncestry(qn: string, context: ResolutionContext, from: string): Set<string> {
  return once(memoOf(context).ancestry, `${rubyRunOf(from)}\0${qn}`, () => new Set(ordersOf(qn, false, context, from)[0]!.map((s) => s.owner)));
}

/**
 * Whether a call fits what a def takes, as Crystal matches them before it
 * looks at types: null when it doesn't. `asks` is what is left to know, ''
 * for nothing: the restrictions on the parameters the call fills, or all a
 * def takes where the call or the def leaves open which those are. A macro
 * takes any type and block, and counts `*xs` as the one argument it is written.
 */
function fitOf(call: CrystalCallShape, takes: CrystalTakes): { asks: string } | null {
  const macro = takes.form === 'macro';
  // Whether a call the parser could not read gives a block isn't known either.
  let open = false;
  if (!macro && call.positional !== null && takes.block !== call.block) {
    if (takes.block !== null) return null;
    open = true;
  }
  const everything = (): string => JSON.stringify([takes.known, takes.positional, takes.splat, takes.named, takes.doubleSplat, takes.block]);
  if (!takes.known || call.positional === null) return { asks: everything() };
  const { positional, splat, named, doubleSplat } = takes;
  const count = call.positional + (macro ? call.splats + call.doubleSplats : 0);
  const splats = macro ? 0 : call.splats;
  const doubleSplats = macro ? 0 : call.doubleSplats;
  if (count > positional.length && !splat?.name) return null;
  const filled: CrystalParameter[] = positional.slice(0, count);
  if (splat) for (let i = positional.length; i < count; i++) filled.push(splat);
  const given = new Set(call.names);
  let spare = false;
  for (const name of [...call.names].sort()) {
    const i = positional.findIndex((p) => p.name === name);
    const p = i >= 0 ? positional[i] : named.find((q) => q.name === name);
    if (i >= 0 && i < count) return null;
    if (!p && !doubleSplat) return null;
    if (!p) spare = true;
    filled.push(p ?? doubleSplat!);
  }
  for (const p of positional.slice(count)) {
    if (p.optional || given.has(p.name)) continue;
    if (splats === 0 && doubleSplats === 0) return null;
    open = true;
  }
  for (const p of named) {
    if (p.optional || given.has(p.name)) continue;
    if (doubleSplats === 0) return null;
    open = true;
  }
  // `*xs : T` and `**o : T` take at least one, unless T is itself a splat.
  if (!macro && splat?.type && !splat.type.startsWith('*') && count <= positional.length) {
    if (splats === 0) return null;
    open = true;
  }
  if (!macro && doubleSplat?.type && !doubleSplat.type.startsWith('*') && !spare) {
    if (doubleSplats === 0) return null;
    open = true;
  }
  if (open || splats > 0 || doubleSplats > 0) return { asks: everything() };
  if (macro || filled.every((p) => p.type === '')) return { asks: '' };
  return { asks: JSON.stringify(filled.map((p) => p.type)) };
}

/** Of the defs of one owner, those the call fits, as an answer; null for none. */
function answerOf(owner: string, defs: Def[], call: CrystalCallShape): Answer | null {
  const answer: Answer = { owner, defs: [], settled: false, asks: new Set() };
  for (const def of defs) {
    const fit = fitOf(call, def.takes);
    if (!fit) continue;
    answer.defs.push(def);
    answer.asks.add(fit.asks);
    if (fit.asks === '') answer.settled = true;
  }
  return answer.defs.length > 0 ? answer : null;
}

/**
 * The answer after one more owner's: the nearest stands once it is settled,
 * and beside a farther one that asks for nothing else.
 */
function nearest(near: Outcome, far: Outcome): Outcome {
  if (near === null) return far;
  if (near === 'unknown' || near.settled || far === null) return near;
  return far !== 'unknown' && [...far.asks].every((asks) => near.asks.has(asks)) ? near : 'unknown';
}

/** What every order answers; unknown where they differ. */
function agreed(outcomes: Outcome[]): Outcome {
  const [first] = outcomes;
  const owner = (o: Outcome | undefined): string => (o === 'unknown' ? 'unknown' : o ? `= ${o.owner}` : '');
  return outcomes.every((o) => owner(o) === owner(first)) ? first ?? null : 'unknown';
}

/** Whether a def is one that `side` answers with: on the type a `def self.` or a lib's `fun`, which is called as one. */
function onSide(def: Def, isStatic: boolean): boolean {
  return def.takes.form !== 'macro' && (def.node.isStatic === true || def.takes.form === 'fun') === isStatic;
}

/** The defs of one owner that code in `from` runs with. */
function visible(defs: Def[] | undefined, from: string): Def[] {
  return defs?.filter((d) => isRubyDeclarationVisible(d.node, from)) ?? [];
}

/** The key of a call's shape, for the memos. */
function shapeKey(call: CrystalCallShape): string {
  return `${call.positional ?? '?'} ${call.splats} ${call.doubleSplats} ${call.block ? 'b' : ''} ${call.names.join(' ')}`;
}

/** What the type `self` answers itself, before the program is asked. */
function onOwnType(name: string, call: CrystalCallShape, type: string, onType: boolean, context: ResolutionContext, from: string): Outcome {
  const key = `${rubyRunOf(from)}\0def${onType ? ' type' : ''}\0${type}\0${name}\0${shapeKey(call)}`;
  return once(memoOf(context).answers, key, () => {
    const { byOwner } = defsNamed(name, context);
    if (byOwner.size === 0) return null;
    return agreed(ordersOf(type, onType, context, from).map((sides) => {
      let found: Outcome = null;
      let declared: Outcome = null;
      const inherited = new Set<string>();
      let runs = false;
      for (const side of sides) {
        const defs = visible(byOwner.get(side.owner), from).filter((d) => onSide(d, side.isStatic));
        const answer = answerOf(side.owner, defs.filter((d) => d.takes.form !== 'abstract'), call);
        if (answer) {
          found = nearest(found, answer);
          if (!inherited.has(side.owner)) runs = true;
        } else if (defs.length > 0 && found === null) {
          const abstract = answerOf(side.owner, defs, call);
          if (abstract) for (const owner of crystalAncestry(side.owner, context, from)) inherited.add(owner);
          declared ??= abstract;
        }
        if (runs && (found === 'unknown' || found?.settled)) return found;
        // `new` is looked up no farther than a type with an `initialize` of its own.
        if (name === 'new' && defsNamed('initialize', context).byOwner.has(side.owner)) break;
      }
      return runs ? found : declared;
    }));
  });
}

/**
 * The modules a top-level `include` mixes into the program for code in a file
 * `from`, a suite's own only in its runs, each with its ancestry: a list for
 * each file that writes one, in the order Crystal asks them, equal lists once.
 */
function topLevelOwners(context: ResolutionContext, from: string): string[][] {
  const memo = memoOf(context);
  const run = rubyRunOf(from);
  return once(memo.topLevel, run, () => {
    if (!memo.included) {
      memo.included = new Map();
      for (const file of context.getNodesByKind('file')) {
        if (file.language !== 'crystal' || !file.signature) continue;
        const names = readCrystalTypeRecord(file.signature).mixins.filter((m) => m.verb === 'include').map((m) => m.name);
        if (names.length === 0) continue;
        const at = rubyRunOf(file.filePath);
        const lists = memo.included.get(at);
        const list = [...new Set(names)].reverse();
        if (lists) lists.push(list);
        else memo.included.set(at, [list]);
      }
    }
    const lists = [...(memo.included.get('') ?? []), ...(run ? memo.included.get(run) ?? [] : [])];
    const distinct = new Map(lists.map((list) => [list.join(' '), list]));
    return [...distinct.values()].map((list) => [...new Set(list.flatMap((name) =>
      [...crystalAncestry(rubyConstantQn(name.replace(/^::/, ''), '', context, 'crystal'), context, from)]))]);
  });
}

/** What the program answers: a def private to the calling file, a top-level one, one a top-level `include` brings. */
function onProgram(name: string, call: CrystalCallShape, context: ResolutionContext, from: string): Outcome {
  const { byOwner } = defsNamed(name, context);
  if (byOwner.size === 0) return null;
  const runs = (defs: Def[] | undefined, side: (d: Def) => boolean): Def[] => visible(defs, from).filter(side);
  const isDef = (d: Def): boolean => d.takes.form !== 'macro' && d.takes.form !== 'abstract';
  const own = answerOf(PROGRAM, runs(byOwner.get(privateTo(from)), isDef), call);
  if (own?.settled) return own;
  const shared = once(memoOf(context).answers, `${rubyRunOf(from)}\0program\0${name}\0${shapeKey(call)}`, () => {
    const top = answerOf(PROGRAM, runs(byOwner.get(PROGRAM), isDef), call);
    if (top?.settled) return top;
    const mixed = topLevelOwners(context, from).map((owners) => owners.reduce<Outcome>((found, owner) =>
      nearest(found, answerOf(owner, runs(byOwner.get(owner), (d) => isDef(d) && onSide(d, false)), call)), null));
    return nearest(top, agreed(mixed.filter((o) => o !== null)));
  });
  return nearest(own, shared);
}

/**
 * The macro a call means, asked for before any def: up the type's instance
 * ancestry whichever side the call is on (a module a type extends lends it no
 * macro), then of the program. The first owner with a def of the name on the
 * call's side ends the search, whether or not the call fits it.
 */
function macroOf(name: string, call: CrystalCallShape, self: CrystalSelf, bare: boolean, context: ResolutionContext, from: string): Outcome {
  const { byOwner, macros } = defsNamed(name, context);
  if (!macros) return null;
  const isMacro = (d: Def): boolean => d.takes.form === 'macro';
  const asked = (owners: Iterable<string>, isStatic: boolean): Outcome | 'def' => {
    for (const owner of owners) {
      const defs = visible(byOwner.get(owner), from);
      const answer = answerOf(owner, defs.filter(isMacro), call);
      if (answer) return answer.settled ? answer : 'unknown';
      if (defs.some((d) => onSide(d, isStatic))) return 'def';
    }
    return null;
  };
  /** `outcomes` as one, a def's end to the search among them. */
  const all = (outcomes: (Outcome | 'def')[]): Outcome | 'def' =>
    outcomes.length > 0 && outcomes.every((o) => o === 'def') ? 'def'
      : outcomes.includes('def') ? 'unknown' : agreed(outcomes as Outcome[]);
  if (self.type !== null) {
    const found = all(ordersOf(self.type, false, context, from).map((sides) => asked(sides.map((s) => s.owner), self.onType)));
    if (found === 'def') return null;
    if (found || !bare) return found;
  }
  const top = asked([PROGRAM], false);
  if (top === 'def') return null;
  if (top) return top;
  const mixed = all(topLevelOwners(context, from).map((owners) => asked(owners, false)).filter((o) => o !== null));
  if (mixed === 'def') return null;
  const own = asked([privateTo(from)], false);
  return mixed ?? (own === 'def' ? null : own);
}

/** Where a call was found: the owner ('' for the program) and its defs that the call fits. */
export interface CrystalFound {
  owner: string;
  /** Those the call fits, in the order of their files and lines. */
  nodes: Node[];
  /** The one it reaches. */
  node: Node;
}

/**
 * What a call of `name` on `self` reaches, for code in `from`; null for
 * nothing, or for more than one answer. A `bare` call asks the program too,
 * and macros; one on a constant asks macros; one on an instance neither.
 */
export function crystalMethodOf(
  name: string, call: CrystalCallShape, self: CrystalSelf, bare: boolean, context: ResolutionContext, from: string,
): CrystalFound | null {
  let found: Outcome = null;
  if (!call.onSelf && (bare || self.onType)) found = macroOf(name, call, self, bare, context, from);
  if (found === null) {
    if (self.type !== null) found = onOwnType(name, call, self.type, self.onType, context, from);
    const runs = found === null || found === 'unknown' || found.defs.some((d) => d.takes.form !== 'abstract');
    if (bare && !call.onSelf && runs) found = nearest(found, onProgram(name, call, context, from));
  }
  if (found === null || found === 'unknown') return null;
  return { owner: found.owner, nodes: found.defs.map((d) => d.node), node: chosen(found.defs, call, from) };
}

/**
 * Whether the type `qn` may have a `def self.name` the lookup above doesn't
 * find under it, or finds one that isn't its own: one written on it, or on a
 * type it inherits from, elsewhere (`def Foo.m`), one it has written on another
 * type, or one in an opening written from the top, `class ::Foo`.
 */
export function crystalWrittenOutside(name: string, qn: string, context: ResolutionContext, from: string): boolean {
  const { outside } = defsNamed(name, context);
  return ordersOf(qn, true, context, from)[0]!.some(({ owner }) =>
    outside.has(lastName(owner)) || context.getNodesByName(`::${owner}`).some((n) => n.language === 'crystal'));
}

/**
 * Whether `qn.new`, or a `bare` new in its body, can only make a `qn`: no owner
 * asked has a `new`, a def or a macro, and all are in the index, as one that
 * isn't may have it. A bare one is asked of the program as well.
 */
export function crystalMakesItself(qn: string, bare: boolean, context: ResolutionContext, from: string): boolean {
  return once(memoOf(context).makesItself, `${rubyRunOf(from)}\0${bare ? 'bare' : ''}\0${qn}`, () => makesItself(qn, bare, context, from));
}

function makesItself(qn: string, bare: boolean, context: ResolutionContext, from: string): boolean {
  if (crystalWrittenOutside('new', qn, context, from)) return false;
  const { byOwner } = defsNamed('new', context);
  const owners = new Set([...ordersOf(qn, true, context, from)[0]!.map((s) => s.owner), ...crystalAncestry(qn, context, from)]);
  for (const owner of owners) if (byOwner.has(owner) || openingsOf(owner, context, from).length === 0) return false;
  return !bare || ![...byOwner.keys()].some((owner) => owner === PROGRAM || owner.startsWith(privateTo(''))) &&
    !topLevelOwners(context, from).some((mixed) => mixed.some((owner) => byOwner.has(owner)));
}

/** Whether any owner a call on `self` asks before the program has a def or macro of the name, fitting or not. */
export function crystalTypeNames(name: string, self: CrystalSelf, context: ResolutionContext, from: string): boolean {
  if (self.type === null) return false;
  const { byOwner } = defsNamed(name, context);
  return byOwner.size > 0 && ordersOf(self.type, self.onType, context, from)[0]!.some(({ owner, isStatic }) =>
    visible(byOwner.get(owner), from).some((d) => d.takes.form === 'macro' || onSide(d, isStatic)));
}

/**
 * The def linked, of one owner's that a call fits: of those in the calling
 * file, or else in the nearest with one (a helper each of two programs has, a
 * method each platform has), the first, or another there that asks the same of
 * the arguments and that Crystal takes before it. A macro gives way to a later
 * one alone that takes the same; an accessor to a `def` and no other accessor,
 * as the later of the two may be the `setter`.
 */
function chosen(defs: Def[], call: CrystalCallShape, from: string): Node {
  const files = [...new Set(defs.map((d) => d.node.filePath))];
  const near = files.length === 1 || files.includes(from) ? from
    : files.reduce((a, b) => (computePathProximity(from, b) > computePathProximity(from, a) ? b : a));
  const first = defs.find((d) => d.node.filePath === near) ?? defs[0]!;
  const asks = fitOf(call, first.takes)?.asks;
  let best = first;
  for (const d of defs) {
    if (d === best || d.node.filePath !== first.node.filePath || d.takes.form !== first.takes.form || d.node.kind === 'property') continue;
    if (fitOf(call, d.takes)?.asks === asks && isTakenBefore(d.takes, best.takes)) best = d;
  }
  return best.node;
}

/** Whether Crystal takes the overload `later` before `earlier`, written above it, which asks the same of a call. */
function isTakenBefore(later: CrystalTakes, earlier: CrystalTakes): boolean {
  if (later.form === 'macro') return JSON.stringify(later) === JSON.stringify(earlier);
  if (!later.known || !earlier.known) return false;
  // One without `**`, then one without `*`; then by the restrictions, those the call leaves unfilled too.
  if (!later.doubleSplat !== !earlier.doubleSplat) return !later.doubleSplat;
  if (!later.splat !== !earlier.splat) return !later.splat;
  let stricter = false;
  for (let i = 0; i < Math.min(later.positional.length, earlier.positional.length); i++) {
    const [a, b] = [later.positional[i]!.type, earlier.positional[i]!.type];
    if (a !== b && b !== '') return false;
    if (a !== b) stricter = true;
  }
  if (stricter) return true;
  // Then the one whose `*` comes later; of two that differ in none of it, the last written.
  if (later.splat && later.positional.length !== earlier.positional.length) return later.positional.length > earlier.positional.length;
  const rest = (takes: CrystalTakes): string => JSON.stringify([!takes.splat?.name, takes.splat?.type, takes.named.filter((p) => !p.optional)]);
  return rest(later) === rest(earlier);
}
