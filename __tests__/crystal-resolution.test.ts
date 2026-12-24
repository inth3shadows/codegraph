/**
 * Crystal shares Ruby's call shapes and, like Ruby, has nothing at the call
 * site that types most receivers, so a method reached by its name alone must
 * earn it the way a Ruby one does. Each case beside a "no edge" case keeps a
 * right edge, so a fix cannot pass by linking nothing.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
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

const SYMBOL_KINDS = ['method', 'function', 'property', 'field', 'constant', 'class', 'struct', 'module', 'file'] as const;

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

  it('links nothing on a local, whatever it is assigned or declared', () => {
    // Round 4: a local is typed by nothing (`sizer = Sizer.new`, `c : Config = …`);
    // only a declaration the syntax tree scopes types a receiver.
    expect(out(cg, find(cg, 'User::inferred'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'User::typed_local'), 'calls')).toEqual([]);
  });

  it('links an accessor and a method on a parameter of a declared type', () => {
    const want = ['Config::name@27', 'Config::reload@29', 'Config::verbose?@26'];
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

describe('Crystal receiver types keep their whole path (CV1)', () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/app.cr': `module App
  class Store
    def put
      1
    end
  end

  class Client
    def get
      2
    end
  end

  class Logger
    def info
      3
    end
  end

  class Svc
    def namespaced
      y = B::Store.new
      y.put
    end

    def lexical
      z = Store.new
      z.put
    end

    def stdlib(x : HTTP::Client)
      x.get
    end

    def local_client(c : Client)
      c.get
    end

    def nested(l : Logger)
      l.info
    end
  end
end

module B
  class Store
    def put
      4
    end
  end
end

class Logger
  def info
    5
  end
end

def top(l : Logger)
  l.info
end

module App
  class Svc
    def namespaced_param(y : B::Store)
      y.put
    end

    def lexical_param(z : Store)
      z.put
    end
  end
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('types a parameter by the class its whole path names from where it is written', () => {
    expect(out(cg, find(cg, 'App::Svc::namespaced_param'), 'calls')).toEqual(['B::Store::put@47']);
    expect(out(cg, find(cg, 'App::Svc::lexical_param'), 'calls')).toEqual(['App::Store::put@3']);
    // Round 4: locals (`y = B::Store.new`) give no edge.
    expect(out(cg, find(cg, 'App::Svc::namespaced'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'App::Svc::lexical'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'App::Svc::nested'), 'calls')).toEqual(['App::Logger::info@15']);
    expect(out(cg, find(cg, 'top'), 'calls')).toEqual(['Logger::info@54']);
  });

  it('links nothing on a receiver of a type the project does not declare', () => {
    expect(out(cg, find(cg, 'App::Svc::stdlib'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'App::Svc::local_client'), 'calls')).toEqual(['App::Client::get@9']);
  });
});

describe('Crystal instance variables and getters typed by their declarations (CV3)', () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/svc.cr': `class Database
  def query
    1
  end
end

class Config
  def reload
    2
  end
end

class Repo
  def save
    3
  end
end

class Svc
  @db : Database
  getter conf : Config
  property alt : Config

  def initialize(@repo : Repo, @n : Int32)
    @db = Database.new
    @conf = Config.new
    @alt = Config.new
  end

  def ivars
    @db.query
    @repo.save
  end

  def getter_call
    conf.reload
  end

  def getter_ivar
    @alt.reload
  end

  def self_getter
    self.alt.reload
  end

  def untyped
    @n.query
    @other.save
  end

  def shadow(conf)
    conf.reload
  end
end

class Sub < Svc
  def inherited
    @db.query
  end
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links a call on an instance variable a field, getter or initialize parameter types', () => {
    expect(out(cg, find(cg, 'Svc::ivars'), 'calls')).toEqual(['Database::query@2', 'Repo::save@14']);
    expect(out(cg, find(cg, 'Svc::getter_ivar'), 'calls')).toEqual(['Config::reload@8']);
    expect(out(cg, find(cg, 'Sub::inherited'), 'calls')).toEqual(['Database::query@2']);
  });

  it('links a call on a getter by its declared type, unless the method binds the name', () => {
    expect(out(cg, find(cg, 'Svc::getter_call'), 'calls')).toEqual(['Config::reload@8']);
    // `self.alt` itself calls the getter.
    expect(out(cg, find(cg, 'Svc::self_getter'), 'calls')).toEqual(['Config::reload@8', 'Svc::alt@22']);
    expect(out(cg, find(cg, 'Svc::shadow'), 'calls')).toEqual([]);
  });

  it('links nothing on an instance variable of a library type or none declared', () => {
    expect(out(cg, find(cg, 'Svc::untyped'), 'calls')).toEqual([]);
  });
});

describe('Crystal call on what a namespaced .new made (CV5)', () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/made.cr': `module A
  class Store
    def save
      1
    end
  end

  def self.local
    Store.new.save
    B::Store.new(1).save
  end
end

module B
  class Store
    def save
      2
    end
  end
end

module Http
  class Client
    def get
      3
    end
  end
end

class Box(T)
  def put
    4
  end
end

def made
  A::Store.new.save
  HTTP::Client.new.get
  Box(Int32).new.put
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links the method of the class the whole path names, or nothing the project declares', () => {
    expect(out(cg, find(cg, 'made'), 'calls')).toEqual(['A::Store::save@3', 'Box::put@31']);
    expect(out(cg, find(cg, 'A::local'), 'calls')).toEqual(['A::Store::save@3', 'B::Store::save@16']);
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

describe('Crystal class-method lookup walks the ancestors\' self methods (CV4)', () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/cls.cr': `class Base
  def self.build
    1
  end
end

class Child < Base
  def build
    2
  end
end

class Only
  def make
    3
  end
end

class Config
  getter name = "n"
end

module Mixin
  def mixed
    4
  end
end

class Ext
  extend Mixin
end

module Single
  extend self

  def helper
    5
  end
end

module A
  class Store
    def self.build
      6
    end
  end
end

def go
  Child.build
  Only.make
  Config.name
  Ext.mixed
  Single.helper
  A::Store.build
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links an inherited or extended class method, never an instance method or getter', () => {
    expect(out(cg, find(cg, 'go'), 'calls')).toEqual(['A::Store::build@43', 'Base::build@2', 'Mixin::mixed@24', 'Single::helper@36']);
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

describe('Crystal type annotations that name no instance of a class (CV7)', () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/w.cr': `class Logger
  def log
    1
  end
end

class W
  def cls(k : Logger.class)
    k.log
  end

  def str
    puts "w : Logger"
    w.log
  end

  def callback(cb : Logger ->)
    cb.log
  end

  def ok(w : Logger)
    w.log
  end
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links nothing on a metaclass, a string\'s text or a proc type, and the instance method on a plain type', () => {
    expect(out(cg, find(cg, 'W::cls'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'W::str'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'W::callback'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'W::ok'), 'calls')).toEqual(['Logger::log@2']);
  });
});

describe("Crystal locals and block parameters type no receiver (round 4: CR3-7, agent same-line / chained / suffix-if / heredoc)", () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/app.cr': `class Foo
  def go
    1
  end
end

class Other
  def go
    2
  end
end

class Builder
  def build
    3
  end

  def put
    4
  end
end

class Svc
  getter conf : Foo

  def initialize(@conf : Foo)
  end

  def typed(x : Foo)
    x.go
  end

  def block_param(x : Foo, list)
    list.each { |x| x.go }
  end

  def same_line(store : Foo, others)
    others.each { |store| store.go }
  end

  def reassigned(x : Foo)
    x = Other.new
    x.go
  end

  def reassigned_in_block(x : Foo, list)
    list.each { x = Other.new }
    x.go
  end

  def block_local(list)
    list.each { conf = Other.new }
    conf.go
  end

  def getter_call
    conf.go
  end

  def chained
    b = Builder.new
      .build
    b.put
  end

  def suffix_if(quiet)
    n = Other.new if quiet
    n.go
  end

  def heredoc
    text = <<-TXT
      c : Foo
      TXT
    c.go
  end

  def rescued
    work
  rescue c : Foo
    c.go
  end

  def work
  end
end

x = Foo.new
x.go
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links a call on a typed parameter and on a typed getter', () => {
    expect(out(cg, find(cg, 'Svc::typed'), 'calls')).toEqual(['Foo::go@2']);
    expect(out(cg, find(cg, 'Svc::getter_call'), 'calls')).toEqual(['Foo::go@2']);
  });

  it('links nothing on a block parameter or a local that shadows a typed parameter', () => {
    expect(out(cg, find(cg, 'Svc::block_param'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'Svc::same_line'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'Svc::reassigned'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'Svc::reassigned_in_block'), 'calls')).toEqual([]);
  });

  it('links nothing on a local, whatever its value, nor on a name a block assigns', () => {
    expect(out(cg, find(cg, 'Svc::block_local'), 'calls')).toEqual([]);
    // `.build` is on what `Builder.new` made; `b` is a local.
    expect(out(cg, find(cg, 'Svc::chained'), 'calls')).toEqual(['Builder::build@14']);
    expect(out(cg, find(cg, 'Svc::suffix_if'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'Svc::heredoc'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'Svc::rescued'), 'calls')).toEqual(['Svc::work@84']);
    expect(out(cg, find(cg, 'src/app.cr'), 'calls')).toEqual([]);
  });
});
describe("Crystal parameters read from the def itself (round 4: CR3-5)", () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/p.cr': `class Foo
  def go
    1
  end
end

class Other
  def go
    2
  end
end

class Svc
  def multi(
    a : Foo, # the first
    b : Other
  )
    a.go
    b.go
  end

  def defaulted(sep = ",", a : Foo = Foo.new)
    a.go
  end

  def external(from a : Foo)
    a.go
  end

  macro mac(a)
    a.go
  end
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('types the parameters of a header over several lines, with defaults and external names', () => {
    expect(out(cg, find(cg, 'Svc::multi'), 'calls')).toEqual(['Foo::go@2', 'Other::go@8']);
    expect(out(cg, find(cg, 'Svc::defaulted'), 'calls')).toEqual(['Foo::go@2']);
    expect(out(cg, find(cg, 'Svc::external'), 'calls')).toEqual(['Foo::go@2']);
  });

  it('types no parameter of a macro', () => {
    expect(out(cg, find(cg, 'Svc::mac'), 'calls')).toEqual([]);
  });
});
describe("Crystal alias and type parameters stop the lookup (round 4: CR3-8)", () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/g.cr': `class Value
  def dump
    1
  end
end

class Store
  def put
    2
  end
end

class Other
  def put
    3
  end
end

module App
  alias Store = Other

  class Svc
    def aliased(s : Store)
      s.put
    end
  end
end

class Holder(Value)
  @v : Value
  getter w : Value

  def initialize(@v : Value, @w : Value)
  end

  def param(v : Value)
    v.dump
  end

  def ivar
    @v.dump
  end

  def getter_call
    w.dump
  end

  def made
    Value.new.dump
  end
end

class Plain
  def param(v : Value, s : Store)
    v.dump
    s.put
  end
end

def gen(v : Value) forall Value
  v.dump
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links nothing through an alias or a type parameter around the declaration', () => {
    expect(out(cg, find(cg, 'App::Svc::aliased'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'Holder::param'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'Holder::ivar'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'Holder::getter_call'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'Holder::made'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'gen'), 'calls')).toEqual([]);
  });

  it('links the class a plain declaration names', () => {
    expect(out(cg, find(cg, 'Plain::param'), 'calls')).toEqual(['Store::put@8', 'Value::dump@2']);
  });
});
describe("Crystal getter typing stops at an override (round 4: CR3-9)", () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/o.cr': `class Cache
  def put
    1
  end
end

class Store
  def put
    2
  end
end

class Base
  getter store : Store

  def initialize(@store : Store)
  end

  def use
    store.put
  end
end

class Sub < Base
  def store : Cache
    Cache.new
  end

  def use_sub
    store.put
  end
end

class Sub2 < Base
  def use_sub2
    store.put
  end
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links the typed getter of the class or an ancestor', () => {
    expect(out(cg, find(cg, 'Base::use'), 'calls')).toEqual(['Store::put@8']);
    expect(out(cg, find(cg, 'Sub2::use_sub2'), 'calls')).toEqual(['Store::put@8']);
  });

  it('links nothing when a subclass defines a method of the getter\'s name', () => {
    expect(out(cg, find(cg, 'Sub::use_sub'), 'calls')).toEqual([]);
  });
});
describe("Crystal untyped declarations are no veto (round 4: CR3-4, CR3-11)", () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/u.cr': `class Database
  def query
    1
  end
end

class Untyped4
  getter db

  def initialize(@db : Database)
  end

  def ivar
    @db.query
  end

  def getter_call
    db.query
  end
end

class Untyped11
  getter db : Database

  def initialize(@db)
  end

  def ivar
    @db.query
  end

  def getter_call
    db.query
  end
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('types an instance variable and its getter by the one typed declaration', () => {
    expect(out(cg, find(cg, 'Untyped4::ivar'), 'calls')).toEqual(['Database::query@2']);
    expect(out(cg, find(cg, 'Untyped4::getter_call'), 'calls')).toEqual(['Database::query@2']);
    expect(out(cg, find(cg, 'Untyped11::ivar'), 'calls')).toEqual(['Database::query@2']);
    expect(out(cg, find(cg, 'Untyped11::getter_call'), 'calls')).toEqual(['Database::query@2']);
  });
});
describe("Crystal class side holds macros and lib funs (round 4: CR3-1, CR3-2)", () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/c.cr': `lib LibFoo
  fun foo_open(x : Int32) : Int32
end

class Model
  macro column(name)
  end

  def self.build
    1
  end
end

class Unrelated
  macro column(name)
  end
end

class User < Model
  column :name

  def open
    LibFoo.foo_open(1)
  end

  def self.via_class
    Model.column(:x)
  end
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links a macro call in a type body to the superclass\'s macro, not a namesake\'s', () => {
    expect(out(cg, find(cg, 'User'), 'calls')).toEqual(['Model::column@6']);
    expect(out(cg, find(cg, 'User::via_class'), 'calls')).toEqual(['Model::column@6']);
  });

  it('links a call on a lib to its fun', () => {
    expect(out(cg, find(cg, 'User::open'), 'calls')).toEqual(['LibFoo::foo_open@2']);
  });
});
describe("Crystal getter blocks run on an instance, field initializers on the type (round 4: CR3-3, round 6)", () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/i.cr': `class Svc3
  getter cache : Int32 { compute }
  @n : Int32 = compute

  def compute
    1
  end
end

class OtherC
  def compute
    2
  end
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links a bare call in a getter block to the class\'s own method, and in an initializer to none of its instances\'', () => {
    expect(out(cg, find(cg, 'Svc3::cache'), 'calls')).toEqual(['Svc3::compute@5']);
    // Crystal: "undefined local variable or method 'compute' for Svc3.class".
    expect(out(cg, find(cg, 'Svc3::@n'), 'calls')).toEqual([]);
  });
});
describe("Crystal top-level include reaches top-level code (round 4: CR3-6)", () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/helpers.cr': `module Helpers
  def helper
    1
  end
end

module NotIncluded
  def nope
    2
  end
end

include Helpers

def top
  helper
  nope
end
`,
      'src/routes.cr': `get "/" do
  helper()
end
`,
      'spec/spec_helper.cr': `module SpecOnly
  def spec_h
    3
  end
end

include SpecOnly
`,
      'src/prod.cr': `def prod
  spec_h
end
`,
      'spec/x_spec.cr': `it "x" do
  spec_h()
  helper()
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links a top-level call to a module included at the top level, and nothing else\'s', () => {
    expect(out(cg, find(cg, 'top'), 'calls')).toEqual(['Helpers::helper@2']);
    expect(out(cg, find(cg, 'src/routes.cr'), 'calls')).toEqual(['Helpers::helper@2']);
  });

  it('keeps a spec\'s top-level include to its suite', () => {
    expect(out(cg, find(cg, 'prod'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'spec/x_spec.cr'), 'calls')).toEqual(['Helpers::helper@2', 'SpecOnly::spec_h@2']);
  });
});
describe("Crystal spec reopening a class keeps the production type (round 4: agent item 13)", () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/svc.cr': `class Config13
  def reload
    1
  end
end

class Fake13
  def reload
    2
  end
end

class Svc13
  getter conf : Config13

  def initialize(@conf : Config13)
  end

  def run
    conf.reload
  end

  def run_ivar
    @conf.reload
  end
end
`,
      'spec/svc_spec.cr': `class Svc13
  getter conf : Fake13

  def check
    conf.reload
  end
end
`,
    }));
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('types the getter by the production declaration, from production code and from the spec', () => {
    expect(out(cg, find(cg, 'Svc13::run'), 'calls')).toEqual(['Config13::reload@2']);
    expect(out(cg, find(cg, 'Svc13::run_ivar'), 'calls')).toEqual(['Config13::reload@2']);
    expect(out(cg, find(cg, 'Svc13::check'), 'calls')).toEqual(['Config13::reload@2']);
  });
});
describe("Crystal type named both lexically and in a superclass (round 4: agent inherited Base::Config)", () => {
  let cg: CodeGraph;
  let root: string;
  beforeAll(async () => {
    ({ cg, root } = await indexFiles({
      'src/k.cr': `class Config
  def reload
    1
  end
end

class BaseK
  class Config
    def reload
      2
    end
  end
end

class SubK < BaseK
  def m(c : Config)
    c.reload
  end
end

class PlainK
  def m(c : Config)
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

  it('links nothing when a superclass declares the name too, and the top-level class otherwise', () => {
    expect(out(cg, find(cg, 'SubK::m'), 'calls')).toEqual([]);
    expect(out(cg, find(cg, 'PlainK::m'), 'calls')).toEqual(['Config::reload@2']);
  });
});
describe('Crystal sync re-resolves receivers when a declaration changes (round 4)', () => {
  const BASE = `class Config
  def reload
    1
  end
end

class Other
  def reload
    2
  end
end

class Base
  getter conf : Config

  def initialize(@conf : Config)
  end
end
`;
  const U = `class U < Base
  def run
    conf.reload
  end
end
`;
  const roots: string[] = [];
  const graphs: CodeGraph[] = [];
  afterAll(() => {
    for (const g of graphs) g.close();
    for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
  });
  async function track(files: Record<string, string>): Promise<{ cg: CodeGraph; root: string }> {
    const made = await indexFiles(files);
    graphs.push(made.cg);
    roots.push(made.root);
    return made;
  }

  it('re-types a getter call in another file when the getter\'s type changes', async () => {
    const { cg, root } = await track({ 'src/base.cr': BASE, 'src/u.cr': U });
    expect(out(cg, find(cg, 'U::run'), 'calls')).toEqual(['Config::reload@2']);
    const changed = BASE.replace(/: Config$/gm, ': Other').replace('(@conf : Config)', '(@conf : Other)');
    fs.writeFileSync(path.join(root, 'src/base.cr'), changed);
    await cg.sync();
    const full = await track({ 'src/base.cr': changed, 'src/u.cr': U });
    expect(out(full.cg, find(full.cg, 'U::run'), 'calls')).toEqual(['Other::reload@8']);
    expect(out(cg, find(cg, 'U::run'), 'calls')).toEqual(['Other::reload@8']);
  });

  it('types a getter call once another file adds the getter', async () => {
    const bare = BASE.replace('  getter conf : Config\n\n', '').replace('(@conf : Config)', '(@conf)');
    const { cg, root } = await track({ 'src/base.cr': bare, 'src/u.cr': U });
    expect(out(cg, find(cg, 'U::run'), 'calls')).toEqual([]);
    const extra = `class Base
  getter conf : Config
end
`;
    fs.writeFileSync(path.join(root, 'src/extra.cr'), extra);
    await cg.sync();
    const full = await track({ 'src/base.cr': bare, 'src/u.cr': U, 'src/extra.cr': extra });
    expect(out(full.cg, find(full.cg, 'U::run'), 'calls')).toEqual(['Config::reload@2']);
    expect(out(cg, find(cg, 'U::run'), 'calls')).toEqual(['Config::reload@2']);
  });
});

/** `callsOf(name)` over the files' graph: what each call in the symbol `name` links to. */
async function calls(files: Record<string, string>, ask: (callsOf: (name: string) => string[], cg: CodeGraph) => void): Promise<void> {
  const { cg, root } = await indexFiles(files);
  try {
    ask((name) => out(cg, find(cg, name), 'calls'), cg);
  } finally {
    cg.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** `Store#put` and `Other#put`: which one a call reaches says what typed its receiver. */
const STORES = `class Store
  def put(x)
  end
end
class Other
  def put(x)
  end
end
lib LibX
  fun make(x : Void*)
end
`;
const STORE_PUT = 'Store::put@2';
const OTHER_PUT = 'Other::put@6';

describe("Crystal def headers read from the tree (round 5: CR4-2, V1)", () => {
  const svc = (body: string): Record<string, string> => ({
    'src/stores.cr': STORES,
    'src/svc.cr': `class Svc\n  getter store : Store\n${body}\n  def plain\n    store.put 1\n  end\nend\n`,
  });

  it('types a parameter whatever its header holds: a comment with a paren, an annotation, a default with an unbalanced one', async () => {
    const headers: Record<string, string> = {
      comment: 'def m(\n    from : Store,\n    store : Other # target (may be empty)\n  )',
      annotated: 'def m(@[Foo] store : Other)',
      regex: 'def m(sep = /\\(/, store : Other = Other.new)',
      string: 'def m(sep = "(", store : Other = Other.new)',
      interpolated: 'def m(sep = "#{")"})", store : Other = Other.new)',
      char: "def m(sep = '(', store : Other = Other.new)",
      words: 'def m(sep = %w[( a], store : Other = Other.new)',
      last: 'def m(store : Other, sep = /\\)/)',
      nilable: 'def m(ext store : Other? = nil)',
    };
    for (const [shape, header] of Object.entries(headers)) {
      await calls(svc(`  ${header}\n    store.put 2\n  end`), (callsOf) => {
        expect(callsOf('Svc::m').filter((c) => c.includes('put')), shape).toEqual([OTHER_PUT]);
        expect(callsOf('Svc::plain'), shape).toEqual([STORE_PUT]);
      });
    }
  });

  it('gives no edge, never the getter\'s, where a parameter has no plain type or the header can\'t be read', async () => {
    const headers: Record<string, string> = {
      untyped: 'def m(@[Foo] store)',
      union: 'def m(sep = /\\(/, store : Other | Nil = nil)',
      free: 'def m(sep = "(", store : Other = nil) forall Other',
      splat: 'def m(sep = "(", *store : Other)',
      block: 'def m(sep = "(", &store : Other -> Nil)',
      // The grammar has no quoted external name: the header is an error there.
      quoted: 'def m("a b" store : Other)',
      quotedOther: 'def m("a b" x : Other)',
    };
    for (const [shape, header] of Object.entries(headers)) {
      await calls(svc(`  ${header}\n    store.put 2\n  end`), (callsOf) => {
        expect(callsOf('Svc::m').filter((c) => c.includes('put')), shape).toEqual([]);
        expect(callsOf('Svc::plain'), shape).toEqual([STORE_PUT]);
      });
    }
  });

  it('types an instance variable by an `initialize` parameter, or by nothing where that header can\'t be read', async () => {
    await calls({
      'src/stores.cr': STORES,
      'src/svc.cr': `class Base
  @audit : Store
end
class Svc < Base
  def initialize(
    @store : Store, # primary (rw)
    sep = /\\)/,
    @[Foo] @audit : Other # audit log (append only)
  )
  end
  def go
    @audit.put 1
  end
end
class Quoted < Base
  def initialize("a b" @audit : Other)
  end
  def go
    @audit.put 1
  end
end
class Plain < Base
  def go
    @audit.put 1
  end
end
`,
    }, (callsOf) => {
      expect(callsOf('Svc::go')).toEqual([OTHER_PUT]);
      expect(callsOf('Quoted::go')).toEqual([]);
      expect(callsOf('Plain::go')).toEqual([STORE_PUT]);
    });
  });

  it('keeps the whole header as the signature', async () => {
    await calls(svc('  def m(\n    from : Store, # source (ro)\n    store : Other # target :)\n  ) : Nil\n    store.put 2\n  end'), (_, cg) => {
      expect(find(cg, 'Svc::m').signature).toBe('def m( from : Store, store : Other ) : Nil');
    });
  });
});

describe("Crystal splat targets and `out` arguments are locals (round 5: CR4-1, V3)", () => {
  it('links nothing on one, and the getter\'s type where nothing binds the name', async () => {
    const bindings: Record<string, string> = {
      splat: 'first, *store = list',
      splatFirst: '*store, last = list',
      out: 'LibX.make(out store)',
      outBare: 'LibX.make out store',
      outNamed: 'LibX.make(x: out store)',
      asm: 'asm("nop" : "=r"(store))',
      nested: 'list.each { |(a, store)| a }',
      inBlock: 'list.each { LibX.make(out store) }',
      condition: 'while store = list.shift\n    end',
      rescued: 'begin\n    rescue store\n    end',
    };
    for (const [shape, binding] of Object.entries(bindings)) {
      await calls({
        'src/stores.cr': STORES,
        'src/svc.cr': `class Svc\n  getter store : Store\n  def m(list)\n    ${binding}\n    store.put 1\n  end\n  def plain(list)\n    first, *rest = list\n    store.put 1\n  end\nend\n`,
      }, (callsOf) => {
        expect(callsOf('Svc::m').filter((c) => c.includes('put')), shape).toEqual([]);
        expect(callsOf('Svc::plain'), shape).toEqual([STORE_PUT]);
      });
    }
  });

  it('is no bare call either', async () => {
    await calls({
      'src/svc.cr': `class Svc
  def rest
  end
  def total
  end
  def m(list)
    first, *rest = list
    LibX.make(out total)
    rest
    total
  end
  def plain
    rest
    total
  end
end
`,
    }, (callsOf) => {
      expect(callsOf('Svc::m')).toEqual([]);
      expect(callsOf('Svc::plain')).toEqual(['Svc::rest@2', 'Svc::total@4']);
    });
  });
});

describe("Crystal includes come from the tree (round 5: CR4-4, V2)", () => {
  const HELP = 'module Help\n  def check(x)\n  end\nend\nmodule Used\n  def used(x)\n  end\nend\n';

  it('counts no `include` in a heredoc, a string, a comment or a macro as a top-level one', async () => {
    const texts: Record<string, string> = {
      heredoc: 'puts <<-CR\n  class Foo\n    include Help\n  end\n  CR',
      heredocAlone: 'CODE = <<-CR\n  include Help\n  CR',
      string: 'CODE = "\ninclude Help\n"',
      percent: 'CODE = %q(\ninclude Help\n)',
      comment: '# such as\n# include Help',
      macro: '{% if flag?(:x) %}\n  include Help\n{% end %}',
      macroDef: 'macro mix\n  include Help\nend',
    };
    for (const [shape, text] of Object.entries(texts)) {
      await calls({ 'src/help.cr': HELP, 'src/text.cr': `include Used\n${text}\n`, 'src/top.cr': 'check 1\nused 1\n' }, (callsOf) => {
        expect(callsOf('src/top.cr'), shape).toEqual(['Used::used@6']);
      });
    }
  });

  it('reads a type\'s mixins and superclass from the tree too', async () => {
    await calls({
      'src/help.cr': HELP,
      'src/k.cr': `class K <
    Up
  include Used
  CODE = <<-CR
    include Help
    CR
  def m
    check 1
    used 1
    up 1
  end
end
class Up
  def up(x)
  end
end
`,
    }, (callsOf) => {
      expect(callsOf('K::m')).toEqual(['Up::up@14', 'Used::used@6']);
    });
  });

  it('keeps a spec\'s include to its own suite, whichever suite asks first', async () => {
    await calls({
      'src/help.cr': HELP,
      'spec/a_spec.cr': 'include Help\ncheck 1\n',
      'spec/b_spec.cr': 'check 1\n',
      'src/a.cr': 'check 1\n',
      'test/c.cr': 'check 1\n',
    }, (callsOf) => {
      expect(callsOf('spec/a_spec.cr')).toEqual(['Help::check@2']);
      expect(callsOf('spec/b_spec.cr')).toEqual(['Help::check@2']);
      expect(callsOf('src/a.cr')).toEqual([]);
      expect(callsOf('test/c.cr')).toEqual([]);
    });
  });
});

describe("Crystal bare call in a module's getter block or initializer (round 5: CR4-3)", () => {
  it('reaches what the module\'s own ancestry answers, and no other class\'s method', async () => {
    await calls({
      'src/m.cr': `module Shared
  def shared(x)
  end
end
module Mod
  include Shared
  def own(x)
  end
  getter good : Int32 { own 1 }
  getter mixed : Int32 { shared 1 }
  getter bad : Int32 { compute 1 }
  @ivar : Int32 = compute(1)
  @fine : Int32 = own(1)
  def method
    compute 1
  end
end
`,
      'src/unrelated.cr': 'class Unrelated\n  def compute(x)\n  end\nend\n',
    }, (callsOf) => {
      expect(callsOf('Mod::good')).toEqual(['Mod::own@7']);
      expect(callsOf('Mod::mixed')).toEqual(['Shared::shared@2']);
      // Crystal: "undefined method 'own' for Mod:Module".
      expect(callsOf('Mod::@fine')).toEqual([]);
      expect(callsOf('Mod::bad')).toEqual([]);
      expect(callsOf('Mod::@ivar')).toEqual([]);
      // Its instance method runs on whatever includes it: not judged, as before.
      expect(callsOf('Mod::method')).toEqual(['Unrelated::compute@2']);
    });
  });
});

describe("Crystal bare call takes the nearest owner's method (round 5: CR4-5)", () => {
  // The grandparent's file is the caller's: file proximity picks it.
  const files = {
    'src/a/leaf.cr': `class Root
  def hook(x)
  end
  def self.build(x)
  end
  macro column(x)
  end
end
module Far
  def ext(x)
  end
end
class Leaf < Mid
  getter lazy : Int32 { hook 1 }
  @ivar : Int32 = hook(1)
  column :a
  def self.make
    build 1
    ext 1
  end
  def method
    hook 1
  end
end
`,
    'lib2/b/mid.cr': `class Mid < Root
  extend Far
  def hook(x)
  end
  def self.build(x)
  end
  macro column(x)
  end
  def self.ext(x)
  end
end
`,
  };

  it('from a getter block, an initializer, a class body and a `def self.`, as from a method', async () => {
    await calls(files, (callsOf) => {
      expect(callsOf('Leaf::method')).toEqual(['Mid::hook@3']);
      expect(callsOf('Leaf::lazy')).toEqual(['Mid::hook@3']);
      // Crystal: "undefined method 'hook' for Leaf.class".
      expect(callsOf('Leaf::@ivar')).toEqual([]);
      expect(callsOf('Leaf::make')).toEqual(['Mid::build@5', 'Mid::ext@9']);
      expect(callsOf('Leaf')).toEqual(['Mid::column@7']);
    });
  });

  it('takes the ancestor\'s where nothing nearer overrides it', async () => {
    await calls({ ...files, 'lib2/b/mid.cr': 'class Mid < Root\nend\n' }, (callsOf) => {
      expect(callsOf('Leaf::lazy')).toEqual(['Root::hook@2']);
      expect(callsOf('Leaf::make')).toEqual(['Root::build@4']);
      expect(callsOf('Leaf')).toEqual(['Root::column@6']);
    });
  });
});

describe('Crystal bare call takes what self answers over a top-level def of the name (round 5)', () => {
  // The top-level defs sit in the caller's file: file proximity picks them.
  const files = {
    'src/a/leaf.cr': `def hook(x)
end
def build(x)
end
def shared(x)
end
def only_top(x)
end
class Leaf < Mid
  include One
  include Two
  getter lazy : Int32 { hook 1 }
  def method
    hook 1
  end
  def mixed
    shared 1
  end
  def top
    only_top 1
  end
  def self.make
    build 1
  end
end
module Outer
  include Inner
  def within
    hook 1
  end
  def top
    only_top 1
  end
end
def program
  hook 1
end
`,
    'lib2/b/mid.cr': `class Mid
  def hook(x)
  end
  def self.build(x)
  end
end
module Inner
  def hook(x)
  end
end
module One
  def shared(x)
  end
end
module Two
  def shared(x)
  end
end
`,
  };

  it('in an instance method, as in a getter block and a `def self.`', async () => {
    await calls(files, (callsOf) => {
      expect(callsOf('Leaf::method')).toEqual(['Mid::hook@2']);
      expect(callsOf('Leaf::lazy')).toEqual(['Mid::hook@2']);
      expect(callsOf('Leaf::make')).toEqual(['Mid::build@4']);
    });
  });

  it("in a module's instance method, from the modules it includes", async () => {
    await calls(files, (callsOf) => {
      expect(callsOf('Outer::within')).toEqual(['Inner::hook@8']);
    });
  });

  it('where two mixed-in modules both answer: never the top-level def', async () => {
    await calls(files, (callsOf) => {
      const [target, ...rest] = callsOf('Leaf::mixed');
      expect(rest).toEqual([]);
      expect(['One::shared@12', 'Two::shared@16']).toContain(target);
    });
  });

  it("in a class with a mixin and a superclass that both answer, the mixin's: Crystal asks it first", async () => {
    const io = {
      'src/a/io.cr': `class Stream
  def flush(x)
  end
end
class Pipe < Stream
  include Buffered
  def drain
    flush 1
  end
end
class Sock < Pipe
  def drain_far
    flush 1
  end
end
`,
      'lib2/b/buffered.cr': 'module Buffered\n  def flush(x)\n  end\nend\n',
    };
    await calls(io, (callsOf) => {
      expect(callsOf('Pipe::drain')).toEqual(['Buffered::flush@2']);
      expect(callsOf('Sock::drain_far')).toEqual(['Buffered::flush@2']);
    });
    // Mixed into the superclass instead, it comes after what the class itself defines.
    await calls({ ...io, 'src/a/io.cr': io['src/a/io.cr'].replace('  include Buffered\n', '').replace('class Stream\n', 'class Stream\n  include Buffered\n') }, (callsOf) => {
      expect(callsOf('Pipe::drain')).toEqual(['Stream::flush@3']);
    });
  });

  it('and the top-level def where self answers none, or is the program', async () => {
    await calls(files, (callsOf) => {
      expect(callsOf('Leaf::top')).toEqual(['only_top@7']);
      expect(callsOf('Outer::top')).toEqual(['only_top@7']);
      expect(callsOf('program')).toEqual(['hook@1']);
    });
  });
});

/**
 * Round 6: a call reaches the def that Crystal's own rule picks. Every program
 * here was compiled and run with Crystal 1.18.2, each def printing where it is
 * written: `reaches` is what ran, by caller. Under `unknown` are the callers
 * where what runs hangs on something an index doesn't know (an argument's
 * type, the order two files load in), or is nothing the files declare: no
 * edge. The owner that answers is in a folder of its own and one that
 * doesn't is beside the caller, so nearness of files picks wrong.
 */
const COMPILED: Record<string, { files: Record<string, string>; reaches: Record<string, string[]>; unknown?: string[] }> = {
  'the count of arguments: an owner whose def takes another count is passed over': {
    files: {
      'src/a/leaf.cr': `class Mid < Root
  def hook(x, y)
  end
  def self.build(x, y)
  end
end
class Leaf < Mid
  def one
    hook 1
  end
  def two
    hook 1, 2
  end
  def self.make
    build 1
  end
  def self.make_two
    build 1, 2
  end
  def on_self
    self.hook 1
  end
  def top
    outside 1
  end
  def outside
  end
end
`,
      'lib2/b/root.cr': `class Root
  def hook(x)
  end
  def self.build(x)
  end
end
def outside(x)
end
`,
    },
    reaches: {
      'Leaf::one': ['Root::hook@2'], 'Leaf::two': ['Mid::hook@2'],
      'Leaf::make': ['Root::build@4'], 'Leaf::make_two': ['Mid::build@4'],
      'Leaf::on_self': ['Root::hook@2'], 'Leaf::top': ['outside@7'],
    },
  },
  'a block: a def takes one by `&` or by a `yield` in its body, and a call without one passes it over': {
    files: {
      'src/a/leaf.cr': `class Mid < Root
  def visit
  end
  def walk
    yield 1
  end
  def scan(&block)
  end
end
class Leaf < Mid
  def visit_block
    visit { 1 }
  end
  def visit_plain
    visit
  end
  def walk_block
    walk { 1 }
  end
  def walk_plain
    walk
  end
  def scan_short
    scan &.to_s
  end
  def scan_plain
    scan
  end
end
`,
      'lib2/b/root.cr': `class Root
  def visit(&)
  end
  def walk
  end
  def scan
  end
end
`,
    },
    reaches: {
      'Leaf::visit_block': ['Root::visit@2'], 'Leaf::visit_plain': ['Mid::visit@2'],
      'Leaf::walk_block': ['Mid::walk@4'], 'Leaf::walk_plain': ['Root::walk@4'],
      'Leaf::scan_short': ['Mid::scan@7'], 'Leaf::scan_plain': ['Root::scan@6'],
    },
  },
  'defaults, splats and named arguments': {
    files: {
      'src/a/leaf.cr': `class Mid < Root
  def put(x, *, width)
  end
  def list(first, *rest)
  end
  def opts(x, y = 0)
  end
end
class Leaf < Mid
  def put_plain
    put 1
  end
  def put_width
    put 1, width: 2
  end
  def put_height
    put 1, height: 2
  end
  def list_none
    list
  end
  def list_many
    list 1, 2, 3
  end
  def opts_one
    opts 1
  end
  def opts_named
    opts 1, y: 2
  end
  def opts_three
    opts 1, 2, 3
  end
end
`,
      'lib2/b/root.cr': `class Root
  def put(x, **options)
  end
  def list
  end
  def opts(*all)
  end
end
`,
    },
    reaches: {
      'Leaf::put_plain': ['Root::put@2'], 'Leaf::put_width': ['Mid::put@2'], 'Leaf::put_height': ['Root::put@2'],
      'Leaf::list_none': ['Root::list@4'], 'Leaf::list_many': ['Mid::list@4'],
      'Leaf::opts_one': ['Mid::opts@6'], 'Leaf::opts_named': ['Mid::opts@6'], 'Leaf::opts_three': ['Root::opts@6'],
    },
  },
  'an abstract def never runs while another fits': {
    files: {
      'src/a/leaf.cr': `module Contract
  abstract def hook(x)
end
class Leaf < Root
  include Contract
  def run
    hook 1
  end
end
module Deep
  def wave(x)
  end
end
module Waving
  include Deep
  abstract def wave(x)
end
class Both < Root
  include Waving
  def run
    wave 1
  end
end
`,
      'lib2/b/root.cr': `class Root
  def hook(x)
  end
  def wave(x)
  end
end
`,
    },
    // Root's def meets what Waving asks for; the nearer one, Deep's, is what runs.
    reaches: { 'Leaf::run': ['Root::hook@2'], 'Both::run': ['Deep::wave@11'] },
  },
  'of one owner\'s overloads, the one that fits, and of several the one Crystal tries first': {
    files: {
      'src/a/leaf.cr': `class Leaf < Far
  def one
    pick 1
  end
  def two
    pick 1, 2
  end
  def with_block
    pick(1) { 2 }
  end
  def many
    all 1
  end
  def defaulted
    again 1
  end
  def left_out
    wait 1
  end
end
`,
      'lib2/b/far.cr': `class Far
  def pick(x)
  end
  def pick(x, y)
  end
  def pick(x, &)
  end
  def all(*x)
  end
  def all(x)
  end
  def again(x, y = 0)
  end
  def again(x)
  end
  def wait(x, y : Int32? = nil)
  end
  def wait(x, y : Float64 = 0.0)
  end
end
`,
    },
    reaches: {
      'Leaf::one': ['Far::pick@2'], 'Leaf::two': ['Far::pick@4'], 'Leaf::with_block': ['Far::pick@6'], 'Leaf::many': ['Far::all@10'],
      'Leaf::defaulted': ['Far::again@14'], 'Leaf::left_out': ['Far::wait@16'],
    },
  },
  'a macro is asked before any def, up to the first owner with a def of the name': {
    files: {
      'src/a/leaf.cr': `module Mixed
  def wide(x)
  end
end
class Mid < Root
  macro early(x)
  end
  def late(x, y)
  end
  macro wide(x, y)
  end
end
class Leaf < Mid
  include Mixed
  def run_early
    early 1
  end
  def run_late
    late 1
  end
  def run_wide
    wide 1
  end
  def on_self
    self.early 1
  end
end
`,
      'lib2/b/root.cr': `class Root
  def early(x)
  end
  macro late(x)
  end
  def late(x)
  end
  macro wide(x)
  end
end
`,
    },
    reaches: {
      // Mid's def of the name ends the search for a macro, though the call doesn't fit it.
      'Leaf::run_early': ['Mid::early@6'], 'Leaf::run_late': ['Root::late@6'],
      'Leaf::run_wide': ['Mixed::wide@2'], 'Leaf::on_self': ['Root::early@2'],
    },
  },
  'a superclass\'s macro and the def of a module it mixes in: a bare call means the macro, one on self or a value the def': {
    files: {
      'src/a/leaf.cr': `class Leaf < Root
  def bare
    mark 1
  end
  def on_self
    self.mark 1
  end
  def self.bare_type
    note 1
  end
  def self.self_type
    self.note 1
  end
end
class Other < Root
  def self.note(x, y)
  end
  def self.stopped
    note 1
  end
end
def on_value(root : Root)
  root.mark 1
end
`,
      'lib2/b/root.cr': `module Marks
  def mark(x)
  end
end
module Notes
  def note(x)
  end
end
class Root
  include Marks
  extend Notes
  macro mark(x)
  end
  macro note(x)
  end
end
`,
    },
    reaches: {
      'Leaf::bare': ['Root::mark@12'], 'Leaf::on_self': ['Marks::mark@2'], on_value: ['Marks::mark@2'],
      'Leaf::bare_type': ['Root::note@14'], 'Leaf::self_type': ['Notes::note@6'],
      // Its own def of the name ends the search for a macro.
      'Other::stopped': ['Notes::note@6'],
    },
  },
  'a value a variable or an accessor starts with is computed on the type, a getter\'s block on the instance': {
    files: {
      'src/a/leaf.cr': `class Leaf < Root
  @ivar : Int32 = hook
  @@cvar : Int32 = hook
  getter started : Int32 = hook
  getter lazy : Int32 { hook }
  VALUE = hook
  def hook
    1
  end
end
`,
      'lib2/b/root.cr': `class Root
  def self.hook
    2
  end
end
`,
    },
    reaches: {
      'Leaf::@ivar': ['Root::hook@2'], 'Leaf::@@cvar': ['Root::hook@2'], 'Leaf::started': ['Root::hook@2'],
      'Leaf::VALUE': ['Root::hook@2'], 'Leaf::lazy': ['Leaf::hook@7'],
    },
  },
  'a call without arguments in a type\'s body': {
    files: {
      'src/a/leaf.cr': `class Leaf < Root
  setup
  def setup
  end
end
class Plain
  boot
end
`,
      'lib2/b/root.cr': `class Root
  def self.setup
  end
end
def boot
end
`,
    },
    reaches: { Leaf: ['Root::setup@2'], Plain: ['boot@5'] },
  },
  'a module the class and its superclass both mix in counts at the class, and the last mixed in comes first': {
    files: {
      'src/a/leaf.cr': `module Second
  def hook(x)
  end
end
class Root
  include Shared
  def hook(x)
  end
end
class Leaf < Root
  include Shared
  def run
    hook 1
  end
end
class Pair
  include Second
  include Shared
  def run
    hook 1
  end
end
`,
      'lib2/b/shared.cr': `module Shared
  def hook(x)
  end
end
`,
    },
    reaches: { 'Leaf::run': ['Shared::hook@2'], 'Pair::run': ['Shared::hook@2'] },
  },
  'modules mixed in from two files: which file loads first is not known': {
    files: {
      'src/a/leaf.cr': `module One
  def hook(x)
  end
end
class Leaf
  include One
  def run
    hook 1
  end
  def run_single
    single 1
  end
end
`,
      'lib2/b/two.cr': `module Two
  def hook(x)
  end
  def single(x)
  end
end
class Leaf
  include Two
end
`,
    },
    reaches: { 'Leaf::run_single': ['Two::single@4'] },
    unknown: ['Leaf::run'],
  },
  'a restriction the argument may not meet: no edge where a farther def asks for something else': {
    files: {
      'src/a/leaf.cr': `class Mid < Root
  def text(x : String)
  end
  def alike(x : Int32)
  end
  def alone(x : Int32)
  end
  def free(x)
  end
end
class Leaf < Mid
  def run_text
    text 1
  end
  def run_alike
    alike 1
  end
  def run_alone
    alone 1
  end
  def run_free
    free 1
  end
end
`,
      'lib2/b/root.cr': `class Root
  def text(x)
  end
  def alike(x : Int32)
  end
  def alone(x, y)
  end
  def free(x : Int32)
  end
end
`,
    },
    reaches: { 'Leaf::run_alike': ['Mid::alike@4'], 'Leaf::run_alone': ['Mid::alone@6'], 'Leaf::run_free': ['Mid::free@8'] },
    unknown: ['Leaf::run_text'],
  },
  'a call on a typed receiver or on a constant is picked the same way': {
    files: {
      'src/a/user.cr': `class Mid < Root
  def hook(x, y)
  end
  def self.build
  end
  def text(x : String)
  end
end
class User
  def typed(mid : Mid)
    mid.hook 1
  end
  def typed_two(mid : Mid)
    mid.hook 1, 2
  end
  def constant
    Mid.build { 1 }
  end
  def constant_plain
    Mid.build
  end
  def ambiguous(mid : Mid)
    mid.text 1
  end
end
`,
      'lib2/b/root.cr': `class Root
  def hook(x)
  end
  def self.build(&)
  end
  def text(x)
  end
end
`,
    },
    reaches: {
      'User::typed': ['Root::hook@2'], 'User::typed_two': ['Mid::hook@2'],
      'User::constant': ['Root::build@4'], 'User::constant_plain': ['Mid::build@4'],
    },
    unknown: ['User::ambiguous'],
  },
  '`::m` asks the program alone, `self.m` never': {
    files: {
      'src/a/leaf.cr': `class Leaf
  def fail(x)
  end
  def bare
    fail 1
  end
  def global
    ::fail 1
  end
  def on_self
    self.fail 1
  end
end
`,
      'lib2/b/top.cr': `def fail(x)
end
`,
    },
    reaches: { 'Leaf::bare': ['Leaf::fail@2'], 'Leaf::global': ['fail@1'], 'Leaf::on_self': ['Leaf::fail@2'] },
  },
  'a private top-level def answers its own file alone, and before a shared one': {
    files: {
      'src/a/one.cr': `private def helper(x)
end
def from_one
  helper 1
end
`,
      'src/a/two.cr': `def from_two
  helper 1
end
`,
      'lib2/b/shared.cr': `def helper(x)
end
`,
    },
    reaches: { from_one: ['helper@1'], from_two: ['helper@1'] },
  },
  'a top-level local is no method: a bare name in a def, a type or a getter never means it (F3)': {
    files: {
      'src/a/leaf.cr': `options = 1
class Leaf < Root
  getter lazy : Int32 { options }
  def run
    options
  end
end
`,
      'lib2/b/root.cr': `class Root
  def options
    2
  end
end
`,
    },
    reaches: { 'Leaf::lazy': ['Root::options@2'], 'Leaf::run': ['Root::options@2'] },
  },
};

describe('Crystal picks the def the compiler runs (round 6)', () => {
  it.each(Object.entries(COMPILED))('%s', async (_name, { files, reaches, unknown = [] }) => {
    await calls(files, (callsOf) => {
      const wanted = { ...reaches, ...Object.fromEntries(unknown.map((caller) => [caller, []])) };
      expect(Object.fromEntries(Object.keys(wanted).map((caller) => [caller, callsOf(caller)]))).toEqual(wanted);
    });
  });

  it('links a private def in its own file', async () => {
    const { files } = COMPILED['a private top-level def answers its own file alone, and before a shared one']!;
    await calls(files, (_callsOf, cg) => {
      const target = (name: string): string[] => cg.getCallees(find(cg, name).id).map((c) => c.node.filePath);
      expect(target('from_one')).toEqual(['src/a/one.cr']);
      expect(target('from_two')).toEqual(['lib2/b/shared.cr']);
    });
  });

  it('links the abstract def where nothing else fits, and nothing where no def takes the call', async () => {
    await calls({
      'src/a/leaf.cr': `abstract class Shape
  abstract def area(scale)
  def report
    area 1
  end
  def broken
    area
  end
end
module Contract
  abstract def hook(x)
end
class Leaf
  include Contract
  def run
    hook 1
  end
  def short
    hook
  end
end
class Unrelated
  def hook
  end
  def area
  end
end
`,
    }, (callsOf) => {
      expect(callsOf('Shape::report')).toEqual(['Shape::area@2']);
      expect(callsOf('Leaf::run')).toEqual(['Contract::hook@11']);
      expect(callsOf('Shape::broken')).toEqual([]);
      expect(callsOf('Leaf::short')).toEqual([]);
    });
  });

  it('links a module\'s abstract def over the def the module itself includes, which no type with it runs', async () => {
    // Without `List#size`, Crystal: "abstract `def Sized#size()` must be implemented by List".
    await calls({
      'src/a/sized.cr': `module Counted
  def size
  end
  def total
  end
end
module Sized
  include Counted
  abstract def size
end
class List
  include Sized
  def size
  end
end
def size_of(sized : Sized)
  sized.size
end
def total_of(sized : Sized)
  sized.total
end
`,
    }, (callsOf) => {
      expect(callsOf('size_of')).toEqual(['Sized::size@9']);
      expect(callsOf('total_of')).toEqual(['Counted::total@4']);
    });
  });

  it('reads no header or arguments the parser could not: they never choose between two owners', async () => {
    await calls({
      'src/a/leaf.cr': `class Mid < Root
  def hook(x, {% if flag?(:a) %} @[Deprecated] {% end %} y = 1)
  end
end
class Leaf < Mid
  def run
    hook 1
  end
  def plain
    clear 1
  end
end
`,
      'lib2/b/root.cr': 'class Root\n  def hook(x)\n  end\n  def clear(x)\n  end\nend\n',
    }, (callsOf) => {
      expect(callsOf('Leaf::plain')).toEqual(['Root::clear@4']);
      expect(callsOf('Leaf::run')).not.toContain('Root::hook@2');
    });
  });

  it('links the getter over a setter written below it, and of a helper two programs define the nearer', async () => {
    await calls({
      'src/a.cr': `class Link
  getter port : Int32
  setter port : Int32
  def shown
    port
  end
end
`,
      'scripts/server.cr': 'def fixture(x)\nend\n',
      'spec/std/helper.cr': '\ndef fixture(x)\nend\n',
      'spec/std/io/file_spec.cr': 'fixture 1\n',
    }, (callsOf) => {
      expect(callsOf('Link::shown')).toEqual(['Link::port@2']);
      expect(callsOf('spec/std/io/file_spec.cr')).toEqual(['fixture@2']);
    });
  });

  it('keeps what a def takes out of its signature and out of search', async () => {
    await calls({ 'src/a.cr': 'class A\n  def hook(x : Int32, *, width = 1)\n  end\nend\n' }, (_callsOf, cg) => {
      expect(find(cg, 'A::hook').signature).toBe('def hook(x : Int32, *, width = 1)');
      expect(cg.searchNodes('takes')).toEqual([]);
    });
  });
});

describe('Crystal sync equals a full index when an ancestry changes (round 5: CR4-6, V4)', () => {
  const base: Record<string, string> = {
    'src/stores.cr': STORES,
    'src/types.cr': `class Base
  getter store : Store
end
class Alt
  getter store : Other
  def ping(x)
  end
end
module Pinger
  def ping(x)
  end
end
module Maker
  def kmake(x)
  end
end
module Top
  def tophelp(x)
  end
end
`,
    'src/mid.cr': 'class Mid < Base\nend\n',
    'src/leaf.cr': 'class Leaf < Mid\n  def go\n    store.put 1\n    ping 1\n  end\nend\n',
    'src/k.cr': 'class K\nend\n',
    'src/kk.cr': 'K.kmake 1\n',
    'src/box.cr': 'class Box\n  getter item : Store\nend\n',
    'src/usebox.cr': 'class Box\n  def m\n    item.put 1\n  end\nend\n',
    'src/setup.cr': 'x = 1\n',
    'src/top.cr': 'tophelp 1\n',
    'src/far.cr': 'class Far\n  def fit(x)\n  end\n  def sign(x)\n  end\nend\n',
    'src/near.cr': 'class Near < Far\n  def fit(x)\n    1\n  end\nend\n',
    'src/contract.cr': 'module Contract\n  def sign(x)\n  end\nend\n',
    'src/fits.cr': 'class Fits < Near\n  include Contract\n  def go\n    fit 1\n    sign 1\n  end\nend\n',
    'src/typed.cr': 'def typed(near : Near)\n  near.fit 1\nend\n',
  };
  const edits: Record<string, Record<string, string | null>> = {
    superclass: { 'src/mid.cr': 'class Mid < Alt\nend\n' },
    superclassDropped: { 'src/mid.cr': 'class Mid\nend\n' },
    include: { 'src/mid.cr': 'class Mid < Base\n  include Pinger\nend\n' },
    extend: { 'src/k.cr': 'class K\n  extend Maker\nend\n' },
    typeParameters: { 'src/box.cr': 'class Box(Store)\n  getter item : Store\nend\n' },
    topInclude: { 'src/setup.cr': 'include Top\nx = 1\n' },
    topIncludeFile: { 'src/setup2.cr': 'include Top\n' },
    fileDeleted: { 'src/mid.cr': null },
    // Each keeps every def on its line: what it takes is all that changes.
    parameters: { 'src/near.cr': 'class Near < Far\n  def fit(x, y)\n    1\n  end\nend\n' },
    restriction: { 'src/near.cr': 'class Near < Far\n  def fit(x : String)\n    1\n  end\nend\n' },
    block: { 'src/near.cr': 'class Near < Far\n  def fit(x, &)\n    1\n  end\nend\n' },
    blockByYield: { 'src/near.cr': 'class Near < Far\n  def fit(x)\n    yield\n  end\nend\n' },
    becomesAbstract: { 'src/contract.cr': 'module Contract\n  abstract def sign(x)\n\nend\n' },
  };
  const write = (root: string, files: Record<string, string | null>): void => {
    for (const [rel, src] of Object.entries(files)) {
      if (src === null) fs.rmSync(path.join(root, rel));
      else fs.writeFileSync(path.join(root, rel), src);
    }
  };
  const graph = (cg: CodeGraph): string[] => SYMBOL_KINDS.flatMap((k) => cg.getNodesByKind(k))
    .flatMap((n) => cg.getCallees(n.id).map((c) => `${n.filePath} ${n.qualifiedName} ${c.edge.kind} ${c.node.filePath} ${c.node.qualifiedName}@${c.node.startLine}`)).sort();
  const full = async (files: Record<string, string | null>): Promise<string[]> => {
    const made = await indexFiles(Object.fromEntries(Object.entries(files).filter((e): e is [string, string] => e[1] !== null)));
    const g = graph(made.cg);
    made.cg.close();
    fs.rmSync(made.root, { recursive: true, force: true });
    return g;
  };

  // One case an edit: each indexes three projects, and all in one ran past the timeout on a busy machine.
  it.each(Object.entries(edits))('for an edit and its revert: %s', async (_name, edit) => {
    const [before, after] = [await full(base), await full({ ...base, ...edit })];
    // The edit moves an edge in a file it doesn't touch, or the case shows nothing.
    const untouched = (g: string[]): string[] => g.filter((e) => !Object.keys(edit).some((f) => e.startsWith(`${f} `)));
    expect(untouched(after)).not.toEqual(untouched(before));
    const { cg, root } = await indexFiles(base);
    try {
      write(root, edit);
      await cg.sync();
      expect(graph(cg)).toEqual(after);
      write(root, Object.fromEntries(Object.keys(edit).map((f) => [f, base[f] ?? null])));
      await cg.sync();
      expect(graph(cg), 'reverted').toEqual(before);
    } finally {
      cg.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('re-opens nothing for a body-only edit, moved lines, or a new file that declares nothing', async () => {
    const { cg, root } = await indexFiles(base);
    const orchestrator = (cg as unknown as { orchestrator: { resurrectResolutionEdgesForLanguage(l: string): number } }).orchestrator;
    const reopened = vi.spyOn(orchestrator, 'resurrectResolutionEdgesForLanguage');
    const opened = (): number => reopened.mock.calls.filter((c) => c[0] === 'crystal').length;
    try {
      write(root, { 'src/leaf.cr': base['src/leaf.cr']!.replace('ping 1', 'ping 2\n    ping 3') });
      await cg.sync();
      write(root, { 'src/mid.cr': `# a note\n\n${base['src/mid.cr']}`, 'src/types.cr': `\n\n${base['src/types.cr']}` });
      await cg.sync();
      write(root, { 'src/run.cr': 'tophelp 2\n' });
      await cg.sync();
      expect(opened()).toBe(0);
      write(root, { 'src/mid.cr': 'class Mid < Alt\nend\n' });
      await cg.sync();
      expect(opened()).toBe(1);
    } finally {
      cg.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
