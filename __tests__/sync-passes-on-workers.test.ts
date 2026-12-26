/**
 * A sync of a large project runs the synthesis passes on worker threads. The
 * graph is the one they give on the main thread: a worker reads the edges
 * without the synthesized ones the sync replaces, and with the Go `contains`
 * and `implements` edges the sync has made but not stored yet. A worker that
 * can't, dies or hangs costs time, never an edge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { syncPassesWorthWorkers } from '../src/resolution/callback-synthesizer';

const dist = path.resolve(__dirname, '..', 'dist');

const FILES: Record<string, string> = {
  'go.mod': 'module example.com/shop\n\ngo 1.22\n',
  'store/iface.go': 'package store\n\ntype Store interface {\n\tSave(id string) error\n\tLoad(id string) error\n}\n\nfunc Run(s Store) {\n\ts.Save("a")\n\ts.Load("a")\n}\n',
  'store/disk.go': 'package store\n\ntype Disk struct{}\n\nfunc (d *Disk) Save(id string) error { return nil }\n',
  // A method in another file than its type: its `contains` edge is synthesized first.
  'store/disk_load.go': 'package store\n\nfunc (d *Disk) Load(id string) error { return nil }\n',
  // Implements Store until the edit takes its Load away. Its files' other edges stay stored.
  'store/tape.go': 'package store\n\ntype Tape struct{}\n\nfunc (t *Tape) Save(id string) error { return nil }\n',
  'store/tape_load.go': 'package store\n\nfunc (t *Tape) Load(id string) error { return nil }\n',
  'web/bus.ts': "import { EventEmitter } from 'events';\nexport const bus = new EventEmitter();\nexport function onPaid() {}\nexport function onSent() {}\nbus.on('paid', onPaid);\nbus.on('sent', onSent);\nexport function pay() { bus.emit('paid'); }\nexport function send() { bus.emit('sent'); }\n",
};

/** Opens the index, edits, syncs, and prints what the workers did and the edges after. `sabotage` is run on each pool. */
const SCRIPT = `
const fs = require('fs');
const [dist, sabotage] = process.argv.slice(1);
const { CodeGraph } = require(dist + '/index.js');
const { ResolverPool } = require(dist + '/resolution/resolver-pool.js');
const { SynthesisStage } = require(dist + '/db/synthesis-stage.js');
const { DatabaseSync } = require('node:sqlite');
const log = [];
const tryCreate = ResolverPool.tryCreate.bind(ResolverPool);
ResolverPool.tryCreate = (...args) => {
  const pool = tryCreate(...args);
  if (!pool) return pool;
  log.push('pool');
  for (const pw of pool.workers) pw.worker.once('exit', () => log.push('exit'));
  const run = pool.runSynthPass.bind(pool);
  let done = false;
  pool.runSynthPass = async (name) => { const out = await run(name); if (!done) { done = true; log.push('pass'); } return out; };
  new Function('pool', sabotage)(pool);
  return pool;
};
const publish = SynthesisStage.prototype.publish;
SynthesisStage.prototype.publish = function (...args) { log.push('publish'); return publish.apply(this, args); };
(async () => {
  const graph = await CodeGraph.open(process.cwd());
  fs.writeFileSync('web/bus.ts', fs.readFileSync('web/bus.ts', 'utf8').replace("bus.on('sent', onSent);\\n", ''));
  fs.writeFileSync('store/tape_load.go', 'package store\\n');
  const started = Date.now();
  await graph.sync();
  const ms = Date.now() - started;
  graph.close();
  const db = new DatabaseSync('.codegraph/codegraph.db');
  const edges = db.prepare("select s.qualified_name || ' ' || e.kind || ' ' || t.qualified_name || ' ' || coalesce(e.line, '') || ' ' || coalesce(e.metadata, '') as edge from edges e join nodes s on s.id = e.source join nodes t on t.id = e.target order by 1").all().map((r) => r.edge);
  const pending = db.prepare("select value from project_metadata where key = 'synthesis_pending'").get()?.value;
  process.stdout.write(JSON.stringify({ log, edges, pending, ms }));
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
`;

interface Run { log: string[]; edges: string[]; pending: string; ms: number }

describe.skipIf(process.platform === 'win32')('synthesis passes of a sync on workers', () => {
  let root: string;
  let copies: string[];
  const env = { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', DO_NOT_TRACK: '1', CODEGRAPH_NO_PARALLEL_RESOLVE: '' };

  beforeEach(() => {
    copies = [];
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-sync-workers-'));
    for (const [file, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    const init = spawnSync(process.execPath, [path.join(dist, 'bin/codegraph.js'), 'init', '-y', root], { cwd: root, encoding: 'utf8', env });
    expect(init.status, init.stderr).toBe(0);
  });

  afterEach(() => {
    for (const dir of [root, ...copies]) fs.rmSync(dir, { recursive: true, force: true });
  });

  function sync(extra: NodeJS.ProcessEnv, sabotage = ''): Run {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-sync-workers-'));
    copies.push(dir);
    fs.cpSync(root, dir, { recursive: true });
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', SCRIPT, dist, sabotage], {
      cwd: dir, encoding: 'utf8', timeout: 20_000, env: { ...env, CODEGRAPH_RESOLVE_WORKERS: '2', ...extra },
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as Run;
  }

  const onWorkers = { CODEGRAPH_SYNC_POOL_MIN_NODES: '0' };

  it('gives the edges the main thread gives, and has ended the workers before it stores them', () => {
    const alone = sync({});
    expect(alone.log).toEqual(['publish']);
    // What each half of the overlay is for: Go dispatch needs the unstored edges, and must not read the stored ones.
    expect(alone.edges.some((e) => /^Store::Load calls Disk::Load .*interface-impl/.test(e))).toBe(true);
    expect(alone.edges.some((e) => /^Store::Save calls Tape::Save /.test(e))).toBe(false);
    expect(alone.edges.some((e) => /^pay calls onPaid /.test(e))).toBe(true);
    expect(alone.edges.some((e) => /^send calls onSent /.test(e))).toBe(false);

    const pooled = sync(onWorkers);
    expect(pooled.log).toEqual(['pool', 'pass', 'exit', 'exit', 'publish']);
    expect(pooled.edges).toEqual(alone.edges);
    expect(pooled.pending).toBe('0');
  }, 60_000);

  // [what goes wrong, how]
  it.each([
    ['cannot stage the edges', "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.postMessage = (m) => post(m.type === 'stage' ? { ...m, edges: null } : m);"],
    ['dies before it staged them', "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.postMessage = (m) => m.type === 'stage' ? void w.terminate() : post(m);"],
    ['never answers', "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.postMessage = (m) => { if (m.type !== 'stage') post(m); }; const later = setTimeout; globalThis.setTimeout = (fn, ms) => later(fn, ms === 30000 ? 300 : ms);"],
    ['dies in a pass', "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.postMessage = (m) => m.type === 'synth' ? void w.terminate() : post(m);"],
    ['hangs in a pass', "const w = pool.workers[1].worker, post = w.postMessage.bind(w); w.postMessage = (m) => { if (m.type !== 'synth') post(m); }; const later = setTimeout; globalThis.setTimeout = (fn, ms) => later(fn, ms === 600000 ? 300 : ms);"],
    ['never starts', "pool.ready = () => new Promise(() => {}); const later = setTimeout; globalThis.setTimeout = (fn, ms) => later(fn, ms === 30000 ? 300 : ms);"],
  ])('keeps every edge when a worker %s', (_what, sabotage) => {
    const pooled = sync(onWorkers, sabotage);
    expect(pooled.log[0]).toBe('pool');
    expect(pooled.log.indexOf('publish')).toBe(pooled.log.length - 1);
    expect(pooled.log.filter((e) => e === 'exit')).toHaveLength(2);
    expect(pooled.edges).toEqual(sync({}).edges);
    expect(pooled.pending).toBe('0');
    // A worker already gone is not waited for (5 s).
    expect(pooled.ms).toBeLessThan(5000);
  }, 60_000);

  it('starts no worker when the project is small or workers are turned off', () => {
    expect(sync({ CODEGRAPH_SYNC_POOL_MIN_NODES: '' }).log).toEqual(['publish']);
    expect(sync({ ...onWorkers, CODEGRAPH_RESOLVE_WORKERS: '0' }).log).toEqual(['publish']);
    expect(sync({ ...onWorkers, CODEGRAPH_NO_PARALLEL_RESOLVE: '1' }).log).toEqual(['publish']);
  }, 60_000);
});

describe('syncPassesWorthWorkers', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is for a project large enough to gain, and not so large that a failed pass is skipped', () => {
    expect([19_999, 20_000, 1_500_000, 1_500_001].map((n) => syncPassesWorthWorkers(n, 'linux'))).toEqual([false, true, true, false]);
    expect(syncPassesWorthWorkers(50_000, 'win32')).toBe(false);
    vi.stubEnv('CODEGRAPH_SYNC_POOL_MIN_NODES', '100');
    expect([99, 100, 1_500_001].map((n) => syncPassesWorthWorkers(n, 'linux'))).toEqual([false, true, false]);
    vi.stubEnv('CODEGRAPH_SYNC_POOL_MIN_NODES', 'lots');
    expect(syncPassesWorthWorkers(19_999, 'linux')).toBe(false);
  });
});
