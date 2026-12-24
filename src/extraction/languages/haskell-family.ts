import type { Language, Node } from '../../types';

/**
 * The languages read by Haskell's rules: curried application, operators as
 * functions, one symbol per multi-equation definition, and `M.f` naming `f`
 * in the module the file's imports call `M`.
 */
export const HASKELL_FAMILY: ReadonlySet<Language> = new Set<Language>(['haskell']);

/**
 * What the syntax tree says of a call's name, in the reference's `candidates`
 * after this mark:
 *
 * - where the definition it means starts (`line:column`), when a `where`, a
 *   `let` or a `do` block defines it, else ''. Which of a file's many `go` a
 *   call means is a matter of scope, and the name does not say;
 * - each constructor whose `C{..}` pattern is nearer than that definition,
 *   but one whose pattern names that field itself. Should `C` have a field of
 *   the name, the call is of the value it binds.
 *
 * The edge keeps the record, so a sync that re-opens it resolves the same reference.
 */
export const HASKELL_LOCAL_MARK = 'haskell-local()';

/** Beside a module's export list: its fields are read by pattern and update only, and are no functions. */
export const HASKELL_NO_SELECTORS = 'NoFieldSelectors';

/** Where the definition a call names starts, for a call to a local definition; null for any other. */
export function haskellLocalOf(ref: { candidates?: string[] }): string | null {
  const c = ref.candidates;
  return c?.[0] === HASKELL_LOCAL_MARK ? c[1] || null : null;
}

/** The constructors of the `C{..}` patterns that may bind a call's name. */
export function haskellWildcardsOf(ref: { candidates?: string[] }): string[] {
  const c = ref.candidates;
  return c?.[0] === HASKELL_LOCAL_MARK ? c.slice(2) : [];
}

/** The definition or type a symbol is written in, by qualified name: `M::T` of `M::T::field`. */
export function haskellOwner(n: Node): string {
  return n.qualifiedName.slice(0, Math.max(0, n.qualifiedName.length - n.name.length - 2));
}

/** Whether `inner` is written inside `outer`, by line and column. */
export function haskellHolds(outer: Node, inner: Node): boolean {
  const after = inner.startLine - outer.startLine || inner.startColumn - outer.startColumn;
  const before = outer.endLine - inner.endLine || outer.endColumn - inner.endColumn;
  return after >= 0 && before >= 0;
}

/**
 * A file's symbols that code elsewhere in it, or in a file that imports it,
 * can name: not a definition nested in another (a `where` helper, private
 * when what holds it has no name of its own), nor an instance's method, which
 * only its class's name reaches.
 */
export function haskellTopLevel(nodes: readonly Node[]): Node[] {
  const closed = new Set<string>();
  // `instance Logger` of a class without parameters has the class's own name.
  const instances = new Map<string, Node[]>();
  const classes = new Set<string>();
  for (const n of nodes) {
    if (n.kind === 'function' || n.kind === 'method') closed.add(n.qualifiedName);
    else if (n.kind === 'trait') classes.add(n.qualifiedName);
    else if (n.kind === 'class') {
      const same = instances.get(n.qualifiedName);
      if (same) same.push(n);
      else instances.set(n.qualifiedName, [n]);
    }
  }
  return nodes.filter((n) => {
    if (n.kind === 'file' || n.kind === 'import' || n.kind === 'namespace' || n.kind === 'class' || n.visibility === 'private') return false;
    const owner = haskellOwner(n);
    if (closed.has(owner)) return false;
    const held = instances.get(owner);
    return !held || (classes.has(owner) && !held.some((i) => haskellHolds(i, n)));
  });
}

/** Where the block comment that opens at `at` ends; one may hold others. */
export function haskellCommentEnd(source: string, at: number): number {
  const brackets = /\{-|-\}/g;
  brackets.lastIndex = at;
  let depth = 0;
  for (let m = brackets.exec(source); m; m = brackets.exec(source)) {
    depth += m[0] === '{-' ? 1 : -1;
    if (depth === 0) return brackets.lastIndex;
  }
  return source.length;
}

/** Where the code or block comment starts that follows the spaces, line comments, `#!` line and `#if` lines at a file's head. */
function haskellHeadEnd(source: string, from: number): number {
  const token = /\s+|--+[^\n]*|#[^\n]*/y;
  let at = from;
  for (;;) {
    token.lastIndex = at;
    const skipped = token.exec(source)?.[0];
    if (skipped === undefined) return at;
    at += skipped.length;
    // A `#define` goes on after a line that ends in a backslash.
    while (skipped.startsWith('#') && /\\\r?$/.test(source.slice(Math.max(from, at - 2), at)) && at < source.length) {
      const next = source.indexOf('\n', at + 1);
      at = next < 0 ? source.length : next;
    }
  }
}

/** `text` without its comments. */
function withoutComments(text: string): string {
  const comment = /\{-|--[^\n]*/g;
  let code = '';
  let from = 0;
  for (let m = comment.exec(text); m; m = comment.exec(text)) {
    code += `${text.slice(from, m.index)} `;
    from = m[0] === '{-' ? haskellCommentEnd(text, m.index) : comment.lastIndex;
    comment.lastIndex = from;
  }
  return code + text.slice(from);
}

/**
 * The extensions the pragmas at a file's head turn on (true) and off (false):
 * `NoArrows` turns `Arrows` off. A pragma a comment holds is none, and one a
 * package's settings make up for is not written anywhere here.
 */
export function haskellExtensions(source: string): Map<string, boolean> {
  const found = new Map<string, boolean>();
  for (let at = 0; ; ) {
    at = haskellHeadEnd(source, at);
    if (!source.startsWith('{-', at)) return found;
    const end = haskellCommentEnd(source, at);
    const pragma = /^\{-#\s*(LANGUAGE|OPTIONS_GHC|OPTIONS)\b([^]*)#-\}$/i.exec(source.slice(at, end));
    const names = pragma?.[1]!.toUpperCase() === 'LANGUAGE'
      ? withoutComments(pragma[2]!).matchAll(/(\w+)/g)
      : pragma?.[2]!.matchAll(/(?<=[\s"])-X(\w+)/g);
    for (const [, name] of names ?? []) {
      const off = /^No(?=[A-Z])/.test(name!);
      found.set(off ? name!.slice(2) : name!, !off);
    }
    at = end;
  }
}
