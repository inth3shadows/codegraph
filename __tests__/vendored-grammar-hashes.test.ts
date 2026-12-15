/**
 * The vendored TypeScript grammar matches its provenance table (fork #24).
 *
 * docs/grammars/tree-sitter-typescript.md records, for each file built from
 * our tree-sitter-typescript fork, the sha256 of the copy we ship: the kernel's
 * vendored C under codegraph-kernel/grammars/typescript/ and the two wasm files
 * under src/extraction/wasm/. A vendor bump that updates some of these and not
 * the others (or not the table) went unnoticed once: kernel-grammar-parity
 * needs a kernel prebuild, and the tsc differential checks only the wasm.
 * This test reads the table and hashes the files, with no kernel needed.
 *
 * Text files are hashed with CRLF read as LF, so a Windows checkout with
 * core.autocrlf (none of these paths is marked -text) hashes the bytes git
 * stores. The wasm files are binary to git and are hashed as they are.
 */
import { describe, it, expect } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..');
const DOC = path.join(ROOT, 'docs', 'grammars', 'tree-sitter-typescript.md');

/**
 * Where each row of the table lives in this repo. `null` marks a grammar
 * source the parsers are generated from, which is not vendored here (its hash
 * records the fork's input, checked in the grammar's own repository).
 */
const SHIPPED: Record<string, string | null> = {
  'common/define-grammar.js': null,
  'tree-sitter.json': null,
  'common/scanner.h': 'codegraph-kernel/grammars/typescript/common/scanner.h',
  'tsx/src/scanner.c': 'codegraph-kernel/grammars/typescript/tsx/src/scanner.c',
  'typescript/src/parser.c': 'codegraph-kernel/grammars/typescript/typescript/src/parser.c',
  'tsx/src/parser.c': 'codegraph-kernel/grammars/typescript/tsx/src/parser.c',
  'tree-sitter-typescript.wasm': 'src/extraction/wasm/tree-sitter-typescript.wasm',
  'tree-sitter-tsx.wasm': 'src/extraction/wasm/tree-sitter-tsx.wasm',
};

/** The table's rows: file name and the sha256 in its last ("ours") column. */
function tableRows(doc: string): Array<{ file: string; sha: string }> {
  const rows: Array<{ file: string; sha: string }> = [];
  for (const line of doc.split(/\r?\n/)) {
    const cells = line.split('|').map((c) => c.trim());
    // | `file` | base | `ours` |  -> ['', '`file`', base, '`ours`', '']
    if (cells.length < 5) continue;
    const file = /^`([^`]+)`$/.exec(cells[1]!)?.[1];
    const sha = /^`([0-9a-f]{64})`$/.exec(cells[cells.length - 2]!)?.[1];
    if (file && sha) rows.push({ file, sha });
  }
  return rows;
}

function sha256Of(rel: string): string {
  let bytes = fs.readFileSync(path.join(ROOT, rel));
  if (!rel.endsWith('.wasm')) bytes = Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

describe('vendored tree-sitter-typescript matches docs/grammars/tree-sitter-typescript.md', () => {
  const rows = tableRows(fs.readFileSync(DOC, 'utf8'));

  it('reads every row of the table, and knows where each one lives', () => {
    expect(rows.map((r) => r.file).sort()).toEqual(Object.keys(SHIPPED).sort());
  });

  it('every shipped file has the sha256 the table records', () => {
    const mismatches = rows
      .filter((r) => SHIPPED[r.file])
      .map((r) => ({ file: SHIPPED[r.file]!, row: r.file, expected: r.sha, actual: sha256Of(SHIPPED[r.file]!) }))
      .filter((m) => m.actual !== m.expected)
      .map((m) => `${m.file} (table row \`${m.row}\`): sha256 ${m.actual}, table says ${m.expected}`);
    expect(mismatches, mismatches.join('\n')).toEqual([]);
  });
});
