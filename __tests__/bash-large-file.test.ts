/**
 * A long shell script extracts in the time its size asks for.
 *
 * What a variable holds at `source "$DIR/x.sh"` was read by walking every
 * assignment before that line, again for each such line, so the time grew with
 * the square of the file: 4,000 of them took half a minute. Each case checks
 * the answer at the far end of the file as well as the time, which is generous
 * for a loaded machine: each takes about a second at the larger size.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { extractFromSource } from '../src/extraction/tree-sitter';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

vi.setConfig({ testTimeout: 240_000 });

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['bash']);
});

const LINES = 6_000;
const ALLOWED_MS = 10_000;
const OWN = '"$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"';
const lines = (f: (i: number) => string) => Array.from({ length: LINES }, (_, i) => f(i)).join('\n') + '\n';

/** The files the script reads or runs, and how long that took to extract. */
function filesOf(source: string): { ms: number; files: string[] } {
  const start = performance.now();
  const result = extractFromSource('bin/tool.sh', source);
  return { ms: performance.now() - start, files: result.unresolvedReferences.map((r) => r.referenceName) };
}

describe('a long shell script extracts in the time its size asks for', () => {
  it('sources through one variable, which the file then points elsewhere', () => {
    const { ms, files } = filesOf(`D=${OWN}\n${lines((i) => `source "$D/l${i}.sh"`)}D=/opt\nsource "$D/after.sh"\n`);
    expect(files).toContain('bin/l0.sh');
    expect(files).toContain(`bin/l${LINES - 1}.sh`);
    // The last assignment before the line decides, and /opt is not the script's directory.
    expect(files.filter((f) => f.includes('after.sh'))).toEqual([]);
    expect(ms).toBeLessThan(ALLOWED_MS);
  });

  it('sources through a variable of its own on every line', () => {
    const { ms, files } = filesOf(lines((i) => `v${i}=${i % 2 ? '/opt' : OWN}\nsource "$v${i}/l${i}.sh"`));
    expect(files).toContain('bin/l0.sh');
    expect(files).toContain(`bin/l${LINES - 2}.sh`);
    expect(files.filter((f) => f.endsWith(`/l${LINES - 1}.sh`))).toEqual([]);
    expect(ms).toBeLessThan(ALLOWED_MS);
  });

  it('sources inside functions, where a name assigned twice holds nothing known', () => {
    const { ms, files } = filesOf(
      `D=${OWN}\nE=${OWN}\n${lines((i) => `f${i}() { source "$D/l${i}.sh"; source "$E/e${i}.sh"; }`)}E=/opt\n`,
    );
    expect(files).toContain(`bin/l${LINES - 1}.sh`);
    expect(files.filter((f) => /\/e\d+\.sh$/.test(f))).toEqual([]);
    expect(ms).toBeLessThan(ALLOWED_MS);
  });
});

describe('the script directory spelled over lines', () => {
  const D = '"$(dirname "${BASH_SOURCE[0]}")"';
  it.each([
    ['cd and pwd on lines of their own', `"$(\n  cd ${D}\n  pwd\n)"`],
    ['`cd …;` then pwd', `"$(cd ${D};\n  pwd)"`],
    ['`cd … &&` then pwd', `"$(cd ${D} &&\n  pwd -P\n)"`],
    ['all on a line inside', `"$(\n  cd ${D} && pwd\n)"`],
    ['blank lines between them', `"$(\n\n  cd ${D}  \n\n \n  pwd\n\n)"`],
    ['cd with its output dropped', `"$(\n  cd ${D} >/dev/null 2>&1\n  pwd\n)"`],
  ])('%s', (_name, value) => {
    expect(filesOf(`DIR=${value}\nsource "$DIR/lib.sh"\n`).files).toContain('bin/lib.sh');
  });

  it.each([
    ['another command between them', `"$(\n  cd ${D}\n  cd ..\n  pwd\n)"`],
    ['a command that prints first', `"$(\n  echo x\n  cd ${D}\n  pwd\n)"`],
    ['cd in the background', `"$(\n  cd ${D} &\n  pwd\n)"`],
    ['a line break inside a quoted argument', `"$(cd ${D} "\npwd")"`],
    ['a line break as an argument', `"$(cd ${D} "\n" pwd)"`],
    ['a `;;` between them', `"$(cd ${D} ;; pwd)"`],
    ['a `; ;` between them', `"$(cd ${D} ; ; pwd)"`],
    ['a `;;` that ends a line', `"$(cd ${D} ;;\n  pwd)"`],
    ['a `&& ;` between them', `"$(cd ${D} && ; pwd)"`],
  ])('not %s', (_name, value) => {
    expect(filesOf(`DIR=${value}\nsource "$DIR/lib.sh"\n`).files.filter((f) => f.includes('lib.sh'))).toEqual([]);
  });
});
