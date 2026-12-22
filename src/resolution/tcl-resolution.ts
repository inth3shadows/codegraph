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

/** The resolution of a Tcl call; null leaves it unresolved (no other strategy runs). */
export function resolveTclCall(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  for (const key of tclChain(ref) ?? []) {
    const procs = context.getNodesByQualifiedName(key)
      .filter((n) => n.language === 'tcl' && (n.kind === 'function' || n.kind === 'method'));
    if (procs.length === 0) continue;
    const inFile = procs.filter((n) => n.filePath === ref.filePath);
    const target = inFile.length > 0 ? inForce(inFile, ref, context) : procs.length === 1 ? procs[0]! : null;
    if (!target) return null;
    return { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'qualified-name' };
  }
  return null;
}

/** Of the calling file's definitions of one command, the one in force when `ref` runs. */
function inForce(defs: Node[], ref: UnresolvedRef, context: ResolutionContext): Node {
  if (defs.length === 1) return defs[0]!;
  const before = (n: Node): boolean => n.startLine < ref.line || (n.startLine === ref.line && n.startColumn < ref.column);
  const later = (a: Node, b: Node): Node => (b.startLine > a.startLine || (b.startLine === a.startLine && b.startColumn > a.startColumn) ? b : a);
  const caller = context.getNodeById?.(ref.fromNodeId);
  // Read at file scope: the nearest definition above the call.
  if (caller?.kind === 'file') {
    let nearest: Node | null = null;
    for (const n of defs) if (before(n)) nearest = nearest ? later(nearest, n) : n;
    if (nearest) return nearest;
    return defs.reduce((a, b) => (later(a, b) === a ? b : a));
  }
  return defs.reduce(later);
}
