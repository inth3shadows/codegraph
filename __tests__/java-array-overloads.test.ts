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
  'kind(Cat[] x)', 'kind(Animal[] x)', 'kind(Object[] x)', 'kind(Object x)',
  'built(String x)', 'built(int[] x)', 'built(int[][] x)',
  '<T extends Number> bound(T[] x)', 'bound(Object x)',
  '<T> near(T[] x)', 'near(Animal[] x)',
  'invoke(Object... x)', 'invoke(Object[] x, Class<?>[] y)',
  'grid(Animal[][] x)', 'grid(Object[][] x)', 'longs(Long[] x)', 'longs(Object[] x)',
  '<T> any(T x)', 'any(CharSequence[]... x)', 'whole(Object... x)', 'whole(Object x)',
  'priced(Comparable<?>[] x)', 'priced(Object[] x)',
  '<E extends Enum<E>> enums(E[] x)', 'enums(Object[] x)', 'typed(java.lang.reflect.Type[] x)', 'typed(Object[] x)',
  '<T extends @Deprecated Number> sum(T[] x)', 'sum(Object x)',
  'both(Class<?> x, Class<?> y, boolean z)', 'both(Class<?>[] x, Class<?>[] y, boolean z)',
  '<T extends Number> bounded(T[] x)', 'bounded(Object... x)', 'files(java.io.File[] x)', 'files(Object... x)',
];
const holder = (name: string, overloads: string[]): string =>
  `package a;\n\npublic class ${name} {\n${overloads.map((o) => `    public static ${o.replace(/^(<.*?> )?/, '$1void ')} {}`).join('\n')}\n}\n`;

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
  // The nearest array that takes it, before an `Object[]`, before an `Object`.
  ['kind(ds)', 'Animal[]'],
  ['kind(ss)', 'Object[]'],
  ['kind(is)', 'Object'],
  ['near(ds)', 'Animal[]'],
  ['near(ss)', 'T[]'],
  // Every dimension of an array made in the call counts.
  ['built(new int[2])', 'int[]'],
  ['built(new int[] {1, 2})', 'int[]'],
  ['built(new int[2][3])', 'int[][]'],
  ['built(new int[2][])', 'int[][]'],
  ['built(new int[][] {{1}})', 'int[][]'],
  // A `T extends Number` is no `String`.
  ['bound(ss)', 'Object'],
  ['bound(boxed)', 'T[]'],
  // Nor is a `String[]`, or a `Dog[]`, a `Class<?>[]`.
  ['invoke(ds, ds)', 'Object...'],
  // At any depth.
  ['grid(dogs)', 'Animal[][]'],
  ['longs(boxed)', 'Object[]'],
  // A `T` is an `Object`; an array may be passed for a varargs parameter's own.
  ['any(ss)', 'T'],
  ['any(is)', 'T'],
  ['whole(ss)', 'Object...'],
  // What an enum and a `Class` are, though no header says so.
  ['enums(colors)', 'E[]'],
  ['typed(from)', 'java.lang.reflect.Type[]'],
  // An annotation's `{` doesn't open the class.
  ['priced(coins)', 'Comparable<?>[]'],
  // A bound behind an annotation is still a bound.
  ['sum(ss)', 'Object'],
  // Two parameters whose types hold a `<…>` each.
  ['both(from, to, true)', 'Class<?>[],Class<?>[],boolean'],
  // A library's array it can't be shown to be, beside an `Object...`.
  ['bounded(ss)', 'Object...'],
  ['files(ds)', 'Object...'],
  ['longs(new Long[2].clone())', 'Long[]'],
  ['invoke(ss, ss)', 'Object...'],
];
const user = (cls: string): string =>
  `package a;\n\npublic class Use${cls} {\n    void run(int[] is, long[] ls, String[] ss, Object[] os, int[][] grid, Dog[] ds, Dog[][] dogs, Integer[] boxed, Color[] colors, Coin[] coins, Class<?>[] from, Class<?>[] to) {\n${CALLS.map(([call]) => `        ${cls}.${call};`).join('\n')}\n    }\n}\n`;

const FILES: Record<string, string> = {
  'src/a/Animal.java': 'package a;\n\npublic class Animal {\n}\n',
  'src/a/Coin.java': 'package a;\n\n@SuppressWarnings({"a", "b"})\npublic class Coin implements Comparable<Coin> {\n    public int compareTo(Coin o) { return 0; }\n}\n',
  'src/a/Color.java': 'package a;\n\npublic enum Color {\n    RED\n}\n',
  'src/a/Cat.java': 'package a;\n\npublic class Cat extends Animal {\n}\n',
  'src/a/Dog.java': 'package a;\n\npublic class Dog extends Animal {\n}\n',
  // The same overloads in both orders: a tie goes to the first declared.
  'src/a/Down.java': holder('Down', OVERLOADS),
  'src/a/Up.java': holder('Up', [...OVERLOADS].reverse()),
  'src/a/UseDown.java': user('Down'),
  'src/a/UseUp.java': user('Up'),
  'src/a/Joiner.java': 'package a;\n\npublic class Joiner<T> {\n    void join(Iterable<T> x) {}\n    void join(T... x) {}\n    static void joined(Joiner<String> j, String[] ss) { j.join(ss); }\n}\n',
  'src/a/Sums.java': `package a;\n\npublic class Sums {\n    static void sum(Number[] x) {}\n    static void sum(Object[] x) {}\n    static void total(Integer[] boxed) { Sums.sum(boxed); }\n}\n`,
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

  it("takes an array for the varargs of the class's own type parameter", () => {
    const joined = cg.getNodesByKind('method').find((n) => n.name === 'joined')!;
    expect(cg.getOutgoingEdges(joined.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!.signature)).toEqual(['void (T... x)']);
  });

  it('knows an `Integer` for a `Number`', () => {
    const total = cg.getNodesByKind('method').find((n) => n.name === 'total')!;
    expect(cg.getOutgoingEdges(total.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!.signature)).toEqual(['void (Number[] x)']);
  });

;

  it('reaches the same ones with the widest declared last', () => {
    expect(linked('Up').map((c) => c.join(' -> '))).toEqual(CALLS.map((c) => c.join(' -> ')));
  });
});
