/**
 * The parameters a C# method declares, read from its header, for choosing the
 * overload an F# call means: the graph holds none. Read from the source as C#
 * splits it into tokens, only for a method some F# name could mean, and only
 * up to the end of its parameter list. What the reader does not expect there (a
 * preprocessor line, an interpolated string) leaves the parameters unknown,
 * which matches no call over another.
 */
import type { FsharpParameter, WrittenType } from '../extraction/languages/fsharp-store';
import type { Node } from '../types';

/** C#'s keywords for .NET types, by the types' own full names: `string` is never a project's class `String`. */
const KEYWORD_TYPES: Readonly<Record<string, string>> = Object.fromEntries(Object.entries({
  bool: 'Boolean', byte: 'Byte', sbyte: 'SByte', short: 'Int16', ushort: 'UInt16', int: 'Int32', uint: 'UInt32',
  long: 'Int64', ulong: 'UInt64', nint: 'IntPtr', nuint: 'UIntPtr', float: 'Single', double: 'Double', decimal: 'Decimal',
  char: 'Char', string: 'String', object: 'Object', dynamic: 'Object',
}).map(([keyword, name]) => [keyword, `System.${name}`]));

const PARAMETER_MODIFIERS: ReadonlySet<string> = new Set(['this', 'ref', 'out', 'in', 'params', 'scoped', 'readonly']);

/** A comment, a string, a character, a name, a number, or any other character on its own. */
const TOKEN = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?<raw>"""+)|@"(?:[^"]|"")*"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)+'|@?[\p{L}_]\p{ID_Continue}*|\d[\w.]*|[^]/uy;

const NAME = /^@?[\p{L}_]/u;
const OPENING: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}', '<': '>' };

/** The tokens of `text` from `at`, white space and comments left out; it ends at one that can't be read here. */
function* tokensOf(text: string, at: number): Generator<string> {
  TOKEN.lastIndex = at;
  for (let position = at; position < text.length; ) {
    TOKEN.lastIndex = position;
    const match = TOKEN.exec(text);
    if (!match) return;
    position = TOKEN.lastIndex;
    const token = match[0];
    if (/^\s/.test(token) || token.startsWith('//') || token.startsWith('/*')) continue;
    if (match.groups?.raw !== undefined || token === '#' || token === '$' || token === '"' || token === "'") return;
    // A comment nothing closes: looking for its end again at each `/*` behind it would read the text as often.
    if (token === '/' && text[position] === '*') return;
    yield token;
  }
}

/** What stands between an opening bracket already read and the one that closes it; null when it is not closed. */
function bracketed(tokens: Iterator<string>, open: string): string[] | null {
  const closing = [OPENING[open]!];
  const inside: string[] = [];
  for (let next = tokens.next(); !next.done; next = tokens.next()) {
    const token = next.value;
    if (token === closing[closing.length - 1]) {
      closing.pop();
      if (closing.length === 0) return inside;
    } else if (OPENING[token] !== undefined && (token !== '<' || closing[0] === '>')) {
      closing.push(OPENING[token]!);
    }
    inside.push(token);
  }
  return null;
}

/** `tokens` split at the commas outside every bracket. A `<` opens one in a type, not in the default value behind a `=`. */
function splitAtCommas(tokens: readonly string[]): string[][] {
  if (tokens.length === 0) return [];
  const parts: string[][] = [[]];
  const closing: string[] = [];
  let inDefault = false;
  for (const token of tokens) {
    if (token === ',' && closing.length === 0) {
      parts.push([]);
      inDefault = false;
      continue;
    }
    if (token === '=' && closing.length === 0) inDefault = true;
    if (token === closing[closing.length - 1]) closing.pop();
    else if (OPENING[token] !== undefined && !(inDefault && token === '<')) closing.push(OPENING[token]!);
    parts[parts.length - 1]!.push(token);
  }
  return parts;
}

const plain = (name: string): string => name.replace(/^@/, '');

/** What a declaration's header says behind its name. */
interface Header {
  typeParameters: string[];
  /** Null where it has no parameter list, or one that can't be read. */
  parameters: string[] | null;
  /** What stands between its `:` and its body: for a type, what it extends and implements. */
  bases: string[][];
}

/** The header of `name` that starts at `at`; null where it does not read as one. */
function headerOf(text: string, at: number, name: string): Header | null {
  const tokens = tokensOf(text, at);
  let token = tokens.next();
  while (!token.done) {
    if (token.value === '(' || token.value === '[') {
      if (bracketed(tokens, token.value) === null) return null;
    } else if (token.value === '{' || token.value === ';' || token.value === '=') {
      return null;
    } else if (NAME.test(token.value) && plain(token.value) === name) {
      let typeParameters: string[] = [];
      let parameters: string[] | null = null;
      token = tokens.next();
      if (!token.done && token.value === '<') {
        const list = bracketed(tokens, '<');
        if (list === null) return null;
        // `in T`, `[A] out U`: the name is the last word.
        typeParameters = splitAtCommas(list).map((p) => plain(p[p.length - 1] ?? ''));
        token = tokens.next();
      }
      if (!token.done && token.value === '(') {
        parameters = bracketed(tokens, '(');
        if (parameters === null) return { typeParameters, parameters, bases: [] };
        token = tokens.next();
      } else if (!token.done && token.value !== '{' && token.value !== ':' && token.value !== ';' && token.value !== 'where') {
        // A return type or an interface written before the member's own name can have that name.
        continue;
      }
      const bases = !token.done && token.value === ':' ? basesFrom(tokens) : [];
      // A type's header ends in a body or a `;`: one that just stops was not read to its end.
      return bases === null || (token.done && parameters === null) ? null : { typeParameters, parameters, bases };
    }
    token = tokens.next();
  }
  return null;
}

/** The comma-separated items of a base list whose `:` has been read, up to the constraints or the body; null when neither comes. */
function basesFrom(tokens: Iterator<string>): string[][] | null {
  const list: string[] = [];
  for (let next = tokens.next(); !next.done; next = tokens.next()) {
    if (next.value === '{' || next.value === ';' || next.value === 'where') return splitAtCommas(list);
    list.push(next.value);
  }
  return null;
}

/** A C# type as F#'s overloads are told apart by it; undefined where the words do not say which type it is. */
function typeOf(tokens: readonly string[], own: ReadonlySet<string>, methods: ReadonlySet<string>): WrittenType | undefined {
  const holdsOwn: { own?: true } = tokens.some((t) => own.has(plain(t))) ? { own: true } : {};
  const last = tokens[tokens.length - 1];
  if (last === undefined) return undefined;
  if (last === '?') {
    // `string?` is `string`, `int?` is `Nullable<int>`; for a type the words alone do not tell which.
    const inner = tokens.slice(0, -1);
    const keyword = inner.length === 1 ? KEYWORD_TYPES[inner[0]!] : undefined;
    if (keyword !== undefined && (inner[0] === 'string' || inner[0] === 'object')) return { kind: 'name', name: keyword };
    return keyword ? { kind: 'name', name: 'Nullable', args: keyword } : undefined;
  }
  if (last === ']' || last === '*' || tokens[0] === '(' || tokens[0] === 'delegate') return { kind: 'compound', ...holdsOwn };
  const generic = tokens.indexOf('<');
  const path = (generic < 0 ? tokens : tokens.slice(0, generic)).map(plain).join('').replace(/^global::/, 'global.');
  if (!/^[\p{L}_][\p{ID_Continue}.]*$/u.test(path)) return undefined;
  if (generic >= 0) return last === '>' ? { kind: 'name', name: path, args: tokens.slice(generic + 1, -1).map((t) => KEYWORD_TYPES[t] ?? t).join(''), ...holdsOwn } : undefined;
  if (methods.has(path)) return { kind: 'variable' };
  if (own.has(path)) return { kind: 'own', name: path };
  return { kind: 'name', name: KEYWORD_TYPES[path] ?? path };
}

function parameterOf(tokens: readonly string[], own: ReadonlySet<string>, methods: ReadonlySet<string>): FsharpParameter | null {
  let at = 0;
  let optional = false;
  while (tokens[at] === '[') {
    let depth = 0;
    do {
      if (tokens[at] === '[') depth++;
      else if (tokens[at] === ']') depth--;
      else if (tokens[at] === 'Optional' || tokens[at] === 'OptionalAttribute') optional = true;
      at++;
    } while (depth > 0 && at < tokens.length);
  }
  const modifiers = new Set<string>();
  while (at < tokens.length && PARAMETER_MODIFIERS.has(tokens[at]!)) modifiers.add(tokens[at++]!);
  const equals = tokens.indexOf('=', at);
  const declared = tokens.slice(at, equals < 0 ? undefined : equals);
  const name = declared[declared.length - 1];
  if (declared.length < 2 || !NAME.test(name!)) return null;
  const words = declared.slice(0, -1);
  // F# passes a `ref` and an `in` by its address, which no value's type says.
  const type = modifiers.has('ref') || modifiers.has('in') ? { kind: 'compound' as const } : typeOf(words, own, methods);
  return {
    name: plain(name!),
    ...(type ? { type, written: words.map((t) => KEYWORD_TYPES[t] ?? t).join('') } : {}),
    optional: optional || equals >= 0,
    paramArray: modifiers.has('params'),
    ...(modifiers.has('out') ? { out: true } : {}),
  };
}

/** Where a declaration is written, and its name. */
export interface CsharpDeclaration {
  text: string;
  /** Where in `text` it starts. */
  at: number;
  name: string;
}

/** The type parameters a C# type or method declares: `T` and `U` of `class Pair<T, U>`. Undefined where its header does not read as one. */
export function csharpTypeParameters(declaration: CsharpDeclaration): string[] | undefined {
  return headerOf(declaration.text, declaration.at, declaration.name)?.typeParameters;
}

/** A type a C# type is written to extend or implement: its path, and how many type arguments it is given. */
export interface CsharpBase {
  path: string;
  typeArgs: number;
}

/** What the C# type `type` is written to extend and implement. Undefined where its header does not read as one. */
export function csharpBases(type: CsharpDeclaration): CsharpBase[] | undefined {
  return headerOf(type.text, type.at, type.name)?.bases.map((tokens) => {
    const end = tokens.findIndex((t) => t === '<' || t === '(');
    const path = (end < 0 ? tokens : tokens.slice(0, end)).map(plain).join('').replace(/^global::/, '');
    const list = end >= 0 && tokens[end] === '<' ? bracketed(tokens.slice(end + 1)[Symbol.iterator](), '<') : null;
    return { path, typeArgs: list === null ? 0 : splitAtCommas(list).length };
  });
}

/** How many lines a declaration's header is looked for in: a type's own lines can be the whole file. */
const MAX_HEADER_LINES = 100;

/** The source `node`, of a file of `lines`, is declared with, as far as its header can reach. */
export function csharpDeclarationIn(lines: readonly string[], node: Node): CsharpDeclaration {
  return { text: lines.slice(node.startLine - 1, Math.min(node.endLine, node.startLine - 1 + MAX_HEADER_LINES)).join('\n'), at: node.startColumn, name: node.name };
}

/**
 * What an F# name is resolved by that a C# file says and the graph does not
 * hold, as one string: the headers of `declared`, its types and methods, and
 * the conversions its types declare.
 */
export function csharpHeadersIn(text: string, declared: readonly Node[]): string {
  const lines = text.split(/\r?\n/);
  const conversions = text.match(/\bimplicit\s+operator\b[^{;=]*/g) ?? [];
  return JSON.stringify([declared.map((n) => { const d = csharpDeclarationIn(lines, n); return headerOf(d.text, d.at, d.name); }), conversions]);
}

/** The parameters the C# method `method` declares; `own` are the type parameters of the types around it. Undefined where its header does not read as one. */
export function csharpParameters(method: CsharpDeclaration, own: ReadonlySet<string>): FsharpParameter[] | undefined {
  const header = headerOf(method.text, method.at, method.name);
  if (!header?.parameters) return undefined;
  const methods = new Set(header.typeParameters);
  const parameters = splitAtCommas(header.parameters).map((p) => parameterOf(p, own, methods));
  return parameters.every((p) => p !== null) ? (parameters as FsharpParameter[]) : undefined;
}
