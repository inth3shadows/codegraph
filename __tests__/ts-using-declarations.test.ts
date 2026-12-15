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
});
