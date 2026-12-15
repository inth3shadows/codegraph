/**
 * The vendored TypeScript and JavaScript grammars match their provenance tables
 * (fork #24, fork #23).
 *
 * docs/grammars/tree-sitter-typescript.md records, for each file built from
 * our tree-sitter-typescript fork, the sha256 of the copy we ship: the kernel's
 * vendored C under codegraph-kernel/grammars/typescript/ and the two wasm files
 * under src/extraction/wasm/. docs/grammars/tree-sitter-javascript.md does the
 * same for the patched tree-sitter-javascript (codegraph-kernel/grammars/javascript/
 * and its wasm). A vendor bump that updates some of these and not
 * the others (or not the table) went unnoticed once: kernel-grammar-parity
 * needs a kernel prebuild, and the tsc differential checks only the wasm.
 * This test reads each table and hashes the files, with no kernel needed.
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

interface VendoredGrammar {
  /** The provenance doc whose table lists the files. */
  doc: string;
  /**
   * Where each row of the table lives in this repo. `null` marks a grammar
   * source the parsers are generated from, which is not vendored here (its hash
   * records the input, checked in the grammar's own repository or by the patch).
   */
  shipped: Record<string, string | null>;
  /** The vendored grammar directory build.rs compiles and puts on the include path. */
  vendoredDir: string;
  /** The text in build.rs that compiles from `vendoredDir`. */
  buildRs: string;
  /**
   * For each wasm row, the source rows the wasm is compiled from. The doc
   * records their sha256 at the time the wasm was built, on a
   * "- `x.wasm` built from `row` `sha`, ..." line under the table.
   */
  wasmSources: Record<string, string[]>;
}

const GRAMMARS: VendoredGrammar[] = [
  {
    doc: 'docs/grammars/tree-sitter-typescript.md',
    shipped: {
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
    },
    vendoredDir: 'codegraph-kernel/grammars/typescript',
    buildRs: '"grammars/typescript/{dialect}/src"',
    wasmSources: {
      'tree-sitter-typescript.wasm': [
        'typescript/src/parser.c', 'typescript/src/scanner.c', 'common/scanner.h',
        'typescript/src/tree_sitter/alloc.h', 'typescript/src/tree_sitter/array.h', 'typescript/src/tree_sitter/parser.h',
      ],
      'tree-sitter-tsx.wasm': [
        'tsx/src/parser.c', 'tsx/src/scanner.c', 'common/scanner.h',
        'tsx/src/tree_sitter/alloc.h', 'tsx/src/tree_sitter/array.h', 'tsx/src/tree_sitter/parser.h',
      ],
    },
  },
  {
    doc: 'docs/grammars/tree-sitter-javascript.md',
    shipped: {
      'grammar.js': null,
      'src/parser.c': 'codegraph-kernel/grammars/javascript/parser.c',
      'src/scanner.c': 'codegraph-kernel/grammars/javascript/scanner.c',
      'src/tree_sitter/alloc.h': 'codegraph-kernel/grammars/javascript/tree_sitter/alloc.h',
      'src/tree_sitter/array.h': 'codegraph-kernel/grammars/javascript/tree_sitter/array.h',
      'src/tree_sitter/parser.h': 'codegraph-kernel/grammars/javascript/tree_sitter/parser.h',
      LICENSE: 'codegraph-kernel/grammars/javascript/LICENSE',
      'tree-sitter-javascript.wasm': 'src/extraction/wasm/tree-sitter-javascript.wasm',
    },
    vendoredDir: 'codegraph-kernel/grammars/javascript',
    buildRs: '"grammars/javascript/parser.c"',
    wasmSources: {
      'tree-sitter-javascript.wasm': [
        'src/parser.c', 'src/scanner.c',
        'src/tree_sitter/alloc.h', 'src/tree_sitter/array.h', 'src/tree_sitter/parser.h',
      ],
    },
  },
];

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

/**
 * The doc's "built from" lines (a list item naming a wasm, then each source
 * and its sha256, each in backticks), as a map from wasm to the sha256 of each
 * source it was built from.
 */
function builtFrom(doc: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const line of doc.split(/\r?\n/)) {
    const m = /^- `([^`]+\.wasm)` built from (.+)$/.exec(line);
    if (!m) continue;
    const sources: Record<string, string> = {};
    for (const [, file, sha] of m[2]!.matchAll(/`([^`]+)` `([0-9a-f]{64})`/g)) sources[file!] = sha!;
    out[m[1]!] = sources;
  }
  return out;
}

function sha256Of(rel: string): string {
  let bytes = fs.readFileSync(path.join(ROOT, rel));
  if (!rel.endsWith('.wasm')) bytes = Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

describe.each(GRAMMARS)('vendored grammar matches $doc', ({ doc, shipped, vendoredDir, buildRs, wasmSources }) => {
  const text = fs.readFileSync(path.join(ROOT, doc), 'utf8');
  const rows = tableRows(text);

  it('reads every row of the table, and knows where each one lives', () => {
    expect(rows.map((r) => r.file).sort()).toEqual(Object.keys(shipped).sort());
  });

  it('covers every file vendored where build.rs compiles the grammar', () => {
    // build.rs compiles the grammar's parser.c and scanner.c from this
    // directory with its src on the include path, so every file here is
    // compiled, included or shipped beside them; a new one needs a table row.
    expect(fs.readFileSync(path.join(ROOT, 'codegraph-kernel', 'build.rs'), 'utf8')).toContain(buildRs);
    const covered = new Set(Object.values(shipped).filter((p): p is string => p !== null));
    const missing = filesUnder(vendoredDir).filter((f) => !covered.has(f));
    expect(missing, `vendored files with no row in ${doc}: ${missing.join(', ')}`).toEqual([]);
  });

  it('every shipped file has the sha256 the table records', () => {
    const mismatches = rows
      .filter((r) => shipped[r.file])
      .map((r) => ({ file: shipped[r.file]!, row: r.file, expected: r.sha, actual: sha256Of(shipped[r.file]!) }))
      .filter((m) => m.actual !== m.expected)
      .map((m) => `${m.file} (table row \`${m.row}\`): sha256 ${m.actual}, table says ${m.expected}`);
    expect(mismatches, mismatches.join('\n')).toEqual([]);
  });

  it('each wasm was built from the C the kernel compiles now', () => {
    // The wasm's own row only says the shipped wasm is the one recorded. A
    // change to parser.c or a scanner (and its row) with no wasm rebuild
    // would leave the kernel and the wasm parsing differently, and
    // kernel-grammar-parity does not see a scanner-only change. So the doc
    // records what each wasm was built from, and that must be what is
    // vendored now: change a source and the wasm is rebuilt with it.
    const shippedWasm = Object.keys(shipped).filter((f) => f.endsWith('.wasm')).sort();
    expect(Object.keys(wasmSources).sort(), `every wasm in ${doc} names what it was built from`).toEqual(shippedWasm);
    const recorded = builtFrom(text);
    expect(Object.keys(recorded).sort(), `"built from" lines in ${doc}`).toEqual(Object.keys(wasmSources).sort());
    const stale: string[] = [];
    for (const [wasm, sources] of Object.entries(wasmSources)) {
      expect(Object.keys(recorded[wasm]!).sort(), `${wasm}: the sources its line names`).toEqual([...sources].sort());
      for (const source of sources) {
        const vendored = shipped[source];
        expect(vendored, `${source} is a vendored row`).toBeTruthy();
        const actual = sha256Of(vendored!);
        if (recorded[wasm]![source] !== actual) {
          stale.push(`${wasm} was built from ${source} ${recorded[wasm]![source]}, but ${vendored} is now ${actual}: rebuild the wasm and update its row and its "built from" line`);
        }
      }
    }
    expect(stale, stale.join('\n')).toEqual([]);
  });
});
