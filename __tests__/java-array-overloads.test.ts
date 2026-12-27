/**
 * An array is passed to an array of its own primitive, or, when it holds
 * references, to one of a supertype: `same(ints, longs)` is no `same(int[],
 * int[])`. It was scored as one that can't be told, so commons-lang's
 * `ArrayUtils.isSameLength(ints, longs)` reached the overload declared first,
 * and not the `(Object, Object)` one. Every expected overload below is the one
 * the JVM ran.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const OVERLOADS = [
  'same(Object x, Object y)', 'same(Object[] x, Object[] y)', 'same(int[] x, int[] y)', 'same(long[] x, long[] y)', 'same(String[] x, String[] y)',
  'only(int[] x)', 'only(Object x)',
  'deep(int[] x)', 'deep(Object[] x)', 'deep(Object x)',
  '<T> gen(T[] x)', 'gen(Object x)',
  'rest(long[] x)', 'rest(Object... x)',
  'kind(Cat[] x)', 'kind(Animal[] x)',
];
const holder = (name: string, overloads: string[]): string =>
  `package a;\n\npublic class ${name} {\n${overloads.map((o) => `    public static ${o.startsWith('<T>') ? `<T> void ${o.slice(4)}` : `void ${o}`} {}`).join('\n')}\n}\n`;

/** The call, and the parameter types of the overload it runs. */
const CALLS: Array<[string, string]> = [
  ['same(is, ls)', 'Object,Object'],
  ['same(ls, is)', 'Object,Object'],
  ['same(is, is)', 'int[],int[]'],
  ['same(ls, ls)', 'long[],long[]'],
  ['same(ss, os)', 'Object[],Object[]'],
  ['same(ss, ss)', 'String[],String[]'],
  ['same(is, ss)', 'Object,Object'],
  ['same(boxed, ss)', 'Object[],Object[]'],
  ['only(ls)', 'Object'],
  ['only(is)', 'int[]'],
  ['deep(grid)', 'Object[]'],
  ['deep(is)', 'int[]'],
  ['deep(ls)', 'Object'],
  ['gen(is)', 'Object'],
  ['gen(ss)', 'T[]'],
  ['rest(is)', 'Object...'],
  ['rest(ls)', 'long[]'],
  ['kind(ds)', 'Animal[]'],
];
const user = (cls: string): string =>
  `package a;\n\npublic class Use${cls} {\n    void run(int[] is, long[] ls, String[] ss, Object[] os, int[][] grid, Dog[] ds, Integer[] boxed) {\n${CALLS.map(([call]) => `        ${cls}.${call};`).join('\n')}\n    }\n}\n`;

const FILES: Record<string, string> = {
  'src/a/Animal.java': 'package a;\n\npublic class Animal {\n}\n',
  'src/a/Cat.java': 'package a;\n\npublic class Cat extends Animal {\n}\n',
  'src/a/Dog.java': 'package a;\n\npublic class Dog extends Animal {\n}\n',
  // The same overloads in both orders: a tie goes to the first declared.
  'src/a/Down.java': holder('Down', OVERLOADS),
  'src/a/Up.java': holder('Up', [...OVERLOADS].reverse()),
  'src/a/UseDown.java': user('Down'),
  'src/a/UseUp.java': user('Up'),
};

describe('a Java call with an array argument', () => {
  let dir: string;
  let cg: CodeGraph;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-java-arrays-'));
    for (const [rel, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    cg = await CodeGraph.init(dir, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const linked = (cls: string): Array<[string, string]> => {
    const run = cg.getNodesByKind('method').find((n) => n.name === 'run' && n.filePath.endsWith(`Use${cls}.java`))!;
    const lines = FILES[`src/a/Use${cls}.java`]!.split('\n');
    return CALLS.map(([call]) => {
      const line = lines.indexOf(`        ${cls}.${call};`) + 1;
      const targets = cg.getOutgoingEdges(run.id).filter((e) => e.kind === 'calls' && e.line === line).map((e) => cg.getNode(e.target)!);
      return [call, targets.map((n) => (n.signature ?? '').replace(/^[^(]*\(|\)[^)]*$/g, '').split(',').map((p) => p.trim().split(' ')[0]).join(',')).join(' | ')];
    });
  };

  it('reaches the overload Java picks, with the widest declared first', () => {
    expect(linked('Down').map((c) => c.join(' -> '))).toEqual(CALLS.map((c) => c.join(' -> ')));
  });

  it('reaches the same ones with the widest declared last', () => {
    expect(linked('Up').map((c) => c.join(' -> '))).toEqual(CALLS.map((c) => c.join(' -> ')));
  });
});
