/** The parameters of a C# method, as its header writes them (see csharp-parameters.ts). */
import { describe, it, expect } from 'vitest';
import { csharpParameters, csharpTypeParameters } from '../src/resolution/csharp-parameters';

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
    ['the types C# has words for', 'int Go(int a, string b, object c, long d)', ['a: Int32', 'b: String', 'c: Object', 'd: Int64']],
    ['a path', 'void Go(global::Shop.Repo r, System.DateTime t)', ['r: global.Shop.Repo', 't: System.DateTime']],
    ['type arguments', 'void Go(Dictionary<string, List<int>> a, int b)', ['a: Dictionary<String,List<Int32>>', 'b: Int32']],
    ['type variables', 'T Go<T, U>(T a, List<U> b)', ['a: variable', 'b: List<U>']],
    ['modifiers', 'static void Go(this string s, out int n, params object[] rest)', ['s: String', '!n: Int32', '...rest: compound']],
    ['defaults that hold commas and brackets', 'void Go(string a = "x, (y)", char b = \',\', int c = (1 < 2) ? 3 : 4, int d = 5)', ['a?: String', 'b?: Char', 'c?: Int32', 'd?: Int32']],
    ['nullables', 'void Go(string? a, int? b, Repo? c)', ['a: String', 'b: Nullable<Int32>', 'c: ?']],
    ['arrays, tuples and pointers', 'void Go(int[] a, (int, string) b, int* c)', ['a: compound', 'b: compound', 'c: compound']],
    ['attributes and comments', '[Obsolete("Go(int x)")]\npublic int /* Go(a) */ Go([In, Optional] int a, // b)\n  int b)', ['a?: Int32', 'b: Int32']],
    ['an expression body', 'int Go(int x) => x;', ['x: Int32']],
    ['a return type of the same name', 'Go Go(int x) { }', ['x: Int32']],
    ['an escaped name', 'void @Go(int @class)', ['class: Int32']],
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
