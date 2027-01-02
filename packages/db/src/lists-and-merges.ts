import type { Pool, PoolClient } from 'pg';
import {
  isValidIsoCurrency,
  listAttributesSchemaSchema,
  normalizeDomain,
  normalizeEmail,
  updateListSchemaRequestSchema,
  type ListAttributeDefinition,
  type ListAttributesSchema,
  type MergeSnapshotStatus,
} from '@archwayai/crm-contracts';
import { withOrgRead, withOrgReadQuery, withOrgTx } from './pool.js';
import {
  CrmDomainError,
  preserveImmutableOriginInCustomFields,
  syncCustomFieldIndexes,
  type ActorContext,
} from './repository.js';
import { loadObjectMeta } from './schema-meta.js';
import { syncCompaniesArrFromSubscriptionsTx } from './subscriptions.js';
import {
  extractPersonEmailIdentities,
  findSuppressedEmailsTx,
  suppressAllPersonEmailsTx,
  syncContactEmailIdentitiesTx,
} from './suppressions.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z][a-z0-9_]{1,62}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STRICT_NUMERIC_RE = /^-?\d+(?:\.\d+)?$/;

export interface HydratedList {
  id: string;
  org_id: string;
  slug: string;
  name: string;
  description: string | null;
  target_object_slug: string;
  attributes_schema: ListAttributesSchema;
  attributes_schema_json: ListAttributesSchema;
  entry_count: number;
  created_at: string;
  updated_at: string;
}

export interface HydratedListEntry extends Record<string, unknown> {
  entry_id: string;
  record_id: string;
  entry_values_json: Record<string, unknown>;
  added_by: string | null;
  added_at: string;
  updated_at: string;
  score: number | null;
  tier: string | null;
  touch_count: number;
  last_inbound_at: string | null;
  last_outbound_at: string | null;
  response_rate_bps: number | null;
  relationship_score: number | null;
  relationship_tier: string | null;
}

export interface ListEntriesQueryOptions {
  sort_by?: string;
  sort_dir?: 'asc' | 'desc';
  filter_attr?: string;
  filter_value?: string;
}

export interface UpdateListSchemaInput {
  name?: string;
  description?: string | null;
  attributes_schema: ListAttributeDefinition[];
}

export interface MergeRecordsReversibleInput {
  objectSlug: string;
  winnerId: string;
  loserId: string;
  reason?: string;
  winningFields?: Record<string, unknown>;
}

export interface MergeRecordsReversibleResult {
  merge_id: string;
  winnerId: string;
  loserId: string;
  redirectRecorded: boolean;
  appliedFields: string[];
  undoable: true;
  merged_at: string;
  repointed: {
    activities: number;
    tasks: number;
    links_repointed: number;
    links_archived_duplicates: number;
    list_entries_repointed: number;
    list_entries_archived_duplicates: number;
    people: number;
    deals: number;
    subscriptions: number;
    email_identities: number;
    cadence_runs_repointed?: number;
    cadence_runs_paused_duplicates?: number;
  };
}

export interface UndoRecordMergeOptions {
  force?: boolean;
  reason?: string;
  warrantActionId?: string | null;
  warrantInputDigest?: string | null;
  assertWinnerInScope?: (winnerNow: Record<string, unknown>) => void;
}

export interface UndoRecordMergeResult {
  snapshot_id: string;
  merge_id: string;
  status: 'undone';
  object_slug: string;
  winner_id: string;
  loser_id: string;
  restored_winner: boolean;
  restored_loser: boolean;
  restored_links_count: number;
  restored_counts: {
    activities: number;
    tasks: number;
    links: number;
    list_entries: number;
    people: number;
    deals: number;
    subscriptions: number;
    email_identities: number;
    cadence_runs?: number;
  };
  compliance_preserved: boolean;
  already_undone: boolean;
  conflicts: string[];
}

export interface MergeSnapshotRecord {
  id: string;
  org_id: string;
  object_slug: string;
  winner_id: string;
  loser_id: string;
  winner_label: string;
  loser_label: string;
  status: MergeSnapshotStatus;
  reason: string | null;
  winner_before_json: Record<string, unknown>;
  loser_before_json: Record<string, unknown>;
  winner_updated_at_after: string;
  applied_fields_json: string[];
  repointed_json: Record<string, unknown>;
  merged_by: string;
  merged_at: string;
  undone_by: string | null;
  undone_at: string | null;
}

export interface ListMergeSnapshotsOptions {
  objectSlug?: string;
  recordId?: string;
  status?: MergeSnapshotStatus;
  limit?: number;
}

interface ArchivedRecordLink {
  id: string;
  relation_slug: string;
  source_object_slug: string;
  source_record_id: string;
  target_object_slug: string;
  target_record_id: string;
  role: string | null;
  metadata_json: Record<string, unknown>;
  created_at: string;
}

interface ArchivedListEntry {
  id: string;
  list_id: string;
  record_id: string;
  entry_values_json: Record<string, unknown>;
  added_by: string | null;
  created_at: string;
  updated_at: string;
}

interface MovedEmailIdentity {
  email_norm: string;
  was_primary: boolean;
  source: string;
}

interface ArchivedEmailIdentity {
  email_norm: string;
  is_primary: boolean;
  source: string;
  created_at: string;
}

interface ArchivedFieldUnique {
  object_id: string;
  field_id: string;
  norm_value: string;
  record_id: string;
}

interface RepointedCadenceRun {
  id: string;
  person_id: string;
  cadence_slug: string;
  previous_status: string;
}

interface PausedDuplicateCadenceRun {
  id: string;
  person_id: string;
  cadence_slug: string;
  previous_status: string;
  previous_stopped_reason: string | null;
}

interface RepointedManifest {
  activity_ids: string[];
  task_ids: string[];
  record_links_source_ids: string[];
  record_links_target_ids: string[];
  deleted_duplicate_links: ArchivedRecordLink[];
  list_entry_ids: string[];
  deleted_duplicate_list_entries: ArchivedListEntry[];
  people_company_ids: string[];
  deal_company_ids: string[];
  subscription_company_ids: string[];
  deal_primary_person_ids: string[];
  subscription_primary_person_ids: string[];
  moved_email_identities: MovedEmailIdentity[];
  deleted_duplicate_email_identities: ArchivedEmailIdentity[];
  added_winner_email_identities: string[];
  deleted_field_unique_rows: ArchivedFieldUnique[];
  repointed_cadence_runs?: RepointedCadenceRun[];
  paused_duplicate_cadence_runs?: PausedDuplicateCadenceRun[];
  repointed_cadence_proposal_ids?: string[];
  _undo_warrant_action_id?: string | null;
  _undo_warrant_input_digest?: string | null;
  _undo_reason?: string | null;
  _undo_result?: UndoRecordMergeResult;
}

function toIsoString(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'string') return val;
  return new Date().toISOString();
}

function toNullableIsoString(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'string') return val;
  return null;
}

function toNullableDateOnly(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  if (typeof val === 'string') return val.slice(0, 10);
  return null;
}

function serializeSnapshotRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(row)) {
    if (key === 'modified_after_merge') continue;
    if (val instanceof Date) {
      out[key] = key === 'close_date' ? val.toISOString().slice(0, 10) : val.toISOString();
    } else if (
      (key === 'arr_cents' || key === 'amount_cents' || key === 'probability_bps' || key === 'relationship_score') &&
      typeof val === 'string' &&
      /^-?\d+$/.test(val)
    ) {
      out[key] = Number(val);
    } else {
      out[key] = val;
    }
  }
  return out;
}

function hydrateNumericEntryRow(row: Record<string, unknown>): Record<string, unknown> {
  const out = { ...row };
  for (const k of ['arr_cents', 'amount_cents', 'probability_bps', 'relationship_score', 'score', 'touch_count', 'response_rate_bps']) {
    if (typeof out[k] === 'string' && /^-?\d+$/.test(out[k] as string)) {
      out[k] = Number(out[k]);
    }
  }
  return out;
}

function parseAttributesSchema(raw: unknown): ListAttributesSchema {
  if (!Array.isArray(raw)) return [];
  const parsed = listAttributesSchemaSchema.safeParse(raw);
  return parsed.success ? parsed.data : [];
}

function hydrateListRow(row: Record<string, unknown>): HydratedList {
  const schema = parseAttributesSchema(row.attributes_schema_json);
  return {
    id: String(row.id),
    org_id: String(row.org_id),
    slug: String(row.slug),
    name: String(row.name),
    description: row.description == null ? null : String(row.description),
    target_object_slug: String(row.target_object_slug),
    attributes_schema: schema,
    attributes_schema_json: schema,
    entry_count: Number(row.entry_count ?? 0),
    created_at: toIsoString(row.created_at),
    updated_at: toIsoString(row.updated_at ?? row.created_at),
  };
}

function isValidCalendarDate(dateStr: string): boolean {
  if (!ISO_DATE_RE.test(dateStr)) return false;
  const [yStr, mStr, dStr] = dateStr.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function validateAndCoerceListEntryValues(
  schema: readonly ListAttributeDefinition[],
  patchValues: Record<string, unknown>,
  mode: 'merge' | 'replace' = 'merge',
): { coerced: Record<string, unknown>; clearedKeys: string[] } {
  const bySlug = new Map<string, ListAttributeDefinition>();
  for (const def of schema) {
    bySlug.set(def.slug, def);
  }

  const coerced: Record<string, unknown> = {};
  const clearedKeys: string[] = [];

  for (const [key, rawVal] of Object.entries(patchValues)) {
    const def = bySlug.get(key);
    if (!def) {
      throw new CrmDomainError(
        422,
        'VALIDATION_ERROR',
        `Unknown list attribute '${key}'; define it on the list schema first`,
        { field: key },
      );
    }

    const isClearing =
      rawVal === null ||
      rawVal === undefined ||
      (typeof rawVal === 'string' && rawVal.trim() === '');

    if (isClearing) {
      if (def.required) {
        throw new CrmDomainError(
          422,
          'VALIDATION_ERROR',
          `List attribute '${key}' is required and cannot be empty`,
          { field: key },
        );
      }
      clearedKeys.push(key);
      continue;
    }

    switch (def.type) {
      case 'text': {
        if (typeof rawVal !== 'string') {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a text string`, { field: key });
        }
        const trimmed = rawVal.trim();
        if (trimmed.length > 4000) {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' exceeds 4000 characters`, { field: key });
        }
        coerced[key] = trimmed;
        break;
      }
      case 'number': {
        let num: number;
        if (typeof rawVal === 'number') {
          num = rawVal;
        } else if (typeof rawVal === 'string' && STRICT_NUMERIC_RE.test(rawVal.trim())) {
          num = Number(rawVal.trim());
        } else {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a finite number`, { field: key });
        }
        if (!Number.isFinite(num)) {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a finite number`, { field: key });
        }
        coerced[key] = num;
        break;
      }
      case 'currency':
      case 'money': {
        if (typeof rawVal === 'number') {
          if (!Number.isFinite(rawVal)) {
            throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a finite currency amount`, { field: key });
          }
          coerced[key] = rawVal;
        } else if (typeof rawVal === 'string' && STRICT_NUMERIC_RE.test(rawVal.trim())) {
          const num = Number(rawVal.trim());
          if (!Number.isFinite(num)) {
            throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a finite currency amount`, { field: key });
          }
          coerced[key] = num;
        } else if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
          const obj = rawVal as Record<string, unknown>;
          const amountCents = Number(obj.amount_cents);
          const currency = typeof obj.currency === 'string' ? obj.currency.trim().toUpperCase() : (def.currency ?? 'USD');
          if (!Number.isInteger(amountCents)) {
            throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' object requires integer amount_cents`, { field: key });
          }
          if (!isValidIsoCurrency(currency)) {
            throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' has invalid ISO-4217 currency '${currency}'`, { field: key });
          }
          coerced[key] = { amount_cents: amountCents, currency };
        } else {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a numeric amount or { amount_cents, currency }`, { field: key });
        }
        break;
      }
      case 'checkbox':
      case 'boolean': {
        if (typeof rawVal === 'boolean') {
          coerced[key] = rawVal;
        } else if (typeof rawVal === 'string' && (rawVal.trim().toLowerCase() === 'true' || rawVal.trim().toLowerCase() === 'false')) {
          coerced[key] = rawVal.trim().toLowerCase() === 'true';
        } else {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a boolean`, { field: key });
        }
        break;
      }
      case 'date': {
        if (typeof rawVal !== 'string' || !isValidCalendarDate(rawVal.trim())) {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a valid YYYY-MM-DD date`, { field: key });
        }
        coerced[key] = rawVal.trim();
        break;
      }
      case 'timestamptz': {
        if (typeof rawVal !== 'string') {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects an ISO-8601 timestamp`, { field: key });
        }
        const trimmed = rawVal.trim();
        const ts = Date.parse(trimmed);
        if (!trimmed.includes('T') || Number.isNaN(ts)) {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects an ISO-8601 timestamp`, { field: key });
        }
        coerced[key] = new Date(ts).toISOString();
        break;
      }
      case 'select': {
        if (typeof rawVal !== 'string') {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a select option string`, { field: key });
        }
        const allowed = new Set(def.options ?? []);
        if (!allowed.has(rawVal)) {
          throw new CrmDomainError(
            422,
            'VALIDATION_ERROR',
            `Invalid option '${rawVal}' for select attribute '${key}'`,
            { field: key, allowed_options: def.options ?? [] },
          );
        }
        coerced[key] = rawVal;
        break;
      }
      case 'multi_select': {
        if (!Array.isArray(rawVal)) {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects an array of option strings`, { field: key });
        }
        const allowed = new Set(def.options ?? []);
        const deduped: string[] = [];
        const seen = new Set<string>();
        for (const item of rawVal) {
          if (typeof item !== 'string' || !allowed.has(item)) {
            throw new CrmDomainError(
              422,
              'VALIDATION_ERROR',
              `Invalid option '${String(item)}' for multi_select attribute '${key}'`,
              { field: key, allowed_options: def.options ?? [] },
            );
          }
          if (!seen.has(item)) {
            seen.add(item);
            deduped.push(item);
          }
        }
        if (def.required && deduped.length === 0) {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' requires at least one selected option`, { field: key });
        }
        coerced[key] = deduped;
        break;
      }
      case 'url': {
        if (typeof rawVal !== 'string') {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a valid http(s) URL`, { field: key });
        }
        const trimmed = rawVal.trim();
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(trimmed);
        } catch {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a valid http(s) URL`, { field: key });
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' must use http:// or https://`, { field: key });
        }
        coerced[key] = parsedUrl.toString();
        break;
      }
      case 'email': {
        if (typeof rawVal !== 'string') {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a valid email address`, { field: key });
        }
        const norm = normalizeEmail(rawVal);
        if (!norm || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(norm)) {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a valid email address`, { field: key });
        }
        coerced[key] = norm;
        break;
      }
      case 'person_ref': {
        if (typeof rawVal !== 'string' || !UUID_RE.test(rawVal.trim())) {
          throw new CrmDomainError(422, 'VALIDATION_ERROR', `Attribute '${key}' expects a valid person UUID`, { field: key });
        }
        coerced[key] = rawVal.trim().toLowerCase();
        break;
      }
    }
  }

  if (mode === 'replace') {
    for (const def of schema) {
      if (def.required && !(def.slug in coerced)) {
        throw new CrmDomainError(
          422,
          'VALIDATION_ERROR',
          `Required list attribute '${def.slug}' is missing`,
          { field: def.slug },
        );
      }
    }
  }

  return { coerced, clearedKeys };
}

function hydrateListEntryRow(row: Record<string, unknown>, targetSlug: string): HydratedListEntry {
  const numRow = hydrateNumericEntryRow(row);
  const relScore =
    numRow.rel_score !== null && numRow.rel_score !== undefined
      ? Number(numRow.rel_score)
      : targetSlug === 'person' && numRow.relationship_score !== null && numRow.relationship_score !== undefined
        ? Number(numRow.relationship_score)
        : null;
  const relTier = numRow.rel_tier == null ? null : String(numRow.rel_tier);
  const touchCount = numRow.rel_touch_count == null ? 0 : Number(numRow.rel_touch_count);
  const lastInboundAt = toNullableIsoString(numRow.rel_last_inbound_at);
  const lastOutboundAt = toNullableIsoString(numRow.rel_last_outbound_at);
  const responseRateBps =
    numRow.rel_response_rate_bps == null ? null : Number(numRow.rel_response_rate_bps);

  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(numRow)) {
    if (k.startsWith('rel_')) continue;
    if (v instanceof Date) {
      cleaned[k] = k === 'close_date' ? v.toISOString().slice(0, 10) : v.toISOString();
    } else {
      cleaned[k] = v;
    }
  }

  return {
    ...cleaned,
    entry_id: String(numRow.entry_id),
    record_id: String(numRow.record_id),
    entry_values_json:
      numRow.entry_values_json && typeof numRow.entry_values_json === 'object' && !Array.isArray(numRow.entry_values_json)
        ? (numRow.entry_values_json as Record<string, unknown>)
        : {},
    added_by: numRow.added_by == null ? null : String(numRow.added_by),
    added_at: toIsoString(numRow.added_at),
    updated_at: toIsoString(numRow.updated_at ?? numRow.added_at),
    score: relScore,
    tier: relTier,
    touch_count: touchCount,
    last_inbound_at: lastInboundAt,
    last_outbound_at: lastOutboundAt,
    response_rate_bps: responseRateBps,
    relationship_score: relScore,
    relationship_tier: relTier,
  };
}

function buildStandardSortMap(targetSlug: string): Record<string, string> {
  const common: Record<string, string> = {
    added_at: 'e.created_at',
    updated_at: 'e.updated_at',
    relationship_score: 'COALESCE(rs.score, -1)',
    score: 'COALESCE(rs.score, -1)',
    touch_count: 'COALESCE(rs.touch_count, 0)',
  };
  if (targetSlug === 'person') {
    return {
      ...common,
      first_name: 'LOWER(COALESCE(p.first_name, \'\'))',
      last_name: 'LOWER(COALESCE(p.last_name, \'\'))',
      primary_email_norm: 'LOWER(COALESCE(p.primary_email_norm, \'\'))',
      title: 'LOWER(COALESCE(p.title, \'\'))',
      company_name: 'LOWER(COALESCE(c.name, \'\'))',
    };
  }
  if (targetSlug === 'company') {
    return {
      ...common,
      name: 'LOWER(COALESCE(c.name, \'\'))',
      domain_norm: 'LOWER(COALESCE(c.domain_norm, \'\'))',
      industry: 'LOWER(COALESCE(c.industry, \'\'))',
      arr_cents: 'COALESCE(c.arr_cents, -1)',
      lifecycle_stage: 'LOWER(COALESCE(c.lifecycle_stage, \'\'))',
    };
  }
  if (targetSlug === 'deal') {
    return {
      ...common,
      title: 'LOWER(COALESCE(d.title, \'\'))',
      amount_cents: 'COALESCE(d.amount_cents, -1)',
      stage_slug: 'LOWER(COALESCE(d.stage_slug, \'\'))',
      status: 'LOWER(COALESCE(d.status, \'\'))',
      close_date: 'd.close_date',
    };
  }
  return {
    ...common,
    display_name: 'LOWER(COALESCE(cr.display_name, \'\'))',
  };
}

async function queryHydratedListEntriesTx(
  client: PoolClient,
  list: HydratedList,
  opts: ListEntriesQueryOptions & { singleEntryId?: string } = {},
): Promise<HydratedListEntry[]> {
  const targetSlug = list.target_object_slug;
  const schemaBySlug = new Map<string, ListAttributeDefinition>(
    list.attributes_schema.map((attr) => [attr.slug, attr]),
  );

  const sortDirRaw = opts.sort_dir ?? 'desc';
  if (sortDirRaw !== 'asc' && sortDirRaw !== 'desc') {
    throw new CrmDomainError(422, 'VALIDATION_ERROR', `Invalid sort_dir '${String(sortDirRaw)}' (expected 'asc' or 'desc')`);
  }
  const dirSql = sortDirRaw === 'asc' ? 'ASC' : 'DESC';

  const params: unknown[] = [list.id];
  const whereClauses: string[] = ['e.list_id = $1'];

  if (opts.singleEntryId) {
    params.push(opts.singleEntryId);
    whereClauses.push(`e.id = $${params.length}`);
  }

  if (opts.filter_value !== undefined && opts.filter_value !== '' && !opts.filter_attr) {
    throw new CrmDomainError(422, 'VALIDATION_ERROR', 'filter_attr is required when filter_value is provided');
  }

  if (opts.filter_attr) {
    const filterDef = schemaBySlug.get(opts.filter_attr);
    if (!filterDef) {
      throw new CrmDomainError(
        422,
        'VALIDATION_ERROR',
        `Invalid filter_attr '${opts.filter_attr}'; must match a defined attribute slug on list '${list.slug}'`,
      );
    }
    if (opts.filter_value !== undefined) {
      params.push(filterDef.slug);
      const attrParam = `$${params.length}`;
      params.push(opts.filter_value);
      const valParam = `$${params.length}`;
      if (filterDef.type === 'multi_select') {
        whereClauses.push(
          `(jsonb_typeof(e.entry_values_json -> ${attrParam}) = 'array' AND (e.entry_values_json -> ${attrParam}) ? ${valParam})`,
        );
      } else {
        whereClauses.push(
          `LOWER(COALESCE(e.entry_values_json ->> ${attrParam}, '')) = LOWER(${valParam})`,
        );
      }
    }
  }

  let orderBySql = 'e.created_at DESC';
  if (opts.sort_by) {
    const standardSorts = buildStandardSortMap(targetSlug);
    const rawSortKey = opts.sort_by.trim();
    if (Object.prototype.hasOwnProperty.call(standardSorts, rawSortKey)) {
      orderBySql = `${standardSorts[rawSortKey]} ${dirSql} NULLS LAST, e.created_at DESC`;
    } else {
      const attrCandidate = rawSortKey.startsWith('attr:') ? rawSortKey.slice(5) : rawSortKey;
      const attrDef = schemaBySlug.get(attrCandidate);
      if (!attrDef) {
        throw new CrmDomainError(
          422,
          'VALIDATION_ERROR',
          `Invalid sort_by '${rawSortKey}'; must be an allowlisted field or defined list attribute slug`,
        );
      }
      params.push(attrDef.slug);
      const sortAttrParam = `$${params.length}`;
      if (attrDef.type === 'currency' || attrDef.type === 'money') {
        orderBySql = `(CASE WHEN jsonb_typeof(e.entry_values_json -> ${sortAttrParam}) = 'object' AND ((e.entry_values_json -> ${sortAttrParam}) ->> 'amount_cents') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (((e.entry_values_json -> ${sortAttrParam}) ->> 'amount_cents')::numeric / 100.0) WHEN (e.entry_values_json ->> ${sortAttrParam}) ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (e.entry_values_json ->> ${sortAttrParam})::numeric ELSE NULL END) ${dirSql} NULLS LAST, e.created_at DESC`;
      } else if (attrDef.type === 'number') {
        orderBySql = `(CASE WHEN (e.entry_values_json ->> ${sortAttrParam}) ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (e.entry_values_json ->> ${sortAttrParam})::numeric ELSE NULL END) ${dirSql} NULLS LAST, e.created_at DESC`;
      } else {
        orderBySql = `LOWER(e.entry_values_json ->> ${sortAttrParam}) ${dirSql} NULLS LAST, e.created_at DESC`;
      }
    }
  }

  const whereSql = whereClauses.join(' AND ');
  const relSelectSql = `rs.score AS rel_score, rs.tier AS rel_tier, rs.touch_count AS rel_touch_count, rs.last_inbound_at AS rel_last_inbound_at, rs.last_outbound_at AS rel_last_outbound_at, rs.response_rate_bps AS rel_response_rate_bps`;

  if (targetSlug === 'person') {
    const res = await client.query<Record<string, unknown>>(
      `SELECT e.id AS entry_id, e.record_id, e.entry_values_json, e.added_by, e.created_at AS added_at, e.updated_at,
              p.first_name, p.last_name, p.primary_email_norm, p.emails_json, p.phones_json, p.title,
              p.company_id, p.owner_id, p.team_id, p.visibility_scope, p.relationship_score,
              p.consent_state, p.custom_fields, c.name AS company_name,
              ${relSelectSql}
       FROM public.crm_list_entries e
       JOIN public.crm_people p ON p.org_id = e.org_id AND p.id = e.record_id AND p.archived_at IS NULL
       LEFT JOIN public.crm_companies c ON c.org_id = p.org_id AND c.id = p.company_id
       LEFT JOIN public.crm_relationship_scores rs
         ON rs.org_id = e.org_id AND rs.object_slug = 'person' AND rs.record_id = p.id
       WHERE ${whereSql}
       ORDER BY ${orderBySql}`,
      params,
    );
    return res.rows.map((r) => hydrateListEntryRow(r, targetSlug));
  }

  if (targetSlug === 'company') {
    const res = await client.query<Record<string, unknown>>(
      `SELECT e.id AS entry_id, e.record_id, e.entry_values_json, e.added_by, e.created_at AS added_at, e.updated_at,
              c.name, c.domain_norm, c.industry, c.arr_cents, c.currency, c.lifecycle_stage,
              c.owner_id, c.team_id, c.visibility_scope, c.custom_fields,
              ${relSelectSql}
       FROM public.crm_list_entries e
       JOIN public.crm_companies c ON c.org_id = e.org_id AND c.id = e.record_id AND c.archived_at IS NULL
       LEFT JOIN public.crm_relationship_scores rs
         ON rs.org_id = e.org_id AND rs.object_slug = 'company' AND rs.record_id = c.id
       WHERE ${whereSql}
       ORDER BY ${orderBySql}`,
      params,
    );
    return res.rows.map((r) => hydrateListEntryRow(r, targetSlug));
  }

  if (targetSlug === 'deal') {
    const res = await client.query<Record<string, unknown>>(
      `SELECT e.id AS entry_id, e.record_id, e.entry_values_json, e.added_by, e.created_at AS added_at, e.updated_at,
              d.title, d.pipeline_slug, d.stage_slug, d.status, d.amount_cents, d.currency, d.close_date,
              d.company_id, d.primary_person_id, d.owner_id, d.team_id, d.visibility_scope, d.custom_fields,
              c.name AS company_name,
              ${relSelectSql}
       FROM public.crm_list_entries e
       JOIN public.crm_deals d ON d.org_id = e.org_id AND d.id = e.record_id AND d.archived_at IS NULL
       LEFT JOIN public.crm_companies c ON c.org_id = d.org_id AND c.id = d.company_id
       LEFT JOIN public.crm_relationship_scores rs
         ON rs.org_id = e.org_id AND rs.object_slug = 'deal' AND rs.record_id = d.id
       WHERE ${whereSql}
       ORDER BY ${orderBySql}`,
      params,
    );
    return res.rows.map((r) => hydrateListEntryRow(r, targetSlug));
  }

  params.push(targetSlug);
  const targetSlugParam = `$${params.length}`;
  const res = await client.query<Record<string, unknown>>(
    `SELECT e.id AS entry_id, e.record_id, e.entry_values_json, e.added_by, e.created_at AS added_at, e.updated_at,
            cr.display_name, cr.values_json, cr.owner_id, cr.team_id, cr.visibility_scope,
            ${relSelectSql}
     FROM public.crm_list_entries e
     JOIN public.crm_custom_records cr ON cr.org_id = e.org_id AND cr.id = e.record_id AND cr.archived_at IS NULL
     JOIN public.crm_object_definitions od
       ON od.org_id = cr.org_id AND od.id = cr.object_id AND od.slug = ${targetSlugParam}
     LEFT JOIN public.crm_relationship_scores rs
       ON rs.org_id = e.org_id AND rs.object_slug = ${targetSlugParam} AND rs.record_id = cr.id
     WHERE ${whereSql}
     ORDER BY ${orderBySql}`,
    params,
  );
  return res.rows.map((r) => hydrateListEntryRow(r, targetSlug));
}

export function activeListEntryExistsSql(listAlias = 'l', entryAlias = 'e'): string {
  return `(
    (${listAlias}.target_object_slug = 'person' AND EXISTS (
      SELECT 1 FROM public.crm_people p
      WHERE p.org_id = ${entryAlias}.org_id AND p.id = ${entryAlias}.record_id AND p.archived_at IS NULL
    ))
    OR (${listAlias}.target_object_slug = 'company' AND EXISTS (
      SELECT 1 FROM public.crm_companies c
      WHERE c.org_id = ${entryAlias}.org_id AND c.id = ${entryAlias}.record_id AND c.archived_at IS NULL
    ))
    OR (${listAlias}.target_object_slug = 'deal' AND EXISTS (
      SELECT 1 FROM public.crm_deals d
      WHERE d.org_id = ${entryAlias}.org_id AND d.id = ${entryAlias}.record_id AND d.archived_at IS NULL
    ))
    OR (${listAlias}.target_object_slug NOT IN ('person', 'company', 'deal') AND EXISTS (
      SELECT 1 FROM public.crm_custom_records cr
      JOIN public.crm_object_definitions od
        ON od.org_id = cr.org_id AND od.id = cr.object_id AND od.slug = ${listAlias}.target_object_slug
      WHERE cr.org_id = ${entryAlias}.org_id AND cr.id = ${entryAlias}.record_id AND cr.archived_at IS NULL
    ))
  )`;
}

export async function getListWithSchema(
  pool: Pool,
  ctx: ActorContext,
  listSlug: string,
): Promise<HydratedList> {
  const slug = listSlug.trim();
  const res = await withOrgReadQuery<Record<string, unknown>>(
    pool,
    ctx.orgId,
    `SELECT l.id, l.org_id, l.slug, l.name, l.description, l.target_object_slug,
            l.attributes_schema_json, l.created_at, l.updated_at,
            COUNT(e.id) FILTER (WHERE ${activeListEntryExistsSql('l', 'e')})::int AS entry_count
     FROM public.crm_lists l
     LEFT JOIN public.crm_list_entries e ON e.org_id = l.org_id AND e.list_id = l.id
     WHERE l.slug = $1
     GROUP BY l.id`,
    [slug],
  );
  const row = res.rows[0];
  if (!row) {
    throw new CrmDomainError(404, 'LIST_NOT_FOUND', `List '${slug}' not found`);
  }
  return hydrateListRow(row);
}

export async function updateListSchema(
  pool: Pool,
  ctx: ActorContext,
  listSlug: string,
  input: UpdateListSchemaInput,
): Promise<HydratedList> {
  const parsed = updateListSchemaRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new CrmDomainError(
      422,
      'VALIDATION_ERROR',
      parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    );
  }

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const existingRes = await client.query<Record<string, unknown>>(
      `SELECT id, org_id, slug, name, description, target_object_slug, attributes_schema_json, created_at, updated_at
       FROM public.crm_lists
       WHERE slug = $1
       FOR UPDATE`,
      [listSlug.trim()],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new CrmDomainError(404, 'LIST_NOT_FOUND', `List '${listSlug}' not found`);
    }

    const nextName = parsed.data.name !== undefined ? parsed.data.name : String(existing.name);
    const nextDescription =
      parsed.data.description !== undefined
        ? parsed.data.description
        : existing.description == null
          ? null
          : String(existing.description);

    const updatedRes = await client.query<Record<string, unknown>>(
      `UPDATE public.crm_lists
       SET name = $2,
           description = $3,
           attributes_schema_json = $4::jsonb,
           updated_at = now()
       WHERE id = $1
       RETURNING id, org_id, slug, name, description, target_object_slug, attributes_schema_json, created_at, updated_at`,
      [existing.id, nextName, nextDescription, JSON.stringify(parsed.data.attributes_schema)],
    );
    const countRes = await client.query<{ entry_count: number }>(
      `SELECT COUNT(e.id) FILTER (WHERE ${activeListEntryExistsSql('l', 'e')})::int AS entry_count
       FROM public.crm_lists l
       LEFT JOIN public.crm_list_entries e ON e.org_id = l.org_id AND e.list_id = l.id
       WHERE l.id = $1`,
      [existing.id],
    );

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
       VALUES ($1, 'list', $2, 'list.schema_updated', $3, $4, $5, $6, $7::jsonb)`,
      [
        ctx.orgId,
        String(existing.id),
        ctx.sourceKind,
        ctx.actorKind,
        ctx.actorId,
        ctx.ledgerReceiptId ?? null,
        JSON.stringify({
          slug: listSlug.trim(),
          attribute_count: parsed.data.attributes_schema.length,
          attribute_slugs: parsed.data.attributes_schema.map((a) => a.slug),
        }),
      ],
    );

    return hydrateListRow({
      ...updatedRes.rows[0]!,
      entry_count: countRes.rows[0]?.entry_count ?? 0,
    });
  });
}

export async function patchListEntryValues(
  pool: Pool,
  ctx: ActorContext,
  listSlug: string,
  recordId: string,
  patchValues: Record<string, unknown>,
  opts: { mode?: 'merge' | 'replace' } = {},
): Promise<{ list: HydratedList; entry: HydratedListEntry }> {
  if (!UUID_RE.test(recordId)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid record_id UUID '${recordId}'`);
  }
  const mode = opts.mode ?? 'merge';

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const listRes = await client.query<Record<string, unknown>>(
      `SELECT l.id, l.org_id, l.slug, l.name, l.description, l.target_object_slug,
              l.attributes_schema_json, l.created_at, l.updated_at,
              (SELECT COUNT(*)::int FROM public.crm_list_entries ce
               WHERE ce.org_id = l.org_id AND ce.list_id = l.id AND ${activeListEntryExistsSql('l', 'ce')}) AS entry_count
       FROM public.crm_lists l
       WHERE l.slug = $1`,
      [listSlug.trim()],
    );
    const listRow = listRes.rows[0];
    if (!listRow) {
      throw new CrmDomainError(404, 'LIST_NOT_FOUND', `List '${listSlug}' not found`);
    }
    const list = hydrateListRow(listRow);

    const { coerced, clearedKeys } = validateAndCoerceListEntryValues(
      list.attributes_schema,
      patchValues,
      mode,
    );

    const existingRes = await client.query<{ id: string; entry_values_json: Record<string, unknown> }>(
      `SELECT id, entry_values_json
       FROM public.crm_list_entries
       WHERE list_id = $1 AND record_id = $2
       FOR UPDATE`,
      [list.id, recordId],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new CrmDomainError(
        404,
        'LIST_ENTRY_NOT_FOUND',
        `Record '${recordId}' is not in list '${list.slug}'`,
      );
    }

    if (mode === 'replace') {
      await client.query(
        `UPDATE public.crm_list_entries
         SET entry_values_json = $2::jsonb, updated_at = now()
         WHERE id = $1`,
        [existing.id, JSON.stringify(coerced)],
      );
    } else {
      await client.query(
        `UPDATE public.crm_list_entries
         SET entry_values_json = (COALESCE(entry_values_json, '{}'::jsonb) || $2::jsonb) - $3::text[],
             updated_at = now()
         WHERE id = $1`,
        [existing.id, JSON.stringify(coerced), clearedKeys],
      );
    }

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
       VALUES ($1, $2, $3, 'list_entry.updated', $4, $5, $6, $7, $8::jsonb)`,
      [
        ctx.orgId,
        list.target_object_slug,
        recordId,
        ctx.sourceKind,
        ctx.actorKind,
        ctx.actorId,
        ctx.ledgerReceiptId ?? null,
        JSON.stringify({ list_slug: list.slug, mode, patched_keys: Object.keys(patchValues) }),
      ],
    );

    const hydrated = await queryHydratedListEntriesTx(client, list, { singleEntryId: existing.id });
    const entry = hydrated[0];
    if (!entry) {
      throw new CrmDomainError(
        404,
        'RECORD_NOT_FOUND',
        `Target record '${recordId}' for list '${list.slug}' is archived or missing`,
      );
    }
    return { list, entry };
  });
}

export async function getHydratedListEntries(
  pool: Pool,
  ctx: ActorContext,
  listSlug: string,
  opts: ListEntriesQueryOptions = {},
): Promise<{ list: HydratedList; entries: HydratedListEntry[] }> {
  return withOrgRead(pool, ctx.orgId, async (client) => {
    const listRes = await client.query<Record<string, unknown>>(
      `SELECT l.id, l.org_id, l.slug, l.name, l.description, l.target_object_slug,
              l.attributes_schema_json, l.created_at, l.updated_at,
              (SELECT COUNT(*)::int FROM public.crm_list_entries ce
               WHERE ce.org_id = l.org_id AND ce.list_id = l.id AND ${activeListEntryExistsSql('l', 'ce')}) AS entry_count
       FROM public.crm_lists l
       WHERE l.slug = $1`,
      [listSlug.trim()],
    );
    const listRow = listRes.rows[0];
    if (!listRow) {
      throw new CrmDomainError(404, 'LIST_NOT_FOUND', `List '${listSlug}' not found`);
    }
    const list = hydrateListRow(listRow);
    const entries = await queryHydratedListEntriesTx(client, list, opts);
    return { list, entries };
  });
}

// =========================================================================
// REVERSIBLE RECORD MERGE & 1-CLICK UNDO
// =========================================================================

function phoneDedupKey(item: unknown): string | null {
  if (typeof item === 'string') {
    const t = item.trim();
    return t ? t.replace(/\s+/g, ' ').toLowerCase() : null;
  }
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const val = (item as Record<string, unknown>).value;
    if (typeof val === 'string' && val.trim()) {
      return val.trim().replace(/\s+/g, ' ').toLowerCase();
    }
  }
  return null;
}

function mergePhonesJson(winnerRaw: unknown, loserRaw: unknown): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const list of [winnerRaw, loserRaw]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const key = phoneDedupKey(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

export function deriveRecordLabel(
  objectSlug: string,
  row: Record<string, unknown>,
  fallbackId: string,
): string {
  const safeFallback = `Record ${fallbackId.slice(0, 8)}`;
  const nonEmpty = (val: unknown): string | null =>
    typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;

  if (objectSlug === 'company') {
    return nonEmpty(row.name) ?? nonEmpty(row.domain_norm) ?? safeFallback;
  }
  if (objectSlug === 'person') {
    const full = [nonEmpty(row.first_name), nonEmpty(row.last_name)].filter(Boolean).join(' ').trim();
    return full || nonEmpty(row.primary_email_norm) || safeFallback;
  }
  if (objectSlug === 'deal') {
    return nonEmpty(row.title) ?? safeFallback;
  }
  return nonEmpty(row.display_name) ?? safeFallback;
}

function hydrateMergeSnapshotRow(row: Record<string, unknown>): MergeSnapshotRecord {
  const winnerBefore =
    row.winner_before_json && typeof row.winner_before_json === 'object' && !Array.isArray(row.winner_before_json)
      ? (row.winner_before_json as Record<string, unknown>)
      : {};
  const loserBefore =
    row.loser_before_json && typeof row.loser_before_json === 'object' && !Array.isArray(row.loser_before_json)
      ? (row.loser_before_json as Record<string, unknown>)
      : {};
  const objectSlug = String(row.object_slug);
  const winnerId = String(row.winner_id);
  const loserId = String(row.loser_id);
  return {
    id: String(row.id),
    org_id: String(row.org_id),
    object_slug: objectSlug,
    winner_id: winnerId,
    loser_id: loserId,
    winner_label: deriveRecordLabel(objectSlug, winnerBefore, winnerId),
    loser_label: deriveRecordLabel(objectSlug, loserBefore, loserId),
    status: String(row.status) as MergeSnapshotStatus,
    reason: row.reason == null ? null : String(row.reason),
    winner_before_json: winnerBefore,
    loser_before_json: loserBefore,
    winner_updated_at_after: toIsoString(row.winner_updated_at_after),
    applied_fields_json: Array.isArray(row.applied_fields_json)
      ? row.applied_fields_json.map((x) => String(x))
      : [],
    repointed_json:
      row.repointed_json && typeof row.repointed_json === 'object' && !Array.isArray(row.repointed_json)
        ? (row.repointed_json as Record<string, unknown>)
        : {},
    merged_by: String(row.merged_by),
    merged_at: toIsoString(row.merged_at),
    undone_by: row.undone_by == null ? null : String(row.undone_by),
    undone_at: toNullableIsoString(row.undone_at),
  };
}

function resolveStandardTable(objectSlug: string): 'crm_companies' | 'crm_people' | 'crm_deals' | null {
  if (objectSlug === 'company') return 'crm_companies';
  if (objectSlug === 'person') return 'crm_people';
  if (objectSlug === 'deal') return 'crm_deals';
  return null;
}

export async function mergeRecordsReversible(
  pool: Pool,
  ctx: ActorContext,
  input: MergeRecordsReversibleInput,
): Promise<MergeRecordsReversibleResult> {
  const { objectSlug, winnerId, loserId, reason, winningFields } = input;
  if (!UUID_RE.test(winnerId) || !UUID_RE.test(loserId)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'winner_id and loser_id must be valid UUIDs');
  }
  if (winnerId === loserId) {
    throw new CrmDomainError(422, 'SAME_RECORD_MERGE', 'Cannot merge a record into itself');
  }

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const meta = await loadObjectMeta(client, objectSlug);
    if (!meta) {
      throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);
    }

    // Lock both records in deterministic ascending UUID order to eliminate AB-BA deadlocks
    const orderedIds = winnerId < loserId ? [winnerId, loserId] : [loserId, winnerId];
    const stdTable = resolveStandardTable(objectSlug);
    let lockedRows: Record<string, unknown>[];
    if (stdTable) {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.${stdTable}
         WHERE id = ANY($1::uuid[]) AND archived_at IS NULL
         ORDER BY id ASC
         FOR UPDATE`,
        [orderedIds],
      );
      lockedRows = res.rows;
    } else if (meta.kind === 'custom' && meta.objectId) {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_custom_records
         WHERE object_id = $1 AND id = ANY($2::uuid[]) AND archived_at IS NULL
         ORDER BY id ASC
         FOR UPDATE`,
        [meta.objectId, orderedIds],
      );
      lockedRows = res.rows;
    } else {
      throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unsupported object '${objectSlug}' for merge`);
    }

    const winnerRow = lockedRows.find((r) => String(r.id) === winnerId);
    const loserRow = lockedRows.find((r) => String(r.id) === loserId);
    if (!winnerRow) {
      throw new CrmDomainError(404, 'RECORD_NOT_FOUND', `Winner ${objectSlug} record '${winnerId}' not found or archived`);
    }
    if (!loserRow) {
      throw new CrmDomainError(404, 'RECORD_NOT_FOUND', `Loser ${objectSlug} record '${loserId}' not found or archived`);
    }

    // Commercial dependency merge guard for deals: never archive a losing deal that still owns
    // pending_approval/sent/accepted/in-flight quotes, active buyer rooms, pending e-signers, or linked subscriptions.
    if (objectSlug === 'deal') {
      const blockingQuotesRes = await client.query<{
        id: string;
        version_num: number;
        title: string;
        status: string;
        delivery_status: string;
        has_active_buyer_room: boolean;
        has_pending_signers: boolean;
      }>(
        `SELECT
           q.id,
           q.version_num,
           q.title,
           q.status,
           q.delivery_status,
           EXISTS (
             SELECT 1
             FROM public.crm_portal_tokens pt
             WHERE pt.org_id = q.org_id
               AND pt.kind = 'quote_room'
               AND pt.target_record_id = q.id
               AND pt.revoked_at IS NULL
               AND (pt.expires_at IS NULL OR pt.expires_at > now())
           ) AS has_active_buyer_room,
           EXISTS (
             SELECT 1
             FROM public.crm_quote_signers qs
             WHERE qs.org_id = q.org_id
               AND qs.quote_id = q.id
               AND qs.status = 'pending'
           ) AS has_pending_signers
         FROM public.crm_quotes q
         WHERE q.deal_id = $1
           AND (
             q.status IN ('pending_approval', 'sent', 'accepted')
             OR q.delivery_status IN ('queued', 'delivery_uncertain', 'provider_accepted', 'delivered')
             OR (
               q.status NOT IN ('expired', 'superseded')
               AND (
                 EXISTS (
                   SELECT 1
                   FROM public.crm_portal_tokens pt
                   WHERE pt.org_id = q.org_id
                     AND pt.kind = 'quote_room'
                     AND pt.target_record_id = q.id
                     AND pt.revoked_at IS NULL
                     AND (pt.expires_at IS NULL OR pt.expires_at > now())
                 )
                 OR EXISTS (
                   SELECT 1
                   FROM public.crm_quote_signers qs
                   WHERE qs.org_id = q.org_id
                     AND qs.quote_id = q.id
                     AND qs.status = 'pending'
                 )
               )
             )
           )
         ORDER BY q.version_num ASC, q.id ASC`,
        [loserId],
      );

      const blockingSubsRes = await client.query<{
        id: string;
        plan_name: string;
        status: string;
        origin_deal_id: string | null;
        latest_quote_id: string | null;
      }>(
        `SELECT DISTINCT
           s.id,
           s.plan_name,
           s.status,
           s.origin_deal_id,
           s.latest_quote_id
         FROM public.crm_subscriptions s
         WHERE s.origin_deal_id = $1
            OR s.latest_quote_id IN (SELECT id FROM public.crm_quotes WHERE deal_id = $1)
            OR EXISTS (
              SELECT 1
              FROM public.crm_subscription_revisions sr
              WHERE sr.org_id = s.org_id
                AND sr.subscription_id = s.id
                AND (
                  sr.source_deal_id = $1
                  OR sr.source_quote_id IN (SELECT id FROM public.crm_quotes WHERE deal_id = $1)
                )
            )
         ORDER BY s.id ASC`,
        [loserId],
      );

      const directDealRoomTokensRes = await client.query<{ id: string }>(
        `SELECT id
         FROM public.crm_portal_tokens
         WHERE kind = 'quote_room'
           AND target_object_slug = 'deal'
           AND target_record_id = $1
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > now())
         ORDER BY id ASC`,
        [loserId],
      );

      const blockingQuotes = blockingQuotesRes.rows;
      const blockingSubscriptions = blockingSubsRes.rows;
      const activeDealRoomTokenIds = directDealRoomTokensRes.rows.map((r) => String(r.id));

      if (
        blockingQuotes.length > 0 ||
        blockingSubscriptions.length > 0 ||
        activeDealRoomTokenIds.length > 0
      ) {
        const parts: string[] = [];
        if (blockingQuotes.length > 0) {
          const statuses = [...new Set(blockingQuotes.map((q) => String(q.status)))].join('/');
          parts.push(
            `${blockingQuotes.length} active or sent/accepted quote${blockingQuotes.length === 1 ? '' : 's'} (${statuses})`,
          );
        }
        const activeRoomsCount =
          blockingQuotes.filter((q) => q.has_active_buyer_room).length + activeDealRoomTokenIds.length;
        if (activeRoomsCount > 0) {
          parts.push(`${activeRoomsCount} active buyer room${activeRoomsCount === 1 ? '' : 's'}`);
        }
        const pendingSignerQuotesCount = blockingQuotes.filter((q) => q.has_pending_signers).length;
        if (pendingSignerQuotesCount > 0) {
          parts.push(
            `${pendingSignerQuotesCount} quote${pendingSignerQuotesCount === 1 ? '' : 's'} with pending signers`,
          );
        }
        if (blockingSubscriptions.length > 0) {
          parts.push(
            `${blockingSubscriptions.length} linked subscription${blockingSubscriptions.length === 1 ? '' : 's'}`,
          );
        }

        throw new CrmDomainError(
          409,
          'MERGE_COMMERCIAL_DEPENDENCY',
          `Cannot merge deal because the deal being archived has ${parts.join(', ')}. Keep that deal as the survivor, or void/resolve its quotes, buyer rooms, and subscriptions before merging.`,
          {
            object_slug: 'deal',
            winner_id: winnerId,
            loser_id: loserId,
            blocking_quotes: blockingQuotes.map((q) => ({
              id: String(q.id),
              version_num: Number(q.version_num),
              title: String(q.title),
              status: String(q.status),
              delivery_status: String(q.delivery_status),
              has_active_buyer_room: Boolean(q.has_active_buyer_room),
              has_pending_signers: Boolean(q.has_pending_signers),
            })),
            blocking_quote_ids: blockingQuotes.map((q) => String(q.id)),
            blocking_subscriptions: blockingSubscriptions.map((s) => ({
              id: String(s.id),
              plan_name: String(s.plan_name),
              status: String(s.status),
              origin_deal_id: s.origin_deal_id ? String(s.origin_deal_id) : null,
              latest_quote_id: s.latest_quote_id ? String(s.latest_quote_id) : null,
            })),
            blocking_subscription_ids: blockingSubscriptions.map((s) => String(s.id)),
            active_buyer_room_token_ids: activeDealRoomTokenIds,
          },
        );
      }
    }

    const winnerBefore = serializeSnapshotRow(winnerRow);
    const loserBefore = serializeSnapshotRow(loserRow);

    const repointed: RepointedManifest = {
      activity_ids: [],
      task_ids: [],
      record_links_source_ids: [],
      record_links_target_ids: [],
      deleted_duplicate_links: [],
      list_entry_ids: [],
      deleted_duplicate_list_entries: [],
      people_company_ids: [],
      deal_company_ids: [],
      subscription_company_ids: [],
      deal_primary_person_ids: [],
      subscription_primary_person_ids: [],
      moved_email_identities: [],
      deleted_duplicate_email_identities: [],
      added_winner_email_identities: [],
      deleted_field_unique_rows: [],
      repointed_cadence_runs: [],
      paused_duplicate_cadence_runs: [],
      repointed_cadence_proposal_ids: [],
    };

    // 1. Repoint crm_record_links (archive colliding/self-loop duplicates so undo can re-insert them)
    const delOutLinksRes = await client.query<Record<string, unknown>>(
      `DELETE FROM public.crm_record_links l
       WHERE l.source_object_slug = $1 AND l.source_record_id = $2
         AND (
           (l.target_object_slug = $1 AND l.target_record_id IN ($2, $3))
           OR EXISTS (
             SELECT 1 FROM public.crm_record_links w
             WHERE w.org_id = l.org_id
               AND w.relation_slug = l.relation_slug
               AND w.source_record_id = $3
               AND w.target_record_id = l.target_record_id
           )
         )
       RETURNING id, relation_slug, source_object_slug, source_record_id,
                 target_object_slug, target_record_id, role, metadata_json, created_at`,
      [objectSlug, loserId, winnerId],
    );
    for (const r of delOutLinksRes.rows) {
      repointed.deleted_duplicate_links.push({
        id: String(r.id),
        relation_slug: String(r.relation_slug),
        source_object_slug: String(r.source_object_slug),
        source_record_id: String(r.source_record_id),
        target_object_slug: String(r.target_object_slug),
        target_record_id: String(r.target_record_id),
        role: r.role == null ? null : String(r.role),
        metadata_json: (r.metadata_json as Record<string, unknown>) ?? {},
        created_at: toIsoString(r.created_at),
      });
    }

    const updOutLinksRes = await client.query<{ id: string }>(
      `UPDATE public.crm_record_links
       SET source_record_id = $3
       WHERE source_object_slug = $1 AND source_record_id = $2
       RETURNING id`,
      [objectSlug, loserId, winnerId],
    );
    repointed.record_links_source_ids = updOutLinksRes.rows.map((r) => r.id);

    const delInLinksRes = await client.query<Record<string, unknown>>(
      `DELETE FROM public.crm_record_links l
       WHERE l.target_object_slug = $1 AND l.target_record_id = $2
         AND (
           (l.source_object_slug = $1 AND l.source_record_id IN ($2, $3))
           OR EXISTS (
             SELECT 1 FROM public.crm_record_links w
             WHERE w.org_id = l.org_id
               AND w.relation_slug = l.relation_slug
               AND w.source_record_id = l.source_record_id
               AND w.target_record_id = $3
           )
         )
       RETURNING id, relation_slug, source_object_slug, source_record_id,
                 target_object_slug, target_record_id, role, metadata_json, created_at`,
      [objectSlug, loserId, winnerId],
    );
    for (const r of delInLinksRes.rows) {
      repointed.deleted_duplicate_links.push({
        id: String(r.id),
        relation_slug: String(r.relation_slug),
        source_object_slug: String(r.source_object_slug),
        source_record_id: String(r.source_record_id),
        target_object_slug: String(r.target_object_slug),
        target_record_id: String(r.target_record_id),
        role: r.role == null ? null : String(r.role),
        metadata_json: (r.metadata_json as Record<string, unknown>) ?? {},
        created_at: toIsoString(r.created_at),
      });
    }

    const updInLinksRes = await client.query<{ id: string }>(
      `UPDATE public.crm_record_links
       SET target_record_id = $3
       WHERE target_object_slug = $1 AND target_record_id = $2
       RETURNING id`,
      [objectSlug, loserId, winnerId],
    );
    repointed.record_links_target_ids = updInLinksRes.rows.map((r) => r.id);

    // 2. Repoint crm_activities and crm_tasks
    const actRes = await client.query<{ id: string }>(
      `UPDATE public.crm_activities
       SET record_id = $3
       WHERE object_slug = $1 AND record_id = $2
       RETURNING id`,
      [objectSlug, loserId, winnerId],
    );
    repointed.activity_ids = actRes.rows.map((r) => r.id);

    const taskRes = await client.query<{ id: string }>(
      `UPDATE public.crm_tasks
       SET record_id = $3, updated_at = now()
       WHERE object_slug = $1 AND record_id = $2
       RETURNING id`,
      [objectSlug, loserId, winnerId],
    );
    repointed.task_ids = taskRes.rows.map((r) => r.id);

    // 3. Repoint crm_list_entries (archive colliding entries so undo restores them cleanly)
    const delListEntriesRes = await client.query<Record<string, unknown>>(
      `DELETE FROM public.crm_list_entries le
       USING public.crm_lists l
       WHERE l.id = le.list_id
         AND l.target_object_slug = $1
         AND le.record_id = $2
         AND EXISTS (
           SELECT 1 FROM public.crm_list_entries we
           WHERE we.org_id = le.org_id
             AND we.list_id = le.list_id
             AND we.record_id = $3
         )
       RETURNING le.id, le.list_id, le.record_id, le.entry_values_json, le.added_by, le.created_at, le.updated_at`,
      [objectSlug, loserId, winnerId],
    );
    for (const r of delListEntriesRes.rows) {
      repointed.deleted_duplicate_list_entries.push({
        id: String(r.id),
        list_id: String(r.list_id),
        record_id: String(r.record_id),
        entry_values_json: (r.entry_values_json as Record<string, unknown>) ?? {},
        added_by: r.added_by == null ? null : String(r.added_by),
        created_at: toIsoString(r.created_at),
        updated_at: toIsoString(r.updated_at ?? r.created_at),
      });
    }

    const updListEntriesRes = await client.query<{ id: string }>(
      `UPDATE public.crm_list_entries le
       SET record_id = $3, updated_at = now()
       FROM public.crm_lists l
       WHERE l.id = le.list_id
         AND l.target_object_slug = $1
         AND le.record_id = $2
       RETURNING le.id`,
      [objectSlug, loserId, winnerId],
    );
    repointed.list_entry_ids = updListEntriesRes.rows.map((r) => r.id);

    // 4. Object-specific FK associations
    let mergedPersonEmails: string[] | null = null;
    let mergedPersonPhones: unknown[] | null = null;
    let stickyPersonConsent: string | null = null;

    if (objectSlug === 'company') {
      const pplRes = await client.query<{ id: string }>(
        `UPDATE public.crm_people SET company_id = $2, updated_at = now() WHERE company_id = $1 RETURNING id`,
        [loserId, winnerId],
      );
      repointed.people_company_ids = pplRes.rows.map((r) => r.id);

      const dealsRes = await client.query<{ id: string }>(
        `UPDATE public.crm_deals SET company_id = $2, updated_at = now() WHERE company_id = $1 RETURNING id`,
        [loserId, winnerId],
      );
      repointed.deal_company_ids = dealsRes.rows.map((r) => r.id);

      const subsRes = await client.query<{ id: string }>(
        `UPDATE public.crm_subscriptions SET company_id = $2, updated_at = now() WHERE company_id = $1 RETURNING id`,
        [loserId, winnerId],
      );
      repointed.subscription_company_ids = subsRes.rows.map((r) => r.id);
    } else if (objectSlug === 'person') {
      const dealsRes = await client.query<{ id: string }>(
        `UPDATE public.crm_deals SET primary_person_id = $2, updated_at = now() WHERE primary_person_id = $1 RETURNING id`,
        [loserId, winnerId],
      );
      repointed.deal_primary_person_ids = dealsRes.rows.map((r) => r.id);

      const subsRes = await client.query<{ id: string }>(
        `UPDATE public.crm_subscriptions SET primary_person_id = $2, updated_at = now() WHERE primary_person_id = $1 RETURNING id`,
        [loserId, winnerId],
      );
      repointed.subscription_primary_person_ids = subsRes.rows.map((r) => r.id);

      const identRes = await client.query<{
        person_id: string;
        email_norm: string;
        is_primary: boolean;
        source: string;
        created_at: Date;
      }>(
        `SELECT person_id, email_norm, is_primary, source, created_at
         FROM public.crm_contact_email_identities
         WHERE person_id = ANY($1::uuid[])`,
        [orderedIds],
      );
      const winnerIdentSet = new Set(
        identRes.rows.filter((r) => r.person_id === winnerId).map((r) => r.email_norm),
      );
      const loserIdents = identRes.rows.filter((r) => r.person_id === loserId);
      const collidingLoserIdents = loserIdents.filter((r) => winnerIdentSet.has(r.email_norm));
      const movableLoserIdents = loserIdents.filter((r) => !winnerIdentSet.has(r.email_norm));

      if (collidingLoserIdents.length > 0) {
        await client.query(
          `DELETE FROM public.crm_contact_email_identities
           WHERE person_id = $1 AND email_norm = ANY($2::text[])`,
          [loserId, collidingLoserIdents.map((r) => r.email_norm)],
        );
        repointed.deleted_duplicate_email_identities = collidingLoserIdents.map((r) => ({
          email_norm: r.email_norm,
          is_primary: r.is_primary,
          source: r.source,
          created_at: toIsoString(r.created_at),
        }));
      }

      if (movableLoserIdents.length > 0) {
        await client.query(
          `UPDATE public.crm_contact_email_identities
           SET person_id = $2, is_primary = false, updated_at = now()
           WHERE person_id = $1 AND email_norm = ANY($3::text[])`,
          [loserId, winnerId, movableLoserIdents.map((r) => r.email_norm)],
        );
        repointed.moved_email_identities = movableLoserIdents.map((r) => ({
          email_norm: r.email_norm,
          was_primary: r.is_primary,
          source: r.source,
        }));
        for (const m of movableLoserIdents) winnerIdentSet.add(m.email_norm);
      }

      const winnerExtracted = extractPersonEmailIdentities(winnerRow);
      const loserExtracted = extractPersonEmailIdentities(loserRow);
      const winningPrimaryOverride =
        winningFields && typeof winningFields.primary_email_norm === 'string'
          ? normalizeEmail(winningFields.primary_email_norm)
          : undefined;
      const winningEmailsExtra = Array.isArray(winningFields?.emails_json)
        ? (winningFields!.emails_json as unknown[])
            .map((e) => (typeof e === 'string' ? normalizeEmail(e) : null))
            .filter((e): e is string => Boolean(e))
        : [];
      const effectivePrimary =
        winningPrimaryOverride !== undefined
          ? winningPrimaryOverride
          : (winnerExtracted.primaryEmail ?? loserExtracted.primaryEmail);

      const allCombinedEmails = [
        ...new Set(
          [
            ...(effectivePrimary ? [effectivePrimary] : []),
            ...winnerExtracted.allEmails,
            ...loserExtracted.allEmails,
            ...identRes.rows.map((r) => r.email_norm),
            ...winningEmailsExtra,
          ].filter((e): e is string => Boolean(e)),
        ),
      ];
      mergedPersonEmails = allCombinedEmails;
      mergedPersonPhones = mergePhonesJson(
        winningFields?.phones_json ?? winnerRow.phones_json,
        loserRow.phones_json,
      );

      const missingWinnerIdentEmails = allCombinedEmails.filter((e) => !winnerIdentSet.has(e));
      if (missingWinnerIdentEmails.length > 0) {
        await client.query(
          `INSERT INTO public.crm_contact_email_identities
             (org_id, person_id, email_norm, is_primary, source, updated_at)
           SELECT $1, $2, u.email_norm, (u.email_norm = $4), 'record_merge', now()
           FROM unnest($3::text[]) AS u(email_norm)
           ON CONFLICT (org_id, person_id, email_norm) DO NOTHING`,
          [ctx.orgId, winnerId, missingWinnerIdentEmails, effectivePrimary ?? ''],
        );
        repointed.added_winner_email_identities = missingWinnerIdentEmails;
      }

      const suppressedSet =
        allCombinedEmails.length > 0
          ? await findSuppressedEmailsTx(client, allCombinedEmails)
          : new Set<string>();
      const winnerWasWithdrawn = String(winnerRow.consent_state ?? '') === 'withdrawn';
      const loserWasWithdrawn = String(loserRow.consent_state ?? '') === 'withdrawn';
      const requestedConsent =
        typeof winningFields?.consent_state === 'string'
          ? winningFields.consent_state
          : String(winnerRow.consent_state ?? 'unknown');
      stickyPersonConsent =
        winnerWasWithdrawn || loserWasWithdrawn || suppressedSet.size > 0 || requestedConsent === 'withdrawn'
          ? 'withdrawn'
          : requestedConsent;

      if (stickyPersonConsent === 'withdrawn') {
        if (allCombinedEmails.length > 0) {
          await suppressAllPersonEmailsTx(client, ctx.orgId, [winnerId, loserId], {
            reason: 'consent_withdrawn',
            provenance: 'record_merge',
            extraEmails: allCombinedEmails,
          });
        }
        await client.query(
          `UPDATE public.crm_agent_proposals
           SET status = 'expired', updated_at = now()
           WHERE org_id = $1 AND person_id = ANY($2::uuid[]) AND status = 'pending'
             AND (kind IN ('reply_response', 'cadence_send') OR payload_json ? 'from_email')`,
          [ctx.orgId, [winnerId, loserId]],
        );
        await client.query(
          `UPDATE public.crm_cadence_runs
           SET status = 'stopped_consent',
               stopped_reason = 'record_merge_consent_withdrawn',
               updated_at = now()
           WHERE person_id = ANY($1::uuid[]) AND status IN ('active', 'paused')`,
          [[winnerId, loserId]],
        );
      } else {
        // Handle all non-terminal cadence runs on the archived loser so zero active/paused runs
        // stay stranded on an archived person AND zero duplicate open enrollments occur on winner.
        const openRunsRes = await client.query<{
          id: string;
          person_id: string;
          cadence_slug: string;
          status: string;
          stopped_reason: string | null;
        }>(
          `SELECT id::text AS id, person_id::text AS person_id, cadence_slug, status, stopped_reason
           FROM public.crm_cadence_runs
           WHERE person_id = ANY($1::uuid[])
             AND status IN ('active', 'paused')
           ORDER BY (status = 'active') DESC, id ASC
           FOR UPDATE`,
          [orderedIds],
        );

        const claimedSlugs = new Set(
          openRunsRes.rows
            .filter((r) => r.person_id === winnerId)
            .map((r) => r.cadence_slug),
        );
        const loserOpenRuns = openRunsRes.rows.filter((r) => r.person_id === loserId);
        const runsToRepoint: RepointedCadenceRun[] = [];
        const runsToPause: PausedDuplicateCadenceRun[] = [];

        for (const run of loserOpenRuns) {
          if (!claimedSlugs.has(run.cadence_slug)) {
            claimedSlugs.add(run.cadence_slug);
            runsToRepoint.push({
              id: run.id,
              person_id: run.person_id,
              cadence_slug: run.cadence_slug,
              previous_status: run.status,
            });
          } else {
            runsToPause.push({
              id: run.id,
              person_id: run.person_id,
              cadence_slug: run.cadence_slug,
              previous_status: run.status,
              previous_stopped_reason: run.stopped_reason,
            });
          }
        }

        if (runsToRepoint.length > 0) {
          const repointIds = runsToRepoint.map((r) => r.id);
          await client.query(
            `UPDATE public.crm_cadence_runs
             SET person_id = $2, updated_at = now()
             WHERE person_id = $1 AND id = ANY($3::uuid[])`,
            [loserId, winnerId, repointIds],
          );
          repointed.repointed_cadence_runs = runsToRepoint;

          // Update linked pending cadence_send proposals cleanly: repoint when winner's effective
          // primary email matches the proposal recipient, else expire so worker regenerates safely.
          const pendingPropsRes = await client.query<{
            id: string;
            recipient_email: string | null;
          }>(
            `SELECT id::text AS id, lower(btrim(payload_json ->> 'recipient_email')) AS recipient_email
             FROM public.crm_agent_proposals
             WHERE org_id = $1
               AND status = 'pending'
               AND kind = 'cadence_send'
               AND person_id = $2
               AND (payload_json ->> 'cadence_run_id') = ANY($3::text[])
             FOR UPDATE`,
            [ctx.orgId, loserId, repointIds],
          );
          const matchingProposalIds: string[] = [];
          const mismatchedProposalIds: string[] = [];
          for (const prop of pendingPropsRes.rows) {
            if (effectivePrimary && prop.recipient_email === effectivePrimary) {
              matchingProposalIds.push(prop.id);
            } else {
              mismatchedProposalIds.push(prop.id);
            }
          }
          if (matchingProposalIds.length > 0) {
            await client.query(
              `UPDATE public.crm_agent_proposals
               SET person_id = $2,
                   record_id = CASE WHEN object_slug = 'person' AND record_id = $3 THEN $2 ELSE record_id END,
                   payload_json = COALESCE(payload_json, '{}'::jsonb) || jsonb_build_object('person_id', $2::text),
                   updated_at = now()
               WHERE org_id = $1 AND id = ANY($4::uuid[])`,
              [ctx.orgId, winnerId, loserId, matchingProposalIds],
            );
            repointed.repointed_cadence_proposal_ids = matchingProposalIds;
          }
          if (mismatchedProposalIds.length > 0) {
            await client.query(
              `UPDATE public.crm_agent_proposals
               SET status = 'expired',
                   decline_reason = 'record_merge_recipient_changed',
                   updated_at = now()
               WHERE org_id = $1 AND id = ANY($2::uuid[])`,
              [ctx.orgId, mismatchedProposalIds],
            );
          }
        }

        if (runsToPause.length > 0) {
          const pauseIds = runsToPause.map((r) => r.id);
          await client.query(
            `UPDATE public.crm_cadence_runs
             SET status = 'paused',
                 stopped_reason = 'record_merge_duplicate_cadence',
                 updated_at = now()
             WHERE person_id = $1 AND id = ANY($2::uuid[])`,
            [loserId, pauseIds],
          );
          await client.query(
            `UPDATE public.crm_agent_proposals
             SET status = 'expired',
                 decline_reason = 'record_merge_duplicate_cadence',
                 updated_at = now()
             WHERE org_id = $1
               AND status = 'pending'
               AND kind = 'cadence_send'
               AND person_id = $2
               AND (payload_json ->> 'cadence_run_id') = ANY($3::text[])`,
            [ctx.orgId, loserId, pauseIds],
          );
          repointed.paused_duplicate_cadence_runs = runsToPause;
        }
      }
    }

    // 5. Archive loser FIRST so unique partial indexes (domain_norm / primary_email_norm) are released before updating winner
    if (stdTable) {
      await client.query(
        `UPDATE public.${stdTable} SET archived_at = now(), updated_at = now() WHERE id = $1`,
        [loserId],
      );
    } else {
      await client.query(
        `UPDATE public.crm_custom_records SET archived_at = now(), updated_at = now() WHERE id = $1`,
        [loserId],
      );
      const delUniqueRes = await client.query<{
        object_id: string;
        field_id: string;
        norm_value: string;
        record_id: string;
      }>(
        `DELETE FROM public.crm_field_unique
         WHERE record_id = $1
         RETURNING object_id, field_id, norm_value, record_id`,
        [loserId],
      );
      repointed.deleted_field_unique_rows = delUniqueRes.rows;
    }

    // 6. Apply winningFields (+ merged person emails/phones/sticky consent) and capture exact winner_updated_at_after
    const appliedFields: string[] = [];
    let winnerUpdatedAtAfterRaw: string;

    if (stdTable) {
      const sets: string[] = [];
      const vals: unknown[] = [];

      const companyCols = new Set([
        'name', 'domain_norm', 'industry', 'arr_cents', 'currency', 'lifecycle_stage', 'owner_id', 'custom_fields',
      ]);
      const personCols = new Set([
        'first_name', 'last_name', 'title', 'primary_email_norm', 'consent_state', 'owner_id', 'company_id', 'custom_fields',
      ]);
      const dealCols = new Set([
        'title', 'amount_cents', 'currency', 'close_date', 'owner_id', 'company_id', 'primary_person_id', 'custom_fields',
      ]);
      const allowedCols =
        objectSlug === 'company' ? companyCols : objectSlug === 'person' ? personCols : dealCols;

      if (winningFields && Object.keys(winningFields).length > 0) {
        for (const [key, rawVal] of Object.entries(winningFields)) {
          if (!allowedCols.has(key)) continue;
          if (objectSlug === 'person' && key === 'consent_state') {
            // Handled below via stickyPersonConsent so 'withdrawn' can never be weakened
            appliedFields.push(key);
            continue;
          }
          let boundVal: unknown = rawVal ?? null;
          if (key === 'domain_norm') boundVal = normalizeDomain(rawVal);
          if (key === 'primary_email_norm') boundVal = normalizeEmail(rawVal);
          if (key === 'custom_fields') {
            const preservedCf = preserveImmutableOriginInCustomFields(winnerRow.custom_fields, rawVal ?? {});
            vals.push(JSON.stringify(preservedCf));
            sets.push(`custom_fields = $${vals.length}::jsonb`);
          } else {
            vals.push(boundVal);
            sets.push(`${key} = $${vals.length}`);
          }
          appliedFields.push(key);
        }
      }

      if (objectSlug === 'person') {
        if (mergedPersonEmails !== null) {
          vals.push(JSON.stringify(mergedPersonEmails));
          sets.push(`emails_json = $${vals.length}::jsonb`);
        }
        if (mergedPersonPhones !== null) {
          vals.push(JSON.stringify(mergedPersonPhones));
          sets.push(`phones_json = $${vals.length}::jsonb`);
        }
        if (stickyPersonConsent !== null) {
          vals.push(stickyPersonConsent);
          sets.push(`consent_state = $${vals.length}`);
        }
      }

      vals.push(winnerId);
      const setClause = sets.length > 0 ? `${sets.join(', ')}, updated_at = now()` : 'updated_at = now()';
      const updWinnerRes = await client.query<{ updated_at_raw: string; primary_email_norm?: string | null }>(
        `UPDATE public.${stdTable}
         SET ${setClause}
         WHERE id = $${vals.length}
         RETURNING updated_at::text AS updated_at_raw${objectSlug === 'person' ? ', primary_email_norm' : ''}`,
        vals,
      );
      winnerUpdatedAtAfterRaw = updWinnerRes.rows[0]!.updated_at_raw;

      if (objectSlug === 'company') {
        const arrSynced = await syncCompaniesArrFromSubscriptionsTx(client, [winnerId, loserId], {
          includeArchived: true,
          preserveManualWhenNoSubscriptions: true,
          forceZeroCompanyIds: repointed.subscription_company_ids.length > 0 ? [loserId] : [],
        });
        if (arrSynced.some((row) => row.company_id === winnerId && row.updated)) {
          const tsRes = await client.query<{ updated_at_raw: string }>(
            `SELECT updated_at::text AS updated_at_raw FROM public.crm_companies WHERE id = $1`,
            [winnerId],
          );
          if (tsRes.rows[0]) {
            winnerUpdatedAtAfterRaw = tsRes.rows[0].updated_at_raw;
          }
        }
      }

      if (objectSlug === 'person' && winningFields?.primary_email_norm !== undefined) {
        const nextPrimary = normalizeEmail(updWinnerRes.rows[0]!.primary_email_norm);
        const prevPrimary = normalizeEmail(winnerRow.primary_email_norm);
        if (nextPrimary && nextPrimary !== prevPrimary) {
          await syncContactEmailIdentitiesTx(client, ctx.orgId, [
            {
              personId: winnerId,
              primaryEmail: nextPrimary,
              previousPrimaryEmail: prevPrimary,
              secondaryEmails: mergedPersonEmails?.filter((e) => e !== nextPrimary) ?? [],
              source: 'record_merge',
            },
          ]);
        }
      }
    } else {
      const sets: string[] = [];
      const vals: unknown[] = [];
      let nextCustomValues: Record<string, unknown> | null = null;
      if (winningFields && Object.keys(winningFields).length > 0) {
        if (typeof winningFields.display_name === 'string') {
          vals.push(winningFields.display_name);
          sets.push(`display_name = $${vals.length}`);
          appliedFields.push('display_name');
        }
        if (winningFields.owner_id !== undefined) {
          vals.push(winningFields.owner_id ?? null);
          sets.push(`owner_id = $${vals.length}`);
          appliedFields.push('owner_id');
        }
        if (winningFields.values_json && typeof winningFields.values_json === 'object' && !Array.isArray(winningFields.values_json)) {
          nextCustomValues = winningFields.values_json as Record<string, unknown>;
          vals.push(JSON.stringify(nextCustomValues));
          sets.push(`values_json = $${vals.length}::jsonb`);
          appliedFields.push('values_json');
        }
      }
      vals.push(winnerId);
      const setClause = sets.length > 0 ? `${sets.join(', ')}, updated_at = now()` : 'updated_at = now()';
      const updCustomRes = await client.query<{ updated_at_raw: string }>(
        `UPDATE public.crm_custom_records
         SET ${setClause}
         WHERE id = $${vals.length}
         RETURNING updated_at::text AS updated_at_raw`,
        vals,
      );
      winnerUpdatedAtAfterRaw = updCustomRes.rows[0]!.updated_at_raw;

      if (nextCustomValues !== null) {
        try {
          await syncCustomFieldIndexes(client, ctx.orgId, meta, winnerId, nextCustomValues);
        } catch (err) {
          const pgErr = err as { code?: string; constraint?: string };
          if (pgErr?.code === '23505') {
            throw new CrmDomainError(
              409,
              'DUPLICATE_VALUE',
              `Cannot apply winning custom field values because another active record claims a unique value (${pgErr.constraint ?? 'unique_violation'})`,
            );
          }
          throw err;
        }
      }
    }

    // 7. Record redirect tombstone
    await client.query(
      `INSERT INTO public.crm_record_redirects
         (org_id, object_slug, merged_from_id, merged_into_id, reason, merged_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (org_id, object_slug, merged_from_id)
       DO UPDATE SET
         merged_into_id = EXCLUDED.merged_into_id,
         reason = EXCLUDED.reason,
         merged_by = EXCLUDED.merged_by,
         merged_at = now()`,
      [ctx.orgId, objectSlug, loserId, winnerId, reason ?? null, ctx.actorId],
    );

    // 8. Persist reversible merge snapshot
    const snapRes = await client.query<{ id: string; merged_at: Date }>(
      `INSERT INTO public.crm_record_merge_snapshots
         (org_id, object_slug, winner_id, loser_id, status, reason,
          winner_before_json, loser_before_json, winner_updated_at_after,
          applied_fields_json, repointed_json, merged_by)
       VALUES ($1, $2, $3, $4, 'applied', $5, $6::jsonb, $7::jsonb, $8::timestamptz, $9::jsonb, $10::jsonb, $11)
       RETURNING id, merged_at`,
      [
        ctx.orgId,
        objectSlug,
        winnerId,
        loserId,
        reason ?? null,
        JSON.stringify(winnerBefore),
        JSON.stringify(loserBefore),
        winnerUpdatedAtAfterRaw,
        JSON.stringify(appliedFields),
        JSON.stringify(repointed),
        ctx.actorId,
      ],
    );
    const mergeId = snapRes.rows[0]!.id;
    const mergedAtIso = toIsoString(snapRes.rows[0]!.merged_at);

    // 9. Append audit event
    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
       VALUES ($1, $2, $3, 'record.merged', $4, $5, $6, $7, $8::jsonb)`,
      [
        ctx.orgId,
        objectSlug,
        winnerId,
        ctx.sourceKind,
        ctx.actorKind,
        ctx.actorId,
        ctx.ledgerReceiptId ?? null,
        JSON.stringify({
          merge_id: mergeId,
          merged_from_id: loserId,
          reason: reason ?? null,
          applied_fields: appliedFields,
        }),
      ],
    );

    return {
      merge_id: mergeId,
      winnerId,
      loserId,
      redirectRecorded: true,
      appliedFields,
      undoable: true,
      merged_at: mergedAtIso,
      repointed: {
        activities: repointed.activity_ids.length,
        tasks: repointed.task_ids.length,
        links_repointed:
          repointed.record_links_source_ids.length + repointed.record_links_target_ids.length,
        links_archived_duplicates: repointed.deleted_duplicate_links.length,
        list_entries_repointed: repointed.list_entry_ids.length,
        list_entries_archived_duplicates: repointed.deleted_duplicate_list_entries.length,
        people: repointed.people_company_ids.length,
        deals: repointed.deal_company_ids.length + repointed.deal_primary_person_ids.length,
        subscriptions:
          repointed.subscription_company_ids.length +
          repointed.subscription_primary_person_ids.length,
        email_identities:
          repointed.moved_email_identities.length +
          repointed.deleted_duplicate_email_identities.length,
        ...(objectSlug === 'person'
          ? {
              cadence_runs_repointed: repointed.repointed_cadence_runs?.length ?? 0,
              cadence_runs_paused_duplicates: repointed.paused_duplicate_cadence_runs?.length ?? 0,
            }
          : {}),
      },
    };
  });
}

export async function getMergeSurvivorRow(
  pool: Pool,
  ctx: ActorContext,
  objectSlug: string,
  recordId: string,
): Promise<Record<string, unknown> | null> {
  if (!UUID_RE.test(recordId)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid record_id UUID '${recordId}'`);
  }
  const stdTable = resolveStandardTable(objectSlug);
  if (stdTable) {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      pool,
      ctx.orgId,
      `SELECT id, owner_id, team_id, visibility_scope, archived_at
       FROM public.${stdTable}
       WHERE id = $1`,
      [recordId],
    );
    return res.rows[0] ?? null;
  }
  const res = await withOrgReadQuery<Record<string, unknown>>(
    pool,
    ctx.orgId,
    `SELECT cr.id, cr.owner_id, cr.team_id, cr.visibility_scope, cr.archived_at
     FROM public.crm_custom_records cr
     JOIN public.crm_object_definitions od
       ON od.org_id = cr.org_id AND od.id = cr.object_id AND od.slug = $1
     WHERE cr.id = $2`,
    [objectSlug, recordId],
  );
  return res.rows[0] ?? null;
}

export async function getMergeSnapshotById(
  pool: Pool,
  ctx: ActorContext,
  mergeId: string,
): Promise<MergeSnapshotRecord> {
  if (!UUID_RE.test(mergeId)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid merge snapshot UUID '${mergeId}'`);
  }
  const res = await withOrgReadQuery<Record<string, unknown>>(
    pool,
    ctx.orgId,
    `SELECT * FROM public.crm_record_merge_snapshots WHERE id = $1`,
    [mergeId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new CrmDomainError(404, 'MERGE_SNAPSHOT_NOT_FOUND', `Merge snapshot '${mergeId}' not found`);
  }
  return hydrateMergeSnapshotRow(row);
}

export async function listMergeSnapshots(
  pool: Pool,
  ctx: ActorContext,
  opts: ListMergeSnapshotsOptions = {},
): Promise<MergeSnapshotRecord[]> {
  const params: unknown[] = [];
  const clauses: string[] = [];

  if (opts.objectSlug) {
    const slug = opts.objectSlug.trim();
    if (!SLUG_RE.test(slug)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid object_slug '${opts.objectSlug}'`);
    }
    params.push(slug);
    clauses.push(`object_slug = $${params.length}`);
  }
  if (opts.recordId) {
    if (!UUID_RE.test(opts.recordId)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid record_id UUID '${opts.recordId}'`);
    }
    params.push(opts.recordId);
    clauses.push(`(winner_id = $${params.length} OR loser_id = $${params.length})`);
  }
  if (opts.status) {
    if (opts.status !== 'applied' && opts.status !== 'undone') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid merge status '${String(opts.status)}'`);
    }
    params.push(opts.status);
    clauses.push(`status = $${params.length}`);
  }

  const limit = Math.min(Math.max(Number(opts.limit ?? 50), 1), 100);
  params.push(limit);

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await withOrgReadQuery<Record<string, unknown>>(
    pool,
    ctx.orgId,
    `SELECT * FROM public.crm_record_merge_snapshots
     ${whereSql}
     ORDER BY merged_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return res.rows.map(hydrateMergeSnapshotRow);
}

export async function undoRecordMerge(
  pool: Pool,
  ctx: ActorContext,
  mergeId: string,
  opts: UndoRecordMergeOptions = {},
): Promise<UndoRecordMergeResult> {
  if (!UUID_RE.test(mergeId)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid merge snapshot UUID '${mergeId}'`);
  }
  const force = Boolean(opts.force);
  const warrantActionId = opts.warrantActionId?.trim() || null;
  const warrantInputDigest = opts.warrantInputDigest?.trim() || null;

  return withOrgTx(pool, ctx.orgId, async (client) => {
    // 1. Lock snapshot FOR UPDATE
    const snapRes = await client.query<Record<string, unknown>>(
      `SELECT *, winner_updated_at_after::text AS winner_updated_at_after_raw
       FROM public.crm_record_merge_snapshots
       WHERE id = $1
       FOR UPDATE`,
      [mergeId],
    );
    const snapRow = snapRes.rows[0];
    if (!snapRow) {
      throw new CrmDomainError(404, 'MERGE_SNAPSHOT_NOT_FOUND', `Merge snapshot '${mergeId}' not found`);
    }

    const repointed = (snapRow.repointed_json ?? {}) as Partial<RepointedManifest>;
    if (String(snapRow.status) === 'undone') {
      const digestMatches =
        !warrantInputDigest ||
        !repointed._undo_warrant_input_digest ||
        repointed._undo_warrant_input_digest === warrantInputDigest;
      if (
        warrantActionId &&
        repointed._undo_warrant_action_id === warrantActionId &&
        digestMatches &&
        repointed._undo_result
      ) {
        return { ...repointed._undo_result, already_undone: true };
      }
      throw new CrmDomainError(
        409,
        'MERGE_ALREADY_UNDONE',
        `Merge '${mergeId}' has already been undone`,
        {
          merge_id: mergeId,
          undone_at: toNullableIsoString(snapRow.undone_at),
          undone_by: snapRow.undone_by ?? null,
        },
      );
    }

    const objectSlug = String(snapRow.object_slug);
    const winnerId = String(snapRow.winner_id);
    const loserId = String(snapRow.loser_id);
    const winnerBefore = (snapRow.winner_before_json ?? {}) as Record<string, unknown>;
    const loserBefore = (snapRow.loser_before_json ?? {}) as Record<string, unknown>;
    const winnerUpdatedAtAfterRaw = String(snapRow.winner_updated_at_after_raw);

    const meta = await loadObjectMeta(client, objectSlug);
    if (!meta) {
      throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);
    }

    // 2. Lock BOTH winner and loser rows FOR UPDATE in deterministic ascending UUID order
    const orderedIds = winnerId < loserId ? [winnerId, loserId] : [loserId, winnerId];
    const stdTable = resolveStandardTable(objectSlug);
    let lockedRows: Record<string, unknown>[];
    if (stdTable) {
      const res = await client.query<Record<string, unknown>>(
        `SELECT *, (updated_at > $2::timestamptz) AS modified_after_merge
         FROM public.${stdTable}
         WHERE id = ANY($1::uuid[])
         ORDER BY id ASC
         FOR UPDATE`,
        [orderedIds, winnerUpdatedAtAfterRaw],
      );
      lockedRows = res.rows;
    } else if (meta.kind === 'custom' && meta.objectId) {
      const res = await client.query<Record<string, unknown>>(
        `SELECT *, (updated_at > $3::timestamptz) AS modified_after_merge
         FROM public.crm_custom_records
         WHERE object_id = $1 AND id = ANY($2::uuid[])
         ORDER BY id ASC
         FOR UPDATE`,
        [meta.objectId, orderedIds, winnerUpdatedAtAfterRaw],
      );
      lockedRows = res.rows;
    } else {
      throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unsupported object '${objectSlug}' for merge undo`);
    }

    const winnerNow = lockedRows.find((r) => String(r.id) === winnerId);
    const loserNow = lockedRows.find((r) => String(r.id) === loserId);
    if (!winnerNow || !loserNow) {
      throw new CrmDomainError(
        409,
        'MERGE_UNDO_CONFLICT',
        'Cannot undo merge because winner or loser record no longer exists',
        { merge_id: mergeId, winner_id: winnerId, loser_id: loserId },
      );
    }

    opts.assertWinnerInScope?.(winnerNow);

    if (winnerNow.archived_at != null) {
      throw new CrmDomainError(
        409,
        'MERGE_UNDO_CONFLICT',
        'Cannot undo merge because the survivor record was subsequently archived or merged into another record. Undo the later merge or restore the survivor first.',
        {
          merge_id: mergeId,
          object_slug: objectSlug,
          winner_id: winnerId,
          loser_id: loserId,
          winner_archived_at: toIsoString(winnerNow.archived_at),
          force_blocked: true,
        },
      );
    }

    // 3. Conflict guard if winner was edited after the merge
    const conflicts: string[] = [];
    const winnerModifiedAfterMerge = Boolean(winnerNow.modified_after_merge);
    if (winnerModifiedAfterMerge && !force) {
      throw new CrmDomainError(
        409,
        'MERGE_UNDO_CONFLICT',
        'Winner record was modified after this merge. Pass force: true to overwrite post-merge changes and restore both records.',
        {
          merge_id: mergeId,
          object_slug: objectSlug,
          winner_id: winnerId,
          loser_id: loserId,
          winner_updated_at_after: toIsoString(snapRow.winner_updated_at_after),
          current_winner_updated_at: toIsoString(winnerNow.updated_at),
        },
      );
    }
    if (winnerModifiedAfterMerge && force) {
      conflicts.push('winner_modified_post_merge_forced');
    }

    // 4. Restore winner FIRST (frees unique domain/email indexes) then unarchive & restore loser.
    //    HARD COMPLIANCE INVARIANT: NEVER weaken consent_state = 'withdrawn' and NEVER delete crm_email_suppressions.
    try {
      if (objectSlug === 'company') {
        await client.query(
          `UPDATE public.crm_companies
           SET name = $2, domain_norm = $3, parent_company_id = $4, industry = $5,
               arr_cents = $6, currency = $7, owner_id = $8, team_id = $9,
               visibility_scope = $10, lifecycle_stage = $11, commerce_company_id = $12,
               cdp_account_id = $13, external_refs = $14::jsonb, custom_fields = $15::jsonb,
               updated_at = now()
           WHERE id = $1`,
          [
            winnerId,
            String(winnerBefore.name ?? winnerNow.name),
            winnerBefore.domain_norm ?? null,
            winnerBefore.parent_company_id ?? null,
            winnerBefore.industry ?? null,
            winnerBefore.arr_cents ?? null,
            String(winnerBefore.currency ?? 'USD'),
            winnerBefore.owner_id ?? null,
            winnerBefore.team_id ?? null,
            String(winnerBefore.visibility_scope ?? 'org'),
            String(winnerBefore.lifecycle_stage ?? 'prospect'),
            winnerBefore.commerce_company_id ?? null,
            winnerBefore.cdp_account_id ?? null,
            JSON.stringify(winnerBefore.external_refs ?? {}),
            JSON.stringify(winnerBefore.custom_fields ?? {}),
          ],
        );

        await client.query(
          `UPDATE public.crm_companies
           SET name = $2, domain_norm = $3, parent_company_id = $4, industry = $5,
               arr_cents = $6, currency = $7, owner_id = $8, team_id = $9,
               visibility_scope = $10, lifecycle_stage = $11, commerce_company_id = $12,
               cdp_account_id = $13, external_refs = $14::jsonb, custom_fields = $15::jsonb,
               archived_at = NULL, updated_at = now()
           WHERE id = $1`,
          [
            loserId,
            String(loserBefore.name ?? loserNow.name),
            loserBefore.domain_norm ?? null,
            loserBefore.parent_company_id ?? null,
            loserBefore.industry ?? null,
            loserBefore.arr_cents ?? null,
            String(loserBefore.currency ?? 'USD'),
            loserBefore.owner_id ?? null,
            loserBefore.team_id ?? null,
            String(loserBefore.visibility_scope ?? 'org'),
            String(loserBefore.lifecycle_stage ?? 'prospect'),
            loserBefore.commerce_company_id ?? null,
            loserBefore.cdp_account_id ?? null,
            JSON.stringify(loserBefore.external_refs ?? {}),
            JSON.stringify(loserBefore.custom_fields ?? {}),
          ],
        );
      } else if (objectSlug === 'person') {
        const winnerBeforeEmails = extractPersonEmailIdentities(winnerBefore).allEmails;
        const loserBeforeEmails = extractPersonEmailIdentities(loserBefore).allEmails;
        const allRestoreEmails = [...new Set([...winnerBeforeEmails, ...loserBeforeEmails])];
        const suppressedSet =
          allRestoreEmails.length > 0
            ? await findSuppressedEmailsTx(client, allRestoreEmails)
            : new Set<string>();

        const winnerHasSuppressed = winnerBeforeEmails.some((e) => suppressedSet.has(e));
        const loserHasSuppressed = loserBeforeEmails.some((e) => suppressedSet.has(e));

        const restoredWinnerConsent =
          String(winnerNow.consent_state ?? '') === 'withdrawn' ||
          String(winnerBefore.consent_state ?? '') === 'withdrawn' ||
          winnerHasSuppressed
            ? 'withdrawn'
            : String(winnerBefore.consent_state ?? 'unknown');

        const restoredLoserConsent =
          String(winnerNow.consent_state ?? '') === 'withdrawn' ||
          String(loserNow.consent_state ?? '') === 'withdrawn' ||
          String(loserBefore.consent_state ?? '') === 'withdrawn' ||
          loserHasSuppressed
            ? 'withdrawn'
            : String(loserBefore.consent_state ?? 'unknown');

        await client.query(
          `UPDATE public.crm_people
           SET first_name = $2, last_name = $3, primary_email_norm = $4,
               emails_json = $5::jsonb, phones_json = $6::jsonb, title = $7,
               linkedin_url_norm = $8, company_id = $9, owner_id = $10, team_id = $11,
               visibility_scope = $12, relationship_score = $13, cdp_profile_id = $14,
               helpdesk_contact_id = $15, consent_state = $16, custom_fields = $17::jsonb,
               updated_at = now()
           WHERE id = $1`,
          [
            winnerId,
            winnerBefore.first_name ?? null,
            winnerBefore.last_name ?? null,
            winnerBefore.primary_email_norm ?? null,
            JSON.stringify(Array.isArray(winnerBefore.emails_json) ? winnerBefore.emails_json : []),
            JSON.stringify(Array.isArray(winnerBefore.phones_json) ? winnerBefore.phones_json : []),
            winnerBefore.title ?? null,
            winnerBefore.linkedin_url_norm ?? null,
            winnerBefore.company_id ?? null,
            winnerBefore.owner_id ?? null,
            winnerBefore.team_id ?? null,
            String(winnerBefore.visibility_scope ?? 'org'),
            Number(winnerBefore.relationship_score ?? 0),
            winnerBefore.cdp_profile_id ?? null,
            winnerBefore.helpdesk_contact_id ?? null,
            restoredWinnerConsent,
            JSON.stringify(winnerBefore.custom_fields ?? {}),
          ],
        );

        await client.query(
          `UPDATE public.crm_people
           SET first_name = $2, last_name = $3, primary_email_norm = $4,
               emails_json = $5::jsonb, phones_json = $6::jsonb, title = $7,
               linkedin_url_norm = $8, company_id = $9, owner_id = $10, team_id = $11,
               visibility_scope = $12, relationship_score = $13, cdp_profile_id = $14,
               helpdesk_contact_id = $15, consent_state = $16, custom_fields = $17::jsonb,
               archived_at = NULL, updated_at = now()
           WHERE id = $1`,
          [
            loserId,
            loserBefore.first_name ?? null,
            loserBefore.last_name ?? null,
            loserBefore.primary_email_norm ?? null,
            JSON.stringify(Array.isArray(loserBefore.emails_json) ? loserBefore.emails_json : []),
            JSON.stringify(Array.isArray(loserBefore.phones_json) ? loserBefore.phones_json : []),
            loserBefore.title ?? null,
            loserBefore.linkedin_url_norm ?? null,
            loserBefore.company_id ?? null,
            loserBefore.owner_id ?? null,
            loserBefore.team_id ?? null,
            String(loserBefore.visibility_scope ?? 'org'),
            Number(loserBefore.relationship_score ?? 0),
            loserBefore.cdp_profile_id ?? null,
            loserBefore.helpdesk_contact_id ?? null,
            restoredLoserConsent,
            JSON.stringify(loserBefore.custom_fields ?? {}),
          ],
        );

        const withdrawnRestoredIds: string[] = [];
        if (restoredWinnerConsent === 'withdrawn') withdrawnRestoredIds.push(winnerId);
        if (restoredLoserConsent === 'withdrawn') withdrawnRestoredIds.push(loserId);
        if (withdrawnRestoredIds.length > 0) {
          const withdrawnEmails = [
            ...(restoredWinnerConsent === 'withdrawn' ? winnerBeforeEmails : []),
            ...(restoredLoserConsent === 'withdrawn' ? loserBeforeEmails : []),
          ];
          if (withdrawnEmails.length > 0) {
            await suppressAllPersonEmailsTx(client, ctx.orgId, withdrawnRestoredIds, {
              reason: 'consent_withdrawn',
              provenance: 'record_merge_undo',
              extraEmails: withdrawnEmails,
            });
          }
          await client.query(
            `UPDATE public.crm_agent_proposals
             SET status = 'expired', updated_at = now()
             WHERE org_id = $1 AND person_id = ANY($2::uuid[]) AND status = 'pending'
               AND (kind IN ('reply_response', 'cadence_send') OR payload_json ? 'from_email')`,
            [ctx.orgId, withdrawnRestoredIds],
          );
          await client.query(
            `UPDATE public.crm_cadence_runs
             SET status = 'stopped_consent',
                 stopped_reason = 'record_merge_consent_withdrawn',
                 updated_at = now()
             WHERE person_id = ANY($1::uuid[]) AND status IN ('active', 'paused')`,
            [withdrawnRestoredIds],
          );
        }
      } else if (objectSlug === 'deal') {
        await client.query(
          `UPDATE public.crm_deals
           SET title = $2, pipeline_slug = $3, stage_slug = $4, status = $5,
               amount_cents = $6, currency = $7, probability_bps = $8, close_date = $9,
               loss_reason_code = $10, company_id = $11, primary_person_id = $12,
               owner_id = $13, team_id = $14, visibility_scope = $15,
               forecast_category = $16, custom_fields = $17::jsonb, updated_at = now()
           WHERE id = $1`,
          [
            winnerId,
            String(winnerBefore.title ?? winnerNow.title),
            String(winnerBefore.pipeline_slug ?? 'sales'),
            String(winnerBefore.stage_slug ?? 'qualification'),
            String(winnerBefore.status ?? 'open'),
            Number(winnerBefore.amount_cents ?? 0),
            String(winnerBefore.currency ?? 'USD'),
            Number(winnerBefore.probability_bps ?? 2500),
            toNullableDateOnly(winnerBefore.close_date),
            winnerBefore.loss_reason_code ?? null,
            winnerBefore.company_id ?? null,
            winnerBefore.primary_person_id ?? null,
            winnerBefore.owner_id ?? null,
            winnerBefore.team_id ?? null,
            String(winnerBefore.visibility_scope ?? 'org'),
            String(winnerBefore.forecast_category ?? 'pipeline'),
            JSON.stringify(winnerBefore.custom_fields ?? {}),
          ],
        );

        await client.query(
          `UPDATE public.crm_deals
           SET title = $2, pipeline_slug = $3, stage_slug = $4, status = $5,
               amount_cents = $6, currency = $7, probability_bps = $8, close_date = $9,
               loss_reason_code = $10, company_id = $11, primary_person_id = $12,
               owner_id = $13, team_id = $14, visibility_scope = $15,
               forecast_category = $16, custom_fields = $17::jsonb,
               archived_at = NULL, updated_at = now()
           WHERE id = $1`,
          [
            loserId,
            String(loserBefore.title ?? loserNow.title),
            String(loserBefore.pipeline_slug ?? 'sales'),
            String(loserBefore.stage_slug ?? 'qualification'),
            String(loserBefore.status ?? 'open'),
            Number(loserBefore.amount_cents ?? 0),
            String(loserBefore.currency ?? 'USD'),
            Number(loserBefore.probability_bps ?? 2500),
            toNullableDateOnly(loserBefore.close_date),
            loserBefore.loss_reason_code ?? null,
            loserBefore.company_id ?? null,
            loserBefore.primary_person_id ?? null,
            loserBefore.owner_id ?? null,
            loserBefore.team_id ?? null,
            String(loserBefore.visibility_scope ?? 'org'),
            String(loserBefore.forecast_category ?? 'pipeline'),
            JSON.stringify(loserBefore.custom_fields ?? {}),
          ],
        );
      } else {
        const winnerBeforeValues =
          winnerBefore.values_json && typeof winnerBefore.values_json === 'object' && !Array.isArray(winnerBefore.values_json)
            ? (winnerBefore.values_json as Record<string, unknown>)
            : {};
        const loserBeforeValues =
          loserBefore.values_json && typeof loserBefore.values_json === 'object' && !Array.isArray(loserBefore.values_json)
            ? (loserBefore.values_json as Record<string, unknown>)
            : {};

        await client.query(
          `UPDATE public.crm_custom_records
           SET display_name = $2, owner_id = $3, team_id = $4, visibility_scope = $5,
               values_json = $6::jsonb, updated_at = now()
           WHERE id = $1`,
          [
            winnerId,
            String(winnerBefore.display_name ?? winnerNow.display_name),
            winnerBefore.owner_id ?? null,
            winnerBefore.team_id ?? null,
            String(winnerBefore.visibility_scope ?? 'org'),
            JSON.stringify(winnerBeforeValues),
          ],
        );

        await client.query(
          `UPDATE public.crm_custom_records
           SET display_name = $2, owner_id = $3, team_id = $4, visibility_scope = $5,
               values_json = $6::jsonb, archived_at = NULL, updated_at = now()
           WHERE id = $1`,
          [
            loserId,
            String(loserBefore.display_name ?? loserNow.display_name),
            loserBefore.owner_id ?? null,
            loserBefore.team_id ?? null,
            String(loserBefore.visibility_scope ?? 'org'),
            JSON.stringify(loserBeforeValues),
          ],
        );

        // Synchronize both crm_field_index and crm_field_unique inside the same transaction
        // (winner first so any unique value temporarily taken from loser is released before restoring loser).
        await syncCustomFieldIndexes(client, ctx.orgId, meta, winnerId, winnerBeforeValues);
        await syncCustomFieldIndexes(client, ctx.orgId, meta, loserId, loserBeforeValues);
      }
    } catch (err) {
      const pgErr = err as { code?: string; constraint?: string; detail?: string };
      if (pgErr?.code === '23505') {
        throw new CrmDomainError(
          409,
          'MERGE_UNDO_CONFLICT',
          `Cannot restore record because another active record now claims a unique identifier (${pgErr.constraint ?? 'unique_violation'})`,
          { merge_id: mergeId, constraint: pgErr.constraint ?? null },
        );
      }
      throw err;
    }

    // 5. Restore EVERY repointed association captured in repointed_json (batched SQL, 0 loops)
    const activityIds = Array.isArray(repointed.activity_ids) ? repointed.activity_ids : [];
    const taskIds = Array.isArray(repointed.task_ids) ? repointed.task_ids : [];
    const linkSourceIds = Array.isArray(repointed.record_links_source_ids) ? repointed.record_links_source_ids : [];
    const linkTargetIds = Array.isArray(repointed.record_links_target_ids) ? repointed.record_links_target_ids : [];
    const deletedLinks = Array.isArray(repointed.deleted_duplicate_links) ? repointed.deleted_duplicate_links : [];
    const listEntryIds = Array.isArray(repointed.list_entry_ids) ? repointed.list_entry_ids : [];
    const deletedListEntries = Array.isArray(repointed.deleted_duplicate_list_entries)
      ? repointed.deleted_duplicate_list_entries
      : [];

    let restoredActivities = 0;
    if (activityIds.length > 0) {
      const res = await client.query(
        `UPDATE public.crm_activities
         SET record_id = $2
         WHERE object_slug = $1 AND record_id = $3 AND id = ANY($4::uuid[])`,
        [objectSlug, loserId, winnerId, activityIds],
      );
      restoredActivities = res.rowCount ?? 0;
    }

    let restoredTasks = 0;
    if (taskIds.length > 0) {
      const res = await client.query(
        `UPDATE public.crm_tasks
         SET record_id = $2, updated_at = now()
         WHERE object_slug = $1 AND record_id = $3 AND id = ANY($4::uuid[])`,
        [objectSlug, loserId, winnerId, taskIds],
      );
      restoredTasks = res.rowCount ?? 0;
    }

    let restoredLinksCount = 0;
    if (linkSourceIds.length > 0) {
      const res = await client.query(
        `UPDATE public.crm_record_links
         SET source_record_id = $2
         WHERE source_object_slug = $1 AND source_record_id = $3 AND id = ANY($4::uuid[])`,
        [objectSlug, loserId, winnerId, linkSourceIds],
      );
      restoredLinksCount += res.rowCount ?? 0;
    }
    if (linkTargetIds.length > 0) {
      const res = await client.query(
        `UPDATE public.crm_record_links
         SET target_record_id = $2
         WHERE target_object_slug = $1 AND target_record_id = $3 AND id = ANY($4::uuid[])`,
        [objectSlug, loserId, winnerId, linkTargetIds],
      );
      restoredLinksCount += res.rowCount ?? 0;
    }
    if (deletedLinks.length > 0) {
      const res = await client.query(
        `INSERT INTO public.crm_record_links
           (id, org_id, relation_slug, source_object_slug, source_record_id,
            target_object_slug, target_record_id, role, metadata_json, created_at)
         SELECT u.id, $1, u.relation_slug, u.source_object_slug, u.source_record_id,
                u.target_object_slug, u.target_record_id, u.role, u.metadata_json, u.created_at
         FROM unnest(
           $2::uuid[], $3::text[], $4::text[], $5::uuid[], $6::text[],
           $7::uuid[], $8::text[], $9::jsonb[], $10::timestamptz[]
         ) AS u(id, relation_slug, source_object_slug, source_record_id,
                target_object_slug, target_record_id, role, metadata_json, created_at)
         ON CONFLICT (org_id, relation_slug, source_record_id, target_record_id) DO NOTHING`,
        [
          ctx.orgId,
          deletedLinks.map((l) => l.id),
          deletedLinks.map((l) => l.relation_slug),
          deletedLinks.map((l) => l.source_object_slug),
          deletedLinks.map((l) => l.source_record_id),
          deletedLinks.map((l) => l.target_object_slug),
          deletedLinks.map((l) => l.target_record_id),
          deletedLinks.map((l) => l.role),
          deletedLinks.map((l) => JSON.stringify(l.metadata_json ?? {})),
          deletedLinks.map((l) => l.created_at),
        ],
      );
      restoredLinksCount += res.rowCount ?? 0;
    }

    let restoredListEntries = 0;
    if (listEntryIds.length > 0) {
      const res = await client.query(
        `UPDATE public.crm_list_entries
         SET record_id = $1, updated_at = now()
         WHERE record_id = $2 AND id = ANY($3::uuid[])`,
        [loserId, winnerId, listEntryIds],
      );
      restoredListEntries += res.rowCount ?? 0;
    }
    if (deletedListEntries.length > 0) {
      const res = await client.query(
        `INSERT INTO public.crm_list_entries
           (id, org_id, list_id, record_id, entry_values_json, added_by, created_at, updated_at)
         SELECT u.id, $1, u.list_id, u.record_id, u.entry_values_json, u.added_by, u.created_at, u.updated_at
         FROM unnest(
           $2::uuid[], $3::uuid[], $4::uuid[], $5::jsonb[], $6::text[], $7::timestamptz[], $8::timestamptz[]
         ) AS u(id, list_id, record_id, entry_values_json, added_by, created_at, updated_at)
         ON CONFLICT (org_id, list_id, record_id) DO NOTHING`,
        [
          ctx.orgId,
          deletedListEntries.map((e) => e.id),
          deletedListEntries.map((e) => e.list_id),
          deletedListEntries.map((e) => e.record_id),
          deletedListEntries.map((e) => JSON.stringify(e.entry_values_json ?? {})),
          deletedListEntries.map((e) => e.added_by),
          deletedListEntries.map((e) => e.created_at),
          deletedListEntries.map((e) => e.updated_at),
        ],
      );
      restoredListEntries += res.rowCount ?? 0;
    }

    let restoredPeople = 0;
    let restoredDeals = 0;
    let restoredSubscriptions = 0;
    let restoredEmailIdentities = 0;
    let restoredCadenceRuns = 0;

    if (objectSlug === 'company') {
      const pplIds = Array.isArray(repointed.people_company_ids) ? repointed.people_company_ids : [];
      if (pplIds.length > 0) {
        const res = await client.query(
          `UPDATE public.crm_people SET company_id = $1, updated_at = now() WHERE company_id = $2 AND id = ANY($3::uuid[])`,
          [loserId, winnerId, pplIds],
        );
        restoredPeople = res.rowCount ?? 0;
      }

      const dealIds = Array.isArray(repointed.deal_company_ids) ? repointed.deal_company_ids : [];
      if (dealIds.length > 0) {
        const res = await client.query(
          `UPDATE public.crm_deals SET company_id = $1, updated_at = now() WHERE company_id = $2 AND id = ANY($3::uuid[])`,
          [loserId, winnerId, dealIds],
        );
        restoredDeals = res.rowCount ?? 0;
      }

      const subIds = Array.isArray(repointed.subscription_company_ids) ? repointed.subscription_company_ids : [];
      if (subIds.length > 0) {
        const res = await client.query(
          `UPDATE public.crm_subscriptions SET company_id = $1, updated_at = now() WHERE company_id = $2 AND id = ANY($3::uuid[])`,
          [loserId, winnerId, subIds],
        );
        restoredSubscriptions = res.rowCount ?? 0;
      }

      await syncCompaniesArrFromSubscriptionsTx(client, [winnerId, loserId], {
        includeArchived: false,
        preserveManualWhenNoSubscriptions: true,
        forceZeroCompanyIds:
          subIds.length > 0 && Number(winnerBefore.arr_cents ?? 0) === 0 ? [winnerId] : [],
      });
    } else if (objectSlug === 'person') {
      const dealIds = Array.isArray(repointed.deal_primary_person_ids) ? repointed.deal_primary_person_ids : [];
      if (dealIds.length > 0) {
        const res = await client.query(
          `UPDATE public.crm_deals SET primary_person_id = $1, updated_at = now() WHERE primary_person_id = $2 AND id = ANY($3::uuid[])`,
          [loserId, winnerId, dealIds],
        );
        restoredDeals = res.rowCount ?? 0;
      }

      const subIds = Array.isArray(repointed.subscription_primary_person_ids)
        ? repointed.subscription_primary_person_ids
        : [];
      if (subIds.length > 0) {
        const res = await client.query(
          `UPDATE public.crm_subscriptions SET primary_person_id = $1, updated_at = now() WHERE primary_person_id = $2 AND id = ANY($3::uuid[])`,
          [loserId, winnerId, subIds],
        );
        restoredSubscriptions = res.rowCount ?? 0;
      }

      const addedWinnerEmails = Array.isArray(repointed.added_winner_email_identities)
        ? repointed.added_winner_email_identities
        : [];
      if (addedWinnerEmails.length > 0) {
        await client.query(
          `DELETE FROM public.crm_contact_email_identities
           WHERE person_id = $1 AND email_norm = ANY($2::text[])`,
          [winnerId, addedWinnerEmails],
        );
      }

      const movedIdents = Array.isArray(repointed.moved_email_identities) ? repointed.moved_email_identities : [];
      if (movedIdents.length > 0) {
        await client.query(
          `DELETE FROM public.crm_contact_email_identities
           WHERE person_id = $1 AND email_norm = ANY($2::text[])`,
          [winnerId, movedIdents.map((m) => m.email_norm)],
        );
        const insMoved = await client.query(
          `INSERT INTO public.crm_contact_email_identities
             (org_id, person_id, email_norm, is_primary, source, updated_at)
           SELECT $1, $2, u.email_norm, u.was_primary, u.source, now()
           FROM unnest($3::text[], $4::boolean[], $5::text[]) AS u(email_norm, was_primary, source)
           ON CONFLICT (org_id, person_id, email_norm)
           DO UPDATE SET is_primary = EXCLUDED.is_primary, updated_at = now()`,
          [
            ctx.orgId,
            loserId,
            movedIdents.map((m) => m.email_norm),
            movedIdents.map((m) => m.was_primary),
            movedIdents.map((m) => m.source),
          ],
        );
        restoredEmailIdentities += insMoved.rowCount ?? 0;
      }

      const deletedIdents = Array.isArray(repointed.deleted_duplicate_email_identities)
        ? repointed.deleted_duplicate_email_identities
        : [];
      if (deletedIdents.length > 0) {
        const insDel = await client.query(
          `INSERT INTO public.crm_contact_email_identities
             (org_id, person_id, email_norm, is_primary, source, created_at, updated_at)
           SELECT $1, $2, u.email_norm, u.is_primary, u.source, u.created_at, now()
           FROM unnest($3::text[], $4::boolean[], $5::text[], $6::timestamptz[])
             AS u(email_norm, is_primary, source, created_at)
           ON CONFLICT (org_id, person_id, email_norm) DO NOTHING`,
          [
            ctx.orgId,
            loserId,
            deletedIdents.map((d) => d.email_norm),
            deletedIdents.map((d) => d.is_primary),
            deletedIdents.map((d) => d.source),
            deletedIdents.map((d) => d.created_at),
          ],
        );
        restoredEmailIdentities += insDel.rowCount ?? 0;
      }

      const winnerOrigPrimary = normalizeEmail(winnerBefore.primary_email_norm);
      if (winnerOrigPrimary) {
        await client.query(
          `UPDATE public.crm_contact_email_identities
           SET is_primary = (email_norm = $2), updated_at = now()
           WHERE person_id = $1`,
          [winnerId, winnerOrigPrimary],
        );
      }

      const loserConsentCheckRes = await client.query<{ consent_state: string }>(
        `SELECT consent_state FROM public.crm_people WHERE id = $1`,
        [loserId],
      );
      const loserIsWithdrawn = String(loserConsentCheckRes.rows[0]?.consent_state ?? '') === 'withdrawn';

      const repointedRuns = Array.isArray(repointed.repointed_cadence_runs)
        ? repointed.repointed_cadence_runs
        : [];
      if (repointedRuns.length > 0) {
        const repointRunIds = repointedRuns.map((r) => r.id);
        const res = await client.query(
          `UPDATE public.crm_cadence_runs
           SET person_id = $1,
               status = CASE WHEN $4::boolean AND status IN ('active', 'paused') THEN 'stopped_consent' ELSE status END,
               stopped_reason = CASE WHEN $4::boolean AND status IN ('active', 'paused') THEN 'record_merge_consent_withdrawn' ELSE stopped_reason END,
               updated_at = now()
           WHERE person_id = $2 AND id = ANY($3::uuid[])`,
          [loserId, winnerId, repointRunIds, loserIsWithdrawn],
        );
        restoredCadenceRuns += res.rowCount ?? 0;
      }

      const pausedRuns = Array.isArray(repointed.paused_duplicate_cadence_runs)
        ? repointed.paused_duplicate_cadence_runs
        : [];
      if (pausedRuns.length > 0 && !loserIsWithdrawn) {
        const res = await client.query(
          `UPDATE public.crm_cadence_runs r
           SET person_id = u.person_id,
               status = u.previous_status,
               stopped_reason = u.previous_stopped_reason,
               updated_at = now()
           FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[])
             AS u(id, person_id, previous_status, previous_stopped_reason)
           WHERE r.id = u.id
             AND r.status = 'paused'
             AND r.stopped_reason = 'record_merge_duplicate_cadence'`,
          [
            pausedRuns.map((r) => r.id),
            pausedRuns.map((r) => r.person_id),
            pausedRuns.map((r) => r.previous_status),
            pausedRuns.map((r) => r.previous_stopped_reason),
          ],
        );
        restoredCadenceRuns += res.rowCount ?? 0;
      }

      const repointedPropIds = Array.isArray(repointed.repointed_cadence_proposal_ids)
        ? repointed.repointed_cadence_proposal_ids
        : [];
      if (repointedPropIds.length > 0 && !loserIsWithdrawn) {
        await client.query(
          `UPDATE public.crm_agent_proposals
           SET person_id = $2,
               record_id = CASE WHEN object_slug = 'person' AND record_id = $3 THEN $2 ELSE record_id END,
               payload_json = COALESCE(payload_json, '{}'::jsonb) || jsonb_build_object('person_id', $2::text),
               updated_at = now()
           WHERE org_id = $1 AND status = 'pending' AND id = ANY($4::uuid[])`,
          [ctx.orgId, loserId, winnerId, repointedPropIds],
        );
      }
    } else {
      const deletedUnique = Array.isArray(repointed.deleted_field_unique_rows)
        ? repointed.deleted_field_unique_rows
        : [];
      if (deletedUnique.length > 0) {
        await client.query(
          `INSERT INTO public.crm_field_unique (org_id, object_id, field_id, norm_value, record_id)
           SELECT $1, u.object_id, u.field_id, u.norm_value, u.record_id
           FROM unnest($2::uuid[], $3::uuid[], $4::text[], $5::uuid[])
             AS u(object_id, field_id, norm_value, record_id)
           ON CONFLICT DO NOTHING`,
          [
            ctx.orgId,
            deletedUnique.map((u) => u.object_id),
            deletedUnique.map((u) => u.field_id),
            deletedUnique.map((u) => u.norm_value),
            deletedUnique.map((u) => u.record_id),
          ],
        );
      }
    }

    // 6. Remove redirect tombstone
    await client.query(
      `DELETE FROM public.crm_record_redirects
       WHERE object_slug = $1 AND merged_from_id = $2 AND merged_into_id = $3`,
      [objectSlug, loserId, winnerId],
    );

    const result: UndoRecordMergeResult = {
      snapshot_id: mergeId,
      merge_id: mergeId,
      status: 'undone',
      object_slug: objectSlug,
      winner_id: winnerId,
      loser_id: loserId,
      restored_winner: true,
      restored_loser: true,
      restored_links_count: restoredLinksCount,
      restored_counts: {
        activities: restoredActivities,
        tasks: restoredTasks,
        links: restoredLinksCount,
        list_entries: restoredListEntries,
        people: restoredPeople,
        deals: restoredDeals,
        subscriptions: restoredSubscriptions,
        email_identities: restoredEmailIdentities,
        ...(objectSlug === 'person' ? { cadence_runs: restoredCadenceRuns } : {}),
      },
      compliance_preserved: true,
      already_undone: false,
      conflicts,
    };

    // 7. Mark snapshot undone and record warrantActionId for idempotent replay
    await client.query(
      `UPDATE public.crm_record_merge_snapshots
       SET status = 'undone',
           undone_by = $2,
           undone_at = now(),
           repointed_json = COALESCE(repointed_json, '{}'::jsonb) || $3::jsonb
       WHERE id = $1`,
      [
        mergeId,
        ctx.actorId,
        JSON.stringify({
          _undo_warrant_action_id: warrantActionId,
          _undo_warrant_input_digest: warrantInputDigest,
          _undo_reason: opts.reason ?? null,
          _undo_result: result,
        }),
      ],
    );

    // 8. Append record.merge_undone audit events on both winner and loser in a single batched query
    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
       SELECT $1, $2, u.record_id, 'record.merge_undone', $4, $5, $6, $7, u.changes
       FROM unnest($3::uuid[], $8::jsonb[]) AS u(record_id, changes)`,
      [
        ctx.orgId,
        objectSlug,
        [winnerId, loserId],
        ctx.sourceKind,
        ctx.actorKind,
        ctx.actorId,
        warrantActionId ?? ctx.ledgerReceiptId ?? null,
        [
          JSON.stringify({ merge_id: mergeId, role: 'winner', loser_id: loserId, force, reason: opts.reason ?? null }),
          JSON.stringify({ merge_id: mergeId, role: 'loser', winner_id: winnerId, force, reason: opts.reason ?? null }),
        ],
      ],
    );

    return result;
  });
}

export class CrmListsAndMergesRepository {
  constructor(private readonly pool: Pool) {}

  getListWithSchema(ctx: ActorContext, listSlug: string): Promise<HydratedList> {
    return getListWithSchema(this.pool, ctx, listSlug);
  }

  updateListSchema(
    ctx: ActorContext,
    listSlug: string,
    input: UpdateListSchemaInput,
  ): Promise<HydratedList> {
    return updateListSchema(this.pool, ctx, listSlug, input);
  }

  patchListEntryValues(
    ctx: ActorContext,
    listSlug: string,
    recordId: string,
    patchValues: Record<string, unknown>,
    opts?: { mode?: 'merge' | 'replace' },
  ): Promise<{ list: HydratedList; entry: HydratedListEntry }> {
    return patchListEntryValues(this.pool, ctx, listSlug, recordId, patchValues, opts);
  }

  getHydratedListEntries(
    ctx: ActorContext,
    listSlug: string,
    opts?: ListEntriesQueryOptions,
  ): Promise<{ list: HydratedList; entries: HydratedListEntry[] }> {
    return getHydratedListEntries(this.pool, ctx, listSlug, opts);
  }

  mergeRecordsReversible(
    ctx: ActorContext,
    input: MergeRecordsReversibleInput,
  ): Promise<MergeRecordsReversibleResult> {
    return mergeRecordsReversible(this.pool, ctx, input);
  }

  undoRecordMerge(
    ctx: ActorContext,
    mergeId: string,
    opts?: UndoRecordMergeOptions,
  ): Promise<UndoRecordMergeResult> {
    return undoRecordMerge(this.pool, ctx, mergeId, opts);
  }

  getMergeSnapshotById(ctx: ActorContext, mergeId: string): Promise<MergeSnapshotRecord> {
    return getMergeSnapshotById(this.pool, ctx, mergeId);
  }

  listMergeSnapshots(
    ctx: ActorContext,
    opts?: ListMergeSnapshotsOptions,
  ): Promise<MergeSnapshotRecord[]> {
    return listMergeSnapshots(this.pool, ctx, opts);
  }
}
