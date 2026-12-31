/**
 * C# `?.` in every place it is written, and code tree-sitter-c-sharp 0.23.5
 * misreads, with the newer grammar (docs/grammars/tree-sitter-c-sharp.md).
 *
 * 0.23.5 reads `a?.B(1)` as a call of `a?.B`; the newer one reads it as C#'s own
 * grammar does: an access on `a` whose other side is the call `.B(1)`, so the
 * call's node holds neither the receiver nor the place the expression starts.
 * tree-sitter.ts puts the two together again. The table below is what 0.23.5
 * records and links for each form: the name a call is recorded under, where the
 * call starts, and the definition it links to. Each case runs with both.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { extractFromSource } from '../src/extraction';
import { getNewerCsharpParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import type { ExtractionResult, Language } from '../src/types';

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_CSHARP_GRAMMAR'] as const;

interface Form {
  /** The method, field or property the form is written in, first word its name. */
  name: string;
  code: string;
  /** Each call: the name it is recorded under, and the source its position is at. */
  calls: Array<[recorded: string, at: string]>;
  /** The methods the calls link to. */
  links: string[];
}

const LIBRARY = `using System;
using System.Threading.Tasks;
namespace N;
public class Svc
{
    public Svc? Child { get; set; }
    public Action? Handler;
    public int V { get; set; }
    public event Action? Ev;
    public int Run(int x) { return x; }
    public Svc Next() { return this; }
    public Task<int> Later() { return null!; }
    public T Make<T>(int x) { return default!; }
    public static Svc Create() { return new Svc(); }
}
public class Other
{
    public int Run(int x) { return x; }
    public Other Next() { return this; }
}
`;

const FORMS: Form[] = [
  { name: 'Plain', code: 'void Plain() { _svc.Run(1); }', calls: [['_svc.Run', '_svc.Run(1)']], links: ['Svc::Run'] },
  { name: 'Field', code: 'void Field() { _svc?.Run(1); }', calls: [['_svc.Run', '_svc?.Run(1)']], links: ['Svc::Run'] },
  { name: 'ThisField', code: 'void ThisField() { this._svc?.Run(1); }', calls: [['this._svc.Run', 'this._svc?.Run(1)']], links: ['Svc::Run'] },
  { name: 'Property', code: 'void Property() { Prop?.Run(1); }', calls: [['Prop.Run', 'Prop?.Run(1)']], links: ['Svc::Run'] },
  { name: 'Param', code: 'void Param(Svc? s) { s?.Run(1); }', calls: [['s.Run', 's?.Run(1)']], links: ['Svc::Run'] },
  { name: 'Local', code: 'void Local() { var s = new Svc(); s?.Run(1); }', calls: [['s.Run', 's?.Run(1)']], links: ['Svc::Run'] },
  { name: 'TypedLocal', code: 'void TypedLocal() { Svc? s = null; s?.Run(1); }', calls: [['s.Run', 's?.Run(1)']], links: ['Svc::Run'] },
  { name: 'CallArg', code: 'void CallArg(Svc? s) { s?.Run(Helper()); }', calls: [['s.Run', 's?.Run(Helper())'], ['Helper', 'Helper())']], links: ['Svc::Run', 'User::Helper'] },
  { name: 'NestedArg', code: 'void NestedArg(Svc? s, Svc? t) { s?.Run(t?.Run(Helper())); }', calls: [['s.Run', 's?.Run(t'], ['t.Run', 't?.Run(H'], ['Helper', 'Helper()']], links: ['Svc::Run', 'Svc::Run', 'User::Helper'] },
  { name: 'Chain', code: 'void Chain() { _svc?.Next().Run(2); }', calls: [['_svc.Next().Run', '_svc?.Next()'], ['_svc.Next', '_svc?.Next()']], links: ['Svc::Next'] },
  { name: 'CondChain', code: 'void CondChain() { _svc?.Next()?.Run(2); }', calls: [['_svc.Next().Run', '_svc?.Next()?'], ['_svc.Next', '_svc?.Next()?']], links: ['Svc::Next'] },
  { name: 'LongChain', code: 'void LongChain() { _svc?.Next().Next()?.Next().Run(2); }', calls: [['_svc.Next', '_svc?.'], ['_svc.Next().Next', '_svc?.'], ['_svc.Next().Next().Next', '_svc?.'], ['_svc.Next().Next().Next().Run', '_svc?.']], links: ['Svc::Next'] },
  { name: 'MemberPath', code: 'void MemberPath() { _svc?.Child.Run(1); }', calls: [['_svc.Child.Run', '_svc?.Child']], links: [] },
  { name: 'CondMemberPath', code: 'void CondMemberPath() { _svc?.Child?.Run(1); }', calls: [['_svc.Child.Run', '_svc?.Child']], links: [] },
  { name: 'Element', code: 'void Element() { _many?[0].Run(1); }', calls: [['_many?[0].Run', '_many?[0]']], links: [] },
  { name: 'ElementArg', code: 'void ElementArg() { _many?[Helper()].Run(1); }', calls: [['_many?[Helper()].Run', '_many?['], ['Helper', 'Helper()]']], links: ['User::Helper'] },
  { name: 'ElementCond', code: 'void ElementCond() { _many?[0]?.Run(1); }', calls: [['_many?[0].Run', '_many?[0]?']], links: [] },
  { name: 'Bang', code: 'void Bang() { _svc?.Next()!.Run(1); }', calls: [['_svc.Next().Run', '_svc?.Next()!'], ['_svc.Next', '_svc?.Next()!']], links: ['Svc::Next'] },
  { name: 'Generic', code: 'void Generic() { _svc?.Make<Svc>(1); }', calls: [['_svc.Make<Svc>', '_svc?.Make']], links: [] },
  { name: 'StaticHead', code: 'void StaticHead() { Svc.Create()?.Run(1); }', calls: [['Svc.Create().Run', 'Svc.Create()?'], ['Svc.Create', 'Svc.Create()?']], links: ['Svc::Create', 'Svc::Run'] },
  { name: 'NewHead', code: 'void NewHead() { new Svc()?.Run(1); }', calls: [['new Svc().Run', 'new Svc()?']], links: ['Svc::Run'] },
  { name: 'Paren', code: 'void Paren() { (_svc?.Next())?.Run(1); }', calls: [['(_svc.Next()).Run', '(_svc?'], ['_svc.Next', '_svc?.Next())']], links: ['Svc::Next'] },
  { name: 'AsArg', code: 'void AsArg(Svc? s) { Take(s?.Run(1) ?? 0); }', calls: [['Take', 'Take(s'], ['s.Run', 's?.Run(1) ??']], links: ['Svc::Run', 'User::Take'] },
  { name: 'Assign', code: 'void Assign(Svc? s) { _n = s?.Run(1) ?? 0; }', calls: [['s.Run', 's?.Run(1) ??']], links: ['Svc::Run'] },
  { name: 'Declare', code: 'void Declare(Svc? s) { var r = s?.Run(1); }', calls: [['s.Run', 's?.Run(1)']], links: ['Svc::Run'] },
  { name: 'Return', code: 'int Return(Svc? s) { return s?.Run(1) ?? 0; }', calls: [['s.Run', 's?.Run(1) ??']], links: ['Svc::Run'] },
  { name: 'Arrow', code: 'int? Arrow(Svc? s) => s?.Run(1);', calls: [['s.Run', 's?.Run(1)']], links: ['Svc::Run'] },
  { name: 'Getter', code: 'int? Getter => _svc?.Run(1);', calls: [['_svc.Run', '_svc?.Run(1)']], links: ['Svc::Run'] },
  { name: '_made', code: 'int? _made = Svc.Create()?.Run(1);', calls: [['Svc.Create().Run', 'Svc.Create()?'], ['Svc.Create', 'Svc.Create()?']], links: ['Svc::Create', 'Svc::Run'] },
  { name: 'Lambda', code: 'void Lambda(Svc? s) { Action a = () => s?.Run(1); }', calls: [['s.Run', 's?.Run(1)']], links: ['Svc::Run'] },
  { name: 'Condition', code: 'void Condition(Svc? s) { if (s?.Run(1) > 0) { Helper(); } }', calls: [['s.Run', 's?.Run(1)'], ['Helper', 'Helper()']], links: ['Svc::Run', 'User::Helper'] },
  { name: 'Interpolated', code: 'void Interpolated(Svc? s) { var t = $"{s?.Run(1)}"; }', calls: [['s.Run', 's?.Run(1)']], links: ['Svc::Run'] },
  { name: 'Broken', code: 'void Broken(Svc? s) { s?\n            .Run(1); }', calls: [['s?\n            .Run', 's?']], links: [] },
  { name: 'Delegate', code: 'void Delegate() { _svc?.Handler?.Invoke(); }', calls: [['_svc.Handler.Invoke', '_svc?.Handler?']], links: [] },
];

const USER = `namespace N;
public class User
{
    private Svc? _svc = new Svc();
    private Svc? Prop { get; set; }
    private Svc[]? _many;
    private int _n;
    public int Helper() { return 1; }
    public int Take(int x) { return x; }
${FORMS.map((f) => `    public ${f.code}`).join('\n')}
}
`;

/** What 0.23.5 cannot read (an ERROR node, or a call under a wrong name), and what it loses by it. */
const MISREAD = `namespace N;
public class Mis
{
    bool async; E c;
    public System.Threading.Tasks.Task Go() { return null; }
    public (int, int) F() { return (1, 2); }
    public int H(int x) { return x; }
    public async System.Threading.Tasks.Task If() { if (async) await Go(); }
    public async System.Threading.Tasks.Task Aw(Mis? m) { await m?.Go(); }
    public void Decon() { var (a, b) = F(); H(a); }
    public void Decon2() { (int a, var b) = F(); H(a); }
    public void Cast() { var y = (E)c.F<E>(1); }
    public void RefLambda() { D g = (ref x) => H(x); }
    public void Set(Mis? m) { m?.V = H(3); }
    public void Subscribe(Mis? m) { m?.Ev += After; }
    public int V { get; set; }
    public event System.Action Ev;
    public void After() { }
}
public delegate int D(ref int x);
public class E { public object F<T>(int x) { return null; } }
`;

const GRAMMARS = ['newer', '0.23.5'] as const;
type Grammar = (typeof GRAMMARS)[number];

/** Runs `run` with C# read by the newer grammar where it can, or by 0.23.5 alone. */
async function withGrammar<T>(grammar: Grammar, run: () => Promise<T> | T): Promise<T> {
  const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
  process.env.CODEGRAPH_KERNEL = '0';
  if (grammar === 'newer') delete process.env.CODEGRAPH_CSHARP_GRAMMAR;
  else process.env.CODEGRAPH_CSHARP_GRAMMAR = grammar;
  try {
    return await run();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function extract(grammar: Grammar, file: string, source: string, language: Language = 'csharp'): Promise<ExtractionResult> {
  return withGrammar(grammar, () => extractFromSource(file, source, language));
}

/** The newer grammar reads `source` without an error, so a case does not pass by falling back to 0.23.5. */
function expectReadByNewer(source: string): void {
  const tree = getNewerCsharpParser()!.parse(source)!;
  expect(tree.rootNode.hasError, 'the newer grammar reads it cleanly').toBe(false);
  tree.delete();
}

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['csharp', 'razor']);
});

/** The source from a call's recorded position on, `length` characters of it. */
function sourceAt(source: string, line: number, column: number, length: number): string {
  const lines = source.split('\n');
  return lines.slice(line - 1).join('\n').slice(column, column + length);
}

describe.each(GRAMMARS)('C# `?.` forms are recorded alike (%s)', (grammar) => {
  let result: ExtractionResult;
  beforeAll(async () => {
    expectReadByNewer(USER);
    result = await extract(grammar, 'User.cs', USER);
  });

  it.each(FORMS)('$name', ({ name, calls }) => {
    const owner = result.nodes.find((n) => n.name === name && n.kind !== 'file' && n.kind !== 'class')!;
    const recorded = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls' && r.fromNodeId === owner.id);
    expect(recorded.map((r) => r.referenceName).sort()).toEqual(calls.map(([n]) => n).sort());
    for (const [callee, at] of calls) {
      const places = recorded.filter((r) => r.referenceName === callee).map((r) => sourceAt(USER, r.line, r.column, at.length));
      expect(places, callee).toContain(at);
    }
  });

  it('with CRLF line ends, the same calls at the same places', async () => {
    const crlf = await extract(grammar, 'User.cs', USER.replace(/\n/g, '\r\n'));
    const calls = (r: ExtractionResult) => r.unresolvedReferences.filter((u) => u.referenceKind === 'calls')
      .map((u) => `${u.referenceName.replace(/\s+/g, ' ')} ${u.line}:${u.column}`).sort();
    expect(calls(crlf)).toEqual(calls(result));
  });
});

describe.each(GRAMMARS)('Razor `@code` and `@functions` read `?.` alike (%s)', (grammar) => {
  it.each([
    ['Page.razor', '@page "/p"\n@code {\n    private Svc? _s;\n    private void A(Svc? s) { s?.Run(1); }\n    private int B() { return _s?.Next().Run(2) ?? 0; }\n}\n'],
    ['View.cshtml', '@functions {\n    private Svc? _s;\n    public void A(Svc? s) { s?.Run(1); }\n    public int B() { return _s?.Next().Run(2) ?? 0; }\n}\n<p>x</p>\n'],
  ])('%s', async (file, source) => {
    const result = await extract(grammar, file, source, 'razor');
    const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls')
      .map((r) => `${r.referenceName} <- ${sourceAt(source, r.line, r.column, 6)}`).sort();
    expect(calls).toEqual(['_s.Next <- _s?.Ne', '_s.Next().Run <- _s?.Ne', 's.Run <- s?.Run']);
  });
});

describe.each(GRAMMARS)('C# `?.` calls link alike (%s)', (grammar) => {
  let root = '';
  let cg: CodeGraph;
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-condforms-'));
    fs.writeFileSync(path.join(root, 'App.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n');
    fs.writeFileSync(path.join(root, 'Library.cs'), LIBRARY);
    fs.writeFileSync(path.join(root, 'User.cs'), USER);
    fs.writeFileSync(path.join(root, 'Mis.cs'), MISREAD);
    cg = await withGrammar(grammar, () => CodeGraph.init(root, { index: true }));
  }, 60_000);
  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  /** The project's methods the symbol calls, one entry a call site. */
  function called(file: string, name: string): string[] {
    const from = cg.getNodesInFile(file).find((n) => n.name === name && n.kind !== 'file' && n.kind !== 'class')!;
    return cg.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls')
      .map((e) => cg.getNode(e.target)!.qualifiedName.replace(/^N::/, '')).sort();
  }

  it.each(FORMS)('$name', ({ name, links }) => {
    expect(called('User.cs', name)).toEqual([...links].sort());
  });

  // What 0.23.5 loses by misreading it.
  it.skipIf(grammar !== 'newer').each([
    ['If', '`if (async) await …`', ['Mis::Go']],
    ['Aw', '`await a?.B()`', ['Mis::Go']],
    ['Decon', '`var (a, b) = F()`', ['Mis::F', 'Mis::H']],
    ['Decon2', '`(int a, var b) = F()`', ['Mis::F', 'Mis::H']],
    ['RefLambda', '`(ref x) => H(x)`', ['Mis::H']],
    ['Set', '`a?.V = H(3)`', ['Mis::H']],
  ])('%s: %s links its calls', (name, _form, links) => {
    expect(called('Mis.cs', name)).toEqual(links);
  });

  it.skipIf(grammar !== 'newer')('`a?.Ev += After` refers to the handler', () => {
    const from = cg.getNodesInFile('Mis.cs').find((n) => n.name === 'Subscribe')!;
    const to = cg.getOutgoingEdges(from.id).map((e) => cg.getNode(e.target)!.qualifiedName);
    expect(to).toContain('N::Mis::After');
  });
});

describe('C# 0.23.5 misreads', () => {
  it('`(E)c.F<E>(1)` is a cast of a call, and every member after these forms is its class\'s', async () => {
    expectReadByNewer(MISREAD);
    const result = await extract('newer', 'Mis.cs', MISREAD);
    const cast = result.nodes.find((n) => n.name === 'Cast')!;
    const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls' && r.fromNodeId === cast.id);
    expect(calls.map((r) => r.referenceName)).toEqual(['c.F<E>']);
    expect(result.nodes.filter((n) => n.qualifiedName.startsWith('N::Mis::')).map((n) => `${n.kind} ${n.name}`)).toEqual([
      'field async', 'field c', 'method Go', 'method F', 'method H', 'method If', 'method Aw', 'method Decon', 'method Decon2',
      'method Cast', 'method RefLambda', 'method Set', 'method Subscribe', 'property V', 'method After',
    ]);
  });
});

describe('what the newer grammar moved in the tree and the graph keeps', () => {
  it.each([['LF', '\n'], ['CRLF', '\r\n']])('a file-scoped namespace is its own line, and a `///` run one docstring (%s)', async (_n, eol) => {
    const source = [
      'using System;', '  namespace A.B; // why', '/// <summary>One</summary>', '/// <remarks>two</remarks>', 'public class C', '{',
      '    /// <summary>', '    /// Three', '    /// </summary>', '    // plain', '    public void M() { }', '}', '',
    ].join(eol);
    expectReadByNewer(source);
    const result = await extract('newer', 'C.cs', source);
    const ns = result.nodes.find((n) => n.kind === 'namespace')!;
    expect([ns.name, ns.startLine, ns.startColumn, ns.endLine, ns.endColumn]).toEqual(['A.B', 2, 2, 2, 16]);
    const doc = (name: string) => result.nodes.find((n) => n.name === name)!.docstring!.replace(/\r/g, '');
    expect(doc('C')).toBe('why\n<summary>One</summary>\n<remarks>two</remarks>');
    expect(doc('M')).toBe('<summary>\nThree\n</summary>\nplain');
    expect(result.nodes.find((n) => n.name === 'C')!.visibility).toBe('public');
  });

  it('`x is A.B` references `A`, as `x is not A.B` does', async () => {
    const tests = [
      'v is Mode.On', 'v is not Mode.On', 'v is Mode.On or Mode.Off', 'v is Mode.On && F()', 'v is Outer.Inner.On', 'v is Outer.Box<int>',
      'v is local.Inner.On', 'v is global::N.Mode', 'v is Mode', 'v is Outer.Inner[]', 'v as Outer.Inner',
    ];
    const source = `class C\n{\n    void M(object v)\n    {\n${tests.map((t) => `        var r = ${t};\n`).join('')}    }\n}\n`;
    expectReadByNewer(source);
    const result = await extract('newer', 'C.cs', source);
    const found = result.unresolvedReferences.filter((r) => r.referenceKind === 'references');
    expect(found.map((r) => [tests[r.line - 5], r.referenceName, r.column])).toEqual([
      ['v is Mode.On', 'Mode', 21], ['v is not Mode.On', 'Mode', 25], ['v is Mode.On or Mode.Off', 'Mode', 21], ['v is Mode.On or Mode.Off', 'Mode', 32],
      ['v is Mode.On && F()', 'Mode', 21], ['v is Outer.Inner.On', 'Outer', 21], ['v is Outer.Box<int>', 'Outer', 21],
    ]);
  });

  it('the members of an `extension` block belong to the class around it, and the ones after it stay', async () => {
    const source = 'static class E\n{\n    extension(string s)\n    {\n        int Twice() => Go(s);\n    }\n    static int Go(string s) => 1;\n}\n';
    expectReadByNewer(source);
    const result = await extract('newer', 'E.cs', source);
    expect(result.nodes.filter((n) => n.kind === 'method').map((n) => n.qualifiedName)).toEqual(['E::Twice', 'E::Go']);
  });

  it('the type an `extension` block extends is referenced by the class around it', async () => {
    const source =
      'static class E\n{\n    extension(IBuilder builder)\n    {\n        int M() => 1;\n    }\n' +
      '    extension<T>(Box<Order> box) where T : class { }\n    extension(string) { }\n    static int F(this IOther o) => 1;\n}\n';
    expectReadByNewer(source);
    const result = await extract('newer', 'E.cs', source);
    const names = new Map(result.nodes.map((n) => [n.id, n.name]));
    expect(result.unresolvedReferences.filter((r) => r.referenceKind === 'references').map((r) => [names.get(r.fromNodeId), r.referenceName, r.line, r.column])).toEqual([
      ['E', 'IBuilder', 3, 14], ['E', 'Box', 7, 17], ['E', 'Order', 7, 21], ['F', 'IOther', 9, 22],
    ]);
  });

  it('a type parameter of an `extension` block is not a type of its name', async () => {
    const source =
      'static class E\n{\n    extension<TItem>(List<TItem> source) where TItem : class { int C() => 1; }\n' +
      '    extension<K, [A] V>(Dictionary<K, List<V>> map) { }\n    extension<T>(T value) { }\n    extension(Box<TItem> box) { }\n    extension<U>(Ns.U u) { }\n}\n';
    expectReadByNewer(source);
    const result = await extract('newer', 'E.cs', source);
    expect(result.unresolvedReferences.filter((r) => r.referenceKind === 'references').map((r) => [r.referenceName, r.line])).toEqual([
      ['List', 3], ['Dictionary', 4], ['List', 4], ['Box', 6], ['TItem', 6], ['U', 7],
    ]);
  });

  it('a cast of a generic call keeps the reference to the type it is called on', async () => {
    const casts: Array<[string, string[]]> = [
      ['(P)Json.Read<P>(s)', ['Json']], ['(P)Json.Read<P>(s).Next()', ['Json']], ['(P)Json.Read<P>(s).Value', ['Json']], ['(P)Json.Read<P>(s)[0]', ['Json']],
      ['(P)await Json.Read<P>(s)', ['Json']], ['((P)Json.Read<P>(s)).Value', ['Json']], ['(P)Json.Read<P>(Go(Xml.Read<P>(s)))', ['Json']],
      ['(P)Json.Read(s)', []], ['Json.Read<P>(s)', []], ['(P)json.Read<P>(s)', []], ['(P)(Json.Read<P>(s))', []], ['(P)Read<P>(s)', []], ['(P)Json.Inner.Read<P>(s)', ['Json']],
      ['(P)Json.Read<P>(s)?.X', ['Json']], ['(P)Json.Read<P>(s).Then()?.X?.Y(1)', ['Json']], ['(P)Json.Read<P>(s)?[0]', ['Json']], ['(int)-Json.Read<P>(s)', ['Json']],
      ['(bool)!Json.Read<P>(s)', ['Json']], ['(int)~-Json.Read<P>(s)?.X', ['Json']], ['(P?)await Json.Read<P>(s)?.X', ['Json']], ['(P)s?.Go(Json.Read<P>(s))', []], ['(int)-s?.Json', []],
    ];
    const source = `class C\n{\n    async void M(string s)\n    {\n${casts.map(([c]) => `        var r = ${c};\n`).join('')}    }\n}\n`;
    expectReadByNewer(source);
    const result = await extract('newer', 'C.cs', source);
    const found = result.unresolvedReferences.filter((r) => r.referenceKind === 'references');
    expect(casts.map(([c], i) => [c, found.filter((r) => r.line === i + 5).map((r) => r.referenceName)])).toEqual(casts);
    expect(found[0]).toMatchObject({ referenceName: 'Json', column: 19 });
  });

  it('`[with(…)]` in a collection expression is no call of `with`', async () => {
    const result = await extract('newer', 'W.cs', 'class W { int H() => 1; void M() { System.Collections.Generic.List<int> l = [with(H()), 1]; } }\n');
    expect(result.unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName)).toEqual(['H']);
  });
});

describe('what the newer grammar reads links to the right thing', () => {
  let root = '';
  let cg: CodeGraph;
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-newer-'));
    const source = [
      'namespace N;', 'public class TItem { }', 'public static class E { extension<TItem>(List<TItem> source) { public int C() => 1; } }',
      'public class Json { public static object Read<T>(string s) { return null; } }', 'public class P { public P Go(int x) { return this; } }',
      'public class Reader { P p; void M(string s) { var x = (P)Json.Read<P>(s); } void K() { var x = (P)p?.Go(1); } }', '',
    ].join('\n');
    expectReadByNewer(source);
    fs.writeFileSync(path.join(root, 'A.cs'), source);
    cg = await withGrammar('newer', () => CodeGraph.init(root, { index: true }));
  }, 60_000);
  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['an `extension<TItem>` block does not reference a class `TItem`', 'E', []],
    ['a cast of a generic call references the type', 'M', ['references N::Json']],
    ['a cast of a `?.` call links the call', 'K', ['calls N::P::Go']],
  ])('%s', (_what, name, links) => {
    const from = cg.getNodesInFile('A.cs').find((n) => n.name === name)!;
    const out = cg.getOutgoingEdges(from.id).filter((e) => e.kind !== 'contains');
    expect(out.map((e) => `${e.kind} ${cg.getNode(e.target)!.qualifiedName}`)).toEqual(links);
  });
});
