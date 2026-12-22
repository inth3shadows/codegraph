/**
 * What the Tcl extractor reads (#3568): which procs a file defines and under
 * which absolute name, and for each call the names Tcl looks the command up by,
 * in order, from the namespace the call runs in.
 *
 * Tcl runs a braced word only where the command it is given to runs it, so a
 * braced word is read as a script only in a script position, for its `[...]`
 * only in an expression, and for nothing anywhere else.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { TCL_CHAIN_MARK } from '../src/extraction/tcl-chain';
import { tclWalkWork, TCL_PATTERN_IMPORT_CAP } from '../src/extraction/languages/tcl';

type Extracted = ReturnType<typeof extractFromSource>;

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['tcl']);
});

function extract(code: string): Extracted {
  const result = extractFromSource('main.tcl', code);
  expect(result.errors).toEqual([]);
  return result;
}

/** Each call as `caller -> name [chain]`, the caller `<file>` at file scope. */
function calls(code: string): string[] {
  const result = extract(code);
  const names = new Map(result.nodes.map((n) => [n.id, n.kind === 'file' ? '<file>' : n.qualifiedName]));
  return result.unresolvedReferences
    .filter((r) => r.referenceKind === 'calls')
    .map((r) => {
      expect(r.candidates?.[0]).toBe(TCL_CHAIN_MARK);
      return `${names.get(r.fromNodeId)} -> ${r.referenceName} [${r.candidates!.slice(1).join(' ')}]`;
    })
    .sort();
}

/** The names of the calls only. */
function called(code: string): string[] {
  return [...new Set(extract(code).unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName))].sort();
}

/** Each proc as `kind qualifiedName`. */
function procs(code: string): string[] {
  return extract(code).nodes
    .filter((n) => n.kind === 'function' || n.kind === 'method')
    .map((n) => `${n.kind} ${n.qualifiedName}`)
    .sort();
}

function imports(code: string): string[] {
  return extract(code).nodes.filter((n) => n.kind === 'import').map((n) => n.name);
}

describe('Tcl procs and their names', () => {
  it('V7/T6: `proc ::main` is the global proc `main`, also inside a namespace eval', () => {
    expect(procs('proc ::main {} { return 1 }\n')).toEqual(['function main']);
    expect(procs('namespace eval ::a {\n    proc ::main {} { return 1 }\n    proc local {} { return 2 }\n}\n'))
      .toEqual(['function main', 'method ::a::local']);
  });

  it('V9/T5: an absolute level resets the namespace: `namespace eval ::a { namespace eval ::b { proc x } }` is ::b::x', () => {
    expect(procs('namespace eval ::a {\n    namespace eval ::b {\n        proc x {} { return 1 }\n    }\n    namespace eval c { proc y {} {} }\n}\n'))
      .toEqual(['method ::a::c::y', 'method ::b::x']);
  });

  it('T11: a proc defined in a proc body is defined in the namespace in force, not in the proc', () => {
    expect(procs('proc ::a::b::outer {} {\n    proc inner {} { return 1 }\n}\n'))
      .toEqual(['method ::a::b::inner', 'method ::a::b::outer']);
    expect(procs('proc outer {} {\n    proc inner {} { return 1 }\n}\n')).toEqual(['function inner', 'function outer']);
  });

  it('Q13: a namespace eval inside a proc body is relative to the proc\'s namespace', () => {
    expect(procs('proc ::a::outer {} {\n    namespace eval inner {\n        proc y {} { return 1 }\n    }\n}\n'))
      .toEqual(['method ::a::inner::y', 'method ::a::outer']);
  });

  it('U2: a relative proc name is under the namespace eval around it', () => {
    expect(procs('namespace eval ::a {\n    proc b::f {} { g }\n}\n')).toEqual(['method ::a::b::f']);
  });

  it('Q12/W5: under `namespace eval $ns`, no proc and no call', () => {
    const code = 'namespace eval $ns {\n    helper\n    proc f {} { g }\n}\nnamespace eval [ns] { proc h {} {} }\n';
    expect(procs(code)).toEqual([]);
    expect(called(code)).toEqual(['ns']);
  });

  it('a proc whose name is computed is no symbol', () => {
    expect(procs('proc $name {} { helper }\nproc "q" {} {}\n')).toEqual([]);
  });

  it('W3 (R-B): a snit/TclOO/itcl class body defines nothing and calls nothing', () => {
    const code = [
      'snit::type T {',
      '    proc helper {} { return 1 }',
      '    method m {} { helper }',
      '    typemethod n {} { h2 }',
      '}',
      'oo::class create C {',
      '    method m {} { helper }',
      '    filter f',
      '    superclass Base',
      '}',
      'itcl::class K { method m {} { helper } }',
      '',
    ].join('\n');
    expect(procs(code)).toEqual([]);
    expect(called(code)).toEqual([]);
  });
});

describe('Tcl calls and the names they are looked up by', () => {
  it('V5/T4: a call substituted into a builtin\'s argument at file scope', () => {
    expect(calls('proc main {argv} { return 0 }\nexit [main $argv]\n')).toEqual(['<file> -> main [main]']);
  });

  it('Q6: a call substituted into `set`, `return` or a quoted word in a proc body', () => {
    expect(calls('proc run {} {\n    set v [h1]\n    return [h2 [h3]]\n    puts "x [h4] y"\n}\n'))
      .toEqual(['run -> h1 [h1]', 'run -> h2 [h2]', 'run -> h3 [h3]', 'run -> h4 [h4]']);
  });

  it('U2/W4: the namespace a call runs in is the innermost proc or namespace eval around it', () => {
    expect(calls('proc ::app::run {} { helper }\n')).toEqual(['::app::run -> helper [::app::helper]']);
    expect(calls('namespace eval ::a {\n    proc b::f {} { g }\n}\n')).toEqual(['::a::b::f -> g [::a::b::g]']);
    expect(calls('proc ::a::p {} {\n    namespace eval ::b { helper }\n}\n')).toEqual(['::a::p -> helper [::b::helper]']);
    expect(calls('namespace eval ::app {\n    proc Init {} {}\n    Init\n}\n')).toEqual(['<file> -> Init [::app::Init Init]']);
  });

  it('R-A: from a namespace, a simple name is never looked for in the global namespace', () => {
    expect(calls('namespace eval ::app {\n    proc go {} { hi }\n}\n')).toEqual(['::app::go -> hi [::app::hi]']);
    expect(calls('proc run {} { hi }\n')).toEqual(['run -> hi [hi]']);
  });

  it('an absolute name is that command; a relative qualified one is under the namespace', () => {
    expect(calls('namespace eval ::other {\n    proc go {} {\n        util::f\n        ::lib::g\n        ::h\n        :::a:::b\n    }\n}\n'))
      .toEqual(['::other::go -> :::a:::b [::a::b]', '::other::go -> ::h [h]', '::other::go -> ::lib::g [::lib::g]', '::other::go -> util::f [::other::util::f]']);
    expect(calls('proc go {} { util::f }\n')).toEqual(['go -> util::f [::util::f]']);
  });

  it('U6/U7/U13: what a namespace imports follows its own name, as what may stand in its place, wherever in the file it is written', () => {
    const code = [
      'namespace eval ::app {',
      '    proc run {} {',
      '        helper',
      '        mc hi',
      '        other',
      '    }',
      '    namespace import ::lib::* ::msgcat::mc',
      '    namespace import -force ::more::o*',
      '}',
      'namespace eval ::p {',
      '    namespace import ::lib::*',
      '    namespace path ::q',
      '    proc r {} { helper }',
      '}',
      '',
    ].join('\n');
    expect(calls(code)).toEqual([
      '::app::run -> helper [::app::helper ::lib::helper]',
      '::app::run -> mc [::app::mc ::msgcat::mc ::lib::mc]',
      '::app::run -> other [::app::other ::lib::other force ::more::other]',
      '::p::r -> helper [::p::helper ::lib::helper]',
    ]);
  });

  it('SK5-1: an import past the pattern bound may bring any name', () => {
    const pats = Array.from({ length: TCL_PATTERN_IMPORT_CAP + 1 }, (_, i) => `    namespace import ::l${i}::*`).join('\n');
    const [call] = calls(`namespace eval ::app {\n${pats}\n    proc r {} { m }\n}\n`);
    expect(call).toContain('[::app::m * ::l0::m');
    expect(call).not.toContain(`::l${TCL_PATTERN_IMPORT_CAP}::m`);
  });

  it('R6-4: an import that can\'t be read may bring any name, forced when that can\'t be told', () => {
    const chain = (imp: string): string => calls(`namespace eval ::n {\n    ${imp}\n    proc go {} { f }\n}\n`)[0]!;
    expect(chain('foreach l {::a} { namespace import -force ${l}::* }')).toBe('::n::go -> f [::n::f force *]');
    expect(chain('eval namespace import -force ::a::*')).toBe('::n::go -> f [::n::f force ::a::f]');
    expect(chain('namespace import {*}$args')).toBe('::n::go -> f [::n::f force *]');
    expect(chain('namespace import -force ::f')).toBe('::n::go -> f [::n::f force f]');
    expect(chain('namespace import -force lib::*')).toBe('::n::go -> f [::n::f force ::n::lib::f force ::lib::f]');
    expect(calls('namespace eval ::n namespace import -force ::a::*\nproc ::n::go {} { f }\n')).toEqual(['::n::go -> f [::n::f force ::a::f]']);
    // Into a namespace not known: into any.
    expect(calls('proc use {} { uplevel 1 { namespace import -force ::a::* } }\nproc ::n::go {} { f }\n')).toEqual(['::n::go -> f [::n::f force ::a::f]']);
  });

  it('R6-6: a name imported from a namespace this file imports it into may be any command', () => {
    expect(calls('namespace eval ::c { namespace import ::a::* }\nnamespace eval ::n { namespace import -force ::c::* ; proc go {} { f } }\n')).toEqual(['::n::go -> f [::n::f force *]']);
  });

  it('R6-5: in an `uplevel` script a relative proc defines nothing known, and a sort\'s comparison is no call', () => {
    const code = 'namespace eval ::n {\n    proc mk {} { uplevel 1 { proc f {} {} ; lsort -command cmp $l ; proc ::abs {} {} } }\n}\n';
    expect(procs(code)).toEqual(['function abs', 'method ::n::mk']);
    expect(calls(code)).toEqual([]);
  });

  it('SK6-6: past a `{*}` word, which words are bodies is not known', () => {
    expect(called('proc p {} {\n    switch $x {*}$arms default { puts x }\n    switch $x {*}$arms { a b } { c }\n    switch {*}$o $x a b\n    if {*}$c d e\n    switch $x a { known } {*}$arms f g\n}\n')).toEqual(['known']);
  });

    it('RF-3: a relative name in an `uplevel` script is no call (it runs in the caller\'s namespace); an absolute one, and `uplevel #0`, are', () => {
    expect(calls('proc p {} {\n    uplevel 1 { rel ; ::a::f }\n    uplevel { rel2 }\n    uplevel #0 { g }\n    uplevel 1 { namespace eval ::b { h } ; namespace eval c { i } }\n}\n')).toEqual([
      'p -> ::a::f [::a::f]',
      'p -> g [g]',
      'p -> h [::b::h]',
    ]);
  });

  it('RF-4: a script given as a bare word, or as words, is a call of its command', () => {
    expect(called([
      'proc run {} {',
      '    time { in_time } 10',
      '    eval ev_words $args',
      '    uplevel #0 up_words 1',
      '    uplevel 1 ::up::abs 1',
      '    namespace eval ::n ns_words 1',
      '    if {$x} if_bare else else_bare',
      '    while {$x} while_bare',
      '    for start_bare {$x} next_bare body_bare',
      '    foreach a $l each_bare',
      '    catch catch_bare',
      '    try try_bare finally fin_bare',
      '    switch $x a arm_bare b $computed',
      '    switch $x { a braced_arm }',
      '}',
      'proc short {} body_only',
      '',
    ].join('\n'))).toEqual([
      '::up::abs', 'arm_bare', 'body_bare', 'body_only', 'braced_arm', 'catch_bare', 'each_bare', 'else_bare', 'ev_words', 'fin_bare',
      'if_bare', 'in_time', 'next_bare', 'ns_words', 'start_bare', 'try_bare', 'up_words', 'while_bare',
    ].sort());
  });

  it('D6: a proc named with letters outside ASCII, or with `#` in its name, is called', () => {
    expect(called('proc run {} { größe ; a#b ; #c }\n')).toEqual(['a#b', 'größe']);
  });

  it('SK6-7: any `namespace export` or `import` pattern Tcl takes leaves the file read', () => {
    expect(procs('namespace eval ::a {\n    namespace export {[z-a]*} {[a-Z]*}\n    namespace import {::b::[z-a]*} {::b::\\*}\n    proc zed {} {}\n}\n')).toEqual(['method ::a::zed']);
  });

    it('W2: an import into the global namespace adds to a global call\'s names, after its own', () => {
    expect(calls('namespace import ::tcltest::*\nproc run {} { helper }\n'))
      .toEqual(['run -> helper [helper ::tcltest::helper]']);
  });

  it('a command word built at run time mints no call', () => {
    expect(called('set handler ::utils::log\n$handler go\n${ns}::f x\n[namespace current]::g\na$b x\n0 1\n.b configure -text x\n{*}[f] x\n'))
      .toEqual(['f']);
  });

  it('a name with an apostrophe is a plain name (tk9 ttk.tcl `deprecated\'warning`)', () => {
    expect(calls('namespace eval ttk {\n  proc do\'it {} { deprecated\'warning a b }\n  proc deprecated\'warning {a b} {}\n}\n'))
      .toEqual(['::ttk::do\'it -> deprecated\'warning [::ttk::deprecated\'warning]']);
  });
});

describe('Tcl builtins', () => {
  it('global builtins are claimed, written bare or absolute', () => {
    expect(called('puts hi\n::set x 1\nreturn [list a b]\nproc f {} { close $c; ::puts x }\n')).toEqual([]);
  });

  it('T7/V4: TclOO and snit words are no builtins: a user proc of that name is called', () => {
    expect(calls('proc filter {l} { return $l }\nproc run {} {\n    filter {1 2}\n    method x\n    forward y\n}\n'))
      .toEqual(['run -> filter [filter]', 'run -> forward [forward]', 'run -> method [method]']);
  });

  it('Q10/U11: a builtin name is a call where the file defines a proc of that name in the namespace, and claimed where it does not', () => {
    const code = [
      'namespace eval ::io {',
      '    proc open {path} { return $path }',
      '    proc run {} {',
      '        open x',
      '        close y',
      '    }',
      '}',
      'proc update {} { return 1 }',
      'update',
      '',
    ].join('\n');
    expect(calls(code)).toEqual(['::io::run -> open [::io::open]', '<file> -> update [update]']);
  });
});

describe('Tcl braced words', () => {
  it('Q3/U4: a braced word given as data runs nothing', () => {
    const code = [
      'proc run {} {',
      '    puts {helper now}',
      '    puts {[helper]}',
      '    set x {[helper]}',
      '    regexp {[helper]} $s',
      '    dict for {helper v} $d { use $v }',
      '    lappend l {helper}',
      '}',
      'proc f {a {b {helper x}}} { return 1 }',
      '',
    ].join('\n');
    expect(called(code)).toEqual([]);
  });

  it('U3: a switch\'s patterns are no calls; each body is a script, and `-` falls through', () => {
    const braced = 'proc run {x} {\n    switch -exact -matchvar m -- $x {\n        start {a1}\n        -a -\n        b {a2}\n        default {a3}\n    }\n}\n';
    expect(called(braced)).toEqual(['a1', 'a2', 'a3']);
    expect(called('proc run {x} {\n    switch $x a {b1} [pat] {b2} default {b3}\n}\n')).toEqual(['b1', 'b2', 'b3', 'pat']);
  });

  it('U3: `for` runs its start, next and body as scripts and reads its test as an expression', () => {
    expect(called('proc run {} {\n    for {init} {$i < [limit]} {step} {body}\n}\n')).toEqual(['body', 'init', 'limit', 'step']);
  });

  it('an expression reads only its `[...]`', () => {
    expect(called('proc run {} {\n    expr {[f] ? [g] : {[h]}}\n    if {[c1]} {d1} elseif {[c2]} {d2} else {d3}\n    while {[more]} {step}\n}\n'))
      .toEqual(['c1', 'c2', 'd1', 'd2', 'd3', 'f', 'g', 'more', 'step']);
    expect(called('proc run {} {\n    subst {x [h1] {[h2]}}\n}\n')).toEqual(['h1', 'h2']);
  });

  it('each script position runs its braced word', () => {
    const code = [
      'proc run {} {',
      '    foreach x $l { in_foreach $x }',
      '    lmap x $l { in_lmap $x }',
      '    catch { in_catch } err',
      '    try { in_try } on error {e o} { in_handler } finally { in_finally }',
      '    eval { in_eval }',
      '}',
      '',
    ].join('\n');
    expect(called(code)).toEqual(['in_catch', 'in_eval', 'in_finally', 'in_foreach', 'in_handler', 'in_lmap', 'in_try']);
  });

  it('W7: a tcltest body is a script, unless the file defines its own `test`', () => {
    const code = [
      'test t-1 {desc} -setup { in_setup } -body { in_body } -cleanup { in_cleanup } -result {not_a_call}',
      'test t-2 {desc} { positional } {result_word}',
      '',
    ].join('\n');
    expect(called(code)).toEqual(['in_body', 'in_cleanup', 'in_setup', 'positional', 'test']);
    expect(called(`proc test {a b c d} { return 1 }\n${code}`)).toEqual(['test']);
  });

  it('W8: callbacks and command prefixes run in the global namespace; a sort\'s comparison, `tailcall` and `coroutine` where they are called', () => {
    const code = [
      'namespace eval ::ui {',
      '    proc build {} {',
      '        after 100 { tick }',
      '        after idle refresh',
      '        after 10 [list later $x]',
      '        bind . <Key> { on_key %K }',
      '        button .b -command { pressed }',
      '        .c configure -command "redraw $x"',
      '        .d configure -command [list chosen $x]',
      '        fileevent $s readable [list on_read $s]',
      '        chan event $s writable on_write',
      '        lsort -command compare $l',
      '        tailcall next_step 1',
      '        coroutine c generator 2',
      '        namespace ensemble create -command ens',
      '    }',
      '}',
      '',
    ].join('\n');
    expect(calls(code)).toEqual([
      '::ui::build -> button [::ui::button]',
      '::ui::build -> chosen [chosen]',
      '::ui::build -> compare [::ui::compare]',
      '::ui::build -> generator [::ui::generator]',
      '::ui::build -> later [later]',
      '::ui::build -> next_step [::ui::next_step]',
      '::ui::build -> on_key [on_key]',
      '::ui::build -> on_read [on_read]',
      '::ui::build -> on_write [on_write]',
      '::ui::build -> pressed [pressed]',
      '::ui::build -> redraw [redraw]',
      '::ui::build -> refresh [refresh]',
      '::ui::build -> tick [tick]',
    ]);
    expect(called('uplevel #0 { at_global }\nproc p {} { uplevel #0 { at_global } }\n')).toEqual(['at_global']);
    expect(calls('namespace eval ::n { proc p {} { uplevel #0 { g } } }\n')).toEqual(['::n::p -> g [g]']);
  });

  it('R-B: `interp eval`, `apply`, `trace`, `namespace code` and `inscope` bodies run nowhere followed', () => {
    const code = [
      'proc run {} {',
      '    interp eval $i { in_interp }',
      '    apply {{x} { in_apply }} 1',
      '    trace add variable v write { in_trace }',
      '    namespace code { in_code }',
      '    namespace inscope ::x { in_inscope }',
      '    dict with d { in_dict }',
      '}',
      '',
    ].join('\n');
    expect(called(code)).toEqual([]);
  });
});

describe('What the grammar could not read: the words of the command it broke', () => {
  it('V2-1: a switch whose arm list the grammar closed early (safe.tcl interpConfigure) keeps every arm', () => {
    // A multi-line `if {…} then {` makes the grammar close the default arm's
    // braces and then the arm list's early; the words after that are still
    // in the list, and the rest of each broken command.
    const code = [
      'proc ::safe::interpConfigure {args} {',
      '    switch [llength $args] {',
      '\t1 {',
      '\t    set Args [::tcl::OptKeyParse ::safe::interpIC $args]',
      '\t    CheckInterp $slave',
      '\t    return [join [list [list -accessPath $state(access_path)]]]',
      '\t}',
      '\tdefault {',
      '\t    if {![::tcl::OptProcArgGiven -accessPath]} {',
      '\t\tset accessPath $state(access_path)',
      '\t    }',
      '\t    if {',
      '\t\t![::tcl::OptProcArgGiven -statics]',
      '\t\t&& ![::tcl::OptProcArgGiven -noStatics]',
      '\t    } then {',
      '\t\tset statics    $state(staticsok)',
      '\t    } else {',
      '\t\tset statics    [InterpStatics]',
      '\t    }',
      '\t    if {',
      '\t\t[::tcl::OptProcArgGiven -nested]',
      '\t    } then {',
      '\t\tset nested     [InterpNested]',
      '\t    } else {',
      '\t\tset nested     $state(nestedok)',
      '\t    }',
      '\t    InterpSetConfig $slave $accessPath',
      '\t}',
      '    }',
      '}',
      '',
    ].join('\n');
    expect(called(code)).toEqual([
      '::tcl::OptKeyParse', '::tcl::OptProcArgGiven', 'CheckInterp', 'InterpNested', 'InterpSetConfig', 'InterpStatics',
    ]);
  });

  it('V2-2: switch patterns named like Tcl commands (`get`, `set`, `if`, `catch`) are patterns, and their arms are read', () => {
    const code = 'proc r {x} {\n switch $x {\n get {h}\n set {h2}\n del {h3}\n if {h4}\n catch {h5}\n default {h6}\n }\n }\n';
    expect(called(code)).toEqual(['h', 'h2', 'h3', 'h4', 'h5', 'h6']);
  });

  it('V2-1: an arm pattern written as an array element keeps the pairs in place', () => {
    expect(called('proc r {x} {\n switch $x $a(k) {h} $state(y) {h2} other {h3}\n}\n')).toEqual(['h', 'h2', 'h3']);
  });

  it('V2-3: a multi-line `try … trap` (clock.tcl:728) runs its body and its handler', () => {
    const code = [
      'proc ::tcl::clock::ParseClockFormatFormat {format locale} {',
      '    try {',
      '\treturn [ParseClockFormatFormat2 $format $locale $procName]',
      '    } trap CLOCK {result opts} {',
      '\tdict unset opts -errorinfo',
      '\tReport $result',
      '    }',
      '}',
      '',
    ].join('\n');
    expect(calls(code)).toEqual([
      '::tcl::clock::ParseClockFormatFormat -> ParseClockFormatFormat2 [::tcl::clock::ParseClockFormatFormat2]',
      '::tcl::clock::ParseClockFormatFormat -> Report [::tcl::clock::Report]',
    ]);
  });

  it('V2-3: `try … on error msg … on return {a b} …` runs every handler, and its variable lists are no calls', () => {
    const code = 'proc r {} {\n try {\n return [h]\n } on error msg {\n h2\n } on return {a b} {\n h3\n } on ok {} {\n h4\n }\n }\n';
    expect(called(code)).toEqual(['h', 'h2', 'h3', 'h4']);
  });

  it('V2-3: an `if` whose then-body the grammar could not place still runs it', () => {
    expect(called('proc r {} {\n if {1} {h} {h2}\n if {[c]} then {h3}\n }\n')).toEqual(['c', 'h', 'h2', 'h3']);
  });

  it('V2-3: a namespace eval the grammar wrapped whole (a file cut short mid-edit) still defines its procs there', () => {
    const code = 'namespace eval ::x {\n    proc f {} { g }\n    proc k {} {\n        f\n';
    expect(procs(code)).toEqual(['method ::x::f', 'method ::x::k']);
    expect(calls(code)).toEqual(['::x::f -> g [::x::g]', '::x::k -> f [::x::f]']);
  });

  it('V2-3: the words a broken command leaves are never read as a command, nor its data as a script', () => {
    // `catch {…} retval opts` parses as `catch {…} retval` and an ERROR `opts`;
    // `[list -a $state(x)]` leaves an ERROR `)`.
    const code = [
      'proc r {} {',
      '    if {[catch {SetupTimeZone $tz} retval opts]} { fail }',
      '    return [list -a $state(x)]',
      '}',
      'proc s {} {',
      '    if {',
      '        $a',
      '    } then {',
      '        configure {helper now}',
      '    }',
      '}',
      '',
    ].join('\n');
    expect(called(code)).toEqual(['SetupTimeZone', 'configure', 'fail']);
  });
});

describe('Tcl imports', () => {
  it('V6/T9: `package require -exact` and `source -encoding` name the package and the file, not the option', () => {
    expect(imports('package require -exact Tcl 8.6\npackage require Tk\n')).toEqual(['Tcl', 'Tk']);
    expect(imports('source -encoding utf-8 lib/util.tcl\nsource compat.tcl\n')).toEqual(['lib/util.tcl', 'compat.tcl']);
  });

  it('SK5-2: an array\'s elements set at file scope are one variable, named as the array', () => {
    const variables = (code: string): string[] => extract(code).nodes.filter((n) => n.kind === 'variable').map((n) => n.name);
    expect(variables('set colors(-frame) red\nset colors($k) blue\nset plain 1\nnamespace eval ::a { set colors(x) 1 }\n')).toEqual(['colors', 'plain', 'colors']);
  });

  it('T10/Q7: a computed `source` path is no import, and the call in it is a call', () => {
    const code = 'source [file join $dir lib.tcl]\nsource [path_of lib]\nsource $f\n';
    expect(imports(code)).toEqual([]);
    expect(called(code)).toEqual(['path_of']);
  });
});

describe('Tcl extraction work', () => {
  it('T3: reading a file of namespaced procs takes work in proportion to its size', () => {
    const file = (n: number): string => {
      const parts: string[] = [];
      for (let i = 0; i < n; i++) {
        parts.push(`namespace eval ::ns${i % 7} {\n    proc thing${i} {name} {\n        set value [helper $name]\n        return [thing${i + 1} $value]\n    }\n}\n`);
      }
      return parts.join('');
    };
    const work = (n: number): number => {
      tclWalkWork.visits = 0;
      const result = extractFromSource('big.tcl', file(n));
      expect(result.nodes.filter((x) => x.kind === 'method')).toHaveLength(n);
      return tclWalkWork.visits;
    };
    const small = work(500);
    const large = work(2000);
    expect(large / small).toBeGreaterThan(3.9);
    expect(large / small).toBeLessThan(4.1);
  });

  it('V2-1/V2-3: reading what the grammar broke takes work in proportion to the file', () => {
    // The interpConfigure switch, a keyword-named arm and a multi-line `try`,
    // repeated: each leaves the grammar's braces out of step with the source's.
    const broken = (i: number): string => [
      `proc ::safe::c${i} {args} {`,
      '    switch [llength $args] {',
      '\t1 { CheckInterp $slave }',
      '\tdefault {',
      '\t    if {',
      '\t\t[::tcl::OptProcArgGiven -nested]',
      '\t    } then {',
      `\t\tset nested [InterpNested${i}]`,
      '\t    } else {',
      '\t\tset nested $state(nestedok)',
      '\t    }',
      '\t}',
      '    }',
      '}',
      `proc k${i} {x} {\n switch $x {\n get {h}\n if {h4}\n default {h6}\n }\n}`,
      `proc t${i} {} {\n    try {\n\treturn [f${i}]\n    } trap CLOCK {result opts} {\n\tReport $result\n    }\n}`,
      '',
    ].join('\n');
    const work = (n: number): number => {
      tclWalkWork.visits = 0;
      const result = extractFromSource('big.tcl', Array.from({ length: n }, (_, i) => broken(i)).join(''));
      expect(result.nodes.filter((x) => x.kind === 'method' || x.kind === 'function')).toHaveLength(3 * n);
      expect(result.unresolvedReferences.filter((r) => r.referenceName === `InterpNested${n - 1}`)).toHaveLength(1);
      return tclWalkWork.visits;
    };
    const small = work(100);
    const large = work(400);
    expect(large / small).toBeGreaterThan(3.8);
    expect(large / small).toBeLessThan(4.2);
  });

  it('V2-8: a namespace\'s imports are looked at once per file, not once per call', () => {
    const file = (n: number): string => {
      const parts = ['namespace eval ::app {', '    namespace import ::util::*'];
      for (let i = 0; i < n; i++) parts.push(`    namespace import ::lib${i % 5}::c${i}`);
      parts.push('    proc r {} {');
      for (let i = 0; i < n; i++) parts.push(`        c${i}`, '        zz');
      parts.push('    }', '}', '');
      return parts.join('\n');
    };
    const work = (n: number): number => {
      tclWalkWork.importChecks = 0;
      const result = extractFromSource('imports.tcl', file(n));
      const last = result.unresolvedReferences.find((r) => r.referenceName === `c${n - 1}`);
      expect(last?.candidates?.slice(1)).toEqual([`::app::c${n - 1}`, `::lib${(n - 1) % 5}::c${n - 1}`, `::util::c${n - 1}`]);
      return tclWalkWork.importChecks;
    };
    const small = work(250);
    const large = work(1000);
    expect(small).toBeGreaterThan(0);
    expect(large / small).toBeLessThan(4.5);
  });
  it('V3-2: P pattern imports and N names called take work in proportion to the file, and each call records a bounded list', () => {
    // Every pattern was matched against every name, and every match stored on
    // each call: P*N work, P+1 names per call.
    const file = (n: number): string => {
      const parts = ['namespace eval ::app {'];
      for (let i = 0; i < n; i++) parts.push(`    namespace import ::lib${i}::*`);
      parts.push('    proc r {} {');
      for (let i = 0; i < n; i++) parts.push(`        c${i}`);
      parts.push('    }', '}', '');
      return parts.join('\n');
    };
    const work = (n: number): { checks: number; longest: number } => {
      tclWalkWork.importChecks = 0;
      const result = extractFromSource('patterns.tcl', file(n));
      const chains = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls');
      expect(chains).toHaveLength(n);
      // The first patterns are followed, in file order.
      expect(chains.find((r) => r.referenceName === 'c0')?.candidates).toEqual(expect.arrayContaining(['::app::c0', '::lib0::c0', '*']));
      return { checks: tclWalkWork.importChecks, longest: Math.max(...chains.map((r) => r.candidates!.length)) };
    };
    const small = work(250);
    const large = work(1000);
    expect(large.checks / small.checks).toBeLessThan(4.5);
    expect(large.longest).toBe(small.longest);
    expect(large.longest).toBeLessThanOrEqual(3 + TCL_PATTERN_IMPORT_CAP);
  });
});
