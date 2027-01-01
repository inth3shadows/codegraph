/**
 * Calls around a C# 14 `extension(T x) { … }` block. Grammar 0.23.5 reads such
 * a block as one method named `extension` that starts at its header; 0.25.2
 * reads its members, and the block itself makes no node. What a call linked to
 * before must not change with that, but where C# calls the block's member: `x`
 * has the type of its own block's header, not that of the first block in the
 * class.
 *
 * Every project here is indexed twice, the second time with
 * `CODEGRAPH_CSHARP_GRAMMAR=0.23.5`, which is how the links were.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

/** Each file's calls and method groups, `<line> <owner>::<method>@<line>`, from an index of `files`. */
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
        .filter((e) => e.kind === 'calls' || (e.kind === 'references' && cg.getNode(e.target)?.kind === 'method'))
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
public static class BuilderExtensions { public static void Glue(this StringBuilder s, int n) { } public static void Glue(this StringBuilder s, string t) { } }
public static class QuietExtensions { public static void Hush(this string s) { } }
public class Room { public void Hush() { } }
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
    'a library type, whose classic extension method has overloads': [inClass(`${ORDER}    extension(StringBuilder x)
    {
        public void B() { x.Glue("a"); }
        public void Glue(string t, int n) => x.Glue(t);
        public void Glue(string t, char c) => x.Pay();
    }
`), ['7 Order::Pay@2', '11 BuilderExtensions::Glue@5', '12 BuilderExtensions::Glue@5']],
    'a keyword type, whose extension method has a namesake': [inClass(`${ORDER}    extension(string x)
    {
        public void B() { x.Hush(); }
    }
`), ['7 Order::Pay@2', '11 QuietExtensions::Hush@6']],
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

describe('a method that an `extension` block declares another of the same name beside', () => {
  const ORDER = 'namespace App;\npublic class Order { }\n';
  const CLASSIC = '    public static void Mix(this Order o) { }\n';
  const CLASSIC_INT = '    public static void Mix(this Order o, int n) { }\n';
  const STATIC = '    public static void Mix(int n) { }\n';
  const BLOCK = '    extension(Order x)\n    {\n        public void Mix(int n) { }\n    }\n';
  const inClass = (body: string, name = 'E'): string => `public static partial class ${name}\n{\n${body}}\n`;
  const use = (call: string, parameter = 'Order o'): string => `public class Use\n{\n    void Go(${parameter}) { ${call} }\n}\n`;

  /** Files, the links of `Use.cs` where C# calls the block's member, for the rule above each, and the links 0.23.5 gave. */
  const OF_THE_BLOCK: Record<string, [Record<string, string>, string[], string[]]> = {
    // The classic one takes no argument.
    'the classic method first': [{ 'Use.cs': ORDER + inClass(CLASSIC + BLOCK) + use('o.Mix(3);') }, ['13 E::Mix@8'], ['13 E::Mix@5']],
    // The classic one takes no argument.
    'the block first': [{ 'Use.cs': ORDER + inClass(BLOCK + CLASSIC) + use('o.Mix(3);') }, ['13 E::Mix@7'], ['13 E::Mix@9']],
    // C# allows only one of two with the same parameters; the first declared is as good.
    'the same arity, the block first': [{ 'Use.cs': ORDER + inClass(BLOCK + CLASSIC_INT) + use('o.Mix(3);') }, ['13 E::Mix@7'], ['13 E::Mix@9']],
    // `?.` passes what `.` passes, and the classic one takes no argument.
    'through `?.`': [{ 'Use.cs': ORDER + inClass(CLASSIC + BLOCK) + use('o?.Mix(3);') }, ['13 E::Mix@8'], ['13 E::Mix@5']],
    // Whatever the receiver is, the classic one takes no argument.
    'a receiver of unknown type': [{ 'Use.cs': ORDER + inClass(BLOCK + CLASSIC) + use('var q = Make(); q.Mix(3);') }, ['13 E::Mix@7'], ['13 E::Mix@9']],
    // The receiver is a value, and the classic one takes no argument.
    'a receiver named after the class': [{ 'Use.cs': ORDER + inClass(CLASSIC + BLOCK) + use('e.Mix(3);', 'Order e') }, ['13 E::Mix@8'], ['13 E::Mix@5']],
    // The receiver is a value, and the classic one takes no argument.
    'a receiver named after the class, the block first': [{ 'Use.cs': ORDER + inClass(BLOCK + CLASSIC) + use('e.Mix(3);', 'Order e') }, ['13 E::Mix@7'], ['13 E::Mix@9']],
    // An extension method of any class in scope that takes the call is called, and E's takes no argument.
    'another class': [{ 'Use.cs': ORDER + inClass(CLASSIC) + inClass(BLOCK, 'F') + use('o.Mix(3);') }, ['16 F::Mix@11'], ['16 E::Mix@5']],
    // An extension method of any class in scope that takes the call is called, and E's takes no argument.
    'another file': [{
      'Order.cs': ORDER, 'A.cs': `namespace App;\n${inClass(BLOCK, 'F')}`, 'B.cs': `namespace App;\n${inClass(CLASSIC)}`,
      'Use.cs': `namespace App;\n${use('o.Mix(3);')}`,
    }, ['4 F::Mix@6'], ['4 E::Mix@4']],
    // Each call goes to the one that takes what it passes.
    'another part of the class': [{
      'Order.cs': ORDER, 'A.cs': `namespace App;\n${inClass(BLOCK)}`, 'B.cs': `namespace App;\n${inClass(CLASSIC)}`,
      'Use.cs': `namespace App;\n${use('o.Mix(3); E.Mix(o);')}`,
    }, ['4 E::Mix@6', '4 E::Mix@4'], ['4 E::Mix@4', '4 E::Mix@4']],
    // Through the class the receiver is an argument, and the classic one takes no other.
    'through the class, with one argument more': [{ 'Use.cs': ORDER + inClass(CLASSIC + BLOCK) + use('E.Mix(o, 3);') }, ['13 E::Mix@8'], ['13 E::Mix@5']],
  };

  /** Files, and the links of `Use.cs` (or the only file), which are 0.23.5's. */
  const CASES: Record<string, [Record<string, string>, string[]]> = {
    'the same arity': [{ 'Use.cs': ORDER + inClass(CLASSIC_INT + BLOCK) + use('o.Mix(3);') }, ['13 E::Mix@5']],
    'through the class': [{ 'Use.cs': ORDER + inClass(BLOCK + CLASSIC) + use('E.Mix(o);') }, ['13 E::Mix@9']],
    'bare, in the class': [{ 'Use.cs': ORDER + inClass(`${CLASSIC}${BLOCK}    static void In(Order o) { Mix(o); }\n`) }, ['10 E::Mix@5']],
    'a static method, bare in the class': [{ 'Use.cs': ORDER + inClass(`${STATIC}${BLOCK}    static void In() { Mix(3); }\n`) }, ['10 E::Mix@5']],
    'a bare call through `using static`': [{
      'Order.cs': ORDER, 'A.cs': `namespace App;\n${inClass(BLOCK, 'F')}`, 'B.cs': `namespace App;\n${inClass(CLASSIC)}`,
      'Use.cs': `using static App.E;\nusing static App.F;\nnamespace App;\n${use('Mix(o);')}`,
    }, ['6 E::Mix@4']],
    'what a call returns': [{
      'Use.cs': `${ORDER}public class Leaf { public void Pay() { } }\npublic class Twig { public void Pay() { } }\n${inClass(`    extension(Order x)
    {
        public Twig Make(int n) => null;
    }
    public static Leaf Make(this Order o) => null;
    static void In(Order o) { Make(o).Pay(); }
`)}${use('E.Make(o).Pay();')}`,
    }, ['12 E::Make@11', '12 Leaf::Pay@3', '16 E::Make@11', '16 Leaf::Pay@3']],
    'a method group': [{ 'Use.cs': ORDER + inClass(`${BLOCK}${CLASSIC}    static void In() { Run(Mix); }\n`) + use('Run(E.Mix);') }, ['10 E::Mix@9', '14 E::Mix@9']],
    'an ordinary method, on a receiver of unknown type': [{
      'Use.cs': `${ORDER}public class Plain { public void Mix(int n) { } }\n${inClass(BLOCK)}${use('var q = Make(); q.Mix(3);')}`,
    }, ['13 Plain::Mix@3']],
    'a receiver named after the block\'s class, with arguments its member does not take': [{
      'Use.cs': ORDER + inClass(BLOCK, 'MarkTools') + inClass(CLASSIC) + use('var mark = Make(); mark.Mix();'),
    }, ['16 E::Mix@12']],
    'an ordinary method, on a receiver named after the block\'s class': [{
      'Use.cs': `${ORDER}public class Plain { public void Mix() { } }\n${inClass(BLOCK, 'MarkTools')}${use('var mark = Make(); mark.Mix();')}`,
    }, ['13 Plain::Mix@3']],
  };

  it.each(Object.keys(CASES))('is what a call links to, as before: %s', async (title) => {
    const [files, links] = CASES[title]!;
    expect((await linksOf(files))['Use.cs']).toEqual(links);
    expect((await linksOf(files, '0.23.5'))['Use.cs']).toEqual(links);
  });

  it.each(Object.keys(OF_THE_BLOCK))('gives way to the block\'s where only that takes the call: %s', async (title) => {
    const [files, links, before] = OF_THE_BLOCK[title]!;
    expect((await linksOf(files))['Use.cs']).toEqual(links);
    expect((await linksOf(files, '0.23.5'))['Use.cs']).toEqual(before);
  });

  it('is not what a bare call or a method group inside the block means', async () => {
    const links = await linksOf({
      'A.cs': `namespace App;\n${inClass('    public static void Read(this Order o, int n) { }\n')}`,
      'Use.cs': ORDER + inClass(`    extension(Order)
    {
        public static void Read(string path) => Read(path, 1, 2);
        public static void Read(string path, int from, int to) { }
        public static void All() { Run(Read); }
    }
`) + inClass(`    public static void Read(this Order o, int n) { }
    extension(Order)
    {
        public static void Read(string path) => Read(path, 1, 2);
        public static void Read(string path, int from, int to) { }
    }
`, 'F'),
    });
    expect(links['Use.cs']).toEqual(['7 E::Read@8', '9 E::Read@7', '17 F::Read@18']);
  });

  it('is no rival where it is the only method of the name, whatever type from outside the block extends, but on a value of another type', async () => {
    const links = await linksOf({
      'Use.cs': `namespace App;\n${inClass(`    extension(Order x)
    {
        public void A() { x.Send(); }
    }
    extension( HttpRequest x )
    {
        public void Send() { }
        public void B() { x.Send(); }
    }
`)}`,
    });
    // (`x` on line 6 is an Order, which has no extension method for an HttpRequest.)
    expect(links['Use.cs']).toEqual(['11 E::Send@10']);
  });

  it('is not what a receiver named after the block\'s class calls, when it is another class\'s', async () => {
    const links = await linksOf({
      'Use.cs': `${ORDER}public class Plain { private void Seen(int n) { } }\n${inClass(`    extension(Order x)
    {
        public bool Seen(int n, int m) => true;
    }
`, 'IMarkExtensions')}${use('var mark = Make(); mark.Seen(3, 4);')}`,
    });
    expect(links['Use.cs']).toEqual(['13 IMarkExtensions::Seen@8']);
  });

  it.each(['classic method', 'block'])('is what a Razor file\'s or a Visual Basic file\'s bare call links to, as before: the %s first', async (first) => {
    const files = {
      'E.cs': ORDER + inClass(first === 'block' ? BLOCK + CLASSIC : CLASSIC + BLOCK),
      'Use.razor': '@using static App.E\n@code {\n    void Go(Order o) { Mix(o); }\n}\n',
      'Use.vb': 'Imports App.E\nPublic Class U\n    Sub Go(o As Order)\n        Mix(o)\n    End Sub\nEnd Class\n',
    };
    const line = first === 'block' ? 9 : 5;
    for (const links of [await linksOf(files), await linksOf(files, '0.23.5')]) {
      expect(links['Use.razor']).toEqual([`3 E::Mix@${line}`]);
      expect(links['Use.vb']).toEqual([`4 E::Mix@${line}`]);
    }
  });
});
