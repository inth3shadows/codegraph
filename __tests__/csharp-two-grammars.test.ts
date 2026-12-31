/**
 * Which grammar a C# file is read with: the newer one where it reads the file
 * without an error, tree-sitter-c-sharp 0.23.5 for every other file
 * (docs/grammars/tree-sitter-c-sharp.md).
 *
 * The newer grammar recovers worse from text that is not valid C# (two
 * branches of an `#if` kept side by side, a missing brace), so such a file must
 * give exactly what 0.23.5 gives: nodes, edges, references and errors, in
 * order. `CODEGRAPH_CSHARP_GRAMMAR=0.23.5` is that result, and what each case
 * is compared with. `fixtures/csharp-error-inputs/` holds a small file for each
 * shape real files and reviews turned up; `scripts/csharp-grammar-exit.mjs`
 * runs the same files, and real ones, against another grammar.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { Parser, Tree } from 'web-tree-sitter';
import { extractFromSource } from '../src/extraction';
import {
  getNewerCsharpParser, getParser, getSupportedLanguages, initGrammars, isLanguageSupported, loadGrammarsForLanguages, resetParser,
} from '../src/extraction/grammars';
import { blankCsharpPreprocessorDirectives } from '../src/extraction/languages/csharp';
import { getKernel, kernelRoutes, resetKernelForTests } from '../src/extraction/kernel';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import type { ExtractionResult, Language } from '../src/types';

const FIXTURES = path.join(__dirname, 'fixtures', 'csharp-error-inputs');
const INPUTS = fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.cs')).map((f) => [f, fs.readFileSync(path.join(FIXTURES, f), 'utf8').replace(/\r\n/g, '\n')] as const);
const KERNEL_PATH = path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH);

/** A clean file whose call to `H` only the newer grammar reads. */
const CLEAN = 'class C\n{\n    int V { get; set; }\n    int H(int x) => x;\n    void Set(C? m) { m?.V = H(3); }\n}\n';

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS', 'CODEGRAPH_CSHARP_GRAMMAR'] as const;
let savedEnv: Record<string, string | undefined>;

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['csharp', 'razor']);
});

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.CODEGRAPH_KERNEL = '0';
  resetKernelForTests();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetKernelForTests();
});

/** The whole result in emission order, without the times. */
function whole(r: ExtractionResult): string {
  return JSON.stringify([r.nodes.map(({ updatedAt: _t, ...n }) => n), r.edges, r.unresolvedReferences, r.errors], null, 1);
}

/** `run` with the newer grammar switched off. */
function with0235<T>(run: () => T): T {
  process.env.CODEGRAPH_CSHARP_GRAMMAR = '0.23.5';
  try {
    return run();
  } finally {
    delete process.env.CODEGRAPH_CSHARP_GRAMMAR;
  }
}

const extract = (source: string, file = 'src/A.cs', language: Language = 'csharp'): ExtractionResult => extractFromSource(file, source, language);
const callsOf = (r: ExtractionResult): string[] => r.unresolvedReferences.filter((u) => u.referenceKind === 'calls').map((u) => u.referenceName);

describe('a file the newer C# grammar cannot read cleanly', () => {
  it.each(INPUTS)('%s gives what 0.23.5 gives', (name, source) => {
    for (const text of [source, source.replace(/\n/g, '\r\n')]) {
      const tree = getNewerCsharpParser()!.parse(blankCsharpPreprocessorDirectives(text))!;
      if (name === 'union-declaration.cs') expect(tree.rootNode.descendantsOfType('union_declaration').length).toBeGreaterThan(0);
      else expect(tree.rootNode.hasError, 'an input the newer grammar reads tests nothing').toBe(true);
      tree.delete();
      expect(whole(extract(text))).toBe(whole(with0235(() => extract(text))));
    }
  });

  it.each([
    ['a file-scoped namespace', 'namespace N;\n', ''],
    ['a namespace with its own braces', 'namespace N {\n', '}\n'],
  ])('a class without its `{` and 14,000 methods gives what 0.23.5 gives, in time (%s)', (_name, before, after) => {
    const source = `${before}class A\n${Array.from({ length: 14_000 }, (_x, i) => ` void M${i}(){ F(${i}); }\n`).join('')}}\n${after}`;
    const started = Date.now();
    const result = extract(source);
    const took = Date.now() - started;
    expect(callsOf(result)).toHaveLength(14_000);
    expect(result.errors).toEqual([]);
    expect(whole(result)).toBe(whole(with0235(() => extract(source))));
    // The newer grammar alone runs past the whole budget here; it has a quarter of it.
    expect(took).toBeLessThan(20_000);
  }, 120_000);
});

describe('a file the newer C# grammar reads cleanly', () => {
  it('is read with it', () => {
    expect(callsOf(extract(CLEAN))).toEqual(['H']);
    expect(callsOf(with0235(() => extract(CLEAN)))).toEqual(['m.V']);
  });

  it('`union` as an ordinary name does not send it to 0.23.5; as a type it does, and gives what that gives', () => {
    const named = CLEAN.replace('int H(int x) => x;', 'int H(int x) { var union = x; return union; }');
    expect(callsOf(extract(named))).toEqual(['H']);
    const typed = CLEAN.replace('int H(int x) => x;', 'union Pet; int H(int x) => x;'); // read as a declaration of `Pet`
    expect(extract(typed).nodes.map((n) => `${n.kind} ${n.name}`)).toContain('field Pet');
    expect(whole(extract(typed))).toBe(whole(with0235(() => extract(typed))));
  });

  it('CRLF line ends change nothing but the line ends', () => {
    const plain = (r: ExtractionResult): string => whole(r).replace(/\\r/g, '');
    expect(plain(extract(CLEAN.replace(/\n/g, '\r\n')))).toBe(plain(extract(CLEAN)));
  });
});

describe('a Razor view\'s C# blocks follow the same rule, each on its own', () => {
  const view = (first: string): string => `@page "/p"\n@code {\n${first}}\n@code {\n    void Go(C? m) { m?.V = H(3); }\n}\n`;

  it('a block it reads cleanly is read with the newer grammar beside one it cannot', () => {
    const source = view('    void T(int i) {\n        if (i > 0 ||\n#if A\n            i < 1)\n#else\n            i < 2)\n#endif\n        { return; }\n        Join(i);\n    }\n');
    expect(callsOf(extract(source, 'Pages/P.razor', 'razor'))).toEqual(['Join', 'H']);
    expect(callsOf(with0235(() => extract(source, 'Pages/P.razor', 'razor')))).toEqual(['Join', 'm.V']);
  });

  it('a view with no block it reads cleanly gives what 0.23.5 gives', () => {
    for (const [, source] of INPUTS) {
      const text = `@model Foo\n@functions {\n${source}\n}\n`;
      const block = getNewerCsharpParser()!.parse(blankCsharpPreprocessorDirectives(`class __RazorCode__ {\n${source}\n}`))!;
      const fallsBack = block.rootNode.hasError;
      block.delete();
      if (fallsBack) expect(whole(extract(text, 'Views/V.cshtml', 'razor'))).toBe(whole(with0235(() => extract(text, 'Views/V.cshtml', 'razor'))));
    }
  });
});

describe('a C# text with more than 1,000 `is` words', () => {
  // `v is A || v is B || …` crashes the newer grammar from about 2,040 terms on
  // ("memory access out of bounds"). The words count wherever they stand.
  const tests = (count: number): string => `    void T(object o) {\n${'        F(o is C);\n'.repeat(count)}    }\n`;
  const file = (count: number): string => CLEAN.replace('    int H', `${tests(count)}    int H`);
  const view = (count: number): string => `@page "/p"\n@code {\n${tests(count)}    void Go(C? m) { m?.V = H(3); }\n}\n@code {\n    void On(C? m) { m?.V = H(4); }\n}\n`;
  /** The calls of `V` and `H`, which tell the grammars apart, and how often the newer one parsed. */
  const read = (source: string, name: string, language: Language): [string[], number] => {
    const newer = getNewerCsharpParser()!;
    const parse = newer.parse.bind(newer);
    let parses = 0;
    newer.parse = ((...args: Parameters<Parser['parse']>) => {
      parses++;
      return parse(...args);
    }) as Parser['parse'];
    try {
      return [callsOf(extract(source, name, language)).filter((c) => c !== 'F'), parses];
    } finally {
      delete (newer as unknown as Record<string, unknown>).parse;
    }
  };

  it('is never given to the newer grammar, and gives what 0.23.5 gives', () => {
    expect(read(file(1_000), 'src/A.cs', 'csharp')).toEqual([['H'], 1]);
    expect(read(file(1_001), 'src/A.cs', 'csharp')).toEqual([['m.V'], 0]);
    expect(whole(extract(file(1_001)))).toBe(whole(with0235(() => extract(file(1_001)))));
  });

  it('nor is a Razor block, and the view\'s next block is still read with it', () => {
    expect(read(view(1_000), 'Pages/P.razor', 'razor')).toEqual([['H', 'H'], 2]);
    expect(read(view(1_001), 'Pages/P.razor', 'razor')).toEqual([['m.V', 'H'], 1]);
  });

  it('counts the word alone', () => {
    const source = file(1_000).replace('int V', '/* this island is_ _is isIs */ int V');
    expect(read(source, 'src/A.cs', 'csharp')).toEqual([['H'], 1]);
    expect(read(source.replace('isIs', 'is'), 'src/A.cs', 'csharp')).toEqual([['m.V'], 0]);
  });
});

describe('the newer C# grammar out of time', () => {
  /** `run` with the newer grammar's `parse` replaced. */
  function withNewerParse<T>(parse: Parser['parse'], run: () => T): T {
    const parser = getNewerCsharpParser()!;
    parser.parse = parse; // over the prototype's
    try {
      return run();
    } finally {
      delete (parser as unknown as Record<string, unknown>).parse;
    }
  }

  it('has a quarter of the file\'s budget, and the file is then what 0.23.5 gives', () => {
    let gaveUpAfter = -1;
    const endless = ((_read: unknown, _old: unknown, options: { progressCallback: () => unknown }) => {
      const started = Date.now();
      while (!options.progressCallback());
      gaveUpAfter = Date.now() - started;
      return null;
    }) as unknown as Parser['parse'];
    const result = withNewerParse(endless, () => new TreeSitterExtractor('src/A.cs', CLEAN, 'csharp').extract(2_000));
    expect(gaveUpAfter).toBeGreaterThanOrEqual(500);
    expect(gaveUpAfter).toBeLessThan(1_000);
    expect(whole(result)).toBe(whole(with0235(() => extract(CLEAN))));
    // The parser is good for the next file.
    expect(callsOf(extract(CLEAN))).toEqual(['H']);
  });

  it('a tree it gives up is freed before 0.23.5 parses', () => {
    const newer = getNewerCsharpParser()!;
    const old = getParser('csharp')!;
    const order: string[] = [];
    const parseOld = old.parse.bind(old);
    old.parse = ((...args: Parameters<Parser['parse']>) => {
      order.push('0.23.5 parses');
      return parseOld(...args);
    }) as Parser['parse'];
    try {
      const parseNewer = newer.parse.bind(newer);
      withNewerParse(((...args: Parameters<Parser['parse']>) => {
        const tree = parseNewer(...args) as Tree;
        const free = tree.delete.bind(tree);
        tree.delete = () => {
          order.push('freed');
          free();
        };
        return tree;
      }) as Parser['parse'], () => extract('class C { void M( { } }\n'));
    } finally {
      delete (old as unknown as Record<string, unknown>).parse;
    }
    expect(order).toEqual(['freed', '0.23.5 parses']);
  });
});

describe('the newer C# grammar in the loader', () => {
  it('is no language of its own, and the parser other code asks for stays 0.23.5', () => {
    expect(getSupportedLanguages().filter((l) => /csharp|c_sharp/.test(l))).toEqual(['csharp']);
    expect(isLanguageSupported('csharp-next' as Language)).toBe(false);
    expect(getParser('csharp')!.language!.nodeTypeCount).not.toBe(getNewerCsharpParser()!.language!.nodeTypeCount);
    const tree = getParser('csharp')!.parse('class C { void M() { a?.B(1); } }\n')!;
    expect(tree.rootNode.descendantsOfType('conditional_access_expression')[0]!.parent!.type).toBe('invocation_expression');
    tree.delete();
  });

  it('is reset with the C# parser', () => {
    const [newer, old] = [getNewerCsharpParser(), getParser('csharp')];
    expect(getNewerCsharpParser()).toBe(newer);
    resetParser('csharp');
    expect(getNewerCsharpParser()).not.toBe(newer);
    expect(getParser('csharp')).not.toBe(old);
    expect(callsOf(extract(CLEAN))).toEqual(['H']);
  });

  describe('its file cannot be loaded', () => {
    const DAMAGED = { 'csharp-next': new Uint8Array([0, 1, 2, 3]) };
    beforeEach(() => vi.resetModules());

    it('C# files and views with C# report it, and nothing falls back in silence', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const grammars = await import('../src/extraction/grammars');
      const { extractFromSource: run } = await import('../src/extraction');
      await grammars.loadGrammarsForLanguages(['razor'], DAMAGED);
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/Failed to load the newer csharp grammar/)]);
      warn.mockRestore();
      expect(Object.keys(grammars.getUnavailableGrammarErrors())).toEqual(['csharp']);
      expect(grammars.getParser('csharp')).not.toBeNull();
      const file = run('src/A.cs', CLEAN, 'csharp');
      expect(file.nodes).toEqual([]);
      expect(file.errors.map((e) => [e.code, e.severity, e.filePath])).toEqual([['parser_error', 'error', 'src/A.cs']]);
      const view = run('Pages/P.razor', '@code {\n    void A() { B(); }\n}\n@code {\n    void C() { D(); }\n}\n', 'razor');
      expect(view.errors.map((e) => [e.code, e.severity, e.filePath])).toEqual([['parser_error', 'error', 'Pages/P.razor']]);
      expect(grammars.hasGrammarLoadFailure(view.errors)).toBe(true);
      // A view with no C# in it needs no C# grammar.
      expect(run('Pages/Q.razor', '@model Foo\n<Comp />\n', 'razor').errors).toEqual([]);
    });

    it('CODEGRAPH_CSHARP_GRAMMAR=0.23.5 does not need it', async () => {
      process.env.CODEGRAPH_CSHARP_GRAMMAR = '0.23.5';
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const grammars = await import('../src/extraction/grammars');
      const { extractFromSource: run } = await import('../src/extraction');
      expect(Object.keys(await grammars.readGrammarWasmBytes(['csharp']))).toEqual(['csharp']);
      await grammars.loadGrammarsForLanguages(['csharp', 'razor'], DAMAGED);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
      expect(grammars.getUnavailableGrammarErrors()).toEqual({});
      const file = run('src/A.cs', CLEAN, 'csharp');
      expect(file.errors).toEqual([]);
      expect(file.nodes.map((n) => n.name)).toContain('Set');
    });
  });

  it('its bytes are read ahead for the parse workers with C#\'s', async () => {
    const { readGrammarWasmBytes } = await import('../src/extraction/grammars');
    expect(Object.keys(await readGrammarWasmBytes(['csharp'])).sort()).toEqual(['csharp', 'csharp-next']);
    expect(Object.keys(await readGrammarWasmBytes(['razor'])).sort()).toEqual(['csharp', 'csharp-next', 'javascript', 'typescript']);
    expect(Object.keys(await readGrammarWasmBytes(['java']))).toEqual(['java']);
  });
});

describe.skipIf(!kernelBuilt)('a kernel that is there changes nothing', () => {
  const VIEW = '@code {\n    void Go(C? m) { m?.V = H(3); }\n}\n<script>f();</script>\n';

  it('by default C# and Razor are read the same with and without it', () => {
    const cases: Array<[string, string, Language]> = [
      ['src/A.cs', CLEAN, 'csharp'], ['Pages/P.razor', VIEW, 'razor'], ['Views/V.cshtml', VIEW, 'razor'],
      ...INPUTS.map(([name, source]): [string, string, Language] => [`src/${name}`, source, 'csharp']),
    ];
    for (const [file, source, language] of cases) {
      const without = whole(extract(source, file, language));
      delete process.env.CODEGRAPH_KERNEL;
      resetKernelForTests();
      expect(getKernel(), 'the kernel loads').not.toBeNull();
      expect(kernelRoutes(language), language).toBe(false);
      expect(whole(extract(source, file, language)), file).toBe(without);
      process.env.CODEGRAPH_KERNEL = '0';
      resetKernelForTests();
    }
  });
});
