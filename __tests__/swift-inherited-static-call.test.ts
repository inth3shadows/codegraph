/**
 * `Screen.make()`, where `make` is declared on `Screen`'s superclass and an
 * extension of `Screen`, or of a type that shares its name, declares a `make`
 * the call can't mean: private to its file, an instance method, one with other
 * labels, one of another type, of a constrained extension or of another
 * module. The call links to the superclass's.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';
import { resetKernelForTests } from '../src/extraction/kernel';

const BASE = 'class Base {\n    static func make() {}\n}\nclass Screen: Base {}\n';
const GENERIC_BASE = BASE.replace('class Screen:', 'class Screen<T>:');
const RUN = 'func run() { Screen.make() }\n';

const PROJECTS: [name: string, files: Record<string, string>][] = [
  ['a private member of an extension in another file', {
    'a.swift': BASE, 'b.swift': 'extension Screen {\n    private static func make() {}\n}\n', 'c.swift': RUN }],
  ['a member of a private extension in another file', {
    'a.swift': BASE, 'b.swift': 'private extension Screen {\n    static func make() {}\n}\n', 'c.swift': RUN }],
  ['an instance method of an extension', {
    'a.swift': BASE, 'b.swift': 'extension Screen {\n    func make() {}\n}\n', 'c.swift': RUN }],
  ['a member with other labels', {
    'a.swift': BASE, 'b.swift': 'extension Screen {\n    static func make(size: Int) {}\n}\n', 'c.swift': RUN }],
  ['a nested type of the same name, beside an extension', {
    'a.swift': BASE,
    'b.swift': 'extension Screen {\n    var on: Bool { true }\n}\nenum Outer {\n    struct Screen {\n        static func make() {}\n    }\n}\n',
    'c.swift': RUN }],
  ['an extension of a nested type of the same name', {
    'a.swift': BASE, 'b.swift': 'extension Outer.Screen {\n    static func make() {}\n}\n',
    'c.swift': RUN, 'd.swift': 'enum Outer {\n    struct Screen {}\n}\n' }],
  ['a constrained extension', {
    'a.swift': GENERIC_BASE, 'b.swift': 'extension Screen where T == Int {\n    static func make() {}\n}\n',
    'c.swift': 'func run() { Screen<String>.make() }\n' }],
  ['another module\'s extension of its own type of the name', {
    'Package.swift': 'let package = Package(name: "P", targets: [.target(name: "App"), .target(name: "Widgets")])\n',
    'Sources/App/a.swift': BASE, 'Sources/App/c.swift': RUN,
    'Sources/Widgets/b.swift': 'import UIKit\nextension Screen {\n    static func make() {}\n}\n' }],
];

describe.each([['as shipped', undefined], ['with the native kernel off', '0']])('a Swift call on a type, of its superclass\'s static member, %s', (_label, kernel) => {
  const saved = process.env.CODEGRAPH_KERNEL;
  let dir = '';
  let cg: CodeGraph | undefined;

  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (saved === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = saved;
    resetKernelForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function index(files: Record<string, string>): Promise<CodeGraph> {
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
    resetKernelForTests();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-swift-inherited-'));
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    return (cg = await CodeGraph.init(dir, { index: true }));
  }

  it.each(PROJECTS)('beside %s', async (_name, files) => {
    const graph = await index(files);
    const run = graph.getNodesByName('run').find((n) => n.kind === 'function')!;
    expect(graph.getOutgoingEdgesFrom([run.id], ['calls']).map((e) => graph.getNode(e.target)!.qualifiedName)).toEqual(['Base::make']);
  });

  // Reading every extension for every call made this quadratic: 47 s of CPU
  // for these 4,000, against 3 to 4 s.
  it('beside thousands of extensions, without reading them all for each call', async () => {
    const extensions = Array.from({ length: 4000 }, (_, i) => `extension Screen { func f${i}() { Screen.make() } }\n`).join('');
    const before = process.cpuUsage();
    const graph = await index({ 'a.swift': BASE, 'b.swift': extensions });
    const { user, system } = process.cpuUsage(before);
    expect((user + system) / 1e6, 'seconds of CPU').toBeLessThan(20);
    const last = graph.getNodesByName('f3999')[0]!;
    expect(graph.getOutgoingEdgesFrom([last.id], ['calls']).map((e) => graph.getNode(e.target)!.qualifiedName)).toEqual(['Base::make']);
  }, 120_000);
});
