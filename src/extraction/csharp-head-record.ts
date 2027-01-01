/**
 * The head of a member a C# 14 `extension(T x) { … }` block declares, as the
 * compiler writes it. `public void Mix(int n)` in `extension(Order o)` is the
 * classic extension method `Mix(this Order o, int n)`, but its own lines don't
 * say so: the receiver, and the block's type parameters with their bounds, are
 * in the block's header, and the block makes no node. The extractor puts the
 * two together from the syntax tree; the resolver reads that head where it
 * reads any other method's from the file, and never reads a block itself.
 *
 * The record is in the member's `typeParameters`, as what a Crystal def takes
 * is (crystal-call-record.ts), and no search and no answer shows it:
 * `['csharp:head', 'Mix<T>(this List<T> x, int n) where T : Cart', 'List']`.
 * A static member, and one of a block that names no receiver, has no `this`:
 * `['csharp:head', 'Create(int n)', 'Order']`. The last entry is the type the
 * block is for, by its last name: '*' for the block's own type parameter
 * (`extension<T>(T)`), which is any type, and '' for one without a name, an
 * array or a tuple. A default value is written `_`: a call only asks whether
 * there is one, and a bracket or a comma in it would mislead the reader.
 *
 * Only a file the newer grammar reads has such members: 0.23.5 takes a block
 * for a method named `extension`.
 */
import type { Node as SyntaxNode } from 'web-tree-sitter';
import type { Node } from '../types';
import { childrenOf } from './tree-sitter-helpers';

/** What the record of a block's member starts with. */
export const CSHARP_HEAD_MARK = 'csharp:head';

/** The compiler's head for a member of an `extension` block; undefined for any other C# declaration. */
export function csharpRecordedHead(node: Pick<Node, 'typeParameters'>): string | undefined {
  const record = node.typeParameters;
  return record?.[0] === CSHARP_HEAD_MARK ? record[1] : undefined;
}

/** Whether the node is a member of an `extension` block. */
export function isCsharpBlockMember(node: Pick<Node, 'typeParameters'>): boolean {
  return csharpRecordedHead(node) !== undefined;
}

/** The type the block of its member `node` is for: its last name, '*' or '', as the record has it. */
export function csharpRecordedBlockType(node: Pick<Node, 'typeParameters'>): string | undefined {
  return isCsharpBlockMember(node) ? node.typeParameters![2] : undefined;
}

/** The record of the method or property `member`, called `name`; undefined when no `extension` block declares it. */
export function csharpHeadRecord(member: SyntaxNode, name: string, source: string): string[] | undefined {
  const block = member.parent?.type === 'extension_body' ? member.parent.parent : null;
  if (!block) return undefined;
  const receiver = childrenOfType(block, 'receiver_parameter')[0];
  const isStatic = childrenOfType(member, 'modifier').some((m) => m.text === 'static');
  const self = receiver?.childForFieldName('name') && !isStatic ? `this ${headText(receiver, source)}` : '';
  const blockTypes = childrenOfType(block, 'type_parameter_list')[0];
  const types = joined([listText(blockTypes, source), listText(member.childForFieldName('type_parameters'), source)], ', ');
  const parameters = joined([self, listText(member.childForFieldName('parameters'), source)], ', ');
  const bounds = [block, member].flatMap((n) => childrenOfType(n, 'type_parameter_constraints_clause')).map((n) => headText(n, source));
  return [
    CSHARP_HEAD_MARK,
    joined([`${name}${types ? `<${types}>` : ''}(${parameters})`, ...bounds], ' '),
    blockTypeName(receiver, blockTypes),
  ];
}

/** The last name of the type a block is for, `Lid` for `N.Box<int>.Lid?`; '*' and '' as in the record. */
function blockTypeName(receiver: SyntaxNode | undefined, blockTypes: SyntaxNode | undefined): string {
  let type = receiver?.childForFieldName('type');
  while (type?.type === 'nullable_type' || type?.type === 'scoped_type') type = type.childForFieldName('type');
  if (type?.type === 'identifier') {
    const { text } = type;
    if (blockTypes?.namedChildren.some((p) => p.childForFieldName('name')?.text === text)) return '*';
  }
  while (type?.type === 'qualified_name' || type?.type === 'alias_qualified_name') type = type.childForFieldName('name');
  if (type?.type === 'generic_name') type = childrenOfType(type, 'identifier')[0];
  return type?.type === 'identifier' || type?.type === 'predefined_type' ? type.text : '';
}

const joined = (parts: string[], separator: string): string => parts.filter((p) => p !== '').join(separator);

const childrenOfType = (node: SyntaxNode, type: string): SyntaxNode[] => node.namedChildren.filter((c) => c.type === type);

/** What stands in a bracketed list, without its brackets; '' for no list. */
const listText = (list: SyntaxNode | null | undefined, source: string): string => (list ? headText(list, source).slice(1, -1).trim() : '');

/** What may stand in a head and is no part of it: comments, attributes, and directives (`#pragma`, whose `#` is a node of its own). */
const BESIDE_THE_HEAD = /^(?:comment|documentation_comment|attribute_list|#|preproc_\w+)$/;

/** A part of a head on one line, without what is no part of it, a parameter's default value as `_`. */
function headText(node: SyntaxNode, source: string): string {
  let text = '';
  let from = node.startIndex;
  const walk = (parent: SyntaxNode): void => {
    let isDefault = false;
    for (const child of childrenOf(parent)) {
      const beside = BESIDE_THE_HEAD.test(child.type);
      if (beside || isDefault) {
        text += `${source.slice(from, child.startIndex)}${beside ? ' ' : '_'}`;
        from = child.endIndex;
        continue;
      }
      isDefault = parent.type === 'parameter' && child.type === '=';
      walk(child);
    }
  };
  walk(node);
  return (text + source.slice(from, node.endIndex)).replace(/\s+/g, ' ').trim();
}
