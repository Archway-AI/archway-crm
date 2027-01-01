import {
  detectNormalizedHeaderCollisions,
  getCurrencyMinorUnitExponent,
  isConsentImportColumn,
  normalizeDomain as normalizeCanonicalDomain,
  normalizeEmail as normalizeCanonicalEmail,
  normalizeIsoCurrency,
  parseCanonicalMoney,
  parseStrictCsvMatrix,
  resolveConsentEntries,
  type MigrationNumberFormat,
} from '@archwayai/crm-contracts';

export type CsvImportSource =
  | 'generic'
  | 'hubspot'
  | 'salesforce'
  | 'folk'
  | 'attio'
  | 'apollo';

export type GenericDealImportMode = 'none' | 'external_id';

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
      'Include a header row with a matching key (website/domain for companies, work email for people, deal name or optional external ID for deals).',
    usesIncumbentMigrator: false,
    aliases: { company: {}, person: {}, deal: {} },
  },
  {
    id: 'hubspot',
    label: 'HubSpot Export CSV',
    description: 'HubSpot Companies, Contacts, or Deals export.',
    exportHint:
      'In HubSpot, open Companies, Contacts, or Deals and choose Actions → Export view as CSV. Record IDs, opt-out flags, and extra columns are preserved.',
    usesIncumbentMigrator: true,
    aliases: {
      company: {
        'company name': 'name',
        'company domain name': 'domain_norm',
        'annual revenue': 'annual_revenue_cents',
        'customer arr': 'arr_cents',
        'contracted arr': 'arr_cents',
        arr: 'arr_cents',
        arr_cents: 'arr_cents',
        'lifecycle stage': 'lifecycle_stage',
        'company owner': 'owner_id',
      },
      person: {
        email: 'primary_email_norm',
        'work email': 'primary_email_norm',
        'first name': 'first_name',
        'last name': 'last_name',
        'job title': 'title',
        'associated company': 'company_name',
        'company name': 'company_name',
        'company domain name': 'domain_norm',
        'contact owner': 'owner_id',
        'phone number': 'phone',
        'opted out of email': 'consent_state',
        'unsubscribed from all email': 'consent_state',
        hs_email_optout: 'consent_state',
        'email hard bounce reason': 'consent_state',
        'consent state': 'consent_state',
      },
      deal: {
        'deal name': 'title',
        'record id': 'external_id',
        'record id - deals': 'external_id',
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
        annualrevenue: 'annual_revenue_cents',
        'annual revenue': 'annual_revenue_cents',
        'customer arr': 'arr_cents',
        'contracted arr': 'arr_cents',
        arr: 'arr_cents',
        type: 'lifecycle_stage',
        'account owner': 'owner_id',
      },
      person: {
        email: 'primary_email_norm',
        'work email': 'primary_email_norm',
        firstname: 'first_name',
        'first name': 'first_name',
        lastname: 'last_name',
        'last name': 'last_name',
        title: 'title',
        'account name': 'company_name',
        website: 'domain_norm',
        phone: 'phone',
        'contact owner': 'owner_id',
        hasoptedoutofemail: 'consent_state',
        'do not call': 'consent_state',
        'email opt out': 'consent_state',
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
        'work email': 'primary_email_norm',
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
        'estimated arr': 'estimated_arr_cents',
        'estimated arr usd': 'estimated_arr_cents',
        'customer arr': 'arr_cents',
        'contracted arr': 'arr_cents',
        arr: 'arr_cents',
        'customer status': 'lifecycle_stage',
      },
      person: {
        'primary email': 'primary_email_norm',
        'primary email address': 'primary_email_norm',
        'email addresses': 'primary_email_norm',
        'work email': 'primary_email_norm',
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
        'record id': 'external_id',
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
        'annual revenue': 'annual_revenue_cents',
        'customer arr': 'arr_cents',
        'contracted arr': 'arr_cents',
        arr: 'arr_cents',
      },
      person: {
        'first name': 'first_name',
        'last name': 'last_name',
        email: 'primary_email_norm',
        'work email': 'primary_email_norm',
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

export interface ParsedCsvWidthErrorEntry {
  /** 1-based physical data row number (row 1 = first data row after header). */
  row: number;
  /** 1-based physical file line number. */
  line: number;
  cells: string[];
  reason: string;
}

export interface ParsedCsvPreview {
  headers: string[];
  rows: string[][];
  /** 1-based physical data row number parallel to `rows`. */
  rowSourceNumbers?: number[];
  /** Structured row-width errors retaining physical row numbers and original cells. */
  widthErrorEntries?: ParsedCsvWidthErrorEntry[];
  /** Total physical data rows in the file (valid-width rows + malformed-width rows). */
  totalSourceRows?: number;
  parseError?: string;
  rowWidthErrors?: string[];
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
  if (objectSlug === 'deal') {
    return selectedUniqueField === 'external_id' ? 'external_id' : 'none';
  }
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
    { slug: 'annual_revenue_cents', label: 'Annual Revenue (company profile)' },
    { slug: 'estimated_arr_cents', label: 'Estimated ARR (company profile)' },
    { slug: 'arr_cents', label: 'Customer ARR (contracted recurring revenue)' },
    { slug: 'currency', label: 'Currency (ISO 3-letter)' },
    { slug: 'lifecycle_stage', label: 'Lifecycle Stage' },
    { slug: 'owner_id', label: 'Owner ID' },
  ],
  person: [
    { slug: 'primary_email_norm', label: 'Work Email (used to match records)', required: true },
    { slug: 'first_name', label: 'First Name', required: true },
    { slug: 'last_name', label: 'Last Name' },
    { slug: 'title', label: 'Job Title' },
    { slug: 'consent_state', label: 'Email Consent / Opt-out' },
    { slug: 'company_name', label: 'Company Name (lead routing)' },
    { slug: 'domain_norm', label: 'Company Domain (lead routing)' },
    { slug: 'linkedin_url', label: 'LinkedIn Profile URL' },
    { slug: 'phone', label: 'Phone' },
    { slug: 'owner_id', label: 'Owner ID' },
  ],
  deal: [
    { slug: 'title', label: 'Deal Name', required: true },
    { slug: 'external_id', label: 'External ID (optional match key)' },
    { slug: 'amount_cents', label: 'Amount (major currency or *_cents)' },
    { slug: 'currency', label: 'Currency (ISO 3-letter)' },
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
    'annual revenue': 'annual_revenue_cents',
    annualrevenue: 'annual_revenue_cents',
    'estimated annual revenue': 'annual_revenue_cents',
    annual_revenue_cents: 'annual_revenue_cents',
    'estimated arr': 'estimated_arr_cents',
    'estimated arr usd': 'estimated_arr_cents',
    estimated_arr_cents: 'estimated_arr_cents',
    arr: 'arr_cents',
    'customer arr': 'arr_cents',
    'contracted arr': 'arr_cents',
    arr_cents: 'arr_cents',
    currency: 'currency',
    'company currency': 'currency',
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
    'work email address': 'primary_email_norm',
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
    consent_state: 'consent_state',
    'consent state': 'consent_state',
    unsubscribed: 'consent_state',
    'do not contact': 'consent_state',
    'do not call': 'consent_state',
    donotcall: 'consent_state',
    'opted out of email': 'consent_state',
    'unsubscribed from all email': 'consent_state',
    'email opt out': 'consent_state',
    'email hard bounce reason': 'consent_state',
    hasoptedoutofemail: 'consent_state',
    'has opted out of email': 'consent_state',
    'opt out': 'consent_state',
    'opted out': 'consent_state',
    suppressed: 'consent_state',
    bounced: 'consent_state',
    'email status': 'consent_state',
    'marketing consent': 'consent_state',
    'email consent': 'consent_state',
    'email opt in': 'consent_state',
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
    external_id: 'external_id',
    'external id': 'external_id',
    'record id': 'external_id',
    'record id - deals': 'external_id',
    'deal id': 'external_id',
    'opportunity id': 'external_id',
    id: 'external_id',
    amount: 'amount_cents',
    amount_cents: 'amount_cents',
    'deal value': 'amount_cents',
    'estimated value': 'amount_cents',
    'deal amount': 'amount_cents',
    value: 'amount_cents',
    currency: 'currency',
    'deal currency': 'currency',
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

/**
 * Strict RFC-4180 CSV parser delegating to canonical `parseStrictCsvMatrix` from
 * `@archwayai/crm-contracts`. Rejects unterminated quotes, trailing characters after
 * closing quotes (`"Quoted"junk`), and unescaped quotes inside unquoted fields.
 */
export function parsePreviewCsv(rawText: string): ParsedCsvPreview {
  const text = rawText.replace(/^\uFEFF/, '');
  if (!text.trim()) {
    return { headers: [], rows: [], rowSourceNumbers: [], totalSourceRows: 0 };
  }

  const matrix = parseStrictCsvMatrix(text);
  if (matrix.fatalError) {
    return {
      headers: matrix.rows[0]?.cells ?? [],
      rows: [],
      rowSourceNumbers: [],
      totalSourceRows: 0,
      parseError: matrix.fatalError.message,
    };
  }

  if (matrix.rows.length === 0) {
    return { headers: [], rows: [], rowSourceNumbers: [], totalSourceRows: 0 };
  }
  const [headerRec, ...dataRecs] = matrix.rows;
  const headers = headerRec!.cells;
  const rows: string[][] = [];
  const rowSourceNumbers: number[] = [];
  const rowWidthErrors: string[] = [];
  const widthErrorEntries: ParsedCsvWidthErrorEntry[] = [];
  for (let i = 0; i < dataRecs.length; i += 1) {
    const rec = dataRecs[i]!;
    const sourceRow = i + 1;
    if (rec.cells.length !== headers.length) {
      const reason = `Malformed CSV row ${rec.line}: expected ${headers.length} columns, found ${rec.cells.length}`;
      rowWidthErrors.push(reason);
      widthErrorEntries.push({
        row: sourceRow,
        line: rec.line,
        cells: rec.cells,
        reason,
      });
      continue;
    }
    rows.push(rec.cells);
    rowSourceNumbers.push(sourceRow);
  }
  return {
    headers,
    rows,
    rowSourceNumbers,
    totalSourceRows: dataRecs.length,
    ...(rowWidthErrors.length > 0 ? { rowWidthErrors, widthErrorEntries } : {}),
  };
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

function normalizeHeaderSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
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
    const headerSlug = normalizeHeaderSlug(h);
    let target = aliases[exactKey] ?? aliases[key] ?? '';
    if (!target && objectSlug === 'person' && isConsentImportColumn(headerSlug)) {
      target = 'consent_state';
    }
    // Multiple opt-out/consent source columns combine fail-closed into operational consent_state
    if (target === 'consent_state') {
      mapping[h] = 'consent_state';
    } else if (target && !usedTargets.has(target)) {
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

const MONEY_TARGET_FIELDS = new Set([
  'amount_cents',
  'arr_cents',
  'annual_revenue_cents',
  'estimated_arr_cents',
  'total_cents',
]);

export interface NormalizedCellValueResult {
  value: string;
  currency?: string;
  invalid?: boolean;
  errorCode?: string;
  warning?: string;
}

export function normalizeCellValueDetailed(
  targetField: string,
  raw: string,
  sourceHeader?: string,
  opts?: { numberFormat?: MigrationNumberFormat; moneyUnit?: 'major' | 'cents'; explicitCurrency?: string },
): NormalizedCellValueResult {
  const trimmed = raw.trim();
  if (!trimmed) return { value: '' };
  if (targetField === 'domain_norm') {
    const unwrapped = unwrapFirstJsonArrayItem(trimmed);
    if (!unwrapped) return { value: '' };
    for (const token of unwrapped.split(/[;,|\s]+/)) {
      const cleaned = token.trim();
      if (!cleaned) continue;
      const norm = normalizeCanonicalDomain(cleaned);
      if (norm) return { value: norm };
    }
    return { value: '' };
  }
  if (targetField === 'primary_email_norm') {
    const unwrapped = unwrapFirstJsonArrayItem(trimmed);
    if (!unwrapped) return { value: '' };
    for (const seg of unwrapped.split(/[;,|]+/)) {
      const candidateRaw = seg.trim();
      if (!candidateRaw) continue;
      const angleMatch = candidateRaw.match(/<\s*([^>\s]+@[^>\s]+)\s*>/);
      const candidate = angleMatch ? angleMatch[1]! : candidateRaw;
      const norm = normalizeCanonicalEmail(candidate);
      if (norm) return { value: norm };
    }
    return { value: '' };
  }
  if (targetField === 'currency') {
    const ccy = normalizeIsoCurrency(trimmed);
    if (!ccy.ok) {
      return {
        value: '',
        invalid: true,
        errorCode: ccy.code,
        warning: ccy.message,
      };
    }
    return { value: ccy.currency ?? '' };
  }
  const headerSlug = sourceHeader ? normalizeHeaderSlug(sourceHeader) : '';
  if (MONEY_TARGET_FIELDS.has(targetField) || headerSlug.endsWith('_cents') || targetField.endsWith('_cents')) {
    const alreadyMinorUnits =
      opts?.moneyUnit === 'cents'
        ? true
        : opts?.moneyUnit === 'major'
          ? false
          : headerSlug.endsWith('_cents');
    const parsed = parseCanonicalMoney({
      rawAmount: trimmed,
      rawCurrency: opts?.explicitCurrency,
      numberFormat: opts?.numberFormat ?? 'auto',
      alreadyMinorUnits,
    });
    if (!parsed.ok) {
      return {
        value: '',
        invalid: true,
        ...(parsed.errorCode ? { errorCode: parsed.errorCode } : {}),
        ...(parsed.error || parsed.warning ? { warning: parsed.error ?? parsed.warning } : {}),
      };
    }
    if (parsed.minorUnits !== undefined) {
      return {
        value: String(parsed.minorUnits),
        ...(parsed.currency ? { currency: parsed.currency } : {}),
        ...(parsed.warning ? { warning: parsed.warning } : {}),
      };
    }
    return {
      value: '',
      ...(parsed.currency ? { currency: parsed.currency } : {}),
      ...(parsed.warning ? { warning: parsed.warning } : {}),
    };
  }
  if (targetField === 'consent_state') {
    const colKey = isConsentImportColumn(headerSlug) ? headerSlug : 'consent_state';
    return { value: resolveConsentEntries([[colKey, trimmed]]) ?? '' };
  }
  return { value: trimmed };
}

export function normalizeCellValue(
  targetField: string,
  raw: string,
  sourceHeader?: string,
  opts?: { numberFormat?: MigrationNumberFormat; moneyUnit?: 'major' | 'cents'; explicitCurrency?: string },
): string {
  return normalizeCellValueDetailed(targetField, raw, sourceHeader, opts).value;
}

export interface NormalizedRowStatus {
  status: 'ready' | 'rejected';
  reason?: string;
}

function describeRequiredKeyLabel(requiredKey: string): string {
  if (requiredKey === 'domain_norm') return 'domain';
  if (requiredKey === 'primary_email_norm') return 'email';
  if (requiredKey === 'title') return 'deal name';
  if (requiredKey === 'external_id') return 'external ID';
  return requiredKey;
}

export function buildNormalizedCsv(
  parsed: ParsedCsvPreview,
  mapping: Record<string, string>,
  dedupKey: string,
  opts?: { numberFormat?: MigrationNumberFormat; requiredField?: string },
): {
  csvText: string;
  mappedColumns: string[];
  totalSourceRows: number;
  validRowCount: number;
  duplicateKeyCount: number;
  missingDedupCount: number;
  invalidValueCount: number;
  suppressedCount: number;
  rejectedRows: ImportFailure[];
  submittedSourceRows: number[];
  rowStatusBySourceRow: Record<number, NormalizedRowStatus>;
  previewRows: Array<Record<string, string>>;
  warnings: string[];
} {
  const headerCollisions = detectNormalizedHeaderCollisions(parsed.headers);
  const warnings: string[] = headerCollisions.map((c) => c.warning);
  const widthEntries = parsed.widthErrorEntries ?? [];
  const totalSourceRows = parsed.totalSourceRows ?? (parsed.rows.length + widthEntries.length);

  const activePairs = parsed.headers
    .map((h, idx) => ({ header: h, idx, target: mapping[h] ?? '' }))
    .filter((p) => p.target.length > 0);

  const consentPairs = activePairs.filter((p) => p.target === 'consent_state');
  const nonConsentPairs = activePairs.filter((p) => p.target !== 'consent_state');
  const currencyPair = nonConsentPairs.find((p) => p.target === 'currency');
  const baseMappedColumns = [
    ...nonConsentPairs.map((p) => p.target),
    ...(consentPairs.length > 0 ? ['consent_state'] : []),
  ];

  const rowStatusBySourceRow: Record<number, NormalizedRowStatus> = {};
  const rejectedRows: ImportFailure[] = [];
  for (const w of widthEntries) {
    rejectedRows.push({ row: w.row, reason: w.reason });
    rowStatusBySourceRow[w.row] = { status: 'rejected', reason: w.reason };
  }

  if (baseMappedColumns.length === 0) {
    for (let rowIdx = 0; rowIdx < parsed.rows.length; rowIdx++) {
      const sourceRow = parsed.rowSourceNumbers?.[rowIdx] ?? rowIdx + 1;
      const reason = 'No columns mapped';
      rejectedRows.push({ row: sourceRow, reason });
      rowStatusBySourceRow[sourceRow] = { status: 'rejected', reason };
    }
    rejectedRows.sort((a, b) => a.row - b.row);
    return {
      csvText: '',
      mappedColumns: [],
      totalSourceRows,
      validRowCount: 0,
      duplicateKeyCount: 0,
      missingDedupCount: parsed.rows.length,
      invalidValueCount: 0,
      suppressedCount: 0,
      rejectedRows,
      submittedSourceRows: [],
      rowStatusBySourceRow,
      previewRows: [],
      warnings,
    };
  }

  const createOnlyMode = dedupKey === 'none';
  const requiredKey = createOnlyMode
    ? (opts?.requiredField ?? (baseMappedColumns.includes('title') ? 'title' : baseMappedColumns[0]!))
    : dedupKey;
  const requiredKeyLabel = describeRequiredKeyLabel(requiredKey);
  const seenKeys = new Set<string>();
  let duplicateKeyCount = 0;
  let missingDedupCount = 0;
  let invalidValueCount = 0;
  let suppressedCount = 0;
  const validEntries: Array<{ sourceRow: number; obj: Record<string, string> }> = [];
  const submittedSourceRows: number[] = [];
  const previewRows: Array<Record<string, string>> = [];
  let needsInferredCurrencyCol = false;

  for (let rowIdx = 0; rowIdx < parsed.rows.length; rowIdx++) {
    const row = parsed.rows[rowIdx]!;
    const sourceRow = parsed.rowSourceNumbers?.[rowIdx] ?? rowIdx + 1;
    const obj: Record<string, string> = {};
    const rowErrorReasons: string[] = [];

    // 1. Validate explicit currency column first so money columns can cross-check against it.
    let explicitCurrency: string | undefined;
    let currencyInvalid = false;
    if (currencyPair) {
      const rawCurrency = (row[currencyPair.idx] ?? '').trim();
      if (rawCurrency) {
        const ccyCheck = normalizeIsoCurrency(rawCurrency);
        if (!ccyCheck.ok) {
          currencyInvalid = true;
          rowErrorReasons.push(ccyCheck.message);
          warnings.push(`Row ${sourceRow}: column "${currencyPair.header}" — ${ccyCheck.message}`);
          obj.currency = '';
        } else {
          explicitCurrency = ccyCheck.currency;
          obj.currency = ccyCheck.currency ?? '';
        }
      } else {
        obj.currency = '';
      }
    }

    // 2. Evaluate all other non-consent columns with explicitCurrency context.
    let inferredCurrency: string | undefined;
    for (const pair of nonConsentPairs) {
      if (pair.target === 'currency') continue;
      const detailed = normalizeCellValueDetailed(pair.target, row[pair.idx] ?? '', pair.header, {
        ...opts,
        explicitCurrency: currencyInvalid ? undefined : explicitCurrency,
      });
      if (detailed.warning) {
        warnings.push(`Row ${sourceRow}: column "${pair.header}" — ${detailed.warning}`);
      }
      if (detailed.invalid) {
        rowErrorReasons.push(detailed.warning ?? `Invalid value in "${pair.header}"`);
      } else if (!explicitCurrency && !currencyInvalid && detailed.currency) {
        if (inferredCurrency && inferredCurrency !== detailed.currency) {
          const msg = `Conflicting embedded currencies "${inferredCurrency}" and "${detailed.currency}" in the same row`;
          rowErrorReasons.push(msg);
          warnings.push(`Row ${sourceRow}: column "${pair.header}" — ${msg}`);
        } else {
          inferredCurrency = detailed.currency;
        }
      }
      obj[pair.target] = detailed.value;
    }

    if (!explicitCurrency && !currencyInvalid && inferredCurrency) {
      obj.currency = inferredCurrency;
      if (!currencyPair) {
        needsInferredCurrencyCol = true;
      }
    }

    if (consentPairs.length > 0) {
      const consentEntries: Array<readonly [string, unknown]> = [];
      for (const pair of consentPairs) {
        const rawCell = (row[pair.idx] ?? '').trim();
        if (!rawCell) continue;
        const headerSlug = normalizeHeaderSlug(pair.header);
        const colKey = isConsentImportColumn(headerSlug) ? headerSlug : 'consent_state';
        consentEntries.push([colKey, rawCell]);
      }
      const resolvedConsent = resolveConsentEntries(
        consentEntries,
        'csv',
        obj.primary_email_norm || `row ${sourceRow}`,
        warnings,
      );
      obj.consent_state = resolvedConsent ?? '';
      if (resolvedConsent === 'withdrawn') suppressedCount += 1;
    }

    if (rowErrorReasons.length > 0) {
      invalidValueCount += 1;
      const reason = rowErrorReasons.join('; ');
      rejectedRows.push({ row: sourceRow, reason });
      rowStatusBySourceRow[sourceRow] = { status: 'rejected', reason };
      continue;
    }

    const keyVal = (obj[requiredKey] ?? '').trim().toLowerCase();
    if (!keyVal) {
      missingDedupCount += 1;
      const reason = `Missing or invalid ${requiredKeyLabel}`;
      rejectedRows.push({ row: sourceRow, reason });
      rowStatusBySourceRow[sourceRow] = { status: 'rejected', reason };
      continue;
    }
    if (!createOnlyMode) {
      if (seenKeys.has(keyVal)) {
        duplicateKeyCount += 1;
      } else {
        seenKeys.add(keyVal);
      }
    }
    validEntries.push({ sourceRow, obj });
    submittedSourceRows.push(sourceRow);
    rowStatusBySourceRow[sourceRow] = { status: 'ready' };
    if (previewRows.length < 5) previewRows.push(obj);
  }

  const mappedColumns =
    needsInferredCurrencyCol && !baseMappedColumns.includes('currency')
      ? [...baseMappedColumns, 'currency']
      : baseMappedColumns;
  const outLines: string[] = [
    mappedColumns.map(escapeCsvCell).join(','),
    ...validEntries.map((entry) => mappedColumns.map((col) => escapeCsvCell(entry.obj[col] ?? '')).join(',')),
  ];
  rejectedRows.sort((a, b) => a.row - b.row);

  return {
    csvText: outLines.join('\n'),
    mappedColumns,
    totalSourceRows,
    validRowCount: validEntries.length,
    duplicateKeyCount,
    missingDedupCount,
    invalidValueCount,
    suppressedCount,
    rejectedRows,
    submittedSourceRows,
    rowStatusBySourceRow,
    previewRows,
    warnings,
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
    consent_state?: 'granted' | 'withdrawn' | 'unknown';
  };
  company?: {
    name: string;
    domain?: string;
  };
  auto_enrich: boolean;
}

/**
 * Extracts deduplicated GTM Router payloads (`POST /v1/gtm/capture`) from a parsed people CSV.
 * Evaluates consent across EVERY row using canonical raw-tuple `resolveConsentEntries` and merges
 * consent fail-closed across duplicate emails (`withdrawn` always beats `granted`/`unknown`).
 */
export function extractGtmRouterRows(
  parsed: ParsedCsvPreview,
  mapping: Record<string, string>,
  originBucket: string,
  maxRows = 100,
): {
  rows: GtmRouterBatchRow[];
  skippedMissingEmail: number;
  duplicateEmails: number;
  suppressedContacts: number;
  warnings: string[];
} {
  const headerEntries = parsed.headers.map((header, idx) => {
    const target = mapping[header] ?? '';
    const headerSlug = normalizeHeaderSlug(header);
    const isConsent = target === 'consent_state' || isConsentImportColumn(headerSlug);
    const consentColKey = isConsentImportColumn(headerSlug) ? headerSlug : 'consent_state';
    return { header, idx, target, headerSlug, isConsent, consentColKey };
  });
  const nonConsentPairs = headerEntries.filter((p) => p.target.length > 0 && p.target !== 'consent_state');
  const consentPairs = headerEntries.filter((p) => p.isConsent);

  const byEmail = new Map<
    string,
    { row: GtmRouterBatchRow; consentEntries: Array<readonly [string, unknown]> }
  >();
  const orderedEntries: Array<{ row: GtmRouterBatchRow; consentEntries: Array<readonly [string, unknown]> }> = [];
  let skippedMissingEmail = 0;
  let duplicateEmails = 0;

  for (const row of parsed.rows) {
    const obj: Record<string, string> = {};
    for (const pair of nonConsentPairs) {
      obj[pair.target] = normalizeCellValue(pair.target, row[pair.idx] ?? '', pair.header);
    }
    const email = (obj.primary_email_norm ?? '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      skippedMissingEmail += 1;
      continue;
    }

    const rowConsentTuples: Array<readonly [string, unknown]> = [];
    for (const pair of consentPairs) {
      const rawCell = (row[pair.idx] ?? '').trim();
      if (!rawCell) continue;
      rowConsentTuples.push([pair.consentColKey, rawCell]);
    }

    const existing = byEmail.get(email);
    if (existing) {
      duplicateEmails += 1;
      if (rowConsentTuples.length > 0) {
        existing.consentEntries.push(...rowConsentTuples);
      }
      continue;
    }

    if (orderedEntries.length >= maxRows) continue;

    const linkedinRaw = (obj.linkedin_url ?? '').trim();
    const validLinkedin = /^https?:\/\//i.test(linkedinRaw) ? linkedinRaw : undefined;
    const companyName = (obj.company_name ?? '').trim();
    const domain = (obj.domain_norm ?? '').trim() || undefined;
    const entry = {
      row: {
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
      } satisfies GtmRouterBatchRow,
      consentEntries: [...rowConsentTuples],
    };
    byEmail.set(email, entry);
    orderedEntries.push(entry);
  }

  const warnings: string[] = [];
  let suppressedContacts = 0;
  for (const entry of orderedEntries) {
    if (entry.consentEntries.length > 0) {
      const resolvedConsent = resolveConsentEntries(
        entry.consentEntries,
        'csv',
        entry.row.person.email,
        warnings,
      );
      if (resolvedConsent) {
        entry.row.person.consent_state = resolvedConsent;
      } else if (
        entry.consentEntries.some(
          ([k, v]) => k === 'consent_state' && String(v).trim().toLowerCase() === 'unknown',
        )
      ) {
        entry.row.person.consent_state = 'unknown';
      }
    }
    if (entry.row.person.consent_state === 'withdrawn') {
      suppressedContacts += 1;
      entry.row.auto_enrich = false;
    }
  }

  return {
    rows: orderedEntries.map((e) => e.row),
    skippedMissingEmail,
    duplicateEmails,
    suppressedContacts,
    warnings,
  };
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
  hubspot: {
    company: `Record ID,Company Name,Company Domain Name,Industry,Annual Revenue,Lifecycle Stage
hs_co_1,Velocity Cloud,velocitycloud.io,SaaS,$12000000,Lead
hs_co_2,Northstar Studio,northstarstudio.co,Digital Agency,$4500000,Customer`,
    person: `Record ID,First Name,Last Name,Email,Job Title,Associated Company,Company Domain Name,Opted out of email
hs_ct_1,Elena,Park,elena@velocitycloud.io,VP of Revenue Operations,Velocity Cloud,velocitycloud.io,FALSE
hs_ct_2,Devon,Brooks,devon@northstarstudio.co,Managing Partner,Northstar Studio,northstarstudio.co,FALSE`,
    deal: `Record ID,Deal Name,Deal Stage,Amount,Close Date,Associated Company,Associated Company Domain
hs_d_1,Velocity Cloud Annual Platform,Proposal,$68000,2027-02-15,Velocity Cloud,velocitycloud.io
hs_d_2,Northstar Website Redesign Sprint,Discovery,$28000,2027-01-30,Northstar Studio,northstarstudio.co`,
  },
  salesforce: {
    company: `Id,Account Name,Website,Industry,AnnualRevenue,Type
001Sf0001,Velocity Cloud,https://velocitycloud.io,SaaS,12000000,Prospect
001Sf0002,Northstar Studio,https://northstarstudio.co,Digital Agency,4500000,Customer`,
    person: `Id,FirstName,LastName,Email,Title,Account Name,Website,HasOptedOutOfEmail
003Sf0001,Elena,Park,elena@velocitycloud.io,VP of Revenue Operations,Velocity Cloud,https://velocitycloud.io,false
003Sf0002,Devon,Brooks,devon@northstarstudio.co,Managing Partner,Northstar Studio,https://northstarstudio.co,false`,
    deal: `Id,Opportunity Name,StageName,Amount,CloseDate,Account Name
006Sf0001,Velocity Cloud Annual Platform,Proposal/Price Quote,68000,2027-02-15,Velocity Cloud
006Sf0002,Northstar Website Redesign Sprint,Discovery,28000,2027-01-30,Northstar Studio`,
  },
  folk: {
    company: `Name,URLs,Industry,Status
Velocity Cloud,https://velocitycloud.io,SaaS,Prospect
Northstar Studio,https://northstarstudio.co,Digital Agency,Customer`,
    person: `Full Name,Emails,Job Title,Company,Company Website,Groups
Elena Park,elena@velocitycloud.io,VP of Revenue Operations,Velocity Cloud,https://velocitycloud.io,"Target Contacts;Q1 Buyers"
Devon Brooks,devon@northstarstudio.co,Managing Partner,Northstar Studio,https://northstarstudio.co,Target Contacts`,
    deal: `Name,Value,Status,Close Date,Company
Velocity Cloud Annual Platform,$68000,Proposal,2027-02-15,Velocity Cloud
Northstar Website Redesign Sprint,$28000,Discovery,2027-01-30,Northstar Studio`,
  },
  attio: {
    company: `Record ID,Name,Domains,Categories,Estimated ARR
attio_co_1,Velocity Cloud,velocitycloud.io,SaaS,$120000
attio_co_2,Northstar Studio,northstarstudio.co,Digital Agency,$85000`,
    person: `Record ID,First Name,Last Name,Primary Email,Job Title,Associated Company,Associated Company Domain,Lists
attio_p_1,Elena,Park,elena@velocitycloud.io,VP of Revenue Operations,Velocity Cloud,velocitycloud.io,Target Contacts
attio_p_2,Devon,Brooks,devon@northstarstudio.co,Managing Partner,Northstar Studio,northstarstudio.co,Target Contacts`,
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

export interface MigrationDryRunConflict {
  object: 'company' | 'person' | 'deal';
  reason: string;
  incoming_title?: string;
  incoming_name?: string;
  incoming_email?: string;
  incoming_domain?: string;
  incoming_external_id?: string | null;
  matched_ids: string[];
  existing_external_ids: string[];
  action: 'skipped' | 'updated_confirmed';
}

export interface MigrationStageDistributionEntry {
  source_stage: string;
  destination_pipeline: string;
  destination_stage: string | null;
  status: string;
  deal_count: number;
  amount_by_currency: Record<string, number>;
  requires_mapping: boolean;
}

export interface MigrationDryRunPlan {
  source: Exclude<CsvImportSource, 'generic'>;
  importBatchId: string;
  previewMode: boolean;
  wouldCreate: { companies: number; people: number; deals: number };
  wouldUpdate: { companies: number; people: number; deals: number };
  listsPlanned: number;
  listMembershipsPlanned: number;
  conflicts: MigrationDryRunConflict[];
  stageDistribution?: MigrationStageDistributionEntry[];
  suppressedContacts: number;
  totalDealAmountByCurrency: Record<string, number>;
  warnings: string[];
}

export function buildMigrationRequestPayload(input: {
  source: Exclude<CsvImportSource, 'generic'>;
  objectSlug: 'company' | 'person' | 'deal';
  csvRaw: string;
  dryRun: boolean;
  numberFormat: MigrationNumberFormat;
}): Record<string, unknown> {
  const csvKey =
    input.objectSlug === 'company'
      ? 'companies_csv'
      : input.objectSlug === 'person'
        ? 'people_csv'
        : 'deals_csv';
  return {
    source: input.source,
    [csvKey]: input.csvRaw,
    dry_run: input.dryRun,
    number_format: input.numberFormat,
  };
}

export function parseMigrationDryRunPlan(
  json: Record<string, unknown> | null,
  source: Exclude<CsvImportSource, 'generic'>,
): MigrationDryRunPlan | null {
  if (!json || !json.ok) return null;
  const readTriplet = (raw: unknown): { companies: number; people: number; deals: number } | null => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const num = (k: string) => (typeof obj[k] === 'number' && Number.isFinite(obj[k]) ? (obj[k] as number) : 0);
    return { companies: num('companies'), people: num('people'), deals: num('deals') };
  };
  const wouldCreate = readTriplet(json.would_create) ?? readTriplet(json.imported);
  if (!wouldCreate) return null;
  const wouldUpdate = readTriplet(json.would_update) ?? { companies: 0, people: 0, deals: 0 };
  const conflicts: MigrationDryRunConflict[] = Array.isArray(json.conflicts)
    ? json.conflicts
        .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === 'object' && !Array.isArray(c))
        .map((c) => ({
          object: (c.object === 'company' || c.object === 'person' || c.object === 'deal' ? c.object : 'company') as
            | 'company'
            | 'person'
            | 'deal',
          reason: String(c.reason ?? 'conflict'),
          incoming_title: typeof c.incoming_title === 'string' ? c.incoming_title : undefined,
          incoming_name: typeof c.incoming_name === 'string' ? c.incoming_name : undefined,
          incoming_email: typeof c.incoming_email === 'string' ? c.incoming_email : undefined,
          incoming_domain: typeof c.incoming_domain === 'string' ? c.incoming_domain : undefined,
          incoming_external_id: typeof c.incoming_external_id === 'string' ? c.incoming_external_id : null,
          matched_ids: Array.isArray(c.matched_ids) ? c.matched_ids.map(String) : [],
          existing_external_ids: Array.isArray(c.existing_external_ids) ? c.existing_external_ids.map(String) : [],
          action: c.action === 'updated_confirmed' ? 'updated_confirmed' : 'skipped',
        }))
    : [];
  const totalsRaw =
    json.total_deal_amount_by_currency && typeof json.total_deal_amount_by_currency === 'object' && !Array.isArray(json.total_deal_amount_by_currency)
      ? (json.total_deal_amount_by_currency as Record<string, unknown>)
      : {};
  const totalDealAmountByCurrency: Record<string, number> = {};
  for (const [ccy, val] of Object.entries(totalsRaw)) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      totalDealAmountByCurrency[ccy] = val;
    }
  }
  const warnings = Array.isArray(json.warnings)
    ? json.warnings
        .map((w) => (typeof w === 'string' ? w.trim() : ''))
        .filter(Boolean)
    : [];
  const stageDistribution: MigrationStageDistributionEntry[] | undefined = Array.isArray(json.stage_distribution)
    ? json.stage_distribution
        .filter((s): s is Record<string, unknown> => Boolean(s) && typeof s === 'object' && !Array.isArray(s))
        .map((s) => {
          const amtRaw =
            s.amount_by_currency && typeof s.amount_by_currency === 'object' && !Array.isArray(s.amount_by_currency)
              ? (s.amount_by_currency as Record<string, unknown>)
              : {};
          const amountByCurrency: Record<string, number> = {};
          for (const [ccy, val] of Object.entries(amtRaw)) {
            if (typeof val === 'number' && Number.isFinite(val)) amountByCurrency[ccy] = val;
          }
          return {
            source_stage: String(s.source_stage ?? ''),
            destination_pipeline: String(s.destination_pipeline ?? 'sales'),
            destination_stage: typeof s.destination_stage === 'string' ? s.destination_stage : null,
            status: String(s.status ?? 'unmapped'),
            deal_count: typeof s.deal_count === 'number' && Number.isFinite(s.deal_count) ? s.deal_count : 0,
            amount_by_currency: amountByCurrency,
            requires_mapping: Boolean(s.requires_mapping),
          };
        })
    : undefined;
  return {
    source,
    importBatchId: typeof json.import_batch_id === 'string' ? json.import_batch_id : '',
    previewMode: Boolean(json.previewMode),
    wouldCreate,
    wouldUpdate,
    listsPlanned:
      typeof json.lists_planned === 'number' && Number.isFinite(json.lists_planned)
        ? json.lists_planned
        : 0,
    listMembershipsPlanned:
      typeof json.list_memberships_planned === 'number' && Number.isFinite(json.list_memberships_planned)
        ? json.list_memberships_planned
        : 0,
    conflicts,
    ...(stageDistribution ? { stageDistribution } : {}),
    suppressedContacts:
      typeof json.suppressed_contacts === 'number' && Number.isFinite(json.suppressed_contacts)
        ? json.suppressed_contacts
        : 0,
    totalDealAmountByCurrency,
    warnings,
  };
}

export function formatCurrencyTotals(totals: Record<string, number>): string[] {
  return Object.entries(totals)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, minorUnits]) => {
      const exp = getCurrencyMinorUnitExponent(currency);
      const major = minorUnits / 10 ** exp;
      const formatted = major.toLocaleString('en-US', {
        minimumFractionDigits: exp,
        maximumFractionDigits: exp,
      });
      return `${currency} ${formatted}`;
    });
}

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
  const cellsBySourceRow = new Map<number, string[]>();
  input.rows.forEach((cells, idx) => {
    const sourceRow = input.rowSourceNumbers?.[idx] ?? idx + 1;
    cellsBySourceRow.set(sourceRow, cells);
  });
  for (const w of input.widthErrorEntries ?? []) {
    cellsBySourceRow.set(w.row, w.cells);
  }
  const maxCols = Math.max(
    input.headers.length,
    ...failures.map(({ row }) => (cellsBySourceRow.get(row) ?? []).length),
  );
  const extraHeaders = Array.from(
    { length: Math.max(0, maxCols - input.headers.length) },
    (_, i) => `Extra Column ${i + 1}`,
  );
  return [
    ['Row', 'Reason', ...input.headers, ...extraHeaders],
    ...failures.map(({ row, reason }) => {
      const raw = cellsBySourceRow.get(row) ?? [];
      const padded = Array.from({ length: maxCols }, (_, i) => raw[i] ?? '');
      return [String(row), reason, ...padded];
    }),
  ]
    .map((row) => row.map(cell).join(','))
    .join('\r\n');
}
