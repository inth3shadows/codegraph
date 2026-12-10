/**
 * The count rules behind `codegraph merge-check`: what a merge breaks that
 * each side, on its own, did not.
 *
 * Each tree (the merge base, ours, theirs, and the tree git's merge produces)
 * is reduced to two multisets, keyed by file and never by line or by the
 * symbol a reference sits in (a merge moves lines, and one side may move a
 * body into a function it extracts):
 *
 * - references its index could not resolve: file, reference kind, name;
 * - links it did resolve: source file, link kind, target symbol.
 *
 * A merge combines both sides' changes, so the merged tree should hold
 * ours + theirs − base of each key. An unresolved reference beyond that is one
 * side's use of a symbol the other removed or renamed (a break); a link short
 * of it is one that no longer reaches its target, which also catches what no
 * reference records, like a client's request to a route the other side renamed.
 *
 * Two corrections keep a clean merge clean. A file both sides changed the same
 * way (a cherry-pick on each) holds that change once, so it counts
 * max(ours, theirs). And in a file both changed differently, git keeps a hunk
 * they share once: a count the merged text's own word count explains is no
 * finding.
 *
 * Pure over plain summaries, so it needs neither git nor SQLite to test.
 */

export interface TreeSummary {
  /** Unresolved references: `refKey` → how many. */
  unresolved: Record<string, number>;
  /** Symbol names the tree defines: name → how many symbols carry it. */
  defined: Record<string, number>;
  /** First line each unresolved reference key is written on, for pointing at it. */
  lines?: Record<string, number>;
  /** The symbol that first line sits in (`sourceKey`), for pointing at it. */
  sources?: Record<string, string>;
  /** Resolved links: `linkKey` → how many. */
  links?: Record<string, number>;
  /** Where each link key is first written: its line and the symbol it sits in (`sourceKey`). */
  linkSites?: Record<string, { line: number; source: string }>;
}

export interface MergeTrees<T> {
  base: T;
  ours: T;
  theirs: T;
  merged: T;
}

/** What the rules need beside the four summaries. */
export interface MergeContext {
  /** Files git could not merge by itself: nothing inside them is reported. */
  conflicted: Iterable<string>;
  /** Files whose content is the same in ours and theirs and differs from base: a change both made. */
  sameChange?: Iterable<string>;
  /** The four texts of a file both sides changed differently; null for any other file. */
  textOf?: (file: string) => MergeTrees<string | null> | null;
}

export interface MergeBreak {
  file: string;
  /** Kind of the symbol the reference is written in (`file` for top-level code and anonymous callbacks). */
  sourceKind: string;
  sourceQualifiedName: string;
  referenceKind: string;
  referenceName: string;
  /** First line in the merged tree where a reference with this key is written. */
  line: number | null;
  /** How many unresolved references with this key each tree holds. */
  counts: MergeTrees<number>;
  /** How many the merged tree holds beyond what the two sides add up to. */
  unexpected: number;
  /** Whether each tree defines a symbol with the name the reference reaches for. */
  definedIn: MergeTrees<boolean>;
}

export interface MergeLink {
  /** File the link is written in. */
  file: string;
  /** Where the side that added it writes it: the line, and the symbol it sits in. */
  line: number | null;
  sourceKind: string;
  sourceQualifiedName: string;
  /** The side whose change added the link. */
  addedBy: 'ours' | 'theirs' | 'both' | null;
  linkKind: string;
  targetFile: string;
  targetKind: string;
  targetQualifiedName: string;
  /** How many links with this key each tree holds. */
  counts: MergeTrees<number>;
  /** How many fewer the merged tree holds than the two sides add up to. */
  missing: number;
}

const SEP = '\u0000';

export function refKey(file: string, referenceKind: string, referenceName: string): string {
  return [file, referenceKind, referenceName].join(SEP);
}

export function linkKey(sourceFile: string, linkKind: string, targetFile: string, targetKind: string, targetQualifiedName: string): string {
  return [sourceFile, linkKind, targetFile, targetKind, targetQualifiedName].join(SEP);
}

/** A symbol as `sources` and `linkSites` hold it. */
export function sourceKey(kind: string, qualifiedName: string): string {
  return `${kind}${SEP}${qualifiedName}`;
}

/**
 * The name a reference reaches for, as a symbol would carry it: the head of a
 * call chain (`nodesUnder().filter` → `nodesUnder`), then the last segment of a
 * qualified or member name (`this.store.getOne` → `getOne`, `Foo::bar` → `bar`).
 */
export function targetName(referenceName: string): string {
  const head = referenceName.split('(')[0] ?? referenceName;
  const parts = head.split(/\.|::|->|#|\\|\//).map((p) => p.trim()).filter(Boolean);
  return parts[parts.length - 1] ?? referenceName;
}

/** The name a link's target goes by in source: a file by its base name less the extension, else `targetName`. */
function linkTargetName(kind: string, qualifiedName: string): string {
  if (kind === 'file') return (qualifiedName.split('/').pop() ?? qualifiedName).replace(/\.[^.]+$/, '');
  return targetName(qualifiedName);
}

/**
 * The merged text's whole-word count of `name` less ours + theirs − base
 * (floored at 0): positive where git kept once a hunk both sides removed,
 * negative where it kept once a hunk both added.
 */
export function textDelta(text: MergeTrees<string | null>, name: string): number {
  const re = new RegExp(`(?<![\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`, 'g');
  const n = (t: string | null) => (t ? (t.match(re)?.length ?? 0) : 0);
  return n(text.merged) - Math.max(0, n(text.ours) + n(text.theirs) - n(text.base));
}

interface Delta {
  key: string;
  file: string;
  counts: MergeTrees<number>;
  /** Merged count less the expected count. */
  delta: number;
}

/** Keys whose merged count differs from what the two sides add up to, outside conflicted files. */
function threeWay(t: MergeTrees<Record<string, number>>, ctx: MergeContext): Delta[] {
  const conflicted = new Set(ctx.conflicted);
  const same = new Set(ctx.sameChange ?? []);
  const keys = new Set([...Object.keys(t.base), ...Object.keys(t.ours), ...Object.keys(t.theirs), ...Object.keys(t.merged)]);
  const out: Delta[] = [];
  for (const key of keys) {
    const file = key.slice(0, key.indexOf(SEP));
    if (conflicted.has(file)) continue;
    const counts = { base: t.base[key] ?? 0, ours: t.ours[key] ?? 0, theirs: t.theirs[key] ?? 0, merged: t.merged[key] ?? 0 };
    const expected = same.has(file) ? Math.max(counts.ours, counts.theirs) : Math.max(0, counts.ours + counts.theirs - counts.base);
    if (counts.merged !== expected) out.push({ key, file, counts, delta: counts.merged - expected });
  }
  return out;
}

/** Whether the merged text accounts for a delta by itself (see textDelta). */
function explainedByText(d: Delta, name: string, ctx: MergeContext): boolean {
  const text = ctx.textOf?.(d.file);
  if (!text) return false;
  const td = textDelta(text, name);
  return d.delta > 0 ? d.delta <= Math.max(0, td) : d.delta >= Math.min(0, td);
}

/** A `sourceKey` back to its kind and qualified name; top-level code when there is none. */
function sourceOf(source: string | undefined, file: string): [string, string] {
  const i = source ? source.indexOf(SEP) : -1;
  return source && i > 0 ? [source.slice(0, i), source.slice(i + 1)] : ['file', file];
}

/** References the merged tree leaves unresolved beyond what the two sides add up to. */
export function findMergeBreaks(trees: MergeTrees<TreeSummary>, ctx: MergeContext): MergeBreak[] {
  const unresolved = { base: trees.base.unresolved, ours: trees.ours.unresolved, theirs: trees.theirs.unresolved, merged: trees.merged.unresolved };
  const out: MergeBreak[] = [];
  for (const d of threeWay(unresolved, ctx)) {
    if (d.delta <= 0) continue;
    const [file = '', referenceKind = '', referenceName = ''] = d.key.split(SEP);
    const name = targetName(referenceName);
    if (explainedByText(d, name, ctx)) continue;
    const [sourceKind, sourceQualifiedName] = sourceOf(trees.merged.sources?.[d.key], file);
    const defined = (s: TreeSummary) => (s.defined[name] ?? 0) > 0;
    out.push({
      file,
      sourceKind,
      sourceQualifiedName,
      referenceKind,
      referenceName,
      line: trees.merged.lines?.[d.key] ?? null,
      counts: d.counts,
      unexpected: d.delta,
      definedIn: { base: defined(trees.base), ours: defined(trees.ours), theirs: defined(trees.theirs), merged: defined(trees.merged) },
    });
  }
  out.sort(
    (a, b) => a.file.localeCompare(b.file) || a.referenceKind.localeCompare(b.referenceKind) || a.referenceName.localeCompare(b.referenceName),
  );
  return out;
}

/** Resolved links the merged tree holds fewer of than the two sides add up to. */
export function findLostLinks(trees: MergeTrees<TreeSummary>, ctx: MergeContext): MergeLink[] {
  const links = { base: trees.base.links ?? {}, ours: trees.ours.links ?? {}, theirs: trees.theirs.links ?? {}, merged: trees.merged.links ?? {} };
  const out: MergeLink[] = [];
  for (const d of threeWay(links, ctx)) {
    if (d.delta >= 0) continue;
    const [file = '', linkKind = '', targetFile = '', targetKind = '', targetQualifiedName = ''] = d.key.split(SEP);
    if (explainedByText(d, linkTargetName(targetKind, targetQualifiedName), ctx)) continue;
    const byOurs = d.counts.ours > d.counts.base;
    const byTheirs = d.counts.theirs > d.counts.base;
    const addedBy = byOurs && byTheirs ? 'both' : byTheirs ? 'theirs' : byOurs ? 'ours' : null;
    const site = (byTheirs ? trees.theirs.linkSites?.[d.key] : undefined) ?? trees.ours.linkSites?.[d.key] ?? trees.theirs.linkSites?.[d.key];
    const [sourceKind, sourceQualifiedName] = sourceOf(site?.source, file);
    out.push({
      file,
      line: site?.line ?? null,
      sourceKind,
      sourceQualifiedName,
      addedBy,
      linkKind,
      targetFile,
      targetKind,
      targetQualifiedName,
      counts: d.counts,
      missing: -d.delta,
    });
  }
  out.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.linkKind.localeCompare(b.linkKind) ||
      a.targetFile.localeCompare(b.targetFile) ||
      a.targetQualifiedName.localeCompare(b.targetQualifiedName),
  );
  return out;
}

/** One line on why a break happened, from where its name is defined. */
export function explainBreak(b: MergeBreak, oursLabel: string, theirsLabel: string): string {
  const name = targetName(b.referenceName);
  const d = b.definedIn;
  if (d.base && d.theirs && !d.ours && !d.merged) return `${oursLabel} removes or renames ${name}; ${theirsLabel} uses it`;
  if (d.base && d.ours && !d.theirs && !d.merged) return `${theirsLabel} removes or renames ${name}; ${oursLabel} uses it`;
  if (!d.merged) return `${name} is not defined after the merge`;
  return `${name} is defined after the merge, but this reference no longer reaches it`;
}

/** One line on a lost link: which side wrote it, and that the merged tree no longer reaches its target. */
export function explainLink(l: MergeLink, oursLabel: string, theirsLabel: string): string {
  const target = `${l.targetQualifiedName} in ${l.targetFile}`;
  const by = l.addedBy === 'ours' ? oursLabel : l.addedBy === 'theirs' ? theirsLabel : l.addedBy === 'both' ? 'both sides' : null;
  return `${by ? `${by} links this to` : 'this linked to'} ${target}; after the merge it no longer reaches it`;
}
