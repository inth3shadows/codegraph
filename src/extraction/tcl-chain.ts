/**
 * A Tcl call names a command the way Tcl looks it up (namespace(n), NAME
 * RESOLUTION): an absolute name (`::a::f`) is that command; any other is
 * looked for in the namespace the call runs in. The extractor knows which
 * namespace that is, and what the file imports into it; the resolver does
 * not. So the extractor writes into the reference's `candidates`, after this
 * mark, the one name the call may link, then the names of what may stand in
 * its place (an import, the global command of the name), which only ever
 * keep it from linking (resolution/tcl-resolution.ts).
 *
 * A key is a command's qualified name as the index stores it: a global proc's
 * bare name (`main`), a namespaced one's absolute path (`::app::run`). A word
 * before it says what is known of it (TclLookup): `force ::lib::f`. No key
 * holds a blank.
 *
 * The edge a chain resolved to carries it too (`refCandidates`), so a sync
 * that re-opens the edge resolves the reference a full index would.
 */
export const TCL_CHAIN_MARK = 'tcl-chain()';

/** One name of a call's chain, and what the calling file says of it. */
export interface TclLookup {
  key: string;
  /** Of what may stand in the proc's place: it replaces one already defined (`namespace import -force`); without, only one not defined yet. */
  force?: boolean;
  /** Of the call's own name: the call is written at file scope and runs once the file has been read (an `after` or Tk callback). */
  later?: boolean;
}

/** The key of an import whose names can't be told: it may bring any. */
export const TCL_ANY_KEY = '*';

export function writeTclLookup(lookup: TclLookup): string {
  return `${lookup.force ? 'force ' : ''}${lookup.later ? 'later ' : ''}${lookup.key}`;
}

function readTclLookup(entry: string): TclLookup {
  const words = entry.split(' ');
  const lookup: TclLookup = { key: words.pop()! };
  if (words.includes('force')) lookup.force = true;
  if (words.includes('later')) lookup.later = true;
  return lookup;
}

/** The lookup chain a Tcl call's reference records, or null for one that records none. */
export function tclChain(ref: { candidates?: string[] }): TclLookup[] | null {
  const c = ref.candidates;
  return c && c[0] === TCL_CHAIN_MARK ? c.slice(1).map(readTclLookup) : null;
}
