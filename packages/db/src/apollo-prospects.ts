import type { Pool } from 'pg';
import { normalizeDomain, normalizeEmail } from '@archwayai/crm-contracts';
import { withOrgRead, withOrgTx } from './pool.js';
import type { ActorContext } from './repository.js';
import {
  extractPersonEmailIdentities,
  findSuppressedEmailsTx,
  findSuppressedPersonIdsTx,
} from './suppressions.js';

export interface ApolloSearchProspectCompanyInput {
  name: string | null;
  domain: string | null;
  industry: string | null;
  employee_count: number | null;
  employee_band: string | null;
  linkedin_url: string | null;
  logo_url: string | null;
}

export interface ApolloSearchProspectInput {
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
  company: ApolloSearchProspectCompanyInput | null;
}

export interface UpsertApolloSearchProspectsResult {
  companies: number;
  people: number;
  imported: number;
  updated: number;
  enrichment_required: number;
  duplicates: number;
  suppressed: number;
  person_ids: string[];
}

export interface StoredApolloEnrichTarget {
  person_id: string;
  apollo_id: string | null;
  owner_id: string | null;
  team_id: string | null;
  first_name: string | null;
  last_name: string | null;
  primary_email_norm: string | null;
  phones_json: string[];
  title: string | null;
  linkedin_url_norm: string | null;
  consent_state: 'unknown' | 'granted' | 'withdrawn';
  custom_fields: Record<string, unknown>;
  company_id: string | null;
  company_name: string | null;
  company_domain: string | null;
  enrichment_required: boolean;
  has_email: boolean;
  has_phone: boolean;
}

export interface ApolloEnrichmentMergeInput {
  person_id?: string | null;
  apollo_id?: string | null;
  matched: boolean;
  disposition?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  title?: string | null;
  email?: string | null;
  email_status?: string | null;
  phone?: string | null;
  phones?: string[];
  linkedin_url?: string | null;
  hq_region?: string | null;
}

export interface ApolloEnrichmentDuplicateConflict {
  person_id: string | null;
  apollo_id: string | null;
  email: string;
  existing_person_id: string;
}

export interface ApolloEnrichmentPersonOutcome {
  person_id: string | null;
  apollo_id: string | null;
  status: 'enriched' | 'unresolved' | 'duplicate' | 'suppressed';
  email: string | null;
  phone: string | null;
  existing_person_id?: string;
  reason?: string;
  conflicting_apollo_id?: string | null;
}

export interface ApolloIdentityValidationResult {
  valid: boolean;
  reason: 'exact_id_match' | 'adopted_new_id' | 'no_id_constraint' | 'missing_returned_id' | 'apollo_id_mismatch';
  expected_apollo_id: string | null;
  returned_apollo_id: string | null;
  resolved_apollo_id: string | null;
}

/**
 * Shared identity validation policy for Apollo single match, bulk match, and DB merge.
 * Rejects mismatched (and, when required, missing) provider IDs so an established
 * Apollo person identity is never silently replaced or cross-contaminated.
 */
export function validateApolloPersonIdentity(input: {
  expectedApolloId?: string | null;
  returnedApolloId?: string | null;
  requireReturnedIdWhenExpected?: boolean;
}): ApolloIdentityValidationResult {
  const expected = cleanOptionalText(input.expectedApolloId, 120);
  const returned = cleanOptionalText(input.returnedApolloId, 120);

  if (expected) {
    if (!returned) {
      if (input.requireReturnedIdWhenExpected !== false) {
        return {
          valid: false,
          reason: 'missing_returned_id',
          expected_apollo_id: expected,
          returned_apollo_id: null,
          resolved_apollo_id: expected,
        };
      }
      return {
        valid: true,
        reason: 'no_id_constraint',
        expected_apollo_id: expected,
        returned_apollo_id: null,
        resolved_apollo_id: expected,
      };
    }
    if (returned !== expected) {
      return {
        valid: false,
        reason: 'apollo_id_mismatch',
        expected_apollo_id: expected,
        returned_apollo_id: returned,
        resolved_apollo_id: expected,
      };
    }
    return {
      valid: true,
      reason: 'exact_id_match',
      expected_apollo_id: expected,
      returned_apollo_id: returned,
      resolved_apollo_id: expected,
    };
  }

  if (returned) {
    return {
      valid: true,
      reason: 'adopted_new_id',
      expected_apollo_id: null,
      returned_apollo_id: returned,
      resolved_apollo_id: returned,
    };
  }

  return {
    valid: true,
    reason: 'no_id_constraint',
    expected_apollo_id: null,
    returned_apollo_id: null,
    resolved_apollo_id: null,
  };
}

export interface MergeApolloEnrichmentResult {
  enriched: number;
  updated: number;
  unresolved: number;
  duplicates: number;
  suppressed: number;
  duplicate_conflicts: ApolloEnrichmentDuplicateConflict[];
  people: ApolloEnrichmentPersonOutcome[];
}

const VALID_AUDIT_SOURCE_KINDS = new Set(['ui', 'api', 'agent', 'flow', 'sync', 'bulk', 'cli']);
const VALID_AUDIT_ACTOR_KINDS = new Set(['person', 'agent', 'flow', 'sync']);

function toAuditSourceKind(raw: string | undefined, fallback: 'api' | 'bulk'): string {
  return raw && VALID_AUDIT_SOURCE_KINDS.has(raw) ? raw : fallback;
}

function toAuditActorKind(raw: string | undefined): string {
  return raw && VALID_AUDIT_ACTOR_KINDS.has(raw) ? raw : 'person';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? { ...value } : {};
}

function cleanOptionalText(value: unknown, maxLen = 240): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen).trimEnd() : trimmed;
}

function cleanLinkedinUrl(value: unknown): string | null {
  const raw = cleanOptionalText(value, 500);
  if (!raw) return null;
  const candidate = /^(?:www\.)?linkedin\.com\//i.test(raw) ? `https://${raw}` : raw;
  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function parseJsonStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const text = cleanOptionalText(item, 240);
    if (!text) continue;
    const key = text.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(text);
    }
  }
  return out;
}

function mergeStringArrays(existing: string[], incoming: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of [...existing, ...incoming]) {
    const cleaned = cleanOptionalText(item, 240);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
    }
  }
  return out;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqualJson(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function buildCompanyCustomFields(company: ApolloSearchProspectCompanyInput): Record<string, unknown> {
  const cf: Record<string, unknown> = {};
  if (company.employee_count !== null && Number.isFinite(company.employee_count) && company.employee_count > 0) {
    cf.employee_count = Math.round(company.employee_count);
  }
  if (company.employee_band) cf.employee_band = company.employee_band;
  const linkedin = cleanLinkedinUrl(company.linkedin_url);
  if (linkedin) cf.linkedin_url = linkedin;
  const logo = cleanOptionalText(company.logo_url, 500);
  if (logo && /^https?:\/\//i.test(logo)) cf.logo_url = logo;
  return cf;
}

interface ExistingPersonRow {
  id: string;
  first_name: string | null;
  last_name: string | null;
  primary_email_norm: string | null;
  emails_json: unknown;
  phones_json: unknown;
  title: string | null;
  linkedin_url_norm: string | null;
  company_id: string | null;
  consent_state: 'unknown' | 'granted' | 'withdrawn';
  custom_fields: Record<string, unknown> | null;
  apollo_id: string | null;
}

interface PreparedSearchProspect {
  apolloId: string | null;
  firstName: string | null;
  lastName: string | null;
  lastNameObfuscated: string | null;
  title: string | null;
  emailNorm: string | null;
  emailStatus: string | null;
  hasEmail: boolean;
  hasPhone: boolean;
  linkedinUrl: string | null;
  linkedinUrlNorm: string | null;
  hqRegion: string | null;
  phone: string | null;
  companyDomain: string | null;
  companyNameLower: string | null;
}

export async function upsertApolloSearchProspects(
  pool: Pool,
  ctx: ActorContext,
  prospects: ApolloSearchProspectInput[],
): Promise<UpsertApolloSearchProspectsResult> {
  if (prospects.length === 0) {
    return {
      companies: 0,
      people: 0,
      imported: 0,
      updated: 0,
      enrichment_required: 0,
      duplicates: 0,
      suppressed: 0,
      person_ids: [],
    };
  }

  return withOrgTx(pool, ctx.orgId, async (client) => {
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext('crm_apollo_prospects:' || public.archway_org_id()))`,
    );

    const auditObjSlugs: string[] = [];
    const auditRecIds: string[] = [];
    const auditActions: string[] = [];
    const auditChanges: string[] = [];

    const companyIdByDomain = new Map<string, string>();
    const companyIdByName = new Map<string, string>();
    let companiesInserted = 0;

    const domainCoMap = new Map<
      string,
      { name: string; domain: string; industry: string | null; customFields: Record<string, unknown> }
    >();
    const noDomainCoMap = new Map<
      string,
      { name: string; industry: string | null; customFields: Record<string, unknown> }
    >();

    for (const p of prospects) {
      const comp = p.company;
      if (!comp) continue;
      const normDom = normalizeDomain(comp.domain);
      const name = cleanOptionalText(comp.name, 200);
      const industry = cleanOptionalText(comp.industry, 120);
      const cf = buildCompanyCustomFields(comp);

      if (normDom) {
        const prev = domainCoMap.get(normDom);
        domainCoMap.set(
          normDom,
          prev
            ? {
                name: prev.name || name || normDom,
                domain: normDom,
                industry: prev.industry ?? industry,
                customFields: { ...prev.customFields, ...cf },
              }
            : { name: name ?? normDom, domain: normDom, industry, customFields: cf },
        );
      } else if (name) {
        const key = name.toLowerCase();
        const prev = noDomainCoMap.get(key);
        noDomainCoMap.set(
          key,
          prev
            ? {
                name: prev.name,
                industry: prev.industry ?? industry,
                customFields: { ...prev.customFields, ...cf },
              }
            : { name, industry, customFields: cf },
        );
      }
    }

    const domainCos = [...domainCoMap.values()];
    if (domainCos.length > 0) {
      const coRes = await client.query<{ id: string; name: string; domain_norm: string; inserted: boolean }>(
        `INSERT INTO public.crm_companies
          (org_id, name, domain_norm, industry, currency, owner_id, visibility_scope, lifecycle_stage, custom_fields)
         SELECT $1, u.name, u.domain_norm, u.industry, 'USD', $6, 'org', 'prospect', u.custom_fields
         FROM unnest($2::text[], $3::text[], $4::text[], $5::jsonb[])
           AS u(name, domain_norm, industry, custom_fields)
         ON CONFLICT (org_id, domain_norm) WHERE domain_norm IS NOT NULL AND archived_at IS NULL
         DO UPDATE SET
           name = COALESCE(NULLIF(public.crm_companies.name, ''), EXCLUDED.name),
           industry = COALESCE(public.crm_companies.industry, EXCLUDED.industry),
           custom_fields = public.crm_companies.custom_fields || EXCLUDED.custom_fields,
           updated_at = now()
         RETURNING id, name, domain_norm, (xmax = 0) AS inserted`,
        [
          ctx.orgId,
          domainCos.map((c) => c.name),
          domainCos.map((c) => c.domain),
          domainCos.map((c) => c.industry),
          domainCos.map((c) => JSON.stringify(c.customFields)),
          ctx.actorId,
        ],
      );
      for (const row of coRes.rows) {
        companyIdByDomain.set(row.domain_norm.toLowerCase(), row.id);
        companyIdByName.set(row.name.toLowerCase(), row.id);
        if (row.inserted) {
          companiesInserted += 1;
          auditObjSlugs.push('company');
          auditRecIds.push(row.id);
          auditActions.push('record.created');
          auditChanges.push(JSON.stringify({ domain_norm: row.domain_norm, migration_source: 'apollo' }));
        }
      }
    }

    const noDomainCos = [...noDomainCoMap.values()];
    if (noDomainCos.length > 0) {
      const lookupNames = noDomainCos.map((c) => c.name.toLowerCase());
      const existingNoDom = await client.query<{ id: string; name: string }>(
        `SELECT id, name
         FROM public.crm_companies
         WHERE archived_at IS NULL
           AND lower(name) = ANY($1::text[])
         ORDER BY created_at ASC`,
        [lookupNames],
      );
      for (const row of existingNoDom.rows) {
        const lower = row.name.toLowerCase();
        if (!companyIdByName.has(lower)) companyIdByName.set(lower, row.id);
      }

      const toUpdate: Array<{ id: string; industry: string | null; customFields: Record<string, unknown> }> = [];
      const toInsert: typeof noDomainCos = [];
      for (const c of noDomainCos) {
        const existingId = companyIdByName.get(c.name.toLowerCase());
        if (existingId) {
          if (c.industry || Object.keys(c.customFields).length > 0) {
            toUpdate.push({ id: existingId, industry: c.industry, customFields: c.customFields });
          }
        } else {
          toInsert.push(c);
        }
      }

      if (toUpdate.length > 0) {
        await client.query(
          `UPDATE public.crm_companies AS co
           SET industry = COALESCE(co.industry, u.industry),
               custom_fields = co.custom_fields || u.custom_fields,
               updated_at = now()
           FROM unnest($1::uuid[], $2::text[], $3::jsonb[]) AS u(id, industry, custom_fields)
           WHERE co.id = u.id`,
          [
            toUpdate.map((x) => x.id),
            toUpdate.map((x) => x.industry),
            toUpdate.map((x) => JSON.stringify(x.customFields)),
          ],
        );
      }

      if (toInsert.length > 0) {
        const insCo = await client.query<{ id: string; name: string }>(
          `INSERT INTO public.crm_companies
            (org_id, name, domain_norm, industry, currency, owner_id, visibility_scope, lifecycle_stage, custom_fields)
           SELECT $1, u.name, NULL, u.industry, 'USD', $5, 'org', 'prospect', u.custom_fields
           FROM unnest($2::text[], $3::text[], $4::jsonb[]) AS u(name, industry, custom_fields)
           RETURNING id, name`,
          [
            ctx.orgId,
            toInsert.map((c) => c.name),
            toInsert.map((c) => c.industry),
            toInsert.map((c) => JSON.stringify(c.customFields)),
            ctx.actorId,
          ],
        );
        for (const row of insCo.rows) {
          companyIdByName.set(row.name.toLowerCase(), row.id);
          companiesInserted += 1;
          auditObjSlugs.push('company');
          auditRecIds.push(row.id);
          auditActions.push('record.created');
          auditChanges.push(JSON.stringify({ name: row.name, migration_source: 'apollo' }));
        }
      }
    }

    const prepared: PreparedSearchProspect[] = [];
    const seenApolloIds = new Set<string>();
    const seenEmails = new Set<string>();
    let duplicates = 0;

    for (const raw of prospects) {
      const apolloId = cleanOptionalText(raw.apollo_id, 120);
      const emailNorm = normalizeEmail(raw.email);
      const firstName = cleanOptionalText(raw.first_name, 120);
      const lastName = cleanOptionalText(raw.last_name, 120);
      const lastNameObfuscated = cleanOptionalText(raw.last_name_obfuscated, 120);
      if (!apolloId && !emailNorm && !firstName && !lastName) continue;

      if ((apolloId && seenApolloIds.has(apolloId)) || (emailNorm && seenEmails.has(emailNorm))) {
        duplicates += 1;
        continue;
      }
      if (apolloId) seenApolloIds.add(apolloId);
      if (emailNorm) seenEmails.add(emailNorm);

      const linkedinUrl = cleanLinkedinUrl(raw.linkedin_url);
      prepared.push({
        apolloId,
        firstName,
        lastName,
        lastNameObfuscated,
        title: cleanOptionalText(raw.title, 160),
        emailNorm,
        emailStatus: cleanOptionalText(raw.email_status, 64),
        hasEmail: Boolean(raw.has_email || emailNorm),
        hasPhone: Boolean(raw.has_phone || raw.phone),
        linkedinUrl,
        linkedinUrlNorm: linkedinUrl ? linkedinUrl.toLowerCase() : null,
        hqRegion: cleanOptionalText(raw.hq_region, 160),
        phone: cleanOptionalText(raw.phone, 64),
        companyDomain: normalizeDomain(raw.company?.domain),
        companyNameLower: cleanOptionalText(raw.company?.name, 200)?.toLowerCase() ?? null,
      });
    }

    if (prepared.length === 0) {
      return {
        companies: companiesInserted,
        people: 0,
        imported: 0,
        updated: 0,
        enrichment_required: 0,
        duplicates,
        suppressed: 0,
        person_ids: [],
      };
    }

    const lookupApolloIds = [...new Set(prepared.map((p) => p.apolloId).filter((v): v is string => Boolean(v)))];
    const lookupEmails = [...new Set(prepared.map((p) => p.emailNorm).filter((v): v is string => Boolean(v)))];

    const existingByApolloId = new Map<string, ExistingPersonRow>();
    const existingByEmail = new Map<string, ExistingPersonRow>();
    const existingRows: ExistingPersonRow[] = [];

    if (lookupApolloIds.length > 0 || lookupEmails.length > 0) {
      const existingRes = await client.query<ExistingPersonRow>(
        `SELECT id, first_name, last_name, primary_email_norm, emails_json, phones_json,
                title, linkedin_url_norm, company_id, consent_state, custom_fields,
                custom_fields->'external_refs'->>'apollo_id' AS apollo_id
         FROM public.crm_people
         WHERE archived_at IS NULL
           AND (
             (cardinality($1::text[]) > 0 AND custom_fields->'external_refs'->>'apollo_id' = ANY($1::text[]))
             OR (cardinality($2::text[]) > 0 AND primary_email_norm = ANY($2::text[]))
           )
         ORDER BY created_at ASC, id ASC`,
        [lookupApolloIds, lookupEmails],
      );
      for (const row of existingRes.rows) {
        existingRows.push(row);
        if (row.apollo_id && !existingByApolloId.has(row.apollo_id)) {
          existingByApolloId.set(row.apollo_id, row);
        }
        if (row.primary_email_norm && !existingByEmail.has(row.primary_email_norm.toLowerCase())) {
          existingByEmail.set(row.primary_email_norm.toLowerCase(), row);
        }
      }
    }

    const allCandidateEmails = [
      ...lookupEmails,
      ...existingRows.flatMap((row) => extractPersonEmailIdentities(row).allEmails),
    ];
    const suppressedEmails = await findSuppressedEmailsTx(client, allCandidateEmails);
    const suppressedPersonIds = await findSuppressedPersonIdsTx(
      client,
      existingRows.map((row) => row.id),
    );
    const suppressedExistingIdsToWithdraw = new Set<string>();

    interface PersonUpdatePlan {
      id: string;
      firstName: string | null;
      lastName: string | null;
      emailNorm: string | null;
      emailsJson: string[];
      phonesJson: string[];
      title: string | null;
      linkedinUrlNorm: string | null;
      companyId: string | null;
      customFields: Record<string, unknown>;
      apolloId: string | null;
    }

    interface PersonInsertPlan {
      firstName: string | null;
      lastName: string | null;
      emailNorm: string | null;
      emailsJson: string[];
      phonesJson: string[];
      title: string | null;
      linkedinUrlNorm: string | null;
      companyId: string | null;
      customFields: Record<string, unknown>;
      apolloId: string | null;
    }

    const updatesById = new Map<string, PersonUpdatePlan>();
    const inserts: PersonInsertPlan[] = [];
    const personIds: string[] = [];
    const seenPersonIds = new Set<string>();
    const claimedEmails = new Set<string>();
    let suppressed = 0;
    let enrichmentRequired = 0;

    const recordPersonId = (id: string) => {
      if (!seenPersonIds.has(id)) {
        seenPersonIds.add(id);
        personIds.push(id);
      }
    };

    for (const p of prepared) {
      const companyId =
        (p.companyDomain ? companyIdByDomain.get(p.companyDomain) : undefined) ??
        (p.companyNameLower ? companyIdByName.get(p.companyNameLower) : undefined) ??
        null;

      const byApollo = p.apolloId ? existingByApolloId.get(p.apolloId) : undefined;
      const byEmail = p.emailNorm ? existingByEmail.get(p.emailNorm) : undefined;
      const incomingEmailSuppressed = Boolean(p.emailNorm && suppressedEmails.has(p.emailNorm));

      if (byApollo && byEmail && byApollo.id !== byEmail.id) {
        if (
          incomingEmailSuppressed ||
          byApollo.consent_state === 'withdrawn' ||
          byEmail.consent_state === 'withdrawn' ||
          suppressedPersonIds.has(byApollo.id) ||
          suppressedPersonIds.has(byEmail.id)
        ) {
          suppressed += 1;
        } else {
          duplicates += 1;
        }
        continue;
      }

      const existing = byApollo ?? byEmail;
      if (existing) {
        if (
          incomingEmailSuppressed ||
          existing.consent_state === 'withdrawn' ||
          suppressedPersonIds.has(existing.id)
        ) {
          suppressed += 1;
          if (existing.consent_state !== 'withdrawn') {
            suppressedExistingIdsToWithdraw.add(existing.id);
          }
          continue;
        }

        duplicates += 1;
        recordPersonId(existing.id);

        const existingCf = cloneRecord(existing.custom_fields);
        const existingRefs = cloneRecord(existingCf.external_refs);
        const existingEmails = parseJsonStringArray(existing.emails_json);
        const existingPhones = parseJsonStringArray(existing.phones_json);

        const canAssignEmail =
          p.emailNorm !== null &&
          existing.primary_email_norm === null &&
          !existingByEmail.has(p.emailNorm) &&
          !claimedEmails.has(p.emailNorm);
        const nextEmailNorm = canAssignEmail ? p.emailNorm : existing.primary_email_norm;
        if (canAssignEmail && p.emailNorm) claimedEmails.add(p.emailNorm);

        const nextEmailsJson = nextEmailNorm
          ? mergeStringArrays(existingEmails, [nextEmailNorm])
          : existingEmails;
        const nextPhonesJson = p.phone ? mergeStringArrays(existingPhones, [p.phone]) : existingPhones;
        const nextFirstName = existing.first_name ?? p.firstName;
        const nextLastName = existing.last_name ?? p.lastName;
        const nextTitle = existing.title ?? p.title;
        const nextLinkedinUrlNorm = existing.linkedin_url_norm ?? p.linkedinUrlNorm;
        const nextCompanyId = existing.company_id ?? companyId;

        const nextCf: Record<string, unknown> = { ...existingCf };
        const nextRefs: Record<string, unknown> = { ...existingRefs };
        if (p.apolloId && !nextRefs.apollo_id) nextRefs.apollo_id = p.apolloId;
        if (Object.keys(nextRefs).length > 0) nextCf.external_refs = nextRefs;

        nextCf.apollo_enrichment_required = !nextEmailNorm;
        nextCf.apollo_has_email = Boolean(existingCf.apollo_has_email || p.hasEmail || nextEmailNorm);
        nextCf.apollo_has_phone = Boolean(existingCf.apollo_has_phone || p.hasPhone || nextPhonesJson.length > 0);
        if (p.lastNameObfuscated && !nextCf.apollo_last_name_obfuscated) {
          nextCf.apollo_last_name_obfuscated = p.lastNameObfuscated;
        }
        if (p.emailStatus && !nextCf.apollo_email_status) nextCf.apollo_email_status = p.emailStatus;
        if (p.linkedinUrl && !nextCf.linkedin_url) nextCf.linkedin_url = p.linkedinUrl;
        if (p.hqRegion && !nextCf.hq_region) nextCf.hq_region = p.hqRegion;
        if (p.phone && !nextCf.phone) nextCf.phone = p.phone;

        if (!nextEmailNorm) enrichmentRequired += 1;

        const changed =
          nextFirstName !== existing.first_name ||
          nextLastName !== existing.last_name ||
          nextEmailNorm !== existing.primary_email_norm ||
          nextTitle !== existing.title ||
          nextLinkedinUrlNorm !== existing.linkedin_url_norm ||
          nextCompanyId !== existing.company_id ||
          !deepEqualJson(existingEmails, nextEmailsJson) ||
          !deepEqualJson(existingPhones, nextPhonesJson) ||
          !deepEqualJson(existingCf, nextCf);

        if (changed) {
          updatesById.set(existing.id, {
            id: existing.id,
            firstName: nextFirstName,
            lastName: nextLastName,
            emailNorm: nextEmailNorm,
            emailsJson: nextEmailsJson,
            phonesJson: nextPhonesJson,
            title: nextTitle,
            linkedinUrlNorm: nextLinkedinUrlNorm,
            companyId: nextCompanyId,
            customFields: nextCf,
            apolloId: p.apolloId ?? existing.apollo_id,
          });
        }
        continue;
      }

      if (incomingEmailSuppressed) {
        suppressed += 1;
        continue;
      }

      if (p.emailNorm) claimedEmails.add(p.emailNorm);

      const customFields: Record<string, unknown> = {
        apollo_enrichment_required: !p.emailNorm,
        apollo_has_email: p.hasEmail,
        apollo_has_phone: p.hasPhone,
      };
      if (p.apolloId) {
        customFields.external_refs = { apollo_id: p.apolloId };
      }
      if (p.lastNameObfuscated) customFields.apollo_last_name_obfuscated = p.lastNameObfuscated;
      if (p.emailStatus) customFields.apollo_email_status = p.emailStatus;
      if (p.linkedinUrl) customFields.linkedin_url = p.linkedinUrl;
      if (p.hqRegion) customFields.hq_region = p.hqRegion;
      if (p.phone) customFields.phone = p.phone;

      if (!p.emailNorm) enrichmentRequired += 1;

      inserts.push({
        firstName: p.firstName,
        lastName: p.lastName,
        emailNorm: p.emailNorm,
        emailsJson: p.emailNorm ? [p.emailNorm] : [],
        phonesJson: p.phone ? [p.phone] : [],
        title: p.title,
        linkedinUrlNorm: p.linkedinUrlNorm,
        companyId,
        customFields,
        apolloId: p.apolloId,
      });
    }

    const updates = [...updatesById.values()];
    let updatedCount = 0;
    if (updates.length > 0) {
      const updRes = await client.query<{ id: string }>(
        `UPDATE public.crm_people AS p
         SET first_name = u.first_name,
             last_name = u.last_name,
             primary_email_norm = u.primary_email_norm,
             emails_json = u.emails_json,
             phones_json = u.phones_json,
             title = u.title,
             linkedin_url_norm = u.linkedin_url_norm,
             company_id = u.company_id,
             custom_fields = u.custom_fields,
             updated_at = now()
         FROM unnest(
           $1::uuid[], $2::text[], $3::text[], $4::text[], $5::jsonb[], $6::jsonb[],
           $7::text[], $8::text[], $9::uuid[], $10::jsonb[]
         ) AS u(
           id, first_name, last_name, primary_email_norm, emails_json, phones_json,
           title, linkedin_url_norm, company_id, custom_fields
         )
         WHERE p.id = u.id AND p.consent_state <> 'withdrawn'
         RETURNING p.id`,
        [
          updates.map((u) => u.id),
          updates.map((u) => u.firstName),
          updates.map((u) => u.lastName),
          updates.map((u) => u.emailNorm),
          updates.map((u) => JSON.stringify(u.emailsJson)),
          updates.map((u) => JSON.stringify(u.phonesJson)),
          updates.map((u) => u.title),
          updates.map((u) => u.linkedinUrlNorm),
          updates.map((u) => u.companyId),
          updates.map((u) => JSON.stringify(u.customFields)),
        ],
      );
      updatedCount = updRes.rows.length;
      const updateMap = new Map(updates.map((u) => [u.id, u]));
      for (const row of updRes.rows) {
        const plan = updateMap.get(row.id);
        auditObjSlugs.push('person');
        auditRecIds.push(row.id);
        auditActions.push('record.updated');
        auditChanges.push(
          JSON.stringify({
            migration_source: 'apollo',
            apollo_id: plan?.apolloId ?? null,
            primary_email_norm: plan?.emailNorm ?? null,
            enrichment_required: !plan?.emailNorm,
          }),
        );
      }
    }

    let insertedPeople = 0;
    if (inserts.length > 0) {
      const insRes = await client.query<{
        id: string;
        apollo_id: string | null;
        primary_email_norm: string | null;
      }>(
        `WITH src AS (
           SELECT u.first_name, u.last_name, u.primary_email_norm, u.emails_json, u.phones_json,
                  u.title, u.linkedin_url_norm, u.company_id, u.custom_fields, u.ord
           FROM unnest(
             $2::text[], $3::text[], $4::text[], $5::jsonb[], $6::jsonb[],
             $7::text[], $8::text[], $9::uuid[], $10::jsonb[]
           ) WITH ORDINALITY AS u(
             first_name, last_name, primary_email_norm, emails_json, phones_json,
             title, linkedin_url_norm, company_id, custom_fields, ord
           )
         )
         INSERT INTO public.crm_people
           (org_id, first_name, last_name, primary_email_norm, emails_json, phones_json,
            title, linkedin_url_norm, company_id, owner_id, visibility_scope, custom_fields)
         SELECT $1, src.first_name, src.last_name, src.primary_email_norm, src.emails_json, src.phones_json,
                src.title, src.linkedin_url_norm, src.company_id, $11, 'org', src.custom_fields
         FROM src
         ORDER BY src.ord
         RETURNING id, custom_fields->'external_refs'->>'apollo_id' AS apollo_id, primary_email_norm`,
        [
          ctx.orgId,
          inserts.map((p) => p.firstName),
          inserts.map((p) => p.lastName),
          inserts.map((p) => p.emailNorm),
          inserts.map((p) => JSON.stringify(p.emailsJson)),
          inserts.map((p) => JSON.stringify(p.phonesJson)),
          inserts.map((p) => p.title),
          inserts.map((p) => p.linkedinUrlNorm),
          inserts.map((p) => p.companyId),
          inserts.map((p) => JSON.stringify(p.customFields)),
          ctx.actorId,
        ],
      );
      insertedPeople = insRes.rows.length;
      for (const row of insRes.rows) {
        recordPersonId(row.id);
        auditObjSlugs.push('person');
        auditRecIds.push(row.id);
        auditActions.push('record.created');
        auditChanges.push(
          JSON.stringify({
            migration_source: 'apollo',
            apollo_id: row.apollo_id,
            primary_email_norm: row.primary_email_norm,
            enrichment_required: !row.primary_email_norm,
          }),
        );
      }
    }

    if (suppressedExistingIdsToWithdraw.size > 0) {
      await client.query(
        `UPDATE public.crm_people
         SET consent_state = 'withdrawn', updated_at = now()
         WHERE id = ANY($1::uuid[]) AND consent_state <> 'withdrawn'`,
        [[...suppressedExistingIdsToWithdraw]],
      );
    }

    if (auditRecIds.length > 0) {
      await client.query(
        `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
         SELECT $1, u.obj_slug, u.rec_id, u.action, 'bulk', $6, $7, $8, u.changes
         FROM unnest($2::text[], $3::uuid[], $4::text[], $5::jsonb[]) AS u(obj_slug, rec_id, action, changes)`,
        [
          ctx.orgId,
          auditObjSlugs,
          auditRecIds,
          auditActions,
          auditChanges,
          toAuditActorKind(ctx.actorKind),
          ctx.actorId,
          ctx.ledgerReceiptId ?? null,
        ],
      );
    }

    return {
      companies: companiesInserted,
      people: insertedPeople,
      imported: insertedPeople,
      updated: updatedCount,
      enrichment_required: enrichmentRequired,
      duplicates,
      suppressed,
      person_ids: personIds,
    };
  });
}

export async function loadApolloEnrichTargets(
  pool: Pool,
  ctx: ActorContext,
  input: { personIds?: string[]; apolloIds?: string[] },
): Promise<StoredApolloEnrichTarget[]> {
  const personIds = [...new Set((input.personIds ?? []).map((s) => s.trim()).filter(Boolean))];
  const apolloIds = [...new Set((input.apolloIds ?? []).map((s) => s.trim()).filter(Boolean))];
  if (personIds.length === 0 && apolloIds.length === 0) return [];

  return withOrgRead(pool, ctx.orgId, async (client) => {
    const res = await client.query<{
      person_id: string;
      apollo_id: string | null;
      owner_id: string | null;
      team_id: string | null;
      first_name: string | null;
      last_name: string | null;
      primary_email_norm: string | null;
      emails_json: unknown;
      phones_json: unknown;
      title: string | null;
      linkedin_url_norm: string | null;
      consent_state: 'unknown' | 'granted' | 'withdrawn';
      custom_fields: Record<string, unknown> | null;
      company_id: string | null;
      company_name: string | null;
      company_domain: string | null;
    }>(
      `SELECT p.id AS person_id,
              p.custom_fields->'external_refs'->>'apollo_id' AS apollo_id,
              p.owner_id,
              p.team_id,
              p.first_name,
              p.last_name,
              p.primary_email_norm,
              p.emails_json,
              p.phones_json,
              p.title,
              p.linkedin_url_norm,
              p.consent_state,
              p.custom_fields,
              p.company_id,
              c.name AS company_name,
              c.domain_norm AS company_domain
       FROM public.crm_people p
       LEFT JOIN public.crm_companies c
         ON c.org_id = p.org_id AND c.id = p.company_id AND c.archived_at IS NULL
       WHERE p.archived_at IS NULL
         AND (
           (cardinality($1::uuid[]) > 0 AND p.id = ANY($1::uuid[]))
           OR (cardinality($2::text[]) > 0 AND p.custom_fields->'external_refs'->>'apollo_id' = ANY($2::text[]))
         )
       ORDER BY p.created_at ASC, p.id ASC`,
      [personIds, apolloIds],
    );

    const suppressedPersonIds = await findSuppressedPersonIdsTx(
      client,
      res.rows.map((row) => row.person_id),
    );

    return res.rows.map((row) => {
      const cf = cloneRecord(row.custom_fields);
      const phones = parseJsonStringArray(row.phones_json);
      const hasEmail = Boolean(row.primary_email_norm || cf.apollo_has_email === true);
      const hasPhone = Boolean(phones.length > 0 || cf.apollo_has_phone === true || cleanOptionalText(cf.phone, 64));
      return {
        person_id: row.person_id,
        apollo_id: row.apollo_id,
        owner_id: row.owner_id,
        team_id: row.team_id,
        first_name: row.first_name,
        last_name: row.last_name,
        primary_email_norm: row.primary_email_norm,
        phones_json: phones,
        title: row.title,
        linkedin_url_norm: row.linkedin_url_norm,
        consent_state: suppressedPersonIds.has(row.person_id) ? 'withdrawn' : row.consent_state,
        custom_fields: cf,
        company_id: row.company_id,
        company_name: row.company_name,
        company_domain: row.company_domain,
        enrichment_required: !row.primary_email_norm,
        has_email: hasEmail,
        has_phone: hasPhone,
      };
    });
  });
}

export async function mergeApolloEnrichmentResults(
  pool: Pool,
  ctx: ActorContext,
  matches: ApolloEnrichmentMergeInput[],
): Promise<MergeApolloEnrichmentResult> {
  if (matches.length === 0) {
    return {
      enriched: 0,
      updated: 0,
      unresolved: 0,
      duplicates: 0,
      suppressed: 0,
      duplicate_conflicts: [],
      people: [],
    };
  }

  return withOrgTx(pool, ctx.orgId, async (client) => {
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext('crm_apollo_prospects:' || public.archway_org_id()))`,
    );

    const lookupPersonIds = [
      ...new Set(matches.map((m) => cleanOptionalText(m.person_id, 64)).filter((v): v is string => Boolean(v))),
    ];
    const lookupApolloIds = [
      ...new Set(matches.map((m) => cleanOptionalText(m.apollo_id, 120)).filter((v): v is string => Boolean(v))),
    ];
    const lookupEmails = [
      ...new Set(matches.map((m) => normalizeEmail(m.email)).filter((v): v is string => Boolean(v))),
    ];

    const byId = new Map<string, ExistingPersonRow>();
    const byApolloId = new Map<string, ExistingPersonRow>();
    const byEmail = new Map<string, ExistingPersonRow>();
    const loadedRows: ExistingPersonRow[] = [];

    if (lookupPersonIds.length > 0 || lookupApolloIds.length > 0 || lookupEmails.length > 0) {
      const existingRes = await client.query<ExistingPersonRow>(
        `SELECT id, first_name, last_name, primary_email_norm, emails_json, phones_json,
                title, linkedin_url_norm, company_id, consent_state, custom_fields,
                custom_fields->'external_refs'->>'apollo_id' AS apollo_id
         FROM public.crm_people
         WHERE archived_at IS NULL
           AND (
             (cardinality($1::uuid[]) > 0 AND id = ANY($1::uuid[]))
             OR (cardinality($2::text[]) > 0 AND custom_fields->'external_refs'->>'apollo_id' = ANY($2::text[]))
             OR (cardinality($3::text[]) > 0 AND primary_email_norm = ANY($3::text[]))
           )
         ORDER BY created_at ASC, id ASC`,
        [lookupPersonIds, lookupApolloIds, lookupEmails],
      );
      for (const row of existingRes.rows) {
        loadedRows.push(row);
        byId.set(row.id, row);
        if (row.apollo_id && !byApolloId.has(row.apollo_id)) byApolloId.set(row.apollo_id, row);
        if (row.primary_email_norm && !byEmail.has(row.primary_email_norm.toLowerCase())) {
          byEmail.set(row.primary_email_norm.toLowerCase(), row);
        }
      }
    }

    const allCandidateEmails = [
      ...lookupEmails,
      ...loadedRows.flatMap((row) => extractPersonEmailIdentities(row).allEmails),
    ];
    const suppressedEmails = await findSuppressedEmailsTx(client, allCandidateEmails);
    const suppressedPersonIds = await findSuppressedPersonIdsTx(
      client,
      loadedRows.map((row) => row.id),
    );
    const suppressedTargetIdsToWithdraw = new Set<string>();

    interface MergeUpdatePlan {
      id: string;
      firstName: string | null;
      lastName: string | null;
      emailNorm: string | null;
      emailsJson: string[];
      phonesJson: string[];
      title: string | null;
      linkedinUrlNorm: string | null;
      customFields: Record<string, unknown>;
      apolloId: string | null;
    }

    const nowIso = new Date().toISOString();
    const updatesById = new Map<string, MergeUpdatePlan>();
    const processedTargetIds = new Set<string>();
    const claimedEmails = new Map<string, string>();
    const claimedApolloIds = new Map<string, string>();
    const duplicateConflicts: ApolloEnrichmentDuplicateConflict[] = [];
    const outcomes: ApolloEnrichmentPersonOutcome[] = [];
    let enriched = 0;
    let unresolved = 0;
    let duplicates = 0;
    let suppressed = 0;

    for (const match of matches) {
      const requestedPersonId = cleanOptionalText(match.person_id, 64);
      const requestedApolloId = cleanOptionalText(match.apollo_id, 120);
      const target =
        (requestedPersonId ? byId.get(requestedPersonId) : undefined) ??
        (requestedApolloId ? byApolloId.get(requestedApolloId) : undefined);

      if (!target) {
        unresolved += 1;
        outcomes.push({
          person_id: requestedPersonId,
          apollo_id: requestedApolloId,
          status: 'unresolved',
          email: null,
          phone: null,
        });
        continue;
      }

      const identityCheck = validateApolloPersonIdentity({
        expectedApolloId: target.apollo_id,
        returnedApolloId: requestedApolloId,
        requireReturnedIdWhenExpected: false,
      });
      if (!identityCheck.valid) {
        unresolved += 1;
        outcomes.push({
          person_id: target.id,
          apollo_id: target.apollo_id,
          status: 'unresolved',
          email: target.primary_email_norm,
          phone: null,
          reason: identityCheck.reason,
          conflicting_apollo_id: identityCheck.returned_apollo_id,
        });
        continue;
      }

      const resolvedApolloId = identityCheck.resolved_apollo_id;
      if (resolvedApolloId && !target.apollo_id) {
        const existingApolloOwnerId =
          byApolloId.get(resolvedApolloId)?.id ?? claimedApolloIds.get(resolvedApolloId);
        if (existingApolloOwnerId && existingApolloOwnerId !== target.id) {
          unresolved += 1;
          outcomes.push({
            person_id: target.id,
            apollo_id: null,
            status: 'unresolved',
            email: target.primary_email_norm,
            phone: null,
            existing_person_id: existingApolloOwnerId,
            reason: 'apollo_id_conflict_existing_person',
            conflicting_apollo_id: resolvedApolloId,
          });
          continue;
        }
      }

      if (processedTargetIds.has(target.id)) {
        duplicates += 1;
        outcomes.push({
          person_id: target.id,
          apollo_id: resolvedApolloId,
          status: 'duplicate',
          email: target.primary_email_norm,
          phone: null,
          existing_person_id: target.id,
        });
        continue;
      }
      processedTargetIds.add(target.id);

      if (target.consent_state === 'withdrawn' || suppressedPersonIds.has(target.id)) {
        if (target.consent_state !== 'withdrawn') {
          suppressedTargetIdsToWithdraw.add(target.id);
        }
        suppressed += 1;
        outcomes.push({
          person_id: target.id,
          apollo_id: resolvedApolloId,
          status: 'suppressed',
          email: target.primary_email_norm,
          phone: null,
        });
        continue;
      }

      const revealedEmail = normalizeEmail(match.email);
      const revealedPhones = mergeStringArrays(
        [],
        [...(Array.isArray(match.phones) ? match.phones : []), ...(match.phone ? [match.phone] : [])],
      );

      const nonVerifiedDisposition =
        typeof match.disposition === 'string' && match.disposition.trim() && match.disposition !== 'verified'
          ? match.disposition.trim()
          : null;

      if (!match.matched || nonVerifiedDisposition !== null || (!revealedEmail && revealedPhones.length === 0)) {
        unresolved += 1;
        outcomes.push({
          person_id: target.id,
          apollo_id: resolvedApolloId,
          status: 'unresolved',
          email: target.primary_email_norm,
          phone: null,
          ...(nonVerifiedDisposition ? { reason: nonVerifiedDisposition } : {}),
        });
        continue;
      }

      if (revealedEmail && suppressedEmails.has(revealedEmail)) {
        const existingOwner = byEmail.get(revealedEmail);
        suppressedTargetIdsToWithdraw.add(target.id);
        suppressed += 1;
        outcomes.push({
          person_id: target.id,
          apollo_id: resolvedApolloId,
          status: 'suppressed',
          email: null,
          phone: null,
          ...(existingOwner && existingOwner.id !== target.id ? { existing_person_id: existingOwner.id } : {}),
        });
        continue;
      }

      if (revealedEmail && revealedEmail !== target.primary_email_norm) {
        const existingOwner = byEmail.get(revealedEmail);
        if (existingOwner && existingOwner.id !== target.id) {
          if (existingOwner.consent_state === 'withdrawn' || suppressedPersonIds.has(existingOwner.id)) {
            suppressedTargetIdsToWithdraw.add(target.id);
            suppressed += 1;
            outcomes.push({
              person_id: target.id,
              apollo_id: resolvedApolloId,
              status: 'suppressed',
              email: null,
              phone: null,
              existing_person_id: existingOwner.id,
            });
            continue;
          }
          duplicates += 1;
          duplicateConflicts.push({
            person_id: target.id,
            apollo_id: resolvedApolloId,
            email: revealedEmail,
            existing_person_id: existingOwner.id,
          });
          outcomes.push({
            person_id: target.id,
            apollo_id: resolvedApolloId,
            status: 'duplicate',
            email: revealedEmail,
            phone: revealedPhones[0] ?? null,
            existing_person_id: existingOwner.id,
          });
          continue;
        }

        const claimedOwnerId = claimedEmails.get(revealedEmail);
        if (claimedOwnerId && claimedOwnerId !== target.id) {
          duplicates += 1;
          duplicateConflicts.push({
            person_id: target.id,
            apollo_id: resolvedApolloId,
            email: revealedEmail,
            existing_person_id: claimedOwnerId,
          });
          outcomes.push({
            person_id: target.id,
            apollo_id: resolvedApolloId,
            status: 'duplicate',
            email: revealedEmail,
            phone: revealedPhones[0] ?? null,
            existing_person_id: claimedOwnerId,
          });
          continue;
        }
        claimedEmails.set(revealedEmail, target.id);
      }

      const existingCf = cloneRecord(target.custom_fields);
      const existingRefs = cloneRecord(existingCf.external_refs);
      const existingEmails = parseJsonStringArray(target.emails_json);
      const existingPhones = parseJsonStringArray(target.phones_json);

      const nextEmailNorm = revealedEmail ?? target.primary_email_norm;
      const nextEmailsJson = nextEmailNorm
        ? mergeStringArrays(existingEmails, [nextEmailNorm])
        : existingEmails;
      const nextPhonesJson = mergeStringArrays(existingPhones, revealedPhones);
      const nextFirstName = target.first_name ?? cleanOptionalText(match.first_name, 120);
      const nextLastName = target.last_name ?? cleanOptionalText(match.last_name, 120);
      const nextTitle = target.title ?? cleanOptionalText(match.title, 160);
      const revealedLinkedin = cleanLinkedinUrl(match.linkedin_url);
      const nextLinkedinUrlNorm =
        target.linkedin_url_norm ?? (revealedLinkedin ? revealedLinkedin.toLowerCase() : null);

      const nextCf: Record<string, unknown> = { ...existingCf };
      const nextRefs: Record<string, unknown> = { ...existingRefs };
      const authoritativeApolloId = target.apollo_id ?? resolvedApolloId;
      if (authoritativeApolloId) nextRefs.apollo_id = authoritativeApolloId;
      if (Object.keys(nextRefs).length > 0) nextCf.external_refs = nextRefs;

      nextCf.apollo_enrichment_required = !nextEmailNorm;
      nextCf.apollo_enriched_at = nowIso;
      if (nextEmailNorm) nextCf.apollo_has_email = true;
      if (nextPhonesJson.length > 0) {
        nextCf.apollo_has_phone = true;
        if (!cleanOptionalText(nextCf.phone, 64)) nextCf.phone = nextPhonesJson[0];
      }
      const emailStatus = cleanOptionalText(match.email_status, 64);
      if (emailStatus) nextCf.apollo_email_status = emailStatus;
      if (revealedLinkedin && !nextCf.linkedin_url) nextCf.linkedin_url = revealedLinkedin;
      const hqRegion = cleanOptionalText(match.hq_region, 160);
      if (hqRegion && !nextCf.hq_region) nextCf.hq_region = hqRegion;

      if (authoritativeApolloId && !target.apollo_id) {
        claimedApolloIds.set(authoritativeApolloId, target.id);
      }

      updatesById.set(target.id, {
        id: target.id,
        firstName: nextFirstName,
        lastName: nextLastName,
        emailNorm: nextEmailNorm,
        emailsJson: nextEmailsJson,
        phonesJson: nextPhonesJson,
        title: nextTitle,
        linkedinUrlNorm: nextLinkedinUrlNorm,
        customFields: nextCf,
        apolloId: resolvedApolloId,
      });

      enriched += 1;
      outcomes.push({
        person_id: target.id,
        apollo_id: resolvedApolloId,
        status: 'enriched',
        email: nextEmailNorm,
        phone: nextPhonesJson[0] ?? null,
      });
    }

    const updates = [...updatesById.values()];
    let updatedCount = 0;
    if (updates.length > 0) {
      const updRes = await client.query<{ id: string }>(
        `UPDATE public.crm_people AS p
         SET first_name = u.first_name,
             last_name = u.last_name,
             primary_email_norm = u.primary_email_norm,
             emails_json = u.emails_json,
             phones_json = u.phones_json,
             title = u.title,
             linkedin_url_norm = u.linkedin_url_norm,
             custom_fields = u.custom_fields,
             updated_at = now()
         FROM unnest(
           $1::uuid[], $2::text[], $3::text[], $4::text[], $5::jsonb[], $6::jsonb[],
           $7::text[], $8::text[], $9::jsonb[]
         ) AS u(
           id, first_name, last_name, primary_email_norm, emails_json, phones_json,
           title, linkedin_url_norm, custom_fields
         )
         WHERE p.id = u.id AND p.consent_state <> 'withdrawn'
         RETURNING p.id`,
        [
          updates.map((u) => u.id),
          updates.map((u) => u.firstName),
          updates.map((u) => u.lastName),
          updates.map((u) => u.emailNorm),
          updates.map((u) => JSON.stringify(u.emailsJson)),
          updates.map((u) => JSON.stringify(u.phonesJson)),
          updates.map((u) => u.title),
          updates.map((u) => u.linkedinUrlNorm),
          updates.map((u) => JSON.stringify(u.customFields)),
        ],
      );
      updatedCount = updRes.rows.length;

      const updateMap = new Map(updates.map((u) => [u.id, u]));
      const auditRecIds: string[] = [];
      const auditChanges: string[] = [];
      for (const row of updRes.rows) {
        const plan = updateMap.get(row.id);
        auditRecIds.push(row.id);
        auditChanges.push(
          JSON.stringify({
            migration_source: 'apollo',
            apollo_enrichment: true,
            apollo_id: plan?.apolloId ?? null,
            primary_email_norm: plan?.emailNorm ?? null,
            phones_count: plan?.phonesJson.length ?? 0,
            enrichment_required: !plan?.emailNorm,
          }),
        );
      }

      if (auditRecIds.length > 0) {
        await client.query(
          `INSERT INTO public.crm_audit_events
            (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
           SELECT $1, 'person', u.rec_id, 'record.updated', $4, $5, $6, $7, u.changes
           FROM unnest($2::uuid[], $3::jsonb[]) AS u(rec_id, changes)`,
          [
            ctx.orgId,
            auditRecIds,
            auditChanges,
            toAuditSourceKind(ctx.sourceKind, 'api'),
            toAuditActorKind(ctx.actorKind),
            ctx.actorId,
            ctx.ledgerReceiptId ?? null,
          ],
        );
      }
    }

    if (suppressedTargetIdsToWithdraw.size > 0) {
      await client.query(
        `UPDATE public.crm_people
         SET consent_state = 'withdrawn', updated_at = now()
         WHERE id = ANY($1::uuid[]) AND consent_state <> 'withdrawn'`,
        [[...suppressedTargetIdsToWithdraw]],
      );
    }

    return {
      enriched,
      updated: updatedCount,
      unresolved,
      duplicates,
      suppressed,
      duplicate_conflicts: duplicateConflicts,
      people: outcomes,
    };
  });
}
