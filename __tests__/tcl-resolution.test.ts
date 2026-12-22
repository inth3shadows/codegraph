/**
 * Which proc a Tcl call links to (#3568): the one Tcl's own lookup finds
 * (namespace(n), NAME RESOLUTION), from the namespace the call runs in, and
 * nothing when the project can't say which.
 *
 * The extractor records the names a call is looked up by; the resolver looks
 * up those and nothing else, never a guess by name. A sync that adds, removes
 * or renames a proc elsewhere leaves the graph a full index would build.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import type { Node } from '../src/types';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';
import { resolveTclCall, clearTclResolutionMemos } from '../src/resolution/tcl-resolution';
import { TCL_CHAIN_MARK } from '../src/extraction/tcl-chain';

type Files = Record<string, string>;

const roots: string[] = [];
const graphs: CodeGraph[] = [];

afterEach(() => {
  for (const graph of graphs.splice(0)) graph.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-tcl-resolution-'));
  roots.push(root);
  return root;
}

function write(root: string, files: Files): void {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

async function open(root: string): Promise<CodeGraph> {
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return graph;
}

async function index(files: Files): Promise<CodeGraph> {
  const root = tempRoot();
  write(root, files);
  return open(root);
}

/** `calls` targets of the proc or file `name` in `file`, as `file:qualifiedName`. */
function callees(graph: CodeGraph, file: string, name: string): string[] {
  const from = graph.getNodesInFile(file).find((n) => (name === '<file>' ? n.kind === 'file' : n.name === name && n.kind !== 'variable'));
  expect(from, `${name} in ${file}`).toBeDefined();
  return graph.getCallees(from!.id)
    .filter((c) => c.edge.kind === 'calls')
    .map((c) => `${c.node.filePath}:${c.node.qualifiedName}`)
    .sort();
}

/** `calls` targets of the proc `name` in `file`, as `file:qualifiedName:startLine`, one per edge. */
function calledAt(graph: CodeGraph, file: string, name: string): string[] {
  const from = graph.getNodesInFile(file).find((n) => n.name === name && n.kind !== 'variable');
  expect(from, `${name} in ${file}`).toBeDefined();
  return graph.getCallees(from!.id)
    .filter((c) => c.edge.kind === 'calls')
    .map((c) => `${c.node.filePath}:${c.node.qualifiedName}:${c.node.startLine}`)
    .sort();
}

describe('Tcl calls link the proc Tcl runs', () => {
  it('V2/T2: a global call never links a namespaced proc of the same name', async () => {
    const graph = await index({
      'main.tcl': 'proc run {} { helper }\n',
      'lib.tcl': 'namespace eval ::lib {\n    proc helper {} { return 1 }\n}\n',
    });
    expect(callees(graph, 'main.tcl', 'run')).toEqual([]);
  });

  it('V3/R-A: a call from a namespace links that namespace\'s proc, never another namespace\'s, and never falls back to a global one', async () => {
    const graph = await index({
      'g.tcl': 'proc hi {} { return 0 }\n',
      'lib.tcl': 'namespace eval ::lib {\n    proc hi {} { return 1 }\n}\n',
      'app.tcl': 'namespace eval ::app {\n    proc go {} { hi }\n    proc own {} { mine }\n    proc mine {} { return 2 }\n}\n',
    });
    expect(callees(graph, 'app.tcl', 'go')).toEqual([]);
    expect(callees(graph, 'app.tcl', 'own')).toEqual(['app.tcl:::app::mine']);
  });

  it('T2: a relative qualified name is under the calling namespace only', async () => {
    const graph = await index({
      'u.tcl': 'namespace eval ::app::util {\n    proc f {} { return 1 }\n}\nnamespace eval ::util {\n    proc f {} { return 2 }\n}\n',
      'o.tcl': 'namespace eval ::other {\n    proc away {} { util::f }\n}\nnamespace eval ::app {\n    proc go {} { util::f }\n}\nproc top {} { util::f }\n',
    });
    expect(callees(graph, 'o.tcl', 'away')).toEqual([]);
    expect(callees(graph, 'o.tcl', 'go')).toEqual(['u.tcl:::app::util::f']);
    expect(callees(graph, 'o.tcl', 'top')).toEqual(['u.tcl:::util::f']);
  });

  it('T2: a builtin never links a namespaced proc that shares its name', async () => {
    const graph = await index({
      'codec.tcl': 'namespace eval ::codec {\n    proc encoding {} { return 1 }\n    proc lreverse {l} { return $l }\n    proc destroy {w} { return $w }\n}\n',
      'main.tcl': 'proc run {} {\n    encoding system\n    lreverse {1 2}\n    destroy .w\n}\n',
    });
    expect(callees(graph, 'main.tcl', 'run')).toEqual([]);
  });

  it('V8/T8: a call never links a variable', async () => {
    const graph = await index({ 'v.tcl': 'set helper 1\nproc run {} { helper }\n' });
    expect(callees(graph, 'v.tcl', 'run')).toEqual([]);
  });

  it('V7/T6: `proc ::main` is called as `main`', async () => {
    const graph = await index({ 'z.tcl': 'proc ::main {} { return 1 }\nproc run {} { main }\n' });
    expect(callees(graph, 'z.tcl', 'run')).toEqual(['z.tcl:main']);
  });

  it('V4/T7: a user proc named like a TclOO word is called', async () => {
    const graph = await index({ 'f.tcl': 'proc filter {lst} { return $lst }\nproc run {} { filter {1 2} }\n' });
    expect(callees(graph, 'f.tcl', 'run')).toEqual(['f.tcl:filter']);
  });

  it('V5/T4: a call substituted at file scope links from the file', async () => {
    const graph = await index({ 'm.tcl': 'proc main {argv} { return 0 }\nexit [main $argv]\n' });
    expect(callees(graph, 'm.tcl', '<file>')).toEqual(['m.tcl:main']);
  });

  it('Q1: a call in a namespace eval body links that namespace\'s proc, not a global namesake', async () => {
    const graph = await index({
      'app.tcl': 'namespace eval ::app {\n    proc Init {} { return 1 }\n    Init\n}\n',
      'g.tcl': 'proc Init {} { return 0 }\n',
    });
    expect(callees(graph, 'app.tcl', '<file>')).toEqual(['app.tcl:::app::Init']);
  });

  it('Q4/U14: the calling file\'s definitions win; several elsewhere give no edge', async () => {
    const graph = await index({
      'a.tcl': 'proc usage {} { return 1 }\n',
      'b.tcl': 'proc usage {} { return 2 }\n',
      'c.tcl': 'proc run {} { usage }\n',
      'd.tcl': 'if {$tk} {\n    proc draw {} { return 1 }\n} else {\n    proc draw {} { return 2 }\n}\nproc run {} { draw ; usage }\nproc usage {} { return 3 }\n',
    });
    expect(callees(graph, 'c.tcl', 'run')).toEqual([]);
    // V2-4: one edge, to the last definition in the file (a proc body runs after the file is read).
    expect(calledAt(graph, 'd.tcl', 'run')).toEqual(['d.tcl:draw:4', 'd.tcl:usage:7']);
  });

  it('V2-4: of several definitions in the calling file, a file-scope call links the one before it, and a proc body the last', async () => {
    const graph = await index({
      't.tcl': [
        'proc h {} { return 1 }',
        'h',
        'proc h {} { return 2 }',
        'h',
        'proc r {} { h }',
        'proc h {} { return 3 }',
        '',
      ].join('\n'),
    });
    const fileCalls = graph.getCallees(graph.getNodesInFile('t.tcl').find((n) => n.kind === 'file')!.id)
      .filter((c) => c.edge.kind === 'calls')
      .map((c) => `@${c.edge.line} -> h:${c.node.startLine}`)
      .sort();
    expect(fileCalls).toEqual(['@2 -> h:1', '@4 -> h:3']);
    expect(calledAt(graph, 't.tcl', 'r')).toEqual(['t.tcl:h:6']);
  });

  it('V2-4: K tcltest bodies that each define and call `p` make K edges, not K*K', async () => {
    const edges = async (k: number): Promise<number> => {
      const body = Array.from({ length: k }, (_, i) => `test a-${i} {d} -body {\n    proc p {} { return ${i} }\n    p\n} -result ${i}\n`).join('');
      const graph = await index({ 't.tcl': `package require tcltest\nnamespace import ::tcltest::*\n${body}` });
      const file = graph.getNodesInFile('t.tcl').find((n) => n.kind === 'file')!;
      const calls = graph.getCallees(file.id).filter((c) => c.edge.kind === 'calls' && c.node.name === 'p');
      // Each call links the `p` its own body defined, just above it.
      expect(calls.every((c) => c.node.startLine === c.edge.line - 1)).toBe(true);
      return calls.length;
    };
    expect(await edges(50)).toBe(50);
    expect(await edges(200)).toBe(200);
  });

  it('Q2/U6: what a namespace imports in the same file follows its own procs', async () => {
    const graph = await index({
      'lib.tcl': 'namespace eval ::lib {\n    namespace export helper other\n    proc helper {} { return 1 }\n    proc other {} { return 2 }\n}\nnamespace eval ::msgcat {\n    namespace export mc\n    proc mc {s} { return $s }\n}\n',
      'app.tcl': [
        'namespace eval ::app {',
        '    namespace import ::lib::*',
        '    namespace import ::msgcat::mc',
        '    proc run {} {',
        '        helper',
        '        other',
        '        mc hi',
        '    }',
        '    proc other {} { return 3 }',
        '}',
        '',
      ].join('\n'),
    });
    expect(callees(graph, 'app.tcl', 'run')).toEqual(['app.tcl:::app::other', 'lib.tcl:::lib::helper', 'lib.tcl:::msgcat::mc']);
  });

  /** What `run` in `app.tcl` links when `lib.tcl` holds `lib` and `::app` holds `app`. */
  async function imported(lib: string, app: string): Promise<string[]> {
    return callees(await index({ 'lib.tcl': `namespace eval ::lib {\n${lib}\n}\nnamespace eval ::lib2 {\n    namespace export *\n    proc m {} {}\n}\n`, 'app.tcl': `namespace eval ::app {\n${app}\n    proc run {} { m }\n}\n` }), 'app.tcl', 'run');
  }

  it('RF-1: an import brings only what its namespace exports', async () => {
    expect(await imported('proc m {} {}', 'namespace import ::lib::*')).toEqual([]);
    expect(await imported('namespace export other\nproc m {} {}', 'namespace import ::lib::m')).toEqual([]);
    expect(await imported('namespace export m*\nproc m {} {}', 'namespace import ::lib::*')).toEqual(['lib.tcl:::lib::m']);
    // Not exported here: what follows it may be what runs, or not, if the export is written elsewhere.
    expect(await imported('proc m {} {}', 'namespace import ::lib::*\nnamespace import ::lib2::*')).toEqual([]);
  });

  it('SK5-5: `-force` replaces the namespace\'s own proc or an earlier import, so a name both define links nothing', async () => {
    const lib = 'namespace export *\nproc m {} {}';
    expect(await imported(lib, 'proc m {} {}\nnamespace import -force ::lib::*')).toEqual([]);
    expect(await imported(lib, 'namespace import ::lib::m\nnamespace import -force ::lib2::m')).toEqual([]);
    expect(await imported(lib, 'namespace import -force ::lib::m')).toEqual(['lib.tcl:::lib::m']);
    expect(await imported(lib, 'proc m {} {}\nnamespace import ::lib::*')).toEqual(['app.tcl:::app::m']);
  });

  it('D1: an import written above the definition or the export it needs brings nothing certain', async () => {
    const lib = 'namespace eval ::l {\n    namespace export m\n    proc m {} {}\n}\n';
    const use = 'namespace eval ::app {\n    namespace import ::l::*\n    proc run {} { m }\n}\n';
    expect(callees(await index({ 'a.tcl': lib + use }), 'a.tcl', 'run')).toEqual(['a.tcl:::l::m']);
    expect(callees(await index({ 'a.tcl': use + lib }), 'a.tcl', 'run')).toEqual([]);
  });

  it('RF-2: a file-scope call above its file\'s definition links it only when no other file defines the name', async () => {
    const graph = await index({ 'a.tcl': 'm\nproc m {} {}\nn\nproc n {} {}\n', 'b.tcl': 'proc m {} {}\n' });
    expect(callees(graph, 'a.tcl', '<file>')).toEqual(['a.tcl:n']);
  });

  it('a file-scope call in a namespace above its proc runs a global namesake, so with one it links nothing', async () => {
    const app = 'namespace eval ::app {\n    m\n    proc m {} {}\n    m\n}\n';
    const lines = (graph: CodeGraph): (number | undefined)[] =>
      graph.getOutgoingEdges(graph.getNodesInFile('a.tcl').find((n) => n.kind === 'file')!.id).filter((e) => e.kind === 'calls').map((e) => e.line).sort();
    expect(lines(await index({ 'a.tcl': app }))).toEqual([2, 4]);
    expect(lines(await index({ 'a.tcl': app, 'b.tcl': 'proc m {} {}\n' }))).toEqual([4]);
  });

  it('RF-5: of several definitions in one other file, the last; a callback at file scope runs the last in its own', async () => {
    const graph = await index({ 'lib.tcl': 'proc m {} { return 1 }\nproc m {} { return 2 }\n', 'a.tcl': 'proc run {} { m }\n', 'c.tcl': 'proc k {} { return 1 }\nafter 0 {k}\nproc k {} { return 2 }\n' });
    expect(calledAt(graph, 'a.tcl', 'run')).toEqual(['lib.tcl:m:2']);
    expect(graph.getCallees(graph.getNodesInFile('c.tcl').find((n) => n.kind === 'file')!.id).filter((c) => c.edge.kind === 'calls').map((c) => c.node.startLine)).toEqual([3]);
  });

  it('D4: `source` links the file beside it, or the only one of that path; `package require` links no proc or variable', async () => {
    const graph = await index({
      'a/main.tcl': 'source utils.tcl\nsource only.tcl\npackage require http\nsource missing.tcl\n',
      'a/utils.tcl': 'proc u {} {}\n', 'b/utils.tcl': 'proc u {} {}\n', 'b/only.tcl': 'proc http {} {}\nset missing 1\n',
      'c/main.tcl': 'source utils.tcl\n',
    });
    const sourced = (file: string): string[] => graph.getNodesInFile(file)
      .flatMap((n) => graph.getOutgoingEdges(n.id)).filter((e) => e.kind === 'imports')
      .map((e) => graph.getNode(e.target)!).filter((n) => n.kind !== 'import').map((n) => `${n.kind} ${n.filePath}`).sort();
    expect(sourced('a/main.tcl')).toEqual(['file a/utils.tcl', 'file b/only.tcl']);
    expect(sourced('c/main.tcl')).toEqual([]);
  });

  it('Q2: `namespace import ::tcltest::*` leaves a global call on its global proc', async () => {
    const graph = await index({
      'all.tcl': 'namespace import ::tcltest::*\nproc helper {} { return 1 }\nproc run {} { helper }\n',
    });
    expect(callees(graph, 'all.tcl', 'run')).toEqual(['all.tcl:helper']);
  });

  it('W8: a Tk callback links the global proc it names', async () => {
    const graph = await index({
      'cb.tcl': 'proc tick {} { return 1 }\nproc pressed {} { return 2 }\n',
      'ui.tcl': 'namespace eval ::ui {\n    proc build {} {\n        after 100 tick\n        button .b -command [list pressed 1]\n    }\n}\n',
    });
    expect(callees(graph, 'ui.tcl', 'build')).toEqual(['cb.tcl:pressed', 'cb.tcl:tick']);
  });
});

/** Every edge by its ends' natural keys. */
function edgesOf(graph: CodeGraph): string[] {
  const keys = new Map(
    graph.getFiles()
      .flatMap((file) => graph.getNodesInFile(file.path))
      .map((n) => [n.id, `${n.kind} ${n.filePath}:${n.qualifiedName}:${n.startLine}`] as const)
  );
  return graph.getOutgoingEdgesFrom([...keys.keys()])
    .map((e) => `${e.kind} ${keys.get(e.source)} -> ${keys.get(e.target) ?? e.target} @${e.line}:${e.column}`)
    .sort();
}

/** The calls references still waiting, by where they are. */
function callRefsOf(root: string): string[] {
  const db = DatabaseConnection.open(getDatabasePath(root));
  try {
    return (db.getDb()
      .prepare("SELECT reference_name, file_path, line, col FROM unresolved_refs WHERE reference_kind = 'calls'")
      .all() as Array<Record<string, unknown>>)
      .map((r) => `${r.file_path}:${r.line}:${r.col} ${r.reference_name}`)
      .sort();
  } finally {
    db.close();
  }
}

/** Index `before`, write `after` (null deletes a file), sync; that graph's edges, and a full index's of the final tree. */
async function syncEdit(before: Files, after: Record<string, string | null>): Promise<{ synced: string[]; full: string[]; syncedRefs: string[]; fullRefs: string[] }> {
  const root = tempRoot();
  write(root, before);
  const graph = await open(root);
  for (const [file, text] of Object.entries(after)) {
    if (text === null) fs.rmSync(path.join(root, file));
    else write(root, { [file]: text });
  }
  await graph.sync();
  const finalTree: Files = { ...before };
  for (const [file, text] of Object.entries(after)) {
    if (text === null) delete finalTree[file];
    else finalTree[file] = text;
  }
  const fullRoot = tempRoot();
  write(fullRoot, finalTree);
  const full = await open(fullRoot);
  return { synced: edgesOf(graph), full: edgesOf(full), syncedRefs: callRefsOf(root), fullRefs: callRefsOf(fullRoot) };
}

describe('U1: a Tcl sync leaves what a full index builds', () => {
  const caller = 'namespace eval ::app {\n    namespace import ::lib::*\n    proc run {} {\n        helper\n        util\n    }\n}\nproc top {} { main ; helper }\n';

  it('a proc added in another file', async () => {
    const r = await syncEdit(
      { 'app.tcl': caller, 'lib.tcl': 'namespace eval ::lib { namespace export * ; proc helper {} {} }\n' },
      { 'g.tcl': 'proc main {} {}\nproc helper {} {}\nnamespace eval ::lib { namespace export util ; proc util {} {} }\n' },
    );
    expect(r.synced).toEqual(r.full);
    expect(r.synced.filter((e) => e.startsWith('calls ')).length).toBe(4);
    expect(r.syncedRefs).toEqual(r.fullRefs);
  });

  it('a proc that comes before the one a call linked to, in another file', async () => {
    const r = await syncEdit(
      { 'app.tcl': caller, 'lib.tcl': 'namespace eval ::lib { proc helper {} {} }\n' },
      { 'own.tcl': 'namespace eval ::app { proc helper {} {} }\n' },
    );
    expect(r.synced).toEqual(r.full);
    expect(r.synced.some((e) => e.includes('-> method own.tcl:::app::helper'))).toBe(true);
  });

  it('a second definition elsewhere of a proc a call linked to', async () => {
    const r = await syncEdit(
      { 'app.tcl': caller, 'm1.tcl': 'proc main {} {}\n' },
      { 'm2.tcl': 'proc main {} {}\n' },
    );
    expect(r.synced).toEqual(r.full);
    expect(r.synced.some((e) => e.startsWith('calls ') && e.includes(':main:'))).toBe(false);
  });

  it('a proc removed from another file', async () => {
    const r = await syncEdit(
      { 'app.tcl': caller, 'lib.tcl': 'namespace eval ::lib { proc helper {} {} }\n', 'g.tcl': 'proc main {} {}\nproc helper {} {}\n' },
      { 'g.tcl': 'proc helper {} {}\n', 'lib.tcl': null },
    );
    expect(r.synced).toEqual(r.full);
    expect(r.syncedRefs).toEqual(r.fullRefs);
  });

  it('a proc renamed in another file', async () => {
    const r = await syncEdit(
      { 'app.tcl': caller, 'g.tcl': 'proc main {} {}\n', 'lib.tcl': 'namespace eval ::lib { proc helper {} {} }\n' },
      { 'g.tcl': 'proc helper {} {}\n', 'lib.tcl': 'namespace eval ::lib { proc util {} {} }\n' },
    );
    expect(r.synced).toEqual(r.full);
    expect(r.syncedRefs).toEqual(r.fullRefs);
  });

  it('V2-5: a proc moved to another namespace in place (same name, same line)', async () => {
    const ns = (n: string): string => `namespace eval ${n} {\n    proc f {} {}\n}\n`;
    const r = await syncEdit(
      { 'm.tcl': 'proc r {} { ::u::f }\nproc s {} { ::v::f }\n', 'a.tcl': ns('::u') },
      { 'a.tcl': ns('::v') },
    );
    expect(r.synced).toEqual(r.full);
    expect(r.syncedRefs).toEqual(r.fullRefs);
    expect(r.synced.filter((e) => e.startsWith('calls '))).toEqual([
      'calls function m.tcl:s:2 -> method a.tcl:::v::f:2 @2:12',
    ]);
  });

  it('V2-5: a second definition added beside the one a call in another file linked', async () => {
    const r = await syncEdit(
      { 'm.tcl': 'proc r {} { h }\n', 'a.tcl': 'proc h {} {}\n' },
      { 'a.tcl': 'proc h {} {}\nproc h {x} {}\n' },
    );
    expect(r.synced).toEqual(r.full);
    expect(r.syncedRefs).toEqual(r.fullRefs);
  });

  it('an export added, and one removed, in the library\'s file', async () => {
    const lib = (x: string): string => `namespace eval ::lib { ${x} ; proc helper {} {} }\n`;
    const added = await syncEdit({ 'app.tcl': caller, 'lib.tcl': lib('set a 1') }, { 'lib.tcl': lib('namespace export helper') });
    expect(added.synced).toEqual(added.full);
    expect(added.synced.some((e) => e.includes('-> method lib.tcl:::lib::helper'))).toBe(true);
    const removed = await syncEdit({ 'app.tcl': caller, 'lib.tcl': lib('namespace export helper') }, { 'lib.tcl': lib('set a 1') });
    expect(removed.synced).toEqual(removed.full);
    expect(removed.syncedRefs).toEqual(removed.fullRefs);
    expect(removed.synced.some((e) => e.includes('-> method lib.tcl:::lib::helper') && e.startsWith('calls'))).toBe(false);
  });

  it('a second file of the name a `source` links, added and removed', async () => {
    const files: Files = { 'main.tcl': 'source only.tcl\n', 'b/only.tcl': 'set x 1\n' };
    const added = await syncEdit(files, { 'c/only.tcl': 'set y 1\n' });
    expect(added.synced).toEqual(added.full);
    const removed = await syncEdit({ ...files, 'c/only.tcl': 'set y 1\n' }, { 'c/only.tcl': null });
    expect(removed.synced).toEqual(removed.full);
  });

  it('an import changed in the calling file', async () => {
    const r = await syncEdit(
      { 'app.tcl': caller, 'lib.tcl': 'namespace eval ::lib { proc helper {} {} }\nnamespace eval ::lib2 { namespace export helper ; proc helper {} {} }\n' },
      { 'app.tcl': caller.replace('::lib::*', '::lib2::helper') },
    );
    expect(r.synced).toEqual(r.full);
    expect(r.synced.some((e) => e.includes('-> method lib.tcl:::lib2::helper'))).toBe(true);
  });
});

describe('V3-3: a call among K same-file definitions of its name', () => {
  /** K definitions of `p` in one file, each called at file scope on the line after it, and once from a proc body. */
  function run(k: number): { returned: number; lookups: number; targets: number[]; fromBody: number } {
    const defs: Node[] = Array.from({ length: k }, (_, i) => ({
      id: `function:p${i}`, kind: 'function', name: 'p', qualifiedName: 'p', filePath: 't.tcl', language: 'tcl',
      startLine: 3 * i + 1, endLine: 3 * i + 1, startColumn: 0, endColumn: 10, updatedAt: 0,
    }));
    const file: Node = { id: 'file:t.tcl', kind: 'file', name: 't.tcl', qualifiedName: 't.tcl', filePath: 't.tcl', language: 'tcl', startLine: 1, endLine: 3 * k, startColumn: 0, endColumn: 0, updatedAt: 0 };
    const body: Node = { ...file, id: 'function:r', kind: 'function', name: 'r', qualifiedName: 'r', startLine: 3 * k + 1 };
    let returned = 0;
    let lookups = 0;
    const context = {
      getNodesByQualifiedName: (key: string) => {
        lookups++;
        const nodes = key === 'p' ? defs : [];
        returned += nodes.length;
        return nodes;
      },
      getNodeById: (id: string) => (id === file.id ? file : id === body.id ? body : defs.find((d) => d.id === id)),
    } as unknown as ResolutionContext;
    const ref = (line: number, from: string): UnresolvedRef => ({
      fromNodeId: from, referenceName: 'p', referenceKind: 'calls', line, column: 0, filePath: 't.tcl', language: 'tcl', candidates: [TCL_CHAIN_MARK, 'p'],
    });
    clearTclResolutionMemos(context);
    const targets = defs.map((_, i) => defs.findIndex((d) => d.id === resolveTclCall(ref(3 * i + 2, file.id), context)?.targetNodeId));
    const last = resolveTclCall(ref(3 * k + 2, body.id), context)?.targetNodeId;
    return { returned, lookups, targets, fromBody: defs.findIndex((d) => d.id === last) };
  }

  it('links the definition in force, looking the name up once', () => {
    // Each file-scope call links the definition just above it; a proc body the last one.
    const small = run(125);
    expect(small.targets).toEqual(Array.from({ length: 125 }, (_, i) => i));
    expect(small.fromBody).toBe(124);
    const large = run(500);
    expect(large.targets).toEqual(Array.from({ length: 500 }, (_, i) => i));
    // Was K lookups each handing back K nodes: K*K.
    expect(large.lookups).toBe(1);
    expect(large.returned / small.returned).toBe(4);
  });
});
