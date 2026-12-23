/**
 * generate.mjs OUT SEED COUNT: random F# projects (A.fs, B.fs, Use.fs) in
 * which one name can mean several things, for referee.sh and compare.mjs.
 * Every fourth project is of each family:
 *
 *   names    modules, types and cases of one name; namespaces, `open`s, type arguments
 *   members  overloads through inheritance, extensions, statics and abbreviations
 *   scopes   object expressions, `inherit Base<…>`, records and generics of one name
 *   calls    what a call hands a method: named, optional and `[<Out>]` arguments, lists, units, type arguments
 *
 * A line may not compile: compare.mjs counts those apart. In a project with a
 * file `whole`, as each of `calls` has, one that is not in the last file spoils
 * all: the compiler leaves out what follows it in its module, extensions too.
 */
import fs from 'node:fs';
import path from 'node:path';

const [out, seed, count] = process.argv.slice(2);
if (!count) throw new Error('usage: generate.mjs OUT SEED COUNT');

let state = Number(seed) >>> 0;
/** A whole number under `n` (splitmix32: the low bits of a plain linear generator repeat). */
const below = (n) => {
  state = (state + 0x9e3779b9) >>> 0;
  let x = Math.imul(state ^ (state >>> 16), 0x21f0aaad);
  x = Math.imul(x ^ (x >>> 15), 0x735a2d97);
  return ((x ^ (x >>> 15)) >>> 0) % n;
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
  // Methods a type of its own adds in C#'s way.
  if (oneIn(3)) {
    const [member, type] = [pick(MEMBERS), pick(['Base', 'Mid', 'Low'])];
    const taken = ['int', 'string', 'obj'].filter(() => oneIn(2));
    const extension = '[<System.Runtime.CompilerServices.Extension>]';
    if (taken.length > 0) lines.push(extension, 'type More =', ...taken.flatMap((t) => [`    ${extension}`, `    static member ${member}(x: ${type}, a: ${t}) = 1`]));
  }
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

// ---------------------------------------------------------------- calls

/** Parameter types, each with an argument of it. */
const HANDED = {
  // A project's types with .NET's names.
  Unit: ['Meter', 'Unit.Foot'], Single: ['{ S = 1 }'], float32: ['1.5f'],
  int: ['1', 'n'], string: ['"a"', 's'], int64: ['1L'], obj: ['(box 1)'], float: ['1.0'], 'float<m>': ['1.0<m>', 'len'],
  'Box<int>': ['(Box<int>())', 'bi'], 'Box<string>': ['(Box<string>())'], 'seq<int>': ['[1]', '[|1|]'], 'int list': ['[1]'],
  Pair: ['(1, "a")', 'pair'], Nothing: ['()'], IGo: ['(Low() :> IGo)', 'go'], Mid: ['(Mid())', '(Low())'], "'b": ['1', '"a"'],
};
const HANDED_TYPES = Object.keys(HANDED);
const VALUES = '(n: int) (s: string) (len: float<m>) (bi: Box<int>) (pair: Pair) (go: IGo)';

/** A method's parameters: `virtual` ones are written without names, as an `abstract` member's are. */
function handedParameters(types, virtual) {
  return types.map((t, i) => {
    const last = i === types.length - 1;
    if (last && !virtual && oneIn(6)) return `?p${i}: ${t}`;
    if (last && oneIn(8)) return `[<Out>] p${i}: byref<int>`;
    if (last && !virtual && oneIn(8)) return `[<ParamArray>] p${i}: ${pick(['int', 'string', 'obj'])}[]`;
    if (last && oneIn(8)) return `[<Optional; DefaultParameterValue(1)>] p${i}: int`;
    return virtual && oneIn(2) ? t : `p${i}: ${t}`;
  });
}

/** The methods of `type`; each is added to `declared`, for calls to aim at. */
function handedMembers(declared, type, result, { statics = true, own = false, names = MEMBERS } = {}) {
  const seen = new Set();
  const lines = [];
  times(2 + below(3), () => {
    const name = pick(names);
    const types = times(oneIn(6) ? 0 : 1 + below(2), () => (own && oneIn(3) ? "'T" : pick(HANDED_TYPES)));
    const generic = oneIn(6) ? pick(["<'U>", "<'U, 'V>"]) : '';
    if (seen.has(`${name}${generic}(${types})`)) return;
    seen.add(`${name}${generic}(${types})`);
    const parameters = handedParameters(types, false).join(', ');
    const isStatic = statics && oneIn(4);
    declared.push({ type, name, types, isStatic, generic });
    lines.push(`${isStatic ? `static member ${name}` : `member _.${name}`}${generic}(${parameters}) = ${parameters.includes('byref') ? '1' : pick(['1', `${result}()`])}`);
  });
  return lines.length > 0 ? lines : ['member _.Pad() = 0'];
}

function callsLibrary(declared) {
  const lines = ['namespace Shop', 'open System', 'open System.Runtime.InteropServices', '[<Measure>] type m', 'type Pair = int * string', 'type Nothing = unit', 'type Unit = Meter | Foot', 'type Single = { S: int }', "type Box<'T>() =", '    member val Size = 0 with get, set', 'type IGo =', '    abstract Zed: string -> int'];
  const slots = new Map();
  times(1 + below(3), () => {
    const types = times(1 + below(2), () => pick(HANDED_TYPES.filter((t) => t !== "'b" && t !== 'Mid' && t !== 'IGo')));
    slots.set(types.join(), types);
  });
  lines.push('[<AbstractClass>]', 'type Top() =');
  for (const types of slots.values()) {
    declared.push({ type: 'Top', name: 'Go', types });
    const written = handedParameters(types, true);
    lines.push(`    abstract Go: ${written.join(' * ')} -> int`);
    const plainType = (parameter) => parameter.replace(/^.*: /, '');
    if (oneIn(2) && !written.some((p) => p.includes('[<'))) lines.push(`    default _.Go(${written.map((p, i) => (slots.size === 1 && oneIn(3) ? `q${i}` : `q${i}: ${plainType(p)}`)).join(', ')}) = 1`);
  }
  lines.push(...indent(handedMembers(declared, 'Top', 'Object').filter((l) => !/\b(Mid|IGo)\b/.test(l)), 4));
  const mid = handedMembers(declared, 'Mid', 'Object').filter((l) => !/\bMid\b/.test(l));
  lines.push('type Mid() =', '    member val Size = 0 with get, set', ...indent(mid, 4), ...(oneIn(2) ? ['    interface IGo with', '        member _.Zed(x) = 1'] : []));
  lines.push('type Low() =', '    inherit Mid()', ...indent(handedMembers(declared, 'Low', 'Low'), 4), ...(mid.some((l) => l.includes('IGo')) || oneIn(2) ? ['    interface IGo with', '        member _.Zed(x) = 1'] : []));
  lines.push("type Shelf<'T>() =", `    inherit ${pick(['Mid', 'Low'])}()`, ...indent(handedMembers(declared, 'Shelf<int>', 'Object', { own: true }), 4));
  // What a type outside the project declares is not in the index.
  if (oneIn(2)) lines.push('type Held() =', `    inherit ${pick(['System.IO.StringWriter', 'System.Collections.ArrayList', 'Mid'])}()`, ...indent(handedMembers(declared, 'Held', 'Object', { names: ['Write', 'WriteLine', 'Add', 'Close', 'Go'] }), 4));
  for (const module of ['E1', 'E2']) {
    if (oneIn(3)) lines.push('[<AutoOpen>]');
    lines.push(`module ${module} =`);
    // A call above the module's own extensions, which it does not see.
    const aim = pick(declared.filter((d) => d.type === 'Low' && !d.isStatic));
    if (aim && oneIn(2)) lines.push(`    let early (v: Low) ${VALUES} = v.${aim.name}(${aim.types.map((t) => pick(HANDED[t])).join(', ')})`);
    for (const type of ['Mid', 'Low', 'IGo', "Shelf<'T>"]) if (oneIn(2)) lines.push(`    type ${type} with`, ...indent(handedMembers(declared, type.replace("'T", 'int'), 'Object', { own: type.includes("'T"), statics: type !== 'IGo' }), 8));
    lines.push('    let pad = 1');
  }
  return lines;
}

function callsUse(declared) {
  const lines = ['module App.Use', 'open Shop', ...['E1', 'E2'].filter(() => oneIn(2)).map((m) => `open Shop.${m}`)];
  const argument = () => pick(HANDED[pick(HANDED_TYPES)]);
  const BELOW = { Mid: ['Mid', 'Low', 'Shelf<int>'], Low: ['Low', 'Shelf<int>'], IGo: ['IGo', 'Low'] };
  times(24, (i) => {
    // Most calls aim at one declared method, from its type or one below, now and then with an argument of another type.
    const aim = oneIn(6) ? { type: pick(['Top', 'Mid', 'Low', 'IGo', 'Shelf<string>']), name: pick(MEMBERS), types: times(below(3), () => pick(HANDED_TYPES)) } : pick(declared);
    const [type, member] = [pick(BELOW[aim.type] ?? [aim.type]), aim.name];
    const handed = aim.types.map((t) => pick(HANDED[oneIn(8) ? pick(HANDED_TYPES) : t === "'T" ? 'int' : t]));
    if (oneIn(5)) handed.pop();
    if (handed.length > 0 && oneIn(6)) handed.push(`p${handed.length - 1} = ${handed.pop()}`);
    if (oneIn(10)) handed.push(`${pick(['p1', 'Size'])} = ${argument()}`);
    else if (oneIn(12)) handed.push('?p1 = None');
    const list = handed.join(', ');
    const written = !aim.generic || oneIn(2) ? '' : aim.generic === "<'U>" ? '<int>' : '<int, string>';
    lines.push(`let f${i} (v: ${type}) ${VALUES} = ${pick([
      ...times(5, () => `${aim.isStatic ? type : 'v'}.${member}${written}(${list})`),
      `${handed[0] ?? '()'} |> v.${member}`, `[1] |> List.map v.${member}`, `v.${member} ${handed[0] ?? '()'}`,
    ])}`);
  });
  return lines;
}

// ----------------------------------------------------------------

const FAMILIES = [
  (scope) => ({ 'A.fs': namesLibrary(scope), 'B.fs': namesLibrary(scope), 'Use.fs': namesUse() }),
  () => ({ 'A.fs': membersLibrary(), 'Use.fs': membersUse() }),
  () => ({ 'A.fs': scopesLibrary('Shop'), ...(oneIn(2) ? { 'B.fs': scopesLibrary('Vendor') } : {}), 'Use.fs': scopesUse() }),
  () => {
    const declared = [];
    return { 'A.fs': callsLibrary(declared), 'Use.fs': callsUse(declared) };
  },
];
times(Number(count), (i) => {
  const files = FAMILIES[i % FAMILIES.length](new Declared());
  const dir = path.join(out, `s${seed}_${String(i).padStart(4, '0')}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, lines] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), lines.join('\n') + '\n');
  if (i % FAMILIES.length === 3) fs.writeFileSync(path.join(dir, 'whole'), '');
  fs.writeFileSync(path.join(dir, 'order.txt'), Object.keys(files).join('\n') + '\n');
  const items = Object.keys(files).map((f) => `<Compile Include="${f}" />`).join('');
  fs.writeFileSync(path.join(dir, 'App.fsproj'), `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${items}</ItemGroup></Project>\n`);
});
