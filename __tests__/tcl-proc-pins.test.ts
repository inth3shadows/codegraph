/**
 * Where a Tcl proc is placed and what it says about itself (#3568): its
 * start line and column, its end line, its signature (the parameter word as
 * written) and its docstring (the comments above it). Pinned on the
 * tree-sitter walker before the Tcl reader moved to its own lexer, so the
 * move changes none of these except where a change is listed with why.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['tcl']);
});

/** Each proc as `kind qualifiedName @startLine:startColumn-endLine sig=… doc=…`. */
function pins(code: string): string[] {
  const result = extractFromSource('main.tcl', code);
  expect(result.errors).toEqual([]);
  return result.nodes
    .filter((n) => n.kind === 'function' || n.kind === 'method')
    .map((n) => `${n.kind} ${n.qualifiedName} @${n.startLine}:${n.startColumn}-${n.endLine} sig=${JSON.stringify(n.signature)} doc=${JSON.stringify(n.docstring)}`);
}

describe('Tcl proc placement, signature and docstring', () => {
  it('procs at file scope, in namespaces, nested and in an if body', () => {
    const code = [
      '# Utility procs.',
      '',
      '# Greets a person.',
      '# Second line of the comment.',
      'proc greet {name {greeting hello}} {',
      '    return "$greeting $name"',
      '}',
      '  proc indented args { return $args }',
      'set x 1 ; proc after_semi {} {}',
      'namespace eval ::app {',
      '    # Runs the app.',
      '    proc run {} {',
      '        helper',
      '    }',
      '',
      '    # Detached by a blank line.',
      '',
      '    proc helper {} { return 1 }',
      '    namespace eval inner {',
      '        ## Double hash.',
      '        proc deep {a b} {',
      '            proc nested {} {}',
      '        }',
      '    }',
      '}',
      'proc ::abs::f {x} {return $x}',
      'if {$tk} {',
      '    # In an if.',
      '    proc in_if {} {}',
      '}',
      'proc multi {',
      '    a',
      '    b',
      '} {',
      '    return 1',
      '}',
      'proc bare_args x {return $x}',
      '',
    ].join('\n');
    // Changed by the move to the lexer (plan v6.1 rule 4): a docstring is the
    // run of comments directly above a proc, and a blank line ends it. The
    // grammar's reading took every comment since the command before, so a
    // file's header joined its first proc's docstring (`greet`) and a comment
    // set apart by blank lines became `helper`'s. A `##` comment's marks are no
    // part of it (D3).
    expect(pins(code)).toEqual([
      'function greet @5:0-7 sig="{name {greeting hello}}" doc="Greets a person.\\nSecond line of the comment."',
      'function indented @8:2-8 sig="args" doc=undefined',
      'function after_semi @9:10-9 sig="{}" doc=undefined',
      'method ::app::run @12:4-14 sig="{}" doc="Runs the app."',
      'method ::app::helper @18:4-18 sig="{}" doc=undefined',
      'method ::app::inner::deep @21:8-23 sig="{a b}" doc="Double hash."',
      'method ::app::inner::nested @22:12-22 sig="{}" doc=undefined',
      'method ::abs::f @26:0-26 sig="{x}" doc=undefined',
      'function in_if @29:4-29 sig="{}" doc="In an if."',
      'function multi @31:0-36 sig="{\\n    a\\n    b\\n}" doc=undefined',
      'function bare_args @37:0-37 sig="x" doc=undefined',
    ]);
  });

  it('CRLF lines, a tab indent, and comments after code on the lines above', () => {
    const code = '# one\r\n# two\r\nproc a {x} {\r\n  b\r\n}\r\n\tproc t {} {}\r\nset y 2 ;# trailing\nproc g {} {}\nproc w {} {}; # after\n# doc of k\nproc k {} {} ;# trail\n';
    // D3: a comment after code is about that command, not the proc below it.
    expect(pins(code)).toEqual([
      'function a @3:0-5 sig="{x}" doc="one\\ntwo"',
      'function t @6:1-6 sig="{}" doc=undefined',
      'function g @8:0-8 sig="{}" doc=undefined',
      'function w @9:0-9 sig="{}" doc=undefined',
      'function k @11:0-11 sig="{}" doc="doc of k"',
    ]);
  });

  it('D3: a `#!` line is no docstring', () => {
    expect(pins('#!/usr/bin/env tclsh\nproc a {} {}\n')).toEqual(['function a @2:0-2 sig="{}" doc=undefined']);
    expect(pins('#!/usr/bin/env tclsh\n# Says a.\nproc a {} {}\n')).toEqual(['function a @3:0-3 sig="{}" doc="Says a."']);
  });

  it('procs in script positions: a tcltest body, a switch arm, a catch, a foreach', () => {
    const code = [
      'test t-1 {d} -body {',
      '    # In a test.',
      '    proc p {} { return 1 }',
      '} -result 1',
      'switch $x {',
      '    a {',
      '        proc in_arm {y} {}',
      '    }',
      '}',
      'catch {proc in_catch {} {}}',
      'foreach v $l {',
      '    proc in_loop {} {',
      '    }',
      '}',
      '',
    ].join('\n');
    expect(pins(code)).toEqual([
      'function p @3:4-3 sig="{}" doc="In a test."',
      'function in_arm @7:8-7 sig="{y}" doc=undefined',
      'function in_catch @10:7-10 sig="{}" doc=undefined',
      'function in_loop @12:4-13 sig="{}" doc=undefined',
    ]);
  });
});
