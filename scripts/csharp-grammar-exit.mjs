#!/usr/bin/env node
/**
 * Can a newer C# grammar read what 0.25.2 cannot, so that 0.23.5 and the
 * fallback to it can go? (docs/grammars/tree-sitter-c-sharp.md)
 *
 * Reads each input three ways with this checkout's `dist/` (npm run build
 * first): as indexed, with 0.23.5 alone, and with the newer grammar's own tree
 * even where that tree has an error. It lists
 *   - the inputs the newer grammar reports an error in (or a `union`);
 *   - those of them whose result is not exactly 0.23.5's (there must be none);
 *   - what the newer grammar's own tree would lose or add there: symbols, and
 *     links by kind and name. 0.23.5 can go when nothing is lost that was right.
 *
 * Usage:
 *   node scripts/csharp-grammar-exit.mjs [--grammar new.wasm] [--main <dist>]
 *        [--fetch <dir>] [--all] [file-or-dir...]
 *
 * With no path it reads __tests__/fixtures/csharp-error-inputs/, small files,
 * one for each shape known to fail. --fetch downloads the real files 0.25.2
 * reports an error in (real-files.json there, 101 of them) into <dir> and
 * reads those as well. --grammar tries another build of the newer grammar.
 * --main compares with another checkout's dist (a build from before 0.25.2)
 * in place of this one's own 0.23.5. --all prints every difference.
 *
 * Exits 1 when a file that falls back differs from 0.23.5's result.
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(root, '__tests__', 'fixtures', 'csharp-error-inputs');
const require = createRequire(import.meta.url);

const options = { grammar: null, main: null, fetch: null, all: false };
const paths = [];
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === '--all') options.all = true;
  else if (/^--(grammar|main|fetch)$/.test(arg)) options[arg.slice(2)] = resolve(process.argv[++i]);
  else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
  else paths.push(resolve(arg));
}

// The kernel has 0.23.5 alone, and these are the switches this script sets itself.
process.env.CODEGRAPH_KERNEL = '0';
delete process.env.CODEGRAPH_CSHARP_GRAMMAR;

/** The engine in `dist`: its extraction, its grammars, its C# extractor class. */
async function engine(dist, newerWasm) {
  const load = (file) => require(join(dist, 'extraction', file));
  const [{ extractFromSource }, grammars, { TreeSitterExtractor }] = [load('index.js'), load('grammars.js'), load('tree-sitter.js')];
  await grammars.initGrammars();
  await grammars.loadGrammarsForLanguages(['csharp'], newerWasm ? { 'csharp-next': readFileSync(newerWasm) } : undefined);
  const failed = grammars.getUnavailableGrammarErrors().csharp;
  if (failed) throw new Error(`C# grammar of ${dist}: ${failed}`);
  return { extract: (file, source) => extractFromSource(file, source, 'csharp'), TreeSitterExtractor };
}

const own = await engine(join(root, 'dist'), options.grammar);
const main = options.main ? await engine(options.main) : null;
const proto = own.TreeSitterExtractor.prototype;
const readWithNewer = proto.readWithNewerCsharp;

let fellBack = false;
proto.readWithNewerCsharp = function (...args) {
  const tree = readWithNewer.apply(this, args);
  fellBack = tree === null;
  return tree;
};

function asIndexed(file, source) {
  fellBack = false;
  const result = own.extract(file, source);
  return { result, fellBack };
}

function with0235(file, source) {
  if (main) return main.extract(file, source);
  process.env.CODEGRAPH_CSHARP_GRAMMAR = '0.23.5';
  try {
    return own.extract(file, source);
  } finally {
    delete process.env.CODEGRAPH_CSHARP_GRAMMAR;
  }
}

/** The newer grammar's tree whatever it holds, or null when it ran out of time. */
function withNewerAlone(file, source) {
  const guarded = proto.readWithNewerCsharp;
  let read = false;
  proto.readWithNewerCsharp = function (parser, text) {
    const tree = parser.parse(text);
    read = tree !== null;
    this.newerCsharp = read;
    return tree;
  };
  try {
    const result = own.extract(file, source);
    return read ? result : null;
  } finally {
    proto.readWithNewerCsharp = guarded;
  }
}

const whole = (r) => JSON.stringify([r.nodes.map(({ updatedAt: _t, ...n }) => n), r.edges, r.unresolvedReferences, r.errors]);
const facts = (r) => [
  ...r.nodes.map((n) => `${n.kind} ${n.qualifiedName}`),
  ...r.unresolvedReferences.filter((u) => u.referenceName.length < 80).map((u) => `${u.referenceKind} -> ${u.referenceName} (line ${u.line})`),
];
/** What `a` has more often than `b`. */
function minus(a, b) {
  const left = new Map();
  for (const x of b) left.set(x, (left.get(x) ?? 0) + 1);
  return a.filter((x) => {
    const n = left.get(x) ?? 0;
    if (n > 0) left.set(x, n - 1);
    return n === 0;
  });
}

function* csFiles(path) {
  if (!statSync(path).isDirectory()) return void (yield path);
  for (const name of readdirSync(path).sort()) {
    const child = join(path, name);
    if (statSync(child).isDirectory()) yield* csFiles(child);
    else if (name.endsWith('.cs')) yield child;
  }
}

async function fetchReal(dir) {
  for (const [project, files] of Object.entries(JSON.parse(readFileSync(join(FIXTURES, 'real-files.json'), 'utf8')))) {
    const [repo, commit] = project.split('@');
    for (const file of files) {
      const target = join(dir, repo.replace('/', '_'), file);
      if (existsSync(target)) continue;
      const response = await fetch(`https://raw.githubusercontent.com/${repo}/${commit}/${file.split('/').map(encodeURIComponent).join('/')}`);
      if (!response.ok) {
        console.log(`not fetched (${response.status}): ${project} ${file}`);
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, Buffer.from(await response.arrayBuffer()));
    }
  }
}

if (options.fetch) await fetchReal(options.fetch);
const inputs = paths.length ? paths : [FIXTURES];
if (options.fetch) inputs.push(options.fetch);

const count = { files: 0, notRead: 0, notEqual: 0, lose: 0, lost: 0, gained: 0 };
for (const input of inputs) {
  for (const path of csFiles(input)) {
    const source = readFileSync(path, 'utf8');
    const name = relative(input, path) || path;
    count.files++;
    const indexed = asIndexed(path, source);
    if (!indexed.fellBack) continue;
    count.notRead++;
    const old = with0235(path, source);
    const equal = whole(indexed.result) === whole(old);
    if (!equal) count.notEqual++;
    const alone = withNewerAlone(path, source);
    const lost = alone ? minus(facts(old), facts(alone)) : [];
    const gained = alone ? minus(facts(alone), facts(old)) : [];
    if (lost.length) count.lose++;
    count.lost += lost.length;
    count.gained += gained.length;
    console.log(`${equal ? 'falls back' : 'DIFFERS FROM 0.23.5'}  ${name}  its own tree: ${alone ? `-${lost.length} +${gained.length}` : 'none'}`);
    for (const x of options.all ? lost : lost.slice(0, 3)) console.log(`    - ${x}`);
    if (options.all) for (const x of gained) console.log(`    + ${x}`);
  }
}
console.log(
  `${count.files} files: the newer grammar cannot read ${count.notRead} cleanly; ${count.notEqual} of those differ from ${main ? "the other build's result" : "0.23.5's result"}; ` +
    `its own tree would lose something in ${count.lose} (${count.lost} lost, ${count.gained} added)`
);
process.exitCode = count.notEqual ? 1 : 0;
