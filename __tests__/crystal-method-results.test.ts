/**
 * A Crystal call on what a class method returns, `App.conf.go`, where the
 * method's body is a constant its type sets to `T.new` (fork #51). Each program
 * was run by Crystal 1.18.2, and `runs` is the method it ran. `links` is the
 * edge: that same method, or null where the rule stays silent. Never another.
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { crystalTakesRecord, readCrystalResult, readCrystalTakes } from '../src/extraction/crystal-call-record';

const TWO = `class A
  def go
  end
end
class B
  def go
  end
end
`;
/** The two in a type's body. */
const AB = TWO.replace(/^(?=.)/gm, '  ').slice(2).trimEnd();

async function index(files: Record<string, string>): Promise<{ cg: CodeGraph; root: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-crystal-made-'));
  for (const [rel, src] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), src);
  }
  const cg = CodeGraph.initSync(root);
  await cg.indexAll();
  cg.resolveReferences();
  return { cg, root };
}

/** What the code of `file` calls named `go`. */
function goes(cg: CodeGraph, file: string): string[] {
  return (['file', 'method', 'function'] as const).flatMap((k) => cg.getNodesByKind(k)).filter((n) => n.filePath === file)
    .flatMap((n) => cg.getCallees(n.id)).filter((c) => c.edge.kind === 'calls' && c.node.name === 'go').map((c) => c.node.qualifiedName).sort();
}

function close(cg: CodeGraph, root: string): void {
  cg.close();
  fs.rmSync(root, { recursive: true, force: true });
}

/** `everywhere`: the method is unsure on every type, so nothing else is made by `new` either. */
interface Case { runs: string; links: string | null; code: string; everywhere?: true }

/** A module that keeps one of its classes'. */
const conf = (body: string, constants = 'X = A.new\n  Y = B.new'): string => `module App
  ${AB}
  ${constants}
  def self.conf
    ${body}
  end
end
App.conf.go`;

/** The class or module `path`, reopened to keep its own instance. */
const one = (path: string, made = `${path}.new`, kind = 'class'): string => `${kind} ${path}
  ONE = ${made}
  def self.conf
    ONE
  end
end
${path}.conf.go`;

/** `class C` with a `go`, and `body` in it. */
const C = (body = '', head = 'class C'): string => `${head}
  ${body ? `${body}\n  ` : ''}def go
  end
end
`;
const NEW_B = 'def self.new\n    B.new\n  end';

const LINKED: Record<string, Case> = {
  'a constant the type keeps': { runs: 'App::A::go', links: 'App::A::go', code: conf('# the one\n    X') },
  'a constant of a class in the type': { runs: 'App::Conf::go', links: 'App::Conf::go', code: `module App
  class Conf
    INSTANCE = Conf.new
    def go
    end
  end
  def self.conf
    Conf::INSTANCE
  end
end
App.conf.go` },
  'a class named by its whole path': { runs: 'App::A::go', links: 'App::A::go', code: conf('App::X', 'X = App::A.new').replace('self.conf', 'self.conf : App::A') },
  'a bare new, inherited by a subclass that has its own': { runs: 'P::go', links: 'P::go', code: `class P
  ONE = new
  def go
  end
  def self.conf
    ONE
  end
end
class Q < P
  def go
  end
end
Q.conf.go` },
  'the def without a block, beside one that yields': { runs: 'App::A::go', links: 'App::A::go', code: `module App
  def self.conf(&)
    yield Y
  end
end
${conf('X')}` },
  'an inherited def reads its own type\'s constant': { runs: 'P::A::go', links: 'P::A::go', code: `class P
  ${AB}
  X = A.new
  def self.conf
    X
  end
end
class Q < P
  X = B.new
end
Q.conf.go` },
  'the type\'s own constant, before an ancestor\'s and an outer one': { runs: 'App::A::go', links: 'App::A::go', code: `X = 1
class Par
  X = 2
end
class App < Par
  ${AB}
  X = A.new
  def self.conf
    X
  end
end
App.conf.go` },
  'a type under a namespace nothing else declares': { runs: 'Kem::Conf::go', links: 'Kem::Conf::go', code: `class Kem::Conf
  ONE = new
  def go
  end
  def self.conf
    ONE
  end
end
Kem::Conf.conf.go` },
  'a type and a value of another enum with one name': { runs: 'App::A::go', links: 'App::A::go', code: `enum Lang
  App
  Go
end
${conf('X')}` },
  'a new written on a type of the name of an alias elsewhere': { runs: 'App::A::go', links: 'App::A::go', code: `struct Note
end
def Note.new(text : String)
  new
end
module Other
  alias Note = String
end
${conf('X')}` },
  'an instance method named new': { runs: 'C::go', links: 'C::go', code: `${C('def new\n  end')}${one('C')}` },
  'extend self': { runs: 'App::A::go', links: 'App::A::go', code: conf('X').replace('self.conf', 'conf').replace('module App', 'module App\n  extend self') },
  'a module the type extends': { runs: 'Shared::B::go', links: 'Shared::B::go', code: `module Shared
  ${AB}
  X = B.new
  def conf
    X
  end
end
module App
  extend Shared
  X = 1
end
App.conf.go` },
  'a method declared to return self, or a generic class': { runs: 'Bx::go, Conf::go', links: 'Bx::go, Conf::go', code: `class Conf
  ONE = new
  def go
  end
  def self.one : self
    ONE
  end
end
class Bx(T)
  ONE = Bx(Int32).new
  def go
  end
  def self.one : Bx(Int32)
    ONE
  end
end
Bx.one.go
Conf.one.go` },
  'an inheriting class under a namespace nothing declares': { runs: 'Kem::Conf::go', links: 'Kem::Conf::go', code: `class Root
end
${C('', 'class Kem::Conf < Root')}${one('Kem::Conf')}` },
  'a call in an enum, and in a class of the last name of one': { runs: 'C::go, C::go', links: 'C::go, C::go', code: `${C()}${one('C').replace('\nC.conf.go', '')}
enum Kind
  Red
  def t
    C.conf.go
  end
end
module Oth
  class Kind
    def t
      C.conf.go
    end
  end
end
Kind::Red.t
Oth::Kind.new.t` },
  'an ensure': { runs: 'App::A::go', links: 'App::A::go', code: conf('X\n  ensure\n    B.new') },
  'a generic class, a struct, a new with a block': { runs: 'App::Bx::go, App::St::go, App::W::go', links: 'App::Bx::go, App::St::go, App::W::go', code: `module App
  class Bx(T)
    def initialize(@v : T)
    end
    def go
    end
  end
  struct St
    def go
    end
  end
  class W
    def initialize(&)
      yield
    end
    def go
    end
  end
  X = Bx(Int32).new(1)
  Y = St.new
  Z = W.new { 1 }
  def self.x
    X
  end
  def self.y
    Y
  end
  def self.z
    Z
  end
end
App.x.go
App.y.go
App.z.go` },
};

const SILENT: Record<string, Case> = {
  'a class declared elsewhere: a library\'s superclass may declare one of its name': { runs: 'no go: it is an IO::Memory', links: null, code: `class Memory
  def go
  end
end
class App < IO
  X = Memory.new
  def self.conf
    X
  end
  def read(slice : Bytes)
    0
  end
  def write(slice : Bytes) : Nil
  end
end
App.conf.go` },
  'a class whose new is its own': { runs: 'B::go', links: null, code: `${TWO}${C(NEW_B)}${one('C')}` },
  'a class whose new is inherited': { runs: 'B::go', links: null, code: `${TWO}class Base
  def self.new(x : Int32)
    B.new
  end
end
${C('', 'class C < Base')}${one('C', 'C.new(1)')}` },
  'a class whose new is a macro': { runs: 'B::go', links: null, code: `${TWO}${C('macro new\n    B.new\n  end')}${one('C')}` },
  'a module\'s new': { runs: 'B::go', links: null, code: `${TWO}${C(NEW_B, 'module Fac')}${one('Fac', 'Fac.new', 'module')}` },
  'a declared return type, which Crystal only checks': { runs: 'App::Sub::go', links: null, code: conf('Sub.new', 'class Sub < A\n    def go\n    end\n  end').replace('self.conf', 'self.conf : A') },
  'a constant only macro code declares, beside an outer one': { runs: 'App::B::go', links: null, code: `${conf('X', '{% if true %}\n    X = B.new\n  {% end %}')}
X = App::A.new` },
  'a constant an ancestor of the named type declares': { runs: 'App::Base::A::go', links: null, code: `module App
  class Base
    class A
      def go
      end
    end
    X = A.new
  end
  class Conf < Base
  end
  def self.conf
    Conf::X
  end
end
App.conf.go` },
  'a mixin\'s constant, beside a top-level one': { runs: 'Mix::B::go', links: null, code: `module Mix
  class B
    def go
    end
  end
  X = B.new
end
class A
  def go
  end
end
X = A.new
module Out
  include Mix
  class App
    def self.conf
      X
    end
  end
end
Out::App.conf.go` },
  'a rescue': { runs: 'App::B::go', links: null, code: conf('raise "x"\n    X\n  rescue\n    Y') },
  'a rescue after the constant alone': { runs: 'App::A::go', links: null, code: conf('X\n  rescue\n    Y') },
  'an early return': { runs: 'App::B::go', links: null, code: conf('return Y if ARGV.empty?\n    X') },
  'a def written again': { runs: 'App::B::go', links: null, code: `${conf('X').replace('\nApp.conf.go', '')}
module App
  def self.conf
    Y
  end
end
App.conf.go` },
  'a constant set to another, or to a class': { runs: 'App::A::go', links: null, code: conf('Z', 'X = A.new\n  Z = X') },
  'a new written on the class from outside': { runs: 'B::go', links: null, code: `${TWO}${C()}def C.new
  B.new
end
${one('C')}` },
  'a new written on the class inside another type': { runs: 'B::go', links: null, code: `${TWO}${C()}module Oth
  def C.new
    B.new
  end
end
${one('C')}` },
  'a new in an opening written from the top, class ::C': { runs: 'B::go', links: null, code: `${TWO}${C()}module Oth
  class ::C
    def self.new
      B.new
    end
  end
end
${one('C')}` },
  'the method written again from outside': { runs: 'App::B::go', links: null, code: `${conf('X').replace('\nApp.conf.go', '')}
def App.conf
  App::Y
end
App.conf.go` },
  'the method written again in module ::App': { runs: 'App::B::go', links: null, code: `${conf('X').replace('\nApp.conf.go', '')}
module Oth
  module ::App
    def self.conf
      Y
    end
  end
end
App.conf.go` },
  'a method written on another type': { runs: 'Base::A::go', links: null, code: `class Oth
end
class Base
  ${AB}
  X = A.new
  def self.conf
    X
  end
end
class Sub < Base
  class D
    def go
    end
  end
  X = D.new
  def Oth.conf
    X
  end
end
Sub.conf.go` },
  'a macro new from an included module': { runs: 'B::go', links: null, code: `${TWO}module M
  macro new
    B.new
  end
end
${C('include M')}${one('C')}` },
  'a bare new, beside the program\'s': { runs: 'C::go', links: null, code: `${TWO}macro new
  B.new
end
${C()}${one('C', 'new')}` },
  '::new, the program\'s': { runs: 'B::go', links: null, code: `${TWO}def new
  B.new
end
${C()}${one('C', '::new')}` },
  'a superclass that is not in the index': { runs: 'whatever its new makes', links: null, code: `${C('', 'class C < Shard::Base')}${one('C')}` },
  'a superclass that the enclosing scope inherits': { runs: 'B::go', links: null, code: `${TWO}class Par
  class Base
    def self.new
      B.new
    end
  end
end
class Outer < Par
  class C < Base
    def go
    end
  end
  X = C.new
  def self.conf
    X
  end
end
Outer.conf.go` },
  'a superclass that a library around it may declare': { runs: 'no go: it is an IO::Memory', links: null, code: `class Memory
  def go
  end
end
class Srv < IO
  class C < Memory
  end
  X = C.new
  def self.conf
    X
  end
  def read(slice : Bytes)
    0
  end
  def write(slice : Bytes) : Nil
  end
end
Srv.conf.go` },
  'a method that returns Nil, whatever its body is': { runs: 'no go: it is nil', links: null, code: conf('X').replace('self.conf', 'self.conf : Nil') },
  'a method that returns Nil, written otherwise': { runs: 'no go: it is nil', links: null, code: conf('X').replace('self.conf', 'self.conf : Nil?') },
  'a method declared to return an alias, which may be Nil': { runs: 'no go: it is nil', links: null, code: `alias N = Nil
${conf('X').replace('self.conf', 'self.conf : N')}` },
  'a type parameter of the method': { runs: 'K2::Bz::go', links: null, code: `class K2
  class Bz
    def go
    end
  end
  X = Bz.new
end
module App
  class K
    class Az
      def go
      end
    end
    X = Az.new
  end
  def self.conf(x : K = K2.new) forall K
    K::X
  end
end
App.conf.go` },
  'a break in the block given to new': { runs: 'App::B::go', links: null, code: conf('X', 'X = A.new { break B.new }').replace('def go', 'def initialize(&)\n      yield\n    end\n    def go') },
  'a superclass that a library two types out may declare': { runs: 'no go: it is an IO::Memory', links: null, code: `class Memory
  def go
  end
end
class Srv < IO
  module App
    class C < Memory
    end
    X = C.new
    def self.conf
      X
    end
  end
  def read(slice : Bytes)
    0
  end
  def write(slice : Bytes) : Nil
  end
end
Srv::App.conf.go` },
  'an enum member that hides the type': { runs: 'B::go', links: null, code: `class Red
  class A
    def go
    end
  end
  X = A.new
  def self.conf
    X
  end
end
class B
  def go
  end
end
enum Color
  Red
  Blue
  def conf
    B.new
  end
  def t
    Red.conf.go
  end
end
Color::Red.t` },
  'a value that Flags adds and that hides the type': { runs: 'B::go', links: null, code: `class All
  class A
    def go
    end
  end
  X = A.new
  def self.conf
    X
  end
end
class B
  def go
  end
end
@[Flags]
enum Kind
  One
  Two
  def conf
    B.new
  end
  def self.run
    All.conf.go
  end
end
Kind.run` },
  'the nearer of two types of one name': { runs: 'App::Conf::A::go', links: null, code: `class Conf
  X = 1
end
module App
  class Conf
    class A
      def go
      end
    end
    X = A.new
  end
  def self.conf
    Conf::X
  end
end
App.conf.go` },
  'a type an enclosing scope mixes in': { runs: 'Mix::Conf::A::go', links: null, code: `module Mix
  class Conf
    class A
      def go
      end
    end
    X = A.new
  end
end
module Out
  include Mix
  class App
    def self.conf
      Conf::X
    end
  end
end
Out::App.conf.go` },
  'a new in a class of the same path inside another type': { runs: 'Ns::C::go', links: null, code: `${TWO}module Ns
  class C
    def go
    end
  end
end
module Oth
  class Ns::C
    def self.new
      B.new
    end
  end
end
${one('Ns::C')}` },
  'a new in a type inside module ::Ns': { runs: 'B::go', links: null, code: `${TWO}module Ns
  class C
    def go
    end
  end
end
module Oth
  module ::Ns
    class C
      def self.new
        B.new
      end
    end
  end
end
${one('Ns::C')}` },
  'a new written through an alias': { runs: 'B::go', links: null, everywhere: true, code: `${TWO}${C()}alias C2 = C
def C2.new
  B.new
end
${one('C')}` },
  'a new written through an alias that the program mixes in': { runs: 'B::go', links: null, everywhere: true, code: `${TWO}${C()}module Mix
  alias C2 = C
end
include Mix
def C2.new
  B.new
end
${one('C')}` },
  'a new in a class reopened through an alias as class ::C2': { runs: 'B::go', links: null, everywhere: true, code: `${TWO}${C()}alias C2 = C
module Oth
  class ::C2
    def self.new
      B.new
    end
  end
end
${one('C')}` },
  'a method declared to return a type parameter, which may be Nil': { runs: 'no go: it is nil', links: null, code: `class App(T)
  ${AB}
  X = A.new
  def self.conf : T
    X
  end
end
class Sub < App(Nil)
end
Sub.conf.go` },
  'a superclass that a library may declare, one step up': { runs: 'no go: it is an IO::Memory', links: null, code: `class Memory
  def go
  end
end
class Srv < IO
  class Base < Memory
  end
  def read(slice : Bytes)
    0
  end
  def write(slice : Bytes) : Nil
  end
end
class C < Srv::Base
end
${one('C')}` },
  'a superclass that a library\'s namespace may declare': { runs: 'no go: it is an HTTP::Client', links: null, code: `require "http/client"
class Client
  def go
  end
end
module HTTP
  class Kit
    class C < Client
    end
    X = C.new("localhost")
    def self.conf
      X
    end
  end
end
HTTP::Kit.conf.go` },
  'a method written on a library\'s type of the same name': { runs: 'Base::A::go', links: null, code: `require "http/client"
class Base
  ${AB}
  X = A.new
  def self.conf
    X
  end
end
module Kit
  class Client < Base
    class D
      def go
      end
    end
    X = D.new
    def HTTP::Client.conf
      X
    end
  end
end
Kit::Client.conf.go` },
  'a new in a class reopened through an alias': { runs: 'B::go', links: null, everywhere: true, code: `${TWO}${C()}alias C2 = C
class C2
  def self.new
    B.new
  end
end
${one('C')}` },
  'a method in a class reopened through an alias': { runs: 'C::go', links: null, everywhere: true, code: `${TWO}class C < A
end
alias C2 = C
class C2
  def go
  end
end
${one('C')}` },
  'a macro of the method\'s name, included through an alias': { runs: 'B::go', links: null, code: `class B
  def go
  end
end
module Mix
  macro conf
    B.new
  end
end
alias Mx = Mix
class Base
  class A
    def go
    end
  end
  X = A.new
  def self.conf
    X
  end
end
class App < Base
  include Mx
end
App.conf.go` },
  'a superclass that the enclosing type\'s parent hides': { runs: 'B::go', links: null, code: `${TWO}class Base
end
class Par
  class Base
    def self.new
      B.new
    end
  end
end
class Outer < Par
  class C < Base
    def go
    end
  end
  X = C.new
  def self.conf
    X
  end
end
Outer.conf.go` },
  'a superclass that an alias names': { runs: 'B::go', links: null, code: `${TWO}class Base
end
class Maker
  def self.new
    B.new
  end
end
module App
  alias Base = Maker
  class C < Base
    def go
    end
  end
  X = C.new
  def self.conf
    X
  end
end
App.conf.go` },
  'a superclass declared again after its use': { runs: 'B::go', links: null, code: `${TWO}class Base
  def self.new
    B.new
  end
end
module App
  class C < Base
    def go
    end
  end
  class Base
  end
  X = C.new
  def self.conf
    X
  end
end
App.conf.go` },
  'an included module opened as module ::M': { runs: 'B::go', links: null, code: `${TWO}module M
end
module Oth
  module ::M
    macro new
      B.new
    end
  end
end
${C('include M')}${one('C')}` },
  'a method written on a type nested in its namesake': { runs: 'Base::A::go', links: null, code: `class Base
  ${AB}
  X = A.new
  def self.conf
    X
  end
end
class App < Base
  class D
    def go
    end
  end
  Y = D.new
  class App
  end
  def App.conf
    Y
  end
end
App.conf.go` },
  'a call on what new made': { runs: 'App::A::go', links: null, code: conf('X', 'X = A.new.tap { }') },
};

describe('Crystal: a call on what a class method returns (fork #51)', () => {
  it.each(Object.entries(LINKED))('links %s', async (_name, { links, runs, code }) => {
    expect(links).toBe(runs);
    const { cg, root } = await index({ 'main.cr': `${code}\n` });
    try {
      expect(goes(cg, 'main.cr').join(', ')).toBe(links);
    } finally {
      close(cg, root);
    }
  });

  it.each(Object.entries(SILENT))('stays silent for %s', async (_name, { code, everywhere }) => {
    // The plain form beside it links, so silence isn't the rule being off.
    const { cg, root } = await index({ 'main.cr': `${code}\n`, 'ok.cr': 'class Plain\n  def go\n  end\n  ONE = Plain.new\n  def self.one\n    ONE\n  end\nend\nPlain.one.go\n' });
    try {
      expect(goes(cg, 'main.cr')).toEqual([]);
      expect(goes(cg, 'ok.cr')).toEqual(everywhere ? [] : ['Plain::go']);
    } finally {
      close(cg, root);
    }
  });

  // Several files, where the compiler's answer hangs on which is loaded, or on whose private class it is.
  const PRIVATE = 'private class Impl\n  def go\n  end\nend\n';
  it.each(Object.entries({
    'a private class and its namesake in another file': {
      'a.cr': PRIVATE, 'app.cr': `${PRIVATE}class App < Impl\n  I = App.new\n  def self.conf\n    I\n  end\nend\n`,
    },
    'a private class and its namesake in a later file': {
      'app.cr': `${PRIVATE}class App < Impl\n  I = App.new\n  def self.conf\n    I\n  end\nend\n`, 'z.cr': PRIVATE,
    },
    'a private module and its namesake in another file': {
      'a.cr': 'private module Impl\n  class Conf\n    def go\n    end\n  end\nend\n',
      'app.cr': 'private module Impl\n  class Conf\n    def go\n    end\n  end\nend\nclass App < Impl::Conf\n  I = App.new\n  def self.conf\n    I\n  end\nend\n',
    },
    'another file\'s private class of a library\'s name': {
      'a.cr': 'private class Deque\n  def go\n  end\nend\n', 'app.cr': 'module App\n  I = Deque(Int32).new\n  def self.conf\n    I\n  end\nend\n',
    },
    'a superclass that is another file\'s private class, or a library\'s of its name': {
      'a.cr': 'private class Mutex\n  def go\n  end\nend\nclass App\nend\n',
      'b.cr': 'class App < Mutex\n  I = App.new\n  def self.conf\n    I\n  end\nend\n',
    },
    'a bare new, beside a private one in its file and not in its class\'s first': {
      'a.cr': 'class App\n  def go\n  end\nend\nclass B\n  def go\n  end\nend\n',
      'b.cr': 'private def new(x)\n  B.new\nend\nclass App\n  ONE = new(1)\n  def self.conf\n    ONE\n  end\nend\n',
    },
    'a type two files each mix in': {
      'ab.cr': TWO, 'mix.cr': 'module M1\n  class Conf\n    X = A.new\n  end\nend\nmodule M2\n  class Conf\n    X = B.new\n  end\nend\n',
      'one.cr': 'module App\n  include M1\nend\n', 'two.cr': 'module App\n  include M2\nend\n',
      'app.cr': 'module App\n  def self.conf\n    Conf::X\n  end\nend\n',
    },
  }))('stays silent for %s', async (_name, files) => {
    const { cg, root } = await index({ ...files as Record<string, string>, 'x.cr': 'App.conf.go\n' });
    try {
      expect(goes(cg, 'x.cr')).toEqual([]);
    } finally {
      close(cg, root);
    }
  });

  it.each(Object.entries({
    'a private class, and a def written on the type it sits in': ['App::Impl::go', {
      'app.cr': 'module App\n  private class Impl\n    def go\n    end\n  end\n  I = Impl.new\n  def App.conf\n    I\n  end\nend\n',
    }],
    'a superclass private to the file that names it, whichever file comes first': ['Par::go', {
      'aa.cr': 'class App\n  def z\n  end\nend\n',
      'zz.cr': 'private class Par\n  def go\n  end\nend\nclass App < Par\n  I = App.new\n  def self.conf\n    I\n  end\nend\n',
    }],
    'a private class whose base in another file has a superclass': ['Base::go', {
      'base.cr': 'class Root\nend\nclass Base < Root\n  def go\n  end\nend\n',
      'impl.cr': 'private class Impl < Base\nend\nclass App < Impl\n  I = App.new\n  def self.conf\n    I\n  end\nend\n',
    }],
    'a class, beside a private alias and another file\'s private class of one name': ['App::A::go', {
      'a.cr': 'private alias Impl = Int32\n', 'b.cr': 'private class Impl\nend\n', 'app.cr': `${conf('X').replace('\nApp.conf.go', '')}\n`,
    }],
    'production that a spec reopens or has the names of': ['App::A::go', {
      'app.cr': `${conf('X').replace('\nApp.conf.go', '')}\n`,
      'spec/a_spec.cr': 'private class A\nend\nmodule ::App\n  class A\n    def self.new\n      1\n    end\n  end\nend\ndef App.conf\n  1\nend\nalias A2 = App::A\nclass A2\nend\n',
      'spec/b_spec.cr': 'class Box(A)\nend\nenum App\n  A\nend\n',
    }],
  }))('links %s', async (_name, [links, files]) => {
    const { cg, root } = await index({ ...files as Record<string, string>, 'x.cr': 'App.conf.go\n' });
    try {
      expect(goes(cg, 'x.cr')).toEqual([links]);
    } finally {
      close(cg, root);
    }
  });

  it('takes the overload the call fits, and no method the class lacks', async () => {
    const { cg, root } = await index({ 'main.cr': `class C
  ONE = new
  def go(x)
  end
  def go
  end
  def self.one
    ONE
  end
end
class D
  def other
  end
end
C.one.go
C.one.other
` });
    try {
      const file = cg.getNodesByKind('file')[0]!;
      const called = cg.getCallees(file.id).filter((c) => c.edge.kind === 'calls').map((c) => `${c.node.qualifiedName}@${c.node.startLine}`);
      expect(called.sort()).toEqual(['C::go@5', 'C::one@7']);
    } finally {
      close(cg, root);
    }
  });

  it('keeps the result out of what a def takes', () => {
    const takes = readCrystalTakes(['crystal:takes', 'b', 'x:Int32', '=y']);
    const record = crystalTakesRecord(takes, '::Conf::X');
    expect(readCrystalTakes(record)).toEqual(takes);
    expect(readCrystalResult(record)).toBe('::Conf::X');
    expect(readCrystalResult(crystalTakesRecord(takes, null))).toBeNull();
  });
});

describe('Crystal: a sync equals a full index when a method\'s result changes (fork #51)', () => {
  const base: Record<string, string> = {
    'types.cr': TWO.replace(/^class /gm, 'class App::Conf::'),
    'conf.cr': 'class App::Conf\n  X = A.new\n  Y = B.new\nend\n',
    'app.cr': 'module App\n  def self.conf\n    Conf::X\n  end\nend\n',
    'use.cr': 'App.conf.go\n',
  };
  // Each keeps every declaration on its line, and leaves the calling file alone.
  const edits: Record<string, [Record<string, string>, string[]]> = {
    'the body': [{ 'app.cr': base['app.cr']!.replace('Conf::X', 'Conf::Y') }, ['App::Conf::B::go']],
    'the constant': [{ 'conf.cr': base['conf.cr']!.replace('X = A.new', 'X = B.new') }, ['App::Conf::B::go']],
    'a new of its own': [{ 'types.cr': `${base['types.cr']}class App::Conf::A\n  def self.new\n    B.new\n  end\nend\n` }, []],
    'a body that is no constant': [{ 'app.cr': base['app.cr']!.replace('Conf::X', '[Conf::X].first') }, []],
  };
  it.each(Object.entries(edits))('%s', async (_name, [edit, after]) => {
    const { cg, root } = await index(base);
    try {
      expect(goes(cg, 'use.cr')).toEqual(['App::Conf::A::go']);
      const full = await index({ ...base, ...edit });
      expect(goes(full.cg, 'use.cr')).toEqual(after);
      close(full.cg, full.root);
      for (const [f, src] of Object.entries(edit)) fs.writeFileSync(path.join(root, f), src);
      await cg.sync();
      expect(goes(cg, 'use.cr')).toEqual(after);
      for (const f of Object.keys(edit)) fs.writeFileSync(path.join(root, f), base[f]!);
      await cg.sync();
      expect(goes(cg, 'use.cr'), 'reverted').toEqual(['App::Conf::A::go']);
    } finally {
      close(cg, root);
    }
  });

  it('re-opens nothing for a body that gives no result before or after', async () => {
    const files = { ...base, 'work.cr': 'module Work\n  def self.run\n    1\n  end\nend\n' };
    const { cg, root } = await index(files);
    const orchestrator = (cg as unknown as { orchestrator: { resurrectResolutionEdgesForLanguage(l: string): number } }).orchestrator;
    const reopened = vi.spyOn(orchestrator, 'resurrectResolutionEdgesForLanguage');
    try {
      fs.writeFileSync(path.join(root, 'work.cr'), files['work.cr'].replace('1', '2 + 3'));
      await cg.sync();
      expect(reopened.mock.calls.filter((c) => c[0] === 'crystal')).toEqual([]);
    } finally {
      close(cg, root);
    }
  });
});
