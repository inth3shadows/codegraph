/**
 * A TypeScript import type, `import("./m").Shape`, names the export of that
 * module, the way `import { Shape } from "./m"` does. The grammar parses it as
 * an `import_type` node since tree-sitter-typescript fork v0.25.0 (before, a
 * call to a function named `import`). Read by its last name alone, the
 * reference reached whatever project declaration shared the name: another
 * copy of a package's types, or the property the type annotates. Now the name
 * is followed through the module, and a module the project doesn't hold links
 * nothing.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { getKernel } from '../src/extraction/kernel/loader';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function indexed(files: Record<string, string>): Promise<CodeGraph> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-ts-import-type-'));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return CodeGraph.init(root, { index: true });
}

/** `references` targets of the declarations named `name` in `file`, as `file:name`. */
function refs(cg: CodeGraph, file: string, name: string): string[] {
  const from = cg.searchNodes(name, { limit: 50 }).map((r) => r.node).filter((n) => n.name === name && n.filePath === file);
  if (from.length === 0) throw new Error(`no ${name} in ${file}`);
  return from
    .flatMap((n) => cg.getCallees(n.id))
    .filter((r) => r.edge.kind === 'references')
    .map((r) => `${r.node.filePath}:${r.node.name}`)
    .sort();
}

describe('TypeScript import types', () => {
  it.skipIf(!getKernel()?.contractInfo?.().resolve?.includes('resolveTsQualifiedTypeRef'))(
    'resolves import types the same with native resolution on',
    async () => {
      vi.stubEnv('CODEGRAPH_KERNEL_RESOLVE', '1');
      let cg: CodeGraph | undefined;
      try {
        cg = await indexed({
          'src/service.ts': 'export default class Service {}\nexport interface Shape {}\n',
          'src/decoy.ts': 'export interface Options { default: string }\n',
          'src/use.ts': 'export interface Holder { direct: import("./service").default; named: import("./service").Shape; }',
        });
        expect(refs(cg, 'src/use.ts', 'direct')).toEqual(['src/service.ts:Service']);
        expect(refs(cg, 'src/use.ts', 'named')).toEqual(['src/service.ts:Shape']);
      } finally {
        cg?.close();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    { extension: 'ts', decoy: false }, { extension: 'ts', decoy: true },
    { extension: 'tsx', decoy: false }, { extension: 'tsx', decoy: true },
  ])('excludes defaults from wildcard barrels in $extension (decoy $decoy)', async ({ extension, decoy }) => {
    const cg = await indexed({
      'src/named.ts': 'export class Other {}\nexport class Named { run(): void {} }\n// export { Other as default };\nexport { Named as default };\n',
      'src/direct.ts': 'export default class Direct { run(): void {} }\n',
      'src/star-named.ts': 'export * from "./named";\n',
      'src/star-direct.ts': 'export * from "./direct";\n',
      'src/explicit.ts': 'export { default } from "./named";\n',
      ...(decoy ? { 'src/decoy.ts': 'export interface Options { default: string }\n' } : {}),
      [`src/use.${extension}`]: [
        'export interface Holder {',
        '  named: import("./star-named").default;',
        '  direct: typeof import("./star-direct").default;',
        '  explicit: import("./explicit").default;',
        '  own: import("./named").default;',
        '}',
        '',
      ].join('\n'),
    });
    try {
      expect(refs(cg, `src/use.${extension}`, 'named')).toEqual([]);
      expect(refs(cg, `src/use.${extension}`, 'direct')).toEqual([]);
      expect(refs(cg, `src/use.${extension}`, 'explicit')).toEqual(['src/named.ts:Named']);
      expect(refs(cg, `src/use.${extension}`, 'own')).toEqual(['src/named.ts:Named']);
    } finally {
      cg.close();
    }
  });

  it.each(['ts', 'tsx'])('follows default exports and rejects missing defaults in %s', async (extension) => {
    const cg = await indexed({
      'src/service.ts': 'export default class Service { run(): void {} }\n',
      'src/barrel.ts': 'export { default } from "./service";\n',
      'src/named.ts': 'export interface Named { value: string }\n',
      'src/decoy.ts': 'export interface Options { default: string }\n',
      [`src/use.${extension}`]: [
        'export interface Holder {',
        '  direct: import("./service").default;',
        '  query: typeof import("./service").default;',
        '  forwarded: import("./barrel").default;',
        '  missing: import("./named").default;',
        '  unknown: import("./absent").default;',
        '}',
        'export function load(): typeof import("./service").default { throw 0; }',
        '',
      ].join('\n'),
    });
    try {
      for (const name of ['direct', 'query', 'forwarded', 'load']) {
        expect(refs(cg, `src/use.${extension}`, name), name).toEqual(['src/service.ts:Service']);
      }
      expect(refs(cg, `src/use.${extension}`, 'missing')).toEqual([]);
      expect(refs(cg, `src/use.${extension}`, 'unknown')).toEqual([]);
    } finally {
      cg.close();
    }
  });

  it.each(['ts', 'tsx'])('never take an object member named default for a module without one in %s', async (extension) => {
    const cg = await indexed({
      'src/schema.ts': 'export const schema = { default: () => 1 };\nexport class Svc {}\n',
      'src/both.ts': 'export const schema = { default: () => 1 };\nexport default class Both {}\n',
      [`src/use.${extension}`]: [
        'export interface Holder {',
        '  missing: import("./schema").default;',
        '  real: import("./both").default;',
        '}',
        '',
      ].join('\n'),
    });
    try {
      expect(refs(cg, `src/use.${extension}`, 'missing')).toEqual([]);
      expect(refs(cg, `src/use.${extension}`, 'real')).toEqual(['src/both.ts:Both']);
    } finally {
      cg.close();
    }
  });

  it('keep a CommonJS module.exports default member for a destructured require', async () => {
    const cg = await indexed({
      'src/m.js': 'module.exports = { default: function runIt() { return 1; } };\n',
      'src/use.js': 'const { default: d } = require("./m");\nfunction b() { d(); }\nmodule.exports = { b };\n',
    });
    try {
      const b = cg.searchNodes('b', { limit: 20 }).map((r) => r.node).find((n) => n.name === 'b' && n.filePath === 'src/use.js');
      expect(b).toBeDefined();
      expect(cg.getCallees(b!.id).filter((r) => r.edge.kind === 'calls').map((r) => r.node.qualifiedName)).toEqual(['module.exports::default']);
    } finally {
      cg.close();
    }
  });

  it('reach the export of the module they name, not a namesake elsewhere', async () => {
    const cg = await indexed({
      'src/shapes.ts': 'export interface Shape { a: number }\n',
      'src/other/shape.ts': 'export interface Shape { b: string }\n',
      'src/use.ts': 'export interface Holder {\n  shape: import("./shapes").Shape;\n  list: (import("./shapes").Shape)[];\n}\n',
    });
    try {
      expect(refs(cg, 'src/use.ts', 'shape')).toEqual(['src/shapes.ts:Shape']);
      expect(refs(cg, 'src/use.ts', 'list')).toEqual(['src/shapes.ts:Shape']);
    } finally {
      cg.close();
    }
  });

  it('reach the class a typeof import names, never the property it annotates', async () => {
    const cg = await indexed({
      'src/proxy.ts': 'export class ProxyZoneSpec { run(): void {} }\n',
      'src/global.ts': 'export interface Globals {\n  ProxyZoneSpec?: typeof import("./proxy").ProxyZoneSpec;\n}\n',
    });
    try {
      expect(refs(cg, 'src/global.ts', 'ProxyZoneSpec')).toEqual(['src/proxy.ts:ProxyZoneSpec']);
    } finally {
      cg.close();
    }
  });

  it('follow a namespace path inside the module', async () => {
    const cg = await indexed({
      'src/ns.ts': 'export namespace Outer {\n  export interface Inner { x: number }\n}\n',
      'src/elsewhere.ts': 'export interface Inner { y: number }\n',
      'src/use.ts': [
        'export const v: import("./ns").Outer.Inner = { x: 1 };',
        'export const w: import("./ns")',
        '  .Outer.Inner = { x: 1 };',
        'export const u: import("./ns")',
        '  // a note',
        '  .Outer',
        '  .Inner = { x: 1 };',
        '',
      ].join('\n'),
    });
    try {
      expect(refs(cg, 'src/use.ts', 'v')).toEqual(['src/ns.ts:Inner']);
      expect(refs(cg, 'src/use.ts', 'w')).toEqual(['src/ns.ts:Inner']);
      expect(refs(cg, 'src/use.ts', 'u')).toEqual(['src/ns.ts:Inner']);
    } finally {
      cg.close();
    }
  });

  it('link a package path the tsconfig maps to its source, not a copy of its types', async () => {
    const cg = await indexed({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/core': ['packages/core/index.ts'] } } }),
      'packages/core/index.ts': 'export { ModelSignal } from "./model";\n',
      'packages/core/model.ts': 'export interface ModelSignal<T> { value: T }\n',
      'tests/workspace/node_modules_mock/@app/core/index.d.ts': 'export declare interface ModelSignal<T> { value: T }\n',
      'tests/golden/out.d.ts': 'export declare class Cmp {\n  counter: import("@app/core").ModelSignal<number>;\n}\n',
    });
    try {
      expect(refs(cg, 'tests/golden/out.d.ts', 'counter')).toEqual(['packages/core/model.ts:ModelSignal']);
    } finally {
      cg.close();
    }
  });

  it('read the module across line breaks, comments and import attributes', async () => {
    const cg = await indexed({
      'src/shapes.ts': 'export interface Shape { a: number }\n',
      'src/other/shape.ts': 'export interface Shape { b: string }\n',
      'src/use.ts': [
        'export interface Holder {',
        '  split: import(',
        '    "./shapes"',
        '  ).Shape;',
        '  dotted: import("./shapes")',
        '    .Shape;',
        '  commented: import("./shapes" /* the shapes */).Shape;',
        '  attrs: import("./shapes", { with: { "resolution-mode": "import" } }).Shape;',
        '  noted: import("./shapes")',
        '    // the shapes module',
        '    .Shape;',
        '  inline: import("./shapes") /* the shapes */ .Shape;',
        '}',
        '',
      ].join('\n'),
    });
    try {
      for (const prop of ['split', 'dotted', 'commented', 'attrs', 'noted', 'inline']) {
        expect(refs(cg, 'src/use.ts', prop), prop).toEqual(['src/shapes.ts:Shape']);
      }
    } finally {
      cg.close();
    }
  });

  it('follow a namespace re-export the module makes', async () => {
    const cg = await indexed({
      'src/inner.ts': 'export interface T { x: number }\n',
      'src/other.ts': 'export interface T { y: number }\n',
      'src/m.ts': 'export * as ns from "./inner";\n',
      'src/use.ts': 'export interface Holder {\n  b: import("./m").ns.T;\n}\n',
    });
    try {
      expect(refs(cg, 'src/use.ts', 'b')).toEqual(['src/inner.ts:T']);
    } finally {
      cg.close();
    }
  });

  it('link nothing for a package outside the project, even when a project type shares the name', async () => {
    const cg = await indexed({
      'package.json': JSON.stringify({ name: 'app', dependencies: { lodash: '4.17.21' } }),
      'src/dict.ts': 'export interface Dictionary<T> { [k: string]: T }\n',
      'src/use.ts': [
        'export interface Holder {',
        '  d: import("lodash").Dictionary<number>;',
        '  split: import(',
        '    "lodash"',
        '  ).Dictionary<number>;',
        '  attrs: import("lodash", { with: { "resolution-mode": "import" } }).Dictionary<number>;',
        '  deep: import("lodash")',
        '    .Outer.Dictionary<number>;',
        '  noted: import("lodash")',
        '    // a note',
        '    .Dictionary<number>;',
        '  inline: import("lodash") /* c */ .Dictionary<number>;',
        '}',
        '',
      ].join('\n'),
    });
    try {
      expect(refs(cg, 'src/use.ts', 'd')).toEqual([]);
      expect(refs(cg, 'src/use.ts', 'split')).toEqual([]);
      expect(refs(cg, 'src/use.ts', 'attrs')).toEqual([]);
      for (const prop of ['deep', 'noted', 'inline']) expect(refs(cg, 'src/use.ts', prop), prop).toEqual([]);
    } finally {
      cg.close();
    }
  });

  it('index a function whose for-of head declares with using, and its calls', async () => {
    const cg = await indexed({
      'src/res.ts': 'export function open(): Disposable { return { [Symbol.dispose]() {} }; }\n',
      'src/use.ts': 'import { open } from "./res";\nexport function drain(rs: Disposable[]) {\n  for (using r of rs) { void r; }\n  using h = open();\n  return open();\n}\n',
    });
    try {
      const drain = cg.getNodesByKind('function').find((n) => n.name === 'drain' && n.filePath === 'src/use.ts');
      expect(drain).toBeDefined();
      const callees = cg.getCallees(drain!.id).filter((r) => r.edge.kind === 'calls').map((r) => `${r.node.filePath}:${r.node.name}`);
      expect([...new Set(callees)]).toEqual(['src/res.ts:open']);
    } finally {
      cg.close();
    }
  });
});

/**
 * Both extractors record an import type's module on the reference itself, so
 * the resolver no longer reads it back from the source text. The text reader
 * gave up on these layouts and left the name to name matching, which took a
 * namesake elsewhere in the project (or, for a package outside it, any
 * project type of that name).
 */
describe.each([
  { engine: 'kernel', env: {} },
  { engine: 'wasm', env: { CODEGRAPH_KERNEL: '0' } },
  { engine: 'kernel, native resolution checked', env: { CODEGRAPH_KERNEL_RESOLVE: 'check' } },
])('TypeScript import types the text reader missed ($engine)', ({ env }) => {
  async function withEngine(files: Record<string, string>, check: (cg: CodeGraph) => void): Promise<void> {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    let cg: CodeGraph | undefined;
    try {
      cg = await indexed(files);
      check(cg);
    } finally {
      cg?.close();
      vi.unstubAllEnvs();
    }
  }

  const far = [
    '  far: import(',
    ...Array.from({ length: 14 }, (_, i) => `    // note ${i + 1}`),
    '    MODULE',
    '  ).NAME;',
  ];
  const layouts = (module: string, name: string): string[] => [
    'export interface Holder {',
    ...far.map((l) => l.replace('MODULE', `"${module}"`).replace('NAME', name)),
    `  broken: import("${module}").`,
    `    ${name};`,
    `  noted: import("${module}"). // the module's type`,
    `    ${name};`,
    `  blocked: import("${module}")./* the type */ ${name};`,
    `  ended: import("${module}") // a note that ends */`,
    `    .${name};`,
    `  inner: import(/* the module,`,
    `    // in its own words */ "${module}").${name};`,
    `  spanning: import("${module}") /* a note`,
    `    // inside it`,
    `    */ .${name};`,
    '}',
    '',
  ];
  const props = ['far', 'broken', 'noted', 'blocked', 'ended', 'inner', 'spanning'];

  it('reach the export of the module they name', async () => {
    await withEngine({
      'src/shapes.ts': 'export interface Shape { a: number }\n',
      'src/other/shape.ts': 'export interface Shape { b: string }\n',
      'src/use.ts': layouts('./shapes', 'Shape').join('\n'),
    }, (cg) => {
      for (const prop of props) expect(refs(cg, 'src/use.ts', prop), prop).toEqual(['src/shapes.ts:Shape']);
    });
  });

  it('reach the export of the module they name after a sync, as after a full index', async () => {
    await withEngine({
      'src/shapes.ts': 'export interface Shape { a: number }\n',
      'src/other/shape.ts': 'export interface Shape { b: string }\n',
      'src/use.ts': 'export interface Holder {}\n',
    }, () => undefined);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const root = roots[roots.length - 1]!;
    let cg: CodeGraph | undefined;
    try {
      cg = await CodeGraph.open(root);
      fs.writeFileSync(path.join(root, 'src/use.ts'), layouts('./shapes', 'Shape').join('\n'));
      await cg.sync();
      for (const prop of props) expect(refs(cg, 'src/use.ts', prop), prop).toEqual(['src/shapes.ts:Shape']);
    } finally {
      cg?.close();
      vi.unstubAllEnvs();
    }
  });

  /** `references` edges of `name` in `file`: target, and how and how surely each resolved. */
  function edgesOf(cg: CodeGraph, file: string, name: string): string[] {
    const from = cg.searchNodes(name, { limit: 50 }).map((r) => r.node).filter((n) => n.name === name && n.filePath === file);
    return from
      .flatMap((n) => cg.getCallees(n.id))
      .filter((r) => r.edge.kind === 'references')
      .map((r) => `${r.node.filePath}:${r.node.name} ${String(r.edge.metadata?.resolvedBy)} ${String(r.edge.metadata?.confidence)}`)
      .sort();
  }

  /**
   * Index `files`, then for each step write its files and sync. After each
   * step the graph `look` reads must equal a full index of the same files;
   * `check` gets the synced answer too.
   */
  async function synced(
    files: Record<string, string>,
    steps: Array<Record<string, string | null>>,
    look: (cg: CodeGraph) => string[],
    check: (got: string[], step: number) => void,
  ): Promise<void> {
    // A full index of the files as each step leaves them.
    const full: string[][] = [];
    let current: Record<string, string> = { ...files };
    for (const step of steps) {
      current = { ...current };
      for (const [rel, content] of Object.entries(step)) {
        if (content === null) delete current[rel];
        else current[rel] = content;
      }
      await withEngine(current, (cg) => void full.push(look(cg)));
    }
    await withEngine(files, (cg) => check(look(cg), -1));
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const root = roots[roots.length - 1]!;
    let cg: CodeGraph | undefined;
    try {
      cg = await CodeGraph.open(root);
      for (const [k, step] of steps.entries()) {
        for (const [rel, content] of Object.entries(step)) {
          if (content === null) fs.rmSync(path.join(root, rel));
          else fs.writeFileSync(path.join(root, rel), content);
        }
        await cg.sync();
        const got = look(cg);
        expect(got, `step ${k}: sync against a full index`).toEqual(full[k]);
        check(got, k);
      }
    } finally {
      cg?.close();
      vi.unstubAllEnvs();
    }
  }

  it('keep the module they name when its type is removed and put back, as a full index does', async () => {
    const withB = 'export namespace A { export interface B { b: 1 } }\n';
    const files = {
      'src/m.ts': withB,
      'src/n.ts': 'export interface B { wrong: 1 }\n',
      'src/use.ts': 'export type U2 = import("./m").A.B;\n',
    };
    const full = 'src/m.ts:B import 0.9';
    // Moved, removed, put back, its file deleted, put back. (With the module
    // deleted, a full index takes n.ts's B by name: an import type of a
    // module the project lacks is left to name matching, as before.)
    const want: Array<string[] | undefined> = [[full], [], [full], undefined, [full]];
    await synced(files, [
      { 'src/m.ts': '// shift\nexport namespace A { export interface B { b: 1; c: 2 } }\n' },
      { 'src/m.ts': 'export namespace A { }\n' },
      { 'src/m.ts': withB },
      { 'src/m.ts': null },
      { 'src/m.ts': withB },
    ], (cg) => edgesOf(cg, 'src/use.ts', 'U2'), (got, step) => {
      const wanted = step < 0 ? [full] : want[step];
      if (wanted) expect(got, `step ${step}`).toEqual(wanted);
    });
  });

  /** Make the index at `root` one built before the record: no mark, and no record on any reference or edge. */
  function asBuiltBeforeTheRecord(root: string): void {
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(path.join(root, '.codegraph', 'codegraph.db'));
    try {
      db.prepare("DELETE FROM project_metadata WHERE key = 'import_type_records'").run();
      db.prepare("UPDATE project_metadata SET value = '31' WHERE key = 'indexed_with_extraction_version'").run();
      db.prepare("UPDATE unresolved_refs SET candidates = NULL WHERE candidates LIKE '[\"import()\"%'").run();
      db.prepare("UPDATE edges SET metadata = json_remove(metadata, '$.refCandidates') WHERE metadata LIKE '%refCandidates%'").run();
    } finally {
      db.close();
    }
  }

  function markOf(root: string): string | null {
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(path.join(root, '.codegraph', 'codegraph.db'), { readOnly: true });
    try {
      const row = db.prepare("SELECT value FROM project_metadata WHERE key = 'import_type_records'").get() as { value: string } | undefined;
      return row?.value ?? null;
    } finally {
      db.close();
    }
  }

  /**
   * Index `files`, make it an index built before the record, then for each
   * step write its files and sync, handing `check` the graph after each.
   */
  async function syncedOld(
    files: Record<string, string>,
    steps: Array<Record<string, string | null>>,
    check: (cg: CodeGraph, step: number, root: string) => void | Promise<void>,
  ): Promise<void> {
    await withEngine(files, () => undefined);
    const root = roots[roots.length - 1]!;
    asBuiltBeforeTheRecord(root);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    let cg: CodeGraph | undefined;
    try {
      cg = await CodeGraph.open(root);
      for (const [k, step] of steps.entries()) {
        for (const [rel, content] of Object.entries(step)) {
          if (content === null) fs.rmSync(path.join(root, rel));
          else fs.writeFileSync(path.join(root, rel), content);
        }
        await cg.sync();
        await check(cg, k, root);
      }
    } finally {
      cg?.close();
      vi.unstubAllEnvs();
    }
  }

  it('keep an import type\'s edge on an index built before the record when a namesake is added (as that engine did)', async () => {
    await syncedOld({
      'src/m.ts': 'export namespace A { export interface B { b: 1 } }\n',
      'src/q.ts': 'export interface Q { q: 1 }\n',
      'src/use.ts': 'export type U1 = import("./m").A.B;\nexport type U2 = import("./q").Q;\n',
    }, [{ 'src/z.ts': 'export interface Q { other: 1 }\n' }], (cg) => {
      expect(edgesOf(cg, 'src/use.ts', 'U1')).toEqual(['src/m.ts:B import 0.9']);
      expect(edgesOf(cg, 'src/use.ts', 'U2')).toEqual(['src/q.ts:Q import 0.9']);
    });
  });

  it('bring an import type\'s edge back on an index built before the record when its type is removed and put back', async () => {
    const withB = 'export namespace A { export interface B { b: 1 } }\n';
    const want = [[], ['src/m.ts:B import 0.9']];
    await syncedOld({
      'src/m.ts': withB,
      'src/use.ts': 'export type U1 = import("./m").A.B;\n',
    }, [{ 'src/m.ts': 'export namespace A { }\n' }, { 'src/m.ts': withB }], (cg, step) => {
      expect(edgesOf(cg, 'src/use.ts', 'U1'), `step ${step}`).toEqual(want[step]);
    });
  });

  it('link nothing by name for a package\'s import type on an index built before the record, however it is laid out', async () => {
    await syncedOld({
      'package.json': JSON.stringify({ name: 'app', dependencies: { zod: '3.23.8' } }),
      'src/use.ts': [
        'export type X1 = import("zod").ZodType;',
        'export type X2 = import("zod")',
        '  .ZodType;',
        'export type X3 = import("zod") /* c */ .ZodType;',
        'export type X4 = import("zod") // c',
        '  .ZodType;',
        'export type X5 = import("zod").z.ZodType;',
        '',
      ].join('\n'),
    }, [{ 'src/own.ts': 'export class ZodType { local: 1 }\n' }], (cg) => {
      for (const name of ['X1', 'X2', 'X3', 'X4', 'X5']) expect(edgesOf(cg, 'src/use.ts', name), name).toEqual([]);
    });
  });

  it('mark an index built on an empty database, never one a sync or a run over an older graph touched', async () => {
    const files = {
      'src/m.ts': 'export interface T { t: 1 }\n',
      'src/use.ts': 'export type U = import("./m").T;\n',
    };
    await withEngine(files, () => undefined);
    expect(markOf(roots[roots.length - 1]!), 'after a full index on an empty database').toBe('1');
    await syncedOld(files, [{ 'src/n.ts': 'export interface T { n: 1 }\n' }], async (cg, _step, root) => {
      expect(markOf(root), 'after a sync').toBeNull();
      await cg.indexAll();
      expect(markOf(root), 'after a run over the older graph').toBeNull();
      expect(edgesOf(cg, 'src/use.ts', 'U')).toEqual(['src/m.ts:T import 0.9']);
    });
    const root = roots[roots.length - 1]!;
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    let cg: CodeGraph | undefined;
    try {
      // What `codegraph index` does: a new database, indexed in full.
      cg = await CodeGraph.recreate(root);
      await cg.indexAll();
      expect(markOf(root)).toBe('1');
      expect(edgesOf(cg, 'src/use.ts', 'U')).toEqual(['src/m.ts:T import 0.9']);
    } finally {
      cg?.close();
      vi.unstubAllEnvs();
    }
  });

  it('follow a namespace path written across lines', async () => {
    await withEngine({
      'src/ns.ts': 'export namespace Outer {\n  export interface Inner { x: number }\n}\n',
      'src/elsewhere.ts': 'export interface Inner { y: number }\n',
      'src/use.ts': [
        'export const v: import("./ns").',
        '  Outer.',
        '  Inner = { x: 1 };',
        'export const w: import("./ns")./* the namespace */Outer',
        '  // and in it',
        '  .Inner = { x: 1 };',
        '',
      ].join('\n'),
    }, (cg) => {
      expect(refs(cg, 'src/use.ts', 'v')).toEqual(['src/ns.ts:Inner']);
      expect(refs(cg, 'src/use.ts', 'w')).toEqual(['src/ns.ts:Inner']);
    });
  });

  it('link nothing for a package outside the project', async () => {
    await withEngine({
      'package.json': JSON.stringify({ name: 'app', dependencies: { lodash: '4.17.21' } }),
      'src/dict.ts': 'export interface Dictionary<T> { [k: string]: T }\n',
      'src/use.ts': layouts('lodash', 'Dictionary<number>').join('\n'),
    }, (cg) => {
      for (const prop of props) expect(refs(cg, 'src/use.ts', prop), prop).toEqual([]);
    });
  });

  it('keep a type argument inside an import type its own module', async () => {
    await withEngine({
      'src/box.ts': 'export interface Box<T> { v: T }\n',
      'src/shapes.ts': 'export interface Shape { a: number }\nexport interface Box<T> { w: T }\n',
      'src/other/shape.ts': 'export interface Shape { b: string }\n',
      'src/use.ts': 'export interface Holder {\n  boxed: import("./box").\n    Box<import("./shapes").\n      Shape>;\n}\n',
    }, (cg) => {
      expect(refs(cg, 'src/use.ts', 'boxed')).toEqual(['src/box.ts:Box', 'src/shapes.ts:Shape']);
    });
  });
});
