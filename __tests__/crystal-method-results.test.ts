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

async function index(files: Record<string, string>): Promise<{ cg: CodeGraph; root: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-crystal-made-'));
  for (const [rel, src] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), src);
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

interface Case { runs: string; links: string | null; code: string }

const LINKED: Record<string, Case> = {
  'a constant of another type': { runs: 'A::go', links: 'A::go', code: `class Conf
  INSTANCE = A.new
end
module App
  def self.conf
    # the one
    Conf::INSTANCE
  end
end
App.conf.go` },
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
  'the def without a block, beside one that yields': { runs: 'A::go', links: 'A::go', code: `module App
  X = A.new
  Y = B.new
  def self.conf(&)
    yield Y
  end
  def self.conf
    X
  end
end
App.conf.go` },
  'an inherited def reads its own type\'s constant': { runs: 'A::go', links: 'A::go', code: `class P
  X = A.new
  def self.conf
    X
  end
end
class Q < P
  X = B.new
end
Q.conf.go` },
  'the type\'s own constant, before an ancestor\'s and an outer one': { runs: 'A::go', links: 'A::go', code: `X = B.new
class Par
  X = B.new
end
class App < Par
  X = A.new
  def self.conf
    X
  end
end
App.conf.go` },
  'the nearer of two types of one name': { runs: 'A::go', links: 'A::go', code: `class Conf
  X = B.new
end
module App
  class Conf
    X = A.new
  end
  def self.conf
    Conf::X
  end
end
App.conf.go` },
  'a type an enclosing scope mixes in, before a top-level one': { runs: 'A::go', links: 'A::go', code: `class Conf
  X = B.new
end
module Mix
  class Conf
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
  'extend self': { runs: 'A::go', links: 'A::go', code: `module App
  extend self
  X = A.new
  def conf
    X
  end
end
App.conf.go` },
  'a module the type extends': { runs: 'B::go', links: 'B::go', code: `module Shared
  X = B.new
  def conf
    X
  end
end
module App
  extend Shared
  X = A.new
end
App.conf.go` },
  'an ensure': { runs: 'A::go', links: 'A::go', code: `module App
  X = A.new
  def self.conf
    X
  ensure
    B.new
  end
end
App.conf.go` },
  'a generic class, a struct, a new with a block': { runs: 'Bx::go, St::go, W::go', links: 'Bx::go, St::go, W::go', code: `class Bx(T)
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
module App
  X = Bx(Int32).new(1)
  Y = St.new
  Z = W.new { B.new }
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

const conf = (body: string, constants = 'X = A.new\n  Y = B.new'): string => `module App
  ${constants}
  def self.conf
    ${body}
  end
end
App.conf.go`;

const SILENT: Record<string, Case> = {
  'a class whose new is its own': { runs: 'B::go', links: null, code: `class C
  def self.new
    B.new
  end
  def go
  end
end
${conf('X', 'X = C.new')}` },
  'a class whose new is inherited': { runs: 'B::go', links: null, code: `class Base
  def self.new(x : Int32)
    B.new
  end
end
class C < Base
  def go
  end
end
${conf('X', 'X = C.new(1)')}` },
  'a class whose new is a macro': { runs: 'B::go', links: null, code: `class C
  macro new
    B.new
  end
  def go
  end
end
${conf('X', 'X = C.new')}` },
  'a module\'s new': { runs: 'B::go', links: null, code: `module Fac
  def self.new
    B.new
  end
  def go
  end
end
${conf('X', 'X = Fac.new')}` },
  'a declared return type, which Crystal only checks': { runs: 'Sub::go', links: null, code: `class Sub < A
  def go
  end
end
module App
  def self.conf : A
    Sub.new
  end
end
App.conf.go` },
  'a constant only macro code declares, beside an outer one': { runs: 'B::go', links: null, code: `X = A.new
module App
  {% if true %}
    X = B.new
  {% end %}
  def self.conf
    X
  end
end
App.conf.go` },
  'a constant an ancestor of the named type declares, beside an outer path': { runs: 'A::go', links: null, code: `class Conf
  X = B.new
end
module App
  class Base
    X = A.new
  end
  class Conf < Base
  end
  def self.conf
    Conf::X
  end
end
App.conf.go` },
  'a mixin\'s constant, beside a top-level one': { runs: 'B::go', links: null, code: `module Mix
  X = B.new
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
  'a rescue': { runs: 'B::go', links: null, code: conf('raise "x"\n    X\n  rescue\n    Y') },
  'a rescue after the constant alone': { runs: 'A::go', links: null, code: conf('X\n  rescue\n    Y') },
  'an early return': { runs: 'B::go', links: null, code: conf('return Y if ARGV.empty?\n    X') },
  'a def written again': { runs: 'B::go', links: null, code: `${conf('X').replace('\nApp.conf.go', '')}
module App
  def self.conf
    Y
  end
end
App.conf.go` },
  'a constant set to another, or to a class': { runs: 'A::go', links: null, code: conf('Z', 'X = A.new\n  Z = X') },
  'a new written on the class from outside': { runs: 'B::go', links: null, code: `class C
  def go
  end
end
def C.new
  B.new
end
${conf('X', 'X = C.new')}` },
  'a new written on the class inside another type': { runs: 'B::go', links: null, code: `class C
  def go
  end
end
module Oth
  def C.new
    B.new
  end
end
${conf('X', 'X = C.new')}` },
  'a new in an opening written from the top, class ::C': { runs: 'B::go', links: null, code: `class C
  def go
  end
end
module Oth
  class ::C
    def self.new
      B.new
    end
  end
end
${conf('X', 'X = C.new')}` },
  'the method written again from outside': { runs: 'B::go', links: null, code: `${conf('X').replace('\nApp.conf.go', '')}
def App.conf
  App::Y
end
App.conf.go` },
  'the method written again in module ::App': { runs: 'B::go', links: null, code: `${conf('X').replace('\nApp.conf.go', '')}
module Oth
  module ::App
    def self.conf
      Y
    end
  end
end
App.conf.go` },
  'a method written on another type': { runs: 'A::go', links: null, code: `class Oth
end
class Base
  X = A.new
  Y = B.new
  def self.conf
    X
  end
end
class Sub < Base
  Y = B.new
  def Oth.conf
    Y
  end
end
Sub.conf.go` },
  'a macro new from an included module': { runs: 'B::go', links: null, code: `module M
  macro new
    B.new
  end
end
class C
  include M
  def go
  end
end
${conf('X', 'X = C.new')}` },
  'a bare new, beside the program\'s': { runs: 'B::go', links: null, code: `macro new
  B.new
end
class C
  ONE = new
  def go
  end
  def self.conf
    ONE
  end
end
C.conf.go` },
  '::new, the program\'s': { runs: 'B::go', links: null, code: `def new
  B.new
end
class C
  ONE = ::new
  def go
  end
  def self.conf
    ONE
  end
end
C.conf.go` },
  'a superclass that is not in the index': { runs: 'unknown', links: null, code: `class C < Shard::Base
  def go
  end
end
${conf('X', 'X = C.new')}` },
  'a superclass that the enclosing scope inherits': { runs: 'B::go', links: null, code: `class Par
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
  'a method that returns Nil, whatever its body is': { runs: 'Nil::go', links: null, code: conf('X').replace('self.conf', 'self.conf : Nil') },
  'an enum member that hides the type': { runs: 'B::go', links: null, code: `class Red
  X = A.new
  def self.conf
    X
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
  'a call on what new made': { runs: 'A::go', links: null, code: conf('X', 'X = A.new.tap { }') },
};

describe('Crystal: a call on what a class method returns (fork #51)', () => {
  it.each(Object.entries(LINKED))('links %s', async (_name, { links, runs, code }) => {
    expect(links).toBe(runs);
    const { cg, root } = await index({ 'main.cr': `${TWO}${code}\n` });
    try {
      expect(goes(cg, 'main.cr').join(', ')).toBe(links);
    } finally {
      close(cg, root);
    }
  });

  it.each(Object.entries(SILENT))('stays silent for %s', async (_name, { code }) => {
    // The plain form beside it links, so silence isn't the rule being off.
    const { cg, root } = await index({ 'main.cr': `${TWO}${code}\n`, 'ok.cr': 'class Plain\n  def go\n  end\n  ONE = Plain.new\n  def self.one\n    ONE\n  end\nend\nPlain.one.go\n' });
    try {
      expect(goes(cg, 'main.cr')).toEqual([]);
      expect(goes(cg, 'ok.cr')).toEqual(['Plain::go']);
    } finally {
      close(cg, root);
    }
  });

  // Several files, where the compiler's answer hangs on which is loaded, or on whose private class it is.
  const PRIVATE = 'private class Impl\n  def go\n  end\nend\n';
  it.each(Object.entries({
    'a private class and its namesake in another file': {
      'a.cr': PRIVATE, 'app.cr': `${PRIVATE}module App\n  I = Impl.new\n  def self.conf\n    I\n  end\nend\n`,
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

  it('links a private class one file has, and a def written on the type it sits in', async () => {
    const { cg, root } = await index({ 'app.cr': `${PRIVATE}module App\n  I = Impl.new\n  def App.conf\n    I\n  end\nend\n`, 'x.cr': 'App.conf.go\n' });
    try {
      expect(goes(cg, 'x.cr')).toEqual(['Impl::go']);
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
    'types.cr': TWO,
    'conf.cr': 'class Conf\n  X = A.new\n  Y = B.new\nend\n',
    'app.cr': 'module App\n  def self.conf\n    Conf::X\n  end\nend\n',
    'use.cr': 'App.conf.go\n',
  };
  // Each keeps every declaration on its line, and leaves the calling file alone.
  const edits: Record<string, [Record<string, string>, string[]]> = {
    'the body': [{ 'app.cr': base['app.cr']!.replace('Conf::X', 'Conf::Y') }, ['B::go']],
    'the constant': [{ 'conf.cr': base['conf.cr']!.replace('X = A.new', 'X = B.new') }, ['B::go']],
    'a new of its own': [{ 'types.cr': `${TWO}class A\n  def self.new\n    B.new\n  end\nend\n` }, []],
    'a body that is no constant': [{ 'app.cr': base['app.cr']!.replace('Conf::X', '[Conf::X].first') }, []],
  };
  it.each(Object.entries(edits))('%s', async (_name, [edit, after]) => {
    const { cg, root } = await index(base);
    try {
      expect(goes(cg, 'use.cr')).toEqual(['A::go']);
      const full = await index({ ...base, ...edit });
      expect(goes(full.cg, 'use.cr')).toEqual(after);
      close(full.cg, full.root);
      for (const [f, src] of Object.entries(edit)) fs.writeFileSync(path.join(root, f), src);
      await cg.sync();
      expect(goes(cg, 'use.cr')).toEqual(after);
      for (const f of Object.keys(edit)) fs.writeFileSync(path.join(root, f), base[f]!);
      await cg.sync();
      expect(goes(cg, 'use.cr'), 'reverted').toEqual(['A::go']);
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
