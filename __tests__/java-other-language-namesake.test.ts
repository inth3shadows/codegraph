/**
 * A Java call on a type whose declaration is known takes that type's own
 * method. It used to take the first method of the qualified name in the index,
 * whatever its language: a repository with a C++ `Graph` in a file sorted
 * before the Java one's lost the Java call's edge, and one with two programs
 * that each declare a `Graph` sent both to the first.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const java = (main: string): string => `class Graph {
    public void addEdge(int u, int v) {}
}
class ${main} {
    public static void ${main.toLowerCase()}() {
        Graph graph = new Graph();
        graph.addEdge(1, 3);
    }
}
`;
const FILES: Record<string, string> = {
  'a/graph.cpp': 'class Graph {\npublic:\n  void addEdge(int src, int dest);\n};\nvoid Graph::addEdge(int src, int dest) {\n}\nvoid native() {\n  Graph graph;\n  graph.addEdge(0, 1);\n}\n',
  'b/First.java': java('First'),
  'c/Second.java': java('Second'),
};

describe('a Java call beside a same-named class of another language or program', () => {
  let dir: string;
  let cg: CodeGraph;
  const targets = (caller: string): string[] => {
    const from = cg.searchNodes(caller, { limit: 20 }).map((r) => r.node).find((n) => n.name === caller && n.kind !== 'file')!;
    return cg.getCallees(from.id).filter((c) => c.node.name === 'addEdge').map((c) => c.node.filePath);
  };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-java-namesake-'));
    for (const [file, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    cg = await CodeGraph.init(dir);
    await cg.indexAll();
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reaches the Java method when a C++ class of the name comes first', () => {
    expect(targets('first')).toEqual(['b/First.java']);
  });
  it('reaches the class of its own file when another program declares one too', () => {
    expect(targets('second')).toEqual(['c/Second.java']);
  });
  it('leaves the C++ call on the C++ method', () => {
    expect(targets('native')).toEqual(['a/graph.cpp']);
  });
});
