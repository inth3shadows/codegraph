/**
 * What the F# extractor reads from the syntax tree that codegraph's own
 * database has no place for — the parameters a declaration has, and what the
 * tree shows where a reference is written — kept in a database of F#'s own,
 * `fsharp.db`, beside `codegraph.db`. The extractor replaces a file's rows each
 * time it reads the file for the index; the resolver reads them.
 *
 * It follows `codegraph.db`: built for one database file, it empties itself
 * when that file is a new one — a full re-index — so it never holds what a
 * file no longer says.
 *
 * Known limit: which `codegraph.db` it was built for is told by the file's
 * inode and creation time, and a copy of the project (its `.codegraph/` with
 * it) is a new file to both. The copy's store reads as out of step, so F#
 * resolution there reads no facts, and its first write empties the store:
 * until the copy is fully re-indexed (`codegraph index`), F# names whose link
 * needs a fact the store held (a call's arguments, a value's stated type)
 * stay unlinked after a sync: an F# name whose site the store lacks links
 * nothing. Edges already in the copied `codegraph.db` are kept until a sync
 * re-resolves them.
 */
import * as fs from 'fs';
import * as path from 'path';
import { createDatabase, type SqliteDatabase } from '../../db/sqlite-adapter';
import { getCodeGraphDir } from '../../directory';

/** Where the grammar places a name. */
export type FsharpPosition =
  /** Applied: `f x`, `b.Add(1)`, `x |> f`, `Tag "a"`. */
  | 'call'
  /** Used as a value: `List.map f`, `Calc.Limit`, `Done`. */
  | 'value'
  /** Where a type is written: an annotation, a field's or case's type, a type argument, `:?`, `:>`. */
  | 'type'
  /** A pattern's head: `| Circle r ->`. */
  | 'pattern'
  /** A record expression: `{ Name = n; Email = e }`. */
  | 'record';

/** A type's path without the counts of its type arguments: ``Repo`1.Items`` → `Repo.Items`. */
export function withoutTypeArguments(path: string): string {
  return path.replace(/`\d+(?=\.|$)/g, '');
}

/** A type as a declaration writes it, as far as overloads are told apart by it. */
export type WrittenType =
  /** `int`, `Repo`, `Map<string, int>`, as a dotted path, with its arguments as they are spelled. `own` when they hold a type variable of the type around it. */
  | { kind: 'name'; name: string; args?: string; own?: true }
  /** `'a` of the member itself: any type. */
  | { kind: 'variable' }
  /** `'T` of the type around it: the one type its value has, which the source does not say here. */
  | { kind: 'own'; name: string }
  /** `int[]`, `int -> int`, `int * string`: no single named type. */
  | { kind: 'compound'; own?: true };

/** What an argument's type is, as far as the tree shows it. */
export type ArgumentType =
  /** A literal's type, or a type an annotation writes. */
  | { kind: 'written'; type: WrittenType }
  /** What a path evaluates to, read by F#'s scope rules: a type, or a value or function whose declaration states its type. */
  | { kind: 'of'; path: string }
  /** Field `index` of the union case written `casePath`, which a pattern binds. */
  | { kind: 'field'; casePath: string; index: number };

export interface FsharpArgument {
  /** Absent when the tree does not show it. */
  type?: ArgumentType;
  /** `size = 2`: the parameter or property named `size`, or an equality when the callee has none. */
  named?: string;
  /** `?size = v`: it is the parameter named `size`, handed its option as it is. */
  option?: true;
}

/** A declared parameter, as a call's arguments are matched against it. */
export interface FsharpParameter {
  name?: string;
  /** Absent when no type is written. */
  type?: WrittenType;
  /** That type as it is spelled, its arguments too: `Map<string, int>`. */
  written?: string;
  /** A call may leave it out: `?b`, `[<Optional>]`. */
  optional: boolean;
  /** It takes any number of trailing arguments: `[<ParamArray>]`. */
  paramArray: boolean;
  /** `[<Out>]`: a call that leaves it out gets its value back beside the result. */
  out?: boolean;
}

/** What the tree shows where an F# reference is written. */
export interface FsharpSite {
  /** The name path as written: `['Calc', 'helper']`, `['_', 'Add']` for a member on an expression. */
  path: string[];
  position: FsharpPosition;
  /** Written on a local value. */
  onValue: boolean;
  /**
   * That value's type when the source states it, or the type the name is written through with type
   * arguments (`Repo<int>.Load`): a path, a generic type's with how many it has (``Repo`1``).
   */
  receiverType?: string;
  /** How many type arguments the name is written with: `Id<int>` 1, a type written bare 0. Absent when the tree does not show it, and for a call written with none. */
  typeArgs?: number;
  /** A call's arguments, in order: `[]` for `f ()`. */
  args?: FsharpArgument[];
  /** A record expression's labels, each a path (`Dom.Customer.Name`). */
  labels?: string[][];
  /** `{ c with … }`: what is copied, and its type when stated. */
  copy?: { type?: string };
  /** `size` of `M(size = 2)`: where the call it may be a named argument of is written. */
  labelOf?: { line: number; column: number; name: string };
}

/** Where a reference is written in its file, and what it is: the key a site is read back by. Two can start at one place (`f x >=. y`). */
export interface SiteKey {
  line: number;
  column: number;
  kind: string;
  name: string;
}

/** What the extractor records for one file. */
export interface FileFacts {
  sites: Array<{ key: SiteKey; site: FsharpSite }>;
  parameters: Array<{ nodeId: string; parameters: FsharpParameter[] }>;
  /** How many type parameters each type of the file, and each member that writes them, has as .NET compiles it (`Box<'T>` 1), and as F# declares it, units of measure included, where the tree shows it. */
  typeParameters: Array<{ nodeId: string; count: number; declared: number }>;
  /** What each type abbreviation stands for, where one name says it: `int` of `type UserId = int`. Also what `type Row = Record` names, a union of one case unless `Record` is a type. */
  abbreviations: Array<{ nodeId: string; target: string }>;
}

/** Raised whenever `TABLES` or what a row means changes: a store of another version holds nothing this one reads. */
const SCHEMA_VERSION = '4';

const META = 'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)';

const TABLES = `
CREATE TABLE IF NOT EXISTS parameters (
  file TEXT NOT NULL, node_id TEXT NOT NULL, idx INTEGER NOT NULL, name TEXT,
  type_kind TEXT, type_name TEXT, type_args TEXT, type_own INTEGER NOT NULL, spelled TEXT, optional INTEGER NOT NULL, param_array INTEGER NOT NULL, is_out INTEGER NOT NULL,
  PRIMARY KEY (node_id, idx)
);
CREATE INDEX IF NOT EXISTS parameters_file ON parameters(file);
CREATE TABLE IF NOT EXISTS parameter_lists (file TEXT NOT NULL, node_id TEXT PRIMARY KEY);
CREATE INDEX IF NOT EXISTS parameter_lists_file ON parameter_lists(file);
CREATE TABLE IF NOT EXISTS sites (
  id INTEGER PRIMARY KEY, file TEXT NOT NULL, line INTEGER NOT NULL, col INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
  path TEXT NOT NULL, position TEXT NOT NULL, on_value INTEGER NOT NULL, receiver_type TEXT, has_args INTEGER NOT NULL,
  is_copy INTEGER NOT NULL, copy_type TEXT, label_line INTEGER, label_col INTEGER, label_name TEXT, type_args INTEGER,
  UNIQUE (file, line, col, kind, name)
);
CREATE TABLE IF NOT EXISTS site_labels (site INTEGER NOT NULL, idx INTEGER NOT NULL, path TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS site_labels_site ON site_labels(site);
CREATE TABLE IF NOT EXISTS site_args (
  site INTEGER NOT NULL, idx INTEGER NOT NULL, named TEXT,
  type_kind TEXT, written_kind TEXT, type_text TEXT, field_index INTEGER, is_option INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS site_args_site ON site_args(site);
CREATE TABLE IF NOT EXISTS type_parameters (file TEXT NOT NULL, node_id TEXT PRIMARY KEY, count INTEGER NOT NULL, declared INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS type_parameters_file ON type_parameters(file);
CREATE TABLE IF NOT EXISTS abbreviations (file TEXT NOT NULL, node_id TEXT PRIMARY KEY, target TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS abbreviations_file ON abbreviations(file);
`;

/** The tables of `TABLES`, and any an earlier version had. */
const TABLE_NAMES = ['parameters', 'parameter_lists', 'sites', 'site_labels', 'site_args', 'type_parameters', 'abbreviations'] as const;

/** Whether the store says it was built for `generation` of `codegraph.db`, by this version of the code. */
function isInStep(db: SqliteDatabase, generation: string | null): boolean {
  const stored = new Map((db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]));
  return stored.get('schema') === SCHEMA_VERSION && stored.get('generation') !== undefined && stored.get('generation') === generation;
}

/**
 * Which `codegraph.db` of `root` is there: the file itself, by its number and
 * when it was created. A full re-index removes the file and builds a new one;
 * a sync or a migration writes into the same file.
 */
function codegraphGeneration(root: string): string | null {
  const stat = fs.statSync(path.join(getCodeGraphDir(root), 'codegraph.db'), { throwIfNoEntry: false, bigint: true });
  return stat ? `${stat.ino}:${stat.birthtimeNs}` : null;
}

/**
 * Keep `facts` as what `file` of the project at `root` holds now, replacing
 * what the store held for it. The store is opened for this one write and
 * closed after it: whichever thread read the file writes its facts before it
 * hands the file's result on, so a resolver never reads a file ahead of them,
 * and no connection outlives the write to hold the directory. Being in step
 * with `codegraph.db` is settled in the same transaction as the write, which
 * takes the write lock first: of the threads that find a new `codegraph.db`
 * together, one empties the store, and the others see that it has.
 */
export function keepFileFacts(root: string, file: string, facts: FileFacts): void {
  const dir = getCodeGraphDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const { db } = createDatabase(path.join(dir, 'fsharp.db'));
  try {
    db.pragma('busy_timeout = 10000');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.exec(META);
    db.transaction(() => {
      const generation = codegraphGeneration(root);
      if (generation !== null && !isInStep(db, generation)) {
        db.exec(TABLE_NAMES.map((t) => `DROP TABLE IF EXISTS ${t};`).join(' '));
        const keep = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
        keep.run('generation', generation);
        keep.run('schema', SCHEMA_VERSION);
      }
      db.exec(TABLES);
      replaceFileFacts(db, file, facts);
    }, { immediate: true })();
  } finally {
    db.close();
  }
}

function replaceFileFacts(db: SqliteDatabase, file: string, facts: FileFacts): void {
  {
    const old = db.prepare('SELECT id FROM sites WHERE file = ?').all(file) as Array<{ id: number }>;
    const dropLabels = db.prepare('DELETE FROM site_labels WHERE site = ?');
    const dropArgs = db.prepare('DELETE FROM site_args WHERE site = ?');
    for (const { id } of old) {
      dropLabels.run(id);
      dropArgs.run(id);
    }
    db.prepare('DELETE FROM sites WHERE file = ?').run(file);
    db.prepare('DELETE FROM parameters WHERE file = ?').run(file);
    db.prepare('DELETE FROM parameter_lists WHERE file = ?').run(file);
    db.prepare('DELETE FROM type_parameters WHERE file = ?').run(file);
    db.prepare('DELETE FROM abbreviations WHERE file = ?').run(file);

    const addAbbreviation = db.prepare('INSERT OR REPLACE INTO abbreviations (file, node_id, target) VALUES (?, ?, ?)');
    for (const { nodeId, target } of facts.abbreviations) addAbbreviation.run(file, nodeId, target);

    const addTypeParameters = db.prepare('INSERT OR REPLACE INTO type_parameters (file, node_id, count, declared) VALUES (?, ?, ?, ?)');
    for (const { nodeId, count, declared } of facts.typeParameters) addTypeParameters.run(file, nodeId, count, declared);

    const addParameter = db.prepare(
      'INSERT OR REPLACE INTO parameters (file, node_id, idx, name, type_kind, type_name, type_args, type_own, spelled, optional, param_array, is_out) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const addParameterList = db.prepare('INSERT OR REPLACE INTO parameter_lists (file, node_id) VALUES (?, ?)');
    for (const { nodeId, parameters } of facts.parameters) {
      addParameterList.run(file, nodeId);
      parameters.forEach((p, idx) => addParameter.run(file, nodeId, idx, p.name ?? null, p.type?.kind ?? null,
        p.type?.kind === 'name' || p.type?.kind === 'own' ? p.type.name : null, p.type?.kind === 'name' ? (p.type.args ?? null) : null,
        (p.type?.kind === 'name' || p.type?.kind === 'compound') && p.type.own ? 1 : 0, p.written ?? null, p.optional ? 1 : 0, p.paramArray ? 1 : 0, p.out ? 1 : 0));
    }

    const addSite = db.prepare(`INSERT OR IGNORE INTO sites (file, line, col, kind, name, path, position, on_value, receiver_type, has_args,
      is_copy, copy_type, label_line, label_col, label_name, type_args) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const addLabel = db.prepare('INSERT INTO site_labels (site, idx, path) VALUES (?, ?, ?)');
    const addArg = db.prepare(
      'INSERT INTO site_args (site, idx, named, type_kind, written_kind, type_text, field_index, is_option) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const { key, site } of facts.sites) {
      const inserted = addSite.run(file, key.line, key.column, key.kind, key.name, joinPath(site.path), site.position, site.onValue ? 1 : 0, site.receiverType ?? null,
        site.args ? 1 : 0, site.copy ? 1 : 0, site.copy?.type ?? null, site.labelOf?.line ?? null, site.labelOf?.column ?? null, site.labelOf?.name ?? null, site.typeArgs ?? null);
      if (inserted.changes === 0) continue;
      const id = Number(inserted.lastInsertRowid);
      (site.labels ?? []).forEach((label, idx) => addLabel.run(id, idx, joinPath(label)));
      (site.args ?? []).forEach((arg, idx) => {
        const t = arg.type;
        addArg.run(id, idx, arg.named ?? null, t?.kind ?? null,
          t?.kind === 'written' ? t.type.kind : null,
          t?.kind === 'written' ? (t.type.kind === 'name' ? t.type.name : null) : t?.kind === 'of' ? t.path : t?.kind === 'field' ? t.casePath : null,
          t?.kind === 'field' ? t.index : null, arg.option ? 1 : 0);
      });
    }
  }
}

/**
 * Run `read` on the store of `root`, opened only for reading, when it is in
 * step with `codegraph.db`; otherwise nothing it holds is trusted, and `read`
 * is not run. Readers never wait for a write: the store is in WAL mode.
 */
function readStore(root: string, read: (db: SqliteDatabase) => void): void {
  const file = path.join(getCodeGraphDir(root), 'fsharp.db');
  if (!fs.existsSync(file)) return;
  const generation = codegraphGeneration(root);
  const { db } = createDatabase(file, { readOnly: true });
  try {
    db.pragma('busy_timeout = 10000');
    if (isInStep(db, generation)) read(db);
  } finally {
    db.close();
  }
}

function writtenType(kind: string | null, name: string | null, args: string | null = null, own = false): WrittenType | undefined {
  switch (kind) {
    case 'name':
      return name === null ? undefined : { kind, name, ...(args !== null ? { args } : {}), ...(own ? { own } : {}) };
    case 'own':
      return name === null ? undefined : { kind, name };
    case 'variable':
      return { kind };
    case 'compound':
      return { kind, ...(own ? { own } : {}) };
    default:
      return undefined;
  }
}

/**
 * A name path as one column: its names one per line. No F# name holds a line
 * break, not even one written in double backticks, so the path reads back whole.
 */
const joinPath = (path: readonly string[]): string => path.join('\n');
const splitPath = (stored: string): string[] => stored.split('\n');

/** How a site is looked up in what `readFileFacts` returns. */
export function siteKeyOf(line: number, column: number, kind: string, name: string): string {
  return `${line}:${column}:${kind}:${name}`;
}

/** What the store holds for `file`. */
export interface StoredFacts {
  /** Its sites, by `siteKeyOf`. */
  sites: Map<string, FsharpSite>;
  /** The parameters of its declarations, by node id: `[]` for one declared `()`, none for one whose parameters the tree does not show. */
  parameters: Map<string, FsharpParameter[]>;
  /** The type parameter count of its types and of the members that write theirs, by node id. */
  typeParameters: Map<string, number>;
  /** The same as F# declares it, units of measure included. */
  declaredTypeParameters: Map<string, number>;
  /** What its type abbreviations stand for, by node id. */
  abbreviations: Map<string, string>;
}

/** What the store holds for `file` (see `StoredFacts`). */
export function readFileFacts(root: string, file: string): StoredFacts {
  const sites = new Map<string, FsharpSite>();
  const parameters = new Map<string, FsharpParameter[]>();
  const typeParameters = new Map<string, number>();
  const declaredTypeParameters = new Map<string, number>();
  const abbreviations = new Map<string, string>();
  readStore(root, (db) => {
    readSites(db, file, sites);
    readParameters(db, file, parameters);
    for (const r of db.prepare('SELECT node_id, count, declared FROM type_parameters WHERE file = ?').all(file) as Array<{ node_id: string; count: number; declared: number }>) {
      typeParameters.set(r.node_id, r.count);
      declaredTypeParameters.set(r.node_id, r.declared);
    }
    for (const r of db.prepare('SELECT node_id, target FROM abbreviations WHERE file = ?').all(file) as Array<{ node_id: string; target: string }>) abbreviations.set(r.node_id, r.target);
  });
  return { sites, parameters, typeParameters, declaredTypeParameters, abbreviations };
}

function readSites(db: SqliteDatabase, file: string, out: Map<string, FsharpSite>): void {
  type SiteRow = { id: number; line: number; col: number; kind: string; name: string; path: string; position: FsharpPosition; on_value: number; receiver_type: string | null;
    has_args: number; is_copy: number; copy_type: string | null; label_line: number | null; label_col: number | null; label_name: string | null; type_args: number | null };
  const rows = db.prepare('SELECT * FROM sites WHERE file = ?').all(file) as SiteRow[];
  if (rows.length === 0) return;
  const labels = db.prepare(`SELECT l.site, l.idx, l.path FROM site_labels l JOIN sites s ON s.id = l.site
    WHERE s.file = ? ORDER BY l.site, l.idx`).all(file) as Array<{ site: number; idx: number; path: string }>;
  const args = db.prepare(`SELECT a.* FROM site_args a JOIN sites s ON s.id = a.site WHERE s.file = ? ORDER BY a.site, a.idx`).all(file) as Array<{
    site: number; idx: number; named: string | null; type_kind: string | null; written_kind: string | null; type_text: string | null; field_index: number | null; is_option: number }>;
  const byId = new Map<number, FsharpSite>();
  for (const r of rows) {
    const site: FsharpSite = {
      path: splitPath(r.path),
      position: r.position,
      onValue: r.on_value === 1,
      ...(r.receiver_type !== null ? { receiverType: r.receiver_type } : {}),
      ...(r.type_args !== null ? { typeArgs: r.type_args } : {}),
      ...(r.has_args === 1 ? { args: [] } : {}),
      ...(r.is_copy === 1 ? { copy: r.copy_type !== null ? { type: r.copy_type } : {} } : {}),
      ...(r.label_line !== null && r.label_col !== null && r.label_name !== null ? { labelOf: { line: r.label_line, column: r.label_col, name: r.label_name } } : {}),
    };
    byId.set(r.id, site);
    out.set(siteKeyOf(r.line, r.col, r.kind, r.name), site);
  }
  for (const l of labels) {
    const site = byId.get(l.site);
    if (site) (site.labels ??= []).push(splitPath(l.path));
  }
  for (const a of args) {
    const site = byId.get(a.site);
    if (!site?.args) continue;
    const written = writtenType(a.written_kind, a.type_text);
    const type: ArgumentType | undefined =
      a.type_kind === 'written' && written ? { kind: 'written', type: written }
        : a.type_kind === 'of' && a.type_text !== null ? { kind: 'of', path: a.type_text }
          : a.type_kind === 'field' && a.type_text !== null && a.field_index !== null ? { kind: 'field', casePath: a.type_text, index: a.field_index }
            : undefined;
    site.args.push({ ...(type ? { type } : {}), ...(a.named !== null ? { named: a.named } : {}), ...(a.is_option === 1 ? { option: true as const } : {}) });
  }
}

/** The parameters of the declarations of `file` the store holds, by node id. */
function readParameters(db: SqliteDatabase, file: string, out: Map<string, FsharpParameter[]>): void {
  const rows = db.prepare('SELECT * FROM parameters WHERE file = ? ORDER BY node_id, idx').all(file) as Array<{
    node_id: string; name: string | null; type_kind: string | null; type_name: string | null; type_args: string | null; type_own: number; spelled: string | null; optional: number; param_array: number; is_out: number }>;
  for (const { node_id } of db.prepare('SELECT node_id FROM parameter_lists WHERE file = ?').all(file) as Array<{ node_id: string }>) out.set(node_id, []);
  for (const r of rows) {
    const type = writtenType(r.type_kind, r.type_name, r.type_args, r.type_own === 1);
    const list = out.get(r.node_id) ?? [];
    list.push({ ...(r.name !== null ? { name: r.name } : {}), ...(type ? { type } : {}), ...(r.spelled !== null ? { written: r.spelled } : {}), optional: r.optional === 1, paramArray: r.param_array === 1, ...(r.is_out === 1 ? { out: true } : {}) });
    out.set(r.node_id, list);
  }
}
