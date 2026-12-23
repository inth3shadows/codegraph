/**
 * Edges F# resolution must not make, each beside the edge it must keep: a fix
 * that drops every edge fails the positive half.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { CodeGraph } from '../src';

const dirs: string[] = [];
const projects: CodeGraph[] = [];
afterEach(() => {
  for (const p of projects.splice(0)) p.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function indexed(files: Record<string, string>): Promise<CodeGraph> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-wrong-'));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  const project = await CodeGraph.init(dir, { index: true });
  projects.push(project);
  return project;
}

/** `kind` edges out of `file`'s nodes, as `<source name> -> <target qualifiedName>`. */
function edgesFrom(project: CodeGraph, file: string, kind: string): string[] {
  const nodes = project.getNodesInFile(file);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return project.getOutgoingEdgesFrom(nodes.map((n) => n.id))
    .filter((e) => e.kind === kind)
    .map((e) => `${byId.get(e.source)!.name} -> ${project.getNode(e.target)!.qualifiedName}`)
    .sort();
}

describe('FS1: an F# name never means a declaration of a language outside .NET lookup', () => {
  it('links no VB method for `Int32.Parse s`, and still links the F# one', async () => {
    const project = await indexed({
      'Utils.vb': `Public Module Utils
    Public Function Parse(s As String) As Integer
        Return 0
    End Function
End Module
`,
      'Parsing.fs': `module Parsing

let Parse (s: string) = 0
`,
      'Use.fs': `module Use

open System

let viaInt s = Int32.Parse s
let viaOwn s = Parsing.Parse s
`,
    });
    const calls = edgesFrom(project, 'Use.fs', 'calls');
    expect(calls).toContain('viaOwn -> Parsing::Parse');
    expect(calls.filter((c) => c.startsWith('viaInt'))).toEqual([]);
  });
});

describe('FS13: a local F# binds where F# binds it, so its uses name no module value', () => {
  it('binds a `for … to` counter, a constructor or setter parameter, an `and!` and a comprehension pattern', async () => {
    const project = await indexed({
      'Use.fs': `module Use

let target = 1

let viaFor () =
    for target = 0 to 3 do
        printfn "%d" target

type C(x: int) =
    new (target: int) = C(target)
    member this.P
        with get () = 0
        and set (target: int) = ignore target

let viaAndBang () =
    async {
        let! x = async { return 1 }
        and! target = async { return 2 }
        return target + x
    }

let viaComprehension () = [ for target in 1..3 -> target ]

let viaModule () = target + 1
`,
    });
    const refs = edgesFrom(project, 'Use.fs', 'references').filter((e) => e.endsWith('-> Use::target'));
    // The one use no local binds is the module's value.
    expect(refs).toEqual(['viaModule -> Use::target']);
  });
});

describe('FS14: a qualified .NET path never means a C# type outside every namespace', () => {
  it('links `System.Collections.Generic.List<int>()` to no global `List`, and a bare global type still links', async () => {
    const project = await indexed({
      'Global.cs': `public class List { }
public class Widget { }
`,
      'Use.fs': `module Use

let external () = System.Collections.Generic.List<int>()
let local () = Widget()
`,
    });
    const out = [...edgesFrom(project, 'Use.fs', 'instantiates'), ...edgesFrom(project, 'Use.fs', 'references'), ...edgesFrom(project, 'Use.fs', 'calls')];
    expect(out).toContain('local -> Widget');
    expect(out.filter((e) => e.startsWith('external'))).toEqual([]);
  });
});

describe('FV6: an opened namespace outside the project shadows a C# type outside every namespace', () => {
  it('links `List<int>()` under `open System.Collections.Generic` to no global `List`; `global.List` and a file without that open still link', async () => {
    const project = await indexed({
      'Global.cs': `public class List { }
public class Widget { }
public class Box<T> { }
`,
      'Use.fs': `module Use

open System.Collections.Generic

let external () = List<int>()
let rooted () = global.Widget()
`,
      'Plain.fs': `module Plain

let local () = Widget()
let generic () = Box<int>()
`,
    });
    const all = (file: string): string[] =>
      [...edgesFrom(project, file, 'instantiates'), ...edgesFrom(project, file, 'references'), ...edgesFrom(project, file, 'calls')];
    expect(all('Use.fs').filter((e) => e.startsWith('external'))).toEqual([]);
    expect(all('Use.fs')).toContain('rooted -> Widget');
    expect(all('Plain.fs')).toContain('local -> Widget');
    expect(all('Plain.fs')).toContain('generic -> Box');
  });
});

describe('FV9: `global.` is the global namespace, not a qualifier outside the project', () => {
  it('links `new global.Widget()`, `inherit global.Base()` and `global.Shop.Item()` to the declarations they name', async () => {
    const project = await indexed({
      'Global.cs': `public class Widget { }
public class Base { }
`,
      'Item.fs': `namespace Shop

type Item() = class end
`,
      'Use.fs': `module Use

let make () = new global.Widget()
let item () = global.Shop.Item()

type Derived() =
    inherit global.Base()
`,
    });
    const out = [...edgesFrom(project, 'Use.fs', 'instantiates'), ...edgesFrom(project, 'Use.fs', 'references'),
      ...edgesFrom(project, 'Use.fs', 'calls'), ...edgesFrom(project, 'Use.fs', 'extends')];
    expect(out).toContain('make -> Widget');
    expect(out).toContain('item -> Shop::Item');
    expect(out).toContain('Derived -> Base');
    // `global.Widget` names the global type only: no F# or C# `Widget` inside a namespace.
    expect(out.filter((e) => e.startsWith('make')).every((e) => e === 'make -> Widget')).toBe(true);
  });
});

describe('F3-5: a path from `global.` through a module of the global namespace', () => {
  it('links `global.Outer.inner` to the module function, and not to a namesake in a namespace', async () => {
    const project = await indexed({
      'Outer.fs': `namespace global

module Outer =
    let inner x = x
`,
      'Shop.fs': `namespace Shop

module Outer =
    let inner x = x
`,
      'Use.fs': `module Use

let run () = global.Outer.inner 1
let shop () = global.Shop.Outer.inner 1
`,
    });
    expect(edgesFrom(project, 'Use.fs', 'calls').sort()).toEqual(['run -> global::Outer::inner', 'shop -> Shop::Outer::inner']);
  });
});

describe('a script is in no assembly', () => {
  it('links no C# of a project to what a `.fsx` declares, unless a project compiles it', async () => {
    const script = 'namespace Shop\n\nmodule Tools =\n    let run x = x\n';
    const csharp = 'using Shop;\npublic class Use { public int M() { return Tools.run(1); } }\n';
    const csproj = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../lib/Lib.fsproj" /></ItemGroup></Project>';
    const fsproj = (file: string): string => `<Project><ItemGroup><Compile Include="${file}" /></ItemGroup></Project>`;
    const files = { 'lib/Other.fs': 'namespace Other\n\nmodule O =\n    let x = 1\n', 'lib/tools.fsx': script, 'app/App.csproj': csproj, 'app/Use.cs': csharp };
    const loose = await indexed({ ...files, 'lib/Lib.fsproj': fsproj('Other.fs') });
    expect(edgesFrom(loose, 'app/Use.cs', 'calls')).toEqual([]);
    const compiled = await indexed({ ...files, 'lib/Lib.fsproj': fsproj('tools.fsx') });
    expect(edgesFrom(compiled, 'app/Use.cs', 'calls')).toEqual(['M -> Shop::Tools::run']);
  });
});

/** The same with the line each target is declared on, which tells overloads and types of one name apart: `<source> -> <target>:<line>`. */
function edgesToLines(project: CodeGraph, file: string, ...kinds: string[]): string[] {
  const nodes = project.getNodesInFile(file);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return project.getOutgoingEdgesFrom(nodes.map((n) => n.id))
    .filter((e) => kinds.includes(e.kind))
    .map((e) => {
      const target = project.getNode(e.target)!;
      return `${byId.get(e.source)!.name} -> ${target.qualifiedName}:${target.startLine}`;
    })
    .sort();
}

// Every expectation below is what the F# compiler (FSharp.Compiler.Service of SDK 8.0) says the name means.
describe('what the F# compiler says a name means', () => {
  it('keeps types of one name apart by how many type arguments are written', async () => {
    const project = await indexed({
      'A.fs': `namespace Lib

type Id<'t>(v: 't) =
    member _.V = v

type Acc<'a, 'b> = { Abs: 'a; Rel: 'b }
type Acc<'a> = Acc<'a, float>
type Acc = Acc<int>

[<Measure>] type kg
type Mass<[<Measure>] 'u> = { M: float<'u> }
type 'T Tree = { Item: 'T }
`,
      'B.fs': `namespace Lib.Sub

type Id() =
    static member Go() = 1
`,
      'C.fs': `module App.Use

open Lib
open Lib.Sub

let one (x: Id<int>) = 1
let none (x: Id) = 1
let two (x: Acc<int, float>) = 1
let single (x: Acc<int>) = 1
let bare (x: Acc) = 1
let measured (x: Mass<kg>) = 1
let postfix (x: int Tree) = 1
let made () = Id<int>(3)
let built () = new Id<int>(3)
let inferred () = Id()
let external (x: Choice<int, string>) = 1
`,
      'Choice.fs': 'namespace Lib\n\ntype Choice() =\n    static member Pick() = 1\n',
    });
    const out = edgesToLines(project, 'C.fs', 'references', 'instantiates');
    expect(out).toContain('one -> Lib::Id:3');
    expect(out).toContain('none -> Lib.Sub::Id:3');
    expect(out).toContain('two -> Lib::Acc:6');
    expect(out).toContain('single -> Lib::Acc:7');
    expect(out).toContain('bare -> Lib::Acc:8');
    expect(out).toContain('measured -> Lib::Mass:11');
    expect(out).toContain('made -> Lib::Id:3');
    expect(out).toContain('built -> Lib::Id:3');
    expect(out).toContain('inferred -> Lib.Sub::Id:3');
    expect(out.filter((e) => e.startsWith('external'))).toEqual([]);
    expect(out).toHaveLength(new Set(out).size);
    for (const from of ['one', 'none', 'two', 'single', 'bare', 'made', 'built', 'inferred']) {
      expect(out.filter((e) => e.startsWith(`${from} `)), from).toHaveLength(1);
    }
  });

  it('picks an overload by its arguments inside the type too, and of an interface by its signature', async () => {
    const project = await indexed({
      'A.fs': `module Lib.Html

type State() =
    member x.Pop() = 1
    member x.Pop(count: int) = count
    member x.Once() = x.Pop()
    member x.Twice() = x.Pop(2)

type INode =
    abstract Assoc: int * string -> int
    abstract Assoc: int -> int

let rec data (state: State) =
    match 1 with
    | 1 ->
        state.Pop()
        data state
    | _ -> state.Pop(3)

let both (n: INode) = n.Assoc(1, "a")
let one (n: INode) = n.Assoc(1)
`,
    });
    const out = edgesToLines(project, 'A.fs', 'calls');
    expect(out).toContain('Once -> Lib.Html::State::Pop:4');
    expect(out).toContain('Twice -> Lib.Html::State::Pop:5');
    expect(out).toContain('data -> Lib.Html::State::Pop:4');
    expect(out).toContain('data -> Lib.Html::State::Pop:5');
    expect(out.filter((e) => /^(Once|Twice) /.test(e))).toHaveLength(2);
    expect(out).toContain('both -> Lib.Html::INode::Assoc:10');
    expect(out).toContain('one -> Lib.Html::INode::Assoc:11');
  });

  it('counts `?source = value` as the optional parameter of that name', async () => {
    const project = await indexed({
      'A.fs': `module Lib.Args

let post = 1

type Results() =
    member _.Get(name: string, ?source: int) = 1
    member _.Get(name: int, ?source: int, ?post: bool) = 2

let first (r: Results) (source: int option) = r.Get("a", ?source = source)
let second (r: Results) (p: bool option) = r.Get(1, ?post = p)
`,
    });
    const out = edgesToLines(project, 'A.fs', 'calls');
    expect(out).toContain('first -> Lib.Args::Results::Get:6');
    expect(out).toContain('second -> Lib.Args::Results::Get:7');
    // The label is the parameter, not the module's `post`.
    expect(edgesFrom(project, 'A.fs', 'references').filter((e) => e.endsWith('::post'))).toEqual([]);
  });

  it('reaches a member of an `interface I with` through I alone', async () => {
    const project = await indexed({
      'A.fs': `module Lib.Heap

type ICount =
    abstract Length: unit -> int
    abstract Extra: unit -> int

type Heap() =
    member this.Length() = 1
    member this.Twice() = this.Length()
    interface ICount with
        member this.Length() = this.Length()
        member this.Extra() = 2

let own (h: Heap) = h.Length()
let hidden (h: Heap) = h.Extra()
let through (c: ICount) = c.Extra()
`,
    });
    const out = edgesToLines(project, 'A.fs', 'calls');
    expect(out).toContain('Twice -> Lib.Heap::Heap::Length:8');
    expect(out).toContain('own -> Lib.Heap::Heap::Length:8');
    expect(out).toContain('through -> Lib.Heap::ICount::Extra:5');
    expect(out.filter((e) => e.startsWith('hidden'))).toEqual([]);
    expect(out.filter((e) => e.endsWith(':11'))).toEqual([]);
  });

  it('builds a record as its type, not as a later `type X with`', async () => {
    const project = await indexed({
      'A.fs': `namespace Lib

type Vec = { Items: int list }

type Vec with
    static member Map(v: Vec) = { Items = v.Items }
`,
      'B.fs': 'module App.Use\n\nopen Lib\n\nlet a () = { Items = [] }\nlet c (v: Vec) = { v with Items = [] }\n',
    });
    expect(edgesToLines(project, 'B.fs', 'instantiates')).toEqual(['a -> Lib::Vec:3', 'c -> Lib::Vec:3']);
  });

  it('reads `new Event<int>()` as a type where a union case shadows the name', async () => {
    const project = await indexed({
      'A.fs': `module App.Use

type Event<'t>() =
    member _.Go() = 1

module Log =
    type Value =
        | Event of string
        | Gauge

open Log

let made () = new Event<int>()
let case () = Event "x"
`,
    });
    const out = edgesToLines(project, 'A.fs', 'instantiates', 'calls');
    expect(out).toContain('made -> App.Use::Event:3');
    expect(out).toContain('case -> App.Use::Log::Value::Event:8');
    expect(out.filter((e) => e.startsWith('made'))).toHaveLength(1);
  });

  it('takes a module an `[<AutoOpen>]` module holds over the namespace\'s own of the name, and falls back for what it lacks', async () => {
    const project = await indexed({
      'A.fs': `namespace Lib

module Seqs =
    let lift x = x
    let only x = x

[<AutoOpen>]
module V2 =
    module Seqs =
        let lift x = x + 1
`,
      'B.fs': 'module App.Use\n\nopen Lib\n\nlet a () = Seqs.lift 1\nlet b () = Seqs.only 1\n',
    });
    expect(edgesToLines(project, 'B.fs', 'calls')).toEqual(['a -> Lib::V2::Seqs::lift:10', 'b -> Lib::Seqs::only:5']);
  });

  it('chooses among a type\'s extensions by the arguments, whichever module holds them', async () => {
    const project = await indexed({
      'A.fs': `module Lib.Ce

type Builder() =
    member _.Return(x: int) = x

[<AutoOpen>]
module Low =
    type Builder with
        member b.Bind(x: int, f: int -> int) = f x

[<AutoOpen>]
module High =
    type Builder with
        member b.Bind(x: string, f: string -> int) = f x

let text (b: Builder) = b.Bind("a", fun s -> 1)
let number (b: Builder) (y: int) = b.Bind(y, fun s -> s)
`,
    });
    const out = edgesToLines(project, 'A.fs', 'calls');
    expect(out).toContain('text -> Lib.Ce::High::Builder::Bind:14');
    expect(out).toContain('number -> Lib.Ce::Low::Builder::Bind:9');
    expect(out.filter((e) => /^(text|number) /.test(e))).toHaveLength(2);
  });

  it('gives a value written with a qualified type that type\'s members, not an extension of a namesake', async () => {
    const project = await indexed({
      'A.fs': `namespace Shop

type Repo<'a>() =
    member _.Size = 3

module Box =
    type Repo<'a> with
        member _.Save(x: string) = 7
`,
      'B.fs': 'namespace Shop.Core\n\ntype Repo() =\n    member _.Save(n: int) = n\n',
      'Use.fs': 'module App.Use\n\nopen Shop.Box\n\nlet made () = (Shop.Core.Repo()).Save(1)\nlet typed (r: Shop.Core.Repo) = r.Save(1)\n',
      'App.fsproj': '<Project><ItemGroup><Compile Include="A.fs" /><Compile Include="B.fs" /><Compile Include="Use.fs" /></ItemGroup></Project>',
    });
    expect(edgesToLines(project, 'Use.fs', 'calls').filter((e) => e.includes('Save')))
      .toEqual(['made -> Shop.Core::Repo::Save:4', 'typed -> Shop.Core::Repo::Save:4']);
  });

  it('keeps the scope of a type apart from that of the module of its name', async () => {
    const project = await indexed({
      'A.fs': `namespace Shop

module Calc =
    let map f = f
    let make x = x

open Calc

type Box() =
    let make x = x + 1
    member _.Own() = make 1
    member _.Go() = map 1

module Box =
    let map f = f
    let load x = make x
`,
    });
    const out = edgesToLines(project, 'A.fs', 'calls');
    expect(out).toContain('Own -> Shop::Box::make:10');
    expect(out).toContain('Go -> Shop::Calc::map:4');
    expect(out).toContain('load -> Shop::Calc::make:5');
  });

  it('reads `type Nanos = int64` as a name for a type, with no union case `int64`', async () => {
    const project = await indexed({
      'A.fs': 'module Time\n\ntype Nanos = int64\ntype Only = Case\n\nlet span (x: string) = int64 x\nlet only () = Case\n',
    });
    const nodes = project.getNodesInFile('A.fs');
    expect(nodes.find((n) => n.name === 'Nanos')?.kind).toBe('type_alias');
    expect(nodes.filter((n) => n.name === 'int64')).toEqual([]);
    expect(nodes.find((n) => n.name === 'Case')?.kind).toBe('enum_member');
    expect(edgesToLines(project, 'A.fs', 'calls').filter((e) => e.startsWith('span'))).toEqual([]);
  });

  it('links nothing to a `let` that a broken module left straight in the namespace', async () => {
    const project = await indexed({
      'A.fs': `namespace Lib

module Broken =
    let go x = x
    let rec iter comps =
        match comps with
        | [] -> ()
        | h::t -> try h () finally iter t
    let next x = x

    let map f = f
`,
      'Whole.fs': 'namespace Lib\n\nmodule Whole =\n    let fold f = f\n',
      'B.fs': 'module App.Use\n\nopen Lib\n\nlet a () = next 1\nlet b () = Whole.fold 1\n',
    });
    // The grammar ends `Broken` after `iter`. A tree that keeps `next` in it makes this case say nothing.
    expect(project.getNodesInFile('A.fs').map((n) => n.qualifiedName)).toContain('Lib::next');
    const out = edgesFrom(project, 'B.fs', 'calls');
    expect(out).toContain('b -> Lib::Whole::fold');
    expect(out.filter((e) => e.startsWith('a '))).toEqual([]);
  });
});

describe('SK5: what the scope around a name, and an index made by another version, may not lose', () => {
  it('SK5-1: code in an object expression keeps the module around it', async () => {
    const project = await indexed({
      'Lib.fs': `namespace Shop

module Runs =
    type IRun =
        abstract Run: int -> int

    let helper x = x + 1

    let make () =
        { new IRun with
            member _.Run x = helper x }
`,
      'Other.fs': `namespace Shop

module Others =
    let helper x = x
`,
    });
    expect(edgesFrom(project, 'Lib.fs', 'calls')).toEqual(['Run -> Shop::Runs::helper']);
  });

  it('O5: a record is the one whose field is written, of two types of one name', async () => {
    const project = await indexed({
      'A.fs': `namespace Shop

type K<'a> = { It: 'a }
type K = { Me: int }
`,
      'Use.fs': `module Use

open Shop

let generic () = { It = 1 }
let plain () = { Me = 1 }
`,
    });
    const built = (fn: string): number[] => {
      const from = project.getNodesInFile('Use.fs').find((n) => n.name === fn)!;
      return project.getOutgoingEdgesFrom([from.id]).filter((e) => e.kind === 'instantiates').map((e) => project.getNode(e.target)!.startLine);
    };
    expect(built('generic')).toEqual([3]);
    expect(built('plain')).toEqual([4]);
  });

  it('SK5-5: a facts store another version made is built again, not read or added to', async () => {
    const project = await indexed({
      'Lib.fs': `module Lib

type Repo() =
    member _.Save(x: int) = 1
    member _.Save(x: string) = 2
`,
      'Use.fs': `module Use

let go (r: Lib.Repo) = r.Save "a"
`,
    });
    const linked = edgesFrom(project, 'Use.fs', 'calls');
    expect(linked).toEqual(['go -> Lib::Repo::Save']);
    const store = path.join(project.getProjectRoot(), '.codegraph', 'fsharp.db');
    const db = new DatabaseSync(store);
    // As an earlier version left it: one column fewer, and no word of which version it was.
    db.exec("ALTER TABLE parameters DROP COLUMN is_out; DELETE FROM meta WHERE key = 'schema'");
    db.close();
    await project.indexAll();
    expect(edgesFrom(project, 'Use.fs', 'calls')).toEqual(linked);
  });
});

describe('SK5-7, O3: C# sees a script when a project it references compiles the script, and no other', () => {
  const script = 'namespace Shop\ntype Scr() =\n    member _.Run(n: int) = n\n';
  const use = 'using Shop;\nnamespace App { public class U { public object F() { return new Scr(); } } }\n';
  const project = (inner: string): string => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${inner}</ItemGroup></Project>`;
  const built = async (files: Record<string, string>): Promise<string[]> => edgesFrom(await indexed(files), 'app/Use.cs', 'instantiates');
  const appReferencing = (to: string): Record<string, string> => ({ 'app/Use.cs': use, 'app/App.csproj': project(`<ProjectReference Include="${to}" />`) });

  it.each([
    ['by a wildcard', 'lib/Lib.fsproj', '<Compile Include="*.fsx" />', 'lib/S.fsx'],
    ['by a wildcard over folders', 'lib/Lib.fsproj', '<Compile Include="src\\**\\*.fsx" />', 'lib/src/deep/S.fsx'],
    ['from another folder', 'lib/Lib.fsproj', '<Compile Include="../scripts/S.fsx" />', 'scripts/S.fsx'],
  ])('compiled %s', async (_how, fsproj, item, file) => {
    const files = { ...appReferencing('../lib/Lib.fsproj'), [fsproj]: project(item), [file]: script };
    expect(await built(files)).toEqual(['F -> Shop::Scr']);
  });

  it.each([
    ['listed nowhere', '<Compile Include="A.fs" />', 'lib/S.fsx'],
    ['taken out of the wildcard', '<Compile Include="*.fsx" Exclude="S.fsx" />', 'lib/S.fsx'],
    ['in a folder the wildcard does not reach', '<Compile Include="*.fsx" />', 'lib/deep/S.fsx'],
  ])('not one %s', async (_how, item, file) => {
    expect(await built({ ...appReferencing('../lib/Lib.fsproj'), 'lib/Lib.fsproj': project(item), 'lib/A.fs': 'module A\nlet a = 1\n', [file]: script })).toEqual([]);
  });

  it('nor, from C# of no project, one that no project compiles', async () => {
    expect(await built({ 'app/Use.cs': use, 'S.fsx': script })).toEqual([]);
    expect(await built({ 'app/Use.cs': use, 'S.fs': script })).toEqual(['F -> Shop::Scr']);
  });
});
