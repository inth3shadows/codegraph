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
  'typescript/src/scanner.c': 'codegraph-kernel/grammars/typescript/typescript/src/scanner.c',
  'typescript/src/tree_sitter/alloc.h': 'codegraph-kernel/grammars/typescript/typescript/src/tree_sitter/alloc.h',
  'typescript/src/tree_sitter/array.h': 'codegraph-kernel/grammars/typescript/typescript/src/tree_sitter/array.h',
  'typescript/src/tree_sitter/parser.h': 'codegraph-kernel/grammars/typescript/typescript/src/tree_sitter/parser.h',
  'tsx/src/tree_sitter/alloc.h': 'codegraph-kernel/grammars/typescript/tsx/src/tree_sitter/alloc.h',
  'tsx/src/tree_sitter/array.h': 'codegraph-kernel/grammars/typescript/tsx/src/tree_sitter/array.h',
  'tsx/src/tree_sitter/parser.h': 'codegraph-kernel/grammars/typescript/tsx/src/tree_sitter/parser.h',
  LICENSE: 'codegraph-kernel/grammars/typescript/LICENSE',
  'tree-sitter-typescript.wasm': 'src/extraction/wasm/tree-sitter-typescript.wasm',
  'tree-sitter-tsx.wasm': 'src/extraction/wasm/tree-sitter-tsx.wasm',
};

/** The vendored grammar directory build.rs compiles and puts on the include path. */
const VENDORED_DIR = 'codegraph-kernel/grammars/typescript';

/**
 * Every file under a directory, as repo-relative paths with `/`. Dotfiles and
 * editor backups (`.DS_Store`, `.foo.swp`, `foo~`) are skipped: git ignores
 * them and nothing vendored is named that way.
 */
function filesUnder(rel: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name.endsWith('~')) continue;
    const child = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...filesUnder(child));
    else out.push(child);
  }
  return out;
}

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

  it('covers every file vendored where build.rs compiles the grammar', () => {
    // build.rs compiles {typescript,tsx}/src/{parser,scanner}.c from this
    // directory with its src on the include path, so every file here is
    // compiled, included or shipped beside them; a new one needs a table row.
    expect(fs.readFileSync(path.join(ROOT, 'codegraph-kernel', 'build.rs'), 'utf8')).toContain(`"grammars/typescript/{dialect}/src"`);
    const covered = new Set(Object.values(SHIPPED).filter((p): p is string => p !== null));
    const missing = filesUnder(VENDORED_DIR).filter((f) => !covered.has(f));
    expect(missing, `vendored files with no row in docs/grammars/tree-sitter-typescript.md: ${missing.join(', ')}`).toEqual([]);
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
