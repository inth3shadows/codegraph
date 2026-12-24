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

/**
 * What walking syntax trees cost while `run` ran, in the units the runtime
 * spends: children listed (`namedChildren`, `children`), nodes a
 * `descendantsOfType` returned, and native `parent` reads, which descend from
 * the root and scan each level's children.
 */
function countTreeWork(): { work: () => number; restore: () => void } {
  const proto = Object.getPrototypeOf(getParser('csharp')!.parse('class A {}')!.rootNode) as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor>();
  let work = 0;
  for (const key of ['namedChildren', 'children']) {
    const original = Object.getOwnPropertyDescriptor(proto, key)!;
    saved.set(key, original);
    Object.defineProperty(proto, key, {
      configurable: true,
      get(this: unknown) {
        const children = original.get!.call(this) as unknown[];
        work += children.length;
        return children;
      },
    });
  }
  const parent = Object.getOwnPropertyDescriptor(proto, 'parent')!;
  saved.set('parent', parent);
  Object.defineProperty(proto, 'parent', {
    configurable: true,
    get(this: unknown) {
      work++;
      return parent.get!.call(this);
    },
  });
  const descendants = Object.getOwnPropertyDescriptor(proto, 'descendantsOfType')!;
  saved.set('descendantsOfType', descendants);
  Object.defineProperty(proto, 'descendantsOfType', {
    configurable: true,
    writable: true,
    value(this: unknown, ...args: unknown[]) {
      const found = (descendants.value as (...a: unknown[]) => unknown[]).apply(this, args);
      work += found.length;
      return found;
    },
  });
  return { work: () => work, restore: () => { for (const [key, descriptor] of saved) Object.defineProperty(proto, key, descriptor); } };
}

function treeWorkDuringSync(run: () => void): number {
  const counting = countTreeWork();
  try {
    run();
  } finally {
    counting.restore();
  }
  return counting.work();
}

describe('FV2: an F# abstract member finds a `default` beside it without scanning the type\'s members', () => {
  const manyAbstract = (members: number): string => {
    let source = 'module Bindings\n\ntype IApi =\n';
    for (let i = 0; i < members; i++) source += `    abstract M${i} : int -> int\n`;
    return source;
  };
  const withDefault = 'module Base\n\n[<AbstractClass>]\ntype Shape() =\n    abstract Area : unit -> float\n    default _.Area() = 0.0\n    abstract Name : string\n';
  it('extracts four times the abstract members with about four times the tree work, and keeps the `default` rule', async () => {
    const work = (members: number): number => treeWorkDuringSync(() => {
      const result = extractFromSource('Bindings.fs', manyAbstract(members), 'fsharp');
      expect(result.nodes.filter((n) => n.isAbstract).length).toBe(members);
    });
    const shape = extractFromSource('Base.fs', withDefault, 'fsharp').nodes.filter((n) => n.name === 'Area' || n.name === 'Name');
    // `abstract Area` with `default Area` beside it is one member, the default's; `Name` has none.
    expect(shape.filter((n) => n.name === 'Area').length).toBe(1);
    expect(shape.filter((n) => n.name === 'Area')[0]!.isAbstract).toBeFalsy();
    expect(shape.filter((n) => n.name === 'Name' && n.isAbstract).length).toBe(1);
    const small = work(1_000);
    const large = work(4_000);
    expect(large / small).toBeLessThan(6);
  });
});

describe('V8: which of many overloads a call means is settled in one pass over them', () => {
  /** How many list items `some`, `every`, `map`, `filter` and `reduce` are handed while a project with `n` overloads is indexed. */
  const visited = async (n: number): Promise<number> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-overloads-'));
    const each = (line: (i: number) => string, count = n): string => Array.from({ length: count }, (_, i) => line(i)).join('\n');
    fs.writeFileSync(path.join(dir, 'A.fs'), `namespace Shop\n${each((i) => `type T${i}() = class end`)}\ntype Base() =\n${each((i) => `    member _.Go(x: T${i}) = 1`)}\ntype R() =\n    inherit Base()\n${each((i) => `    member _.Go(x: T${i}, y: int) = 1`)}\n`);
    fs.writeFileSync(path.join(dir, 'Use.fs'), `module App.Use\nopen Shop\n${each((i) => `let f${i} (r: R) = r.Go(T${i}())`, 20)}\n`);
    const names = ['some', 'every', 'map', 'filter', 'reduce'] as const;
    const originals = names.map((name) => Array.prototype[name] as (...args: unknown[]) => unknown);
    let items = 0;
    try {
      names.forEach((name, i) => {
        (Array.prototype as unknown as Record<string, unknown>)[name] = function (this: unknown[], ...args: unknown[]): unknown {
          items += this.length;
          return originals[i]!.apply(this, args);
        };
      });
      const graph = await CodeGraph.init(dir, { index: true });
      const targets = graph.getOutgoingEdgesFrom(graph.getNodesInFile('Use.fs').map((node) => node.id))
        .filter((e) => e.kind === 'calls').map((e) => graph.getNode(e.target)!).filter((node) => node.name === 'Go');
      graph.close();
      expect(targets.map((node) => node.startLine).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => n + 3 + i));
    } finally {
      names.forEach((name, i) => ((Array.prototype as unknown as Record<string, unknown>)[name] = originals[i]));
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return items;
  };

  it('four times the overloads, about four times the work', async () => {
    const small = await visited(40);
    expect((await visited(160)) / small).toBeLessThan(8);
  });
});
