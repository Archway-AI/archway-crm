import { normalizeEmail } from '@archwayai/crm-contracts';
import {
  assertSafeWebhookUrlResolved,
  CrmDomainError,
  isPrivateOrBlockedHost,
  validateApolloPersonIdentity,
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
const APOLLO_PEOPLE_SEARCH_URL = 'https://api.apollo.io/api/v1/mixed_people/api_search';
const APOLLO_PEOPLE_MATCH_URL = 'https://api.apollo.io/api/v1/people/match';
const APOLLO_PEOPLE_BULK_MATCH_URL = 'https://api.apollo.io/api/v1/people/bulk_match';
const APOLLO_BULK_MATCH_BATCH_SIZE = 10;

function parseApolloAvailabilityFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (!lower || lower === 'no' || lower === 'false' || lower === 'none' || lower === 'unavailable') {
      return false;
    }
    if (lower === 'yes' || lower === 'true' || lower.startsWith('maybe')) {
      return true;
    }
  }
  return false;
}

function extractApolloPhones(entry: JsonRecord): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: unknown) => {
    const cleaned = cleanText(raw, 64);
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
    }
  };

  if (Array.isArray(entry.phone_numbers)) {
    for (const item of entry.phone_numbers) {
      if (typeof item === 'string') {
        push(item);
      } else if (isRecord(item)) {
        push(item.sanitized_number ?? item.raw_number ?? item.number);
      }
    }
  }
  push(entry.sanitized_phone);
  push(entry.phone);
  return out;
}

function parseApolloCompany(entry: JsonRecord, fallbackEmail: string | null): ApolloProspectItem['company'] {
  const org = isRecord(entry.organization) ? entry.organization : undefined;
  const orgDomain = extractBusinessDomain(
    cleanText(org?.primary_domain ?? org?.domain ?? org?.website_url ?? entry.organization_website_url, 240),
    fallbackEmail,
  );
  const orgName = cleanText(org?.name ?? entry.organization_name, 200) ?? null;
  if (!orgName && !orgDomain) return null;
  const employeeCount = cleanPositiveInt(org?.estimated_num_employees ?? org?.employee_count) ?? null;
  const employeeBand = cleanText(org?.employee_band, 64) ?? deriveEmployeeBand(employeeCount ?? undefined) ?? null;
  return {
    name: orgName,
    domain: orgDomain,
    industry: cleanText(org?.industry, 120) ?? null,
    employee_count: employeeCount,
    employee_band: employeeBand,
    linkedin_url: cleanUrl(org?.linkedin_url) ?? null,
    logo_url: cleanUrl(org?.logo_url) ?? null,
  };
}

async function postApolloJson(opts: {
  url: string;
  apiKey: string;
  body: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  timeoutCode: string;
  failCode: string;
  operationLabel: string;
}): Promise<JsonRecord> {
  const targetUrl = validateEnrichmentWebhookUrl(opts.url);
  const fetchImpl = opts.fetchImpl ?? fetch;
  if (!opts.fetchImpl) {
    await assertSafeWebhookUrlResolved(targetUrl.href, { skipDnsCheck: false });
  }

  const limit = clampTimeoutMs(opts.timeoutMs);
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new CrmDomainError(504, opts.timeoutCode, `${opts.operationLabel} timed out after ${limit}ms`));
    }, limit);
  });

  try {
    const res = await Promise.race([
      fetchImpl(targetUrl.href, {
        method: 'POST',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'x-api-key': opts.apiKey,
          'content-type': 'application/json',
          accept: 'application/json',
          'cache-control': 'no-cache',
        },
        body: JSON.stringify(opts.body),
      }),
      deadline,
    ]);
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      throw new CrmDomainError(502, 'APOLLO_AUTH_FAILED', `Apollo API rejected credentials (HTTP ${res.status})`);
    }
    if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      throw new CrmDomainError(429, 'APOLLO_RATE_LIMITED', 'Apollo API rate limit reached; retry later');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new CrmDomainError(502, opts.failCode, `${opts.operationLabel} failed with HTTP ${res.status}`);
    }
    const raw: unknown = await Promise.race([res.json(), deadline]);
    if (!isRecord(raw)) {
      throw new CrmDomainError(502, opts.failCode, `${opts.operationLabel} returned a non-object payload`);
    }
    return raw;
  } catch (err) {
    if (err instanceof CrmDomainError) throw err;
    throw new CrmDomainError(
      502,
      opts.failCode,
      err instanceof Error ? err.message : `${opts.operationLabel} request failed`,
    );
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}

function cleanApolloEmail(rawEmail: unknown, emailStatus: string | null): string | null {
  if (emailStatus && emailStatus.toLowerCase() === 'unavailable') {
    return null;
  }
  const cleaned = cleanText(rawEmail, 240)?.toLowerCase();
  if (!cleaned) return null;
  const atIdx = cleaned.indexOf('@');
  if (atIdx <= 0 || atIdx === cleaned.length - 1) return null;
  const localPart = cleaned.slice(0, atIdx);
  const domainPart = cleaned.slice(atIdx + 1);
  if (!domainPart.includes('.')) return null;
  if (localPart.startsWith('email_not_unlocked')) {
    return null;
  }
  return cleaned;
}

export interface EnrichmentCredentialResolverOptions {
  env?: Record<string, string | undefined>;
  resolveConnectToken?: (bindingRef: string, orgId?: string) => Promise<string | undefined>;
  orgId?: string;
}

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

export async function resolveEnrichmentCredentialRef(
  ref: string | null | undefined,
  opts: EnrichmentCredentialResolverOptions = {},
): Promise<string | undefined> {
  if (!ref || typeof ref !== 'string') return undefined;
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('env:')) {
    return resolveEnvCredentialRef(trimmed, opts.env ?? process.env);
  }
  if ((trimmed.startsWith('connect:') || trimmed.startsWith('vault:')) && opts.resolveConnectToken) {
    const resolved = await opts.resolveConnectToken(trimmed, opts.orgId).catch(() => undefined);
    const cleaned = typeof resolved === 'string' ? resolved.trim() : '';
    return cleaned || undefined;
  }
  return undefined;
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
      if (email && person) {
        const conf = extractApolloConfidence(person);
        const returnedEmailStatus = cleanText(person.email_status, 64) ?? null;
        const returnedEmail = cleanApolloEmail(person.email, returnedEmailStatus);
        const normalizedInputEmail = normalizeEmail(email);
        const emailMatches = Boolean(normalizedInputEmail && returnedEmail && normalizedInputEmail === returnedEmail);
        if (normalizedInputEmail && returnedEmail && !emailMatches) {
          return null;
        }
        if (!emailMatches && conf.isExplicitLowConfidence) {
          return null;
        }
        if (!emailMatches && name) {
          const inputName = splitNameParts({ name });
          const returnedName = splitNameParts({
            first_name: person.first_name,
            last_name: person.last_name,
            name: person.name,
          });
          if (inputName.first && returnedName.first && inputName.first !== returnedName.first) {
            return null;
          }
          if (inputName.last && returnedName.last && inputName.last !== returnedName.last) {
            return null;
          }
        }
      }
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

export interface ApolloProspectSearchQuery {
  q_keywords?: string;
  person_titles?: string[];
  person_locations?: string[];
  person_seniorities?: string[];
  q_organization_domains?: string[];
  organization_locations?: string[];
  organization_num_employees_ranges?: string[];
  page?: number;
  per_page?: number;
}

export interface ApolloProspectItem {
  apollo_id: string | null;
  first_name: string | null;
  last_name: string | null;
  last_name_obfuscated: string | null;
  full_name: string | null;
  title: string | null;
  email: string | null;
  email_status: string | null;
  has_email: boolean;
  has_phone: boolean;
  enrichment_required: boolean;
  linkedin_url: string | null;
  hq_region: string | null;
  phone: string | null;
  company: {
    name: string | null;
    domain: string | null;
    industry: string | null;
    employee_count: number | null;
    employee_band: string | null;
    linkedin_url: string | null;
    logo_url: string | null;
  } | null;
}

export interface ApolloProspectSearchResult {
  prospects: ApolloProspectItem[];
  pagination: {
    page: number;
    per_page: number;
    total_entries: number;
    total_pages: number;
  };
}

export interface ApolloEnrichTarget {
  person_id?: string | null;
  apollo_id?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  name?: string | null;
  email?: string | null;
  organization_name?: string | null;
  domain?: string | null;
  linkedin_url?: string | null;
}

export type ApolloEnrichmentDisposition =
  | 'verified'
  | 'probable_employment_change'
  | 'employer_conflict'
  | 'ambiguous_identity'
  | 'probable'
  | 'low_confidence'
  | 'conflicting'
  | 'unresolved';

export type ApolloIdentityAnchor =
  | 'apollo_id'
  | 'email'
  | 'linkedin_url'
  | 'full_name_and_domain';

export interface ApolloEnrichmentProvenance {
  provider: 'apollo';
  disposition: ApolloEnrichmentDisposition;
  confidence: number | null;
  confidenceLabel?: string | null;
  email_confidence?: number | null;
  apollo_id_matched?: boolean;
  low_confidence_email_withheld?: boolean;
  requires_review?: boolean;
  prior_domain?: string | null;
  returned_domain?: string | null;
  candidate_email?: string | null;
  candidate_company?: ApolloProspectItem['company'];
  matchedBy: ApolloIdentityAnchor[];
  matchingInputs: string[];
  reason: string;
}

export interface ApolloEnrichedPersonMatch {
  person_id: string | null;
  apollo_id: string | null;
  matched: boolean;
  disposition: ApolloEnrichmentDisposition;
  provenance: ApolloEnrichmentProvenance;
  identity_conflict?: {
    expected_apollo_id: string | null;
    returned_apollo_id: string | null;
    reason:
      | 'missing_returned_id'
      | 'apollo_id_mismatch'
      | 'first_name_mismatch'
      | 'last_name_mismatch'
      | 'email_mismatch'
      | 'linkedin_url_mismatch'
      | 'domain_mismatch'
      | 'employer_domain_changed'
      | 'employer_conflict'
      | 'ambiguous_identity'
      | 'attribute_conflict';
  };
  first_name: string | null;
  last_name: string | null;
  full_name: string | null;
  title: string | null;
  email: string | null;
  email_status: string | null;
  phone: string | null;
  phones: string[];
  linkedin_url: string | null;
  hq_region: string | null;
  company: ApolloProspectItem['company'];
}

export interface ApolloEnrichChunkEvent {
  chunk_index: number;
  total_chunks: number;
  matches: ApolloEnrichedPersonMatch[];
  credits_consumed: number | null;
}

export interface ApolloEnrichResult {
  matches: ApolloEnrichedPersonMatch[];
  credits_consumed: number | null;
}

export async function searchApolloProspects(opts: {
  apiKey: string;
  query: ApolloProspectSearchQuery;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ApolloProspectSearchResult> {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) {
    throw new CrmDomainError(422, 'APOLLO_NOT_CONFIGURED', 'Apollo API key is required for prospect search');
  }

  const page = Math.max(1, Math.min(100, Math.round(opts.query.page ?? 1)));
  const perPage = Math.max(1, Math.min(50, Math.round(opts.query.per_page ?? 20)));
  const body: Record<string, unknown> = { page, per_page: perPage };
  if (opts.query.q_keywords?.trim()) body.q_keywords = opts.query.q_keywords.trim();
  if (opts.query.person_titles?.length) body.person_titles = opts.query.person_titles;
  if (opts.query.person_locations?.length) body.person_locations = opts.query.person_locations;
  if (opts.query.person_seniorities?.length) body.person_seniorities = opts.query.person_seniorities;
  if (opts.query.q_organization_domains?.length) {
    const domains = opts.query.q_organization_domains.map((d) => d.trim()).filter(Boolean);
    if (domains.length > 0) {
      body.q_organization_domains_list = domains;
    }
  }
  if (opts.query.organization_locations?.length) body.organization_locations = opts.query.organization_locations;
  if (opts.query.organization_num_employees_ranges?.length) {
    body.organization_num_employees_ranges = opts.query.organization_num_employees_ranges;
  }

  const payload = await postApolloJson({
    url: APOLLO_PEOPLE_SEARCH_URL,
    apiKey,
    body,
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.timeoutMs,
    timeoutCode: 'APOLLO_SEARCH_TIMEOUT',
    failCode: 'APOLLO_SEARCH_FAILED',
    operationLabel: 'Apollo search',
  });

  const rawPeople = [
    ...(Array.isArray(payload.people) ? payload.people : []),
    ...(Array.isArray(payload.contacts) ? payload.contacts : []),
  ];

  const prospects: ApolloProspectItem[] = [];
  for (const entry of rawPeople) {
    if (!isRecord(entry)) continue;
    const org = isRecord(entry.organization) ? entry.organization : undefined;
    const firstName = cleanText(entry.first_name, 120) ?? null;
    const lastName = cleanText(entry.last_name, 120) ?? null;
    const lastNameObfuscated = cleanText(entry.last_name_obfuscated, 120) ?? null;
    const fullName =
      cleanText(entry.name, 240) ??
      ([firstName, lastName ?? lastNameObfuscated].filter(Boolean).join(' ') || null);
    const phones = extractApolloPhones(entry);
    const phone = phones[0] ?? null;
    const emailStatus = cleanText(entry.email_status, 64) ?? null;
    const email = cleanApolloEmail(entry.email, emailStatus);
    const hasEmail =
      email !== null ||
      parseApolloAvailabilityFlag(entry.has_email) ||
      (entry.has_email === undefined &&
        emailStatus !== null &&
        emailStatus.toLowerCase() !== 'unavailable' &&
        typeof entry.email === 'string' &&
        entry.email.trim().length > 0);
    const hasPhone =
      phone !== null ||
      parseApolloAvailabilityFlag(entry.has_direct_phone) ||
      parseApolloAvailabilityFlag(entry.has_phone);

    prospects.push({
      apollo_id: cleanText(entry.id, 120) ?? null,
      first_name: firstName,
      last_name: lastName,
      last_name_obfuscated: lastNameObfuscated,
      full_name: fullName,
      title: cleanText(entry.title ?? entry.headline, 160) ?? null,
      email,
      email_status: emailStatus,
      has_email: hasEmail,
      has_phone: hasPhone,
      enrichment_required: !email,
      linkedin_url: cleanUrl(entry.linkedin_url) ?? null,
      hq_region:
        joinRegion(entry.city, entry.state, entry.country) ??
        joinRegion(org?.city, org?.state, org?.country) ??
        null,
      phone,
      company: parseApolloCompany(entry, email),
    });
  }

  const pag = isRecord(payload.pagination) ? payload.pagination : {};
  const totalEntries = cleanPositiveInt(pag.total_entries ?? payload.total_entries) ?? prospects.length;
  const totalPages =
    cleanPositiveInt(pag.total_pages ?? payload.total_pages) ?? (totalEntries > 0 ? Math.ceil(totalEntries / perPage) : 0);

  return {
    prospects,
    pagination: {
      page: cleanPositiveInt(pag.page) ?? page,
      per_page: cleanPositiveInt(pag.per_page) ?? perPage,
      total_entries: totalEntries,
      total_pages: totalPages,
    },
  };
}

function buildApolloMatchDetail(target: ApolloEnrichTarget): Record<string, unknown> {
  const detail: Record<string, unknown> = {};
  const apolloId = cleanText(target.apollo_id, 120);
  const firstName = cleanText(target.first_name, 120);
  const lastName = cleanText(target.last_name, 120);
  const fullName = cleanText(target.name, 240);
  const email = cleanText(target.email, 240);
  const orgName = cleanText(target.organization_name, 200);
  const domain = extractBusinessDomain(cleanText(target.domain, 240), email);
  const linkedinUrl = cleanUrl(target.linkedin_url);

  if (apolloId) detail.id = apolloId;
  if (firstName) detail.first_name = firstName;
  if (lastName) detail.last_name = lastName;
  if (fullName && (!firstName || !lastName)) detail.name = fullName;
  if (email) detail.email = email;
  if (orgName) detail.organization_name = orgName;
  if (domain) detail.domain = domain;
  if (linkedinUrl) detail.linkedin_url = linkedinUrl;
  return detail;
}

const LOW_CONFIDENCE_LABELS = new Set([
  'low',
  'very_low',
  'very low',
  'weak',
  'poor',
  'uncertain',
  'unlikely',
  'none',
]);
const MIN_VERIFIED_CONFIDENCE_SCORE = 0.7;
const MIN_VERIFIED_EMAIL_CONFIDENCE_SCORE = 0.5;

function normalizePersonNamePart(value: unknown): string | null {
  const cleaned = cleanText(value, 120);
  if (!cleaned) return null;
  const norm = cleaned.toLowerCase().replace(/[^a-z0-9\p{L}]+/gu, '');
  return norm || null;
}

function splitNameParts(input: {
  first_name?: unknown;
  last_name?: unknown;
  name?: unknown;
}): { first: string | null; last: string | null } {
  let first = normalizePersonNamePart(input.first_name);
  let last = normalizePersonNamePart(input.last_name);
  const full = cleanText(input.name, 240);
  if (full && (!first || !last)) {
    const tokens = full.split(/\s+/).filter(Boolean);
    if (!first && tokens[0]) first = normalizePersonNamePart(tokens[0]);
    if (!last && tokens.length > 1) last = normalizePersonNamePart(tokens.slice(1).join(' '));
  }
  return { first, last };
}

function collectMatchingInputs(target: ApolloEnrichTarget): string[] {
  const inputs: string[] = [];
  if (cleanText(target.apollo_id, 120)) inputs.push('apollo_id');
  if (normalizeEmail(target.email)) inputs.push('email');
  if (normalizeLinkedinKey(target.linkedin_url)) inputs.push('linkedin_url');
  const name = splitNameParts(target);
  if (name.first) inputs.push('first_name');
  if (name.last) inputs.push('last_name');
  if (extractBusinessDomain(cleanText(target.domain, 240), cleanText(target.email, 240))) inputs.push('domain');
  if (cleanText(target.organization_name, 200)) inputs.push('organization_name');
  return inputs;
}

function parseConfidenceNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    if (raw <= 1) return Number(raw.toFixed(4));
    if (raw <= 100) return Number((raw / 100).toFixed(4));
    return null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim().replace(/%$/, '');
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n >= 0) {
        if (n <= 1) return Number(n.toFixed(4));
        if (n <= 100) return Number((n / 100).toFixed(4));
      }
    }
  }
  return null;
}

function extractApolloConfidence(rawPerson: JsonRecord): {
  confidence: number | null;
  confidenceLabel: string | null;
  matchConfidence: number | null;
  emailConfidence: number | null;
  isLowMatchConfidence: boolean;
  isLowEmailConfidence: boolean;
  isExplicitLowConfidence: boolean;
} {
  let matchConfidence: number | null = null;
  let emailConfidence: number | null = null;
  let confidenceLabel: string | null = null;
  let isLowMatchConfidence = false;

  const labelFields = [
    rawPerson.match_confidence,
    rawPerson.confidence,
    rawPerson.confidence_level,
    rawPerson.match_quality,
  ];
  for (const field of labelFields) {
    if (typeof field === 'string') {
      const label = field.trim().toLowerCase();
      if (!label) continue;
      const asNum = parseConfidenceNumber(label);
      if (asNum !== null) {
        if (matchConfidence === null || asNum < matchConfidence) matchConfidence = asNum;
      } else {
        if (confidenceLabel === null) confidenceLabel = label;
        if (LOW_CONFIDENCE_LABELS.has(label)) isLowMatchConfidence = true;
      }
    }
  }

  const matchScoreFields = [
    rawPerson.match_confidence,
    rawPerson.confidence,
    rawPerson.confidence_score,
    rawPerson.match_score,
    rawPerson.score,
  ];
  for (const field of matchScoreFields) {
    if (field === null || field === undefined) continue;
    const score = parseConfidenceNumber(field);
    if (score !== null && (matchConfidence === null || score < matchConfidence)) {
      matchConfidence = score;
    }
  }

  const emailScoreFields = [rawPerson.email_confidence, rawPerson.extrapolated_email_confidence];
  for (const field of emailScoreFields) {
    if (field === null || field === undefined) continue;
    const score = parseConfidenceNumber(field);
    if (score !== null && (emailConfidence === null || score < emailConfidence)) {
      emailConfidence = score;
    }
  }

  if (matchConfidence !== null && matchConfidence < MIN_VERIFIED_CONFIDENCE_SCORE) {
    isLowMatchConfidence = true;
  }

  const isLowEmailConfidence =
    emailConfidence !== null && emailConfidence < MIN_VERIFIED_EMAIL_CONFIDENCE_SCORE;

  let numericConfidence: number | null = matchConfidence;
  if (emailConfidence !== null && (numericConfidence === null || emailConfidence < numericConfidence)) {
    numericConfidence = emailConfidence;
  }

  const isExplicitLowConfidence =
    isLowMatchConfidence ||
    (numericConfidence !== null && numericConfidence < MIN_VERIFIED_CONFIDENCE_SCORE);

  return {
    confidence: numericConfidence,
    confidenceLabel,
    matchConfidence,
    emailConfidence,
    isLowMatchConfidence,
    isLowEmailConfidence,
    isExplicitLowConfidence,
  };
}

function buildCompositeNameDomainKey(
  first: string | null,
  last: string | null,
  domain: string | null,
): string | null {
  if (!first || !last || !domain) return null;
  return `${first}::${last}::${domain}`;
}

function parseApolloEnrichedPerson(
  target: ApolloEnrichTarget,
  rawPerson: unknown,
  opts: { unresolvedReason?: string } = {},
): ApolloEnrichedPersonMatch {
  const personId = cleanText(target.person_id, 120) ?? null;
  const fallbackApolloId = cleanText(target.apollo_id, 120) ?? null;
  const matchingInputs = collectMatchingInputs(target);

  const rejectedResult = (
    disposition: Exclude<ApolloEnrichmentDisposition, 'verified'>,
    reason: string,
    extra: {
      confidence?: number | null;
      confidenceLabel?: string | null;
      emailConfidence?: number | null;
      apolloIdMatched?: boolean;
      requiresReview?: boolean;
      priorDomain?: string | null;
      returnedDomain?: string | null;
      candidateEmail?: string | null;
      candidateCompany?: ApolloProspectItem['company'];
      matchedBy?: ApolloIdentityAnchor[];
      identityConflict?: ApolloEnrichedPersonMatch['identity_conflict'];
    } = {},
  ): ApolloEnrichedPersonMatch => ({
    person_id: personId,
    apollo_id: fallbackApolloId,
    matched: false,
    disposition,
    provenance: {
      provider: 'apollo',
      disposition,
      confidence: extra.confidence ?? null,
      ...(extra.confidenceLabel ? { confidenceLabel: extra.confidenceLabel } : {}),
      ...(extra.emailConfidence !== undefined && extra.emailConfidence !== null
        ? { email_confidence: extra.emailConfidence }
        : {}),
      ...(extra.apolloIdMatched ? { apollo_id_matched: true } : {}),
      ...(extra.requiresReview ? { requires_review: true } : {}),
      ...(extra.priorDomain !== undefined ? { prior_domain: extra.priorDomain } : {}),
      ...(extra.returnedDomain !== undefined ? { returned_domain: extra.returnedDomain } : {}),
      ...(extra.candidateEmail !== undefined ? { candidate_email: extra.candidateEmail } : {}),
      ...(extra.candidateCompany !== undefined ? { candidate_company: extra.candidateCompany } : {}),
      matchedBy: extra.matchedBy ?? [],
      matchingInputs,
      reason,
    },
    ...(extra.identityConflict ? { identity_conflict: extra.identityConflict } : {}),
    first_name: null,
    last_name: null,
    full_name: null,
    title: null,
    email: null,
    email_status: null,
    phone: null,
    phones: [],
    linkedin_url: null,
    hq_region: null,
    company: null,
  });

  if (!isRecord(rawPerson)) {
    return rejectedResult('unresolved', opts.unresolvedReason ?? 'no_provider_match');
  }

  const confidenceInfo = extractApolloConfidence(rawPerson);
  const returnedApolloId = cleanText(rawPerson.id, 120) ?? null;
  const identity = validateApolloPersonIdentity({
    expectedApolloId: fallbackApolloId,
    returnedApolloId,
    requireReturnedIdWhenExpected: true,
  });
  if (!identity.valid) {
    const conflictReason =
      identity.reason === 'missing_returned_id' ? 'missing_returned_id' : 'apollo_id_mismatch';
    return rejectedResult('conflicting', conflictReason, {
      confidence: confidenceInfo.confidence,
      confidenceLabel: confidenceInfo.confidenceLabel,
      identityConflict: {
        expected_apollo_id: identity.expected_apollo_id,
        returned_apollo_id: identity.returned_apollo_id,
        reason: conflictReason,
      },
    });
  }

  const org = isRecord(rawPerson.organization) ? rawPerson.organization : undefined;
  const apolloId = identity.resolved_apollo_id;
  const firstName = cleanText(rawPerson.first_name, 120) ?? null;
  const lastName = cleanText(rawPerson.last_name, 120) ?? null;
  const fullName =
    cleanText(rawPerson.name, 240) ??
    ([firstName, lastName].filter(Boolean).join(' ') || null);
  const title = cleanText(rawPerson.title ?? rawPerson.headline, 160) ?? null;
  const emailStatus = cleanText(rawPerson.email_status, 64) ?? null;
  const email = cleanApolloEmail(rawPerson.email, emailStatus);
  const phones = extractApolloPhones(rawPerson);
  const phone = phones[0] ?? null;
  const linkedinUrl = cleanUrl(rawPerson.linkedin_url) ?? null;
  const hqRegion =
    joinRegion(rawPerson.city, rawPerson.state, rawPerson.country) ??
    joinRegion(org?.city, org?.state, org?.country) ??
    null;
  const company = parseApolloCompany(rawPerson, email);
  const hasAnyData = Boolean(
    email || phones.length > 0 || firstName || lastName || title || linkedinUrl || returnedApolloId,
  );
  if (!hasAnyData) {
    return rejectedResult('unresolved', 'empty_provider_record', {
      confidence: confidenceInfo.confidence,
      confidenceLabel: confidenceInfo.confidenceLabel,
    });
  }

  const targetEmail = normalizeEmail(target.email);
  const targetLinkedin = normalizeLinkedinKey(target.linkedin_url);
  const returnedLinkedin = normalizeLinkedinKey(linkedinUrl);
  const targetName = splitNameParts(target);
  const returnedName = splitNameParts({ first_name: firstName, last_name: lastName, name: fullName });
  const targetDomain = extractBusinessDomain(cleanText(target.domain, 240), cleanText(target.email, 240));
  const returnedDomain = company?.domain ?? extractBusinessDomain(undefined, email);

  const apolloIdMatched = Boolean(fallbackApolloId && returnedApolloId && fallbackApolloId === returnedApolloId);
  const emailMatched = Boolean(targetEmail && email && targetEmail === email);
  const linkedinMatched = Boolean(targetLinkedin && returnedLinkedin && targetLinkedin === returnedLinkedin);
  const firstNameMatched = Boolean(targetName.first && returnedName.first && targetName.first === returnedName.first);
  const lastNameMatched = Boolean(targetName.last && returnedName.last && targetName.last === returnedName.last);
  const domainMatched = Boolean(targetDomain && returnedDomain && targetDomain === returnedDomain);
  const fullNameAndDomainMatched = firstNameMatched && lastNameMatched && domainMatched;

  const matchedBy: ApolloIdentityAnchor[] = [];
  if (apolloIdMatched) matchedBy.push('apollo_id');
  if (emailMatched) matchedBy.push('email');
  if (linkedinMatched) matchedBy.push('linkedin_url');
  if (fullNameAndDomainMatched) matchedBy.push('full_name_and_domain');

  const hasHardKeyConfirmation = apolloIdMatched || emailMatched || linkedinMatched;
  const firstNameConflict = Boolean(targetName.first && returnedName.first && targetName.first !== returnedName.first);
  const lastNameConflict = Boolean(targetName.last && returnedName.last && targetName.last !== returnedName.last);
  const emailConflict = Boolean(targetEmail && email && targetEmail !== email);
  const linkedinConflict = Boolean(targetLinkedin && returnedLinkedin && targetLinkedin !== returnedLinkedin);
  const domainConflict = Boolean(targetDomain && returnedDomain && targetDomain !== returnedDomain);

  if (hasHardKeyConfirmation) {
    // Separate record-identity matching (e.g. apollo_id) from returned attribute, employer, & confidence verification.
    const bothNamePartsConflict = firstNameConflict && lastNameConflict;
    const singleNamePartConflict = firstNameConflict !== lastNameConflict;
    const nameAndDomainConflict = (firstNameConflict || lastNameConflict) && domainConflict;
    if (nameAndDomainConflict || bothNamePartsConflict) {
      return rejectedResult(
        'conflicting',
        confidenceInfo.isLowMatchConfidence
          ? 'apollo_id_attribute_conflict_and_low_confidence'
          : 'apollo_id_attribute_conflict',
        {
          confidence: confidenceInfo.confidence,
          confidenceLabel: confidenceInfo.confidenceLabel,
          emailConfidence: confidenceInfo.emailConfidence,
          apolloIdMatched,
          identityConflict: {
            expected_apollo_id: fallbackApolloId,
            returned_apollo_id: returnedApolloId,
            reason: 'attribute_conflict',
          },
        },
      );
    }
    if (confidenceInfo.isLowMatchConfidence) {
      return rejectedResult('low_confidence', 'provider_low_confidence', {
        confidence: confidenceInfo.confidence,
        confidenceLabel: confidenceInfo.confidenceLabel,
        emailConfidence: confidenceInfo.emailConfidence,
        apolloIdMatched,
      });
    }
    if (domainConflict) {
      const samePersonNameConfirmed =
        (apolloIdMatched || linkedinMatched) &&
        !firstNameConflict &&
        !lastNameConflict &&
        (firstNameMatched || lastNameMatched);
      const withholdCandidateEmail = Boolean(email && confidenceInfo.isLowEmailConfidence);
      if (samePersonNameConfirmed) {
        return rejectedResult('probable_employment_change', 'employer_domain_changed_requires_review', {
          confidence: confidenceInfo.confidence,
          confidenceLabel: confidenceInfo.confidenceLabel,
          emailConfidence: confidenceInfo.emailConfidence,
          apolloIdMatched,
          requiresReview: true,
          priorDomain: targetDomain,
          returnedDomain,
          candidateEmail: withholdCandidateEmail ? null : email,
          candidateCompany: company,
          matchedBy,
          identityConflict: {
            expected_apollo_id: fallbackApolloId,
            returned_apollo_id: returnedApolloId,
            reason: 'employer_domain_changed',
          },
        });
      }
      return rejectedResult('employer_conflict', 'employer_domain_conflict_requires_review', {
        confidence: confidenceInfo.confidence,
        confidenceLabel: confidenceInfo.confidenceLabel,
        emailConfidence: confidenceInfo.emailConfidence,
        apolloIdMatched,
        requiresReview: true,
        priorDomain: targetDomain,
        returnedDomain,
        candidateEmail: withholdCandidateEmail ? null : email,
        candidateCompany: company,
        matchedBy,
        identityConflict: {
          expected_apollo_id: fallbackApolloId,
          returned_apollo_id: returnedApolloId,
          reason: 'employer_conflict',
        },
      });
    }
    if (singleNamePartConflict) {
      return rejectedResult('ambiguous_identity', 'partial_name_conflict_requires_review', {
        confidence: confidenceInfo.confidence,
        confidenceLabel: confidenceInfo.confidenceLabel,
        emailConfidence: confidenceInfo.emailConfidence,
        apolloIdMatched,
        requiresReview: true,
        matchedBy,
        identityConflict: {
          expected_apollo_id: fallbackApolloId,
          returned_apollo_id: returnedApolloId,
          reason: 'ambiguous_identity',
        },
      });
    }
  } else {
    if (firstNameConflict) {
      return rejectedResult(
        'conflicting',
        confidenceInfo.isExplicitLowConfidence ? 'first_name_mismatch_and_low_confidence' : 'first_name_mismatch',
        {
          confidence: confidenceInfo.confidence,
          confidenceLabel: confidenceInfo.confidenceLabel,
          identityConflict: {
            expected_apollo_id: fallbackApolloId,
            returned_apollo_id: returnedApolloId,
            reason: 'first_name_mismatch',
          },
        },
      );
    }
    if (lastNameConflict) {
      return rejectedResult('conflicting', 'last_name_mismatch', {
        confidence: confidenceInfo.confidence,
        confidenceLabel: confidenceInfo.confidenceLabel,
        identityConflict: {
          expected_apollo_id: fallbackApolloId,
          returned_apollo_id: returnedApolloId,
          reason: 'last_name_mismatch',
        },
      });
    }
    if (emailConflict) {
      return rejectedResult('conflicting', 'email_mismatch', {
        confidence: confidenceInfo.confidence,
        confidenceLabel: confidenceInfo.confidenceLabel,
        identityConflict: {
          expected_apollo_id: fallbackApolloId,
          returned_apollo_id: returnedApolloId,
          reason: 'email_mismatch',
        },
      });
    }
    if (linkedinConflict) {
      return rejectedResult('conflicting', 'linkedin_url_mismatch', {
        confidence: confidenceInfo.confidence,
        confidenceLabel: confidenceInfo.confidenceLabel,
        identityConflict: {
          expected_apollo_id: fallbackApolloId,
          returned_apollo_id: returnedApolloId,
          reason: 'linkedin_url_mismatch',
        },
      });
    }
    if (domainConflict) {
      return rejectedResult('conflicting', 'domain_mismatch', {
        confidence: confidenceInfo.confidence,
        confidenceLabel: confidenceInfo.confidenceLabel,
        identityConflict: {
          expected_apollo_id: fallbackApolloId,
          returned_apollo_id: returnedApolloId,
          reason: 'domain_mismatch',
        },
      });
    }
    if (confidenceInfo.isExplicitLowConfidence) {
      return rejectedResult('low_confidence', 'provider_low_confidence', {
        confidence: confidenceInfo.confidence,
        confidenceLabel: confidenceInfo.confidenceLabel,
      });
    }
    if (!fullNameAndDomainMatched) {
      if ((firstNameMatched && domainMatched) || (firstNameMatched && lastNameMatched)) {
        return rejectedResult('probable', 'partial_identity_match_requires_review', {
          confidence: confidenceInfo.confidence,
          confidenceLabel: confidenceInfo.confidenceLabel,
        });
      }
      return rejectedResult('low_confidence', 'insufficient_identity_anchors', {
        confidence: confidenceInfo.confidence,
        confidenceLabel: confidenceInfo.confidenceLabel,
      });
    }
  }

  const withholdLowConfidenceEmail = Boolean(email && confidenceInfo.isLowEmailConfidence);

  return {
    person_id: personId,
    apollo_id: apolloId,
    matched: true,
    disposition: 'verified',
    provenance: {
      provider: 'apollo',
      disposition: 'verified',
      confidence: confidenceInfo.confidence,
      ...(confidenceInfo.confidenceLabel ? { confidenceLabel: confidenceInfo.confidenceLabel } : {}),
      ...(confidenceInfo.emailConfidence !== null ? { email_confidence: confidenceInfo.emailConfidence } : {}),
      ...(apolloIdMatched ? { apollo_id_matched: true } : {}),
      ...(withholdLowConfidenceEmail ? { low_confidence_email_withheld: true } : {}),
      matchedBy,
      matchingInputs,
      reason: `verified_by_${matchedBy.join('_and_')}`,
    },
    first_name: firstName,
    last_name: lastName,
    full_name: fullName,
    title,
    email: withholdLowConfidenceEmail ? null : email,
    email_status: emailStatus,
    phone,
    phones,
    linkedin_url: linkedinUrl,
    hq_region: hqRegion,
    company,
  };
}

function normalizeLinkedinKey(value: unknown): string | null {
  const cleaned = cleanUrl(value);
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const pathname = parsed.pathname.toLowerCase().replace(/\/+$/, '');
    if (!host || !pathname) return null;
    return `${host}${pathname}`;
  } catch {
    return null;
  }
}

function matchApolloBulkChunkResults(
  chunk: Array<{ index: number; target: ApolloEnrichTarget; detail: Record<string, unknown> }>,
  rawMatches: unknown[],
): Array<{ record: JsonRecord | null; unresolvedReason?: string }> {
  const byId = new Map<string, number>();
  const byEmail = new Map<string, number[]>();
  const byLinkedin = new Map<string, number[]>();
  const byNameDomain = new Map<string, number[]>();

  for (let rawIdx = 0; rawIdx < rawMatches.length; rawIdx += 1) {
    const entry = rawMatches[rawIdx];
    if (!isRecord(entry)) continue;
    const id = cleanText(entry.id, 120);
    if (id && !byId.has(id)) byId.set(id, rawIdx);
    const emailStatus = cleanText(entry.email_status, 64) ?? null;
    const email = cleanApolloEmail(entry.email, emailStatus);
    if (email) {
      const list = byEmail.get(email) ?? [];
      list.push(rawIdx);
      byEmail.set(email, list);
    }
    const linkedin = normalizeLinkedinKey(entry.linkedin_url);
    if (linkedin) {
      const list = byLinkedin.get(linkedin) ?? [];
      list.push(rawIdx);
      byLinkedin.set(linkedin, list);
    }
    const entryName = splitNameParts({
      first_name: entry.first_name,
      last_name: entry.last_name,
      name: entry.name,
    });
    const entryDomain = parseApolloCompany(entry, email)?.domain ?? extractBusinessDomain(undefined, email);
    const compositeKey = buildCompositeNameDomainKey(entryName.first, entryName.last, entryDomain);
    if (compositeKey) {
      const list = byNameDomain.get(compositeKey) ?? [];
      list.push(rawIdx);
      byNameDomain.set(compositeKey, list);
    }
  }

  const matched: Array<{ record: JsonRecord | null; unresolvedReason?: string }> = Array.from(
    { length: chunk.length },
    () => ({ record: null }),
  );
  const claimedRawIndices = new Set<number>();

  const claimRawIndex = (rawIdx: number | undefined): JsonRecord | null => {
    if (rawIdx === undefined || claimedRawIndices.has(rawIdx)) return null;
    const entry = rawMatches[rawIdx];
    if (!isRecord(entry)) return null;
    claimedRawIndices.add(rawIdx);
    return entry;
  };

  const claimFirstUnclaimed = (indices: number[] | undefined): JsonRecord | null => {
    if (!indices) return null;
    for (const rawIdx of indices) {
      const claimed = claimRawIndex(rawIdx);
      if (claimed) return claimed;
    }
    return null;
  };

  // Pass 1: Explicit apollo_id targets ONLY match by exact apollo_id verified through the
  // shared identity validator (never positional fallback).
  for (let i = 0; i < chunk.length; i += 1) {
    const targetApolloId = cleanText(chunk[i]!.target.apollo_id, 120);
    if (!targetApolloId) continue;
    const candidateIdx = byId.get(targetApolloId);
    const candidate = candidateIdx !== undefined ? rawMatches[candidateIdx] : undefined;
    if (
      isRecord(candidate) &&
      validateApolloPersonIdentity({
        expectedApolloId: targetApolloId,
        returnedApolloId: cleanText(candidate.id, 120) ?? null,
        requireReturnedIdWhenExpected: true,
      }).valid
    ) {
      matched[i] = { record: claimRawIndex(candidateIdx) };
    }
  }

  // Pass 2: Targets without apollo_id match unclaimed entries by exact normalized email or LinkedIn URL.
  for (let i = 0; i < chunk.length; i += 1) {
    const target = chunk[i]!.target;
    if (cleanText(target.apollo_id, 120)) continue;
    const targetEmail = normalizeEmail(target.email);
    const targetLinkedin = normalizeLinkedinKey(target.linkedin_url);
    const found =
      (targetEmail ? claimFirstUnclaimed(byEmail.get(targetEmail)) : null) ??
      (targetLinkedin ? claimFirstUnclaimed(byLinkedin.get(targetLinkedin)) : null);
    if (found) {
      matched[i] = { record: found };
    }
  }

  // Pass 2b: Targets without apollo_id that provide full first+last name + business domain
  // match ONLY when a single unambiguous unclaimed entry matches that exact composite key.
  for (let i = 0; i < chunk.length; i += 1) {
    if (matched[i]!.record !== null) continue;
    const target = chunk[i]!.target;
    if (cleanText(target.apollo_id, 120)) continue;
    const targetName = splitNameParts(target);
    const targetDomain = extractBusinessDomain(cleanText(target.domain, 240), cleanText(target.email, 240));
    const compositeKey = buildCompositeNameDomainKey(targetName.first, targetName.last, targetDomain);
    if (!compositeKey) continue;
    const candidates = (byNameDomain.get(compositeKey) ?? []).filter((idx) => !claimedRawIndices.has(idx));
    if (candidates.length === 1) {
      matched[i] = { record: claimRawIndex(candidates[0]) };
    } else if (candidates.length > 1) {
      matched[i] = { record: null, unresolvedReason: 'ambiguous_bulk_name_domain_match' };
    }
  }

  // Diagnostic passthrough ONLY for explicit apollo_id targets whose positional item has a
  // mismatched/missing ID so parseApolloEnrichedPerson attaches the identical identity_conflict
  // diagnostic as single match (matched remains false).
  // Positional-only zipping for targets without strong identity keys is intentionally forbidden.
  const hasUnclaimedRawItems = rawMatches.some((entry, idx) => !claimedRawIndices.has(idx) && isRecord(entry));
  for (let i = 0; i < chunk.length; i += 1) {
    if (matched[i]!.record !== null) continue;
    if (cleanText(chunk[i]!.target.apollo_id, 120)) {
      if (rawMatches.length === chunk.length) {
        const positional = rawMatches[i];
        if (!claimedRawIndices.has(i) && isRecord(positional)) {
          matched[i] = { record: positional };
        }
      }
      continue;
    }
    if (!matched[i]!.unresolvedReason && hasUnclaimedRawItems) {
      matched[i] = { record: null, unresolvedReason: 'bulk_match_missing_identity_key' };
    }
  }

  return matched;
}

export async function enrichApolloProspects(opts: {
  apiKey: string;
  targets: ApolloEnrichTarget[];
  revealPersonalEmails?: boolean;
  revealPhoneNumber?: boolean;
  webhookUrl?: string;
  onChunk?: (event: ApolloEnrichChunkEvent) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ApolloEnrichResult> {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) {
    throw new CrmDomainError(422, 'APOLLO_NOT_CONFIGURED', 'Apollo API key is required for prospect enrichment');
  }

  const revealPersonalEmails = Boolean(opts.revealPersonalEmails);
  const revealPhoneNumber = Boolean(opts.revealPhoneNumber);
  let validatedWebhookUrl: URL | undefined;
  if (revealPhoneNumber) {
    const rawWebhookUrl = opts.webhookUrl?.trim();
    if (!rawWebhookUrl) {
      throw new CrmDomainError(
        422,
        'APOLLO_PHONE_REVEAL_UNSUPPORTED',
        'Apollo phone number reveals require an explicit HTTPS webhookUrl because Apollo delivers revealed phone numbers asynchronously.',
      );
    }
    validatedWebhookUrl = validateEnrichmentWebhookUrl(rawWebhookUrl);
  }

  if (opts.targets.length === 0) {
    return { matches: [], credits_consumed: 0 };
  }

  const results: Array<ApolloEnrichedPersonMatch | undefined> = new Array(opts.targets.length);
  const actionable: Array<{ index: number; target: ApolloEnrichTarget; detail: Record<string, unknown> }> = [];

  for (let i = 0; i < opts.targets.length; i += 1) {
    const target = opts.targets[i]!;
    const detail = buildApolloMatchDetail(target);
    if (Object.keys(detail).length === 0) {
      results[i] = parseApolloEnrichedPerson(target, null);
    } else {
      actionable.push({ index: i, target, detail });
    }
  }

  if (actionable.length === 0) {
    return { matches: results as ApolloEnrichedPersonMatch[], credits_consumed: 0 };
  }

  let creditsConsumedTotal = 0;
  let sawCreditsConsumed = false;
  const extractCredits = (payload: JsonRecord): number | null => {
    const raw = payload.credits_consumed;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      const rounded = Math.round(raw);
      creditsConsumedTotal += rounded;
      sawCreditsConsumed = true;
      return rounded;
    }
    return null;
  };

  if (actionable.length === 1) {
    const item = actionable[0]!;
    const payload = await postApolloJson({
      url: APOLLO_PEOPLE_MATCH_URL,
      apiKey,
      body: {
        ...item.detail,
        reveal_personal_emails: revealPersonalEmails,
        reveal_phone_number: revealPhoneNumber,
        ...(validatedWebhookUrl ? { webhook_url: validatedWebhookUrl.href } : {}),
      },
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.timeoutMs,
      timeoutCode: 'APOLLO_ENRICH_TIMEOUT',
      failCode: 'APOLLO_ENRICH_FAILED',
      operationLabel: 'Apollo people enrichment',
    });
    const chunkCredits = extractCredits(payload);
    const parsedMatch = parseApolloEnrichedPerson(item.target, payload.person ?? null);
    results[item.index] = parsedMatch;
    if (opts.onChunk) {
      await opts.onChunk({
        chunk_index: 0,
        total_chunks: 1,
        matches: [parsedMatch],
        credits_consumed: chunkCredits,
      });
    }
  } else {
    const totalChunks = Math.ceil(actionable.length / APOLLO_BULK_MATCH_BATCH_SIZE);
    let completedChunks = 0;
    const completedMatches: ApolloEnrichedPersonMatch[] = [];

    for (let offset = 0; offset < actionable.length; offset += APOLLO_BULK_MATCH_BATCH_SIZE) {
      const chunkIndex = Math.floor(offset / APOLLO_BULK_MATCH_BATCH_SIZE);
      const chunk = actionable.slice(offset, offset + APOLLO_BULK_MATCH_BATCH_SIZE);
      let payload: JsonRecord;
      try {
        payload = await postApolloJson({
          url: APOLLO_PEOPLE_BULK_MATCH_URL,
          apiKey,
          body: {
            reveal_personal_emails: revealPersonalEmails,
            reveal_phone_number: revealPhoneNumber,
            ...(validatedWebhookUrl ? { webhook_url: validatedWebhookUrl.href } : {}),
            details: chunk.map((entry) => entry.detail),
          },
          fetchImpl: opts.fetchImpl,
          timeoutMs: opts.timeoutMs,
          timeoutCode: 'APOLLO_ENRICH_TIMEOUT',
          failCode: 'APOLLO_ENRICH_FAILED',
          operationLabel: 'Apollo bulk people enrichment',
        });
      } catch (err) {
        if (completedChunks > 0 && err instanceof CrmDomainError) {
          throw new CrmDomainError(err.status, err.code, err.message, {
            partial: true,
            completed_chunks: completedChunks,
            total_chunks: totalChunks,
            failed_chunk_index: chunkIndex,
            credits_consumed: sawCreditsConsumed ? creditsConsumedTotal : null,
            completed_matches: completedMatches,
          });
        }
        throw err;
      }

      const chunkCredits = extractCredits(payload);
      const rawMatches = Array.isArray(payload.matches) ? payload.matches : [];
      const matchedRecords = matchApolloBulkChunkResults(chunk, rawMatches);
      const chunkMatches: ApolloEnrichedPersonMatch[] = [];
      for (let i = 0; i < chunk.length; i += 1) {
        const item = chunk[i]!;
        const slot = matchedRecords[i] ?? { record: null };
        const parsedMatch = parseApolloEnrichedPerson(item.target, slot.record, {
          unresolvedReason: slot.unresolvedReason,
        });
        results[item.index] = parsedMatch;
        chunkMatches.push(parsedMatch);
      }

      completedChunks += 1;
      completedMatches.push(...chunkMatches);
      if (opts.onChunk) {
        await opts.onChunk({
          chunk_index: chunkIndex,
          total_chunks: totalChunks,
          matches: chunkMatches,
          credits_consumed: chunkCredits,
        });
      }
    }
  }

  return {
    matches: results.map((entry, i) => entry ?? parseApolloEnrichedPerson(opts.targets[i]!, null)),
    credits_consumed: sawCreditsConsumed ? creditsConsumedTotal : null,
  };
}

export async function resolveApolloApiKeyFromPolicy(
  policy: EnrichmentPolicyRow,
  opts: EnrichmentCredentialResolverOptions = {},
): Promise<string | undefined> {
  const configs = isRecord(policy.providers_config) ? policy.providers_config : {};
  const apolloCfg = configs.apollo;
  if (!apolloCfg || apolloCfg.enabled !== true || !apolloCfg.credential_ref) {
    return undefined;
  }
  return resolveEnrichmentCredentialRef(apolloCfg.credential_ref, opts);
}

export async function resolveEnrichmentProvidersFromPolicyAsync(
  policy: EnrichmentPolicyRow,
  opts: EnrichmentCredentialResolverOptions & { fetchImpl?: typeof fetch } = {},
): Promise<CommercialEnrichmentProvider[]> {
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

    const apiKey = await resolveEnrichmentCredentialRef(cfg.credential_ref, opts);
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

export async function enrichRecordWithOrgPolicy(
  deps: CrmWorkerDeps &
    LiveDomainEnrichmentDeps & {
      v24: CrmV24Repository;
      env?: Record<string, string | undefined>;
      fetchImpl?: typeof fetch;
    },
  ctx: ActorContext,
  objectSlug: string,
  recordId: string,
  input: { domain?: string; email?: string; apply_fields?: boolean; overwrite?: boolean } = {},
) {
  const policy = await deps.v24.getEnrichmentPolicy(ctx);
  const providers = await resolveEnrichmentProvidersFromPolicyAsync(policy, {
    env: deps.env,
    fetchImpl: deps.fetchImpl,
    resolveConnectToken: deps.resolveConnectToken,
    orgId: ctx.orgId,
  });

  const liveDomainInPolicy =
    policy.provider_order.includes('live_domain') &&
    policy.providers_config?.live_domain?.enabled !== false;
  const effectiveLiveDomainFetch =
    deps.liveDomainFetch ?? (process.env.CRM_LIVE_DOMAIN_ENRICH !== '0' && liveDomainInPolicy);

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
    input,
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

  return {
    ...enriched,
    sources_used: normalizedSources,
  };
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
  opts: { applyFields?: boolean; overwrite?: boolean } = {},
): Promise<{
  processed: number;
  succeeded: number;
  failed: number;
  results: Array<{ record_id: string; ok: boolean; sources_used?: string[]; error?: string }>;
}> {
  const policy = await deps.v24.getEnrichmentPolicy(ctx);
  const providers = await resolveEnrichmentProvidersFromPolicyAsync(policy, {
    env: deps.env,
    fetchImpl: deps.fetchImpl,
    resolveConnectToken: deps.resolveConnectToken,
    orgId: ctx.orgId,
  });

  const liveDomainInPolicy =
    policy.provider_order.includes('live_domain') &&
    policy.providers_config?.live_domain?.enabled !== false;
  const effectiveLiveDomainFetch =
    deps.liveDomainFetch ?? (process.env.CRM_LIVE_DOMAIN_ENRICH !== '0' && liveDomainInPolicy);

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
        { apply_fields: opts.applyFields ?? true, overwrite: opts.overwrite ?? false },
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
