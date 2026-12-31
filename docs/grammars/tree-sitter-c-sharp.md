# tree-sitter-c-sharp: two versions, and which one reads a file

C# has two vendored grammars, both unpatched builds of
[tree-sitter/tree-sitter-c-sharp](https://github.com/tree-sitter/tree-sitter-c-sharp) (MIT):

| file in `src/extraction/wasm/` | version | used for |
|---|---|---|
| `tree-sitter-c_sharp-next.wasm` | **0.25.2**, tag `v0.25.2` = commit `6996b92739cc3e9014476f05771b9f1363d93d16` (2026-12-31) | a C# file it reads without an error |
| `tree-sitter-c_sharp.wasm` | **0.23.5** | every other C# file, the browser viewer, and what the kernel is compared with |

The kernel links the 0.23.5 crate and no other.

| 0.25.2 file | sha256 (as the commit has it) |
|---|---|
| `src/parser.c` | `227e9d222b6928bf5e79f68e266662dab26300730dd1942e9fbf837dc27bef56` |
| `src/scanner.c` | `03ba0ffac20a00e754ec8b314e62781126dae417d80db645fd3aaa4dec4eadcc` |
| `src/node-types.json` | `49714a964c4ba0405c7e28a877c89a52f6139ca699760dd9ed9b3b551de3368d` |
| `tree-sitter-c_sharp-next.wasm` (built) | `23da7dbd69c8d3069320f1bf0d3fa1e32fb18f7f255f9a69223f761770b7d462`, 5,697,900 bytes |

To rebuild it, check out the commit and run `tree-sitter build --wasm` with tree-sitter-cli 0.25.10; the result is the
same to the byte.

## Why two

0.23.5 misreads newer C#. An `extension` block becomes a method named `extension`, and its members are lost. A call after
`?.` takes in what is left of it, so `Name ?? Series?.GetName()` is a call of `Name ?? Series.GetName` and links to
nothing. `Query<(int Id, string Name)>(sql)` is read as two comparisons, and in `a?.B = F()` the call of `F` is lost. 0.25.2 reads
all of these.

But 0.25.2 recovers worse from text that is not valid C#. CodeGraph blanks the lines of `#if`, `#else` and `#endif` and
keeps the code of every branch, so that all of it is indexed. Two branches side by side are often not valid C#
(`if (a || #if X b) #else c) #endif`), and nor is a file with a brace missing. There 0.25.2 can lose the class around the
fault, with every method in it, where 0.23.5 loses a line. Code to repair its error trees was tried on another branch and
failed review again and again.

## The rule

`TreeSitterExtractor.extract()` (`src/extraction/tree-sitter.ts`), for a C# file and for each C# block of a Razor view:

1. The text is prepared as it always was (`blankCsharpPreprocessorDirectives`).
2. 0.25.2 parses it, in at most a quarter of the file's time budget. It is not given a text with more than 1,000 `is`
   words.
3. If that tree has no error, and declares no `union`, it is the file's tree, and `newerCsharp` is set on the extractor.
   Everything the extractor does differently for 0.25.2 asks for that flag.
4. If not, or if 0.25.2 was not asked or ran out of time, the tree is freed and 0.23.5 parses the same text with the full
   budget. The flag is not set, so the result is exactly what 0.23.5 alone gives.

The choice depends on the file's text and nothing else, but for the time limit. A class without its `{` is what needs the
limit: 0.25.2 takes time out of proportion to its size there (2.4 s for 4,000 methods).

The limit on `is` words is there because 0.25.2 crashes on a long unbroken chain of type tests, `v is A || v is B || …`
(also with `&&`, `|`, or longer operands). 2,030 terms are read in 0.9 s; 2,040 end in "memory access out of bounds" in the
wasm runtime. No time budget stops that, and a crash is not a tree with an error, so without the limit the file was lost, and
a sync that read it on the main thread stopped. Of 38 long shapes tried, only the bare `is` chain crashes. The words are counted
in the whole text, comments and strings too, which takes about 1 ms for a megabyte; the most in any of 7,047 real files is
532. 0.23.5 reads such a chain slowly (11 s for 2,060 terms, out of time at 2,500), as before.

A `union` declaration (C# 15) falls back because nothing in the extractor or the resolver reads one yet.

Of 7,034 real C# files, 102 fall back: 101 for an error (95 of them have an `#if` with an `#else`) and one for a type named `union`.

**A grammar that does not load is never replaced by the other one.** The C# files, and the views with C# in them, report a
`parser_error`, as for any language, and keep what they had in the index.

**The kernel.** It has 0.23.5 alone, so `csharp` and `razor` are not in `DEFAULT_ROUTED` and TypeScript reads both, with a
kernel or without. `CODEGRAPH_KERNEL_LANGS=csharp` (`razor`, `all`) still sends them to it, which gives the 0.23.5 graph.
A file it hands back (one with an error and a character outside ASCII) is then read by the rule above, so set
`CODEGRAPH_CSHARP_GRAMMAR=0.23.5` as well to have the whole project read with 0.23.5.

**The viewer** asks for `getParser('csharp')`, which is 0.23.5: its conditions and highlighting are as they were.

## Known limits

- A call of a member an `extension` block declares (`order.Ship(3)` for `extension(Order x) { void Ship(int n) … }`) is not
  linked by the receiver's type. It links where no other method in the project has the name. Where another has, it links only
  - through the block's class (`OrderTools.Ship(order, 3)`), or by its bare name in that class, when the class has no other
    method of the name;
  - by its bare name inside a block;
  - on a receiver whose name shares a word with the block's class (`order` and `OrderTools`), when that class has no other
    method of the name, the member takes the arguments, and no classic extension method for the receiver's type does.

  Every other call stays the other method's, as if the block were not there (`withoutCsharpBlockMembers` in
  `src/resolution/name-matcher.ts`), even when its arguments fit the block's member.
- A directive after a no-break space, an ideographic space or a form feed is not blanked, and 0.25.2 then reads the file
  without an error and skips the `#else` branch; none of 7,062 real files has one.
- `Repo.Query<(int Id, string N)>(s)`, `Repo.Get<T>(c)!(3)` and `Repo.Load<T>(s)!["a"]` no longer make a reference to the
  class `Repo`; the call itself is read.

## Going back to one grammar

`CODEGRAPH_CSHARP_GRAMMAR=0.23.5` reads every C# file with 0.23.5 alone; 0.25.2 is then not loaded and not needed. It does
not touch what is already indexed: run `codegraph index` once with it set. The kernel's own C# tests and
`scripts/kernel-parity.mjs` set it, to compare the kernel with the grammar it has.

To take 0.25.2 out in code, revert the commit that added it **and raise `EXTRACTION_VERSION`**. Lowering it again would
leave the rows written with 0.25.2 counting as current.

## When 0.23.5 can go

At each release of the grammar, try it on what 0.25.2 cannot read:

```bash
npm run build
node scripts/csharp-grammar-exit.mjs --grammar <new.wasm> --fetch <empty folder> [--main <dist of an older build>]
```

It reads the small files in `__tests__/fixtures/csharp-error-inputs/`, one for each shape known to fail, and with `--fetch`
the 101 real files listed in `real-files.json` there. For each file the new grammar still reports an error in, it checks
that the fallback gives 0.23.5's result, and prints what the new grammar's own tree would lose. When it loses nothing that
is right on 0.23.5, drop 0.23.5 and the rule, and move the viewer and the kernel. With 0.25.2, its own trees lose something
in 84 of the 130.

## What differs in the trees the extractor reads

0.25.2 against 0.23.5, each behind `newerCsharp`:

- `a?.B(1).C()` is one `conditional_access_expression` on `a` with `.B(1).C()` as its other side, so a call in there holds
  neither the text before the `?.` nor the place the expression starts; the extractor keeps both (`csharpAccesses`).
- `x is Mode.On` is an `is_expression` with a type on its right, and `(T)Json.Read<T>(s)` a cast around a generic call:
  the type each starts with is still referenced.
- `extension(T x) { … }` is a block of its own with a `receiver_parameter`. It makes no node; the class around it
  references `T`. So the resolver reads the header from the file's text to know what a member's `x` is
  (`csharpExtensionBlocks` in `src/resolution/name-matcher.ts`): its own block's `T`, or the bound of a type parameter.
  When the project declares no such type, `x` has it only for a call of a classic extension method that takes it, and is
  untyped otherwise, as it was.
- `///` lines in a row are one `documentation_comment`, not a `comment` each; the extractor splits it at its lines.
- `namespace A.B;` holds the rest of the file; the symbol still ends at its `;`.

0.25.2 against 0.25.1 (the code was first written for that): no node type came or went. Six fields take other types
(`cast_expression.value`, `constant_pattern`, `lambda_expression.parameters`, `lvalue_expression`, `refvalue_expression`,
`pointer_type.type`), and in 6,930 files both read cleanly, 5 trees differ, all of them a tuple pattern
(`(A.X, _) =>`, now a `recursive_pattern`). The extractor reads none of these differently.
