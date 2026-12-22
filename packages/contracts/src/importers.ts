import { parseCsvRecords } from './csv.js';

export type MigrationSource = 'salesforce' | 'hubspot' | 'folk';

export interface NormalizedMigrationBundle {
  source: MigrationSource;
  companies: Array<Record<string, unknown>>;
  people: Array<Record<string, unknown>>;
  deals: Array<Record<string, unknown>>;
  listAssignments: Array<{ listSlug: string; listName: string; email: string }>;
  warnings: string[];
}

function slugify(raw: string): string {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!s) return 'imported_list';
  return (/^[a-z]/.test(s) ? s : `l_${s}`).slice(0, 62);
}

function mapStageName(raw: unknown): { stageSlug: string; status: 'open' | 'won' | 'lost' } {
  const s = String(raw ?? '').trim().toLowerCase();
  if (/closed\s*won|won\b|contract\s*signed/.test(s)) return { stageSlug: 'closed_won', status: 'won' };
  if (/closed\s*lost|lost\b|disqualified/.test(s)) return { stageSlug: 'closed_lost', status: 'lost' };
  if (/negotiat|decision|contract\s*sent|review/.test(s)) return { stageSlug: 'negotiation', status: 'open' };
  if (/proposal|quote|presentation/.test(s)) return { stageSlug: 'proposal', status: 'open' };
  if (/sample|demo|discover|qualified/.test(s)) return { stageSlug: 'sample_review', status: 'open' };
  return { stageSlug: 'qualification', status: 'open' };
}

function parseMoneyCents(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw);
  const cleaned = String(raw ?? '').replace(/[$,\s]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function splitFullName(full: string): { first_name: string; last_name?: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { first_name: parts[0] ?? '' };
  return { first_name: parts[0]!, last_name: parts.slice(1).join(' ') };
}

/**
 * Deterministic one-click migration normalizer for Salesforce, HubSpot, and Folk CRM exports.
 * Preserves unknown columns safely in `custom_fields` and external IDs in `external_refs`.
 */
export function parseIncumbentCrmExport(
  source: MigrationSource,
  files: {
    companiesCsv?: string;
    peopleCsv?: string;
    dealsCsv?: string;
  },
  opts: { defaultPipelineSlug?: string } = {},
): NormalizedMigrationBundle {
  const defaultPipeline = opts.defaultPipelineSlug ?? 'wholesale';
  const companies: Array<Record<string, unknown>> = [];
  const people: Array<Record<string, unknown>> = [];
  const deals: Array<Record<string, unknown>> = [];
  const listAssignments: Array<{ listSlug: string; listName: string; email: string }> = [];
  const warnings: string[] = [];

  if (files.companiesCsv?.trim()) {
    const parsed = parseCsvRecords(files.companiesCsv, 'raw_import');
    for (const r of parsed.rows) {
      const name = String(r.name ?? r.account_name ?? r.company_name ?? r.company ?? '').trim();
      const domain = String(
        r.website ?? r.company_domain_name ?? r.domain ?? r.domain_norm ?? r.urls ?? '',
      ).trim();
      if (!name && !domain) {
        warnings.push(`${source}: skipped empty company row`);
        continue;
      }
      const extId = String(r.id ?? r.account_id ?? r.record_id ?? r.external_id__c ?? '').trim();
      const arr = parseMoneyCents(r.annualrevenue ?? r.annual_revenue ?? r.arr ?? 0);
      const knownKeys = new Set([
        'name', 'account_name', 'company_name', 'company', 'website', 'company_domain_name',
        'domain', 'domain_norm', 'urls', 'industry', 'annualrevenue', 'annual_revenue', 'arr',
        'id', 'account_id', 'record_id', 'external_id__c', 'lifecycle_stage', 'type',
      ]);
      const customFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        if (!knownKeys.has(k) && v !== undefined && v !== '') customFields[k] = v;
      }
      companies.push({
        name: name || domain,
        domain_norm: domain || undefined,
        industry: r.industry ? String(r.industry) : undefined,
        arr_cents: arr > 0 ? arr : undefined,
        lifecycle_stage: /customer|client/i.test(String(r.lifecycle_stage ?? r.type ?? '')) ? 'customer' : 'prospect',
        external_refs: extId ? { [`${source}_id`]: extId } : {},
        custom_fields: customFields,
      });
    }
  }

  if (files.peopleCsv?.trim()) {
    const parsed = parseCsvRecords(files.peopleCsv, 'raw_import');
    for (const r of parsed.rows) {
      const email = String(r.email ?? r.primary_email ?? r.email_address ?? r.emails ?? '').split(/[;,]/)[0]!.trim();
      if (!email) {
        warnings.push(`${source}: skipped contact row without email`);
        continue;
      }
      let firstName = String(r.firstname ?? r.first_name ?? '').trim();
      let lastName = String(r.lastname ?? r.last_name ?? '').trim();
      if (!firstName && (r.full_name || r.name)) {
        const split = splitFullName(String(r.full_name ?? r.name));
        firstName = split.first_name;
        lastName = split.last_name ?? '';
      }
      const companyDomain = String(
        r.company_domain ?? r.associated_company_domain ?? r.website ?? '',
      ).trim() || undefined;
      const companyName = String(
        r.account_name ?? r.associated_company ?? r.company ?? r.company_name ?? '',
      ).trim() || undefined;

      // Folk CRM groups -> Archway CRM curated lists
      const groupsRaw = String(r.groups ?? r.folk_groups ?? r.list ?? '').trim();
      if (groupsRaw) {
        for (const g of groupsRaw.split(/[;,|]/).map((x) => x.trim()).filter(Boolean)) {
          listAssignments.push({ listSlug: slugify(g), listName: g, email: email.toLowerCase() });
        }
      }

      const knownKeys = new Set([
        'email', 'primary_email', 'email_address', 'emails', 'firstname', 'first_name',
        'lastname', 'last_name', 'full_name', 'name', 'title', 'job_title', 'role',
        'company_domain', 'associated_company_domain', 'website', 'account_name',
        'associated_company', 'company', 'company_name', 'groups', 'folk_groups', 'list',
        'id', 'record_id', 'contact_id',
      ]);
      const customFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        if (!knownKeys.has(k) && v !== undefined && v !== '') customFields[k] = v;
      }

      people.push({
        first_name: firstName || undefined,
        last_name: lastName || undefined,
        primary_email_norm: email,
        title: String(r.title ?? r.job_title ?? r.role ?? '').trim() || undefined,
        company_domain: companyDomain,
        company_name: companyName,
        custom_fields: customFields,
      });
    }
  }

  if (files.dealsCsv?.trim()) {
    const parsed = parseCsvRecords(files.dealsCsv, 'raw_import');
    for (const r of parsed.rows) {
      const title = String(r.name ?? r.opportunity_name ?? r.deal_name ?? r.title ?? '').trim();
      if (!title) {
        warnings.push(`${source}: skipped deal row without title`);
        continue;
      }
      const mapped = mapStageName(r.stagename ?? r.deal_stage ?? r.stage ?? r.status);
      const amountCents = parseMoneyCents(r.amount ?? r.deal_value ?? r.value ?? 0);
      const closeRaw = String(r.closedate ?? r.close_date ?? '').trim();
      const closeDate = /^\d{4}-\d{2}-\d{2}/.test(closeRaw) ? closeRaw.slice(0, 10) : undefined;
      const companyDomain = String(r.company_domain ?? r.account_domain ?? '').trim() || undefined;
      const companyName = String(r.account_name ?? r.associated_company ?? r.company ?? '').trim() || undefined;
      const contactEmail = String(r.contact_email ?? r.primary_contact_email ?? '').trim() || undefined;

      deals.push({
        title,
        pipeline_slug: defaultPipeline,
        stage_slug: mapped.stageSlug,
        status: mapped.status,
        amount_cents: amountCents,
        close_date: closeDate,
        company_domain: companyDomain,
        company_name: companyName,
        contact_email: contactEmail,
      });
    }
  }

  return { source, companies, people, deals, listAssignments, warnings };
}
