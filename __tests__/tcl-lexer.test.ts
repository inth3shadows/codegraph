/**
 * The Tcl splitter (#3568, plan v6.1): where a command, a word and a braced
 * script begin and end, read as Tcl's own parser reads them.
 *
 * Each input below is one of Round 0's adversarial shapes. Its expectation is
 * what tclsh 8.6.14 defines when the file is split by `info complete` and each
 * command evaluated (the Round 0 oracle), except where noted: rule 2 closes an
 * unterminated `{` at the end of the file (a file cut short mid-edit), and stops
 * a script at a word with characters after its close (`{a}b`), as `source`
 * does; the oracle evaluates each command alone and reads on.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tclLexWork } from '../src/extraction/tcl-lexer';
import { tclWalkWork } from '../src/extraction/languages/tcl';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['tcl']);
});

/** Each proc as `qualifiedName startLine:startColumn-endLine`, and each call as `caller -> name line:column`. */
function read(code: string): string[] {
  const result = extractFromSource('main.tcl', code);
  expect(result.errors).toEqual([]);
  const names = new Map(result.nodes.map((n) => [n.id, n.kind === 'file' ? '<file>' : n.qualifiedName]));
  return [
    ...result.nodes
      .filter((n) => n.kind === 'function' || n.kind === 'method')
      .map((n) => `${n.qualifiedName} ${n.startLine}:${n.startColumn}-${n.endLine}`),
    ...result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => `${names.get(r.fromNodeId)} -> ${r.referenceName} ${r.line}:${r.column}`),
  ];
}

const procDoc = (code: string, name: string): string | undefined =>
  extractFromSource('main.tcl', code).nodes.find((n) => n.name === name)?.docstring;

describe('Round 0 adversarial inputs: procs and their extents as tclsh reads them', () => {
  const cases: Array<[string, string, string[]]> = [
    ['01 a `{` in a top-level comment counts for nothing', '# top comment with { brace\nproc a {} {}\n', ['a 2:0-2']],
    ['02 a `}` in a top-level comment counts for nothing', '# top comment with } brace\nproc a {} {}\n', ['a 2:0-2']],
    // Departure (rule 2): tclsh reports "missing close-brace"; the body is closed at the end of the file.
    ['03 a `{` in a comment inside a body counts, and the body runs to the end of the file', 'proc a {} {\n  # comment {\n}\nproc b {} {}\n', ['a 1:0-5', 'b 4:0-4']],
    ['03b the `}` that closes it ends the body; the proc inside it is defined where it is', 'proc a {} {\n  # comment {\n}\nproc b {} {}\n}\n', ['a 1:0-5', 'b 4:0-4']],
    // Departure (rule 2): tclsh reports "missing close-brace".
    ['04 a `{` in quotes inside a body counts', 'proc a {} { puts "{" }\n', ['a 1:0-2']],
    ['05 an escaped `{` in a bare word opens nothing', 'set x \\{\nproc b {} {}\n', ['b 2:0-2']],
    ['06 a `{` in a quoted word at script level opens nothing', 'set x "a{b"\nproc b {} {}\n', ['b 2:0-2']],
    ['07 a `]` in quotes inside brackets does not close them', 'set x [list "]"]\n', []],
    ['08 a `}` inside brackets inside quotes is a character', 'set x "[list }]"\n', []],
    // Departure (rule 2): tclsh's `source` stops here too; the oracle, evaluating each command alone, defines ::b.
    ['09 characters after a close-brace end the script', 'set x {a}b\nproc b {} {}\n', []],
    ['10 a backslash-newline continues a comment', '# comment \\\nproc hidden {} {}\n', []],
    ['11 a backslash at the end of the file', 'puts a \\', []],
    ['12 an escaped `{` inside a braced word does not count', 'set x [string map {\\{ x} y]\nproc b {} {}\n', ['b 2:0-2']],
    ['13 a `}` in quotes inside a body closes it; the words after it end that script', 'namespace eval n {\n proc p {} {\n  set s "}"\n }\n}\nproc after {} {}\n', ['after 6:0-6']],
    ['14 an escaped quote inside quotes', 'set x "\\"{"\nproc b {} {}\n', ['b 2:0-2']],
    ['15 an escaped `}` inside a nested braced word', 'proc a {} {set x {\\}}}\nproc b {} {}\n', ['a 1:0-1', 'b 2:0-2']],
    ['16 a `}` in a comment inside an if body counts for nothing at the body\'s own level', 'if 1 {\n# }\nproc in_if {} {}\n}\n', ['in_if 3:0-3']],
    ['17 `{*}` is one word, and `;` ends the command', 'set x {*}{a b}; proc e1 {} {}\n', ['e1 1:16-1']],
    ['18 a `;#` comment after a command, with a `{` in it', 'proc semi {} {} ;# c {\nproc s2 {} {}\n', ['semi 1:0-1', 's2 2:0-2']],
    ['19 a backslash-newline inside quotes', 'set x "a\\\n  b"; proc q1 {} {}\n', ['q1 2:6-2']],
    ['20 a backslash-newline splits the name word: four words, no proc', 'proc x\\\n2 {} {}\n', []],
    ['21 a newline inside brackets separates commands', 'set y [list a\nb]; proc br {} {}\n', ['br 2:4-2', '<file> -> b 2:0']],
    ['22 a `}` in a comment that is no comment (`# c }` mid-command) closes the body', 'namespace eval n { # c }\n proc inn {} {}\n}\nproc out {} {}\n', ['inn 2:1-2', 'out 4:0-4']],
    ['23 a `}` in quotes at script level', 'set z "}"\nproc qb {} {}\n', ['qb 2:0-2']],
    // Departure (kept from the existing rule "a proc whose name is computed is no symbol"): tclsh defines both.
    ['24 a quoted or braced proc name is no symbol', 'proc "quoted name" {} {}\nproc {braced name} {} {}\n', []],
    ['CRLF: `\\`+CR+LF continues a comment and a command', 'proc a {x} \\\r\n {return $x}\r\n# note \\\r\nproc hidden {} {}\r\nproc b {} {}\r\n', ['a 1:0-2', 'b 5:0-5']],
  ];
  for (const [name, code, expected] of cases) {
    it(name, () => {
      expect(read(code).sort()).toEqual([...expected].sort());
    });
  }

  it('D2: a byte order mark is no part of the first command, whatever that is', () => {
    for (const first of ['# say "hi', '# open {', 'set x 1']) {
      expect(read(`\ufeff${first}\nproc a {} {}\n`), first).toEqual(['a 2:0-2']);
    }
    expect(read('\ufeffproc a {} {}\na\n')).toEqual(['a 1:1-1', '<file> -> a 2:0']);
  });

  it('SK5-3: a backslash-newline separates the patterns and bodies of a switch list', () => {
    expect(read('proc p {x} {\n switch $x {\n  a - \\\n  b { one }\n  c { two }\n }\n}\n')).toEqual(['p 1:0-7', 'p -> one 4:6', 'p -> two 5:6']);
    expect(read('proc p {x} {\n switch $x {\n  a { one }\\\n  b { two }\n }\n}\n')).toEqual(['p 1:0-6', 'p -> one 3:6', 'p -> two 4:6']);
  });

  it('SK5-4: a body cut short at an unclosed quote or bracket keeps the commands before it', () => {
    expect(read('proc p {} {\n  one\n  two "x\n}\nproc q {} { three }\n')).toEqual(['p 1:0-4', 'q 5:0-5', 'p -> one 2:2', 'q -> three 5:12']);
    expect(read('proc p {} {\n  one\n  set x [two\n}\n')).toContain('p -> one 2:2');
  });

  it('D7: array indexes nested without end are read without running out of stack', () => {
    const deep = `set x ${'$a('.repeat(200000)}\nproc b {} {}\n`;
    expect(extractFromSource('main.tcl', deep).errors).toEqual([]);
    expect(read(`set x ${'$a('.repeat(20)}1${')'.repeat(20)}\nproc b {} {}\n`)).toEqual(['b 2:0-2']);
  });

  it('CRLF: a comment\'s carriage returns are not part of the docstring', () => {
    expect(procDoc('# first\r\n# second\r\nproc b {} {}\r\n', 'b')).toBe('first\nsecond');
  });
});

describe('Round 3 verify shapes (V3-4 to V3-9), read by the splitter', () => {
  it('X1: brackets and braces inside a braced word (http.tcl:362 regsub) are characters; the body still closes', () => {
    expect(read('proc q {s} {\n    regsub -all {[][{})\\\\]\\)} $s {\\\\&} s\n    return [h $s]\n}\nproc r {} { k }\n'))
      .toEqual(['q 1:0-4', 'r 5:0-5', 'q -> h 3:12', 'r -> k 5:12']);
  });

  it('V3-4: a namespace eval left open at the end of the file keeps its procs in the namespace', () => {
    expect(read('namespace eval ::x {\n proc f {} { h0 }\n')).toEqual(['::x::f 2:1-2', '::x::f -> h0 2:13']);
  });

  it('V3-5: switch arms whose patterns are command names (`expr`, `while`, `regexp`) run their bodies', () => {
    expect(read('proc p {x} {\n switch $x {\n  expr {h1}\n  while {h2}\n  regexp {h3}\n }\n}\n'))
      .toEqual(['p 1:0-7', 'p -> h1 3:8', 'p -> h2 4:9', 'p -> h3 5:10']);
  });

  it('V3-6: `;` after a bracketed array read separates commands (tkfbox.tcl)', () => {
    expect(read('proc p {} {\n set x [lindex $d(sel) 0]; if {$x} {h1} else {h2}; h3\n}\n'))
      .toEqual(['p 1:0-3', 'p -> h1 2:36', 'p -> h2 2:46', 'p -> h3 2:51']);
  });

  it('V3-7: `{ ;# x }` is a braced word, and its `}` closes it (ttk/utils.tcl)', () => {
    expect(read('namespace eval ttk {\n proc a {} {\n  bind x <y> { ;# x }\n  h1\n }\n proc b {} { h3 }\n}\n'))
      .toEqual(['::ttk::a 2:1-5', '::ttk::b 6:1-6', '::ttk::a -> h1 4:2', '::ttk::b -> h3 6:13']);
  });

  it('V3-8: a substitution inside a word and `$data(-x)` in an expression leave the proc its own extent (xmfbox.tcl)', () => {
    expect(read('proc ::tk::F {w} {\n upvar ::tk::dialog::file::[winfo name $w] data\n if {$data(-filetypes) eq ""} {\n  h1\n }\n}\nproc ::tk::G {} { h2 }\n'))
      .toEqual(['::tk::F 1:0-6', '::tk::G 7:0-7', '::tk::F -> winfo 2:28', '::tk::F -> h1 4:2', '::tk::G -> h2 7:18']);
  });

  it('V3-9: a multi-line `try … on` and a switch arm with a `;#` comment: no call `on` or `default` (package.tcl:352)', () => {
    expect(read('proc p {} {\n try {\n  h0\n } on error msg {\n  h1\n } on ok {} {\n  h2\n }\n switch $k {\n  s { h3 ; # Shift }\n  default {h4}\n }\n}\nproc default {} {}\nproc on {} {}\n'))
      .toEqual(['p 1:0-13', 'default 14:0-14', 'on 15:0-15', 'p -> h0 3:2', 'p -> h1 5:2', 'p -> h2 7:2', 'p -> h3 10:6', 'p -> h4 11:11']);
  });
});

describe('Tcl splitter work', () => {
  /** The splitter's and the walker's work for a text. */
  const work = (code: string): { scanned: number; visits: number } => {
    tclLexWork.scanned = 0;
    tclWalkWork.visits = 0;
    const result = extractFromSource('big.tcl', code);
    expect(result.errors).toEqual([]);
    return { scanned: tclLexWork.scanned, visits: tclWalkWork.visits };
  };
  const expectLinear = (shape: (n: number) => string, n: number): void => {
    const small = work(shape(n));
    const large = work(shape(4 * n));
    expect(small.scanned).toBeGreaterThan(0);
    expect(large.scanned / small.scanned).toBeGreaterThan(3.5);
    expect(large.scanned / small.scanned).toBeLessThan(4.5);
    if (small.visits > 0) expect(large.visits / small.visits).toBeLessThan(4.5);
  };

  it('nested script positions: each character is read once per level, not once per enclosing level', () => {
    // `if 1 { if 1 { … } }` n deep: a body is skipped by its matched brace until it is walked.
    expectLinear((n) => `proc deep {} {\n${'if 1 {\n'.repeat(n)}call\n${'}\n'.repeat(n)}}\n`, 1000);
  });

  it('brackets nested past the depth bound, repeated', () => {
    expectLinear((n) => `set x ${'['.repeat(300)}f${']'.repeat(300)}\n`.repeat(n), 50);
  });

  it('an unterminated bracket, quote or brace near the start reads the rest once', () => {
    for (const open of ['set x [f\n', 'set x "f\n', 'proc a {} {\n']) {
      expectLinear((n) => open + 'proc p {} { g [h] [i [j]] }\n'.repeat(n), 1000);
    }
  });

  it('a quote that closes early ends the script at the characters after it, whatever follows', () => {
    // `set x "f … "i` closes the quote at the body's first `"` and has `i` after it.
    const small = work('set x "f\n' + 'proc p {} { g [h] "i [j]" }\n'.repeat(1000));
    const large = work('set x "f\n' + 'proc p {} { g [h] "i [j]" }\n'.repeat(4000));
    expect(large.scanned).toBe(small.scanned);
  });

  it('broken words (`{a}b`) in many bodies', () => {
    expectLinear((n) => 'proc p {} { set x {a}b; g }\nproc q {} { "a"b; h [k] }\n'.repeat(n), 1000);
  });

  it('expressions, switch arm lists and quoted words with brackets', () => {
    const chunk = 'proc p {x} {\n  if {[f $x] && [g]} { h }\n  switch -- $x { a { k [l] } b - c { m } default { n } }\n  set s "a [o [p]] b"\n  while {[q]} { r }\n}\n';
    expectLinear((n) => chunk.repeat(n), 500);
  });

  it('a ~4 MB file costs four times the work of a ~1 MB one', () => {
    const chunk = [
      'namespace eval ::tk::dialog::file {',
      '    namespace export Create',
      '}',
      '# ::tk::dialog::file::Create --',
      '#\tBuild the dialog { with a brace in the comment',
      'proc ::tk::dialog::file::Create {w class} {',
      '    set dataName [lindex [split $w .] end]',
      '    upvar ::tk::dialog::file::$dataName data',
      '    if {[winfo exists $w] && [winfo class $w] eq $class} { return }',
      '    switch -glob -- $class {',
      '\tTk* { UpdateWhenIdle $w }',
      '\tdefault { SetFilter $w [list $data(-filetypes)] }',
      '    }',
      '    bind $w <Return> [list ::tk::dialog::file::Done $w]',
      '    after idle {::tk::dialog::file::Update}',
      '    set data(msg) "Files of \\"[mc type]\\" in $data(dir)"',
      '    foreach f [glob -nocomplain *] { lappend data(files) [file tail $f] }',
      '}',
      '',
    ].join('\n');
    const reps = (bytes: number): number => Math.ceil(bytes / chunk.length);
    const small = work(chunk.repeat(reps(1_000_000)));
    const large = work(chunk.repeat(4 * reps(1_000_000)));
    expect(chunk.length * 4 * reps(1_000_000)).toBeGreaterThan(3_900_000);
    expect(large.visits).toBeGreaterThan(500_000);
    expect(large.scanned / small.scanned).toBeGreaterThan(3.9);
    expect(large.scanned / small.scanned).toBeLessThan(4.1);
    expect(large.visits / small.visits).toBeGreaterThan(3.9);
    expect(large.visits / small.visits).toBeLessThan(4.1);
  }, 120_000);
});
