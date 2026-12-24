/**
 * What resolution reads from an MSBuild project file (`.fsproj`): the F#
 * compile order, read from the file's elements by name, wherever they stand,
 * as MSBuild evaluates a project without conditions.
 */

/** An element of an MSBuild file: its attributes by lower-cased name, and the text between its tags. */
export interface MsbuildElement {
  name: string;
  attributes: ReadonlyMap<string, string>;
  text: string;
}

const START_TAG = /<([A-Za-z][\w.-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
const ATTRIBUTE = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** The elements of `xml` named one of `names` (lower-cased), in document order. Comments and character data hold none. */
export function msbuildElements(xml: string, names: ReadonlySet<string>): MsbuildElement[] {
  const text = xml.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  const found: MsbuildElement[] = [];
  // Lower-cased once: an element's closing tag is found in it, case aside.
  const lower = text.toLowerCase();
  for (const tag of text.matchAll(START_TAG)) {
    const name = tag[1]!;
    if (!names.has(name.toLowerCase())) continue;
    const attributes = new Map<string, string>();
    for (const a of tag[2]!.matchAll(ATTRIBUTE)) attributes.set(a[1]!.toLowerCase(), a[2] ?? a[3] ?? '');
    let inner = '';
    if (tag[3] !== '/') {
      const start = tag.index! + tag[0].length;
      const end = lower.indexOf(`</${name.toLowerCase()}`, start);
      inner = end < 0 ? '' : text.slice(start, end);
    }
    found.push({ name, attributes, text: inner });
  }
  return found;
}

/** The paths an item's `Include` names, with `/` separators: `A.fs;B.fs` names two; a wildcard or a property names no one file. */
function includedPaths(element: MsbuildElement): string[] {
  const include = element.attributes.get('include');
  if (include === undefined) return [];
  return include.split(';').map((i) => i.trim())
    .filter((i) => i !== '' && !/[*?]|\$\(/.test(i))
    .map((i) => i.replace(/\\/g, '/'));
}

const COMPILE_ITEMS: ReadonlySet<string> = new Set(['compilebefore', 'compile', 'compileafter']);

/**
 * A project file's compile items, with `/` separators, in the order F#
 * compiles them: `<CompileBefore>`, then `<Compile>`, then `<CompileAfter>`,
 * each in document order, whatever order the element's attributes are in.
 */
export function fsprojCompileItems(xml: string): string[] {
  const groups = new Map<string, string[]>([...COMPILE_ITEMS].map((name) => [name, []]));
  for (const element of msbuildElements(xml, COMPILE_ITEMS)) groups.get(element.name.toLowerCase())!.push(...includedPaths(element));
  return [...groups.get('compilebefore')!, ...groups.get('compile')!, ...groups.get('compileafter')!];
}

/** What resolution reads from a project file, as text: what a sync compares to tell whether it changed. */
export function msbuildDigestText(xml: string): string {
  return fsprojCompileItems(xml).join('\n');
}
