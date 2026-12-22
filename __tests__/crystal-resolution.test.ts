/**
 * Crystal shares Ruby's call shapes and, like Ruby, has nothing at the call
 * site that types most receivers, so a method reached by its name alone must
 * earn it the way a Ruby one does. Each case beside a "no edge" case keeps a
 * right edge, so a fix cannot pass by linking nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import type { Node } from '../src/types';

async function indexFiles(files: Record<string, string>): Promise<{ cg: CodeGraph; root: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-crystal-res-'));
  for (const [rel, src] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), src);
  }
  const cg = CodeGraph.initSync(root);
  await cg.indexAll();
  cg.resolveReferences();
  return { cg, root };
}

const SYMBOL_KINDS = ['method', 'function', 'property', 'class', 'struct', 'module', 'file'] as const;

function find(cg: CodeGraph, qualifiedName: string, startLine?: number): Node {
  const node = SYMBOL_KINDS.flatMap((k) => cg.getNodesByKind(k))
    .find((n) => (n.qualifiedName === qualifiedName || n.filePath === qualifiedName) && (startLine === undefined || n.startLine === startLine));
  expect(node, qualifiedName).toBeDefined();
  return node!;
}

/** `kind qualifiedName@line` of each edge of `kind` out of the node. */
function out(cg: CodeGraph, from: Node, kind: string): string[] {
  return cg.getCallees(from.id).filter((c) => c.edge.kind === kind)
    .map((c) => `${c.node.qualifiedName}@${c.node.startLine}`).sort();
}

describe('Crystal bare calls reach only what self answers (C1)', () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/greet.cr': `module Greetable
  def greet
    "hi"
  end
end
`,
      'src/classes.cr': `abstract class Base
  def hook
    1
  end

  getter label = "base"
end

class Unrelated
  def hook
    2
  end

  def deliver
    3
  end

  def puts(x)
    x
  end

  def close
    4
  end

  getter name = "n"
end

class Child < Base
  include Greetable

  def run
    hook
    deliver
    puts 1
    close
    greet
    label
    name
  end
end

struct Point
  def norm
    1
  end

  def run
    norm
    deliver
  end
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links an inherited or mixed-in method, and nothing another class declares', () => {
    expect(out(cg, find(cg, 'Child::run'), 'calls')).toEqual([
      'Base::hook@2',
      'Base::label@6',
      'Greetable::greet@2',
    ]);
  });

  it('judges a bare call in a struct the same way', () => {
    expect(out(cg, find(cg, 'Point::run'), 'calls')).toEqual(['Point::norm@44']);
  });
});

describe('Crystal calls on an untyped receiver (C2) and on a typed one (C8)', () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/app.cr': `class Sizer
  def size
    1
  end

  def includes?(x)
    true
  end

  def to_s
    "s"
  end

  def empty?
    true
  end
end

class Shelf
  def empty?
    false
  end
end

class Config
  getter? verbose = false
  getter name = "n"

  def reload
    1
  end
end

class User
  def check(arr, x, s, list)
    arr.size
    x.to_s
    s.includes?(1)
    list.empty?
  end

  def inferred
    sizer = Sizer.new
    sizer.size
    sizer.empty?
  end

  def typed_local
    c : Config = Config.new
    c.verbose?
    c.name
    c.reload
  end

  def typed_param(c : Config)
    c.verbose?
    c.name
    c.reload
  end

  def ternary(flag, c)
    x = flag ? c : Config
    c.reload
  end
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links no project method by its name alone on an untyped receiver', () => {
    expect(out(cg, find(cg, 'User::check'), 'calls')).toEqual([]);
  });

  it('links a method on a receiver whose class the code gives', () => {
    expect(out(cg, find(cg, 'User::inferred'), 'calls')).toEqual(['Sizer::empty?@14', 'Sizer::size@2']);
  });

  it('links an accessor and a method on a receiver of a declared type', () => {
    const want = ['Config::name@27', 'Config::reload@29', 'Config::verbose?@26'];
    expect(out(cg, find(cg, 'User::typed_local'), 'calls')).toEqual(want);
    expect(out(cg, find(cg, 'User::typed_param'), 'calls')).toEqual(want);
    // A ternary's `c : Config` is no declared type.
    expect(out(cg, find(cg, 'User::ternary'), 'calls')).toEqual([]);
  });
});

describe('Crystal namespaced construction (C3)', () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/store.cr': `module A
  class Store
  end

  def self.local
    Store.new
  end
end

module B
  class Store
  end
end

module Http
  class Client
  end
end

def make
  A::Store.new
  HTTP::Client.new
end

def make_b
  B::Store.new
  ::A::Store.new
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('instantiates the class the whole path names, or nothing the project declares', () => {
    expect(out(cg, find(cg, 'make'), 'instantiates')).toEqual(['A::Store@2']);
    expect(out(cg, find(cg, 'make_b'), 'instantiates')).toEqual(['A::Store@2', 'B::Store@11']);
  });

  it('still instantiates a bare class of the namespace it is written in', () => {
    expect(out(cg, find(cg, 'A::local'), 'instantiates')).toEqual(['A::Store@2']);
  });
});

describe('Crystal require of a library or shard (C4)', () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/app.cr': `require "json"
require "db"
require "kemal"
require "kemal/router"
require "./helpers"

def json
  1
end

def db
  2
end
`,
      'src/helpers.cr': 'def helper\n  1\nend\n',
      'lib/kemal/src/kemal.cr': 'module Kemal\nend\n',
      'lib/kemal/src/kemal/router.cr': 'module Kemal\n  class Router\n  end\nend\n',
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links a relative require and a shard the project vendors, never a symbol named like the library', () => {
    const app = cg.getNodesByKind('file').find((n) => n.filePath === 'src/app.cr')!;
    expect(app).toBeDefined();
    expect(cg.getCallees(app.id).filter((c) => c.edge.kind === 'imports').map((c) => `${c.node.kind} ${c.node.filePath}`).sort())
      .toEqual(['file lib/kemal/src/kemal.cr', 'file lib/kemal/src/kemal/router.cr', 'file src/helpers.cr']);
  });
});

describe('Crystal call on a class reaches its class method (C7)', () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/foo.cr': `class Foo
  def build
    1
  end

  def self.build
    2
  end

  def self.make
    3
  end
end

def go
  Foo.build
  Foo.make
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links `def self.build` over `def build`', () => {
    expect(out(cg, find(cg, 'go'), 'calls')).toEqual(['Foo::build@6', 'Foo::make@10']);
  });
});

describe('Crystal bare calls outside an instance scope (CV2)', () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/lib.cr': `class Unrelated
  def close
    1
  end

  def hook
    2
  end
end

module Helpers
  def helper_i
    3
  end
end

module Util
  extend Helpers

  def self.setup
    close
    tidy
    helper_i
    top_helper
  end

  def self.tidy
    4
  end
end

class BaseF
  def self.build
    5
  end

  def inst
    6
  end
end

class Factory < BaseF
  def self.make
    build
    inst
    hook
  end
end

def top_helper
  7
end

def main
  close
  hook
  top_helper
end
`,
      'src/routes.cr': `get "/" do
  close 1
  top_helper()
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reaches only top-level defs from a top-level def or a file-scope block', () => {
    expect(out(cg, find(cg, 'main'), 'calls')).toEqual(['top_helper@50']);
    expect(out(cg, find(cg, 'src/routes.cr'), 'calls')).toEqual(['top_helper@50']);
  });

  it('reaches the own and extended self methods from a `def self.`', () => {
    expect(out(cg, find(cg, 'Util::setup'), 'calls')).toEqual(['Helpers::helper_i@12', 'Util::tidy@27', 'top_helper@50']);
    expect(out(cg, find(cg, 'Factory::make'), 'calls')).toEqual(['BaseF::build@33']);
  });
});

describe('Crystal mixin with nested generic arguments (CV6)', () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/repo.cr': `module Repo(T)
  def save
    1
  end
end

module Plain
  def plain
    2
  end
end

class User
end

class Users
  include Repo(Array(Hash(String, User)))
  include Plain

  def run
    save
    plain
  end
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps a module mixed in with nested generic arguments', () => {
    expect(out(cg, find(cg, 'Users::run'), 'calls')).toEqual(['Plain::plain@8', 'Repo::save@2']);
  });
});
