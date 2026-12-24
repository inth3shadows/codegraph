import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getChildByField, getNodeText, namedChildrenOf } from '../tree-sitter-helpers';
import { CONSTRUCTOR_TYPES, constructorName, definedName, haskellCallee, patternsOf, signatureNames } from './haskell';

/**
 * Haskell operators, all Prelude's, whose operand runs and not the operator:
 * `f $ x` runs the left, `x & f` the right, `f . g` and `fetch >>= store`
 * both. Any other operator is the function applied.
 */
const APPLICATION_OPERATORS = new Map<string, readonly ('left' | 'right')[]>([
  ['$', ['left']],
  ['$!', ['left']],
  ['&', ['right']],
  ['<&>', ['right']],
  ...['.', '>=>', '<=<', '<$>', '<*>', '*>', '<*', '>>=', '=<<', '>>']
    .map((operator) => [operator, ['left', 'right']] as [string, readonly ('left' | 'right')[]]),
  // `f -< x`, in arrow notation, hands `x` to the arrow `f`.
  ['-<', ['left']],
  ['-<<', ['left']],
]);

/** Nodes that hold no code that runs here: types, comments, quoted names and text. */
const INERT = new Set([
  'type_application', 'type_binder', 'th_quoted_name', 'quasiquote', 'comment', 'haddock', 'pragma', 'cpp',
  'literal', 'field_name',
]);

/** What a name means where it is written: a definition's place, or null for a parameter or another bound value. */
type Place = string | null;

/** What a name is bound to, and when among the bindings of the code around it: the last in scope is the nearest. */
interface Binding {
  place: Place;
  at: number;
}

/** A `C{f = p, ..}` pattern in scope: it binds the fields of `C` but those it names itself. */
interface Wildcard {
  constructor: string;
  named: ReadonlySet<string>;
  at: number;
}

/**
 * A call records the wildcards that may bind its name. In a block of
 * thousands that would be a record as long as the block for each call, so
 * past this many a call links to nothing.
 */
const MOST_WILDCARDS = 32;

/** What a scope binds, taken away when it closes. */
interface Frame {
  names: Set<string>;
  /** How many `C{..}` patterns were in scope before it. */
  wildcards: number;
  /** Whether it is a `proc`'s. */
  arrow: boolean;
}

export interface HaskellBodyHost {
  source(): string;
  /**
   * `name` runs, or constructs; `local` is where its definition starts, for
   * one a `where`, `let` or `do` holds, and `wildcards` the constructors of
   * the `C{..}` patterns nearer than that, one of which may bind it.
   */
  call(name: string, at: SyntaxNode, constructs: boolean, local: string | null, wildcards: string[]): void;
  /** A definition with a name, nested in the code being walked. */
  define(node: SyntaxNode): void;
}

/**
 * Reads the code of Haskell definitions: what each calls, by the names in
 * scope where it is written. A name a parameter, a `<-`, a `case` or a lambda
 * binds is a value the code was handed, never a definition of that name, so it
 * calls nothing. One reader serves a file, its scopes nested as the
 * definitions are.
 */
export class HaskellBodyReader {
  private readonly bound = new Map<string, Binding[]>();
  private readonly wildcards: Wildcard[] = [];
  private readonly frames: Frame[] = [];
  private bindings = 0;
  /** For each `proc` around the code, the last binding before its own. */
  private readonly arrows: number[] = [];
  /** The bindings the code can't see, each run by the last before it and its last: `f` of `f -< x` sees none of its `proc`'s. */
  private readonly hidden: [number, number][] = [];
  /** While patterns bind their names only, their view patterns' functions having been read. */
  private silent = false;

  constructor(private readonly host: HaskellBodyHost) {}

  /**
   * One clause of a definition, or one alternative of a `case`: its patterns,
   * then each guard and body, then its `where`. A `where` sees the patterns
   * and no guard's.
   */
  clause(node: SyntaxNode): void {
    this.outermost(() => {
      this.open();
      // A `(a, b) = …` binds its names around it, not inside it.
      if (node.type !== 'bind' || definedName(node, this.host.source())) for (const p of patternsOf(node)) this.bindPattern(p);
      const where = node.childrenForFieldName('binds').filter((b): b is SyntaxNode => !!b);
      for (const binds of where) this.bindNames(binds);
      for (const match of node.childrenForFieldName('match')) if (match) this.match(match);
      for (const binds of where) this.definitions(binds);
      this.close();
    });
  }

  /** Code no definition of its own holds. */
  code(node: SyntaxNode): void {
    this.outermost(() => this.walk(node));
  }

  /** Code nested too deep for the stack loses what it calls, and the rest of the file nothing. */
  private outermost(read: () => void): void {
    if (this.frames.length > 0) return read();
    try {
      read();
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      this.frames.length = 0;
      this.wildcards.length = 0;
      this.arrows.length = 0;
      this.hidden.length = 0;
      this.bound.clear();
      this.silent = false;
    }
  }

  /**
   * What `node` runs. Code nests deepest in its last part (`a >>= \x -> b
   * >>= \y -> …`), so that is read in a loop, the scopes around it open until
   * its end.
   */
  private walk(node: SyntaxNode): void {
    const depth = this.frames.length;
    let at: SyntaxNode | null = node;
    while (at) at = this.read(at);
    while (this.frames.length > depth) this.close();
  }

  /** Reads all of `node` but its last part, which it answers. */
  private read(node: SyntaxNode): SyntaxNode | null {
    if (INERT.has(node.type)) return null;
    switch (node.type) {
      case 'apply': return this.application(node);
      case 'infix': return this.chain(node);
      case 'match':
        this.match(node);
        return null;
      case 'alternative':
      case 'constructor_synonym':
        this.clause(node);
        return null;
      case 'function':
      case 'bind':
        if (definedName(node, this.host.source())) this.host.define(node);
        else this.clause(node);
        return null;
      case 'signature': return getChildByField(node, 'expression');
      case 'lambda': {
        // The grammar reads a `proc` as a lambda: haskell.ts.
        this.open(this.host.source().startsWith('proc', node.startIndex));
        const patterns = getChildByField(node, 'patterns');
        if (patterns) this.bindPattern(patterns);
        return getChildByField(node, 'expression');
      }
      case 'let_in':
        this.open();
        this.localBinds(node);
        return getChildByField(node, 'expression');
      case 'do':
        this.open();
        return this.statements(node, this.host.source().startsWith('mdo', node.startIndex));
      case 'list_comprehension':
        this.open();
        this.qualifiers(node.childrenForFieldName('qualifiers').filter((q): q is SyntaxNode => !!q));
        return getChildByField(node, 'expression');
      case 'quoted_decls':
        this.quoted(node);
        return null;
      default: {
        const parts = [...namedChildrenOf(node)];
        const last = parts.pop() ?? null;
        for (const part of parts) this.walk(part);
        return last;
      }
    }
  }

  /** Code that runs with no argument written when it is a name alone: a body, a statement, a `<-`'s right side. */
  private whole(node: SyntaxNode): void {
    const rest = this.wholeBut(node);
    if (rest) this.walk(rest);
  }

  /** As `whole`, answering the code still to be walked. */
  private wholeBut(node: SyntaxNode): SyntaxNode | null {
    const callee = haskellCallee(node, this.host.source());
    if (!callee) return node;
    if (!callee.constructs) this.emit(node);
    return null;
  }

  private match(node: SyntaxNode): void {
    this.open();
    const guards = getChildByField(node, 'guards');
    if (guards) for (const guard of namedChildrenOf(guards)) this.step(guard);
    const body = getChildByField(node, 'expression');
    if (body) this.whole(body);
    this.close();
  }

  /**
   * `[d| f x = … |]`: definitions that see each other, and that no code
   * outside does. What a type or class among them declares has no place to
   * link to, and hides what its name means outside.
   */
  private quoted(node: SyntaxNode): void {
    this.open();
    const source = this.host.source();
    for (const d of namedChildrenOf(node)) {
      if (d.type === 'class') {
        for (const signature of getChildByField(d, 'declarations')?.namedChildren ?? []) {
          if (signature?.type === 'signature') for (const name of signatureNames(signature)) this.bind(getNodeText(name, source), null);
        }
      } else if (d.type === 'data_type' || d.type === 'newtype' || d.type === 'data_instance') {
        for (const declared of d.descendantsOfType(['field', ...CONSTRUCTOR_TYPES])) {
          if (!declared) continue;
          const names = declared.type === 'field' ? declared.childrenForFieldName('name').map((n) => n && getNodeText(n, source)) : [constructorName(declared, source)];
          for (const name of names) if (name) this.bind(name, null);
        }
      }
    }
    this.bindNames(node);
    this.definitions(node);
    for (const d of namedChildrenOf(node)) {
      if (d.type === 'top_splice') this.walk(d);
      else if (d.type === 'class' || d.type === 'instance') {
        const members = getChildByField(d, 'declarations');
        if (members) this.definitions(members);
      }
    }
  }

  /**
   * Statements, each seeing the names bound before it; in a `mdo` or a `rec`,
   * all of the block's, which `bound` says are bound already, by the block
   * around it. Answers the last one's code.
   */
  private statements(block: SyntaxNode, recursive: boolean, bound = false): SyntaxNode | null {
    const all = [...namedChildrenOf(block)];
    if (recursive && !bound) this.bindGroup(this.patternsAhead(all), () => this.bindAhead(all));
    const last = all[all.length - 1];
    for (const statement of all) {
      if (statement.type === 'rec') {
        const rest = this.statements(statement, true, recursive);
        if (rest) this.walk(rest);
      } else if (statement === last && statement.type === 'exp') {
        const parts = [...namedChildrenOf(statement)].filter((part) => !INERT.has(part.type));
        const end = parts.pop();
        for (const part of parts) this.whole(part);
        return end ? this.wholeBut(end) : null;
      } else {
        this.step(statement, recursive);
      }
    }
    return null;
  }

  /**
   * Binds the names of definitions that see each other. A view pattern among
   * them runs its function outside the group, seeing only what its own
   * pattern binds before it, so those are read first.
   */
  private bindGroup(patterns: SyntaxNode[], bindNames: () => void): void {
    for (const pattern of patterns) {
      this.open();
      this.bindPattern(pattern);
      this.close();
    }
    const { silent } = this;
    this.silent = true;
    bindNames();
    this.silent = silent;
  }

  private patternsAhead(statements: SyntaxNode[]): SyntaxNode[] {
    return statements.flatMap((s) => {
      if (s.type === 'rec') return this.patternsAhead([...namedChildrenOf(s)]);
      const binds = s.type === 'let' ? getChildByField(s, 'binds') : null;
      if (binds) return this.namelessIn(binds);
      const pattern = s.type === 'bind' ? getChildByField(s, 'pattern') : null;
      return pattern ? [pattern] : [];
    });
  }

  /** The patterns of a group's `(a, b) = …`, which define no one name. */
  private namelessIn(binds: SyntaxNode): SyntaxNode[] {
    return [...namedChildrenOf(binds)]
      .map((d) => (d.type === 'bind' && !definedName(d, this.host.source()) ? getChildByField(d, 'pattern') : null))
      .filter((p): p is SyntaxNode => !!p);
  }

  private bindAhead(statements: SyntaxNode[]): void {
    for (const s of statements) {
      if (s.type === 'bind') this.bindStatement(s);
      else if (s.type === 'rec') this.bindAhead([...namedChildrenOf(s)]);
      else if (s.type === 'let') {
        const binds = getChildByField(s, 'binds');
        if (binds) this.bindSilently(binds);
      }
    }
  }

  /** A comprehension's `| …` lists: several run side by side, none seeing what another binds. */
  private qualifiers(lists: SyntaxNode[]): void {
    if (lists.length === 1) {
      for (const q of namedChildrenOf(lists[0]!)) this.step(q);
      return;
    }
    const names: [string, Place][] = [];
    const wildcards: Wildcard[] = [];
    for (const list of lists) {
      this.open();
      for (const q of namedChildrenOf(list)) this.step(q);
      const frame = this.frames[this.frames.length - 1]!;
      for (const name of frame.names) names.push([name, this.bound.get(name)!.at(-1)!.place]);
      wildcards.push(...this.wildcards.slice(frame.wildcards));
      this.close();
    }
    for (const wildcard of wildcards) this.wildcards.push({ ...wildcard, at: ++this.bindings });
    for (const [name, place] of names) this.bind(name, place);
  }

  /** A `do` statement, a guard or a comprehension's qualifier: what it runs, then what it binds for those after it, unless `bound` already. */
  private step(node: SyntaxNode, bound = false): void {
    switch (node.type) {
      case 'bind':
      case 'pattern_guard':
      case 'generator': {
        const from = getChildByField(node, 'expression');
        if (from) {
          if (node.type === 'bind') this.whole(from);
          else this.walk(from);
        }
        return bound ? undefined : this.bindStatement(node);
      }
      case 'let': return this.localBinds(node, bound);
      case 'exp':
        for (const part of namedChildrenOf(node)) if (!INERT.has(part.type)) this.whole(part);
        return;
      default: return this.walk(node);
    }
  }

  private bindStatement(node: SyntaxNode): void {
    const pattern = getChildByField(node, 'pattern');
    if (pattern) this.bindPattern(pattern);
  }

  private localBinds(holder: SyntaxNode, bound = false): void {
    const binds = getChildByField(holder, 'binds');
    if (!binds) return;
    if (!bound) this.bindNames(binds);
    this.definitions(binds);
  }

  /** The names a `where` or `let` defines, each in scope in all of them. */
  private bindNames(binds: SyntaxNode): void {
    this.bindGroup(this.namelessIn(binds), () => this.bindSilently(binds));
  }

  private bindSilently(binds: SyntaxNode): void {
    const seen = new Set<string>();
    for (const d of namedChildrenOf(binds)) {
      if (d.type !== 'function' && d.type !== 'bind') continue;
      const name = definedName(d, this.host.source());
      if (!name) {
        this.bindStatement(d);
      } else if (!seen.has(name)) {
        // A definition's later clauses are the first's.
        seen.add(name);
        this.bind(name, `${d.startPosition.row + 1}:${d.startPosition.column}`);
      }
    }
  }

  private definitions(binds: SyntaxNode): void {
    for (const d of namedChildrenOf(binds)) if (d.type === 'function' || d.type === 'bind') this.walk(d);
  }

  /** Binds every name a pattern gives a value; a view pattern's function runs. */
  private bindPattern(pattern: SyntaxNode): void {
    if (pattern.type !== 'field_name' && INERT.has(pattern.type)) return;
    switch (pattern.type) {
      // `(<+>)` binds as a name does; a constructor's operator is no `operator`.
      case 'variable':
      case 'operator':
        return this.bind(getNodeText(pattern, this.host.source()), null);
      case 'view_pattern': {
        const view = getChildByField(pattern, 'expression');
        if (view && !this.silent) this.whole(view);
        return this.bindStatement(pattern);
      }
      case 'signature': return this.bindStatement(pattern);
      case 'record': {
        // `C{..}` binds the fields of `C`, which only the resolver can name.
        const constructor = getChildByField(pattern, 'constructor');
        const fields = pattern.childrenForFieldName('field').filter((f): f is SyntaxNode => !!f);
        if (constructor && fields.some((f) => f.firstNamedChild?.type === 'wildcard')) {
          const names = fields.map((f) => getChildByField(f, 'field')).filter((f): f is SyntaxNode => !!f);
          this.wildcards.push({
            constructor: getNodeText(constructor, this.host.source()),
            // `P.size` names the field `size`.
            named: new Set(names.map((f) => getNodeText(f, this.host.source()).replace(/^.*\./su, ''))),
            at: ++this.bindings,
          });
        }
        for (const field of fields) this.bindPattern(field);
        return;
      }
      case 'field_pattern': {
        // `R { f = p }` binds p's names; the pun `R { f }` binds `f`.
        const inner = getChildByField(pattern, 'pattern');
        const field = inner ?? getChildByField(pattern, 'field');
        if (field) this.bindPattern(field);
        return;
      }
      case 'infix':
        for (const side of ['left_operand', 'right_operand']) {
          const operand = getChildByField(pattern, side);
          if (operand) this.bindPattern(operand);
        }
        return;
      default:
        for (const part of namedChildrenOf(pattern)) this.bindPattern(part);
    }
  }

  /** `f a b`, which nests as apply(apply(f, a), b): the spine's head runs, once. Answers the last argument. */
  private application(node: SyntaxNode): SyntaxNode | null {
    const args: SyntaxNode[] = [];
    let head: SyntaxNode | null = node;
    while (head?.type === 'apply') {
      const argument = getChildByField(head, 'argument');
      if (argument) args.push(argument);
      head = getChildByField(head, 'function');
    }
    // A type's application has no function.
    if (!head) return null;
    if (haskellCallee(head, this.host.source())) this.emit(head);
    else this.walk(head);
    for (let i = args.length - 1; i > 0; i--) this.walk(args[i]!);
    return args[0] ?? null;
  }

  /**
   * The grammar knows no fixities and nests every chain of operators to the
   * right, so a chain is read once, from its first infix, and each operand by
   * the operators beside it, which holds however the chain really nests.
   * Answers the last operand.
   */
  private chain(node: SyntaxNode): SyntaxNode | null {
    const operands: (SyntaxNode | null)[] = [];
    const operators: (SyntaxNode | null)[] = [];
    let at: SyntaxNode | null = node;
    while (at?.type === 'infix') {
      operands.push(getChildByField(at, 'left_operand'));
      operators.push(getChildByField(at, 'operator'));
      at = getChildByField(at, 'right_operand');
    }
    operands.push(at);
    const names = operators.map((o) => (o ? getNodeText(o, this.host.source()) : ''));
    const sides = names.map((name) => APPLICATION_OPERATORS.get(name));
    // `-<` binds loosest, so all before it is the arrow. That of a `-<<` sees what its `proc` binds.
    const tail = names.findIndex((name) => name === '-<' || name === '-<<');
    const arrow = names[tail] === '-<' ? this.arrows.at(-1) : undefined;
    if (arrow !== undefined) this.hidden.push([arrow, this.bindings]);
    for (const [i, operand] of operands.entries()) {
      const operator = operators[i];
      if (operator && !sides[i]) this.emit(operator);
      if (operand) {
        if (haskellCallee(operand, this.host.source())) {
          if (sides[i - 1]?.includes('right') || sides[i]?.includes('left')) this.emit(operand);
        } else if (i === operands.length - 1) {
          return operand;
        } else {
          this.walk(operand);
        }
      }
      if (i === tail && arrow !== undefined) this.hidden.pop();
    }
    return null;
  }

  /** The nearest binding of a name the code can see. */
  private meant(name: string): Binding | undefined {
    const stack = this.bound.get(name) ?? [];
    let i = stack.length - 1;
    while (i >= 0 && this.isHidden(stack[i]!.at)) i--;
    return stack[i];
  }

  private isHidden(at: number): boolean {
    return this.hidden.some(([before, last]) => at > before && at <= last);
  }

  private emit(node: SyntaxNode): void {
    const callee = haskellCallee(node, this.host.source());
    if (!callee) return;
    const binding = this.meant(callee.name);
    if (binding?.place === null) return;
    // A field a wildcard binds is written bare.
    const nearer = new Set<string>();
    if (!callee.constructs && !callee.qualified) {
      const since = binding?.at ?? 0;
      const last = this.wildcards.length - 1;
      for (let i = last; i >= 0 && this.wildcards[i]!.at > since; i--) {
        if (last - i >= MOST_WILDCARDS) return;
        const wildcard = this.wildcards[i]!;
        if (!wildcard.named.has(callee.name) && !this.isHidden(wildcard.at)) nearer.add(wildcard.constructor);
      }
    }
    this.host.call(callee.name, node, callee.constructs, binding?.place ?? null, [...nearer]);
  }

  private bind(name: string, place: Place): void {
    const frame = this.frames[this.frames.length - 1];
    if (!frame) return;
    const binding = { place, at: ++this.bindings };
    const stack = this.bound.get(name);
    // Bound again by a later statement of the block, the name means that one.
    if (frame.names.has(name)) stack![stack!.length - 1] = binding;
    else if (stack) stack.push(binding);
    else this.bound.set(name, [binding]);
    frame.names.add(name);
  }

  private open(arrow = false): void {
    if (arrow) this.arrows.push(this.bindings);
    this.frames.push({ names: new Set(), wildcards: this.wildcards.length, arrow });
  }

  private close(): void {
    const frame = this.frames.pop()!;
    this.wildcards.length = frame.wildcards;
    if (frame.arrow) this.arrows.pop();
    for (const name of frame.names) {
      const stack = this.bound.get(name)!;
      stack.pop();
      if (stack.length === 0) this.bound.delete(name);
    }
  }
}
