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
 * bare name (`main`), a namespaced one's absolute path (`::app::run`). Words
 * before it say what is known of it (TclLookup): `import ::lib::f`. No key
 * holds a blank.
 *
 * The edge a chain resolved to carries it too (`refCandidates`), so a sync
 * that re-opens the edge resolves the reference a full index would.
 */
export const TCL_CHAIN_MARK = 'tcl-chain()';

/** One name a call is looked up by, and what the calling file says of it. */
export interface TclLookup {
  key: string;
  /** Brought by a `namespace import`: Tcl imports only what the namespace exports. */
  import?: boolean;
  /** The calling file itself exports it, above the import. */
  exported?: boolean;
  /** Imported with `-force`, which replaces a command already there. */
  force?: boolean;
  /** Whether the import brings it can't be told: if the project defines it, the call links nothing. */
  unsure?: boolean;
  /** The call is written at file scope and runs once the file has been read (an `after` or Tk callback). */
  later?: boolean;
}

const FLAGS = ['import', 'exported', 'force', 'unsure', 'later'] as const;

/** The key an import that was not followed stands under: it may bring any name. */
export const TCL_ANY_KEY = '*';

export function writeTclLookup(lookup: TclLookup): string {
  return [...FLAGS.filter((f) => lookup[f]), lookup.key].join(' ');
}

function readTclLookup(entry: string): TclLookup {
  const words = entry.split(' ');
  const lookup: TclLookup = { key: words.pop()! };
  for (const f of FLAGS) if (words.includes(f)) lookup[f] = true;
  return lookup;
}

/** The lookup chain a Tcl call's reference records, or null for one that records none. */
export function tclChain(ref: { candidates?: string[] }): TclLookup[] | null {
  const c = ref.candidates;
  return c && c[0] === TCL_CHAIN_MARK ? c.slice(1).map(readTclLookup) : null;
}
