# tree-sitter-haskell

The vendored grammar is `src/extraction/wasm/tree-sitter-haskell.wasm` (tree-sitter/tree-sitter-haskell 0.24.1, #3767).

## How a name is resolved

A call or a construction is looked up by Haskell's own scope rules, never by a project-wide name match:

- `src/extraction/languages/haskell-body.ts` reads a definition's code with the names in scope where each is written. A
  parameter, a `<-`, a `case` or a lambda binds a value, so a call through one links nothing. A `where`, `let` or `do`
  definition is recorded on the reference by where it starts.
- `src/resolution/haskell-scope.ts` answers the rest: the module's own top level, then what its imports bring, by import
  lists, `hiding`, `qualified`, aliases, export lists and what those pass on. The export list is the module symbol's
  signature, an import's list the import's.

Checked against GHC 9.6.7's own resolution (its `.hie` files) on parsec, pretty, HUnit, containers and Cabal-syntax, and on
random programs.

## Known limits of Haskell name resolution

- **`#if`:** the index evaluates no condition, and the grammar skips what follows `#else`. A definition or import in the
  first branch counts as there, so a call may link to it where the other branch is the one compiled. These were the 12
  wrong links in those five packages.
- **One module name in several packages:** the file nearest the import is taken, and none when two are as near.
  A project file named like a library's module (its own `Data/Map.hs`, in another package) is taken for that module.

Not linked, so missing and never wrong:

- a function handed over as a value (`map render xs`), a type named in a signature, and a record built with braces
  (`Pool { size = 1 }`);
- a function used in a `RULES` pragma, a quasi-quote, or `proc` notation, which the grammar does not read;
- a field two types of one module share;
- a call inside one definition nested several thousand patterns deep: the rest of the file is read;
- a name Template Haskell declares, a pattern synonym, a foreign import, or a module in a literate (`.lhs`) file;
- a class method's instance: the call links to the class's method, and the interface pass links that to each instance's.
