/**
 * A member of a C# 14 `extension(Order o) { … }` block and the classic
 * extension method the compiler makes of it are one method in two spellings,
 * so a call of it links alike in both. Each case here is written once, in
 * blocks, and indexed in both spellings, the lines the same. Where the links
 * differ, the case says by which rule of C# the block's are the right ones.
 *
 * Then the calls that say nothing of what they pass (in a file only grammar
 * 0.23.5 reads, or in Visual Basic), which link as if there were no block, and
 * a sync, which links what a fresh index does.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

type Files = Record<string, string>;

const write = (root: string, files: Files): void => {
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), content);
};

/** An index of `files` in a folder of its own, gone when `use` is done with it. */
async function withIndex<T>(files: Files, use: (cg: CodeGraph, root: string) => T | Promise<T>): Promise<T> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-twins-'));
  const saved = process.env.CODEGRAPH_CSHARP_GRAMMAR;
  delete process.env.CODEGRAPH_CSHARP_GRAMMAR;
  try {
    write(root, files);
    const cg = await CodeGraph.init(root, { index: true });
    try {
      return await use(cg, root);
    } finally {
      cg.close();
    }
  } finally {
    if (saved !== undefined) process.env.CODEGRAPH_CSHARP_GRAMMAR = saved;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The calls and method groups of a file, `<line> <owner>::<method>@<line>`. */
const linksOf = (file: string) => (cg: CodeGraph): string[] => cg.getNodesInFile(file)
  .flatMap((n) => cg.getOutgoingEdges(n.id))
  .filter((e) => e.kind === 'calls' || (e.kind === 'references' && cg.getNode(e.target)?.kind === 'method'))
  .sort((a, b) => a.line! - b.line! || a.column! - b.column!)
  .map((e) => {
    const to = cg.getNode(e.target)!;
    return `${e.line} ${to.qualifiedName.split('::').slice(-2).join('::')}@${to.startLine}`;
  });

/** A block of `receiver` with the members given, a line each. */
const block = (receiver: string, ...members: string[]): string =>
  `    extension(${receiver}) {\n${members.map((m) => `        ${m}\n`).join('')}    }\n`;
/** The same source with each block's members as the compiler writes them, on the same lines. */
const classic = (source: string): string => {
  let receiver = '';
  return source.split('\n').map((line) => {
    const opens = /^    extension(?:<\w+>)?\((.*)\) \{$/.exec(line);
    if (opens) receiver = opens[1]!;
    if (opens || (receiver && line === '    }')) {
      if (!opens) receiver = '';
      return '';
    }
    if (!receiver || line.includes(' static ')) return line;
    return line.replace('public ', 'public static ').replace(/\((?=(.))/, (_, next) => `(this ${receiver}${next === ')' ? '' : ', '}`);
  }).join('\n');
};
const inClass = (name: string, ...parts: string[]): string => `public static class ${name}\n{\n${parts.join('')}}\n`;
const method = (text: string): string => `    public static void ${text} { }\n`;
/** `Use.cs`: a method for each body given, the first on line 5. */
const use = (...bodies: string[]): string => `using Short = App.E;
namespace App;
public class Use
{
${bodies.map((body, i) => `    void U${i}(Order o, Cart c) { ${body} }\n`).join('')}}
`;
const TYPES = `namespace App;
public class Order { }
public class Cart : Order { }
public class Bell { }
`;

/** `E.cs` from its second line on, `Use.cs`, and the links of `Use.cs` and of `E.cs`. Where the classic spelling has others: those, and the rule by which the block's are right. */
type Twin = { e: string; use: string; links: string[]; inE?: string[]; classic?: { links: string[]; inE?: string[]; rule: string } };

const MIX = block('Order o', 'public void Mix(int n) { }', 'public void Mix(string s, int n) { }');

describe('a call links alike to a member of an `extension` block and to the classic method it is', () => {
  const TWINS: Record<string, Twin> = {
    'by the number of arguments, on a value, a derived one and through `?.`': {
      e: inClass('E', method('Mix(this Order o)'), MIX),
      use: use('o.Mix(); o.Mix(3); o.Mix("a", 3);', 'c.Mix(3);', 'o?.Mix("a", 3);'),
      links: ['5 E::Mix@4', '5 E::Mix@6', '5 E::Mix@7', '6 E::Mix@6', '7 E::Mix@7'],
    },
    'by `out` and `ref`': {
      e: inClass('E', block('Order o', 'public void Grab(int a, int b) { }', 'public void Grab(int a, out int b) { b = 0; }', 'public void Grab(ref int a, int b) { }')),
      use: use('o.Grab(1, out var z); o.Grab(1, 2); o.Grab(ref k, 2);'),
      links: ['5 E::Grab@6', '5 E::Grab@5', '5 E::Grab@7'],
    },
    'by the names of its arguments': {
      e: inClass('E', block('Order o', 'public void Look(int n) { }', 'public void Look(string text) { }')),
      use: use('o.Look(text: "a"); o.Look(n: 3);'),
      links: ['5 E::Look@6', '5 E::Look@5'],
    },
    'a text that fits no character or number, given by name or not': {
      e: inClass('E', block('Order o', 'public void Tag(char c) { }', 'public void Tag(string s) { }'), block('Order o', 'public void Count(int n, int m) { }', 'public void Count(int n, string s) { }')),
      use: use('o.Tag("a"); o.Tag(\'a\');', 'o.Count(3, "a"); o.Count(s: "a", n: 3);'),
      links: ['5 E::Tag@6', '5 E::Tag@5', '6 E::Count@10', '6 E::Count@10'],
      classic: {
        links: ['5 E::Tag@5', '5 E::Tag@5', '6 E::Count@9', '6 E::Count@10'],
        rule: 'a string converts to no char or int, and a char to no string',
      },
    },
    'a UTF-8 text, which is no string': {
      e: inClass('E', block('Order o', 'public void Write(string s) { }', 'public void Write(ReadOnlySpan<byte> s) { }')),
      use: use('o.Write("a"u8); o.Write("a");'),
      links: ['5 E::Write@6', '5 E::Write@5'],
      classic: { links: ['5 E::Write@5', '5 E::Write@5'], rule: '`"a"u8` is a ReadOnlySpan<byte>' },
    },
    'past brackets, commas and quotes in a text': {
      e: inClass('E', MIX),
      use: use('o.Mix("(", 3);', 'o.Mix("a, \\"b", 3);', 'o.Mix($"{(1, 2)}", 3);'),
      links: ['5 E::Mix@6', '6 E::Mix@6', '7 E::Mix@6'],
      classic: { links: ['5 E::Mix@5', '6 E::Mix@6', '7 E::Mix@6'], rule: 'a bracket in a text opens nothing' },
    },
    'past a default value that holds a bracket, a quote or a comma': {
      e: inClass('E', block('Order o', 'public void Wrap(string open = "(") { }', 'public void Cut(char c = \')\', int n = 0) { }',
        'public void Save(string path = @"C:\\", int n = 0) { }', 'public void Fill(int a = 1 << 2, string s = "a, b", int n = 0) { }')),
      use: use('o.Wrap(); E.Wrap(o);', 'o.Cut(\'c\', 3);', 'o.Save("a", 3);', 'o.Fill(1, "a", 3);'),
      links: ['5 E::Wrap@5', '5 E::Wrap@5', '6 E::Cut@6', '7 E::Save@7', '8 E::Fill@8'],
    },
    'through the class': {
      e: inClass('E', method('Mix(this Order o)'), MIX),
      use: use('E.Mix(o); E.Mix(o, 3); E.Mix(o, "a", 3);'),
      links: ['5 E::Mix@4', '5 E::Mix@6', '5 E::Mix@7'],
    },
    'through a `using` alias of the class': {
      e: inClass('E', method('Mix(this Order o)'), MIX),
      use: use('Short.Mix(o);', 'Short.Mix(o, 3);', 'Short.Mix(o, "a", 3);'),
      links: ['5 E::Mix@4', '6 E::Mix@6', '7 E::Mix@7'],
      classic: { links: ['5 E::Mix@6', '6 E::Mix@7'], rule: '`Short` is the class, so the receiver is the first argument' },
    },
    'through the class, a static member': {
      e: inClass('E', block('Order', 'public static void Make(int n) { }', 'public static void Make(int n, int m) { }')),
      use: use('E.Make(3); E.Make(3, 4); Short.Make(3, 4);'),
      links: ['5 E::Make@5', '5 E::Make@6', '5 E::Make@6'],
    },
    'on the type its block is for, a static member': {
      e: inClass('E', block('Order', 'public static void Make(int n) { }', 'public static void Make(int n, int m) { }'), block('Bell', 'public static void Make(string s) { }', 'public static void Ring() { }')),
      use: use('Order.Make(3, 4); Bell.Make("a");', 'Cart.Make(3);', 'Bell.Ring(); Order.Ring();'),
      links: ['5 E::Make@6', '5 E::Make@9', '6 E::Make@5', '7 E::Ring@10'],
      classic: { links: ['7 E::Ring@10', '7 E::Ring@10'], rule: 'a static member of a block is one of the type, and of a type that derives from it' },
    },
    'on any type, a static member of a block for its own type parameter': {
      e: inClass('E', block('T', 'public static void Free(int n) { }', 'public static void Free(int n, int m) { }').replace('extension', 'extension<T>')),
      use: use('Bell.Free(3);', 'Cart.Free(3, 4);'),
      links: ['5 E::Free@5', '6 E::Free@6'],
      classic: { links: [], rule: 'a static member of a block is one of the type, here of any' },
    },
    'on a receiver nothing types, by what it passes': {
      e: inClass('E', method('Mix(this Order o)'), block('Order o', 'public void Mix(int n) { }')),
      use: use('var q = Lib.Get(); q.Mix(3);', 'var q = Lib.Get(); q.Mix();'),
      links: ['5 E::Mix@6', '6 E::Mix@4'],
      classic: { links: [], rule: 'a call is never one of a method that takes another number of arguments' },
    },
    'on such a receiver, when a class\'s own method takes it too': {
      e: `${inClass('E', block('Order o', 'public void Mix(int n) { }'))}public class Plain { public void Mix(int n) { } }\n`,
      use: use('var plain = Lib.Get(); plain.Mix(3);'),
      links: ['5 Plain::Mix@8'],
    },
    'on such a receiver, when none takes it': {
      e: `${inClass('E', block('Order o', 'public void Mix(int n) { }'))}public class Plain { public void Mix() { } }\n`,
      use: use('var q = Lib.Get(); q.Mix("a", 2);'),
      links: ['5 Plain::Mix@8'],
      classic: { links: [], rule: 'none: no method here takes two, and it links as if no block were there' },
    },
    'when none of the class takes it': {
      e: inClass('E', method('Mix(this Order o)'), block('Order o', 'public void Mix(int n) { }')),
      use: use('o.Mix(1, 2, 3);'),
      links: ['5 E::Mix@4'],
      classic: { links: [], rule: 'none: C# compiles no such call, and it links as if no block were there' },
    },
    'from a method of its own name': {
      e: inClass('E', block('Order o', 'public void Mix(int n) { o.Mix(); E.Mix(o, "a", n); Mix(o); }', 'public void Mix(string s, int n) { o.Mix(n); }'), method('Mix(this Order o)')),
      use: use(''),
      links: [],
      inE: ['5 E::Mix@8', '5 E::Mix@6', '5 E::Mix@8', '6 E::Mix@5'],
    },
    'from a block\'s method of its name, on a receiver named after that block\'s class': {
      e: `${inClass('OrderTools', block('Cart b', 'public void Mix(int n) { var order = Find(b); order.Mix(n); }'))}${inClass('E', method('Mix(this Order o, int n)'))}`,
      use: use(''),
      links: [],
      inE: ['5 E::Mix@10'],
      classic: { links: [], rule: 'a member that hands on a call of its own name means another method' },
    },
    'bare, in a block that declares another': {
      e: inClass('E', block('Order x', 'public void Mix(int n) { }', 'public void Z() { Mix(x); }'), method('Mix(this Order o)')),
      use: use(''),
      links: [],
      inE: ['6 E::Mix@8'],
    },
    'as a method group': {
      e: inClass('E', block('Order o', 'public void Mix(int n) { }'), method('Mix(this Order o)')),
      use: use('Run(E.Mix);'),
      links: ['5 E::Mix@7'],
      classic: { links: [], rule: 'either can be meant, by the delegate\'s type: it links as if no block were there' },
    },
    'among more than 500 methods of its name': {
      e: `${Array.from({ length: 260 }, (_, i) => `public class T${i} { }\n`).join('')}${inClass('E', ...Array.from({ length: 260 }, (_, i) => method(`Mix(this T${i} o)`) + block(`T${i} o`, 'public void Mix(int n) { }')))}`,
      use: use('T0 a = null; a.Mix(); a.Mix(3);', 'T259 b = null; b.Mix(); b.Mix(3);'),
      links: ['5 E::Mix@264', '5 E::Mix@266', '6 E::Mix@1300', '6 E::Mix@1302'],
    },
  };

  it.each(Object.keys(TWINS))('%s', async (title) => {
    const { e, use: calls, links, inE = [], classic: old } = TWINS[title]!;
    const files = { 'Types.cs': TYPES, 'E.cs': `namespace App;\n${e}`, 'Use.cs': calls };
    const both = (cg: CodeGraph): string[][] => [linksOf('Use.cs')(cg), linksOf('E.cs')(cg)];
    expect(await withIndex(files, both), old?.rule).toEqual([links, inE]);
    expect(await withIndex({ ...files, 'E.cs': classic(files['E.cs']) }, both)).toEqual(old ? [old.links, old.inE ?? []] : [links, inE]);
  });
});

describe('a call that no lookup by type or class answers', () => {
  const TOOLS = `namespace App;
${inClass('E', block('Order o', 'public void Mix(int n) { }', 'public void Track(int a, int b) { }', 'public void Only(int n) { }'), method('Mix(this Order o)'))}${inClass('Log', block('Order o', 'public void Warn(int n) { }'))}${inClass('MarkTools', block('Order o', 'public void Weigh(int n) { }'))}public class Scale { public void Weigh(string a, string b, string c) { } }
`; // E::Mix@5, Track@6, Only@7, the classic Mix@9, Log::Warn@14, MarkTools::Weigh@20, Scale::Weigh@23

  it('is of a block\'s member only when that takes it: a receiver named after the class, and a name alone', async () => {
    const calls = `using static App.E;
namespace App;
public class Use : Lib.Widget
{
    void A() { var log = Lib.Get(); log.Warn("x"); log.Warn(3); }
    void B() { markTools.Weigh("a", "b", "c"); }
    void C() { markTools.Weigh(3); }
    void D() { Track("x"); }
    void E(Order o) { Track(o, 1, 2); }
}
`;
    expect(await withIndex({ 'Types.cs': TYPES, 'E.cs': TOOLS, 'Use.cs': calls }, linksOf('Use.cs')))
      .toEqual(['5 Log::Warn@14', '6 Scale::Weigh@23', '7 MarkTools::Weigh@20', '9 E::Track@6']);
  });

  it('is told by what it passes in a Razor file as well', async () => {
    const page = `@using App
@using static App.E
@code {
    void Go(Order o) {
        Mix(o, 3);
        Mix(o);
        Track("x");
        Track(o, 1, 2);
    }
}
`;
    expect(await withIndex({ 'Types.cs': TYPES, 'E.cs': TOOLS, 'Page.razor': page }, linksOf('Page.razor')))
      .toEqual(['5 E::Mix@5', '6 E::Mix@9', '8 E::Track@6']);
  });

  /** A directive between two arguments keeps the whole file from the newer grammar. */
  const OLD = `using static App.E;
namespace App;
public class Old : Lib.Widget
{
    int P(int a, int b) { return 0; }
    void Bad() { var k = P(1,
#if NET8_0
        2
#else
        3
#endif
    ); }
    void A(Order o) { o.Mix(3); o.Mix(); E.Mix(o, 3); }
    void B(Order o) { o.Only(3); E.Only(o, 3); Only(o, 3); }
    void C() { var log = Lib.Get(); log.Warn(3); }
    void D() { markTools.Weigh(3); }
    void E1() { Track("x"); }
}
`;
  const VB = `Imports App.E
Public Class V
  Inherits Lib.Widget
  Public Sub A(o As Order)
    Mix(o)
    Only(o, 3)
    Track("x")
    o.Mix(3)
    E.Only(o, 3)
  End Sub
End Class
`;
  it('links as if no block were there when its arguments are not recorded: in a file the older grammar reads, in Visual Basic', async () => {
    const both = (cg: CodeGraph): string[][] => [linksOf('Old.cs')(cg), linksOf('V.vb')(cg)];
    const files = { 'Types.cs': TYPES, 'E.cs': TOOLS, 'Old.cs': OLD, 'V.vb': VB };
    const links = await withIndex(files, both);
    expect(links).toEqual([['6 Old::P@5', '13 E::Mix@9', '13 E::Mix@9', '13 E::Mix@9', '16 Scale::Weigh@23'], ['5 E::Mix@9']]);
    const blockless = TOOLS.replace(/^    extension\(.*\{\n(?: {8}.*\n)*    \}$/gm, (text) => text.replace(/[^\n]/g, ''));
    expect(await withIndex({ ...files, 'E.cs': blockless }, both)).toEqual(links);
  });
});

describe('a sync links what a fresh index does', () => {
  const one = 'public void Mix(int n) { }';
  const two = 'public void Mix(int n, int m) { }';
  const inE = (...parts: string[]): string => `namespace App;\n${inClass('E', ...parts)}`;
  const RAZOR = '@using static App.E\n@code {\n    void Go(Order o) { Mix(o, 3); }\n}\n';
  const OLD = 'namespace App;\npublic class Old\n{\n    void Go(Order o) { o.Mix(3); Run(1,\n#if A\n        2\n#else\n        3\n#endif\n    ); }\n}\n';

  /** The caller's file, which is left alone, `E.cs` before and after the edit, and the caller's links after each. */
  const CASES: Record<string, [Files, string, string, string[], string[]]> = {
    'for a Razor caller, when its method moves in the block': [{ 'Use.razor': RAZOR }, inE(block('Order o', one, two)), inE(block('Order o', two, one)), ['3 E::Mix@5'], ['3 E::Mix@6']],
    'for a Razor caller, when its method takes another argument': [{ 'Use.razor': RAZOR }, inE(block('Order o', one)), inE(block('Order o', two)), ['3 E::Mix@5'], []],
    'for a caller the older grammar reads, when a classic method moves into a block': [{ 'Use.cs': OLD }, inE(method('Mix(this Order o, int n)')), inE(block('Order o', one)), ['4 E::Mix@4'], []],
    'for a caller the older grammar reads, when a method moves out of its block': [{ 'Use.cs': OLD }, inE(block('Order o', one)), inE(method('Mix(this Order o, int n)')), [], ['4 E::Mix@4']],
    'when a block is added beside a classic overload': [{ 'Use.cs': use('o.Mix(3);') }, inE(method('Mix(this Order o)')), inE(method('Mix(this Order o)'), block('Order o', one)), ['5 E::Mix@4'], ['5 E::Mix@6']],
    'when a block is removed from beside a classic overload': [{ 'Use.cs': use('o.Mix(3);') }, inE(method('Mix(this Order o)'), block('Order o', one)), inE(method('Mix(this Order o)')), ['5 E::Mix@6'], ['5 E::Mix@4']],
  };

  it.each(Object.keys(CASES))('%s', async (title) => {
    const [caller, before, after, was, is] = CASES[title]!;
    const links = linksOf(Object.keys(caller)[0]!);
    const files = { 'Types.cs': TYPES, ...caller };
    await withIndex({ ...files, 'E.cs': before }, async (cg, root) => {
      expect(links(cg)).toEqual(was);
      write(root, { 'E.cs': after });
      await cg.sync();
      expect(links(cg)).toEqual(is);
    });
    expect(await withIndex({ ...files, 'E.cs': after }, links)).toEqual(is);
  });
});
