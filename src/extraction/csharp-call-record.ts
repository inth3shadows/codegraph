/**
 * What a C# call passes, which says which of several methods of one name it can
 * be a call of. The extractor reads it from the syntax tree, so a bracket, a
 * comma or a quote inside an argument can't mislead it, and the resolver never
 * reads the call's text for it.
 *
 * The record is in the call's reference, in its `candidates`, as a Crystal
 * call's is (crystal-call-record.ts): `['csharp:call', '""', 'n: _', 'out _']`
 * is `o.Mix("a", n: 3, out var x)`, one entry an argument. An entry is the
 * argument's name, when it is given by name, its `out`, `ref` or `in`, and what
 * it is: `""` a text, `u8` a UTF-8 text (`"a"u8`, which is no `string`), `'c'` a
 * character, and `_` anything else. The edge the reference becomes keeps it
 * (`refCandidates`), so a sync that re-opens the edge has it too.
 *
 * Only the newer grammar's reading records it. A call in a file 0.23.5 reads
 * has no record, nor has one in another .NET language.
 */
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { childrenOf } from './tree-sitter-helpers';

/** What the record of a C# call starts with. */
export const CSHARP_CALL_MARK = 'csharp:call';

const LITERALS: Readonly<Record<string, string>> = {
  string_literal: '""',
  verbatim_string_literal: '""',
  raw_string_literal: '""',
  interpolated_string_expression: '""',
  character_literal: "'c'",
};

/** The record of the call `call`; undefined when it has no list of arguments. */
export function csharpCallRecord(call: SyntaxNode): string[] | undefined {
  const list = call.childForFieldName('arguments');
  return list ? [CSHARP_CALL_MARK, ...list.namedChildren.filter((c) => c.type === 'argument').map(argumentEntry)] : undefined;
}

/** The entries of a call's record, one an argument; undefined for a call without one. */
export function csharpRecordedArguments(ref: { candidates?: string[] }): string[] | undefined {
  return ref.candidates?.[0] === CSHARP_CALL_MARK ? ref.candidates.slice(1) : undefined;
}

/** The entry of one argument. */
function argumentEntry(argument: SyntaxNode): string {
  const name = argument.childForFieldName('name')?.text.replace(/^@/, '');
  let passing = '';
  let value: SyntaxNode | undefined;
  for (const child of childrenOf(argument)) {
    if (child.type === 'out' || child.type === 'ref' || child.type === 'in') passing = `${child.type} `;
    else if (child.isNamed && child.type !== 'comment') value = child;
  }
  const literal = LITERALS[value?.type ?? ''];
  // (The suffix is a node of its own after `"a"`, and none after `"""a"""`.)
  const kind = literal === '""' && /"u8$/i.test(value!.text) ? 'u8' : literal ?? '_';
  return `${name === undefined ? '' : `${name}: `}${passing}${kind}`;
}
