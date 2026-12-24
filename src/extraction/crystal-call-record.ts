/**
 * What a Crystal call passes and what a Crystal def takes. Crystal picks a
 * method by both: of the owners it asks, nearest first, the first with a def
 * the call fits, by the count of its positional arguments, their names, and
 * whether it is given a block. The extractor reads each from the syntax tree;
 * the resolver compares them (resolution/crystal-lookup.ts) and never reads a
 * call or a header itself.
 *
 * A call's record is in its reference's `candidates`, behind the mark of what
 * its receiver is (import-type-record.ts): `['crystal:call', '1b', 'width']`
 * is `m(x, width: y) { … }`. A def's is in its node's `typeParameters`, which
 * no search and no answer reads: `['crystal:takes', 'b', 'x:Int32', '=y',
 * '*rest']` is `def m(x : Int32, y = 0, *rest, &)`. A sync compares it before
 * and after a file changes (CodeGraph.crystalDeclarations), as a def that
 * takes another argument moves calls in files the sync never touched.
 *
 * What the parser could not read is recorded as unknown, which fits anything
 * and settles nothing.
 */

/** What a Crystal call passes. */
export interface CrystalCallShape {
  /** Positional arguments, splats aside; null for arguments the parser could not read. */
  positional: number | null;
  /** The names of named arguments. */
  names: string[];
  /** `*xs` arguments: any number of positional ones. */
  splats: number;
  /** `**opts` arguments: any named ones. */
  doubleSplats: number;
  /** A block, as `{ … }`, `do … end`, `&block` or `&.name`. */
  block: boolean;
  /** Written on `self`: asks no macro and no top-level def. */
  onSelf: boolean;
  /** Written `::m`: asks the program alone. */
  onProgram: boolean;
  /** In the value an accessor starts with (`getter x : T = m`), which runs on the type and not on an instance. */
  initializer: boolean;
}

/** A parameter: the name a call gives it by, whether it has a default, and its restriction, '' for none. */
export interface CrystalParameter {
  name: string;
  optional: boolean;
  type: string;
}

/** What a Crystal def or macro takes. */
export interface CrystalTakes {
  /** False for a header the parser could not read, whose parameters are unknown. */
  known: boolean;
  /** `'def'`, `'abstract'` (declares, never runs), `'macro'`, or `'fun'` of a lib. */
  form: 'def' | 'abstract' | 'macro' | 'fun';
  /** The parameters a positional argument fills. */
  positional: CrystalParameter[];
  /** `*xs`, with its restriction; its name is '' for a bare `*`. Null for none. */
  splat: CrystalParameter | null;
  /** Those after the splat, given by name alone. */
  named: CrystalParameter[];
  /** `**opts`. */
  doubleSplat: CrystalParameter | null;
  /** Whether it takes a block; null when only a macro's text says so. */
  block: boolean | null;
}

/** What an accessor takes: nothing. */
export const CRYSTAL_TAKES_NOTHING: CrystalTakes = {
  known: true, form: 'def', positional: [], splat: null, named: [], doubleSplat: null, block: false,
};
/** What a def with no record takes: unknown. */
export const CRYSTAL_TAKES_UNKNOWN: CrystalTakes = { ...CRYSTAL_TAKES_NOTHING, known: false, block: null };

const TAKES_MARK = 'crystal:takes';
const FORMS: Record<string, CrystalTakes['form']> = { a: 'abstract', m: 'macro', f: 'fun' };

/** The entries a call's record adds behind its mark. */
export function crystalShapeRecord(shape: CrystalCallShape): string[] {
  const flags = 's'.repeat(shape.splats) + 'd'.repeat(shape.doubleSplats) +
    (shape.block ? 'b' : '') + (shape.onSelf ? '.' : '') + (shape.onProgram ? ':' : '') + (shape.initializer ? '^' : '');
  return [`${shape.positional ?? '?'}${flags}`, ...shape.names];
}

/** What crystalShapeRecord wrote, `[]` (a call an older index recorded) reading as unknown. */
export function readCrystalShape(record: readonly string[]): CrystalCallShape {
  const [head = '?', ...names] = record;
  const count = (flag: string): number => head.split(flag).length - 1;
  const digits = /^\d+/.exec(head);
  return {
    positional: digits ? Number(digits[0]) : null,
    names,
    splats: count('s'),
    doubleSplats: count('d'),
    block: head.includes('b'),
    onSelf: head.includes('.'),
    onProgram: head.includes(':'),
    initializer: head.includes('^'),
  };
}

/** What the last entry of a def's record starts with when it is no parameter but its result: no parameter can. */
const RESULT_MARK = '>';
/** What the record of a type's constant set to `T.new(…)` starts with. */
const MADE_MARK = 'crystal:made';

/**
 * A def's record, for its node's `typeParameters`. `result` is the constant
 * path its whole body is, if it is one (readCrystalResult).
 */
export function crystalTakesRecord(takes: CrystalTakes, result: string | null = null): string[] {
  const form = Object.keys(FORMS).find((k) => FORMS[k] === takes.form) ?? '';
  const flags = `${form}${takes.known ? '' : '?'}${takes.block === null ? 'y' : takes.block ? 'b' : ''}`;
  const written = (star: string, p: CrystalParameter): string => `${star}${p.optional ? '=' : ''}${p.name}${p.type ? `:${p.type}` : ''}`;
  return [
    TAKES_MARK, flags,
    ...takes.positional.map((p) => written('', p)),
    ...(takes.splat ? [written('*', takes.splat)] : []),
    ...takes.named.map((p) => written('', p)),
    ...(takes.doubleSplat ? [written('**', takes.doubleSplat)] : []),
    ...(result ? [RESULT_MARK + result] : []),
  ];
}

/** The constant path that is a def's whole body, `Conf::INSTANCE`; null for any other body. */
export function readCrystalResult(record: readonly string[] | undefined): string | null {
  const last = record?.[0] === TAKES_MARK ? record[record.length - 1]! : '';
  return last.startsWith(RESULT_MARK) ? last.slice(RESULT_MARK.length) : null;
}

/** The record of a type's constant set to `T.new(…)`, for its node's `typeParameters`; `path` is '' for a bare `new`. */
export function crystalMadeRecord(path: string): string[] {
  return [MADE_MARK, path];
}

/** The path crystalMadeRecord wrote; null for a constant set to anything else. */
export function readCrystalMade(record: readonly string[] | undefined): string | null {
  return record?.[0] === MADE_MARK ? record[1] ?? null : null;
}

/** What crystalTakesRecord wrote; unknown for a def without a record. */
export function readCrystalTakes(record: readonly string[] | undefined): CrystalTakes {
  if (record?.[0] !== TAKES_MARK) return CRYSTAL_TAKES_UNKNOWN;
  const flags = record[1] ?? '';
  const takes: CrystalTakes = {
    known: !flags.includes('?'),
    form: FORMS[flags[0] ?? ''] ?? 'def',
    positional: [], splat: null, named: [], doubleSplat: null,
    block: flags.includes('y') ? null : flags.includes('b'),
  };
  for (const written of record.slice(2)) {
    if (written.startsWith(RESULT_MARK)) continue;
    const m = /^(\*{0,2})(=?)([^:]*)(?::([\s\S]*))?$/.exec(written);
    if (!m) return { ...takes, known: false };
    const p: CrystalParameter = { name: m[3]!, optional: m[2] !== '', type: m[4] ?? '' };
    if (m[1] === '**') takes.doubleSplat = p;
    else if (m[1] === '*') takes.splat = p;
    else (takes.splat ? takes.named : takes.positional).push(p);
  }
  return takes;
}
