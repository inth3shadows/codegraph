/**
 * A Swift type's extensions are the type: a member any of them declares is
 * the type's own, and comes before one found up its supertypes. The resolver
 * read a type's declarations one at a time, and looked up the supertypes of
 * the first before the members of the next: JavaScriptKit's
 * `Int.bridgeJSStackPop()` went to `String`'s, by way of a protocol `Int`
 * conforms to in one file, which shares its name with an `enum … : String`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';

describe('Swift: a member of one of a type\'s extensions, before a supertype\'s', () => {
  let dir: string;
  let cg: CodeGraph | undefined;

  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-swift-own-')); });
  afterEach(() => {
    cg?.close();
    cg = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function callees(files: Record<string, string>, caller: string): Promise<string[]> {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    const from = cg.getNodesByKind('function').find((n) => n.name === caller)!;
    return cg.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls')
      .map((e) => cg!.getNode(e.target)!).map((n) => `${n.filePath} ${n.qualifiedName}`).sort();
  }

  // The first extension in path order has no `lift`; it only names a protocol.
  const lifted = {
    'A.swift': 'public protocol Element {\n    static var kind: Int { get }\n}\nextension Int: Element {\n    public static var kind: Int { 1 }\n}\n',
    'B.swift': 'extension Int {\n    static func lift(_ v: Int32) -> Int { Int(v) }\n}\nextension String {\n    static func lift(_ v: Int32) -> String { "" }\n}\n',
    'C.swift': 'enum Outer {\n    enum Element: String { case a }\n}\n',
  };

  it('a call on the type', async () => {
    expect(await callees({ ...lifted, 'D.swift': 'func run() -> Int { return Int.lift(3) }\n' }, 'run'))
      .toEqual(['B.swift Int::lift']);
  });

  const reset = {
    'A.swift': 'class Base {\n    func reset() {}\n    static func make() {}\n}\nprotocol Resets {}\nextension Resets {\n    func clear() {}\n}\n',
    'B.swift': 'class Screen: Base, Resets {\n    var on = false\n}\n',
    'C.swift': 'extension Screen {\n    func clear() {}\n}\n',
  };

  it('a call on a value named after the type', async () => {
    expect(await callees({ ...reset, 'D.swift': 'func run() { screen.clear() }\n' }, 'run')).toEqual(['C.swift Screen::clear']);
  });

  it('a member no extension declares is still the supertype\'s', async () => {
    expect(await callees({ ...reset, 'D.swift': 'func run() { Screen.make() }\n' }, 'run')).toEqual(['A.swift Base::make']);
  });

  it('two types of one name stay two types', async () => {
    expect(await callees({
      'App/A.swift': 'class Base {\n    static func make() {}\n}\n',
      'App/B.swift': 'class Screen: Base {}\nfunc run() { Screen.make() }\n',
      'Tool/C.swift': 'class Screen {\n    static func make() {}\n}\n',
    }, 'run')).toEqual(['App/A.swift Base::make']);
  });

  it('code outside the tests does not reach a test\'s extension', async () => {
    expect(await callees({
      ...reset, 'Tests/ScreenTests.swift': 'extension Screen {\n    static func make() {}\n}\n',
      'D.swift': 'func run() { Screen.make() }\n',
    }, 'run')).toEqual(['A.swift Base::make']);
  });
});
