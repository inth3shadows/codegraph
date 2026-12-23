/** The parameters of a C# method, as its header writes them (see csharp-parameters.ts). */
import { describe, it, expect } from 'vitest';
import { csharpBases, csharpHeadersIn, csharpParameters, csharpTypeParameters } from '../src/resolution/csharp-parameters';

const read = (text: string, name: string, own: string[] = []) => csharpParameters({ text, at: 0, name }, new Set(own));

/** Each parameter as `name: type`, `?` for one that may be left out, `...` for `params`, `!` for `out`. */
const brief = (text: string, name: string, own: string[] = []): string[] | undefined =>
  read(text, name, own)?.map((p) => {
    const t = p.type;
    const type = t === undefined ? '?' : t.kind === 'compound' ? 'compound' : t.kind === 'variable' ? 'variable' : t.kind === 'own' ? `own ${t.name}` : `${t.name}${t.args === undefined ? '' : `<${t.args}>`}`;
    return `${p.paramArray ? '...' : ''}${p.out ? '!' : ''}${p.name}${p.optional ? '?' : ''}: ${type}`;
  });

describe('the parameters of a C# method', () => {
  it.each<[string, string, string[] | undefined]>([
    ['none', 'public int Go() { return Go(1); }', []],
    ['the types C# has words for', 'int Go(int a, string b, object c, long d)', ['a: System.Int32', 'b: System.String', 'c: System.Object', 'd: System.Int64']],
    ['a path', 'void Go(global::Shop.Repo r, System.DateTime t)', ['r: global.Shop.Repo', 't: System.DateTime']],
    ['type arguments', 'void Go(Dictionary<string, List<int>> a, int b)', ['a: Dictionary<System.String,List<System.Int32>>', 'b: System.Int32']],
    ['type variables', 'T Go<T, U>(T a, List<U> b)', ['a: variable', 'b: List<U>']],
    ['modifiers', 'static void Go(this string s, out int n, params object[] rest)', ['s: System.String', '!n: System.Int32', '...rest: compound']],
    ['defaults that hold commas and brackets', 'void Go(string a = "x, (y)", char b = \',\', int c = (1 < 2) ? 3 : 4, int d = 5)', ['a?: System.String', 'b?: System.Char', 'c?: System.Int32', 'd?: System.Int32']],
    ['nullables', 'void Go(string? a, int? b, Repo? c)', ['a: System.String', 'b: Nullable<System.Int32>', 'c: ?']],
    ['arrays, tuples and pointers', 'void Go(int[] a, (int, string) b, int* c)', ['a: compound', 'b: compound', 'c: compound']],
    ['attributes and comments', '[Obsolete("Go(int x)")]\npublic int /* Go(a) */ Go([In, Optional] int a, // b)\n  int b)', ['a?: System.Int32', 'b: System.Int32']],
    ['an expression body', 'int Go(int x) => x;', ['x: System.Int32']],
    ['a return type of the same name', 'Go Go(int x) { }', ['x: System.Int32']],
    ['an escaped name', 'void @Go(int @class)', ['class: System.Int32']],
    ['a preprocessor line', 'void Go(int a\n#if X\n, int b\n#endif\n)', undefined],
    ['a header cut short', 'void Go(int a, int', undefined],
  ])('%s', (_what, text, expected) => {
    expect(brief(text, 'Go')).toEqual(expected);
  });

  it('a type parameter of the class around it', () => {
    expect(csharpTypeParameters({ text: 'public class Box<in T, U> : Base<T> where T : class {', at: 0, name: 'Box' })).toEqual(['T', 'U']);
    expect(brief('void Go(T a, List<T> b, X c)', 'Go', ['T'])).toEqual(['a: own T', 'b: List<T>', 'c: X']);
  });

  it('a long parameter list, or one never closed, costs no more than its length', () => {
    const many = Array.from({ length: 5000 }, (_, i) => `int p${i}`).join(', ');
    expect(read(`void Go(${many})`, 'Go')).toHaveLength(5000);
    expect(read(`void Go(${'<('.repeat(20_000)}`, 'Go')).toBeUndefined();
  });
});

describe('what a C# type extends and implements', () => {
  const bases = (text: string, name: string) => csharpBases({ text, at: 0, name })?.map((b) => `${b.path}/${b.typeArgs}`);

  it.each<[string, string, string[] | undefined]>([
    ['nothing', 'class Go { int x = 1 > 2 ? 3 : 4; }', []],
    ['a class and interfaces', 'public class Go : Shop.Base, IDisposable { }', ['Shop.Base/0', 'IDisposable/0']],
    ['type arguments', 'class Go<T> : global::Shop.Box<Dictionary<T, int>, T>, IRow where T : new() { }', ['Shop.Box/2', 'IRow/0']],
    ['a primary constructor', 'record Go(int A, string B) : Base(A), IRow;', ['Base/0', 'IRow/0']],
    ['a comment nothing closes', 'class Go /* : Base', undefined],
  ])('%s', (_what, text, expected) => {
    expect(bases(text, 'Go')).toEqual(expected);
  });

  it('a header that does not read as one has no known type parameters', () => {
    expect(csharpTypeParameters({ text: 'class Go<T', at: 0, name: 'Go' })).toBeUndefined();
  });

  it('comments nothing closes are read once', () => {
    const text = `class Other ${'/* '.repeat(200_000)}`;
    const started = Date.now();
    expect(csharpTypeParameters({ text, at: 0, name: 'Go' })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('a file\'s headers are one text until something F# reads in them changes', () => {
    const node = { name: 'Go', startLine: 1, endLine: 1, startColumn: 10 } as Parameters<typeof csharpHeadersIn>[1][number];
    const of = (text: string) => csharpHeadersIn(text, [node]);
    expect(of('class A { int Go(int a) { return 1; } }')).toBe(of('class A { int Go(int a) { return 2; } }'));
    expect(of('class A { int Go(int a) { return 1; } }')).not.toBe(of('class A { int Go(string a) { return 1; } }'));
    expect(of('class A { int Go(int a) { return 1; } }')).not.toBe(of('class A { int Go(int a) { return 1; } public static implicit operator A(int x) => null; }'));
  });
});
