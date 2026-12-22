/**
 * A Tcl file in a project changes nothing about what another language's code
 * links to, and a Tcl call never lands on another language's symbol (#3568).
 *
 * A Tcl command name is a proc, a builtin or a program as often as a Python
 * or JavaScript function's namesake, so the two never meet by name. And a Tcl
 * symbol is not even a candidate for another language's reference: were it
 * one, a lone Python `build` would stop being the only `build` the Python call
 * could mean, and the call would lose the edge it had before the Tcl file came.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

type Files = Record<string, string>;

const roots: string[] = [];
const graphs: CodeGraph[] = [];

afterEach(() => {
  for (const graph of graphs.splice(0)) graph.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function index(files: Files): Promise<CodeGraph> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-tcl-isolation-'));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return graph;
}

/** Every edge whose two ends are not Tcl, by their ends' natural keys. */
function nonTclEdges(graph: CodeGraph): string[] {
  const nodes = graph.getFiles().flatMap((file) => graph.getNodesInFile(file.path)).filter((n) => n.language !== 'tcl');
  const keys = new Map(nodes.map((n) => [n.id, `${n.kind} ${n.filePath}:${n.qualifiedName}`] as const));
  return graph.getOutgoingEdgesFrom([...keys.keys()])
    .map((e) => `${e.kind} ${keys.get(e.source)} -> ${keys.get(e.target) ?? `TCL ${graph.getNode(e.target)?.qualifiedName}`}`)
    .sort();
}

function calleesOf(graph: CodeGraph, file: string, name: string): string[] {
  const from = graph.getNodesInFile(file).find((n) => n.name === name && (n.kind === 'function' || n.kind === 'method'));
  expect(from, `${name} in ${file}`).toBeDefined();
  return graph.getCallees(from!.id).map((c) => `${c.node.filePath}:${c.node.qualifiedName}`).sort();
}

/** Procs and variables named like the other languages' symbols. */
const TCL_NAMESAKES: Files = {
  'tools.tcl': [
    'set config 1',
    'proc build {} { return 1 }',
    'proc helper {} { return 2 }',
    'proc render {x} { return $x }',
    'proc save {} { return 3 }',
    'namespace eval ::app { proc build {} { return 4 } }',
    '',
  ].join('\n'),
};

describe('Tcl isolation', () => {
  it('a Python, JavaScript or Ruby call never links a Tcl proc or variable', async () => {
    const graph = await index({
      ...TCL_NAMESAKES,
      'app.py': 'def run():\n    build()\n    config()\n',
      'app.js': 'function run() {\n  build();\n  helper();\n}\n',
      'app.rb': 'def run\n  helper\n  save\nend\n',
    });
    expect(calleesOf(graph, 'app.py', 'run')).toEqual([]);
    expect(calleesOf(graph, 'app.js', 'run')).toEqual([]);
    expect(calleesOf(graph, 'app.rb', 'run')).toEqual([]);
  });

  it('a Tcl call never links a Python, JavaScript or Ruby function', async () => {
    const graph = await index({
      'lib.py': 'def compute():\n    return 1\n',
      'lib.js': 'function format_it() { return 1; }\n',
      'lib.rb': 'def tally\n  1\nend\n',
      'main.tcl': 'proc run {} {\n    compute\n    format_it\n    tally\n}\n',
    });
    expect(calleesOf(graph, 'main.tcl', 'run')).toEqual([]);
  });

  it('V2-6: a Bash script that runs a Tcl script still links its file', async () => {
    const graph = await index({
      'run.sh': '#!/bin/bash\nbuild() {\n  ./scripts/gen.tcl --all\n  source ./lib/env.sh\n}\n',
      'scripts/gen.tcl': '#!/usr/bin/env tclsh\nproc main {} { return 1 }\nmain\n',
      'lib/env.sh': 'X=1\n',
    });
    const build = graph.getNodesInFile('run.sh').find((n) => n.name === 'build')!;
    const imports = graph.getOutgoingEdges(build.id)
      .filter((e) => e.kind === 'imports')
      .map((e) => `${graph.getNode(e.target)?.kind} ${graph.getNode(e.target)?.filePath}`)
      .sort();
    expect(imports).toEqual(['file lib/env.sh', 'file scripts/gen.tcl']);
  });

  it('V3-1: a Tcl file is no copybook, module or include of any other language; only Bash runs one', async () => {
    // A COBOL `COPY UTILS.` read a same-directory utils.tcl as its copybook
    // (ahead of the utils.py a project without Tcl links), and an import edge
    // into a Tcl file opened to every language. A Tcl file is a program Bash
    // runs or sources, and nothing any other language includes.
    const others: Files = {
      'cob/prog.cbl': [
        '       IDENTIFICATION DIVISION.',
        '       PROGRAM-ID. PROG.',
        '       DATA DIVISION.',
        '       WORKING-STORAGE SECTION.',
        '       COPY UTILS.',
        '       COPY GEN.',
        '       COPY RECS.',
        '       PROCEDURE DIVISION.',
        '           STOP RUN.',
        '',
      ].join('\n'),
      'lib/utils.py': 'def util():\n    return 1\n',
      'cpy/recs.cpy': '       01 REC PIC X.\n',
      'py/app.py': 'import gen\nfrom gen import main\nimport mylib\n',
      'web/app.js': 'import g from "./gen.tcl";\nconst m = require("./mylib.tcl");\n',
      'c/app.c': '#include "gen.tcl"\nint main(void) { return 0; }\n',
      'php/app.php': '<?php\nrequire "gen.tcl";\ninclude_once "./mylib.tcl";\n',
      'go/app.go': 'package main\nimport _ "./gen.tcl"\nfunc main() {}\n',
      'lua/app.lua': 'local g = require("gen")\nlocal m = dofile("mylib.tcl")\n',
      'run.sh': '#!/bin/bash\n./cob/gen.tcl\n',
    };
    const tcl: Files = {
      'cob/utils.tcl': 'proc util {} { return 1 }\n',
      'cob/gen.tcl': 'proc main {} { return 1 }\n',
      'py/gen.tcl': 'proc main {} { return 1 }\n',
      'py/mylib.tcl': 'proc lib {} { return 1 }\n',
      'web/gen.tcl': 'proc main {} { return 1 }\n',
      'web/mylib.tcl': 'proc lib {} { return 1 }\n',
      'c/gen.tcl': 'proc main {} { return 1 }\n',
      'php/gen.tcl': 'proc main {} { return 1 }\n',
      'php/mylib.tcl': 'proc lib {} { return 1 }\n',
      'go/gen.tcl': 'proc main {} { return 1 }\n',
      'lua/gen.tcl': 'proc main {} { return 1 }\n',
      'lua/mylib.tcl': 'proc lib {} { return 1 }\n',
    };
    const graph = await index({ ...others, ...tcl });
    const all = nonTclEdges(graph);
    // The one edge into a Tcl file another language makes: Bash running it.
    expect(all.filter((e) => e.includes(' -> TCL '))).toEqual(['imports file run.sh:run.sh -> TCL cob/gen.tcl']);
    const without = nonTclEdges(await index({ ...others, 'cob/gen.tcl': tcl['cob/gen.tcl']! }));
    expect(all).toEqual(without);
    // Not vacuous: COBOL's copybooks still resolve.
    expect(all.some((e) => e.startsWith('imports module cob/prog.cbl') && e.endsWith('cpy/recs.cpy:cpy/recs.cpy'))).toBe(true);
  });

  it('a Tcl namesake leaves every non-Tcl edge as it was without the Tcl file', async () => {
    const others: Files = {
      'pkg/a.py': 'def run():\n    build()\n    helper()\n',
      'lib/b.py': 'def build():\n    return 1\n\ndef helper():\n    return 2\n',
      'lib/c.py': 'class Builder:\n    def save(self):\n        return 1\n',
      'pkg/c.py': 'def keep():\n    save()\n',
      'web/a.js': 'function go() {\n  render(1);\n  save();\n}\n',
      'lib/b.js': 'function render(x) { return x; }\nfunction save() { return 1; }\n',
      'rb/a.rb': 'class Runner\n  def go\n    helper\n    build\n  end\nend\n',
      'lib/b.rb': 'def helper\n  1\nend\n\ndef build\n  2\nend\n',
    };
    const beside = (dir: string): Files => ({ [`${dir}/tools.tcl`]: TCL_NAMESAKES['tools.tcl']! });
    const without = nonTclEdges(await index(others));
    // The Tcl file beside each caller, where a guess by nearness looks first.
    const withTcl = nonTclEdges(await index({ ...others, ...TCL_NAMESAKES, ...beside('pkg'), ...beside('web'), ...beside('rb'), ...beside('far') }));
    expect(withTcl).toEqual(without);
    // Not vacuous: the non-Tcl calls do link.
    expect(without.filter((e) => e.startsWith('calls ')).length).toBeGreaterThanOrEqual(4);
  });
});
