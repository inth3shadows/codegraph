import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getChildByField, getPrecedingDocstring } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';
import { TCL_CHAIN_MARK } from '../tcl-chain';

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
// in a namespace, and an import or `namespace path` written in another file.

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

/** Statements and words the walker visits, for the test that it reads a file once per pass. */
export const tclWalkWork = { visits: 0 };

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

/** The words of a command's argument list, comments left out. */
function argumentWords(node: SyntaxNode): SyntaxNode[] {
  const list = getChildByField(node, 'arguments') ?? node.namedChildren.find((c) => c.type === 'word_list');
  return list ? list.namedChildren.filter((c) => c.type !== 'comment') : [];
}

/** A node's `name` children (a command word the grammar splits, `a$b`, has two). */
function nameChildren(node: SyntaxNode): SyntaxNode[] {
  return node.childrenForFieldName('name').filter((c): c is SyntaxNode => c !== null);
}

const BRACED = new Set(['braced_word', 'braced_word_simple']);

/** An imported command or pattern, as `chain` matches a name against it. */
interface ImportEntry {
  ns: string;
  /** The command an exact import names; null for a pattern. */
  exact: string | null;
  pattern: RegExp | null;
}

/**
 * Reads one file. Run twice: first to collect (`facts` null) the procs, imports
 * and paths of each namespace, which a call needs from anywhere in the file (a
 * builtin the file redefines, an import written below the call); then to make
 * the nodes and references.
 */
class TclWalker {
  readonly collected: FileFacts = { procs: new Set(), imports: new Map(), paths: new Set() };
  private importEntries = new Map<string, ImportEntry[]>();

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

  walkScript(container: SyntaxNode, scope: Scope): void {
    for (const child of container.namedChildren) this.statement(child, scope);
  }

  private statement(node: SyntaxNode, scope: Scope): void {
    tclWalkWork.visits++;
    if (scope.ns === null) return;
    switch (node.type) {
      case 'procedure':
        return this.proc(node, scope);
      case 'namespace':
        return this.namespaceCommand(node, scope);
      case 'set':
        return this.setCommand(node, scope);
      case 'if':
      case 'while':
        return this.branches(node, scope);
      case 'foreach':
        return this.foreach(node, scope);
      case 'catch': {
        const script = node.namedChildren[0];
        if (script) this.scriptWord(script, scope);
        return;
      }
      case 'try':
        return this.tryCommand(node, scope);
      case 'expr_cmd':
      case 'regexp':
        for (const c of node.namedChildren) this.substitutions(c, scope);
        return;
      case 'command':
        return this.command(node, scope);
      case 'ERROR':
        // What the grammar could not read: the statements it did read in it.
        return this.walkScript(node, scope);
      default:
        return;
    }
  }

  /** The `[...]` in a word, each a script run where the word is read; a braced word substitutes nothing. */
  private substitutions(node: SyntaxNode, scope: Scope): void {
    tclWalkWork.visits++;
    if (BRACED.has(node.type)) return;
    if (node.type === 'command_substitution') return this.walkScript(node, scope);
    for (const c of node.namedChildren) this.substitutions(c, scope);
  }

  /** The `[...]` of a braced expression; braces inside it quote again. */
  private expression(word: SyntaxNode, scope: Scope): void {
    if (BRACED.has(word.type)) for (const c of word.namedChildren) this.substitutions(c, scope);
    else this.substitutions(word, scope);
  }

  /** Every `[...]` of a `subst` argument, for which no brace quotes. */
  private substAll(node: SyntaxNode, scope: Scope): void {
    tclWalkWork.visits++;
    if (node.type === 'command_substitution') return this.walkScript(node, scope);
    for (const c of node.namedChildren) this.substAll(c, scope);
  }

  /** A word in a script position: braced, the script, run in `runsIn`; otherwise only its substitutions, here. */
  private scriptWord(word: SyntaxNode, scope: Scope, runsIn: Scope = scope): void {
    if (word.type === 'braced_word') this.walkScript(word, runsIn);
    else this.substitutions(word, scope);
  }

  private proc(node: SyntaxNode, scope: Scope): void {
    const names = nameChildren(node);
    // `proc $name`, `proc ${ns}::f`: a command only known at run time.
    if (names.length !== 1 || names[0]!.type !== 'simple_word') return;
    const q = qualify(scope.ns!, this.text(names[0]!).trim());
    if (!q) return;
    const key = keyIn(q.ns, q.name);
    this.collected.procs.add(key);
    let id: string | undefined;
    if (this.facts) {
      const params = getChildByField(node, 'arguments');
      id = this.ctx.createNode(q.ns === '' ? 'function' : 'method', q.name, node, {
        qualifiedName: key,
        signature: params ? this.text(params) : undefined,
        docstring: getPrecedingDocstring(node, this.source),
      })?.id;
    }
    const body = getChildByField(node, 'body');
    if (!body) return;
    // A quoted body is substituted where the proc is defined.
    if (body.type !== 'braced_word') return this.substitutions(body, scope);
    if (id) this.ctx.pushScope(id);
    this.walkScript(body, { ns: q.ns, deferred: true });
    if (id) this.ctx.popScope();
  }

  private namespaceCommand(node: SyntaxNode, scope: Scope): void {
    const ns = scope.ns!;
    const words = argumentWords(node);
    const sub = words[0] ? literalText(words[0], this.source) : null;
    switch (sub) {
      case 'eval': {
        if (words.length !== 3) return;
        const written = literalText(words[1]!, this.source);
        const target = written !== null && !/[$[\s]/.test(written) ? qualifyNamespace(ns, written) : null;
        // `namespace eval $ns {…}`: its name is read here; its body runs nowhere known.
        if (target === null) return this.substitutions(words[1]!, scope);
        return this.scriptWord(words[2]!, scope, { ns: target, deferred: scope.deferred });
      }
      case 'import':
        for (const w of words.slice(1)) {
          const pattern = literalText(w, this.source);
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
        for (const w of words) this.substitutions(w, scope);
    }
  }

  private setCommand(node: SyntaxNode, scope: Scope): void {
    const children = node.namedChildren;
    const nameNode = children.find((c) => c.type === 'id');
    for (const c of children) if (c !== nameNode) this.substitutions(c, scope);
    // A file-scope assignment is a symbol; a read (`set x`), or one in a proc
    // or a callback, is not.
    if (!this.facts || scope.deferred || !nameNode) return;
    const valueNode = children.find((c) => c !== nameNode && c.type !== 'comment');
    if (!valueNode) return;
    const initValue = this.text(valueNode).slice(0, 100);
    this.ctx.createNode('variable', this.text(nameNode), node, {
      docstring: getPrecedingDocstring(node, this.source),
      signature: `= ${initValue}${initValue.length >= 100 ? '...' : ''}`,
    });
  }

  /** `if`/`elseif`/`else`/`while`: the braced bodies are scripts, the conditions expressions. */
  private branches(node: SyntaxNode, scope: Scope): void {
    for (const c of node.namedChildren) {
      if (c.type === 'braced_word') this.walkScript(c, scope);
      else if (c.type === 'elseif' || c.type === 'else') this.branches(c, scope);
      // `then`, or an else body written without `else`, which the grammar can't place.
      else if (c.type !== 'ERROR') this.substitutions(c, scope);
    }
  }

  private foreach(node: SyntaxNode, scope: Scope): void {
    const children = node.namedChildren;
    const body = children[children.length - 1];
    for (const c of children) {
      if (c === body && c.type === 'braced_word') this.walkScript(c, scope);
      else if (c.type !== 'arguments') this.substitutions(c, scope);
    }
  }

  /** `try`'s body, its `on`/`trap` handlers' and `finally`'s: scripts; the variable lists: nothing. */
  private tryCommand(node: SyntaxNode, scope: Scope): void {
    for (const c of node.namedChildren) {
      if (c.type === 'braced_word') this.walkScript(c, scope);
      else if (c.type === 'finally') this.tryCommand(c, scope);
      else if (c.type !== 'arguments' && c.type !== 'ERROR') this.substitutions(c, scope);
    }
  }

  private command(node: SyntaxNode, scope: Scope): void {
    const names = nameChildren(node);
    const words = argumentWords(node);
    const nameNode = names.length === 1 && names[0]!.type === 'simple_word' ? names[0]! : null;
    const name = nameNode ? this.text(nameNode).trim() : '';
    // A command word built at run time (`$cmd`, `[$obj m]`, `{*}[f]`, `a$b`), a
    // number, or a Tk widget path (`.b configure`): no reference, but what its
    // words substitute runs here, and a `-command` it is given is a callback.
    if (!nameNode || !PLAIN_NAME.test(name) || NOT_A_COMMAND.test(name)) {
      for (const n of names) this.substitutions(n, scope);
      return this.dataWords(words, scope);
    }
    if (this.isBuiltin(name, scope.ns!)) {
      this.builtinCommand(name.replace(/^::/, ''), node, words, scope);
      return;
    }
    if (name === 'test' && !this.defines(scope.ns!, 'test')) this.tcltest(words, scope);
    else this.dataWords(words, scope);
    this.call(name, nameNode, scope);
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
  private dataWords(words: SyntaxNode[], scope: Scope, callbacksRunIn: Scope = { ns: '', deferred: true }): void {
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      if (w.type === 'simple_word' && this.text(w) === '-command' && i + 1 < words.length) {
        this.callback(words[++i]!, scope, callbacksRunIn);
        continue;
      }
      this.substitutions(w, scope);
    }
  }

  private builtinCommand(name: string, node: SyntaxNode, words: SyntaxNode[], scope: Scope): void {
    const global: Scope = { ns: '', deferred: true };
    const here: Scope = { ns: scope.ns, deferred: true };
    const lit = (w: SyntaxNode | undefined): string | null => (w ? literalText(w, this.source) : null);
    switch (name) {
      case 'source':
        return this.sourceCommand(node, words, scope);
      case 'package':
        return this.packageCommand(node, words, scope);
      case 'after': {
        const first = lit(words[0]);
        if (first === 'cancel' || first === 'info' || words.length < 2) return this.dataWords(words, scope);
        this.substitutions(words[0]!, scope);
        this.callback(words[1]!, scope, global);
        for (const w of words.slice(2)) this.substitutions(w, scope);
        return;
      }
      case 'bind':
      case 'fileevent':
        if (words.length !== 3) return this.dataWords(words, scope);
        this.substitutions(words[0]!, scope);
        this.substitutions(words[1]!, scope);
        return this.callback(words[2]!, scope, global);
      case 'chan':
        if (lit(words[0]) !== 'event' || words.length !== 4) return this.dataWords(words, scope);
        for (const w of words.slice(0, 3)) this.substitutions(w, scope);
        return this.callback(words[3]!, scope, global);
      case 'lsort':
      case 'lsearch':
        // The comparison command runs in the namespace the sort is called from.
        return this.dataWords(words, scope, here);
      case 'tailcall':
        if (words[0]) this.callback(words[0], scope, here, false);
        for (const w of words.slice(1)) this.substitutions(w, scope);
        return;
      case 'coroutine':
        if (words[0]) this.substitutions(words[0], scope);
        if (words[1]) this.callback(words[1], scope, here, false);
        for (const w of words.slice(2)) this.substitutions(w, scope);
        return;
      case 'uplevel': {
        const level = lit(words[0]);
        const leveled = words.length === 2 && level !== null && /^#?\d+$/.test(level);
        const script = leveled ? words[1]! : words.length === 1 ? words[0]! : null;
        if (!script) return this.dataWords(words, scope);
        return this.scriptWord(script, scope, leveled && level === '#0' ? { ns: '', deferred: scope.deferred } : scope);
      }
      case 'eval':
        if (words.length !== 1) return this.dataWords(words, scope);
        return this.scriptWord(words[0]!, scope);
      case 'for':
        if (words.length !== 4) return this.dataWords(words, scope);
        this.scriptWord(words[0]!, scope);
        this.expression(words[1]!, scope);
        this.scriptWord(words[2]!, scope);
        return this.scriptWord(words[3]!, scope);
      case 'lmap': {
        const body = words.length >= 3 ? words[words.length - 1] : undefined;
        for (const w of words) {
          if (w === body && w.type === 'braced_word') this.walkScript(w, scope);
          else this.substitutions(w, scope);
        }
        return;
      }
      case 'switch':
        return this.switchCommand(words, scope);
      case 'subst':
        if (words.some((w) => w.type === 'simple_word' && this.text(w) === '-nocommands')) return this.dataWords(words, scope);
        for (const w of words) this.substAll(w, scope);
        return;
      default:
        // `dict for`, `interp eval`, `apply`, `trace` …: their braced words are
        // scripts run somewhere this walk does not follow (known limit).
        return this.dataWords(words, scope);
    }
  }

  /** `switch ?options? string {pattern body …}`, or `switch ?options? string pattern body …`. */
  private switchCommand(words: SyntaxNode[], scope: Scope): void {
    let i = 0;
    for (; i < words.length; i++) {
      const opt = words[i]!.type === 'simple_word' ? this.text(words[i]!) : null;
      if (opt === '--') {
        i++;
        break;
      }
      if (opt === null || !opt.startsWith('-')) break;
      if (opt === '-matchvar' || opt === '-indexvar') i++;
    }
    if (i >= words.length) return this.dataWords(words, scope);
    this.substitutions(words[i]!, scope);
    const rest = words.slice(i + 1);
    let arms: SyntaxNode[];
    if (rest.length === 1) {
      if (rest[0]!.type !== 'braced_word') return this.substitutions(rest[0]!, scope);
      // One braced list, which the grammar read as commands: their words are
      // the patterns and bodies, in order.
      arms = [];
      for (const cmd of rest[0]!.namedChildren) {
        if (cmd.type !== 'command') continue;
        for (const n of nameChildren(cmd)) arms.push(n);
        for (const w of argumentWords(cmd)) arms.push(w);
      }
    } else {
      arms = rest;
      for (let k = 0; k < rest.length; k += 2) this.substitutions(rest[k]!, scope);
    }
    // Every second word is a body; `-` falls through to the next one.
    for (let k = 1; k < arms.length; k += 2) {
      if (arms[k]!.type === 'braced_word') this.walkScript(arms[k]!, scope);
    }
  }

  /** tcltest's `test`: its `-setup`, `-body` and `-cleanup` scripts, or the body of `test name desc body result`. */
  private tcltest(words: SyntaxNode[], scope: Scope): void {
    if (words.length === 4 && words[2]!.type === 'braced_word') {
      this.substitutions(words[0]!, scope);
      this.walkScript(words[2]!, scope);
      return;
    }
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      const opt = w.type === 'simple_word' ? this.text(w) : null;
      if ((opt === '-body' || opt === '-setup' || opt === '-cleanup') && i + 1 < words.length) {
        this.scriptWord(words[++i]!, scope);
        continue;
      }
      this.substitutions(w, scope);
    }
  }

  /**
   * A command given to run later or elsewhere: braced, a script; a plain or
   * quoted word, or `[list X …]`, a command prefix naming X. It runs in
   * `runsIn` (the global namespace for an event-loop or Tk callback); what the
   * word substitutes runs here.
   */
  private callback(word: SyntaxNode, scope: Scope, runsIn: Scope, scripts = true): void {
    if (word.type === 'braced_word') {
      if (scripts) this.walkScript(word, runsIn);
      return;
    }
    let prefix: SyntaxNode | null = null;
    let name = '';
    if (word.type === 'simple_word') {
      prefix = word;
      name = this.text(word).trim();
    } else if (word.type === 'quoted_word') {
      prefix = word;
      name = this.text(word).slice(1).trimStart().split(/[\s"]/, 1)[0] ?? '';
    } else if (word.type === 'command_substitution') {
      const inner = word.namedChildren[0];
      const innerName = inner?.type === 'command' ? nameChildren(inner) : [];
      const first = inner && innerName.length === 1 && this.text(innerName[0]!) === 'list' ? argumentWords(inner)[0] : undefined;
      if (first?.type === 'simple_word') {
        prefix = first;
        name = this.text(first).trim();
      }
    }
    if (prefix && PLAIN_NAME.test(name) && !NOT_A_COMMAND.test(name) && !this.isBuiltin(name, runsIn.ns!)) {
      this.call(name, prefix, runsIn);
    }
    this.substitutions(word, scope);
  }

  private sourceCommand(node: SyntaxNode, words: SyntaxNode[], scope: Scope): void {
    let i = 0;
    while (i < words.length - 1 && literalText(words[i]!, this.source) === '-encoding') i += 2;
    const path = i === words.length - 1 ? literalText(words[i]!, this.source) : null;
    // A computed path (`source [file join $dir x.tcl]`) names no file we can read.
    if (path && !/[$[\s]/.test(path)) return this.emitImport(path, node);
    for (const w of words) this.substitutions(w, scope);
  }

  private packageCommand(node: SyntaxNode, words: SyntaxNode[], scope: Scope): void {
    if (words[0] && literalText(words[0], this.source) === 'require') {
      let i = 1;
      while (i < words.length && literalText(words[i]!, this.source) === '-exact') i++;
      const pkg = words[i] ? literalText(words[i]!, this.source) : null;
      if (pkg && !pkg.startsWith('-') && !/[$[\s]/.test(pkg)) return this.emitImport(pkg, node);
    }
    for (const w of words) this.substitutions(w, scope);
  }

  private emitImport(refName: string, node: SyntaxNode): void {
    if (!this.facts) return;
    const imp = this.ctx.createNode('import', refName, node, {
      signature: this.text(node).trim().slice(0, 100),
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
   */
  private chain(name: string, ns: string): string[] | null {
    const parts = segments(name);
    if (parts.length > 1) {
      const q = qualify(parts[0] === '' ? '' : ns, name);
      return q ? [keyIn(q.ns, q.name)] : null;
    }
    const keys = [keyIn(ns, name)];
    if (this.facts!.paths.has(ns)) return keys;
    for (const entry of this.importsOf(ns)) {
      if (entry.exact !== null ? entry.exact !== name : !entry.pattern!.test(name)) continue;
      const key = keyIn(entry.ns, name);
      if (!keys.includes(key)) keys.push(key);
      if (entry.exact !== null) break;
    }
    return keys;
  }

  private importsOf(ns: string): ImportEntry[] {
    let entries = this.importEntries.get(ns);
    if (!entries) {
      entries = [];
      for (const key of this.facts!.imports.get(ns) ?? []) {
        const q = qualify('', key);
        if (!q) continue;
        const wild = /[*?[\\]/.test(q.name);
        entries.push({ ns: q.ns, exact: wild ? null : q.name, pattern: wild ? globRegExp(q.name) : null });
      }
      this.importEntries.set(ns, entries);
    }
    return entries;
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
