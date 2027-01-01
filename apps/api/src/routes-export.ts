import type { Hono } from 'hono';
import {
  applyReadFieldMask,
  assertObjectAccess,
  boundedFilterNodeSchema,
  collectFilterFields,
  getObjectRule,
  matchesRowScope,
  minorUnitsToMajorString,
  parseNaturalLanguageFilter,
  RbacDeniedError,
  slugSchema,
  type EffectiveRolePolicy,
  type FilterNode,
  type SortSpec,
} from '@archwayai/crm-contracts';
import {
  CrmDomainError,
  type ActorContext,
  type CrmRepository,
} from '@archwayai/crm-db';
import type { CursorSpec } from '@archwayai/crm-kernel-wasm';

type ApiVariables = {
  actor: ActorContext;
  scimScopes?: string[];
};

export const EXPORT_PAGE_SIZE = 200;
export const DEFAULT_MAX_EXPORT_ROWS = 10_000;
export const MAX_EXPORT_ROWS_CAP = 50_000;
export const MAX_EXPORT_BYTES = 25 * 1024 * 1024;
const MAX_SCAN_PAGES = 1_000;

const FIELD_SLUG_RE = /^[a-z][a-z0-9_]{0,62}$/;
const COLUMN_KEY_RE = /^(?:custom:)?[a-z][a-z0-9_]{0,62}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const INTERNAL_EXCLUDED_KEYS = new Set(['org_id', '_sort_val', 'password_hash']);

const NUMERIC_CORE_FIELDS = new Set([
  'arr_cents',
  'amount_cents',
  'total_cents',
  'probability_bps',
  'relationship_score',
  'version_num',
]);

const OBJECTS_WITH_OWNER_ID = new Set(['company', 'person', 'deal']);

export interface ExportColumnSpec {
  key: string;
  fieldSlug: string;
  label: string;
  money: boolean;
}

export interface ParsedCsvExportRequest {
  filter: FilterNode | null;
  search: string;
  sort: SortSpec | null;
  columns: ExportColumnSpec[] | null;
  maxRows: number;
  bom: boolean;
}

const DEFAULT_COLUMNS_BY_OBJECT: Readonly<Record<string, readonly ExportColumnSpec[]>> = {
  company: [
    { key: 'id', fieldSlug: 'id', label: 'id', money: false },
    { key: 'name', fieldSlug: 'name', label: 'name', money: false },
    { key: 'domain_norm', fieldSlug: 'domain_norm', label: 'domain_norm', money: false },
    { key: 'industry', fieldSlug: 'industry', label: 'industry', money: false },
    { key: 'arr_cents', fieldSlug: 'arr_cents', label: 'arr_cents', money: true },
    { key: 'currency', fieldSlug: 'currency', label: 'currency', money: false },
    { key: 'lifecycle_stage', fieldSlug: 'lifecycle_stage', label: 'lifecycle_stage', money: false },
    { key: 'owner_id', fieldSlug: 'owner_id', label: 'owner_id', money: false },
    { key: 'created_at', fieldSlug: 'created_at', label: 'created_at', money: false },
    { key: 'updated_at', fieldSlug: 'updated_at', label: 'updated_at', money: false },
  ],
  person: [
    { key: 'id', fieldSlug: 'id', label: 'id', money: false },
    { key: 'first_name', fieldSlug: 'first_name', label: 'first_name', money: false },
    { key: 'last_name', fieldSlug: 'last_name', label: 'last_name', money: false },
    { key: 'primary_email_norm', fieldSlug: 'primary_email_norm', label: 'primary_email_norm', money: false },
    { key: 'title', fieldSlug: 'title', label: 'title', money: false },
    { key: 'company_id', fieldSlug: 'company_id', label: 'company_id', money: false },
    { key: 'owner_id', fieldSlug: 'owner_id', label: 'owner_id', money: false },
    { key: 'consent_state', fieldSlug: 'consent_state', label: 'consent_state', money: false },
    { key: 'relationship_score', fieldSlug: 'relationship_score', label: 'relationship_score', money: false },
    { key: 'last_contacted_at', fieldSlug: 'last_contacted_at', label: 'last_contacted_at', money: false },
    { key: 'created_at', fieldSlug: 'created_at', label: 'created_at', money: false },
    { key: 'updated_at', fieldSlug: 'updated_at', label: 'updated_at', money: false },
  ],
  deal: [
    { key: 'id', fieldSlug: 'id', label: 'id', money: false },
    { key: 'title', fieldSlug: 'title', label: 'title', money: false },
    { key: 'pipeline_slug', fieldSlug: 'pipeline_slug', label: 'pipeline_slug', money: false },
    { key: 'stage_slug', fieldSlug: 'stage_slug', label: 'stage_slug', money: false },
    { key: 'status', fieldSlug: 'status', label: 'status', money: false },
    { key: 'amount_cents', fieldSlug: 'amount_cents', label: 'amount_cents', money: true },
    { key: 'currency', fieldSlug: 'currency', label: 'currency', money: false },
    { key: 'probability_bps', fieldSlug: 'probability_bps', label: 'probability_bps', money: false },
    { key: 'close_date', fieldSlug: 'close_date', label: 'close_date', money: false },
    { key: 'company_id', fieldSlug: 'company_id', label: 'company_id', money: false },
    { key: 'primary_person_id', fieldSlug: 'primary_person_id', label: 'primary_person_id', money: false },
    { key: 'owner_id', fieldSlug: 'owner_id', label: 'owner_id', money: false },
    { key: 'created_at', fieldSlug: 'created_at', label: 'created_at', money: false },
    { key: 'updated_at', fieldSlug: 'updated_at', label: 'updated_at', money: false },
  ],
  quote: [
    { key: 'id', fieldSlug: 'id', label: 'id', money: false },
    { key: 'deal_id', fieldSlug: 'deal_id', label: 'deal_id', money: false },
    { key: 'version_num', fieldSlug: 'version_num', label: 'version_num', money: false },
    { key: 'title', fieldSlug: 'title', label: 'title', money: false },
    { key: 'status', fieldSlug: 'status', label: 'status', money: false },
    { key: 'total_cents', fieldSlug: 'total_cents', label: 'total_cents', money: true },
    { key: 'currency', fieldSlug: 'currency', label: 'currency', money: false },
    { key: 'expires_at', fieldSlug: 'expires_at', label: 'expires_at', money: false },
    { key: 'created_at', fieldSlug: 'created_at', label: 'created_at', money: false },
  ],
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Neutralizes spreadsheet formula injection in a CSV cell after stripping leading
 * non-whitespace ASCII control characters.
 */
export function neutralizeExportCsvCell(raw: string): string {
  const cleaned = raw.replace(/^[\u0000-\u0008\u000B\u000C\u000E-\u001F]+/, '');
  if (/^[=+\-@\t\r]/.test(cleaned) || /^\s+[=+\-@]/.test(cleaned)) {
    return `'${cleaned}`;
  }
  return cleaned;
}

export function quoteExportCsvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function parseCsvExportRequest(rawBody: unknown): ParsedCsvExportRequest {
  if (rawBody === undefined || rawBody === null) {
    return { filter: null, search: '', sort: null, columns: null, maxRows: DEFAULT_MAX_EXPORT_ROWS, bom: false };
  }
  if (!isPlainRecord(rawBody)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'Export request body must be a JSON object');
  }

  const allowedTopKeys = new Set(['filter', 'search', 'sort', 'columns', 'max_rows', 'bom']);
  for (const key of Object.keys(rawBody)) {
    if (!allowedTopKeys.has(key)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', `Unknown export option '${key}'`);
    }
  }

  let filter: FilterNode | null = null;
  if (rawBody.filter !== undefined && rawBody.filter !== null) {
    filter = boundedFilterNodeSchema.parse(rawBody.filter);
  }

  let search = '';
  if (rawBody.search !== undefined && rawBody.search !== null) {
    if (typeof rawBody.search !== 'string') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'search must be a string');
    }
    search = rawBody.search.trim();
    if (search.length > 500) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'search exceeds maximum length of 500 characters');
    }
  }

  let sort: SortSpec | null = null;
  if (rawBody.sort !== undefined && rawBody.sort !== null) {
    if (!isPlainRecord(rawBody.sort)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'sort must be an object with field and dir');
    }
    const field = typeof rawBody.sort.field === 'string' ? rawBody.sort.field.trim() : '';
    const dir = rawBody.sort.dir === undefined ? 'desc' : rawBody.sort.dir;
    if (!FIELD_SLUG_RE.test(field) || FORBIDDEN_KEYS.has(field)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid sort field '${field}'`);
    }
    if (dir !== 'asc' && dir !== 'desc') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "sort.dir must be 'asc' or 'desc'");
    }
    sort = { field, dir };
  }

  let columns: ExportColumnSpec[] | null = null;
  if (rawBody.columns !== undefined && rawBody.columns !== null) {
    if (!Array.isArray(rawBody.columns) || rawBody.columns.length === 0 || rawBody.columns.length > 100) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'columns must be an array of 1 to 100 column specs');
    }
    const parsedCols: ExportColumnSpec[] = [];
    const seenKeys = new Set<string>();
    for (const item of rawBody.columns) {
      let key = '';
      let label: string | undefined;
      let money = false;
      if (typeof item === 'string') {
        key = item.trim();
      } else if (isPlainRecord(item) && typeof item.key === 'string') {
        key = item.key.trim();
        if (item.label !== undefined) {
          if (typeof item.label !== 'string' || item.label.length > 128) {
            throw new CrmDomainError(422, 'INVALID_REQUEST', 'column label must be a string up to 128 chars');
          }
          label = item.label;
        }
        if (item.money !== undefined) {
          if (typeof item.money !== 'boolean') {
            throw new CrmDomainError(422, 'INVALID_REQUEST', 'column money flag must be a boolean');
          }
          money = item.money;
        }
      } else {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'Each column must be a field key string or { key, label?, money? }');
      }

      if (!COLUMN_KEY_RE.test(key)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid column key '${key}'`);
      }
      const fieldSlug = key.startsWith('custom:') ? key.slice(7) : key;
      if (FORBIDDEN_KEYS.has(key) || FORBIDDEN_KEYS.has(fieldSlug)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', `Reserved column key '${key}'`);
      }
      if (INTERNAL_EXCLUDED_KEYS.has(key) || INTERNAL_EXCLUDED_KEYS.has(fieldSlug)) {
        continue;
      }
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      parsedCols.push({
        key,
        fieldSlug,
        label: label ?? key,
        money: money || fieldSlug.endsWith('_cents'),
      });
    }
    columns = parsedCols;
  }

  let maxRows = DEFAULT_MAX_EXPORT_ROWS;
  if (rawBody.max_rows !== undefined && rawBody.max_rows !== null) {
    if (
      typeof rawBody.max_rows !== 'number' ||
      !Number.isInteger(rawBody.max_rows) ||
      rawBody.max_rows < 1 ||
      rawBody.max_rows > MAX_EXPORT_ROWS_CAP
    ) {
      throw new CrmDomainError(
        422,
        'INVALID_REQUEST',
        `max_rows must be an integer between 1 and ${MAX_EXPORT_ROWS_CAP}`,
      );
    }
    maxRows = rawBody.max_rows;
  }

  let bom = false;
  if (rawBody.bom !== undefined && rawBody.bom !== null) {
    if (typeof rawBody.bom !== 'boolean') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'bom must be a boolean');
    }
    bom = rawBody.bom;
  }

  return { filter, search, sort, columns, maxRows, bom };
}

function isColumnConcealed(slug: string, col: ExportColumnSpec, hidden: ReadonlySet<string>): boolean {
  if (hidden.has(col.key) || hidden.has(col.fieldSlug)) return true;
  if (INTERNAL_EXCLUDED_KEYS.has(col.key) || INTERNAL_EXCLUDED_KEYS.has(col.fieldSlug)) return true;
  if (slug === 'company' && col.fieldSlug === 'implied_mrr_cents' && hidden.has('arr_cents')) return true;
  if (slug === 'deal' && col.fieldSlug === 'weighted_cents' && (hidden.has('amount_cents') || hidden.has('probability_bps'))) {
    return true;
  }
  if (
    slug === 'person' &&
    col.fieldSlug === 'name' &&
    hidden.has('first_name') &&
    hidden.has('last_name') &&
    hidden.has('primary_email_norm')
  ) {
    return true;
  }
  return false;
}

function resolveDefaultColumns(
  slug: string,
  customFields: ReadonlyArray<{ slug: string; label?: string; field_type?: string }>,
): ExportColumnSpec[] {
  const base = DEFAULT_COLUMNS_BY_OBJECT[slug];
  if (base) {
    const out: ExportColumnSpec[] = [...base];
    const seen = new Set(out.map((c) => c.fieldSlug));
    for (const f of customFields) {
      if (!f.slug || seen.has(f.slug) || FORBIDDEN_KEYS.has(f.slug)) continue;
      seen.add(f.slug);
      out.push({
        key: `custom:${f.slug}`,
        fieldSlug: f.slug,
        label: f.slug,
        money: f.field_type === 'money',
      });
    }
    return out;
  }

  const out: ExportColumnSpec[] = [
    { key: 'id', fieldSlug: 'id', label: 'id', money: false },
    { key: 'display_name', fieldSlug: 'display_name', label: 'display_name', money: false },
  ];
  const seen = new Set(out.map((c) => c.fieldSlug));
  for (const f of customFields) {
    if (!f.slug || seen.has(f.slug) || FORBIDDEN_KEYS.has(f.slug)) continue;
    seen.add(f.slug);
    out.push({
      key: `custom:${f.slug}`,
      fieldSlug: f.slug,
      label: f.slug,
      money: f.field_type === 'money',
    });
  }
  if (!seen.has('owner_id')) {
    out.push({ key: 'owner_id', fieldSlug: 'owner_id', label: 'owner_id', money: false });
  }
  return out;
}

function readRowExportValue(slug: string, row: Record<string, unknown>, col: ExportColumnSpec): unknown {
  const valuesJson = isPlainRecord(row.values_json) ? row.values_json : {};
  const customFields = isPlainRecord(row.custom_fields) ? row.custom_fields : {};

  if (col.key.startsWith('custom:')) {
    return Object.hasOwn(valuesJson, col.fieldSlug)
      ? valuesJson[col.fieldSlug]
      : customFields[col.fieldSlug];
  }
  if (col.key === 'name' && slug === 'person') {
    const full = `${String(row.first_name ?? '')} ${String(row.last_name ?? '')}`.trim();
    return full || row.primary_email_norm;
  }
  if (col.key === 'name') {
    return row.name ?? row.display_name ?? row.title;
  }
  if (col.key === 'weighted_cents' && slug === 'deal') {
    if (row.amount_cents === null || row.amount_cents === undefined) return null;
    const amount = Number(row.amount_cents);
    const prob = Number(row.probability_bps ?? 0);
    return Number.isFinite(amount) && Number.isFinite(prob) ? Math.round((amount * prob) / 10_000) : null;
  }
  if (col.key === 'implied_mrr_cents' && slug === 'company') {
    if (row.arr_cents === null || row.arr_cents === undefined) return null;
    const arr = Number(row.arr_cents);
    return Number.isFinite(arr) ? Math.round(arr / 12) : null;
  }
  if (Object.hasOwn(row, col.key)) return row[col.key];
  if (Object.hasOwn(valuesJson, col.fieldSlug)) return valuesJson[col.fieldSlug];
  if (Object.hasOwn(customFields, col.fieldSlug)) return customFields[col.fieldSlug];
  return undefined;
}

function formatLocalDateYmd(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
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

export function formatExportCellValue(
  value: unknown,
  col: ExportColumnSpec,
  dateOnlyFields?: ReadonlySet<string>,
  currency?: string | null,
): string {
  if (value === null || value === undefined || value === '') return '';
  if (col.money) {
    const minorUnit = isMinorUnitHeader(col.label);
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
    if (Number.isFinite(cents)) {
      // Columns whose header ends in `_cents` must emit exact integer minor units so
      // re-importing the exported CSV reconciles to the exact minor unit with zero scaling loss.
      // Spreadsheet-friendly display headers (e.g. `amount`, `customer_arr`, `ACV`) emit currency-aware major units.
      if (minorUnit) {
        return String(Math.trunc(cents));
      }
      return minorUnitsToMajorString(cents, currency);
    }
  }
  const isDateOnly = col.fieldSlug === 'close_date' || (dateOnlyFields?.has(col.fieldSlug) ?? false);
  if (value instanceof Date) {
    return isDateOnly ? formatLocalDateYmd(value) : value.toISOString();
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'object') {
    return neutralizeExportCsvCell(JSON.stringify(value));
  }
  const text = String(value);
  if (isDateOnly) {
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : neutralizeExportCsvCell(text.replace(/T.*$/, ''));
  }
  return neutralizeExportCsvCell(text);
}

function normalizeNextCursor(
  cursor: CursorSpec | null,
  sort: SortSpec | null,
  dateOnlyFields: ReadonlySet<string>,
  customNumericFields: ReadonlySet<string>,
): CursorSpec | null {
  if (!cursor || !cursor.record_id) return null;
  let sv: unknown = cursor.sort_value === undefined ? null : cursor.sort_value;
  if (sv instanceof Date) {
    sv = sort && dateOnlyFields.has(sort.field) ? formatLocalDateYmd(sv) : sv.toISOString();
  } else if (
    sort &&
    (NUMERIC_CORE_FIELDS.has(sort.field) || customNumericFields.has(sort.field)) &&
    typeof sv === 'string'
  ) {
    const trimmed = sv.trim();
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (
        Number.isFinite(num) &&
        ((!trimmed.includes('.') && Number.isSafeInteger(num)) ||
          (trimmed.includes('.') && trimmed.length <= 15 && Number(num.toString()) === num))
      ) {
        sv = num;
      }
    }
  }
  return { sort_value: sv, record_id: String(cursor.record_id) };
}

function combineAndFilters(filters: readonly FilterNode[]): FilterNode | null {
  if (filters.length === 0) return null;
  if (filters.length === 1) return filters[0]!;
  return { op: 'and', children: [...filters] };
}

export interface CsvExportRouteDeps {
  repo: CrmRepository;
  resolveActorPolicy: (actor: ActorContext) => Promise<EffectiveRolePolicy>;
  maxExportBytes?: number;
}

export function registerCsvExportRoutes(
  app: Hono<{ Variables: ApiVariables }>,
  deps: CsvExportRouteDeps,
): void {
  app.post('/v1/objects/:slug/export.csv', async (c) => {
    const actor = c.get('actor');
    const slug = slugSchema.parse(c.req.param('slug'));
    const policy = await deps.resolveActorPolicy(actor);
    assertObjectAccess(policy, slug, 'read');

    const rawText = await c.req.text();
    let rawJson: unknown = undefined;
    if (rawText.trim()) {
      try {
        rawJson = JSON.parse(rawText);
      } catch {
        throw new CrmDomainError(400, 'INVALID_JSON', 'Malformed JSON body');
      }
    }
    const req = parseCsvExportRequest(rawJson);

    const meta = await deps.repo.getMetadata(actor.orgId);
    const metaObj = meta.objects.find((o) => o.slug === slug);
    const customFields = Array.isArray(metaObj?.fields)
      ? (metaObj.fields as Array<{ slug: string; label: string; field_type: string }>)
      : [];
    const customNumericFields = new Set(
      customFields
        .filter((f) => f.field_type === 'number' || f.field_type === 'money')
        .map((f) => f.slug),
    );
    const dateOnlyFields = new Set<string>([
      'close_date',
      ...customFields.filter((f) => f.field_type === 'date').map((f) => f.slug),
    ]);
    const isCustomObject = !Object.hasOwn(DEFAULT_COLUMNS_BY_OBJECT, slug);

    // Compile optional search query through deterministic NL -> FilterNode compiler (never raw SQL).
    const filterParts: FilterNode[] = [];
    if (req.filter) filterParts.push(req.filter);
    let effectiveSort: SortSpec | null = req.sort;
    if (req.search) {
      const compiledSearch = parseNaturalLanguageFilter(slug, req.search, { customFields });
      if (compiledSearch.filter) filterParts.push(compiledSearch.filter);
      if (!effectiveSort && compiledSearch.sort) effectiveSort = compiledSearch.sort;
    }
    const combinedUserFilter = combineAndFilters(filterParts);
    if (combinedUserFilter) {
      boundedFilterNodeSchema.parse(combinedUserFilter);
    }

    // Enforce RBAC hidden_fields against filter & sort before querying so hidden values cannot be probed.
    const rule = getObjectRule(policy, slug);
    const hiddenSet = new Set(rule.hidden_fields);
    if (hiddenSet.size > 0) {
      const filterFields = collectFilterFields(combinedUserFilter);
      const probed = [
        ...filterFields,
        ...(effectiveSort ? [effectiveSort.field] : []),
      ].filter((f) => hiddenSet.has(f) || hiddenSet.has(f.replace(/^custom:/, '')));
      if (probed.length > 0) {
        const uniqueProbed = [...new Set(probed)];
        throw new RbacDeniedError(
          'RBAC_FIELD_FORBIDDEN',
          `Role policy hides fields: ${uniqueProbed.join(', ')}`,
          uniqueProbed,
        );
      }
    }

    // Resolve and strip concealed columns from headers and exported cells.
    const candidateColumns = req.columns ?? resolveDefaultColumns(slug, customFields);
    const visibleColumns = candidateColumns.filter((col) => !isColumnConcealed(slug, col, hiddenSet));
    if (visibleColumns.length === 0) {
      throw new RbacDeniedError(
        'RBAC_FIELD_FORBIDDEN',
        `Role policy hides all requested export columns on '${slug}'`,
        candidateColumns.map((col) => col.fieldSlug),
      );
    }

    // Push row_scope into crm-kernel filter when supported (and still enforce matchesRowScope per row).
    const kernelFilterParts: FilterNode[] = combinedUserFilter ? [combinedUserFilter] : [];
    const hasOwnerColumn = OBJECTS_WITH_OWNER_ID.has(slug) || isCustomObject;
    if (hasOwnerColumn && rule.row_scope === 'owned') {
      kernelFilterParts.push({ op: 'eq', field: 'owner_id', value: actor.actorId });
    } else if (hasOwnerColumn && rule.row_scope === 'team') {
      const allowedOwners = [...new Set([actor.actorId, ...(actor.teamIds ?? [])].filter(Boolean))];
      if (allowedOwners.length > 0 && allowedOwners.length <= 100) {
        kernelFilterParts.push({ op: 'in', field: 'owner_id', values: allowedOwners });
      }
    }
    const kernelFilter = combineAndFilters(kernelFilterParts);

    // Default to core UUIDv7 `id DESC` when no explicit sort is requested: preserves
    // reverse-chronological order and works uniformly on both standard and custom objects.
    const querySort: SortSpec = effectiveSort ?? { field: 'id', dir: 'desc' };

    // Collect bounded UTF-8 page chunks before returning so X-Export-Row-Count and
    // X-Export-Truncated response headers are exact, bounded by maxRows, maxExportBytes,
    // and MAX_SCAN_PAGES, then deliver the buffered chunks lazily via ReadableStream.
    const maxExportBytes = deps.maxExportBytes ?? MAX_EXPORT_BYTES;
    const signal = c.req.raw.signal;
    const encoder = new TextEncoder();
    const headerLine = visibleColumns
      .map((col) => quoteExportCsvCell(neutralizeExportCsvCell(col.label)))
      .join(',');
    const headerBytes = encoder.encode(`${req.bom ? '\uFEFF' : ''}${headerLine}`);
    const chunks: Uint8Array[] = [headerBytes];
    let totalBytes = headerBytes.byteLength;

    let cursor: CursorSpec | null = null;
    let lastCursorKey: string | null = null;
    const seenIds = new Set<string>();
    let exportedCount = 0;
    let truncated = false;
    let pagesScanned = 0;

    while (pagesScanned < MAX_SCAN_PAGES) {
      if (signal?.aborted) {
        return new Response(null, { status: 499 });
      }
      pagesScanned += 1;
      const out = await deps.repo.queryRecords(actor, slug, {
        filter: kernelFilter,
        sort: querySort,
        cursor,
        limit: EXPORT_PAGE_SIZE,
      });
      if (signal?.aborted) {
        return new Response(null, { status: 499 });
      }

      const scopedRows = out.rows.filter((row) => {
        const rowId = row.id !== undefined && row.id !== null ? String(row.id) : '';
        if (rowId && seenIds.has(rowId)) return false;
        return matchesRowScope(row, policy, slug, actor.actorId, actor.teamIds ?? []);
      });

      if (exportedCount >= req.maxRows) {
        if (scopedRows.length > 0) {
          truncated = true;
          break;
        }
      } else {
        const remaining = req.maxRows - exportedCount;
        const pageSlice = scopedRows.length > remaining ? scopedRows.slice(0, remaining) : scopedRows;
        if (scopedRows.length > remaining) {
          truncated = true;
        }

        if (pageSlice.length > 0) {
          const batchLines: string[] = [];
          for (const rawRow of pageSlice) {
            const maskedRow = applyReadFieldMask(rawRow, policy, slug);
            const rowCurrency =
              typeof maskedRow.currency === 'string' && maskedRow.currency.trim()
                ? maskedRow.currency.trim()
                : typeof rawRow.currency === 'string' && rawRow.currency.trim()
                  ? rawRow.currency.trim()
                  : undefined;
            const line = visibleColumns
              .map((col) =>
                quoteExportCsvCell(
                  formatExportCellValue(readRowExportValue(slug, maskedRow, col), col, dateOnlyFields, rowCurrency),
                ),
              )
              .join(',');
            const lineByteLength = Buffer.byteLength(line, 'utf8') + 2; // leading \r\n
            if (totalBytes + lineByteLength > maxExportBytes) {
              truncated = true;
              break;
            }
            totalBytes += lineByteLength;
            if (rawRow.id !== undefined && rawRow.id !== null) {
              seenIds.add(String(rawRow.id));
            }
            batchLines.push(line);
          }
          if (batchLines.length > 0) {
            chunks.push(encoder.encode(`\r\n${batchLines.join('\r\n')}`));
            exportedCount += batchLines.length;
          }
        }

        if (truncated) break;
      }

      const nextCursor = normalizeNextCursor(out.nextCursor, querySort, dateOnlyFields, customNumericFields);
      if (!nextCursor) break;
      const nextKey = JSON.stringify([nextCursor.sort_value, nextCursor.record_id]);
      if (nextKey === lastCursorKey) break;
      lastCursorKey = nextKey;
      cursor = nextCursor;
    }

    if (pagesScanned >= MAX_SCAN_PAGES && cursor !== null) {
      truncated = true;
    }

    let chunkIdx = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunkIdx < chunks.length) {
          controller.enqueue(chunks[chunkIdx++]!);
        } else {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${slug}-export.csv"`,
        'x-export-truncated': truncated ? 'true' : 'false',
        'x-export-row-count': String(exportedCount),
        'x-export-limit-rows': String(req.maxRows),
        'x-export-limit-bytes': String(maxExportBytes),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  });
}
