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

Checked against GHC 9.6.7's own resolution (its `.hie` files) on parsec, pretty, HUnit, containers, Cabal-syntax and
hledger, and on random programs.

A file's extensions are read from the `LANGUAGE` and `OPTIONS_GHC -X` pragmas at its head, never from a commented-out one.
Two matter here: `NoFieldSelectors`, under which a field is not a function, and `Arrows`.

Arrow notation is not in the grammar, and a `proc` could cost it the rest of the file. In a file whose own pragma turns
`Arrows` on, `haskell.ts` hands it `proc x -> …` as a lambda at the same offsets, and `haskell-body.ts` links nothing
inside it. In every other file `proc` and `-<` are names like any other.

## Known limits of Haskell name resolution

- **`#if`:** the index evaluates no condition, and the grammar skips what follows `#else`. A definition or import in the
  first branch counts as there, so a call may link to it where the other branch is the one compiled. These were the 12
  wrong links in those five packages, and the 3 of hledger's 12,867.
- **One module name in several packages:** the file nearest the import is taken, and none when two are as near.
  A project file named like a library's module (its own `Data/Map.hs`, in another package) is taken for that module.
- **An extension only the package's settings turn on** (`default-extensions`) is not seen. Under such a `NoFieldSelectors`
  a field may be linked where GHC takes an import, and under such an `Arrows` a `proc` may upset the rest of its file.
- **A class or instance written in braces on one line, with a `[d| … |]` in it:** the grammar cannot read it, so a name
  the quote declares may be linked to one of the module's.
- **A thousand modules in a row, each passing on the one before:** indexing stops with a stack overflow.

Not linked, so missing and never wrong:

- a function handed over as a value (`map render xs`), a type named in a signature, and a record built with braces
  (`Pool { size = 1 }`);
- a function used in a `RULES` pragma or a quasi-quote, which the grammar does not read;
- anything inside a `proc`, and anything inside a `[d| … |]` that declares more than functions;
- a constructor of an associated data family exported as `T(..)`, when the index lacks the family's class, and one of an
  imported top-level family; nor one of a type whose module declares an instance of a family of the same name;
- the names a view pattern beside `..` leaves in doubt (`C{host = (port -> y), ..}`);
- a bare name under a `C{..}` whose record is a library's or a pattern synonym's, whose fields the index does not know;
  and one under more than 32 `C{..}` in scope at once;
- a field two types of one module share;
- a call inside one definition nested several thousand patterns deep: the rest of the file is read. The grammar itself
  gives up at some hundred brackets inside each other, and what follows in the file may go with it;
- a name Template Haskell declares, a pattern synonym, a foreign import, or a module in a literate (`.lhs`) file;
- a class method's instance: the call links to the class's method, and the interface pass links that to each instance's.
