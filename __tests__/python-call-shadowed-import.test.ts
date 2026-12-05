/**
 * A Python call through a name the calling code binds itself (a parameter, a
 * local, a loop or `with` target, a parameter of an enclosing function) calls
 * that binding, not the function the file imports under the same name
 * (#3649). #3430 settled this for the name read as a value; the call path
 * answered from the import before asking.
 *
 * What nothing nearer binds is still the import: a plain call, a name declared
 * `global`, a function-local import. A def nested where the call can see it is
 * that def. An imported class called through a local of its name keeps its
 * link, and so does a pytest fixture a test takes as a parameter, as they do
 * when read as a value.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let root = '';
let cg: CodeGraph;

const FILES: Record<string, string> = {
  'pkg/__init__.py': '',
  'pkg/util.py': `def helper():
    return 1


def other():
    return 2


class Style:
    pass
`,
  // The issue's file, as written there.
  'pkg/main.py': `from .util import helper


def by_param(helper):
    return helper()


def by_default(helper=None):
    return helper()


def by_local(fn):
    helper = fn
    return helper()


def by_loop(fns):
    for helper in fns:
        helper()


def by_import():
    return helper()
`,
  'pkg/more.py': `from .util import helper, other, Style


def by_with(ctx):
    with ctx as helper:
        return helper()


def by_method_param():
    pass


class Holder:
    def method(self, helper):
        return helper()


def enclosing(helper):
    def inner():
        return helper()
    return inner


def nested():
    def helper():
        return 3
    return helper()


def declared_global():
    global helper
    return helper()


def local_import():
    from .util import other
    return other()


def class_local(make):
    Style = make()
    return Style()


def class_param(Style):
    return Style()


def register(value):
    return value


def default_import(x, helper=helper):
    return helper()


def default_import_typed(x, helper: object = helper):
    return helper()


def default_import_value(helper=helper):
    return register(helper)


def default_import_rebound(fn, helper=helper):
    helper = fn
    return helper()


def outer_param(helper):
    def inner(helper=helper):
        return helper()
    return inner


def lambda_default():
    f = lambda helper=helper: helper()
    return f


def lambda_param():
    f = lambda helper: helper()
    return f


class OwnHelper:
    def helper(self):
        return 1

    def method_default(self, helper=helper):
        return helper()
`,
  'tests/__init__.py': '',
  'tests/fixtures.py': `import pytest


@pytest.fixture
def client():
    return lambda: 1
`,
  'tests/test_api.py': `from .fixtures import client  # noqa: F401
from pkg.util import helper


def test_get(client):
    return client()


def test_helper(helper):
    return helper()
`,
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-call-shadow-'));
  for (const [rel, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

/** What the symbol with this qualified name in `file` calls or references, as `kind name@file`. */
function linksFrom(file: string, qualified: string): string[] {
  const from = cg.getNodesInFile(file).filter((n) => n.qualifiedName === qualified && n.kind !== 'import');
  expect(from.length, `${qualified} should be indexed once in ${file}`).toBe(1);
  return cg
    .getOutgoingEdges(from[0]!.id)
    .filter((e) => e.kind === 'calls' || e.kind === 'references' || e.kind === 'instantiates')
    .map((e) => ({ e, n: cg.getNode(e.target) }))
    .filter((x): x is { e: typeof x.e; n: NonNullable<typeof x.n> } => !!x.n)
    .map(({ e, n }) => `${e.kind} ${n.qualifiedName}@${n.filePath}`)
    .sort();
}

const HELPER = 'calls helper@pkg/util.py';

describe('a Python call through a name the calling code binds (#3649)', () => {
  it("the issue's repro: a parameter, a defaulted parameter, a local and a loop target are not the import", () => {
    expect(linksFrom('pkg/main.py', 'by_param')).toEqual([]);
    expect(linksFrom('pkg/main.py', 'by_default')).toEqual([]);
    expect(linksFrom('pkg/main.py', 'by_local')).toEqual([]);
    expect(linksFrom('pkg/main.py', 'by_loop')).toEqual([]);
    expect(linksFrom('pkg/main.py', 'by_import')).toEqual([HELPER]);
  });

  it('a with target, a method parameter, an enclosing function\'s parameter and a test parameter that is no fixture', () => {
    expect(linksFrom('pkg/more.py', 'by_with')).toEqual([]);
    expect(linksFrom('pkg/more.py', 'Holder::method')).toEqual([]);
    expect(linksFrom('pkg/more.py', 'enclosing::inner')).toEqual([]);
    expect(linksFrom('tests/test_api.py', 'test_helper')).toEqual([]);
  });

  it('a def nested where the call can see it is that def', () => {
    expect(linksFrom('pkg/more.py', 'nested')).toEqual(['calls nested::helper@pkg/more.py']);
  });
});

describe('a parameter whose default is the name itself holds what the name is where the def is written', () => {
  it('the import, called or read as a value, with or without an annotation', () => {
    expect(linksFrom('pkg/more.py', 'default_import')).toEqual([HELPER]);
    expect(linksFrom('pkg/more.py', 'default_import_typed')).toEqual([HELPER]);
    expect(linksFrom('pkg/more.py', 'default_import_value')).toEqual(['calls register@pkg/more.py', 'references helper@pkg/util.py']);
  });

  it('a local again when the body assigns it, and the enclosing parameter inside another function', () => {
    expect(linksFrom('pkg/more.py', 'default_import_rebound')).toEqual([]);
    expect(linksFrom('pkg/more.py', 'outer_param::inner')).toEqual([]);
  });

  it('a lambda\'s parameter defaulted to the name is the import; one without a default is the lambda\'s own', () => {
    expect(linksFrom('pkg/more.py', 'lambda_default')).toEqual([HELPER]);
    expect(linksFrom('pkg/more.py', 'lambda_param')).toEqual([]);
  });

  it('a method\'s default is read in its class body, which may bind the name: not linked to the import', () => {
    expect(linksFrom('pkg/more.py', 'OwnHelper::method_default')).toEqual([]);
  });
});

describe('what nothing nearer binds is still the import', () => {
  it('a name declared global, and a function-local import', () => {
    expect(linksFrom('pkg/more.py', 'declared_global')).toEqual([HELPER]);
    expect(linksFrom('pkg/more.py', 'local_import')).toEqual(['calls other@pkg/util.py']);
  });

  it('an imported class called through a local or a parameter of its name', () => {
    const style = linksFrom('pkg/more.py', 'class_local');
    expect(style.some((l) => l.endsWith(' Style@pkg/util.py'))).toBe(true);
    expect(linksFrom('pkg/more.py', 'class_param').some((l) => l.endsWith(' Style@pkg/util.py'))).toBe(true);
  });

  it('a pytest fixture a test module imports, called through its parameter', () => {
    expect(linksFrom('tests/test_api.py', 'test_get')).toEqual(['calls client@tests/fixtures.py']);
  });
});
