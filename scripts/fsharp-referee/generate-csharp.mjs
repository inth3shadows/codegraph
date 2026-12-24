// generate-csharp.mjs OUT SEED COUNT: random C# libraries with overloads (Lib.cs, Models.cs), each with an F# file that
// calls them (Use.fs), for into-csharp.fsx and compare-csharp.mjs.
import fs from 'node:fs';
import path from 'node:path';

const [out, seed, count] = process.argv.slice(2);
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

const METHODS = ['Make', 'Run', 'Load', 'Save', 'Go'];
/** Classes outside the library that one of it may extend, with methods of theirs it may overload. */
const OUTSIDE = { 'System.Collections.ArrayList': ['Add', 'Remove', 'IndexOf'], 'System.IO.StringWriter': ['Write', 'WriteLine', 'Close'], 'List<int>': ['Add', 'Remove', 'Clear'] };
/** C# parameter types, each with an F# argument of it; the first six are the common ones. */
const ARGUMENTS = {
  int: '1', string: '"a"', double: '1.5', bool: 'true', object: '(obj ())', long: '2L',
  'int[]': '[|1|]', 'string?': '"a"', 'System.DateTime': 'System.DateTime.Now', 'List<int>': '(ResizeArray<int>())',
  'List<string>': '(ResizeArray<string>())', 'int?': '(System.Nullable 1)', 'System.Func<int, int>': '(fun x -> x + 1)',
  'System.Action': '(fun () -> ())', Repo: '(Repo())', Item: '(Shop.Models.Item())', Row: '(Shop.Models.Row())', Key: '(Shop.Models.Key())', Line: '(Shop.Models.Row())', byte: '1uy', float: '1.5f', decimal: '1.5m', char: "'c'",
};
const TYPES = Object.keys(ARGUMENTS);
/** What `Item` is handed where `Repo` has a class of that name inside. */
const NESTED = '(Repo.Item())';
const DEFAULTS = { int: '1', string: '"a"', double: '1.5', bool: 'true' };

/** One parameter: as C# writes it, its type in a signature, the F# argument for it, and whether a call may leave it out. */
function parameter(name, { generic, last, afterOptional }) {
  const type = generic && oneIn(5) ? 'T' : pick(TYPES.slice(0, oneIn(2) ? 6 : TYPES.length));
  if (last && oneIn(8)) {
    const element = pick(['int', 'string', 'object']);
    return { name, text: `params ${element}[] ${name}`, key: `${element}[]`, argument: Array(below(3)).fill(element === 'int' ? '1' : '"a"').join(', '), optional: true };
  }
  if (afterOptional || oneIn(7)) {
    const known = type in DEFAULTS ? type : 'int';
    return { name, text: `${oneIn(8) ? '[In] ' : ''}${known} ${name} = ${DEFAULTS[known]}`, key: known, argument: DEFAULTS[known], optional: true, hasDefault: true };
  }
  if (oneIn(12)) return { name, text: `out int ${name}`, key: '&int', argument: '', optional: true, out: true };
  if (oneIn(14)) return { name, text: `in int ${name}`, key: '&int', argument: '1' };
  return { name, text: `${type} ${name}`, key: type.replace('string?', 'string'), argument: type === 'T' ? '1' : ARGUMENTS[type] };
}

function parameterList(generic) {
  const parameters = [];
  const length = below(4);
  times(length, (i) => parameters.push(parameter('abc'[i], { generic, last: i === length - 1, afterOptional: parameters.some((p) => p.hasDefault) })));
  return parameters;
}

/** A class, as C# lines; each method is added to `declared`, for calls to aim at. */
function classLines(declared, name, { base, generic = false } = {}, hidden) {
  const lines = [`  public ${oneIn(6) ? 'partial ' : ''}class ${name}${generic ? '<T>' : ''}${base ? ` : ${base}` : ''} {`];
  const seen = new Set();
  times(2 + below(6), () => {
    const [method, isStatic, parameters] = [pick(base in OUTSIDE && oneIn(2) ? OUTSIDE[base] : METHODS), oneIn(3), parameterList(generic)];
    const typeParameters = oneIn(4) ? pick([['U'], ['U', 'V']]) : [];
    const signature = `${method}\`${typeParameters.length}(${parameters.map((p) => p.key)})`;
    if (seen.has(signature)) return;
    seen.add(signature);
    // What a reader of the text rather than the syntax would take for a declaration.
    if (oneIn(8)) lines.push(`    // ${method}(int fake) {`);
    if (oneIn(10)) lines.push('    [Obsolete("a, (b")]');
    const written = `${method}${typeParameters.length > 0 ? `<${typeParameters.join(', ')}>` : ''}(${parameters.map((p) => p.text).join(oneIn(6) ? ',\n        ' : ', ')})`;
    // `private new int Go(int a)`: F# goes on to the base's.
    const access = oneIn(8) ? pick(hidden) : 'public';
    lines.push(`    ${access} ${oneIn(8) ? 'new ' : ''}${isStatic ? 'static ' : ''}int ${written} { ${parameters.filter((p) => p.out).map((p) => `${p.name} = 0; `).join('')}return 1; }`);
    declared.push({ type: name, generic, method, isStatic, parameters, typeArguments: ['', '<int>', '<int, string>'][typeParameters.length] });
  });
  if (name === 'Repo' && ARGUMENTS.Item === NESTED) lines.push('    public class Item { }');
  lines.push(`    public ${name}() { }`, '  }');
  return lines;
}

/** One F# call of `aim`, now and then with an argument of another type, a named one, or from a class below. */
function call(aim, classes, namespace) {
  const kept = aim.parameters.filter((p) => !p.optional || (p.argument !== '' && !oneIn(4)));
  const values = kept.map((p) => (oneIn(20) ? pick(Object.values(ARGUMENTS)) : p.argument));
  if (kept.length > 0 && oneIn(10)) values.push(`${kept[kept.length - 1].name} = ${values.pop()}`);
  const receiver = aim.type === 'Repo' && oneIn(3) ? pick(classes) : { name: aim.type, generic: aim.generic };
  const type = receiver.name + (receiver.generic ? pick(['<int>', '<int>', '<string>']) : '');
  const invoked = `${aim.method}${oneIn(2) ? aim.typeArguments : ''}(${values.join(', ')})`;
  if (aim.isStatic) return `() = ${oneIn(5) ? `${namespace}.` : ''}${type}.${invoked}`;
  return pick([`(x: ${type}) = x.${invoked}`, `(x: ${type}) = x.${invoked}`, `() = ${type}().${invoked}`, `() = (let v = ${type}() in v.${invoked})`]);
}

times(Number(count), (i) => {
  const namespace = pick(['Shop', 'Shop.Core']);
  ARGUMENTS.Item = oneIn(4) ? NESTED : '(Shop.Models.Item())';
  const classes = [{ name: 'Repo' }];
  if (oneIn(2)) classes.push({ name: 'Log', base: 'Repo' });
  if (oneIn(3)) classes.push({ name: 'Box', base: oneIn(2) ? 'Repo' : undefined, generic: true });
  if (oneIn(3)) classes.push({ name: 'Box', base: oneIn(2) ? 'Repo' : undefined });
  if (oneIn(3)) classes.push({ name: 'Tin', base: pick(['Box', 'Box<int>', ...Object.keys(OUTSIDE)].filter((b) => b in OUTSIDE || classes.some((c) => c.name === 'Box' && !c.generic === !b.endsWith('>')))) });
  if (oneIn(3)) classes.push({ name: 'Tool', base: classes.some((c) => c.name === 'Log') ? 'Log' : undefined });
  const declared = [];
  const hidden = ['private', 'protected', 'internal', 'private protected'];
  const library = classes.flatMap((c) => classLines(declared, c.name, c, hidden));
  if (oneIn(2)) library.push('  public interface IGo { int Go(int a); int Save(string a); }', '  public class Own : Repo, IGo {', '    int IGo.Go(int a) { return 1; }', '    int IGo.Save(string a) { return 1; }', '  }');
  // Methods a class outside them adds, in C#'s way, to one of the names they have.
  if (oneIn(2)) {
    const [method, type] = [pick(METHODS), pick(classes.filter((c) => !c.generic)).name];
    library.push('  public static class More {', ...['int', 'string', 'object'].filter(() => oneIn(2)).map((t) => `    public static int ${method}(this ${type} x, ${t} a) { return 1; }`), '  }');
  }
  const own = library.some((l) => l.includes('class Own')) ? classes.concat({ name: 'Own' }) : classes;
  // `namespace Shop;` or a block; the converting type now and then converts from what a call hands it.
  const [opens, closes] = oneIn(2) ? [`namespace ${namespace};`, ''] : [`namespace ${namespace} {`, '}'];
  const conversion = oneIn(2) ? ` public static implicit operator Key(${pick(['int', 'string', 'Item'])} x) { return new Key(); }` : '';
  const dir = path.join(out, `c${seed}_${String(i).padStart(4, '0')}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Lib.cs'), [
    'using System;', 'using System.Collections.Generic;', 'using System.Runtime.InteropServices;', 'using Shop.Models;', 'using Line = Shop.Models.Row;', opens, ...library, closes, '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'Models.cs'), `namespace Shop.Models;\npublic class Item { }\npublic class Row${oneIn(2) ? ' : Item' : ''} { }\npublic class Key {${conversion} }\n`);
  fs.writeFileSync(path.join(dir, 'Use.fs'), [
    'module App.Use', `open ${namespace}`, 'open System.Collections.Generic', ...times(40, (n) => `let f${n} ${call(pick(declared), own, namespace)}`), '',
  ].join('\n'));
});
