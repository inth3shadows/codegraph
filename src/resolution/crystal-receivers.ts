/**
 * A Crystal call on a receiver — `x.m`, `@x.m`, `getter_name.m`,
 * `A::Store.new.m`, `Foo.m` — reaches a method of the type the code gives
 * that receiver, or nothing. Crystal, like Ruby, writes no type at most call
 * sites, and a method found by its name alone is any class's: so a receiver
 * is typed only where the code declares it, and every type name is read one
 * way, by its whole constant path through Crystal's lookup from where it is
 * written (constantsNamed):
 *
 * - a local or parameter: the last binding of the name before the call in
 *   the calling def, `x : T`, `def m(x : T)`, `x = T.new(…)` or
 *   `x = T(U).new`; any other binding (`x = build`, a block's `|x|`) leaves
 *   it untyped;
 * - an instance variable: the declaration of the class or an ancestor,
 *   `@x : T`, `getter x : T` / `property x : T`, or `def initialize(@x : T)`;
 * - a bare name the calling def doesn't bind, or `self.x`: the class's
 *   `getter x : T` / `property x : T`;
 * - what `T.new` made (`new T().m`, as the extractor records it);
 * - a constant path itself, `Foo.m` / `A::B.m`: a class-side method,
 *   up the superclasses' `def self.` methods and the modules extended
 *   (crystalClassMethodOf), never an instance method or a getter.
 *
 * A type that is not a plain path (`Logger.class`, `Logger ->`, a union) or
 * that the project doesn't declare (`HTTP::Client`) gives no edge, nor does
 * an untyped receiver: silent beats wrong.
 */
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { constantsNamed, innermostNamespace } from './ruby-constant-paths';
import { crystalClassMethodOf, rubyAncestry, rubyMethodsOf } from './name-matcher';

/** A method name as Crystal writes one, `save`, `ready?`, `flush!`, `name=`. */
const METHOD = '[A-Za-z_]\\w*[?!=]?';
/** `new A::B().m`: a call on what `A::B.new(…)` made (the extractor's shape). */
const CONSTRUCTED_CALL = new RegExp(`^new (::)?([A-Z]\\w*(?:::[A-Z]\\w*)*)\\(\\)\\.(${METHOD})$`);
/** `@x.m`. */
const IVAR_CALL = new RegExp(`^@([a-z_]\\w*)\\.(${METHOD})$`);
/** `x.m`, `self.x.m`. Group 1 is `self.`. */
const NAME_CALL = new RegExp(`^(self\\.)?([a-z_]\\w*)\\.(${METHOD})$`);
/** `Foo.m`, `::A::B.m`. */
const CONSTANT_CALL = new RegExp(`^(::)?([A-Z]\\w*(?:::[A-Z]\\w*)*)\\.(${METHOD})$`);

/** A type written as a plain constant path, and where it is written (its lookup starts there). */
interface WrittenType {
  path: string;
  absolute: boolean;
  filePath: string;
  line: number;
}

/** A binding of a local name in a def: its line, and the type it gives the name, or null for none. */
interface Binding {
  line: number;
  type: WrittenType | null;
}

const LOCAL_BINDINGS = new WeakMap<ResolutionContext, Map<string, Map<string, Binding[]>>>();
const IVAR_TYPES = new WeakMap<ResolutionContext, Map<string, Node | null>>();
const DEF_RANGES = new WeakMap<ResolutionContext, Map<string, Node[]>>();

/** Drops what was read from the files of a context whose caches are cleared. */
export function clearCrystalReceiverMemos(context: ResolutionContext): void {
  LOCAL_BINDINGS.delete(context);
  IVAR_TYPES.delete(context);
  DEF_RANGES.delete(context);
}

/**
 * The method a Crystal call on a receiver reaches (see the file comment), or
 * null for none. Undefined for a bare call and for anything but Crystal.
 */
export function matchCrystalReceiverCall(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null | undefined {
  if (ref.language !== 'crystal' || ref.referenceKind !== 'calls') return undefined;
  const name = ref.referenceName;
  if (!name.includes('.')) return undefined;
  const made = CONSTRUCTED_CALL.exec(name);
  if (made) {
    const at = { path: made[2]!, absolute: made[1] !== undefined, filePath: ref.filePath, line: ref.line };
    return onInstance(typeNamed(at, context), made[3]!, ref, context);
  }
  const ivar = IVAR_CALL.exec(name);
  if (ivar) return onInstance(ivarType(ivar[1]!, ref, context), ivar[2]!, ref, context);
  const local = NAME_CALL.exec(name);
  if (local) {
    const bound = local[1] ? undefined : localBinding(local[2]!, ref, context);
    const type = bound !== undefined ? (bound && typeNamed(bound, context)) : getterType(local[2]!, ref, context);
    return onInstance(type, local[3]!, ref, context);
  }
  const constant = CONSTANT_CALL.exec(name);
  if (constant) {
    const owner = constantsNamed(constant[2]!, constant[1] !== undefined, ref, context)[0];
    const method = owner && owner.kind !== 'variable' && owner.kind !== 'constant'
      ? crystalClassMethodOf(owner.qualifiedName, constant[3]!, context, ref.filePath) : null;
    return method ? { original: ref, targetNodeId: method.node.id, confidence: method.own ? 0.9 : 0.85, resolvedBy: 'qualified-name' } : null;
  }
  // A receiver of any other shape (a chain, a literal, a call's result) has no type here.
  return null;
}

/** The instance method `name` of `type` or of the first of its ancestors that declares one, as a resolved ref; null for none. */
function onInstance(type: Node | null | undefined, name: string, ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  if (!type) return null;
  for (const owner of rubyAncestry(type.qualifiedName, context, true, ref.filePath, 'crystal')) {
    const methods = rubyMethodsOf(owner, name, context, ref.filePath, 'crystal').filter((n) => n.isStatic !== true);
    if (methods.length === 0) continue;
    const method = methods.find((n) => n.filePath === ref.filePath) ?? methods[0]!;
    return { original: ref, targetNodeId: method.id, confidence: owner === type.qualifiedName ? 0.9 : 0.85, resolvedBy: 'instance-method' };
  }
  return null;
}

/** The class, struct, enum or module a written type names, found from where it is written; null when the project declares none. */
function typeNamed(type: WrittenType, context: ResolutionContext): Node | null {
  const at: UnresolvedRef = {
    fromNodeId: '', referenceName: type.path, referenceKind: 'references',
    line: type.line, column: 0, filePath: type.filePath, language: 'crystal',
  };
  const found = constantsNamed(type.path, type.absolute, at, context)[0];
  return found && (found.kind === 'class' || found.kind === 'struct' || found.kind === 'enum' || found.kind === 'module') ? found : null;
}

/**
 * The type of the instance variable `@name` where `ref` is written, an
 * instance method of a type: from the first of the type and its ancestors
 * that declares the variable, `@name : T`, a `getter name : T` / `property
 * name : T`, or an `initialize` parameter `@name : T`. Null when it is
 * declared untyped, typed otherwise, or not declared.
 */
function ivarType(name: string, ref: UnresolvedRef, context: ResolutionContext): Node | null {
  const owner = instanceOwner(ref, context);
  if (!owner) return null;
  let memo = IVAR_TYPES.get(context);
  if (!memo) IVAR_TYPES.set(context, (memo = new Map()));
  const key = `${ref.filePath}\0${owner.qualifiedName}\0@${name}`;
  let found = memo.get(key);
  if (found === undefined) {
    found = null;
    for (const qn of rubyAncestry(owner.qualifiedName, context, true, ref.filePath, 'crystal')) {
      const declared = declaredTypes(qn, name, context, true);
      if (declared === undefined) continue;
      found = declared && typeNamed(declared, context);
      break;
    }
    memo.set(key, found);
  }
  return found;
}

/** The type of the getter or property `name` of the class around `ref` or an ancestor, where `ref` is in an instance method; null for none. */
function getterType(name: string, ref: UnresolvedRef, context: ResolutionContext): Node | null {
  const owner = instanceOwner(ref, context);
  if (!owner) return null;
  for (const qn of rubyAncestry(owner.qualifiedName, context, true, ref.filePath, 'crystal')) {
    const declared = declaredTypes(qn, name, context, false);
    if (declared === undefined) continue;
    return declared && typeNamed(declared, context);
  }
  return null;
}

/** The type around `ref` when it is written in an instance method of one, else null. */
function instanceOwner(ref: UnresolvedRef, context: ResolutionContext): Node | null {
  const caller = context.getNodeById?.(ref.fromNodeId);
  if (!caller || caller.kind !== 'method' || caller.isStatic === true) return null;
  return innermostNamespace(ref, context) ?? null;
}

/**
 * What `owner` declares `name` as: for an instance variable (`ivar`), a
 * field `@name`, a getter or property `name`, or an `initialize` parameter
 * `@name`; else a getter or property `name`. The type they agree on, null
 * when one is untyped or they differ, undefined when `owner` declares none.
 */
function declaredTypes(owner: string, name: string, context: ResolutionContext, ivar: boolean): WrittenType | null | undefined {
  const written: (WrittenType | null)[] = [];
  const nodes = [
    ...(ivar ? context.getNodesByQualifiedName(`${owner}::@${name}`) : []),
    ...context.getNodesByQualifiedName(`${owner}::${name}`),
    ...context.getNodesByQualifiedName(`${owner}::${name}?`),
  ];
  for (const n of nodes) {
    if (n.language !== 'crystal' || n.isStatic === true || (n.kind !== 'field' && n.kind !== 'property')) continue;
    const sig = (n.signature ?? '').replace(/^@?[A-Za-z_]\w*[?!]?/, '');
    written.push(/^\s*:\s/.test(sig) ? writtenType(sig.replace(/^\s*:\s*/, ''), n.filePath, n.startLine) : null);
  }
  if (ivar) {
    for (const init of context.getNodesByQualifiedName(`${owner}::initialize`)) {
      if (init.language !== 'crystal' || init.kind !== 'method' || init.isStatic === true) continue;
      for (const p of defParameters(init, context)) if (p.ivar && p.name === name) written.push(p.type);
    }
  }
  if (written.length === 0) return undefined;
  const first = written[0]!;
  return first && written.every((w) => w && w.path === first.path && w.absolute === first.absolute) ? first : null;
}

/**
 * The binding of the local `name` the calling def last makes before `ref`:
 * undefined when it makes none (the name is then a getter's, or nothing),
 * else the type it gives, or null.
 */
function localBinding(name: string, ref: UnresolvedRef, context: ResolutionContext): WrittenType | null | undefined {
  const caller = context.getNodeById?.(ref.fromNodeId);
  if (!caller) return undefined;
  let memo = LOCAL_BINDINGS.get(context);
  if (!memo) LOCAL_BINDINGS.set(context, (memo = new Map()));
  let bindings = memo.get(caller.id);
  if (!bindings) memo.set(caller.id, (bindings = readBindings(caller, context)));
  const of = bindings.get(name);
  if (!of) return undefined;
  // The last binding on a line before the call's.
  let lo = 0;
  let hi = of.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (of[mid]!.line < ref.line) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? undefined : of[lo - 1]!.type;
}

/**
 * Every binding of a local name in `caller`'s own lines (a def's, or for code
 * outside any def, the lines no def of its file holds), by name, in line
 * order: its parameters, typed declarations, assignments, block parameters
 * and `rescue` variables. Read in one pass over those lines.
 */
function readBindings(caller: Node, context: ResolutionContext): Map<string, Binding[]> {
  const out = new Map<string, Binding[]>();
  const bind = (name: string, line: number, type: WrittenType | null): void => {
    const list = out.get(name);
    if (list) list.push({ line, type });
    else out.set(name, [{ line, type }]);
  };
  const lines = context.getFileLines?.(caller.filePath) ?? context.readFile(caller.filePath)?.split(/\r?\n/) ?? [];
  const isDef = caller.kind === 'method' || caller.kind === 'function';
  if (isDef) for (const p of defParameters(caller, context)) if (!p.ivar) bind(p.name, caller.startLine, p.type);
  // Code outside a def skips the defs written inside its range.
  const defs = isDef ? [] : defsInFile(caller.filePath, context).filter((d) => d.startLine >= caller.startLine && d.endLine <= caller.endLine);
  let next = 0;
  for (let line = isDef ? caller.startLine + 1 : caller.startLine; line <= caller.endLine && line <= lines.length; line++) {
    while (next < defs.length && defs[next]!.endLine < line) next++;
    if (next < defs.length && defs[next]!.startLine <= line) {
      line = defs[next]!.endLine;
      continue;
    }
    const text = codeOf(lines[line - 1]!);
    if (text.length > 10_000) continue;
    for (const statement of text.split(';')) {
      const declared = /^\s*([a-z_]\w*)\s+:\s+(.*)$/.exec(statement);
      if (declared) {
        bind(declared[1]!, line, writtenType(declared[2]!, caller.filePath, line));
        continue;
      }
      const assigned = /^\s*(?:(?:if|unless|while|until|elsif)\s+\(?\s*)?([a-z_]\w*)\s*(?:\|\||&&)?=(?![=~>])\s*(.*)$/.exec(statement);
      if (assigned) {
        bind(assigned[1]!, line, constructedType(assigned[2]!, caller.filePath, line));
        continue;
      }
      const several = /^\s*((?:\*?[a-z_]\w*\s*,\s*)+\*?[a-z_]\w*)\s*=(?![=~>])/.exec(statement);
      if (several) for (const n of several[1]!.split(',')) bind(n.trim().replace(/^\*/, ''), line, null);
      const rescued = /^\s*rescue\s+([a-z_]\w*)(?:\s+:\s+(.*))?$/.exec(statement);
      if (rescued) bind(rescued[1]!, line, rescued[2] ? writtenType(rescued[2], caller.filePath, line) : null);
      for (const block of statement.matchAll(/(?:\bdo|\{)\s*\|([^|]*)\|/g)) {
        for (const n of block[1]!.split(',')) {
          const param = /^\s*\(?\s*\*?([a-z_]\w*)/.exec(n);
          if (param) bind(param[1]!, line, null);
        }
      }
    }
  }
  return out;
}

/** The defs (methods and top-level functions) of a file, by start line. */
function defsInFile(filePath: string, context: ResolutionContext): Node[] {
  let memo = DEF_RANGES.get(context);
  if (!memo) DEF_RANGES.set(context, (memo = new Map()));
  let defs = memo.get(filePath);
  if (!defs) {
    defs = context.getNodesInFile(filePath).filter((n) => n.kind === 'method' || n.kind === 'function')
      .sort((a, b) => a.startLine - b.startLine);
    memo.set(filePath, defs);
  }
  return defs;
}

/** A def's parameters: each one's name, whether it assigns an instance variable (`@x : T`), and its type. */
function defParameters(def: Node, context: ResolutionContext): { name: string; ivar: boolean; type: WrittenType | null }[] {
  const lines = context.getFileLines?.(def.filePath) ?? context.readFile(def.filePath)?.split(/\r?\n/) ?? [];
  // The header, over as many lines as its parentheses take.
  let header = '';
  for (let line = def.startLine; line <= def.endLine && line <= lines.length && line < def.startLine + 64; line++) {
    header += `${codeOf(lines[line - 1]!)}\n`;
    const open = header.indexOf('(');
    if (open < 0 || closingParen(header, open) >= 0) break;
  }
  const open = /^\s*(?:(?:private|protected|abstract)\s+)*def\s+[^\s(]+\s*\(/.exec(header);
  if (!open) return [];
  const close = closingParen(header, open[0].length - 1);
  if (close < 0) return [];
  const params: { name: string; ivar: boolean; type: WrittenType | null }[] = [];
  for (const raw of splitTopLevel(header.slice(open[0].length, close - 1))) {
    const p = raw.replace(/\s+/g, ' ').trim();
    if (/^[*&]/.test(p)) {
      const splat = /^[*&]{1,2}([a-z_]\w*)/.exec(p);
      if (splat) params.push({ name: splat[1]!, ivar: false, type: null });
      continue;
    }
    // `external internal : T`: the internal name is the one bound.
    const head = /^(?:[a-z_]\w* )?(@{1,2})?([a-z_]\w*)/.exec(p);
    if (!head) continue;
    const rest = p.slice(head[0].length);
    params.push({
      name: head[2]!,
      ivar: head[1] === '@',
      type: /^ ?: /.test(rest) ? writtenType(rest.replace(/^ ?: /, ''), def.filePath, def.startLine) : null,
    });
  }
  return params;
}

/** The parts of a parameter list between its top-level commas. */
function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts.filter((p) => p.trim() !== '');
}

/** The index past the group opening at `open`, -1 when it doesn't close. */
function closingParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * The type a type expression written at `line` names when it is a plain
 * constant path, with type arguments (`Box(Int32)`) or nilable (`Logger?`),
 * and nothing after it but a default value: null for anything else
 * (`Logger.class`, `Logger ->`, `A | B`, `Pointer(A)*`).
 */
function writtenType(text: string, filePath: string, line: number): WrittenType | null {
  const m = /^\s*(::)?([A-Z]\w*(?:::[A-Z]\w*)*)/.exec(text);
  if (!m) return null;
  let i = m[0].length;
  if (text[i] === '(') {
    i = closingParen(text, i);
    if (i < 0) return null;
  }
  if (text[i] === '?') i++;
  return /^\s*(?:=(?![=~>])[\s\S]*)?$/.test(text.slice(i)) ? { path: m[2]!, absolute: m[1] !== undefined, filePath, line } : null;
}

/**
 * The type a value written at `line` constructs when it is a lone `T.new`,
 * `A::B.new(…)` or `Box(Int32).new`, arguments, a block, or arguments
 * without parentheses after it, and nothing it is passed through: null for
 * anything else (`T.build`, `T.new.tap {…}`, `x || T.new`).
 */
function constructedType(value: string, filePath: string, line: number): WrittenType | null {
  const m = /^\s*(::)?([A-Z]\w*(?:::[A-Z]\w*)*)/.exec(value);
  if (!m) return null;
  let i = m[0].length;
  if (value[i] === '(') {
    i = closingParen(value, i);
    if (i < 0) return null;
  }
  const called = /^\s*\.\s*new(?![\w?!])/.exec(value.slice(i));
  if (!called) return null;
  i += called[0].length;
  if (value[i] === '(') {
    i = closingParen(value, i);
    if (i < 0) return null;
  }
  const rest = value.slice(i);
  return /^\s*$|^\s*(?:do\b|\{)|^[ \t]+[\w:@"'[(-]/.test(rest) && !/^\s*[.&|+*/%]/.test(rest)
    ? { path: m[2]!, absolute: m[1] !== undefined, filePath, line } : null;
}

/** A line with its string and char literals emptied and its comment cut. */
function codeOf(line: string): string {
  if (!line.includes('"') && !line.includes("'") && !line.includes('#')) return line;
  const code = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, (s) => `${s[0]}${s[0]}`);
  const hash = code.indexOf('#');
  return hash < 0 ? code : code.slice(0, hash);
}
