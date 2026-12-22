# tree-sitter-tcl — provenance

`src/extraction/wasm/tree-sitter-tcl.wasm` is built from
[tree-sitter-grammars/tree-sitter-tcl](https://github.com/tree-sitter-grammars/tree-sitter-tcl)
(MIT) at main commit `850a72ab6436e06645b33b11cfa60cbdb04b1f01`, plus the
one-line change to `src/scanner.c` in `tree-sitter-tcl.patch` beside this file.
Tcl has no kernel build: every Tcl file is read by this wasm.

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

## What it reads, measured

269 `.tcl` files of Tcl 8.5's own library (`lib/tcl8.5`, `lib/tk8.5`,
`lib/teapot`): **166 parse with an ERROR node (62%)**, and 14 of them (the
`ttk` theme files and a few `pkgIndex.tcl`) yield no symbols at all. Extraction
still finds 2,409 functions, 142 namespaced methods, 1,752 variables and 219
imports across the corpus — the failures are local to the commands they occur
in, which is why the extractor reports a file with no symbols rather than a
failure.

That is the grammar's own limit, not the extractor's; the extractor reports it
honestly (`codegraph status` names such a file) and README lists Tcl as
**partial** support.

## Known gaps

1. **Array-element substitution — `$arr(key)`, `$::ns::arr(key)`.** The grammar
   attaches `array_index` to a bare `simple_word` only, never to a
   `variable_substitution`, so the subscript becomes an `ERROR` node. This is
   the single largest error source above (Tk's themes are written as
   `$colors(-frame)`), and it is upstream's to fix: the rule is
   `_concat_word: choice(…, seq($.simple_word, optional($.array_index)), …)`.
   `__tests__/extraction.test.ts` pins the bounded damage — a file's procs are
   still extracted around such a command.
2. **A last line with no terminator.** `proc f {} { return 1 }` at EOF without a
   final newline leaves a `MISSING "\n"`, and a second command on that line
   becomes an `ERROR`. Files ending in a newline (or in `;`) are unaffected; a
   CRLF terminator is fine.
3. **TclOO, snit and itcl definitions are not extracted.** A class or type
   body (`oo::class create Foo { method bar … }`, `snit::type T { … }`) is one
   braced word, and the extractor reads no braced word outside a position
   where Tcl runs it as a script (`languages/tcl.ts`): no class node, no member,
   no call from a method body. The class command itself is claimed as a
   builtin.
4. **A dynamic namespace name** (`namespace eval $var { … }`) has no static
   path, so nothing under it is extracted: no proc, no call.
5. **A namespace's members are `method` nodes**, whatever the namespace spelling
   (`namespace eval ::x { proc f }` and `proc ::x::f` are both `f` at
   `::x::f`). Tcl has no classes behind a namespace; the `method` kind and the
   absolute qualified name are what a call is resolved by, as Lua's table
   members do.
6. **Calls resolve the way Tcl looks a command up**, from the namespace the call
   runs in (`resolution/tcl-resolution.ts`), never by name alone. Not followed,
   so no edge: a call from a namespace to a global proc (the global namespace
   is looked in only from itself, since another file may import or path into
   the namespace), `rename`, `interp alias`, `$obj method`, an import or
   `namespace path` written in another file, and the bodies of `interp eval`,
   `apply`, `trace`, `dict for/map/with/update` and `namespace code/inscope`.
   A builtin is claimed unless the calling file defines a proc of that name in
   the calling namespace, so one redefined only in another file loses its
   callers: a user `proc update`, `proc load` or `proc time` (any name in the
   extractor's builtin list) defined in `lib.tcl` and called from `main.tcl`
   gets no edge from that call. Known limit by ruling (#3568 review, V2-7):
   telling the two apart needs every file's procs before any file's calls are
   read, which extraction, one file at a time, does not have.
