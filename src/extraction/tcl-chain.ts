/**
 * A Tcl call names a command the way Tcl looks it up (namespace(n), NAME
 * RESOLUTION): an absolute name (`::a::f`) is that command; any other is
 * looked for in the namespace the call runs in, then among the commands that
 * namespace imports, and a call in the global namespace in the global one.
 * The extractor knows which namespace that is and what the file imports into
 * it; the resolver does not. So the extractor writes the names to look up, in
 * order, into the reference's `candidates`, after this mark, and the resolver
 * looks up those and nothing else (resolution/tcl-resolution.ts).
 *
 * A key is a command's qualified name as the index stores it: a global proc's
 * bare name (`main`), a namespaced one's absolute path (`::app::run`).
 *
 * The edge a chain resolved to carries it too (`refCandidates`), so a sync
 * that re-opens the edge resolves the reference a full index would.
 */
export const TCL_CHAIN_MARK = 'tcl-chain()';

/** The lookup chain a Tcl call's reference records, or null for one that records none. */
export function tclChain(ref: { candidates?: string[] }): string[] | null {
  const c = ref.candidates;
  return c && c[0] === TCL_CHAIN_MARK ? c.slice(1) : null;
}
