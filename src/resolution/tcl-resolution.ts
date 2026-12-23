/**
 * A Tcl call is the command Tcl's own lookup finds (namespace(n), NAME
 * RESOLUTION), never a project-wide name match.
 *
 * The extractor records, on each call's reference, the one name the call may
 * link (extraction/tcl-chain.ts): an absolute name is that command; any other
 * is the calling namespace's own, and the global namespace is looked in only
 * from itself. Of the procs (never a variable) the project defines by it:
 *
 * - some in the calling file: one of them, the definition in force when the
 *   call runs. A call read at file scope runs as the file is read, so it is
 *   the nearest definition before it (the first, when none is and no other
 *   file defines the name: one that does may have been read by then); a call
 *   in a proc body or a callback runs once the file has been read, so it is
 *   the last one. Never all of them: K test bodies that each define and call
 *   `p` would make K*K edges;
 * - else the only one: a file that defines the name twice may run either (an
 *   `if` on the platform, a proc that redefines it), and so may two files;
 * - else (none, or several in other files): no edge.
 *
 * After it come the names of what may stand in its place, which are never
 * linked: what the file imports into the namespace, and what a relative name
 * means before the namespace defines it. Which command an import brings
 * depends on what was defined, exported, imported and forgotten when it ran,
 * in every file, and following it linked wrong procs round after round
 * (#3568 review, rounds 5 and 6). So an import only takes away: where the
 * project defines what one names, the call links nothing if the import is
 * forced, or if the call runs before its own proc is defined.
 *
 * Not followed (missing edges, never wrong ones): `rename`, `interp alias`,
 * a command reached through an import or a `namespace path`, a call from a
 * namespace to a global proc, and the commands of the known limits in
 * extraction/languages/tcl.ts. Not seen: an import with `-force` written in
 * another file than the call, what such a file imports into the namespace the
 * import names, and that a call runs before the `source` of its own proc's file.
 */
import * as path from 'path';
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { TCL_ANY_KEY, tclChain, type TclLookup } from '../extraction/tcl-chain';

/** Whether `ref` is a Tcl call, which this module alone answers. */
export function isTclCallRef(ref: UnresolvedRef): boolean {
  return ref.language === 'tcl' && ref.referenceKind === 'calls';
}

/** The procs defined by one name: how many, and each file's, in source order. */
interface Definitions {
  count: number;
  byFile: Map<string, Node[]>;
}

/**
 * Each name's definitions, per context, looked up once: a file of K test
 * bodies that each define and call `p` asked for, and filtered, all K
 * definitions on each of its K calls (V3-3). Dropped with the resolver's
 * other caches (clearTclResolutionMemos).
 */
const definitionMemos = new WeakMap<ResolutionContext, Map<string, Definitions>>();

function definitionsOf(key: string, context: ResolutionContext): Definitions {
  let memo = definitionMemos.get(context);
  if (!memo) definitionMemos.set(context, (memo = new Map()));
  let defs = memo.get(key);
  if (defs) return defs;
  defs = { count: 0, byFile: new Map() };
  for (const n of context.getNodesByQualifiedName(key)) {
    if (n.language !== 'tcl' || (n.kind !== 'function' && n.kind !== 'method')) continue;
    defs.count++;
    const list = defs.byFile.get(n.filePath);
    if (list) list.push(n);
    else defs.byFile.set(n.filePath, [n]);
  }
  for (const list of defs.byFile.values()) list.sort(compareStart);
  memo.set(key, defs);
  return defs;
}

/** Drop the per-context Tcl memos (with the resolver's other caches, on every sync). */
export function clearTclResolutionMemos(context: ResolutionContext): void {
  definitionMemos.delete(context);
}

/** The resolution of a Tcl call; null leaves it unresolved (no other strategy runs). */
export function resolveTclCall(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const [own, ...others] = tclChain(ref) ?? [];
  if (!own) return null;
  const { target, above } = inForce(definitionsOf(own.key, context), own, ref, context);
  if (!target) return null;
  const mayBe = (l: TclLookup): boolean => l.key === TCL_ANY_KEY || definitionsOf(l.key, context).count > 0;
  if (others.some((l) => (l.force || !above) && mayBe(l))) return null;
  return { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'qualified-name' };
}

function compareStart(a: Node, b: Node): number {
  return a.startLine - b.startLine || a.startColumn - b.startColumn;
}

/** Of a command's definitions, the one in force when `ref` runs, null when that can't be told; `above`: it is there by then. */
function inForce(defs: Definitions, lookup: TclLookup, ref: UnresolvedRef, context: ResolutionContext): { target: Node | null; above: boolean } {
  const own = defs.byFile.get(ref.filePath);
  // In other files only: the one definition there is.
  if (!own) {
    const [list] = defs.byFile.values();
    return { target: defs.count === 1 ? list![0]! : null, above: true };
  }
  // In a proc body or a callback: the last definition, the one in force once the file is read.
  if (lookup.later || context.getNodeById?.(ref.fromNodeId)?.kind !== 'file') return { target: own[own.length - 1]!, above: true };
  // Read at file scope: the nearest definition above the call.
  let lo = 0;
  let hi = own.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const d = own[mid]!;
    if (d.startLine < ref.line || (d.startLine === ref.line && d.startColumn < ref.column)) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0) return { target: own[lo - 1]!, above: true };
  return { target: defs.count === own.length ? own[0]! : null, above: false };
}

/** Whether `ref` is a Tcl `source` or `package require`, which this module alone answers. */
export function isTclImportRef(ref: UnresolvedRef): boolean {
  return ref.language === 'tcl' && ref.referenceKind === 'imports';
}

/**
 * The Tcl file a `source` names: the one beside the sourcing file, else the
 * one at that path from the project's root (where a script is often run
 * from), else the only one whose path ends so. Several, and the directory Tcl
 * runs in can't say which: no edge. An absolute path is a file of the machine,
 * not of the project: no edge. A `package require` names no file, and
 * never a proc or a variable of that name.
 */
export function resolveTclImport(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const written = path.posix.normalize(ref.referenceName.replace(/\\/g, '/'));
  if (/^(?:\/|~|[A-Za-z]:)/.test(written)) return null;
  const base = path.posix.basename(written);
  const files = context.getNodesByName(base).filter((n) => n.kind === 'file' && n.language === 'tcl');
  const at = (p: string): Node | undefined => files.find((n) => n.filePath === p);
  const tail = `/${written.replace(/^(?:\.\.?\/)+/, '')}`;
  const ends = files.filter((n) => `/${n.filePath}`.endsWith(tail));
  const target = at(path.posix.join(path.posix.dirname(ref.filePath), written)) ?? at(written) ?? (ends.length === 1 ? ends[0] : undefined);
  return target && target.filePath !== ref.filePath ? { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'file-path' } : null;
}
