/**
 * A `using` / `await using` declaration (explicit resource management) is a
 * declaration like `const`: a module-level one is a constant node, and a
 * local one gives its name the type its value has, so a method call on it
 * links as it does on a `const` (fork issue #42).
 *
 * Neither extractor read `using_declaration`, so `using conn = open()` at
 * module level recorded no node, and the resolver's declaration readers knew
 * only `const`/`let`/`var`, so `using h = open(); h.close()` linked nothing
 * where `const h = open(); h.close()` linked `Handle.close`.
 *
 * Runs against the native kernel (when built) and the wasm extractor, which
 * must agree.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const HANDLE =
  'export class Handle {\n' +
  '  close(): void {}\n' +
  '  [Symbol.dispose](): void {}\n' +
  '}\n' +
  'export class Other {\n' +
  '  close(): void {}\n' +
  '}\n' +
  'export function open(): Handle {\n' +
  '  return new Handle();\n' +
  '}\n';

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'app' }),
  'src/handle.ts': HANDLE,
  'src/use.ts':
    "import { open, Handle } from './handle';\n" +
    'export using shared = open();\n' +
    'using a = open(), b = new Handle();\n' +
    'export const plain = open();\n' +
    'export function withConst() {\n' +
    '  const h = open();\n' +
    '  h.close();\n' +
    '}\n' +
    'export function withUsing() {\n' +
    '  using h = open();\n' +
    '  h.close();\n' +
    '}\n' +
    'export async function withAwaitUsing() {\n' +
    '  await using h = open();\n' +
    '  h.close();\n' +
    '}\n' +
    // A later declarator is typed by a `new` as a `const`'s is. (By a call's
    // result it is not, for `const` either: only the first declarator of a
    // statement is read for that.)
    'export function withSecondDeclarator() {\n' +
    '  using first = open(), second = new Handle();\n' +
    '  second.close();\n' +
    '}\n',
  'src/use.js':
    "import { open } from './handle';\n" +
    'using top = open();\n' +
    'export function inJs() {\n' +
    '  using h = open();\n' +
    '  h.close();\n' +
    '}\n',
  'src/db.ts':
    'export class Db {\n' +
    '  query(): void {}\n' +
    '  [Symbol.dispose](): void {}\n' +
    '}\n' +
    'export class Pool {\n' +
    '  query(): void {}\n' +
    '}\n' +
    'export const conn = new Pool();\n' +
    'export function make(): Db {\n' +
    '  return new Db();\n' +
    '}\n' +
    'export async function connect(): Promise<Db> {\n' +
    '  return new Db();\n' +
    '}\n' +
    'export function helper(): number {\n' +
    '  return 1;\n' +
    '}\n',
  // The word `using` in a comment, a string or a template declares nothing (F1).
  'src/words.ts':
    '// we are using helper here\n' +
    "const note = 'not using helper either';\n" +
    'const tpl = `still using helper`;\n' +
    '/*\n' +
    '  using helper below\n' +
    '*/\n' +
    'const lines = `\n' +
    'using helper too`;\n' +
    'export function run() {\n' +
    '  return helper();\n' +
    '}\n',
  // A local `using` shadows an import of its name (F3).
  'src/shadow.ts':
    "import { conn, make } from './db';\n" +
    'export function withUsing() {\n' +
    '  using conn = make();\n' +
    '  conn.query();\n' +
    '}\n',
  // `await using x = await f()` is typed by what f's promise holds (F4).
  'src/awaited.ts':
    "import { connect } from './db';\n" +
    'export async function withAwaitUsing() {\n' +
    '  await using session = await connect();\n' +
    '  session.query();\n' +
    '}\n',
  // A `for await (await using … of …)` binding ends with the loop (F5).
  'src/loop.ts':
    "import { Db, Pool } from './db';\n" +
    'const conn = new Pool();\n' +
    'export async function afterLoop(xs: AsyncIterable<Db>) {\n' +
    '  for await (await using conn of xs) {}\n' +
    '  conn.query();\n' +
    '}\n',
  // An unexported module-level `using` is no other file's to name (F6).
  'src/private.ts':
    "import { make } from './db';\n" +
    'using privateTick = make();\n' +
    'export const other = 1;\n',
  'src/caller.ts':
    'export function callsPrivate() {\n' +
    '  privateTick();\n' +
    '}\n',
  // In JavaScript, `using` as a plain name the grammar misreads declares nothing (F2).
  'src/plain.js':
    'var using = {};\n' +
    'using.close();\n' +
    'using.push(3);\n' +
    'using.y = 2;\n' +
    'using\n' +
    'foo = 1;\n',
  // A local `using` shadows a same-file declaration of its name (G1).
  'src/literal.ts':
    'const store = { query() {} };\n' +
    'function fn() {}\n' +
    'export function viaMember(open: () => any) {\n' +
    '  using store = open();\n' +
    '  store.query();\n' +
    '}\n' +
    'export function viaCall(open: () => any) {\n' +
    '  using fn = open();\n' +
    '  fn();\n' +
    '}\n',
  // A line of JSX text that reads `using conn` declares nothing (G2).
  'src/text.tsx':
    "import { conn } from './db';\n" +
    'export function Text() {\n' +
    '  return (<div>\n' +
    '    using conn\n' +
    '    <b>{conn.query()}</b>\n' +
    '  </div>);\n' +
    '}\n',
  // After a `case` or `default` label, or a comment on its line, `using` declares (G3).
  'src/labels.ts':
    "import { conn, make } from './db';\n" +
    'export function inCase(n: number) {\n' +
    '  switch (n) {\n' +
    '    case 1: using conn = make(); conn.query(); break;\n' +
    '  }\n' +
    '}\n' +
    'export function inDefault(n: number) {\n' +
    '  switch (n) {\n' +
    '    default: using conn = make(); conn.query();\n' +
    '  }\n' +
    '}\n' +
    'export function afterComment() {\n' +
    '  /* why */ using conn = make();\n' +
    '  conn.query();\n' +
    '}\n',
  // A `using` whose `=` is on the next line, or with a type, declares (H1).
  'src/split.ts':
    "import { conn, make, Db } from './db';\n" +
    'export function splitLine() {\n' +
    '  using conn\n' +
    '    = make();\n' +
    '  conn.query();\n' +
    '}\n' +
    'export function typed() {\n' +
    '  using conn: Db = make();\n' +
    '  conn.query();\n' +
    '}\n',
  // JSX text that reads `using conn: …` or `using conn of …` declares nothing (H2).
  'src/prose.tsx':
    "import { conn } from './db';\n" +
    'export function Typed() {\n' +
    '  return (<div>\n' +
    '    using conn: the pool\n' +
    '    <b>{conn.query()}</b>\n' +
    '  </div>);\n' +
    '}\n' +
    'export function Of() {\n' +
    '  return (<div>\n' +
    '    using conn of the pool\n' +
    '    <b>{conn.query()}</b>\n' +
    '  </div>);\n' +
    '}\n',
  // A line of a template that reads `using helper = …` declares nothing (H3).
  'src/template.ts':
    'export function run() {\n' +
    '  const help = `\n' +
    '  using helper = legacy\n' +
    '`;\n' +
    '  helper();\n' +
    '}\n',
  // `using` as an ordinary name is still an ordinary name.
  'src/named.ts':
    "import { Handle } from './handle';\n" +
    'export function named(using: Handle) {\n' +
    '  using.close();\n' +
    '  const x = using;\n' +
    '  return x;\n' +
    '}\n',
};

describe('a TypeScript or JavaScript `using` declaration', () => {
  let root = '';
  let cg: CodeGraph | undefined;
  let kernel: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ts-using-'));
    for (const [rel, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    kernel = process.env.CODEGRAPH_KERNEL;
  });

  afterEach(() => {
    cg?.close();
    cg = undefined;
    fs.rmSync(root, { recursive: true, force: true });
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
  });

  const useBackend = (backend: string) => {
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
  };

  const callsFrom = (graph: CodeGraph, file: string, qualifiedName: string): string[] => {
    const fn = graph.getNodesInFile(file).find((n) => n.qualifiedName === qualifiedName)!;
    expect(fn).toBeDefined();
    return graph.getOutgoingEdgesFrom([fn.id], ['calls'])
      .map((e) => graph.getNode(e.target)!)
      .map((t) => `${t.filePath}::${t.qualifiedName}`)
      .sort();
  };

  it.each(['default', 'wasm'])('records a module-level one as a constant, as `const` is (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    const declared = (file: string) => cg!.getNodesInFile(file)
      .filter((n) => n.kind === 'constant' || n.kind === 'variable')
      .map((n) => `${n.kind} ${n.name}${n.isExported ? ' exported' : ''}`)
      .sort();
    expect(declared('src/use.ts')).toEqual([
      'constant a', 'constant b', 'constant plain exported', 'constant shared exported',
    ]);
    expect(declared('src/use.js')).toEqual(['constant top']);
  });

  it.each(['default', 'wasm'])('types a local by its value, so a call on it links as on a `const` (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    const close = 'src/handle.ts::Handle::close';
    const open = 'src/handle.ts::open';
    expect(callsFrom(cg, 'src/use.ts', 'withConst')).toEqual([close, open]);
    expect(callsFrom(cg, 'src/use.ts', 'withUsing')).toEqual([close, open]);
    expect(callsFrom(cg, 'src/use.ts', 'withAwaitUsing')).toEqual([close, open]);
    expect(callsFrom(cg, 'src/use.ts', 'withSecondDeclarator')).toEqual([close, open]);
    expect(callsFrom(cg, 'src/use.js', 'inJs')).toEqual([close, open]);
  });

  it.each(['default', 'wasm'])('leaves a parameter named `using` a parameter (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    expect(callsFrom(cg, 'src/named.ts', 'named')).toEqual(['src/handle.ts::Handle::close']);
  });

  it.each(['default', 'wasm'])('reads no binding from the word `using` in a comment or a string (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    expect(callsFrom(cg, 'src/words.ts', 'run')).toEqual(['src/db.ts::helper']);
  });

  it.each(['default', 'wasm'])('shadows an import of the name it declares (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    expect(callsFrom(cg, 'src/shadow.ts', 'withUsing')).toEqual(['src/db.ts::Db::query', 'src/db.ts::make']);
  });

  it.each(['default', 'wasm'])('types `await using` by what an awaited call resolves to (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    expect(callsFrom(cg, 'src/awaited.ts', 'withAwaitUsing')).toEqual(['src/db.ts::Db::query', 'src/db.ts::connect']);
  });

  it.each(['default', 'wasm'])('ends a `for await (await using …)` binding with its loop (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    expect(callsFrom(cg, 'src/loop.ts', 'afterLoop')).toEqual(['src/db.ts::Pool::query']);
  });

  it.each(['default', 'wasm'])('keeps an unexported module-level one out of other files\' reach (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    expect(callsFrom(cg, 'src/caller.ts', 'callsPrivate')).toEqual([]);
  });

  it.each(['default', 'wasm'])('shadows a same-file declaration of the name it declares (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    expect(callsFrom(cg, 'src/literal.ts', 'viaMember')).toEqual([]);
    expect(callsFrom(cg, 'src/literal.ts', 'viaCall')).toEqual([]);
  });

  it.each(['default', 'wasm'])('reads no declaration from a line of JSX text (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    expect(callsFrom(cg, 'src/text.tsx', 'Text')).toEqual(['src/db.ts::Pool::query']);
  });

  it.each(['default', 'wasm'])('reads one after a `case` or `default` label or a comment (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    for (const fn of ['inCase', 'inDefault', 'afterComment']) {
      expect(callsFrom(cg, 'src/labels.ts', fn), fn).toEqual(['src/db.ts::Db::query', 'src/db.ts::make']);
    }
  });

  it.each(['default', 'wasm'])('reads one whose `=` is on the next line, or with a type (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    for (const fn of ['splitLine', 'typed']) {
      expect.soft(callsFrom(cg, 'src/split.ts', fn), fn).toEqual(['src/db.ts::Db::query', 'src/db.ts::make']);
    }
  });

  it.each(['default', 'wasm'])('reads no declaration from JSX text with a `:` or an `of` (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    expect.soft(callsFrom(cg, 'src/prose.tsx', 'Typed'), 'Typed').toEqual(['src/db.ts::Pool::query']);
    expect.soft(callsFrom(cg, 'src/prose.tsx', 'Of'), 'Of').toEqual(['src/db.ts::Pool::query']);
  });

  it.each(['default', 'wasm'])('reads no declaration from a line of a template (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    expect(callsFrom(cg, 'src/template.ts', 'run')).toEqual(['src/db.ts::helper']);
  });

  it.each(['default', 'wasm'])('records nothing for a JavaScript `using` the grammar misreads (%s)', async (backend) => {
    useBackend(backend);
    cg = await CodeGraph.init(root, { index: true });
    const declared = cg.getNodesInFile('src/plain.js')
      .filter((n) => n.kind === 'constant' || n.kind === 'variable')
      .map((n) => `${n.kind} ${n.name}`)
      .sort();
    expect(declared).toEqual(['variable using']);
  });
});
