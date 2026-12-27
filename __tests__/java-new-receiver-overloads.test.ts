/**
 * `new Builder().append(a, b)` picks among Builder's overloads by its arguments,
 * as `builder.append(a, b)` does. It is linked in a later pass that took the
 * first `append` declared: commons-lang's `new CompareToBuilder().append(a, b)`
 * always reached `append(boolean, boolean)`. Every expected overload below is
 * the one the JVM ran.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

/** A call (or several, one inside another) on one line, and the overloads they run, in the line's order. */
const CALLS: Array<[string, string]> = [
  ['new Build().add(a, b)', 'int,int'],
  ['new Build().add(s, s)', 'String,String'],
  ['new Build().add(o, o)', 'Object,Object'],
  ['new Build().add(true, false)', 'boolean,boolean'],
  ['new Build().add(is, is)', 'int[],int[]'],
  ['new Build().add(is, ls)', 'Object,Object'],
  ['new Build().add(s)', 'String'],
  ['new Build().add(a)', 'int'],
  ['new More().add(\'x\', \'y\')', 'char,char'],
  // An `ArrayList` isn't known to be a `Collection` here, so nothing says to leave the overload found.
  ['new Take().take(list)', 'Collection<String>'],
  ['new Take().take(new ArrayList<String>())', 'Collection<String>'],
  // But another that takes its very type is the one, whatever is declared first.
  ['new Take().put(s)', 'String'],
  ['new Take().put(is)', 'int[]'],
  // A sealed type's supertypes come before what it permits.
  ['new Take().node(leaf)', 'Node'],
  // The inner call's arguments are its own.
  ['new Build().add(new Build().add(a, b))', 'String | int,int'],
];

const FILES: Record<string, string> = {
  'src/a/Build.java': `package a;

public class Build {
    public String add(boolean x, boolean y) { return null; }
    public String add(int x, int y) { return null; }
    public String add(String x, String y) { return null; }
    public String add(Object x, Object y) { return null; }
    public String add(int[] x, int[] y) { return null; }
    public String add(String x) { return null; }
    public String add(int x) { return null; }
}
`,
  'src/a/Take.java': 'package a;\n\nimport java.util.Collection;\n\npublic class Take {\n    public String take(Collection<String> x) { return null; }\n    public String take(Object x) { return null; }\n    public String put(java.io.File x) { return null; }\n    public String put(String x) { return null; }\n    public String put(int[] x) { return null; }\n    public String node(Node x) { return null; }\n    public String node(Object x) { return null; }\n}\n',
  'src/a/Node.java': 'package a;\n\npublic interface Node {\n}\n',
  'src/a/Leaf.java': 'package a;\n\npublic sealed interface Leaf extends Node permits Leaf.One {\n    final class One implements Leaf {\n    }\n}\n',
  'src/a/More.java': 'package a;\n\npublic class More extends Build {\n    public String add(char x, char y) { return null; }\n}\n',
  'src/a/Use.java': `package a;

import java.util.ArrayList;

public class Use {
    void run(int a, int b, String s, Object o, int[] is, long[] ls, ArrayList<String> list, Leaf leaf) {
${CALLS.map(([call]) => `        ${call};`).join('\n')}
        new Build()
                .add(o, o);
    }
}
`,
};

describe('a Java call on what `new` builds', () => {
  let dir: string;
  let cg: CodeGraph;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-java-new-'));
    for (const [rel, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    cg = await CodeGraph.init(dir, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const linkedAt = (line: number): string => {
    const run = cg.getNodesByKind('method').find((n) => n.name === 'run')!;
    return cg.getOutgoingEdges(run.id).filter((e) => e.kind === 'calls' && e.line === line)
      .sort((x, y) => (x.column ?? 0) - (y.column ?? 0)).map((e) => cg.getNode(e.target)!)
      .map((n) => (n.signature ?? '').replace(/^[^(]*\(|\)[^)]*$/g, '').split(',').map((p) => p.trim().split(' ')[0]).join(',')).join(' | ');
  };
  const lines = FILES['src/a/Use.java']!.split('\n');

  it('reaches the overload its arguments fit', () => {
    expect(CALLS.map(([call]) => `${call} -> ${linkedAt(lines.indexOf(`        ${call};`) + 1)}`)).toEqual(CALLS.map((c) => c.join(' -> ')));
  });

  it('reads the arguments of a call written on the next line', () => {
    const at = lines.indexOf('        new Build()') + 1;
    expect([linkedAt(at), linkedAt(at + 1)].filter(Boolean)).toEqual(['Object,Object']);
  });
});
