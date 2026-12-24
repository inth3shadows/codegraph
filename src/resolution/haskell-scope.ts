/**
 * A Haskell name is what Haskell's scope rules say it is (Haskell 2010 report,
 * chapter 5), never a project-wide name match. In order:
 *
 * - a definition a `where`, `let` or `do` around the call holds, which the
 *   extractor read from the syntax tree and recorded on the reference
 *   (haskellLocalOf). A parameter or another bound value never gets here, but
 *   a field a `C{..}` pattern binds does, and is told by C's fields. When C
 *   is none of the project's, any bare name may be one of them: no edge;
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
import { HASKELL_FAMILY, HASKELL_NO_SELECTORS, haskellExtensions, haskellHolds, haskellLocalOf, haskellOwner, haskellTopLevel, haskellWildcardsOf } from '../extraction/languages/haskell-family';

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
  /** Types and classes, each with the members listed with it: `T(A, b)`, all of them for `T(..)`; `alone` when it has no parentheses. */
  types: Map<string, { qualifier: string; alone: boolean; all: boolean; members: Set<string> }>;
  /** The members any type of the list names, and whether one is listed with all of its own. */
  members: Set<string>;
  open: boolean;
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
  /** Every type and class by qualified name; `within` is the instance (`K Int`) that holds an associated data family's. */
  types: Map<string, { name: string; within?: string }>;
  /** Each constructor's fields, by the constructor's id. */
  fields: Map<string, Node[]>;
  /** Whether a field is a function too: not under NoFieldSelectors. */
  selectors: boolean;
}

/**
 * One reading of what a module exports, over modules that may pass on each
 * other's (through an `hs-boot` file): repeated until no answer grows, so that
 * none depends on which module was asked first.
 */
interface Reading {
  found: Map<string, Node[]>;
  /** What this round has asked. */
  asked: Set<string>;
  /** Those still being answered: one asked for again is a cycle. */
  asking: Set<string>;
  cyclic: boolean;
  grew: boolean;
}

interface Memo {
  files: Map<string, HaskellFile>;
  modules: Map<string, HaskellFile[]>;
  exported: Map<string, Node[]>;
  reading: Reading | null;
  inScope: Map<string, Node[]>;
  /** By file, qualifier, namespace and name: a name thousands of records share is looked through once. */
  meant: Map<string, Node | undefined>;
  /** By file and name: the ids of the fields any import brings, by whatever qualifier. */
  fieldsInScope: Map<string, Set<string>>;
  /** By file and constructor: what its `C{..}` binds, or null for one the index can't tell. */
  wildcards: Map<string, Set<string> | null>;
  /** By file, qualifier, name and class: see `reaches`. */
  reached: Map<string, boolean>;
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
  if (!memo) memos.set(context, (memo = { files: new Map(), modules: new Map(), exported: new Map(), reading: null, inScope: new Map(), meant: new Map(), fieldsInScope: new Map(), wildcards: new Map(), reached: new Map(), known: new Map() }));
  return memo;
}

// `..`, all of a type's members, is read as an operator is, so that `...` and `..:` stay whole.
const TOKEN = /(?:\p{Lu}[\p{ID_Continue}']*\.)*(?:[\p{L}_][\p{ID_Continue}'#]*|[^\s\p{L}\p{Nd}_"'(),;[\]`{}]+)|[(),]/gu;
const QUALIFIED = /^((?:\p{Lu}[\p{ID_Continue}']*\.)+)(.+)$/su;

/** `M.f` as its qualifier, `M`, and its name; a bare name's qualifier is ''. */
function split(name: string): { qualifier: string; base: string } {
  const parts = QUALIFIED.exec(name);
  return parts ? { qualifier: parts[1]!.slice(0, -1), base: parts[2]! } : { qualifier: '', base: name };
}

/** Reads `(a, T(..), (<+>), module M, type (+), pattern P)`, from its first parenthesis. */
function readEntries(text: string): Entries {
  const found: Entries = { values: new Map(), types: new Map(), members: new Set(), open: false, modules: new Set() };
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
    const type = found.types.get(base) ?? { qualifier, alone: false, all: false, members: new Set<string>() };
    found.types.set(base, type);
    if (tokens[at] !== '(') {
      type.alone = true;
      continue;
    }
    at++;
    while (at < tokens.length && tokens[at] !== ')') {
      if (tokens[at] === ',') at++;
      else if (tokens[at] === '..') {
        type.all = true;
        found.open = true;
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
  file = { path, module: null, exports: null, imports: [], defines: new Map(), byPlace: new Map(), types: new Map(), fields: new Map(), selectors: true };
  files.set(path, file);
  const nodes = context.getNodesInFile(path);
  for (const n of nodes) {
    if (n.kind === 'import') file.imports.push(readImport(n));
    if (n.kind === 'function') file.byPlace.set(`${n.startLine}:${n.startColumn}`, n);
    if (n.kind !== 'namespace' || file.module !== null) continue;
    file.module = n.name;
    const [exports, option] = n.typeParameters ?? [];
    if (exports) file.exports = readEntries(exports);
    file.selectors = option !== HASKELL_NO_SELECTORS;
  }
  // Without a `module` line there is no node to keep the pragma beside.
  if (file.module === null && nodes.some((n) => n.kind === 'field')) {
    file.selectors = haskellExtensions(context.readFile(path) ?? '').get('FieldSelectors') !== false;
  }
  const instances = new Map(nodes.filter((n) => n.kind === 'class').map((n) => [n.qualifiedName, n.name]));
  for (const n of nodes) {
    if (SPACE_OF_KIND[n.kind] === 'type') file.types.set(n.qualifiedName, { name: n.name, within: instances.get(haskellOwner(n)) });
  }
  // No constructor is written inside another, so a field's is the last to start before it.
  const members = nodes.filter((n) => n.kind === 'enum_member' || n.kind === 'field')
    .sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn || (a.kind === 'field' ? 1 : 0) - (b.kind === 'field' ? 1 : 0));
  let constructor: Node | undefined;
  for (const n of members) {
    if (n.kind === 'enum_member') file.fields.set((constructor = n).id, []);
    else if (constructor && haskellHolds(constructor, n)) file.fields.get(constructor.id)!.push(n);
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

/** The type or class a constructor, field, method or associated type belongs to. */
function typeOf(n: Node, context: ResolutionContext): string | undefined {
  if (n.kind === 'function') return undefined;
  const owner = haskellOwner(n);
  const file = fileOf(n.filePath, context);
  const type = file.types.get(owner);
  if (type) return type.name;
  // By the module's name and not by `::`, which a type's own name may start with a colon beside: `M:::+:`.
  const { module } = file;
  if (module === null) return owner || undefined;
  return owner.startsWith(`${module}::`) ? owner.slice(module.length + 2) : undefined;
}

/** Whether a list names `n`, itself or with its type. */
function lists(entries: Entries, n: Node, space: Space, context: ResolutionContext): boolean {
  if (isListed(entries, n, space)) return true;
  if (!entries.open && !entries.members.has(n.name)) return false;
  const owner = typeOf(n, context);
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
  if (!file.exports) return defined(file, space, name);
  const memo = memoOf(context);
  const key = `${file.path}\0${space}\0${name}`;
  const known = memo.exported.get(key);
  if (known) return known;
  if (memo.reading) return readExported(file, space, name, key, memo.reading, context);
  const reading: Reading = { found: new Map(), asked: new Set(), asking: new Set(), cyclic: false, grew: true };
  memo.reading = reading;
  try {
    while (reading.grew) {
      reading.grew = false;
      reading.asked.clear();
      readExported(file, space, name, key, reading, context);
      if (!reading.cyclic) break;
    }
  } finally {
    memo.reading = null;
  }
  for (const [k, nodes] of reading.found) memo.exported.set(k, nodes);
  return reading.found.get(key)!;
}

function readExported(file: HaskellFile, space: Space, name: string, key: string, reading: Reading, context: ResolutionContext): Node[] {
  const before = reading.found.get(key) ?? [];
  if (reading.asked.has(key)) {
    if (reading.asking.has(key)) reading.cyclic = true;
    return before;
  }
  reading.asked.add(key);
  reading.asking.add(key);
  const found = listed(file, file.exports!, space, name, context);
  reading.asking.delete(key);
  if (found.length > before.length) reading.grew = true;
  reading.found.set(key, found);
  return found;
}

/** What a module's export list passes on by `name`: its own, or an import's. */
function listed(file: HaskellFile, entries: Entries, space: Space, name: string, context: ResolutionContext): Node[] {
  const own = defined(file, space, name);
  const found = new Set<Node>();
  const add = (nodes: Node[]): void => {
    for (const n of nodes) found.add(n);
  };
  // `A.foo` is what the imports `A` names bring, whatever the module defines itself.
  const isOwn = (qualifier: string): boolean => qualifier === '' || qualifier === file.module;

  const itself = space === 'type' ? entries.types.get(name)?.qualifier : entries.values.get(name);
  if (itself !== undefined) add(own.length > 0 && isOwn(itself) ? own : imported(file, itself, space, name, context));

  if (entries.open || entries.members.has(name)) {
    const withType = (n: Node, from: (type: string, qualifier: string) => boolean): boolean => {
      const owner = typeOf(n, context);
      const type = owner === undefined ? undefined : entries.types.get(owner);
      if (type === undefined || !(type.all || type.members.has(name))) return false;
      const { within } = fileOf(n.filePath, context).types.get(haskellOwner(n)) ?? {};
      return within === undefined ? from(owner!, type.qualifier) : isFamily(file, type.qualifier, owner!, within, n, context);
    };
    add(own.filter((n) => withType(n, (_type, qualifier) => isOwn(qualifier))));
    // `T(..)` passes on the members of `T` in scope by any qualifier, `T` being what the list's own names.
    if (isKnown(name, context)) {
      for (const i of file.imports) {
        add(through(i, file, space, name, context).filter((n) => withType(n, (type, qualifier) =>
          !(isOwn(qualifier) && defined(file, 'type', type).length > 0) &&
          imported(file, qualifier, 'type', type, context).some((t) => t.filePath === n.filePath && t.qualifiedName === haskellOwner(n)))));
      }
    }
  }

  // `module M` passes on what is in scope both as `M.x` and as `x`, and all of its own for its own name.
  if (file.module !== null && entries.modules.has(file.module)) add(own);
  if (entries.modules.size > 0 && isKnown(name, context)) {
    for (const i of file.imports) {
      if (!entries.modules.has(i.qualifier)) continue;
      const brought = through(i, file, space, name, context);
      add(i.qualifiedOnly && brought.length > 0 ? brought.filter((n) => imported(file, '', space, name, context).includes(n)) : brought);
    }
  }
  return [...found];
}

/**
 * Whether `type`, as `file` writes it (or exports it, for EXPORTED), is the
 * data family that `n` belongs to, by the instance (`K Int`) that holds it. A
 * family declared in a class is no symbol, so its class stands for it; one the
 * index lacks passes on nothing.
 */
function isFamily(file: HaskellFile, qualifier: Qualifier, type: string, instance: string, n: Node, context: ResolutionContext): boolean {
  const cls = split(instance.split(' ')[0]!);
  const from = fileOf(n.filePath, context);
  const classes = context.getNodesByName(cls.base)
    .filter((c) => c.kind === 'trait' && HASKELL_FAMILY.has(c.language) && reaches(from, cls.qualifier, cls.base, c, context));
  return classes.length === 1 && reaches(file, qualifier, type, classes[0]!, context);
}

/** The qualifier a name is written with, '' for none; or any at all; or no use of the name in the module, but what it exports. */
type Qualifier = string | typeof ANY | typeof EXPORTED;
const ANY = Symbol('any');
const EXPORTED = Symbol('exported');

/** Whether `name`, as `file` writes or exports it, is the class `of` or a family declared in it. */
function reaches(file: HaskellFile, qualifier: Qualifier, name: string, of: Node, context: ResolutionContext): boolean {
  const { reached } = memoOf(context);
  const key = (f: HaskellFile, q: Qualifier, what: string): string =>
    `${f.path}\0${typeof q === 'symbol' ? `*${q.description}` : q}\0${what}\0${of.id}`;
  const known = reached.get(key(file, qualifier, name));
  if (known !== undefined) return known;
  // Modules that import each other are asked again until no more of them say yes.
  const yes = new Set<string>();
  const asked = new Set<string>();
  const asking = new Set<string>();
  let cyclic = false;
  const inScope = (f: HaskellFile, q: Qualifier, what: string): boolean => {
    const k = key(f, q, what);
    if (asked.has(k)) {
      if (asking.has(k)) cyclic = true;
      return yes.has(k);
    }
    asked.add(k);
    asking.add(k);
    if (q === EXPORTED ? exportsIt(f, what) : hasIt(f, q, what)) yes.add(k);
    asking.delete(k);
    return yes.has(k);
  };
  const hasIt = (f: HaskellFile, q: Exclude<Qualifier, typeof EXPORTED>, what: string): boolean => {
    if (f.path === of.filePath && (q === ANY || q === '' || q === f.module)) return true;
    return f.imports.some((i) => {
      if (q === ANY ? false : q === '' ? i.qualifiedOnly : i.qualifier !== q) return false;
      if (i.entries && names(i.entries, what) === i.hiding) return false;
      const from = fileOfModule(i.module, f.path, context);
      return from !== undefined && inScope(from, EXPORTED, what);
    });
  };
  /** Whether a list has `what`, as itself or with its class. */
  const names = (entries: Entries, what: string): boolean => entries.types.has(what) || (what !== of.name && withClass(entries, what));
  const withClass = (entries: Entries, what: string): boolean => {
    const cls = entries.types.get(of.name);
    return cls !== undefined && (cls.all || cls.members.has(what));
  };
  const exportsIt = (f: HaskellFile, what: string): boolean => {
    const { exports } = f;
    if (!exports) return f.path === of.filePath;
    const itself = exports.types.get(what);
    if (itself && inScope(f, itself.qualifier, what)) return true;
    if (what !== of.name && withClass(exports, what) && inScope(f, exports.types.get(of.name)!.qualifier, of.name) && inScope(f, ANY, what)) return true;
    // `module M` passes on what is in scope both as `M.x` and as `x`.
    return [...exports.modules].some((m) => inScope(f, m, what) && inScope(f, '', what));
  };
  let is: boolean;
  let before: number;
  do {
    before = yes.size;
    asked.clear();
    is = inScope(file, qualifier, name);
  } while (cyclic && yes.size > before);
  reached.set(key(file, qualifier, name), is);
  return is;
}

/** What one import brings by `name`. */
function through(i: Import, file: HaskellFile, space: Space, name: string, context: ResolutionContext): Node[] {
  const { entries } = i;
  if (entries && !i.hiding && !mayList(entries, space, name)) return [];
  const from = fileOfModule(i.module, file.path, context);
  if (!from) return [];
  const all = exportedAs(from, space, name, context);
  if (!entries) return all;
  // `hiding (C)` hides a type and a constructor of the name.
  return i.hiding
    ? all.filter((n) => !lists(entries, n, space, context) && !(space === 'constructor' && entries.types.get(name)?.alone))
    : all.filter((n) => lists(entries, n, space, context) && (isListed(entries, n, space) || exportsTypeOf(from, n, context)));
}

/** Whether a list names `n` itself, and not only its type. */
const isListed = (entries: Entries, n: Node, space: Space): boolean => (space === 'type' ? entries.types.has(n.name) : entries.values.has(n.name));

/** Whether the type `file` exports by the name of `n`'s is that very one, so `T(..)` has `n`. */
function exportsTypeOf(file: HaskellFile, n: Node, context: ResolutionContext): boolean {
  const type = typeOf(n, context)!;
  const owner = haskellOwner(n);
  const { within } = fileOf(n.filePath, context).types.get(owner) ?? {};
  const exported = exportedAs(file, 'type', type, context);
  if (within !== undefined) {
    // Without an export list a module passes on all it defines, an instance's part of a family too.
    const passesOnAll = !file.exports && file.path === n.filePath && exported.length === 0;
    return passesOnAll || isFamily(file, EXPORTED, type, within, n, context);
  }
  return exported.length > 0 && exported.every((t) => t.filePath === n.filePath && t.qualifiedName === owner);
}

/** Whether a list can name `name`, as itself or as a member some type lists; says no without a look at the module. */
function mayList(entries: Entries, space: Space, name: string): boolean {
  return (space === 'type' ? entries.types.has(name) : entries.values.has(name)) || entries.members.has(name) || entries.open;
}

/** What the file's imports bring by `name`, written bare (qualifier '') or as `qualifier.name`. */
function imported(file: HaskellFile, qualifier: string, space: Space, name: string, context: ResolutionContext): Node[] {
  if (!isKnown(name, context)) return [];
  const { inScope, reading } = memoOf(context);
  const key = `${file.path}\0${qualifier}\0${space}\0${name}`;
  let found = inScope.get(key);
  if (!found) {
    const all = new Set<Node>();
    for (const i of file.imports) {
      if (qualifier === '' ? i.qualifiedOnly : i.qualifier !== qualifier) continue;
      for (const n of through(i, file, space, name, context)) all.add(n);
    }
    found = [...all];
    // While a module's exports are still being read this may not be all.
    if (!reading) inScope.set(key, found);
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
  if (n.kind !== 'enum_member' || typeOf(n, context) !== n.name) return n;
  return defined(fileOf(n.filePath, context), 'type', n.name).find((t) => t.qualifiedName === haskellOwner(n)) ?? n;
}

/** The one top-level definition a name written in `file` means; undefined when none, or when the index can't tell. */
function meant(file: HaskellFile, qualifier: string, space: Space, name: string, context: ResolutionContext): Node | undefined {
  const memo = memoOf(context).meant;
  const key = `${file.path}\0${qualifier}\0${space}\0${name}`;
  if (!memo.has(key)) memo.set(key, readMeant(file, qualifier, space, name, context));
  return memo.get(key);
}

function readMeant(file: HaskellFile, qualifier: string, space: Space, name: string, context: ResolutionContext): Node | undefined {
  // Where a field is no function, a call is of something else.
  const callable = (nodes: Node[]): Node[] =>
    space === 'value' ? nodes.filter((n) => n.kind !== 'field' || fileOf(n.filePath, context).selectors) : nodes;
  const isField = (n: Node): boolean => n.kind === 'field';
  let found = qualifier === '' || qualifier === file.module ? callable(defined(file, space, name)) : [];
  // A function may have a field's name, or be imported beside it, only under
  // NoFieldSelectors, which a package's settings can turn on as well.
  if (space === 'value' && !found.every(isField)) found = found.filter((n) => !isField(n));
  if (found.every(isField)) {
    const brought = callable(imported(file, qualifier, space, name, context));
    const functions = brought.filter((n) => !isField(n));
    if (functions.length > 0) found = functions;
    else if (found.length === 0) found = brought;
  }
  const first = found[0];
  // One definition written twice is a field several constructors share, or one under each branch of an `#if`.
  return first && found.every((n) => n.filePath === first.filePath && haskellOwner(n) === haskellOwner(first)) ? first : undefined;
}

/** What the pattern `C{..}` binds: the fields of `C` the file has in scope, by whatever qualifier. Null when the index has no such `C`. */
function wildcardBinds(file: HaskellFile, constructor: string, context: ResolutionContext): Set<string> | null {
  const { wildcards } = memoOf(context);
  const key = `${file.path}\0${constructor}`;
  let binds = wildcards.get(key);
  if (binds === undefined) {
    const { qualifier, base } = split(constructor);
    const of = meant(file, qualifier, 'constructor', base, context);
    binds = of ? new Set(fieldsOf(of, context).filter((f) => f.filePath === file.path || fieldsInScope(file, f.name, context).has(f.id)).map((f) => f.name)) : null;
    wildcards.set(key, binds);
  }
  return binds;
}

const fieldsOf = (constructor: Node, context: ResolutionContext): Node[] => fileOf(constructor.filePath, context).fields.get(constructor.id) ?? [];

function fieldsInScope(file: HaskellFile, name: string, context: ResolutionContext): Set<string> {
  const { fieldsInScope: memo } = memoOf(context);
  const key = `${file.path}\0${name}`;
  let ids = memo.get(key);
  if (!ids) {
    ids = new Set();
    for (const i of file.imports) for (const n of through(i, file, 'value', name, context)) if (n.kind === 'field') ids.add(n.id);
    memo.set(key, ids);
  }
  return ids;
}

/** The definition a Haskell name means where `ref` writes it, or null. */
export function matchHaskellName(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const file = fileOf(ref.filePath, context);
  if (haskellWildcardsOf(ref).some((constructor) => wildcardBinds(file, constructor, context)?.has(ref.referenceName) ?? true)) return null;
  const local = haskellLocalOf(ref);
  if (local !== null) {
    const target = file.byPlace.get(local);
    return target?.name === ref.referenceName ? { original: ref, targetNodeId: target.id, confidence: 0.95, resolvedBy: 'exact-match' } : null;
  }
  const { qualifier, base } = split(ref.referenceName);
  const found = meant(file, qualifier, spaceOf(ref), base, context);
  if (!found) return null;
  return { original: ref, targetNodeId: named(found, context).id, confidence: 0.95, resolvedBy: found.filePath === ref.filePath ? 'exact-match' : 'import' };
}
