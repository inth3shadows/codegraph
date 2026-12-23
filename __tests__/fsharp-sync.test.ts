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

describe('round 4: whatever an F# file declares that another file is resolved by, a sync follows', () => {
  const ends = async (before: Files, edit: Files, has: string[], hasNot: string[] = []): Promise<void> => {
    const { synced, full } = await syncedAndFull(before, edit);
    for (const e of has) expect(full).toContain(e);
    for (const e of hasNot) expect(full).not.toContain(e);
    expect(synced).toEqual(full);
  };
  const project = '<Project><ItemGroup><Compile Include="Lib.fs" /><Compile Include="Use.fs" /></ItemGroup></Project>';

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

  it('V4: a sync that ends early, and an edit taken back before the next one', async () => {
    const lib = (attribute: string): string => `namespace Shop\nmodule Core =\n    ${attribute}\n    module M =\n        let go x = x\nmodule Other =\n    let go x = x\n`;
    const use = (n: number): string => `module App.Use\nopen Shop.Other\nopen Shop.Core\nlet f () = go ${n}\n`;
    const root = tempRoot();
    write(root, { 'A.fs': lib('[<AutoOpen>]'), 'Use.fs': use(1) });
    const first = await CodeGraph.init(root, { index: true });
    const calls = (g: CodeGraph): string[] => edges(g).filter((e) => e.startsWith('calls'));
    expect(calls(first)).toEqual(['calls App.Use::f -> Shop::Core::M::go']);
    const stopped = vi.spyOn(ExtractionOrchestrator.prototype, 'resurrectResolutionEdgesForLanguage').mockImplementation(() => { throw new Error('stopped here'); });
    write(root, { 'A.fs': lib('// nothing'), 'Use.fs': use(2) });
    await expect(first.sync()).rejects.toThrow('stopped here');
    stopped.mockRestore();
    first.close();
    write(root, { 'A.fs': lib('[<AutoOpen>]') });
    const graph = await CodeGraph.open(root);
    graphs.push(graph);
    await graph.sync();
    expect(calls(graph)).toEqual(['calls App.Use::f -> Shop::Core::M::go']);
  });
});

it('every memo of fsharp-scope.ts is dropped after a sync', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/resolution/fsharp-scope.ts'), 'utf8');
  const clear = /export function clearFsharpScopeCaches[\s\S]*?\n}/.exec(source)![0];
  const memos = [...source.matchAll(/^const (\w+) = new WeakMap<ResolutionContext/gm)].map((m) => m[1]!);
  expect(memos.length).toBeGreaterThan(10);
  expect(memos.filter((memo) => !clear.includes(`${memo}.delete(context)`))).toEqual([]);
});

describe('round 8: a sync reads what the text of a changed file says, not what it said before', () => {
  const use = 'module App.Use\nopen Shop\nlet f (r: Repo) = r.Save(1)\n';
  const callOf = (graph: CodeGraph): string[] => {
    const f = graph.getNodesInFile('Use.fs').find((n) => n.name === 'f')!;
    return graph.getOutgoingEdgesFrom([f.id]).filter((e) => e.kind === 'calls').map((e) => graph.getNode(e.target)!)
      .map((n) => `${n.filePath}:${n.startLine}`);
  };
  const cs = (first: string, second: string): string => `namespace Shop;\npublic class Repo {\n  public int Save(${first}) { return 1; }\n  public int Save(${second}) { return 1; }\n}\n`;

  it.each<[string, Files, Files, string[], string[]]>([
    ["the types of a C# method's parameters", { 'Repo.cs': cs('int x', 'string x') }, { 'Repo.cs': cs('string x', 'int x') }, ['Repo.cs:3'], ['Repo.cs:4']],
    ['a C# parameter that may now be left out', { 'Repo.cs': cs('int x, int y', 'int x') }, { 'Repo.cs': cs('int x, int y = 1', 'int x') }, ['Repo.cs:4'], []],
    ["a C# type's base", {
      'Repo.cs': 'namespace Shop;\npublic class Repo : Base { public int Save(string x) { return 1; } }\n',
      'Base.cs': 'namespace Shop;\npublic class Base { public int Save(int x) { return 1; } }\npublic class Base<T> {\n  public int Save(int x) { return 1; }\n}\n',
    }, { 'Repo.cs': 'namespace Shop;\npublic class Repo : Base<int> { public int Save(string x) { return 1; } }\n' }, ['Base.cs:2'], ['Base.cs:4']],
    ['a conversion a C# type declares', {
      'Repo.cs': 'namespace Shop;\npublic class Repo {\n  public int Save(Key x) { return 1; }\n  public int Save(object x) { return 1; }\n}\npublic class Key { }\n',
    }, { 'Repo.cs': 'namespace Shop;\npublic class Repo {\n  public int Save(Key x) { return 1; }\n  public int Save(object x) { return 1; }\n}\npublic class Key { public static implicit operator Key(int x) => null; }\n' }, ['Repo.cs:4'], []],
  ])('%s', async (_what, files, edit, was, is) => {
    const before = { ...files, 'Use.fs': use };
    const root = tempRoot();
    write(root, before);
    const graph = await CodeGraph.init(root, { index: true });
    graphs.push(graph);
    expect(callOf(graph)).toEqual(was);
    write(root, edit);
    await graph.sync();
    const fresh = tempRoot();
    write(fresh, { ...before, ...edit });
    const full = await CodeGraph.init(fresh, { index: true });
    graphs.push(full);
    expect(callOf(full)).toEqual(is);
    expect(callOf(graph)).toEqual(is);
  });

  it('the type parameters an F# method is given', async () => {
    const lib = (params: string): string => `namespace Shop\ntype Repo() =\n    member _.Save${params}(x: int) = 1\n`;
    const root = tempRoot();
    write(root, { 'A.fs': lib(''), 'Use.fs': 'module App.Use\nopen Shop\nlet f (r: Repo) = r.Save<string>(1)\n' });
    const graph = await CodeGraph.init(root, { index: true });
    graphs.push(graph);
    expect(callOf(graph)).toEqual([]);
    write(root, { 'A.fs': lib("<'U>") });
    await graph.sync();
    expect(callOf(graph)).toEqual(['A.fs:3']);
  });

  it('two edits of one C# file, the second after the index is opened again', async () => {
    const root = tempRoot();
    write(root, { 'Repo.cs': cs('int x', 'string x'), 'Use.fs': use });
    const first = await CodeGraph.init(root, { index: true });
    write(root, { 'Repo.cs': cs('string x', 'int x') });
    await first.sync();
    expect(callOf(first)).toEqual(['Repo.cs:4']);
    first.close();
    const graph = await CodeGraph.open(root);
    graphs.push(graph);
    write(root, { 'Repo.cs': cs('int x', 'string x') });
    await graph.sync();
    expect(callOf(graph)).toEqual(['Repo.cs:3']);
  });

  it('a C# file edited while the project had no F#', async () => {
    const root = tempRoot();
    write(root, { 'Repo.cs': cs('int x', 'string x'), 'Use.fs': use });
    const graph = await CodeGraph.init(root, { index: true });
    graphs.push(graph);
    for (const [edit, is] of [
      [{ 'Use.fs': null }], [{ 'Repo.cs': cs('string x', 'int x') }],
      [{ 'Use.fs': use }, 'Repo.cs:4'], [{ 'Repo.cs': cs('int x', 'string x') }, 'Repo.cs:3'],
    ] as [Files, string?][]) {
      write(root, edit);
      await graph.sync();
      if (is) expect(callOf(graph)).toEqual([is]);
    }
  });

  it('the first F# file of a C# project', async () => {
    const root = tempRoot();
    write(root, { 'Repo.cs': cs('int x', 'string x') });
    const graph = await CodeGraph.init(root, { index: true });
    graphs.push(graph);
    write(root, { 'Use.fs': use });
    await graph.sync();
    expect(callOf(graph)).toEqual(['Repo.cs:3']);
    write(root, { 'Repo.cs': cs('string x', 'int x') });
    await graph.sync();
    expect(callOf(graph)).toEqual(['Repo.cs:4']);
  });
});
