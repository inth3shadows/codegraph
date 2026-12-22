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

describe('FV3: an .fsi edit moves a Razor reference as a full index does', () => {
  const lib = 'namespace Shop\n\nmodule Lib =\n    let helper x = x\n    let shown x = x\n';
  const razor = '@using Shop\n\n<p>@Lib.helper(1)</p>\n\n@code {\n    private int Go() { return Lib.helper(1); }\n}\n';
  it('drops a Razor call into a name the signature now hides', async () => {
    const { synced, full } = await syncedAndFull(
      { 'Lib.fsi': 'namespace Shop\n\nmodule Lib =\n    val helper : int -> int\n    val shown : int -> int\n', 'Lib.fs': lib, 'Page.razor': razor },
      { 'Lib.fsi': 'namespace Shop\n\nmodule Lib =\n    val shown : int -> int\n' },
    );
    expect(full.some((e) => e.endsWith('-> Shop::Lib::helper'))).toBe(false);
    expect(synced).toEqual(full);
  });
  it('links a Razor call into a name the signature now shows', async () => {
    const { synced, full } = await syncedAndFull(
      { 'Lib.fsi': 'namespace Shop\n\nmodule Lib =\n    val shown : int -> int\n', 'Lib.fs': lib, 'Page.razor': razor },
      { 'Lib.fsi': 'namespace Shop\n\nmodule Lib =\n    val helper : int -> int\n    val shown : int -> int\n' },
    );
    expect(full.some((e) => e.endsWith('-> Shop::Lib::helper'))).toBe(true);
    expect(synced).toEqual(full);
  });
});

describe('FV4: an .fsi edit moves a C# reference under the name .NET gives the F#', () => {
  it('links a `[<CompiledName>]` function and a `<M>Module` member once the signature shows them', async () => {
    const lib = 'namespace Shop\n\nmodule Lib =\n    [<CompiledName("Apply")>]\n    let apply x = x\n\ntype Shape =\n    | Empty\n    | Circle of float\n\ntype Widget = { N: int }\n\nmodule Widget =\n    let make () = { N = 1 }\n';
    const hidden = 'namespace Shop\n\nmodule Lib =\n    val other : int\n\ntype Shape =\n    | Empty\n';
    const shown = 'namespace Shop\n\nmodule Lib =\n    [<CompiledName("Apply")>]\n    val apply : int -> int\n\ntype Shape =\n    | Empty\n    | Circle of float\n\ntype Widget = { N: int }\n\nmodule Widget =\n    val make : unit -> Widget\n';
    // `Apply` is written alone, so nothing but its .NET name ties the reference to the file.
    const csharp = 'using Shop;\nusing static Shop.Lib;\npublic class Use\n{\n    public int A() { return Apply(1); }\n    public object C() { return WidgetModule.make(); }\n}\n';
    const { synced, full } = await syncedAndFull(
      { 'Lib.fsi': hidden, 'Lib.fs': lib, 'Use.cs': csharp },
      { 'Lib.fsi': shown },
    );
    expect(full).toContain('calls Use::A -> Shop::Lib::apply');
    expect(full).toContain('calls Use::C -> Shop::Widget::make');
    expect(synced).toEqual(full);
  });
});

describe('FV7: an F# edit that changes the name .NET gives a declaration moves the C# that names it', () => {
  const csharp = 'using Shop;\npublic class Use\n{\n    public int A() { return Lib.Apply(1); }\n    public int L() { return Lib.apply(1); }\n    public int R() { return Lib.Run(1); }\n    public object W() { return Widget.make(); }\n}\n';
  const lib = (attribute: string, widgetType: boolean): string =>
    `namespace Shop\n\nmodule Lib =\n${attribute}    let apply x = x\n\n${widgetType ? 'type Widget = { N: int }\n\n' : ''}module Widget =\n    let make () = 1\n`;
  it('drops the call of an old `[<CompiledName>]` and links the new one', async () => {
    const { synced, full } = await syncedAndFull(
      { 'Lib.fs': lib('    [<CompiledName("Apply")>]\n', false), 'Use.cs': csharp },
      { 'Lib.fs': lib('    [<CompiledName("Run")>]\n', false) },
    );
    expect(full).toContain('calls Use::R -> Shop::Lib::apply');
    expect(full.some((e) => e.startsWith('calls Use::A '))).toBe(false);
    expect(synced).toEqual(full);
  });
  it('moves the call when a `[<CompiledName>]` is removed, or added under an existing call', async () => {
    const removed = await syncedAndFull(
      { 'Lib.fs': lib('    [<CompiledName("Apply")>]\n', false), 'Use.cs': csharp },
      { 'Lib.fs': lib('', false) },
    );
    expect(removed.full).toContain('calls Use::L -> Shop::Lib::apply');
    expect(removed.synced).toEqual(removed.full);
    const added = await syncedAndFull(
      { 'Lib.fs': lib('', false), 'Use.cs': csharp },
      { 'Lib.fs': lib('    [<CompiledName("Apply")>]\n', false) },
    );
    expect(added.full).toContain('calls Use::A -> Shop::Lib::apply');
    expect(added.full.some((e) => e.startsWith('calls Use::L '))).toBe(false);
    expect(added.synced).toEqual(added.full);
  });
  it('drops `Widget.make` once a `type Widget` beside the module makes it `WidgetModule`', async () => {
    const { synced, full } = await syncedAndFull(
      { 'Lib.fs': lib('', false), 'Use.cs': csharp },
      { 'Lib.fs': lib('', true) },
    );
    expect(full).toContain('calls Use::L -> Shop::Lib::apply');
    expect(full.some((e) => e.startsWith('calls Use::W '))).toBe(false);
    expect(synced).toEqual(full);
  });
});

describe('FV7/FS6: an F# edit re-opens only the references naming a name whose meaning moved', () => {
  it('leaves C# that names none of them bound, and ends where a full index does', async () => {
    let csharp = '';
    for (let i = 0; i < 20; i++) csharp += `class C${i} { public void M() { new C${(i + 1) % 20}().M(); } }\n`;
    const before: Files = {
      'Lib.fs': 'namespace Shop\n\nmodule Lib =\n    [<CompiledName("Apply")>]\n    let apply x = x\n',
      'Use.cs': 'using Shop;\npublic class Use { public int A() { return Lib.Apply(1); } public int R() { return Lib.Run(1); } }\n',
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
      const edit: Files = { 'Lib.fs': 'namespace Shop\n\nmodule Lib =\n    [<CompiledName("Run")>]\n    let apply x = x\n' };
      write(root, edit);
      await graph.sync();
      const fresh = tempRoot();
      write(fresh, { ...before, ...edit });
      const full = await CodeGraph.init(fresh, { index: true });
      graphs.push(full);
      expect(edges(full)).toContain('calls Use::R -> Shop::Lib::apply');
      expect(edges(graph)).toEqual(edges(full));
      expect(reopened).toContain('Use.cs');
      expect(reopened.filter((f) => f === 'Other.cs')).toEqual([]);
    } finally {
      counting.mockRestore();
    }
  });
});
