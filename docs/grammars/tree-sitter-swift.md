# tree-sitter-swift — provenance & the patch

The kernel's vendored C (`codegraph-kernel/grammars/swift/`) is the `src/` of
the [alex-pinkus/tree-sitter-swift](https://github.com/alex-pinkus/tree-sitter-swift)
(MIT) **0.7.6 crates.io tarball** (2026-12-27; the crate file's sha256 is
`5b1189cdad97549bf91142e96acc8f2fcebdb88a7ce6f3fd791031534028b0c1`), with the
patch in `tree-sitter-swift.patch` applied, all of it CodeGraph's own. It
changes three rules of `src/grammar.json` and registers one existing token as
external, and it changes `src/scanner.c` in two places: raw strings nested in
an interpolation, and regex literals with two or more hashes. `src/parser.c`
is generated from the patched `src/grammar.json`.
`src/extraction/wasm/tree-sitter-swift.wasm` is built from the same files (see
`docs/design/swift-kernel-port-checklist.md` §Grammar prep for why the tarball
and not the tag).

| file | upstream sha256 | patched sha256 |
|---|---|---|
| `src/parser.c` | `2e29835536a1a466960a18296ae6051910b9aa2e4aec273971df4a3b39c6fd5e` | `c2e9674a066dbc3e61421aa9b2f10895cc24635c9a12da1fe3695d7bb1b3356c` |
| `src/grammar.json` (not vendored) | `f46a593a915a426503502a658b0e48acda083fdec45a0819477990fc81690d0e` | `7118d47d033d4994958e744b8e7d319df4773b5197b3e6f3adfa06d723e3b5f4` |
| `src/scanner.c` | `4171bfc4d3054f095d57fc122692b2ffd2ece326422e5148572f735acfb3a810` | `f739f9a5af94d0186a7d44c089264730ff49ddb8c852b1c7bc5171308265ec7c` |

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

The patch makes three changes to the grammar rules and two to `src/scanner.c`.
The two CRLF rules came with the update to 0.7.6. The other three were made on
0.7.4 (#3994, #4005, #4006) and are carried over, because 0.7.6 has the rules
and the scanner code they change as 0.7.4 had them: with the tarball's own
files and the two CRLF rules, 226 of the 378 tests of
`swift-adjacent-regex.test.ts`, `swift-regex-leading-slash.test.ts` and
`swift-raw-string-many-hashes.test.ts` fail, and all pass with the patch.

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

**Single-line regex literals with one hash.** The lexer
could read `#/v/#; let visible = #/abc/#` as one literal. Both closing
delimiters matched, so the longer token won and the second field disappeared
from an error-free tree. A later `/#` inside a string or comment could
also extend the token. When a pattern starts with a slash, as in `#// a/#`,
the opening `//` after the hash also starts a possible line comment. That
comment used to win if anything followed the literal, even a carriage return.

The body in `_extended_regex_literal` now consumes ordinary characters,
a backslash paired with the next character, or a run of slashes followed
by an ordinary character other than `#` or by an escaped character. This
leaves the first unescaped `/#` for the closing delimiter. In `#/a//#`,
the last slash closes the literal and the preceding slash belongs to
the pattern. In `#/a\/#; let ghost = 18/#`, the first slash before a hash
is escaped, so the apparent declaration stays inside the pattern. A pair
of backslashes leaves the next slash free to close the literal. A separate
alternative keeps all-slash patterns such as `#///#` nonempty. The rule is
the one made for 0.7.4, character for character: 0.7.6 changed
`_oneline_regex_literal` (a bare `/a/`), not this rule.

**Single-line regex literals with multiple hashes.**
In `##//x/#; let ghost = 0/##`, the first `/#` is pattern text. Recovering
at the second opening hash allowed that shorter delimiter to close the
regex and exposed a spurious property. The scanner already counts opening
hashes for raw strings. When two or more precede a slash, it reads up to
the first unescaped slash followed by that many hashes, consuming each
backslash with the next character. It stops at a line break or the end
of the input if no delimiter matches. No count survives the token.

The scanner returns the existing `_oneline_regex_literal` token, now also
listed in `externals`, after the two tokens 0.7.6 added there. All 18
external scanner states that allow it also allow the raw string start. The
generated lexer handles bare regexes and literals with a single hash.

**A raw string inside the interpolation of another raw string.** 0.7.6's
scanner keeps one count of `#`, the open raw string's, and while it holds one
it starts no other raw string: `#"a \#(#"b \#(1) c"#) d"#` lost its end and
the declarations after it. The scanner now keeps a stack. It pushes an entry
when a new string first suspends for interpolation. The parser's continuation
state tells the scanner when to resume the innermost suspended string. The
scanner removes the entry when that string closes. A string without
interpolation uses no stack entry.

0.7.6 saves one thing more than 0.7.4 did for an open raw string: whether it
is delimited by `"""`, since only such a string may hold a line break. So an
entry is the count in four bytes and that flag in one, five bytes where the
change made for 0.7.4 saved four, and an empty stack is saved as the five zero
bytes the tarball's scanner writes. At the 1,024-byte serialization limit (204
entries) the scanner declines to open another interpolation until an existing
one closes. The limits 0.7.6 puts on a search during error recovery apply to a
string that is being resumed, as they did.

**`src/parser.c`** is what `tree-sitter generate --abi 15 src/grammar.json`
writes with **tree-sitter-cli 0.27.3** from the patched `src/grammar.json`. That
version is the one that writes the tarball's own `src/parser.c`,
`src/node-types.json` and `src/tree_sitter/*.h` byte for byte from the tarball's
own `src/grammar.json`. An older CLI does not: 0.25.10, which generated 0.7.4's,
and 0.26.9 settle a conflict on `...` the other way in twenty table entries, so
their parser is not upstream's; 0.26.13 differs in a pragma and in `array.h`.
Against the tarball's file the lexer differs, which has two states more (one
for the carriage return that can open a multiline regex, one for an escape in
a single-hash regex), so that many states are numbered higher; the eleven
parse actions for the multiline regex literal's opening token are marked not
reusable; and the external scanner tables list `_oneline_regex_literal` as the
37th external token, valid in 18 of the 221 external scanner states. The mark
has no effect here: the runtime looks at it only in a parse state whose
external lexer state is 0, and none of the 17 states that take this token is
one. No parse state and no action itself differs: the parse tables are the
tarball's, and so are `node-types.json` and the headers.

## What the patch no longer carries

Checked in 0.7.6's `src/scanner.c`:

- **The out-of-memory report** (upstream's #663). The scanner no longer includes
  `stdio.h`: a failed `calloc` is `__builtin_trap()` in a wasm build and
  `abort()` elsewhere, so tree-sitter-cli builds the wasm without a change.
- **A compiler directive at the end of the input, or before a NUL character**
  (#638, commit `0c5444e4`). `find_possible_compiler_directive` drops a word
  that has matched in full, with the lines the patch carried. 0.7.6 also asks
  that the word end there (`#elsewhere` is a macro, not `#else`).
- **A raw string with 128 or more `#`** (#669, commit `40735af9`; the patch for
  0.7.4 carried it from #3994 on). `deserialize` reads the saved count through
  `uint8_t`, so a count whose low byte is 0x80 or more comes back right, and a
  raw string of 128 `#` reads as one of 127 does. The patch keeps those casts
  where it reads each entry of the stack.

So the change to `tree_sitter_swift_external_scanner_create` that the patch for
0.7.4 made is not needed and not made: tree-sitter-cli builds the wasm from
0.7.6's own allocation code.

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
`scanner.c` as vendored, the file the wasm is built from.
`kernel-swift-parity.test.ts` holds the shapes.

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
# src/scanner.c is the patched one; cg_swift_scanner.c in that folder is CodeGraph's and stays.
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
`564bee33076b8d4b9682ff4d33d07d999f74ba6b5ab1286583fcfa0f8434dbea`, 7,908,875
bytes. The wasm with the two CRLF rules alone was 7,907,944 bytes (sha256
`464cf18ad7106407555337d63c2ac28402ac8b19a9127c682a55bfca4eac868f`), and the
same toolchain gives it again byte for byte from the tarball and that patch.
The last 0.7.4 wasm built here on Linux was the macOS build (Apple silicon)
byte for byte (sha256
`e57c47cbfe511e55eded76b137e21437631d5aafccbe2d351a6080a1d3747dbc`, 4,149,386
bytes), so the host has not mattered; a macOS build of a 0.7.6 one was not made.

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
- `__tests__/swift-directive-nul.test.ts`: a NUL right after each of the four
  directives, a fault upstream has fixed since 0.7.4.
- `__tests__/swift-raw-string-many-hashes.test.ts`: single-token controls,
  interpolated strings, and multiline strings at and around 127/128 and
  255/256 hashes, with LF and CRLF (upstream's fix since 0.7.4: these pass
  with the tarball's scanner). The wasm tree is clean and extraction
  preserves later functions at their exact source positions. Nested cases
  cover equal, increasing, and decreasing counts, multiline strings, and
  three levels (the stack: all ten fail with the tarball's scanner). The
  native tree and extraction agree with the wasm results.
- `__tests__/swift-adjacent-regex.test.ts` checks exact regex ranges and
  declarations on a line with two fields, including a second regex, a string
  or a comment containing `/#`, and escaped delimiters. With the tarball's
  rule 14 of its 16 tests fail.
- `__tests__/swift-regex-leading-slash.test.ts` checks the literal's exact
  span, a clean tree and every declaration's line range with both readers.
  It covers LF and CRLF, a following declaration or line comment and slashes
  later in the pattern. With one to six backslashes before `/#`, the tests
  also check that a declaration inside the pattern stays out of the graph and
  one after the closing delimiter stays in it. Multi-hash cases check that
  shorter delimiters and escaped closing slashes stay inside the pattern.
  With the tarball's rule and scanner 202 of its 252 tests fail. (The inputs
  of these two files were compiled with Swift 6 when the rule was made for
  0.7.4; they were not compiled again for 0.7.6.)
- Over the `.swift` files of six projects (2,457; Alamofire, RxSwift, swift-nio,
  vapor, swift-argument-parser, swift-composable-architecture): no
  file has an error with 0.7.6 that had none with 0.7.4, 190 lose theirs, and the
  kernel and the reference extract the same from every file.

- The three changes carried over from 0.7.4 moved no tree of real code: over
  the 2,888 `.swift` paths of the same six projects (431 of them links to
  another of the files), the wasm's tree equals the tree of the wasm with the
  two CRLF rules alone on every file, node for node (kind, field, positions,
  the named, missing, error, has-error and extra flags), 48 of them with an
  error in both. Those files hold little of what the changes read: two regex
  literals with a `#`, both in one file of vapor, and 259 raw strings, three
  of them with an interpolation; none holds two such literals on a line, one
  with two hashes, or a raw string inside another's interpolation.
  `scripts/kernel-parity.mjs --lang swift` finds no difference
  between the kernel and the reference on the six projects as written (2,875
  files compared, 19 deferred), nor on Alamofire, swift-argument-parser and
  vapor with three damaged copies and two scrambled texts of each file (seed
  20261230; 2,752 texts compared, 752 deferred).
- One line that holds many `##/` with no closing delimiter is read slower than
  before, 20 KB in 8.1 s where the wasm with the CRLF rules alone took 4.9 s:
  during error recovery the scanner reads to the end of the line from each of
  them. Both grow with the square of the line's length.

## When the patch can shrink

At the next release, remove only what that release has, part by part, and
prove each with the test named for it above (run it on the tarball's own
files first: what still fails is still needed):

- the two CRLF rules, when upstream's two rules take a carriage return;
- the rule `_extended_regex_literal`, when upstream's ends at the first
  unescaped `/#` and reads a pattern that starts with a slash;
- the scanner's `eat_multi_hash_regex` and the token in `externals`, when
  upstream reads `##/…/##` on one line as one token;
- the stack of raw strings, when upstream reads a raw string inside the
  interpolation of another. If the release changes what the scanner saves for
  an open raw string again, as 0.7.6 did, the entry changes with it.

Nothing else is carried: the directive fix, the unsigned read and the
allocation change are upstream's since 0.7.6. A release that regenerates
`parser.c` is a grammar bump with its own gates: find the CLI version that
writes the tarball's `parser.c` from its own `grammar.json` first.
