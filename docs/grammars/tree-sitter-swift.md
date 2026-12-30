# tree-sitter-swift — provenance & the patch

The kernel's vendored C (`codegraph-kernel/grammars/swift/`) is the `src/` of
the [alex-pinkus/tree-sitter-swift](https://github.com/alex-pinkus/tree-sitter-swift)
(MIT) **0.7.6 crates.io tarball** (2026-12-27; the crate file's sha256 is
`5b1189cdad97549bf91142e96acc8f2fcebdb88a7ce6f3fd791031534028b0c1`), with the
patch in `tree-sitter-swift.patch` applied: two rules of `src/grammar.json`,
CodeGraph's own. `src/parser.c` is generated from the patched
`src/grammar.json`; `src/scanner.c` is the tarball's, unchanged.
`src/extraction/wasm/tree-sitter-swift.wasm` is built from the same files (see
`docs/design/swift-kernel-port-checklist.md` §Grammar prep for why the tarball
and not the tag).

| file | upstream sha256 | patched sha256 |
|---|---|---|
| `src/parser.c` | `2e29835536a1a466960a18296ae6051910b9aa2e4aec273971df4a3b39c6fd5e` | `d82c900d52c055cacc419f9f32ee772bfde7822bad47d879e7fff1d65e08e253` |
| `src/grammar.json` (not vendored) | `f46a593a915a426503502a658b0e48acda083fdec45a0819477990fc81690d0e` | `586d2e5f589f66f52e7ca483fa80ca544522df080c466181ff45f910481518e2` |
| `src/scanner.c` | `4171bfc4d3054f095d57fc122692b2ffd2ece326422e5148572f735acfb3a810` | not patched |

(sha256 of the files as the tarball ships them, LF line endings. The
`tree_sitter/` headers and `LICENSE` are the tarball's, unchanged.)

## Why 0.7.6

0.7.4 read two common shapes wrongly:

- **A call on the right of an operator** (upstream's #656). `n + size()` parsed
  as `(n + size)()`, a call of the sum: the call was recorded under the text
  `n + size` and linked to nothing, while `size() + n` linked. `!check()`,
  `try f().g()` and `-(a + b)` had the same fault on their left side, which the
  extractor works around (`peelSwiftCallWrappers`, below).
- **`()` as a value** (#654). `f(())`, `.success(())` and `let a = ()` were
  syntax errors. Recovery kept most of the code around them.

Measured on 870 real files that Swift's own parser (SwiftSyntax 6.2) reads
without an error, 34,837 calls in all, the vendored 0.7.4 against the vendored
0.7.6: calls missed 570 → 129, calls read with other ends 982 → 527, files with
a parse error 50 → 8. In 428 files with one deliberate fault each, 94.40% →
98.68% of the undamaged functions are found.

What moved in the trees that the extractor reads: a call after an operator is
the operand, not the whole expression; `try`, `await` and a prefix operator
wrap the whole call chain instead of its first part; `Foo<T>.bar` is a
`navigation_expression` on a `user_type` in the places that read as two
comparisons; and `@Sendable (Int) -> Void` keeps its parameter list in the
`function_type`, not in the attribute. The named node kinds and the fields are
those of 0.7.4, so both extractors read the new trees with the code they had.

**Workarounds for the old trees, kept.** `peelSwiftCallWrappers` and
`swiftUnwrappedText` (`tree-sitter.ts`, mirrored in `swift.rs`) look through a
`try`, `await`, `unsafe` or prefix operator on a callee's left edge, and
`extractCall` skips a call with no callee (`-(a + b)`). The first is still
needed: before a trailing closure, and after a subscript, the operator can still bind to
the part before the call (`!xs.contains { … }`, `try xs[i].run()`). The second meets no such tree any more. `joinSwiftCompositionContinuations`
(`languages/swift.ts`) rewrites a line-leading `& P` in a type's body; 0.7.6 reads
most of those by itself, but not one after `Value!` or after a block comment.

## What the patch fixes

**A line of a multi-line string that ends in a backslash, in a file with CRLF
line endings.** `_escaped_identifier` is a backslash and one of `0`,
`\`, `t`, `n`, `r`, `"`, `'` or a line feed; the line feed is what continues a
line of a `"""` string in the next. With CRLF line endings the backslash stands
before a carriage return, which was not in the class: the string broke there,
the tree had an error, and the declarations around and below it could be lost.
The class now holds the carriage return too; the line feed after it is the
string's text, as any other. In a raw string (`#"""`) the scanner reads the
text, and a backslash there stays text. A file with no carriage return right
after a backslash gets the tree it got before. (0.7.6 reads a backslash
followed by blanks and a line end, `_spaced_line_continuation`, with CRLF by
itself; a backslash right before the line end it does not.)

**A regex literal over several lines, in a file with CRLF line endings.**
`_multiline_regex_literal` opened with a slash and a line feed
(`#/` at the end of a line); it now opens with a slash and a line feed or a
carriage return. With CRLF line endings the literal broke at its first line,
and the type around it and the members below it could be lost. The line feed
after the carriage return is the literal's text. The pattern `\/\r?\n` was
compared on 0.7.4: it gives the same CRLF tree wherever the LF text has no
error, and renumbers nearly every lexer state, which made its `parser.c` and
wasm three times as costly to push.

Both faults are in 0.7.6 as they were in 0.7.4: over 2,457
`.swift` files of six projects, turned to CRLF, the tarball's own grammar has
an error in 104 files whose LF text has none, and the patched one in none.

**`src/parser.c`** is what `tree-sitter generate --abi 15 src/grammar.json`
writes with **tree-sitter-cli 0.27.3** from the patched `src/grammar.json`. That
version is the one that writes the tarball's own `src/parser.c`,
`src/node-types.json` and `src/tree_sitter/*.h` byte for byte from the tarball's
own `src/grammar.json`. An older CLI does not: 0.25.10, which generated 0.7.4's,
and 0.26.9 settle a conflict on `...` the other way in twenty table entries, so
their parser is not upstream's; 0.26.13 differs in a pragma and in `array.h`.
Against the tarball's file only the lexer differs, which has one state more, so
that many states are numbered one higher, and the eleven parse actions for the
regex literal's opening token, which are marked not reusable. The mark has no
effect here: the runtime looks at it only in a parse state whose external lexer
state is 0, and none of the 17 states that take this token is one. No action
itself differs.

## What the patch no longer carries

Checked in 0.7.6's `src/scanner.c`:

- **The out-of-memory report** (upstream's #663). The scanner no longer includes
  `stdio.h`: a failed `calloc` is `__builtin_trap()` in a wasm build and
  `abort()` elsewhere, so tree-sitter-cli builds the wasm without a change.
- **A compiler directive at the end of the input, or before a NUL character**
  (#638, commit `0c5444e4`). `find_possible_compiler_directive` drops a word
  that has matched in full, with the lines the patch carried. 0.7.6 also asks
  that the word end there (`#elsewhere` is a macro, not `#else`).
- **A raw string with 128 or more `#`** (#669, commit `40735af9`; never in the
  patch). `deserialize` reads the saved count through `uint8_t`, so a count
  whose low byte is 0x80 or more comes back right, and a raw string of 128 `#`
  reads as one of 127 does.

## Known about the scanner

It asks the C library about characters (`iswalnum`, `iswalpha`, `iswspace`), and
a native library's answers differ from the wasm runtime's outside ASCII
(`docs/design/kernel-error-trees.md`, "Why some texts differ outside ASCII").
0.7.6 asks in one more place: at the start of a line it reads a word to decide
whether the statement goes on. A line that starts with `is` or `as` and then a
letter outside ASCII (`isÉtat(b())`) is a statement of its own to the wasm
parser, and was a cast to a native one, which lost the call (with 0.7.4 `as` and
`else…` did that, and `is` did not). So the kernel compiles
`grammars/swift/cg_swift_scanner.c`, which includes the tables taken from the
wasm runtime (`grammars/cfml/cg_wctype.h`, as the CFML grammars do) and then
`scanner.c`, unchanged. `kernel-swift-parity.test.ts` holds the shapes.

## Known about the grammar

0.7.6 reads one thing worse than 0.7.4: a block comment on the same line
between a function's parameters and its `->`, `async`, `throws` or `where`
(`func f() /* c */ throws { … }`) is a syntax error. A comment before the `{`,
a line comment, an initializer and a protocol's function are read. It is in the
generated tables, not the scanner, and is not patched here: in the
repositories compared for this update, one file has it
(swift-corelibs-xctest's `Tests/Functional/Asynchronous/Use/main.swift`), and
loses 25 calls by it.

## Rebuild

```
curl -sL https://crates.io/api/v1/crates/tree-sitter-swift/0.7.6/download -o ts-swift-0.7.6.crate
tar xzf ts-swift-0.7.6.crate && cd tree-sitter-swift-0.7.6
git apply /path/to/codegraph/docs/grammars/tree-sitter-swift.patch
# The crate tarball has no tree-sitter.json (metadata only, no effect on the
# tables; the build takes the grammar's name from src/grammar.json): write one
# naming the grammar `swift`, version 0.7.6. Then src/parser.c:
npx --package tree-sitter-cli@0.27.3 tree-sitter generate --abi 15 src/grammar.json
cp src/parser.c src/scanner.c /path/to/codegraph/codegraph-kernel/grammars/swift/
cp src/tree_sitter/*.h /path/to/codegraph/codegraph-kernel/grammars/swift/tree_sitter/
# With emsdk 4.0.4 active (emsdk_env), or with --docker (emscripten/emsdk:4.0.4):
npx --package tree-sitter-cli@0.25.10 tree-sitter build --wasm -o tree-sitter-swift.wasm .
cp tree-sitter-swift.wasm /path/to/codegraph/src/extraction/wasm/
```

(Two CLI versions on purpose: 0.27.3 writes upstream's tables, and 0.25.10 with
emsdk 4.0.4 is what every vendored wasm is linked with, for web-tree-sitter
0.25.10.)

Then rebuild the kernel (`npm run build:kernel`) and run
`__tests__/kernel-grammar-parity.test.ts` and `scripts/kernel-parity.mjs
--lang swift --max-deferral 0.3` on a Swift repo: the wasm and the kernel must
parse the same.

The wasm: tree-sitter-cli 0.25.10 with `--docker` (`emscripten/emsdk:4.0.4`), on
Linux (x86-64): sha256
`464cf18ad7106407555337d63c2ac28402ac8b19a9127c682a55bfca4eac868f`, 7,907,944
bytes. The wasm it replaces was built on macOS (Apple silicon), and the same
Linux toolchain gives that one byte for byte from its sources (sha256
`e57c47cbfe511e55eded76b137e21437631d5aafccbe2d351a6080a1d3747dbc`, 4,149,386
bytes), so the host has not mattered; a macOS build of the new one was not made.

## Re-verify

- The steps above, run from the tarball, give the vendored `parser.c`,
  `scanner.c`, headers and wasm byte for byte.
- `__tests__/swift-operand-calls.test.ts`: calls beside an operator and code
  around `()` as a value, with the kernel and without it. When 0.7.6 went in,
  13 of the 37 tests it had then failed with 0.7.4; tests added since were not
  run against 0.7.4.
- `__tests__/kernel-grammar-parity.test.ts`: the kernel's and the wasm's ABI,
  node-kind and field tables are equal.
- `__tests__/swift-crlf-multiline-regex.test.ts` and
  `__tests__/swift-crlf-string-continuation.test.ts`: LF against CRLF, with the
  kernel and without it, and no error in any of their trees.
- `__tests__/swift-directive-nul.test.ts` and
  `__tests__/swift-raw-string-many-hashes.test.ts`: the two faults upstream has
  fixed since 0.7.4.
- Over the `.swift` files of six projects (2,457; Alamofire, RxSwift, swift-nio,
  vapor, swift-argument-parser, swift-composable-architecture): no
  file has an error with 0.7.6 that had none with 0.7.4, 190 lose theirs, and the
  kernel and the reference extract the same from every file.

## When the patch can shrink

When upstream's two rules take a carriage return. A release that regenerates
`parser.c` is a grammar bump with its own gates: find the CLI version that
writes the tarball's `parser.c` from its own `grammar.json` first.
