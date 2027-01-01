/**
 * The head recorded for a member of a C# 14 `extension(T x) { … }` block: the
 * one the compiler gives it, as a classic extension method
 * (src/extraction/csharp-head-record.ts). It is the resolver's alone, so no
 * answer shows it; `codegraph query --json` is in cli-query-command.test.ts.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { toNodeDetail } from '../src/ui-server/api/wire';
import type { Node } from '../src/types';

let saved: string | undefined;

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['csharp']);
});

beforeEach(() => {
  saved = process.env.CODEGRAPH_CSHARP_GRAMMAR;
  delete process.env.CODEGRAPH_CSHARP_GRAMMAR;
});

afterEach(() => {
  if (saved === undefined) delete process.env.CODEGRAPH_CSHARP_GRAMMAR;
  else process.env.CODEGRAPH_CSHARP_GRAMMAR = saved;
});

/** The methods and properties of a static class with `body` in it. */
function members(body: string): Node[] {
  const { nodes, errors } = extractFromSource('src/E.cs', `namespace App;\npublic static class E\n{\n${body}\n}\n`, 'csharp');
  expect(errors).toEqual([]);
  return nodes.filter((n) => n.kind === 'method' || n.kind === 'property');
}

/** What is recorded for each of them, by name. */
const recorded = (body: string): Record<string, string[] | undefined> =>
  Object.fromEntries(members(body).map((n) => [n.name, n.typeParameters]));

describe('the head recorded for a member of an `extension` block', () => {
  /** A block, and its members' heads and the type it is for. */
  const CASES: Record<string, [string, Record<string, [head: string, type: string]>]> = {
    'a method': ['extension(Order o) { public void Mix(int n) { } public void Pay() { } }', {
      Mix: ['Mix(this Order o, int n)', 'Order'],
      Pay: ['Pay(this Order o)', 'Order'],
    }],
    'a generic block with bounds, a generic method with its own': [`extension<T, U>(Dictionary<T, List<U>> map)
        where T : notnull, IHost
        where U : class, new()
    {
        public V Mix<V>(Func<T, V> f) where V : Cart => default;
        public int Count() => 1;
    }`, {
      Mix: ['Mix<T, U, V>(this Dictionary<T, List<U>> map, Func<T, V> f) where T : notnull, IHost where U : class, new() where V : Cart', 'Dictionary'],
      Count: ['Count<T, U>(this Dictionary<T, List<U>> map) where T : notnull, IHost where U : class, new()', 'Dictionary'],
    }],
    'a block on its own type parameter, without a receiver name': ['extension<T>(T) { public static T Make(int n) => default; }', {
      Make: ['Make<T>(int n)', '*'],
    }],
    'the same, nullable, with a name and an attribute': ['extension<[Any] T>(T? x) { public void Mix() { } }', {
      Mix: ['Mix<T>(this T? x)', '*'],
    }],
    'a static member': ['extension(Order o) { public static Order Create(int n) => null; public static int Top => 1; public void Mix() { } }', {
      Create: ['Create(int n)', 'Order'],
      Top: ['Top()', 'Order'],
      Mix: ['Mix(this Order o)', 'Order'],
    }],
    'a block without a receiver name': ['extension(Order) { public static Order Create(int n) => null; }', {
      Create: ['Create(int n)', 'Order'],
    }],
    'a property': ['extension<T>(List<T> x) { public int Total { get { return 1; } } public bool IsEmpty => true; }', {
      Total: ['Total<T>(this List<T> x)', 'List'],
      IsEmpty: ['IsEmpty<T>(this List<T> x)', 'List'],
    }],
    'attributes, comments and directives in the heads': [`[Obsolete("old")] extension<[Any] T>( // extension(Cart y)
        /* the order */ [NotNull] ref readonly Order
            x) // where T : Cart
        where T : /* any */ IHost
    {
        [Pure] public void Mix([In] /* how many */ int n, // the count
#pragma warning disable CS1573
            params string[] names) { }
    }`, {
      Mix: ['Mix<T>(this ref readonly Order x, int n, params string[] names) where T : IHost', 'Order'],
    }],
    'a brace in an attribute': ['extension([Text("{")] Order x) { [Text("}")] public void Mix([Text("{ (")] int n) { } }', {
      Mix: ['Mix(this Order x, int n)', 'Order'],
    }],
    'a default value, of which only that there is one counts': [`extension(Order x)
    {
        public void Mix(string open = "{", char close = ')', string path = @"C:\\", int n = /* ( */ 1 << 2, Map<int, string> map = default(Map<int, string>) /* ) */) { }
    }`, {
      Mix: ['Mix(this Order x, string open = _, char close = _, string path = _, int n = _, Map<int, string> map = _)', 'Order'],
    }],
    'text in text with braces, in a member before': [`extension(Order x)
    {
        public string Name() => $"{Text.Replace("{", "")} {{";
    }
    extension(Cart y)
    {
        public void Mix(int n) { }
    }`, {
      Name: ['Name(this Order x)', 'Order'],
      Mix: ['Mix(this Cart y, int n)', 'Cart'],
    }],
    'a type with a namespace, a nested one, `scoped`': [`extension(global::Lib.Order a) { public void A() { } }
    extension(Lib.Box<int>.Lid? b) { public void B() { } }
    extension(scoped Span<char> c) { public void C() { } }
    extension(string d) { public void D() { } }`, {
      A: ['A(this global::Lib.Order a)', 'Order'],
      B: ['B(this Lib.Box<int>.Lid? b)', 'Lid'],
      C: ['C(this scoped Span<char> c)', 'Span'],
      D: ['D(this string d)', 'string'],
    }],
    'a type without a name': ['extension(Order[] a) { public void A() { } } extension((Order, Cart) b) { public void B() { } }', {
      A: ['A(this Order[] a)', ''],
      B: ['B(this (Order, Cart) b)', ''],
    }],
  };

  it.each(Object.keys(CASES))('%s', (title) => {
    const [body, heads] = CASES[title]!;
    expect(recorded(`    ${body}`)).toEqual(Object.fromEntries(
      Object.entries(heads).map(([name, [head, type]]) => [name, ['csharp:head', head, type]])));
  });

  it('is there for no member of the class around the block, one named `extension` among them', () => {
    expect(recorded(`    public static void Mix<T>(this Order o, int n) { }
    public static int Count { get; set; }
    static void extension(Order o) { }
    extension(Order o) { public void Pay() { } }`)).toEqual({
      Mix: undefined, Count: undefined, extension: undefined, Pay: ['csharp:head', 'Pay(this Order o)', 'Order'],
    });
  });

  it('is not there in a file the older grammar reads', () => {
    process.env.CODEGRAPH_CSHARP_GRAMMAR = '0.23.5';
    expect(members('    extension(Order o) { public void Mix(int n) { } }').map((n) => n.typeParameters).filter((t) => t)).toEqual([]);
  });

  it('is not shown by the viewer, for a method or a property', () => {
    const block = members('    extension(Order o) { public void Mix(int n) { } public int Total => 1; }');
    expect(block.map((n) => n.typeParameters?.[0])).toEqual(['csharp:head', 'csharp:head']);
    for (const n of block) expect(toNodeDetail(n)).not.toHaveProperty('typeParameters');
  });
});
