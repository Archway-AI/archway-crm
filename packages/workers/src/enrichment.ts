import { CrmWorkspaceRepository, type ActorContext } from '@archwayai/crm-db';
import type { CrmWorkerDeps } from './index.js';

const CONSUMER_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'outlook.com',
  'hotmail.com',
  'icloud.com',
  'me.com',
  'proton.me',
  'protonmail.com',
  'aol.com',
]);

export interface ExternalEnrichmentProvider {
  name: string;
  lookup(input: { domain?: string | null; email?: string | null; name?: string | null }): Promise<{
    industry?: string;
    employee_band?: string;
    hq_region?: string;
    summary?: string;
    title?: string;
  } | null>;
}

export interface RecordEnrichmentResult {
  object_slug: string;
  record_id: string;
  domain: string | null;
  sources_used: string[];
  used_llm: boolean;
  applied_fields: Record<string, unknown>;
  firmographics: {
    industry: string | null;
    segment: string;
    summary: string;
    buying_committee_hints: string[];
  };
  memory: Record<string, unknown>;
}

export function extractBusinessDomain(domain?: string | null, email?: string | null): string | null {
  const clean = (raw?: string | null): string | null => {
    if (!raw) return null;
    const s = raw.trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/?#:]/)[0]?.replace(/^www\./, '') ?? '';
    return s.includes('.') && !CONSUMER_DOMAINS.has(s) ? s : null;
  };
  const fromDomain = clean(domain);
  if (fromDomain) return fromDomain;
  if (email && email.includes('@')) {
    return clean(email.split('@')[1]);
  }
  return null;
}

export function inferDeterministicFirmographics(input: {
  name: string;
  domain: string | null;
  existingIndustry?: string | null;
  title?: string | null;
}): { industry: string | null; segment: string; summary: string; buying_committee_hints: string[] } {
  const corpus = `${input.name} ${input.domain ?? ''} ${input.existingIndustry ?? ''}`.toLowerCase();
  let industry = input.existingIndustry || null;
  if (!industry) {
    if (/roast|coffee|food|bev|brew|bakery|dairy|grocery|cpg/.test(corpus)) industry = 'Food & Beverage';
    else if (/freight|cold|chain|logistics|shipping|warehouse|supply/.test(corpus)) industry = 'Logistics & Supply Chain';
    else if (/health|med|bio|pharma|clinic|care/.test(corpus)) industry = 'Healthcare & Life Sciences';
    else if (/bank|fin|pay|capital|insur|treasury/.test(corpus)) industry = 'Financial Services';
    else if (/ai|cloud|soft|dev|data|cyber|tech|labs|io$/.test(corpus)) industry = 'B2B Software & Cloud';
    else if (/retail|commerce|shop|wholesale|store|brand/.test(corpus)) industry = 'Wholesale & Retail Commerce';
  }

  const segment = input.domain ? 'Mid-Market / B2B' : 'SMB / Emerging';
  const hints = [
    'Confirm economic buyer (VP Finance / Operations) early in Stage 2.',
    industry === 'Food & Beverage' || industry === 'Wholesale & Retail Commerce'
      ? 'Verify cold-chain/fulfillment SLA, Net-30 payment terms, and vendor W-9 packet.'
      : 'Verify procurement security review (SOC 2 / MSA) and implementation timeline.',
  ];
  const summary = `${input.name}${input.domain ? ` (${input.domain})` : ''} classified under ${industry ?? 'General B2B'} (${segment}).`;

  return { industry, segment, summary, buying_committee_hints: hints };
}

export async function enrichRecordWaterfall(
  deps: CrmWorkerDeps & { enrichmentProvider?: ExternalEnrichmentProvider },
  ctx: ActorContext,
  objectSlug: string,
  recordId: string,
  input: { domain?: string; email?: string; apply_fields?: boolean } = {},
): Promise<RecordEnrichmentResult> {
  const recOut = await deps.repo.getRecord(ctx, objectSlug, recordId);
  const record = recOut.record;
  const workspace = new CrmWorkspaceRepository(deps.pool);

  const rawDomain =
    input.domain ??
    (record.domain_norm ? String(record.domain_norm) : null);
  const rawEmail =
    input.email ??
    (record.primary_email_norm ? String(record.primary_email_norm) : null);
  const businessDomain = extractBusinessDomain(rawDomain, rawEmail);
  const displayName = String(
    record.name ??
      record.title ??
      `${String(record.first_name ?? '')} ${String(record.last_name ?? '')}`.trim() ??
      recordId,
  );

  const sourcesUsed: string[] = ['deterministic_domain'];
  let firmographics = inferDeterministicFirmographics({
    name: displayName,
    domain: businessDomain,
    existingIndustry: record.industry ? String(record.industry) : null,
    title: record.title ? String(record.title) : null,
  });

  // Step 2: Optional external enrichment provider (behind $secretRef connector)
  if (deps.enrichmentProvider) {
    const ext = await deps.enrichmentProvider
      .lookup({ domain: businessDomain, email: rawEmail, name: displayName })
      .catch(() => null);
    if (ext) {
      sourcesUsed.push(deps.enrichmentProvider.name);
      if (ext.industry) firmographics.industry = ext.industry;
      if (ext.employee_band) firmographics.segment = ext.employee_band;
      if (ext.summary) firmographics.summary = ext.summary;
    }
  }

  // Step 3: Live AI Gateway firmographic synthesis (never fabricates exact financials)
  let usedLlm = false;
  if (deps.ai?.configured) {
    try {
      const aiOut = await deps.ai.completeJson({
        systemPrompt:
          'You are a B2B CRM Revenue Intelligence Enrichment engine. Given factual CRM record fields, infer likely industry category, B2B segment, a concise 1-sentence account profile, and 2 actionable buying-committee discovery questions. Never invent revenue numbers or unverifiable employee counts. Return strict JSON: {"industry": string|null, "segment": string, "summary": string, "buying_committee_hints": string[]}.',
        userPrompt: JSON.stringify({
          object_slug: objectSlug,
          name: displayName,
          domain: businessDomain,
          existing_industry: firmographics.industry,
          title: record.title ?? null,
          lifecycle_stage: record.lifecycle_stage ?? null,
        }),
        maxOutputTokens: 320,
        temperature: 0.1,
      });
      if (aiOut.json) {
        usedLlm = true;
        sourcesUsed.push(`ai_gateway:${aiOut.provider}:${aiOut.model}`);
        if (typeof aiOut.json.industry === 'string' && aiOut.json.industry.trim()) {
          firmographics.industry = aiOut.json.industry.trim();
        }
        if (typeof aiOut.json.segment === 'string' && aiOut.json.segment.trim()) {
          firmographics.segment = aiOut.json.segment.trim();
        }
        if (typeof aiOut.json.summary === 'string' && aiOut.json.summary.trim()) {
          firmographics.summary = aiOut.json.summary.trim();
        }
        if (Array.isArray(aiOut.json.buying_committee_hints) && aiOut.json.buying_committee_hints.length > 0) {
          firmographics.buying_committee_hints = aiOut.json.buying_committee_hints.map(String).slice(0, 4);
        }
      }
    } catch {
      // Graceful fallback to deterministic domain + connector enrichment
    }
  }

  // Step 4: Optionally backfill missing fields on company record safely
  const appliedFields: Record<string, unknown> = {};
  if (input.apply_fields !== false && objectSlug === 'company') {
    if (!record.industry && firmographics.industry) {
      appliedFields.industry = firmographics.industry;
    }
    if (!record.domain_norm && businessDomain) {
      appliedFields.domain = businessDomain;
    }
    if (Object.keys(appliedFields).length > 0) {
      await deps.repo.updateRecord(ctx, 'company', recordId, appliedFields);
    }
  }

  const memory = await workspace.createAccountMemory(ctx, {
    object_slug: objectSlug,
    record_id: recordId,
    category: 'enrichment',
    summary: firmographics.summary,
    details: {
      domain: businessDomain,
      industry: firmographics.industry,
      segment: firmographics.segment,
      buying_committee_hints: firmographics.buying_committee_hints,
      sources_used: sourcesUsed,
      applied_fields: appliedFields,
    },
    confidence_bps: usedLlm ? 8800 : 7500,
  });

  if (deps.onEvent) {
    await deps.onEvent(ctx.orgId, 'crm_record_enriched', {
      object_slug: objectSlug,
      record_id: recordId,
      domain: businessDomain,
      used_llm: usedLlm,
      sources_used: sourcesUsed,
    });
  }

  return {
    object_slug: objectSlug,
    record_id: recordId,
    domain: businessDomain,
    sources_used: sourcesUsed,
    used_llm: usedLlm,
    applied_fields: appliedFields,
    firmographics,
    memory,
  };
}
