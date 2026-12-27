/**
 * A nested class is `Outer.Inner` to every file but those that declare it,
 * import it or inherit it. Its simple name used to stop the lookup of the
 * top-level type of that name wherever it was written, so commons-text's
 * `matcher.isMatch(…)`, on the `StringMatcher` of the file's own package,
 * reached the private `StrMatcher.StringMatcher` of another. Every expected
 * method below is the one the JVM ran.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

/** A class with one method, `name`, that calls `hit` on a `Matcher`. */
const caller = (pkg: string, cls: string, name: string, imports = '', body = '', header = ''): string =>
  `package ${pkg};\n\n${imports}\npublic class ${cls}${header} {\n${body}    static void ${name}(final Matcher m) { m.hit(new char[0], 1); }\n}\n`;

const FILES: Record<string, string> = {
  'src/p/m/Matcher.java': 'package p.m;\n\npublic interface Matcher {\n    default void hit(char[] s, int at) {}\n    static void make() {}\n}\n',
  'src/p/Old.java': `package p;

public class Old {
    public static class Matcher extends Old {
        public static void make() {}
        public void hit(char[] s, int at) {}
    }
    public void hit(char[] s, int at) {}
}
`,
  'src/p/Outer.java': 'package p;\n\npublic interface Outer {\n    class Matcher {\n        public void hit(char[] s, int at) {}\n    }\n}\n',
  'src/p/Factory.java': 'package p;\n\nimport p.Old.Matcher;\n\npublic class Factory {\n    public Matcher held = new Matcher();\n    public static Matcher make() { return new Matcher(); }\n}\n',
  'src/p/m/Use.java': caller('p.m', 'Use', 'samePackage'),
  // A class of the file that implements the type doesn't inherit its name.
  'src/p/m/UseBeside.java': caller('p.m', 'UseBeside', 'besideAnImplementer', '', '    static class Impl implements Matcher {}\n'),
  // A class of the file another one extends is not followed again.
  'src/p/m/Family.java': caller('p.m', 'Family', 'family', '', '    static class Leaf extends Family {}\n', ' implements Matcher'),
  'src/p/other/ByImport.java': caller('p.other', 'ByImport', 'imported', 'import p.m.Matcher;\n'),
  'src/p/other/ByStar.java': caller('p.other', 'ByStar', 'onDemand', 'import p.m.*;\n'),
  'src/p/m/Inherits.java': caller('p.m', 'Inherits', 'inherited', 'import p.Old;\n', '', ' extends Old'),
  // A supertype written `Old.Matcher` still leads to `Old`, which nests it.
  'src/p/m/InheritsItself.java': caller('p.m', 'InheritsItself', 'throughItself', 'import p.Old;\n', '', ' extends Old.Matcher'),
  'src/p/m/Anon.java': 'package p.m;\n\nimport p.Old;\n\npublic class Anon {\n    Object made = new Old() {\n        void anonymous(Matcher m) { m.hit(new char[0], 1); }\n    };\n}\n',
  'src/p/m/En.java': 'package p.m;\n\nimport p.Outer;\n\npublic enum En implements Outer {\n    A;\n    static void inEnum(Matcher m) { m.hit(new char[0], 1); }\n}\n',
  'src/p/m/OneLine.java': 'package p.m;\n\npublic class OneLine { static class In extends p.Old { static void oneLine(Matcher m) { m.hit(new char[0], 1); } } }\n',
  'src/p/Sub.java': 'package p;\n\npublic class Sub extends Old {\n}\n',
  'src/p/m/ByStatic.java': 'package p.m;\n\nimport static p.Sub.Matcher;\n\npublic class ByStatic {\n    static void staticImport() { Matcher.make(); }\n}\n',
  // Six levels up.
  ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`src/p/Deep${n}.java`, `package p;\n\npublic class Deep${n} extends ${n === 1 ? 'Old' : `Deep${n - 1}`} {\n}\n`])),
  'src/p/m/FarDown.java': caller('p.m', 'FarDown', 'farDown', 'import p.Deep6;\n', '', ' extends Deep6'),
  // Names another file writes are that file's.
  'src/p/m/Makes.java': 'package p.m;\n\nimport p.Factory;\n\npublic class Makes extends Factory {\n    static void factoryResult() { Factory.make().hit(new char[0], 1); }\n    void inheritedField() { held.hit(new char[0], 1); }\n}\n',
  // So is an inherited field's, in a file that writes the name for its own.
  'src/p/m/HoldsAndWrites.java': 'package p.m;\n\nimport p.Factory;\n\npublic class HoldsAndWrites extends Factory {\n    void own(Matcher m) {}\n    void fieldBesideOwnName() { held.hit(new char[0], 1); }\n}\n',
  // Not where the class it is inherited from is the same file's.
  'src/p/m/SameFile.java': 'package p.m;\n\nclass SameFileBase {\n    Matcher kept;\n}\n\npublic class SameFile extends SameFileBase {\n    void fieldOfThisFile() { kept.hit(new char[0], 1); }\n}\n',
  // Its superclass's file names the type, whatever another class of this file declares.
  'src/p/HasField.java': 'package p;\n\nimport p.Old.Matcher;\n\npublic class HasField {\n    protected Matcher held;\n}\n',
  'src/p/m/Unrelated.java': 'package p.m;\n\npublic class Unrelated extends p.HasField {\n    void besideUnrelated() { held.hit(new char[0], 1); }\n}\n\nclass OtherOfTheFile {\n    Matcher held;\n}\n',
  // A head that annotations push far down.
  'src/p/m/LongHead.java': `package p.m;\n\n@SuppressWarnings({\n${Array.from({ length: 12 }, (_, i) => `    "w${i}",`).join('\n')}\n})\npublic class LongHead extends p.Old {\n    void longHead() { Matcher m = new Matcher(); m.hit(new char[0], 1); }\n}\n`,
  // A comment or a literal in the head isn't the head.
  'src/p/m/Noted.java': 'package p.m;\n\n@SuppressWarnings("see (1 // {") // the cast is safe\npublic class Noted // note\n    extends p.Old {\n    void notedHead() { Matcher m = new Matcher(); m.hit(new char[0], 1); }\n}\n',
  'src/p/m/Sealed.java': 'package p.m;\n\npublic sealed class Sealed extends p.Old permits Unsealed {\n    void sealedHead() { Matcher m = new Matcher(); m.hit(new char[0], 1); }\n}\n',
  'src/p/m/Unsealed.java': 'package p.m;\n\nfinal class Unsealed extends Sealed {\n}\n',
  // Two methods of one name, each with its own result.
  'src/p/m/Either.java': 'package p.m;\n\npublic class Either {\n    static Matcher of(String s) { return null; }\n    static java.util.List<Matcher> of(String a, String b) { return null; }\n}\n',
  'src/p/m/UseEither.java': 'package p.m;\n\npublic class UseEither {\n    static void overloadedFactory() { Either.of("x").hit(new char[0], 1); }\n}\n',
  'src/p/m/Nests.java': caller('p.m', 'Nests', 'ownNested', '', '    static class Matcher {\n        void hit(char[] s, int at) {}\n    }\n'),
  'src/p/m/NestedImport.java': caller('p.m', 'NestedImport', 'nestedImported', 'import p.Old.Matcher;\n'),
  // The file's own package comes before an on-demand import.
  'src/p/m/NestedStar.java': caller('p.m', 'NestedStar', 'packageOverOnDemand', 'import p.Old.*;\n'),
  'src/p/other/NestedStarAway.java': caller('p.other', 'NestedStarAway', 'nestedOnDemand', 'import p.Old.*;\n'),
};

describe('a Java type that shares its name with a nested class elsewhere', () => {
  let dir: string;
  let cg: CodeGraph;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-java-namesake-'));
    for (const [rel, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    cg = await CodeGraph.init(dir, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const hits = (name: string): string[] => {
    const from = cg.getNodesByKind('method').find((n) => n.name === name)!;
    return cg.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!)
      .filter((n) => n.name === 'hit').map((n) => n.qualifiedName);
  };

  it.each(['samePackage', 'besideAnImplementer', 'family', 'imported', 'onDemand', 'packageOverOnDemand', 'overloadedFactory', 'fieldOfThisFile'])('is the top-level type: %s', (name) => {
    expect(hits(name)).toEqual(['p.m::Matcher::hit']);
  });

  it.each(['inherited', 'throughItself', 'anonymous', 'oneLine', 'farDown', 'factoryResult', 'inheritedField', 'fieldBesideOwnName', 'nestedImported', 'nestedOnDemand', 'besideUnrelated', 'longHead', 'notedHead', 'sealedHead'])('is the nested class the file has in reach: %s', (name) => {
    expect(hits(name)).toEqual(['p::Old::Matcher::hit']);
  });

  it('is the nested class a static import names through a class that inherits it', () => {
    const from = cg.getNodesByKind('method').find((n) => n.name === 'staticImport')!;
    expect(cg.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!.qualifiedName)).toEqual(['p::Old::Matcher::make']);
  });

  // Which of the two nested ones an enum inherits isn't told, only that it is no top-level one.
  it('is not the top-level type where an enum inherits a nested one', () => {
    expect(hits('inEnum')).not.toContain('p.m::Matcher::hit');
  });

  it('is the nested class the file declares', () => {
    expect(hits('ownNested')).toEqual(['p.m::Nests::Matcher::hit']);
  });
});
