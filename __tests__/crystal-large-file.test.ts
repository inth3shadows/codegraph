/**
 * Extracting a Crystal file costs in proportion to its size, a module-wrapped
 * one included: the extractor asks nothing of a node's ancestors through
 * `node.parent`, which walks down from the root past every sibling before the
 * node's ancestor at each level, and steps through no list of children by
 * index. Both read a module's body once for each type in it, so a file of n
 * types cost n squared. The work is counted, not timed: each `.parent` the
 * Crystal extractor reads is weighted by how far into the module's body the
 * node is, and each `namedChild(i)` by `i`. Four times the types must cost at
 * most eight times the work, and the answers must be the ones a small file
 * gives, four times over.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Node as TSNode } from 'web-tree-sitter';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

function moduleOf(types: number): string {
  const out = ['module App'];
  for (let i = 0; i < types; i++) {
    out.push(`  enum Level${i}
    Low = 1
    High = 2
  end

  class Worker${i} < Base
    getter name${i} : String = "x"
    private property count${i} = build_count

    def run${i}(arg)
      total = arg
      helper${i}
      [1, 2].each do |x|
        y = x
        compute y
      end
      begin
        work
      rescue ex
        ex
      end
      return finish
    end

    private def helper${i}
      total
    end
  end
`);
  }
  out.push('end', '');
  return out.join('\n');
}

/** What extracting `source` costs the Crystal extractor, and what it finds. */
function extractCounting(source: string) {
  const proto = TSNode.prototype as unknown as Record<string, unknown>;
  const parent = Object.getOwnPropertyDescriptor(proto, 'parent')!;
  const namedChild = proto.namedChild as (this: TSNode, i: number) => TSNode | null;
  const bodyStarts: number[] = [];
  let work = 0;
  // The frame that read: [1] is this function, [2] the wrapper below.
  const fromCrystal = (): boolean => (new Error().stack ?? '').split('\n')[3]?.includes('languages/crystal.ts') ?? false;
  /** How many of the module body's statements come before the one holding `at`. */
  const depthInBody = (at: number): number => {
    let lo = 0;
    let hi = bodyStarts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (bodyStarts[mid]! <= at) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  Object.defineProperty(proto, 'parent', {
    configurable: true,
    get(this: TSNode) {
      if (bodyStarts.length === 0) {
        const body = this.tree.rootNode.namedChildren.find((n) => n?.type === 'module_def')?.childForFieldName('body');
        for (const n of body?.namedChildren ?? []) if (n) bodyStarts.push(n.startIndex);
      }
      if (fromCrystal()) work += 1 + depthInBody(this.startIndex);
      return parent.get!.call(this);
    },
  });
  proto.namedChild = function (this: TSNode, i: number) {
    if (fromCrystal()) work += 1 + i;
    return namedChild.call(this, i);
  };
  try {
    const result = extractFromSource('src/app.cr', source);
    return { work, result };
  } finally {
    Object.defineProperty(proto, 'parent', parent);
    proto.namedChild = namedChild;
  }
}

describe('Crystal extraction of a module-wrapped file', () => {
  it('costs at most eight times the work for four times the types, and finds four times as much', () => {
    const small = extractCounting(moduleOf(100));
    const large = extractCounting(moduleOf(400));
    expect(large.work).toBeLessThanOrEqual(8 * small.work);

    const refs = (r: typeof small.result) => r.unresolvedReferences ?? [];
    // Each type brings the same nodes and references; the file and the module are there once.
    expect(large.result.nodes.length - 2).toBe(4 * (small.result.nodes.length - 2));
    expect(refs(large.result).length).toBe(4 * refs(small.result).length);

    const r = large.result;
    const callsOf = (method: string) => refs(r)
      .filter((x) => x.referenceKind === 'calls' && x.fromNodeId === r.nodes.find((n) => n.name === method)?.id)
      .map((x) => x.referenceName).sort();
    // Bare calls, and the locals, parameters and rescue variable that are none.
    expect(callsOf('run399')).toEqual(['[1, 2].each', 'compute', 'finish', 'helper399', 'work']);
    expect(callsOf('helper399')).toEqual(['total']);
    const node = (name: string) => r.nodes.find((n) => n.name === name);
    expect(node('helper399')?.visibility).toBe('private');
    expect(node('run399')?.visibility).not.toBe('private');
    expect(node('count399')?.visibility).toBe('private');
    expect(node('name399')?.visibility).not.toBe('private');
    expect(r.nodes.filter((n) => n.kind === 'enum_member' && n.qualifiedName.startsWith('App::Level399::')).map((n) => n.name))
      .toEqual(['Low', 'High']);
  });
});

/** How many list elements resolving the files' references steps through, and how many calls link. */
async function resolveCounting(files: Record<string, string>): Promise<{ work: number; calls: number }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-crystal-cost-'));
  for (const [rel, src] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), src);
  }
  const lists = Array.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const walks = ['filter', 'some', 'every', 'map', 'find', 'flatMap', 'forEach'];
  const plain = walks.map((name) => lists[name]!);
  const split = String.prototype.split;
  let work = 0;
  walks.forEach((name, i) => {
    lists[name] = function (this: unknown[], ...args: unknown[]) {
      work += this.length;
      return plain[i]!.apply(this, args);
    };
  });
  // What reading a record costs: its length.
  String.prototype.split = function (this: string, ...args: unknown[]) {
    work += this.length;
    return (split as (...a: unknown[]) => string[]).apply(this, args);
  } as typeof split;
  const cg = CodeGraph.initSync(root);
  try {
    await cg.indexAll();
    return { work, calls: cg.getNodesByKind('file').concat(cg.getNodesByKind('method')).reduce((n, node) => n + cg.getCallees(node.id).filter((c) => c.edge.kind === 'calls').length, 0) };
  } finally {
    walks.forEach((name, i) => { lists[name] = plain[i]!; });
    String.prototype.split = split;
    cg.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('Crystal resolution', () => {
  it('reads the top-level includes once, not once for each call', async () => {
    const suite = (n: number): Record<string, string> => ({
      'src/help.cr': 'module Help\n  def check(x)\n  end\nend\n',
      ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`spec/s${i}_spec.cr`, 'include Help\n' + 'check 1\n'.repeat(5)])),
    });
    const small = await resolveCounting(suite(50));
    const large = await resolveCounting(suite(200));
    expect(large.calls).toBe(4 * small.calls);
    expect(small.calls).toBeGreaterThan(0);
    expect(large.work).toBeLessThanOrEqual(8 * small.work);
  });

  it('reads a type\'s record once, however many instance variables and calls it has', async () => {
    const wide = (n: number): Record<string, string> => ({
      'src/dep.cr': 'class Dep\n  def go(x)\n  end\nend\n',
      'src/wide.cr': `class Wide\n  def initialize(\n${Array.from({ length: n }, (_, i) => `    @dep${i} : Dep, # (${i}`).join('\n')}\n  )\n  end\n${
        Array.from({ length: n }, (_, i) => `  def m${i}(d : Dep, sep = /\\(/)\n    @dep${i}.go 1\n    d.go 1\n  end`).join('\n')}\nend\n`,
    });
    const small = await resolveCounting(wide(100));
    const large = await resolveCounting(wide(400));
    expect(small.calls).toBe(100);
    expect(large.calls).toBe(4 * small.calls);
    expect(large.work).toBeLessThanOrEqual(8 * small.work);
  });

  it('looks a name up once, however many types define it and however many calls ask', async () => {
    // Each `hook` of an unrelated type is a candidate for every call; so is each overload.
    const wide = (n: number): Record<string, string> => ({
      'src/others.cr': Array.from({ length: n }, (_, i) => `class Other${i}\n  def hook(x)\n  end\nend\n`).join(''),
      'src/base.cr': `class Base\n${Array.from({ length: n }, (_, i) => `  def hook(a${i}, *, k${i})\n  end\n`).join('')}  def hook(x)\n  end\n  def self.make(x)\n  end\nend\n`,
      'src/leaf.cr': `class Leaf < Base\n${Array.from({ length: n }, (_, i) =>
        `  def m${i}(other : Base)\n    hook 1\n    other.hook 1\n    Leaf.make 1\n  end\n`).join('')}end\n`,
    });
    const small = await resolveCounting(wide(50));
    const large = await resolveCounting(wide(200));
    // `hook 1` and `other.hook 1` are one edge.
    expect(small.calls).toBeGreaterThanOrEqual(100);
    expect(large.calls).toBe(4 * small.calls);
    expect(large.work).toBeLessThanOrEqual(8 * small.work);
  });
});
