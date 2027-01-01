import {
  COMPANY_RECOGNIZED_CURRENCY_COLUMNS,
  DEAL_RECOGNIZED_CURRENCY_COLUMNS,
  detectNormalizedHeaderCollisions,
  extractAllEmails,
  extractContactEmailIdentitiesFromRow,
  formatCanonicalMoney,
  isConsentImportColumn,
  isCurrencyBearingColumn,
  isRecognizedEmailColumn,
  minorUnitsToMajorString,
  normalizeDomain as normalizeCanonicalDomain,
  normalizeIsoCurrency,
  parseCanonicalMoney,
  parseImportDate,
  parseStrictCsvMatrix,
  PRIMARY_EMAIL_COLUMN_KEYS,
  resolveConsentEntries,
  type MigrationDateFormat,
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
        annualrevenue: 'annual_revenue_cents',
        'customer arr': 'arr_cents',
        'contracted arr': 'arr_cents',
        arr: 'arr_cents',
        arr_cents: 'arr_cents',
        'lifecycle stage': 'lifecycle_stage',
        lifecyclestage: 'lifecycle_stage',
        'company owner': 'owner_id',
        hubspot_owner_id: 'owner_id',
      },
      person: {
        email: 'primary_email_norm',
        'work email': 'primary_email_norm',
        hs_additional_emails: 'emails_json',
        'first name': 'first_name',
        firstname: 'first_name',
        'last name': 'last_name',
        lastname: 'last_name',
        'job title': 'title',
        jobtitle: 'title',
        'associated company': 'company_name',
        'company name': 'company_name',
        'company domain name': 'domain_norm',
        'contact owner': 'owner_id',
        hubspot_owner_id: 'owner_id',
        'phone number': 'phone',
        mobilephone: 'phone',
        'opted out of email': 'consent_state',
        'unsubscribed from all email': 'consent_state',
        hs_email_optout: 'consent_state',
        'email hard bounce reason': 'consent_state',
        'consent state': 'consent_state',
      },
      deal: {
        'deal name': 'title',
        dealname: 'title',
        'record id': 'external_id',
        'record id - deals': 'external_id',
        hs_object_id: 'external_id',
        amount: 'amount_cents',
        deal_currency_code: 'currency',
        hs_deal_currency_code: 'currency',
        'deal stage': 'stage_slug',
        dealstage: 'stage_slug',
        pipeline: 'pipeline_slug',
        'close date': 'close_date',
        closedate: 'close_date',
        'deal owner': 'owner_id',
        hubspot_owner_id: 'owner_id',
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
    { slug: 'emails_json', label: 'Additional Emails (secondary identities)' },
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
    'company currency code': 'currency',
    company_currency_code: 'currency',
    hs_company_currency_code: 'currency',
    'currency code': 'currency',
    currency_code: 'currency',
    'currency iso code': 'currency',
    currency_iso_code: 'currency',
    'iso currency code': 'currency',
    iso_currency_code: 'currency',
    currencyisocode: 'currency',
    'amount currency': 'currency',
    amount_currency: 'currency',
    'account currency': 'currency',
    account_currency: 'currency',
    account_currency_code: 'currency',
    'lifecycle stage': 'lifecycle_stage',
    lifecycle_stage: 'lifecycle_stage',
    lifecyclestage: 'lifecycle_stage',
    'customer status': 'lifecycle_stage',
    owner: 'owner_id',
    owner_id: 'owner_id',
    hubspot_owner_id: 'owner_id',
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
    hs_additional_emails: 'emails_json',
    'first name': 'first_name',
    first_name: 'first_name',
    firstname: 'first_name',
    'last name': 'last_name',
    last_name: 'last_name',
    lastname: 'last_name',
    title: 'title',
    'job title': 'title',
    jobtitle: 'title',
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
    mobilephone: 'phone',
    'phone number': 'phone',
    'corporate phone': 'phone',
    'work direct phone': 'phone',
    'mobile phone': 'phone',
    'first phone': 'phone',
    owner: 'owner_id',
    owner_id: 'owner_id',
    hubspot_owner_id: 'owner_id',
    'contact owner': 'owner_id',
  },
  deal: {
    title: 'title',
    'deal name': 'title',
    dealname: 'title',
    'opportunity name': 'title',
    opportunityname: 'title',
    'record name': 'title',
    name: 'title',
    external_id: 'external_id',
    'external id': 'external_id',
    hs_object_id: 'external_id',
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
    'deal currency code': 'currency',
    deal_currency_code: 'currency',
    hs_deal_currency_code: 'currency',
    'deal currency iso': 'currency',
    deal_currency_iso: 'currency',
    deal_currency_iso_code: 'currency',
    'currency code': 'currency',
    currency_code: 'currency',
    'currency iso code': 'currency',
    currency_iso_code: 'currency',
    'iso currency code': 'currency',
    iso_currency_code: 'currency',
    currencyisocode: 'currency',
    'amount currency': 'currency',
    amount_currency: 'currency',
    'opportunity currency': 'currency',
    opportunity_currency: 'currency',
    opportunity_currency_code: 'currency',
    stage: 'stage_slug',
    stagename: 'stage_slug',
    'deal stage': 'stage_slug',
    dealstage: 'stage_slug',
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
    hubspot_owner_id: 'owner_id',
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

export const MULTI_COLUMN_CSV_TARGETS: ReadonlySet<string> = new Set([
  'consent_state',
  'emails_json',
  'currency',
]);

const COMPANY_CURRENCY_COLUMN_SET: ReadonlySet<string> = new Set(COMPANY_RECOGNIZED_CURRENCY_COLUMNS);
const DEAL_CURRENCY_COLUMN_SET: ReadonlySet<string> = new Set(DEAL_RECOGNIZED_CURRENCY_COLUMNS);
const PRIMARY_EMAIL_PRECEDENCE = new Map<string, number>(
  PRIMARY_EMAIL_COLUMN_KEYS.map((key, idx) => [key, idx]),
);

function normalizeHeaderSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

const EMAIL_HEADER_TOKEN_RE = /(?:^|_)(?:e_?mails?)(?:\d+)?(?:$|_)/;
const NON_ADDRESS_EMAIL_HEADER_RE =
  /(?:^|_)(?:status|state|count|counts|num|number|verified|verification|confidence|score|quality|bounce|bounced|bounces|domain|domains|provider|opt_?out|opt_?in|permission|permissions|preference|preferences|consent|date|dates|time|timestamp|at|last|recent|next|opened|opens|open|clicked|clicks|click|replied|replies|reply|sent|sends|send|delivered|deliverability|delivery|subject|body|template|campaign|sequence|cadence|subscription|subscriptions|confirmation|format|language|locale|source|reason|error|flag|valid|invalid|catch_?all|risk|disposable|type|activity|engagement|name|id|has_email|is_email|for_emails|marketing_emails|sales_emails|hs_email)(?:$|_)/;

function isAdditionalEmailIdentityHeader(normalizedHeader: string): boolean {
  if (!normalizedHeader || isConsentImportColumn(normalizedHeader)) return false;
  if (NON_ADDRESS_EMAIL_HEADER_RE.test(normalizedHeader)) return false;
  return EMAIL_HEADER_TOKEN_RE.test(normalizedHeader);
}

function hasExplicitMajorDecimalFraction(rawAmount: string, numberFormat: MigrationNumberFormat): boolean {
  let s = rawAmount.trim().replace(/^[$€£¥₹\s]+|[$€£¥₹\s]+$/g, '');
  const hadSpaceThousands = /[\s\u00A0\u202F']/.test(s);
  s = s.replace(/[\s\u00A0\u202F']/g, '');
  const dotCount = (s.match(/\./g) ?? []).length;
  const commaCount = (s.match(/,/g) ?? []).length;
  if (dotCount === 0 && commaCount === 0) return false;
  if (dotCount > 0 && commaCount > 0) return true;
  if (dotCount > 1 || commaCount > 1) return false;
  if (commaCount === 1) {
    const [intPart = '', fracPart = ''] = s.split(',');
    if (hadSpaceThousands) return fracPart.length > 0;
    if (fracPart.length === 3 && intPart.length >= 1 && intPart.length <= 3 && intPart !== '0' && numberFormat !== 'eu') {
      return false;
    }
    return fracPart.length > 0;
  }
  const [intPart = '', fracPart = ''] = s.split('.');
  if (hadSpaceThousands) return fracPart.length > 0;
  if (fracPart.length === 3 && intPart.length >= 1 && intPart.length <= 3 && intPart !== '0' && numberFormat === 'eu') {
    return false;
  }
  return fracPart.length > 0;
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

  let primaryEmailHeader: string | null = null;
  if (objectSlug === 'person') {
    let bestRank = Number.POSITIVE_INFINITY;
    for (let idx = 0; idx < headers.length; idx++) {
      const h = headers[idx]!;
      const exactKey = h.trim().toLowerCase();
      const key = exactKey.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
      const headerSlug = normalizeHeaderSlug(h);
      const aliasTarget = aliases[exactKey] ?? aliases[key] ?? '';
      const isEmailCol =
        isRecognizedEmailColumn(headerSlug) ||
        aliasTarget === 'primary_email_norm' ||
        aliasTarget === 'emails_json' ||
        (!aliasTarget && isAdditionalEmailIdentityHeader(headerSlug));
      if (!isEmailCol) continue;
      const rank = PRIMARY_EMAIL_PRECEDENCE.get(headerSlug) ?? (PRIMARY_EMAIL_COLUMN_KEYS.length + idx);
      if (rank < bestRank) {
        bestRank = rank;
        primaryEmailHeader = h;
      }
    }
  }

  const mapping: Record<string, string> = {};
  const usedTargets = new Set<string>();
  for (const h of headers) {
    const key = h.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
    const exactKey = h.trim().toLowerCase();
    const headerSlug = normalizeHeaderSlug(h);
    let target = aliases[exactKey] ?? aliases[key] ?? '';

    if (objectSlug === 'person') {
      if (
        isRecognizedEmailColumn(headerSlug) ||
        target === 'primary_email_norm' ||
        target === 'emails_json' ||
        (!target && isAdditionalEmailIdentityHeader(headerSlug))
      ) {
        mapping[h] = h === primaryEmailHeader ? 'primary_email_norm' : 'emails_json';
        if (h === primaryEmailHeader) usedTargets.add('primary_email_norm');
        continue;
      }
      if (!target && isConsentImportColumn(headerSlug)) {
        target = 'consent_state';
      }
    } else if (objectSlug === 'deal' && DEAL_CURRENCY_COLUMN_SET.has(headerSlug)) {
      target = 'currency';
    } else if (objectSlug === 'company' && COMPANY_CURRENCY_COLUMN_SET.has(headerSlug)) {
      target = 'currency';
    }

    // Multiple opt-out/consent, additional email, or currency columns combine/cross-check fail-closed
    if (target && MULTI_COLUMN_CSV_TARGETS.has(target)) {
      mapping[h] = target;
    } else if (target && !usedTargets.has(target)) {
      mapping[h] = target;
      usedTargets.add(target);
    } else {
      mapping[h] = '';
    }
  }
  return mapping;
}

export interface DroppedEmailIdentityColumn {
  header: string;
  columnIndex: number;
  nonEmptyRowCount: number;
  identityCount: number;
}

export function detectDroppedEmailIdentityColumns(
  parsed: ParsedCsvPreview,
  mapping: Record<string, string>,
  objectSlug: string,
  opts?: { importMode?: 'standard' | 'gtm_router' },
): DroppedEmailIdentityColumn[] {
  if (objectSlug !== 'person') return [];
  const isGtmRouter = opts?.importMode === 'gtm_router';
  const dropped: DroppedEmailIdentityColumn[] = [];
  for (let colIdx = 0; colIdx < parsed.headers.length; colIdx++) {
    const header = parsed.headers[colIdx]!;
    const headerSlug = normalizeHeaderSlug(header);
    const target = mapping[header] ?? '';
    if (target === 'primary_email_norm') continue;
    if (!isGtmRouter && target === 'emails_json') continue;
    if (target === 'consent_state' || isConsentImportColumn(headerSlug)) continue;

    const isEmailHeader =
      isRecognizedEmailColumn(headerSlug) || isAdditionalEmailIdentityHeader(headerSlug);
    const isGtmDroppedSecondary = isGtmRouter && target === 'emails_json';
    if (!isEmailHeader && !isGtmDroppedSecondary && target) continue;

    let nonEmptyRowCount = 0;
    let identityCount = 0;
    for (const row of parsed.rows) {
      const emails = extractAllEmails(row[colIdx] ?? '');
      if (emails.length > 0) {
        nonEmptyRowCount += 1;
        identityCount += emails.length;
      }
    }
    if (!isEmailHeader && !isGtmDroppedSecondary && identityCount === 0) continue;
    dropped.push({
      header,
      columnIndex: colIdx,
      nonEmptyRowCount,
      identityCount,
    });
  }
  return dropped;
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

const MAJOR_UNIT_CSV_HEADER: Readonly<Record<string, string>> = {
  amount_cents: 'amount',
  arr_cents: 'arr',
  annual_revenue_cents: 'annual_revenue',
  estimated_arr_cents: 'estimated_arr',
  total_cents: 'total',
};

export function resolveEmittedCsvColumn(targetField: string, sourceHeader: string): string {
  const headerSlug = normalizeHeaderSlug(sourceHeader);
  if (!headerSlug.endsWith('_cents') && MAJOR_UNIT_CSV_HEADER[targetField]) {
    return MAJOR_UNIT_CSV_HEADER[targetField]!;
  }
  return targetField;
}

export interface NormalizedCellValueResult {
  value: string;
  currency?: string;
  moneyUnit?: 'major' | 'cents';
  deferredCurrencyPrecision?: boolean;
  invalid?: boolean;
  errorCode?: string;
  warning?: string;
}

export function normalizeCellValueDetailed(
  targetField: string,
  raw: string,
  sourceHeader?: string,
  opts?: {
    numberFormat?: MigrationNumberFormat;
    dateFormat?: MigrationDateFormat;
    moneyUnit?: 'major' | 'cents';
    explicitCurrency?: string;
    allowDeferredCurrencyPrecision?: boolean;
  },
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
    const emails = extractAllEmails(trimmed);
    return { value: emails[0] ?? '' };
  }
  if (targetField === 'emails_json') {
    const emails = extractAllEmails(trimmed);
    return { value: emails.length > 0 ? JSON.stringify(emails) : '' };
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
      if (
        !alreadyMinorUnits &&
        !opts?.explicitCurrency &&
        opts?.allowDeferredCurrencyPrecision &&
        (parsed.errorCode === 'AMBIGUOUS_NUMBER_FORMAT' || parsed.errorCode === 'EXCESS_FRACTIONAL_DIGITS')
      ) {
        const threeDec = parseCanonicalMoney({
          rawAmount: trimmed,
          rawCurrency: 'KWD',
          numberFormat: opts?.numberFormat ?? 'auto',
          alreadyMinorUnits: false,
        });
        if (threeDec.ok && threeDec.minorUnits !== undefined) {
          return {
            value: minorUnitsToMajorString(threeDec.minorUnits, 'KWD'),
            moneyUnit: 'major',
            deferredCurrencyPrecision: true,
          };
        }
      }
      return {
        value: '',
        invalid: true,
        ...(parsed.errorCode ? { errorCode: parsed.errorCode } : {}),
        ...(parsed.error || parsed.warning ? { warning: parsed.error ?? parsed.warning } : {}),
      };
    }
    if (parsed.minorUnits !== undefined) {
      if (alreadyMinorUnits) {
        return {
          value: String(parsed.minorUnits),
          moneyUnit: 'cents',
          ...(parsed.currency ? { currency: parsed.currency } : {}),
          ...(parsed.warning ? { warning: parsed.warning } : {}),
        };
      }
      const resolvedCcy = opts?.explicitCurrency ?? parsed.currency;
      let majorValue = minorUnitsToMajorString(parsed.minorUnits, resolvedCcy);
      if (!resolvedCcy) {
        const hasExplicitFrac = hasExplicitMajorDecimalFraction(trimmed, opts?.numberFormat ?? 'auto');
        if (!hasExplicitFrac && majorValue.endsWith('.00')) {
          majorValue = majorValue.slice(0, -3);
        }
        const bareSymbol =
          parsed.detectedCurrency === 'USD' && trimmed.includes('$')
            ? '$'
            : parsed.detectedCurrency === 'JPY' && trimmed.includes('¥')
              ? '¥'
              : '';
        if (bareSymbol) {
          majorValue = `${bareSymbol}${majorValue}`;
        }
      }
      return {
        value: majorValue,
        moneyUnit: 'major',
        ...(parsed.currency ? { currency: parsed.currency } : {}),
        ...(parsed.warning ? { warning: parsed.warning } : {}),
      };
    }
    return {
      value: '',
      moneyUnit: alreadyMinorUnits ? 'cents' : 'major',
      ...(parsed.currency ? { currency: parsed.currency } : {}),
      ...(parsed.warning ? { warning: parsed.warning } : {}),
    };
  }
  if (targetField === 'close_date') {
    const parsedDate = parseImportDate(trimmed, opts?.dateFormat ?? 'auto');
    if (!parsedDate.ok) {
      return {
        value: '',
        invalid: true,
        ...(parsedDate.code ? { errorCode: parsedDate.code } : {}),
        ...(parsedDate.message ? { warning: parsedDate.message } : {}),
      };
    }
    return { value: parsedDate.date ?? '' };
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
  opts?: {
    numberFormat?: MigrationNumberFormat;
    dateFormat?: MigrationDateFormat;
    moneyUnit?: 'major' | 'cents';
    explicitCurrency?: string;
    allowDeferredCurrencyPrecision?: boolean;
  },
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
  opts?: { numberFormat?: MigrationNumberFormat; dateFormat?: MigrationDateFormat; requiredField?: string },
): {
  csvText: string;
  mappedColumns: string[];
  totalSourceRows: number;
  validRowCount: number;
  duplicateKeyCount: number;
  missingDedupCount: number;
  invalidValueCount: number;
  suppressedCount: number;
  primaryEmailIdentityCount: number;
  additionalEmailIdentityCount: number;
  totalEmailIdentityCount: number;
  suppressedEmailIdentityCount: number;
  hasCurrencyOmittedMoneyRows: boolean;
  rejectedRows: ImportFailure[];
  submittedSourceRows: number[];
  rowStatusBySourceRow: Record<number, NormalizedRowStatus>;
  normalizedRowsBySourceRow: Record<number, Record<string, string>>;
  previewRows: Array<Record<string, string>>;
  warnings: string[];
} {
  const headerCollisions = detectNormalizedHeaderCollisions(parsed.headers);
  const warnings: string[] = headerCollisions.map((c) => c.warning);
  const widthEntries = parsed.widthErrorEntries ?? [];
  const totalSourceRows = parsed.totalSourceRows ?? (parsed.rows.length + widthEntries.length);

  const activePairs = parsed.headers
    .map((h, idx) => ({
      header: h,
      headerSlug: normalizeHeaderSlug(h),
      idx,
      target: mapping[h] ?? '',
    }))
    .filter((p) => p.target.length > 0);

  const unmappedCurrencyBearingCols = parsed.headers
    .map((h, idx) => ({ header: h, headerSlug: normalizeHeaderSlug(h), idx }))
    .filter((p) => !(mapping[p.header] ?? '') && isCurrencyBearingColumn(p.headerSlug));

  const consentPairs = activePairs.filter((p) => p.target === 'consent_state');
  const emailPairs = activePairs.filter((p) => p.target === 'primary_email_norm' || p.target === 'emails_json');
  const currencyPairs = activePairs.filter((p) => p.target === 'currency');
  const otherPairs = activePairs
    .filter(
      (p) =>
        p.target !== 'consent_state' &&
        p.target !== 'primary_email_norm' &&
        p.target !== 'emails_json' &&
        p.target !== 'currency',
    )
    .map((p) => ({
      ...p,
      emittedColumn: resolveEmittedCsvColumn(p.target, p.header),
      isMoney:
        MONEY_TARGET_FIELDS.has(p.target) || p.headerSlug.endsWith('_cents') || p.target.endsWith('_cents'),
      isExplicitMinorUnit: p.headerSlug.endsWith('_cents'),
    }));

  const hasExplicitEmailsJsonCol = emailPairs.some((p) => p.target === 'emails_json');
  const hasMoneyMapping = otherPairs.some((p) => p.isMoney);

  const baseMappedColumns: string[] = [];
  const addedBaseCols = new Set<string>();
  const pushBaseCol = (col: string) => {
    if (!addedBaseCols.has(col)) {
      addedBaseCols.add(col);
      baseMappedColumns.push(col);
    }
  };
  for (const pair of activePairs) {
    if (pair.target === 'consent_state') continue;
    if (pair.target === 'primary_email_norm') {
      pushBaseCol('primary_email_norm');
    } else if (pair.target === 'emails_json') {
      pushBaseCol('primary_email_norm');
      pushBaseCol('emails_json');
    } else if (pair.target === 'currency') {
      pushBaseCol('currency');
    } else {
      pushBaseCol(resolveEmittedCsvColumn(pair.target, pair.header));
    }
  }
  if (consentPairs.length > 0) {
    pushBaseCol('consent_state');
  }

  const rowStatusBySourceRow: Record<number, NormalizedRowStatus> = {};
  const normalizedRowsBySourceRow: Record<number, Record<string, string>> = {};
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
      primaryEmailIdentityCount: 0,
      additionalEmailIdentityCount: 0,
      totalEmailIdentityCount: 0,
      suppressedEmailIdentityCount: 0,
      hasCurrencyOmittedMoneyRows: false,
      rejectedRows,
      submittedSourceRows: [],
      rowStatusBySourceRow,
      normalizedRowsBySourceRow,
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
  let primaryEmailIdentityCount = 0;
  let additionalEmailIdentityCount = 0;
  let suppressedEmailIdentityCount = 0;
  let hasCurrencyOmittedMoneyRows = false;
  const validEntries: Array<{ sourceRow: number; obj: Record<string, string> }> = [];
  const submittedSourceRows: number[] = [];
  const previewRows: Array<Record<string, string>> = [];
  let needsInferredCurrencyCol = false;
  let needsEmailsJsonCol = hasExplicitEmailsJsonCol;

  for (let rowIdx = 0; rowIdx < parsed.rows.length; rowIdx++) {
    const row = parsed.rows[rowIdx]!;
    const sourceRow = parsed.rowSourceNumbers?.[rowIdx] ?? rowIdx + 1;
    const obj: Record<string, string> = {};
    const rowErrorReasons: string[] = [];

    // 1. Validate ALL mapped currency columns first and cross-check for conflicts.
    let explicitCurrency: string | undefined;
    let currencyInvalid = false;
    if (currencyPairs.length > 0) {
      const seenCurrencies = new Map<string, string>();
      for (const pair of currencyPairs) {
        const rawCurrency = (row[pair.idx] ?? '').trim();
        if (!rawCurrency) continue;
        const ccyCheck = normalizeIsoCurrency(rawCurrency);
        if (!ccyCheck.ok) {
          currencyInvalid = true;
          rowErrorReasons.push(ccyCheck.message);
          warnings.push(`Row ${sourceRow}: column "${pair.header}" — ${ccyCheck.message}`);
        } else if (ccyCheck.currency) {
          if (!seenCurrencies.has(ccyCheck.currency)) {
            seenCurrencies.set(ccyCheck.currency, pair.header);
          }
        }
      }
      if (!currencyInvalid && seenCurrencies.size > 1) {
        currencyInvalid = true;
        const detail = [...seenCurrencies.entries()].map(([ccy, hdr]) => `${hdr}="${ccy}"`).join(', ');
        const msg = `Conflicting currency columns (${detail})`;
        rowErrorReasons.push(msg);
        warnings.push(`Row ${sourceRow}: ${msg}`);
      } else if (!currencyInvalid && seenCurrencies.size === 1) {
        explicitCurrency = [...seenCurrencies.keys()][0];
      }
      obj.currency = currencyInvalid ? '' : (explicitCurrency ?? '');
    }

    // Check unmapped currency-bearing columns when the row carries a monetary amount.
    if (hasMoneyMapping && unmappedCurrencyBearingCols.length > 0) {
      const rowHasMoney = otherPairs.some((p) => p.isMoney && (row[p.idx] ?? '').trim().length > 0);
      if (rowHasMoney) {
        const populatedUnmapped = unmappedCurrencyBearingCols
          .map((c) => ({ ...c, rawValue: (row[c.idx] ?? '').trim() }))
          .filter((c) => c.rawValue.length > 0);
        if (populatedUnmapped.length > 0) {
          if (!explicitCurrency && !currencyInvalid) {
            currencyInvalid = true;
            const detail = populatedUnmapped.map((c) => `${c.header}="${c.rawValue}"`).join(', ');
            const msg = `Unrecognized currency-bearing column(s) ${detail} cannot be ignored alongside a monetary amount`;
            rowErrorReasons.push(msg);
            warnings.push(`Row ${sourceRow}: ${msg}`);
          } else if (explicitCurrency && !currencyInvalid) {
            const conflicting = populatedUnmapped.filter((c) => {
              const checked = normalizeIsoCurrency(c.rawValue);
              return !checked.ok || checked.currency !== explicitCurrency;
            });
            if (conflicting.length > 0) {
              currencyInvalid = true;
              const detail = conflicting.map((c) => `${c.header}="${c.rawValue}"`).join(', ');
              const msg = `Unrecognized currency-bearing column(s) ${detail} conflict with ${explicitCurrency}`;
              rowErrorReasons.push(msg);
              warnings.push(`Row ${sourceRow}: ${msg}`);
            }
          }
        }
      }
    }

    // 2. Collect ALL email identities across ALL mapped email columns and multi-value cells.
    let rowIdentities: { primaryEmail: string | null; secondaryEmails: string[]; allEmails: string[] } = {
      primaryEmail: null,
      secondaryEmails: [],
      allEmails: [],
    };
    if (emailPairs.length > 0) {
      const rowEmailEntries: Array<{
        normalizedHeader: string;
        targetField: string;
        value: string;
        explicitPrimary?: boolean;
      }> = [];
      for (const pair of emailPairs) {
        const rawCell = (row[pair.idx] ?? '').trim();
        if (!rawCell) continue;
        rowEmailEntries.push({
          normalizedHeader: pair.headerSlug,
          targetField: pair.target,
          value: rawCell,
          ...(pair.target === 'primary_email_norm' ? { explicitPrimary: true } : {}),
        });
      }
      rowIdentities = extractContactEmailIdentitiesFromRow({}, rowEmailEntries);
      obj.primary_email_norm = rowIdentities.primaryEmail ?? '';
      if (rowIdentities.secondaryEmails.length > 0) {
        needsEmailsJsonCol = true;
      }
      if (rowIdentities.allEmails.length > 0) {
        obj.emails_json = JSON.stringify(rowIdentities.allEmails);
      } else if (hasExplicitEmailsJsonCol) {
        obj.emails_json = '';
      }
    }

    // 3. Evaluate all other columns with explicitCurrency context (preserving raw major-unit decimals).
    let inferredCurrency: string | undefined;
    let rowHasCurrencyOmittedMoney = false;
    const allowDeferredCurrencyPrecision = !createOnlyMode && !explicitCurrency && !currencyInvalid;
    for (const pair of otherPairs) {
      const rawVal = row[pair.idx] ?? '';
      const detailed = normalizeCellValueDetailed(pair.target, rawVal, pair.header, {
        ...opts,
        explicitCurrency: currencyInvalid ? undefined : explicitCurrency,
        allowDeferredCurrencyPrecision,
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
      if (
        pair.isMoney &&
        !pair.isExplicitMinorUnit &&
        detailed.value &&
        !explicitCurrency &&
        !detailed.currency
      ) {
        rowHasCurrencyOmittedMoney = true;
      }
      obj[pair.emittedColumn] = detailed.value;
    }

    if (!explicitCurrency && !currencyInvalid && inferredCurrency) {
      obj.currency = inferredCurrency;
      if (currencyPairs.length === 0) {
        needsInferredCurrencyCol = true;
      }
      rowHasCurrencyOmittedMoney = false;
    }

    if (consentPairs.length > 0) {
      const consentEntries: Array<readonly [string, unknown]> = [];
      for (const pair of consentPairs) {
        const rawCell = (row[pair.idx] ?? '').trim();
        if (!rawCell) continue;
        const colKey = isConsentImportColumn(pair.headerSlug) ? pair.headerSlug : 'consent_state';
        consentEntries.push([colKey, rawCell]);
      }
      const resolvedConsent = resolveConsentEntries(
        consentEntries,
        'csv',
        obj.primary_email_norm || `row ${sourceRow}`,
        warnings,
      );
      obj.consent_state = resolvedConsent ?? '';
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

    if (rowHasCurrencyOmittedMoney) {
      hasCurrencyOmittedMoneyRows = true;
    }
    if (emailPairs.length > 0) {
      if (rowIdentities.primaryEmail) primaryEmailIdentityCount += 1;
      additionalEmailIdentityCount += rowIdentities.secondaryEmails.length;
    }
    if (obj.consent_state === 'withdrawn') {
      suppressedCount += 1;
      suppressedEmailIdentityCount += rowIdentities.allEmails.length || (obj.primary_email_norm ? 1 : 0);
    }

    validEntries.push({ sourceRow, obj });
    submittedSourceRows.push(sourceRow);
    rowStatusBySourceRow[sourceRow] = { status: 'ready' };
    normalizedRowsBySourceRow[sourceRow] = obj;
    if (previewRows.length < 5) previewRows.push(obj);
  }

  let mappedColumns = [...baseMappedColumns];
  if (needsEmailsJsonCol && !mappedColumns.includes('emails_json')) {
    const primaryIdx = mappedColumns.indexOf('primary_email_norm');
    if (primaryIdx >= 0) {
      mappedColumns.splice(primaryIdx + 1, 0, 'emails_json');
    } else {
      mappedColumns.push('emails_json');
    }
  }
  if (needsInferredCurrencyCol && !mappedColumns.includes('currency')) {
    mappedColumns = [...mappedColumns, 'currency'];
  }
  if (!needsEmailsJsonCol) {
    for (const entry of validEntries) {
      delete entry.obj.emails_json;
    }
  }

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
    primaryEmailIdentityCount,
    additionalEmailIdentityCount,
    totalEmailIdentityCount: primaryEmailIdentityCount + additionalEmailIdentityCount,
    suppressedEmailIdentityCount,
    hasCurrencyOmittedMoneyRows,
    rejectedRows,
    submittedSourceRows,
    rowStatusBySourceRow,
    normalizedRowsBySourceRow,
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
  code?: string;
  message?: string;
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
  wonRevenueByQuarter?: Record<string, Record<string, number>>;
  unattributedWonCents?: number;
  warnings: string[];
}

export function buildMigrationRequestPayload(input: {
  source: Exclude<CsvImportSource, 'generic'>;
  objectSlug: 'company' | 'person' | 'deal';
  csvRaw: string;
  dryRun: boolean;
  numberFormat: MigrationNumberFormat;
  dateFormat?: MigrationDateFormat;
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
    ...(input.dateFormat ? { date_format: input.dateFormat } : {}),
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
          code: typeof c.code === 'string' ? c.code : undefined,
          message: typeof c.message === 'string' ? c.message : undefined,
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
  const wonQuarterRaw =
    json.won_revenue_by_quarter &&
    typeof json.won_revenue_by_quarter === 'object' &&
    !Array.isArray(json.won_revenue_by_quarter)
      ? (json.won_revenue_by_quarter as Record<string, unknown>)
      : null;
  let wonRevenueByQuarter: Record<string, Record<string, number>> | undefined;
  if (wonQuarterRaw) {
    wonRevenueByQuarter = {};
    for (const [quarter, ccyMapRaw] of Object.entries(wonQuarterRaw)) {
      if (!ccyMapRaw || typeof ccyMapRaw !== 'object' || Array.isArray(ccyMapRaw)) continue;
      const ccyMap: Record<string, number> = {};
      for (const [ccy, val] of Object.entries(ccyMapRaw as Record<string, unknown>)) {
        if (typeof val === 'number' && Number.isFinite(val)) ccyMap[ccy] = val;
      }
      if (Object.keys(ccyMap).length > 0) wonRevenueByQuarter[quarter] = ccyMap;
    }
  }
  const unattributedWonCents =
    typeof json.unattributed_won_cents === 'number' && Number.isFinite(json.unattributed_won_cents)
      ? json.unattributed_won_cents
      : undefined;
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
    ...(wonRevenueByQuarter ? { wonRevenueByQuarter } : {}),
    ...(unattributedWonCents !== undefined ? { unattributedWonCents } : {}),
    warnings,
  };
}

// ===========================================================================
// RESUMABLE BROWSER CSV IMPORT FINGERPRINT & RELOAD RECOVERY
// ===========================================================================

const CSV_SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/**
 * Synchronous FIPS 180-4 SHA-256 hex digest over UTF-8 text.
 * Matches server `sha256Hex(csvText)` byte-for-byte across browser HTTP/HTTPS origins and Node SSR.
 */
export function computeCsvTextSha256(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + CSV_SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, '0')).join('');
}

export function computeCsvOperationFingerprint(input: {
  objectSlug: string;
  uniqueField: string;
  csvText: string;
  mapping?: Record<string, string>;
}): string {
  const fileSha256 = computeCsvTextSha256(input.csvText);
  const canonicalMapping = Object.entries(input.mapping ?? {})
    .filter(([, value]) => Boolean(value))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return computeCsvTextSha256(
    JSON.stringify({
      objectSlug: input.objectSlug,
      uniqueField: input.uniqueField,
      fileSha256,
      mapping: canonicalMapping,
    }),
  );
}

export const CSV_IMPORT_PENDING_STORAGE_KEY = 'archway.crm.pending_csv_imports.v1';

export interface PersistedCsvImportOperation {
  operationFingerprint: string;
  fileSha256: string;
  manifestId: string | null;
  objectSlug: string;
  uniqueField: string;
  totalRows: number;
  chunkSize: number;
  fileName?: string;
  startedAt: string;
  status: 'running' | 'partial' | 'unconfirmed';
  committedChunks: number[];
  totalChunks: number;
}

export interface IncompleteImportManifestSummary {
  id: string;
  object_slug: string;
  unique_field: string;
  file_sha256: string;
  chunk_size: number;
  total_source_rows: number;
  total_chunks: number;
  committed_chunks_json: number[];
  status: 'running' | 'partial';
  created_at: string;
  updated_at: string;
}

export interface MatchedIncompleteImport {
  key: string;
  manifestId: string | null;
  fileSha256: string;
  objectSlug: string;
  uniqueField: string;
  totalRows: number;
  committedChunks: number[];
  totalChunks: number;
  status: 'running' | 'partial' | 'unconfirmed';
  startedAt: string;
  fileName?: string;
  exactFileMatch: boolean;
  source: 'server' | 'local';
}

function getBrowserLocalStorage(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function parseCommittedChunkIndices(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const nums: number[] = [];
  for (const item of raw) {
    const n = typeof item === 'number' ? item : Number(item);
    if (Number.isInteger(n) && n >= 0) nums.push(n);
  }
  return [...new Set(nums)].sort((a, b) => a - b);
}

export function readPersistedCsvImportOperations(
  storage?: Pick<Storage, 'getItem'> | null,
): PersistedCsvImportOperation[] {
  const store = storage === undefined ? getBrowserLocalStorage() : storage;
  if (!store) return [];
  try {
    const raw = store.getItem(CSV_IMPORT_PENDING_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
      .map((item): PersistedCsvImportOperation | null => {
        const fileSha256 = typeof item.fileSha256 === 'string' ? item.fileSha256.trim().toLowerCase() : '';
        const objectSlug = typeof item.objectSlug === 'string' ? item.objectSlug.trim() : '';
        const uniqueField = typeof item.uniqueField === 'string' ? item.uniqueField.trim() : '';
        if (!fileSha256 || !objectSlug || !uniqueField) return null;
        const status =
          item.status === 'partial' || item.status === 'unconfirmed' ? item.status : 'running';
        return {
          operationFingerprint:
            typeof item.operationFingerprint === 'string' && item.operationFingerprint
              ? item.operationFingerprint
              : fileSha256,
          fileSha256,
          manifestId: typeof item.manifestId === 'string' && item.manifestId.trim() ? item.manifestId.trim() : null,
          objectSlug,
          uniqueField,
          totalRows: typeof item.totalRows === 'number' && Number.isFinite(item.totalRows) ? item.totalRows : 0,
          chunkSize: typeof item.chunkSize === 'number' && Number.isFinite(item.chunkSize) ? item.chunkSize : 250,
          ...(typeof item.fileName === 'string' && item.fileName ? { fileName: item.fileName } : {}),
          startedAt: typeof item.startedAt === 'string' && item.startedAt ? item.startedAt : new Date(0).toISOString(),
          status,
          committedChunks: parseCommittedChunkIndices(item.committedChunks),
          totalChunks: typeof item.totalChunks === 'number' && Number.isFinite(item.totalChunks) ? item.totalChunks : 0,
        };
      })
      .filter((x): x is PersistedCsvImportOperation => x !== null);
  } catch {
    return [];
  }
}

export function upsertPersistedCsvImportOperation(
  op: PersistedCsvImportOperation,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): PersistedCsvImportOperation[] {
  const store = storage === undefined ? getBrowserLocalStorage() : storage;
  const existing = readPersistedCsvImportOperations(store);
  const filtered = existing.filter(
    (item) =>
      item.operationFingerprint !== op.operationFingerprint &&
      !(op.manifestId && item.manifestId === op.manifestId) &&
      !(
        item.objectSlug === op.objectSlug &&
        item.uniqueField === op.uniqueField &&
        item.fileSha256 === op.fileSha256
      ),
  );
  const next = [op, ...filtered].slice(0, 20);
  try {
    store?.setItem(CSV_IMPORT_PENDING_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore quota/storage errors in restricted browser contexts
  }
  return next;
}

export function removePersistedCsvImportOperation(
  match: {
    operationFingerprint?: string | null;
    manifestId?: string | null;
    fileSha256?: string | null;
    objectSlug?: string;
    uniqueField?: string | null;
  },
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): PersistedCsvImportOperation[] {
  const store = storage === undefined ? getBrowserLocalStorage() : storage;
  const existing = readPersistedCsvImportOperations(store);
  const next = existing.filter((item) => {
    if (match.operationFingerprint && item.operationFingerprint === match.operationFingerprint) return false;
    if (match.manifestId && item.manifestId === match.manifestId) return false;
    if (
      match.fileSha256 &&
      item.fileSha256 === match.fileSha256.toLowerCase() &&
      (!match.objectSlug || item.objectSlug === match.objectSlug) &&
      (!match.uniqueField || item.uniqueField === match.uniqueField)
    ) {
      return false;
    }
    return true;
  });
  try {
    store?.setItem(CSV_IMPORT_PENDING_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
  return next;
}

export function findMatchingIncompleteImport(input: {
  objectSlug: string;
  uniqueField?: string | null;
  fileSha256?: string | null;
  operationFingerprint?: string | null;
  localOps: readonly PersistedCsvImportOperation[];
  serverManifests: readonly IncompleteImportManifestSummary[];
}): MatchedIncompleteImport | null {
  const sha = input.fileSha256?.trim().toLowerCase() || null;
  const uniqueField = input.uniqueField?.trim() || null;
  const scopedServer = input.serverManifests.filter(
    (m) => m.object_slug === input.objectSlug && (!uniqueField || m.unique_field === uniqueField),
  );
  const scopedLocal = input.localOps.filter(
    (op) => op.objectSlug === input.objectSlug && (!uniqueField || op.uniqueField === uniqueField),
  );

  // 1. Exact fileSha256 match on server manifests first (authoritative manifestId + committed chunks)
  if (sha) {
    const exactServer = scopedServer.find((m) => m.file_sha256.toLowerCase() === sha);
    if (exactServer) {
      const localCompanion = scopedLocal.find(
        (op) => op.manifestId === exactServer.id || op.fileSha256.toLowerCase() === sha,
      );
      return {
        key: `server:${exactServer.id}`,
        manifestId: exactServer.id,
        fileSha256: exactServer.file_sha256.toLowerCase(),
        objectSlug: exactServer.object_slug,
        uniqueField: exactServer.unique_field,
        totalRows: Number(exactServer.total_source_rows ?? 0),
        committedChunks: parseCommittedChunkIndices(exactServer.committed_chunks_json),
        totalChunks: Number(exactServer.total_chunks ?? 0),
        status: exactServer.status,
        startedAt: exactServer.updated_at || exactServer.created_at,
        fileName: localCompanion?.fileName,
        exactFileMatch: true,
        source: 'server',
      };
    }

    const exactLocal = scopedLocal.find(
      (op) =>
        (input.operationFingerprint && op.operationFingerprint === input.operationFingerprint) ||
        op.fileSha256.toLowerCase() === sha,
    );
    if (exactLocal) {
      return {
        key: `local:${exactLocal.manifestId ?? exactLocal.operationFingerprint}`,
        manifestId: exactLocal.manifestId,
        fileSha256: exactLocal.fileSha256.toLowerCase(),
        objectSlug: exactLocal.objectSlug,
        uniqueField: exactLocal.uniqueField,
        totalRows: exactLocal.totalRows,
        committedChunks: exactLocal.committedChunks,
        totalChunks: exactLocal.totalChunks,
        status: exactLocal.status,
        startedAt: exactLocal.startedAt,
        fileName: exactLocal.fileName,
        exactFileMatch: true,
        source: 'local',
      };
    }
    return null;
  }

  // 2. No file loaded yet: surface the most recent incomplete server manifest or persisted local operation
  const latestServer = scopedServer[0];
  if (latestServer) {
    const localCompanion = scopedLocal.find(
      (op) => op.manifestId === latestServer.id || op.fileSha256.toLowerCase() === latestServer.file_sha256.toLowerCase(),
    );
    return {
      key: `server:${latestServer.id}`,
      manifestId: latestServer.id,
      fileSha256: latestServer.file_sha256.toLowerCase(),
      objectSlug: latestServer.object_slug,
      uniqueField: latestServer.unique_field,
      totalRows: Number(latestServer.total_source_rows ?? 0),
      committedChunks: parseCommittedChunkIndices(latestServer.committed_chunks_json),
      totalChunks: Number(latestServer.total_chunks ?? 0),
      status: latestServer.status,
      startedAt: latestServer.updated_at || latestServer.created_at,
      fileName: localCompanion?.fileName,
      exactFileMatch: false,
      source: 'server',
    };
  }

  const latestLocal = scopedLocal[0];
  if (latestLocal) {
    return {
      key: `local:${latestLocal.manifestId ?? latestLocal.operationFingerprint}`,
      manifestId: latestLocal.manifestId,
      fileSha256: latestLocal.fileSha256.toLowerCase(),
      objectSlug: latestLocal.objectSlug,
      uniqueField: latestLocal.uniqueField,
      totalRows: latestLocal.totalRows,
      committedChunks: latestLocal.committedChunks,
      totalChunks: latestLocal.totalChunks,
      status: latestLocal.status,
      startedAt: latestLocal.startedAt,
      fileName: latestLocal.fileName,
      exactFileMatch: false,
      source: 'local',
    };
  }

  return null;
}

export function shouldBlockNewCreateOnlyImport(
  matched: MatchedIncompleteImport | null,
  uniqueField: string | null | undefined,
  duplicateRiskConfirmed: boolean,
): boolean {
  return Boolean(matched && uniqueField === 'none' && !duplicateRiskConfirmed);
}

export function formatCurrencyTotals(totals: Record<string, number>): string[] {
  return Object.entries(totals)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, minorUnits]) =>
      formatCanonicalMoney(minorUnits, currency, { symbol: false, includeCode: true }),
    );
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
