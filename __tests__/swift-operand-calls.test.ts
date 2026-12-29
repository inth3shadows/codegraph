/**
 * Three shapes tree-sitter-swift 0.7.4 read wrongly, and the calls they cost:
 *
 * - A call on the right of an operator: `n + size()` parsed as `(n + size)()`,
 *   a call of the sum, so nothing linked to `size`, while `size() + n` did.
 *   Swift binds a call tighter than any operator.
 * - `()` as a value, the empty tuple: `f(())`, `.success(())` and `let a = ()`
 *   were syntax errors. Recovery read the code around most of them all the
 *   same, but not around a list of them (`inList`), whose function lost its
 *   calls.
 * - A call on a type written with its arguments: `Shelf<Int>.open(3)` parsed as
 *   `Shelf < Int > .open(3)`, and linked to nothing. 0.7.6 gives the receiver
 *   as a type (`user_type`), a node neither extractor had met there: read as
 *   any other expression, its call went by the bare name to whichever type's
 *   `open` came first.
 *
 * All parse in 0.7.6 (docs/grammars/tree-sitter-swift.md). Each target has a
 * namesake on another type, so a match by name alone can't pass, and each
 * method is read as shipped and with the native kernel off.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import type { EdgeKind } from '../src/types';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resetKernelForTests } from '../src/extraction/kernel';

const KERNEL_BUILT = fs.existsSync(
  path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'),
);

const TYPES = `func size() -> Int { 1 }
func isOn() -> Bool { true }

struct Usage {
    func total() -> Int { 1 }
    func isEmpty() -> Bool { true }
}
struct Audit {
    func total() -> Int { 2 }
    func usage() -> Usage { Usage() }
    func isEmpty() -> Bool { false }
}
struct Argument {
    func usage() -> Usage { Usage() }
    func fallback() -> Int { 3 }
}
struct Ledger {
    func fallback() -> Int { 4 }
}
`;

/** Each method: its name, its body, and what it must reach. */
const OPERANDS: [name: string, code: string, reached: string[]][] = [
  ['freeLeft', 'func freeLeft(n: Int) -> Int { let a = size() + n; return a }', ['size']],
  ['freeRight', 'func freeRight(n: Int) -> Int { let a = n + size(); return a }', ['size']],
  ['memberRight', 'func memberRight(n: Int, arg: Argument) -> Int { let a = n * arg.fallback(); return a }', ['Argument::fallback']],
  ['chainRight', 'func chainRight(n: Int, arg: Argument) -> Int { let a = n - arg.usage().total(); return a }', ['Argument::usage', 'Usage::total']],
  ['bothSides', 'func bothSides(arg: Argument) -> Int { let a = size() + arg.fallback(); return a }', ['Argument::fallback', 'size']],
  ['afterCoalescing', 'func afterCoalescing(n: Int?, arg: Argument) -> Int { let a = n ?? arg.fallback(); return a }', ['Argument::fallback']],
  ['inCondition', 'func inCondition(on: Bool, arg: Argument) { if on && arg.usage().isEmpty() { return } }', ['Argument::usage', 'Usage::isEmpty']],
  ['inGuard', 'func inGuard(n: Int) { guard n < size() else { return } }', ['size']],
  ['inComparison', 'func inComparison(n: Int, arg: Argument) -> Bool { return n == arg.fallback() }', ['Argument::fallback']],
  ['inReturn', 'func inReturn(n: Int) -> Int { return n + size() }', ['size']],
  ['inTernary', 'func inTernary(on: Bool, n: Int, arg: Argument) -> Int { return on || isOn() ? n : arg.fallback() }', ['Argument::fallback', 'isOn']],
];

const VOIDS: [name: string, code: string, reached: string[]][] = [
  ['asArgument', 'func asArgument() { take(()); _ = size() }', ['Voids::take', 'size']],
  ['asPayload', 'func asPayload(done: (Result<Void, Error>) -> Void) { done(.success(())); _ = size() }', ['size']],
  ['asInitializer', 'func asInitializer() { let a = (); take(a); _ = size() }', ['Voids::take', 'size']],
  ['asReturn', 'func asReturn() -> Void { _ = size(); return () }', ['size']],
  ['inList', 'func inList() {\n        let all = [(), ()]\n        take(all[0])\n    }', ['Voids::take']],
  ['afterThem', 'func afterThem(arg: Argument) { _ = arg.fallback() }', ['Argument::fallback']],
];

/** A call on a type written with its arguments, `Shelf<Int>.open()`, which 0.7.4 read as two comparisons. */
const GENERICS: [name: string, code: string, reached: string[]][] = [
  ['inLet', 'func inLet() { let a = Shelf<Int>.open(3); _ = a }', ['Shelf::open']],
  ['asStatement', 'func asStatement() { Shelf<Int>.open(3) }', ['Shelf::open']],
  ['nestedArguments', 'func nestedArguments() { Shelf<Pair<Int, [String]>>.open(3) }', ['Shelf::open']],
  ['afterOperator', 'func afterOperator(n: Int) -> Int { return n + Shelf<Int>.open(3) }', ['Shelf::open']],
  ['negated', 'func negated() -> Bool { return !Shelf<Int>.isFull() }', ['Shelf::isFull']],
  ['onNestedType', 'func onNestedType() { Room.Shelf<Int>.close(3) }', ['Room::Shelf::close']],
  // A type from outside the project: no member of its own here, so no link to another type's.
  ['outside', 'func outside() { _ = Array<Int>.open(3) }', []],
];

const SHELVES = `struct Door {
    static func open(_ n: Int) -> Int { n }
    static func close(_ n: Int) -> Int { n }
    static func isFull() -> Bool { false }
}
struct Shelf<T> {
    static func open(_ n: Int) -> Int { n }
    static func isFull() -> Bool { true }
}
enum Room {
    struct Shelf<T> {
        static func close(_ n: Int) -> Int { n }
    }
}
struct Pair<A, B> {}
`;

/**
 * A chain that starts on such a type links as the same chain without the
 * arguments does. Each row is indexed as written and with every `<Int>` out.
 */
const CHAINS: [name: string, code: string, reached: string[]][] = [
  ['nested', '_ = Rack<Int>.Case.make(3)', ['Rack', 'Rack::Case::make']],
  ['nestedOutside', '_ = Array<Int>.Index.make(3)', []],
  ['onResult', 'Case2<Int>.make(3).turn()', ['Case2::make', 'Case2::turn']],
  ['negatedResult', '_ = !Case2<Int>.make(3).isOpen()', ['Case2::isOpen', 'Case2::make']],
  ['tried', 'try! Rack<Int>.Case.make(3)', ['Rack', 'Rack::Case::make']],
  ['overLines', 'Case2<Int>\n        .make(3)\n        .turn()', ['Case2::make', 'Case2::turn']],
  ['read', '_ = Case2<Int>.shared', ['Case2']],
];

const CASES = `struct Attic {
    static func make(_ n: Int) -> Int { n }
    func turn() {}
    func isOpen() -> Bool { false }
}
struct Rack<T> {
    struct Case { static func make(_ n: Int) -> Int { n } }
}
struct Case2<T> {
    static var shared: Int { 1 }
    static func make(_ n: Int) -> Case2<T> { Case2<T>() }
    func turn() {}
    func isOpen() -> Bool { true }
}
`;

const holder = (name: string, rows: [string, string, string[]][], extra = ''): string =>
  [`struct ${name} {`, ...(extra ? [`    ${extra}`] : []), ...rows.map(([, code]) => `    ${code}`), '}', ''].join('\n');

const FILES: Record<string, string> = {
  'Sources/App/Types.swift': TYPES,
  'Sources/App/Operands.swift': holder('Operands', OPERANDS),
  'Sources/App/Shelves.swift': SHELVES,
  'Sources/App/Generics.swift': holder('Generics', GENERICS),
  'Sources/App/Cases.swift': CASES,
  'Sources/App/Chains.swift': holder('Chains', CHAINS.flatMap(([name, code, reached]): typeof CHAINS => [
    [name, `func ${name}() { ${code} }`, reached],
    [`${name}Plain`, `func ${name}Plain() { ${code.replaceAll('<Int>', '')} }`, reached],
  ])),
  'Sources/App/Voids.swift': holder('Voids', VOIDS, 'func take(_ v: Void) {}'),
};

describe.each([
  [KERNEL_BUILT ? 'as shipped' : 'as shipped, but no native kernel is built here', undefined],
  ['with the native kernel off', '0'],
])('Swift operands and the empty tuple, %s', (_label, kernel) => {
  let root = '';
  let cg: CodeGraph;
  let saved: string | undefined;

  beforeAll(async () => {
    saved = process.env.CODEGRAPH_KERNEL;
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
    resetKernelForTests();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-swift-operand-'));
    for (const [rel, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    cg = await CodeGraph.init(root, { index: true });
  });

  afterAll(() => {
    cg?.close();
    if (saved === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = saved;
    resetKernelForTests();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  const reachedFrom = (name: string, kinds: EdgeKind[] = ['calls']): string[] => {
    const from = cg.getNodesByName(name).find((n) => n.kind === 'method');
    expect(from, `${name} is a method`).toBeDefined();
    return cg
      .getOutgoingEdgesFrom([from!.id], kinds)
      .map((e) => cg.getNode(e.target)!.qualifiedName)
      .sort();
  };

  it.each(OPERANDS)('a call beside an operator: %s', (name, _code, reached) => {
    expect(reachedFrom(name)).toEqual(reached);
  });

  it.each(GENERICS)('a call on a type with its arguments: %s', (name, _code, reached) => {
    expect(reachedFrom(name)).toEqual(reached);
  });

  it.each(CHAINS.flatMap(([name, code, reached]) => [
    [name, code, reached], [`${name}Plain`, code.replaceAll('<Int>', ''), reached],
  ] as typeof CHAINS))('a chain on a type with its arguments, and without them: %s', (name, _code, reached) => {
    expect(reachedFrom(name, ['calls', 'references'])).toEqual(reached);
  });

  it.each(VOIDS)('code around `()`: %s', (name, _code, reached) => {
    expect(reachedFrom(name)).toEqual(reached);
  });
});

describe('the Swift parser', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['swift']);
  });

  it.each(Object.keys(FILES))('reads %s without an error', (rel) => {
    const tree = getParser('swift')!.parse(FILES[rel]!)!;
    expect(tree.rootNode.hasError).toBe(false);
    tree.delete();
  });
});
