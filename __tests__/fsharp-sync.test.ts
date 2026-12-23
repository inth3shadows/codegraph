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
import { ReferenceResolver } from '../src/resolution';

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

describe('round 4: whatever an F# file declares that another file is resolved by, a sync follows', () => {
  const ends = async (before: Files, edit: Files, has: string[], hasNot: string[] = []): Promise<void> => {
    const { synced, full } = await syncedAndFull(before, edit);
    for (const e of has) expect(full).toContain(e);
    for (const e of hasNot) expect(full).not.toContain(e);
    expect(synced).toEqual(full);
  };
  const widget = 'namespace Shop\n\ntype Widget() =\n    member _.Go() = 1\n';
  const project = '<Project><ItemGroup><Compile Include="Lib.fs" /><Compile Include="Use.fs" /></ItemGroup></Project>';

  it('F3-7: a C# alias to a type whose signature drops it, and one whose signature shows it', async () => {
    const use = 'using W = Shop.Widget;\npublic class Use { public object M() { return new W(); } }\n';
    const shown = 'namespace Shop\n\ntype Widget =\n    new: unit -> Widget\n';
    const hidden = 'namespace Shop\n\ntype Other = int\n';
    await ends({ 'Lib.fs': widget, 'Lib.fsi': shown, 'Use.cs': use }, { 'Lib.fsi': hidden }, [], ['instantiates Use::M -> Shop::Widget']);
    await ends({ 'Lib.fs': widget, 'Lib.fsi': hidden, 'Use.cs': use }, { 'Lib.fsi': shown }, ['instantiates Use::M -> Shop::Widget']);
  });

  it('F3-7: a C# alias to a type that gains a `[<CompiledName>]`', async () => {
    await ends(
      { 'Lib.fs': 'namespace Shop\n\nmodule Lib =\n    let make x = x\n', 'Use.cs': 'using L = Shop.Lib;\npublic class Use { public int M() { return L.make(1); } }\n' },
      { 'Lib.fs': 'namespace Shop\n\nmodule Lib =\n    [<CompiledName("Make")>]\n    let make x = x\n' },
      [], ['calls Use::M -> Shop::Lib::make'],
    );
  });

  it('F3-8: `using static` and an alias of a module that a type of its name renames', async () => {
    const lib = (type: string): string => `namespace Shop\n\n${type}module Widget =\n    let make x = x\n`;
    await ends(
      { 'Lib.fs': lib(''), 'A.cs': 'using static Shop.Widget;\npublic class A { public int M() { return make(1); } }\n', 'B.cs': 'using W = Shop.Widget;\npublic class B { public int M() { return W.make(1); } }\n' },
      { 'Lib.fs': lib('type Widget = { N: int }\n\n') },
      [], ['calls A::M -> Shop::Widget::make', 'calls B::M -> Shop::Widget::make'],
    );
  });

  it('F3-2: `[<AutoOpen>]` and `[<RequireQualifiedAccess>]` added or dropped', async () => {
    const tools = (attribute: string): string => `namespace Shop\n\n${attribute}module Tools =\n    let helper x = x\n`;
    const use = 'module App.Use\n\nopen Shop\n\nlet run () = helper 1\n';
    const on = tools('[<AutoOpen>]\n');
    await ends({ 'App.fsproj': project, 'Lib.fs': tools(''), 'Use.fs': use }, { 'Lib.fs': on }, ['calls App.Use::run -> Shop::Tools::helper']);
    await ends({ 'App.fsproj': project, 'Lib.fs': on, 'Use.fs': use }, { 'Lib.fs': tools('') }, [], ['calls App.Use::run -> Shop::Tools::helper']);
    const color = (attribute: string): string => `namespace Shop\n\n${attribute}type Color =\n    | Red of int\n    | Blue\n`;
    const paint = 'module App.Use\n\nopen Shop\n\nlet run () = Red 1\n';
    await ends({ 'App.fsproj': project, 'Lib.fs': color(''), 'Use.fs': paint }, { 'Lib.fs': color('[<RequireQualifiedAccess>]\n') }, [], ['calls App.Use::run -> Shop::Color::Red']);
  });

  it('a value whose stated type changes moves the member called on it in another file', async () => {
    const lib = (type: string): string =>
      `module Shop.Lib\n\ntype Repo() =\n    member _.Save() = 1\n\ntype Log() =\n    member _.Save() = 2\n\nlet current : ${type} = ${type}()\n`;
    await ends(
      { 'App.fsproj': project, 'Lib.fs': lib('Repo'), 'Use.fs': 'module App.Use\n\nlet run () = Shop.Lib.current.Save()\n' },
      { 'Lib.fs': lib('Log') },
      ['calls App.Use::run -> Shop.Lib::Log::Save'], ['calls App.Use::run -> Shop.Lib::Repo::Save'],
    );
  });

  it('a parameter type that changes moves the overload a call in another file takes', async () => {
    const lib = (first: string, second: string): string =>
      `module Shop.Lib\n\ntype Out() =\n    static member Write(x: ${first}) = 1\n    static member Write(x: ${second}) = 2\n`;
    const root = tempRoot();
    const before: Files = { 'App.fsproj': project, 'Lib.fs': lib('int', 'string'), 'Use.fs': 'module App.Use\n\nlet run () = Shop.Lib.Out.Write("a")\n' };
    write(root, before);
    const graph = await CodeGraph.init(root, { index: true });
    graphs.push(graph);
    const line = (): number | undefined => {
      const run = graph.getNodesInFile('Use.fs').find((n) => n.name === 'run')!;
      return graph.getCallees(run.id).find((c) => c.edge.kind === 'calls')?.node.startLine;
    };
    expect(line()).toBe(5);
    write(root, { 'Lib.fs': lib('string', 'int') });
    await graph.sync();
    expect(line()).toBe(4);
  });

  it('a type that inherits another moves the member called on it in another file', async () => {
    const lib = (base: string): string =>
      `module Shop.Lib\n\ntype A() =\n    member _.Go() = 1\n\ntype B() =\n    member _.Go() = 2\n\ntype C() =\n    inherit ${base}()\n\nlet c : C = C()\n`;
    await ends(
      { 'App.fsproj': project, 'Lib.fs': lib('A'), 'Use.fs': 'module App.Use\n\nlet run () = Shop.Lib.c.Go()\n' },
      { 'Lib.fs': lib('B') },
      ['calls App.Use::run -> Shop.Lib::B::Go'], ['calls App.Use::run -> Shop.Lib::A::Go'],
    );
  });

  it('a type that gains a type parameter, or a unit-of-measure one, moves the names written with that many', async () => {
    const use = 'module Use\n\nopen Shop\nopen Shop.Sub\n\nlet one (x: Mass<int>) = 1\nlet none (x: Mass) = 1\n';
    const lib = (list: string): string => `namespace Shop\n\ntype Mass${list}() =\n    member _.Go() = 1\n`;
    const sub = 'namespace Shop.Sub\n\ntype Mass() =\n    member _.Go() = 1\n';
    const { synced, full } = await syncedAndFull({ 'Lib.fs': lib(''), 'Sub.fs': sub, 'Use.fs': use }, { 'Lib.fs': lib("<[<Measure>] 'u>") });
    expect(full).toContain('references Use::one -> Shop::Mass');
    expect(full).toContain('references Use::none -> Shop.Sub::Mass');
    expect(synced).toEqual(full);
  });

  it('F3-1: a C# file that declares the namespace an F# file opens', async () => {
    await ends(
      { 'Use.fs': 'module App.Use\n\nopen Vendor.Tools\n\nlet make () = List()\n', 'Global.cs': 'public class List { }\n', 'Tool.cs': 'public class Tool { }\n' },
      { 'Tool.cs': 'namespace Vendor.Tools { public class Tool { } }\n' },
      ['instantiates App.Use::make -> List'],
    );
  });

  it('F3-4: a call through `using static` follows a changed `[<CompiledName>]`', async () => {
    const root = tempRoot();
    write(root, { 'Lib.fs': 'namespace Shop\n\nmodule Lib =\n    [<CompiledName("Apply")>]\n    let apply x = x\n', 'Use.cs': 'using static Shop.Lib;\npublic class Use { public int M() { return Apply(1); } }\n' });
    const graph = await CodeGraph.init(root, { index: true });
    graphs.push(graph);
    const call = 'calls Use::M -> Shop::Lib::apply';
    expect(edges(graph)).toContain(call);
    write(root, { 'Lib.fs': 'namespace Shop\n\nmodule Lib =\n    [<CompiledName("Run")>]\n    let apply x = x\n' });
    await graph.sync();
    expect(edges(graph)).not.toContain(call);
  });

  it('re-opens the parked C# failures of the projects that see the F# file, and of no other', async () => {
    const csproj = (reference: string): string => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${reference}</ItemGroup></Project>`;
    const use = (name: string): string => `using W = Shop.Widget;\npublic class ${name} { public object M() { return new W(); } public void N() { Missing.Call(); } }\n`;
    const root = tempRoot();
    const before: Files = {
      'lib/Lib.fsproj': '<Project><ItemGroup><Compile Include="Lib.fs" /></ItemGroup></Project>',
      'lib/Lib.fs': 'namespace Shop\n\ntype Other() =\n    member _.Go() = 1\n',
      'app/App.csproj': csproj('<ProjectReference Include="../lib/Lib.fsproj" />'),
      'app/Use.cs': use('Use'),
      'alone/Alone.csproj': csproj(''),
      'alone/Alone.cs': use('Alone'),
    };
    const edit: Files = { 'lib/Lib.fs': 'namespace Shop\n\ntype Other() =\n    member _.Go() = 1\n\ntype Widget() =\n    member _.Go() = 1\n' };
    write(root, before);
    const graph = await CodeGraph.init(root, { index: true });
    graphs.push(graph);
    const queries = (graph as unknown as { queries: { requeueFailedReferencesOfFiles(files: string[]): number } }).queries;
    const spy = vi.spyOn(queries, 'requeueFailedReferencesOfFiles');
    write(root, edit);
    await graph.sync();
    expect(spy.mock.calls.flatMap(([files]) => files)).toEqual(['app/Use.cs']);
    const fresh = tempRoot();
    write(fresh, { ...before, ...edit });
    const full = await CodeGraph.init(fresh, { index: true });
    graphs.push(full);
    expect(edges(full)).toContain('instantiates Use::M -> Shop::Widget');
    expect(edges(graph)).toEqual(edges(full));
  });

  it('a body-only edit re-opens nothing outside its file', async () => {
    const root = tempRoot();
    write(root, { 'App.fsproj': project, 'Lib.fs': 'module Shop.Lib\n\nlet helper x = x + 1\n', 'Use.fs': 'module App.Use\n\nlet run () = Shop.Lib.helper 1\n' });
    const graph = await CodeGraph.init(root, { index: true });
    graphs.push(graph);
    const spy = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    try {
      write(root, { 'Lib.fs': '// moved down a line\nmodule Shop.Lib\n\nlet helper x = x + 2\n' });
      await graph.sync();
      expect(spy.mock.calls.filter(([language]) => language === 'fsharp')).toEqual([]);
      expect(edges(graph)).toContain('calls App.Use::run -> Shop.Lib::helper');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('round 5: a sync ends where a full index does whatever file moved a name, and however the last one ended', () => {
  const lib = `namespace Shop

type Core() =
    member _.Run(n: int) = n
module Lib =
    let make (n: int) = n
`;
  const app = {
    'lib/Lib.fsproj': '<Project><ItemGroup><Compile Include="A.fs" /></ItemGroup></Project>',
    'lib/A.fs': lib,
    'app/App.csproj': '<Project><ItemGroup><ProjectReference Include="../lib/Lib.fsproj" /></ItemGroup></Project>',
  };
  const own = `namespace Own { public class Core { public int Run(int n) { return n; } } public static class Zed { public static int make(int n) { return n; } } }
`;

  it('SK5-4: an F# file under an extension codegraph.json maps', async () => {
    const { synced, full } = await syncedAndFull(
      {
        'codegraph.json': '{"extensions":{".fsscript":"fsharp"}}',
        'a.fsscript': 'namespace Shop\n[<AutoOpen>]\nmodule M =\n    let go x = x\n',
        'use.fs': 'module App.Use\nopen Shop\nlet f () = go 1\nlet g () = M.go 1\n',
      },
      { 'a.fsscript': 'namespace Shop\nmodule M =\n    let go x = x\n' },
    );
    expect(synced).toEqual(full);
    expect(synced.filter((e) => e.startsWith('calls'))).toEqual(['calls App.Use::g -> Shop::M::go']);
  });

  it('SK5-6: a base type written with type arguments it did not have', async () => {
    const lib2 = (base: string): string => `namespace Shop
type Base() =
    member _.Save(n: int) = 1
type Base<'a>() =
    member _.Save(n: int) = 2
type Repo() =
    inherit ${base}()
`;
    const use = 'module App.Use\nopen Shop\nlet f (r: Repo) = r.Save(1)\n';
    const root = tempRoot();
    write(root, { 'A.fs': lib2('Base'), 'Use.fs': use });
    const graph = await CodeGraph.init(root, { index: true });
    graphs.push(graph);
    const line = (): number[] => {
      const f = graph.getNodesInFile('Use.fs').find((n) => n.name === 'f')!;
      return graph.getOutgoingEdgesFrom([f.id]).filter((e) => e.kind === 'calls').map((e) => graph.getNode(e.target)!.startLine);
    };
    expect(line()).toEqual([3]);
    write(root, { 'A.fs': lib2('Base<int>') });
    await graph.sync();
    expect(line()).toEqual([5]);
  });

  it('S1: a C# base type, field type, using or alias that starts to mean F#, and stops', async () => {
    const use = (body: string): string => `namespace App { public class U { ${body} } }\n`;
    const cases: Array<{ file: string; fsharp: string; csharp: string; use: string; edge: string }> = [
      { file: 'app/Mid.cs', csharp: 'namespace App { public class Mid : Own.Core { } }\n', fsharp: 'namespace App { public class Mid : Shop.Core { } }\n',
        use: use('public int F(Mid m) { return m.Run(1); }'), edge: 'calls App::U::F -> Shop::Core::Run' },
      { file: 'app/Mid.cs', csharp: 'namespace App { public class Mid { } }\n', fsharp: 'namespace App { public class Mid : Shop.Core { } }\n',
        use: use('public int F(Mid m) { return m.Run(1); }'), edge: 'calls App::U::F -> Shop::Core::Run' },
      { file: 'app/Hold.cs', csharp: 'namespace App { public class Hold { public Own.Core It; } }\n', fsharp: 'namespace App { public class Hold { public Shop.Core It; } }\n',
        use: use('public int F(Hold h) { return h.It.Run(1); }'), edge: 'calls App::U::F -> Shop::Core::Run' },
      { file: 'app/Usings.cs', csharp: 'global using System;\n', fsharp: 'global using static Shop.Lib;\n',
        use: use('public int F() { return make(1); }'), edge: 'calls App::U::F -> Shop::Lib::make' },
      { file: 'app/Usings.cs', csharp: 'global using L = Own.Zed;\n', fsharp: 'global using L = Shop.Core;\n',
        use: use('public object F() { return new L(); }'), edge: 'instantiates App::U::F -> Shop::Core' },
    ];
    for (const c of cases) {
      const before = { ...app, 'app/Own.cs': own, 'app/Use.cs': c.use, [c.file]: c.csharp };
      const to = await syncedAndFull(before, { [c.file]: c.fsharp });
      expect(to.synced).toEqual(to.full);
      expect(to.synced).toContain(c.edge);
      const back = await syncedAndFull({ ...before, [c.file]: c.fsharp }, { [c.file]: c.csharp });
      expect(back.synced).toEqual(back.full);
      expect(back.synced).not.toContain(c.edge);
    }
  }, 60_000);

  it('S1: a `using` in _Imports.razor, added and taken away', async () => {
    const before = { ...app, 'app/_Imports.razor': '@using System\n', 'app/P.razor': '<p>@Lib.make(1)</p>\n@code { object x = new Core(); }\n' };
    const shown = { 'app/_Imports.razor': '@using System\n@using Shop\n' };
    const to = await syncedAndFull(before, shown);
    expect(to.synced).toEqual(to.full);
    expect(to.synced.some((e) => e.endsWith('-> Shop::Core'))).toBe(true);
    const back = await syncedAndFull({ ...before, ...shown }, { 'app/_Imports.razor': '@using System\n' });
    expect(back.synced).toEqual(back.full);
    expect(back.synced.some((e) => e.endsWith('-> Shop::Core'))).toBe(false);
  });

  it('S1: a body edit of a C# file re-opens no other file', async () => {
    const root = tempRoot();
    const mid = (n: number): string => `namespace App { public class Mid : Shop.Core { public int Z() { return ${n}; } } }\n`;
    write(root, { ...app, 'app/Mid.cs': mid(1), 'app/Use.cs': 'namespace App { public class U { public int F(Mid m) { return m.Run(1); } } }\n' });
    const graph = await CodeGraph.init(root, { index: true });
    graphs.push(graph);
    const reopen = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage');
    write(root, { 'app/Mid.cs': mid(2) });
    await graph.sync();
    expect(reopen.mock.calls.filter(([language]) => language === 'fsharp')).toEqual([]);
    reopen.mockRestore();
  });

  it.each([
    ['changed', { 'A.fs': 'namespace Shop\nmodule Core =\n    module M =\n        let go x = x\nmodule Other =\n    let go x = x\n' }],
    ['added', { 'B.fs': 'module Shop.Late\nlet go x = x\n' }],
    ['removed', { 'A.fs': null, 'C.fs': 'namespace Shop\nmodule Other =\n    let go x = x\n' }],
  ])('O1: a sync that ends before it re-opened anything leaves the next one its work: a file %s', async (_what, edit: Files) => {
    const before: Files = {
      'A.fs': 'namespace Shop\nmodule Core =\n    [<AutoOpen>]\n    module M =\n        let go x = x\nmodule Other =\n    let go x = x\n',
      'Use.fs': 'module App.Use\nopen Shop.Other\nopen Shop.Core\nopen Shop.Late\nlet f () = go 1\n',
    };
    const root = tempRoot();
    write(root, before);
    const first = await CodeGraph.init(root, { index: true });
    const stopped = vi.spyOn(ReferenceResolver.prototype, 'runPostExtract').mockImplementationOnce(() => { throw new Error('stopped here'); });
    write(root, edit);
    await expect(first.sync()).rejects.toThrow('stopped here');
    stopped.mockRestore();
    first.close();
    const graph = await CodeGraph.open(root);
    graphs.push(graph);
    await graph.sync();
    const fresh = tempRoot();
    write(fresh, { ...before, ...edit });
    const full = await CodeGraph.init(fresh, { index: true });
    graphs.push(full);
    expect(edges(graph)).toEqual(edges(full));
    expect(edges(graph).filter((e) => e.startsWith('calls'))).toHaveLength(1);
  });
});
