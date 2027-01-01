/**
 * What is recorded of the arguments a C# call passes
 * (src/extraction/csharp-call-record.ts): read from the syntax tree, kept by
 * the reference, and by the edge the reference becomes.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resurrectRefFromDroppedEdge } from '../src/resolution/resurrect-ref';
import type { UnresolvedReference } from '../src/types';

let saved: string | undefined;

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['csharp', 'razor']);
});

beforeEach(() => {
  saved = process.env.CODEGRAPH_CSHARP_GRAMMAR;
  delete process.env.CODEGRAPH_CSHARP_GRAMMAR;
});

afterEach(() => {
  if (saved === undefined) delete process.env.CODEGRAPH_CSHARP_GRAMMAR;
  else process.env.CODEGRAPH_CSHARP_GRAMMAR = saved;
});

/** The calls in a method whose body is `body`. */
function calls(body: string): UnresolvedReference[] {
  const { unresolvedReferences, errors } = extractFromSource('src/U.cs', `public class U\n{\n    void Go(Order o)\n    {\n${body}\n    }\n}\n`, 'csharp');
  expect(errors).toEqual([]);
  return unresolvedReferences.filter((r) => r.referenceKind === 'calls');
}

/** What is recorded for each call, by the name it is written with. */
const recorded = (body: string): Record<string, string[] | undefined> =>
  Object.fromEntries(calls(body).map((r) => [r.referenceName, r.candidates]));

describe('the record of what a C# call passes', () => {
  /** The list a call is written with, and the entries recorded for it. */
  const CASES: Record<string, [list: string, entries: string[]]> = {
    'nothing': ['()', []],
    'values': ['(1, n, a < b, new Order(), x => x.Pay(1, 2), (1, 2), [1, 2])', ['_', '_', '_', '_', '_', '_', '_']],
    'texts, with brackets, commas and quotes in them': [
      '("a)", ",", @"C:\\", @"say ""(""", $"{string.Join(", ", xs)}", """(a", "b""", "\\"")', ['""', '""', '""', '""', '""', '""', '""']],
    'UTF-8 texts': ['("a"u8, """b"""u8, @"c"U8, "au8")', ['u8', 'u8', 'u8', '""']],
    'characters': ["(')', '\\'')", ["'c'", "'c'"]],
    'a text that is part of an argument': ['("a" + b, ("a"), s["a"])', ['_', '_', '_']],
    '`out`, `ref` and `in`': ['(out var x, out int y, out _, ref z, in w)', ['out _', 'out _', 'out _', 'ref _', 'in _']],
    'arguments given by name': ['(1, n: 2, @class: "a", to: out x)', ['_', 'n: _', 'class: ""', 'to: out _']],
    'comments and directives between them': ['(1, // two, )\n#pragma warning disable\n /* "three", */ "a" /* ) */)', ['_', '""']],
  };
  for (const [name, [list, entries]] of Object.entries(CASES)) {
    it(name, () => {
      expect(recorded(`o.Mix${list};`)['o.Mix']).toEqual(['csharp:call', ...entries]);
    });
  }

  it('is of each call alone, where one is written in another or on its result', () => {
    expect(recorded('E.Put(Q.Put(1), "a", "b");')).toEqual({
      'E.Put': ['csharp:call', '_', '""', '""'],
      'Q.Put': ['csharp:call', '_'],
    });
    expect(calls('o.Mix("a").Mix(1, 2);').map((r) => r.candidates)).toEqual([['csharp:call', '_', '_'], ['csharp:call', '""']]);
  });

  it('is made for a bare call and through `?.` and `!.`', () => {
    expect(recorded('Run("a"); o?.Ship(1); o!.Send();')).toEqual({
      'Run': ['csharp:call', '""'], 'o.Ship': ['csharp:call', '_'], 'o.Send': ['csharp:call'],
    });
  });

  it('is not made for a file the older grammar reads', () => {
    expect(recorded('o.Mix(1,\n#if NET8_0\n 2\n#else\n 3\n#endif\n);')).toEqual({ 'o.Mix': undefined });
    process.env.CODEGRAPH_CSHARP_GRAMMAR = '0.23.5';
    expect(recorded('o.Mix(1, "a");')).toEqual({ 'o.Mix': undefined });
  });

  it('is kept by the edge a call becomes, in a C# file and in a Razor page, for the reference a sync makes of it again', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-calls-'));
    try {
      fs.writeFileSync(path.join(root, 'E.cs'), 'namespace App;\npublic static class E\n{\n    public static void Mix(int n, string s) { }\n}\n');
      fs.writeFileSync(path.join(root, 'U.cs'), 'namespace App;\npublic class U\n{\n    void Go() { E.Mix(1, s: "a"); }\n}\n');
      fs.writeFileSync(path.join(root, 'P.razor'), '@using App\n@using static App.E\n@code {\n    void Go() { Mix(1, "a"); }\n}\n');
      const cg = await CodeGraph.init(root, { index: true });
      try {
        const mix = cg.getNodesInFile('E.cs').find((n) => n.name === 'Mix')!;
        const edges = cg.getIncomingEdges(mix.id).filter((e) => e.kind === 'calls');
        const again = edges.map((e) => {
          const from = cg.getNode(e.source)!;
          return [from.language, resurrectRefFromDroppedEdge({ ...e, sourceFilePath: from.filePath, sourceLanguage: from.language })?.candidates];
        });
        expect(Object.fromEntries(again)).toEqual({ csharp: ['csharp:call', '_', 's: ""'], razor: ['csharp:call', '_', '""'] });
      } finally {
        cg.close();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
