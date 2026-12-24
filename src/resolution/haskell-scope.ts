/**
 * A Haskell name is what Haskell's scope rules say it is (Haskell 2010 report,
 * chapter 5), never a project-wide name match. In order:
 *
 * - a definition a `where`, `let` or `do` around the call holds, which the
 *   extractor read from the syntax tree and recorded on the reference
 *   (haskellLocalOf). A parameter or another bound value never gets here;
 * - the module's own top-level definition;
 * - what an import brings: a name the imported module exports, its own or one
 *   it passes on, that the import's list names or its `hiding` does not.
 *   `M.f` asks only the imports `M` names, and an import is `qualified` or not.
 *
 * A name several modules bring is ambiguous to Haskell too, so it means the
 * index can't tell (an import under `#if`, two modules of one name): no edge.
 *
 * Not followed (missing edges, never wrong ones): a name Template Haskell
 * declares, a foreign import, a pattern synonym, a literate file's module.
 */
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { HASKELL_FAMILY, haskellLocalOf, haskellOwner, haskellTopLevel } from '../extraction/languages/haskell-family';

/** Whether `ref` is a Haskell name that this module alone answers: any but an import's module. */
export function isHaskellNameRef(ref: UnresolvedRef): boolean {
  return HASKELL_FAMILY.has(ref.language) && ref.referenceKind !== 'imports';
}

/** Haskell keeps types and values apart; constructors are values, told from the rest by how they are written. */
type Space = 'value' | 'constructor' | 'type';

const SPACE_OF_KIND: Partial<Record<Node['kind'], Space>> = {
  function: 'value', method: 'value', field: 'value',
  enum_member: 'constructor',
  struct: 'type', trait: 'type', type_alias: 'type',
};

/** The entries of an export or import list. */
interface Entries {
  /** Functions, fields, methods and `pattern P`, each with the qualifier it is written with, or ''. */
  values: Map<string, string>;
  /** Types and classes, each with the members listed with it: `T(A, b)`, all of them for `T(..)`. */
  types: Map<string, { qualifier: string; all: boolean; members: Set<string> }>;
  /** The members any type of the list names. */
  members: Set<string>;
  /** `module M`. */
  modules: Set<string>;
}

interface Import {
  module: string;
  /** What qualifies its names: its alias, else its own name. */
  qualifier: string;
  qualifiedOnly: boolean;
  hiding: boolean;
  /** The names in parentheses; null when it has none, and brings all. */
  entries: Entries | null;
}

interface HaskellFile {
  path: string;
  /** Null for a file without a `module` header, which no file can import. */
  module: string | null;
  /** Null when the module has no export list, and exports all it defines. */
  exports: Entries | null;
  imports: Import[];
  /** By namespace and name, what the file defines at top level, first to last. */
  defines: Map<string, Node[]>;
  /** Every definition by where it starts (`line:column`): a file may hold thousands named `go`. */
  byPlace: Map<string, Node>;
}

interface Memo {
  files: Map<string, HaskellFile>;
  modules: Map<string, HaskellFile[]>;
  exported: Map<string, Node[]>;
  inScope: Map<string, Node[]>;
  /** By name: whether any Haskell file defines it. */
  known: Map<string, boolean>;
}

const memos = new WeakMap<ResolutionContext, Memo>();

/** Dropped with the resolver's other caches: a file's declarations change under a sync. */
export function clearHaskellScopeMemos(context: ResolutionContext): void {
  memos.delete(context);
}

function memoOf(context: ResolutionContext): Memo {
  let memo = memos.get(context);
  if (!memo) memos.set(context, (memo = { files: new Map(), modules: new Map(), exported: new Map(), inScope: new Map(), known: new Map() }));
  return memo;
}

const TOKEN = /\.\.|(?:\p{Lu}[\p{ID_Continue}']*\.)*(?:[\p{L}_][\p{ID_Continue}'#]*|[^\s\p{L}\p{Nd}_"'(),;[\]`{}]+)|[(),]/gu;
const QUALIFIED = /^((?:\p{Lu}[\p{ID_Continue}']*\.)+)(.+)$/su;

/** `M.f` as its qualifier, `M`, and its name; a bare name's qualifier is ''. */
function split(name: string): { qualifier: string; base: string } {
  const parts = QUALIFIED.exec(name);
  return parts ? { qualifier: parts[1]!.slice(0, -1), base: parts[2]! } : { qualifier: '', base: name };
}

/** Reads `(a, T(..), (<+>), module M, type (+), pattern P)`, from its first parenthesis. */
function readEntries(text: string): Entries {
  const found: Entries = { values: new Map(), types: new Map(), members: new Set(), modules: new Set() };
  const tokens = text.match(TOKEN) ?? [];
  let at = 1;
  /** `f`, or the `<+>` of `(<+>)`. */
  const name = (): string | undefined => {
    if (tokens[at] !== '(') return tokens[at++];
    const operator = tokens[at + 1];
    at += 3;
    return operator;
  };
  while (at < tokens.length && tokens[at] !== ')') {
    if (tokens[at] === ',') {
      at++;
      continue;
    }
    const following = tokens[at + 1];
    const keyword = following !== undefined && following !== ',' && following !== ')' ? tokens[at] : undefined;
    if (keyword === 'module') {
      found.modules.add(following!);
      at += 2;
      continue;
    }
    // `type` is only ever a keyword; `pattern` may be a name of its own.
    const marked = keyword === 'type' || keyword === 'pattern';
    if (marked) at++;
    const written = name();
    if (written === undefined) break;
    const { qualifier, base } = split(written);
    const isType = keyword === 'type' || (keyword !== 'pattern' && (/^\p{Lu}/u.test(base) || base.startsWith(':')));
    if (!isType) {
      found.values.set(base, qualifier);
      continue;
    }
    const type = found.types.get(base) ?? { qualifier, all: false, members: new Set<string>() };
    found.types.set(base, type);
    if (tokens[at] !== '(') continue;
    at++;
    while (at < tokens.length && tokens[at] !== ')') {
      if (tokens[at] === ',') at++;
      else if (tokens[at] === '..') {
        type.all = true;
        at++;
      } else {
        const member = name();
        if (member === undefined) break;
        const plain = split(member).base;
        type.members.add(plain);
        found.members.add(plain);
      }
    }
    at++;
  }
  return found;
}

function readImport(node: Node): Import {
  const text = node.signature ?? '';
  const open = text.indexOf('(');
  const head = open < 0 ? text : text.slice(0, open);
  const alias = /\sas\s+([^\s(]+)/.exec(head)?.[1];
  return {
    module: node.name,
    qualifier: alias ?? node.name,
    qualifiedOnly: /\squalified(?:\s|$)/.test(head),
    hiding: /\shiding\s*$/.test(head),
    entries: open < 0 ? null : readEntries(text.slice(open)),
  };
}

function fileOf(path: string, context: ResolutionContext): HaskellFile {
  const { files } = memoOf(context);
  let file = files.get(path);
  if (file) return file;
  file = { path, module: null, exports: null, imports: [], defines: new Map(), byPlace: new Map() };
  files.set(path, file);
  const nodes = context.getNodesInFile(path);
  for (const n of nodes) {
    if (n.kind === 'import') file.imports.push(readImport(n));
    if (n.kind === 'function') file.byPlace.set(`${n.startLine}:${n.startColumn}`, n);
    if (n.kind !== 'namespace' || file.module !== null) continue;
    file.module = n.name;
    const open = n.signature?.indexOf('(') ?? -1;
    if (open >= 0) file.exports = readEntries(n.signature!.slice(open));
  }
  // Prelude is open unless the file imports it itself.
  if (!file.imports.some((i) => i.module === 'Prelude')) {
    file.imports.push({ module: 'Prelude', qualifier: 'Prelude', qualifiedOnly: false, hiding: false, entries: null });
  }
  for (const n of haskellTopLevel(nodes)) {
    const space = SPACE_OF_KIND[n.kind];
    if (!space) continue;
    const key = `${space}\0${n.name}`;
    const same = file.defines.get(key);
    if (same) same.push(n);
    else file.defines.set(key, [n]);
  }
  for (const same of file.defines.values()) same.sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn);
  return file;
}

const defined = (file: HaskellFile, space: Space, name: string): Node[] => file.defines.get(`${space}\0${name}`) ?? [];

/** The type or class a constructor, field or method belongs to. */
function typeOf(n: Node): string | undefined {
  const owner = haskellOwner(n);
  return n.kind === 'function' || !owner ? undefined : owner.slice(owner.lastIndexOf('::') + 2);
}

/** Whether a list names `n`, itself or with its type. */
function lists(entries: Entries, n: Node, space: Space): boolean {
  if (space === 'type') return entries.types.has(n.name);
  if (entries.values.has(n.name)) return true;
  const owner = typeOf(n);
  const type = owner === undefined ? undefined : entries.types.get(owner);
  return type !== undefined && (type.all || type.members.has(n.name));
}

/** The files that declare a module: more than one in a project of several packages. */
function filesOfModule(module: string, context: ResolutionContext): HaskellFile[] {
  const { modules } = memoOf(context);
  let files = modules.get(module);
  if (!files) {
    const paths = new Set<string>();
    for (const n of context.getNodesByQualifiedName(module)) {
      if (n.kind === 'namespace' && HASKELL_FAMILY.has(n.language)) paths.add(n.filePath);
    }
    modules.set(module, (files = [...paths].sort().map((p) => fileOf(p, context))));
  }
  return files;
}

/** The module's file nearest the one that imports it; undefined when none is nearer than another. */
function fileOfModule(module: string, from: string, context: ResolutionContext): HaskellFile | undefined {
  const files = filesOfModule(module, context);
  if (files.length < 2) return files[0];
  const near = from.split('/');
  const shared = files.map((f) => {
    const parts = f.path.split('/');
    let n = 0;
    while (n < parts.length - 1 && parts[n] === near[n]) n++;
    return n;
  });
  const most = shared.reduce((a, b) => (a > b ? a : b));
  return shared.indexOf(most) === shared.lastIndexOf(most) ? files[shared.indexOf(most)] : undefined;
}

/** What `name` means to a file that imports all of `file`'s module. */
function exportedAs(file: HaskellFile, space: Space, name: string, context: ResolutionContext): Node[] {
  const own = defined(file, space, name);
  const entries = file.exports;
  if (!entries) return own;
  const { exported } = memoOf(context);
  const key = `${file.path}\0${space}\0${name}`;
  const known = exported.get(key);
  if (known) return known;
  // Two modules that import each other (through an `hs-boot` file) end here.
  exported.set(key, []);
  const found = new Set<Node>();
  if (file.module !== null && entries.modules.has(file.module)) for (const n of own) found.add(n);
  for (const n of own) if (lists(entries, n, space)) found.add(n);
  if (own.length === 0) {
    // Listed and not defined here: passed on, by the name it has in the module.
    const listed = space === 'type' ? entries.types.get(name)?.qualifier : entries.values.get(name);
    if (listed !== undefined) for (const n of imported(file, listed, space, name, context)) found.add(n);
    else if (space !== 'type' && entries.types.size > 0) {
      for (const n of imported(file, '', space, name, context)) if (lists(entries, n, space)) found.add(n);
      for (const [, type] of entries.types) {
        if (type.qualifier === '' || !(type.all || type.members.has(name))) continue;
        for (const n of imported(file, type.qualifier, space, name, context)) if (lists(entries, n, space)) found.add(n);
      }
    }
  }
  // `module M` passes on what the imports `M` names bring unqualified.
  if (entries.modules.size > 0) {
    for (const i of file.imports) {
      if (!i.qualifiedOnly && entries.modules.has(i.qualifier)) for (const n of through(i, file, space, name, context)) found.add(n);
    }
  }
  const all = [...found];
  exported.set(key, all);
  return all;
}

/** What one import brings by `name`. */
function through(i: Import, file: HaskellFile, space: Space, name: string, context: ResolutionContext): Node[] {
  if (i.entries && !i.hiding && !mayList(i.entries, space, name)) return [];
  const from = fileOfModule(i.module, file.path, context);
  if (!from) return [];
  const all = exportedAs(from, space, name, context);
  const { entries } = i;
  if (!entries) return all;
  // `hiding (C)` hides a type and a constructor of the name.
  return i.hiding
    ? all.filter((n) => !lists(entries, n, space) && !(space === 'constructor' && entries.types.has(name)))
    : all.filter((n) => lists(entries, n, space));
}

/** Whether a list can name `name`, as itself or as a member some type lists; says no without a look at the module. */
function mayList(entries: Entries, space: Space, name: string): boolean {
  if (space === 'type') return entries.types.has(name);
  if (entries.values.has(name) || entries.members.has(name)) return true;
  for (const type of entries.types.values()) if (type.all) return true;
  return false;
}

/** What the file's imports bring by `name`, written bare (qualifier '') or as `qualifier.name`. */
function imported(file: HaskellFile, qualifier: string, space: Space, name: string, context: ResolutionContext): Node[] {
  if (!isKnown(name, context)) return [];
  const { inScope } = memoOf(context);
  const key = `${file.path}\0${qualifier}\0${space}\0${name}`;
  let found = inScope.get(key);
  if (!found) {
    const all = new Set<Node>();
    for (const i of file.imports) {
      if (qualifier === '' ? i.qualifiedOnly : i.qualifier !== qualifier) continue;
      for (const n of through(i, file, space, name, context)) all.add(n);
    }
    inScope.set(key, (found = [...all]));
  }
  return found;
}

/** Most names a file uses are a library's: they are ruled out once, not at each of its imports. */
function isKnown(name: string, context: ResolutionContext): boolean {
  const { known } = memoOf(context);
  let is = known.get(name);
  if (is === undefined) {
    is = context.getNodesByName(name).some((n) => HASKELL_FAMILY.has(n.language) && SPACE_OF_KIND[n.kind] !== undefined);
    known.set(name, is);
  }
  return is;
}

function spaceOf(ref: UnresolvedRef): Space {
  if (ref.referenceKind === 'instantiates') return 'constructor';
  return ref.referenceKind === 'calls' ? 'value' : 'type';
}

/** `Point` of `data Point = Point Int` stands for the type, as a class does for its constructor; any other is itself. */
function named(n: Node, context: ResolutionContext): Node {
  if (n.kind !== 'enum_member' || typeOf(n) !== n.name) return n;
  return defined(fileOf(n.filePath, context), 'type', n.name).find((t) => t.qualifiedName === haskellOwner(n)) ?? n;
}

/** The definition a Haskell name means where `ref` writes it, or null. */
export function matchHaskellName(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const file = fileOf(ref.filePath, context);
  const local = haskellLocalOf(ref);
  if (local !== null) {
    const target = file.byPlace.get(local);
    return target?.name === ref.referenceName ? { original: ref, targetNodeId: target.id, confidence: 0.95, resolvedBy: 'exact-match' } : null;
  }
  const { qualifier, base } = split(ref.referenceName);
  const space = spaceOf(ref);
  if (qualifier === '' || qualifier === file.module) {
    // One definition written twice is a field several constructors share, or one under each branch of an `#if`.
    const own = defined(file, space, base)[0];
    if (own) return { original: ref, targetNodeId: named(own, context).id, confidence: 0.95, resolvedBy: 'exact-match' };
  }
  const found = imported(file, qualifier, space, base, context);
  const first = found[0];
  if (!first || found.some((n) => n.filePath !== first.filePath || haskellOwner(n) !== haskellOwner(first))) return null;
  return { original: ref, targetNodeId: named(first, context).id, confidence: 0.95, resolvedBy: 'import' };
}
