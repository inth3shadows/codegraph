/**
 * Calls around a C# 14 `extension(T x) { … }` block. Grammar 0.23.5 reads such
 * a block as one method named `extension` that starts at its header; 0.25.2
 * reads its members, and the block itself makes no node. What a call linked to
 * before must not change with that: `x` has the type of its own block's
 * header, not that of the first block in the class.
 *
 * Every project here is indexed twice, the second time with
 * `CODEGRAPH_CSHARP_GRAMMAR=0.23.5`, which is how the links were.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

/** Each file's calls, `<line> <owner>::<method>@<line>`, from an index of `files`. */
async function linksOf(files: Record<string, string>, grammar?: string): Promise<Record<string, string[]>> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-block-'));
  const saved = process.env.CODEGRAPH_CSHARP_GRAMMAR;
  if (grammar === undefined) delete process.env.CODEGRAPH_CSHARP_GRAMMAR;
  else process.env.CODEGRAPH_CSHARP_GRAMMAR = grammar;
  try {
    for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), content);
    const cg = await CodeGraph.init(root, { index: true });
    try {
      return Object.fromEntries(Object.keys(files).map((file) => [file, cg.getNodesInFile(file)
        .flatMap((n) => cg.getOutgoingEdges(n.id))
        .filter((e) => e.kind === 'calls')
        .map((e) => {
          const to = cg.getNode(e.target)!;
          return `${e.line} ${to.qualifiedName.split('::').slice(-2).join('::')}@${to.startLine}`;
        })
        .sort((a, b) => parseInt(a, 10) - parseInt(b, 10))]));
    } finally {
      cg.close();
    }
  } finally {
    if (saved === undefined) delete process.env.CODEGRAPH_CSHARP_GRAMMAR;
    else process.env.CODEGRAPH_CSHARP_GRAMMAR = saved;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('a call on the parameter of an `extension` block', () => {
  const TYPES = `namespace App;
public class Order { public void Pay() { } }
public class Cart { public void Pay() { } }
public static class TextExtensions { public static void Shout(this string s) { } }
`;
  /** A static class of the given blocks and methods, its first line the file's third. */
  const inClass = (body: string): string => `namespace App;\n\npublic static class E\n{\n${body}}\n`;
  const ORDER = '    extension(Order x)\n    {\n        public void A() { x.Pay(); }\n    }\n'; // the call is on line 7

  /** The links are 0.23.5's. */
  const AS_BEFORE: Record<string, [string, string[]]> = {
    'block bodies': [inClass(`${ORDER}    extension(Cart x)
    {
        public void B()
        {
            x.Pay();
        }
    }
`), ['7 Order::Pay@2', '13 Cart::Pay@3']],
    'expression bodies': [inClass(`    extension(Order x)
    {
        public void A() => x.Pay();
        public void A2() => x?.Pay();
    }
    extension(Cart x)
    {
        public void B() => x.Pay();
        public void B2() => x?.Pay();
    }
`), ['7 Order::Pay@2', '8 Order::Pay@2', '12 Cart::Pay@3', '13 Cart::Pay@3']],
    'properties': [inClass(`    extension(Order x)
    {
        public int A { get { x.Pay(); return 1; } }
    }
    extension(Cart x)
    {
        public int B
        {
            get
            {
                x.Pay();
                return 1;
            }
        }
    }
`), ['7 Order::Pay@2', '15 Cart::Pay@3']],
    'a header on two lines': [inClass(`${ORDER}    extension(
        Cart x)
    {
        public void B() { x.Pay(); }
        public int C { get { x.Pay(); return 1; } }
    }
`), ['7 Order::Pay@2', '12 Cart::Pay@3', '13 Cart::Pay@3']],
    'an attribute, a modifier, a nullable type': [inClass(`${ORDER}    extension([NotNull] Cart x)
    {
        public void B() { x.Pay(); }
    }
    extension(ref readonly Order x)
    {
        public void C() { x.Pay(); }
    }
    extension(Cart? x)
    {
        public void D() { x?.Pay(); }
    }
`), ['7 Order::Pay@2', '11 Cart::Pay@3', '15 Order::Pay@2', '19 Cart::Pay@3']],
    'a keyword type': [inClass(`${ORDER}    extension(string x)
    {
        public void B() { x.Shout(); }
        public void C() { x.Pay(); }
    }
`), ['7 Order::Pay@2', '11 TextExtensions::Shout@4']],
    'a type with no such method': [inClass(`${ORDER}    extension(List<Cart> x)
    {
        public void B() { x.Pay(); }
    }
`), ['7 Order::Pay@2']],
    'headers in comments, braces in strings': [inClass(`${ORDER}    // extension(Order x) {
    extension(Cart x) // extension(Order x)
    {
        public string Open() => """ } } { """ + "}" + @"\\" + '}';
        public void B() { x.Pay(); }
        /* } { */ public int P => 1;
        public void C() { x.Pay(); }
    }
`), ['7 Order::Pay@2', '13 Cart::Pay@3', '15 Cart::Pay@3']],
    'a member\'s own variable, and one of the class': [inClass(`    static Cart one;
    extension(Order x)
    {
        public void A(Cart y) { y.Pay(); var z = new Cart(); z.Pay(); one.Pay(); }
    }
`), ['8 Cart::Pay@3', '8 Cart::Pay@3', '8 Cart::Pay@3']],
    'a classic extension method between two blocks': [inClass(`${ORDER}    public static void Mid(this Cart x) { x.Pay(); }
    extension(Order x)
    {
        public int B { get { x.Pay(); return 1; } }
    }
    public static void End(this Cart x) { x.Pay(); }
`), ['7 Order::Pay@2', '9 Cart::Pay@3', '12 Order::Pay@2', '14 Cart::Pay@3']],
  };

  /** 0.23.5 linked these to the first block's type, or lost the block. */
  const BETTER: Record<string, [string, string[]]> = {
    'a parameter alone on its line': [inClass(`${ORDER}    extension(
        Cart x
    )
    {
        public void B() { x.Pay(); }
        public int C { get { x.Pay(); return 1; } }
    }
`), ['7 Order::Pay@2', '13 Cart::Pay@3', '14 Cart::Pay@3']],
    'a type parameter is its bound': [inClass(`${ORDER}    extension<T>(T x) where T : Cart
    {
        public void B() { x.Pay(); }
        public void C() => x.Pay();
        public int D { get { x.Pay(); return 1; } }
    }
`), ['7 Order::Pay@2', '11 Cart::Pay@3', '12 Cart::Pay@3', '13 Cart::Pay@3']],
    'type parameters bound on lines of their own': [inClass(`    extension<T, U>(T x)
        where T : Order
        where U : Cart, new()
    {
        public void A() => x.Pay();
    }
    extension<T>(T x) where T : Cart
    {
        public void B() => x.Pay();
    }
`), ['9 Order::Pay@2', '13 Cart::Pay@3']],
    'a bound after `notnull`, spaces in the brackets': [inClass(`${ORDER}    extension<T>( T x ) where T : notnull, Cart
    {
        public void B() { x.Pay(); }
    }
`), ['7 Order::Pay@2', '11 Cart::Pay@3']],
    'bounds of several, one without a type': [inClass(`${ORDER}    extension<T, U>(U x) where T : class where U : class?, Cart
    {
        public void B() { x.Pay(); }
    }
`), ['7 Order::Pay@2', '11 Cart::Pay@3']],
    'directives in the header': [inClass(`${ORDER}    extension<T>(Cart x)
#if DON'T
        where T : notnull, Order
#else
        where T : notnull
#endif
    {
        public void B(T t) { x.Pay(); }
    }
`), ['7 Order::Pay@2', '16 Cart::Pay@3']],
    'a type parameter without a bound': [inClass(`${ORDER}    extension<T>(T x)
    {
        public void B() { x.Pay(); }
    }
`), ['7 Order::Pay@2']],
    'a tuple': [inClass(`${ORDER}    extension((Order, Cart) x)
    {
        public void B() { x.Pay(); }
    }
`), ['7 Order::Pay@2']],
  };

  const name = (i: number, set: string): string => `${set}${i}.cs`;
  let now: Record<string, string[]>;
  let before: Record<string, string[]>;
  beforeAll(async () => {
    const files: Record<string, string> = { 'Types.cs': TYPES };
    // One class name each, as in a project.
    Object.values(AS_BEFORE).forEach(([text], i) => { files[name(i, 'Same')] = text.replace('class E', `class Same${i}`); });
    Object.values(BETTER).forEach(([text], i) => { files[name(i, 'Better')] = text.replace('class E', `class Better${i}`); });
    now = await linksOf(files);
    before = await linksOf(files, '0.23.5');
  }, 120_000);

  it.each(Object.keys(AS_BEFORE))('links as before: %s', (title) => {
    const file = name(Object.keys(AS_BEFORE).indexOf(title), 'Same');
    expect(now[file]).toEqual(AS_BEFORE[title]![1]);
    expect(before[file]).toEqual(AS_BEFORE[title]![1]);
  });

  it.each(Object.keys(BETTER))('never links to the first block\'s type: %s', (title) => {
    expect(now[name(Object.keys(BETTER).indexOf(title), 'Better')]).toEqual(BETTER[title]![1]);
  });
});
