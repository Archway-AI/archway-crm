export interface ParsedCsvResult {
  headers: string[];
  rows: Record<string, unknown>[];
  rawRowCount: number;
}

const DEFAULT_COLUMN_ALIASES: Record<string, Record<string, string>> = {
  company: {
    name: 'name',
    company: 'name',
    company_name: 'name',
    account: 'name',
    account_name: 'name',
    domain: 'domain_norm',
    domain_norm: 'domain_norm',
    website: 'domain_norm',
    url: 'domain_norm',
    industry: 'industry',
    arr: 'arr_cents',
    arr_cents: 'arr_cents',
    annual_revenue: 'arr_cents',
    currency: 'currency',
    owner: 'owner_id',
    owner_id: 'owner_id',
    stage: 'lifecycle_stage',
    lifecycle_stage: 'lifecycle_stage',
  },
  person: {
    first_name: 'first_name',
    firstname: 'first_name',
    first: 'first_name',
    last_name: 'last_name',
    lastname: 'last_name',
    last: 'last_name',
    email: 'primary_email_norm',
    primary_email: 'primary_email_norm',
    primary_email_norm: 'primary_email_norm',
    title: 'title',
    job_title: 'title',
    role: 'title',
    owner: 'owner_id',
    owner_id: 'owner_id',
    relationship_score: 'relationship_score',
  },
  deal: {
    title: 'title',
    deal: 'title',
    deal_name: 'title',
    name: 'title',
    pipeline: 'pipeline_slug',
    pipeline_slug: 'pipeline_slug',
    stage: 'stage_slug',
    stage_slug: 'stage_slug',
    amount: 'amount_cents',
    value: 'amount_cents',
    amount_cents: 'amount_cents',
    currency: 'currency',
    close_date: 'close_date',
    owner: 'owner_id',
    owner_id: 'owner_id',
  },
};

function parseCsvLine(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

function normalizeHeader(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function coerceValue(targetField: string, rawHeader: string, rawVal: string): unknown {
  if (rawVal === '') return undefined;
  if (targetField === 'amount_cents' || targetField === 'arr_cents') {
    const cleaned = rawVal.replace(/[$,\s]/g, '');
    const num = Number(cleaned);
    if (!Number.isFinite(num)) return rawVal;
    // If header explicitly says *_cents, keep integer cents; otherwise treat dollars -> cents
    if (rawHeader.endsWith('_cents')) return Math.round(num);
    return Math.round(num * 100);
  }
  if (targetField === 'relationship_score' || targetField === 'probability_bps') {
    const num = Number(rawVal);
    return Number.isFinite(num) ? Math.round(num) : undefined;
  }
  return rawVal;
}

const STANDARD_OBJECT_COLUMNS: Record<string, ReadonlySet<string>> = {
  company: new Set([
    'name',
    'domain',
    'domain_norm',
    'parent_company_id',
    'industry',
    'arr_cents',
    'currency',
    'owner_id',
    'team_id',
    'visibility_scope',
    'lifecycle_stage',
    'commerce_company_id',
    'cdp_account_id',
    'custom_fields',
  ]),
  person: new Set([
    'first_name',
    'last_name',
    'email',
    'primary_email',
    'primary_email_norm',
    'title',
    'company_id',
    'owner_id',
    'team_id',
    'visibility_scope',
    'relationship_score',
    'cdp_profile_id',
    'consent_state',
    'custom_fields',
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
    'loss_reason_code',
    'company_id',
    'primary_person_id',
    'owner_id',
    'team_id',
    'visibility_scope',
    'store_id',
    'forecast_category',
    'custom_fields',
  ]),
};

const FORBIDDEN_CUSTOM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function parseCsvRecords(
  csvText: string,
  objectSlug: string,
  columnMap?: Record<string, string>,
): ParsedCsvResult {
  const matrix = parseCsvLine(csvText.trim());
  if (matrix.length < 2) {
    return { headers: matrix[0] ?? [], rows: [], rawRowCount: 0 };
  }

  const rawHeaders = matrix[0]!;
  const isRawImport = objectSlug === 'raw_import';
  const aliases = DEFAULT_COLUMN_ALIASES[objectSlug] ?? {};
  const standardCols = STANDARD_OBJECT_COLUMNS[objectSlug];
  const mappedHeaders = rawHeaders.map((h) => {
    const norm = normalizeHeader(h);
    return columnMap?.[h] ?? columnMap?.[norm] ?? aliases[norm] ?? norm;
  });

  const rows: Record<string, unknown>[] = [];
  for (let i = 1; i < matrix.length; i++) {
    const cells = matrix[i]!;
    const rec: Record<string, unknown> = {};
    const customFields: Record<string, unknown> = {};
    for (let c = 0; c < mappedHeaders.length; c++) {
      const targetField = mappedHeaders[c]!;
      const rawHeader = normalizeHeader(rawHeaders[c] ?? '');
      const rawCell = cells[c] ?? '';
      const val = isRawImport
        ? rawCell === ''
          ? undefined
          : rawCell
        : coerceValue(targetField, rawHeader, rawCell);
      if (val === undefined || !targetField) continue;
      if (standardCols) {
        if (targetField === 'custom_fields') {
          if (typeof val === 'string' && val.trim().startsWith('{')) {
            try {
              const parsed = JSON.parse(val) as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
                  if (k && !FORBIDDEN_CUSTOM_KEYS.has(k)) customFields[k] = v;
                }
              }
            } catch {
              // Ignore malformed JSON in explicit custom_fields column
            }
          }
          continue;
        }
        if (targetField.startsWith('custom_fields.')) {
          const cfKey = targetField.slice('custom_fields.'.length);
          if (cfKey && !FORBIDDEN_CUSTOM_KEYS.has(cfKey)) customFields[cfKey] = val;
          continue;
        }
        if (!standardCols.has(targetField)) {
          if (!FORBIDDEN_CUSTOM_KEYS.has(targetField)) customFields[targetField] = val;
          continue;
        }
      }
      if (!FORBIDDEN_CUSTOM_KEYS.has(targetField)) {
        rec[targetField] = val;
      }
    }
    if (Object.keys(customFields).length > 0) {
      rec.custom_fields = customFields;
    }
    if (Object.keys(rec).length > 0) rows.push(rec);
  }

  return { headers: mappedHeaders, rows, rawRowCount: rows.length };
}
