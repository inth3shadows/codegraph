import type { Language, Node } from '../../types';

/**
 * The languages read by Haskell's rules: curried application, operators as
 * functions, one symbol per multi-equation definition, and `M.f` naming `f`
 * in the module the file's imports call `M`.
 */
export const HASKELL_FAMILY: ReadonlySet<Language> = new Set<Language>(['haskell']);

/**
 * A call to a name a `where`, a `let` or a `do` block defines: the reference
 * holds, after this mark in its `candidates`, where that definition starts
 * (`line:column`). Which of a file's many `go` a call means is a matter of
 * scope, which the syntax tree says and the name does not. The edge keeps the
 * record, so a sync that re-opens it resolves the same reference.
 */
export const HASKELL_LOCAL_MARK = 'haskell-local()';

/** Where the definition a call names starts, for a call to a local definition; null for any other. */
export function haskellLocalOf(ref: { candidates?: string[] }): string | null {
  const c = ref.candidates;
  return c?.[0] === HASKELL_LOCAL_MARK ? c[1] ?? null : null;
}

/** The definition or type a symbol is written in, by qualified name: `M::T` of `M::T::field`. */
export function haskellOwner(n: Node): string {
  return n.qualifiedName.slice(0, Math.max(0, n.qualifiedName.length - n.name.length - 2));
}

/**
 * A file's symbols that code elsewhere in it, or in a file that imports it,
 * can name: not a definition nested in another (a `where` helper), nor an
 * instance's method, which only its class's name reaches.
 */
export function haskellTopLevel(nodes: readonly Node[]): Node[] {
  const closed = new Set<string>();
  for (const n of nodes) if (n.kind === 'function' || n.kind === 'method' || n.kind === 'class') closed.add(n.qualifiedName);
  return nodes.filter((n) => n.kind !== 'file' && n.kind !== 'import' && n.kind !== 'namespace' && n.kind !== 'class' && !closed.has(haskellOwner(n)));
}
