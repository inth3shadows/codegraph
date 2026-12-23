/**
 * Edges F# resolution must not make, each beside the edge it must keep: a fix
 * that drops every edge fails the positive half.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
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
