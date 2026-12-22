/**
 * A sync of an F# project ends where a full index of the same tree does. Each
 * case indexes the first tree, edits it, syncs, and compares the edges with a
 * full index of the final tree in a folder of its own — and names the edge the
 * edit must leave, so a fix cannot pass by dropping edges on both sides.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { ExtractionOrchestrator } from '../src/extraction';

type Files = Record<string, string | null>;

const roots: string[] = [];
const graphs: CodeGraph[] = [];
afterEach(() => {
  for (const g of graphs.splice(0)) g.close();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-sync-'));
  roots.push(root);
  return root;
}

function write(root: string, files: Files): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    if (content === null) {
      fs.rmSync(abs, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

/** Every edge but `contains`, as `kind source -> target` by qualified name. */
function edges(graph: CodeGraph): string[] {
  const nodes = graph.getFiles().flatMap((f) => graph.getNodesInFile(f.path));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return graph.getOutgoingEdgesFrom(nodes.map((n) => n.id))
    .filter((e) => e.kind !== 'contains')
    .map((e) => `${e.kind} ${byId.get(e.source)?.qualifiedName} -> ${graph.getNode(e.target)?.qualifiedName}`)
    .sort();
}

/** The edges after indexing `before`, applying `edit` and syncing, and those of a full index of the result. */
async function syncedAndFull(before: Files, edit: Files): Promise<{ synced: string[]; full: string[] }> {
  const root = tempRoot();
  write(root, before);
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  write(root, edit);
  await graph.sync();
  const fresh = tempRoot();
  write(fresh, { ...before, ...edit });
  const full = await CodeGraph.init(fresh, { index: true });
  graphs.push(full);
  return { synced: edges(graph), full: edges(full) };
}

describe('FS5: an .fsi edit that shows a name moves what that name means', () => {
  it('rebinds a name a signature newly shows from the namesake it shadowed', async () => {
    const { synced, full } = await syncedAndFull(
      {
        'Other.fs': 'module Other\n\nlet helper x = x + 1\n',
        'Lib.fsi': 'module Lib\n\nval shown : int -> int\n',
        'Lib.fs': 'module Lib\n\nlet shown x = x\nlet helper x = x\n',
        'Use.fs': 'module Use\n\nopen Other\nopen Lib\n\nlet go () = helper 1\n',
      },
      { 'Lib.fsi': 'module Lib\n\nval shown : int -> int\nval helper : int -> int\n' },
    );
    expect(full).toContain('calls Use::go -> Lib::helper');
    expect(synced).toEqual(full);
  });
});

describe('FS6: an .fsproj edit re-opens the C# that can see F#, not every C# reference', () => {
  it('leaves C# that names nothing of F# bound, and ends where a full index does', async () => {
    let csharp = '';
    for (let i = 0; i < 20; i++) csharp += `class C${i} { public void M() { new C${(i + 1) % 20}().M(); } }\n`;
    const before: Files = {
      'App.fsproj': '<Project><ItemGroup><Compile Include="Lib.fs" /><Compile Include="Extra.fs" /></ItemGroup></Project>',
      'Lib.fs': 'namespace Shop\n\nmodule Pricing =\n    let discount x = x\n',
      'Extra.fs': 'namespace Shop\n\nmodule Extra =\n    let more x = x\n',
      'Use.cs': 'using Shop;\nclass Use { int M() { return Pricing.discount(1) + Extra.more(2); } }\n',
      'Other.cs': csharp,
    };
    const root = tempRoot();
    write(root, before);
    const graph = await CodeGraph.init(root, { index: true });
    graphs.push(graph);
    const reopened: string[] = [];
    const proto = ExtractionOrchestrator.prototype as unknown as { reopenEdges(edges: Array<{ sourceFilePath: string }>): number };
    const realReopen = proto.reopenEdges;
    const counting = vi.spyOn(proto, 'reopenEdges').mockImplementation(function (this: unknown, edges) {
      for (const e of edges) reopened.push(e.sourceFilePath);
      return realReopen.call(this, edges);
    });
    try {
      const edit: Files = {
        'App.fsproj': '<Project><ItemGroup><Compile Include="Extra.fs" /><Compile Include="Lib.fs" /></ItemGroup></Project>',
      };
      write(root, edit);
      await graph.sync();
      const fresh = tempRoot();
      write(fresh, { ...before, ...edit });
      const full = await CodeGraph.init(fresh, { index: true });
      graphs.push(full);
      expect(edges(full)).toContain('calls Use::M -> Shop::Pricing::discount');
      expect(edges(graph)).toEqual(edges(full));
      expect(reopened.filter((f) => f === 'Other.cs')).toEqual([]);
    } finally {
      counting.mockRestore();
    }
  });
});


describe('FS16: a C# call parked before the F# it names was declared links once a sync adds it under its .NET name', () => {
  it('links a `[<CompiledName>]` function and a union case\'s `New<Case>` added after the C# caller', async () => {
    const { synced, full } = await syncedAndFull(
      {
        'Lib.fs': 'namespace Shop\n\nmodule Lib =\n    let other x = x\n\ntype Shape =\n    | Empty\n',
        'Use.cs': 'using Shop;\npublic class Use\n{\n    public int A() { return Lib.Apply(1); }\n    public object B() { return Shape.NewCircle(1.0); }\n}\n',
      },
      { 'Lib.fs': 'namespace Shop\n\nmodule Lib =\n    let other x = x\n    [<CompiledName("Apply")>]\n    let apply x = x\n\ntype Shape =\n    | Empty\n    | Circle of float\n' },
    );
    expect(full).toContain('calls Use::A -> Shop::Lib::apply');
    expect(full).toContain('calls Use::B -> Shop::Shape::Circle');
    expect(synced).toEqual(full);
  });
});
