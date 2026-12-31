import { gtmOriginBucketSchema } from '@archwayai/crm-contracts';
import { parseMoneyToCents } from './directory-inline-csv';
import { formatHumanLabel } from './format';

const RECOGNIZED_ORIGIN_BUCKETS: ReadonlySet<string> = new Set(gtmOriginBucketSchema.options);

/**
 * Attribution keys preserved monotonically by `packages/db/src/repository.ts`
 * (`preserveImmutableOriginInCustomFields`). Never echo them back on edits.
 */
export const IMMUTABLE_ATTRIBUTION_KEYS: ReadonlySet<string> = new Set([
  'origin_bucket',
  'origin_captured_at',
  'first_seen_at',
  'capture_history',
  'capture_event_count',
  'distinct_bucket_count',
  'last_seen_at',
  'latest_capture_bucket',
]);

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

function hasPreservedAttributionState(cf: Record<string, unknown>): boolean {
  const originRaw = typeof cf.origin_bucket === 'string' ? cf.origin_bucket.trim().toLowerCase() : '';
  if (originRaw.length > 0 && RECOGNIZED_ORIGIN_BUCKETS.has(originRaw)) return true;
  if (Array.isArray(cf.capture_history) && cf.capture_history.length > 0) return true;
  if (typeof cf.capture_event_count === 'number' && Number.isFinite(cf.capture_event_count) && cf.capture_event_count > 0) {
    return true;
  }
  if (
    typeof cf.distinct_bucket_count === 'number' &&
    Number.isFinite(cf.distinct_bucket_count) &&
    cf.distinct_bucket_count > 0
  ) {
    return true;
  }
  return false;
}

export interface ExtraCustomFieldEdit {
  key: string;
  initial: string;
  current: string;
}

/**
 * Diffs user-editable custom fields against their initial record values.
 *
 * - Returns `{ ok: true, customFields: undefined }` when no editable field changed
 *   so callers omit `custom_fields` completely (preventing 403 RBAC rejections on
 *   readonly/hidden keys and avoiding unnecessary custom_fields rewrites).
 * - When an editable field DID change, preserves sibling non-attribution keys
 *   (because `packages/db/src/repository.ts` replaces `custom_fields` rather than
 *   doing JSONB `||` merge) while omitting backend-preserved immutable attribution
 *   keys (`origin_bucket`, `capture_history`, etc.) so they are never echoed back.
 */
export function buildStandardCustomFieldsPatch(input: {
  existingCustomFields: Record<string, unknown>;
  editableFields: readonly ObjectFieldMeta[];
  initialValues: Record<string, string>;
  currentValues: Record<string, string>;
  extraFields?: readonly ExtraCustomFieldEdit[];
}): { ok: true; customFields?: Record<string, unknown> } | { ok: false; error: string } {
  const candidateFields = input.editableFields.filter(
    (field) => (input.currentValues[field.slug] ?? '').trim() !== (input.initialValues[field.slug] ?? '').trim(),
  );

  const changedValues: Record<string, unknown> = {};
  if (candidateFields.length > 0) {
    const parsedNext = parseCustomFieldValues(candidateFields, input.currentValues, { includeEmptyAsNull: true });
    if (!parsedNext.ok) return parsedNext;
    const parsedInitial = parseCustomFieldValues(candidateFields, input.initialValues, { includeEmptyAsNull: true });
    for (const field of candidateFields) {
      const nextVal = parsedNext.values[field.slug];
      const initVal = parsedInitial.ok ? parsedInitial.values[field.slug] : Symbol('unparsed');
      if (!Object.is(nextVal, initVal)) {
        changedValues[field.slug] = nextVal;
      }
    }
  }

  for (const extra of input.extraFields ?? []) {
    const nextTrimmed = extra.current.trim();
    const initTrimmed = extra.initial.trim();
    if (nextTrimmed !== initTrimmed) {
      changedValues[extra.key] = nextTrimmed || null;
    }
  }

  if (Object.keys(changedValues).length === 0) {
    return { ok: true };
  }

  const stripAttribution = hasPreservedAttributionState(input.existingCustomFields);
  const merged: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input.existingCustomFields)) {
    if (v === undefined) continue;
    if (stripAttribution && IMMUTABLE_ATTRIBUTION_KEYS.has(k)) continue;
    merged[k] = v;
  }
  for (const [k, v] of Object.entries(changedValues)) {
    if (v === null) delete merged[k];
    else merged[k] = v;
  }
  return { ok: true, customFields: merged };
}

/**
 * Diffs custom-object `values_json` fields against initial values.
 * Because `packages/db/src/repository.ts` merges `values_json` (`{ ...curVals, ...patchVals }`),
 * only changed keys are emitted (omitting `values_json` entirely when unchanged).
 */
export function buildCustomObjectValuesPatch(input: {
  editableFields: readonly ObjectFieldMeta[];
  initialValues: Record<string, string>;
  currentValues: Record<string, string>;
}): { ok: true; values?: Record<string, unknown> } | { ok: false; error: string } {
  for (const field of input.editableFields) {
    if (field.is_required && !(input.currentValues[field.slug] ?? '').trim()) {
      return { ok: false, error: `${field.label} is required.` };
    }
  }
  const candidateFields = input.editableFields.filter(
    (field) => (input.currentValues[field.slug] ?? '').trim() !== (input.initialValues[field.slug] ?? '').trim(),
  );
  if (candidateFields.length === 0) {
    return { ok: true };
  }
  const parsedNext = parseCustomFieldValues(candidateFields, input.currentValues, { includeEmptyAsNull: true });
  if (!parsedNext.ok) return parsedNext;
  const parsedInitial = parseCustomFieldValues(candidateFields, input.initialValues, { includeEmptyAsNull: true });
  const changed: Record<string, unknown> = {};
  for (const field of candidateFields) {
    const nextVal = parsedNext.values[field.slug];
    const initVal = parsedInitial.ok ? parsedInitial.values[field.slug] : Symbol('unparsed');
    if (!Object.is(nextVal, initVal)) {
      changed[field.slug] = nextVal;
    }
  }
  if (Object.keys(changed).length === 0) {
    return { ok: true };
  }
  return { ok: true, values: changed };
}
