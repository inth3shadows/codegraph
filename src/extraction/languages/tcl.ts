import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getChildByField, getPrecedingDocstring } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';
import { TCL_CHAIN_MARK } from '../tcl-chain';
import { logDebug } from '../../errors';

// Node names follow the tree-sitter-grammars/tree-sitter-tcl grammar. The
// vendored wasm (`src/extraction/wasm/tree-sitter-tcl.wasm`) is built from
// upstream main 850a72a + one line in `scanner.c` (a `;` glued to a word is
// a command terminator, not word continuation) — that patch was offered upstream
// as issue #41 / PR #42, which is closed unmerged, so the patch ships here.
// Provenance, build command, license and the grammar's measured limits:
// docs/grammars/tree-sitter-tcl.md.
//
// The grammar parses every braced word as a script, but Tcl runs a braced word
// only where the command it is given to runs it: `puts {helper now}` prints,
// `regexp {[helper]} $s` matches, and neither calls `helper`. So the whole file
// is read here, by one walker, which reads a braced word as a script only where
// one runs (a proc or `namespace eval` body, a branch or loop body, a switch
// arm, `catch`, `try`, `eval`, `uplevel`, a tcltest body, a callback), only its
// `[...]` in an expression (`expr`, a condition, `for`'s test, `subst`), and
// nothing in any other braced word.
//
// Each call carries the names Tcl looks the command up by, in order (see
// ../tcl-chain.ts): the walker knows the namespace the call runs in, and what
// the file imports into it.
//
// Known limits, silent by design (no node, no reference): snit/itcl/TclOO class
// and type bodies, `interp eval`, `apply`, `trace`, `dict for/map/with/update`
// bodies, `namespace code/inscope`, `rename`, `interp alias`, `$obj method`,
// anything under `namespace eval $dynamic`, a builtin another file redefines
// (a user `proc update`, `load` or `time` in `lib.tcl` gets no edge from a
// call in `main.tcl`: docs/grammars/tree-sitter-tcl.md, gap 6), and an import
// or `namespace path` written in another file.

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
const PLAIN_NAME = /^[A-Za-z0-9_:.\-+!@%&*~<>=?/|,^]+$/;

/** A name that is no command: a number, a Tk widget path (`.b`), an option (`-x`). */
const NOT_A_COMMAND = /^[0-9.-]/;

/** What one file says about its namespaces, read before its calls are. */
interface FileFacts {
  /** The procs it defines, by key (global `f`, namespaced `::a::f`). */
  procs: Set<string>;
  /** Per namespace ('' = global), the commands it imports: absolute keys or patterns, in order. */
  imports: Map<string, string[]>;
  /** The namespaces it gives a `namespace path`. */
  paths: Set<string>;
}

/** Where a word is read. `ns` null: a namespace only known at run time (silent). */
interface Scope {
  ns: string | null;
  /** In a proc body or a callback: code that runs later, whose `set` is no file symbol. */
  deferred: boolean;
}

/**
 * How many pattern imports (`namespace import ::lib::*`) of one namespace a
 * call is looked up through, in file order. Each is matched against each name
 * the namespace calls and each match recorded on the call, so without a
 * bound P patterns and N names cost P*N (V3-2). The Tcl 8.6 library and Tk 9
 * write at most four import lines in a file; a pattern past the bound is not
 * followed (its calls link nothing through it) and is logged.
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
 * other name is relative to `ns`. Null for an empty segment.
 */
function qualify(ns: string, written: string): { ns: string; name: string } | null {
  const parts = segments(written);
  const absolute = parts[0] === '';
  const own = parts.slice(absolute ? 1 : 0);
  const name = own.pop();
  if (!name || own.some((p) => p === '')) return null;
  const path = [...(absolute || ns === '' ? [] : segments(ns).slice(1)), ...own];
  return { ns: path.length > 0 ? `::${path.join('::')}` : '', name };
}

/** A namespace name written in `ns`, made absolute ('' = global); null for an empty segment. */
function qualifyNamespace(ns: string, written: string): string | null {
  const parts = segments(written);
  const absolute = parts[0] === '';
  const own = parts.slice(absolute ? 1 : 0);
  if (own.length > 0 && own[own.length - 1] === '') own.pop(); // `a::`
  if (own.some((p) => p === '')) return null;
  const path = [...(absolute || ns === '' ? [] : segments(ns).slice(1)), ...own];
  return path.length > 0 ? `::${path.join('::')}` : '';
}

/** A word's text when it substitutes nothing: a plain word, a braced one, or a quoted one without `$`, `[` or `\`. */
function literalText(word: SyntaxNode, source: string): string | null {
  if (word.type === 'simple_word') return getNodeText(word, source).trim();
  if (word.type === 'braced_word' || word.type === 'braced_word_simple' || word.type === 'quoted_word') {
    const text = getNodeText(word, source);
    if (word.type === 'quoted_word' && /[$[\\]/.test(text)) return null;
    return text.slice(1, -1).trim();
  }
  return null;
}

/** A Tcl glob pattern (`*`, `?`, `[chars]`) as a regular expression. */
function globRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (c === '[' && glob.indexOf(']', i + 1) > i) {
      const close = glob.indexOf(']', i + 1);
      re += `[${glob.slice(i + 1, close).replace(/[\\\]^]/g, '\\$&')}]`;
      i = close;
    } else if (c === '\\' && i + 1 < glob.length) re += glob[++i]!.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    else re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const BRACED = new Set(['braced_word', 'braced_word_simple']);

/**
 * The statements the grammar gives a type of its own. Each is read as the
 * command its first word names, through the same table as any other command:
 * a `procedure` node is `proc` and its words.
 */
const STATEMENTS = new Set([
  'command', 'procedure', 'namespace', 'set', 'if', 'while', 'foreach', 'catch', 'try', 'expr_cmd', 'regexp', 'global',
]);

/** Nodes that only group a command's words, and an ERROR, the grammar's name for words it could not place: their children are the words. */
const SPLICED = new Set(['word_list', 'ERROR', 'elseif', 'else', 'finally']);

/** A Tcl word as the walker reads it. */
interface Word {
  /** What it is made of, in order: one node for a word the grammar read whole. */
  nodes: SyntaxNode[];
  /** Written in braces: it substitutes nothing. */
  braced: boolean;
  /** A braced word's content, as the tokens a script or a list is read from; null for any other word. */
  body: SyntaxNode[] | null;
  /** Where its first character is in the source, and where it ends. */
  start: number;
  end: number;
}

/** The command a word list was read from: the node a symbol it defines is placed at, and whether that node is the whole command. */
interface Cmd {
  anchor: SyntaxNode;
  whole: boolean;
  words: Word[];
}

/** An anonymous token of this type the source has (not one the grammar made up). */
function isToken(t: SyntaxNode, type: string): boolean {
  return !t.isNamed && !t.isMissing && t.type === type;
}

/** A newline or `;`: the end of a command in a script, a separator in a list. */
function isTerminator(t: SyntaxNode): boolean {
  return !t.isNamed && !t.isMissing && /^[\r\n;]+$/.test(t.type);
}

/** What is between a braced word's or a `[…]`'s own delimiters. */
function innerTokens(node: SyntaxNode): SyntaxNode[] {
  const kids = node.children;
  let from = 0;
  let to = kids.length;
  if (from < to && !kids[from]!.isNamed && (kids[from]!.type === '{' || kids[from]!.type === '[')) from++;
  if (from < to && !kids[to - 1]!.isNamed && (kids[to - 1]!.type === '}' || kids[to - 1]!.type === ']')) to--;
  return kids.slice(from, to);
}

/** An imported command or pattern, as `chain` matches a name against it. */
interface ImportEntry {
  ns: string;
  /** The command an exact import names; null for a pattern. */
  exact: string | null;
  pattern: RegExp | null;
}

/** A namespace's imports, indexed once: the first exact import of each name, and the patterns, each with its place in the file's order. */
interface ImportIndex {
  exact: Map<string, { at: number; entry: ImportEntry }>;
  patterns: { at: number; entry: ImportEntry }[];
}

/**
 * Reads one file. Run twice: first to collect (`facts` null) the procs, imports
 * and paths of each namespace, which a call needs from anywhere in the file (a
 * builtin the file redefines, an import written below the call); then to make
 * the nodes and references.
 *
 * Every command is read as words, whatever node the grammar gave it, and its
 * words go through one table by the name of the command (`command` below):
 * a `proc`, an `if`, a `try` the grammar typed, one it handed over as a plain
 * command, and one it could not read and left in an ERROR are the same
 * command. Where the grammar closed a braced word before the source's own
 * brace (a multi-line `if {…} then {` does that), the words after it, up to
 * that brace, are read as the rest of it.
 */
class TclWalker {
  readonly collected: FileFacts = { procs: new Set(), imports: new Map(), paths: new Set() };
  private importIndexes = new Map<string, ImportIndex>();
  private chains = new Map<string, string[]>();
  private openBraces = new Map<number, number>();

  constructor(
    private readonly ctx: ExtractorContext,
    private readonly source: string,
    private readonly facts: FileFacts | null,
  ) {}

  private text(node: SyntaxNode): string {
    return getNodeText(node, this.source);
  }

  /** The node a reference is made from: the proc being read, else the file. */
  private from(): string | undefined {
    const stack = this.ctx.nodeStack;
    return stack.length > 0 ? stack[stack.length - 1] : undefined;
  }

  /** A script: the source file, a braced body, a `[…]`. */
  walkScript(container: SyntaxNode, scope: Scope): void {
    this.walkTokens(container.type === 'source_file' ? container.children : innerTokens(container), scope);
  }

  // ---- reading words -------------------------------------------------------

  /**
   * How many braces `node` leaves open: its `{` less its `}`, a brace the
   * grammar made up counting for nothing. Only a node with an error in it can
   * leave one open, so a well-formed one costs nothing.
   */
  private bracesLeftOpen(node: SyntaxNode): number {
    if (!node.isNamed) return isToken(node, '{') ? 1 : isToken(node, '}') ? -1 : 0;
    if (!node.hasError) return 0;
    const known = this.openBraces.get(node.id);
    if (known !== undefined) return known;
    let open = 0;
    for (const c of node.children) open += this.bracesLeftOpen(c);
    this.openBraces.set(node.id, open);
    return open;
  }

  /** A braced word the grammar closed before the source does: what follows it is its content, up to the source's brace. */
  private closedEarly(node: SyntaxNode): boolean {
    return node.type === 'braced_word' && node.hasError && this.bracesLeftOpen(node) > 0;
  }

  /** Where a node's first character is: some carry the blank before them. */
  private startOf(node: SyntaxNode): number {
    let s = node.startIndex;
    while (s < node.endIndex && /\s/.test(this.source[s]!)) s++;
    return s;
  }

  /**
   * The words `tokens` make: a statement or a grouping node outside any brace
   * pair is opened up, so a command the grammar broke reads as the one command
   * it is; nodes that touch are one word (`$state(x)` is three); a `{` and its
   * `}` are one braced word around what is between them. In a list or a
   * command, a newline separates words.
   */
  private words(tokens: SyntaxNode[]): Word[] {
    const flat: SyntaxNode[] = [];
    let depth = 0;
    const add = (t: SyntaxNode): void => {
      tclWalkWork.visits++;
      if (depth === 0 && t.isNamed && (STATEMENTS.has(t.type) || SPLICED.has(t.type))) {
        for (const c of t.children) if (c.type !== 'comment') add(c);
        return;
      }
      if (isToken(t, '{')) depth++;
      else if (isToken(t, '}') && depth > 0) depth--;
      flat.push(t);
    };
    for (const t of tokens) add(t);

    const out: Word[] = [];
    let cur: Word | null = null;
    for (let i = 0; i < flat.length; i++) {
      const t = flat[i]!;
      if (t.isMissing) continue;
      if (t.type === 'comment' || isTerminator(t) || isToken(t, '}')) {
        cur = null;
        continue;
      }
      if (isToken(t, '{')) {
        let open = 1;
        let j = i + 1;
        for (; j < flat.length; j++) {
          if (isToken(flat[j]!, '{')) open++;
          else if (isToken(flat[j]!, '}') && --open === 0) break;
        }
        const last = flat[Math.min(j, flat.length - 1)]!;
        out.push({ nodes: flat.slice(i, j + 1), braced: true, body: flat.slice(i + 1, j), start: t.startIndex, end: last.endIndex });
        cur = null;
        i = j;
        continue;
      }
      if (this.closedEarly(t)) {
        // The grammar's `}` (or the one it made up) is not this word's: the
        // source's comes after the words that follow, which are its content.
        const rest = flat.slice(i + 1);
        const last = rest.length > 0 ? rest[rest.length - 1]! : t;
        out.push({ nodes: [t, ...rest], braced: true, body: [...t.children.slice(1), ...rest], start: t.startIndex, end: last.endIndex });
        break;
      }
      const start = this.startOf(t);
      if (cur && !cur.braced && !BRACED.has(t.type) && start === cur.end) {
        cur.nodes.push(t);
        cur.end = t.endIndex;
        continue;
      }
      cur = { nodes: [t], braced: BRACED.has(t.type), body: t.type === 'braced_word' ? innerTokens(t) : null, start, end: t.endIndex };
      out.push(cur);
    }
    return out;
  }

  /**
   * A script's tokens, command by command: a newline or `;` outside braces
   * ends one. A statement that leaves braces open (the grammar closed one of
   * its braced words early) runs on through the tokens after it until the
   * source closes them.
   */
  private walkTokens(tokens: SyntaxNode[], scope: Scope): void {
    if (scope.ns === null) return;
    let seg: SyntaxNode[] = [];
    let depth = 0;
    let owed = 0;
    for (const t of tokens) {
      tclWalkWork.visits++;
      if (t.type === 'comment' || t.isMissing) continue;
      if (owed > 0) {
        seg.push(t);
        owed = Math.max(0, owed + this.bracesLeftOpen(t));
        continue;
      }
      if (isToken(t, '{')) depth++;
      else if (isToken(t, '}') && depth > 0) depth--;
      if (depth === 0 && isTerminator(t)) {
        this.segment(seg, scope);
        seg = [];
        continue;
      }
      seg.push(t);
      if (depth === 0 && t.isNamed && STATEMENTS.has(t.type)) owed = Math.max(0, this.bracesLeftOpen(t));
    }
    this.segment(seg, scope);
  }

  /** One command of a script. */
  private segment(seg: SyntaxNode[], scope: Scope): void {
    if (seg.length === 0) return;
    const first = seg[0]!;
    if (seg.length === 1 && first.isNamed && STATEMENTS.has(first.type)) return this.command(this.words(seg), scope, first, true, false);
    // What the grammar could not read: the commands in it, each by its words.
    if (seg.length === 1 && first.type === 'ERROR') return this.walkTokens(first.children, scope);
    // A statement the grammar broke: its pieces are one command's words.
    this.command(this.words(seg), scope, first, false, true);
  }

  /** A word's text when it is one plain word: no substitution, no quoting. */
  private plain(w: Word | undefined): string | null {
    if (!w || w.nodes.length !== 1 || w.nodes[0]!.type !== 'simple_word') return null;
    return this.text(w.nodes[0]!);
  }

  /** A word's text when it substitutes nothing (see literalText); a keyword the grammar kept as a token is its own text. */
  private literal(w: Word | undefined): string | null {
    if (!w || w.nodes.length !== 1) return null;
    const n = w.nodes[0]!;
    return n.isNamed ? literalText(n, this.source) : this.text(n);
  }

  /** The command a word names: a plain word, or a keyword the grammar kept as a token (`proc`, `if`). */
  private commandName(w: Word | undefined): string | null {
    if (!w || w.braced || w.nodes.length !== 1) return null;
    const n = w.nodes[0]!;
    if (n.type === 'simple_word' || (!n.isNamed && /^[a-z_]+$/.test(n.type))) return this.text(n).trim();
    return null;
  }

  private wordText(w: Word): string {
    return this.source.substring(w.start, w.end);
  }

  // ---- what a word runs ----------------------------------------------------

  /** The `[...]` in a node, each a script run where the word is read; a braced word substitutes nothing. */
  private substitutions(node: SyntaxNode, scope: Scope): void {
    tclWalkWork.visits++;
    if (BRACED.has(node.type)) return;
    if (node.type === 'command_substitution') return this.walkScript(node, scope);
    for (const c of node.namedChildren) this.substitutions(c, scope);
  }

  /** A word given as data: its substitutions, run here; braced, nothing. */
  private subs(w: Word | undefined, scope: Scope): void {
    if (!w || w.braced) return;
    for (const n of w.nodes) this.substitutions(n, scope);
  }

  /** The `[...]` of an expression; braces inside it quote again. */
  private expression(w: Word | undefined, scope: Scope): void {
    if (!w) return;
    if (!w.braced) return this.subs(w, scope);
    for (const n of w.body ?? innerTokens(w.nodes[0]!)) this.substitutions(n, scope);
  }

  /** Every `[...]` of a `subst` argument, for which no brace quotes. */
  private substAll(node: SyntaxNode, scope: Scope): void {
    tclWalkWork.visits++;
    if (node.type === 'command_substitution') return this.walkScript(node, scope);
    for (const c of node.namedChildren) this.substAll(c, scope);
  }

  /** A word in a script position: braced, the script, run in `runsIn`; otherwise only its substitutions, here. */
  private scriptWord(w: Word | undefined, scope: Scope, runsIn: Scope = scope): void {
    if (!w) return;
    if (w.body) this.walkTokens(w.body, runsIn);
    else this.subs(w, scope);
  }

  // ---- commands ------------------------------------------------------------

  /**
   * One command, by its words. `whole`: `anchor` is the whole command (a node
   * the grammar read). `broken`: the grammar broke it, so a first word that
   * names no command makes it nothing at all.
   */
  private command(words: Word[], scope: Scope, anchor: SyntaxNode, whole: boolean, broken: boolean): void {
    const head = words[0];
    if (!head) return;
    const args = words.slice(1);
    const name = this.commandName(head);
    // A command word built at run time (`$cmd`, `[$obj m]`, `{*}[f]`, `a$b`), a
    // number, or a Tk widget path (`.b configure`): no reference, but what its
    // words substitute runs here, and a `-command` it is given is a callback.
    if (name === null || !PLAIN_NAME.test(name) || NOT_A_COMMAND.test(name)) {
      if (broken) return;
      this.subs(head, scope);
      return this.dataWords(args, scope);
    }
    if (this.isBuiltin(name, scope.ns!)) {
      this.builtinCommand(name.replace(/^::/, ''), { anchor, whole, words }, args, scope);
      return;
    }
    if (name === 'test' && !this.defines(scope.ns!, 'test')) this.tcltest(args, scope);
    else this.dataWords(args, scope);
    this.call(name, head.nodes[0]!, scope);
  }

  /** The procs this file defines: the first pass's, or what it has read so far while it runs. */
  private get procs(): Set<string> {
    return (this.facts ?? this.collected).procs;
  }

  /** Whether this file defines command `name` in `ns` or in the global namespace. */
  private defines(ns: string, name: string): boolean {
    return this.procs.has(keyIn(ns, name)) || this.procs.has(name);
  }

  /** A builtin, unless the file defines a proc of that name where the call looks first. */
  private isBuiltin(name: string, ns: string): boolean {
    const absolute = name.startsWith('::');
    const bare = absolute ? name.slice(2) : name;
    if (!TCL_BUILTINS.has(bare)) return false;
    if (bare.includes('::')) return !this.procs.has(`::${bare}`);
    return !this.procs.has(keyIn(absolute ? '' : ns, bare));
  }

  /** Arguments given as data: a braced one is read for nothing, any other for its substitutions; `-command X` is a callback. */
  private dataWords(words: Word[], scope: Scope, callbacksRunIn: Scope = { ns: '', deferred: true }): void {
    for (let i = 0; i < words.length; i++) {
      if (this.plain(words[i]) === '-command' && i + 1 < words.length) {
        this.callback(words[++i]!, scope, callbacksRunIn);
        continue;
      }
      this.subs(words[i], scope);
    }
  }

  /** Where a symbol a command defines ends, when the node it is placed at is not the whole command. */
  private span(cmd: Cmd): { endLine?: number; endColumn?: number } {
    if (cmd.whole) return {};
    const last = cmd.words[cmd.words.length - 1]!;
    const end = last.nodes[last.nodes.length - 1]!.endPosition;
    return { endLine: end.row + 1, endColumn: end.column };
  }

  /** The node a definition's comment is read before: an ERROR the definition starts. */
  private docstringOf(cmd: Cmd): string | undefined {
    let at = cmd.anchor;
    while (!cmd.whole && at.parent && at.parent.type === 'ERROR' && at.parent.startIndex === at.startIndex) at = at.parent;
    return getPrecedingDocstring(at, this.source);
  }

  private builtinCommand(name: string, cmd: Cmd, words: Word[], scope: Scope): void {
    const global: Scope = { ns: '', deferred: true };
    const here: Scope = { ns: scope.ns, deferred: true };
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
        // The comparison command runs in the namespace the sort is called from.
        return this.dataWords(words, scope, here);
      case 'tailcall':
        if (words[0]) this.callback(words[0], scope, here, false);
        for (const w of words.slice(1)) this.subs(w, scope);
        return;
      case 'coroutine':
        this.subs(words[0], scope);
        if (words[1]) this.callback(words[1], scope, here, false);
        for (const w of words.slice(2)) this.subs(w, scope);
        return;
      case 'uplevel': {
        const level = this.literal(words[0]);
        const leveled = words.length === 2 && level !== null && /^#?\d+$/.test(level);
        const script = leveled ? words[1]! : words.length === 1 ? words[0]! : null;
        if (!script) return this.dataWords(words, scope);
        return this.scriptWord(script, scope, leveled && level === '#0' ? { ns: '', deferred: scope.deferred } : scope);
      }
      case 'eval':
        if (words.length !== 1) return this.dataWords(words, scope);
        return this.scriptWord(words[0], scope);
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
        for (const w of words) for (const n of w.nodes) this.substAll(n, scope);
        return;
      default:
        // `dict for`, `interp eval`, `apply`, `trace` …: their braced words are
        // scripts run somewhere this walk does not follow (known limit).
        return this.dataWords(words, scope);
    }
  }

  private proc(cmd: Cmd, words: Word[], scope: Scope): void {
    const [nameWord, params, body] = words;
    // `proc $name`, `proc ${ns}::f`: a command only known at run time.
    const nameNode = nameWord && nameWord.nodes.length === 1 && nameWord.nodes[0]!.type === 'simple_word' ? nameWord.nodes[0]! : null;
    if (!nameNode) return;
    const q = qualify(scope.ns!, this.text(nameNode).trim());
    if (!q) return;
    const key = keyIn(q.ns, q.name);
    this.collected.procs.add(key);
    let id: string | undefined;
    if (this.facts) {
      id = this.ctx.createNode(q.ns === '' ? 'function' : 'method', q.name, cmd.anchor, {
        qualifiedName: key,
        signature: params ? this.wordText(params) : undefined,
        docstring: this.docstringOf(cmd),
        ...this.span(cmd),
      })?.id;
    }
    if (!body) return;
    // A quoted body is substituted where the proc is defined.
    if (!body.body) return this.subs(body, scope);
    if (id) this.ctx.pushScope(id);
    this.walkTokens(body.body, { ns: q.ns, deferred: true });
    if (id) this.ctx.popScope();
  }

  private namespaceCommand(words: Word[], scope: Scope): void {
    const ns = scope.ns!;
    switch (this.literal(words[0])) {
      case 'eval': {
        if (words.length !== 3) return;
        const written = this.literal(words[1]);
        const target = written !== null && !/[$[\s]/.test(written) ? qualifyNamespace(ns, written) : null;
        // `namespace eval $ns {…}`: its name is read here; its body runs nowhere known.
        if (target === null) return this.subs(words[1], scope);
        return this.scriptWord(words[2], scope, { ns: target, deferred: scope.deferred });
      }
      case 'import':
        for (const w of words.slice(1)) {
          const pattern = this.literal(w);
          if (pattern === null || pattern === '-force' || /[$[\s]/.test(pattern)) continue;
          const q = qualify(ns, pattern);
          if (!q || q.ns === '') continue;
          const list = this.collected.imports.get(ns) ?? [];
          list.push(keyIn(q.ns, q.name));
          this.collected.imports.set(ns, list);
        }
        return;
      case 'path':
        this.collected.paths.add(ns);
        return;
      case 'code':
      case 'inscope':
        // A script run in a namespace only known at run time (known limit).
        return;
      default:
        for (const w of words) this.subs(w, scope);
    }
  }

  private setCommand(cmd: Cmd, words: Word[], scope: Scope): void {
    for (const w of words) this.subs(w, scope);
    // A file-scope assignment is a symbol; a read (`set x`), or one in a proc
    // or a callback, is not.
    const [nameWord, valueWord] = words;
    if (!this.facts || scope.deferred || !nameWord || !valueWord || nameWord.braced) return;
    const nameNode = nameWord.nodes[0]!;
    if (nameNode.type !== 'id' && nameNode.type !== 'simple_word') return;
    const initValue = this.wordText(valueWord).slice(0, 100);
    this.ctx.createNode('variable', this.text(nameNode), cmd.anchor, {
      docstring: this.docstringOf(cmd),
      signature: `= ${initValue}${initValue.length >= 100 ? '...' : ''}`,
      ...this.span(cmd),
    });
  }

  /** `if expr ?then? body ?elseif expr ?then? body …? ?else? ?body?`: conditions are expressions, bodies scripts. */
  private ifCommand(words: Word[], scope: Scope): void {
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
  private tryCommand(words: Word[], scope: Scope): void {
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
   * pattern body …`. A braced list is read as the words it holds, in order,
   * whatever the grammar made of them: a pattern named like a command
   * (`get`, `set`, `if`) is a pattern.
   */
  private switchCommand(words: Word[], scope: Scope): void {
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
    let arms: Word[];
    if (rest.length === 1) {
      if (!rest[0]!.body) return this.subs(rest[0], scope);
      arms = this.words(rest[0]!.body);
    } else {
      arms = rest;
      for (let k = 0; k < rest.length; k += 2) this.subs(rest[k], scope);
    }
    // Every second word is a body; `-` falls through to the next one.
    for (let k = 1; k < arms.length; k += 2) {
      const body = arms[k]!.body;
      if (body) this.walkTokens(body, scope);
    }
  }

  /** tcltest's `test`: its `-setup`, `-body` and `-cleanup` scripts, or the body of `test name desc body result`. */
  private tcltest(words: Word[], scope: Scope): void {
    if (words.length === 4 && words[2]!.body) {
      this.subs(words[0], scope);
      this.walkTokens(words[2]!.body, scope);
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
  private callback(word: Word, scope: Scope, runsIn: Scope, scripts = true): void {
    if (word.braced) {
      if (scripts && word.body) this.walkTokens(word.body, runsIn);
      return;
    }
    let prefix: SyntaxNode | null = null;
    let name = '';
    const only = word.nodes.length === 1 ? word.nodes[0]! : null;
    if (only?.type === 'simple_word') {
      prefix = only;
      name = this.text(only).trim();
    } else if (only?.type === 'quoted_word') {
      prefix = only;
      name = this.text(only).slice(1).trimStart().split(/[\s"]/, 1)[0] ?? '';
    } else if (only?.type === 'command_substitution') {
      const inner = this.words(innerTokens(only));
      const first = this.commandName(inner[0]) === 'list' && inner[1]?.nodes.length === 1 ? inner[1].nodes[0]! : null;
      if (first?.type === 'simple_word') {
        prefix = first;
        name = this.text(first).trim();
      }
    }
    if (prefix && PLAIN_NAME.test(name) && !NOT_A_COMMAND.test(name) && !this.isBuiltin(name, runsIn.ns!)) {
      this.call(name, prefix, runsIn);
    }
    this.subs(word, scope);
  }

  private sourceCommand(cmd: Cmd, words: Word[], scope: Scope): void {
    let i = 0;
    while (i < words.length - 1 && this.literal(words[i]) === '-encoding') i += 2;
    const path = i === words.length - 1 ? this.literal(words[i]) : null;
    // A computed path (`source [file join $dir x.tcl]`) names no file we can read.
    if (path && !/[$[\s]/.test(path)) return this.emitImport(path, cmd);
    for (const w of words) this.subs(w, scope);
  }

  private packageCommand(cmd: Cmd, words: Word[], scope: Scope): void {
    if (this.literal(words[0]) === 'require') {
      let i = 1;
      while (i < words.length && this.literal(words[i]) === '-exact') i++;
      const pkg = this.literal(words[i]);
      if (pkg && !pkg.startsWith('-') && !/[$[\s]/.test(pkg)) return this.emitImport(pkg, cmd);
    }
    for (const w of words) this.subs(w, scope);
  }

  private emitImport(refName: string, cmd: Cmd): void {
    if (!this.facts) return;
    const node = cmd.anchor;
    const last = cmd.words[cmd.words.length - 1]!;
    const imp = this.ctx.createNode('import', refName, node, {
      signature: this.source.substring(node.startIndex, cmd.whole ? node.endIndex : last.end).trim().slice(0, 100),
      ...this.span(cmd),
    });
    const from = this.from();
    if (!imp || !from) return;
    this.ctx.addUnresolvedReference({
      fromNodeId: from,
      referenceName: refName,
      referenceKind: 'imports',
      line: node.startPosition.row + 1,
      column: node.startPosition.column,
    });
  }

  /** A call of command `name` from `scope`'s namespace, carrying the names Tcl looks it up by. */
  private call(name: string, at: SyntaxNode, scope: Scope): void {
    if (!this.facts || scope.ns === null) return;
    const chain = this.chain(name, scope.ns);
    const from = this.from();
    if (!chain || !from) return;
    this.ctx.addUnresolvedReference({
      fromNodeId: from,
      referenceName: name,
      referenceKind: 'calls',
      line: at.startPosition.row + 1,
      column: at.startPosition.column,
      candidates: [TCL_CHAIN_MARK, ...chain],
    });
  }

  /**
   * The keys command `name` is looked up by from namespace `ns`, in order
   * (namespace(n), NAME RESOLUTION): an absolute name is that command; a
   * relative qualified one is under `ns`; a simple name is `ns`'s own, then
   * what this file imports into `ns` (an exact import of the name ends the
   * list; a `namespace path` leaves only `ns`'s own). From any namespace but
   * the global one the global namespace is never looked in (ruling R-A):
   * whether another file imports or paths into `ns` is not known here.
   * Worked out once per name and namespace.
   */
  private chain(name: string, ns: string): string[] | null {
    const memo = `${ns} ${name}`;
    const known = this.chains.get(memo);
    if (known) return known;
    const parts = segments(name);
    let keys: string[] | null;
    if (parts.length > 1) {
      const q = qualify(parts[0] === '' ? '' : ns, name);
      keys = q ? [keyIn(q.ns, q.name)] : null;
    } else {
      keys = [keyIn(ns, name)];
      if (!this.facts!.paths.has(ns)) {
        const index = this.importsOf(ns);
        const exact = index.exact.get(name);
        for (const { at, entry } of index.patterns) {
          tclWalkWork.importChecks++;
          if (exact && at > exact.at) break;
          const key = keyIn(entry.ns, name);
          if (entry.pattern!.test(name) && !keys.includes(key)) keys.push(key);
        }
        if (exact) {
          const key = keyIn(exact.entry.ns, name);
          if (!keys.includes(key)) keys.push(key);
        }
      }
    }
    if (keys) this.chains.set(memo, keys);
    return keys;
  }

  /** What the file imports into `ns`, indexed by name once. */
  private importsOf(ns: string): ImportIndex {
    let index = this.importIndexes.get(ns);
    if (!index) {
      index = { exact: new Map(), patterns: [] };
      let dropped = 0;
      (this.facts!.imports.get(ns) ?? []).forEach((key, at) => {
        tclWalkWork.importChecks++;
        const q = qualify('', key);
        if (!q) return;
        if (/[*?[\\]/.test(q.name)) {
          if (index!.patterns.length < TCL_PATTERN_IMPORT_CAP) index!.patterns.push({ at, entry: { ns: q.ns, exact: null, pattern: globRegExp(q.name) } });
          else dropped++;
        } else if (!index!.exact.has(q.name)) index!.exact.set(q.name, { at, entry: { ns: q.ns, exact: q.name, pattern: null } });
      });
      if (dropped > 0) {
        logDebug('Tcl: pattern imports past the per-namespace bound are not followed', {
          filePath: this.ctx.filePath, namespace: ns || '::', followed: TCL_PATTERN_IMPORT_CAP, dropped,
        });
      }
      this.importIndexes.set(ns, index);
    }
    return index;
  }
}

export const tclExtractor: LanguageExtractor = {
  functionTypes: ['procedure'],
  classTypes: [],
  methodTypes: [],
  interfaceTypes: [],
  structTypes: [],
  enumTypes: [],
  typeAliasTypes: [],
  importTypes: [],
  callTypes: ['command'],
  variableTypes: ['set'],
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'arguments',

  getSignature: (node, source) => {
    const params = getChildByField(node, 'arguments');
    return params ? getNodeText(params, source) : undefined;
  },

  // The whole file is read by TclWalker: its procs (`proc ::a::b::f` is `f`,
  // qualified `::a::b::f`; a global proc's qualified name is its bare name),
  // the file-scope `set` assignments, `source` and `package require` imports,
  // and each call with the names Tcl looks it up by.
  visitNode: (node, ctx) => {
    if (node.type !== 'source_file') return false;
    const scope: Scope = { ns: '', deferred: false };
    const first = new TclWalker(ctx, ctx.source, null);
    first.walkScript(node, scope);
    new TclWalker(ctx, ctx.source, first.collected).walkScript(node, scope);
    return true;
  },
};
