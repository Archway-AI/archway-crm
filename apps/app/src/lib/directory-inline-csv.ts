import { minorUnitsToMajorString, parseCanonicalMoney } from '@archwayai/crm-contracts';

export type InlineEditableObject = 'deal' | 'company' | 'person';

/** Standard-object cells the directory edits in place through `parseInlineFieldValue`. */
export const INLINE_EDITABLE_FIELDS: Readonly<Record<InlineEditableObject, readonly string[]>> = {
  deal: ['amount_cents', 'close_date', 'stage_slug', 'owner_id'],
  company: ['domain_norm', 'industry', 'arr_cents', 'lifecycle_stage', 'owner_id'],
  person: ['title', 'owner_id'],
};

export function isInlineEditableField(slug: string, fieldKey: string): boolean {
  return Object.hasOwn(INLINE_EDITABLE_FIELDS, slug)
    ? INLINE_EDITABLE_FIELDS[slug as InlineEditableObject].includes(fieldKey)
    : false;
}

export interface DirectoryCsvColumn {
  /** A row field, or `custom:<slug>` for a value inside `values_json`. */
  key: string;
  label?: string;
  /** Marks a cents value whose key does not end in `_cents`, such as a custom money field. */
  money?: boolean;
}

export interface DirectoryCsvOptions {
  /** Prefixes a UTF-8 byte order mark so Excel detects the encoding. */
  bom?: boolean;
}

export type InlineParseResult =
  | { ok: true; patch: Record<string, unknown> }
  | { ok: false; error: string };

const CUSTOM_PREFIX = 'custom:';

const REQUIRED_TEXT_FIELDS: Record<string, string> = {
  stage_slug: 'Stage',
  lifecycle_stage: 'Lifecycle stage',
  owner_id: 'Owner',
  title: 'Title',
  name: 'Name',
  industry: 'Industry',
  domain_norm: 'Domain',
};

/** Stops Excel and Sheets from running a cell as a formula. */
export function neutralizeCsvFormula(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

function quoteCsvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function humanizeKey(key: string): string {
  const words = key.replace(/^custom:/, '').replace(/_(?:cents|slug|id|norm)$/, '').replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function readCsvValue(slug: string, row: Record<string, unknown>, key: string): unknown {
  const values = (row.values_json as Record<string, unknown> | null | undefined) ?? {};
  if (key.startsWith(CUSTOM_PREFIX)) return values[key.slice(CUSTOM_PREFIX.length)];
  if (key === 'name' && slug === 'person') {
    const full = `${String(row.first_name ?? '')} ${String(row.last_name ?? '')}`.trim();
    return full || row.primary_email_norm;
  }
  if (key === 'name') return row.name ?? row.display_name ?? row.title;
  return row[key] ?? values[key];
}

function isMinorUnitHeader(label: string): boolean {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .endsWith('_cents');
}

function formatExactIntegerMinorUnits(raw: bigint, minorUnit: boolean, currency?: string | null): string {
  if (minorUnit) return raw.toString();
  return minorUnitsToMajorString(raw, currency);
}

function formatCsvValue(value: unknown, column: DirectoryCsvColumn, currency?: string | null): string {
  if (value === null || value === undefined || value === '') return '';
  if (column.money || column.key.endsWith('_cents')) {
    const headerLabel = column.label ?? humanizeKey(column.key);
    const minorUnit = isMinorUnitHeader(headerLabel);
    if (typeof value === 'bigint') {
      return formatExactIntegerMinorUnits(value, minorUnit, currency);
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      // Preserve arbitrary-precision Postgres bigint integer strings verbatim without IEEE-754 Number precision loss.
      if (/^-?\d+$/.test(trimmed)) {
        return formatExactIntegerMinorUnits(BigInt(trimmed), minorUnit, currency);
      }
    }
    const cents = Number(value);
    // An unreadable amount is exported as stored, so the file never shows NaN or a made-up zero.
    if (Number.isFinite(cents)) {
      return minorUnit ? String(Math.trunc(cents)) : minorUnitsToMajorString(cents, currency);
    }
  }
  // Numbers cannot carry a formula, and quoting a negative one would turn it into text.
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object') return neutralizeCsvFormula(JSON.stringify(value));
  const text = String(value);
  return neutralizeCsvFormula(column.key === 'close_date' ? text.replace(/T.*$/, '') : text);
}

/** Serializes rows as RFC 4180 CSV in the order given. */
export function buildFilteredDirectoryCsv(
  slug: string,
  rows: ReadonlyArray<Record<string, unknown>>,
  columns: readonly DirectoryCsvColumn[],
  options: DirectoryCsvOptions = {},
): string {
  const lines = [
    columns.map((column) => quoteCsvCell(neutralizeCsvFormula(column.label ?? humanizeKey(column.key)))),
    ...rows.map((row) => {
      const rowCurrency =
        typeof row.currency === 'string' && row.currency.trim() ? row.currency.trim() : undefined;
      return columns.map((column) =>
        quoteCsvCell(formatCsvValue(readCsvValue(slug, row, column.key), column, rowCurrency)),
      );
    }),
  ];
  return `${options.bom ? '\uFEFF' : ''}${lines.map((cells) => cells.join(',')).join('\r\n')}`;
}

export type MoneyParseResult = { ok: true; cents: number } | { ok: false; error: string };

export function parseMoneyToCents(rawInput: string, currency?: string): MoneyParseResult {
  const raw = rawInput.trim();
  if (!raw) return { ok: false, error: 'Enter an amount.' };
  if (/^\p{Sc}?\s*-|^-\s*\p{Sc}|^\(.*\)$/u.test(raw)) return { ok: false, error: 'Amount cannot be negative.' };
  const parsed = parseCanonicalMoney({
    rawAmount: raw,
    rawCurrency: currency,
    numberFormat: 'us',
  });
  if (!parsed.ok || parsed.minorUnits === undefined) {
    return {
      ok: false,
      error: parsed.error ?? `"${raw}" is not a valid amount. Use a format like 48000 or $48,000.50.`,
    };
  }
  return { ok: true, cents: parsed.minorUnits };
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  // Date rolls 2027-02-30 over to March, so compare it with what was typed.
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Turns what the user typed into a record PATCH body, or explains why it cannot be saved. */
export function parseInlineFieldValue(fieldKey: string, rawInput: string, currency?: string): InlineParseResult {
  const value = rawInput.trim();
  if (fieldKey === 'amount_cents' || fieldKey === 'arr_cents') {
    const money = parseMoneyToCents(value, currency);
    return money.ok ? { ok: true, patch: { [fieldKey]: money.cents } } : money;
  }
  if (fieldKey === 'close_date') {
    return isCalendarDate(value)
      ? { ok: true, patch: { close_date: value } }
      : { ok: false, error: 'Close date must be a real date in YYYY-MM-DD format.' };
  }
  if (Object.hasOwn(REQUIRED_TEXT_FIELDS, fieldKey)) {
    return value
      ? { ok: true, patch: { [fieldKey]: value } }
      : { ok: false, error: `${REQUIRED_TEXT_FIELDS[fieldKey]} cannot be empty.` };
  }
  return { ok: false, error: `"${fieldKey}" cannot be edited inline.` };
}

export type CadenceSkipReason = 'missing_email' | 'consent_withdrawn' | 'consent_unverified';

const OPTED_OUT_STATES = new Set(['withdrawn', 'revoked', 'unsubscribed', 'do_not_contact']);

/** The enroll endpoint checks neither email nor consent, so bulk enrollment must check both first. */
export function cadenceSkipReason(person: Record<string, unknown>): CadenceSkipReason | null {
  const consent = String(person.consent_state ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (OPTED_OUT_STATES.has(consent)) return 'consent_withdrawn';
  if (!String(person.primary_email_norm ?? '').trim()) return 'missing_email';
  return consent ? null : 'consent_unverified';
}

type ReviewEntry = {id: string; title: string};

export function outcomeReview(loaded: ReviewEntry[], selected: string[]) {
  const entries = loaded.filter(entry => selected.includes(entry.id));
  return {entries, title: `Update ${entries.length} ${entries.length === 1 ? 'deal' : 'deals'}`};
}

export function enrollmentReview(entries: ReviewEntry[], assigned: string[], omissions: {person_id:string; reason:string}[]) {
  const reasons = new Map(omissions.map(row => [row.person_id, row.reason.toLowerCase().replaceAll('_', ' ')]));
  const ids = entries.filter(row => assigned.includes(row.id) && !reasons.has(row.id)).map(row => row.id);
  const skipped = entries.filter(row => !ids.includes(row.id))
    .map(row => {
      const reason = reasons.get(row.id) || 'eligibility not verified';
      return reason === 'already enrolled' ? row.title + ' is already enrolled.' : row.title + ' · ' + reason;
    });
  return {ids, skipped, confirm: `Enroll ${ids.length} ${ids.length === 1 ? 'person' : 'people'}`};
}
