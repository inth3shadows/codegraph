/**
 * `codegraph merge-check <ours> <theirs>`: references a merge leaves
 * unresolved, and links it no longer reaches, although each side, on its own,
 * resolved them.
 *
 * The pure part is the count rules over four trees (base, ours, theirs and the
 * tree git's merge produces). The rest drives real git and real indexes on a
 * small repository with one branch pair per case.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import * as zlib from 'zlib';
import { CodeGraph } from '../src/index';
import { findLostLinks, findMergeBreaks, linkKey, refKey, sourceKey, targetName, textDelta, type TreeSummary } from '../src/graph/merge-check';
import { projectInRepo, runMergeCheck, type MergeCheckResult } from '../src/graph/merge-check-run';
import { renamesBetween } from '../src/sync/merge-tree';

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

describe('the count rules around moves and conflicts', () => {
  const calls = (from: string, to: string, name: string) => linkKey(from, 'calls', to, 'function', name);

  it('takes a call that reaches a same-named target in another file for a move, not a lost link', () => {
    const base = summary({}, {}, { links: { [calls('b.go', 'a.go', 'Foo')]: 1 } });
    const ours = summary({}, {}, { links: { [calls('b.go', 'a.go', 'Foo')]: 1, [calls('c.go', 'a.go', 'Foo')]: 1 } });
    const theirs = summary({}, {}, { links: { [calls('b.go', 'd.go', 'Foo')]: 1 } });
    const merged = summary({}, {}, { links: { [calls('b.go', 'd.go', 'Foo')]: 1, [calls('c.go', 'd.go', 'Foo')]: 1 } });
    expect(findLostLinks({ base, ours, theirs, merged }, clean)).toEqual([]);
    // A target with another name is no move.
    const elsewhere = summary({}, {}, { links: { [calls('b.go', 'd.go', 'Foo')]: 1, [calls('c.go', 'd.go', 'Bar')]: 1 } });
    expect(findLostLinks({ base, ours, theirs, merged: elsewhere }, clean).map((l) => [l.file, l.targetQualifiedName])).toEqual([['c.go', 'Foo']]);
  });

  it('labels, never drops, a finding that reaches into a file git could not merge', () => {
    const parse = linkKey('main.ts', 'calls', 'lib.ts', 'method', 'Parser.parse');
    // Both sides define parse in lib.ts; the merged index, reading lib.ts's markers, lost it.
    const side = summary({}, { parse: 1 }, { links: { [parse]: 1 } });
    const merged = summary({ [refKey('main.ts', 'calls', 'parser.parse')]: 1 }, {}, { links: {} });
    const ctx = { conflicted: ['lib.ts'] };
    const trees = { base: side, ours: side, theirs: side, merged };
    expect(findMergeBreaks(trees, ctx).map((b) => [b.file, b.referenceName, b.nearConflict])).toEqual([['main.ts', 'parser.parse', 'lib.ts']]);
    expect(findLostLinks(trees, ctx).map((l) => [l.file, l.targetQualifiedName, l.nearConflict])).toEqual([['main.ts', 'Parser.parse', 'lib.ts']]);
  });

  it('does not let a namesake in a conflicted file hide or label a break elsewhere', () => {
    const cacheGet = linkKey('cache-user.ts', 'calls', 'store.ts', 'method', 'Cache.get');
    const base = summary({}, { get: 2 }, { links: { [cacheGet]: 1 } });
    const ours = summary({}, { get: 1 }, { links: { [cacheGet]: 1 } });
    const theirs = summary({}, { get: 2 }, { links: { [cacheGet]: 1, [linkKey('e.ts', 'calls', 'api.ts', 'method', 'Api.get')]: 1 } });
    const merged = summary({ [refKey('e.ts', 'calls', 'api.get')]: 1 }, {}, { links: {} });
    const breaks = findMergeBreaks({ base, ours, theirs, merged }, { conflicted: ['store.ts'] });
    expect(breaks.map((b) => [b.file, b.referenceName, b.nearConflict])).toEqual([['e.ts', 'api.get', undefined]]);
  });
});

describe('runMergeCheck on renames, history shapes and untrusted trees', () => {
  const made: string[] = [];
  const tmp = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    made.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  });

  function repoWith(files: Record<string, string>): string {
    const repo = tmp('cg-merge-check2-');
    git(repo, 'init', '-q', '-b', 'base');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'commit.gpgsign', 'false');
    for (const [rel, text] of Object.entries(files)) write(repo, rel, text);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');
    return repo;
  }

  const UTIL = `export function helper(x: number): number {\n  return x + 1;\n}\n`;
  const SVC = `import * as fs from 'fs';\nimport { helper } from './util';\n\nexport function load(p: string): string {\n  return fs.readFileSync(p, 'utf8') + helper(1);\n}\n`;

  it('follows a file one side renames while the other edits it', async () => {
    // Long enough that git still sees a rename when one side also edits two of its lines.
    const FILLER = Array.from({ length: 8 }, (_, i) => `\nexport function f${i}(): number {\n  return ${i};\n}\n`).join('');
    const repo = repoWith({ 'src/util.ts': UTIL, 'src/svc.ts': SVC + FILLER });
    branch(repo, 'ours-move', () => git(repo, 'mv', 'src/svc.ts', 'src/service.ts'));
    branch(repo, 'theirs-drop', () => {
      edit(repo, 'src/svc.ts', "import { helper } from './util';\n", '');
      edit(repo, 'src/svc.ts', ' + helper(1)', '');
    });
    branch(repo, 'theirs-more', () => edit(repo, 'src/svc.ts', "  return fs.readFileSync(p, 'utf8')", "  fs.readFileSync(p);\n  return fs.readFileSync(p, 'utf8')"));
    branch(repo, 'ours-move-rename', () => {
      git(repo, 'mv', 'src/svc.ts', 'src/service.ts');
      edit(repo, 'src/util.ts', 'helper', 'helperOne');
      edit(repo, 'src/service.ts', 'helper', 'helperOne');
    });
    branch(repo, 'theirs-call', () => write(repo, 'src/svc.ts', `${SVC}${FILLER}\nexport function twice(): number {\n  return helper(2);\n}\n`));
    git(repo, 'checkout', '-q', 'base');
    const cacheDir = tmp('cg-merge-check2-cache-');
    const dropped = await runMergeCheck(repo, 'ours-move', 'theirs-drop', { cacheDir });
    expect([dropped.breaks, dropped.lostLinks]).toEqual([[], []]);
    const more = await runMergeCheck(repo, 'ours-move', 'theirs-more', { cacheDir });
    expect([more.breaks, more.lostLinks]).toEqual([[], []]);
    // A rename does not hide a real break inside the renamed file.
    const real = await runMergeCheck(repo, 'ours-move-rename', 'theirs-call', { cacheDir });
    expect(real.breaks.map((b) => [b.file, targetName(b.referenceName)])).toEqual([['src/service.ts', 'helper']]);
  }, 180_000);

  it('compares against the base git itself merges from when two branches have two merge bases', async () => {
    const repo = repoWith({ 'src/util.ts': UTIL, 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n' });
    branch(repo, 'A', () => write(repo, 'src/a.ts', "import { helper } from './util';\n\nexport const a = helper(1);\n"));
    branch(repo, 'B', () => write(repo, 'src/b.ts', "import { helper } from './util';\n\nexport const b = helper(2);\n"));
    git(repo, 'checkout', '-q', '-b', 'A1', 'A');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'A1', 'B');
    git(repo, 'checkout', '-q', '-b', 'B1', 'B');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'B1', 'A');
    git(repo, 'checkout', '-q', 'base');
    const r = await runMergeCheck(repo, 'A1', 'B1', { cacheDir: tmp('cg-merge-check2-cache-') });
    expect(r.bases).toHaveLength(2);
    expect(r.trees?.base).toBe(git(repo, 'merge-tree', '--write-tree', 'A', 'B').split('\n')[0]);
    expect([r.breaks, r.lostLinks]).toEqual([[], []]);
  }, 180_000);

  it.runIf(process.platform !== 'win32')('never writes or reads through a symlink a branch commits', async () => {
    const victim = tmp('cg-merge-check2-victim-');
    write(victim, '.codegraph/codegraph.db', 'PRECIOUS');
    const outside = tmp('cg-merge-check2-outside-');
    write(outside, 'outside.ts', 'export function f(): number {\n  return undefinedSecretCall(1);\n}\n');
    const repo = repoWith({ 'src/a.ts': 'export const a = 1;\n' });
    branch(repo, 'ours-edit', () => edit(repo, 'src/a.ts', '= 1', '= 2'));
    git(repo, 'checkout', '-q', '-b', 'theirs-links', 'base');
    const blob = (text: string) => execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: text }).toString('utf8').trim();
    git(repo, 'update-index', '--add', '--cacheinfo', `120000,${blob(path.join(victim, '.codegraph'))},.codegraph`);
    git(repo, 'update-index', '--add', '--cacheinfo', `120000,${blob(path.join(outside, 'outside.ts'))},src/link.ts`);
    git(repo, 'commit', '-q', '-m', 'links');
    git(repo, 'checkout', '-q', '-f', 'base');
    const cacheDir = tmp('cg-merge-check2-cache-');
    await runMergeCheck(repo, 'ours-edit', 'theirs-links', { cacheDir });
    expect(fs.readdirSync(path.join(victim, '.codegraph'))).toEqual(['codegraph.db']);
    expect(fs.readFileSync(path.join(victim, '.codegraph', 'codegraph.db'), 'utf8')).toBe('PRECIOUS');
    for (const f of fs.readdirSync(cacheDir)) {
      expect(zlib.gunzipSync(fs.readFileSync(path.join(cacheDir, f))).toString('utf8')).not.toContain('undefinedSecretCall');
    }
  }, 180_000);

  it('says the clone is shallow instead of calling the histories unrelated', async () => {
    const src = repoWith({ 'src/a.ts': 'export const a = 1;\n' });
    branch(src, 'one', () => edit(src, 'src/a.ts', '= 1', '= 2'));
    branch(src, 'two', () => write(src, 'src/b.ts', 'export const b = 1;\n'));
    const clone = tmp('cg-merge-check2-shallow-');
    execFileSync('git', ['clone', '-q', '--depth', '1', '--no-single-branch', pathToFileURL(src).href, clone], { stdio: 'ignore' });
    await expect(runMergeCheck(clone, 'origin/one', 'origin/two', { cacheDir: tmp('cg-merge-check2-cache-') })).rejects.toThrow(/shallow/);
  }, 60_000);

  it('names the tree when git cannot write it out', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1;\n' });
    branch(repo, 'ours-edit', () => edit(repo, 'src/a.ts', '= 1', '= 2'));
    const mktree = (lines: string) => execFileSync('git', ['mktree'], { cwd: repo, input: lines }).toString('utf8').trim();
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: 'x' }).toString('utf8').trim();
    const dotGit = mktree(`100644 blob ${blob}\tconfig\n`);
    const tree = mktree(`${git(repo, 'ls-tree', 'base')}\n040000 tree ${dotGit}\t.git\n`);
    git(repo, 'update-ref', 'refs/heads/theirs-dotgit', git(repo, 'commit-tree', tree, '-p', 'base', '-m', 'dot git'));
    await expect(runMergeCheck(repo, 'ours-edit', 'theirs-dotgit', { cacheDir: tmp('cg-merge-check2-cache-') })).rejects.toThrow(
      /could not write out tree [0-9a-f]{8}/,
    );
  }, 60_000);

  it('rebuilds a cached summary of the wrong shape, and caches none from an index that came up short', async () => {
    const repo = repoWith({ 'src/util.ts': UTIL, 'src/svc.ts': SVC });
    branch(repo, 'ours-x', () => edit(repo, 'src/util.ts', 'x + 1', 'x + 2'));
    branch(repo, 'theirs-y', () => write(repo, 'src/more.ts', "import { helper } from './util';\n\nexport const m = helper(3);\n"));
    const cacheDir = tmp('cg-merge-check2-cache-');
    const first = await runMergeCheck(repo, 'ours-x', 'theirs-y', { cacheDir });
    for (const f of fs.readdirSync(cacheDir)) fs.writeFileSync(path.join(cacheDir, f), zlib.gzipSync('{"unresolved":null}'));
    const again = await runMergeCheck(repo, 'ours-x', 'theirs-y', { cacheDir });
    expect([again.breaks, again.lostLinks]).toEqual([first.breaks, first.lostLinks]);

    const empty = tmp('cg-merge-check2-cache-');
    const real = CodeGraph.prototype.indexAll;
    const spy = vi.spyOn(CodeGraph.prototype, 'indexAll').mockImplementation(async function (this: CodeGraph, ...args) {
      const r = await real.apply(this, args);
      return { ...r, filesErrored: r.filesErrored + 1 };
    });
    try {
      const errored = await runMergeCheck(repo, 'ours-x', 'theirs-y', { cacheDir: empty });
      // A file that fails the same way every time is no reason to re-index or warn.
      expect(errored.warnings).toEqual([]);
      expect(fs.readdirSync(empty).length).toBe(4);
    } finally {
      spy.mockRestore();
    }
    const timedOut = tmp('cg-merge-check2-cache-');
    const slow = vi.spyOn(CodeGraph.prototype, 'indexAll').mockImplementation(async function (this: CodeGraph, ...args) {
      const r = await real.apply(this, args);
      const errors = [
        { code: 'parse_error', filePath: 'src/a.ts', message: 'Parse timed out after 30000ms', severity: 'error' },
        { code: 'parser_error', filePath: 'src/b.ts', message: 'Failed to load the grammar', severity: 'error' },
      ];
      return { ...r, filesErrored: r.filesErrored + 2, errors: [...(r.errors ?? []), ...errors] } as typeof r;
    });
    try {
      // A file that times out may do so every run: it is listed, its tree is not kept, and the exit code
      // still comes from what was found.
      const partial = await runMergeCheck(repo, 'ours-x', 'theirs-y', { cacheDir: timedOut });
      expect(partial.warnings).toEqual([]);
      expect(partial.unparsed).toEqual(['src/a.ts', 'src/b.ts']);
      expect(fs.readdirSync(timedOut)).toEqual([]);
    } finally {
      slow.mockRestore();
    }
    const none = tmp('cg-merge-check2-cache-');
    const dropped = vi.spyOn(CodeGraph.prototype, 'indexAll').mockImplementation(async function (this: CodeGraph, ...args) {
      const r = await real.apply(this, args);
      return { ...r, filesDiscovered: r.filesIndexed + r.filesSkipped + r.filesErrored + 1 };
    });
    try {
      const partial = await runMergeCheck(repo, 'ours-x', 'theirs-y', { cacheDir: none });
      expect(partial.warnings.length).toBeGreaterThan(0);
      expect(fs.readdirSync(none)).toEqual([]);
    } finally {
      dropped.mockRestore();
    }
  }, 180_000);

  it('removes its temp directories when interrupted', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1;\n' });
    branch(repo, 'ours-edit', () => edit(repo, 'src/a.ts', '= 1', '= 2'));
    branch(repo, 'theirs-add', () => write(repo, 'src/b.ts', 'export const b = 1;\n'));
    const ours = (f: string) => f.startsWith('codegraph-merge-check-') || f.startsWith('codegraph-merge-index-');
    const before = new Set(fs.readdirSync(os.tmpdir()).filter(ours));
    const listeners = new Set(process.listeners('SIGINT'));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    let handled = 0;
    try {
      await expect(
        runMergeCheck(repo, 'ours-edit', 'theirs-add', {
          cacheDir: tmp('cg-merge-check2-cache-'),
          onProgress: (m) => {
            if (handled > 0 || !m.startsWith('exporting')) return;
            const added = process.listeners('SIGINT').filter((l) => !listeners.has(l));
            handled = added.length;
            for (const l of added) (l as (signal: string) => void)('SIGINT');
          },
        }),
      ).rejects.toThrow();
      expect(handled).toBe(1);
      expect(exit).toHaveBeenCalledWith(130);
    } finally {
      exit.mockRestore();
    }
    expect(fs.readdirSync(os.tmpdir()).filter((f) => ours(f) && !before.has(f))).toEqual([]);
    expect(process.listeners('SIGINT').filter((l) => !listeners.has(l))).toEqual([]);
  }, 60_000);

  it.runIf(process.platform !== 'win32')('takes a project reached through a symlink for the one inside the repository', () => {
    const real = tmp('cg-merge-check2-real-');
    fs.mkdirSync(path.join(real, 'packages', 'api'), { recursive: true });
    const link = path.join(tmp('cg-merge-check2-link-'), 'repo');
    fs.symlinkSync(real, link);
    expect(projectInRepo(fs.realpathSync(real), path.join(link, 'packages', 'api'))).toBe(true);
    expect(projectInRepo(fs.realpathSync(real), tmp('cg-merge-check2-other-'))).toBe(false);
  });

  it('from the CLI: a textual conflict is no success and exits 1, and --json reports an error as JSON', () => {
    const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
    const repo = repoWith({ 'src/a.ts': 'export const a = 1;\n' });
    branch(repo, 'ours-one', () => edit(repo, 'src/a.ts', '= 1', '= 2'));
    branch(repo, 'theirs-two', () => edit(repo, 'src/a.ts', '= 1', '= 3'));
    git(repo, 'checkout', '-q', 'base');
    const env = { ...process.env, CODEGRAPH_MERGE_CHECK_CACHE: tmp('cg-merge-check2-cache-'), NO_COLOR: '1' };
    const run = (...args: string[]) => spawnSync(process.execPath, [BIN, 'merge-check', ...args], { cwd: repo, env, encoding: 'utf8' });
    const conflict = run('ours-one', 'theirs-two');
    expect(conflict.stdout).toContain('src/a.ts');
    expect(conflict.stdout).not.toContain('Nothing the merge leaves');
    expect(conflict.status).toBe(1);
    const bad = run('no-such-branch', 'base', '--json');
    expect(bad.status).toBe(2);
    expect(JSON.parse(bad.stdout)).toMatchObject({ status: 'error' });
  }, 120_000);
});

describe('the count rules: what a conflict or a move may and may not hide', () => {
  it('still reports a break whose name is defined in a conflicted file that the merge did not lose', () => {
    const into = (from: string) => linkKey(from, 'calls', 'c.ts', 'function', 'foo');
    const base = summary({}, { foo: 1 }, { links: { [into('d.ts')]: 1 } });
    const ours = summary({}, {}, { links: {} });
    const theirs = summary({}, { foo: 1 }, { links: { [into('d.ts')]: 1, [into('e.ts')]: 1 } });
    const merged = summary({ [refKey('e.ts', 'calls', 'foo')]: 1 }, {}, { links: {} });
    const breaks = findMergeBreaks({ base, ours, theirs, merged }, { conflicted: ['c.ts'] });
    expect(breaks.map((b) => [b.file, b.referenceName])).toEqual([['e.ts', 'foo']]);
  });

  it('tells routes apart by method and path, not by their last segment', () => {
    const route = (tf: string, tq: string) => linkKey('client.ts', 'calls', tf, 'route', tq);
    const users = route('routes.ts', 'GET /api/users/:id');
    const base = summary({}, {}, { links: {} });
    const theirs = summary({}, {}, { links: { [users]: 1 } });
    const orders = summary({}, {}, { links: { [route('routes.ts', 'GET /api/orders/:id')]: 1 } });
    expect(findLostLinks({ base, ours: base, theirs, merged: orders }, clean).map((l) => l.targetQualifiedName)).toEqual([
      'GET /api/users/:id',
    ]);
    // The same route moved to another file is a move.
    const moved = summary({}, {}, { links: { [route('users.ts', 'GET /api/users/:id')]: 1 } });
    expect(findLostLinks({ base, ours: base, theirs, merged: moved }, clean)).toEqual([]);
  });
});

describe('runMergeCheck on rename limits, committed indexes and project scope', () => {
  const made: string[] = [];
  const tmp = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    made.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  });
  function repoWith(files: Record<string, string>): string {
    const repo = tmp('cg-merge-check3-');
    git(repo, 'init', '-q', '-b', 'base');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'commit.gpgsign', 'false');
    for (const [rel, text] of Object.entries(files)) write(repo, rel, text);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');
    return repo;
  }
  const body = (n: number) => Array.from({ length: 12 }, (_, i) => `export const v${n}_${i} = ${i};\n`).join('');

  it('pairs renames past diff-tree\'s default limit of 1000, as the merge (7000) does', () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 1001; i++) files[`lib/f${i}.ts`] = body(i);
    const repo = repoWith(files);
    // New base names too, so git's pairing by base name does not find them before the limit applies.
    branch(repo, 'moved', () => {
      fs.rmSync(path.join(repo, 'lib'), { recursive: true });
      for (let i = 0; i < 1001; i++) write(repo, `core/g${i}.ts`, `${body(i)}// moved\n`);
    });
    const renames = renamesBetween(repo, git(repo, 'rev-parse', 'base^{tree}'), git(repo, 'rev-parse', 'moved^{tree}'));
    expect(renames.size).toBe(1001);
    expect(renames.get('lib/f7.ts')).toBe('core/g7.ts');
  }, 120_000);

  it('checks a branch that commits a .codegraph directory of its own', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1;\n' });
    branch(repo, 'ours-edit', () => edit(repo, 'src/a.ts', '= 1', '= 2'));
    branch(repo, 'theirs-index', () => {
      write(repo, '.codegraph/codegraph.lock', '1');
      write(repo, '.codegraph/codegraph.db/x', 'not a database');
    });
    git(repo, 'checkout', '-q', 'base');
    const r = await runMergeCheck(repo, 'ours-edit', 'theirs-index', { cacheDir: tmp('cg-merge-check3-cache-') });
    expect(r.status).toBe('checked');
  }, 120_000);

  it.runIf(process.platform !== 'win32')('leaves out a file renamed into the project from outside it, and a project one side turns into a symlink', async () => {
    const repo = repoWith({
      'proj/a.ts': 'export const a = 1;\n',
      'other/util.ts': `import * as fs from 'fs';\n\n${body(4)}export function read(): string {\n  return fs.readFileSync('x', 'utf8');\n}\n`,
    });
    branch(repo, 'ours-bring', () => git(repo, 'mv', 'other/util.ts', 'proj/util.ts'));
    branch(repo, 'theirs-touch', () => edit(repo, 'other/util.ts', "  return fs.readFileSync('x', 'utf8');", "  fs.readFileSync('y');\n  return fs.readFileSync('x', 'utf8');"));
    branch(repo, 'theirs-link', () => {
      git(repo, 'rm', '-q', '-r', 'proj');
      fs.symlinkSync('other', path.join(repo, 'proj'));
    });
    git(repo, 'checkout', '-q', '-f', 'base');
    const cacheDir = tmp('cg-merge-check3-cache-');
    const projectPath = path.join(repo, 'proj');
    const brought = await runMergeCheck(repo, 'ours-bring', 'theirs-touch', { cacheDir, projectPath });
    expect([brought.breaks, brought.lostLinks]).toEqual([[], []]);
    const linked = await runMergeCheck(repo, 'ours-bring', 'theirs-link', { cacheDir, projectPath });
    expect(linked.status).toBe('checked');
  }, 180_000);
});

describe('runMergeCheck on bases that conflict, mounted routes and conflicts around the project', () => {
  const made: string[] = [];
  const tmp = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    made.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  });
  function repoWith(files: Record<string, string>): string {
    const repo = tmp('cg-merge-check4-');
    git(repo, 'init', '-q', '-b', 'base');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'commit.gpgsign', 'false');
    for (const [rel, text] of Object.entries(files)) write(repo, rel, text);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');
    return repo;
  }
  /** Merge `other` into the branch checked out, resolving any conflict with `files`. */
  function mergeResolving(repo: string, other: string, files: Record<string, string>): void {
    try {
      git(repo, 'merge', '-q', '--no-ff', '-m', `merge ${other}`, other);
    } catch {
      for (const [rel, text] of Object.entries(files)) write(repo, rel, text);
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '--no-edit');
    }
  }

  it('refuses two merge bases that conflict with each other, instead of comparing against their markers', async () => {
    const repo = repoWith({ 'src/x.ts': 'export const v = 0;\n' });
    branch(repo, 'A', () => write(repo, 'src/x.ts', 'export const v = 1;\n'));
    branch(repo, 'B', () => write(repo, 'src/x.ts', 'export const v = 2;\n'));
    git(repo, 'checkout', '-q', '-b', 'A1', 'A');
    mergeResolving(repo, 'B', { 'src/x.ts': 'export const v = 3;\n' });
    git(repo, 'checkout', '-q', '-b', 'B1', 'B');
    mergeResolving(repo, 'A', { 'src/x.ts': 'export const v = 3;\n' });
    git(repo, 'checkout', '-q', 'base');
    await expect(runMergeCheck(repo, 'A1', 'B1', { cacheDir: tmp('cg-merge-check4-cache-') })).rejects.toThrow(/merge bases .*conflict/);
  }, 60_000);

  it('tells apart two mounted routes written the same in their own files', async () => {
    const router = (handler: string) =>
      `import { Router } from 'express';\n\nconst router = Router();\n\nrouter.get('/:id', ${handler});\n\nfunction ${handler}(req: unknown, res: { json(v: unknown): void }): void {\n  res.json({});\n}\n\nexport default router;\n`;
    const app = (posts: string) =>
      `import express from 'express';\nimport users from './users';\nimport posts from './${posts}';\n\nconst app = express();\napp.use('/api/users', users);\napp.use('/api/posts', posts);\n\nexport default app;\n`;
    const repo = repoWith({
      'package.json': '{ "name": "merge-check-routes", "private": true, "dependencies": { "express": "4.18.2" } }\n',
      'server/app.ts': app('posts'),
      'server/users.ts': router('getUser'),
      'server/posts.ts': router('getPost'),
      'client/api.ts': 'export const ready = true;\n',
    });
    branch(repo, 'ours-reshape', () => {
      write(repo, 'server/users.ts', `import { Router } from 'express';\n\nconst router = Router();\n\nexport default router;\n`);
      git(repo, 'mv', 'server/posts.ts', 'server/post-detail.ts');
      write(repo, 'server/app.ts', app('post-detail'));
    });
    branch(repo, 'theirs-fetch', () =>
      write(repo, 'client/api.ts', `export const ready = true;\n\nexport async function load(): Promise<unknown[]> {\n  const user = await fetch('/api/users/1');\n  const post = await fetch('/api/posts/1');\n  return [await user.json(), await post.json()];\n}\n`),
    );
    git(repo, 'checkout', '-q', 'base');
    const r = await runMergeCheck(repo, 'ours-reshape', 'theirs-fetch', { cacheDir: tmp('cg-merge-check4-cache-') });
    expect(r.lostLinks.map((l) => [l.file, l.targetFile, l.targetQualifiedName])).toEqual([['client/api.ts', 'server/users.ts', 'GET /api/users/:id']]);
  }, 180_000);

  it('reports a conflict at a folder that holds the project', async () => {
    const repo = repoWith({ 'packages/a/x.ts': 'export const x = 1;\n' });
    branch(repo, 'ours-file', () => {
      git(repo, 'rm', '-q', '-r', 'packages');
      write(repo, 'packages', 'not a folder any more\n');
    });
    branch(repo, 'theirs-add', () => write(repo, 'packages/a/w.ts', 'export const w = 1;\n'));
    git(repo, 'checkout', '-q', '-f', 'base');
    const r = await runMergeCheck(repo, 'ours-file', 'theirs-add', {
      cacheDir: tmp('cg-merge-check4-cache-'),
      projectPath: path.join(repo, 'packages', 'a'),
    });
    expect(r.textualConflicts.some((c) => c.startsWith('/packages'))).toBe(true);
  }, 120_000);

  it('takes a file named like a folder and a tilde for no conflict around the project', async () => {
    const repo = repoWith({ 'packages/a/x.ts': 'export const x = 1;\n', 'packages~notes': 'one\n' });
    branch(repo, 'ours-notes', () => write(repo, 'packages~notes', 'two\n'));
    branch(repo, 'theirs-notes', () => write(repo, 'packages~notes', 'three\n'));
    git(repo, 'checkout', '-q', 'base');
    const r = await runMergeCheck(repo, 'ours-notes', 'theirs-notes', {
      cacheDir: tmp('cg-merge-check4-cache-'),
      projectPath: path.join(repo, 'packages', 'a'),
    });
    expect(r.textualConflicts).toEqual([]);
  }, 120_000);

  it('checks a project when the two merge bases conflict only outside it', async () => {
    const repo = repoWith({ 'packages/a/x.ts': 'export const x = 1;\n', 'packages/b/y.ts': 'export const y = 0;\n' });
    branch(repo, 'A', () => write(repo, 'packages/b/y.ts', 'export const y = 1;\n'));
    branch(repo, 'B', () => write(repo, 'packages/b/y.ts', 'export const y = 2;\n'));
    git(repo, 'checkout', '-q', '-b', 'A1', 'A');
    mergeResolving(repo, 'B', { 'packages/b/y.ts': 'export const y = 3;\n' });
    git(repo, 'checkout', '-q', '-b', 'B1', 'B');
    mergeResolving(repo, 'A', { 'packages/b/y.ts': 'export const y = 3;\n' });
    git(repo, 'checkout', '-q', 'base');
    const r = await runMergeCheck(repo, 'A1', 'B1', {
      cacheDir: tmp('cg-merge-check4-cache-'),
      projectPath: path.join(repo, 'packages', 'a'),
    });
    expect(r.status).toBe('checked');
  }, 120_000);
});
