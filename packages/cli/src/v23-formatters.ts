export type CliOutputFormat = 'json' | 'jsonl' | 'yaml' | 'pretty';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Applies JSON's own rules for dates and missing values, and keeps bigints exact as text. */
function toJson(data: unknown): Json {
  const text = JSON.stringify(data, (_key, value: unknown) => (typeof value === 'bigint' ? String(value) : value));
  return text === undefined ? null : (JSON.parse(text) as Json);
}

const isObject = (value: Json | undefined): value is { [key: string]: Json } =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// Transform paths
// ---------------------------------------------------------------------------

/** Splits on an unescaped separator. Escapes are kept, so a later split still sees them. */
function splitUnescaped(text: string, separator: '|' | '.'): string[] {
  const parts = [''];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length) {
      parts[parts.length - 1] += ch + text[i + 1]!;
      i += 1;
    } else if (ch === separator) parts.push('');
    else parts[parts.length - 1] += ch;
  }
  return parts;
}

function extract(value: Json | undefined, segments: string[]): Json | undefined {
  const [segment, ...rest] = segments;
  if (segment === undefined || value === undefined) return value;

  if (segment === '#' || segment === '*') {
    const items = Array.isArray(value) ? value : segment === '*' && isObject(value) ? Object.values(value) : null;
    if (!items) return undefined;
    if (rest.length === 0) return segment === '#' ? items.length : items;
    return items.map((item) => extract(item, rest)).filter((item) => item !== undefined);
  }

  const key = segment.replace(/\\(.)/g, '$1');
  if (Array.isArray(value)) return /^\d+$/.test(key) ? extract(value[Number(key)], rest) : undefined;
  return isObject(value) && Object.hasOwn(value, key) ? extract(value[key], rest) : undefined;
}

/**
 * Reads part of a result with a GJSON-style path:
 *   - `totals.rawCents`, `deals.0.title`: keys and array indices
 *   - `deals.#.title`, `deals.*.title`: the field from every item, skipping items without it
 *   - `deals.#`: the number of items. `deals.*`: the items, or the values of an object
 *   - `deals.#.title|0`: a pipe applies the next path to the whole result so far
 *   - `a\.b`: a key that contains a dot. `\|`, `\#` and `\*` work the same way
 *
 * Returns null when nothing matches, and throws when the path itself is malformed.
 */
export function applyTransformPath(data: unknown, expr: string): unknown {
  let current: Json | undefined = toJson(data);
  if (!expr.trim()) return current;
  for (const stage of splitUnescaped(expr, '|')) {
    const segments = splitUnescaped(stage.trim(), '.');
    if (segments.includes('')) throw new Error(`Invalid transform path '${expr}': empty segment`);
    current = extract(current, segments);
  }
  return current ?? null;
}

// ---------------------------------------------------------------------------
// YAML
// ---------------------------------------------------------------------------

const YAML_PLAIN_RE = /^[\p{L}_][\p{L}\p{N}_ .,;:/@()+%'"!?&*=$-]*$/u;
/** Includes the YAML 1.1 booleans, which many parsers still honor. */
const YAML_RESERVED_RE = /^(?:true|false|yes|no|on|off|y|n|null)$/i;

/** A JSON string is a valid double-quoted YAML scalar once these extra characters are escaped. */
const yamlQuote = (text: string) =>
  JSON.stringify(text).replace(
    /[\u007f-\u009f\u2028\u2029\ufeff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

function yamlString(text: string): string {
  const plain = YAML_PLAIN_RE.test(text) && !YAML_RESERVED_RE.test(text) && !/:(?: |$)| $/.test(text);
  return plain ? text : yamlQuote(text);
}

function yamlScalar(value: Json): string {
  if (typeof value === 'string') return yamlString(value);
  if (Array.isArray(value)) return '[]';
  if (isObject(value)) return '{}';
  // YAML 1.1 reads `1e+21` as text unless the mantissa has a decimal point.
  return String(value).replace(/^(-?\d+)e/, '$1.0e');
}

const isNested = (value: Json) => typeof value === 'object' && value !== null && Object.keys(value).length > 0;

function yamlLines(value: Json): string[] {
  if (!isNested(value)) return [yamlScalar(value)];
  if (Array.isArray(value)) {
    return value.flatMap((item) => yamlLines(item).map((text, i) => (i === 0 ? `- ${text}` : `  ${text}`)));
  }
  return Object.entries(value as { [key: string]: Json }).flatMap(([key, item]) =>
    isNested(item)
      ? [`${yamlString(key)}:`, ...yamlLines(item).map((text) => `  ${text}`)]
      : [`${yamlString(key)}: ${yamlScalar(item)}`],
  );
}

// ---------------------------------------------------------------------------
// Pretty
// ---------------------------------------------------------------------------

const MAX_CELL = 48;

/** CRM text is untrusted, so control characters are dropped before they can reach the terminal. */
const printable = (text: string) =>
  text.replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');

function prettyScalar(value: Json | undefined): string {
  if (value === null || value === undefined || value === '') return '-';
  return printable(typeof value === 'object' ? JSON.stringify(value) : String(value));
}

function tableLines(rows: Array<{ [key: string]: Json }>): string[] {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const cell = (value: Json | undefined) => {
    const chars = [...prettyScalar(value)];
    return chars.length > MAX_CELL ? `${chars.slice(0, MAX_CELL - 3).join('')}...` : chars.join('');
  };
  const grid = [columns.map(printable), ...rows.map((row) => columns.map((column) => cell(row[column])))];
  const widths = columns.map((_, i) => Math.max(...grid.map((cells) => [...cells[i]!].length)));
  return grid.map((cells) =>
    cells
      .map((text, i) => text + ' '.repeat(widths[i]! - [...text].length))
      .join('  ')
      .trimEnd(),
  );
}

function prettyLines(value: Json): string[] {
  if (!isNested(value)) return [typeof value === 'object' && value !== null ? '(none)' : prettyScalar(value)];
  if (Array.isArray(value)) {
    const rows = value.filter((item) => isObject(item) && isNested(item)) as Array<{ [key: string]: Json }>;
    return rows.length === value.length ? tableLines(rows) : value.map((item) => `- ${prettyScalar(item)}`);
  }
  return Object.entries(value as { [key: string]: Json }).flatMap(([key, item]) => {
    if (!isNested(item)) return [`${printable(key)}: ${prettyLines(item)[0]!}`];
    const count = Array.isArray(item) ? ` (${item.length})` : '';
    return [`${printable(key)}${count}:`, ...prettyLines(item).map((text) => `  ${text}`)];
  });
}

/**
 * Renders a result without a trailing newline. Keys keep the order they came in. `jsonl` writes one
 * line per array item, or a single line for anything else. `pretty` is for people and may shorten
 * long table cells, so scripts should use another format.
 */
export function formatCliOutput(data: unknown, format: CliOutputFormat, transformExpr?: string): string {
  const value = transformExpr ? (applyTransformPath(data, transformExpr) as Json) : toJson(data);
  switch (format) {
    case 'json':
      return JSON.stringify(value, null, 2);
    case 'jsonl':
      return (Array.isArray(value) ? value : [value]).map((item) => JSON.stringify(item)).join('\n');
    case 'yaml':
      return yamlLines(value).join('\n');
    case 'pretty':
      return prettyLines(value).join('\n');
    default:
      throw new Error(`Unknown output format '${String(format)}'. Use json, jsonl, yaml or pretty`);
  }
}
