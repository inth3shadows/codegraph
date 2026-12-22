/**
 * What a Crystal type, or a file, declares that resolution reads to walk an
 * ancestry and to type an instance variable: its type parameters and
 * superclass, the modules it mixes in, and the types its `initialize` gives
 * instance variables. The extractor reads them from the syntax tree and keeps
 * them as the node's signature, which reads as the declaration does:
 *
 *   class Box(T) < ::Base; include Enumerable; extend self; @db : DB::Pool
 *
 * and, on a file node, the modules it mixes into the top level (`include
 * Spec::Methods`). Nothing in it is source text: each part is a constant's
 * path or a variable's name, so `; ` separates parts and nothing else. The
 * resolver reads it here and never from the source, where an `include` may be
 * a heredoc's line; and a sync compares it before and after a file changes
 * (CodeGraph.crystalDeclarations), as every fact in it can move an edge in a
 * file the sync never touched.
 */

/** A constant's path as Crystal writes one, `Store`, `A::Store`, `::A::Store`. */
export const CRYSTAL_PATH = /^(?:::)?[A-Z]\w*(?:::[A-Z]\w*)*$/;

export interface CrystalTypeRecord {
  /** `T`, `U` of `class Box(T, *U)`. */
  parameters: string[];
  /** The superclass's path as written, its type arguments left out. */
  superclass: string | null;
  /** The modules mixed in, in the order written; `extend self` names `self`. */
  mixins: { verb: 'include' | 'extend'; name: string }[];
  /** By the name of `@name`, the type each `initialize` parameter `@name : T` gives it: the path, or null for a type that is no plain path. */
  initialized: Map<string, (string | null)[]>;
  /** An `initialize` whose header the parser could not read: it may declare any instance variable. */
  unreadInitialize: boolean;
}

const HEAD = /^(?:class|struct|module|enum) [^\s(]+(?:\(([^)]*)\))?(?: < (\S+))?$/;
const MIXIN = /^(include|extend) (\S+)$/;
const INITIALIZED = /^@(\w+) : (\S+)$/;
/** A type that is no plain path, as Crystal writes "any". */
const NOT_PLAIN = '_';
const UNREAD_INITIALIZE = 'initialize(_)';

/** `(T, *U) < Base`: a type's head after its name, '' for a type with neither. */
export function crystalTypeHead(parameters: readonly string[], superclass: string | null): string {
  return `${parameters.length > 0 ? `(${parameters.join(', ')})` : ''}${superclass ? ` < ${superclass}` : ''}`;
}

/** The part a mixin adds. */
export function crystalMixinPart(verb: 'include' | 'extend', name: string): string {
  return `${verb} ${name}`;
}

/** The part an `initialize` parameter `@name : T` adds; `name` without its `@`, `type` null for no plain path. */
export function crystalInitializedPart(name: string, type: string | null): string {
  return `@${name} : ${type ?? NOT_PLAIN}`;
}

/** The part an `initialize` the parser could not read adds. */
export function crystalUnreadInitializePart(): string {
  return UNREAD_INITIALIZE;
}

/** Adds a part to the record of a type or file node, whose signature it is. */
export function addToCrystalRecord(node: { kind: string; name: string; signature?: string }, part: string): void {
  if (node.signature) node.signature += `; ${part}`;
  else node.signature = node.kind === 'file' ? part : `${node.kind} ${node.name}; ${part}`;
}

/** What a type's or file's signature records (see the file comment). */
export function readCrystalTypeRecord(signature: string | undefined): CrystalTypeRecord {
  const record: CrystalTypeRecord = { parameters: [], superclass: null, mixins: [], initialized: new Map(), unreadInitialize: false };
  if (!signature) return record;
  for (const part of signature.split('; ')) {
    const mixin = MIXIN.exec(part);
    if (mixin) {
      record.mixins.push({ verb: mixin[1] as 'include' | 'extend', name: mixin[2]! });
      continue;
    }
    const initialized = INITIALIZED.exec(part);
    if (initialized) {
      const type = initialized[2] === NOT_PLAIN ? null : initialized[2]!;
      const types = record.initialized.get(initialized[1]!);
      if (types) types.push(type);
      else record.initialized.set(initialized[1]!, [type]);
      continue;
    }
    if (part === UNREAD_INITIALIZE) {
      record.unreadInitialize = true;
      continue;
    }
    const head = HEAD.exec(part);
    if (!head) continue;
    record.parameters = head[1] ? head[1].split(', ').map((p) => p.replace(/^\*+/, '')) : [];
    record.superclass = head[2] ?? null;
  }
  return record;
}
