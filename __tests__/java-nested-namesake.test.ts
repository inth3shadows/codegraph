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
  'src/p/m/Matcher.java': 'package p.m;\n\npublic interface Matcher {\n    default void hit(char[] s, int at) {}\n}\n',
  'src/p/Old.java': `package p;

public class Old {
    public static class Matcher extends Old {
        public void hit(char[] s, int at) {}
    }
    public void hit(char[] s, int at) {}
}
`,
  'src/p/m/Use.java': caller('p.m', 'Use', 'samePackage'),
  // A class of the file that implements the type doesn't inherit its name.
  'src/p/m/UseBeside.java': caller('p.m', 'UseBeside', 'besideAnImplementer', '', '    static class Impl implements Matcher {}\n'),
  'src/p/other/ByImport.java': caller('p.other', 'ByImport', 'imported', 'import p.m.Matcher;\n'),
  'src/p/other/ByStar.java': caller('p.other', 'ByStar', 'onDemand', 'import p.m.*;\n'),
  'src/p/m/Inherits.java': caller('p.m', 'Inherits', 'inherited', 'import p.Old;\n', '', ' extends Old'),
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

  it.each(['samePackage', 'besideAnImplementer', 'imported', 'onDemand', 'packageOverOnDemand'])('is the top-level type: %s', (name) => {
    expect(hits(name)).toEqual(['p.m::Matcher::hit']);
  });

  it.each(['inherited', 'nestedImported', 'nestedOnDemand'])('is the nested class the file has in reach: %s', (name) => {
    expect(hits(name)).toEqual(['p::Old::Matcher::hit']);
  });

  it('is the nested class the file declares', () => {
    expect(hits('ownNested')).toEqual(['p.m::Nests::Matcher::hit']);
  });
});
