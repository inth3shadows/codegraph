import * as path from 'path';
import type { Edge, ExtractionResult, Node, NodeKind, UnresolvedReference } from '../../types';
import type { LanguageExtractor } from '../tree-sitter-types';
import { NodeIdAllocator, cleanCommentMarkers } from '../tree-sitter-helpers';
import { TCL_ANY_KEY, TCL_CHAIN_MARK, writeTclLookup } from '../tcl-chain';
import { TclLexer, type TclCommand, type TclScript, type TclWord } from '../tcl-lexer';
import { logDebug } from '../../errors';

// A Tcl file is read by Tcl's own rules for where a command and a word begin
// and end (../tcl-lexer.ts), not by the tree-sitter grammar, whose reading of
// a brace in a comment, an array element (`$arr(key)`) or a multi-line `if`
// misnamed procs, ran bodies on and lost calls (#3568 review, rounds 2-3).
// The grammar is still shipped and loaded: the viewer highlights a Tcl file
// with it (syntax-tokens.ts reads `tclExtractor` below for which nodes are
// definitions).
//
// Tcl runs a braced word only where the command it is given to runs it: `puts
// {helper now}` prints, `regexp {[helper]} $s` matches, and neither calls
// `helper`. So the whole file is read here, by one walker, which reads a
// braced word as a script only where one runs (a proc or `namespace eval`
// body, a branch or loop body, a switch arm, `catch`, `try`, `eval`,
// `time`, `uplevel`, a tcltest body, a callback), only its `[...]` in an
// expression (`expr`, a condition, `for`'s test, `subst`), and nothing in any
// other braced word. A bare word where a script goes is a script of one command
// (`if {$x} usage`, `catch cleanup`).
//
// Each call carries the one name it may link, and the names of what may stand
// in its place (see ../tcl-chain.ts): the walker knows the namespace the call
// runs in, and what the file imports into it.
//
// Known limits, silent by design (no node, no reference): snit/itcl/TclOO class
// and type bodies, `interp eval`, `apply`, `trace`, `dict for/map/with/update`
// bodies, `namespace code/inscope`, `rename`, `interp alias`, `$obj method`,
// a relative name under `namespace eval $dynamic`, a proc whose name is quoted,
// braced or computed, a builtin another file redefines (a user `proc update`,
// `load` or `time` in `lib.tcl` gets no edge from a call in `main.tcl`:
// docs/grammars/tree-sitter-tcl.md), a command reached through a
// `namespace import` or `namespace path`, a relative name in an `uplevel` script (it runs in the
// caller's namespace, not known here; `uplevel #0` runs in the global one),
// and a script built as a string or with `list` (`namespace eval a [list proc
// f …]`).

/** Core Tcl and Tk builtins. A call to one is claimed (no reference) unless
 *  the file defines a proc of that name in the namespace the call runs in.
 *  TclOO's and snit's own words (`method`, `filter`, `forward`, …) are not
 *  here: their bodies are never read, and a user proc of that name is a proc
 *  like any other. The class commands are, so a class declaration mints no
 *  reference. */
const TCL_BUILTINS = new Set([
  'puts', 'set', 'unset', 'incr', 'return', 'expr', 'eval', 'uplevel', 'upvar',
  'global', 'variable', 'append', 'list', 'concat', 'lappend', 'lindex',
  'llength', 'linsert', 'lrange', 'lreplace', 'lsort', 'lsearch', 'join',
  'split', 'dict', 'string', 'format', 'scan', 'clock', 'file', 'open',
  'close', 'gets', 'read', 'flush', 'seek', 'tell', 'exec', 'rename', 'info',
  'error', 'throw', 'break', 'continue', 'after', 'update', 'vwait', 'array',
  'binary', 'chan', 'fconfigure', 'regsub', 'subst', 'trace', 'switch',
  'apply', 'tailcall', 'coroutine', 'yield',
  'for', 'lassign', 'lmap', 'pack', 'try', 'interp',
  'exit', 'cd', 'glob', 'time', 'load', 'unload', 'socket', 'fcopy',
  'fileevent', 'ttk::pack', 'grid', 'place', 'wm',
  // Statements the grammar may hand over as plain commands, and Tk's `bind`.
  'proc', 'namespace', 'source', 'package', 'if', 'while', 'foreach', 'catch',
  'regexp', 'lreverse', 'lset', 'encoding', 'pwd', 'bind',
  // Class declarations: their bodies are never read (known limit).
  'oo::class', 'oo::define', 'oo::objdefine', 'oo::object', 'oo::copy',
  'snit::type', 'snit::widget', 'snit::widgetadaptor', 'snit::macro',
  'itcl::class', 'itcl::body', 'itcl::configbody',
]);

/** A command or callback name written as a plain word: no substitution, no quoting. */
const PLAIN_NAME = /^[\p{L}\p{N}_:.\-+!@%&*~<>=?/|,^'#]+$/u;

/** A name that is no command: a number, a Tk widget path (`.b`), an option (`-x`), a colour or a comment (`#fff`). */
const NOT_A_COMMAND = /^[0-9.#-]/;

/** Where in the file something may be in force from: its offset, or -1 in code that may run at any time (a proc body, a callback). */
type Position = number;

/** One `namespace import`: what it names, made absolute; `source` null when that can't be read (`${lib}::*`). */
interface ImportFact {
  source: { ns: string; name: string } | null;
  force: boolean;
  at: Position;
}

/** What one file says about its namespaces, read before its calls are. */
interface FileFacts {
  /** The procs it defines, by key: global `f`, namespaced `::a::f`. */
  procs: Set<string>;
  /** Per namespace ('' = global, null = one not known), what it imports. */
  imports: Map<string | null, ImportFact[]>;
  /** The namespaces it gives a `namespace path`. */
  paths: Set<string>;
}

/**
 * Where a word is read. `ns` null: a namespace only known at run time (an
 * `uplevel` script's, `namespace eval $ns`), where only an absolute name says
 * which command it is.
 */
interface Scope {
  ns: string | null;
  /** In a proc body or a callback: code that runs later, whose `set` is no file symbol. */
  deferred: boolean;
}

/**
 * How many imports of one namespace a call's name is matched against, and how
 * many exact ones of a name are kept. Each match is recorded on the call, so
 * without a bound P patterns and N names cost P*N (V3-2). The Tcl 8.6 library
 * and Tk 9 write at most four import lines in a file; one past the bound may
 * bring any name. It is logged.
 */
export const TCL_PATTERN_IMPORT_CAP = 8;

/** Tokens and nodes the walker visits, and imports it looks at, for the tests that it reads a file once per pass. */
export const tclWalkWork = { visits: 0, importChecks: 0 };

/** A Tcl name's segments: its separator is two or more colons. */
function segments(name: string): string[] {
  return name.split(/:{2,}/);
}

/** The key of command `name` in namespace `ns` ('' = global). */
function keyIn(ns: string, name: string): string {
  return ns === '' ? name : `${ns}::${name}`;
}

/**
 * A command name written in namespace `ns`, made absolute: its namespace ('' for
 * the global one) and its last segment. A leading `::` starts at the root; any
 * other name is relative to `ns`. Null for an empty segment, and for a
 * relative name in a namespace not known.
 */
function qualify(ns: string | null, written: string): { ns: string; name: string } | null {
  const parts = segments(written);
  const absolute = parts[0] === '';
  const own = parts.slice(absolute ? 1 : 0);
  const name = own.pop();
  if (!name || own.some((p) => p === '') || (!absolute && ns === null)) return null;
  const path = [...(absolute || !ns ? [] : segments(ns).slice(1)), ...own];
  return { ns: path.length > 0 ? `::${path.join('::')}` : '', name };
}

/** A namespace name written in `ns`, made absolute ('' = global); null for an empty segment, and as `qualify`. */
function qualifyNamespace(ns: string | null, written: string): string | null {
  const parts = segments(written);
  const absolute = parts[0] === '';
  const own = parts.slice(absolute ? 1 : 0);
  if (own.length > 0 && own[own.length - 1] === '') own.pop(); // `a::`
  if (own.some((p) => p === '') || (!absolute && ns === null)) return null;
  const path = [...(absolute || !ns ? [] : segments(ns).slice(1)), ...own];
  return path.length > 0 ? `::${path.join('::')}` : '';
}

/** A glob pattern of `*` and `?` as a regular expression. */
function globRegExp(glob: string): RegExp {
  return new RegExp(`^${glob.replace(/[.+^${}()|[\]\\/]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.')}$`);
}

/** How many scripts deep the walker reads (a body in a body …); deeper, a script runs nothing. */
const MAX_WALK_DEPTH = 200;

/** What may stand in the place of a namespace's own proc, and from where in the file. */
interface StandIn {
  key: string;
  force: boolean;
  at: Position;
}

/** A namespace's imports, indexed once: by the exact name imported, and the patterns. */
interface ImportIndex {
  exact: Map<string, StandIn[]>;
  patterns: { ns: string; pattern: RegExp; written: string; force: boolean; at: Position }[];
  /** Those that may bring any name: not readable, or past the bound. */
  any: StandIn[];
}

/** Adds `item`, or, where one that says the same is kept, only where it may be in force from. */
function keepEarliest<T extends { force: boolean; at: Position }>(list: T[], item: T, same: (kept: T) => boolean): void {
  const kept = list.find((k) => k.force === item.force && same(k));
  if (kept) kept.at = Math.min(kept.at, item.at);
  else list.push(item);
}

/** What a file's reading produces: its nodes, edges and references, and the stack of the node each is made from. */
class TclOutput {
  readonly nodes: Node[] = [];
  readonly edges: Edge[] = [];
  readonly refs: UnresolvedReference[] = [];
  readonly stack: Node[] = [];
  private readonly ids = new NodeIdAllocator();

  constructor(readonly filePath: string) {}

  /** The node a reference is made from: the proc being read, else the file. */
  from(): string {
    return this.stack[this.stack.length - 1]!.id;
  }

  /** A node placed at a command, contained by the node on top of the stack. */
  add(kind: NodeKind, name: string, at: { line: number; column: number }, end: { line: number; column: number }, extra: Partial<Node>): Node {
    const id = this.ids.generate(this.filePath, kind, name, at.line, at.column);
    // Its qualified name, unless given: the names of the procs it is in, then its own.
    const qualifiedName = [...this.stack.filter((n) => n.kind !== 'file').map((n) => n.name), name].join('::');
    const node: Node = {
      id,
      kind,
      name,
      qualifiedName,
      filePath: this.filePath,
      language: 'tcl',
      startLine: at.line,
      endLine: end.line,
      startColumn: at.column,
      endColumn: end.column,
      updatedAt: Date.now(),
      ...extra,
    };
    this.nodes.push(node);
    this.edges.push({ source: this.from(), target: id, kind: 'contains' });
    return node;
  }
}

/**
 * Reads one file. Run twice: first to collect (`facts` null) the procs, imports
 * and paths of each namespace, which a call needs from anywhere in the file (a
 * builtin the file redefines, an import written below the call); then to make
 * the nodes and references.
 *
 * Every command goes through one table by its name (`command` below), at
 * file scope and in every body alike.
 */
class TclWalker {
  readonly collected: FileFacts = { procs: new Set(), imports: new Map(), paths: new Set() };
  private importIndexes = new Map<string | null, ImportIndex>();
  private standIns = new Map<string, StandIn[]>();
  /** Where the command being read has its first `{*}` word: how many words that is, and so what those after it are, is not known. */
  private expandedAt = Infinity;
  /** The file-scope arrays made a symbol, by namespace and name. */
  private readonly arrays = new Set<string>();
  private depth = 0;

  constructor(
    private readonly out: TclOutput,
    private readonly lexer: TclLexer,
    private readonly facts: FileFacts | null,
  ) {}

  /** A script's commands, in order. */
  walkScript(script: TclScript, scope: Scope): void {
    if (this.depth >= MAX_WALK_DEPTH) return;
    this.depth++;
    try {
      for (const cmd of script.commands) {
        tclWalkWork.visits++;
        this.command(cmd, scope);
      }
    } finally {
      this.depth--;
    }
  }

  // ---- reading words -------------------------------------------------------

  /** A word's text when it is one plain word: no substitution, no quoting. */
  private plain(w: TclWord | undefined): string | null {
    if (!w || w.kind !== 'bare' || w.expand || w.substitutes) return null;
    return this.lexer.content(w);
  }

  /** A word's text when it substitutes nothing: a plain word, a braced one, or a quoted one without `$`, `[` or `\`; trimmed. */
  private literal(w: TclWord | undefined): string | null {
    if (!w || w.expand) return null;
    if (w.kind === 'braced') return this.lexer.content(w).trim();
    if (w.substitutes) return null;
    return this.lexer.content(w).trim();
  }

  /** The command a word names: a plain word. */
  private commandName(w: TclWord | undefined): string | null {
    return this.plain(w)?.trim() ?? null;
  }

  private wordText(w: TclWord): string {
    return this.lexer.src.slice(w.start, w.end);
  }

  // ---- what a word runs ----------------------------------------------------

  /** A word given as data: its substitutions, run here; braced, nothing. */
  private subs(w: TclWord | undefined, scope: Scope): void {
    if (!w || w.kind === 'braced') return;
    for (const script of w.subs) this.walkScript(script, scope);
  }

  /** The `[...]` of an expression; braces inside it quote again. */
  private expression(w: TclWord | undefined, scope: Scope): void {
    if (!w) return;
    if (w.kind !== 'braced') return this.subs(w, scope);
    for (const script of this.lexer.expressionScripts(w)) this.walkScript(script, scope);
  }

  /** A word in a script position: braced, the script, run in `runsIn`; a plain word, the command it names, there; otherwise only its substitutions, here. */
  private scriptWord(w: TclWord | undefined, scope: Scope, runsIn: Scope = scope): void {
    if (!w) return;
    if (w.kind === 'braced' && !w.expand) return this.walkScript(this.lexer.bracedScript(w), runsIn);
    if (w.start < this.expandedAt) this.namedCommand(w, runsIn);
    this.subs(w, scope);
  }

  /** A script given as words (`eval name arg …`): the command its first names, run in `runsIn`, given the rest. */
  private scriptWords(words: TclWord[], scope: Scope, runsIn: Scope = scope): void {
    if (words.length === 1) return this.scriptWord(words[0], scope, runsIn);
    if (words[0]) this.namedCommand(words[0], runsIn);
    if (this.commandName(words[0])?.replace(/^::/, '') === 'namespace' && this.literal(words[1]) === 'import') this.importPatterns(words.slice(2), runsIn);
    this.dataWords(words, scope);
  }

  /** The command a plain word names, called in `runsIn`; a builtin, or a word that names none, is no call. */
  private namedCommand(w: TclWord, runsIn: Scope): void {
    const name = this.commandName(w);
    if (name === null || !PLAIN_NAME.test(name) || NOT_A_COMMAND.test(name)) return;
    if (!this.isBuiltin(name, runsIn.ns)) this.call(name, w, runsIn);
  }

  // ---- commands ------------------------------------------------------------

  /** One command, by its words. */
  private command(cmd: TclCommand, scope: Scope): void {
    const around = this.expandedAt;
    this.expandedAt = cmd.words.find((w) => w.expand)?.start ?? Infinity;
    this.readCommand(cmd, scope);
    this.expandedAt = around;
  }

  private readCommand(cmd: TclCommand, scope: Scope): void {
    const words = cmd.words;
    const head = words[0]!;
    const args = words.slice(1);
    const name = this.commandName(head);
    // A command word built at run time (`$cmd`, `[$obj m]`, `{*}[f]`, `a$b`), a
    // number, or a Tk widget path (`.b configure`): no reference, but what its
    // words substitute runs here, and a `-command` it is given is a callback.
    if (name === null || !PLAIN_NAME.test(name) || NOT_A_COMMAND.test(name)) {
      this.subs(head, scope);
      return this.dataWords(args, scope);
    }
    if (this.isBuiltin(name, scope.ns)) {
      this.builtinCommand(name.replace(/^::/, ''), cmd, args, scope);
      return;
    }
    if (name === 'test' && !this.defines(scope.ns, 'test')) this.tcltest(args, scope);
    else this.dataWords(args, scope);
    this.call(name, head, scope);
  }

  /** The procs this file defines: the first pass's, or what it has read so far while it runs. */
  private get procs(): Set<string> {
    return (this.facts ?? this.collected).procs;
  }

  /** Whether this file defines command `name` in `ns` or in the global namespace. */
  private defines(ns: string | null, name: string): boolean {
    return this.procs.has(keyIn(ns ?? '', name)) || this.procs.has(name);
  }

  /** A builtin, unless the file defines a proc of that name where the call looks first. */
  private isBuiltin(name: string, ns: string | null): boolean {
    const absolute = name.startsWith('::');
    const bare = absolute ? name.slice(2) : name;
    if (!TCL_BUILTINS.has(bare)) return false;
    if (bare.includes('::')) return !this.procs.has(`::${bare}`);
    return !this.procs.has(keyIn(absolute ? '' : ns ?? '', bare));
  }

  /** Arguments given as data: a braced one is read for nothing, any other for its substitutions; `-command X` is a callback. */
  private dataWords(words: TclWord[], scope: Scope, callbacksRunIn: Scope = { ns: '', deferred: true }): void {
    for (let i = 0; i < words.length; i++) {
      tclWalkWork.visits++;
      if (this.plain(words[i]) === '-command' && i + 1 < words.length) {
        this.callback(words[++i]!, scope, callbacksRunIn);
        continue;
      }
      this.subs(words[i], scope);
    }
  }

  /** The comments directly above a command, each on lines of its own, a blank line or a `#!` line ending them, as its docstring. */
  private docstringOf(cmd: TclCommand): string | undefined {
    const comments = cmd.comments;
    let line = this.lexer.position(cmd.start).line;
    let first = comments.length;
    while (first > 0) {
      const [start, end] = comments[first - 1]!;
      // A comment ends at its newline: the last line it is on is that of its last character.
      if (this.lexer.position(Math.max(start, end - 1)).line !== line - 1) break;
      // `set a 1 ;# note` is about that command.
      if (!this.lexer.startsLine(start) || this.lexer.src.startsWith('#!', start)) break;
      line = this.lexer.position(start).line;
      first--;
    }
    if (first === comments.length) return undefined;
    return comments.slice(first)
      .map(([start, end]) => cleanCommentMarkers(this.lexer.src.slice(start, end).replace(/\r\n/g, '\n').replace(/^#+/, '#')))
      .join('\n')
      .trim();
  }

  /** A node placed at a whole command. */
  private addNode(kind: NodeKind, name: string, cmd: TclCommand, extra: Partial<Node>): Node {
    return this.out.add(kind, name, this.lexer.position(cmd.start), this.lexer.position(cmd.end), extra);
  }

  private builtinCommand(name: string, cmd: TclCommand, words: TclWord[], scope: Scope): void {
    const global: Scope = { ns: '', deferred: true };
    switch (name) {
      case 'proc':
        return this.proc(cmd, words, scope);
      case 'namespace':
        return this.namespaceCommand(words, scope);
      case 'set':
        return this.setCommand(cmd, words, scope);
      case 'if':
        return this.ifCommand(words, scope);
      case 'while':
        this.expression(words[0], scope);
        this.scriptWord(words[1], scope);
        for (const w of words.slice(2)) this.subs(w, scope);
        return;
      case 'foreach':
      case 'lmap': {
        // `foreach vars list ?vars list …? body`: the lists are data, the variable lists names.
        const body = words.length >= 3 ? words[words.length - 1] : undefined;
        words.forEach((w, i) => {
          if (w === body) this.scriptWord(w, scope);
          else if (i % 2 === 1) this.subs(w, scope);
        });
        return;
      }
      case 'catch':
        // `catch script ?resultVar? ?optionsVar?`: the variables are names.
        return this.scriptWord(words[0], scope);
      case 'try':
        return this.tryCommand(words, scope);
      case 'expr':
        for (const w of words) this.expression(w, scope);
        return;
      case 'source':
        return this.sourceCommand(cmd, words, scope);
      case 'package':
        return this.packageCommand(cmd, words, scope);
      case 'after': {
        const first = this.literal(words[0]);
        if (first === 'cancel' || first === 'info' || words.length < 2) return this.dataWords(words, scope);
        this.subs(words[0], scope);
        this.callback(words[1]!, scope, global);
        for (const w of words.slice(2)) this.subs(w, scope);
        return;
      }
      case 'bind':
      case 'fileevent':
        if (words.length !== 3) return this.dataWords(words, scope);
        this.subs(words[0], scope);
        this.subs(words[1], scope);
        return this.callback(words[2]!, scope, global);
      case 'chan':
        if (this.literal(words[0]) !== 'event' || words.length !== 4) return this.dataWords(words, scope);
        for (const w of words.slice(0, 3)) this.subs(w, scope);
        return this.callback(words[3]!, scope, global);
      case 'lsort':
      case 'lsearch':
        // The comparison command runs now, in the namespace the sort is called from.
        return this.dataWords(words, scope, scope);
      case 'tailcall':
        if (words[0]) this.callback(words[0], scope, scope, false);
        for (const w of words.slice(1)) this.subs(w, scope);
        return;
      case 'coroutine':
        this.subs(words[0], scope);
        if (words[1]) this.callback(words[1], scope, scope, false);
        for (const w of words.slice(2)) this.subs(w, scope);
        return;
      case 'uplevel': {
        // `uplevel ?level? script`, or the script's words; the level is 1 when not given.
        const level = this.literal(words[0]);
        const leveled = words.length > 1 && level !== null && /^#?\d+$/.test(level);
        // A level given by a variable: which word starts the script is not known.
        if (words.length > 1 && !leveled && level === null) return this.dataWords(words, scope);
        const runsIn: Scope = { ns: leveled && level === '#0' ? '' : null, deferred: scope.deferred };
        return this.scriptWords(leveled ? words.slice(1) : words, scope, runsIn);
      }
      case 'eval':
        return this.scriptWords(words, scope);
      case 'time':
        // `time script ?count?`
        this.scriptWord(words[0], scope);
        for (const w of words.slice(1)) this.subs(w, scope);
        return;
      case 'for':
        if (words.length !== 4) return this.dataWords(words, scope);
        this.scriptWord(words[0], scope);
        this.expression(words[1], scope);
        this.scriptWord(words[2], scope);
        return this.scriptWord(words[3], scope);
      case 'switch':
        return this.switchCommand(words, scope);
      case 'subst':
        if (words.some((w) => this.plain(w) === '-nocommands')) return this.dataWords(words, scope);
        for (const w of words) {
          if (w.kind === 'braced') for (const script of this.lexer.substScripts(w)) this.walkScript(script, scope);
          else this.subs(w, scope);
        }
        return;
      default:
        // `dict for`, `interp eval`, `apply`, `trace` …: their braced words are
        // scripts run somewhere this walk does not follow (known limit).
        return this.dataWords(words, scope);
    }
  }

  private proc(cmd: TclCommand, words: TclWord[], scope: Scope): void {
    // `proc name args body`, or Tcl refuses it and defines nothing.
    if (words.length !== 3) return;
    const [nameWord, params, body] = words as [TclWord, TclWord, TclWord];
    // `proc $name`, `proc ${ns}::f`, `proc "a b"`: no name known here.
    const written = this.plain(nameWord);
    if (written === null) return;
    const q = qualify(scope.ns, written);
    if (!q) return;
    const key = keyIn(q.ns, q.name);
    this.collected.procs.add(key);
    let node: Node | undefined;
    if (this.facts) {
      node = this.addNode(q.ns === '' ? 'function' : 'method', q.name, cmd, {
        qualifiedName: key,
        signature: this.wordText(params),
        docstring: this.docstringOf(cmd),
      });
    }
    // A quoted body is substituted where the proc is defined.
    if (body.expand || (body.kind !== 'braced' && this.plain(body) === null)) return this.subs(body, scope);
    // Of a body Tcl cannot parse whole, the commands before that run: the script holds those.
    if (node) this.out.stack.push(node);
    this.scriptWord(body, scope, { ns: q.ns, deferred: true });
    if (node) this.out.stack.pop();
  }

  private namespaceCommand(words: TclWord[], scope: Scope): void {
    switch (this.literal(words[0])) {
      case 'eval': {
        if (words.length < 3) return;
        const written = this.literal(words[1]);
        // `namespace eval $ns {…}`, or a relative namespace of one not known: not known either.
        const target = written !== null && !/[$[\s]/.test(written) ? qualifyNamespace(scope.ns, written) : null;
        this.subs(words[1], scope);
        return this.scriptWords(words.slice(2), scope, { ns: target, deferred: scope.deferred });
      }
      case 'import':
        this.importPatterns(words.slice(1), scope);
        break;
      case 'path':
        if (scope.ns !== null) this.collected.paths.add(scope.ns);
        break;
      case 'code':
      case 'inscope':
        // A script run in a namespace only known at run time (known limit).
        return;
    }
    for (const w of words) this.subs(w, scope);
  }

  /** `namespace import ?-force? pattern …`, into `scope`'s namespace. */
  private importPatterns(words: TclWord[], scope: Scope): void {
    const first = this.literal(words[0]);
    // `import {*}$args`, `import $opt ::a::*`: whether forced can't be read, so it may be.
    const force = first === '-force' || words.some((w) => w.expand) || (first === null && words.length > 1);
    const list = this.collected.imports.get(scope.ns) ?? [];
    this.collected.imports.set(scope.ns, list);
    const at = (w: TclWord): Position => (scope.deferred ? -1 : w.start);
    for (const w of first === '-force' ? words.slice(1) : words) {
      const written = this.literal(w);
      const readable = written !== null && !/[$[\]\\\s]/.test(written);
      const source = readable ? qualify(scope.ns, written) : null;
      list.push({ source, force, at: at(w) });
      // A relative pattern names a namespace of this one, or else of the global one.
      if (source && scope.ns && !written!.startsWith('::')) list.push({ source: qualify('', written!), force, at: at(w) });
    }
  }

  private setCommand(cmd: TclCommand, words: TclWord[], scope: Scope): void {
    for (const w of words) this.subs(w, scope);
    // A file-scope assignment is a symbol; a read (`set x`), or one in a proc
    // or a callback, is not.
    const [nameWord, valueWord] = words;
    if (!this.facts || scope.deferred || scope.ns === null || !nameWord || !valueWord) return;
    if (nameWord.kind !== 'bare' || nameWord.expand) return;
    let name = this.lexer.content(nameWord);
    // `set colors(-frame) red`: an element of `colors`, whose elements are one symbol.
    const paren = name.indexOf('(');
    if (paren > 0 && name.endsWith(')')) {
      name = name.slice(0, paren);
      const array = `${scope.ns} ${name}`;
      if (/[$[\\]/.test(name) || this.arrays.has(array)) return;
      this.arrays.add(array);
    } else if (!name || nameWord.substitutes) return;
    const initValue = this.wordText(valueWord).slice(0, 100);
    this.addNode('variable', name, cmd, {
      docstring: this.docstringOf(cmd),
      signature: `= ${initValue}${initValue.length >= 100 ? '...' : ''}`,
    });
  }

  /** `if expr ?then? body ?elseif expr ?then? body …? ?else? ?body?`: conditions are expressions, bodies scripts. */
  private ifCommand(words: TclWord[], scope: Scope): void {
    let i = 0;
    while (i < words.length) {
      this.expression(words[i++], scope);
      if (this.literal(words[i]) === 'then') i++;
      this.scriptWord(words[i++], scope);
      const next = this.literal(words[i]);
      if (next === 'elseif') {
        i++;
        continue;
      }
      if (next === 'else') i++;
      this.scriptWord(words[i++], scope);
      for (; i < words.length; i++) this.subs(words[i], scope);
    }
  }

  /** `try body ?on code vars script? ?trap pattern vars script? … ?finally script?`: the variable lists are names. */
  private tryCommand(words: TclWord[], scope: Scope): void {
    this.scriptWord(words[0], scope);
    let i = 1;
    while (i < words.length) {
      const word = this.literal(words[i]);
      if ((word === 'on' || word === 'trap') && i + 3 < words.length) {
        this.subs(words[i + 1], scope);
        this.scriptWord(words[i + 3], scope);
        i += 4;
      } else if (word === 'finally' && i + 1 < words.length) {
        this.scriptWord(words[i + 1], scope);
        i += 2;
      } else {
        this.subs(words[i++], scope);
      }
    }
  }

  /**
   * `switch ?options? string {pattern body …}`, or `switch ?options? string
   * pattern body …`. A braced list is read as the Tcl list it is: a pattern
   * named like a command (`get`, `set`, `if`) is a pattern, and a `#` is a
   * pattern too, as Tcl reads it. A list Tcl would refuse runs nothing.
   */
  private switchCommand(words: TclWord[], scope: Scope): void {
    let i = 0;
    for (; i < words.length; i++) {
      const opt = this.plain(words[i]);
      if (opt === '--') {
        i++;
        break;
      }
      if (opt === null || !opt.startsWith('-')) break;
      if (opt === '-matchvar' || opt === '-indexvar') i++;
    }
    if (i >= words.length) return this.dataWords(words, scope);
    this.subs(words[i], scope);
    const rest = words.slice(i + 1);
    let arms: TclWord[];
    if (rest.length === 1) {
      if (rest[0]!.kind !== 'braced' || rest[0]!.expand) return this.subs(rest[0], scope);
      const list = this.lexer.listElements(rest[0]!);
      if (!list) return;
      arms = list;
    } else {
      arms = rest;
      for (const w of rest) if (w.kind !== 'bare' || w.substitutes) this.subs(w, scope);
    }
    // Every second word is a body; `-` falls through to the next one. Past a
    // `{*}` word, which are the bodies is not known.
    if (words.slice(0, i + 1).some((w) => w.expand)) return;
    const known = arms.findIndex((w) => w.expand);
    for (let k = 1; k < (known < 0 ? arms.length : known); k += 2) {
      if (arms[k]!.kind !== 'quoted') this.scriptWord(arms[k], scope);
    }
  }

  /** tcltest's `test`: its `-setup`, `-body` and `-cleanup` scripts, or the body of `test name desc body result`. */
  private tcltest(words: TclWord[], scope: Scope): void {
    if (words.length === 4 && words[2]!.kind === 'braced') {
      this.subs(words[0], scope);
      this.scriptWord(words[2], scope);
      return;
    }
    for (let i = 0; i < words.length; i++) {
      const opt = this.plain(words[i]);
      if ((opt === '-body' || opt === '-setup' || opt === '-cleanup') && i + 1 < words.length) {
        this.scriptWord(words[++i], scope);
        continue;
      }
      this.subs(words[i], scope);
    }
  }

  /**
   * A command given to run later or elsewhere: braced, a script; a plain or
   * quoted word, or `[list X …]`, a command prefix naming X. It runs in
   * `runsIn` (the global namespace for an event-loop or Tk callback); what the
   * word substitutes runs here.
   */
  private callback(word: TclWord, scope: Scope, runsIn: Scope, scripts = true): void {
    if (word.kind === 'braced') {
      if (scripts && !word.expand) this.walkScript(this.lexer.bracedScript(word), runsIn);
      return;
    }
    let prefix: TclWord | null = null;
    let name = '';
    const plain = this.plain(word);
    if (plain !== null) {
      prefix = word;
      name = plain.trim();
    } else if (word.kind === 'quoted' && !word.expand) {
      prefix = word;
      name = this.lexer.content(word).trimStart().split(/[\s"]/, 1)[0] ?? '';
    } else if (word.kind === 'bare' && !word.expand && word.subs.length === 1 && this.lexer.src[word.at] === '[' && this.lexer.src[word.end - 1] === ']') {
      // `[list X …]`, the whole word.
      const inner = word.subs[0]!.commands[0]?.words;
      if (inner && word.subs[0]!.commands.length === 1 && this.commandName(inner[0]) === 'list' && inner[1]) {
        const first = this.plain(inner[1]);
        if (first !== null) {
          prefix = inner[1];
          name = first.trim();
        }
      }
    }
    if (prefix && PLAIN_NAME.test(name) && !NOT_A_COMMAND.test(name) && !this.isBuiltin(name, runsIn.ns)) {
      this.call(name, prefix, runsIn);
    }
    this.subs(word, scope);
  }

  private sourceCommand(cmd: TclCommand, words: TclWord[], scope: Scope): void {
    let i = 0;
    while (i < words.length - 1 && this.literal(words[i]) === '-encoding') i += 2;
    const path = i === words.length - 1 ? this.literal(words[i]) : null;
    // A computed path (`source [file join $dir x.tcl]`) names no file we can read.
    if (path && !/[$[\s]/.test(path)) return this.emitImport(path, cmd);
    for (const w of words) this.subs(w, scope);
  }

  private packageCommand(cmd: TclCommand, words: TclWord[], scope: Scope): void {
    if (this.literal(words[0]) === 'require') {
      let i = 1;
      while (i < words.length && this.literal(words[i]) === '-exact') i++;
      const pkg = this.literal(words[i]);
      if (pkg && !pkg.startsWith('-') && !/[$[\s]/.test(pkg)) return this.emitImport(pkg, cmd);
    }
    for (const w of words) this.subs(w, scope);
  }

  private emitImport(refName: string, cmd: TclCommand): void {
    if (!this.facts) return;
    const at = this.lexer.position(cmd.start);
    this.addNode('import', refName, cmd, {
      signature: this.lexer.src.slice(cmd.start, cmd.end).trim().slice(0, 100),
    });
    this.out.refs.push({
      fromNodeId: this.out.from(),
      referenceName: refName,
      referenceKind: 'imports',
      line: at.line,
      column: at.column,
    });
  }

  /**
   * A call of command `name` from `scope`'s namespace, carrying the one name
   * it may link: an absolute name is that command; a relative one is under
   * the namespace, and in one not known it is no call. The global namespace
   * is never looked in from another (ruling R-A): whether another file
   * imports or paths into it is not known here. After it, what may stand in
   * its place, which is never linked (resolution/tcl-resolution.ts).
   */
  private call(name: string, at: TclWord, scope: Scope): void {
    if (!this.facts) return;
    const q = qualify(scope.ns, name);
    if (!q) return;
    let others = this.standInsFor(q.ns, q.name);
    if (!scope.deferred) {
      // Read as the file is, a call sees only the imports above it, and its own proc may not be there yet.
      others = [...others.filter((o) => o.at < at.start), ...this.meanwhile(name, scope.ns)];
    }
    // Not in a proc body, but run later: a callback given at file scope.
    const later = scope.deferred && this.out.stack.length === 1;
    const { line, column } = this.lexer.position(at.at);
    this.out.refs.push({
      fromNodeId: this.out.from(),
      referenceName: name,
      referenceKind: 'calls',
      line,
      column,
      candidates: [TCL_CHAIN_MARK, writeTclLookup({ key: keyIn(q.ns, q.name), later }), ...others.map(writeTclLookup)],
    });
  }

  /**
   * What a relative name may be while the file is read, before the
   * namespace's own proc is defined: a command of its `namespace path`, or the
   * global one.
   */
  private meanwhile(name: string, ns: string | null): StandIn[] {
    if (!ns || name.startsWith('::')) return [];
    const out: StandIn[] = this.facts!.paths.has(ns) ? [{ key: TCL_ANY_KEY, force: false, at: -1 }] : [];
    const q = qualify('', name);
    if (q) out.push({ key: keyIn(q.ns, q.name), force: false, at: -1 });
    return out;
  }

  /** What this file imports, or may, into `ns` as `name`. Worked out once per name and namespace. */
  private standInsFor(ns: string, name: string): StandIn[] {
    const own = keyIn(ns, name);
    let out = this.standIns.get(own);
    if (!out) {
      out = [];
      for (const s of [...this.importsAs(ns, name), ...this.importsAs(null, name)]) {
        if (s.key !== own) keepEarliest(out, s, (k) => k.key === s.key);
      }
      this.standIns.set(own, out);
    }
    return out;
  }

  /** What the file's imports into `ns` bring as `name`: from a namespace this file imports the name into in turn, any command. */
  private importsAs(ns: string | null, name: string, follow = true): StandIn[] {
    const index = this.importsOf(ns);
    const found = [...index.any, ...(index.exact.get(name) ?? [])];
    for (const p of index.patterns) {
      tclWalkWork.importChecks++;
      if (p.pattern.test(name)) found.push({ key: keyIn(p.ns, name), force: p.force, at: p.at });
    }
    if (!follow) return found;
    return found.map((s) => {
      const from = s.key === TCL_ANY_KEY ? null : qualify('', `::${s.key.replace(/^::/, '')}`);
      return from && this.importsAs(from.ns, name, false).length > 0 ? { ...s, key: TCL_ANY_KEY } : { ...s };
    });
  }

  /** What the file imports into `ns`, indexed by name once. */
  private importsOf(ns: string | null): ImportIndex {
    let index = this.importIndexes.get(ns);
    if (!index) {
      index = { exact: new Map(), patterns: [], any: [] };
      let dropped = 0;
      const { exact, patterns, any } = index;
      for (const { source, force, at } of this.facts!.imports.get(ns) ?? []) {
        tclWalkWork.importChecks++;
        const mayBeAny = (): void => keepEarliest(any, { key: TCL_ANY_KEY, force, at }, () => true);
        if (!source) {
          mayBeAny();
          continue;
        }
        const list = /[*?]/.test(source.name) ? patterns : exact.get(source.name) ?? [];
        const written = keyIn(source.ns, source.name);
        const kept = list.length;
        if (list === patterns) {
          keepEarliest(patterns, { ns: source.ns, pattern: globRegExp(source.name), written, force, at }, (k) => k.written === written);
        } else {
          keepEarliest(list as StandIn[], { key: written, force, at }, (k) => k.key === written);
          exact.set(source.name, list as StandIn[]);
        }
        if (list.length > kept && list.length > TCL_PATTERN_IMPORT_CAP) {
          list.pop();
          mayBeAny();
          dropped++;
        }
      }
      if (dropped > 0) {
        logDebug('Tcl: imports past the per-namespace bound are taken to bring any name', {
          filePath: this.out.filePath, namespace: ns === '' ? '::' : ns ?? '?', matched: TCL_PATTERN_IMPORT_CAP, dropped,
        });
      }
      this.importIndexes.set(ns, index);
    }
    return index;
  }
}

/**
 * A Tcl file's nodes, edges and references, read by TclLexer and TclWalker
 * (extractFromSource dispatches `.tcl` and `.tm` here, as it does a Delphi
 * form to DfmExtractor). The file node is the one every extractor makes:
 * `file:<path>`, which every symbol and reference hangs from.
 */
export class TclExtractor {
  constructor(private readonly filePath: string, private readonly source: string) {}

  extract(): ExtractionResult {
    const startTime = Date.now();
    const out = new TclOutput(this.filePath);
    const lexer = new TclLexer(this.source);
    const fileNode: Node = {
      id: `file:${this.filePath}`,
      kind: 'file',
      name: path.basename(this.filePath),
      qualifiedName: this.filePath,
      filePath: this.filePath,
      language: 'tcl',
      startLine: 1,
      endLine: lexer.lineCount(),
      startColumn: 0,
      endColumn: 0,
      isExported: false,
      updatedAt: Date.now(),
    };
    out.nodes.push(fileNode);
    out.stack.push(fileNode);
    const errors: ExtractionResult['errors'] = [];
    try {
      const script = lexer.top();
      const scope: Scope = { ns: '', deferred: false };
      const first = new TclWalker(out, lexer, null);
      first.walkScript(script, scope);
      new TclWalker(out, lexer, first.collected).walkScript(script, scope);
    } catch (error) {
      errors.push({
        message: `Tcl extraction error: ${error instanceof Error ? error.message : String(error)}`,
        filePath: this.filePath,
        severity: 'error',
        code: 'parse_error',
      });
    }
    return { nodes: out.nodes, edges: out.edges, unresolvedReferences: out.refs, errors, durationMs: Date.now() - startTime };
  }
}

/**
 * What the viewer's highlighting reads of Tcl's grammar (syntax-tokens.ts):
 * a `procedure` is a definition, named by its `name` field. Extraction never
 * reaches the grammar (TclExtractor above).
 */
export const tclExtractor: LanguageExtractor = {
  functionTypes: ['procedure'],
  classTypes: [],
  methodTypes: [],
  interfaceTypes: [],
  structTypes: [],
  enumTypes: [],
  typeAliasTypes: [],
  importTypes: [],
  callTypes: [],
  variableTypes: [],
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'arguments',
};
