/**
 * FS4: the synchronous public `resolveReferences()` on an index holding F#
 * beside C#, in a process that never loaded the C# grammar (which only loads
 * asynchronously), must not throw. What it cannot look up yet it leaves as it
 * was, for the next asynchronous pass, rather than failing it.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const DIST_INDEX = path.join(__dirname, '..', 'dist', 'index.js');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('FS4: resolveReferences() on a mixed F#/C# index in a fresh process', () => {
  it('does not throw, keeps the C# call into F#, and leaves an unresolved C# reference as it was', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-unprepared-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'Lib.fs'), `namespace Shop

module Pricing =
    let discount x = x
`);
    fs.writeFileSync(path.join(dir, 'Use.cs'), `using Shop;
class Use { int M() { return Pricing.discount(1) + Missing.Thing(2); } }
`);
    const built = await CodeGraph.init(dir, { index: true });
    built.close();

    // A fresh process: nothing there has loaded the C# grammar.
    const script = `
const { CodeGraph } = require(${JSON.stringify(DIST_INDEX)});
(async () => {
  const cg = await CodeGraph.open(${JSON.stringify(dir)});
  const calls = () => cg.getOutgoingEdgesFrom(cg.getNodesInFile('Use.cs').map((n) => n.id))
    .filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target).qualifiedName);
  let threw = null;
  try { cg.resolveReferences(); } catch (e) { threw = e.message; }
  process.stdout.write(JSON.stringify({ threw, calls: calls() }));
  cg.close();
})();`;
    const run = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 120_000 });
    expect(run.status, run.stderr).toBe(0);
    const out = JSON.parse(run.stdout) as { threw: string | null; calls: string[] };
    expect(out.threw).toBeNull();
    expect(out.calls).toEqual(['Shop::Pricing::discount']);

    // The reference it set aside is still there for the next pass that can read C#.
    const reopened = await CodeGraph.open(dir);
    try {
      await reopened.sync();
      const calls = reopened.getOutgoingEdgesFrom(reopened.getNodesInFile('Use.cs').map((n) => n.id))
        .filter((e) => e.kind === 'calls').map((e) => reopened.getNode(e.target)!.qualifiedName);
      expect(calls).toEqual(['Shop::Pricing::discount']);
    } finally {
      reopened.close();
    }
  });
});
