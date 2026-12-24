# tree-sitter-tcl — provenance

`src/extraction/wasm/tree-sitter-tcl.wasm` is built from
[tree-sitter-grammars/tree-sitter-tcl](https://github.com/tree-sitter-grammars/tree-sitter-tcl)
(MIT) at main commit `850a72ab6436e06645b33b11cfa60cbdb04b1f01`, plus the
one-line change to `src/scanner.c` in `tree-sitter-tcl.patch` beside this file.
Tcl has no kernel build. Since #3568's round 4 the wasm is loaded only for the
viewer's syntax highlighting: **extraction never reads it**. A Tcl file is split
into commands and words by `src/extraction/tcl-lexer.ts`, which follows Tcl's
own rules (Tcl.n's dodekalogue), and walked by `src/extraction/languages/tcl.ts`.

| artifact | sha256 |
|---|---|
| `tree-sitter-tcl.wasm` (built) | `585921f43fdb1764a680f5e10e4d1eaff7466b481593dfd80bbd27a16626f789`, 82,028 bytes |

## The patch, and why it ships here

`src/scanner.c` fires `CONCAT` — "this word continues" — for every non-space
lookahead except `)`, `:`, `}` and `]`. A `;` glued to the end of a word is a
command terminator, not a word part, so everyday Tcl failed to parse:

```
foo bar;                 -> ERROR(simple_word) on "bar"
package provide hw 1.0;  -> ERROR(simple_word) on "1.0"
foo [info script];       -> MISSING simple_word
set a 1;set b 2          -> ERROR on "1"
```

Adding `c != ';'` to that exclusion list fixes all four; `_terminator:
choice("\n", ";")` in `grammar.js` is untouched. The change was offered upstream
as issue #41 / PR #42, which is **closed unmerged**, so it lives in this patch.
Re-apply it to any later upstream revision until upstream takes it.

## Build

```bash
git clone https://github.com/tree-sitter-grammars/tree-sitter-tcl
cd tree-sitter-tcl
git checkout 850a72ab6436e06645b33b11cfa60cbdb04b1f01
git apply /path/to/docs/grammars/tree-sitter-tcl.patch
npx -y tree-sitter-cli@0.27.1 build --wasm -o tree-sitter-tcl.wasm .
cp tree-sitter-tcl.wasm <repo>/src/extraction/wasm/
sha256sum <repo>/src/extraction/wasm/tree-sitter-tcl.wasm   # expect 585921f4…
```

The wasm of 2026-10-21 was built on Windows with wasi-sdk 34 rather than the
emsdk 4.0.4 the other vendored grammars use (see `tree-sitter-kotlin.md`). Both
compile the same generated `parser.c`; the artifact's sha256 above is what a
rebuild is compared against, so record the toolchain and the new hash here
whichever one is used. `scripts/add-lang/check-grammar.mjs` passes on the
artifact as shipped (ABI 15, 20 clean parses, clean at the 1 MiB limit).

## What the grammar read, measured (before round 4)

269 `.tcl` files of Tcl 8.5's own library (`lib/tcl8.5`, `lib/tk8.5`,
`lib/teapot`): **166 parsed with an ERROR node (62%)**, and 14 of them (the
`ttk` theme files and a few `pkgIndex.tcl`) yielded no symbols at all. Two of
its limits were the main sources: array-element substitution (`$arr(key)`,
which the grammar attaches only to a bare word) and a last line with no
terminator. Neither applies to extraction now: the splitter reads `$arr(key)`,
`${a b}` and `{*}` as Tcl does, counts braces inside comments and quotes of a
braced word as Tcl does, and needs no final newline.

## The splitter, measured (round 4)

On Tcl 8.6's library (13 files and its subdirectories) and Tk 9.0's (58 files),
compared with tclsh 8.6.14 splitting the same files: every proc it defines has
the name and the first and last line Tcl gives it, and every call it reports
sits at a command Tcl starts there. What it does not define, on purpose:

- a proc whose name is computed (`proc $name`, `proc ::ns::$cmd`), quoted or
  braced (`proc "a b"`), or ends in `::` (`proc ::tk::dialog::file:: {…}`, a
  command with an empty name): no node, and its body is not walked;
- a script after a word with characters past its close (`set x {a}b`): Tcl
  stops there, and so does the walk;
- a `{`, `[` or `"` left open at the end of the file is closed there (a file
  cut short mid-edit), where tclsh reports a missing close-brace.

## Known gaps

1. **A proc whose name ends in `::`** (Tk's `::tk::dialog::file::`,
   `::tk::dialog::color::`): no node, no calls from its body.
2. **Proc names Tcl builds at run time** are not followed (see above).
3. **TclOO, snit and itcl definitions are not extracted.** A class or type
   body (`oo::class create Foo { method bar … }`, `snit::type T { … }`) is one
   braced word, and the extractor reads no braced word outside a position
   where Tcl runs it as a script (`languages/tcl.ts`): no class node, no member,
   no call from a method body. The class command itself is claimed as a
   builtin.
4. **A dynamic namespace name** (`namespace eval $var { … }`) has no static
   path, so nothing named relative to it is extracted: no proc, no call. An
   absolute name in it (`::a::f`) is.
5. **A namespace's members are `method` nodes**, whatever the namespace spelling
   (`namespace eval ::x { proc f }` and `proc ::x::f` are both `f` at
   `::x::f`). Tcl has no classes behind a namespace; the `method` kind and the
   absolute qualified name are what a call is resolved by, as Lua's table
   members do.
6. **Calls resolve the way Tcl looks a command up**, from the namespace the call
   runs in (`resolution/tcl-resolution.ts`), never by name alone. Not followed,
   so no edge: a call from a namespace to a global proc (the global namespace
   is looked in only from itself, since another file may import or path into
   the namespace), `rename`, `interp alias`, `$obj method`, a command
   reached through an import or a `namespace path`, a relative name in an `uplevel`
   script other than `uplevel #0` (it runs in the caller's namespace), a
   script built as a string or with `list` (`namespace eval a [list proc f …]`),
   and the bodies of `interp eval`, `apply`, `trace`,
   `dict for/map/with/update` and `namespace code/inscope`.
   A builtin is claimed unless the calling file defines a proc of that name in
   the calling namespace, so one redefined only in another file loses its
   callers: a user `proc update`, `proc load` or `proc time` (any name in the
   extractor's builtin list) defined in `lib.tcl` and called from `main.tcl`
   gets no edge from that call. Known limit by ruling (#3568 review, V2-7):
   telling the two apart needs every file's procs before any file's calls are
   read, which extraction, one file at a time, does not have.
7. **A command an import brings is never linked.** Which one that is depends on
   what was defined, exported, imported and forgotten when the import ran.
   An import only takes an edge away: a call to its namespace's own proc links
   nothing when the project defines what a `-force` import of the name names,
   or when an import can't be read (`namespace import -force ${lib}::*`). Not
   seen: a `-force` import written in another file than the call, or of a
   namespace that itself imports the name in another file; an import whose
   subcommand is abbreviated (`namespace imp`, also `namespace ev` for `eval`)
   or that is built as a string or a list (`eval "namespace import …"`); and,
   where an import brings the same name, a file-scope call that runs before the
   `source` of the file defining its own proc. In these the call links the
   namespace's own proc, though the import's may be the one that runs.
8. **A proc defined in a branch, or in another proc's body, counts as defined**,
   whether or not that code runs. Where a file defines a name several times, its
   own calls link one of them: the nearest above at file scope, else the last.
   Several definitions in other files, or in one other file, give no edge.
9. **A `source` links the file beside the sourcing one**, else the one at that
   path from the project root, else the only file whose path ends so; several,
   or an absolute path, give no edge. `package require` links nothing.
10. **A `switch` with an expanded list among its arms** (`switch $x {*}{a b} …`)
   loses the calls in the arms after it: how many words it adds is not counted.
