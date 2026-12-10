/**
 * `codegraph merge-check <ours> <theirs>`: references a merge leaves
 * unresolved, and links it no longer reaches, although each side, on its own,
 * resolved them.
 *
 * The pure part is the count rules over four trees (base, ours, theirs and the
 * tree git's merge produces). The rest drives real git and real indexes on a
 * small repository with one branch pair per case.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findLostLinks, findMergeBreaks, linkKey, refKey, sourceKey, targetName, textDelta, type TreeSummary } from '../src/graph/merge-check';
import { runMergeCheck, type MergeCheckResult } from '../src/graph/merge-check-run';

function summary(unresolved: Record<string, number>, defined: Record<string, number> = {}, extra: Partial<TreeSummary> = {}): TreeSummary {
  return { unresolved, defined, ...extra };
}

const clean = { conflicted: [] as string[] };

describe('findMergeBreaks', () => {
  const call = (file: string, name: string) => refKey(file, 'calls', name);

  it('flags a reference unresolved only in the merged tree', () => {
    const k = call('src/count.ts', 'nodesUnder');
    const breaks = findMergeBreaks(
      {
        base: summary({}, { nodesUnder: 1 }),
        ours: summary({}, { nodesBeneath: 1 }),
        theirs: summary({}, { nodesUnder: 1, countUnder: 1 }),
        merged: summary({ [k]: 1 }, { nodesBeneath: 1, countUnder: 1 }, { sources: { [k]: sourceKey('function', 'countUnder') } }),
      },
      clean,
    );
    expect(breaks).toHaveLength(1);
    expect(breaks[0]).toMatchObject({
      file: 'src/count.ts',
      sourceQualifiedName: 'countUnder',
      referenceKind: 'calls',
      referenceName: 'nodesUnder',
      counts: { base: 0, ours: 0, theirs: 0, merged: 1 },
      definedIn: { base: true, ours: false, theirs: true, merged: false },
    });
  });

  it('adds both sides\' own unresolved references before comparing', () => {
    // Each side adds one external call to the same test file; the merge has both.
    const k = refKey('__tests__/a.test.ts', 'calls', 'expect');
    const breaks = findMergeBreaks(
      {
        base: summary({ [k]: 3 }),
        ours: summary({ [k]: 4 }),
        theirs: summary({ [k]: 5 }),
        merged: summary({ [k]: 6 }),
      },
      clean,
    );
    expect(breaks).toEqual([]);
  });

  it('keys by file, not by the symbol a reference sits in: a call moved into an extracted function is no break', () => {
    // ours moves match's body into matchOn; theirs adds an unresolved call to that body; the merge has it in matchOn
    const k = call('src/nm.ts', 'list.filter');
    const breaks = findMergeBreaks(
      { base: summary({ [k]: 1 }), ours: summary({ [k]: 1 }), theirs: summary({ [k]: 2 }), merged: summary({ [k]: 2 }) },
      clean,
    );
    expect(breaks).toEqual([]);
  });

  it('counts a change both sides made the same way once', () => {
    const k = call('src/a.ts', 'missing');
    const trees = { base: summary({}), ours: summary({ [k]: 1 }), theirs: summary({ [k]: 1 }), merged: summary({ [k]: 1 }) };
    expect(findMergeBreaks(trees, { conflicted: [], sameChange: ['src/a.ts'] })).toEqual([]);
    // the same counts in a file the sides changed differently would read as one fewer, which is no break either
    expect(findMergeBreaks(trees, clean)).toEqual([]);
  });

  it('lets the merged text explain a reference both sides removed, which git removes once', () => {
    const k = call('src/daemon.ts', 'fs.readFileSync');
    const trees = { base: summary({ [k]: 7 }), ours: summary({ [k]: 2 }), theirs: summary({ [k]: 1 }), merged: summary({ [k]: 1 }) };
    const text = { base: 'readFileSync '.repeat(7), ours: 'readFileSync '.repeat(2), theirs: 'readFileSync ', merged: 'readFileSync ' };
    expect(textDelta(text, 'readFileSync')).toBe(1);
    expect(findMergeBreaks(trees, clean)).toHaveLength(1);
    expect(findMergeBreaks(trees, { conflicted: [], textOf: () => text })).toEqual([]);
  });

  it('leaves out files with a textual conflict', () => {
    const k = call('src/app.ts', 'nodesUnder');
    const breaks = findMergeBreaks(
      { base: summary({}), ours: summary({}), theirs: summary({}), merged: summary({ [k]: 2 }) },
      { conflicted: ['src/app.ts'] },
    );
    expect(breaks).toEqual([]);
  });

  it('reads the name a reference reaches for', () => {
    expect(targetName('nodesUnder')).toBe('nodesUnder');
    expect(targetName('nodesUnder().filter')).toBe('nodesUnder');
    expect(targetName('this.store.getOne')).toBe('getOne');
    expect(targetName('Foo::bar')).toBe('bar');
    expect(targetName('lib.helper')).toBe('helper');
  });
});

describe('findLostLinks', () => {
  const route = linkKey('client/top.ts', 'calls', 'server/app.ts', 'route', 'GET /api/top');

  it('flags a link one side adds that the merged tree no longer reaches', () => {
    const lost = findLostLinks(
      {
        base: summary({}, {}, { links: {} }),
        ours: summary({}, {}, { links: {} }),
        theirs: summary({}, {}, { links: { [route]: 1 }, linkSites: { [route]: { line: 4, source: sourceKey('function', 'loadTop') } } }),
        merged: summary({}, {}, { links: {} }),
      },
      clean,
    );
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ file: 'client/top.ts', line: 4, sourceQualifiedName: 'loadTop', addedBy: 'theirs', targetKind: 'route', targetQualifiedName: 'GET /api/top', missing: 1 });
  });

  it('keeps a namesake both sides add from reading as a lost link', () => {
    // each side adds a setup() that calls makeDb in the same test file; by symbol they would be setup#1 on both
    const k = linkKey('t.test.ts', 'calls', 'lib.ts', 'function', 'makeDb');
    const trees = { base: summary({}, {}, { links: { [k]: 1 } }), ours: summary({}, {}, { links: { [k]: 2 } }), theirs: summary({}, {}, { links: { [k]: 2 } }), merged: summary({}, {}, { links: { [k]: 3 } }) };
    expect(findLostLinks(trees, clean)).toEqual([]);
  });

  it('lets the merged text explain a link both sides added, which git keeps once', () => {
    const k = linkKey('src/daemon.ts', 'calls', 'src/file-limits.ts', 'function', 'readRegularFile');
    const trees = { base: summary({}, {}, { links: {} }), ours: summary({}, {}, { links: { [k]: 6 } }), theirs: summary({}, {}, { links: { [k]: 7 } }), merged: summary({}, {}, { links: { [k]: 7 } }) };
    const text = { base: '', ours: 'readRegularFile '.repeat(6), theirs: 'readRegularFile '.repeat(7), merged: 'readRegularFile '.repeat(7) };
    expect(findLostLinks(trees, clean)).toHaveLength(1);
    expect(findLostLinks(trees, { conflicted: [], textOf: () => text })).toEqual([]);
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8').trim();
}

function write(root: string, rel: string, text: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function edit(root: string, rel: string, from: string, to: string): void {
  const file = path.join(root, rel);
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`${rel} has no ${JSON.stringify(from)}`);
  fs.writeFileSync(file, text.split(from).join(to));
}

/** A branch off `base` holding one commit made by `change`. */
function branch(repo: string, name: string, change: () => void): void {
  git(repo, 'checkout', '-q', '-b', name, 'base');
  change();
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', name);
}

const NODES_TS = `export function nodesUnder(items: string[], prefix: string): string[] {
  return items.filter((i) => i.startsWith(prefix));
}

export class Store {
  getOne(id: string): string | null {
    return id || null;
  }

  size(): number {
    return 0;
  }

  clear(): void {
    return;
  }

  getMany(ids: string[]): string[] {
    return ids.filter(Boolean);
  }
}
`;

const APP_TS = `import { nodesUnder } from './nodes';

export function run(items: string[]): string[] {
  return nodesUnder(items, 'a');
}
`;

const APP_TEST_TS = `import { describe, it, expect } from 'vitest';
import { run } from '../src/app';

describe('run', () => {
  it('keeps what starts with a', () => {
    expect(run(['ab'])).toEqual(['ab']);
  });
});

describe('run, empty', () => {
  it('keeps nothing from nothing', () => {
    expect(run([])).toEqual([]);
  });
});
`;

const SERVER_TS = `import express from 'express';

const app = express();

app.get('/api/top', getTop);

function getTop(req: unknown, res: { json(v: unknown): void }): void {
  res.json([]);
}

export default app;
`;

const CLIENT_TS = `export async function loadProducts(): Promise<unknown> {
  const res = await fetch('/api/top');
  return res.json();
}
`;

const LIB_PY = `def helper(x):
    return x + 1
`;

const MAIN_PY = `from lib import helper


def go():
    return helper(1)
`;

describe('runMergeCheck on a real repository', () => {
  let repo: string;
  let cacheDir: string;
  const results = new Map<string, MergeCheckResult>();

  async function check(ours: string, theirs: string): Promise<MergeCheckResult> {
    const key = `${ours}..${theirs}`;
    if (!results.has(key)) results.set(key, await runMergeCheck(repo, ours, theirs, { cacheDir }));
    return results.get(key)!;
  }

  const hit = (r: MergeCheckResult, file: string, name: string) =>
    r.breaks.some((b) => b.file === file && b.referenceKind === 'calls' && targetName(b.referenceName) === name);

  beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-merge-check-'));
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-merge-check-cache-'));
    git(repo, 'init', '-q', '-b', 'base');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'commit.gpgsign', 'false');
    write(repo, 'src/nodes.ts', NODES_TS);
    write(repo, 'src/app.ts', APP_TS);
    write(repo, '__tests__/app.test.ts', APP_TEST_TS);
    write(repo, 'lib.py', LIB_PY);
    write(repo, 'main.py', MAIN_PY);
    write(repo, 'server/app.ts', SERVER_TS);
    write(repo, 'client/api.ts', CLIENT_TS);
    // Express's routes are read only in a project that depends on it
    write(repo, 'package.json', '{ "name": "merge-check-fixture", "private": true, "dependencies": { "express": "4.18.2" } }\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');

    branch(repo, 'ours-rename', () => {
      edit(repo, 'src/nodes.ts', 'nodesUnder', 'nodesBeneath');
      edit(repo, 'src/app.ts', 'nodesUnder', 'nodesBeneath');
    });
    branch(repo, 'theirs-caller', () => {
      write(repo, 'src/count.ts', `import { nodesUnder } from './nodes';

export function countUnder(items: string[], prefix: string): number {
  return nodesUnder(items, prefix).length;
}
`);
      write(repo, '__tests__/count.test.ts', `import { it, expect } from 'vitest';
import { nodesUnder } from '../src/nodes';

it('finds nothing in nothing', () => {
  expect(nodesUnder([], 'a')).toEqual([]);
});
`);
    });
    branch(repo, 'ours-optparam', () => {
      edit(repo, 'src/nodes.ts', 'prefix: string): string[] {', 'prefix: string, limit?: number): string[] {');
    });
    branch(repo, 'ours-getone', () => {
      edit(repo, 'src/nodes.ts', 'return id || null;', 'if (!id) return null;\n    return id;');
    });
    branch(repo, 'theirs-getmany', () => {
      edit(repo, 'src/nodes.ts', 'return ids.filter(Boolean);', 'return ids.filter((id) => id.length > 0);');
    });
    branch(repo, 'py-ours-rename', () => {
      edit(repo, 'lib.py', 'helper', 'helper_one');
      edit(repo, 'main.py', 'helper', 'helper_one');
    });
    branch(repo, 'py-theirs-call', () => {
      write(repo, 'extra.py', `from lib import helper


def twice():
    return helper(helper(1))
`);
    });
    branch(repo, 'tests-ours', () => {
      edit(repo, '__tests__/app.test.ts', "describe('run', () => {\n", "describe('run', () => {\n  it('keeps two', () => {\n    expect(run(['a', 'ab'])).toHaveLength(2);\n  });\n\n");
    });
    branch(repo, 'tests-theirs', () => {
      edit(repo, '__tests__/app.test.ts', "    expect(run([])).toEqual([]);\n  });\n", "    expect(run([])).toEqual([]);\n  });\n\n  it('stays empty', () => {\n    expect(run([])).toHaveLength(0);\n  });\n");
    });
    branch(repo, 'ours-route', () => {
      edit(repo, 'server/app.ts', "'/api/top'", "'/api/best'");
      edit(repo, 'client/api.ts', "'/api/top'", "'/api/best'");
    });
    branch(repo, 'theirs-fetch', () => {
      write(repo, 'client/top.ts', `export async function loadTop(): Promise<unknown> {
  const res = await fetch('/api/top');
  return res.json();
}
`);
    });
    branch(repo, 'conflict-theirs', () => {
      edit(repo, 'src/app.ts', "nodesUnder(items, 'a')", "nodesUnder(items, 'b')");
    });
    git(repo, 'checkout', '-q', 'base');
  });

  afterAll(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it('flags a new caller of a symbol the other side renamed, in a function and in a test callback', async () => {
    const r = await check('ours-rename', 'theirs-caller');
    expect(r.status).toBe('checked');
    expect(r.textualConflicts).toEqual([]);
    expect(hit(r, 'src/count.ts', 'nodesUnder')).toBe(true);
    expect(hit(r, '__tests__/count.test.ts', 'nodesUnder')).toBe(true);
    // Pointed at the line of the call in the merged tree.
    expect(r.breaks.find((b) => b.file === 'src/count.ts' && b.referenceKind === 'calls')?.line).toBe(4);
    // The renaming side updated its own caller: nothing in app.ts.
    expect(r.breaks.filter((b) => b.file === 'src/app.ts')).toEqual([]);
  }, 120_000);

  it('is the same check whichever side is ours', async () => {
    const r = await check('theirs-caller', 'ours-rename');
    expect(hit(r, 'src/count.ts', 'nodesUnder')).toBe(true);
    expect(hit(r, '__tests__/count.test.ts', 'nodesUnder')).toBe(true);
  }, 120_000);

  it('does not flag a caller when the other side only adds an optional parameter', async () => {
    const r = await check('ours-optparam', 'theirs-caller');
    expect(r.breaks).toEqual([]);
    expect(r.lostLinks).toEqual([]);
  }, 120_000);

  it('does not flag two sides editing different methods of one class', async () => {
    const r = await check('ours-getone', 'theirs-getmany');
    expect(r.textualConflicts).toEqual([]);
    expect(r.breaks).toEqual([]);
    expect(r.lostLinks).toEqual([]);
  }, 120_000);

  it('flags a client request to a route the other side renamed, which leaves no reference unresolved', async () => {
    const r = await check('ours-route', 'theirs-fetch');
    expect(r.textualConflicts).toEqual([]);
    expect(r.breaks).toEqual([]);
    expect(r.lostLinks.map((l) => [l.file, l.sourceQualifiedName, l.targetFile, l.targetKind, l.addedBy])).toEqual([
      ['client/top.ts', 'loadTop', 'server/app.ts', 'route', 'theirs'],
    ]);
    // the renaming side updated its own client: nothing in client/api.ts
    expect(r.lostLinks.filter((l) => l.file === 'client/api.ts')).toEqual([]);
  }, 120_000);

  it('flags a Python caller of a function the other side renamed', async () => {
    const r = await check('py-ours-rename', 'py-theirs-call');
    expect(hit(r, 'extra.py', 'helper')).toBe(true);
  }, 120_000);

  it('does not flag both sides adding tests to the same file', async () => {
    const r = await check('tests-ours', 'tests-theirs');
    expect(r.textualConflicts).toEqual([]);
    expect(r.breaks).toEqual([]);
    expect(r.lostLinks).toEqual([]);
  }, 120_000);

  it('lists a file with a textual conflict and reports nothing inside it', async () => {
    const r = await check('ours-rename', 'conflict-theirs');
    expect(r.textualConflicts).toEqual(['src/app.ts']);
    expect(r.breaks.filter((b) => b.file === 'src/app.ts')).toEqual([]);
  }, 120_000);

  it('answers at once when theirs is already part of ours', async () => {
    const r = await check('ours-rename', 'base');
    expect(r.status).toBe('up-to-date');
    expect(r.breaks).toEqual([]);
  });

  it('refuses a ref that is not a commit, or that reads as an option', async () => {
    await expect(runMergeCheck(repo, 'no-such-branch', 'base', { cacheDir })).rejects.toThrow(/no-such-branch/);
    await expect(runMergeCheck(repo, '--output=x', 'base', { cacheDir })).rejects.toThrow(/--output=x/);
  });

  it('keeps one small summary per tree, readable only by its owner', async () => {
    await check('ours-rename', 'theirs-caller');
    const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.json.gz'));
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const f of files) expect(fs.statSync(path.join(cacheDir, f)).size).toBeLessThan(1_000_000);
    if (process.platform !== 'win32') {
      for (const f of files) expect(fs.statSync(path.join(cacheDir, f)).mode & 0o077).toBe(0);
    }
    // A second run reads the summaries: no tree is exported or indexed again.
    const progress: string[] = [];
    await runMergeCheck(repo, 'ours-rename', 'theirs-caller', { cacheDir, onProgress: (m) => progress.push(m) });
    expect(progress.filter((m) => m.startsWith('indexing'))).toEqual([]);
  }, 120_000);
});
