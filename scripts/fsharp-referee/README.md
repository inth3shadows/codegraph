# F# links against the F# compiler

Indexes F# projects, asks `FSharp.Compiler.Service` what each name in them means, and compares.
The C# that F# calls is compiled first, by the Roslyn of the same SDK.
Needs Docker with `mcr.microsoft.com/dotnet/sdk:8.0` (last run with
`sha256:1b955f179b02df4f0eb5fadedaa898cbe44d620a64aab52eec72c8e91d1355b5`). The compiler runs with
no network, and nothing in the projects is executed.

```bash
npm run build

# Random programs, a new seed each time
node scripts/fsharp-referee/generate.mjs /tmp/fs/random 101 200
scripts/fsharp-referee/referee.sh /tmp/fs/random
node scripts/fsharp-referee/compare.mjs dist /tmp/fs/random /tmp/fs/random.tsv

# Real projects: clone some into /tmp/fs/repos, then
python3 -I scripts/fsharp-referee/prepare.py /tmp/fs/repos /tmp/fs/real
scripts/fsharp-referee/referee.sh /tmp/fs/real
node scripts/fsharp-referee/compare.mjs dist /tmp/fs/real /tmp/fs/real.tsv

# F# calling C#: random C# libraries, compiled, so that the F# compiler sees their methods
node scripts/fsharp-referee/generate-csharp.mjs /tmp/fs/csharp 101 160
scripts/fsharp-referee/referee.sh /tmp/fs/csharp into-csharp.fsx
node scripts/fsharp-referee/compare-csharp.mjs dist /tmp/fs/csharp /tmp/fs/csharp.tsv
```

To see what a change moved, compare with the build before it first, and pass its output as the last
argument of the second `compare.mjs`.

**What to look for:** `wrong` and `overload` in the `accepted` column should be 0 on random
programs, or a limit listed in `docs/grammars/tree-sitter-fsharp.md`. `right` must not drop. A
`rejected` line does not compile, so the compiler's answer there is a guess and proves nothing.
`missing` counts names F# resolves and the index leaves out: most need type inference, and an
interface's own members named by the code that implements them are among them.

A real project's packages are not there, so many of its lines are `rejected`.

`compare-csharp.mjs` matches a link to the exact line and column of the C# declaration, so two
overloads on one line are told apart. It names each library that doesn't compile: nothing in one of
those is checked, and there should be none. Two calls on one line of the F# are not told apart, so
write one call a line.

The random programs write few of the shapes listed as limits: 0 wrong on them does not mean there are
none.

**When it finds a wrong link,** cut the program down, add it to `__tests__/fsharp-members.test.ts`
or `fsharp-scope.test.ts` with the compiler's answer as the expectation, and check the seeds again.
If a wrong link has a shape `generate.mjs` never writes, add the shape there.
