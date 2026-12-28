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
  // the same class in Kotlin, in a file sorted first, without the Java one's getter
  'k/app/com/app/User.kt': 'package com.app\nclass User(var name: String) {\n    fun save(a: Int) {}\n}\n',
  'k/legacy/com/app/User.java': 'package com.app;\npublic class User {\n    public String getName() { return null; }\n}\n',
  'k/legacy/com/app/Pet.java': 'package com.app;\npublic class Pet {\n    public String getName() { return null; }\n}\n',
  'k/legacy/com/app/Page.java': 'package com.app;\nclass Page {\n    void twin() {\n        User other = new User();\n        other.getName();\n    }\n}\n',
  // a repackaged copy that delegates to the class it copies
  's/com/foo/Widget.java': 'package com.foo;\npublic class Widget {\n    public void draw(int a) {}\n}\n',
  's/compat/com/foo/Widget.java': 'package compat.com.foo;\npublic class Widget {\n    private com.foo.Widget delegate;\n    public void shim(int a) { delegate.draw(a); }\n    public void draw(int a) {}\n}\n',
  // two modules' copies of a packaged class; only the second declares the method it inherits
  'n1/r/Base.java': 'package r;\npublic class Base {\n    public void link(int a) {}\n}\n',
  'n1/r/Port.java': 'package r;\npublic class Port extends Base {\n}\n',
  'n2/r/Port.java': 'package r;\npublic class Port extends Base {\n    public void link(int a) {}\n}\n',
  'n2/t/Use.java': 'package t;\nimport r.Port;\nclass Use {\n    void copied(Port port) {\n        port.link(1);\n    }\n}\n',
  'x/One.java': 'class Tree {\n    static class Leaf {\n        void visit(int a) {}\n    }\n}\n',
  'y/Two.java': 'class Tree {\n    static class Leaf {\n        void visit(int a) {}\n    }\n}\nclass Two {\n    static void nested() {\n        Tree.Leaf leaf = new Tree.Leaf();\n        leaf.visit(1);\n    }\n}\n',
  'm1/p/Net.java': 'package p;\npublic class Net {\n}\n',
  'm2/p/Net.java': 'package p;\npublic class Net {\n    public void addEdge(int u, int v) {}\n}\n',
  'm2/p/Fifth.java': 'package p;\nclass Fifth {\n    void fifth(Net net) {\n        net.addEdge(1, 3);\n    }\n}\n',
};

describe('a Java call beside a same-named class of another language or program', () => {
  let dir: string;
  let cg: CodeGraph;
  const targets = (caller: string, method = 'addEdge'): string[] => {
    const from = cg.searchNodes(caller, { limit: 20 }).map((r) => r.node).find((n) => n.name === caller && n.kind !== 'file')!;
    return cg.getCallees(from.id).filter((c) => c.node.name === method).map((c) => c.node.filePath);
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
  it('still reaches the method only the other copy of the same packaged class has', () => {
    expect(targets('fifth')).toEqual(['m2/p/Net.java']);
  });
  it('reaches the Java class when a Kotlin one has its full name', () => {
    expect(targets('twin', 'getName')).toEqual(['k/legacy/com/app/User.java']);
  });
  it('does not take a repackaged class for the one its path ends like', () => {
    expect(targets('shim', 'draw')).toEqual(['s/com/foo/Widget.java']);
  });
  it('keeps the method a copy of a packaged class declares, before an inherited one', () => {
    expect(targets('copied', 'link')).toEqual(['n2/r/Port.java']);
  });
  it('reaches the nested class of its own file', () => {
    expect(targets('nested', 'visit')).toEqual(['y/Two.java']);
  });
  it('leaves the C++ call on the C++ method', () => {
    expect(targets('native')).toEqual(['a/graph.cpp']);
  });
});
