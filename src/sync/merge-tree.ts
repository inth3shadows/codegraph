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

/** Every best common ancestor of two commits (more than one after criss-cross merges); none when unrelated. */
export function mergeBases(cwd: string, a: string, b: string): string[] {
  try {
    return git(cwd, ['merge-base', '--all', a, b]).toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** Is this a shallow clone, whose missing history can hide a merge base? */
export function isShallow(cwd: string): boolean {
  try {
    return git(cwd, ['rev-parse', '--is-shallow-repository']).toString('utf8').trim() === 'true';
  } catch {
    return false;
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
 * a throwaway index at `indexFile` holds the tree and `checkout-index` writes
 * it out. Neither the working tree nor the repository's own index is touched.
 *
 * A symlink is written as a plain file holding its target (`core.symlinks`
 * off): the tree comes from a branch under review, and a link it commits must
 * not lead the export, or the index built in it, anywhere outside `destDir`.
 */
export function exportTree(cwd: string, tree: string, destDir: string, indexFile: string): void {
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    git(cwd, ['read-tree', tree], EXPORT_TIMEOUT_MS, env);
    const prefix = destDir.replace(/\\/g, '/').replace(/\/?$/, '/');
    git(cwd, ['-c', 'core.symlinks=false', 'checkout-index', '--all', '--force', `--prefix=${prefix}`], EXPORT_TIMEOUT_MS, env);
  } catch (err) {
    const why = (err as { stderr?: Buffer }).stderr?.toString('utf8').trim() || (err instanceof Error ? err.message : String(err));
    throw new Error(`git could not write out tree ${tree.slice(0, 8)}: ${why}`);
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

/** An integer git setting, or null when unset. */
function configInt(cwd: string, key: string): number | null {
  try {
    const v = Number.parseInt(git(cwd, ['config', '--type=int', '--get', key]).toString('utf8').trim(), 10);
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Files renamed between two trees, old path to new, over the whole tree: git's
 * own rename detection, under the limit its merge applies (merge.renameLimit,
 * else diff.renameLimit, else 7000) rather than diff-tree's 1000, so a large
 * move pairs the files the merge pairs.
 */
export function renamesBetween(cwd: string, from: string, to: string): Map<string, string> {
  const limit = configInt(cwd, 'merge.renameLimit') ?? configInt(cwd, 'diff.renameLimit') ?? 7000;
  const args = ['diff-tree', '-r', '-M', `-l${limit}`, '--name-status', '-z', '--end-of-options', from, to];
  // Pairing thousands of files is slow (tens of seconds): the export's time limit, not a quick command's.
  const parts = git(cwd, args, EXPORT_TIMEOUT_MS).toString('utf8').split('\0');
  const out = new Map<string, string>();
  for (let i = 0; i < parts.length; ) {
    const status = parts[i] ?? '';
    if (!status) {
      i++;
      continue;
    }
    if (status.startsWith('R') || status.startsWith('C')) {
      const from = parts[i + 1] ?? '';
      const to = parts[i + 2] ?? '';
      if (status.startsWith('R') && from && to) out.set(from, to);
      i += 3;
    } else {
      i += 2;
    }
  }
  return out;
}

/** Whether a commit or tree holds a file (not a folder) at exactly `file`. */
export function hasFileAt(cwd: string, treeish: string, file: string): boolean {
  for (const entry of git(cwd, ['ls-tree', '-z', '--end-of-options', treeish, '--', file]).toString('utf8').split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab > 0 && entry.slice(tab + 1) === file && entry.slice(0, tab).split(' ')[1] === 'blob') return true;
  }
  return false;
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
