/**
 * Deterministic formula fields and cross-record validation rules.
 *
 * Formula text comes from workspace admins and agents, so it is tokenized, parsed into a small typed
 * AST and interpreted here. Nothing is ever compiled to JavaScript or SQL. Both evaluators are pure:
 * the caller loads the rows, and must pass unmasked rows when enforcing validation rules.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

export type FormulaScalar = number | string | boolean | null;

export type FormulaCollection = 'deals' | 'people' | 'activities' | 'quotes' | 'documents';

export type FormulaRelatedRecords = Partial<Record<FormulaCollection, Row[]>>;

export type FormulaRollupFunction = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';

export type FormulaBinaryOperator =
  | '+'
  | '-'
  | '*'
  | '/'
  | '='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | 'AND'
  | 'OR';

export type FormulaNode =
  | { type: 'literal'; value: FormulaScalar }
  | { type: 'field'; path: string }
  | { type: 'unary'; op: '-' | 'NOT'; operand: FormulaNode }
  | { type: 'binary'; op: FormulaBinaryOperator; left: FormulaNode; right: FormulaNode }
  | { type: 'call'; fn: FormulaFunction; args: FormulaNode[] }
  | {
      type: 'rollup';
      fn: FormulaRollupFunction;
      collection: FormulaCollection;
      /** Null only for COUNT. */
      field: string | null;
      /** Evaluated against each related row, not against the parent record. */
      filter: FormulaNode | null;
    };

export interface FormulaContext {
  record: Row;
  related?: FormulaRelatedRecords;
  /** Clock for DAYS_SINCE. Pass it to make the result reproducible. */
  nowMs?: number;
}

export interface FormulaEvalResult {
  ok: boolean;
  value: FormulaScalar;
  error?: string;
}

export interface FormulaFieldDefinition {
  slug: string;
  expression: string;
  /** Only an explicit `false` turns a field off. */
  enabled?: boolean;
}

export class FormulaError extends Error {
  constructor(
    message: string,
    /** Zero-based offset into the expression, for syntax errors. */
    public readonly position?: number,
  ) {
    super(message);
    this.name = 'FormulaError';
  }
}

export const MAX_FORMULA_DEPTH = 16;
export const MAX_FORMULA_NODES = 128;
export const MAX_FORMULA_LENGTH = 4_000;
const MAX_FORMULA_STRING = 10_000;

const DAY_MS = 86_400_000;

const COLLECTIONS: ReadonlySet<string> = new Set<FormulaCollection>([
  'deals',
  'people',
  'activities',
  'quotes',
  'documents',
]);
const ROLLUPS: ReadonlySet<string> = new Set<FormulaRollupFunction>(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']);
const FILTER_OPS: ReadonlySet<string> = new Set(['=', '!=', '>', '>=', '<', '<=', 'AND', 'OR']);

/** Allowed argument counts, `[min, max]`. */
const FUNCTION_ARITY = {
  ROUND: [1, 2],
  FLOOR: [1, 1],
  CEIL: [1, 1],
  ABS: [1, 1],
  MIN: [1, Infinity],
  MAX: [1, Infinity],
  IF: [3, 3],
  COALESCE: [1, Infinity],
  CONCAT: [1, Infinity],
  LOWER: [1, 1],
  UPPER: [1, 1],
  DAYS_SINCE: [1, 1],
} as const satisfies Record<string, readonly [number, number]>;

export type FormulaFunction = keyof typeof FUNCTION_ARITY;

const isFunctionName = (name: string): name is FormulaFunction => Object.hasOwn(FUNCTION_ARITY, name);
const isCollection = (name: string): name is FormulaCollection => COLLECTIONS.has(name);
const isRollup = (name: string): name is FormulaRollupFunction => ROLLUPS.has(name);

// ---------------------------------------------------------------------------
// Values shared by formulas and validation rules
// ---------------------------------------------------------------------------

const isRow = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);

function walkOwn(root: unknown, segments: string[]): unknown {
  let current = root;
  for (const segment of segments) {
    if (!isRow(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

/**
 * Reads `amount_cents`, `values_json.foo` or a flat custom field slug. Core columns win over custom
 * fields. Only own properties are read, so `constructor` and `__proto__` resolve to nothing.
 */
export function resolveRecordField(record: Row, path: string): unknown {
  const segments = path.split('.');
  for (const root of [record, record.custom_fields, record.values_json]) {
    const value = walkOwn(root, segments);
    if (value !== undefined) return value;
  }
  return undefined;
}

const NUMERIC_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

/** Postgres bigints arrive as strings, so numeric text counts as a number. */
function numericValue(value: unknown): number | null {
  if (typeof value === 'bigint') return Number(value);
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' && NUMERIC_RE.test(value.trim()) ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

/** Text without a zone is read as UTC so the answer does not depend on the server's time zone. */
function isoMillis(value: unknown): number | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value !== 'string') return null;
  const m = ISO_RE.exec(value.trim());
  if (!m) return null;
  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] ?? 0)) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const midnight = new Date(Date.UTC(year, month - 1, day));
  // Date.UTC rolls 2026-02-30 over into March.
  if (midnight.getUTCMonth() !== month - 1 || midnight.getUTCDate() !== day) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const millis = Math.floor(Number(`0.${m[7] ?? 0}`) * 1000);
  let offsetMinutes = 0;
  const zone = m[8];
  if (zone && zone.toUpperCase() !== 'Z') {
    const digits = zone.slice(1).replace(':', '');
    offsetMinutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || 0);
    if (zone.startsWith('-')) offsetMinutes = -offsetMinutes;
  }
  return midnight.getTime() + ((hour * 60 + minute - offsetMinutes) * 60 + second) * 1000 + millis;
}

/** Negative, zero or positive. Null when the two values have no meaningful order. */
function compareValues(a: unknown, b: unknown): number | null {
  const numA = numericValue(a);
  const numB = numericValue(b);
  if (numA !== null && numB !== null) return numA - numB;
  const dateA = isoMillis(a);
  const dateB = isoMillis(b);
  if (dateA !== null && dateB !== null) return dateA - dateB;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  return null;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => valuesEqual(v, b[i]));
  if (isRow(a) && isRow(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && valuesEqual(a[key], b[key]))
    );
  }
  if (typeof a === 'boolean' || typeof b === 'boolean') return a === b;
  return compareValues(a, b) === 0;
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

type Token =
  | { kind: 'number'; value: number; pos: number }
  | { kind: 'string'; value: string; pos: number }
  | { kind: 'name' | 'op' | 'end'; value: string; pos: number };

const NAME_RE = /[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/y;
const NUMBER_RE = /(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const OP_RE = /==|!=|>=|<=|&&|\|\||[-+*/=<>(),!]/y;
/** Spellings used by crm-kernel formulas and the formula editor. */
const OP_ALIASES: Record<string, string> = { '==': '=', '&&': 'AND', '||': 'OR' };
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', '\\': '\\', '"': '"', "'": "'" };

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let pos = 0;

  const match = (re: RegExp): string | null => {
    re.lastIndex = pos;
    return re.exec(expr)?.[0] ?? null;
  };

  const readString = (quote: string): string => {
    let out = '';
    for (let i = pos + 1; i < expr.length; i += 1) {
      const ch = expr[i]!;
      if (ch === quote) {
        pos = i + 1;
        return out;
      }
      if (ch !== '\\') {
        out += ch;
        continue;
      }
      i += 1;
      const escaped = expr[i];
      if (escaped === undefined) break;
      if (!Object.hasOwn(ESCAPES, escaped)) throw new FormulaError(`Unknown escape '\\${escaped}'`, i - 1);
      out += ESCAPES[escaped];
    }
    throw new FormulaError('Unterminated string', pos);
  };

  while (pos < expr.length) {
    const start = pos;
    const ch = expr[pos]!;
    if (/\s/.test(ch)) {
      pos += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      tokens.push({ kind: 'string', value: readString(ch), pos: start });
      continue;
    }
    const number = match(NUMBER_RE);
    if (number !== null) {
      pos += number.length;
      if (/[A-Za-z0-9_.]/.test(expr[pos] ?? '')) throw new FormulaError(`Malformed number '${number}${expr[pos]}'`, start);
      const value = Number(number);
      if (!Number.isFinite(value)) throw new FormulaError('Number is out of range', start);
      tokens.push({ kind: 'number', value, pos: start });
      continue;
    }
    const name = match(NAME_RE);
    if (name !== null) {
      pos += name.length;
      tokens.push({ kind: 'name', value: name, pos: start });
      continue;
    }
    const op = match(OP_RE);
    if (op === null) throw new FormulaError(`Unexpected character '${ch}'`, start);
    pos += op.length;
    tokens.push({ kind: 'op', value: OP_ALIASES[op] ?? op, pos: start });
  }
  tokens.push({ kind: 'end', value: '', pos: expr.length });
  return tokens;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

/** Loosest first. Comparisons do not chain, so `1 < x < 5` is a syntax error. */
const PRECEDENCE: ReadonlyArray<{ ops: readonly FormulaBinaryOperator[]; chains: boolean }> = [
  { ops: ['OR'], chains: true },
  { ops: ['AND'], chains: true },
  { ops: ['=', '!=', '>', '>=', '<', '<='], chains: false },
  { ops: ['+', '-'], chains: true },
  { ops: ['*', '/'], chains: true },
];
/**
 * NOT binds looser than a comparison, so `NOT status = "won"` negates the comparison. The kernel's
 * `!` binds tighter, so `!won = TRUE` negates only `won`.
 */
const NOT_LEVEL = 2;

const RESERVED = new Set(['AND', 'OR', 'NOT', 'TRUE', 'FALSE', 'NULL']);

class FormulaParser {
  private readonly tokens: Token[];
  private index = 0;
  private nesting = 0;
  private nodes = 0;
  private insideFilter = false;
  private readonly depths = new WeakMap<FormulaNode, number>();

  constructor(expr: string) {
    this.tokens = tokenize(expr);
  }

  parse(): FormulaNode {
    if (this.peek().kind === 'end') throw new FormulaError('Formula is empty', 0);
    const root = this.expression();
    if (this.peek().kind !== 'end') throw this.unexpected();
    return root;
  }

  private peek(): Token {
    return this.tokens[this.index]!;
  }

  private unexpected(): FormulaError {
    const token = this.peek();
    return new FormulaError(
      token.kind === 'end' ? 'Unexpected end of formula' : `Unexpected '${String(token.value)}'`,
      token.pos,
    );
  }

  /** Consumes the next token when it is one of `ops`. Word operators are case-insensitive. */
  private take<T extends string>(...ops: readonly T[]): T | null {
    const token = this.peek();
    if (token.kind !== 'op' && token.kind !== 'name') return null;
    const value = token.kind === 'name' ? token.value.toUpperCase() : token.value;
    const found = ops.find((op) => op === value) ?? null;
    if (found !== null) this.index += 1;
    return found;
  }

  private expect(op: string): void {
    if (this.take(op) === null) throw this.unexpected();
  }

  /** Registers a node, enforcing both size limits before anything is evaluated. */
  private node<T extends FormulaNode>(node: T, children: FormulaNode[] = []): T {
    this.nodes += 1;
    if (this.nodes > MAX_FORMULA_NODES) {
      throw new FormulaError(`Formula is too large (max ${MAX_FORMULA_NODES} nodes)`, this.peek().pos);
    }
    const depth = 1 + Math.max(0, ...children.map((child) => this.depths.get(child) ?? 0));
    if (depth > MAX_FORMULA_DEPTH) throw this.tooDeep();
    this.depths.set(node, depth);
    return node;
  }

  private tooDeep(): FormulaError {
    return new FormulaError(`Formula is nested too deeply (max depth ${MAX_FORMULA_DEPTH})`, this.peek().pos);
  }

  /** Bounds parser recursion, which redundant parentheses drive without creating any nodes. */
  private nested<T>(parse: () => T): T {
    this.nesting += 1;
    if (this.nesting > MAX_FORMULA_DEPTH) throw this.tooDeep();
    const out = parse();
    this.nesting -= 1;
    return out;
  }

  private expression(): FormulaNode {
    return this.binary(0);
  }

  private binary(level: number): FormulaNode {
    const rule = PRECEDENCE[level];
    if (!rule) return this.unary();
    if (level === NOT_LEVEL && this.take('NOT')) {
      const operand = this.nested(() => this.binary(NOT_LEVEL));
      return this.node({ type: 'unary', op: 'NOT', operand }, [operand]);
    }
    let left = this.binary(level + 1);
    for (let op = this.take(...rule.ops); op !== null; op = this.take(...rule.ops)) {
      const right = this.binary(level + 1);
      left = this.node({ type: 'binary', op, left, right }, [left, right]);
      if (!rule.chains) break;
    }
    return left;
  }

  private unary(): FormulaNode {
    const op = this.take('-', '!');
    if (op === null) return this.primary();
    const operand = this.nested(() => this.unary());
    return this.node({ type: 'unary', op: op === '!' ? 'NOT' : '-', operand }, [operand]);
  }

  private primary(): FormulaNode {
    const token = this.peek();
    if (token.kind === 'number' || token.kind === 'string') {
      this.index += 1;
      return this.node({ type: 'literal', value: token.value });
    }
    if (this.take('(')) {
      const inner = this.nested(() => this.expression());
      this.expect(')');
      return inner;
    }
    if (token.kind !== 'name') throw this.unexpected();

    const upper = token.value.toUpperCase();
    if (upper === 'TRUE' || upper === 'FALSE' || upper === 'NULL') {
      this.index += 1;
      return this.node({ type: 'literal', value: upper === 'NULL' ? null : upper === 'TRUE' });
    }
    if (RESERVED.has(upper)) throw this.unexpected();

    this.index += 1;
    if (this.take('(')) return this.nested(() => this.call(upper, token));

    if (isCollection(token.value.split('.')[0]!)) {
      throw new FormulaError(`'${token.value}' is a related collection. Use it inside COUNT, SUM, AVG, MIN or MAX`, token.pos);
    }
    return this.node({ type: 'field', path: token.value });
  }

  /** Called just after the opening parenthesis. */
  private call(name: string, nameToken: Token): FormulaNode {
    const rollup = isRollup(name) ? this.rollup(name, nameToken) : null;
    if (rollup) return rollup;
    if (!isFunctionName(name)) {
      throw new FormulaError(
        isRollup(name)
          ? `${name} needs a related collection, such as ${name === 'COUNT' ? 'COUNT(deals)' : `${name}(deals.amount_cents)`}`
          : `Unknown function '${String(nameToken.value)}'`,
        nameToken.pos,
      );
    }

    const args: FormulaNode[] = [];
    if (!this.take(')')) {
      do args.push(this.expression());
      while (this.take(','));
      this.expect(')');
    }
    const [min, max] = FUNCTION_ARITY[name];
    if (args.length < min || args.length > max) {
      const wanted = max === Infinity ? `at least ${min}` : min === max ? String(min) : `${min} to ${max}`;
      throw new FormulaError(`${name} takes ${wanted} argument(s), got ${args.length}`, nameToken.pos);
    }
    return this.node({ type: 'call', fn: name, args }, args);
  }

  /** Null when the first argument is not a collection, so MIN and MAX can still be scalar functions. */
  private rollup(fn: FormulaRollupFunction, nameToken: Token): FormulaNode | null {
    const target = this.peek();
    if (target.kind !== 'name') return null;
    const [collection, ...rest] = target.value.split('.') as [string, ...string[]];
    if (!isCollection(collection)) return null;
    const field = rest.join('.') || null;

    if (this.insideFilter) throw new FormulaError('A rollup filter cannot contain another rollup', nameToken.pos);
    if (fn === 'COUNT' && field) throw new FormulaError(`COUNT takes a collection, such as COUNT(${collection})`, target.pos);
    if (fn !== 'COUNT' && !field) {
      throw new FormulaError(`${fn} needs a field, such as ${fn}(${collection}.amount_cents)`, target.pos);
    }
    this.index += 1;

    let filter: FormulaNode | null = null;
    if (this.take(',')) {
      const filterPos = this.peek().pos;
      this.insideFilter = true;
      filter = this.expression();
      this.insideFilter = false;
      const isCondition =
        (filter.type === 'binary' && FILTER_OPS.has(filter.op)) || (filter.type === 'unary' && filter.op === 'NOT');
      if (!isCondition) {
        throw new FormulaError(`The second argument of a ${fn} rollup must be a condition, such as status="open"`, filterPos);
      }
    }
    this.expect(')');
    return this.node({ type: 'rollup', fn, collection, field, filter }, filter ? [filter] : []);
  }
}

/** Parses a formula, throwing `FormulaError` with a position when the syntax or size is invalid. */
export function parseFormulaExpression(expr: string): FormulaNode {
  if (typeof expr !== 'string') throw new FormulaError('Formula must be text');
  if (expr.length > MAX_FORMULA_LENGTH) {
    throw new FormulaError(`Formula is too long (max ${MAX_FORMULA_LENGTH} characters)`);
  }
  return new FormulaParser(expr).parse();
}

// ---------------------------------------------------------------------------
// Evaluator
// ---------------------------------------------------------------------------

interface EvalScope {
  record: Row;
  related: FormulaRelatedRecords;
  nowMs: number;
}

function toScalar(value: unknown, path: string): FormulaScalar {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  throw new FormulaError(`Field '${path}' does not hold a single value`);
}

function describe(value: FormulaScalar): string {
  if (typeof value !== 'string') return String(value);
  return `"${value.length > 40 ? `${value.slice(0, 40)}...` : value}"`;
}

/** Null passes through, so a missing or hidden amount stays unknown instead of turning into zero. */
function toNumber(value: FormulaScalar, where: string): number | null {
  if (value === null) return null;
  const parsed = numericValue(value);
  if (parsed === null) throw new FormulaError(`${where} expects a number, got ${describe(value)}`);
  return parsed;
}

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new FormulaError('Result is out of range');
  return value === 0 ? 0 : value;
}

const truthy = (value: FormulaScalar) => value !== null && value !== false && value !== 0 && value !== '';

/** Rounds halves away from zero. Shifting the exponent as text keeps 1.005 from rounding down. */
function roundTo(value: number, digits: number): number {
  const shift = (n: number, by: number) => {
    const [mantissa, exponent] = String(n).split('e');
    return Number(`${mantissa}e${Number(exponent ?? 0) + by}`);
  };
  return Math.sign(value) * shift(Math.round(shift(Math.abs(value), digits)), -digits);
}

function extreme(values: FormulaScalar[], fn: 'MIN' | 'MAX'): FormulaScalar {
  let best: FormulaScalar = null;
  for (const raw of values) {
    if (raw === null) continue;
    const value = numericValue(raw) ?? raw;
    if (typeof value === 'boolean') throw new FormulaError(`${fn} cannot compare true or false`);
    if (best === null) {
      best = value;
      continue;
    }
    const order = compareValues(value, best);
    if (order === null) throw new FormulaError(`${fn} cannot compare ${describe(value)} with ${describe(best)}`);
    if (fn === 'MIN' ? order < 0 : order > 0) best = value;
  }
  return best;
}

function concat(parts: FormulaScalar[]): string {
  const out = parts.map((part) => (part === null ? '' : String(part))).join('');
  if (out.length > MAX_FORMULA_STRING) throw new FormulaError(`Text result is too long (max ${MAX_FORMULA_STRING})`);
  return out;
}

function evaluateRollup(node: Extract<FormulaNode, { type: 'rollup' }>, scope: EvalScope): FormulaScalar {
  const { fn, field, filter } = node;
  const rows = (scope.related[node.collection] ?? []).filter(
    (row) => filter === null || truthy(evaluateNode(filter, { ...scope, record: row })),
  );
  if (fn === 'COUNT' || field === null) return rows.length;

  const values = rows.map((row) => toScalar(resolveRecordField(row, field), field));
  if (fn === 'MIN' || fn === 'MAX') return extreme(values, fn);

  const numbers = values.map((value) => toNumber(value, fn)).filter((value) => value !== null);
  // Rows that exist but all lack a value have an unknown total. Only "no rows" sums to zero.
  if (numbers.length === 0) return fn === 'SUM' && rows.length === 0 ? 0 : null;
  const sum = numbers.reduce((total, value) => total + value, 0);
  return finite(fn === 'SUM' ? sum : sum / numbers.length);
}

function evaluateCall(node: Extract<FormulaNode, { type: 'call' }>, scope: EvalScope): FormulaScalar {
  const { fn, args } = node;
  const arg = (index: number) => evaluateNode(args[index]!, scope);
  const mapNumber = (apply: (value: number) => number) => {
    const value = toNumber(arg(0), fn);
    return value === null ? null : finite(apply(value));
  };
  const mapText = (apply: (value: string) => string) => {
    const value = arg(0);
    return value === null ? null : apply(String(value));
  };

  switch (fn) {
    case 'IF':
      return arg(truthy(arg(0)) ? 1 : 2);
    case 'COALESCE':
      for (let i = 0; i < args.length; i += 1) {
        const value = arg(i);
        if (value !== null) return value;
      }
      return null;
    case 'ROUND': {
      const digits = args.length > 1 ? toNumber(arg(1), 'ROUND') : 0;
      if (digits === null || !Number.isInteger(digits) || digits < 0 || digits > 10) {
        throw new FormulaError('ROUND digits must be a whole number from 0 to 10');
      }
      return mapNumber((value) => roundTo(value, digits));
    }
    case 'FLOOR':
      return mapNumber(Math.floor);
    case 'CEIL':
      return mapNumber(Math.ceil);
    case 'ABS':
      return mapNumber(Math.abs);
    case 'MIN':
    case 'MAX':
      return extreme(args.map((_, i) => arg(i)), fn);
    case 'CONCAT':
      return concat(args.map((_, i) => arg(i)));
    case 'LOWER':
      return mapText((value) => value.toLowerCase());
    case 'UPPER':
      return mapText((value) => value.toUpperCase());
    case 'DAYS_SINCE': {
      const value = arg(0);
      if (value === null) return null;
      const millis = isoMillis(value);
      if (millis === null) throw new FormulaError(`DAYS_SINCE expects an ISO date, got ${describe(value)}`);
      return finite(Math.floor((scope.nowMs - millis) / DAY_MS));
    }
  }
}

function evaluateBinary(node: Extract<FormulaNode, { type: 'binary' }>, scope: EvalScope): FormulaScalar {
  const { op } = node;
  const left = evaluateNode(node.left, scope);
  if (op === 'AND') return truthy(left) && truthy(evaluateNode(node.right, scope));
  if (op === 'OR') return truthy(left) || truthy(evaluateNode(node.right, scope));
  const right = evaluateNode(node.right, scope);

  if (op === '=') return valuesEqual(left, right);
  if (op === '!=') return !valuesEqual(left, right);

  if (op === '+' || op === '-' || op === '*' || op === '/') {
    const a = toNumber(left, `'${op}'`);
    const b = toNumber(right, `'${op}'`);
    if (a === null || b === null) return null;
    if (op === '/' && b === 0) throw new FormulaError('Division by zero');
    return finite(op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : a / b);
  }

  if (left === null || right === null) return false;
  const order = compareValues(left, right);
  if (order === null) throw new FormulaError(`Cannot compare ${describe(left)} with ${describe(right)}`);
  return op === '>' ? order > 0 : op === '>=' ? order >= 0 : op === '<' ? order < 0 : order <= 0;
}

function evaluateNode(node: FormulaNode, scope: EvalScope): FormulaScalar {
  switch (node.type) {
    case 'literal':
      return node.value;
    case 'field':
      return toScalar(resolveRecordField(scope.record, node.path), node.path);
    case 'unary': {
      const value = evaluateNode(node.operand, scope);
      if (node.op === 'NOT') return !truthy(value);
      const parsed = toNumber(value, "'-'");
      return parsed === null ? null : finite(-parsed);
    }
    case 'binary':
      return evaluateBinary(node, scope);
    case 'call':
      return evaluateCall(node, scope);
    case 'rollup':
      return evaluateRollup(node, scope);
  }
}

/**
 * Evaluates one formula. Never throws: syntax and evaluation errors return `ok: false` and a null
 * value. A missing field is null, and null carries through arithmetic.
 */
export function evaluateFormulaField(expression: string, context: FormulaContext): FormulaEvalResult {
  try {
    const value = evaluateNode(parseFormulaExpression(expression), {
      record: context.record,
      related: context.related ?? {},
      nowMs: context.nowMs ?? Date.now(),
    });
    return { ok: true, value };
  } catch (err) {
    return { ok: false, value: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Evaluates every enabled formula field against one clock. A field whose formula fails is null. */
export function evaluateFormulaFieldsForRecord(
  fields: readonly FormulaFieldDefinition[],
  context: FormulaContext,
): Record<string, FormulaScalar> {
  const shared = { ...context, nowMs: context.nowMs ?? Date.now() };
  return Object.fromEntries(
    fields
      .filter((field) => field.enabled !== false)
      .map((field) => [field.slug, evaluateFormulaField(field.expression, shared).value]),
  );
}

// ---------------------------------------------------------------------------
// Cross-record validation rules
// ---------------------------------------------------------------------------

export type ValidationCollection = 'people' | 'deals' | 'quotes' | 'documents';

export interface ValidationLinkedFieldCheck {
  collection: ValidationCollection;
  /** With no linked records, `all` and `none` pass and `any` fails. Pair `all` with a `min_linked_*`. */
  quantifier: 'all' | 'any' | 'none';
  field: string;
  op: 'not_empty' | 'eq' | 'neq' | 'gte';
  value?: unknown;
  message?: string;
}

export interface ValidationRuleConditions {
  stage_slug?: string | string[];
  status?: string | string[];
  field_equals?: Record<string, unknown>;
  min_amount_cents?: number;
}

export interface ValidationRuleRequirements {
  required_fields?: string[];
  checked_booleans?: string[];
  min_amount_cents?: number;
  min_linked_people?: number;
  min_linked_deals?: number;
  min_documents?: number;
  linked_field_checks?: ValidationLinkedFieldCheck[];
}

export interface ValidationRuleDefinition {
  slug: string;
  name?: string;
  /** Only an explicit `false` turns a rule off. */
  enabled?: boolean;
  /** All conditions must match. Omitted or empty conditions always apply. */
  conditions?: ValidationRuleConditions | null;
  requirements: ValidationRuleRequirements;
}

export type ValidationViolationCode =
  | 'required_field'
  | 'unchecked_boolean'
  | 'min_amount_cents'
  | 'min_linked_people'
  | 'min_linked_deals'
  | 'min_documents'
  | 'linked_field_check'
  | 'invalid_check';

export interface ValidationViolation {
  rule_slug: string;
  rule_name: string;
  code: ValidationViolationCode;
  message: string;
  field?: string;
  collection?: ValidationCollection;
}

export interface ValidationEvalResult {
  valid: boolean;
  violations: ValidationViolation[];
}

export type ValidationRelatedRecords = Partial<Record<ValidationCollection, Row[]>>;

/** Zero and false are answers, so they are not empty. */
function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  if (isRow(value)) return Object.keys(value).length === 0;
  return false;
}

/** An empty list is an unset filter, not a filter that matches nothing. */
function matchesOneOf(allowed: string | string[] | undefined, actual: unknown): boolean {
  if (allowed === undefined || allowed === null || allowed.length === 0) return true;
  return (Array.isArray(allowed) ? allowed : [allowed]).some((value) => value === actual);
}

const atLeast = (value: unknown, minimum: unknown) => {
  if (isEmpty(value)) return false;
  const order = compareValues(value, minimum);
  return order !== null && order >= 0;
};

function ruleApplies(conditions: ValidationRuleConditions, record: Row): boolean {
  return (
    matchesOneOf(conditions.stage_slug, record.stage_slug) &&
    matchesOneOf(conditions.status, record.status) &&
    Object.entries(conditions.field_equals ?? {}).every(([field, expected]) =>
      valuesEqual(resolveRecordField(record, field), expected),
    ) &&
    (typeof conditions.min_amount_cents !== 'number' || atLeast(record.amount_cents, conditions.min_amount_cents))
  );
}

const LINKED_OPS: Record<ValidationLinkedFieldCheck['op'], (actual: unknown, expected: unknown) => boolean> = {
  not_empty: (actual) => !isEmpty(actual),
  eq: valuesEqual,
  neq: (actual, expected) => !valuesEqual(actual, expected),
  gte: atLeast,
};

const QUANTIFIERS: Record<
  ValidationLinkedFieldCheck['quantifier'],
  { holds: (rows: Row[], test: (row: Row) => boolean) => boolean; words: string }
> = {
  all: { holds: (rows, test) => rows.every(test), words: 'All linked' },
  any: { holds: (rows, test) => rows.some(test), words: 'At least one of the linked' },
  none: { holds: (rows, test) => !rows.some(test), words: 'None of the linked' },
};

const VALIDATION_COLLECTIONS: ReadonlySet<string> = new Set<ValidationCollection>([
  'people',
  'deals',
  'quotes',
  'documents',
]);

const humanize = (slug: string) => slug.split('.').at(-1)!.replace(/[_-]+/g, ' ');

function describeLinkedCheck(check: ValidationLinkedFieldCheck): string {
  const wanted = {
    not_empty: 'filled in',
    eq: `equal to ${JSON.stringify(check.value ?? null)}`,
    neq: `different from ${JSON.stringify(check.value ?? null)}`,
    gte: `at least ${JSON.stringify(check.value ?? null)}`,
  }[check.op];
  return `${QUANTIFIERS[check.quantifier].words} ${check.collection} must have ${humanize(check.field)} ${wanted}`;
}

type Finding = Omit<ValidationViolation, 'rule_slug' | 'rule_name'>;

function checkLinkedField(check: ValidationLinkedFieldCheck, related: ValidationRelatedRecords): Finding | null {
  const { collection, field } = check;
  // Rules are stored as JSON. A check nobody can evaluate must block instead of passing silently.
  if (
    !VALIDATION_COLLECTIONS.has(collection) ||
    !Object.hasOwn(QUANTIFIERS, check.quantifier) ||
    !Object.hasOwn(LINKED_OPS, check.op) ||
    typeof field !== 'string'
  ) {
    return { code: 'invalid_check', message: 'This rule has a linked record check that cannot be evaluated' };
  }
  const test = (row: Row) => LINKED_OPS[check.op](resolveRecordField(row, field), check.value);
  if (QUANTIFIERS[check.quantifier].holds(related[collection] ?? [], test)) return null;
  return { code: 'linked_field_check', field, collection, message: check.message || describeLinkedCheck(check) };
}

function* findViolations(
  requirements: ValidationRuleRequirements,
  record: Row,
  related: ValidationRelatedRecords,
): Generator<Finding> {
  for (const field of requirements.required_fields ?? []) {
    if (isEmpty(resolveRecordField(record, field))) {
      yield { code: 'required_field', field, message: `${humanize(field)} is required` };
    }
  }
  for (const field of requirements.checked_booleans ?? []) {
    const value = resolveRecordField(record, field);
    if (value !== true && value !== 'true') {
      yield { code: 'unchecked_boolean', field, message: `${humanize(field)} must be checked` };
    }
  }
  const minAmount = requirements.min_amount_cents;
  if (typeof minAmount === 'number' && !atLeast(record.amount_cents, minAmount)) {
    yield {
      code: 'min_amount_cents',
      field: 'amount_cents',
      message: `Amount must be at least ${(minAmount / 100).toFixed(2)}`,
    };
  }
  const counts = [
    ['min_linked_people', 'people', 'linked people'],
    ['min_linked_deals', 'deals', 'linked deals'],
    ['min_documents', 'documents', 'documents'],
  ] as const;
  for (const [code, collection, noun] of counts) {
    const minimum = requirements[code];
    const count = related[collection]?.length ?? 0;
    if (typeof minimum === 'number' && count < minimum) {
      yield { code, collection, message: `At least ${minimum} ${noun} required, found ${count}` };
    }
  }
  for (const check of requirements.linked_field_checks ?? []) {
    const finding = checkLinkedField(check, related);
    if (finding) yield finding;
  }
}

/** Checks a record against every rule that applies and reports all violations, not just the first. */
export function evaluateValidationRules(
  rules: ValidationRuleDefinition[],
  record: Row,
  related: ValidationRelatedRecords = {},
): ValidationEvalResult {
  const violations = rules
    .filter((rule) => rule.enabled !== false && ruleApplies(rule.conditions ?? {}, record))
    .flatMap((rule) =>
      [...findViolations(rule.requirements ?? {}, record, related)].map((finding) => ({
        rule_slug: rule.slug,
        rule_name: rule.name || rule.slug,
        ...finding,
      })),
    );
  return { valid: violations.length === 0, violations };
}
