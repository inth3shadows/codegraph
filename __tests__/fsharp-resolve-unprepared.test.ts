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

  it('FV5: re-resolves C# references that cannot mean F# as without F#, and sets aside only those that may', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-unprepared-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'Lib.fs'), `namespace Shop

module Pricing =
    let discount x = x
`);
    fs.writeFileSync(path.join(dir, 'Tax.cs'), `namespace Shop.Tax { public static class Rates { public static int Vat(int x) { return x; } } }
`);
    fs.writeFileSync(path.join(dir, 'Use.cs'), `using Shop;
using Shop.Tax;
using P = Shop.Tax.Rates;
class Use {
  int M() { return Pricing.discount(1) + Rates.Vat(2); }
  int N() { return P.Vat(3); }
}
`);
    const built = await CodeGraph.init(dir, { index: true });
    const calls = (cg: CodeGraph): string[] => cg.getOutgoingEdgesFrom(cg.getNodesInFile('Use.cs').map((n) => n.id))
      .filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!.qualifiedName).sort();
    const full = calls(built);
    expect(full).toEqual(['Shop.Tax::Rates::Vat', 'Shop.Tax::Rates::Vat', 'Shop::Pricing::discount'].sort());
    // Every C# edge back to a reference, as a project-file edit does.
    (built as unknown as { orchestrator: { resurrectResolutionEdgesForLanguage(l: string): number } }).orchestrator.resurrectResolutionEdgesForLanguage('csharp');
    built.close();

    const script = `
const { CodeGraph } = require(${JSON.stringify(DIST_INDEX)});
(async () => {
  const cg = await CodeGraph.open(${JSON.stringify(dir)});
  cg.resolveReferences();
  const calls = cg.getOutgoingEdgesFrom(cg.getNodesInFile('Use.cs').map((n) => n.id))
    .filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target).qualifiedName).sort();
  process.stdout.write(JSON.stringify(calls));
  cg.close();
})();`;
    const run = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 120_000 });
    expect(run.status, run.stderr).toBe(0);
    // `Rates.Vat` and `P.Vat` name no F# declaration and resolve as they do without F#;
    // `Pricing.discount` (an F# name) waits for a pass that reads C#.
    expect(JSON.parse(run.stdout)).toEqual(['Shop.Tax::Rates::Vat', 'Shop.Tax::Rates::Vat']);

    const reopened = await CodeGraph.open(dir);
    try {
      await reopened.sync();
      expect(calls(reopened)).toEqual(full);
    } finally {
      reopened.close();
    }
  });
});
