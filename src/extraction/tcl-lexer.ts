/**
 * Where a Tcl command and its words begin and end, by Tcl's own rules (Tcl.n,
 * the dodekalogue), read straight off the source (#3568).
 *
 * A script is commands separated by newlines and `;`. A `#` where a command
 * would start comments out the rest of its line (a backslash-newline carries
 * it on). A command is words separated by blanks; a word is
 *
 * - braced, `{…}`: Tcl's own brace count, whatever is inside: a brace in a
 *   comment or in quotes counts, a bracket is a character. It substitutes
 *   nothing, and is read as a script only where the command it is given to
 *   runs it (the walker in languages/tcl.ts decides, and asks for that here);
 * - quoted, `"…"`: up to the next unescaped quote, with its `[…]` and `$…`;
 * - bare: up to a blank, a newline or a `;`, with its `[…]` and `$…`
 *   (`$arr(x y)` and `${a b}` are one word).
 *
 * A `[…]` is a script of its own, read where the word is (it ends at the `]`
 * Tcl's parser ends it at), so a bracket inside quotes or braces of the inner
 * script is no end. A `{*}` before a word expands it.
 *
 * What Tcl cannot parse:
 * - a brace, bracket or quote that the file's end leaves open is closed there,
 *   so a file mid-edit keeps what it says before the gap (Tcl itself would
 *   read nothing: a deliberate departure, since a file being edited is read
 *   on every sync);
 * - one that a braced body's end leaves open makes that body incomplete;
 * - characters straight after a closing brace or quote (`{a}b`, `"a"b`) are
 *   an error that ends the script: the command and those after it are not in
 *   it, as `source` stops at the first command it cannot parse. An error
 *   inside a `[…]` is the enclosing command's.
 *
 * Each `{` is matched once, with every `{` inside it, on the first read of the
 * word it opens; a braced word's content is split into commands at most once,
 * on demand, and a `[…]` once, where it is. So a file costs work in proportion
 * to its size, however deeply it nests. Nesting past MAX_DEPTH brackets and
 * array indexes is stepped over: such a `[…]` runs nothing.
 *
 * CRLF: a carriage return is a blank, and a backslash before CR LF is a
 * backslash-newline, as Tcl reads such a file once its channel has translated
 * the line ends.
 */

export type TclWordKind = 'bare' | 'quoted' | 'braced';

export interface TclWord {
  /** Where the word starts (its `{*}` included) and ends (exclusive). */
  start: number;
  end: number;
  /** Where the word proper starts: its `{`, its `"`, its first character. */
  at: number;
  kind: TclWordKind;
  /** Written `{*}word`. */
  expand: boolean;
  /** A bare or quoted word's `[…]` scripts, in order, those in a variable's array index included. */
  subs: TclScript[];
  /** A bare or quoted word with a `$`, `[` or `\`: its text is not its value. */
  substitutes: boolean;
  /** A braced or quoted word's closing `}` or `"`; the end of the text when none closes it. */
  close: number;
}

export interface TclCommand {
  words: TclWord[];
  /** Its first word's start and its last word's end. */
  start: number;
  end: number;
  /** The comments between the command before it and this one, each `[start, end)`, the end at its newline. */
  comments: Array<[number, number]>;
}

export interface TclScript {
  commands: TclCommand[];
  /** It stopped at what Tcl cannot parse; the commands from there on are not in it. */
  broken: boolean;
  /** It stopped at a quote or bracket its text's end leaves open (a braced body's, not the file's). */
  incomplete: boolean;
}

/** Characters the lexer steps over, for the tests that it reads a file in proportion to its size. */
export const tclLexWork = { scanned: 0 };

/** How many `[…]` and `$a(…)` deep a script is read; deeper, one is stepped over. */
const MAX_DEPTH = 200;

const BOM = 0xfeff;
const NL = 10;
const CR = 13;
const SP = 32;
const TAB = 9;
const VT = 11;
const FF = 12;
const SEMI = 59;
const HASH = 35;
const BS = 92;
const LBRACE = 123;
const RBRACE = 125;
const LBRACKET = 91;
const RBRACKET = 93;
const QUOTE = 34;
const DOLLAR = 36;
const LPAREN = 40;
const RPAREN = 41;
const COLON = 58;
const STAR = 42;

/** A failure while reading a word: a syntax error, or something left open before the text's end. */
const BROKEN = 1;
const INCOMPLETE = 2;
type Failure = typeof BROKEN | typeof INCOMPLETE;

function isBlank(c: number): boolean {
  return c === SP || c === TAB || c === CR || c === VT || c === FF;
}

function isNameChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c > 127;
}

export class TclLexer {
  private readonly n: number;
  /** For a `{` whose match is known: 1 + the offset of its `}`, or n + 1 when nothing closes it. */
  private readonly braceClose: Int32Array;
  private readonly scripts = new Map<number, TclScript>();
  private readonly lists = new Map<number, TclWord[] | null>();
  private readonly expressions = new Map<number, TclScript[]>();
  private readonly substs = new Map<number, TclScript[]>();
  private lineStarts: number[] | null = null;
  private depth = 0;

  constructor(readonly src: string) {
    this.n = src.length;
    this.braceClose = new Int32Array(src.length + 1);
  }

  /** The file, as the script it is; a byte order mark before it is no part of it, as `source` reads one. */
  top(): TclScript {
    let script = this.scripts.get(-1);
    if (!script) this.scripts.set(-1, (script = this.parseScript(this.src.charCodeAt(0) === BOM ? 1 : 0, this.n, false).script));
    return script;
  }

  /** A braced word's content, as a script. */
  bracedScript(w: TclWord): TclScript {
    let script = this.scripts.get(w.at);
    if (!script) this.scripts.set(w.at, (script = this.parseScript(w.at + 1, w.close, false).script));
    return script;
  }

  /** A braced word's content as a Tcl list's elements (no comments, no substitution); null when it is no list. */
  listElements(w: TclWord): TclWord[] | null {
    let list = this.lists.get(w.at);
    if (list === undefined) this.lists.set(w.at, (list = this.parseList(w.at + 1, w.close)));
    return list;
  }

  /** The `[…]` an expression in a braced word runs: braces in it quote, quotes substitute. Nothing for one Tcl cannot parse. */
  expressionScripts(w: TclWord): TclScript[] {
    let out = this.expressions.get(w.at);
    if (!out) this.expressions.set(w.at, (out = this.parseExpression(w.at + 1, w.close) ?? []));
    return out;
  }

  /** Every `[…]` in a braced word, braces or not, as `subst` runs them. Nothing for one Tcl cannot parse. */
  substScripts(w: TclWord): TclScript[] {
    let out = this.substs.get(w.at);
    if (!out) this.substs.set(w.at, (out = this.parseSubst(w.at + 1, w.close) ?? []));
    return out;
  }

  /** A braced word's content, a quoted word's, a bare word's text. */
  content(w: TclWord): string {
    if (w.kind === 'bare') return this.src.slice(w.at, w.end);
    return this.src.slice(w.at + 1, w.close);
  }

  /** The 1-based line and 0-based column of an offset. */
  position(offset: number): { line: number; column: number } {
    const starts = this.starts();
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid]! <= offset) lo = mid + 1;
      else hi = mid;
    }
    return { line: lo, column: offset - starts[lo - 1]! };
  }

  /** Whether only blanks stand before `offset` on its line. */
  startsLine(offset: number): boolean {
    let i = offset - 1;
    while (i >= 0 && isBlank(this.src.charCodeAt(i))) i--;
    return i < 0 || this.src.charCodeAt(i) === NL || (i === 0 && this.src.charCodeAt(0) === BOM);
  }

  /** How many lines the text has, as `split('\n')` counts them. */
  lineCount(): number {
    return this.starts().length;
  }

  private starts(): number[] {
    if (!this.lineStarts) {
      const starts = [0];
      for (let i = this.src.indexOf('\n'); i !== -1; i = this.src.indexOf('\n', i + 1)) starts.push(i + 1);
      this.lineStarts = starts;
    }
    return this.lineStarts;
  }

  // ---- characters ----------------------------------------------------------

  private code(i: number): number {
    return i < this.n ? this.src.charCodeAt(i) : -1;
  }

  /** The length of a backslash-newline at `i` (with CR LF), 0 for none. */
  private bsNewline(i: number): number {
    if (this.code(i) !== BS) return 0;
    const c = this.code(i + 1);
    if (c === NL) return 2;
    if (c === CR && this.code(i + 2) === NL) return 3;
    return 0;
  }

  /** The length of the backslash sequence at `i`, as far as finding the end of a word needs it. */
  private escape(i: number): number {
    return this.bsNewline(i) || Math.min(2, this.n - i);
  }

  /** Whether a word may end at `i`: a blank, a command's end, the end of the text being read. */
  private wordMayEnd(i: number, to: number, inBracket: boolean): boolean {
    if (i >= to) return true;
    const c = this.code(i);
    return isBlank(c) || c === NL || c === SEMI || (inBracket && c === RBRACKET) || this.bsNewline(i) > 0;
  }

  /** The offset of the `}` that closes the `{` at `at`, or n when none does; every `{` inside is matched with it. */
  private matchBrace(at: number): number {
    const known = this.braceClose[at]!;
    if (known !== 0) return known - 1;
    const stack = [at];
    let j = at + 1;
    const n = this.n;
    const src = this.src;
    while (j < n) {
      const c = src.charCodeAt(j);
      if (c === BS) {
        j += this.escape(j);
        continue;
      }
      if (c === LBRACE) stack.push(j);
      else if (c === RBRACE) {
        const open = stack.pop()!;
        this.braceClose[open] = j + 1;
        if (stack.length === 0) {
          tclLexWork.scanned += j - at;
          return j;
        }
      }
      j++;
    }
    for (const open of stack) this.braceClose[open] = n + 1;
    tclLexWork.scanned += n - at;
    return n;
  }

  // ---- scripts -------------------------------------------------------------

  /**
   * The commands of [from, to). In a `[…]` (`inBracket`), up to its `]`:
   * `end` is past it, and `closed` says whether it was there.
   */
  private parseScript(from: number, to: number, inBracket: boolean): { script: TclScript; end: number; closed: boolean } {
    const script: TclScript = { commands: [], broken: false, incomplete: false };
    let comments: Array<[number, number]> = [];
    let i = from;
    let scanned = 0;
    try {
      for (;;) {
        // Between commands.
        while (i < to) {
          const c = this.src.charCodeAt(i);
          if (isBlank(c) || c === NL || c === SEMI) i++;
          else if (c === BS && this.bsNewline(i)) i += this.bsNewline(i);
          else break;
          scanned++;
        }
        if (i >= to) return { script, end: to, closed: false };
        const first = this.src.charCodeAt(i);
        if (inBracket && first === RBRACKET) return { script, end: i + 1, closed: true };
        if (first === HASH) {
          const start = i;
          while (i < to) {
            const c = this.src.charCodeAt(i);
            if (c === NL) break;
            i += c === BS ? this.escape(i) : 1;
            scanned++;
          }
          comments.push([start, Math.min(i, to)]);
          continue;
        }
        // One command.
        const words: TclWord[] = [];
        for (;;) {
          while (i < to) {
            const c = this.src.charCodeAt(i);
            if (isBlank(c)) i++;
            else if (c === BS && this.bsNewline(i)) i += this.bsNewline(i);
            else break;
            scanned++;
          }
          if (i >= to) break;
          const c = this.src.charCodeAt(i);
          if (c === NL || c === SEMI) {
            i++;
            break;
          }
          if (inBracket && c === RBRACKET) break;
          const word = this.parseWord(i, to, inBracket);
          if (typeof word === 'number') {
            script.broken = true;
            script.incomplete = word === INCOMPLETE;
            return { script, end: i, closed: false };
          }
          words.push(word);
          i = word.end;
        }
        if (words.length > 0) {
          script.commands.push({ words, start: words[0]!.start, end: words[words.length - 1]!.end, comments });
          comments = [];
        }
      }
    } finally {
      tclLexWork.scanned += scanned;
    }
  }

  /** The `[…]` at `at`: its script, and where it ends; a failure inside is the enclosing word's. */
  private parseBracket(at: number, to: number): { script: TclScript | null; end: number } | Failure {
    if (this.depth >= MAX_DEPTH) return { script: null, end: this.skipBracket(at, to) };
    this.depth++;
    try {
      const r = this.parseScript(at + 1, to, true);
      if (r.script.broken) return r.script.incomplete ? INCOMPLETE : BROKEN;
      if (!r.closed) {
        // Left open: at the file's end, closed there; before a braced body's end, incomplete.
        if (to < this.n) return INCOMPLETE;
        return { script: r.script, end: this.n };
      }
      return { script: r.script, end: r.end };
    } finally {
      this.depth--;
    }
  }

  /** Past a `[…]` nested too deep to read: its brackets counted, its escapes stepped over. */
  private skipBracket(at: number, to: number): number {
    let open = 0;
    let j = at;
    while (j < to) {
      const c = this.src.charCodeAt(j);
      if (c === BS) {
        j += this.escape(j);
        continue;
      }
      if (c === LBRACKET) open++;
      else if (c === RBRACKET && --open === 0) {
        tclLexWork.scanned += j - at;
        return j + 1;
      }
      j++;
    }
    tclLexWork.scanned += to - at;
    return to;
  }

  /**
   * `$name`, `$ns::name`, `$name(index)`, `${any}` at `at`: where it ends
   * (`at + 1` for a `$` that starts none), the `[…]` its index runs added to
   * `subs`; or, negated, why it could not be read.
   */
  private parseVariable(at: number, to: number, subs: TclScript[]): number {
    // An index in an index …, past the bound: the `$` is stepped over as a character.
    if (this.depth >= MAX_DEPTH) return at + 1;
    this.depth++;
    try {
      return this.readVariable(at, to, subs);
    } finally {
      this.depth--;
    }
  }

  private readVariable(at: number, to: number, subs: TclScript[]): number {
    let j = at + 1;
    if (this.code(j) === LBRACE) {
      const close = this.src.indexOf('}', j + 1);
      if (close === -1 || close >= to) return to < this.n ? -BROKEN : to;
      tclLexWork.scanned += close - at;
      return close + 1;
    }
    while (j < to) {
      const c = this.src.charCodeAt(j);
      if (isNameChar(c)) j++;
      else if (c === COLON && this.code(j + 1) === COLON) {
        j += 2;
        while (this.code(j) === COLON) j++;
      } else break;
    }
    tclLexWork.scanned += j - at;
    if (j >= to || this.code(j) !== LPAREN) return j;
    // The array index, up to its `)`, its `[…]` and `$…` substituted.
    j++;
    while (j < to) {
      const c = this.src.charCodeAt(j);
      tclLexWork.scanned++;
      if (c === RPAREN) return j + 1;
      if (c === BS) j += this.escape(j);
      else if (c === LBRACKET) {
        const r = this.parseBracket(j, to);
        if (typeof r === 'number') return -r;
        if (r.script) subs.push(r.script);
        j = r.end;
      } else if (c === DOLLAR) {
        const r = this.parseVariable(j, to, subs);
        if (r < 0) return r;
        j = r;
      } else j++;
    }
    return to < this.n ? -BROKEN : to;
  }

  /** The word at `i`, or why it could not be read. */
  private parseWord(i: number, to: number, inBracket: boolean): TclWord | Failure {
    let at = i;
    let expand = false;
    if (this.code(i) === LBRACE && this.code(i + 1) === STAR && this.code(i + 2) === RBRACE && !this.wordMayEnd(i + 3, to, inBracket)) {
      expand = true;
      at = i + 3;
    }
    const c = this.code(at);
    if (c === LBRACE) {
      const close = this.matchBrace(at);
      const end = close >= this.n ? this.n : close + 1;
      // `{a}b`: extra characters after a close-brace.
      if (end < to && !this.wordMayEnd(end, to, inBracket)) return BROKEN;
      return { start: i, end, at, kind: 'braced', expand, subs: [], substitutes: false, close };
    }
    const subs: TclScript[] = [];
    let substitutes = false;
    const quoted = c === QUOTE;
    let j = quoted ? at + 1 : at;
    let close = -1;
    let scanned = 0;
    while (j < to) {
      const ch = this.src.charCodeAt(j);
      scanned++;
      if (quoted) {
        if (ch === QUOTE) {
          close = j;
          j++;
          break;
        }
      } else if (isBlank(ch) || ch === NL || ch === SEMI || (inBracket && ch === RBRACKET)) break;
      if (ch === BS) {
        if (!quoted && this.bsNewline(j)) break;
        substitutes = true;
        j += this.escape(j);
      } else if (ch === LBRACKET) {
        substitutes = true;
        const r = this.parseBracket(j, to);
        if (typeof r === 'number') return r;
        if (r.script) subs.push(r.script);
        j = r.end;
      } else if (ch === DOLLAR) {
        const r = this.parseVariable(j, to, subs);
        if (r < 0) return -r as Failure;
        if (r > j + 1) substitutes = true;
        j = r;
      } else j++;
    }
    tclLexWork.scanned += scanned;
    if (quoted) {
      if (close === -1) {
        if (to < this.n) return INCOMPLETE;
        close = this.n;
        j = this.n;
      } else if (j < to && !this.wordMayEnd(j, to, inBracket)) return BROKEN; // `"a"b`
    }
    return { start: i, end: j, at, kind: quoted ? 'quoted' : 'bare', expand, subs, substitutes, close: quoted ? close : j };
  }

  // ---- lists, expressions, subst -------------------------------------------

  /** [from, to) as a Tcl list's elements; null when Tcl would refuse it as a list. */
  private parseList(from: number, to: number): TclWord[] | null {
    const out: TclWord[] = [];
    let j = from;
    // A backslash-newline in a braced word is a blank before the list is read.
    const space = (k: number): number => {
      const c = this.code(k);
      return isBlank(c) || c === NL ? 1 : this.bsNewline(k);
    };
    while (j < to) {
      const blank = space(j);
      if (blank > 0) {
        j += blank;
        continue;
      }
      const c = this.src.charCodeAt(j);
      if (c === LBRACE) {
        const close = this.matchBrace(j);
        if (close >= to) return null;
        const end = close + 1;
        if (end < to && space(end) === 0) return null;
        out.push({ start: j, end, at: j, kind: 'braced', expand: false, subs: [], substitutes: false, close });
        j = end;
      } else if (c === QUOTE) {
        let k = j + 1;
        while (k < to && this.src.charCodeAt(k) !== QUOTE) k += this.src.charCodeAt(k) === BS ? this.escape(k) : 1;
        if (k >= to) return null;
        if (k + 1 < to && space(k + 1) === 0) return null;
        out.push({ start: j, end: k + 1, at: j, kind: 'quoted', expand: false, subs: [], substitutes: false, close: k });
        j = k + 1;
      } else {
        let k = j;
        let escaped = false;
        while (k < to && space(k) === 0) {
          if (this.src.charCodeAt(k) === BS) {
            escaped = true;
            k += this.escape(k);
          } else k++;
        }
        out.push({ start: j, end: k, at: j, kind: 'bare', expand: false, subs: [], substitutes: escaped, close: k });
        j = k;
      }
    }
    tclLexWork.scanned += to - from;
    return out;
  }

  /** The `[…]` of an expression in [from, to): braces quote, quotes substitute. Null when Tcl cannot parse one. */
  private parseExpression(from: number, to: number): TclScript[] | null {
    const out: TclScript[] = [];
    let j = from;
    let inQuotes = false;
    while (j < to) {
      const c = this.src.charCodeAt(j);
      tclLexWork.scanned++;
      if (c === BS) j += this.escape(j);
      else if (c === QUOTE) {
        inQuotes = !inQuotes;
        j++;
      } else if (c === LBRACE && !inQuotes) {
        const close = this.matchBrace(j);
        j = close >= to ? to : close + 1;
      } else if (c === LBRACKET) {
        const r = this.parseBracket(j, to);
        if (typeof r === 'number') return null;
        if (r.script) out.push(r.script);
        j = r.end;
      } else if (c === DOLLAR) {
        const r = this.parseVariable(j, to, out);
        if (r < 0) return null;
        j = r;
      } else j++;
    }
    return out;
  }

  /** Every `[…]` in [from, to), braces or not. Null when Tcl cannot parse one. */
  private parseSubst(from: number, to: number): TclScript[] | null {
    const out: TclScript[] = [];
    let j = from;
    while (j < to) {
      const c = this.src.charCodeAt(j);
      tclLexWork.scanned++;
      if (c === BS) j += this.escape(j);
      else if (c === LBRACKET) {
        const r = this.parseBracket(j, to);
        if (typeof r === 'number') return null;
        if (r.script) out.push(r.script);
        j = r.end;
      } else j++;
    }
    return out;
  }
}
