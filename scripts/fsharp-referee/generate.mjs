/**
 * generate.mjs OUT SEED COUNT: random F# projects (A.fs, B.fs, Use.fs) in
 * which one name can mean several things, for referee.sh and compare.mjs.
 * Every third project is of each family:
 *
 *   names    modules, types and cases of one name; namespaces, `open`s, type arguments
 *   members  overloads through inheritance, extensions, statics and abbreviations
 *   scopes   object expressions, `inherit Base<…>`, records and generics of one name
 *
 * A line may not compile: compare.mjs counts those apart.
 */
import fs from 'node:fs';
import path from 'node:path';

const [out, seed, count] = process.argv.slice(2);
if (!count) throw new Error('usage: generate.mjs OUT SEED COUNT');

let state = (Number(seed) * 104729 + 7) >>> 0;
const below = (n) => {
  state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
  return (state >> 8) % n;
};
const pick = (list) => list[below(list.length)];
const oneIn = (n) => below(n) === 0;
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));
const indent = (lines, by) => lines.flatMap((l) => l.split('\n')).map((l) => (l === '' ? '' : ' '.repeat(by) + l));

/** The names a project has declared, so none is declared twice in one scope. */
class Declared {
  names = new Set();
  once(name) {
    if (this.names.has(name)) return false;
    this.names.add(name);
    return true;
  }
}

const NAMESPACES = ['Shop', 'Shop.Core', 'Vendor'];
const TYPES = ['Repo', 'Box', 'Log'];
const MODULES = ['Box', 'Calc', 'Repo', 'Seqs'];
const FUNCTIONS = ['make', 'load', 'run'];
const PARAMETERS = ['', "<'a>", "<'a, 'b>"];
const ARGUMENTS = ['', '<int>', '<int, string>'];

// ---------------------------------------------------------------- names

function repoMembers() {
  return [
    oneIn(2) && 'member _.Save() = 1',
    oneIn(2) && 'member _.Save(n: int) = n',
    oneIn(3) && 'member _.Save(s: string) = 1',
    oneIn(2) && 'static member Load(n: int) = n',
    oneIn(2) && 'static member Load(n: int, m: int) = n',
    oneIn(3) && 'static member Load(s: string) = 1',
    oneIn(3) && 'member this.Again() = this.Save()',
    oneIn(3) && 'member _.Size = 3',
  ].filter(Boolean);
}

function namedType(scope, prefix) {
  const name = pick(TYPES);
  const arity = below(3);
  if (!scope.once(`${prefix}${name}/${arity}`)) return [];
  const head = `type ${name}${PARAMETERS[arity]}`;
  const value = arity > 0 ? "'a" : 'int';
  switch (below(6)) {
    case 0:
      return [`${head} =`, `    { ${pick(['Name', 'Item'])}: ${value}; Count: int }`, ...(oneIn(2) ? indent(repoMembers(), 4) : [])];
    case 1:
      return [
        ...(oneIn(4) ? ['[<RequireQualifiedAccess>]'] : []),
        `${head} =`,
        `    | ${pick(['Red', 'Repo', 'Made'])} of ${value}`,
        `    | ${pick(['Blue', 'Log'])}`,
      ];
    case 2:
      return [`${head} = ${pick(['int', 'string', 'System.DateTime'])}`];
    default: {
      const body = [...(oneIn(3) ? ['let make x = x + 1', 'member _.Own() = make 1'] : []), ...repoMembers()];
      if (oneIn(3)) body.push('interface IStore with', '    member _.Save() = 5', '    member _.Extra() = 6');
      return [`${head}() =`, ...indent(body.length > 0 ? body : ['member _.Only() = 1'], 4)];
    }
  }
}

function namedModule(scope, prefix, deep) {
  const name = pick(MODULES);
  if (!scope.once(`${prefix}module ${name}`)) return [];
  const inner = `${prefix}${name}.`;
  const body = [];
  for (let i = 0; i < 1 + below(3); i++) {
    const f = pick(FUNCTIONS);
    if (!scope.once(`${inner}let ${f}`)) continue;
    body.push(pick([`let ${f} x = x`, `let ${f} x = x`, `let ${f} (x: int) = ${pick(['id', 'make', 'load'])} x`, `let private ${f} x = x`, `let rec ${f} (x: int) : int = ${f} x`]));
  }
  if (oneIn(3)) body.push(...namedType(scope, inner));
  if (oneIn(4)) body.push(`type ${pick(TYPES)} with`, `    ${pick(['member _.Save', 'static member Load'])}(x: ${pick(['int', 'string', 'bool'])}) = 7`);
  if (oneIn(4)) body.push('let (|Even|Odd|) n = if n % 2 = 0 then Even else Odd');
  if (deep && oneIn(3)) body.push(...namedModule(scope, inner, false));
  const attribute = oneIn(3) ? ['[<AutoOpen>]'] : oneIn(5) ? ['[<RequireQualifiedAccess>]'] : [];
  return [...attribute, `module ${name} =`, ...indent(body.length > 0 ? body : ['let only = 1'], 4)];
}

function namesLibrary(scope) {
  const namespace = pick(NAMESPACES);
  const lines = [`namespace ${namespace}`, ''];
  if (oneIn(3)) lines.push(`open ${pick(NAMESPACES)}`, '');
  if (scope.once(`${namespace}.IStore`)) lines.push('type IStore =', '    abstract Save: unit -> int', '    abstract Extra: unit -> int', '');
  for (let i = 0; i < 2 + below(3); i++) lines.push(...(oneIn(2) ? namedType(scope, `${namespace}.`) : namedModule(scope, `${namespace}.`, true)), '');
  return lines;
}

function namesUse() {
  const lines = ['module App.Use', ''];
  for (const n of [...NAMESPACES, 'Shop.Box', 'Shop.Calc', 'Vendor.Seqs', 'Shop.Core.Repo']) if (oneIn(NAMESPACES.includes(n) ? 2 : 6)) lines.push(`open ${n}`);
  if (oneIn(5)) lines.push(`module W = ${pick(['Shop', 'Vendor'])}.${pick(MODULES)}`);
  const from = () => pick(['', '', '', 'Shop.', 'Shop.Core.', 'Core.', 'Vendor.', 'global.Shop.']);
  const expression = () => {
    const [q, t, m, f, args] = [from(), pick(TYPES), pick(MODULES), pick(FUNCTIONS), pick(ARGUMENTS)];
    return pick([
      `${f} 1`, `${q}${m}.${f} 1`, `1 |> ${q}${m}.${f}`, `[1] |> List.map ${f}`, `[1] |> List.map ${q}${m}.${f}`,
      `${q}${t}.Load(1)`, `${q}${t}.Load(1, 2)`, `${q}${t}.Load("a")`, `(${q}${t}()).Save()`, `(${q}${t}()).Save(1)`,
      `(new ${q}${t}${args}()).Save()`, `new ${q}${t}${args}()`, `${q}${t}${args}()`, `typeof<${q}${t}${args}>`, `(box 1 :?> ${q}${t}${args})`,
      pick(['Red 1', 'Repo 1', 'Made 1', 'Blue', 'Log']), `${q}${t}.${pick(['Red', 'Repo', 'Blue'])} 1`,
      `{ ${pick(['Name', 'Item'])} = 1; Count = 2 }`, 'match 3 with Even -> 1 | Odd -> 2',
    ]);
  };
  times(14, (i) => {
    if (oneIn(3)) {
      const onValue = pick(['v.Save()', 'v.Save(1)', 'v.Save("a")', 'v.Again()', 'v.Size', 'v.Extra()', '(v :> IStore).Save()', '{ v with Count = 2 }', 'v.Count']);
      lines.push(`let g${i} (v: ${from()}${pick(TYPES)}${pick(ARGUMENTS)}) = ${onValue}`);
    } else lines.push(`let f${i} () = ${expression()}`);
    if (oneIn(9)) lines.push(`let ${pick(FUNCTIONS)} (y: int) = y`);
  });
  return lines;
}

// ---------------------------------------------------------------- members

const LITERALS = { int: '1', string: '"a"', bool: 'true', Name: '"a"', Key: '1' };
const PLAIN = { int: 'int', string: 'string', bool: 'bool', Name: 'string', Key: 'int' };
const MEMBERS = ['Go', 'Put', 'Find'];
const parameterTypes = () => times(below(3), () => pick(Object.keys(LITERALS)));

function overloads(from = 1) {
  const signatures = new Set();
  const lines = [];
  times(from + below(4), () => {
    const name = pick(MEMBERS);
    const types = parameterTypes();
    const signature = `${name}(${types.map((t) => PLAIN[t])})`;
    if (signatures.has(signature)) return;
    signatures.add(signature);
    lines.push(`${oneIn(3) ? `static member ${name}` : `member _.${name}`}(${types.map((t, i) => `p${i}: ${t}`).join(', ')}) = 1`);
  });
  return lines.length > 0 ? lines : ['member _.Pad() = 0'];
}

function membersLibrary() {
  const lines = ['namespace Shop', 'type Name = string', 'type Key = int', 'type IGo =', '    abstract Go: int -> int', '    abstract Zed: string -> int'];
  lines.push('type Base() =', ...indent(overloads(), 4));
  lines.push('type Mid() =', '    inherit Base()', ...indent(overloads(), 4));
  if (oneIn(3)) lines.push('    interface IGo with', '        member _.Go(x) = x', '        member _.Zed(x) = 1');
  lines.push('type Low() =', '    inherit Mid()', ...indent(overloads(), 4));
  for (const module of ['E1', 'E2']) {
    if (oneIn(3)) lines.push('[<AutoOpen>]');
    lines.push(`module ${module} =`);
    for (const type of ['Base', 'Mid', 'Low']) if (oneIn(2)) lines.push(`    type ${type} with`, ...indent(overloads(), 8));
    lines.push('    let run x = x', `    let ${pick(['mk', 'mj'])} () = ${pick(['Base', 'Mid', 'Low'])}()`);
    if (oneIn(3)) lines.push(...(oneIn(2) ? ['    [<AutoOpen>]'] : []), '    module Deep =', '        let run x = x', `        type ${pick(['Low', 'Mid', 'Own'])}() =`, ...indent(overloads(), 12));
  }
  return lines;
}

function membersUse() {
  const opened = ['E1', 'E2'].filter(() => oneIn(2));
  if (oneIn(2)) opened.reverse();
  const lines = ['module App.Use', 'open Shop', ...opened.map((m) => `open Shop.${m}`)];
  times(16, (i) => {
    const [type, member, types] = [pick(['Base', 'Mid', 'Low', 'Low']), pick(MEMBERS), parameterTypes()];
    const literals = types.map((t) => LITERALS[t]).join(', ');
    lines.push(`let f${i} ${pick([
      `(v: ${type}) = v.${member}(${literals})`,
      `(v: ${type}) ${types.map((t, j) => `(a${j}: ${t})`).join(' ')} = v.${member}(${types.map((_, j) => `a${j}`).join(', ')})`,
      `() = ${type}.${member}(${literals})`,
      `() = ${type}().${member}(${literals})`,
      `() = run ${LITERALS[pick(Object.keys(LITERALS))]}`,
      `() = (${pick(['E1.mk', 'E2.mk', 'E1.mj', 'mk', 'mj'])} ()).${member}(${literals})`,
    ])}`);
  });
  return lines;
}

// ---------------------------------------------------------------- scopes

function scopesLibrary(namespace) {
  const helpers = ['help', 'tidy'];
  const lines = [`namespace ${namespace}`, 'type IRun =', '    abstract Run: int -> int', '    abstract Stop: string -> int'];
  lines.push(...pick([['type Base() =', '    member _.Save(n: int) = 1', "type Base<'a>() =", '    member _.Save(n: int) = 2'], ["type Base<'a>() =", '    member _.Save(n: int) = 2', 'type Base() =', '    member _.Save(n: int) = 1']]));
  lines.push('type Repo() =', `    inherit Base${pick(['', '<int>'])}()`, '    member _.Own() = 1', "type Repo<'a>() =", `    inherit Base${pick(['', "<'a>"])}()`, '    static member Make(n: int) = n');
  lines.push(...pick([["type Row<'a> = { It: 'a }", 'type Row = { Me: int }'], ['type Row = { Me: int }', "type Row<'a> = { It: 'a }"]]));
  lines.push('type Id = int', 'type Line = Row');
  for (const module of ['Runs', 'More']) {
    if (oneIn(3)) lines.push('[<AutoOpen>]');
    lines.push(`module ${module} =`, ...helpers.filter(() => !oneIn(4)).map((h) => `    let ${h} (x: int) = x`), '    let last = 1');
    lines.push('    let make () =', '        { new IRun with', `            member _.Run x = ${pick(helpers)} x`, `            member this.Stop s = this.Run(${pick(['1', 'last'])}) }`);
    if (oneIn(2)) lines.push('    let build () =', '        { new Repo() with', '            override _.ToString() = "r"', '          interface IRun with', `            member _.Run x = ${pick(helpers)} x`, '            member _.Stop s = 2 }');
  }
  return lines;
}

function scopesUse() {
  const lines = ['module App.Use', ...['Shop', 'Vendor', 'Shop.Runs', 'Shop.More', 'Vendor.Runs'].filter(() => oneIn(2)).map((n) => `open ${n}`)];
  times(14, (i) => {
    const args = pick(['', '<int>']);
    lines.push(`let f${i} ${pick([
      `(r: Repo${args}) = r.Save(1)`, `() = (Repo${args}()).Save(1)`, `() = Repo${args}.Make(1)`, `(r: Repo) = r.Own()`,
      '() = { It = 1 }', '() = { Me = 1 }', '(r: Row<int>) = { r with It = 2 }', '(r: Line) = r.Me', '(r: Row) = r.Me',
      '() = (make ()).Run(1)', '() = (Runs.make ()).Stop("a")', '(r: IRun) = r.Run(1)', '() = help 1', '() = More.tidy 1',
      '() = { new IRun with\n                 member _.Run x = help x\n                 member this.Stop s = this.Run 1 }',
    ])}`);
  });
  return lines;
}

// ----------------------------------------------------------------

const FAMILIES = [
  (scope) => ({ 'A.fs': namesLibrary(scope), 'B.fs': namesLibrary(scope), 'Use.fs': namesUse() }),
  () => ({ 'A.fs': membersLibrary(), 'Use.fs': membersUse() }),
  () => ({ 'A.fs': scopesLibrary('Shop'), ...(oneIn(2) ? { 'B.fs': scopesLibrary('Vendor') } : {}), 'Use.fs': scopesUse() }),
];
times(Number(count), (i) => {
  const files = FAMILIES[i % FAMILIES.length](new Declared());
  const dir = path.join(out, `s${seed}_${String(i).padStart(4, '0')}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, lines] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'order.txt'), Object.keys(files).join('\n') + '\n');
  const items = Object.keys(files).map((f) => `<Compile Include="${f}" />`).join('');
  fs.writeFileSync(path.join(dir, 'App.fsproj'), `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${items}</ItemGroup></Project>\n`);
});
