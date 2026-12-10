/**
 * `codegraph merge-check`: export, index and summarise the four trees of a
 * merge (base, ours, theirs, and the tree `git merge-tree` writes), then apply
 * the count rule in `merge-check.ts`.
 *
 * Each tree is exported into a fresh private temp directory, indexed with the
 * running engine, reduced to a small summary and deleted. Summaries are cached
 * by tree id and engine fingerprint, so a tree is indexed once per engine
 * build, and the cache never holds source or an index.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { CodeGraph } from '../index';
import { getDatabasePath } from '../db';
import { createDatabase } from '../db/sqlite-adapter';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { blobsOf, exportTree, hasFileAt, isAncestor, isShallow, mergeBases, mergeTrees, readBlob, renamesBetween, resolveCommit, treeOf } from '../sync/merge-tree';
import {
  findLostLinks,
  findMergeBreaks,
  linkKey,
  refKey,
  renameSummary,
  sourceKey,
  withoutFiles,
  type MergeBreak,
  type MergeLink,
  type MergeTrees,
  type TreeSummary,
} from './merge-check';

/** Part of every summary's cache name: a change to what a summary holds must not read older ones. */
const SUMMARY_VERSION = 4;

export interface MergeCheckOptions {
  /** The project inside the repository, when it is not the repository root. */
  projectPath?: string;
  /** Where summaries are kept (default: the user cache directory). */
  cacheDir?: string;
  onProgress?: (message: string) => void;
}

/**
 * - `checked`: the merge was built and compared.
 * - `up-to-date`: theirs is already part of ours; merging changes nothing.
 * - `fast-forward`: ours is part of theirs; the merge is theirs as it stands.
 * - `no-common-history`: the two share no commit, so there is no merge base.
 */
export type MergeCheckStatus = 'checked' | 'up-to-date' | 'fast-forward' | 'no-common-history';

export interface MergeCheckResult {
  status: MergeCheckStatus;
  ours: { ref: string; commit: string };
  theirs: { ref: string; commit: string };
  base: string | null;
  /** Every merge base; with two, the base compared is the tree merging them, as git's own merge uses. */
  bases: string[];
  /** Tree ids of the four trees compared (`checked` only). */
  trees: MergeTrees<string> | null;
  /**
   * Files git could not merge by itself, relative to the project; a conflict at a folder that holds the project
   * is given by its repository path, with a leading '/'. Nothing inside them is reported.
   */
  textualConflicts: string[];
  breaks: MergeBreak[];
  /** Links each side resolved that the merged tree no longer reaches (a route renamed under a client's request, say). */
  lostLinks: MergeLink[];
  /** Trees whose index lost track of files: results may be off, and nothing was cached for them. */
  warnings: string[];
  /**
   * Files a tree could not parse this run in a way the next run may not repeat (a worker that died or ran out
   * of time, a file not read, a grammar not loaded): left out, and their trees not cached. A file that always
   * fails this way is listed every run; it does not change the exit code.
   */
  unparsed: string[];
}

export async function runMergeCheck(
  repoRoot: string,
  oursRef: string,
  theirsRef: string,
  options: MergeCheckOptions = {},
): Promise<MergeCheckResult> {
  const ours = resolveCommit(repoRoot, oursRef);
  const theirs = resolveCommit(repoRoot, theirsRef);
  const result = (status: MergeCheckStatus, base: string | null): MergeCheckResult => ({
    status,
    ours: { ref: oursRef, commit: ours },
    theirs: { ref: theirsRef, commit: theirs },
    base,
    bases: base ? [base] : [],
    trees: null,
    textualConflicts: [],
    breaks: [],
    lostLinks: [],
    warnings: [],
    unparsed: [],
  });
  if (isAncestor(repoRoot, theirs, ours)) return result('up-to-date', theirs);
  if (isAncestor(repoRoot, ours, theirs)) return result('fast-forward', ours);
  const bases = mergeBases(repoRoot, ours, theirs);
  if (bases.length === 0) {
    if (isShallow(repoRoot)) {
      throw new Error(
        `this clone is shallow, so git cannot see whether ${oursRef} and ${theirsRef} share history: fetch it first (git fetch --unshallow, or fetch-depth: 0 in actions/checkout)`,
      );
    }
    return result('no-common-history', null);
  }
  if (bases.length > 2) throw new Error(`${oursRef} and ${theirsRef} have ${bases.length} merge bases; merge-check handles one or two`);

  const merged = mergeTrees(repoRoot, ours, theirs);
  const prefix = projectPrefix(repoRoot, options.projectPath);
  const inProject = (p: string) => !prefix || p.startsWith(`${prefix}/`);
  const relative = (p: string) => (prefix ? p.slice(prefix.length + 1) : p);
  // A conflict at a folder that holds the project is the project's too: one side has a file at that folder's
  // path, which git writes out as `packages~<side>`. A file merely named with a tilde is not one.
  const holdsProject = (p: string, commits: string[]) => {
    const bare = p.replace(/~[^/]*$/, '');
    return !!prefix && (prefix === bare || prefix.startsWith(`${bare}/`)) && commits.some((c) => hasFileAt(repoRoot, c, bare));
  };
  // Two bases (criss-cross merges): git merges them into the base it merges from, so compare against that.
  // Where those two conflict inside the project, git's base holds markers there, and no count taken from it
  // can be trusted.
  const baseMerge = bases.length === 2 ? mergeTrees(repoRoot, bases[0]!, bases[1]!) : null;
  const baseConflicts = (baseMerge?.conflicted ?? []).filter((p) => inProject(p) || holdsProject(p, bases));
  if (baseConflicts.length > 0) {
    throw new Error(
      `${oursRef} and ${theirsRef} have two merge bases that conflict with each other in ${baseConflicts.length} file(s), so there is no base to compare against`,
    );
  }
  const trees: MergeTrees<string> = {
    base: baseMerge ? baseMerge.tree : treeOf(repoRoot, bases[0]!),
    ours: treeOf(repoRoot, ours),
    theirs: treeOf(repoRoot, theirs),
    merged: merged.tree,
  };
  const cacheDir = options.cacheDir ?? defaultCacheDir();
  const summaries = {} as MergeTrees<TreeSummary>;
  const warnings: string[] = [];
  const unparsed = new Set<string>();
  for (const which of ['base', 'ours', 'theirs', 'merged'] as const) {
    const s = await summarizeTree(repoRoot, trees[which], prefix, cacheDir, options.onProgress);
    summaries[which] = s.summary;
    if (s.warning) warnings.push(`${which}: ${s.warning}`);
    for (const f of s.unparsed ?? []) unparsed.add(f);
  }
  const textualConflicts = [
    ...merged.conflicted.filter(inProject).map(relative),
    ...merged.conflicted.filter((p) => !inProject(p) && holdsProject(p, [ours, theirs])).map((p) => `/${p}`),
  ];
  // Which files each side changed, by blob: the same change on both sides counts once, and in a file both
  // changed differently the merged text says what git kept once.
  const blobs = {
    base: blobsOf(repoRoot, trees.base, prefix),
    ours: blobsOf(repoRoot, trees.ours, prefix),
    theirs: blobsOf(repoRoot, trees.theirs, prefix),
    merged: blobsOf(repoRoot, trees.merged, prefix),
  };
  // A file one side renames is counted under the path the merged tree gives it, in every tree: the base and the
  // other side still hold it under the old one. A file renamed into or out of the project is not checked: the
  // other side's version of it lies outside what was indexed.
  const crossing = new Set<string>();
  const renamed = (side: 'ours' | 'theirs') => {
    const out = new Map<string, string>();
    for (const [from, to] of renamesBetween(repoRoot, trees.base, trees[side])) {
      if (inProject(from) && inProject(to)) {
        if (blobs.merged.has(relative(to))) out.set(relative(from), relative(to));
      } else if (inProject(from)) crossing.add(relative(from));
      else if (inProject(to)) crossing.add(relative(to));
    }
    return out;
  };
  const renames = { ours: renamed('ours'), theirs: renamed('theirs') };
  for (const which of ['base', 'ours', 'theirs', 'merged'] as const) summaries[which] = withoutFiles(summaries[which], crossing);
  const both = new Map([...renames.ours, ...renames.theirs]);
  summaries.base = renameSummary(summaries.base, both);
  summaries.ours = renameSummary(summaries.ours, renames.theirs);
  summaries.theirs = renameSummary(summaries.theirs, renames.ours);
  const moveBlobs = (m: Map<string, string>, map: ReadonlyMap<string, string>) =>
    map.size === 0 ? m : new Map([...m].map(([f, id]) => [map.get(f) ?? f, id] as [string, string]));
  blobs.base = moveBlobs(blobs.base, both);
  blobs.ours = moveBlobs(blobs.ours, renames.theirs);
  blobs.theirs = moveBlobs(blobs.theirs, renames.ours);
  const sameChange = new Set<string>();
  const bothChanged = new Set<string>();
  for (const f of new Set([...blobs.ours.keys(), ...blobs.theirs.keys()])) {
    const [b, o, t] = [blobs.base.get(f), blobs.ours.get(f), blobs.theirs.get(f)];
    if (o === t && o !== b) sameChange.add(f);
    else if (o !== b && t !== b) bothChanged.add(f);
  }
  const texts = new Map<string, MergeTrees<string | null>>();
  const textOf = (f: string): MergeTrees<string | null> | null => {
    if (!bothChanged.has(f)) return null;
    if (!texts.has(f)) {
      const read = (id: string | undefined) => (id ? readBlob(repoRoot, id) : null);
      texts.set(f, { base: read(blobs.base.get(f)), ours: read(blobs.ours.get(f)), theirs: read(blobs.theirs.get(f)), merged: read(blobs.merged.get(f)) });
    }
    return texts.get(f)!;
  };
  const ctx = { conflicted: textualConflicts, sameChange, textOf };
  return {
    ...result('checked', bases[0]!),
    bases,
    trees,
    textualConflicts,
    breaks: findMergeBreaks(summaries, ctx),
    lostLinks: findLostLinks(summaries, ctx),
    warnings,
    unparsed: [...unparsed].sort(),
  };
}

/** `dir` relative to the repository, both resolved through symlinks; null when it lies outside. */
function relativeInRepo(repoRoot: string, dir: string): string | null {
  let rel: string;
  try {
    // The native call gives the case the file system stores, where the JS one keeps the case it was given; it
    // fails on some drives (a RAM disk on Windows), where the JS one still answers.
    const real = (p: string) => {
      try {
        return fs.realpathSync.native(p);
      } catch {
        return fs.realpathSync(p);
      }
    };
    rel = path.relative(real(repoRoot), real(dir));
  } catch {
    return null;
  }
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

/** Whether `dir` is inside the repository, however either path is spelled (a symlink, another drive). */
export function projectInRepo(repoRoot: string, dir: string): boolean {
  return relativeInRepo(repoRoot, dir) !== null;
}

/** The project's path inside the repository, with forward slashes; '' for the root. */
function projectPrefix(repoRoot: string, projectPath: string | undefined): string {
  if (!projectPath) return '';
  const rel = relativeInRepo(repoRoot, projectPath);
  if (rel === null) throw new Error(`${projectPath} is not inside ${repoRoot}`);
  return rel;
}

/**
 * Temp directories of the run in progress. An interrupt (Ctrl-C, a CI job
 * cancelled) would skip the `finally` that deletes them, so while any exists a
 * signal deletes them first.
 */
const liveDirs = new Set<string>();
function onSignal(signal: NodeJS.Signals): void {
  for (const dir of liveDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // a file still held open (Windows): leave it, and still exit as interrupted
    }
  }
  liveDirs.clear();
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  process.exit(signal === 'SIGTERM' ? 143 : 130);
}
function trackDir(dir: string): void {
  if (liveDirs.size === 0) {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }
  liveDirs.add(dir);
}
function untrackDir(dir: string): void {
  liveDirs.delete(dir);
  if (liveDirs.size === 0) {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

/** A cached summary as this build writes it; anything else is rebuilt. */
function isSummary(x: unknown): x is TreeSummary {
  const record = (v: unknown, optional = false) =>
    (optional && v === undefined) || (typeof v === 'object' && v !== null && !Array.isArray(v));
  if (!record(x)) return false;
  const s = x as Record<string, unknown>;
  return (
    record(s.unresolved) &&
    record(s.defined) &&
    record(s.lines, true) &&
    record(s.sources, true) &&
    record(s.links, true) &&
    record(s.linkSites, true)
  );
}

export function defaultCacheDir(): string {
  if (process.env.CODEGRAPH_MERGE_CHECK_CACHE) return process.env.CODEGRAPH_MERGE_CHECK_CACHE;
  const base =
    process.platform === 'win32' && process.env.LOCALAPPDATA
      ? process.env.LOCALAPPDATA
      : process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'codegraph', 'merge-check');
}

let fingerprint: string | undefined;

/**
 * Changes whenever the engine does: its version, its extraction version, and
 * the size and time of every file it is built from. A summary made by another
 * build is never read, since resolution changes what is left unresolved.
 */
function engineFingerprint(): string {
  if (fingerprint) return fingerprint;
  const root = path.resolve(__dirname, '..');
  const h = crypto.createHash('sha256');
  let version = '';
  try {
    version = JSON.parse(fs.readFileSync(path.join(root, '..', 'package.json'), 'utf8')).version ?? '';
  } catch {
    // a missing package.json leaves the file walk to tell builds apart
  }
  h.update(`${version}\0${EXTRACTION_VERSION}\0`);
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const st = fs.statSync(full);
        h.update(`${path.relative(root, full)}\0${st.size}\0${st.mtimeMs}\0`);
      }
    }
  };
  walk(root);
  fingerprint = h.digest('hex').slice(0, 16);
  return fingerprint;
}

async function summarizeTree(
  repoRoot: string,
  tree: string,
  prefix: string,
  cacheDir: string,
  onProgress?: (message: string) => void,
): Promise<{ summary: TreeSummary; warning?: string; unparsed?: string[] }> {
  const short = tree.slice(0, 8);
  const scope = prefix ? `-${crypto.createHash('sha256').update(prefix).digest('hex').slice(0, 8)}` : '';
  const cacheFile = path.join(cacheDir, `${tree}${scope}-${engineFingerprint()}-v${SUMMARY_VERSION}.json.gz`);
  try {
    const cached: unknown = JSON.parse(zlib.gunzipSync(fs.readFileSync(cacheFile)).toString('utf8'));
    if (isSummary(cached)) {
      onProgress?.(`using the cached summary of ${short}`);
      return { summary: cached };
    }
  } catch {
    // not cached yet, or unreadable: build it
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-merge-check-'));
  trackDir(root);
  try {
    const work = path.join(root, 'tree');
    fs.mkdirSync(work);
    onProgress?.(`exporting ${short}`);
    exportTree(repoRoot, tree, work, path.join(root, 'index'));
    const projectDir = path.join(work, prefix);
    let summary: TreeSummary = { unresolved: {}, defined: {}, lines: {}, sources: {}, links: {}, linkSites: {} };
    let warning: string | undefined;
    let unparsed: string[] = [];
    // The project path may not be a directory in every tree: a symlink, written out as a file, or a file there.
    const isDirectory = (() => {
      try {
        return fs.lstatSync(projectDir).isDirectory();
      } catch {
        return false;
      }
    })();
    if (isDirectory) {
      // The export holds no symlink, but the index must land inside it whatever the tree holds.
      const realWork = fs.realpathSync(work);
      const realProject = fs.realpathSync(projectDir);
      if (realProject !== realWork && !realProject.startsWith(realWork + path.sep)) {
        throw new Error(`tree ${short}: ${prefix} leads outside the exported tree`);
      }
      // A `.codegraph` committed to the repository is not this engine's (and a branch's lock file or a directory
      // named like the database would stop the index): it goes whole.
      fs.rmSync(path.join(projectDir, '.codegraph'), { recursive: true, force: true });
      onProgress?.(`indexing ${short}`);
      const cg = CodeGraph.initSync(projectDir);
      try {
        const r = await cg.indexAll();
        if (!r.success && r.filesIndexed === 0) {
          throw new Error(`indexing tree ${short} failed: ${r.errors?.[0]?.message ?? 'no files indexed'}`);
        }
        // A file with a syntax error fails the same way every run: its tree is as good as it gets, and is
        // cached. One a worker lost (it died, ran out of memory or time: the failures the engine itself
        // retries), one not read, or one whose grammar did not load may index next time, or may fail the same
        // way every time: it is listed and the tree not kept, and the exit code still comes from what was
        // found. Files the run lost track of are a warning: the check is incomplete.
        const accounted = r.filesIndexed + r.filesSkipped + r.filesErrored;
        unparsed = (r.errors ?? [])
          .filter(
            (e) =>
              e.code === 'read_error' ||
              e.code === 'parser_error' ||
              (e.code === 'parse_error' && /Worker exited|memory access out of bounds|timed out/.test(e.message)),
          )
          .map((e) => e.filePath ?? '(unknown file)');
        const lost = Math.max(0, (r.filesDiscovered ?? accounted) - accounted);
        if (lost > 0) warning = `${lost} file(s) of tree ${short} did not index`;
      } finally {
        cg.close();
      }
      summary = readSummary(getDatabasePath(projectDir));
    }
    // A short index is used once and never kept: a later run indexes the tree again.
    if (!warning && unparsed.length === 0) writeCache(cacheDir, cacheFile, summary);
    return { summary, warning, unparsed };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    untrackDir(root);
  }
}

function readSummary(dbPath: string): TreeSummary {
  const { db } = createDatabase(dbPath, { readOnly: true });
  try {
    const unresolved: Record<string, number> = {};
    const lines: Record<string, number> = {};
    const sources: Record<string, string> = {};
    const refs = db.prepare(
      `SELECT u.file_path AS file, COALESCE(n.kind, 'file') AS kind, COALESCE(n.qualified_name, u.file_path) AS qn,
              u.reference_kind AS rk, u.reference_name AS rn, u.line AS line
         FROM unresolved_refs u LEFT JOIN nodes n ON n.id = u.from_node_id`,
    );
    for (const row of refs.iterate()) {
      const k = refKey(row.file, row.rk, row.rn);
      unresolved[k] = (unresolved[k] ?? 0) + 1;
      const line = Number(row.line);
      if (line > 0 && (lines[k] === undefined || line < lines[k]!)) {
        lines[k] = line;
        sources[k] = sourceKey(row.kind, row.qn);
      }
    }
    // Every resolved link but containment, keyed by source file and target symbol (synthesized ones included:
    // a client's request to a route is one).
    const links: Record<string, number> = {};
    const linkSites: Record<string, { line: number; source: string }> = {};
    const edges = db.prepare(
      `SELECT s.file_path AS sf, s.kind AS sk, s.qualified_name AS sq, e.kind AS ek, e.line AS line,
              t.file_path AS tf, t.kind AS tk, t.qualified_name AS tq, t.name AS tn
         FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
        WHERE e.kind != 'contains'`,
    );
    for (const row of edges.iterate()) {
      // A route by its own name, method and the path it is mounted at (`GET /api/users/:id`): its qualified
      // name keeps only the path written in its file, which two mounted routers share.
      const k = linkKey(row.sf, row.ek, row.tf, row.tk, row.tk === 'route' ? row.tn : row.tq);
      links[k] = (links[k] ?? 0) + 1;
      const line = Number(row.line);
      const site = linkSites[k];
      if (!site || (line > 0 && (site.line <= 0 || line < site.line))) linkSites[k] = { line: line > 0 ? line : 0, source: sourceKey(row.sk, row.sq) };
    }
    const defined: Record<string, number> = {};
    const names = db.prepare(
      `SELECT name, COUNT(*) AS c FROM nodes WHERE kind NOT IN ('file', 'import', 'export', 'parameter') GROUP BY name`,
    );
    for (const row of names.iterate()) defined[row.name] = Number(row.c);
    return { unresolved, defined, lines, sources, links, linkSites };
  } finally {
    db.close();
  }
}

function writeCache(cacheDir: string, cacheFile: string, summary: TreeSummary): void {
  try {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const tmp = `${cacheFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(summary)), { mode: 0o600 });
    fs.renameSync(tmp, cacheFile);
  } catch {
    // a cache that cannot be written only costs the next run an index
  }
}
