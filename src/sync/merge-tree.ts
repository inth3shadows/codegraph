/**
 * Git helpers for `codegraph merge-check`: resolve the two refs, find their
 * merge base, have git produce the merged tree without touching the working
 * tree or any ref, and export a tree into a directory to index it.
 *
 * Every call runs git with an argument array and a timeout, and fails with a
 * plain Error that says what to do.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const GIT_TIMEOUT_MS = 60_000;
const EXPORT_TIMEOUT_MS = 300_000;

function git(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS, env?: NodeJS.ProcessEnv): Buffer {
  return execFileSync('git', args, {
    ...(env ? { env } : {}),
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout,
    maxBuffer: 256 * 1024 * 1024,
  });
}

/** Full commit id a ref names. Throws for a ref that is not a commit, or that git would read as an option. */
export function resolveCommit(cwd: string, ref: string): string {
  if (!ref || ref.startsWith('-')) throw new Error(`"${ref}" is not a branch, tag or commit`);
  try {
    const out = git(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).toString('utf8').trim();
    if (/^[0-9a-f]{40,64}$/.test(out)) return out;
  } catch {
    // fall through
  }
  throw new Error(`"${ref}" is not a branch, tag or commit in this repository`);
}

/** Best common ancestor of two commits, or null when their histories are unrelated. */
export function mergeBase(cwd: string, a: string, b: string): string | null {
  try {
    const out = git(cwd, ['merge-base', a, b]).toString('utf8').trim();
    return out || null;
  } catch {
    return null;
  }
}

/** Is `ancestor` reachable from `descendant`? */
export function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  try {
    git(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

/** The tree a commit records. */
export function treeOf(cwd: string, commit: string): string {
  return git(cwd, ['rev-parse', `${commit}^{tree}`]).toString('utf8').trim();
}

export interface MergedTree {
  /** The tree `git merge` would commit, conflict markers included. */
  tree: string;
  /** Paths git could not merge by itself, relative to the repository root. */
  conflicted: string[];
}

/**
 * What merging `theirs` into `ours` gives, from `git merge-tree --write-tree`
 * (git 2.38 or later). Exit 0 is a clean merge and 1 a merge with conflicts;
 * both write the tree. Anything else is an error.
 */
export function mergeTrees(cwd: string, ours: string, theirs: string): MergedTree {
  let out: string;
  try {
    out = git(cwd, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ours, theirs]).toString('utf8');
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer; stderr?: Buffer };
    if (e.status === 1 && e.stdout) {
      out = e.stdout.toString('utf8');
    } else {
      const why = e.stderr?.toString('utf8').trim() ?? String(err);
      throw new Error(
        /usage|unknown option|write-tree/i.test(why)
          ? 'merge-check needs git 2.38 or later (for `git merge-tree --write-tree`)'
          : `git merge-tree failed: ${why}`,
      );
    }
  }
  const [tree = '', ...paths] = out.split('\0').filter(Boolean);
  if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error(`git merge-tree gave no tree: ${JSON.stringify(out.slice(0, 200))}`);
  return { tree, conflicted: [...new Set(paths)].sort() };
}

/**
 * Write the files of `tree` into `destDir` (which must exist), with plain git:
 * a throwaway index holds the tree and `checkout-index` writes it out. Neither
 * the working tree nor the repository's own index is touched.
 */
export function exportTree(cwd: string, tree: string, destDir: string): void {
  const indexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-merge-index-'));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(indexDir, 'index') };
  try {
    git(cwd, ['read-tree', tree], EXPORT_TIMEOUT_MS, env);
    const prefix = destDir.replace(/\\/g, '/').replace(/\/?$/, '/');
    git(cwd, ['checkout-index', '--all', '--force', `--prefix=${prefix}`], EXPORT_TIMEOUT_MS, env);
  } finally {
    fs.rmSync(indexDir, { recursive: true, force: true });
  }
}

/**
 * Blob id of every file in a tree under `prefix` ('' for the whole tree),
 * keyed by its path relative to `prefix`: what tells which files a side changed.
 */
export function blobsOf(cwd: string, tree: string, prefix: string): Map<string, string> {
  const args = ['ls-tree', '-r', '-z', '--end-of-options', tree];
  if (prefix) args.push('--', prefix);
  const out = new Map<string, string>();
  for (const entry of git(cwd, args).toString('utf8').split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [, type, id] = entry.slice(0, tab).split(' ');
    if (type !== 'blob' || !id) continue;
    const file = entry.slice(tab + 1);
    out.set(prefix ? file.slice(prefix.length + 1) : file, id);
  }
  return out;
}

/** A blob's text, or null when it cannot be read. */
export function readBlob(cwd: string, blob: string): string | null {
  try {
    return git(cwd, ['cat-file', 'blob', blob]).toString('utf8');
  } catch {
    return null;
  }
}
