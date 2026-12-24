import {
  assertSafeWebhookUrlResolved,
  CrmDomainError,
  isPrivateOrBlockedHost,
  type ActorContext,
  type CrmV24Repository,
  type EnrichmentPolicyRow,
} from '@archwayai/crm-db';
import {
  enrichRecordWaterfall,
  extractBusinessDomain,
  type ExternalEnrichmentProvider,
  type LiveDomainEnrichmentDeps,
} from './enrichment.js';
import type { CrmWorkerDeps } from './index.js';

export interface CommercialEnrichmentOutput {
  industry?: string;
  employee_band?: string;
  employee_count?: number;
  hq_region?: string;
  funding_stage?: string;
  summary?: string;
  title?: string;
  linkedin_url?: string;
  logo_url?: string;
  phone?: string;
}

export interface CommercialEnrichmentProvider extends ExternalEnrichmentProvider {
  lookup(input: {
    domain?: string | null;
    email?: string | null;
    name?: string | null;
  }): Promise<CommercialEnrichmentOutput | null>;
}

const DEFAULT_TIMEOUT_MS = 8_000;
const MIN_TIMEOUT_MS = 10;
const MAX_TIMEOUT_MS = 30_000;
const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BLOCKED_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

const CANONICAL_OUTPUT_FIELDS = new Set<keyof CommercialEnrichmentOutput>([
  'industry',
  'employee_band',
  'employee_count',
  'hq_region',
  'funding_stage',
  'summary',
  'title',
  'linkedin_url',
  'logo_url',
  'phone',
]);

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown, maxLen = 400): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen).trimEnd() : trimmed;
}

function cleanPositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  if (typeof value === 'string') {
    const parsed = Number(value.replace(/,/g, '').trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  return undefined;
}

function cleanUrl(value: unknown): string | undefined {
  const raw = cleanText(value, 500);
  if (!raw) return undefined;
  const candidate = /^(?:www\.)?linkedin\.com\//i.test(raw) ? `https://${raw}` : raw;
  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

function cleanLinkedinHandle(value: unknown): string | undefined {
  const raw = cleanText(value, 300);
  if (!raw) return undefined;
  if (/^https?:\/\//i.test(raw) || /^(?:www\.)?linkedin\.com\//i.test(raw)) {
    return cleanUrl(raw);
  }
  const normalized = raw.replace(/^\/+/, '');
  return normalized ? cleanUrl(`https://www.linkedin.com/${normalized}`) : undefined;
}

function deriveEmployeeBand(count: number | undefined): string | undefined {
  if (count === undefined || !Number.isFinite(count) || count <= 0) return undefined;
  if (count <= 10) return '1-10';
  if (count <= 50) return '11-50';
  if (count <= 200) return '51-200';
  if (count <= 500) return '201-500';
  if (count <= 1000) return '501-1000';
  if (count <= 5000) return '1001-5000';
  return '5000+';
}

function joinRegion(...parts: unknown[]): string | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const text = cleanText(part, 100);
    if (!text) continue;
    const key = text.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(text);
    }
  }
  return out.length > 0 ? out.join(', ') : undefined;
}

function compactOutput(raw: CommercialEnrichmentOutput): CommercialEnrichmentOutput | null {
  const out: CommercialEnrichmentOutput = {};
  if (raw.industry) out.industry = raw.industry;
  if (raw.employee_count !== undefined) out.employee_count = raw.employee_count;
  const band = raw.employee_band ?? deriveEmployeeBand(raw.employee_count);
  if (band) out.employee_band = band;
  if (raw.hq_region) out.hq_region = raw.hq_region;
  if (raw.funding_stage) out.funding_stage = raw.funding_stage;
  if (raw.summary) out.summary = raw.summary;
  if (raw.title) out.title = raw.title;
  if (raw.linkedin_url) out.linkedin_url = raw.linkedin_url;
  if (raw.logo_url) out.logo_url = raw.logo_url;
  if (raw.phone) out.phone = raw.phone;
  return Object.keys(out).length > 0 ? out : null;
}

function firstStringFromArray(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const item of value) {
    const text = cleanText(item, 80);
    if (text) return text;
  }
  return undefined;
}

function clampTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(timeoutMs)));
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs?: number,
): Promise<JsonRecord | null> {
  const limit = clampTimeoutMs(timeoutMs);
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`Enrichment provider request timed out after ${limit}ms`));
    }, limit);
  });

  try {
    const res = await Promise.race([
      fetchImpl(url, { ...init, redirect: 'manual', signal: controller.signal }),
      deadline,
    ]);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const parsed: unknown = await Promise.race([res.json(), deadline]);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}

function readDotPath(root: JsonRecord, path: string): unknown {
  let cursor: unknown = root;
  for (const segment of path.split('.')) {
    const key = segment.trim();
    if (!key || BLOCKED_PATH_SEGMENTS.has(key) || !isRecord(cursor)) return undefined;
    cursor = cursor[key];
  }
  return cursor;
}

function validateEnrichmentWebhookUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CrmDomainError(422, 'INVALID_WEBHOOK_URL', 'Enrichment webhook endpointUrl is not a valid URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new CrmDomainError(422, 'INSECURE_WEBHOOK_URL', 'Enrichment webhook endpointUrl must use https://');
  }
  if (parsed.username || parsed.password) {
    throw new CrmDomainError(
      422,
      'INVALID_WEBHOOK_URL',
      'Enrichment webhook endpointUrl must not contain embedded credentials',
    );
  }
  if (isPrivateOrBlockedHost(parsed.hostname)) {
    throw new CrmDomainError(
      422,
      'SSRF_BLOCKED',
      `Enrichment webhook host '${parsed.hostname}' resolves to a blocked private, loopback, or metadata address`,
    );
  }
  return parsed;
}

const ALLOWED_ENRICH_ENV_PREFIX = 'CRM_ENRICH_';

function resolveEnvCredentialRef(
  ref: string | null | undefined,
  env: Record<string, string | undefined>,
): string | undefined {
  if (!ref || !ref.startsWith('env:')) return undefined;
  const varName = ref.slice(4).trim();
  if (!ENV_VAR_RE.test(varName)) return undefined;
  if (!varName.startsWith(ALLOWED_ENRICH_ENV_PREFIX)) return undefined;
  const value = env[varName]?.trim();
  return value || undefined;
}

export function createApolloAdapter(opts: {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): CommercialEnrichmentProvider {
  const apiKey = opts.apiKey.trim();
  const fetchImpl = opts.fetchImpl ?? fetch;

  return {
    name: 'apollo',
    async lookup(input) {
      if (!apiKey) return null;
      const email = cleanText(input.email, 240);
      const domain = extractBusinessDomain(input.domain, email);
      const name = cleanText(input.name, 200);

      let payload: JsonRecord | null = null;
      if (email) {
        payload = await fetchJsonWithTimeout(
          fetchImpl,
          'https://api.apollo.io/api/v1/people/match',
          {
            method: 'POST',
            headers: {
              'x-api-key': apiKey,
              'content-type': 'application/json',
              accept: 'application/json',
              'cache-control': 'no-cache',
            },
            body: JSON.stringify({
              email,
              ...(domain ? { domain } : {}),
              ...(name ? { name } : {}),
            }),
          },
          opts.timeoutMs,
        );
      } else if (domain) {
        payload = await fetchJsonWithTimeout(
          fetchImpl,
          `https://api.apollo.io/api/v1/organizations/enrich?domain=${encodeURIComponent(domain)}`,
          {
            method: 'GET',
            headers: {
              'x-api-key': apiKey,
              accept: 'application/json',
              'cache-control': 'no-cache',
            },
          },
          opts.timeoutMs,
        );
      } else {
        return null;
      }

      if (!payload) return null;
      const person = isRecord(payload.person) ? payload.person : undefined;
      const org = isRecord(payload.organization)
        ? payload.organization
        : isRecord(person?.organization)
          ? person.organization
          : !person
            ? payload
            : undefined;

      const personPhones = Array.isArray(person?.phone_numbers) ? person.phone_numbers : [];
      const firstPersonPhone = personPhones
        .map((entry) => (isRecord(entry) ? cleanText(entry.sanitized_number ?? entry.raw_number, 64) : undefined))
        .find(Boolean);
      const primaryOrgPhone = isRecord(org?.primary_phone) ? cleanText(org.primary_phone.number, 64) : undefined;
      const employeeCount = cleanPositiveInt(org?.estimated_num_employees ?? org?.employee_count);

      return compactOutput({
        industry: cleanText(org?.industry, 120),
        employee_count: employeeCount,
        employee_band: cleanText(org?.employee_band, 64),
        hq_region:
          joinRegion(org?.city, org?.state, org?.country) ??
          joinRegion(person?.city, person?.state, person?.country),
        funding_stage: cleanText(org?.latest_funding_stage ?? org?.funding_stage, 80),
        summary: cleanText(org?.short_description ?? org?.seo_description ?? person?.headline, 400),
        title: cleanText(person?.title, 160),
        linkedin_url: cleanUrl(person?.linkedin_url ?? org?.linkedin_url),
        logo_url: cleanUrl(org?.logo_url),
        phone: firstPersonPhone ?? cleanText(org?.sanitized_phone ?? org?.phone, 64) ?? primaryOrgPhone,
      });
    },
  };
}

export function createPeopleDataLabsAdapter(opts: {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): CommercialEnrichmentProvider {
  const apiKey = opts.apiKey.trim();
  const fetchImpl = opts.fetchImpl ?? fetch;

  return {
    name: 'pdl',
    async lookup(input) {
      if (!apiKey) return null;
      const email = cleanText(input.email, 240);
      const domain = extractBusinessDomain(input.domain, email);
      const name = cleanText(input.name, 200);

      let url: string;
      if (email) {
        const params = new URLSearchParams({ email });
        if (name) params.set('name', name);
        url = `https://api.peopledatalabs.com/v5/person/enrich?${params.toString()}`;
      } else if (domain) {
        url = `https://api.peopledatalabs.com/v5/company/enrich?website=${encodeURIComponent(domain)}`;
      } else if (name) {
        url = `https://api.peopledatalabs.com/v5/company/enrich?name=${encodeURIComponent(name)}`;
      } else {
        return null;
      }

      const payload = await fetchJsonWithTimeout(
        fetchImpl,
        url,
        {
          method: 'GET',
          headers: {
            'x-api-key': apiKey,
            accept: 'application/json',
          },
        },
        opts.timeoutMs,
      );
      if (!payload) return null;

      const data = isRecord(payload.data) ? payload.data : payload;
      const location = isRecord(data.location) ? data.location : undefined;
      const employeeCount = cleanPositiveInt(data.employee_count ?? data.job_company_employee_count);

      return compactOutput({
        industry: cleanText(data.industry ?? data.job_company_industry, 120),
        employee_count: employeeCount,
        employee_band: cleanText(data.size ?? data.job_company_size, 64),
        hq_region:
          joinRegion(location?.locality, location?.region, location?.country) ??
          cleanText(location?.name, 160) ??
          joinRegion(
            data.job_company_location_locality,
            data.job_company_location_region,
            data.job_company_location_country,
          ) ??
          cleanText(data.job_company_location_name ?? data.location_name, 160),
        funding_stage: cleanText(data.latest_funding_stage ?? data.funding_stage, 80),
        summary: cleanText(data.summary ?? data.headline, 400),
        title: cleanText(data.job_title ?? data.title, 160),
        linkedin_url: cleanUrl(data.linkedin_url ?? data.job_company_linkedin_url),
        logo_url: cleanUrl(data.logo_url),
        phone:
          cleanText(data.mobile_phone ?? data.phone, 64) ??
          firstStringFromArray(data.phone_numbers),
      });
    },
  };
}

export function createClearbitBreezeAdapter(opts: {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): CommercialEnrichmentProvider {
  const apiKey = opts.apiKey.trim();
  const fetchImpl = opts.fetchImpl ?? fetch;

  return {
    name: 'clearbit',
    async lookup(input) {
      if (!apiKey) return null;
      const email = cleanText(input.email, 240);
      const domain = extractBusinessDomain(input.domain, email);

      let url: string;
      if (email) {
        url = `https://person.clearbit.com/v2/combined/find?email=${encodeURIComponent(email)}`;
      } else if (domain) {
        url = `https://company.clearbit.com/v2/companies/find?domain=${encodeURIComponent(domain)}`;
      } else {
        return null;
      }

      const payload = await fetchJsonWithTimeout(
        fetchImpl,
        url,
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${apiKey}`,
            accept: 'application/json',
          },
        },
        opts.timeoutMs,
      );
      if (!payload) return null;

      const person = isRecord(payload.person) ? payload.person : undefined;
      const company = isRecord(payload.company)
        ? payload.company
        : !person
          ? payload
          : undefined;
      const category = isRecord(company?.category) ? company.category : undefined;
      const metrics = isRecord(company?.metrics) ? company.metrics : undefined;
      const companyGeo = isRecord(company?.geo) ? company.geo : undefined;
      const personGeo = isRecord(person?.geo) ? person.geo : undefined;
      const employment = isRecord(person?.employment) ? person.employment : undefined;
      const personLinkedin = isRecord(person?.linkedin) ? person.linkedin : undefined;
      const companyLinkedin = isRecord(company?.linkedin) ? company.linkedin : undefined;
      const employeeCount = cleanPositiveInt(metrics?.employees ?? company?.employee_count);

      return compactOutput({
        industry: cleanText(category?.industry ?? category?.sector ?? company?.industry, 120),
        employee_count: employeeCount,
        employee_band: cleanText(metrics?.employeesRange ?? company?.employee_band, 64),
        hq_region:
          joinRegion(companyGeo?.city, companyGeo?.state, companyGeo?.country) ??
          cleanText(company?.location, 160) ??
          joinRegion(personGeo?.city, personGeo?.state, personGeo?.country) ??
          cleanText(person?.location, 160),
        funding_stage: cleanText(company?.funding_stage ?? metrics?.fundingStage, 80),
        summary: cleanText(company?.description ?? person?.bio, 400),
        title: cleanText(employment?.title ?? person?.title, 160),
        linkedin_url:
          cleanLinkedinHandle(personLinkedin?.handle ?? person?.linkedin_url) ??
          cleanLinkedinHandle(companyLinkedin?.handle ?? company?.linkedin_url),
        logo_url: cleanUrl(company?.logo ?? company?.logo_url),
        phone: cleanText(person?.phone ?? company?.phone, 64),
      });
    },
  };
}

function extractWebhookField(
  payload: JsonRecord,
  targetField: keyof CommercialEnrichmentOutput,
  fieldMap?: Record<string, string>,
): unknown {
  if (fieldMap) {
    const directPath = fieldMap[targetField];
    if (typeof directPath === 'string' && directPath.trim()) {
      const value = readDotPath(payload, directPath);
      if (value !== undefined) return value;
    }
    for (const [sourcePath, mappedTarget] of Object.entries(fieldMap)) {
      if (mappedTarget === targetField && !CANONICAL_OUTPUT_FIELDS.has(sourcePath as keyof CommercialEnrichmentOutput)) {
        const value = readDotPath(payload, sourcePath);
        if (value !== undefined) return value;
      }
    }
  }
  if (payload[targetField] !== undefined) return payload[targetField];
  if (isRecord(payload.data) && payload.data[targetField] !== undefined) {
    return payload.data[targetField];
  }
  return undefined;
}

export function createCustomWebhookEnrichmentAdapter(opts: {
  endpointUrl: string;
  apiKey?: string;
  fieldMap?: Record<string, string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): CommercialEnrichmentProvider {
  const validatedUrl = validateEnrichmentWebhookUrl(opts.endpointUrl);
  const apiKey = opts.apiKey?.trim();
  const fetchImpl = opts.fetchImpl ?? fetch;

  return {
    name: 'webhook',
    async lookup(input) {
      const targetUrl = validateEnrichmentWebhookUrl(validatedUrl.href);
      if (!opts.fetchImpl) {
        await assertSafeWebhookUrlResolved(targetUrl.href, { skipDnsCheck: false });
      }

      const email = cleanText(input.email, 240) ?? null;
      const domain = extractBusinessDomain(input.domain, email);
      const name = cleanText(input.name, 200) ?? null;
      if (!domain && !email && !name) return null;

      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json',
      };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;

      const payload = await fetchJsonWithTimeout(
        fetchImpl,
        targetUrl.href,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ domain, email, name }),
        },
        opts.timeoutMs,
      );
      if (!payload) return null;

      const get = (field: keyof CommercialEnrichmentOutput) =>
        extractWebhookField(payload, field, opts.fieldMap);

      return compactOutput({
        industry: cleanText(get('industry'), 120),
        employee_count: cleanPositiveInt(get('employee_count')),
        employee_band: cleanText(get('employee_band'), 64),
        hq_region: cleanText(get('hq_region'), 160),
        funding_stage: cleanText(get('funding_stage'), 80),
        summary: cleanText(get('summary'), 400),
        title: cleanText(get('title'), 160),
        linkedin_url: cleanUrl(get('linkedin_url')),
        logo_url: cleanUrl(get('logo_url')),
        phone: cleanText(get('phone'), 64),
      });
    },
  };
}

export function resolveEnrichmentProvidersFromPolicy(
  policy: EnrichmentPolicyRow,
  opts: { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch } = {},
): CommercialEnrichmentProvider[] {
  const env = opts.env ?? process.env;
  const order = Array.isArray(policy.provider_order) ? policy.provider_order : [];
  const configs = isRecord(policy.providers_config) ? policy.providers_config : {};
  const providers: CommercialEnrichmentProvider[] = [];
  const seen = new Set<string>();

  for (const rawSlug of order) {
    const slug = String(rawSlug).trim().toLowerCase();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    if (slug === 'live_domain' || slug === 'deterministic') continue;
    const cfg = configs[slug];
    if (!cfg || !cfg.enabled) continue;

    const apiKey = resolveEnvCredentialRef(cfg.credential_ref, env);
    if (slug === 'apollo') {
      if (!apiKey) continue;
      providers.push(createApolloAdapter({ apiKey, fetchImpl: opts.fetchImpl }));
    } else if (slug === 'pdl') {
      if (!apiKey) continue;
      providers.push(createPeopleDataLabsAdapter({ apiKey, fetchImpl: opts.fetchImpl }));
    } else if (slug === 'clearbit') {
      if (!apiKey) continue;
      providers.push(createClearbitBreezeAdapter({ apiKey, fetchImpl: opts.fetchImpl }));
    } else if (slug === 'webhook') {
      if (cfg.credential_ref && !apiKey) continue;
      const endpointUrl = cleanText(cfg.endpoint_url, 400);
      if (!endpointUrl) continue;
      try {
        providers.push(
          createCustomWebhookEnrichmentAdapter({
            endpointUrl,
            apiKey,
            fieldMap: cfg.field_map,
            fetchImpl: opts.fetchImpl,
          }),
        );
      } catch {
        continue;
      }
    }
  }

  return providers;
}

function createWaterfallEnrichmentProvider(
  providers: ExternalEnrichmentProvider[],
): { provider: ExternalEnrichmentProvider; matchedNames: () => string[] } {
  const matched: string[] = [];

  const provider: ExternalEnrichmentProvider = {
    get name() {
      return matched.length > 0 ? matched.join('+') : 'commercial_waterfall';
    },
    async lookup(input) {
      const merged: CommercialEnrichmentOutput = {};
      for (const candidate of providers) {
        const result = (await candidate.lookup(input).catch(() => null)) as CommercialEnrichmentOutput | null;
        if (!result) continue;

        let contributed = false;
        const assign = <K extends keyof CommercialEnrichmentOutput>(key: K) => {
          if (merged[key] === undefined && result[key] !== undefined) {
            merged[key] = result[key];
            contributed = true;
          }
        };

        assign('industry');
        assign('employee_band');
        assign('employee_count');
        assign('hq_region');
        assign('funding_stage');
        assign('summary');
        assign('title');
        assign('linkedin_url');
        assign('logo_url');
        assign('phone');

        if (contributed) matched.push(candidate.name);

        if (merged.industry && merged.employee_band && merged.summary && merged.hq_region && (!input.email || merged.title)) {
          break;
        }
      }
      return compactOutput(merged);
    },
  };

  return { provider, matchedNames: () => [...matched] };
}

export async function runBatchEnrichment(
  deps: CrmWorkerDeps &
    LiveDomainEnrichmentDeps & {
      v24: CrmV24Repository;
      env?: Record<string, string | undefined>;
      fetchImpl?: typeof fetch;
    },
  ctx: ActorContext,
  objectSlug: string,
  recordIds: string[],
  opts: { applyFields?: boolean } = {},
): Promise<{
  processed: number;
  succeeded: number;
  failed: number;
  results: Array<{ record_id: string; ok: boolean; sources_used?: string[]; error?: string }>;
}> {
  const policy = await deps.v24.getEnrichmentPolicy(ctx);
  const providers = resolveEnrichmentProvidersFromPolicy(policy, {
    env: deps.env,
    fetchImpl: deps.fetchImpl,
  });

  const liveDomainInPolicy =
    policy.provider_order.includes('live_domain') &&
    policy.providers_config?.live_domain?.enabled !== false;
  const effectiveLiveDomainFetch = deps.liveDomainFetch ?? liveDomainInPolicy;

  let succeeded = 0;
  let failed = 0;
  const results: Array<{ record_id: string; ok: boolean; sources_used?: string[]; error?: string }> = [];

  for (const recordId of recordIds) {
    try {
      const waterfall = providers.length > 0 ? createWaterfallEnrichmentProvider(providers) : null;
      const enriched = await enrichRecordWaterfall(
        {
          ...deps,
          liveDomainFetch: effectiveLiveDomainFetch,
          ...(waterfall ? { enrichmentProvider: waterfall.provider } : {}),
        },
        ctx,
        objectSlug,
        recordId,
        { apply_fields: opts.applyFields ?? true },
      );

      const matched = waterfall ? waterfall.matchedNames() : [];
      const combinedName = waterfall ? waterfall.provider.name : null;
      const normalizedSources = [
        ...new Set(
          enriched.sources_used.flatMap((src) =>
            combinedName && src === combinedName && matched.length > 0 ? matched : [src],
          ),
        ),
      ];

      succeeded += 1;
      results.push({
        record_id: recordId,
        ok: true,
        sources_used: normalizedSources,
      });
    } catch (err) {
      failed += 1;
      results.push({
        record_id: recordId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    processed: recordIds.length,
    succeeded,
    failed,
    results,
  };
}
