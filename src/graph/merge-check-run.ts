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
import { blobsOf, exportTree, isAncestor, mergeBase, mergeTrees, readBlob, resolveCommit, treeOf } from '../sync/merge-tree';
import {
  findLostLinks,
  findMergeBreaks,
  linkKey,
  refKey,
  sourceKey,
  type MergeBreak,
  type MergeLink,
  type MergeTrees,
  type TreeSummary,
} from './merge-check';

/** Part of every summary's cache name: a change to what a summary holds must not read older ones. */
const SUMMARY_VERSION = 2;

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
  /** Tree ids of the four trees compared (`checked` only). */
  trees: MergeTrees<string> | null;
  /** Files git could not merge by itself, relative to the project. Nothing inside them is reported. */
  textualConflicts: string[];
  breaks: MergeBreak[];
  /** Links each side resolved that the merged tree no longer reaches (a route renamed under a client's request, say). */
  lostLinks: MergeLink[];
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
    trees: null,
    textualConflicts: [],
    breaks: [],
    lostLinks: [],
  });
  if (isAncestor(repoRoot, theirs, ours)) return result('up-to-date', theirs);
  if (isAncestor(repoRoot, ours, theirs)) return result('fast-forward', ours);
  const base = mergeBase(repoRoot, ours, theirs);
  if (!base) return result('no-common-history', null);

  const merged = mergeTrees(repoRoot, ours, theirs);
  const prefix = projectPrefix(repoRoot, options.projectPath);
  const trees: MergeTrees<string> = {
    base: treeOf(repoRoot, base),
    ours: treeOf(repoRoot, ours),
    theirs: treeOf(repoRoot, theirs),
    merged: merged.tree,
  };
  const cacheDir = options.cacheDir ?? defaultCacheDir();
  const summaries = {} as MergeTrees<TreeSummary>;
  for (const which of ['base', 'ours', 'theirs', 'merged'] as const) {
    summaries[which] = await summarizeTree(repoRoot, trees[which], prefix, cacheDir, options.onProgress);
  }
  const textualConflicts = merged.conflicted
    .filter((p) => !prefix || p.startsWith(`${prefix}/`))
    .map((p) => (prefix ? p.slice(prefix.length + 1) : p));
  // Which files each side changed, by blob: the same change on both sides counts once, and in a file both
  // changed differently the merged text says what git kept once.
  const blobs = {
    base: blobsOf(repoRoot, trees.base, prefix),
    ours: blobsOf(repoRoot, trees.ours, prefix),
    theirs: blobsOf(repoRoot, trees.theirs, prefix),
    merged: blobsOf(repoRoot, trees.merged, prefix),
  };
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
    ...result('checked', base),
    trees,
    textualConflicts,
    breaks: findMergeBreaks(summaries, ctx),
    lostLinks: findLostLinks(summaries, ctx),
  };
}

/** The project's path inside the repository, with forward slashes; '' for the root. */
function projectPrefix(repoRoot: string, projectPath: string | undefined): string {
  if (!projectPath) return '';
  const rel = path.relative(fs.realpathSync(repoRoot), fs.realpathSync(projectPath)).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${projectPath} is not inside ${repoRoot}`);
  return rel;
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
): Promise<TreeSummary> {
  const scope = prefix ? `-${crypto.createHash('sha256').update(prefix).digest('hex').slice(0, 8)}` : '';
  const cacheFile = path.join(cacheDir, `${tree}${scope}-${engineFingerprint()}-v${SUMMARY_VERSION}.json.gz`);
  try {
    const cached = JSON.parse(zlib.gunzipSync(fs.readFileSync(cacheFile)).toString('utf8')) as TreeSummary;
    onProgress?.(`using the cached summary of ${tree.slice(0, 8)}`);
    return cached;
  } catch {
    // not cached yet, or unreadable: build it
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-merge-check-'));
  try {
    onProgress?.(`exporting ${tree.slice(0, 8)}`);
    exportTree(repoRoot, tree, work);
    const projectDir = path.join(work, prefix);
    let summary: TreeSummary = { unresolved: {}, defined: {}, lines: {}, sources: {}, links: {}, linkSites: {} };
    if (fs.existsSync(projectDir)) {
      // An index committed to the repository is not this engine's: start fresh.
      for (const f of ['codegraph.db', 'codegraph.db-wal', 'codegraph.db-shm']) {
        fs.rmSync(path.join(projectDir, '.codegraph', f), { force: true });
      }
      onProgress?.(`indexing ${tree.slice(0, 8)}`);
      const cg = CodeGraph.initSync(projectDir);
      try {
        const r = await cg.indexAll();
        if (!r.success && r.filesIndexed === 0) {
          throw new Error(`indexing tree ${tree.slice(0, 8)} failed: ${r.errors?.[0]?.message ?? 'no files indexed'}`);
        }
      } finally {
        cg.close();
      }
      summary = readSummary(getDatabasePath(projectDir));
    }
    writeCache(cacheDir, cacheFile, summary);
    return summary;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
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
              t.file_path AS tf, t.kind AS tk, t.qualified_name AS tq
         FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
        WHERE e.kind != 'contains'`,
    );
    for (const row of edges.iterate()) {
      const k = linkKey(row.sf, row.ek, row.tf, row.tk, row.tq);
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
