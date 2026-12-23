// compare-csharp.mjs DIST ROOT OUT: index each project into-csharp.fsx has read, and compare the C# members its F#
// file links to with the ones the compiler gives. Everything but what is right goes to OUT, the counts to the screen.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const [dist, root, out] = process.argv.slice(2);
const { CodeGraph } = createRequire(import.meta.url)(path.resolve(dist, 'index.js'));
const rowsOf = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => line.split('\t'));
const linesOf = (file) => fs.readFileSync(file, 'utf8').split('\n');

const rows = [];
const all = fs.readdirSync(root).filter((d) => fs.existsSync(path.join(root, d, 'Lib.cs'))).sort();
const projects = all.filter((d) => fs.existsSync(path.join(root, d, 'fs-uses.tsv')));
if (projects.length < all.length) console.log(`${all.length - projects.length} of ${all.length} libraries do not compile, and are left out: see library-errors.tsv`);
for (const project of projects) {
  const dir = path.join(root, project);
  /** Where each declaration starts, as `file:line:column`. */
  const placeOf = new Map(rowsOf(path.join(dir, 'declared.tsv')).map(([id, , at]) => [id, at]));
  /** The library's methods each line of Use.fs calls, by where they are declared. */
  const called = new Map();
  for (const [line, , , from, id] of rowsOf(path.join(dir, 'fs-uses.tsv'))) {
    if (from !== 'Lib' || !id.startsWith('M:') || id.includes('.#ctor') || !placeOf.has(id)) continue;
    called.set(Number(line), (called.get(Number(line)) ?? new Map()).set(placeOf.get(id), id));
  }
  const rejected = new Set(rowsOf(path.join(dir, 'fs-errors.tsv')).map(([, line]) => Number(line)));
  const use = linesOf(path.join(dir, 'Use.fs'));
  const written = ([file, line]) => linesOf(path.join(dir, file))[line - 1].trim();
  const add = (verdict, line, target, says) => rows.push({
    verdict, accepted: !rejected.has(line),
    text: [project, line, `${target}: ${written(target.split(':'))}`, says, use[line - 1].trim()].join('\t'),
  });

  const index = path.join(dir, '.codegraph');
  fs.rmSync(index, { recursive: true, force: true });
  const graph = await CodeGraph.init(dir, { index: true });
  const linked = new Set();
  for (const edge of graph.getOutgoingEdgesFrom(graph.getNodesInFile('Use.fs').map((n) => n.id))) {
    const target = graph.getNode(edge.target);
    if (!target?.filePath.endsWith('.cs') || target.kind !== 'method') continue;
    const place = `${target.filePath}:${target.startLine}:${target.startColumn}`;
    linked.add(`${edge.line}>${place}`);
    const meant = called.get(edge.line);
    add(meant?.has(place) ? 'right' : 'wrong', edge.line, place, [...(meant?.values() ?? [])].join(' '));
  }
  for (const [line, methods] of called) for (const [target, id] of methods) if (!linked.has(`${line}>${target}`)) add('missing', line, target, id);
  graph.close();
  fs.rmSync(index, { recursive: true, force: true });
}

const judged = (accepted) => (accepted ? 'accepted' : 'rejected');
fs.writeFileSync(out, rows.filter((r) => r.verdict !== 'right').map((r) => `${r.verdict}\t${judged(r.accepted)}\t${r.text}\n`).join(''));
const table = {};
for (const { verdict, accepted } of rows) (table[verdict] ??= { accepted: 0, rejected: 0 })[judged(accepted)]++;
console.table(table);
