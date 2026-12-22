/**
 * Work F# support does per reference, symbol or element must not grow with
 * the size of the file: each case counts the work at two sizes four times
 * apart (never the wall time, which a shared machine does not keep), or
 * bounds a parse that might not end.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { QueryBuilder } from '../src/db/queries';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { extractFromSource } from '../src/extraction/tree-sitter';
import { clearCsharpUnits, csharpUnitOf } from '../src/resolution/csharp-syntax';
import type { ResolutionContext } from '../src/resolution/types';
import { msbuildElements } from '../src/resolution/msbuild';

/** Characters `String.prototype.toLowerCase` read while `run` ran. */
function lowercasedDuring(run: () => void): number {
  const original = String.prototype.toLowerCase;
  let read = 0;
  String.prototype.toLowerCase = function (this: string): string {
    read += this.length;
    return original.call(this);
  };
  try {
    run();
  } finally {
    String.prototype.toLowerCase = original;
  }
  return read;
}

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['csharp', 'fsharp']);
});

const savedTimeout = process.env.CODEGRAPH_PARSE_TIMEOUT_MS;
afterEach(() => {
  if (savedTimeout === undefined) delete process.env.CODEGRAPH_PARSE_TIMEOUT_MS;
  else process.env.CODEGRAPH_PARSE_TIMEOUT_MS = savedTimeout;
});

describe('FS7: the C# a lookup into F# reads is parsed within the index parse budget', () => {
  const bigCsharp = (): string => {
    let text = 'class Big {\n';
    // Under 100 KB, so the budget is not scaled past the one set.
    for (let i = 0; i < 2_500; i++) text += `  int M${i}(int a) { return a + ${i}; }\n`;
    return `${text}}\n`;
  };
  const contextFor = (text: string): ResolutionContext => ({ readFile: () => text }) as unknown as ResolutionContext;

  it('gives up a parse past the budget, reading nothing of the file', () => {
    process.env.CODEGRAPH_PARSE_TIMEOUT_MS = '1';
    const context = contextFor(bigCsharp());
    try {
      expect(csharpUnitOf('Big.cs', context)).toBeNull();
    } finally {
      clearCsharpUnits(context);
    }
  });

  it('reads the same file within the default budget', () => {
    const context = contextFor(bigCsharp());
    try {
      expect(csharpUnitOf('Big.cs', context)?.root.type).toBe('compilation_unit');
    } finally {
      clearCsharpUnits(context);
    }
  });
});

describe('FS8: an MSBuild file is lower-cased once, not once per element', () => {
  const legacyCsproj = (items: number): string => {
    let xml = '<Project>\n  <ItemGroup>\n';
    for (let i = 0; i < items; i++) xml += `    <Compile Include="Src\\File${i}.cs">\n      <SubType>Code</SubType>\n    </Compile>\n`;
    return `${xml}  </ItemGroup>\n</Project>\n`;
  };

  it('reads four times the items with about four times the work, and still reads each item', () => {
    const work = (items: number): number => lowercasedDuring(() => {
      expect(msbuildElements(legacyCsproj(items), new Set(['compile'])).length).toBe(items);
    });
    const small = work(1_000);
    const large = work(4_000);
    expect(large / small).toBeLessThan(5);
  });
});

/**
 * Native `node.parent` reads while `run` ran. The runtime answers one by
 * descending from the root and scanning each level's children, so in a flat
 * module each costs the declarations before the node.
 */
function nativeParentReadsDuring(run: () => void): number {
  const proto = Object.getPrototypeOf(getParser('fsharp')!.parse('let x = 1')!.rootNode) as object;
  const original = Object.getOwnPropertyDescriptor(proto, 'parent')!;
  let reads = 0;
  Object.defineProperty(proto, 'parent', {
    configurable: true,
    get(this: unknown) {
      reads++;
      return original.get!.call(this);
    },
  });
  try {
    run();
  } finally {
    Object.defineProperty(proto, 'parent', original);
  }
  return reads;
}

describe('FS9: F# extraction reads no parent by descending from the root', () => {
  const flatModule = (bindings: number): string => {
    let source = 'module Flat\n\n';
    for (let i = 0; i < bindings; i++) source += `let f${i} x = g${i} (h x) |> k ${i}\n`;
    return source;
  };

  it('extracts four times the bindings of a flat module with no more native parent reads, and every call', () => {
    const reads = (bindings: number): number => nativeParentReadsDuring(() => {
      const result = extractFromSource('Flat.fs', flatModule(bindings), 'fsharp');
      expect(result.unresolvedReferences.filter((r) => r.referenceKind === 'calls').length).toBe(3 * bindings);
    });
    const small = reads(500);
    const large = reads(2_000);
    expect(large).toBeLessThanOrEqual(small);
  });
});

/**
 * Reads of a file's nodes, one per element, while `run` ran: each list
 * `getNodesByFile` returns is counted as resolution scans it.
 */
async function fileNodeReadsDuring(run: () => Promise<void>): Promise<number> {
  const original = QueryBuilder.prototype.getNodesByFile;
  let reads = 0;
  QueryBuilder.prototype.getNodesByFile = function (this: QueryBuilder, filePath: string) {
    const nodes = original.call(this, filePath);
    return new Proxy(nodes, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
  };
  try {
    await run();
  } finally {
    QueryBuilder.prototype.getNodesByFile = original;
  }
  return reads;
}

describe('FS10: F# scope rules read a file\'s nodes once, not once per candidate', () => {
  const flatModule = (blocks: number): string => {
    let source = 'module Flat\n\n';
    for (let i = 0; i < blocks; i++) {
      source += `type private T${i}() =\n    member _.M() = ${i}\n\n`;
      source += `type U${i} =\n    | C${i} of int\n    | D${i}\n\n`;
      source += `let rec a${i} x = b${i} x\nand b${i} x = T${i}().M() + a${i} x\n\n`;
    }
    return source;
  };

  it('resolves four times the declarations with about four times the reads, linking each recursive call', async () => {
    const work = async (blocks: number): Promise<number> => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-fs10-'));
      fs.writeFileSync(path.join(dir, 'Flat.fs'), flatModule(blocks));
      fs.writeFileSync(path.join(dir, 'Use.cs'), 'class Use { int M() { return Flat.a0(1); } }\n');
      let project: CodeGraph | null = null;
      try {
        const reads = await fileNodeReadsDuring(async () => {
          project = await CodeGraph.init(dir, { index: true });
        });
        const p = project! as CodeGraph;
        const nodes = p.getNodesInFile('Flat.fs');
        const byId = new Map(nodes.map((n) => [n.id, n]));
        const calls = p.getOutgoingEdgesFrom(nodes.map((n) => n.id)).filter((e) => e.kind === 'calls')
          .map((e) => `${byId.get(e.source)!.name}->${p.getNode(e.target)!.name}`);
        for (let i = 0; i < blocks; i += Math.max(1, Math.floor(blocks / 7))) {
          expect(calls).toContain(`a${i}->b${i}`);
          expect(calls).toContain(`b${i}->a${i}`);
        }
        return reads;
      } finally {
        (project as CodeGraph | null)?.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    const small = await work(100);
    const large = await work(400);
    expect(large / small).toBeLessThan(6);
  }, 300_000);
});

/** Children the runtime listed through `namedChildren` while `run` ran: what walking a syntax tree costs. */
async function namedChildrenListedDuring(run: () => Promise<void>): Promise<number> {
  const proto = Object.getPrototypeOf(getParser('csharp')!.parse('class A {}')!.rootNode) as object;
  const original = Object.getOwnPropertyDescriptor(proto, 'namedChildren')!;
  let listed = 0;
  Object.defineProperty(proto, 'namedChildren', {
    configurable: true,
    get(this: unknown) {
      const children = original.get!.call(this) as unknown[];
      listed += children.length;
      return children;
    },
  });
  try {
    await run();
  } finally {
    Object.defineProperty(proto, 'namedChildren', original);
  }
  return listed;
}

describe('FS12: a C# name looked up in F# finds its local binder without walking the statements before it', () => {
  const longMethod = (statements: number): string => {
    let source = 'using Shop;\nclass Use {\n  int M(int p) {\n    var total = 0;\n';
    for (let i = 0; i < statements; i++) source += `    var v${i} = Pricing.discount(p + ${i});\n`;
    return `${source}    return total;\n  }\n}\n`;
  };

  it('resolves four times the calls in one method with about four times the tree walking, linking each', async () => {
    const work = async (statements: number): Promise<number> => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-fs12-'));
      fs.writeFileSync(path.join(dir, 'Lib.fs'), 'namespace Shop\n\nmodule Pricing =\n    let discount x = x\n');
      fs.writeFileSync(path.join(dir, 'Use.cs'), longMethod(statements));
      let project: CodeGraph | null = null;
      try {
        const listed = await namedChildrenListedDuring(async () => {
          project = await CodeGraph.init(dir, { index: true });
        });
        const p = project! as CodeGraph;
        const calls = p.getOutgoingEdgesFrom(p.getNodesInFile('Use.cs').map((n) => n.id))
          .filter((e) => e.kind === 'calls' && p.getNode(e.target)!.qualifiedName === 'Shop::Pricing::discount');
        expect(calls.length).toBe(statements);
        return listed;
      } finally {
        (project as CodeGraph | null)?.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    const small = await work(250);
    const large = await work(1_000);
    expect(large / small).toBeLessThan(6);
  }, 300_000);
});
