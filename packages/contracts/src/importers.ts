import { parseCsvRecords } from './csv.js';
import { normalizeDomain, normalizeEmail, slugify } from './normalize.js';

export type MigrationSource = 'salesforce' | 'hubspot' | 'folk' | 'attio' | 'apollo';

export interface NormalizedMigrationBundle {
  source: MigrationSource;
  companies: Array<Record<string, unknown>>;
  people: Array<Record<string, unknown>>;
  deals: Array<Record<string, unknown>>;
  listAssignments: Array<{ listSlug: string; listName: string; email: string }>;
  warnings: string[];
}

export interface PipelineStageRef {
  slug: string;
  name?: string;
  stage_category?: 'open' | 'won' | 'lost';
  position?: number;
}

const OPEN_STAGE_FALLBACKS: Record<string, readonly string[]> = {
  qualification: ['qualification', 'inbound_application', 'inbound_mql', 'warm_intro', 'new_brief', 'discovery'],
  discovery: ['discovery', 'sample_review', 'scoping', 'discovery_audit', 'technical_demo', 'qualification'],
  sample_review: ['sample_review', 'discovery', 'scoping', 'discovery_audit', 'technical_demo', 'qualification'],
  proposal: ['proposal', 'proposal_scope', 'negotiation', 'sow_deposit', 'security_legal'],
  negotiation: ['negotiation', 'sow_deposit', 'security_legal', 'proposal', 'proposal_scope'],
};

function mapStageName(
  raw: unknown,
  pipelineSlug = 'sales',
  validStages?: readonly PipelineStageRef[],
): { stageSlug: string; status: 'open' | 'won' | 'lost' } {
  const s = String(raw ?? '').trim().toLowerCase();
  const isWholesale =
    pipelineSlug === 'wholesale' ||
    pipelineSlug.startsWith('wholesale_') ||
    Boolean(validStages?.some((st) => st.slug === 'sample_review'));

  if (/closed\s*won|\bwon\b|contract\s*signed/.test(s)) return { stageSlug: 'closed_won', status: 'won' };
  if (/closed\s*lost|\blost\b|disqualif|declin/.test(s)) return { stageSlug: 'closed_lost', status: 'lost' };
  if (isWholesale && /sample|demo|discover/.test(s)) return { stageSlug: 'sample_review', status: 'open' };
  if (/sample/.test(s)) return { stageSlug: 'discovery', status: 'open' };
  if (/negotiat|decision|contract|review/.test(s)) return { stageSlug: 'negotiation', status: 'open' };
  if (/propos|quote|presentation/.test(s)) return { stageSlug: 'proposal', status: 'open' };
  if (/discover|demo|scop/.test(s)) return { stageSlug: 'discovery', status: 'open' };
  if (/qualif|lead|inbound|new|prospect/.test(s)) return { stageSlug: 'qualification', status: 'open' };
  return { stageSlug: 'qualification', status: 'open' };
}

export function resolveImportedDealStage(
  mapped: { stageSlug: string; status: 'open' | 'won' | 'lost'; rawStage?: string },
  pipelineStages: readonly PipelineStageRef[],
): { stageSlug: string; status: 'open' | 'won' | 'lost' } {
  if (pipelineStages.length === 0) {
    return { stageSlug: mapped.stageSlug, status: mapped.status };
  }

  const ordered = [...pipelineStages].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const bySlug = new Map(ordered.map((st) => [st.slug, st]));
  const categoryOf = (st: PipelineStageRef): 'open' | 'won' | 'lost' =>
    st.stage_category === 'won' || st.stage_category === 'lost' ? st.stage_category : 'open';

  const raw = mapped.rawStage?.trim().toLowerCase() ?? '';
  if (raw) {
    const rawSlug = raw.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const exactRaw = ordered.find(
      (st) => st.slug === raw || st.slug === rawSlug || (st.name && st.name.trim().toLowerCase() === raw),
    );
    if (exactRaw) {
      return { stageSlug: exactRaw.slug, status: categoryOf(exactRaw) };
    }
  }

  const exactMapped = bySlug.get(mapped.stageSlug);
  if (exactMapped) {
    return { stageSlug: exactMapped.slug, status: categoryOf(exactMapped) };
  }

  const openStages = ordered.filter((st) => categoryOf(st) === 'open');
  const wonStages = ordered.filter((st) => categoryOf(st) === 'won');
  const lostStages = ordered.filter((st) => categoryOf(st) === 'lost');

  if (mapped.status === 'won') {
    const pick = wonStages[0] ?? ordered[ordered.length - 1]!;
    return { stageSlug: pick.slug, status: categoryOf(pick) };
  }
  if (mapped.status === 'lost') {
    const pick = lostStages[0] ?? ordered[ordered.length - 1]!;
    return { stageSlug: pick.slug, status: categoryOf(pick) };
  }

  const candidates = OPEN_STAGE_FALLBACKS[mapped.stageSlug] ?? [];
  for (const slug of candidates) {
    const found = bySlug.get(slug);
    if (found && categoryOf(found) === 'open') {
      return { stageSlug: found.slug, status: 'open' };
    }
  }

  if (openStages.length > 0) {
    if (mapped.stageSlug === 'negotiation') {
      return { stageSlug: openStages[openStages.length - 1]!.slug, status: 'open' };
    }
    if (mapped.stageSlug === 'proposal') {
      return { stageSlug: openStages[Math.min(2, openStages.length - 1)]!.slug, status: 'open' };
    }
    if (mapped.stageSlug === 'discovery' || mapped.stageSlug === 'sample_review') {
      return { stageSlug: openStages[Math.min(1, openStages.length - 1)]!.slug, status: 'open' };
    }
    return { stageSlug: openStages[0]!.slug, status: 'open' };
  }

  const fallback = ordered[0]!;
  return { stageSlug: fallback.slug, status: categoryOf(fallback) };
}

function parseMoneyCents(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw);
  const cleaned = String(raw ?? '').replace(/[$€£¥,\s]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function splitFullName(full: string): { first_name: string; last_name?: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { first_name: parts[0] ?? '' };
  return { first_name: parts[0]!, last_name: parts.slice(1).join(' ') };
}

function extractFirstDomain(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  for (const token of raw.split(/[;,|\s]+/)) {
    const cleaned = token.trim();
    if (!cleaned) continue;
    const norm = normalizeDomain(cleaned);
    if (norm) return norm;
  }
  return undefined;
}

function extractFirstEmail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  for (const segment of raw.split(/[;,|]+/)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const angle = trimmed.match(/<\s*([^>\s]+@[^>\s]+)\s*>/);
    const candidate = angle ? angle[1] : trimmed;
    const norm = normalizeEmail(candidate);
    if (norm) return norm;
    const inline = trimmed.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    if (inline) {
      const inlineNorm = normalizeEmail(inline[0]);
      if (inlineNorm) return inlineNorm;
    }
  }
  return undefined;
}

function firstNonEmpty(row: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = row[key];
    if (val !== undefined && val !== null) {
      const s = String(val).trim();
      if (s) return s;
    }
  }
  return '';
}

/**
 * Deterministic one-click migration normalizer for Salesforce, HubSpot, Folk, and Attio CRM exports.
 * Preserves unknown columns safely in `custom_fields` and external IDs in `external_refs`.
 */
export function parseIncumbentCrmExport(
  source: MigrationSource,
  files: {
    companiesCsv?: string;
    peopleCsv?: string;
    dealsCsv?: string;
  },
  opts: { defaultPipelineSlug?: string; validStages?: readonly PipelineStageRef[] } = {},
): NormalizedMigrationBundle {
  const defaultPipeline = opts.defaultPipelineSlug?.trim() || 'sales';
  const companies: Array<Record<string, unknown>> = [];
  const people: Array<Record<string, unknown>> = [];
  const deals: Array<Record<string, unknown>> = [];
  const listAssignments: Array<{ listSlug: string; listName: string; email: string }> = [];
  const warnings: string[] = [];

  if (files.companiesCsv?.trim()) {
    const parsed = parseCsvRecords(files.companiesCsv, 'raw_import');
    const knownKeys = new Set([
      'name', 'account_name', 'company_name', 'company', 'record_name', 'organization_name',
      'domains', 'primary_domain', 'domain', 'domain_norm', 'website', 'company_domain_name',
      'urls', 'web_url', 'company_website', 'industry', 'categories', 'category', 'sector',
      'annualrevenue', 'annual_revenue', 'arr', 'estimated_arr', 'estimated_arr_usd',
      'id', 'account_id', 'company_id', 'record_id', 'attio_id', 'apollo_id', 'object_record_id', 'external_id__c',
      'lifecycle_stage', 'type', 'status', 'customer_status',
    ]);
    for (const r of parsed.rows) {
      const name = firstNonEmpty(r, ['name', 'account_name', 'company_name', 'company', 'record_name', 'organization_name']);
      const domainRaw = firstNonEmpty(r, [
        'domains', 'primary_domain', 'domain', 'domain_norm', 'website', 'company_domain_name', 'urls', 'web_url', 'company_website',
      ]);
      const domain = extractFirstDomain(domainRaw);
      if (!name && !domain) {
        warnings.push(`${source}: skipped empty company row`);
        continue;
      }
      const extId = firstNonEmpty(r, ['id', 'record_id', 'account_id', 'company_id', 'attio_id', 'apollo_id', 'object_record_id', 'external_id__c']);
      const arr = parseMoneyCents(
        r.annualrevenue ?? r.annual_revenue ?? r.arr ?? r.estimated_arr ?? r.estimated_arr_usd ?? 0,
      );
      const industry = firstNonEmpty(r, ['industry', 'categories', 'category', 'sector']) || undefined;
      const stageRaw = firstNonEmpty(r, ['lifecycle_stage', 'type', 'status', 'customer_status']);

      const customFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        if (!knownKeys.has(k) && v !== undefined && v !== '') customFields[k] = v;
      }
      companies.push({
        name: name || domain,
        domain_norm: domain,
        industry,
        arr_cents: arr > 0 ? arr : undefined,
        lifecycle_stage: /customer|client/i.test(stageRaw) ? 'customer' : 'prospect',
        external_refs: extId ? { [`${source}_id`]: extId } : {},
        custom_fields: customFields,
      });
    }
  }

  if (files.peopleCsv?.trim()) {
    const parsed = parseCsvRecords(files.peopleCsv, 'raw_import');
    const knownKeys = new Set([
      'email', 'primary_email', 'primary_email_address', 'email_address', 'email_addresses', 'emails',
      'firstname', 'first_name', 'lastname', 'last_name', 'full_name', 'name', 'person_name',
      'title', 'job_title', 'role', 'headline',
      'company_domain', 'company_domains', 'associated_company_domain', 'primary_company_domain', 'company_website', 'website',
      'account_name', 'associated_company', 'primary_company', 'company', 'company_name', 'organization',
      'groups', 'folk_groups', 'lists', 'list', 'list_name', 'attio_lists', 'collections',
      'id', 'record_id', 'contact_id', 'person_id', 'attio_id', 'apollo_id', 'object_record_id',
    ]);
    for (const r of parsed.rows) {
      const email = extractFirstEmail(
        firstNonEmpty(r, ['email', 'primary_email', 'primary_email_address', 'email_address', 'email_addresses', 'emails']),
      );
      if (!email) {
        warnings.push(`${source}: skipped contact row without email`);
        continue;
      }
      let firstName = firstNonEmpty(r, ['firstname', 'first_name']);
      let lastName = firstNonEmpty(r, ['lastname', 'last_name']);
      const fullName = firstNonEmpty(r, ['full_name', 'name', 'person_name']);
      if (!firstName && fullName) {
        const split = splitFullName(fullName);
        firstName = split.first_name;
        lastName = split.last_name ?? '';
      }
      const companyDomain = extractFirstDomain(
        firstNonEmpty(r, [
          'company_domain', 'company_domains', 'associated_company_domain', 'primary_company_domain', 'company_website', 'website',
        ]),
      );
      const companyName =
        firstNonEmpty(r, ['account_name', 'associated_company', 'primary_company', 'company', 'company_name', 'organization']) ||
        undefined;
      const extId = firstNonEmpty(r, ['id', 'record_id', 'contact_id', 'person_id', 'attio_id', 'apollo_id', 'object_record_id']);

      // Folk groups & Attio/HubSpot lists -> Archway CRM curated lists
      const groupsRaw = firstNonEmpty(r, ['groups', 'folk_groups', 'lists', 'list', 'list_name', 'attio_lists', 'collections']);
      if (groupsRaw) {
        for (const g of groupsRaw.split(/[;,|]/).map((x) => x.trim()).filter(Boolean)) {
          listAssignments.push({
            listSlug: slugify(g, { prefix: 'l', maxLength: 62, fallback: 'imported_list', collapseUnderscores: true }),
            listName: g,
            email,
          });
        }
      }

      const customFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        if (!knownKeys.has(k) && v !== undefined && v !== '') customFields[k] = v;
      }

      people.push({
        first_name: firstName || undefined,
        last_name: lastName || undefined,
        primary_email_norm: email,
        title: firstNonEmpty(r, ['title', 'job_title', 'role', 'headline']) || undefined,
        company_domain: companyDomain,
        company_name: companyName,
        external_refs: extId ? { [`${source}_id`]: extId } : {},
        custom_fields: customFields,
      });
    }
  }

  if (files.dealsCsv?.trim()) {
    const parsed = parseCsvRecords(files.dealsCsv, 'raw_import');
    const knownKeys = new Set([
      'name', 'opportunity_name', 'deal_name', 'title', 'record_name',
      'stagename', 'deal_stage', 'stage', 'status', 'pipeline_stage',
      'amount', 'deal_value', 'value', 'estimated_value', 'deal_amount',
      'currency', 'deal_currency',
      'closedate', 'close_date', 'expected_close_date', 'target_close_date',
      'company_domain', 'account_domain', 'associated_company_domain', 'associated_company_domains', 'domains',
      'account_name', 'associated_company', 'associated_company_name', 'company', 'company_name',
      'contact_email', 'primary_contact_email', 'associated_people', 'associated_person_email', 'associated_contacts', 'people_emails', 'email',
      'id', 'record_id', 'deal_id', 'opportunity_id', 'attio_id', 'apollo_id', 'object_record_id',
    ]);
    for (const r of parsed.rows) {
      const title = firstNonEmpty(r, ['name', 'opportunity_name', 'deal_name', 'title', 'record_name']);
      if (!title) {
        warnings.push(`${source}: skipped deal row without title`);
        continue;
      }
      const rawStage = firstNonEmpty(r, ['stagename', 'deal_stage', 'stage', 'status', 'pipeline_stage']);
      const baseMapped = mapStageName(rawStage, defaultPipeline, opts.validStages);
      const mapped = opts.validStages?.length
        ? resolveImportedDealStage({ ...baseMapped, rawStage }, opts.validStages)
        : baseMapped;
      const amountCents = parseMoneyCents(
        r.amount ?? r.deal_value ?? r.value ?? r.estimated_value ?? r.deal_amount ?? 0,
      );
      const currencyRaw = firstNonEmpty(r, ['currency', 'deal_currency']).toUpperCase();
      const currency = /^[A-Z]{3}$/.test(currencyRaw) ? currencyRaw : 'USD';
      const closeRaw = firstNonEmpty(r, ['closedate', 'close_date', 'expected_close_date', 'target_close_date']);
      const closeDate = /^\d{4}-\d{2}-\d{2}/.test(closeRaw) ? closeRaw.slice(0, 10) : undefined;
      const companyDomain = extractFirstDomain(
        firstNonEmpty(r, ['company_domain', 'account_domain', 'associated_company_domain', 'associated_company_domains', 'domains']),
      );
      const companyName =
        firstNonEmpty(r, ['account_name', 'associated_company', 'associated_company_name', 'company', 'company_name']) ||
        undefined;
      const contactEmail = extractFirstEmail(
        firstNonEmpty(r, [
          'contact_email', 'primary_contact_email', 'associated_people', 'associated_person_email',
          'associated_contacts', 'people_emails', 'email',
        ]),
      );
      const extId = firstNonEmpty(r, ['id', 'record_id', 'deal_id', 'opportunity_id', 'attio_id', 'apollo_id', 'object_record_id']);

      const customFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        if (!knownKeys.has(k) && v !== undefined && v !== '') customFields[k] = v;
      }

      deals.push({
        title,
        pipeline_slug: defaultPipeline,
        stage_slug: mapped.stageSlug,
        status: mapped.status,
        ...(rawStage ? { source_stage: rawStage } : {}),
        amount_cents: amountCents,
        currency,
        close_date: closeDate,
        company_domain: companyDomain,
        company_name: companyName,
        contact_email: contactEmail,
        external_refs: extId ? { [`${source}_id`]: extId } : {},
        custom_fields: customFields,
      });
    }
  }

  return { source, companies, people, deals, listAssignments, warnings };
}
