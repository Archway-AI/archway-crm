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
  const aliases = DEFAULT_COLUMN_ALIASES[objectSlug] ?? {};
  const mappedHeaders = rawHeaders.map((h) => {
    const norm = normalizeHeader(h);
    return columnMap?.[h] ?? columnMap?.[norm] ?? aliases[norm] ?? norm;
  });

  const rows: Record<string, unknown>[] = [];
  for (let i = 1; i < matrix.length; i++) {
    const cells = matrix[i]!;
    const rec: Record<string, unknown> = {};
    for (let c = 0; c < mappedHeaders.length; c++) {
      const targetField = mappedHeaders[c]!;
      const rawHeader = normalizeHeader(rawHeaders[c] ?? '');
      const val = coerceValue(targetField, rawHeader, cells[c] ?? '');
      if (val !== undefined) {
        rec[targetField] = val;
      }
    }
    if (Object.keys(rec).length > 0) rows.push(rec);
  }

  return { headers: mappedHeaders, rows, rawRowCount: rows.length };
}
