import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getChildByField, getNodeText, namedChildrenOf } from '../tree-sitter-helpers';
import { definedName, haskellCallee, patternsOf } from './haskell';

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
]);

/** Nodes that hold no code that runs here: types, comments, quoted names and text. */
const INERT = new Set([
  'type_application', 'type_binder', 'th_quoted_name', 'quasiquote', 'comment', 'haddock', 'pragma', 'cpp',
  'literal', 'field_name',
]);

/** What a name means where it is written: a definition's place, or null for a parameter or another bound value. */
type Binding = string | null;

export interface HaskellBodyHost {
  source(): string;
  /** `name` runs, or constructs; `local` is where its definition starts, for one a `where`, `let` or `do` holds. */
  call(name: string, at: SyntaxNode, constructs: boolean, local?: string): void;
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
  private readonly frames: Set<string>[] = [];

  constructor(private readonly host: HaskellBodyHost) {}

  /**
   * One clause of a definition, or one alternative of a `case`: its patterns,
   * then each guard and body, then its `where`. A `where` sees the patterns
   * and no guard's.
   */
  clause(node: SyntaxNode): void {
    this.scoped(() => {
      // A `(a, b) = …` binds its names around it, not inside it.
      const patterns = node.type === 'bind' && !definedName(node, this.host.source()) ? null : patternsOf(node);
      if (patterns) this.bindPattern(patterns);
      const where = node.childrenForFieldName('binds').filter((b): b is SyntaxNode => !!b);
      for (const binds of where) this.bindNames(binds);
      for (const match of node.childrenForFieldName('match')) if (match) this.match(match);
      for (const binds of where) this.definitions(binds);
    });
  }

  walk(node: SyntaxNode): void {
    if (INERT.has(node.type)) return;
    switch (node.type) {
      case 'apply': return this.application(node);
      case 'infix': return this.chain(node);
      case 'match': return this.match(node);
      case 'alternative':
      case 'constructor_synonym':
        return this.clause(node);
      case 'function':
      case 'bind':
        if (definedName(node, this.host.source())) this.host.define(node);
        else this.clause(node);
        return;
      case 'signature': return this.child(node, 'expression');
      case 'lambda':
        return this.scoped(() => {
          const patterns = getChildByField(node, 'patterns');
          if (patterns) this.bindPattern(patterns);
          this.child(node, 'expression');
        });
      case 'let_in':
        return this.scoped(() => {
          this.localBinds(node);
          this.child(node, 'expression');
        });
      case 'do':
        return this.scoped(() => this.statements(node, this.host.source().startsWith('mdo', node.startIndex)));
      case 'list_comprehension':
        return this.scoped(() => {
          for (const list of node.childrenForFieldName('qualifiers')) if (list) for (const q of namedChildrenOf(list)) this.step(q);
          this.child(node, 'expression');
        });
      default:
        for (const part of namedChildrenOf(node)) this.walk(part);
    }
  }

  private child(node: SyntaxNode, field: string): void {
    const part = getChildByField(node, field);
    if (part) this.walk(part);
  }

  /** Code that runs with no argument written when it is a name alone: a body, a statement, a `<-`'s right side. */
  private whole(node: SyntaxNode): void {
    const callee = haskellCallee(node, this.host.source());
    if (!callee) this.walk(node);
    else if (!callee.constructs) this.emit(node);
  }

  private match(node: SyntaxNode): void {
    this.scoped(() => {
      const guards = getChildByField(node, 'guards');
      if (guards) for (const guard of namedChildrenOf(guards)) this.step(guard);
      const body = getChildByField(node, 'expression');
      if (body) this.whole(body);
    });
  }

  /** Statements, each seeing the names bound before it; in a `mdo` or a `rec`, all of the block's. */
  private statements(block: SyntaxNode, recursive: boolean): void {
    const all = namedChildrenOf(block);
    if (recursive) for (const s of all) if (s.type === 'bind') this.bindStatement(s);
    for (const statement of all) {
      if (statement.type === 'rec') this.statements(statement, true);
      else this.step(statement);
    }
  }

  /** A `do` statement, a guard or a comprehension's qualifier: what it runs, then what it binds for those after it. */
  private step(node: SyntaxNode): void {
    switch (node.type) {
      case 'bind':
      case 'pattern_guard':
      case 'generator': {
        const from = getChildByField(node, 'expression');
        if (from) {
          if (node.type === 'bind') this.whole(from);
          else this.walk(from);
        }
        return this.bindStatement(node);
      }
      case 'let': return this.localBinds(node);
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

  private localBinds(holder: SyntaxNode): void {
    const binds = getChildByField(holder, 'binds');
    if (!binds) return;
    this.bindNames(binds);
    this.definitions(binds);
  }

  /** The names a `where` or `let` defines, each in scope in all of them. */
  private bindNames(binds: SyntaxNode): void {
    for (const d of namedChildrenOf(binds)) {
      if (d.type !== 'function' && d.type !== 'bind') continue;
      const name = definedName(d, this.host.source());
      // A definition's later clauses are the first's.
      if (name) {
        if (!this.frames[this.frames.length - 1]!.has(name)) this.bind(name, `${d.startPosition.row + 1}:${d.startPosition.column}`);
      } else {
        this.bindStatement(d);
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
      case 'variable': return this.bind(getNodeText(pattern, this.host.source()), null);
      case 'view_pattern': {
        const view = getChildByField(pattern, 'expression');
        if (view) this.whole(view);
        return this.bindStatement(pattern);
      }
      case 'signature': return this.bindStatement(pattern);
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

  /** `f a b`, which nests as apply(apply(f, a), b): the spine's head runs, once. */
  private application(node: SyntaxNode): void {
    const args: SyntaxNode[] = [];
    let head: SyntaxNode | null = node;
    while (head?.type === 'apply') {
      const argument = getChildByField(head, 'argument');
      if (argument) args.push(argument);
      head = getChildByField(head, 'function');
    }
    // A type's application has no function.
    if (!head) return;
    if (haskellCallee(head, this.host.source())) this.emit(head);
    else this.walk(head);
    for (let i = args.length - 1; i >= 0; i--) this.walk(args[i]!);
  }

  /**
   * The grammar knows no fixities and nests every chain of operators to the
   * right, so a chain is read once, from its first infix, and each operand by
   * the operators beside it, which holds however the chain really nests.
   */
  private chain(node: SyntaxNode): void {
    const operands: (SyntaxNode | null)[] = [];
    const operators: (SyntaxNode | null)[] = [];
    let at: SyntaxNode | null = node;
    while (at?.type === 'infix') {
      operands.push(getChildByField(at, 'left_operand'));
      operators.push(getChildByField(at, 'operator'));
      at = getChildByField(at, 'right_operand');
    }
    operands.push(at);
    const sides = operators.map((o) => (o ? APPLICATION_OPERATORS.get(getNodeText(o, this.host.source())) : undefined));
    operators.forEach((o, i) => {
      if (o && !sides[i]) this.emit(o);
    });
    operands.forEach((operand, i) => {
      if (!operand) return;
      if (haskellCallee(operand, this.host.source())) {
        if (sides[i - 1]?.includes('right') || sides[i]?.includes('left')) this.emit(operand);
      } else {
        this.walk(operand);
      }
    });
  }

  private emit(node: SyntaxNode): void {
    const callee = haskellCallee(node, this.host.source());
    if (!callee) return;
    const binding = this.bound.get(callee.name)?.at(-1);
    if (binding === null) return;
    this.host.call(callee.name, node, callee.constructs, binding);
  }

  private bind(name: string, binding: Binding): void {
    const frame = this.frames[this.frames.length - 1];
    if (!frame) return;
    const stack = this.bound.get(name);
    // Bound again by a later statement of the block, the name means that one.
    if (frame.has(name)) stack![stack!.length - 1] = binding;
    else if (stack) stack.push(binding);
    else this.bound.set(name, [binding]);
    frame.add(name);
  }

  private scoped(read: () => void): void {
    const frame = new Set<string>();
    this.frames.push(frame);
    read();
    this.frames.pop();
    for (const name of frame) {
      const stack = this.bound.get(name)!;
      stack.pop();
      if (stack.length === 0) this.bound.delete(name);
    }
  }
}
