/**
 * What a Haskell name means: the definitions around it, its module's own, and
 * what imports bring, by GHC's rules. Every expectation here is what GHC 9.6
 * resolves the same files to.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['haskell']);
});

describe('Haskell names', () => {
  let dir: string;
  let cg: CodeGraph | undefined;

  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(files: Record<string, string>): void {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
  }

  async function index(files: Record<string, string>): Promise<void> {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-haskell-scope-'));
    write(files);
    cg = await CodeGraph.init(dir, { index: true });
  }

  /** `kind target` of every call and construction written in the definitions named `name`. */
  function uses(name: string, graph = cg!): string[] {
    return graph.getNodesByName(name).filter((n) => n.kind === 'function' || n.kind === 'method')
      .flatMap((n) => graph.getOutgoingEdges(n.id))
      .filter((e) => e.kind === 'calls' || e.kind === 'instantiates')
      .map((e) => `${e.kind} ${graph.getNode(e.target)!.qualifiedName}`).sort();
  }

  const value = (module: string, header = `module ${module} where`): string =>
    `${header}\n\nhelper :: Int -> Int\nhelper n = n\n\napi :: Int -> Int\napi n = helper n\n`;

  it('reaches only what a module exports', async () => {
    await index({
      'P.hs': value('P', 'module P (api) where'),
      'Q.hs': 'module Q where\n\nhelper :: Int -> Int\nhelper n = n\n',
      'Z.hs': 'module Z where\nimport P\nimport Q\n\nz :: Int\nz = helper (api 1)\n',
    });
    expect(uses('z')).toEqual(['calls P::api', 'calls Q::helper']);
  });

  it('links nothing to a name its module keeps to itself', async () => {
    await index({
      'P.hs': value('P', 'module P\n  ( api -- helper\n  {- helper -}\n  ) where'),
      'Z.hs': 'module Z where\nimport P\nimport Outside\n\nz :: Int\nz = helper (api 1)\n',
    });
    expect(uses('z')).toEqual(['calls P::api']);
  });

  it('brings what an import lists, and not what it hides', async () => {
    await index({
      'P.hs': value('P'),
      'Q.hs': value('Q'),
      'A.hs': 'module A where\nimport P (api)\nimport Q hiding (api)\n\na :: Int\na = helper (api 1)\n',
      'B.hs': 'module B where\nimport P (api)\nimport Outside\n\nb :: Int\nb = helper (api 1)\n',
      'C.hs': 'module C where\nimport P hiding (helper)\nimport Outside\n\nc :: Int\nc = helper (api 1)\n',
      'D.hs': 'module D where\nimport qualified P\nimport qualified Q as R (helper)\nimport Outside\n\nd :: Int\nd = api (P.api (R.helper (R.api 1)))\n',
    });
    expect(uses('a')).toEqual(['calls P::api', 'calls Q::helper']);
    expect(uses('b')).toEqual(['calls P::api']);
    expect(uses('c')).toEqual(['calls P::api']);
    expect(uses('d')).toEqual(['calls P::api', 'calls Q::helper']);
  });

  it('follows a name a module passes on, and only to the module it came from', async () => {
    await index({
      'Base.hs': 'module Base where\n\nopen :: Int -> Int\nopen n = n\n\nshut :: Int -> Int\nshut n = n\n\ndata Door = Door { width :: Int } | Gate\n',
      'Decoy.hs': 'module Decoy where\n\nopen :: Int -> Int\nopen n = n\n\nshut :: Int -> Int\nshut n = n\n',
      'ByName.hs': 'module ByName (open, Door (..)) where\nimport Base\n',
      'Whole.hs': 'module Whole (module B, own) where\nimport Base as B hiding (shut)\n\nown :: Int -> Int\nown n = n\n',
      'M.hs': 'module M where\nimport ByName\n\nm :: Int\nm = open (width Gate)\n',
      'N.hs': 'module N where\nimport Whole\n\nn :: Int\nn = own (open (shut 1))\n',
    });
    expect(uses('m')).toEqual(['calls Base::Door::width', 'calls Base::open']);
    expect(uses('n')).toEqual(['calls Base::open', 'calls Whole::own']);
  });

  it('keeps a type apart from its constructors', async () => {
    await index({
      'T.hs': 'module T (Shape, Size (Small), mk) where\n\ndata Shape = Circle Int | Square Int\n\ndata Size = Small Int | Large Int\n\ntype Tag = Int\n\ndata Other = Tag Int\n\nmk :: Int -> Shape\nmk n = Circle n\n\ntag :: Int -> Other\ntag n = Tag n\n',
      'U.hs': 'module U where\nimport T\nimport Outside\n\nu n = f (Circle n) (Small n) (Large n)\n',
    });
    expect(uses('mk')).toEqual(['instantiates T::Shape::Circle']);
    // The constructor `Tag`, not the type synonym of its name.
    expect(uses('tag')).toEqual(['instantiates T::Other::Tag']);
    expect(uses('u')).toEqual(['instantiates T::Size::Small']);
  });

  it('calls nothing through a name bound where it is written', async () => {
    const decoys = 'handler :: Int -> Int\nhandler n = n\n';
    const bodies: Record<string, string> = {
      parameter: 'parameter handler x = handler x',
      infixParameter: 'handler `infixParameter` x = handler x',
      nestedParameter: 'nestedParameter (Just (handler, _)) x = handler x',
      asParameter: 'asParameter handler@(Just _) x = handler x',
      strict: 'strict !handler x = handler x',
      punned: 'punned Conf { handler } x = handler x',
      field: 'field Conf { run = handler } x = handler x',
      view: 'view (lookup 1 -> Just handler) x = handler x',
      typed: 'typed (handler :: Int -> Int) x = handler x',
      lambda: 'lambda = \\handler x -> handler x',
      caseOf: 'caseOf m x = case m of\n  Just handler -> handler x\n  Nothing -> x',
      lambdaCase: 'lambdaCase = \\case\n  Just handler -> handler 1\n  Nothing -> 1',
      doBind: 'doBind get = do\n  handler <- get\n  handler 1',
      patternGuard: 'patternGuard m x\n  | Just handler <- m = handler x\n  | True = x',
      comprehension: 'comprehension fs x = [ handler x | handler <- fs ]',
      tuple: 'tuple p x = let (handler, _) = p in handler x',
      whereSees: 'whereSees handler x = go x\n  where go y = handler y',
      whole: 'whole handler = handler',
      operand: 'operand handler x = id . handler $ x',
    };
    await index({
      'H.hs': `{-# LANGUAGE LambdaCase, NamedFieldPuns, ViewPatterns, BangPatterns, ScopedTypeVariables #-}\nmodule H where\n\n${decoys}\n${Object.values(bodies).join('\n\n')}\n`,
    });
    for (const name of [...Object.keys(bodies), 'go']) expect([name, uses(name).filter((u) => u.endsWith('H::handler'))]).toEqual([name, []]);
  });

  it('calls the top-level definition where nothing binds its name', async () => {
    await index({
      'H.hs': 'module H where\n\nhandler :: Int -> Int\nhandler n = n\n\n' +
        'before get = do\n  x <- handler 1\n  handler <- get x\n  return handler\n\n' +
        'beside m x = case m of\n  Just handler -> x\n  Nothing -> handler x\n\n' +
        'guards m x\n  | Just handler <- m = x\n  | True = handler x\n\n' +
        'view (handler -> y) = y\n',
    });
    for (const name of ['before', 'beside', 'guards', 'view']) expect([name, uses(name)]).toEqual([name, ['calls H::handler']]);
  });

  it('calls the nearest definition around it, and never one inside another', async () => {
    await index({
      'G.hs': 'module G where\nimport Outside\n\n' +
        'first n = go n\n  where go 0 = 0\n        go m = go (m - 1)\n\n' +
        'second n = go n\n  where\n    go m = inner m\n      where inner = go . step\n    step m = m\n\n' +
        'third n = go (step n)\n\n' +
        'fourth n = let go m = m in do\n  let go m = m + 1\n  go n\n',
    });
    expect(uses('first')).toEqual(['calls G::first::go']);
    expect(uses('second')).toEqual(['calls G::second::go']);
    expect(uses('inner')).toEqual(['calls G::second::go', 'calls G::second::step']);
    // `go` and `step` are the library's here: no other definition's helper is in scope.
    expect(uses('third')).toEqual([]);
    const line = (name: string) => cg!.getOutgoingEdges(cg!.getNodesByName(name)[0]!.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!.startLine);
    expect(line('fourth')).toEqual([17]);
  });

  it('constructs nothing in a pattern', async () => {
    await index({
      'C.hs': 'module C where\n\ndata T = A Int | B T T\n\n' +
        'size t = case t of\n  A n -> n\n  l `B` r -> n\n\n' +
        'bind get = do\n  A n <- get\n  return n\n\nmake n = B (A n) (A n)\n',
    });
    expect(uses('size')).toEqual([]);
    expect(uses('bind')).toEqual([]);
    expect(uses('make')).toEqual(['instantiates C::T::A', 'instantiates C::T::A', 'instantiates C::T::B']);
  });

  it('keeps each program\'s Main to itself', async () => {
    const main = (body: string) => `module Main where\n\nimport Outside\n\nmain :: IO ()\nmain = run 1\n${body}`;
    await index({ 'app/Main.hs': main(''), 'test/Main.hs': main('\nrun :: Int -> IO ()\nrun n = print n\n') });
    const target = cg!.getNodesByName('run')[0]!;
    expect(cg!.getIncomingEdges(target.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.source)!.filePath)).toEqual(['test/Main.hs']);
  });

  it('takes a module of several packages from the nearest, and from none when two are as near', async () => {
    await index({
      'one/src/Util.hs': value('Util'), 'two/src/Util.hs': value('Util'),
      'one/src/A.hs': 'module A where\nimport Util\n\na = api 1\n',
      'three/B.hs': 'module B where\nimport Util\n\nb = api 1\n',
    });
    const target = (name: string) => cg!.getOutgoingEdges(cg!.getNodesByName(name)[0]!.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!.filePath);
    expect(target('a')).toEqual(['one/src/Util.hs']);
    expect(target('b')).toEqual([]);
  });

  // The grammar skips what follows `#else`: one branch of an `#if` is read.
  it('reads the clauses of a definition an #if splits as one definition', () => {
    const { nodes } = extractFromSource('I.hs', 'module I where\n\ngo :: T -> Int\ngo A = 1\n#if X\ngo B = 2\n#else\ngo B = 3\n#endif\n');
    expect(nodes.filter((n) => n.name === 'go').map((n) => [n.startLine, n.endLine])).toEqual([[4, 6]]);
  });

  it('resolves again what an edit to another module\'s exports or imports moves', async () => {
    const files = {
      'P.hs': value('P', 'module P (api, helper) where'),
      'Q.hs': 'module Q (module P) where\nimport P\n',
      'Z.hs': 'module Z where\nimport Q\n\nz :: Int\nz = helper (api 1)\n\nlocal n = go n\n  where go m = m\n',
    };
    await index(files);
    const edits: [Record<string, string>, string[]][] = [
      [{ 'P.hs': value('P', 'module P (api) where') }, ['calls P::api']],
      [{ 'Q.hs': 'module Q (module P) where\nimport P hiding (api)\n' }, []],
      [{ 'Q.hs': files['Q.hs'], 'P.hs': value('P') }, ['calls P::api', 'calls P::helper']],
      [{ 'P.hs': value('P').replace(/helper/g, 'renamed') }, ['calls P::api']],
    ];
    for (const [edit, expected] of edits) {
      write(edit);
      await cg!.sync();
      expect(uses('z')).toEqual(expected);
      expect(uses('local')).toEqual(['calls Z::local::go']);
    }
  });

  const z = (body: string, imports = 'import P', language = '') => `${language ? `{-# LANGUAGE ${language} #-}\n` : ''}module Z where\n${imports}\n\n${body}\n`;

  it('reads every statement of a recursive block, whose names see each other', async () => {
    await index({
      'P.hs': value('P'),
      'Z.hs': z([
        'viaRec, viaMdo, after :: IO Int', 'viaRec = do', '  rec let go n = helper n', '      x <- pure (api (go y))', '      y <- pure (api x)', '  pure (helper x)', '',
        'viaMdo = mdo', '  a <- pure (api (step b))', '  b <- pure (helper a)', '  let step n = helper n', '  pure (api b)', '',
        'after = do', '  rec { api <- pure (\\_ -> helper 1) }', '  pure (api 2)',
      ].join('\n'), 'import P', 'RecursiveDo'),
    });
    expect(uses('viaRec')).toEqual(['calls P::api', 'calls P::api', 'calls P::helper', 'calls Z::viaRec::go']);
    expect(uses('viaMdo')).toEqual(['calls P::api', 'calls P::api', 'calls P::helper', 'calls Z::viaMdo::step']);
    expect(uses('after')).toEqual(['calls P::helper']);
  });

  it('calls the last definition of a name a block gives twice', async () => {
    await index({
      'P.hs': value('P'),
      'Z.hs': z('z = do\n  let go n = Just (helper n)\n  x <- go 1\n  let go n = Just (api n)\n  go x\n\nparam go = go 1\n  where go n = api n\n'),
    });
    const lines = cg!.getNodesByName('z').flatMap((n) => cg!.getOutgoingEdges(n.id)).filter((e) => e.kind === 'calls').map((e) => [e.line, cg!.getNode(e.target)!.startLine]).sort();
    expect(lines).toEqual([[6, 5], [8, 7]]);
    expect(uses('param')).toEqual(['calls Z::param::go']);
  });

  it('binds an operator as it does a name', async () => {
    await index({
      'P.hs': 'module P where\n\n(<+>) :: Int -> Int -> Int\na <+> b = a\n',
      'Z.hs': z([
        'arg (<+>) x = x <+> x', 'lam = \\(<+>) -> 1 <+> 2', 'pair (f, (<+>)) = 1 <+> 2', 'free x = x <+> x',
        'nested z = (z `on1` z) z', '  where (f `on1` g) y = f <+> y',
      ].join('\n')),
    });
    for (const bound of ['arg', 'lam', 'pair']) expect(uses(bound)).toEqual([]);
    expect(uses('free')).toEqual(['calls P::<+>']);
    expect(uses('nested')).toEqual(['calls Z::nested::on1']);
    expect(uses('on1')).toEqual(['calls P::<+>']);
  });

  it('calls nothing by a field a wildcard pattern binds', async () => {
    await index({
      'P.hs': 'module P where\n\ndata Conf = Conf { port :: Int -> Int, host :: Int }\n\nsize :: Int -> Int\nsize n = n\n\napi :: Int -> Int\napi n = n\n',
      'Z.hs': z([
        'open Conf{..} = api (port 1) + size 1', '',
        'inner c = let { port n = n; api n = n } in case c of { Conf{..} -> port 1 + api 1 }', '',
        'nearer Conf{..} = let port n = n in port 1', '',
        'closed c = f c + port c 1 where f Conf{..} = port 1',
      ].join('\n'), 'import P', 'RecordWildCards'),
    });
    expect(uses('open')).toEqual(['calls P::api', 'calls P::size']);
    expect(uses('inner')).toEqual(['calls Z::inner::api']);
    expect(uses('nearer')).toEqual(['calls Z::nearer::port']);
    expect(uses('closed')).toEqual(['calls P::Conf::port', 'calls Z::closed::f']);
    expect(uses('f')).toEqual([]);
  });

  it('keeps the side by side lists of a comprehension, and quoted definitions, apart', async () => {
    await index({
      'P.hs': value('P'),
      'Z.hs': z('par xs = [ helper x | helper <- xs | x <- [api 1, helper 2] ]\n\nquoted = [d| helper :: Int -> Int; helper n = n; other :: Int; other = helper 1 |] :: Q [Dec]\n\nz = helper 1',
        'import P\nimport Language.Haskell.TH', 'ParallelListComp, TemplateHaskell'),
    });
    expect(uses('par')).toEqual(['calls P::api', 'calls P::helper']);
    expect(uses('z')).toEqual(['calls P::helper']);
    expect(uses('quoted').filter((u) => u.includes('P::'))).toEqual([]);
  });

  it('keeps to itself the helper of a definition without a name', async () => {
    await index({
      'P.hs': 'module P where\n\n(a, b) = (go 1, go 2)\n  where go n = n\n',
      'Z.hs': z('z = go 1\n'),
    });
    expect(uses('z')).toEqual([]);
    const go = cg!.getNodesByName('go')[0]!;
    expect(cg!.getIncomingEdges(go.id).filter((e) => e.kind === 'calls').map((e) => e.line)).toEqual([3, 3]);
  });

  it('reads an export list as GHC does', async () => {
    const header = (exports: string, before = '') => `module P ${before}(${exports}) where`;
    const shapes = 'infixr 5 :+:\ndata a :+: b = a :+: b | None\n\n(...) :: Int -> Int -> Int\na ... b = a\n\n';
    await index({
      'P.hs': `${value('P', header('(...), (:+:)(..), api', '{-# DEPRECATED "use Q (or R)" #-} '))}${shapes}`,
      'Z.hs': z('ops = 1 ... 2\n\ncon = api 1 :+: 2\n\nz = helper 1\n'),
      'Y.hs': 'module Y where\nimport P ((...), api)\n\ny = api (1 ... 2)\n',
      'X.hs': 'module X where\nimport P hiding ((:+:)(..))\n\nx = api 1 :+: 2\n',
    });
    expect(uses('ops')).toEqual(['calls P::...']);
    expect(uses('con')).toEqual(['calls P::api', 'instantiates P:::+:']);
    expect(uses('z')).toEqual([]);
    expect(uses('y')).toEqual(['calls P::...', 'calls P::api']);
    expect(uses('x')).toEqual(['calls P::api']);
    // The list is the resolver's, and no answer prints it.
    const module = cg!.getNodesByName('P').find((n) => n.kind === 'namespace')!;
    expect(module.signature).toBeUndefined();
  });

  it('passes on by a qualifier what that import brings, not what the module defines', async () => {
    await index({
      'A.hs': 'module A where\n\ndata T = MkT Int\n\nfoo :: Int -> Int\nfoo n = n\n',
      'P.hs': 'module P (A.foo, A.T(..)) where\nimport qualified A\n\ndata T = Own Int\n\nfoo :: Int -> Int\nfoo n = n\n',
      'Z.hs': z('z = foo 1\n\nt = MkT 1\n\nown = Own 1\n'),
    });
    expect(uses('z')).toEqual(['calls A::foo']);
    expect(uses('t')).toEqual(['instantiates A::T::MkT']);
    expect(uses('own')).toEqual([]);
  });

  it('passes on by `module X` what is in scope both bare and as X, by whichever imports', async () => {
    await index({
      'P.hs': value('P'),
      'M.hs': 'module M (module X) where\nimport qualified P as X\nimport P (api)\n',
      'Z.hs': z('z = api 1\n\nw = helper 1\n', 'import M'),
    });
    expect(uses('z')).toEqual(['calls P::api']);
    expect(uses('w')).toEqual([]);
  });

  it('calls the function of a name that types of its module give a field', async () => {
    await index({
      'P.hs': '{-# LANGUAGE DuplicateRecordFields, NoFieldSelectors #-}\nmodule P where\n\ndata A = A { size :: Int }\ndata B = B { size :: Int }\ndata C = C1 { width :: Int } | C2 { width :: Int }\n\nsize :: Int -> Int\nsize n = n\n\np = size 1\n',
      'Q.hs': 'module Q where\n\ndata C = C1 { width :: Int } | C2 { width :: Int }\n\nq c = width c\n',
    });
    expect(uses('p')).toEqual(['calls P::size']);
    expect(uses('q')).toEqual(['calls Q::C::width']);
  });

  it('calls the methods of a class without parameters', async () => {
    await index({
      'P.hs': '{-# LANGUAGE NullaryTypeClasses #-}\nmodule P where\n\nclass Logger where\n  logIt :: Int -> Int\n\ninstance Logger where\n  logIt n = n\n',
      'Z.hs': z('z = logIt 1\n'),
    });
    const [edge] = cg!.getOutgoingEdges(cg!.getNodesByName('z')[0]!.id).filter((e) => e.kind === 'calls');
    expect(cg!.getNode(edge!.target)!.startLine).toBe(5);
  });

  it('answers the same for modules that pass on each other\'s names, whichever is asked first', async () => {
    const files = {
      'P.hs': 'module P (module P, module Q) where\nimport {-# SOURCE #-} Q\n\nfromP :: Int -> Int\nfromP n = n\n',
      'Q.hs': 'module Q (module Q, module P) where\nimport P\n\nfromQ :: Int -> Int\nfromQ n = n\n',
      'A.hs': 'module A where\nimport P\n\na = fromQ (fromP 1)\n',
      'B.hs': 'module B where\nimport Q\n\nb = fromP (fromQ 1)\n',
    };
    await index(files);
    for (const touched of [null, 'A.hs', 'B.hs', 'P.hs'] as const) {
      if (touched) {
        write({ [touched]: `${files[touched]}-- edited\n` });
        await cg!.sync();
      }
      for (const name of ['a', 'b']) expect(uses(name)).toEqual(['calls P::fromP', 'calls Q::fromQ']);
    }
  });

  it('resolves again on the next sync what an interrupted one left', async () => {
    await index({ 'P.hs': value('P'), 'Z.hs': 'module Z where\nimport P\n\nz :: Int\nz = helper (api 1)\n' });
    write({ 'P.hs': value('P', 'module P (api) where') });
    const { orchestrator } = cg as unknown as { orchestrator: { resurrectResolutionEdgesForLanguage: (language: string) => number } };
    const reopen = orchestrator.resurrectResolutionEdgesForLanguage;
    orchestrator.resurrectResolutionEdgesForLanguage = () => {
      throw new Error('interrupted');
    };
    await cg!.sync().catch(() => undefined);
    orchestrator.resurrectResolutionEdgesForLanguage = reopen;
    await cg!.sync();
    expect(uses('z')).toEqual(['calls P::api']);
  });

  it('reads all of a file whose code nests a thousand lambdas deep', () => {
    const depth = 1500;
    const source = `module D where\n\ndeep = ${Array.from({ length: depth }, (_, i) => `f${i} x >>= \\x -> `).join('')}g x\n\nlast1 = h 1\n`;
    const calls = extractFromSource('D.hs', source).unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName);
    expect(calls.filter((c) => /^f\d+$/.test(c))).toHaveLength(depth);
    expect(calls).toContain('h');
  });

  it('reads a long chain in time that grows with its length', () => {
    const chain = (n: number) => `module L where\n\nstep :: Int -> Int\nstep n = n\n\nall = ${Array.from({ length: n }, (_, i) => `f${i} x`).join('\n  <> ')}\n`;
    const read = (n: number) => {
      const source = chain(n);
      const start = performance.now();
      const { nodes, unresolvedReferences } = extractFromSource('L.hs', source);
      const took = performance.now() - start;
      expect(nodes.filter((x) => x.kind === 'function').map((x) => x.name)).toEqual(['step', 'all']);
      expect(unresolvedReferences.filter((r) => r.referenceKind === 'calls' && r.referenceName.startsWith('f'))).toHaveLength(n);
      return took;
    };
    read(100);
    expect(read(4000)).toBeLessThan(3000);
  }, 60_000);
});
