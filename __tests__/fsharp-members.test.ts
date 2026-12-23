/**
 * Which member an F# call means, where a type has several of the name: its
 * overloads, what it inherits, and what extensions add. Every target below is
 * the one the F# compiler (FSharp.Compiler.Service of SDK 8.0) gives.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** Index `files`, and compare each named function's calls of members with where the compiler says they go: `file:line`, or null for no link. */
async function expectLinks(files: Record<string, string>, expected: Record<string, Record<string, string | null>>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-members-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  const project = await CodeGraph.init(dir, { index: true });
  try {
    for (const [file, functions] of Object.entries(expected)) {
      const nodes = project.getNodesInFile(file);
      const found: Record<string, string | null> = {};
      for (const name of Object.keys(functions)) {
        const from = nodes.filter((n) => n.name === name).map((n) => n.id);
        const targets = project.getOutgoingEdgesFrom(from)
          .filter((e) => e.kind === 'calls' || e.kind === 'references')
          .map((e) => project.getNode(e.target)!)
          .filter((n) => n.kind === 'method' || n.kind === 'property')
          .map((n) => `${n.filePath}:${n.startLine}`);
        found[name] = targets.length === 0 ? null : targets.join(', ');
      }
      expect(found, file).toEqual(functions);
    }
  } finally {
    project.close();
  }
}

describe('the member an F# call means', () => {
  it('overloads a type and what it inherits declare are one set', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Base() =
    member _.Go(n: int) = 1
    member _.Go(s: string) = 1
    member _.Only(x) = x
    static member Mk(n: int) = 1
type Mid() =
    inherit Base()
    member _.Go(n: int64) = 2
    static member Mk(s: string) = 1
type Low() =
    inherit Mid()
    member _.Go(a: bool) = 3
`,
      'Use.fs': `module App.Use
open Shop
let f1 (r: Low) = r.Go(1)
let f2 (r: Low) = r.Go("a")
let f3 (r: Low) = r.Go(true)
let f4 (r: Low) = r.Go(1L)
let f5 () = Mid.Mk("a")
let f6 () = Mid.Mk(1)
let f7 (r: Mid) = r.Go(1)
`,
    }, {
      'Use.fs': { f1: null, f2: 'A.fs:4', f3: 'A.fs:13', f4: 'A.fs:9', f5: 'A.fs:10', f6: 'A.fs:6', f7: null },
    });
  });

  it('a member declared () takes no argument', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Base() =
    member _.Go(n: int) = n
type Low() =
    inherit Base()
    member _.Go() = 1
module E1 =
    type Low with
        member _.Go(s: string) = 1
        member _.Find() = 1
type Mid() =
    member _.Find(a: int, b: int) = 1
module E2 =
    type Mid with
        member _.Find() = 1
`,
      'Use.fs': `module App.Use
open Shop
open Shop.E1
open Shop.E2
let f1 (v: Low) = v.Go(1)
let f2 (v: Low) = v.Go("a")
let f3 (v: Low) = v.Go()
let f4 (v: Mid) = v.Find()
let f5 (v: Mid) = v.Find ()
let f6 (v: Mid) = 1 + v.Find()
let f7 (v: Mid) =
    let x = v.Find()
    x
let f8 (v: Mid) = v.Find(1, 2)
`,
    }, {
      'Use.fs': { f1: 'A.fs:3', f2: 'A.fs:9', f3: 'A.fs:6', f4: 'A.fs:15', f5: 'A.fs:15', f6: 'A.fs:15', f7: 'A.fs:15', f8: 'A.fs:12' },
    });
  });

  it('a static and an instance member of one name are two members', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Low() =
    static member Go() = 1
    member _.Put(x: int) = 1
module E1 =
    type Low with
        member _.Go() = 2
        static member Put(x: int) = 2
`,
      'Use.fs': `module App.Use
open Shop
open Shop.E1
let f1 (v: Low) = v.Go()
let f2 () = Low.Go()
let f3 (v: Low) = v.Put(1)
let f4 () = Low.Put(1)
`,
    }, {
      'Use.fs': { f1: 'A.fs:7', f2: 'A.fs:3', f3: 'A.fs:4', f4: 'A.fs:8' },
    });
  });

  it('an extension of a base type is a member of what inherits it', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type IS =
    abstract A: unit -> int
type Base() =
    member _.X() = 1
type Kid() =
    inherit Base()
    member _.Go(n: int) = n
    interface IS with
        member _.A() = 1
module E =
    type Base with
        member _.Extra() = 1
        member _.Go(s: string) = 1
    type IS with
        member _.OnI() = 1
`,
      'Use.fs': `module App.Use
open Shop
open Shop.E
let f1 (k: Kid) = k.Extra()
let f2 (k: Kid) = k.Go("a")
let f3 (k: Kid) = k.Go(1)
let f4 (k: IS) = k.OnI()
`,
    }, {
      'Use.fs': { f1: 'A.fs:13', f2: 'A.fs:14', f3: 'A.fs:8', f4: 'A.fs:16' },
    });
  });

  it('a static call reaches the extension whose parameters fit', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Repo() =
    static member Load(n: int) = n
type Late() =
    static member Of(n: int) = n
module Ext =
    type Late with
        static member Of(s: string) = 1
module Ext2 =
    type Repo with
        static member Load(s: string) = 1
        static member Load(a: string, b: int) = 1
`,
      'Use.fs': `module App.Use
open Shop
open Shop.Ext
open Shop.Ext2
let f1 () = Repo.Load("a")
let f2 () = Repo.Load("a", 1)
let f3 () = Repo.Load(1)
let f4 () = Late.Of("a")
let f5 () = Late.Of(1)
`,
      'In.fs': `namespace Shop
module In =
    type Repo with
        static member Load(b: bool) = 1
        member _.Me() = Repo.Load(true)
    let g () = Repo.Load(true)
    let h () = Repo.Load(1)
`,
    }, {
      'Use.fs': { f1: 'A.fs:11', f2: 'A.fs:12', f3: 'A.fs:3', f4: 'A.fs:8', f5: 'A.fs:5' },
      'In.fs': { Me: 'In.fs:4', g: 'In.fs:4', h: 'A.fs:3' },
    });
  });

  it('of two extensions of one signature, neither', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Repo() =
    member _.X = 1
module E1 =
    type Repo with
        member _.Save() = 1
        member _.P = 1
module E2 =
    type Repo with
        member _.Save() = 2
        member _.P = 2
`,
      'Use.fs': `module App.Use
open Shop
open Shop.E2
open Shop.E1
let f1 (r: Repo) = r.Save()
module Sub =
    open Shop.E2
    let f2 (r: Repo) = r.Save()
`,
    }, {
      'Use.fs': { f1: null, f2: null },
    });
  });

  it('a parameter or an argument typed by an abbreviation has the type it stands for', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type UserId = int
type Email = string
type Store() =
    member _.Find(id: int) = 1
    member _.Find(mail: string) = 2
    member _.Add(id: UserId) = 1
    member _.Add(mail: Email) = 2
`,
      'Use.fs': `module App.Use
open Shop
let f1 (s: Store) (m: Email) = s.Find(m)
let f2 (s: Store) (u: UserId) = s.Find(u)
let f3 (s: Store) = s.Add("a")
let f4 (s: Store) (m: Email) = s.Add(m)
let f5 (s: Store) (m: string) = s.Add(m)
let f6 (s: Store) = s.Add(1)
`,
    }, {
      'Use.fs': { f1: 'A.fs:6', f2: 'A.fs:5', f3: 'A.fs:8', f4: 'A.fs:8', f5: 'A.fs:8', f6: 'A.fs:7' },
    });
  });

  it('an extension that may take the argument leaves the call open, whatever the argument is called', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Name = string
type Nanos = int64
type Repo() =
    member _.Find(s: string) = 1
    member _.Find(n: int) = 2
    member _.Tick(n: int64) = 1
module Ext =
    type Repo with
        member _.Find(x) = 3
        member _.Tick(x) = 4
        member _.Find(x: obj, y: int) = 4
`,
      'Use.fs': `module App.Use
open Shop
open Shop.Ext
let f1 (r: Repo) (n: Name) = r.Find(n)
let f2 (r: Repo) (n: Nanos) = r.Tick(n)
let f3 (r: Repo) (n: string) = r.Find(n)
let f4 (r: Repo) = r.Find("a", 2)
`,
    }, {
      'Use.fs': { f1: null, f2: null, f3: null, f4: null },
    });
  });

  it('an abbreviation of a record type', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Name = string
type Key = int
type Row = { Id: int }
type Alias = Row
type Repo() =
    member _.Find(n: int) = 1
    member _.Find(s: string) = 2
    member _.Get(s: Name) = 1
    member _.Get(s: Key) = 2
    member _.Put(r: Row) = 1
    member _.Put(s: string) = 2
    member _.Pat(s: string) = 1
    member _.Pat(r: Alias) = 2
module Ext =
    type Repo with
        member _.Put(x) = 3
        member _.Pat(x) = 3
`,
      'Use.fs': `module App.Use
open Shop
let f1 (r: Repo) (n: Name) = r.Find(n)
let f2 (r: Repo) (n: Key) = r.Find(n)
let f3 (r: Repo) = r.Get("a")
let f4 (r: Repo) = r.Get(1)
let f5 (r: Repo) (n: string) = r.Get(n)
let f6 (r: Repo) (a: Alias) = r.Put(a)
let f7 (r: Repo) (a: Row) = r.Pat(a)
`,
      'Use2.fs': `module App.Use2
open Shop
open Shop.Ext
let f6 (r: Repo) (a: Alias) = r.Put(a)
let f7 (r: Repo) (a: Row) = r.Pat(a)
`,
    }, {
      'Use.fs': { f1: 'A.fs:8', f2: 'A.fs:7', f3: 'A.fs:9', f4: 'A.fs:10', f5: 'A.fs:9', f6: 'A.fs:11', f7: 'A.fs:14' },
      'Use2.fs': { f6: null, f7: null },
    });
  });

  it('types of one name that differ in type arguments have members of their own', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Repo() =
    static member Load(n: int) = n
    member _.Save() = 1
type Repo<'a>() =
    static member Load(n: int) = n
    member _.Save() = 2
type Repo<'a, 'b>() =
    static member Load(n: int) = n
    member _.Save() = 3
`,
      'Use.fs': `module App.Use
open Shop
let f1 () = Repo<int>.Load(1)
let f2 () = Repo.Load(1)
let f3 () = Repo<int, string>.Load(1)
let g1 (r: Repo<int>) = r.Save()
let g2 (r: Repo) = r.Save()
let g3 (r: Repo<int, string>) = r.Save()
let h1 () = (Repo<int>()).Save()
let h2 () = (new Repo<int, int>()).Save()
let h3 () =
    let r = Repo<int>()
    r.Save()
`,
    }, {
      'Use.fs': { f1: 'A.fs:6', f2: 'A.fs:3', f3: 'A.fs:9', g1: 'A.fs:7', g2: 'A.fs:4', g3: 'A.fs:10', h1: 'A.fs:7', h2: 'A.fs:10', h3: 'A.fs:7' },
    });
  });

  it('what a type inherits is told apart by type arguments', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Base() =
    member _.Go() = 1
type Base<'a>() =
    member _.Go() = 2
type D1() =
    inherit Base()
    member this.X() = this.Go()
type D2() =
    inherit Base<int>()
    member this.X() = this.Go()
type IS =
    abstract Do: unit -> int
type IS<'a> =
    abstract Do: unit -> int
type C1() =
    interface IS with
        member _.Do() = 1
type C2() =
    interface IS<int> with
        member _.Do() = 1
`,
      'Use.fs': `module App.Use
open Shop
let f1 () = { new IS with member _.Do() = 1 }
let f2 () = { new IS<int> with member _.Do() = 1 }
let f3 () = { new Base<int>() with override _.ToString() = "a" }
let f4 () = { new Base() with override _.ToString() = "a" }
let f5 (x: C1) = (x :> IS).Do()
let f6 (x: C2) = (x :> IS<int>).Do()
let f7 (x: D1) = x.Go()
let f8 (x: D2) = x.Go()
`,
    }, {
      'Use.fs': { f5: 'A.fs:13', f6: 'A.fs:15', f7: 'A.fs:3', f8: 'A.fs:5' },
    });
  });

  it('optional, named and variable arguments, and a property set in the call', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type T() =
    member _.M(a: int, ?b: int) = 1
    member _.M(a: string, ?b: int) = 2
    member _.P(a: int, [<System.ParamArray>] rest: int[]) = 1
    member _.P(a: string, [<System.ParamArray>] rest: string[]) = 2
    member _.N(size: int) = 1
    member _.N(name: string) = 2
    member val Prop = 1 with get, set
    static member Make(x: int) = T()
    static member Make(x: int, y: int) = T()
`,
      'Use.fs': `module App.Use
open Shop
let f1 (t: T) = t.M(1)
let f2 (t: T) = t.M("a", 2)
let f3 (t: T) = t.M(1, b = 2)
let f4 (t: T) = t.M("a", ?b = Some 1)
let f5 (t: T) = t.P(1, 2, 3)
let f6 (t: T) = t.P("a", "b")
let f7 (t: T) = t.N(name = "x")
let f8 (t: T) = t.N(size = 1)
let f9 () = T(Prop = 3)
let f10 (t: T) = t.Prop <- 4
let f11 () = T.Make(1, Prop = 3)
let f12 () = T.Make(1, 2, Prop = 3)
let f13 (t: T) = t.P(1)
let f14 (t: T) = t.P(1, [| 2 |])
`,
    }, {
      'Use.fs': { f1: 'A.fs:3', f2: 'A.fs:4', f3: 'A.fs:3', f4: 'A.fs:4', f5: 'A.fs:5', f6: 'A.fs:6', f7: 'A.fs:8', f8: 'A.fs:7', f11: 'A.fs:10', f12: 'A.fs:11', f13: 'A.fs:5', f14: 'A.fs:5' },
    });
  });

  // `f2`, `f3` and `f4` call the extension, whose parameter F# finds to be any type; its header does not say so.
  it('an [<Out>] parameter may be left out', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type IT = interface end
type Tok() =
    interface IT
type Repo() =
    member _.Go(f: System.Func<int, int>) = 1
    member _.Take(xs: seq<int>) = 1
    member _.Any(x: IT) = 1
    member _.Fl(x: float) = 1
    member _.Nu(x: System.Nullable<int>) = 1
    member _.En(x: System.DayOfWeek) = 1
    member _.Io(x: System.IO.Stream) = 1
    member _.Un(a: int, b: int) = 1
    member _.Out(k: string, [<System.Runtime.InteropServices.Out>] v: byref<int>) = true
    member _.By(k: byref<int>) = true
module Ext =
    type Repo with
        member _.Go(x: obj, y: int) = 3
        member _.Any(x) = 3
        member _.Fl(x) = 3
        member _.Nu(x) = 3
        member _.Out(k) = 3
        member _.Un(k) = 3
`,
      'Use.fs': `module App.Use
open Shop
open Shop.Ext
let f1 (r: Repo) = r.Go(fun x -> x + 1)
let f2 (r: Repo) (t: Tok) = r.Any(t)
let f3 (r: Repo) = r.Fl(1)
let f4 (r: Repo) = r.Nu(1)
let f5 (r: Repo) = r.Un(1, 2)
let f7 (r: Repo) = r.Out("a")
`,
    }, {
      'Use.fs': { f1: 'A.fs:6', f2: null, f3: null, f4: null, f5: null, f7: null },
    });
  });

  it('overloads the arguments do not settle link to none, own, inherited or extension', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type IT = interface end
type Tok() =
    interface IT
type Base() =
    member _.Up(x: string) = 1
type Repo() =
    inherit Base()
    member _.Obj(x: obj) = 1
    member _.Int(x: IT) = 1
    member _.Wide(x: int64) = 1
    member _.Gen(x: 'a) = 1
    member _.Opt(x: string, ?y: int) = 1
    member _.Par(x: string, [<System.ParamArray>] y: obj[]) = 1
    member _.Out(x: string, [<System.Runtime.InteropServices.Out>] y: byref<int>) = true
    member _.Up(x: obj) = 1
    member _.ObjGen(x: obj) = 1
    member _.ObjGen(x: 'a) = 2
    member _.IntGen(x: IT) = 1
    member _.IntGen(x: 'a) = 2
    member _.IntObj(x: IT) = 1
    member _.IntObj(x: obj) = 2
    member _.OptOut(x: string, ?y: int) = 1
    member _.OptOut(x: obj) = 1
module Ext =
    type Repo with
        member _.Obj(x: string) = 2
        member _.Int(x: Tok) = 2
        member _.Wide(x: int) = 2
        member _.Gen(x: string) = 2
        member _.Opt(x: string) = 2
        member _.Par(x: string) = 2
        member _.Out(x: string) = 2
module App2 =
    type Repo with
        member _.Int2(x: IT) = 1
`,
      'Use.fs': `module App.Use
open Shop
open Shop.Ext
let f1 (r: Repo) = r.Obj("a")
let f2 (r: Repo) (t: Tok) = r.Int(t)
let f3 (r: Repo) = r.Wide(1)
let f4 (r: Repo) = r.Gen("a")
let f5 (r: Repo) = r.Opt("a")
let f6 (r: Repo) = r.Par("a")
let f7 (r: Repo) = r.Out("a")
let f8 (r: Repo) = r.Up("a")
let f9 (r: Repo) = r.ObjGen("a")
let f10 (r: Repo) (t: Tok) = r.IntGen(t)
let f11 (r: Repo) (t: Tok) = r.IntObj(t)
let f12 (r: Repo) = r.OptOut("a")
let f13 (r: Repo) = r.ObjGen(1)
`,
    }, {
      'Use.fs': { f1: null, f2: null, f3: null, f4: null, f5: null, f6: null, f7: null, f8: null, f9: null, f10: null, f11: null, f12: null, f13: null },
    });
  });

  it('of two extensions that take the argument, neither', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Repo() =
    member _.X = 1
module E1 =
    type Repo with
        member _.Go(x: obj) = 1
        member _.Ho(x: string) = 1
module E2 =
    type Repo with
        member _.Go(x: string) = 2
        member _.Ho(x: obj) = 2
`,
      'Use.fs': `module App.Use
open Shop
open Shop.E2
open Shop.E1
let f1 (r: Repo) = r.Go("a")
let f2 (r: Repo) = r.Ho("a")
module S =
    open Shop.E2
    let f3 (r: Repo) = r.Go("a")
    let f4 (r: Repo) = r.Ho("a")
`,
    }, {
      'Use.fs': { f1: null, f2: null, f3: null, f4: null },
    });
  });

  it('of two extensions of one signature on a type and its base, neither', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Base() =
    member _.P = 1
type Mid() =
    inherit Base()
    member _.Q = 1
module E1 =
    type Mid with
        member _.Go() = 1
        static member Ho() = 1
module E2 =
    type Base with
        member _.Go() = 2
        static member Ho() = 2
`,
      'Use.fs': `module App.Use
open Shop
open Shop.E1
open Shop.E2
let f1 (m: Mid) = m.Go()
let f2 () = Mid.Ho()
`,
    }, {
      'Use.fs': { f1: null, f2: null },
    });
  });

  it('two parameter lists are one signature however their types are abbreviated', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Name = string
type Base() =
    member _.Own(x: string) = 1
type Low() =
    inherit Base()
    member _.Own(x: Name) = 2
module E1 =
    type Base with
        member _.Go(x: string) = 1
module E2 =
    type Low with
        member _.Go(x: Name) = 2
`,
      'Use.fs': `module App.Use
open Shop
open Shop.E2
open Shop.E1
let f1 (v: Low) = v.Go("a")
let f2 (v: Low) = v.Own("a")
`,
    }, {
      'Use.fs': { f1: null, f2: 'A.fs:7' },
    });
  });

  // `I`, `L` and `Mk` it rejects: neither overload is better.
  it('F# has an order of preference between overloads, which is not followed', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type T() =
    member val Size = 1 with get, set
    member _.A(x: string, [<System.ParamArray>] y: obj[]) = 1
    member _.A(x: obj) = 1
    member _.B(x: int64) = 1
    member _.B(x: obj) = 1
    member _.C(x: int64) = 1
    member _.C(x: 'a) = 1
    member _.D(x: string, [<System.Runtime.InteropServices.Out>] y: byref<int>) = true
    member _.D(x: obj) = true
    member _.E(x: 'a) = 1
    member _.E(x: string, ?y: int) = 1
    member _.F(x: 'a) = 1
    member _.F(x: string, [<System.ParamArray>] y: obj[]) = 1
    member _.G(x: int64, y: string) = 1
    member _.G(x: obj, y: obj) = 1
    member _.H(x: obj, y: string) = 1
    member _.H(x: obj, y: obj) = 1
    member _.I(x: int64) = 1
    member _.I(x: float) = 1
    member _.J(x: 'a, y: string) = 1
    member _.J(x: string, y: obj) = 1
    member _.K(x: string, [<System.ParamArray>] y: obj[]) = 1
    member _.K(x: string, ?y: int) = 1
    member _.L(x: seq<'a>) = 1
    member _.L(x: 'a) = 1
    member _.M(x: 'a) = 1
    member _.M(x: 'a, ?y: int) = 1
    static member Make(x: int) = T()
    static member Make(x: int, Size: int) = T()
`,
      'Use.fs': `module App.Use
open Shop
let A (r: T) = r.A("a")
let B (r: T) = r.B(1)
let C (r: T) = r.C(1)
let D (r: T) = r.D("a")
let E (r: T) = r.E("a")
let F (r: T) = r.F("a")
let G (r: T) = r.G(1, "a")
let H (r: T) = r.H("a", "a")
let J (r: T) = r.J("a", "a")
let K (r: T) = r.K("a")
let L (r: T) = r.L([1])
let M (r: T) = r.M("a")
let Mk () = T.Make(1, Size = 2)
let I (r: T) = r.I(1)
`,
    }, {
      'Use.fs': { A: null, B: null, C: null, D: null, E: null, F: null, G: null, H: null, J: null, K: null, L: null, M: null, Mk: null, I: null },
    });
  });
  // `K4` calls the overload on line 28; what a list holds is not read, so neither is chosen.
  it('a call with no arguments, a tuple, a byref, an index or a union case', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type T() =
    member _.A() = 1
    member _.A(count) = count + 1
    member _.B() = 1
    member _.B(x: 'a) = 1
    member _.C() = 1
    member _.C(?x: int) = 1
    member _.D() = 1
    member _.D([<System.ParamArray>] x: int[]) = 1
    member _.E(?x: int) = 1
    member _.E(x: 'a) = 1
    member _.F(x: 'a) = 1
    member _.F(x: int, y: int) = 1
    member _.G(x) = fst x + 1
    member _.G(x: int, y: int, z: int) = 1
    static member Cons(x: 'T) : int -> int = fun y -> y
    member _.H(x: int) = 1
    member _.H(x: int, ?y: int) = 1
    member _.I(x, ?y: int) = x + 1
    member _.I(?y: int) = 1
    member _.J(x: string, y: byref<int>) = true
type U =
    | One of int
    | Two
type V() =
    member _.K(u: U) = 1
    member _.K(s: string) = 1
`,
      'Use.fs': `module App.Use
open Shop
let A (r: T) = r.A()
let B (r: T) = r.B()
let C (r: T) = r.C()
let D (r: T) = r.D()
let E (r: T) = r.E()
let F (r: T) = r.F(1, 2)
let F2 (r: T) = r.F((1, 2))
let G (r: T) = r.G(1, 2)
let Co () = T.Cons (1, 2) 3
let H (r: T) = r.H(1)
let I (r: T) = r.I(1, ?y = None)
let J (r: T) = 
    let mutable k = 1
    r.J("a", &k)
let K1 (v: V) = v.K(One 1)
let K2 (v: V) = v.K(U.One 1)
let K3 (v: V) = v.K(Two)
let K4 (v: V) (s: string list) = v.K(s[0])
let K5 (v: V) = v.K U.Two
`,
    }, {
      'Use.fs': { A: null, B: null, C: null, D: null, E: null, F: null, F2: 'A.fs:13', G: 'A.fs:15', Co: 'A.fs:17', H: null, I: 'A.fs:20', J: 'A.fs:22', K1: 'A.fs:27', K2: 'A.fs:27', K3: 'A.fs:27', K4: null, K5: 'A.fs:27' },
    });
  });
  it('what a nearer type declares hides the inherited, and an extension does not', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Base() =
    static member Put() = 1
    member _.Find() = 2
    member _.Go(x: string) = 1
type Mid() =
    inherit Base()
    member _.Put() = 2
    static member Find() = 2
type Low() =
    inherit Mid()
module E1 =
    type Base with
        static member Put() = 2
    type Mid with
        member _.Find() = 1
    type Low with
        member _.Zed() = 1
        member _.Go(x: string) = 2
        member _.Yak(x: string) = 2
module E2 =
    type Mid with
        member _.Zed() = 2
        member _.Yak(x: obj) = 2
`,
      'Use.fs': `module App.Use
open Shop
open Shop.E1
open Shop.E2
let f1 () = Low.Put()
let f2 (v: Low) = v.Find()
let f3 (v: Low) = v.Zed()
let f4 (v: Low) = v.Go("a")
let f5 (v: Low) = v.Yak("a")
`,
    }, {
      'Use.fs': { f1: 'A.fs:14', f2: 'A.fs:16', f3: null, f4: null, f5: null },
    });
  });

  it("an extension of an interface a type implements is one of the type", async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type IRepo =
    abstract Load: unit -> int
type Repo() =
    interface IRepo with
        member _.Load() = 1
module E1 =
    type Repo with
        member _.Save() = 1
module E2 =
    type IRepo with
        member _.Save() = 2
        member _.Only() = 2
`,
      'Use.fs': `module App.Use
open Shop
open Shop.E1
open Shop.E2
let f1 (r: Repo) = r.Save()
let f2 (r: IRepo) = r.Save()
let f3 (r: Repo) = r.Only()
`,
    }, {
      'Use.fs': { f1: null, f2: 'A.fs:12', f3: 'A.fs:13' },
    });
  });

  it('an extension declared below a call is not there yet', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Repo() = class end
module E1 =
    type Repo with
        member _.Save() = 1
        member _.Keep(x: int) = 1
`,
      'Use.fs': `module App.Use
open Shop
open Shop.E1
let f1 (r: Repo) = r.Save()
let f2 (r: Repo) = r.Keep 1
type Repo with
    member _.Save() = 2
    member _.Keep(x: int) = 2
let f3 (r: Repo) = r.Save()
let f4 (r: Repo) = r.Keep 1
`,
    }, {
      'Use.fs': { f1: 'A.fs:5', f2: 'A.fs:6', f3: null, f4: null },
    });
  });

  it('an override is the one member, whatever type arguments or overloads its base has', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
[<AbstractClass>]
type Base<'T>() =
    abstract Put: 'T -> int
    abstract Two: string * int -> int
    abstract Run: int -> int
    default _.Run(x: int) = x
    abstract Run: string -> int
    member this.All() = this.Run("a")
type Repo() =
    inherit Base<int>()
    override this.Put(x: int) = 1
    override this.Two(x, y: int) = 2
    override _.Run(x: string) = 1
    member this.Own() = base.Run(1)
`,
      'Use.fs': `module App.Use
open Shop
let calc () = 3
let f1 (r: Repo) = r.Put(calc ())
let f2 (r: Repo) = r.Two("a", 1)
let f3 (r: Repo) = r.Run("a")
let f4 (r: Repo) = r.Run(1)
`,
    }, {
      'A.fs': { All: 'A.fs:8', Own: 'A.fs:7' },
      'Use.fs': { f1: 'A.fs:12', f2: 'A.fs:13', f3: 'A.fs:14', f4: 'A.fs:7' },
    });
  });

  it('a unit of measure, an [<Out>] or [<Optional>] of a signature, a tuple, unit and literal suffixes', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
open System.Runtime.InteropServices
[<Measure>] type m
type Pair = int * int
type Nothing = unit
[<AbstractClass>]
type Base() =
    abstract TryGet: key: string * [<Out>] value: byref<int> -> bool
    abstract Opt: key: string * [<Optional>] value: int -> bool
type Sink() =
    member _.Put(x: float<m>) = 1
    member _.Put(x: string) = 2
    member _.Pr(p: Pair) = 1
    member _.Un(u: unit) = 1
    member _.No(u: Nothing) = 1
    member _.Big(x: uint64) = 1
    member _.Big(x: string) = 1
    member _.By(x: byte) = 1
    member _.By(x: char) = 1
`,
      'Use.fs': `module App.Use
open Shop
let f1 (r: Base) = r.TryGet("a")
let f2 (r: Base) = r.Opt("a")
let f3 (s: Sink) (d: float<m>) = s.Put d
let f4 (s: Sink) = s.Put 1.0<m>
let f5 (s: Sink) = s.Pr(1, 2)
let f6 (s: Sink) = s.Un()
let f7 (s: Sink) = s.No()
let f8 (s: Sink) = s.Big(1UL)
let f9 (s: Sink) = s.By('a'B)
let g1 (s: Sink) = s.By('a')
`,
    }, {
      'Use.fs': { f1: 'A.fs:8', f2: 'A.fs:9', f3: 'A.fs:11', f4: 'A.fs:11', f5: 'A.fs:13', f6: 'A.fs:14', f7: 'A.fs:15', f8: 'A.fs:16', f9: 'A.fs:18', g1: 'A.fs:19' },
    });
  });

  it('a named argument picks the overload that has it, and sets a property where none does', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Res() =
    member val Prop = 0 with get, set
[<AbstractClass>]
type R() =
    member _.Mk(x: string) = 1
    member _.Mk(x: string, ?y: int) = 1
    member _.Go(a: int) = Res()
    member _.Go(b: string) = Res()
    static member Of(x: string, ?z: int) = 1
    static member Of(x: string, ?w: string) = 1
    abstract Put: p0: int -> int
    default _.Put(q0: int) = 1
    abstract Two: p0: int -> int
    default _.Two(q0: int) = 1
    member _.Two(p0: string) = 1
`,
      'Use.fs': `module App.Use
open Shop
let f1 (c: R) = c.Mk("a", y = 3)
let f2 (c: R) = c.Mk("a", ?y = Some 3)
let f3 () = R.Of("a", z = 3)
let f4 () = R.Of("a", w = "b")
let f5 (c: R) = c.Go(b = "a")
let f6 (c: R) = c.Go(1, Prop = 3)
let f7 (c: R) = c.Put(p0 = 1)
let f8 (c: R) = c.Two(p0 = 1)
`,
    }, {
      'Use.fs': { f1: 'A.fs:7', f2: 'A.fs:7', f3: 'A.fs:10', f4: 'A.fs:11', f5: 'A.fs:9', f6: 'A.fs:8', f7: 'A.fs:13', f8: 'A.fs:15' },
    });
  });

  // F# picks by what `'T` is at the call: `Repo<int>` and `Repo<string>` go to different overloads.
  it("a parameter of the type's own 'T may be any type, so it is not passed over", async () => {
    await expectLinks({
      'A.fs': `namespace Shop
open System.Runtime.InteropServices
type Repo<'T>() =
    member _.Put(x: 'T) = 2
    member _.Out(x: int, [<Out>] y: byref<int>) = 1
    member _.Out(x: 'T) = 1
    member _.Opt(x: int, ?y: int) = 1
    member _.Opt(x: 'T) = 1
    member _.One(x: 'T) = 1
module Ext =
    type Repo<'T> with
        member _.Put(x: int) = 7
`,
      'Use.fs': `module App.Use
open Shop
open Shop.Ext
let f1 (d: Repo<int>) = d.Put(1)
let f2 (d: Repo<string>) = d.Put(1)
let f3 (s: Repo<int>) = s.Out(1)
let f4 (s: Repo<string>) = s.Out(1)
let f5 (s: Repo<int>) = s.Opt(1)
let f6 (s: Repo<string>) = s.Opt(1)
let f7 (s: Repo<int>) = s.One(1)
`,
    }, {
      'Use.fs': { f1: null, f2: null, f3: null, f4: null, f5: null, f6: null, f7: 'A.fs:9' },
    });
  });

  // The compiler takes `Base`'s for `f1` to `f3`; what an argument's type arguments are is not read.
  it('Box<int> and Box<string> are two types', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Box<'T>() =
    member _.It = 1
type Base() =
    member _.Put(x: Box<int>) = 1
    member _.Pat(x: int list) = 1
type D() =
    inherit Base()
    member _.Put(x: Box<string>) = 2
    member _.Pat(x: string list) = 2
type Run() =
    member inline _.Up(x: ^A when ^A: (member Zed: int)) = 1
    member inline _.Up(x: Box< ^B >) = 1
`,
      'Use.fs': `module App.Use
open Shop
let f1 (d: D) (l: Box<int>) = d.Put(l)
let f2 (d: D) = d.Put(Box<int>())
let f3 (d: D) (z: int list) = d.Pat(z)
let f4 (r: Run) (l: Box<int>) = r.Up(l)
`,
    }, {
      'Use.fs': { f1: null, f2: null, f3: null, f4: null },
    });
  });

  // The compiler takes `Base`'s overloads: by the list or value each is handed to, which is not read.
  it('a method handed on without arguments is no overload in particular', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Base() =
    member _.Put(x: int) = 1
    member _.One(x: int) = 1
type D() =
    inherit Base()
    member _.Put(x: string) = 2
`,
      'Use.fs': `module App.Use
open Shop
let f1 (d: D) = [1] |> List.map d.Put
let f2 (d: D) = 1 |> d.Put
let f4 (d: D) = [1] |> List.map d.One
`,
    }, {
      'Use.fs': { f1: null, f2: null, f4: null },
    });
  });

  it('(()) hands the unit value, () nothing', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type T() =
    member _.A(x: unit) = 1
    member _.A([<System.ParamArray>] x: string[]) = 1
    member _.B() = 1
    member _.B(x: obj) = 1
    member _.C() = 1
    member _.C(x: 'a) = 1
`,
      'Use.fs': `module App.Use
open Shop
let f1 (t: T) = t.A(())
let f2 (t: T) = t.A (())
let f3 (t: T) = t.B(())
let f4 (t: T) = t.B()
let f5 (t: T) = t.C(())
let f6 (t: T) = t.C()
`,
    }, {
      'Use.fs': { f1: null, f2: null, f3: 'A.fs:6', f4: null, f5: 'A.fs:8', f6: null },
    });
  });

  // Not a compiler's answer: the referee reads F# alone. C#'s own headers say which overload fits.
  it('the overload of a C# method, and an F# override of one', async () => {
    await expectLinks({
      'Ctl.cs': `namespace Shop;
public class Ctl {
  public virtual void Dispose() {}
  public virtual int Go(int x) { return x; }
  public int Stop() { return 1; }
}
public class Cfg {
  public int Go() { return 1; }
  public int Go(int x) { return x; }
  public static int Mk(int x) { return x; }
  public static int Mk(string x) { return 1; }
  public int Many(string x, params object[] rest) { return 1; }
  public int Many(int x, int y = 2) { return 1; }
  public bool TryGet(string key, out int value) { value = 1; return true; }
  public bool TryGet(int key) { return true; }
}
`,
      'Use.fs': `module App.Use
open Shop
type Home() =
    inherit Ctl()
    override this.Dispose() = ()
    override this.Go(x) = x
    member this.Stop() = 2
let f1 (h: Home) = h.Dispose()
let f2 (h: Home) = h.Go(1)
let f3 (h: Home) = h.Stop()
let f4 (x: Cfg) = x.Go()
let f5 (x: Cfg) = x.Go(1)
let f6 () = Cfg.Mk 1
let f7 () = Cfg.Mk "a"
let f8 (x: Cfg) = x.Many("a", 1, 2)
let f9 (x: Cfg) = x.Many(1)
let g1 (x: Cfg) = x.TryGet("a")
`,
    }, {
      'Use.fs': {
        f1: 'Use.fs:5', f2: 'Use.fs:6', f3: 'Use.fs:7', f4: 'Ctl.cs:8', f5: 'Ctl.cs:9', f6: 'Ctl.cs:10', f7: 'Ctl.cs:11',
        f8: 'Ctl.cs:12', f9: 'Ctl.cs:13', g1: 'Ctl.cs:14',
      },
    });
  });

  it('a method with type parameters hides and is hidden by its own kind, and is named by writing them', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Base() =
    member _.Make() = 1
    member _.Run(x: int) = 1
    static member Go() = 1
type D() =
    inherit Base()
    member _.Make<'U>() = 2
    member _.Run<'U>(x: int) = 2
    static member Go<'U>() = 2
    member _.Own() = 1
    member _.Own<'U>() = 2
    member _.Own<'U, 'V>() = 3
`,
      'Use.fs': `module App.Use
open Shop
let a (d: D) = d.Make()
let b (d: D) = d.Run(1)
let c () = D.Go()
let e (d: D) = d.Own()
let f (d: D) = d.Make<int>()
let g (d: D) = d.Run<int>(1)
let h () = D.Go<int>()
let i (d: D) = d.Own<int>()
let j (d: D) = d.Own<int, string>()
`,
    }, { 'Use.fs': { a: null, b: null, c: null, e: null, f: 'A.fs:8', g: 'A.fs:9', h: 'A.fs:10', i: 'A.fs:12', j: 'A.fs:13' } });
  });

  it('a number F# may widen leaves the call open', async () => {
    // Null: F# takes one, or says the call is ambiguous, where the index leaves it open.
    await expectLinks({
      'A.fs': `namespace Shop
open System
type T0() =
    member _.Go(x: obj) = 1
    member _.Go(x: float) = 2
type T1() =
    member _.Go(x: obj) = 1
    member _.Go(x: int64) = 2
type T2() =
    member _.Go(x: float) = 1
    member _.Go(x: int64) = 2
type T3() =
    member _.Go(x: 'U) = 1
    member _.Go(x: float) = 2
type T4() =
    member _.Go(x: obj) = 1
    member _.Go(x: float, ?y: int) = 2
type T5() =
    member _.Go(x: float) = 1
    member _.Go(x: obj, ?y: int) = 2
type T6() =
    member _.Go(x: obj) = 1
    member _.Go(x: float, [<ParamArray>] y: int[]) = 2
type T7() =
    member _.Go(x: 'U) = 1
    member _.Go(x: float, ?y: int) = 2
type T8() =
    member _.Go(x: int64) = 1
    member _.Go(x: float, ?y: int) = 2
type T9() =
    member _.Go(x: int, ?y: int) = 1
    member _.Go(x: float) = 2
type T10() =
    member _.Go(a: float, x: obj) = 1
    member _.Go(a: float, x: float, ?y: int) = 2
type T11() =
    member _.Go(a: obj, x: float) = 1
    member _.Go(a: float, x: obj) = 2
type T12() =
    member _.Go(a: float, x: obj) = 1
    member _.Go(a: float, x: float) = 2
type T13() =
    member _.Go(a: obj, x: obj) = 1
    member _.Go(a: float, x: float, ?y: int) = 2
type B14() =
    member _.Go(x: float) = 1
type T14() =
    inherit B14()
    member _.Go(x: obj) = 2
type B15() =
    member _.Go(x: obj) = 1
type T15() =
    inherit B15()
    member _.Go(x: float) = 2
type B16() =
    member _.Go(x: int) = 1
type T16() =
    inherit B16()
    member _.Go(x: float) = 2
`,
      'Use.fs': `module App.Use
open Shop
let a0 (t: T0) = t.Go(1)
let a1 (t: T1) = t.Go(1)
let a2 (t: T2) = t.Go(1)
let a3 (t: T3) = t.Go(1)
let a4 (t: T4) = t.Go(1)
let a5 (t: T5) = t.Go(1)
let a6 (t: T6) = t.Go(1)
let a7 (t: T7) = t.Go(1)
let a8 (t: T8) = t.Go(1)
let a9 (t: T9) = t.Go(1)
let a10 (t: T10) = t.Go(1.5, 1)
let a11 (t: T11) = t.Go(1.5, 1)
let a12 (t: T12) = t.Go(1.5, 1)
let a13 (t: T13) = t.Go(1.5, 1)
let a14 (t: T14) = t.Go(1)
let a15 (t: T15) = t.Go(1)
let a16 (t: T16) = t.Go(1)
`,
    }, {
      'Use.fs': {
        a0: null,
        a1: null,
        a2: null,
        a3: null,
        a4: null,
        a5: null,
        a6: null,
        a7: null,
        a8: null,
        a9: null,
        a10: null,
        a11: null,
        a12: null,
        a13: null,
        a14: null,
        a15: null,
        a16: null
      },
    });
  });

  it('a C# `in` parameter, and a C# method with type parameters', async () => {
    await expectLinks({
      'Lib.cs': `namespace Shop;
public class Repo {
  public int Run<U>(int a, object b) { return 1; }
  public int Run(in int a, in int b) { return 1; }
  public static int Make() { return 1; }
}
public class Tool : Repo {
  public static int Make<U, V>() { return 1; }
}
`,
      'Use.fs': `module App.Use
open Shop
let f1 (x: Repo) = x.Run(1, 1)
let f2 () = Tool.Make()
let f3 () = Tool.Make<int, string>()
`,
    }, { 'Use.fs': { f1: null, f2: null, f3: 'Lib.cs:8' } });
  });

  it('an [<Out>] takes an address alone, and of two open-ended lists the more precise is meant', async () => {
    // Null: the compiler takes one by a rule the index leaves out, or calls it ambiguous.
    await expectLinks({
      'A.fs': `namespace Shop
open System
open System.Runtime.InteropServices
type T0() =
    member _.Go([<Out>] a: byref<int>) = 1
    member _.Go(a: int, ?b: int) = 2
type T1() =
    member _.Go([<Out>] a: byref<int>) = 1
    member _.Go(a: obj) = 2
type T2() =
    member _.Go([<Out>] a: byref<int>) = 1
    member _.Go(a: obj) = 2
type T3() =
    member _.Go([<Out>] a: byref<int>, b: int) = 1
    member _.Go(a: int64, b: int) = 2
type T4() =
    member _.Go([<ParamArray>] a: string[]) = 1
    member _.Go([<ParamArray>] a: obj[]) = 2
type T5() =
    member _.Go([<ParamArray>] a: int[]) = 1
    member _.Go([<ParamArray>] a: string[]) = 2
type T6() =
    member _.Go(x: int, [<ParamArray>] a: string[]) = 1
    member _.Go(x: int, [<ParamArray>] a: obj[]) = 2
type T7() =
    member _.Go(x: int, [<ParamArray>] a: obj[]) = 1
    member _.Go(x: int64, [<ParamArray>] a: string[]) = 2
type T8() =
    member _.Go(x: obj, [<ParamArray>] a: string[]) = 1
    member _.Go(x: float, [<ParamArray>] a: obj[]) = 2
type T9() =
    member _.Go([<ParamArray>] a: obj[]) = 1
    member _.Go([<ParamArray>] a: obj[], ?z: int) = 2
type B10() =
    member _.Go<'U>([<ParamArray>] a: string[]) = 1
type T10() =
    inherit B10()
    member _.Go<'U>([<ParamArray>] a: obj[]) = 2
type B11() =
    member _.Go<'U>([<ParamArray>] a: obj[]) = 1
type T11() =
    inherit B11()
    member _.Go<'U>([<ParamArray>] a: string[]) = 2
type B12() =
    member _.Go<'U>([<ParamArray>] a: string[]) = 1
type T12() =
    inherit B12()
    member _.Go<'U>([<ParamArray>] a: int[]) = 2
type B13() =
    member _.Go<'U>([<ParamArray>] a: string[]) = 1
type T13() =
    inherit B13()
    member _.Go<'U>([<ParamArray>] a: string[]) = 2
`,
      'Use.fs': `module App.Use
open Shop
let a0 (t: T0) = (let mutable v = 1 in t.Go(1))
let a1 (t: T1) = (let mutable v = 1 in t.Go(1))
let a2 (t: T2) = (let mutable v = 1 in t.Go(&v))
let a3 (t: T3) = (let mutable v = 1 in t.Go(1, 1))
let a4 (t: T4) = (let mutable v = 1 in t.Go())
let a5 (t: T5) = (let mutable v = 1 in t.Go())
let a6 (t: T6) = (let mutable v = 1 in t.Go(1))
let a7 (t: T7) = (let mutable v = 1 in t.Go(1))
let a8 (t: T8) = (let mutable v = 1 in t.Go(1))
let a9 (t: T9) = (let mutable v = 1 in t.Go())
let a10 (t: T10) = t.Go<int>()
let a11 (t: T11) = t.Go<int>()
let a12 (t: T12) = t.Go<int>()
let a13 (t: T13) = t.Go<int>()
`,
    }, {
      'Use.fs': {
        a0: 'A.fs:6', a1: 'A.fs:9', a2: null, a3: 'A.fs:15', a4: null,
        a5: null, a6: null, a7: null, a8: null, a9: 'A.fs:32',
        a10: null, a11: null, a12: null, a13: 'A.fs:53',
      },
    });
  });

  it('a C# overload that may take the argument leaves the call open', async () => {
    await expectLinks({
      'Lib.cs': `using System.Collections.Generic;
namespace Shop;
public class Repo {
  public int Go(int a = 1, int b = 1) { return 1; }
  public int Run(int a, params object[] b) { return 1; }
  public int Put(int a = 1, int b = 1) { return 1; }
}
public class Log : Repo {
  public int Go(List<int> a) { return 1; }
  public int Put(out int a, int b = 1) { a = 0; return 1; }
}
public class Box<T> : Repo {
  public int Run(T a, bool b, float c) { return 1; }
  public int Save(object a, int b = 1) { return 1; }
  public int Save(float a, T b, params int[] c) { return 1; }
}
`,
      'Use.fs': `module App.Use
open Shop
let f1 (x: Log) = x.Go(1)
let f2 (x: Box<string>) = x.Run(1, true, 1.5f)
let f3 (x: Log) = x.Put(b = 1)
let f4 (x: Log) = x.Put()
let f5 (x: Box<int>) = x.Save(1.5f, 1)
`,
    }, { 'Use.fs': { f1: null, f2: null, f3: null, f4: null, f5: null } });
  });

  // The compilers' answers: F#'s against the C# library Roslyn builds. Null where F# takes a method the index can't be sure of.
  it('a C# method F# may not see is not called, and hides nothing', async () => {
    await expectLinks({
      'Lib.cs': `namespace Shop;
public class A {
  private int Go(int x) { return 1; }
  public int Go(long x) { return 1; }
}
public class B {
  protected int Go(int x) { return 1; }
  public int Go(object x) { return 1; }
}
public class D { public int Go(int x) { return 1; } }
public class Kid : D { private new int Go(int x) { return 1; } }
public class Low : D { internal new int Go(int x) { return 1; } }
`,
      'Use.fs': `module App.Use
open Shop
let f1 (r: A) = r.Go(1)
let f2 (r: B) = r.Go(1)
let f3 (r: Kid) = r.Go(1)
let f4 (r: Low) = r.Go(1)
`,
    }, { 'Use.fs': { f1: 'Lib.cs:4', f2: null, f3: 'Lib.cs:10', f4: null } });
  });

  it('C# types of one name that differ in type arguments have members of their own', async () => {
    await expectLinks({
      'Lib.cs': `namespace Shop;
public class Box { public int Go(string x) { return 1; } public int Ho(int x) { return 1; } }
public class Box<T> {
  public int Go(string x) { return 1; }
  public int Ho(int x) { return 1; }
}
public class IntBox : Box<int> { }
public class AnyBox : Box { }
`,
      'Use.fs': `module App.Use
open Shop
let f1 (a: Box) = a.Go("a")
let f2 (a: Box<int>) = a.Ho(1)
let f3 (a: IntBox) = a.Ho(1)
let f4 (a: AnyBox) = a.Ho(1)
`,
    }, { 'Use.fs': { f1: 'Lib.cs:2', f2: 'Lib.cs:5', f3: 'Lib.cs:5', f4: 'Lib.cs:2' } });
  });

  it("a C# file's `using`s and `namespace Shop;` say what its parameters' types are", async () => {
    await expectLinks({
      'Models.cs': 'namespace Shop.Models;\npublic class Item { }\npublic class Row { }\n',
      'Repo.cs': `using Shop.Models;
using Line = Shop.Models.Row;
namespace Shop.Data;
public class Repo {
  public int Do(Item x) { return 1; }
  public int Do(string x) { return 1; }
  public int Al(Line x) { return 1; }
  public int Al(string x) { return 1; }
  public int Two(Local x) { return 1; }
  public int Two(Item x) { return 1; }
}
public class Local { }
`,
      'Use.fs': `module App.Use
open Shop.Data
let f1 (r: Repo) (i: Shop.Models.Item) = r.Do(i)
let f2 (r: Repo) (l: Local) = r.Two(l)
let f3 (r: Repo) (i: Shop.Models.Item) = r.Two(i)
let f4 (r: Repo) (i: Shop.Models.Row) = r.Al(i)
`,
    }, { 'Use.fs': { f1: 'Repo.cs:5', f2: 'Repo.cs:9', f3: 'Repo.cs:10', f4: 'Repo.cs:7' } });
  });

  it('a method an extension of C# style may fit better than is not said to be meant', async () => {
    await expectLinks({
      'Ext.cs': `namespace Shop;
public class Can { public int Go(object x) { return 1; } public int Go2(int x) { return 1; } }
public static class More {
  public static int Go(this Can c, int x) { return 2; }
  public static int Go2(this Can c, int x) { return 2; }
}
`,
      'A.fs': `namespace Shop.Core
open System.Runtime.CompilerServices
type Repo() =
    member _.Go(x: obj) = 1
    member _.Run(x: int) = 1
[<Extension>]
type Exts =
    [<Extension>]
    static member Go(r: Repo, x: int) = 2
    [<Extension>]
    static member Run(r: Repo, x: int) = 2
`,
      'Use.fs': `module App.Use
open Shop
open Shop.Core
let f0 (r: Repo) = r.Go(1)
let f1 (r: Repo) = r.Run(1)
let f2 (c: Can) = c.Go(1)
let f3 (c: Can) = c.Go2(1)
let f4 (r: Repo) = Exts.Go(r, 1)
`,
    }, { 'Use.fs': { f0: null, f1: 'A.fs:5', f2: null, f3: 'Ext.cs:2', f4: 'A.fs:8' } });
  });

  it('a C# method that is not public does not come before one inherited from outside the project', async () => {
    await expectLinks({
      'Lib.cs': `namespace Shop;
public class Tin : System.IO.StringWriter {
  internal int WriteLine() { return 1; }
  public int Flush(int a) { return 1; }
}
public class Can : System.IO.StringWriter {
  public new int WriteLine() { return 1; }
}
`,
      'Use.fs': `module App.Use
open Shop
let f0 (x: Tin) = x.WriteLine()
let f1 (x: Can) = x.WriteLine()
`,
    }, { 'Use.fs': { f0: null, f1: 'Lib.cs:7' } });
  });

  it('an interface that inherits IEnumerable has no other method from it', async () => {
    await expectLinks({
      'Lib.fs': `module Shop.Lib
open System.Collections.Generic
type IQueue<'T> =
    inherit IEnumerable<'T>
    inherit IReadOnlyCollection<'T>
    abstract member TryPop: unit -> ('T * IQueue<'T>) option
    abstract member GetEnumerator: unit -> 'T
`,
      'Use.fs': `module App.Use
open Shop.Lib
let f0 (q: IQueue<'T>) = q.TryPop()
let f1 (q: IQueue<'T>) = q.GetEnumerator()
`,
    }, { 'Use.fs': { f0: 'Lib.fs:6', f1: 'Lib.fs:7' } });
  });

  it('a type nested in a C# class comes before one of its name in the namespace', async () => {
    await expectLinks({
      'Lib.cs': `namespace Shop;
public class Item { }
public class Repo {
  public class Item { }
  public int Go(Item x) { return 1; }
  public int Go(object x) { return 1; }
}
public class Kid : Repo {
  public int Ho(Item x) { return 1; }
  public int Ho(object x) { return 1; }
}
`,
      'Use.fs': `module App.Use
open Shop
let f0 (r: Repo) (i: Item) = r.Go(i)
let f1 (r: Repo) (i: Repo.Item) = r.Go(i)
let f2 (r: Kid) (i: Item) = r.Ho(i)
let f3 (r: Kid) (i: Repo.Item) = r.Ho(i)
`,
    }, { 'Use.fs': { f0: 'Lib.cs:6', f1: null, f2: null, f3: null } });
  });

  it('a C# type that converts to what a parameter takes leaves the call open', async () => {
    await expectLinks({
      'Lib.cs': `namespace Shop;
public class Id { public static implicit operator Key(Id x) { return new Key(); } }
public class Key { }
public class Name { }
public class Repo {
  public int Go(Key x) { return 1; }
  public int Go(object x) { return 1; }
  public int Ho(Key x) { return 1; }
  public int Ho(Id x) { return 1; }
}
`,
      'Use.fs': `module App.Use
open Shop
let f1 (r: Repo) (i: Id) = r.Go(i)
let f2 (r: Repo) (n: Name) = r.Go(n)
let f3 (r: Repo) (i: Id) = r.Ho(i)
`,
    }, { 'Use.fs': { f1: null, f2: 'Lib.cs:7', f3: null } });
  });

  it('a method a base type outside the project may have is linked where each argument is of the very type', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Writer() =
    inherit System.IO.TextWriter()
    override _.Encoding = System.Text.Encoding.UTF8
    member _.WriteLine(x: int, y: string) = 1
    member _.WriteLine(x: System.Guid) = 1
    member _.Flush<'U>() = 1
    member _.Emit(x: obj) = 1
type Low() =
    inherit Writer()
type Held() =
    member _.Close(x: obj) = 1
    interface System.IDisposable with
        member _.Dispose() = ()
type Row = { Id: int } with
    member _.Equals(x: obj, y: obj, z: obj) = true
    member _.CompareTo(x: obj) = 1
`,
      'Use.fs': `module App.Use
open Shop
let f1 (w: Writer) = w.WriteLine(1, "a")
let f2 (w: Writer) (d: System.DateTime) = w.WriteLine(d)
let f3 (w: Low) = w.WriteLine(1, "a")
let f4 (w: Low) = w.Emit("a")
let f5 (h: Held) = h.Close("a")
let f6 (r: Row) = r.Equals(1, 2, 3)
let f7 (r: Row) = r.CompareTo("a")
let f8 (w: Writer) = w.Flush()
`,
    }, { 'Use.fs': { f1: 'A.fs:5', f2: null, f3: 'A.fs:5', f4: null, f5: 'A.fs:12', f6: 'A.fs:16', f7: null, f8: null } });
  });

  it("a project's type named like one of .NET's is its own", async () => {
    await expectLinks({
      'A.fs': `namespace Shop
type Unit = Meter | Foot
type Single = { S: int }
type Repo() =
    member _.Go(x: Unit) = 1
    member _.Go(x: Single) = 2
    member _.Go(x: string) = 3
    member _.Ho(x: Single) = 1
    member _.Ho(x: float32) = 2
`,
      'Use.fs': `module App.Use
open Shop
let f1 (r: Repo) (u: Unit) = r.Go(u)
let f2 (r: Repo) (s: Single) = r.Go(s)
let f3 (r: Repo) (s: Single) = r.Ho(s)
let f4 (r: Repo) = r.Ho(1.5f)
`,
    }, { 'Use.fs': { f1: 'A.fs:5', f2: 'A.fs:6', f3: 'A.fs:8', f4: 'A.fs:9' } });
  });

  it('an `int` is no number with a unit of measure', async () => {
    await expectLinks({
      'A.fs': `namespace Shop
[<Measure>] type m
type Repo() =
    member _.Go(x: float<m>) = 1
    member _.Go(x: obj) = 2
`,
      'Use.fs': 'module App.Use\nopen Shop\nlet f1 (r: Repo) = r.Go(1)\n',
    }, { 'Use.fs': { f1: 'A.fs:5' } });
  });
});
