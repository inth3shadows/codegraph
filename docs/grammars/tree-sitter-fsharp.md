# tree-sitter-fsharp.wasm — provenance & rebuild

`src/extraction/wasm/tree-sitter-fsharp.wasm` is the `fsharp` grammar of
[ionide/tree-sitter-fsharp](https://github.com/ionide/tree-sitter-fsharp), the
maintained fork of `microsoft/tree-sitter-fsharp`, built unmodified — no patch.

| | |
|---|---|
| Source | https://github.com/ionide/tree-sitter-fsharp |
| Version | tag `0.3.12`, commit `aefd0c8741bdf3aeb827a228aa4a996a6536697e` (2026-09-12) |
| License | MIT — `Copyright (c) 2023 Nikolaj Sidorenco` (the repository's `LICENSE`) |
| Grammar | `fsharp/` (the repository's `tree-sitter.json` lists `fsharp` and `fsharp_signature`; only `fsharp` is built) |
| Toolchain | `tree-sitter-cli` 0.27.0, the version the tag's `package-lock.json` pins; `build --wasm` fetches its own wasi-sdk clang and binaryen `wasm-opt` (version_132) |
| ABI | 15 |
| `wasm` SHA-256 | `ff1a927387fec25e184d120d9e18ec7cd5271b30f6380f02d494d3548a99f7b7` (11,430,318 bytes) |

Input sources at that commit:

| file | sha256 |
|---|---|
| `fsharp/src/parser.c` | `c1818692b883636a992d7648023c29cda96d3af0ebe798bca6b7ec6d31b9f45c` |
| `fsharp/src/scanner.c` | `4e53e98f5f32715abf2ecee72f4ad9cee23fe040e0930215b196aed1a5956646` |
| `common/scanner.h` | `5e14db207730d34e7f054df0afbb294f8798c9b8214734df025b239ef41e7592` |

The checked-in `parser.c` is what `tree-sitter generate` writes from
`fsharp/grammar.js` with the same CLI (regenerated and compared, byte for
byte), and the build below reproduces the vendored wasm byte for byte on
Linux x86_64. It is the same binary the release attaches as
`tree-sitter-fsharp.wasm`, built by the tag's `publish.yml` with the same
command.

`tree-sitter-wasms` ships no F# grammar, so there is nothing to resolve it from
at install time; the file has to live in the repository like the other vendored
grammars.

The file is large (11.4 MB) because the F# parser tables are. It is loaded only
for a project that has F# in it: a `.fsx` file, or a `.fs` file whose head is
F# (see "Telling F# from GLSL and Forth" below).

The tag also has a `fsharp_signature` grammar (2.7 MB) for `.fsi` signature
files; it is not vendored. The main grammar mis-parses `val` declarations, so
`.fsi` files are not indexed — every symbol they declare is in the `.fs` anyway.

## Rebuild / update

```bash
git clone https://github.com/ionide/tree-sitter-fsharp
cd tree-sitter-fsharp
git checkout aefd0c8741bdf3aeb827a228aa4a996a6536697e   # tag 0.3.12
npm install --no-save tree-sitter-cli@0.27.0
# optional: regenerate parser.c from grammar.js (the result equals the checked-in one)
(cd fsharp && npx tree-sitter generate)
npx tree-sitter build --wasm fsharp      # writes ./tree-sitter-fsharp.wasm
sha256sum tree-sitter-fsharp.wasm        # ff1a9273…f7b7 for 0.3.12
cp tree-sitter-fsharp.wasm path/to/codegraph/src/extraction/wasm/
```

No emscripten or Docker is needed: tree-sitter-cli 0.26+ downloads wasi-sdk
into `~/.cache/tree-sitter` on first use.

To move to a newer release, check out its tag, use the `tree-sitter-cli`
version its `package-lock.json` pins, rebuild, update the table above and run
the health check:

```bash
node scripts/add-lang/check-grammar.mjs src/extraction/wasm/tree-sitter-fsharp.wasm <sample.fs>
```

(0.3.12 parses 20 of 20 runs clean in the shared multi-grammar runtime.) Then
run the F# suites: `npx vitest run __tests__/extraction.test.ts -t "F#"`,
`__tests__/fsharp-scope.test.ts` and `__tests__/fsharp-lexical-scope.test.ts`.

## Telling F# from GLSL and Forth

`.fs` is also the usual extension for GLSL fragment shaders (`shader.vs` /
`shader.fs`) and for Forth. A `.fs` file is still discovered by its extension,
like any other, but where its bytes are read for indexing, the first 32 KB are
checked (`isForeignToExtension`, the same gate that skips an MPEG transport
stream named `.ts`, #1910): a file that does not read as F# is skipped —
counted as skipped, never stored, never parsed — and an indexed F# file that
turns into one is dropped on the next sync. Discovery opens no file. The
grammar preload reads `.fs` heads only up to the first F# file, so a shader or
Forth repository never loads the 11.4 MB grammar. `.fsx` (F# script) has no
such clash and is always F#.

A `.fs` file is F# unless it says otherwise:

1. a line only F# writes decides for F#: a `namespace` or `module`
   declaration, an `open` of a namespace, a `let` binding, a `type` definition,
   a `[<Attribute>]`, or a script directive like `#r "…"`. A GLSL line beside one
   is a shader kept in an F# string;
2. otherwise a GLSL line decides against it: `#version`, `#define`, `#ifdef`,
   `precision mediump float`, `uniform` / `varying` / `attribute` declarations,
   `layout(location = …)`, `in` / `out` declarations like `in vec2 uv;`,
   `void main(`, or a C-style function or variable that names its type first
   (`vec3 shade(vec3 n, vec3 l) {`, `const float k = 0.5;`) — an include of
   helper functions has nothing else — a C block comment (`/* … */`: F#
   starts no line with `/`), or a vector or matrix constructor (`vec4(1.0)`,
   `mat3(…)`), which F# does not have;
3. otherwise a Forth line does: a `\ ` comment at the start of a line, a colon
   definition (`: square dup * ;`, or `: name` with a later line closed by `;`),
   a stack comment (`( n -- f )`), `require x.fs`, a base switch alone on its
   line (`hex`), or two numbers before a word (`20 1 oprrnnn`), where F# needs a
   comma or a semicolon;
4. otherwise it is F#: the last file of a program may hold nothing but
   expressions, like the `Program.fs` of `dotnet new console -lang F#`
   (`printfn "Hello from F#"`). A file of nothing but comments is not indexed:
   there is nothing in it.

Forth's `type` is a word that prints a string, never followed by a name and
`=`, and neither GLSL nor Forth writes a line of the first kind.

Measured: all 432 `.fs` files with code in FSharp.Data, Giraffe and Paket read
as F#; none of LearnOpenGL's 158 shaders or gforth's 546 Forth files do.

The answer depends only on the file's own bytes, so a full index, a sync of one
edited file and a fresh re-index agree. A project can always decide for itself
in `codegraph.json`: `{ "extensions": { ".fs": "fsharp" } }` indexes every
`.fs` file as F#, and that mapping is never second-guessed.

## Known limits of F# name resolution

- **C# and Razor names link to no F# declaration.** F# names reach C#, but in a project that mixes
  them, `codegraph callers` on F# code lists no C# or Razor callers.
- **An `open` of a namespace outside the project hides C# types declared in no namespace.** After
  `open Vendor.Tools`, a bare `List` may be the vendor's, so it links nothing, even when the project
  has a global C# `List`. Writing `global.List` links it.
- **Overloads the arguments don't settle link to none of them.** A call links to an overload when
  how many arguments it passes, their names and the types written in the source rule out every
  other one. F# goes on to rank what is left, and that ranking is not copied. So there is no link
  where the argument's type only comes from inference (`state.Cons x` on a `char` and a `string`
  overload), or where two overloads both take it: `Go(int64)` and `Go(obj)` for `r.Go 1`, `Go()` and
  `Go(?x)` for `r.Go()`, an `internal` or `protected` C# method beside a public one.
- **Some types are too much alike to tell apart**, and overloads on them link to none: a type's own
  `'T` beside another type, `Box<int>` beside `Box<string>` or `obj`, `int list` beside `List<int>`,
  `seq<int>` beside `IEnumerable<int>`, a tuple, function or array beside anything, and two
  overloads written in both branches of an `#if`.
- **A method declared twice counts as two overloads** where the index can't match the two: an
  `abstract` and its `default`, or an override and what it overrides, with a parameter of the type's
  own `'T`, `'T list` or `seq<'T>`, and the two halves of a C# `partial` method.
- **Some arguments say too little to choose by**: one that sets a property of the result
  (`f.Make(Source = "x")`), or `~~~a`.
- **A type that extends one outside the project may have methods the index can't see.** For
  `type Log() = inherit TextWriter()`, `log.WriteLine x` links to `Log`'s own `WriteLine` only when
  every argument is of exactly the type it takes. The same goes for `Equals`, `ToString` and the
  other methods every object has.
- **An overloaded method handed on without its arguments has no link**: `List.map r.Load`,
  `1 |> r.Load`.
- **A call can link to the wrong overload when a type is read wrong.** A call is linked when only one
  overload can take it. That goes wrong where the index misreads the type of an argument or
  parameter, or doesn't know of another method the call could mean:
  - a base type written through another name (`type B = Base`, `using B = Shop.Base;`), or a C# type
    named by a `global using X = …` in another file
  - the result of a C# method whose type is a class or enum nested in its own class, is written with
    its namespace, is nullable, or is a `using` alias
  - a project type named like a .NET one (`Single`, `Char`) with `open System` after it
  - `Box` and `Box<int>`, a function handed over without being called, a value named `int` or
    `string`, and what `let!` binds in a computation of the project's own
  - extension methods: F#'s `[<Extension>]` members, those on a type outside the project
    (`type System.Exception with`), and .NET's own, such as `Contains` after `open System.Linq`
- **C#'s extension methods** (`static int Go(this Repo r)`) **are not looked for on a value.** `r.Go 1`
  never links to one. Where the project has one of the name, it links to the type's own `Go` only
  when every argument is of exactly the type that takes.
- **Some calls F# settles have no link**: `r.Find 1` where an overload takes a type outside the
  project (`Find(id: Guid)`) or a list, `log.Info "x"` beside one with a `ParamArray`, a method of a type
  written `inherit exn(…)` or `inherit obj()` or with an object expression inside it unless the
  arguments match exactly, a C# method handed its arguments as one tuple value, and a union case or
  function named like two generic types.
- **A member on a value whose type only inference gives has no link**: `x` in `fun x -> x.Name`, the
  result of a function with no written return type unless its body is a constructor call, and `this`
  inside an object expression.
- **An extension of a type outside the project can stand in for that type's own member.** The index
  does not hold the members of `Async`, so `Async.AwaitTask t` links to a project's
  `type Async with static member AwaitTask`, also where the call means FSharp.Core's.
- **`Error`, `Ok` and other FSharp.Core names a project case shadows stay shadowed**, also after a
  later `open` that brings FSharp.Core's back.
- **`Repo.Make 1` where only `Repo<'a>` has `Make`** has no link if a `Repo` without type arguments
  exists too: a name written without them means that one.
- **A record type can take a call meant for a union case or a generic class of its name** (`Repo 1`
  or `Repo()` beside `type Repo = { … }`): the index does not say which types are records.
- **A static extension with type parameters of its own, added to a base type,** is linked through
  `Child<int>.Go()` too, where F# does not see it.
- **`Log()` where only `Log<'a>` and `Log<'a, 'b>` exist** has no link: F# means the one it read
  last.
- **`type SB = StringBuilder` is read as a union of one case**, as F# reads it when no type
  `StringBuilder` is in scope, which one file does not show. Written `System.Text.StringBuilder`, it
  is an abbreviation.
- **Two declarations F# tells apart only by type arguments or by a module of the type's name** can be
  taken for each other: an enum `E` and a union `E<'a>` with a case `A` each, or, inside
  `module Opt`, its own `let On` and the case `Opt.On`. So can `Log` and `Log<'a>` declared in two
  files, when written with their namespace: `Shop.Log()` means the one in the later file.
- **A function the grammar moves out of its module is found only in its own file.** A few
  constructs, such as `try … finally …` on one line in a `match`, end a module early in the tree.
  What follows sits in the namespace, where F# allows no `let`, so nothing in other files links to it.
- **A union whose cases follow a comment on the `=` line can lose cases**, and a name that means one
  of them may link to a case of the same name in another type.
- **A sync re-resolves the project's F# when a declaration moves.** Editing what an F# or C# file
  declares (a name, type, attribute, parameter, base type or `open`) re-opens every F# reference.
  An edit inside a body re-opens nothing outside its file.
- **Moving a C# `implicit operator` from one class to another in a file, and nothing else,** is not
  seen by a sync: F# calls that turn on it keep the link they had until the next full index.

## Checking the links against the F# compiler

`scripts/fsharp-referee/` holds each F# link against what the F# compiler says the name means, on
random programs and on real projects. Run it for any change to `fsharp-scope.ts`: reading the code
has missed what it finds. Its README says how.
