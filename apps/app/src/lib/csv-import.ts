export type CsvImportSource =
  | 'generic'
  | 'hubspot'
  | 'salesforce'
  | 'folk'
  | 'attio'
  | 'apollo';

export interface CsvImportSourceDefinition {
  id: CsvImportSource;
  label: string;
  description: string;
  exportHint: string;
  usesIncumbentMigrator: boolean;
  aliases: Readonly<Record<'company' | 'person' | 'deal', Readonly<Record<string, string>>>>;
}

export const CSV_IMPORT_SOURCES: readonly CsvImportSourceDefinition[] = [
  {
    id: 'generic',
    label: 'Any CSV, columns matched for you',
    description: 'Map spreadsheet columns directly to CRM fields.',
    exportHint:
      'Include a header row with a matching key (website/domain for companies, work email for people, deal name for deals).',
    usesIncumbentMigrator: false,
    aliases: { company: {}, person: {}, deal: {} },
  },
  {
    id: 'hubspot',
    label: 'HubSpot Export CSV',
    description: 'HubSpot Companies, Contacts, or Deals export.',
    exportHint:
      'In HubSpot, open Companies, Contacts, or Deals and choose Actions → Export view as CSV. Record IDs and extra columns are preserved.',
    usesIncumbentMigrator: true,
    aliases: {
      company: {
        'company name': 'name',
        'company domain name': 'domain_norm',
        'annual revenue': 'arr_cents',
        'lifecycle stage': 'lifecycle_stage',
        'company owner': 'owner_id',
      },
      person: {
        email: 'primary_email_norm',
        'first name': 'first_name',
        'last name': 'last_name',
        'job title': 'title',
        'associated company': 'company_name',
        'company name': 'company_name',
        'company domain name': 'domain_norm',
        'contact owner': 'owner_id',
        'phone number': 'phone',
      },
      deal: {
        'deal name': 'title',
        amount: 'amount_cents',
        'deal stage': 'stage_slug',
        pipeline: 'pipeline_slug',
        'close date': 'close_date',
        'deal owner': 'owner_id',
      },
    },
  },
  {
    id: 'salesforce',
    label: 'Salesforce Export CSV',
    description: 'Salesforce Accounts, Contacts, or Opportunities export.',
    exportHint:
      'In Salesforce, export Accounts, Contacts, or Opportunities from Reports or Data Export as CSV.',
    usesIncumbentMigrator: true,
    aliases: {
      company: {
        'account name': 'name',
        website: 'domain_norm',
        industry: 'industry',
        annualrevenue: 'arr_cents',
        'annual revenue': 'arr_cents',
        type: 'lifecycle_stage',
        'account owner': 'owner_id',
      },
      person: {
        email: 'primary_email_norm',
        firstname: 'first_name',
        'first name': 'first_name',
        lastname: 'last_name',
        'last name': 'last_name',
        title: 'title',
        'account name': 'company_name',
        website: 'domain_norm',
        phone: 'phone',
        'contact owner': 'owner_id',
      },
      deal: {
        'opportunity name': 'title',
        amount: 'amount_cents',
        stagename: 'stage_slug',
        stage: 'stage_slug',
        closedate: 'close_date',
        'close date': 'close_date',
        'opportunity owner': 'owner_id',
      },
    },
  },
  {
    id: 'folk',
    label: 'Folk CRM Export CSV',
    description: 'Folk People, Companies, or Deals CSV with groups converted to lists.',
    exportHint:
      'In Folk, open a group or All People / Companies view and choose Export → CSV. Folk groups become curated Archway lists automatically.',
    usesIncumbentMigrator: true,
    aliases: {
      company: {
        name: 'name',
        urls: 'domain_norm',
        'web url': 'domain_norm',
        industry: 'industry',
        status: 'lifecycle_stage',
      },
      person: {
        emails: 'primary_email_norm',
        email: 'primary_email_norm',
        'full name': 'first_name',
        'first name': 'first_name',
        'last name': 'last_name',
        'job title': 'title',
        company: 'company_name',
        'company website': 'domain_norm',
        'linkedin url': 'linkedin_url',
        phone: 'phone',
      },
      deal: {
        name: 'title',
        value: 'amount_cents',
        status: 'stage_slug',
        'close date': 'close_date',
      },
    },
  },
  {
    id: 'attio',
    label: 'Attio Export CSV',
    description: 'Attio Companies, People, or Deals CSV with lists preserved.',
    exportHint:
      'In Attio, open Companies, People, or Deals (or a List view) and choose View settings → Export as CSV. Attio Record IDs, Domains, Primary Email, Deal Value, and Lists map automatically.',
    usesIncumbentMigrator: true,
    aliases: {
      company: {
        name: 'name',
        'record name': 'name',
        'organization name': 'name',
        domains: 'domain_norm',
        'primary domain': 'domain_norm',
        'web url': 'domain_norm',
        categories: 'industry',
        category: 'industry',
        sector: 'industry',
        'estimated arr': 'arr_cents',
        'estimated arr usd': 'arr_cents',
        'customer status': 'lifecycle_stage',
      },
      person: {
        'primary email': 'primary_email_norm',
        'primary email address': 'primary_email_norm',
        'email addresses': 'primary_email_norm',
        'first name': 'first_name',
        'last name': 'last_name',
        'person name': 'first_name',
        'full name': 'first_name',
        'job title': 'title',
        headline: 'title',
        'associated company': 'company_name',
        'primary company': 'company_name',
        'associated company domain': 'domain_norm',
        'primary company domain': 'domain_norm',
        'company domains': 'domain_norm',
        'linkedin url': 'linkedin_url',
        'phone number': 'phone',
      },
      deal: {
        'record name': 'title',
        'deal name': 'title',
        name: 'title',
        'deal stage': 'stage_slug',
        'pipeline stage': 'stage_slug',
        'deal value': 'amount_cents',
        'estimated value': 'amount_cents',
        'deal amount': 'amount_cents',
        'expected close date': 'close_date',
        'target close date': 'close_date',
      },
    },
  },
  {
    id: 'apollo',
    label: 'Apollo.io Export CSV',
    description: 'Apollo Contacts or Accounts CSV export.',
    exportHint:
      'In Apollo, select Contacts or Accounts in Search or Lists and click Export → Export CSV. Keep First Name, Last Name, Email, Title, Company, Website, Annual Revenue, and Apollo Contact Id columns.',
    usesIncumbentMigrator: true,
    aliases: {
      company: {
        company: 'name',
        'company name': 'name',
        website: 'domain_norm',
        'company website': 'domain_norm',
        industry: 'industry',
        'annual revenue': 'arr_cents',
      },
      person: {
        'first name': 'first_name',
        'last name': 'last_name',
        email: 'primary_email_norm',
        title: 'title',
        company: 'company_name',
        'company name': 'company_name',
        'company name for emails': 'company_name',
        website: 'domain_norm',
        'company website': 'domain_norm',
        'person linkedin url': 'linkedin_url',
        'corporate phone': 'phone',
        'work direct phone': 'phone',
        'mobile phone': 'phone',
        'first phone': 'phone',
      },
      deal: {
        'deal name': 'title',
        'opportunity name': 'title',
        name: 'title',
        amount: 'amount_cents',
        stage: 'stage_slug',
        'close date': 'close_date',
      },
    },
  },
];

export function getCsvImportSource(source: CsvImportSource): CsvImportSourceDefinition {
  return CSV_IMPORT_SOURCES.find((item) => item.id === source) ?? CSV_IMPORT_SOURCES[0]!;
}

export interface ParsedCsvPreview {
  headers: string[];
  rows: string[][];
}

export interface CsvTargetField {
  slug: string;
  label: string;
  required?: boolean;
}

export interface CsvCustomFieldMeta {
  slug: string;
  label: string;
  is_unique?: boolean;
  is_required?: boolean;
}

export function getUniqueCustomFields(
  customFields?: readonly CsvCustomFieldMeta[],
): CsvCustomFieldMeta[] {
  return (customFields ?? []).filter((f) => Boolean(f?.slug) && Boolean(f.is_unique));
}

export function resolveCsvUniqueField(
  objectSlug: string,
  customFields?: readonly CsvCustomFieldMeta[],
  selectedUniqueField?: string,
): string | null {
  if (objectSlug === 'company') return 'domain_norm';
  if (objectSlug === 'person') return 'primary_email_norm';
  if (objectSlug === 'deal') return 'title';
  const uniqueFields = getUniqueCustomFields(customFields);
  if (uniqueFields.length === 0) return null;
  if (selectedUniqueField && uniqueFields.some((f) => f.slug === selectedUniqueField)) {
    return selectedUniqueField;
  }
  return uniqueFields[0]!.slug;
}

export const CSV_TARGET_FIELDS: Record<'company' | 'person' | 'deal', readonly CsvTargetField[]> = {
  company: [
    { slug: 'name', label: 'Company Name', required: true },
    { slug: 'domain_norm', label: 'Domain (used to match records)', required: true },
    { slug: 'industry', label: 'Industry' },
    { slug: 'arr_cents', label: 'Annual recurring revenue (USD or cents)' },
    { slug: 'lifecycle_stage', label: 'Lifecycle Stage' },
    { slug: 'owner_id', label: 'Owner ID' },
  ],
  person: [
    { slug: 'primary_email_norm', label: 'Work Email (used to match records)', required: true },
    { slug: 'first_name', label: 'First Name', required: true },
    { slug: 'last_name', label: 'Last Name' },
    { slug: 'title', label: 'Job Title' },
    { slug: 'company_name', label: 'Company Name (lead routing)' },
    { slug: 'domain_norm', label: 'Company Domain (lead routing)' },
    { slug: 'linkedin_url', label: 'LinkedIn Profile URL' },
    { slug: 'phone', label: 'Phone' },
    { slug: 'owner_id', label: 'Owner ID' },
  ],
  deal: [
    { slug: 'title', label: 'Deal Name', required: true },
    { slug: 'amount_cents', label: 'Amount (USD or cents)' },
    { slug: 'stage_slug', label: 'Stage Slug' },
    { slug: 'pipeline_slug', label: 'Pipeline Slug' },
    { slug: 'close_date', label: 'Close Date (YYYY-MM-DD)' },
    { slug: 'owner_id', label: 'Owner ID' },
  ],
};

const ALIAS_MAP: Record<string, Record<string, string>> = {
  company: {
    name: 'name',
    'company name': 'name',
    company: 'name',
    'account name': 'name',
    'record name': 'name',
    'organization name': 'name',
    organization: 'name',
    domain: 'domain_norm',
    domains: 'domain_norm',
    'primary domain': 'domain_norm',
    domain_norm: 'domain_norm',
    'company domain name': 'domain_norm',
    website: 'domain_norm',
    'company website': 'domain_norm',
    'website url': 'domain_norm',
    urls: 'domain_norm',
    'web url': 'domain_norm',
    industry: 'industry',
    categories: 'industry',
    category: 'industry',
    sector: 'industry',
    'annual revenue': 'arr_cents',
    annualrevenue: 'arr_cents',
    arr: 'arr_cents',
    'estimated arr': 'arr_cents',
    'estimated arr usd': 'arr_cents',
    arr_cents: 'arr_cents',
    'lifecycle stage': 'lifecycle_stage',
    lifecycle_stage: 'lifecycle_stage',
    'customer status': 'lifecycle_stage',
    owner: 'owner_id',
    owner_id: 'owner_id',
    'company owner': 'owner_id',
    'account owner': 'owner_id',
  },
  person: {
    email: 'primary_email_norm',
    emails: 'primary_email_norm',
    'work email': 'primary_email_norm',
    'primary email': 'primary_email_norm',
    'primary email address': 'primary_email_norm',
    'email address': 'primary_email_norm',
    'email addresses': 'primary_email_norm',
    primary_email_norm: 'primary_email_norm',
    'first name': 'first_name',
    first_name: 'first_name',
    firstname: 'first_name',
    'last name': 'last_name',
    last_name: 'last_name',
    lastname: 'last_name',
    title: 'title',
    'job title': 'title',
    role: 'title',
    headline: 'title',
    company: 'company_name',
    'company name': 'company_name',
    'company name for emails': 'company_name',
    'associated company': 'company_name',
    'primary company': 'company_name',
    'account name': 'company_name',
    organization: 'company_name',
    domain: 'domain_norm',
    website: 'domain_norm',
    'company website': 'domain_norm',
    'company domain': 'domain_norm',
    'company domains': 'domain_norm',
    'company domain name': 'domain_norm',
    'associated company domain': 'domain_norm',
    'primary company domain': 'domain_norm',
    linkedin: 'linkedin_url',
    'linkedin url': 'linkedin_url',
    'person linkedin url': 'linkedin_url',
    'profile url': 'linkedin_url',
    linkedin_url: 'linkedin_url',
    phone: 'phone',
    'phone number': 'phone',
    'corporate phone': 'phone',
    'work direct phone': 'phone',
    'mobile phone': 'phone',
    'first phone': 'phone',
    owner: 'owner_id',
    owner_id: 'owner_id',
    'contact owner': 'owner_id',
  },
  deal: {
    title: 'title',
    'deal name': 'title',
    'opportunity name': 'title',
    'record name': 'title',
    name: 'title',
    amount: 'amount_cents',
    amount_cents: 'amount_cents',
    'deal value': 'amount_cents',
    'estimated value': 'amount_cents',
    'deal amount': 'amount_cents',
    value: 'amount_cents',
    stage: 'stage_slug',
    stagename: 'stage_slug',
    'deal stage': 'stage_slug',
    'pipeline stage': 'stage_slug',
    stage_slug: 'stage_slug',
    pipeline: 'pipeline_slug',
    pipeline_slug: 'pipeline_slug',
    'close date': 'close_date',
    closedate: 'close_date',
    'expected close date': 'close_date',
    'target close date': 'close_date',
    close_date: 'close_date',
    owner: 'owner_id',
    owner_id: 'owner_id',
    'deal owner': 'owner_id',
    'opportunity owner': 'owner_id',
  },
};

/** RFC-4180 CSV parser supporting quoted fields, escaped double quotes, and CRLF/LF newlines. */
export function parsePreviewCsv(rawText: string): ParsedCsvPreview {
  const text = rawText.replace(/^\uFEFF/, '').trim();
  if (!text) return { headers: [], rows: [] };

  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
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
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) records.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) records.push(row);

  if (records.length === 0) return { headers: [], rows: [] };
  const [headers, ...rows] = records;
  return { headers: headers!, rows };
}

export function getCsvTargetFields(
  objectSlug: string,
  customFields?: readonly CsvCustomFieldMeta[],
  selectedUniqueField?: string,
): readonly CsvTargetField[] {
  if (objectSlug === 'company' || objectSlug === 'person' || objectSlug === 'deal') {
    const base = CSV_TARGET_FIELDS[objectSlug];
    if (!customFields?.length) return base;
    const seen = new Set(base.map((f) => f.slug));
    const extras: CsvTargetField[] = customFields
      .filter((f) => f.slug && !seen.has(f.slug))
      .map((f) => ({ slug: f.slug, label: f.label || f.slug }));
    return [...base, ...extras];
  }
  const uniqueSlug = resolveCsvUniqueField(objectSlug, customFields, selectedUniqueField);
  const fields: CsvTargetField[] = [
    {
      slug: 'name',
      label: uniqueSlug === 'name' ? 'Name (used to match records)' : 'Name',
      ...(uniqueSlug === 'name' ? { required: true } : {}),
    },
  ];
  const seen = new Set(['name']);
  for (const f of customFields ?? []) {
    if (!f.slug || seen.has(f.slug)) continue;
    seen.add(f.slug);
    const isMatchKey = uniqueSlug === f.slug;
    const baseLabel = f.label || f.slug;
    fields.push({
      slug: f.slug,
      label: isMatchKey ? `${baseLabel} (used to match records)` : baseLabel,
      ...(isMatchKey || f.is_required ? { required: true } : {}),
    });
  }
  return fields;
}

export function autoMapCsvHeaders(
  headers: readonly string[],
  objectSlug: string,
  customFields?: readonly { slug: string; label: string }[],
  source?: CsvImportSource,
): Record<string, string> {
  const aliases: Record<string, string> = { ...(ALIAS_MAP[objectSlug] ?? {}) };
  if (source && (objectSlug === 'company' || objectSlug === 'person' || objectSlug === 'deal')) {
    const sourceDef = getCsvImportSource(source);
    Object.assign(aliases, sourceDef.aliases[objectSlug]);
  }
  for (const f of customFields ?? []) {
    if (!f.slug) continue;
    aliases[f.slug.toLowerCase()] = f.slug;
    if (f.label) {
      aliases[f.label.trim().toLowerCase()] = f.slug;
      aliases[f.label.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ')] = f.slug;
    }
  }
  if (!ALIAS_MAP[objectSlug]) {
    aliases.name = 'name';
    aliases['display name'] = 'name';
    aliases.display_name = 'name';
  }
  const mapping: Record<string, string> = {};
  const usedTargets = new Set<string>();
  for (const h of headers) {
    const key = h.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
    const exactKey = h.trim().toLowerCase();
    const target = aliases[exactKey] ?? aliases[key] ?? '';
    if (target && !usedTargets.has(target)) {
      mapping[h] = target;
      usedTargets.add(target);
    } else {
      mapping[h] = '';
    }
  }
  return mapping;
}

function escapeCsvCell(val: string): string {
  if (/[",\r\n]/.test(val)) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

function unwrapFirstJsonArrayItem(raw: string): string {
  if (!raw.startsWith('[') || !raw.endsWith(']')) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return raw;
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim().length > 0) {
        return item.trim();
      }
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        for (const key of ['domain', 'email_address', 'email', 'value']) {
          if (typeof rec[key] === 'string' && rec[key].trim().length > 0) {
            return rec[key].trim();
          }
        }
      }
    }
    return '';
  } catch {
    return raw;
  }
}

export function normalizeCellValue(targetField: string, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (targetField === 'domain_norm') {
    const unwrapped = unwrapFirstJsonArrayItem(trimmed);
    if (!unwrapped) return '';
    const firstToken = unwrapped.split(/[;,|\s]+/).find((token) => token.trim().length > 0) ?? unwrapped;
    return firstToken
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .split(/[/?#]/)[0]!;
  }
  if (targetField === 'primary_email_norm') {
    const unwrapped = unwrapFirstJsonArrayItem(trimmed);
    if (!unwrapped) return '';
    const firstSegment = unwrapped.split(/[;,|]+/).find((seg) => seg.trim().length > 0) ?? unwrapped;
    const angleMatch = firstSegment.match(/<\s*([^>\s]+@[^>\s]+)\s*>/);
    const candidate = angleMatch ? angleMatch[1]! : firstSegment.trim();
    return candidate.toLowerCase();
  }
  if (targetField === 'amount_cents' || targetField === 'arr_cents') {
    const cleaned = trimmed.replace(/[$,\s]/g, '');
    const num = Number(cleaned);
    if (!Number.isFinite(num)) return '';
    // Treat decimal or typical dollar amounts (< 10M without explicit cents header) cleanly as USD -> cents
    if (trimmed.includes('$') || trimmed.includes('.') || (num > 0 && num < 10_000_000 && !trimmed.endsWith('00'))) {
      return String(Math.round(num * 100));
    }
    return String(Math.round(num));
  }
  return trimmed;
}

export function buildNormalizedCsv(
  parsed: ParsedCsvPreview,
  mapping: Record<string, string>,
  dedupKey: string,
): {
  csvText: string;
  mappedColumns: string[];
  validRowCount: number;
  duplicateKeyCount: number;
  missingDedupCount: number;
  previewRows: Array<Record<string, string>>;
} {
  const activePairs = parsed.headers
    .map((h, idx) => ({ header: h, idx, target: mapping[h] ?? '' }))
    .filter((p) => p.target.length > 0);

  const mappedColumns = activePairs.map((p) => p.target);
  if (mappedColumns.length === 0) {
    return { csvText: '', mappedColumns: [], validRowCount: 0, duplicateKeyCount: 0, missingDedupCount: parsed.rows.length, previewRows: [] };
  }

  const seenKeys = new Set<string>();
  let duplicateKeyCount = 0;
  let missingDedupCount = 0;
  const outLines: string[] = [mappedColumns.map(escapeCsvCell).join(',')];
  const previewRows: Array<Record<string, string>> = [];

  for (const row of parsed.rows) {
    const obj: Record<string, string> = {};
    for (const pair of activePairs) {
      obj[pair.target] = normalizeCellValue(pair.target, row[pair.idx] ?? '');
    }
    const keyVal = (obj[dedupKey] ?? '').trim().toLowerCase();
    if (!keyVal) {
      missingDedupCount += 1;
      continue;
    }
    if (seenKeys.has(keyVal)) {
      duplicateKeyCount += 1;
    } else {
      seenKeys.add(keyVal);
    }
    outLines.push(mappedColumns.map((col) => escapeCsvCell(obj[col] ?? '')).join(','));
    if (previewRows.length < 5) previewRows.push(obj);
  }

  return {
    csvText: outLines.join('\n'),
    mappedColumns,
    validRowCount: outLines.length - 1,
    duplicateKeyCount,
    missingDedupCount,
    previewRows,
  };
}

export interface GtmRouterBatchRow {
  origin_bucket: string;
  event_type: string;
  person: {
    first_name?: string;
    last_name?: string;
    email: string;
    title?: string;
    linkedin_url?: string;
  };
  company?: {
    name: string;
    domain?: string;
  };
  auto_enrich: boolean;
}

/** Extracts deduplicated GTM Router payloads (`POST /v1/gtm/capture`) from a parsed people CSV. */
export function extractGtmRouterRows(
  parsed: ParsedCsvPreview,
  mapping: Record<string, string>,
  originBucket: string,
  maxRows = 100,
): { rows: GtmRouterBatchRow[]; skippedMissingEmail: number; duplicateEmails: number } {
  const activePairs = parsed.headers
    .map((h, idx) => ({ idx, target: mapping[h] ?? '' }))
    .filter((p) => p.target.length > 0);
  const seen = new Set<string>();
  const out: GtmRouterBatchRow[] = [];
  let skippedMissingEmail = 0;
  let duplicateEmails = 0;

  for (const row of parsed.rows) {
    const obj: Record<string, string> = {};
    for (const pair of activePairs) {
      obj[pair.target] = normalizeCellValue(pair.target, row[pair.idx] ?? '');
    }
    const email = (obj.primary_email_norm ?? '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      skippedMissingEmail += 1;
      continue;
    }
    if (seen.has(email)) {
      duplicateEmails += 1;
      continue;
    }
    seen.add(email);
    const linkedinRaw = (obj.linkedin_url ?? '').trim();
    const validLinkedin = /^https?:\/\//i.test(linkedinRaw) ? linkedinRaw : undefined;
    const companyName = (obj.company_name ?? '').trim();
    const domain = (obj.domain_norm ?? '').trim() || undefined;
    out.push({
      origin_bucket: originBucket,
      event_type: 'csv_batch_capture',
      person: {
        email,
        ...(obj.first_name ? { first_name: obj.first_name } : {}),
        ...(obj.last_name ? { last_name: obj.last_name } : {}),
        ...(obj.title ? { title: obj.title } : {}),
        ...(validLinkedin ? { linkedin_url: validLinkedin } : {}),
      },
      ...(companyName ? { company: { name: companyName, ...(domain ? { domain } : {}) } } : {}),
      auto_enrich: false,
    });
    if (out.length >= maxRows) break;
  }

  return { rows: out, skippedMissingEmail, duplicateEmails };
}

export const SAMPLE_LINKEDIN_AUDIENCE_CSV = `First Name,Last Name,Work Email,Job Title,Company Name,Website,LinkedIn URL
Elena,Park,elena@velocitycloud.io,VP of Revenue Operations,Velocity Cloud,https://velocitycloud.io,https://www.linkedin.com/in/elena-park
Devon,Brooks,devon@northstarstudio.co,Managing Partner,Northstar Studio,https://northstarstudio.co,https://www.linkedin.com/in/devon-brooks
Sam,Rivera,sam@gmail.com,Growth Analyst,Independent,,https://www.linkedin.com/in/sam-rivera`;

export const SAMPLE_CSV_BY_OBJECT: Record<'company' | 'person' | 'deal', string> = {
  company: `Company Name,Website URL,Industry,Annual Revenue,Company Owner
Velocity Cloud,https://velocitycloud.io,SaaS,$120000,alice
Northstar Studio,https://northstarstudio.co,Digital Agency,$85000,marcus
Harborline Coffee,https://harborline.com,Specialty Food,$240000,alice`,
  person: `First Name,Last Name,Work Email,Job Title,Contact Owner
Elena,Park,elena@velocitycloud.io,VP of Revenue Operations,alice
Devon,Brooks,devon@northstarstudio.co,Managing Partner,marcus`,
  deal: `Deal Name,Amount,Deal Stage,Close Date,Deal Owner
Velocity Cloud Annual Platform,$68000,proposal,2027-02-15,alice
Northstar Website Redesign Sprint,$28000,discovery,2027-01-30,marcus`,
};

export const SAMPLE_CSV_BY_SOURCE: Partial<
  Record<CsvImportSource, Record<'company' | 'person' | 'deal', string>>
> = {
  attio: {
    company: `Record ID,Name,Domains,Categories,Estimated ARR
attio_co_1,Velocity Cloud,velocitycloud.io,SaaS,$120000
attio_co_2,Northstar Studio,northstarstudio.co,Digital Agency,$85000`,
    person: `Record ID,First Name,Last Name,Primary Email,Job Title,Associated Company,Associated Company Domain,Lists
attio_p_1,Elena,Park,elena@velocitycloud.io,VP of Revenue Operations,Velocity Cloud,velocitycloud.io,Target Accounts
attio_p_2,Devon,Brooks,devon@northstarstudio.co,Managing Partner,Northstar Studio,northstarstudio.co,Target Accounts`,
    deal: `Record ID,Name,Deal Stage,Deal Value,Expected Close Date,Associated Company,Associated Company Domain
attio_d_1,Velocity Cloud Annual Platform,Proposal,$68000,2027-02-15,Velocity Cloud,velocitycloud.io
attio_d_2,Northstar Redesign Sprint,Discovery,$28000,2027-01-30,Northstar Studio,northstarstudio.co`,
  },
  apollo: {
    company: `Company,Website,Company Linkedin Url,Industry,Employees,Annual Revenue
Velocity Cloud,https://velocitycloud.io,https://www.linkedin.com/company/velocity-cloud,SaaS,140,$12000000
Northstar Studio,https://northstarstudio.co,https://www.linkedin.com/company/northstar-studio,Digital Agency,45,$4500000`,
    person: `First Name,Last Name,Email,Title,Company,Website,Company Linkedin Url,Employees,Annual Revenue,Email Status,Apollo Contact Id
Elena,Park,elena@velocitycloud.io,VP of Revenue Operations,Velocity Cloud,https://velocitycloud.io,https://www.linkedin.com/company/velocity-cloud,140,$12000000,Verified,apollo_ct_101
Devon,Brooks,devon@northstarstudio.co,Managing Partner,Northstar Studio,https://northstarstudio.co,https://www.linkedin.com/company/northstar-studio,45,$4500000,Verified,apollo_ct_102`,
    deal: `Deal Name,Amount,Stage,Close Date,Company,Website
Velocity Cloud Annual Platform,$68000,Proposal,2027-02-15,Velocity Cloud,https://velocitycloud.io`,
  },
};

export function getSampleCsvForImport(
  objectSlug: 'company' | 'person' | 'deal',
  source: CsvImportSource,
): string {
  return SAMPLE_CSV_BY_SOURCE[source]?.[objectSlug] ?? SAMPLE_CSV_BY_OBJECT[objectSlug];
}

export type ImportFailure = { row: number; reason: string };

export function formatMigrateImportSummary(
  importedRaw: unknown,
  objectSlug: string,
  rowCount: number,
  warningsRaw?: unknown,
): string | null {
  if (!importedRaw || typeof importedRaw !== 'object' || Array.isArray(importedRaw)) return null;
  const imported = importedRaw as Record<string, unknown>;
  const countOf = (key: string): number | null => {
    const val = imported[key];
    return typeof val === 'number' && Number.isFinite(val) ? val : null;
  };
  const companies = countOf('companies');
  const people = countOf('people');
  const deals = countOf('deals');
  const lists = countOf('lists');
  const listEntries = countOf('listEntries');

  const primaryKey = objectSlug === 'company' ? 'companies' : objectSlug === 'person' ? 'people' : 'deals';
  if (countOf(primaryKey) === null && companies === null && people === null && deals === null) return null;

  const parts: string[] = [];
  if (companies !== null && (companies > 0 || primaryKey === 'companies')) {
    parts.push(`${companies} ${companies === 1 ? 'company' : 'companies'}`);
  }
  if (people !== null && (people > 0 || primaryKey === 'people')) {
    parts.push(`${people} ${people === 1 ? 'person' : 'people'}`);
  }
  if (deals !== null && (deals > 0 || primaryKey === 'deals')) {
    parts.push(`${deals} ${deals === 1 ? 'deal' : 'deals'}`);
  }
  if (lists !== null && lists > 0) {
    const entriesText = listEntries !== null && listEntries > 0 ? ` (${listEntries} entries)` : '';
    parts.push(`${lists} ${lists === 1 ? 'list' : 'lists'}${entriesText}`);
  } else if (listEntries !== null && listEntries > 0) {
    parts.push(`${listEntries} list ${listEntries === 1 ? 'entry' : 'entries'}`);
  }

  const warningList = Array.isArray(warningsRaw)
    ? warningsRaw
        .map((item) => {
          if (typeof item === 'string') return item.trim();
          if (item && typeof item === 'object' && typeof (item as { message?: unknown }).message === 'string') {
            return (item as { message: string }).message.trim();
          }
          return '';
        })
        .filter(Boolean)
    : [];

  const summaryCore = `Imported ${parts.join(', ')} from ${rowCount} ${rowCount === 1 ? 'row' : 'rows'}.`;
  return warningList.length > 0 ? `${summaryCore} ${warningList.join(' ')}` : summaryCore;
}

export function failureFile(input: ParsedCsvPreview, failures: ImportFailure[]) {
  const cell = (text: string) => escapeCsvCell(/^[\s]*[=+@-]/.test(text) ? "'" + text : text);
  return [
    ['Row', 'Reason', ...input.headers],
    ...failures.map(({row, reason}) => [String(row), reason, ...(input.rows[row - 1] ?? [])]),
  ].map(row => row.map(cell).join(',')).join('\r\n');
}
