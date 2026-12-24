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
import { haskellExtensions } from '../src/extraction/languages/haskell-family';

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

  it('binds by a wildcard no field its pattern names itself', async () => {
    await index({
      'P.hs': 'module P where\n\ndata Conf = Conf { port :: Int -> Int, host :: Int -> Int }\n',
      'Z.hs': z([
        'named Conf{port = n, ..} = port (Conf (+ 1) (+ 2)) (host 1)', '',
        'qualified Conf{P.port = n, ..} = port (Conf (+ 1) (+ 2)) (host 1)', '',
        'pun Conf{port, ..} = port (host 1)',
      ].join('\n'), 'import P', 'RecordWildCards, NamedFieldPuns'),
    });
    expect(uses('named')).toEqual(['calls P::Conf::port', 'instantiates P::Conf']);
    expect(uses('qualified')).toEqual(['calls P::Conf::port', 'instantiates P::Conf']);
    expect(uses('pun')).toEqual([]);
  });

  it('calls nothing by a bare name under the wildcard of a record it does not know', async () => {
    await index({
      'P.hs': 'module P where\n\nappEndo :: Int -> Int\nappEndo n = n\n',
      'Z.hs': z([
        'open M.Endo{..} = appEndo 1 + P.appEndo 2', '',
        'nearer M.Endo{..} = let appEndo n = n in appEndo 1', '',
        'closed (M.Endo f) = appEndo 1',
      ].join('\n'), 'import P\nimport qualified Data.Monoid as M', 'RecordWildCards'),
    });
    expect(uses('open')).toEqual(['calls P::appEndo']);
    expect(uses('nearer')).toEqual(['calls Z::nearer::appEndo']);
    expect(uses('closed')).toEqual(['calls P::appEndo']);
  });

  it('runs a view pattern of a group of definitions outside the group', async () => {
    await index({
      'P.hs': value('P'),
      'Z.hs': z([
        'viaRec, viaMdo, viaLet, viaWhere :: IO Int',
        'viaRec = do { rec { (helper -> y) <- pure 3; let { helper n = n + 1 } }; pure y }', '',
        'viaMdo = mdo { (api -> y) <- pure 3; api <- pure (+ 1); pure y }', '',
        'viaLet = let { helper n = n + 1; (helper -> y) = 3 } in pure y', '',
        'viaWhere = pure y where { api n = n + 1; (api -> y) = 3 }', '',
        'within = let (f, (f -> y)) = (id, 3) in y',
      ].join('\n'), 'import P', 'ViewPatterns, RecursiveDo'),
    });
    expect(uses('viaRec')).toEqual(['calls P::helper']);
    expect(uses('viaMdo')).toEqual(['calls P::api']);
    expect(uses('viaLet')).toEqual(['calls P::helper']);
    expect(uses('viaWhere')).toEqual(['calls P::api']);
    expect(uses('within')).toEqual([]);
  });

  it('reads a quote of functions, and none that declares anything else', async () => {
    await index({
      'P.hs': `${value('P')}data T = B Int | MkF Int | Pat Int\n`,
      'Z.hs': z([
        'functions = [d| { api :: Int -> Int; api x = helper x; use = api 1 } |] :: Q [Dec]', '',
        'inst = [d| instance K Int where { data F Int = MkF Int; mk n = MkF (helper n) } |] :: Q [Dec]', '',
        'gadt = [d| { data G where { A, B :: Int -> G }; v = B 1 } |] :: Q [Dec]', '',
        'family = [d| { instance K Int where { newtype F Int = MkF { helper :: Int } }; v x = MkF (helper x) } |] :: Q [Dec]', '',
        'synonym = [d| { pattern Pat :: Int -> Maybe Int; pattern Pat x = Just x; v = Pat 1 } |] :: Q [Dec]', '',
        'foreigner = [d| { foreign import ccall "sin" helper :: Double -> Double; v = helper 1 } |] :: Q [Dec]', '',
        'after = helper 1',
      ].join('\n'), 'import P\nimport Language.Haskell.TH', 'TemplateHaskell, TypeFamilies, GADTs, PatternSynonyms'),
    });
    const used = (line: number) => cg!.getNodesInFile('Z.hs').flatMap((n) => cg!.getOutgoingEdges(n.id))
      .filter((e) => (e.kind === 'calls' || e.kind === 'instantiates') && e.line === line).map((e) => cg!.getNode(e.target)!.qualifiedName).sort();
    expect([6, 8, 10, 12, 14, 16, 18].map(used)).toEqual([['P::helper', 'Z::functions::api'], [], [], [], [], [], ['P::helper']]);
  });

  it('links nothing in a proc, and all of the code around one', async () => {
    await index({
      'P.hs': `${value('P')}untilA :: a -> a\nuntilA x = x\n`,
      'Z.hs': z([
        'first = proc (helper, y) -> returnA -< helper y', '',
        'later = api $ id $ proc (helper, y) -> returnA -< helper (api y)', '',
        'whole = api $ proc x@(helper, y) -> returnA -< helper y', '',
        'strict = api $proc !helper -> returnA -< helper 1', '',
        'tight =proc y -> returnA -< y', '',
        'composed = api.proc (helper, y) -> returnA -< helper y', '',
        'outside = proc helper -> do { let { api n = n }; z <- arr id . helper -< helper 1; api -<< api z }', '',
        'control = proc y -> do { let { untilA z = z }; (| untilA (returnA -< helper y) |) }', '',
        'closed = proc y -> (|untilA (returnA -< helper y)|)', '',
        'reversed = arr id >>>proc (helper, y) -> do { z <- helper y >- returnA; helper z >- returnA }', '',
        'dotted = id •proc (helper, y) -> returnA -< helper y', '',
        '-- | Not a proc -> of its own.',
        'procs = proc y -> returnA -< (y, "a proc -> b")', '',
        "after = proc' (api 1) where proc' n = helper n",
      ].join('\n'), 'import P\nimport Control.Arrow', 'Arrows, BangPatterns'),
    });
    for (const name of ['first', 'tight', 'outside', 'control', 'closed', 'reversed', 'dotted', 'procs']) {
      expect(cg!.getNodesByName(name), name).toHaveLength(1);
      expect(uses(name), name).toEqual([]);
    }
    expect(uses('later')).toEqual(['calls P::api']);
    expect(uses('whole')).toEqual(['calls P::api']);
    expect(uses('strict')).toEqual(['calls P::api']);
    expect(uses('composed')).toEqual(['calls P::api']);
    expect(cg!.getNodesByName('procs')[0]!.docstring).toBe('Not a proc -> of its own.');
    expect(uses('after')).toEqual(['calls P::api', "calls Z::after::proc'"]);
  });

  it('takes proc and -< for names where no pragma turns arrow notation on', async () => {
    const own = 'proc :: Int -> Int\nproc n = n\n\nuse = proc (helper 1)\n';
    await index({
      'P.hs': value('P'),
      'Nested.hs': `module Nested where\nimport P\n\n{- outer {- inner -} then f -< x -}\n${own}`,
      'Quasi.hs': `{-# LANGUAGE QuasiQuotes #-}\nmodule Quasi where\nimport P\n\nusage = [r| tool a -< b |]\n\n${own}`,
      'Off.hs': `{- {-# LANGUAGE Arrows #-} -}\n{-# LANGUAGE Arrows, NoArrows #-}\nmodule Off where\nimport P\n\ntext = "-<"\n\n${own}`,
      'Op.hs': 'module Op where\nimport P\n\ninfixl 1 -<\n(-<) :: (Int -> Int) -> Int -> Int\nf -< x = f x\n\nrender n = n\n\napplied = render -< 1\n\ny proc = proc (helper 1)\n',
    });
    for (const m of ['Nested', 'Quasi', 'Off']) {
      const use = cg!.getNodesInFile(`${m}.hs`).find((n) => n.name === 'use');
      expect(use && cg!.getOutgoingEdges(use.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!.qualifiedName).sort(), m).toEqual(['P::helper', `${m}::proc`].sort());
    }
    expect(uses('applied')).toEqual(['calls Op::-<']);
    expect(uses('y')).toEqual(['calls P::helper']);
  });

  it('reads text that never closes in time that grows with the file', async () => {
    const start = performance.now();
    await index({
      'P.hs': value('P'),
      'Z.hs': z(`p = proc y -> id -< y\n\ngaps = [r| "${'\\ '.repeat(42)} |]\n\nz = helper 1\n\ncomments = [r| ${'{-'.repeat(20_000)} |]`, 'import P', 'Arrows, QuasiQuotes'),
      'Y.hs': z(`p = proc y -> id -< y\n\ndashes = [r| proc ${'-'.repeat(40_000)}> |]\n\ny = helper 1`, 'import P', 'Arrows, QuasiQuotes'),
    });
    expect(performance.now() - start).toBeLessThan(10_000);
    expect(uses('z')).toEqual(['calls P::helper']);
  }, 60_000);

  it('takes no field for a function where a module has none', async () => {
    const pragma = '{-# LANGUAGE NoFieldSelectors, DuplicateRecordFields #-}\n';
    await index({
      'P.hs': 'module P where\n\nsize :: Int -> Int\nsize n = n\n',
      'N.hs': `${pragma}module N where\nimport P\n\ndata A = A { size :: Int, length :: Int }\n\nown n = size n\n\nprelude xs = length xs\n`,
      'Z.hs': z('z n = size n\n\nwild N.A{..} = size 1', 'import P\nimport N', 'RecordWildCards'),
      // As a package's default-extensions would have it, with nothing in the file to say so.
      'D.hs': 'module D where\nimport P\n\ndata B = B { size :: Int }\n\nd n = size n\n',
    });
    expect(uses('own')).toEqual(['calls P::size']);
    expect(uses('prelude')).toEqual([]);
    expect(uses('z')).toEqual(['calls P::size']);
    expect(uses('wild')).toEqual([]);
    expect(uses('d')).toEqual(['calls P::size']);
  });

  it('takes the pragmas of a file from its head, however they are written', async () => {
    const data = 'data T = T { id :: Int, filter :: Int }\n\n';
    await index({
      'Option.hs': `{-# OPTIONS_GHC -Wall -XNoFieldSelectors #-}\nmodule Option where\n\n${data}option x = id x\n`,
      'U.hs': 'module U where\nimport Option\n\nimporter x = id x\n',
      'main.hs': `#!/usr/bin/env runghc\n{-# LANGUAGE NoFieldSelectors #-}\n${data}o2 = filter even [1]\n\nmain = print (id 3)\n`,
      'Off.hs': `-- One day: {-# LANGUAGE NoFieldSelectors #-}\n{- {-# LANGUAGE NoFieldSelectors #-} -}\nmodule Off where\n\ndata R = R { width :: Int }\n\nown r = width r\n`,
    });
    expect(['option', 'importer', 'o2', 'main'].flatMap((n) => uses(n))).toEqual([]);
    expect(uses('own')).toEqual(['calls Off::R::width']);
  });

  it('takes nothing a comment in a pragma, or another option, holds', async () => {
    const own = (name: string): string => `module ${name.toUpperCase()} where\n\ndata T = T { filter :: Int }\n\n${name} x = filter even x\n`;
    await index({
      'A.hs': `{-# LANGUAGE NoFieldSelectors\n  -- , FieldSelectors\n  #-}\n${own('a')}`,
      'B.hs': `{-# LANGUAGE NoFieldSelectors {- was: {- , -} FieldSelectors -} #-}\n${own('b')}`,
      'C.hs': `{-# LANGUAGE CPP #-}\n#define FOO \\\n  1\n{-# LANGUAGE NoFieldSelectors #-}\n${own('c')}`,
      'D.hs': `{-# LANGUAGE NoFieldSelectors #-}\n{-# OPTIONS_GHC -optc-DX=-XFieldSelectors #-}\n${own('d')}`,
      'E.hs': '{-# LANGUAGE BangPatterns\n  -- , Arrows\n  #-}\nmodule E where\n\nproc :: Int -> Int\nproc n = n\n\ne = proc 1\n',
    });
    expect(['a', 'b', 'c', 'd'].flatMap((n) => uses(n))).toEqual([]);
    expect(uses('e')).toEqual(['calls E::proc']);
  });

  it('reads the pragmas below a head of any length', () => {
    const long = `${'--\n'.repeat(1_400_000)}{-# LANGUAGE NoFieldSelectors #-}\n`;
    expect(haskellExtensions(long).get('FieldSelectors')).toBe(false);
  });

  it('exports with a type no constructor of a data family that shares its name', async () => {
    const family = '{-# LANGUAGE TypeFamilies #-}\n';
    await index({
      'C.hs': `${family}module C where\n\nclass K a where\n  data State a\n`,
      'I.hs': `${family}module I where\nimport C\n\ninstance K Int where\n  data State Int = First Int | Halt { getLast :: Int }\n`,
      'A.hs': 'module A where\n\ndata State = Idle { idle :: Int }\n',
      'Q.hs': 'module Q (State(..)) where\nimport A (State(..))\nimport qualified I\n',
      'R.hs': 'module R where\n\ndata F = Halt { getIt :: Int }\n',
      'Z.hs': z('z = First (getLast 1)\n\ny = Halt (idle 1)\n', 'import Q\nimport R'),
      // The family itself, through a module that passes on what others declare.
      'B.hs': 'module B (module C, C.State(..)) where\nimport C\nimport I\n',
      'W.hs': z('w = getLast (Halt 1)\n', 'import B'),
    });
    expect(uses('z')).toEqual([]);
    expect(uses('y')).toEqual(['calls A::State::idle', 'instantiates R::F::Halt']);
    expect(uses('w')).toEqual(['calls I::K Int::State::getLast', 'instantiates I::K Int::State::Halt']);
  });

  it('imports with a type no constructor of a data family that shares its name', async () => {
    const family = '{-# LANGUAGE TypeFamilies #-}\n';
    const instance = (cls: string): string => `\ninstance ${cls} Int where\n  data State Int = First Int | Halt { getLast :: Int }\n`;
    const code = (name: string): string => `${name} = First (getLast 1)\n\n${name}2 = idle 1\n`;
    await index({
      'C.hs': `${family}module C where\n\nclass K a where\n  data State a\n`,
      'T.hs': `${family}module T where\n\ndata family State a\n`,
      'A.hs': 'module A where\n\ndata State = Idle { idle :: Int }\n',
      // Each exports A's type or its own as `State`, and the family's instance only as a part of the module.
      'I.hs': `${family}module I (A.State(..), module I) where\nimport C\nimport qualified A\n${instance('K')}`,
      'J.hs': `${family}module J (State(..), module J) where\nimport qualified C\n\ndata State = Idle { idle :: Int }\n${instance('C.K')}`,
      'L.hs': `${family}module L (A.State(..), module L) where\nimport T\nimport qualified A\n\ndata instance State Int = First Int | Halt { getLast :: Int }\n`,
      // `module C` of a qualified import passes on nothing.
      'B.hs': 'module B (module C) where\nimport qualified C\n',
      'M.hs': `${family}module M where\nimport C\n${instance('K')}`,
      'Q.hs': 'module Q (State(..)) where\nimport A (State(..))\nimport B\nimport qualified M\n',
      'Wi.hs': `module Wi where\nimport I (State(..))\n\n${code('wi')}`,
      'Wj.hs': `module Wj where\nimport J (State(..))\n\n${code('wj')}`,
      'Wl.hs': `module Wl where\nimport L (State(..))\n\n${code('wl')}`,
      'Wq.hs': `module Wq where\nimport Q\n\n${code('wq')}`,
      'All.hs': 'module All where\nimport I\n\nall1 = First 1\n',
    });
    expect(['wi', 'wj', 'wl', 'wq'].flatMap((n) => uses(n))).toEqual([]);
    // L's instance reads as a second type of the name, so which of them its `State` is stays open.
    expect(['wi2', 'wj2', 'wl2', 'wq2'].map((n) => uses(n))).toEqual([
      ['calls A::State::idle'], ['calls J::State::idle'], [], ['calls A::State::idle'],
    ]);
    expect(uses('all1')).toEqual(['instantiates I::K Int::State::First']);
  });

  it('knows a data family whose class comes through several modules', async () => {
    const family = '{-# LANGUAGE TypeFamilies #-}\n';
    await index({
      'C.hs': `${family}module C (K(..)) where\n\nclass K a where\n  data State a\n`,
      'D.hs': 'module D (K(..)) where\nimport C\n',
      'E.hs': 'module E (module D, K(..)) where\nimport D\n',
      'I.hs': `${family}module I (State(..)) where\nimport E\n\ninstance K Int where\n  data State Int = First Int\n`,
      'Z.hs': 'module Z where\nimport I\n\nz = First 1\n',
      'Y.hs': 'module Y where\nimport I (State(First))\n\ny = First 1\n',
      // All that a module without an export list defines, its instance's constructors with it.
      'J.hs': `${family}module J where\nimport qualified C\n\ninstance C.K Bool where\n  data State Bool = Second Int\n`,
      'X.hs': 'module X where\nimport J (State(..))\n\nx = Second 1\n',
    });
    expect(uses('x')).toEqual(['instantiates J::C.K Bool::State::Second']);
    expect(uses('z')).toEqual(['instantiates I::K Int::State::First']);
    expect(uses('y')).toEqual(['instantiates I::K Int::State::First']);
  });

  it('exports with an associated data family what its instances construct', async () => {
    await index({
      'P.hs': '{-# LANGUAGE TypeFamilies #-}\nmodule P (K(..), F(..)) where\n\nclass K a where\n  data F a\n  mk :: a -> F a\n\ninstance K Int where\n  data F Int = MkF Int | G { unG :: Int }\n  mk n = MkF n\n',
      'Q.hs': 'module Q (F(..)) where\nimport P\n',
      'H.hs': 'module H where\nimport P (F)\n\nh = MkF 1\n',
      'Z.hs': z('z = unG (G 4)\n'),
      'Y.hs': 'module Y where\nimport Q (F(..))\n\ny = unG (MkF 4)\n',
    });
    expect(uses('z')).toEqual(['calls P::K Int::F::unG', 'instantiates P::K Int::F::G']);
    expect(uses('y')).toEqual(['calls P::K Int::F::unG', 'instantiates P::K Int::F::MkF']);
    expect(uses('h')).toEqual([]);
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

  it('resolves records by their wildcards in time that grows with the file', async () => {
    const n = 4000;
    const each = (f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join('');
    const pragma = '{-# LANGUAGE RecordWildCards, DuplicateRecordFields #-}\n';
    const start = performance.now();
    await index({
      // As many records of one field name as the file is long, and as many wildcards in one block.
      'S.hs': `${pragma}module S where\n\nrender a b = a\n\n${each((i) => `data T${i} = T${i} { name :: Int }\nshow${i} T${i}{..} = render name (name 1)\n`)}`,
      'U.hs': `${pragma}module U where\nimport S\n\n${each((i) => `use${i} T${i}{..} = render name (name 1)\n`)}`,
      'B.hs': `${pragma}module B where\nimport S\n\nhelper n = n\n\nrun = do\n${each((i) => `  T${i}{..} <- load ${i}\n  helper ${i}\n`)}`,
    });
    const took = performance.now() - start;
    expect(uses('show7')).toEqual(['calls S::render']);
    expect(uses('use7')).toEqual(['calls S::render']);
    expect(uses('run').slice(0, 1)).toEqual(['calls B::helper']);
    expect(took).toBeLessThan(25_000);
  }, 180_000);
});
