import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { skipString } from '../src/resolution/frameworks/object-literal';

// Pass-through, so a test can count how often the resolver steps over a string.
vi.mock('../src/resolution/frameworks/object-literal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/resolution/frameworks/object-literal')>();
  return { ...actual, skipString: vi.fn(actual.skipString) };
});

/**
 * Resolving the import types of a generated declaration file does work in
 * proportion to the file. The resolver read each import type's module back
 * from the source text, from the start of the reference's line, stepping over
 * every string before it: on a one-line `.d.ts` of n import types that was
 * the square of n (20,000 of them on a 400 KB line took about 45 seconds).
 * Both extractors now record the module on the reference. Counted, never
 * timed.
 */
describe('TypeScript import type resolution work', () => {
  let tmpDir: string | undefined;
  let cg: CodeGraph | undefined;

  afterEach(() => {
    vi.mocked(skipString).mockClear();
    cg?.close();
    cg = undefined;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
    tmpDir = undefined;
  });

  /** Index a one-line declaration file of `n` import types; how many strings were stepped over, and the graph. */
  async function stepsFor(n: number): Promise<number> {
    cg?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ts-import-type-work-'));
    const members = Array.from({ length: n }, (_, i) => `p${i}:import("./m").T${i % 4};`).join('');
    fs.mkdirSync(path.join(tmpDir, 'src'));
    fs.writeFileSync(path.join(tmpDir, 'src/types.d.ts'), `export interface Types{${members}}\n`);
    fs.writeFileSync(path.join(tmpDir, 'src/m.ts'), [0, 1, 2, 3].map((k) => `export interface T${k} {}\n`).join(''));
    fs.writeFileSync(path.join(tmpDir, 'src/other.ts'), [0, 1, 2, 3].map((k) => `export interface T${k} {}\n`).join(''));
    vi.mocked(skipString).mockClear();
    cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();
    return vi.mocked(skipString).mock.calls.length;
  }

  it.each([
    { engine: 'kernel', env: {} },
    { engine: 'wasm', env: { CODEGRAPH_KERNEL: '0' } },
  ])('grows with the number of import types on the line, not its square ($engine)', async ({ env }) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    try {
      const small = await stepsFor(500);
      const large = await stepsFor(2000);
      // Four times the import types: at most about four times the work.
      expect(large, `${small} steps for 500, ${large} for 2000`).toBeLessThanOrEqual(5 * small + 100);
      // And each still reaches the module it names.
      const last = cg!.getNodesByName('p1999').find((n) => n.filePath === 'src/types.d.ts')!;
      expect(cg!.getCallees(last.id).filter((r) => r.edge.kind === 'references').map((r) => `${r.node.filePath}:${r.node.name}`))
        .toEqual(['src/m.ts:T3']);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
