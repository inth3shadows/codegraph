/**
 * Bash references resolve by what the shell itself would run, never by a
 * project-wide name match.
 *
 * - A call is a function only. A command word is a program on PATH as often
 *   as a function, so a name no sourced file defines stays unresolved: `set`,
 *   `test` or `run` never lands on a script that shares the name, and
 *   `command` never lands on a variable called `command`.
 * - Only `source`, `.` and Bats `load` bring definitions in: the extractor
 *   makes an `import` node for those alone. Running a script (`./x`,
 *   `bash x`, `exec x`) starts another process, so nothing it defines is
 *   visible to the caller (its file edge comes from the reference alone).
 * - Which definition runs follows the order the shell reads statements in. A
 *   file's definitions and the files it sources are taken in source order,
 *   each sourced file contributing what it defines by its end, so the last
 *   definition read wins. Top-level code sees what was read before it; a call
 *   in a function body runs later, so it sees the whole file.
 * - A sourced path is the exact file the extractor named, or nothing: a
 *   `./lib.sh` that `resolveShellPath` can't place never falls back to some
 *   other `lib.sh` by name.
 * - A call in a library's function body that the library can't reach on its
 *   own falls back to the scripts that source the library: the function every
 *   one of them sees by its end, when it is the same one (a sibling library
 *   the entry script sources). One that lacks the name, or sees another, gives
 *   no edge. It never feeds back into what a file defines.
 * - A `.bash` helper's `load` is Bats's only when a test loads the helper, and
 *   is read against that test's directory; tests that read it differently
 *   give no file. A project that defines a `load` function of its own gets no
 *   helper loads at all, since any helper might be running that one.
 * - A path built from `$0` (`$(dirname "$0")/lib.sh`, kept as `$0/lib.sh`)
 *   is relative to the script the shell was started with. In a file nothing
 *   sources, that is the file itself; in a sourced file it is the script at the
 *   top of the sourcing chain, so the path links only when every such script
 *   places it at the same file. Under Bats, `$0` is Bats' own runner, so a
 *   path a test file reaches through `$0` stays unresolved.
 *
 * Not followed (missing edges, never wrong ones): a sibling reached only
 * through the importer's importer; files sourced through a variable the
 * extractor can't read; a `source` inside a function or an `if` counts as if
 * it always ran.
 */
import * as path from 'path';
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { resolveImportPath } from './import-resolver';
import { SCRIPT_ZERO_PREFIX } from '../extraction/languages/bash';

/** Whether `ref` is a Bash reference this module answers (calls and file imports). */
export function isBashRef(ref: UnresolvedRef): boolean {
  return ref.language === 'bash' && (ref.referenceKind === 'calls' || ref.referenceKind === 'imports');
}

/** The resolution of a Bash call or import; null leaves it unresolved (no other strategy runs). */
export function resolveBashRef(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const memo = memoFor(context);
  if (ref.referenceKind === 'imports') {
    const file = isHelperLoadAt(ref, context)
      ? helperLoadTarget(ref.filePath, ref.referenceName, memo, context)
      : importTarget(ref.referenceName, ref.filePath, memo, context);
    const node = file ? context.getNodesInFile(file).find((n) => n.kind === 'file') : undefined;
    return node ? { original: ref, targetNodeId: node.id, confidence: 0.95, resolvedBy: 'import' } : null;
  }
  if (!isBashFunctionName(ref.referenceName, memo, context)) return null; // `echo`, `grep`, …: no lookup needed
  const pos: Pos = [ref.line ?? Number.MAX_SAFE_INTEGER, ref.column ?? 0];
  // Inside any function body, a Bats test included: it runs after the whole
  // file is read. Compared by line and column, so `f() { :; }; g` is top level.
  const inFunction = context.getNodesInFile(ref.filePath).some((fn) =>
    fn.kind === 'function' && fn.language === 'bash' &&
    before([fn.startLine, fn.startColumn], pos) && before(pos, [fn.endLine ?? fn.startLine, fn.endColumn ?? Number.MAX_SAFE_INTEGER]));
  const target = inFunction
    ? endState(ref.filePath, memo, context).get(ref.referenceName) ?? siblingDefinition(ref.filePath, ref.referenceName, memo, context)
    : lastBefore(ref.filePath, ref.referenceName, pos, memo, context);
  return target ? { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'import' } : null;
}

/**
 * The definition of `name` read last before `pos` in `file`: walking its
 * definitions and sources backwards from `pos`, the first that has it.
 */
function lastBefore(file: string, name: string, pos: Pos, memo: BashMemo, context: ResolutionContext): Node | undefined {
  const defs = defsOf(file, memo, context);
  const sources = sourcesOf(file, memo, context);
  let d = defs.length - 1;
  let s = sources.length - 1;
  while (d >= 0 && !before([defs[d]!.startLine, defs[d]!.startColumn], pos)) d--;
  while (s >= 0 && !before(sources[s]!.pos, pos)) s--;
  while (d >= 0 || s >= 0) {
    const def = d >= 0 ? defs[d] : undefined;
    const src = s >= 0 ? sources[s] : undefined;
    if (def && (!src || before(src.pos, [def.startLine, def.startColumn]))) {
      if (def.name === name) return def;
      d--;
    } else {
      const found = endState(src!.target, memo, context).get(name);
      if (found) return found;
      s--;
    }
  }
  return undefined;
}

type Pos = [line: number, column: number];

const before = (a: Pos, b: Pos): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);

interface BashMemo {
  names: Set<string> | null;
  sources: Map<string, Array<{ pos: Pos; target: string }>>;
  defs: Map<string, Node[]>;
  /** What each file defines by its end when the shell starts reading it fresh. */
  ends: Map<string, Map<string, Node>>;
  /** The files being read, outermost first, with their depth. */
  reading: Map<string, number>;
  /** The same files, by depth. */
  stack: string[];
  /**
   * Within one outermost walk, a file's state where a sourcing cycle cut it
   * short (`loopedTo`: the file it looped back to). Used again only while that
   * file is still being read, and dropped when the walk ends: the same file
   * read fresh defines more.
   */
  partial: Map<string, { state: Map<string, Node>; loopedTo: string }>;
  /** The shallowest depth the walk below the current file looped back to. */
  cut: number;
  /** File -> the files that source or load it. */
  importers: Map<string, string[]> | null;
  /** `file\0name` -> the definition every importer agrees on (null: none or disagreement). */
  siblings: Map<string, Node | null>;
  /** File -> the directories of the Bats tests that load it, directly or through helpers. */
  batsDirs: Map<string, Set<string>> | null;
  /** Each file to the files that source it; built once per pass. */
  sourcedBy: Map<string, Set<string>> | null;
  /** Each file to the scripts `$0` can name while it runs; empty when unknown. */
  starters: Map<string, Set<string>>;
}

const memos = new WeakMap<ResolutionContext, BashMemo>();

function memoFor(context: ResolutionContext): BashMemo {
  let memo = memos.get(context);
  if (!memo) memos.set(context, (memo = {
    names: null, sources: new Map(), defs: new Map(), ends: new Map(), reading: new Map(), stack: [], partial: new Map(), cut: Infinity,
    importers: null, siblings: new Map(), batsDirs: null, sourcedBy: null, starters: new Map(),
  }));
  return memo;
}

/** The file a Bash path names, or null: the exact file, never a name match. */
function importTarget(spec: string, fromFile: string, memo: BashMemo, context: ResolutionContext): string | null {
  if (!spec.startsWith(SCRIPT_ZERO_PREFIX)) return resolveImportPath(spec, fromFile, 'bash', context);
  const relative = spec.slice(SCRIPT_ZERO_PREFIX.length);
  const starters = startersOf(fromFile, memo, context);
  let found: string | null = null;
  for (const starter of starters) {
    // Under Bats, `$0` is Bats' runner, which is not in the project.
    if (/\.bats$/i.test(starter)) return null;
    const target = placeFrom(starter, relative, context);
    if (!target || (found !== null && target !== found)) return null;
    found = target;
  }
  return found;
}

/** `relative` joined to `starter`'s directory, when that file is in the project. */
function placeFrom(starter: string, relative: string, context: ResolutionContext): string | null {
  const target = path.posix.join(path.posix.dirname(starter.replace(/\\/g, '/')), relative);
  if (target === '..' || target.startsWith('../')) return null;
  return context.fileExists(target) ? target : null;
}

/**
 * The scripts `$0` can name while `file` runs: the file itself when nothing
 * sources it, else the scripts at the top of each chain that sources it. Empty
 * when every chain loops back on itself.
 */
function startersOf(file: string, memo: BashMemo, context: ResolutionContext, seen = new Set<string>()): Set<string> {
  const cached = memo.starters.get(file);
  if (cached) return cached;
  const sourcers = sourcedByOf(memo, context).get(file);
  if (!sourcers || sourcers.size === 0) {
    const own = new Set([file]);
    memo.starters.set(file, own);
    return own;
  }
  if (seen.has(file)) return new Set();
  seen.add(file);
  const out = new Set<string>();
  for (const sourcer of sourcers) for (const starter of startersOf(sourcer, memo, context, seen)) out.add(starter);
  seen.delete(file);
  // A result reached through a loop depends on where the walk began: kept only at its start.
  if (seen.size === 0) memo.starters.set(file, out);
  return out;
}

/**
 * Which files source which. A path built from `$0` is placed here only in a
 * file nothing else sources (where `$0` is that file), so that knowing who
 * sources a file never depends on itself; deeper `$0` paths are placed later,
 * through `startersOf`, once this map is known.
 */
function sourcedByOf(memo: BashMemo, context: ResolutionContext): Map<string, Set<string>> {
  if (memo.sourcedBy) return memo.sourcedBy;
  const map = new Map<string, Set<string>>();
  const add = (target: string | null, from: string): void => {
    if (!target || target === from) return;
    let set = map.get(target);
    if (!set) map.set(target, (set = new Set()));
    set.add(from);
  };
  const viaZero: Node[] = [];
  for (const imp of context.getNodesByKind('import')) {
    if (imp.language !== 'bash') continue;
    const spec = imp.qualifiedName || imp.name;
    if (spec.startsWith(SCRIPT_ZERO_PREFIX)) viaZero.push(imp);
    // A helper's `load` is read against the loading test's directory, not the helper's.
    else if (isHelperLoad(imp)) add(helperLoadTarget(imp.filePath, spec, memo, context), imp.filePath);
    else add(resolveImportPath(spec, imp.filePath, 'bash', context), imp.filePath);
  }
  for (const imp of viaZero) {
    if (map.has(imp.filePath)) continue;
    add(placeFrom(imp.filePath, (imp.qualifiedName || imp.name).slice(SCRIPT_ZERO_PREFIX.length), context), imp.filePath);
  }
  memo.sourcedBy = map;
  return map;
}

/** Drop the per-context Bash memos (with the resolver's other caches, on every sync). */
export function clearBashResolutionMemos(context: ResolutionContext): void {
  memos.delete(context);
}

function isBashFunctionName(name: string, memo: BashMemo, context: ResolutionContext): boolean {
  if (!memo.names) {
    memo.names = new Set();
    for (const fn of context.getNodesByKind('function')) if (fn.language === 'bash' && !fn.decorators?.includes('@test')) memo.names.add(fn.name);
  }
  return memo.names.has(name);
}

function sourcesOf(file: string, memo: BashMemo, context: ResolutionContext): Array<{ pos: Pos; target: string }> {
  let out = memo.sources.get(file);
  if (out) return out;
  out = [];
  for (const imp of context.getNodesInFile(file)) {
    if (imp.kind !== 'import' || imp.language !== 'bash') continue;
    const written = imp.qualifiedName || imp.name;
    const target = isHelperLoad(imp)
      ? helperLoadTarget(file, written, memo, context)
      : importTarget(written, file, memo, context);
    if (target && target !== file) out.push({ pos: [imp.startLine, imp.startColumn], target });
  }
  out.sort((a, b) => (before(a.pos, b.pos) ? -1 : before(b.pos, a.pos) ? 1 : 0));
  memo.sources.set(file, out);
  return out;
}

function defsOf(file: string, memo: BashMemo, context: ResolutionContext): Node[] {
  let out = memo.defs.get(file);
  if (out) return out;
  out = context.getNodesInFile(file)
    .filter((n) => n.kind === 'function' && n.language === 'bash')
    .sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn);
  // A Bats test (marked `@test`) is a body to run, not a function to call.
  out = out.filter((n) => !n.decorators?.includes('@test'));
  memo.defs.set(file, out);
  return out;
}

/**
 * The functions visible once the shell has read `file` up to `pos`: its
 * definitions and the files it sources, in source order, each sourced file
 * adding what it defines by its end.
 */
function stateBefore(file: string, pos: Pos, memo: BashMemo, context: ResolutionContext): Map<string, Node> {
  const state = new Map<string, Node>();
  const defs = defsOf(file, memo, context);
  const sources = sourcesOf(file, memo, context);
  let d = 0;
  let s = 0;
  while (true) {
    const def = defs[d] && before([defs[d]!.startLine, defs[d]!.startColumn], pos) ? defs[d] : undefined;
    const src = sources[s] && before(sources[s]!.pos, pos) ? sources[s] : undefined;
    if (!def && !src) break;
    if (def && (!src || before([def.startLine, def.startColumn], src.pos))) {
      state.set(def.name, def);
      d++;
    } else {
      for (const [name, node] of endState(src!.target, memo, context)) state.set(name, node);
      s++;
    }
  }
  return state;
}

/**
 * What `file` defines by its end. A file already being read further up
 * contributes only its own functions where it recurs (sourcing usually behind
 * an include guard), which keeps the walk linear.
 *
 * Only a state the walk reached without looping back above `file` is what
 * `file` defines when read fresh, and only that one is kept for the pass. One
 * a cycle cut short depends on the file it looped back to, and is kept for
 * the rest of that walk alone: kept for the pass, it answered for `file`'s
 * own calls too, which then missed what a file sourced after the loop
 * redefines.
 */
function endState(file: string, memo: BashMemo, context: ResolutionContext): Map<string, Node> {
  const cached = memo.ends.get(file);
  if (cached) return cached;
  const depthAbove = memo.reading.get(file);
  if (depthAbove !== undefined) {
    memo.cut = Math.min(memo.cut, depthAbove);
    return new Map(defsOf(file, memo, context).map((fn) => [fn.name, fn]));
  }
  const partial = memo.partial.get(file);
  const loopedToDepth = partial ? memo.reading.get(partial.loopedTo) : undefined;
  if (partial && loopedToDepth !== undefined) {
    memo.cut = Math.min(memo.cut, loopedToDepth);
    return partial.state;
  }
  const depth = memo.stack.length;
  const cutAbove = memo.cut;
  memo.reading.set(file, depth);
  memo.stack.push(file);
  memo.cut = Infinity;
  let state: Map<string, Node>;
  let cut: number;
  try {
    state = stateBefore(file, [Number.MAX_SAFE_INTEGER, 0], memo, context);
  } finally {
    cut = memo.cut;
    memo.cut = cut < depth ? Math.min(cutAbove, cut) : cutAbove;
    memo.stack.pop();
    memo.reading.delete(file);
  }
  if (cut < depth) memo.partial.set(file, { state, loopedTo: memo.stack[cut]! });
  else memo.ends.set(file, state);
  if (depth === 0) memo.partial.clear();
  return state;
}

/**
 * A `load` in a file that is not a Bats test: the extractor keeps its path as
 * written (relative to the test directory), for the resolver to place against
 * the tests that load the helper (extraction/languages/bash.ts).
 */
/** `load x`, after any `NAME=value` assignments the command starts with. */
const HELPER_LOAD_SIGNATURE = /^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"']+)*\s+)*load\s/;

/** Whether the import `ref` was made from is a `.bash` helper's `load`. */
function isHelperLoadAt(ref: UnresolvedRef, context: ResolutionContext): boolean {
  return context.getNodesInFile(ref.filePath).some((n) =>
    isHelperLoad(n) && n.startLine === ref.line && n.startColumn === ref.column);
}

function isHelperLoad(imp: Node): boolean {
  return imp.kind === 'import' && imp.language === 'bash' && !/\.bats$/i.test(imp.filePath) && HELPER_LOAD_SIGNATURE.test(imp.signature ?? '');
}

/** Every Bash file that sources or loads something, with what it names. */
function bashImports(context: ResolutionContext): Map<string, Array<{ written: string; helperLoad: boolean }>> {
  const out = new Map<string, Array<{ written: string; helperLoad: boolean }>>();
  for (const imp of context.getNodesByKind('import')) {
    if (imp.language !== 'bash') continue;
    let list = out.get(imp.filePath);
    if (!list) out.set(imp.filePath, (list = []));
    list.push({ written: imp.qualifiedName || imp.name, helperLoad: isHelperLoad(imp) });
  }
  return out;
}

/**
 * The function `name` that every script sourcing `file` sees by its end, when
 * all of them see the same one; a script that lacks it would fail on the call,
 * so no edge. Only for a call in a function body, which runs after the entry
 * script has read everything; memoized per file and name.
 */
function siblingDefinition(file: string, name: string, memo: BashMemo, context: ResolutionContext): Node | undefined {
  const key = `${file}\0${name}`;
  if (memo.siblings.has(key)) return memo.siblings.get(key) ?? undefined;
  let found: Node | null = null;
  for (const importer of importersOf(file, memo, context)) {
    const def = endState(importer, memo, context).get(name);
    // A function defined inside one Bats test (a mock) exists only while that
    // test runs: library code never reaches it through the test file.
    if (!def || insideTest(def, context) || (found && found.id !== def.id)) { found = null; break; }
    found = def;
  }
  memo.siblings.set(key, found);
  return found ?? undefined;
}

function insideTest(def: Node, context: ResolutionContext): boolean {
  return context.getNodesInFile(def.filePath).some((fn) =>
    fn.id !== def.id && fn.kind === 'function' && !!fn.decorators?.includes('@test') &&
    before([fn.startLine, fn.startColumn], [def.startLine, def.startColumn]) &&
    before([def.startLine, def.startColumn], [fn.endLine ?? fn.startLine, fn.endColumn ?? Number.MAX_SAFE_INTEGER]));
}

function importersOf(file: string, memo: BashMemo, context: ResolutionContext): string[] {
  if (!memo.importers) {
    const importers = new Map<string, string[]>();
    for (const from of bashImports(context).keys()) {
      for (const { target } of sourcesOf(from, memo, context)) {
        let list = importers.get(target);
        if (!list) importers.set(target, (list = []));
        if (!list.includes(from)) list.push(from);
      }
    }
    memo.importers = importers;
  }
  return memo.importers.get(file) ?? [];
}

/**
 * The file a `.bash` helper's `load rel` reads: `rel` against the directory of
 * each Bats test that loads the helper, when every such reading that names an
 * indexed file names the same one. Null when no test loads the helper, or the
 * project defines a `load` function.
 */
function helperLoadTarget(file: string, rel: string, memo: BashMemo, context: ResolutionContext): string | null {
  if (isBashFunctionName('load', memo, context)) return null;
  let target: string | null = null;
  for (const dir of batsDirsOf(memo, context).get(file) ?? []) {
    const candidate = loadFromDir(dir, rel, context);
    if (!candidate) continue;
    if (target && target !== candidate) return null;
    target = candidate;
  }
  return target;
}

/** `load rel` read from test directory `dir`, as Bats names the file; null unless it is indexed. */
function loadFromDir(dir: string, rel: string, context: ResolutionContext): string | null {
  const joined = path.posix.normalize(path.posix.join(dir, rel));
  if (joined === '..' || joined.startsWith('../') || path.posix.isAbsolute(joined)) return null;
  const file = /\.(?:bash|sh)$/.test(joined) ? joined : `${joined}.bash`;
  return context.getNodesInFile(file).some((n) => n.kind === 'file') ? file : null;
}

/**
 * For each Bash file, the directories of the Bats tests that read it: a test's
 * own directory, carried along every `source` and `load` from it, a helper's
 * `load` going to the file it names from each of those directories.
 */
function batsDirsOf(memo: BashMemo, context: ResolutionContext): Map<string, Set<string>> {
  if (memo.batsDirs) return memo.batsDirs;
  const dirs = new Map<string, Set<string>>();
  memo.batsDirs = dirs;
  const imports = bashImports(context);
  const userLoad = isBashFunctionName('load', memo, context);
  const queue: Array<[file: string, dir: string]> = [];
  const add = (file: string, dir: string): void => {
    let set = dirs.get(file);
    if (!set) dirs.set(file, (set = new Set()));
    if (!set.has(dir)) { set.add(dir); queue.push([file, dir]); }
  };
  for (const file of imports.keys()) if (/\.bats$/i.test(file)) add(file, path.posix.dirname(file));
  while (queue.length > 0) {
    const [file, dir] = queue.pop()!;
    for (const { written, helperLoad } of imports.get(file) ?? []) {
      const target = helperLoad
        ? (userLoad ? null : loadFromDir(dir, written, context))
        : resolveImportPath(written, file, 'bash', context);
      if (target && target !== file) add(target, dir);
    }
  }
  return dirs;
}
