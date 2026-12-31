import { parseMoneyToCents } from './directory-inline-csv';
import { formatHumanLabel } from './format';

export type FieldOptionInput = { value: string; label?: string } | string;

export interface ObjectFieldMeta {
  slug: string;
  label: string;
  field_type: string;
  is_required?: boolean;
  options?: FieldOptionInput[];
  config_json?: { options?: FieldOptionInput[] } | null;
}

const STANDARD_BUILTIN_FIELDS: Record<string, ReadonlySet<string>> = {
  company: new Set([
    'name',
    'domain_norm',
    'domain',
    'industry',
    'lifecycle_stage',
    'arr_cents',
    'currency',
    'owner_id',
    'team_id',
    'visibility_scope',
    'parent_company_id',
  ]),
  person: new Set([
    'first_name',
    'last_name',
    'primary_email_norm',
    'email',
    'title',
    'company_id',
    'owner_id',
    'team_id',
    'visibility_scope',
    'consent_state',
    'phone',
    'phone_norm',
    'linkedin_url',
  ]),
  deal: new Set([
    'title',
    'pipeline_slug',
    'stage_slug',
    'status',
    'amount_cents',
    'currency',
    'probability_bps',
    'close_date',
    'company_id',
    'primary_person_id',
    'owner_id',
    'team_id',
    'visibility_scope',
    'loss_reason_code',
  ]),
};

const COMPUTED_FIELD_TYPES = new Set(['formula', 'ai_magic']);

export function extractFieldSelectOptions(
  field: Pick<ObjectFieldMeta, 'options' | 'config_json'>,
): Array<{ value: string; label: string }> {
  const raw = Array.isArray(field.options)
    ? field.options
    : Array.isArray(field.config_json?.options)
      ? field.config_json.options
      : [];
  const out: Array<{ value: string; label: string }> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const value = typeof item === 'string' ? item.trim() : String(item?.value ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const label =
      typeof item === 'string'
        ? value.includes('_') || value === value.toLowerCase()
          ? formatHumanLabel(value)
          : value
        : (item.label?.trim() ||
            (value.includes('_') || value === value.toLowerCase() ? formatHumanLabel(value) : value));
    out.push({ value, label });
  }
  return out;
}

export function getEditableCustomFields(
  objectSlug: string,
  fields?: readonly ObjectFieldMeta[] | null,
): ObjectFieldMeta[] {
  if (!Array.isArray(fields) || fields.length === 0) return [];
  const builtIn = STANDARD_BUILTIN_FIELDS[objectSlug];
  return fields.filter((field) => {
    if (!field?.slug) return false;
    if (COMPUTED_FIELD_TYPES.has(field.field_type)) return false;
    if (builtIn?.has(field.slug)) return false;
    return true;
  });
}

function centsToString(raw: unknown): string {
  if (raw === null || raw === undefined || raw === '') return '';
  const num = Number(raw);
  if (!Number.isFinite(num)) return '';
  return String(Math.round(num) / 100);
}

function dateToString(raw: unknown): string {
  if (!raw) return '';
  const text = String(raw);
  return text.length >= 10 ? text.slice(0, 10) : text;
}

export function initCustomFieldStrings(
  fields: readonly ObjectFieldMeta[],
  source: Record<string, unknown> | null | undefined,
): Record<string, string> {
  const raw = source && typeof source === 'object' ? source : {};
  const result: Record<string, string> = {};
  for (const field of fields) {
    const val = raw[field.slug];
    if (val === null || val === undefined) {
      result[field.slug] = '';
    } else if (field.field_type === 'money') {
      result[field.slug] = centsToString(val);
    } else if (field.field_type === 'date') {
      result[field.slug] = dateToString(val);
    } else {
      result[field.slug] = String(val);
    }
  }
  return result;
}

export function parseCustomFieldValues(
  fields: readonly ObjectFieldMeta[],
  rawMap: Record<string, string>,
  opts: { includeEmptyAsNull?: boolean } = {},
): { ok: true; values: Record<string, unknown> } | { ok: false; error: string } {
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    const rawVal = (rawMap[field.slug] ?? '').trim();
    if (!rawVal) {
      if (field.is_required) {
        return { ok: false, error: `${field.label} is required.` };
      }
      if (opts.includeEmptyAsNull) {
        values[field.slug] = null;
      }
      continue;
    }
    if (field.field_type === 'money') {
      const money = parseMoneyToCents(rawVal);
      if (!money.ok) return { ok: false, error: `${field.label}: ${money.error}` };
      values[field.slug] = money.cents;
    } else if (field.field_type === 'number') {
      const num = Number(rawVal);
      if (!Number.isFinite(num)) return { ok: false, error: `${field.label} must be a valid number.` };
      values[field.slug] = num;
    } else if (field.field_type === 'boolean') {
      values[field.slug] = rawVal === 'true';
    } else {
      values[field.slug] = rawVal;
    }
  }
  return { ok: true, values };
}

export function parseSelectOptionsCsv(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}
