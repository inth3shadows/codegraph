import { HASKELL_LOCAL_MARK } from './languages/haskell-family';
import { CSHARP_CALL_MARK } from './csharp-call-record';
import { TCL_CHAIN_MARK } from './tcl-chain';

/**
 * A TypeScript import type, `import("./m").A.B`, names `B` in module `./m`'s
 * exports, as `import * as ns from "./m"` then `ns.A.B` would. Both extractors
 * record that on the reference to its last name, in the reference's
 * `candidates`: this mark, the module, the names written between the call and
 * the reference (`A`), and the reference's own name (`B`). The resolver reads
 * it there (`typeQualifier` in resolution/import-resolver.ts) and never from
 * the source text, so a line break or a comment anywhere in the import type
 * changes nothing, and resolving a file of them costs its size.
 *
 * The kernel writes the same list (`import_type_record` in
 * codegraph-kernel/src/tsjs/extractors.rs), and its resolver reads it
 * (`recorded_import_type` in codegraph-kernel/src/resolve/import_rest.rs).
 */
export const IMPORT_TYPE_MARK = 'import()';

/**
 * The project metadata key that says every reference and edge in the index
 * was written by an engine that records import types: set to '1' when a full
 * index starts on an empty database (CodeGraph.indexAll), never by a sync. An
 * index built before the record lacks it; there a reference without a record
 * may still be an import type, and the resolver reads it from the source as
 * those engines did (`importTypeQualifier` in resolution/import-resolver.ts).
 */
export const IMPORT_TYPE_RECORDS_KEY = 'import_type_records';

/**
 * The module an import type's `string` names, or null when it is no plain
 * module name: not closed by the quote it opens with (an unterminated string,
 * which the parser ends wherever it can), empty, or holding a backslash (an
 * escape), a line break or a NUL (the kernel joins a list on NUL). The caller
 * passes null for a string node the parser marked as holding an error.
 */
export function importTypeModule(quoted: string | null): string | null {
  if (quoted === null || quoted.length < 2) return null;
  const quote = quoted[0];
  if ((quote !== '"' && quote !== "'") || quoted[quoted.length - 1] !== quote) return null;
  const module = quoted.slice(1, -1);
  return module && !/[\\\n\r\0]/.test(module) ? module : null;
}

/** What a reference records for an import type. */
export function importTypeRecord(module: string, qualifier: readonly string[], name: string): string[] {
  return [IMPORT_TYPE_MARK, module, ...qualifier, name];
}

/**
 * The import type a reference records: its module and the names before the
 * reference's own, first to last; null for a reference that records none, or
 * whose name is not the one recorded (a reference made from another one, with
 * its candidates copied and another name).
 */
export function recordedImportType(ref: { referenceName: string; candidates?: string[] }): { importType: string; names: string[] } | null {
  const c = ref.candidates;
  if (!c || c.length < 3 || c[0] !== IMPORT_TYPE_MARK || c[c.length - 1] !== ref.referenceName) return null;
  return { importType: c[1]!, names: c.slice(2, -1) };
}

/**
 * A Crystal call whose receiver is a local (`x.m` where `x` is a block's
 * parameter or a variable the def assigns): the Crystal extractor records
 * `[CRYSTAL_LOCAL_RECEIVER_MARK]` as the reference's `candidates`, read from
 * the syntax tree, and the resolver types no such receiver
 * (resolution/crystal-receivers.ts).
 */
export const CRYSTAL_LOCAL_RECEIVER_MARK = 'crystal:local';

/**
 * A Crystal call whose receiver is a parameter of the def it is written in
 * (`x.m` in `def go(x : A::Store)`): this mark and the path of the
 * parameter's type, read from the syntax tree. The resolver finds the class
 * the path names from there, as Crystal does. A parameter with no such type
 * is recorded as a local.
 */
export const CRYSTAL_PARAM_RECEIVER_MARK = 'crystal:param';

/**
 * Any other Crystal call: a bare one, or one on a receiver this file has no
 * mark for. This and CRYSTAL_PARAM_RECEIVER_MARK's type are followed by what
 * the call passes (crystal-call-record.ts), which says which def it fits.
 */
export const CRYSTAL_CALL_MARK = 'crystal:call';

/** What a Crystal call records of what it passes, for readCrystalShape. */
export function recordedCrystalShape(ref: { candidates?: string[] }): readonly string[] {
  const c = ref.candidates;
  return c?.[0] === CRYSTAL_CALL_MARK ? c.slice(1) : c?.[0] === CRYSTAL_PARAM_RECEIVER_MARK ? c.slice(2) : [];
}

/** The type's path a Crystal call records for its receiver, a parameter; null when it records none. */
export function recordedCrystalParamType(ref: { candidates?: string[] }): string | null {
  return ref.candidates?.[0] === CRYSTAL_PARAM_RECEIVER_MARK ? ref.candidates[1] ?? null : null;
}

/** The first entry of the `candidates` the resolver reads: an import type's record, a Crystal call's, a C# call's (csharp-call-record.ts), a Tcl call's lookup chain (tcl-chain.ts) or a Haskell call's local definition (languages/haskell-family.ts). */
const RECORD_MARKS: ReadonlySet<string> = new Set([IMPORT_TYPE_MARK, CRYSTAL_LOCAL_RECEIVER_MARK, CRYSTAL_PARAM_RECEIVER_MARK, CRYSTAL_CALL_MARK, CSHARP_CALL_MARK, TCL_CHAIN_MARK, HASKELL_LOCAL_MARK]);

/** Whether a reference's `candidates` are a record the resolver reads, which an edge keeps for the reference it may become again. */
export function isResolverRecord(candidates: readonly unknown[] | undefined): boolean {
  return RECORD_MARKS.has(candidates?.[0] as string);
}

/**
 * What of a stored reference's `candidates` the resolver is handed: a record
 * it reads (isResolverRecord), and nothing else (the other lists a reference
 * may carry were never handed to it).
 */
export function resolverCandidates(ref: { candidates?: string[] }): { candidates?: string[] } {
  return isResolverRecord(ref.candidates) ? { candidates: ref.candidates } : {};
}
