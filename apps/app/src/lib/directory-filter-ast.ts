import {
  getCurrencyMinorUnitExponent,
  minorUnitsToMajorString,
  parseCanonicalMoney,
  type FilterNode,
} from '@archwayai/crm-contracts';

export type FilterFieldType =
  | 'text'
  | 'select'
  | 'number'
  | 'money'
  | 'date'
  | 'timestamptz'
  | 'boolean'
  | 'uuid'
  | 'email'
  | 'phone'
  | 'url';

export interface FilterField {
  key: string;
  label: string;
  type: FilterFieldType;
  options?: string[];
}

export type FilterCombinator = 'and' | 'or';
export type FilterOperator = Exclude<FilterNode['op'], 'and' | 'or' | 'not'>;

/** `values` holds what the user typed: dollars for money, YYYY-MM-DD for dates. */
export interface ConditionRule {
  kind: 'condition';
  id: string;
  field: string;
  op: FilterOperator;
  values: string[];
}

/** An AST branch the chip bar cannot edit. It is kept verbatim so no saved filter loses conditions. */
export interface NestedRule {
  kind: 'nested';
  id: string;
  node: FilterNode;
}

export type FilterRule = ConditionRule | NestedRule;

export interface FilterRuleSet {
  combinator: FilterCombinator;
  rules: FilterRule[];
}

const RECORD_DATES: FilterField[] = [
  { key: 'updated_at', label: 'Last updated', type: 'timestamptz' },
  { key: 'created_at', label: 'Created', type: 'timestamptz' },
];

const OWNER: FilterField = { key: 'owner_id', label: 'Owner', type: 'text' };

// Each slug here must exist in the kernel schema (packages/db/src/schema-meta.ts), which rejects
// unknown fields. Person consent_state is absent there, so it can be grouped but not filtered.
const STANDARD_FIELDS: Record<string, FilterField[]> = {
  deal: [
    { key: 'title', label: 'Deal', type: 'text' },
    { key: 'stage_slug', label: 'Stage', type: 'select' },
    { key: 'status', label: 'Status', type: 'select', options: ['open', 'won', 'lost'] },
    { key: 'amount_cents', label: 'Amount', type: 'money' },
    { key: 'close_date', label: 'Close date', type: 'date' },
    { key: 'pipeline_slug', label: 'Pipeline', type: 'select' },
    OWNER,
    ...RECORD_DATES,
  ],
  company: [
    { key: 'name', label: 'Company', type: 'text' },
    { key: 'domain_norm', label: 'Domain', type: 'text' },
    { key: 'industry', label: 'Industry', type: 'text' },
    { key: 'arr_cents', label: 'Yearly recurring revenue', type: 'money' },
    {
      key: 'lifecycle_stage',
      label: 'Type',
      type: 'select',
      options: ['prospect', 'customer', 'partner', 'churned'],
    },
    OWNER,
    ...RECORD_DATES,
  ],
  person: [
    { key: 'first_name', label: 'First name', type: 'text' },
    { key: 'last_name', label: 'Last name', type: 'text' },
    { key: 'title', label: 'Title', type: 'text' },
    { key: 'primary_email_norm', label: 'Email', type: 'email' },
    { key: 'relationship_score', label: 'Warmth', type: 'number' },
    { key: 'last_contacted_at', label: 'Last contacted', type: 'timestamptz' },
    OWNER,
    ...RECORD_DATES,
  ],
};

const FIELD_TYPES = new Set<string>([
  'text',
  'select',
  'number',
  'money',
  'date',
  'timestamptz',
  'boolean',
  'uuid',
  'email',
  'phone',
  'url',
]);

const TEXT_LIKE = new Set<FilterFieldType>(['text', 'select', 'email', 'phone', 'url']);
const RANGE_COMPARABLE = new Set<FilterFieldType>(['number', 'money', 'date', 'timestamptz']);

const TEXT_OPERATORS: FilterOperator[] = ['contains', 'eq', 'neq', 'in', 'is_null', 'is_not_null'];
const RANGE_OPERATORS: FilterOperator[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_null', 'is_not_null'];

const OPERATORS_BY_TYPE: Record<FilterFieldType, FilterOperator[]> = {
  text: TEXT_OPERATORS,
  email: TEXT_OPERATORS,
  phone: TEXT_OPERATORS,
  url: TEXT_OPERATORS,
  select: ['eq', 'neq', 'in', 'is_null', 'is_not_null'],
  number: RANGE_OPERATORS,
  money: RANGE_OPERATORS,
  date: RANGE_OPERATORS,
  // A bare day casts to midnight in Postgres, so only these two mean what they say for timestamps.
  timestamptz: ['gte', 'lt', 'is_null', 'is_not_null'],
  boolean: ['eq', 'is_null', 'is_not_null'],
  uuid: ['eq', 'neq', 'is_null', 'is_not_null'],
};

const ISO_DAY_PREFIX = /^\d{4}-\d{2}-\d{2}(?:$|[T ])/;

export function getFilterFields(
  objectSlug: string,
  customFields: ReadonlyArray<Record<string, unknown>> = [],
): FilterField[] {
  const custom = customFields.map((f): FilterField => {
    const rawType = String(f.field_type ?? 'text');
    const configured = (f.config_json as { options?: unknown } | null | undefined)?.options;
    return {
      key: String(f.slug),
      label: String(f.label ?? f.slug),
      type: FIELD_TYPES.has(rawType) ? (rawType as FilterFieldType) : 'text',
      ...(Array.isArray(configured) && configured.length > 0 ? { options: configured.map(String) } : {}),
    };
  });
  const standard = STANDARD_FIELDS[objectSlug];
  const ordered = standard
    ? [...standard, ...custom]
    : [{ key: 'display_name', label: 'Record', type: 'text' as const }, ...custom, OWNER, ...RECORD_DATES];
  return ordered.filter((f, i) => ordered.findIndex((other) => other.key === f.key) === i);
}

export function operatorsForType(type: FilterFieldType): FilterOperator[] {
  return OPERATORS_BY_TYPE[type];
}

export function isListOperator(op: FilterOperator): op is 'in' | 'not_in' {
  return op === 'in' || op === 'not_in';
}

export function isNullOperator(op: FilterOperator): op is 'is_null' | 'is_not_null' {
  return op === 'is_null' || op === 'is_not_null';
}

/** Splits `Acme, "Smith, Jones"` into two values. */
export function splitListInput(text: string): string[] {
  return [...text.matchAll(/\s*"((?:[^"]|"")*)"|([^,]+)/g)]
    .map((m) => (m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2]!).trim())
    .filter(Boolean);
}

export function joinListInput(values: readonly string[]): string {
  return values.map((v) => (/[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(', ');
}

function toKernelValue(type: FilterFieldType, raw: string, currency?: string): unknown {
  if (!raw.trim()) return undefined;
  if (type === 'money') {
    const parsed = parseCanonicalMoney({ rawAmount: raw, rawCurrency: currency });
    return parsed.ok && !parsed.amountOmitted ? parsed.minorUnits : undefined;
  }
  if (type === 'number') {
    const digits = raw.replace(/[$,\s]/g, '');
    const num = digits ? Number(digits) : Number.NaN;
    return Number.isFinite(num) ? num : undefined;
  }
  if (type === 'date' || type === 'timestamptz') return ISO_DAY_PREFIX.test(raw) ? raw : undefined;
  if (type === 'boolean') return raw === 'true' ? true : raw === 'false' ? false : undefined;
  return raw;
}

function toRuleText(type: FilterFieldType, value: unknown, currency?: string): string | null {
  if (type === 'money') {
    if (!Number.isInteger(value)) return null;
    const major = minorUnitsToMajorString(value as number, currency);
    if (!major) return null;
    const exp = getCurrencyMinorUnitExponent(currency);
    if (exp === 0) return major;
    // Strip trailing `.00` on whole amounts (e.g. 4_000_000 USD -> '40000') while preserving exact fractional precision.
    return major.replace(/\.0+$/, '');
  }
  if (type === 'number') return typeof value === 'number' ? String(value) : null;
  if (type === 'boolean') return typeof value === 'boolean' ? String(value) : null;
  return typeof value === 'string' ? value : null;
}

/** Returns null while a rule is incomplete or uses an operator the kernel rejects for that type. */
export function ruleToNode(rule: FilterRule, fields: readonly FilterField[], currency?: string): FilterNode | null {
  if (rule.kind === 'nested') return rule.node;
  const type = fields.find((f) => f.key === rule.field)?.type;
  if (!type) return null;
  const { field, op } = rule;
  if (isNullOperator(op)) return { op, field };

  const values = rule.values.map((v) => toKernelValue(type, v, currency));
  if (values.length === 0 || values.includes(undefined)) return null;
  if (isListOperator(op)) return { op, field, values };

  const value = values[0];
  if (op === 'contains' || op === 'starts_with') {
    return TEXT_LIKE.has(type) ? { op, field, value: String(value) } : null;
  }
  if (op !== 'eq' && op !== 'neq' && !RANGE_COMPARABLE.has(type)) return null;
  return { op, field, value };
}

export function buildFilterAstFromRules(
  ruleSet: FilterRuleSet,
  fields: readonly FilterField[],
  currency?: string,
): FilterNode | null {
  const children = ruleSet.rules
    .map((rule) => ruleToNode(rule, fields, currency))
    .filter((node): node is FilterNode => node !== null);
  return children.length > 0 ? { op: ruleSet.combinator, children } : null;
}

function flattenSameOperator(node: FilterNode, combinator: FilterCombinator): FilterNode[] {
  return node.op === combinator
    ? node.children.flatMap((child) => flattenSameOperator(child, combinator))
    : [node];
}

function nodeToRule(node: FilterNode, fields: readonly FilterField[], id: string, currency?: string): FilterRule {
  const nested: NestedRule = { kind: 'nested', id, node };
  if (node.op === 'and' || node.op === 'or' || node.op === 'not') return nested;
  const type = fields.find((f) => f.key === node.field)?.type;
  if (!type) return nested;
  const rawValues = 'values' in node ? node.values : 'value' in node ? [node.value] : [];
  const values = rawValues.map((v) => toRuleText(type, v, currency));
  if (values.includes(null)) return nested;
  const rule: ConditionRule = {
    kind: 'condition',
    id,
    field: node.field,
    op: node.op,
    values: values as string[],
  };
  return ruleToNode(rule, fields, currency) ? rule : nested;
}

export function parseFilterAstToRules(
  ast: FilterNode | null | undefined,
  fields: readonly FilterField[],
  currency?: string,
): FilterRuleSet {
  if (!ast) return { combinator: 'and', rules: [] };
  // An empty `or` matches nothing, so it must survive as a rule instead of flattening to "no filter".
  const combinator = ast.op === 'or' && ast.children.length > 0 ? 'or' : 'and';
  return {
    combinator,
    rules: flattenSameOperator(ast, combinator).map((node, i) => nodeToRule(node, fields, `rule_${i + 1}`, currency)),
  };
}

export function nextRuleId(rules: readonly FilterRule[]): string {
  return `rule_${Math.max(0, ...rules.map((r) => Number(r.id.slice(5)))) + 1}`;
}

export function readRecordField(record: Record<string, unknown>, key: string): unknown {
  for (const bag of [record, record.values_json, record.custom_fields]) {
    if (bag && typeof bag === 'object' && Object.hasOwn(bag, key)) {
      return (bag as Record<string, unknown>)[key];
    }
  }
  return undefined;
}

function compareToTarget(actual: unknown, target: unknown): number | null {
  if (typeof target === 'number') {
    const num = Number(actual);
    return Number.isNaN(num) ? null : num - target;
  }
  const a = String(actual);
  const b = String(target);
  if (ISO_DAY_PREFIX.test(a) && ISO_DAY_PREFIX.test(b)) {
    const diff = Date.parse(a) - Date.parse(b);
    return Number.isNaN(diff) ? null : diff;
  }
  return a === b ? 0 : a < b ? -1 : 1;
}

/** SQL three-valued logic: null means unknown, as when a comparison meets a NULL column. */
function evaluateNode(record: Record<string, unknown>, node: FilterNode): boolean | null {
  if (node.op === 'and' || node.op === 'or') {
    const decisive = node.op === 'or';
    const results = node.children.map((child) => evaluateNode(record, child));
    if (results.includes(decisive)) return decisive;
    return results.includes(null) ? null : !decisive;
  }
  if (node.op === 'not') {
    const inner = evaluateNode(record, node.child);
    return inner === null ? null : !inner;
  }

  const actual = readRecordField(record, node.field);
  const missing = actual === null || actual === undefined;
  if (node.op === 'is_null') return missing;
  if (node.op === 'is_not_null') return !missing;
  if (missing) return null;

  if (node.op === 'in' || node.op === 'not_in') {
    const found = node.values.some((v) => compareToTarget(actual, v) === 0);
    return node.op === 'in' ? found : !found;
  }
  if (node.op === 'contains') return String(actual).toLowerCase().includes(node.value.toLowerCase());
  if (node.op === 'starts_with') return String(actual).toLowerCase().startsWith(node.value.toLowerCase());

  const cmp = compareToTarget(actual, node.value);
  if (cmp === null) return null;
  switch (node.op) {
    case 'eq':
      return cmp === 0;
    case 'neq':
      return cmp !== 0;
    case 'gt':
      return cmp > 0;
    case 'gte':
      return cmp >= 0;
    case 'lt':
      return cmp < 0;
    case 'lte':
      return cmp <= 0;
  }
}

export function evaluateRecordAgainstAst(
  record: Record<string, unknown>,
  ast: FilterNode | null | undefined,
): boolean {
  return !ast || evaluateNode(record, ast) === true;
}
