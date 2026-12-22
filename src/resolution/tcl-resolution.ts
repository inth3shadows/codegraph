/**
 * A Tcl call is the command Tcl's own lookup finds (namespace(n), NAME
 * RESOLUTION), never a project-wide name match.
 *
 * The extractor records, on each call's reference, the names Tcl looks the
 * command up by, in order (extraction/tcl-chain.ts): an absolute name is that
 * command; any other is the calling namespace's own, then what the file
 * imports into it; the global namespace is looked in only from itself. For
 * each name in turn, the procs (never a variable) the project defines by it:
 *
 * - some in the calling file: one of them, the definition in force when the
 *   call runs. A call read at file scope runs as the file is read, so it is
 *   the nearest definition before it (the first, when none is and no other
 *   file defines the name: one that does may have been read by then); a call
 *   in a proc body or a callback runs once the file has been read, so it is
 *   the last one. Never all of them: K test bodies that each define and call
 *   `p` would make K*K edges;
 * - else all in one other file: the last one, for the same reason;
 * - else (none, or in several other files, which the call can't choose
 *   between): no edge.
 *
 * A name an import brings (`namespace import ::lib::*`) links only a proc its
 * own file exports, or the calling file does above the import: Tcl imports
 * nothing else. When the project defines the name and that can't be told, the
 * call links nothing: the export may be written elsewhere, or not at all, and
 * then another command runs. An import with `-force` replaces the command
 * already there, so a name both it and an earlier one define links nothing.
 *
 * The first name any proc is defined by decides, edge or none: the names
 * after it are only looked in when Tcl would. A call whose reference records
 * no names (a builtin claimed by the extractor records nothing at all) links
 * nothing.
 *
 * Not followed (missing edges, never wrong ones): `rename`, `interp alias`,
 * an import or `namespace path` written in another file, a call from a
 * namespace to a global proc it reaches through those, and the commands of
 * the known limits in extraction/languages/tcl.ts.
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
  const chain = tclChain(ref) ?? [];
  // Whether the project defines a name, or can't be said not to.
  const mayBe = (l: TclLookup): boolean => l.key === TCL_ANY_KEY || definitionsOf(l.key, context).count > 0;
  for (let i = 0; i < chain.length; i++) {
    const lookup = chain[i]!;
    if (!mayBe(lookup)) continue;
    if (lookup.unsure) return null;
    const { target, above } = inForce(definitionsOf(lookup.key, context), lookup, ref, context);
    if (!target || (lookup.import && !lookup.exported && !target.isExported)) return null;
    // A later import may have replaced it, or stood in for one not yet defined.
    if (chain.slice(i + 1).some((l) => (l.force || !above) && mayBe(l))) return null;
    return { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'qualified-name' };
  }
  return null;
}

function compareStart(a: Node, b: Node): number {
  return a.startLine - b.startLine || a.startColumn - b.startColumn;
}

/** Of a command's definitions, the one in force when `ref` runs, null when that can't be told; `above`: it is there by then. */
function inForce(defs: Definitions, lookup: TclLookup, ref: UnresolvedRef, context: ResolutionContext): { target: Node | null; above: boolean } {
  const own = defs.byFile.get(ref.filePath);
  // In other files only: the last definition of the one file, once it is read.
  if (!own) {
    const [list] = defs.byFile.values();
    return { target: defs.byFile.size === 1 ? list![list!.length - 1]! : null, above: true };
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
 * runs in can't say which: no edge. A `package require` names no file, and
 * never a proc or a variable of that name.
 */
export function resolveTclImport(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const written = path.posix.normalize(ref.referenceName.replace(/\\/g, '/'));
  const base = path.posix.basename(written);
  const files = context.getNodesByName(base).filter((n) => n.kind === 'file' && n.language === 'tcl');
  const at = (p: string): Node | undefined => files.find((n) => n.filePath === p);
  const tail = `/${written.replace(/^(?:\.\.?\/)+/, '')}`;
  const ends = files.filter((n) => `/${n.filePath}`.endsWith(tail));
  const target = at(path.posix.join(path.posix.dirname(ref.filePath), written)) ?? at(written) ?? (ends.length === 1 ? ends[0] : undefined);
  return target && target.filePath !== ref.filePath ? { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'file-path' } : null;
}
