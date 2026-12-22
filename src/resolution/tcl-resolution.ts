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
 *   the nearest definition before it (the first, when none is); a call in a
 *   proc body runs once the file has been read, so it is the last one. Never
 *   all of them: K test bodies that each define and call `p` would make K*K
 *   edges;
 * - else exactly one in the project: that one;
 * - else (none, or several in other files, which the call can't choose
 *   between): no edge.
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
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { tclChain } from '../extraction/tcl-chain';

/** Whether `ref` is a Tcl call, which this module alone answers. */
export function isTclCallRef(ref: UnresolvedRef): boolean {
  return ref.language === 'tcl' && ref.referenceKind === 'calls';
}

/** The procs defined by one name: how many, and each file's, in source order. */
interface Definitions {
  count: number;
  /** The one, when there is exactly one. */
  only: Node | null;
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
  defs = { count: 0, only: null, byFile: new Map() };
  for (const n of context.getNodesByQualifiedName(key)) {
    if (n.language !== 'tcl' || (n.kind !== 'function' && n.kind !== 'method')) continue;
    defs.count++;
    defs.only = defs.count === 1 ? n : null;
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
  for (const key of tclChain(ref) ?? []) {
    const defs = definitionsOf(key, context);
    if (defs.count === 0) continue;
    const inFile = defs.byFile.get(ref.filePath);
    const target = inFile ? inForce(inFile, ref, context) : defs.only;
    if (!target) return null;
    return { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'qualified-name' };
  }
  return null;
}

function compareStart(a: Node, b: Node): number {
  return a.startLine - b.startLine || a.startColumn - b.startColumn;
}

/** Of the calling file's definitions of one command, in source order, the one in force when `ref` runs. */
function inForce(defs: Node[], ref: UnresolvedRef, context: ResolutionContext): Node {
  if (defs.length === 1) return defs[0]!;
  const caller = context.getNodeById?.(ref.fromNodeId);
  // In a proc body: the last definition, the one in force once the file is read.
  if (caller?.kind !== 'file') return defs[defs.length - 1]!;
  // Read at file scope: the nearest definition above the call, else the first.
  let lo = 0;
  let hi = defs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const d = defs[mid]!;
    if (d.startLine < ref.line || (d.startLine === ref.line && d.startColumn < ref.column)) lo = mid + 1;
    else hi = mid;
  }
  return defs[lo > 0 ? lo - 1 : 0]!;
}
