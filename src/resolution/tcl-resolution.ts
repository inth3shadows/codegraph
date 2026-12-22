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
 * - some in the calling file: each of them, since each is a definition the
 *   call may run (a proc defined twice under different conditions);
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
    const targets = inFile.length > 0 ? inFile : procs.length === 1 ? procs : [];
    const [first, ...rest] = targets;
    if (!first) return null;
    return {
      original: ref,
      targetNodeId: first.id,
      confidence: 0.9,
      resolvedBy: 'qualified-name',
      ...(rest.length > 0 ? { alsoTargets: rest.map((n) => ({ targetNodeId: n.id })) } : {}),
    };
  }
  return null;
}
