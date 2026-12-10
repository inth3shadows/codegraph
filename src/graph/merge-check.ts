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
 * Corrections keep a clean merge clean. A file both sides changed the same
 * way (a cherry-pick on each) holds that change once, so it counts
 * max(ours, theirs). In a file both changed differently, git keeps a hunk
 * they share once: a count the merged text's own word count explains is no
 * finding. A file one side renames is counted under its new path in every
 * tree (`renameSummary`). A link that reaches a target of the same name and
 * kind in another file than the sides expected is a move, not a lost link.
 * Nothing is reported inside a file git could not merge, and a finding that
 * resolved into one is labelled with it (`nearConflict`), never dropped: its
 * conflict markers can hide what it defines.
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
  /** A file git could not merge that this reference resolved into on a side: its markers may be the cause. */
  nearConflict?: string;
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
  /** The conflicted file the link reaches into, when it does: its markers may be the cause. */
  nearConflict?: string;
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
 * What a link's target is matched by when deciding whether it moved or what a
 * conflict may hide: a route by its method and whole path (two routes ending
 * in `:id` are not one), anything else by `linkTargetName`.
 */
function moveName(kind: string, qualifiedName: string): string {
  if (kind === 'route') {
    const i = qualifiedName.indexOf('::');
    return i >= 0 ? qualifiedName.slice(i + 2) : qualifiedName;
  }
  return linkTargetName(kind, qualifiedName);
}

/** A summary without the keys of `files`, as source or as target: files the check leaves out. */
export function withoutFiles(s: TreeSummary, files: ReadonlySet<string>): TreeSummary {
  if (files.size === 0) return s;
  const keep = (k: string) => {
    const [sf = '', , tf = ''] = k.split(SEP);
    return !files.has(sf) && !files.has(tf);
  };
  const filter = <V>(r: Record<string, V> | undefined) => r && Object.fromEntries(Object.entries(r).filter(([k]) => keep(k)));
  return {
    unresolved: filter(s.unresolved)!,
    defined: s.defined,
    lines: filter(s.lines),
    sources: filter(s.sources),
    links: filter(s.links),
    linkSites: filter(s.linkSites),
  };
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

/** A summary with renamed files under their new paths (old → new), so the four trees count each file under one key. */
export function renameSummary(s: TreeSummary, renames: ReadonlyMap<string, string>): TreeSummary {
  if (renames.size === 0) return s;
  const file = (f: string) => renames.get(f) ?? f;
  // A route's or a file's qualified name starts with its file.
  const qualified = (q: string) => {
    const i = q.indexOf('::');
    const head = i > 0 ? q.slice(0, i) : q;
    const to = renames.get(head);
    return to ? to + q.slice(head.length) : q;
  };
  const ref = (k: string) => {
    const i = k.indexOf(SEP);
    return file(k.slice(0, i)) + k.slice(i);
  };
  const link = (k: string) => {
    const [sf = '', kind = '', tf = '', tk = '', tq = ''] = k.split(SEP);
    return linkKey(file(sf), kind, file(tf), tk, qualified(tq));
  };
  const counts = (r: Record<string, number> | undefined, key: (k: string) => string) => {
    if (!r) return r;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(r)) out[key(k)] = (out[key(k)] ?? 0) + v;
    return out;
  };
  const first = <V>(r: Record<string, V> | undefined, key: (k: string) => string) => {
    if (!r) return r;
    const out: Record<string, V> = {};
    for (const [k, v] of Object.entries(r)) if (!Object.hasOwn(out, key(k))) out[key(k)] = v;
    return out;
  };
  return {
    unresolved: counts(s.unresolved, ref)!,
    defined: s.defined,
    lines: first(s.lines, ref),
    sources: first(s.sources, ref),
    links: counts(s.links, link),
    linkSites: first(s.linkSites, link),
  };
}

/**
 * Where a finding may come from a file git could not merge: for each source
 * file and target name a side links into a conflicted file, that file. Its
 * markers can hide a definition, or break the code around one, so a reference
 * that resolved into it may not resolve in the merged index.
 */
function conflictLinks(trees: MergeTrees<TreeSummary>, conflicted: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  if (conflicted.size === 0) return out;
  for (const s of [trees.base, trees.ours, trees.theirs]) {
    for (const k of Object.keys(s.links ?? {})) {
      const [sf = '', , tf = '', tk = '', tq = ''] = k.split(SEP);
      if (conflicted.has(tf)) out.set([sf, moveName(tk, tq)].join(SEP), tf);
    }
  }
  return out;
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
  // Nothing is passed over for a conflict: a finding a conflicted file may cause is labelled with it.
  const near = conflictLinks(trees, new Set(ctx.conflicted));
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
      ...(near.has([file, name].join(SEP)) ? { nearConflict: near.get([file, name].join(SEP)) } : {}),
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
  const conflicted = new Set(ctx.conflicted);
  const deltas = threeWay(links, ctx);
  // Links the merged tree holds beyond what the sides add up to, by source file, link kind and the target's
  // kind and name: where a target one side moved to another file is now reached from.
  const moveKey = (k: string) => {
    const [sf = '', kind = '', , tk = '', tq = ''] = k.split(SEP);
    return [sf, kind, tk, moveName(tk, tq)].join(SEP);
  };
  const surplus = new Map<string, number>();
  for (const d of deltas) if (d.delta > 0) surplus.set(moveKey(d.key), (surplus.get(moveKey(d.key)) ?? 0) + d.delta);
  const out: MergeLink[] = [];
  for (const d of deltas) {
    if (d.delta >= 0) continue;
    const [file = '', linkKind = '', targetFile = '', targetKind = '', targetQualifiedName = ''] = d.key.split(SEP);
    if (explainedByText(d, linkTargetName(targetKind, targetQualifiedName), ctx)) continue;
    const pool = surplus.get(moveKey(d.key)) ?? 0;
    const moved = Math.min(pool, -d.delta);
    if (moved > 0) surplus.set(moveKey(d.key), pool - moved);
    const missing = -d.delta - moved;
    if (missing <= 0) continue;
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
      missing,
      ...(conflicted.has(targetFile) ? { nearConflict: targetFile } : {}),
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
