/**
 * compare.mjs DIST ROOT OUT [OLD]: index every project of ROOT that referee.sh
 * has read with the build at DIST, and hold each F# edge against what the
 * compiler says the name on that line means.
 *
 *   right     the compiler means the declaration the edge goes to
 *   overload  another declaration of the same name in the same owner
 *   unsure    one of several of that name, which the compiler finds in a signature file (`.fsi`)
 *   wrong     something else of that name
 *   nouse     the compiler reports no such name on the line (macros, `open`s)
 *   missing   a name the compiler resolves inside the project, with no edge
 *
 * OUT gets a row for each that is not right. The compiler still guesses on a
 * line it rejects, which proves nothing: those rows are counted apart, and so
 * is every row of a random program whose library it rejects. With
 * OLD, the OUT of an earlier build, the rows that are new are printed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const [dist, root, out, old] = process.argv.slice(2);
if (!out) throw new Error('usage: compare.mjs DIST ROOT OUT [OLD]');
const { CodeGraph } = createRequire(import.meta.url)(path.resolve(dist, 'index.js'));

const rowsOf = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t'));
const plain = (name) => name.replace(/^\(\s*|\s*\)$/g, '').replace(/^``|``$/g, '');
const dotted = (name) => name.replace(/\W+/g, '.').replace(/^\./, '');
const isFsharp = (file) => /\.fsx?$/.test(file);
const LINKABLE = new Set(['let', 'member', 'property', 'ctor', 'case', 'type', 'apcase']);

/** The lines of a file an `#if` with no symbol defined (but COMPILED) leaves out. */
function inactiveLines(lines) {
  const off = new Set();
  const open = [];
  const holds = (condition) => {
    const js = condition.replace(/\/\/.*$/, '').replace(/[A-Za-z_]\w*/g, (w) => (w === 'COMPILED' ? '1' : '0'));
    return /^[\s01!&|()]+$/.test(js) && Boolean(Function(`return (${js})`)());
  };
  lines.forEach((text, i) => {
    const start = text.match(/^\s*#if\b(.*)/);
    if (start) open.push(holds(start[1]));
    else if (/^\s*#else\b/.test(text)) open[open.length - 1] = !open[open.length - 1];
    else if (/^\s*#endif\b/.test(text)) open.pop();
    else if (open.includes(false)) off.add(i + 1);
  });
  return off;
}

const rows = [];
for (const project of fs.readdirSync(root).filter((d) => fs.existsSync(path.join(root, d, 'uses.tsv'))).sort()) {
  const dir = path.join(root, project);
  const index = path.join(dir, '.codegraph');
  fs.rmSync(index, { recursive: true, force: true });
  const uses = rowsOf(path.join(dir, 'uses.tsv'))
    .map(([file, line, column, endLine, endColumn, role, kind, name, full, toFile, toLine]) => ({ file, line: +line, column: +column, endLine: +endLine, endColumn: +endColumn, role, kind, name: plain(name), full, toFile, toLine: +toLine }))
    .filter((u) => u.role === 'use' && u.file !== 'ext');
  const errors = rowsOf(path.join(dir, 'errors.tsv'));
  const rejected = new Set(errors.map(([file, line]) => `${file}:${line}`));
  const last = fs.readFileSync(path.join(dir, 'order.txt'), 'utf8').split('\n').filter(Boolean).pop();
  const spoilt = fs.existsSync(path.join(dir, 'whole')) && errors.some(([file]) => file !== last);
  const byLine = new Map();
  for (const u of uses) for (let l = u.line; l <= u.endLine; l++) byLine.set(`${u.file}:${l}`, [...(byLine.get(`${u.file}:${l}`) ?? []), u]);

  const texts = new Map();
  const textOf = (file) => {
    if (!texts.has(file)) {
      const lines = fs.readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/);
      texts.set(file, { lines, off: inactiveLines(lines) });
    }
    return texts.get(file);
  };
  const add = (verdict, file, line, kind, target, says) =>
    rows.push([verdict, project, `${file}:${line}`, kind, target, says, (textOf(file).lines[line - 1] ?? '').trim(), spoilt || rejected.has(`${file}:${line}`) ? 'rejected' : 'accepted']);

  const graph = await CodeGraph.init(dir, { index: true });
  const nodes = graph.getFiles().flatMap((f) => graph.getNodesInFile(f.path));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const linked = new Set();
  for (let i = 0; i < nodes.length; i += 5000) {
    for (const edge of graph.getOutgoingEdgesFrom(nodes.slice(i, i + 5000).map((n) => n.id))) {
      const from = byId.get(edge.source);
      const to = byId.get(edge.target);
      if (edge.kind === 'contains' || !from || !to || edge.line == null || !isFsharp(from.filePath) || !isFsharp(to.filePath)) continue;
      if (textOf(from.filePath).off.has(edge.line) || textOf(to.filePath).off.has(to.startLine)) continue;
      const at = byLine.get(`${from.filePath}:${edge.line}`) ?? [];
      const name = plain(to.name);
      const owned = dotted(to.qualifiedName);
      const inside = (u) => u.toFile === to.filePath && u.toLine >= to.startLine && u.toLine <= to.endLine;
      const inSignature = (u) => u.toFile === `${to.filePath}i` && dotted(u.full).endsWith(owned);
      // The name at the edge's own place where the compiler reports one there; else any on the line.
      const covers = (u) => (u.line < edge.line || u.column <= edge.column) && (u.endLine > edge.line || u.endColumn > edge.column);
      const alike = at.filter((u) => u.name === name || u.name === name.split('.').pop() || (u.kind === 'ctor' && u.full.split('.').pop() === name));
      const there = edge.column == null ? [] : alike.filter(covers);
      const named = there.length > 0 ? there : alike;
      const right = [
        ...at.filter((u) => u.kind === 'field' && edge.kind === 'instantiates' && inside(u)),
        ...named.filter((u) => (u.kind === 'namespace' && to.kind === 'namespace') || inSignature(u) || (inside(u) && (u.toLine === to.startLine || u.name === name || u.kind === 'ctor'))),
      ];
      const overload = named.some((u) => u.toFile !== 'ext' && u.full.split('.').pop() === name && `.${owned}`.endsWith(`.${dotted(u.full).split('.').slice(-2).join('.')}`));
      for (const u of right) linked.add(u);
      const several = right.length > 0 && right.every(inSignature) && nodes.filter((n) => n.filePath === to.filePath && n.qualifiedName === to.qualifiedName).length > 1;
      const verdict = several ? 'unsure' : right.length > 0 ? 'right' : named.length === 0 ? 'nouse' : overload ? 'overload' : 'wrong';
      add(verdict, from.filePath, edge.line, edge.kind, `${to.filePath}:${to.startLine}:${to.kind}:${to.qualifiedName}`, named.map((u) => `${u.kind}=${u.toFile}:${u.toLine}:${u.full}`).join(' | '));
    }
  }
  const place = (u) => `${u.file}:${u.line}:${u.toFile}:${u.toLine}`;
  const done = new Set([...linked].map(place));
  for (const u of uses) {
    if (!LINKABLE.has(u.kind) || !isFsharp(u.toFile) || done.has(place(u)) || textOf(u.file).off.has(u.line)) continue;
    done.add(place(u));
    add('missing', u.file, u.endLine, u.kind, `${u.toFile}:${u.toLine}:${u.full}`, '');
  }
  graph.close();
  fs.rmSync(index, { recursive: true, force: true });
}

const totals = {};
for (const [verdict, , , , , , , line] of rows) {
  totals[verdict] ??= { accepted: 0, rejected: 0 };
  totals[verdict][line]++;
}
console.table(totals);
const kept = rows.filter(([verdict]) => verdict !== 'right');
fs.writeFileSync(out, kept.map((r) => r.join('\t')).join('\n') + '\n');
if (old) {
  const before = new Set(fs.readFileSync(old, 'utf8').split('\n'));
  const fresh = kept.filter((r) => r[0] !== 'nouse' && r[7] === 'accepted' && !before.has(r.join('\t')));
  console.log(`${fresh.length} new since ${old}`);
  for (const r of fresh.slice(0, 60)) console.log(`  ${r.join(' | ').slice(0, 260)}`);
}
