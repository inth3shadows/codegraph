/**
 * What a C# 14 `extension(T x) { … }` block's members link to and are linked
 * from by the head recorded for them (src/extraction/csharp-head-record.ts):
 * the block's `x` has the type the head gives it, a member is read as the
 * extension method it is, and a sync sees a head that changed. Which method a
 * call means where a block's member has a namesake is in
 * csharp-extension-block-links.test.ts.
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-heads-'));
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

/** The edges of a kind from a file, `<line> <owner>::<name>@<line>`, with the target's file before its line when it is another. */
function edgesOf(cg: CodeGraph, file: string, kind = 'calls'): string[] {
  return cg.getNodesInFile(file)
    .flatMap((n) => cg.getOutgoingEdges(n.id))
    .filter((e) => e.kind === kind)
    .map((e) => {
      const to = cg.getNode(e.target)!;
      return `${e.line} ${to.qualifiedName.split('::').slice(-2).join('::')}@${to.filePath === file ? '' : `${to.filePath}:`}${to.startLine}`;
    })
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
}

const TYPES = `namespace App;
public class Order { public void Pay() { } }
public class Cart { public void Pay() { } }
`;
/** A static class of the given lines. */
const inClass = (body: string, name = 'E'): string => `public static class ${name}\n{\n${body}}\n`;
/** An `extension` block of the given members, a line each. */
const block = (receiver: string, ...members: string[]): string =>
  `    extension(${receiver})\n    {\n${members.map((m) => `        ${m}\n`).join('')}    }\n`;

describe('the `x` of an `extension` block has the type its head gives', () => {
  /** A file after TYPES (so from line 4 on), and its links. */
  const CASES: Record<string, [string, string[]]> = {
    'a keyword type, and the one method of the name is another class\'s':
      [`public class Vector { public void Normalize() { } }\n${inClass(block('string x', 'public void B() { x.Normalize(); }'))}`, []],
    'a library type, and the one method of the name is another class\'s':
      [`public class Worker { public void StopAsync() { } }\n${inClass(block('WebApplication app', 'public void B() { app.StopAsync(); }', 'public int C { get { app.StopAsync(); return 1; } }'))}`, []],
    'text in text with a brace, in a block before':
      [inClass(block('Order x', 'public string S() => $"{Name.Replace("{", "")}";') + block('Cart x', 'public void B() { x.Pay(); }')), ['12 Cart::Pay@3']],
    'a method named `extension` in the file':
      [`public class Q { void extension(Order o) { } }\n${inClass(block('Order x', 'public void A() { }') + block('Cart x', 'public void B() { x.Pay(); }'))}`, ['13 Cart::Pay@3']],
    'a brace in an attribute of the block':
      [inClass(block('Order x', 'public void A() { }') + block('Cart x', 'public void B() { x.Pay(); }').replace('extension', '[Text("{")] extension')), ['12 Cart::Pay@3']],
    'a static member has no `x`: the name is the class\'s own field':
      [inClass(`    static Cart x;\n${block('Order x', 'public static void A() { x.Pay(); }', 'public void B() { x.Pay(); }')}`), ['9 Cart::Pay@3', '10 Order::Pay@2']],
    'a property does not see a variable of the member above it':
      [inClass(`    static Order y;\n${block('Order x', 'public void A() { Cart y = null; y.Pay(); }', 'public int B { get { y.Pay(); return 1; } }')}`), ['9 Cart::Pay@3', '10 Order::Pay@2']],
    'a variable of a member\'s own':
      [inClass(block('Order x', 'public static void A() { Cart x = null; x.Pay(); }')), ['8 Cart::Pay@3']],
  };

  it.each(Object.keys(CASES))('%s', async (title) => {
    const [source, links] = CASES[title]!;
    expect(await withIndex({ 'A.cs': TYPES + source }, (cg) => edgesOf(cg, 'A.cs'))).toEqual(links);
  });
});

describe('a member of an `extension` block is read as the extension method it is', () => {
  const RUN = (call: string, parameters = 'Order o'): string => `public class Run { public void Go(${parameters}) { ${call} } }\n`;
  const CASES: Record<string, [string, string[]]> = {
    'on a receiver of the block\'s type, past another class\'s method':
      [`public class Boat { public void Ship(int n) { } }\n${inClass(block('Order o', 'public void Ship(int n) { }'))}${RUN('o.Ship(3);')}`, ['12 E::Ship@9']],
    'on a receiver that derives from the block\'s type':
      [`public class Big : Order { }\npublic class Boat { public void Ship(int n) { } }\n${inClass(block('Order o', 'public void Ship(int n) { }'))}${RUN('b.Ship(3);', 'Big b')}`, ['13 E::Ship@10']],
    'on a text, for a block on `string`':
      [`public class Bell { public void Shout(int n) { } }\n${inClass(block('string s', 'public void Shout(int n) { }'))}${RUN('"a".Shout(3);')}`, ['12 E::Shout@9']],
    'of two in a block, the one that takes the arguments, on a value and through the class':
      [inClass(block('Order o', 'public void Mix(int n) { }', 'public void Mix(string s, int n) { }')) + RUN('o.Mix("a", 1);\n E.Mix(o, 1);'),
        ['12 E::Mix@9', '13 E::Mix@8']],
    'through the class, past a static one of the name':
      [inClass(block('Order o', 'public static void Mix(int n) { }', 'public void Mix(string s) { }')) + RUN('E.Mix(o, "a");'), ['12 E::Mix@9']],
    'with the bounds of its block\'s type parameters':
      [inClass('    extension<T>(List<T> x) where T : notnull, Cart\n    {\n        public void B(T y) { y.Pay(); }\n    }\n'), ['8 Cart::Pay@3']],
    'of two in a block, from each other':
      [inClass(block('Order o', 'public void Mix(int n) => o.Mix(n, 1);', 'public void Mix(int n, int m) => o.Mix(n);')), ['8 E::Mix@9', '9 E::Mix@8']],
    'of two static ones in a block, from each other':
      [inClass(block('Order', 'public static void Make(int n) => Make(n, 1);', 'public static void Make(int n, int m) => Make(n);')), ['8 E::Make@9', '9 E::Make@8']],
    'a bare call inside the block means the classic method that takes it':
      [inClass(`${block('Order x', 'public void Mix(int n) { }', 'public void Z() { Mix(x); }')}    public static void Mix(this Order o) { }\n`), ['9 E::Mix@11']],
    'a bare call inside the block\'s member of that name does too':
      [inClass(`${block('Order x', 'public void Mix(int n) { Mix(x); }')}    public static void Mix(this Order o) { }\n`), ['8 E::Mix@10']],
  };

  it.each(Object.keys(CASES))('%s', async (title) => {
    const [source, links] = CASES[title]!;
    expect(await withIndex({ 'A.cs': TYPES + source }, (cg) => edgesOf(cg, 'A.cs'))).toEqual(links);
  });

  it('with the type parameters of its block, which are no project type', async () => {
    const files = { 'T.cs': 'namespace App;\npublic class T { }\n', 'A.cs': `namespace App;\n${inClass('    extension<T>(List<T> x)\n    {\n        public T First(T other) => default;\n    }\n')}` };
    expect(await withIndex(files, (cg) => edgesOf(cg, 'A.cs', 'references'))).toEqual([]);
  });

  it('and overrides nothing, nor is overridden: the overloads of a base class\'s method are', async () => {
    const source = `${TYPES}public class Base { public virtual void Ship(int n) { } public virtual void Ship(string s) { } }
public class Boat : Base { public override void Ship(int n) { } }
${inClass(block('Base b', 'public void Ship(int n, int m) { }', 'public void Ship(string s, int n) { }'))}`;
    const overrides = await withIndex({ 'A.cs': source }, (cg) => cg.getNodesInFile('A.cs')
      .flatMap((n) => cg.getOutgoingEdges(n.id))
      .filter((e) => e.metadata?.synthesizedBy === 'interface-impl')
      .map((e) => `${cg.getNode(e.source)!.qualifiedName} ${cg.getNode(e.target)!.qualifiedName}`));
    expect(overrides).toEqual(['App::Base::Ship App::Boat::Ship']);
  });
});

describe('a sync after an `extension` block changed', () => {
  const MIX = 'public void Mix(int n) { }';
  const CLASSIC = '    public static void Mix(this Order o, int n) { }\n';
  const file = (...classes: string[]): string => `namespace App;\n${classes.join('')}`;
  const use = (call: string, parameters = 'Order o, Cart c'): string => `namespace App;\npublic class Use { public void Go(${parameters}) { ${call} } }\n`;
  const UNTYPED = use('var q = Make(); q.Mix(3);');
  const PLAIN = file('public class Plain { public void Mix(int n) { } }\n');
  const BOTH = use('o.Mix(3); c.Mix(3);');

  /** The files, the edit, and what `Use.cs`, which it leaves alone, links to after it. */
  const CASES: Record<string, [Files, Files, string[]]> = {
    'a method moved into a block': [
      { 'E.cs': file(inClass(CLASSIC)), 'P.cs': PLAIN, 'Use.cs': UNTYPED },
      { 'E.cs': file(inClass(block('Order o', MIX))) },
      ['2 Plain::Mix@P.cs:2']],
    'a method moved out of a block': [
      { 'E.cs': file(inClass(block('Order o', MIX))), 'P.cs': PLAIN, 'Use.cs': UNTYPED },
      { 'E.cs': file(inClass(CLASSIC)) },
      []],
    'a class with a method of the name added beside the block\'s': [
      { 'E.cs': file(inClass(block('Order o', MIX), 'OrderTools')), 'Use.cs': use('var mailer = Make(); mailer.Mix(3);') },
      { 'E.cs': file(inClass(block('Order o', MIX), 'OrderTools'), 'public class Mailer { public void Mix(int n) { } }\n') },
      ['2 Mailer::Mix@E.cs:9']],
    'the block\'s class renamed': [
      { 'E.cs': file(inClass(block('Order o', MIX), 'Extras')), 'P.cs': PLAIN, 'Use.cs': use('var mark = Make(); mark.Mix(3);') },
      { 'E.cs': file(inClass(block('Order o', MIX), 'MarkTools')) },
      ['2 MarkTools::Mix@E.cs:6']],
    'the block put on another type': [
      { 'E.cs': file(inClass(block('Cart o', MIX))), 'P.cs': PLAIN, 'Use.cs': use('o.Mix(3);') },
      { 'E.cs': file(inClass(block('Order o', MIX))) },
      ['2 E::Mix@E.cs:6']],
    'two blocks that change places': [
      { 'E.cs': file(inClass(block('Order o', MIX) + block('Cart o', MIX))), 'Use.cs': BOTH },
      { 'E.cs': file(inClass(block('Cart o', MIX) + block('Order o', MIX))) },
      ['2 E::Mix@E.cs:10', '2 E::Mix@E.cs:6']],
    'two files that change their blocks': [
      { 'E.cs': file(inClass(block('Order o', MIX))), 'F.cs': file(inClass(block('Cart o', MIX), 'F')), 'Use.cs': BOTH },
      { 'E.cs': file(inClass(block('Cart o', MIX))), 'F.cs': file(inClass(block('Order o', MIX), 'F')) },
      ['2 E::Mix@E.cs:6', '2 F::Mix@F.cs:6']],
    'other parameters': [
      { 'E.cs': file(inClass(block('Order o', 'public void Mix(int n, int m) { }', MIX))), 'Use.cs': use('o.Mix(3);') },
      { 'E.cs': file(inClass(block('Order o', MIX, 'public void Mix(int n, int m) { }'))) },
      ['2 E::Mix@E.cs:6']],
    'a static member made an instance\'s': [
      { 'E.cs': file(inClass(block('Order o', 'public static void Mix(int n) { }'))), 'P.cs': PLAIN, 'Use.cs': use('o.Mix(3);') },
      { 'E.cs': file(inClass(block('Order o', MIX))) },
      ['2 E::Mix@E.cs:6']],
    'an instance member made static': [
      { 'E.cs': file(inClass(block('Order o', MIX))), 'P.cs': PLAIN, 'Use.cs': use('o.Mix(3);') },
      { 'E.cs': file(inClass(block('Order o', 'public static void Mix(int n) { }'))) },
      ['2 Plain::Mix@P.cs:2']],
    'a block put beside the classic method': [
      { 'E.cs': file(inClass('    public static void Mix(this Order o) { }\n')), 'Use.cs': use('E.Mix(o);') },
      { 'E.cs': file(inClass(`${block('Order o', MIX)}    public static void Mix(this Order o) { }\n`)) },
      ['2 E::Mix@E.cs:8']],
  };

  it.each(Object.keys(CASES))('links what a fresh index does: %s', async (title) => {
    const [files, edit, links] = CASES[title]!;
    const before = { 'Types.cs': TYPES, ...files };
    const after = { ...before, ...edit };
    const sorted = (cg: CodeGraph): string[] => edgesOf(cg, 'Use.cs').sort();
    const synced = await withIndex(before, async (cg, root) => {
      write(root, edit);
      await cg.sync();
      return sorted(cg);
    });
    expect(synced).toEqual(links);
    expect(await withIndex(after, sorted)).toEqual(links);
  });
});
