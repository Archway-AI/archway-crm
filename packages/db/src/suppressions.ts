import type { Pool, PoolClient } from 'pg';
import {
  ALL_RECOGNIZED_EMAIL_COLUMN_KEYS,
  extractAllEmails,
  isRecognizedEmailColumn,
  NON_ADDRESS_EMAIL_HEADER_PATTERN,
  NON_CONTACT_ROLE_EMAIL_HEADER_PATTERN,
  NUMBERED_EMAIL_COLUMN_PATTERN,
  normalizeEmail,
} from '@archwayai/crm-contracts';

export const LEGACY_CUSTOM_FIELD_EMAIL_KEYS: readonly string[] = [...ALL_RECOGNIZED_EMAIL_COLUMN_KEYS];

const LEGACY_EMAIL_KEY_INCLUDE_PG_RE = NUMBERED_EMAIL_COLUMN_PATTERN.replace(/\\d/g, '[0-9]');
const LEGACY_EMAIL_KEY_EXCLUDE_PG_RE = `(?:${NON_ADDRESS_EMAIL_HEADER_PATTERN}|${NON_CONTACT_ROLE_EMAIL_HEADER_PATTERN})`.replace(
  /\\d/g,
  '[0-9]',
);

function buildLegacyEmailKeyPredicateSql(keysParam: string): string {
  const normKeyExpr = `btrim(lower(regexp_replace(btrim(cf.k), '[^a-zA-Z0-9_]+', '_', 'g')), '_')`;
  return `(
      ${normKeyExpr} = ANY(${keysParam}::text[])
      OR (
        ${normKeyExpr} ~ '${LEGACY_EMAIL_KEY_INCLUDE_PG_RE}'
        AND ${normKeyExpr} !~ '${LEGACY_EMAIL_KEY_EXCLUDE_PG_RE}'
      )
    )`;
}

export function buildLegacyCustomFieldsEmailExtractSql(keysParam: string, tableAlias = 'p'): string {
  return `SELECT lower(btrim(
      CASE
        WHEN seg.tok ~ '<\\s*[^>\\s]+@[^>\\s]+\\s*>' THEN regexp_replace(seg.tok, '^.*<\\s*([^>\\s]+@[^>\\s]+)\\s*>.*$', '\\1')
        ELSE seg.tok
      END
    )) AS email_norm
    FROM jsonb_each(
      CASE WHEN jsonb_typeof(${tableAlias}.custom_fields) = 'object' THEN ${tableAlias}.custom_fields ELSE '{}'::jsonb END
    ) AS cf(k, v)
    CROSS JOIN LATERAL (
      SELECT CASE
               WHEN jsonb_typeof(el) = 'string' THEN el #>> '{}'
               WHEN jsonb_typeof(el) = 'object' THEN COALESCE(el->>'email', el->>'email_norm', el->>'email_address', el->>'value', '')
               ELSE ''
             END AS raw_val
      FROM jsonb_array_elements(
        CASE
          WHEN jsonb_typeof(cf.v) = 'array' THEN cf.v
          WHEN jsonb_typeof(cf.v) = 'object' THEN jsonb_build_array(cf.v)
          ELSE '[]'::jsonb
        END
      ) AS el
      UNION ALL
      SELECT cf.v #>> '{}' AS raw_val
      WHERE jsonb_typeof(cf.v) = 'string'
    ) AS vals
    CROSS JOIN LATERAL regexp_split_to_table(vals.raw_val, '[;,|\\r\\n]+') AS seg(tok)
    WHERE jsonb_typeof(${tableAlias}.custom_fields) = 'object'
      AND ${tableAlias}.custom_fields <> '{}'::jsonb
      AND ${buildLegacyEmailKeyPredicateSql(keysParam)}
      AND seg.tok ~ '@'`;
}

export function buildLegacyCustomFieldsEmailMatchSql(
  targetEmailExpr: string,
  keysParam: string,
  tableAlias = 'p',
): string {
  return `(
    jsonb_typeof(${tableAlias}.custom_fields) = 'object'
    AND ${tableAlias}.custom_fields <> '{}'::jsonb
    AND EXISTS (
      SELECT 1
      FROM jsonb_each(
        CASE WHEN jsonb_typeof(${tableAlias}.custom_fields) = 'object' THEN ${tableAlias}.custom_fields ELSE '{}'::jsonb END
      ) AS cf(k, v)
      CROSS JOIN LATERAL (
        SELECT CASE
                 WHEN jsonb_typeof(el) = 'string' THEN el #>> '{}'
                 WHEN jsonb_typeof(el) = 'object' THEN COALESCE(el->>'email', el->>'email_norm', el->>'email_address', el->>'value', '')
                 ELSE ''
               END AS raw_val
        FROM jsonb_array_elements(
          CASE
            WHEN jsonb_typeof(cf.v) = 'array' THEN cf.v
            WHEN jsonb_typeof(cf.v) = 'object' THEN jsonb_build_array(cf.v)
            ELSE '[]'::jsonb
          END
        ) AS el
        UNION ALL
        SELECT cf.v #>> '{}' AS raw_val
        WHERE jsonb_typeof(cf.v) = 'string'
      ) AS vals
      CROSS JOIN LATERAL regexp_split_to_table(vals.raw_val, '[;,|\\r\\n]+') AS seg(tok)
      WHERE ${buildLegacyEmailKeyPredicateSql(keysParam)}
        AND lower(btrim(
          CASE
            WHEN seg.tok ~ '<\\s*[^>\\s]+@[^>\\s]+\\s*>' THEN regexp_replace(seg.tok, '^.*<\\s*([^>\\s]+@[^>\\s]+)\\s*>.*$', '\\1')
            ELSE seg.tok
          END
        )) = ${targetEmailExpr}
    )
  )`;
}
import { withOrgRead, withOrgReadQuery, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';

export type SuppressionReason =
  | 'consent_withdrawn'
  | 'hard_bounce'
  | 'unsubscribe'
  | 'manual_suppression';

export interface EmailSuppressionRow {
  org_id: string;
  email_norm: string;
  status: 'suppressed' | 'reconsented';
  reason: SuppressionReason;
  source_person_id: string | null;
  provenance: string;
  suppressed_at: string;
  reconsented_at: string | null;
  reconsented_by: string | null;
  reconsent_reason: string | null;
  updated_at: string;
}

export interface EmailSuppressionCheckResult {
  suppressed: boolean;
  emailNorm: string;
  reason: string | null;
  provenance: string | null;
  personId: string | null;
  consentState: 'withdrawn' | 'granted' | 'unknown' | null;
}

export type EmailIdentityMatchSource = 'primary' | 'identity' | 'emails_json' | 'custom_fields';

export interface EmailIdentityResolutionEntry {
  emailNorm: string;
  status: 'resolved' | 'ambiguous' | 'unresolved';
  personId: string | null;
  companyId: string | null;
  personIds: string[];
  matchedBy: EmailIdentityMatchSource[];
}

export function buildCanonicalEmailIdentityMatchesSql(
  targetsCte: string,
  keysParam: string,
  orgIdParam: string,
): string {
  return `SELECT t.email_norm, p.id AS person_id, p.company_id, 'primary'::text AS match_source
       FROM ${targetsCte} t
       JOIN public.crm_people p
         ON p.org_id = ${orgIdParam}
        AND p.archived_at IS NULL
        AND p.primary_email_norm = t.email_norm
       UNION ALL
       SELECT t.email_norm, p.id AS person_id, p.company_id, 'identity'::text AS match_source
       FROM ${targetsCte} t
       JOIN public.crm_contact_email_identities i
         ON i.org_id = ${orgIdParam}
        AND i.email_norm = t.email_norm
       JOIN public.crm_people p
         ON p.org_id = i.org_id
        AND p.id = i.person_id
        AND p.archived_at IS NULL
       UNION ALL
       SELECT t.email_norm, p.id AS person_id, p.company_id, 'emails_json'::text AS match_source
       FROM public.crm_people p
       CROSS JOIN LATERAL jsonb_array_elements_text(
         CASE WHEN jsonb_typeof(p.emails_json) = 'array' THEN p.emails_json ELSE '[]'::jsonb END
       ) AS el(val)
       JOIN ${targetsCte} t
         ON lower(btrim(el.val)) = t.email_norm
       WHERE p.org_id = ${orgIdParam}
         AND p.archived_at IS NULL
         AND p.emails_json <> '[]'::jsonb
         AND jsonb_typeof(p.emails_json) = 'array'
       UNION ALL
       SELECT t.email_norm, p.id AS person_id, p.company_id, 'custom_fields'::text AS match_source
       FROM public.crm_people p
       CROSS JOIN LATERAL jsonb_array_elements_text(
         CASE WHEN jsonb_typeof(p.custom_fields->'secondary_emails') = 'array' THEN p.custom_fields->'secondary_emails' ELSE '[]'::jsonb END
       ) AS el(val)
       JOIN ${targetsCte} t
         ON lower(btrim(el.val)) = t.email_norm
       WHERE p.org_id = ${orgIdParam}
         AND p.archived_at IS NULL
         AND p.custom_fields <> '{}'::jsonb
         AND jsonb_typeof(p.custom_fields->'secondary_emails') = 'array'
       UNION ALL
       SELECT t.email_norm, p.id AS person_id, p.company_id, 'custom_fields'::text AS match_source
       FROM public.crm_people p
       CROSS JOIN LATERAL (
         ${buildLegacyCustomFieldsEmailExtractSql(keysParam, 'p')}
       ) AS leg
       JOIN ${targetsCte} t
         ON leg.email_norm = t.email_norm
       WHERE p.org_id = ${orgIdParam}
         AND p.archived_at IS NULL
         AND p.custom_fields <> '{}'::jsonb`;
}

/**
 * Canonical org-scoped batched contact email identity resolver shared by mailbox ingestion,
 * inbound reply classification, and unsubscribe enforcement.
 * Checks `primary_email_norm`, `crm_contact_email_identities`, `emails_json`, and
 * `custom_fields` (secondary_emails + legacy email keys) in ONE batched query.
 */
export async function resolvePeopleByEmailIdentitiesTx(
  client: PoolClient,
  orgId: string,
  emails: readonly string[],
): Promise<Map<string, EmailIdentityResolutionEntry>> {
  const normalized = [
    ...new Set(emails.map((e) => normalizeEmail(e)).filter((v): v is string => Boolean(v))),
  ];
  const result = new Map<string, EmailIdentityResolutionEntry>();
  if (normalized.length === 0) return result;

  for (const emailNorm of normalized) {
    result.set(emailNorm, {
      emailNorm,
      status: 'unresolved',
      personId: null,
      companyId: null,
      personIds: [],
      matchedBy: [],
    });
  }

  const res = await client.query<{
    email_norm: string;
    person_id: string;
    company_id: string | null;
    match_source: EmailIdentityMatchSource;
  }>(
    `WITH targets AS (
       SELECT unnest($1::text[]) AS email_norm
     ),
     matches AS (
       ${buildCanonicalEmailIdentityMatchesSql('targets', '$2', '$3')}
     )
     SELECT DISTINCT email_norm, person_id, company_id, match_source
     FROM matches
     ORDER BY email_norm ASC, person_id ASC, match_source ASC`,
    [normalized, LEGACY_CUSTOM_FIELD_EMAIL_KEYS, orgId],
  );

  const grouped = new Map<
    string,
    {
      personCompany: Map<string, string | null>;
      sources: Set<EmailIdentityMatchSource>;
    }
  >();

  for (const row of res.rows) {
    const emailNorm = row.email_norm.toLowerCase();
    let entry = grouped.get(emailNorm);
    if (!entry) {
      entry = { personCompany: new Map(), sources: new Set() };
      grouped.set(emailNorm, entry);
    }
    if (!entry.personCompany.has(row.person_id)) {
      entry.personCompany.set(row.person_id, row.company_id);
    }
    entry.sources.add(row.match_source);
  }

  for (const [emailNorm, g] of grouped) {
    const personIds = [...g.personCompany.keys()].sort();
    const matchedBy = [...g.sources];
    if (personIds.length === 1) {
      const onlyId = personIds[0]!;
      result.set(emailNorm, {
        emailNorm,
        status: 'resolved',
        personId: onlyId,
        companyId: g.personCompany.get(onlyId) ?? null,
        personIds,
        matchedBy,
      });
    } else if (personIds.length > 1) {
      result.set(emailNorm, {
        emailNorm,
        status: 'ambiguous',
        personId: null,
        companyId: null,
        personIds,
        matchedBy,
      });
    }
  }

  return result;
}

export async function resolvePeopleByEmailIdentities(
  pool: Pool,
  orgId: string,
  emails: readonly string[],
): Promise<Map<string, EmailIdentityResolutionEntry>> {
  if (emails.length === 0) return new Map();
  return withOrgRead(pool, orgId, (client) => resolvePeopleByEmailIdentitiesTx(client, orgId, emails));
}

function collectNormalizedEmailsFromUnknown(val: unknown, out: Set<string>): void {
  if (!val) return;
  for (const email of extractAllEmails(val)) {
    out.add(email);
  }
}

export function extractPersonEmailIdentities(input: {
  primary_email_norm?: unknown;
  email?: unknown;
  emails_json?: unknown;
  custom_fields?: unknown;
  extraEmails?: readonly unknown[];
}): { primaryEmail: string | null; secondaryEmails: string[]; allEmails: string[] } {
  const primaryCandidates = extractAllEmails(input.primary_email_norm ?? input.email);
  const primaryEmail = primaryCandidates[0] ?? null;
  const collected = new Set<string>();
  for (const email of primaryCandidates) collected.add(email);
  collectNormalizedEmailsFromUnknown(input.emails_json, collected);
  if (input.custom_fields && typeof input.custom_fields === 'object' && !Array.isArray(input.custom_fields)) {
    const cf = input.custom_fields as Record<string, unknown>;
    collectNormalizedEmailsFromUnknown(cf.secondary_emails, collected);
    // Scan legacy/additional email custom-field keys (e.g. HubSpot `additional_email_addresses`,
    // `work_email`, `personal_email`, `secondary_email`, `other_email`, `emails`) so legacy rows
    // whose extra addresses were stored in custom_fields achieve full suppression parity.
    for (const [key, value] of Object.entries(cf)) {
      if (key === 'secondary_emails') continue;
      if (isRecognizedEmailColumn(key)) {
        collectNormalizedEmailsFromUnknown(value, collected);
      }
    }
  }
  if (input.extraEmails) {
    for (const extra of input.extraEmails) {
      collectNormalizedEmailsFromUnknown(extra, collected);
    }
  }
  const secondaryEmails = [...collected].filter((e) => e !== primaryEmail);
  const allEmails = primaryEmail ? [primaryEmail, ...secondaryEmails] : secondaryEmails;
  return { primaryEmail, secondaryEmails, allEmails };
}

export const extractContactEmailIdentities = extractPersonEmailIdentities;

export interface ContactEmailIdentitySyncEntry {
  personId: string;
  primaryEmail?: string | null;
  secondaryEmails?: readonly string[];
  previousPrimaryEmail?: string | null;
  source?: string;
}

/**
 * Bulk-syncs normalized primary, secondary, and historical email identities into
 * `public.crm_contact_email_identities` and keeps `crm_people.emails_json` populated.
 * Never deletes prior identities on primary email rename so historical addresses remain linked.
 */
export async function syncContactEmailIdentitiesTx(
  client: PoolClient,
  orgId: string,
  entries: readonly ContactEmailIdentitySyncEntry[],
): Promise<void> {
  if (entries.length === 0) return;

  const dedupedRows = new Map<
    string,
    { personId: string; emailNorm: string; isPrimary: boolean; source: string }
  >();
  const primaryChangePersonIds: string[] = [];
  const primaryChangeEmails: string[] = [];

  for (const entry of entries) {
    const source = (entry.source?.trim() || 'crm').slice(0, 80);
    const primary = normalizeEmail(entry.primaryEmail);
    const prevPrimary = normalizeEmail(entry.previousPrimaryEmail);

    if (prevPrimary && primary && prevPrimary !== primary) {
      primaryChangePersonIds.push(entry.personId);
      primaryChangeEmails.push(primary);
      const prevKey = `${entry.personId}::${prevPrimary}`;
      if (!dedupedRows.has(prevKey)) {
        dedupedRows.set(prevKey, {
          personId: entry.personId,
          emailNorm: prevPrimary,
          isPrimary: false,
          source,
        });
      }
    }

    if (primary) {
      dedupedRows.set(`${entry.personId}::${primary}`, {
        personId: entry.personId,
        emailNorm: primary,
        isPrimary: true,
        source,
      });
    }

    for (const rawSec of entry.secondaryEmails ?? []) {
      const sec = normalizeEmail(rawSec);
      if (!sec) continue;
      const key = `${entry.personId}::${sec}`;
      if (!dedupedRows.has(key)) {
        dedupedRows.set(key, {
          personId: entry.personId,
          emailNorm: sec,
          isPrimary: sec === primary,
          source,
        });
      }
    }
  }

  if (primaryChangePersonIds.length > 0) {
    await client.query(
      `UPDATE public.crm_contact_email_identities AS i
       SET is_primary = false, updated_at = now()
       FROM unnest($1::uuid[], $2::text[]) AS u(person_id, new_primary)
       WHERE i.person_id = u.person_id
         AND i.is_primary = true
         AND i.email_norm <> u.new_primary`,
      [primaryChangePersonIds, primaryChangeEmails],
    );
  }

  const rows = [...dedupedRows.values()];
  if (rows.length === 0) return;

  await client.query(
    `INSERT INTO public.crm_contact_email_identities
       (org_id, person_id, email_norm, is_primary, source, updated_at)
     SELECT $1, u.person_id, u.email_norm, u.is_primary, u.source, now()
     FROM unnest($2::uuid[], $3::text[], $4::boolean[], $5::text[])
       AS u(person_id, email_norm, is_primary, source)
     ON CONFLICT (org_id, person_id, email_norm) DO UPDATE SET
       is_primary = EXCLUDED.is_primary,
       source = EXCLUDED.source,
       updated_at = now()`,
    [
      orgId,
      rows.map((r) => r.personId),
      rows.map((r) => r.emailNorm),
      rows.map((r) => r.isPrimary),
      rows.map((r) => r.source),
    ],
  );
}

export interface EmailSuppressionInput {
  email: string;
  reason: SuppressionReason;
  sourcePersonId?: string | null;
  provenance: string;
}

/**
 * Bulk-records durable email suppressions in `public.crm_email_suppressions`.
 * Survives contact archival, primary email renames, secondary emails, and re-imports.
 */
export async function recordEmailSuppressionsTx(
  client: PoolClient,
  orgId: string,
  entries: readonly EmailSuppressionInput[],
): Promise<number> {
  if (entries.length === 0) return 0;

  const deduped = new Map<
    string,
    { emailNorm: string; reason: SuppressionReason; sourcePersonId: string | null; provenance: string }
  >();
  for (const entry of entries) {
    const emailNorm = normalizeEmail(entry.email);
    if (!emailNorm || emailNorm.length < 3 || emailNorm.length > 320) continue;
    deduped.set(emailNorm, {
      emailNorm,
      reason: entry.reason,
      sourcePersonId: entry.sourcePersonId ?? null,
      provenance: (entry.provenance.trim() || 'crm').slice(0, 160),
    });
  }

  const rows = [...deduped.values()];
  if (rows.length === 0) return 0;

  await client.query(
    `INSERT INTO public.crm_email_suppressions
       (org_id, email_norm, status, reason, source_person_id, provenance, suppressed_at, reconsented_at, reconsented_by, reconsent_reason, updated_at)
     SELECT $1, u.email_norm, 'suppressed', u.reason, u.source_person_id, u.provenance, now(), NULL, NULL, NULL, now()
     FROM unnest($2::text[], $3::text[], $4::uuid[], $5::text[])
       AS u(email_norm, reason, source_person_id, provenance)
     ON CONFLICT (org_id, email_norm) DO UPDATE SET
       status = 'suppressed',
       reason = EXCLUDED.reason,
       source_person_id = COALESCE(EXCLUDED.source_person_id, public.crm_email_suppressions.source_person_id),
       provenance = EXCLUDED.provenance,
       suppressed_at = now(),
       reconsented_at = NULL,
       reconsented_by = NULL,
       reconsent_reason = NULL,
       updated_at = now()`,
    [
      orgId,
      rows.map((r) => r.emailNorm),
      rows.map((r) => r.reason),
      rows.map((r) => r.sourcePersonId),
      rows.map((r) => r.provenance),
    ],
  );
  return rows.length;
}

/**
 * Loads ALL associated email identities for the given person IDs (primary email, `emails_json`,
 * `custom_fields.secondary_emails`, historical `crm_contact_email_identities`, plus optional extra
 * emails such as a pre-rename primary email) and records every one of them in `crm_email_suppressions`.
 */
export async function suppressAllPersonEmailsTx(
  client: PoolClient,
  orgId: string,
  personIds: readonly string[],
  opts: {
    reason: SuppressionReason;
    provenance: string;
    extraEmailsByPersonId?: ReadonlyMap<string, readonly string[]>;
    extraEmails?: readonly string[];
  },
): Promise<number> {
  const uniqueIds = [...new Set(personIds.filter(Boolean))];
  const toSuppress: EmailSuppressionInput[] = [];

  if (uniqueIds.length > 0) {
    const res = await client.query<{
      id: string;
      primary_email_norm: string | null;
      emails_json: unknown;
      custom_fields: unknown;
      identity_emails: string[] | null;
    }>(
      `SELECT p.id,
              p.primary_email_norm,
              p.emails_json,
              p.custom_fields,
              ARRAY(
                SELECT i.email_norm
                FROM public.crm_contact_email_identities i
                WHERE i.person_id = p.id
              ) AS identity_emails
       FROM public.crm_people p
       WHERE p.id = ANY($1::uuid[])`,
      [uniqueIds],
    );

    for (const row of res.rows) {
      const extracted = extractPersonEmailIdentities({
        primary_email_norm: row.primary_email_norm,
        emails_json: row.emails_json,
        custom_fields: row.custom_fields,
        extraEmails: [
          ...(row.identity_emails ?? []),
          ...(opts.extraEmailsByPersonId?.get(row.id) ?? []),
        ],
      });
      for (const email of extracted.allEmails) {
        toSuppress.push({
          email,
          reason: opts.reason,
          sourcePersonId: row.id,
          provenance: opts.provenance,
        });
      }
    }
  }

  for (const extra of opts.extraEmails ?? []) {
    const norm = normalizeEmail(extra);
    if (norm) {
      toSuppress.push({
        email: norm,
        reason: opts.reason,
        sourcePersonId: uniqueIds.length === 1 ? uniqueIds[0]! : null,
        provenance: opts.provenance,
      });
    }
  }

  return recordEmailSuppressionsTx(client, orgId, toSuppress);
}

/**
 * Bulk-checks which normalized emails are currently actively suppressed in `crm_email_suppressions`
 * or belong to any withdrawn contact (active or archived, primary or secondary identity),
 * excluding withdrawn contact rows superseded by an explicit audited re-consent.
 */
export async function findSuppressedEmailsTx(
  client: PoolClient,
  emails: readonly string[],
): Promise<Set<string>> {
  const normalized = [...new Set(emails.map((e) => normalizeEmail(e)).filter((v): v is string => Boolean(v)))];
  if (normalized.length === 0) return new Set();

  const res = await client.query<{ email_norm: string }>(
    `SELECT s.email_norm
     FROM public.crm_email_suppressions s
     WHERE s.email_norm = ANY($1::text[]) AND s.status = 'suppressed'
     UNION
     SELECT i.email_norm
     FROM public.crm_contact_email_identities i
     JOIN public.crm_people p ON p.org_id = i.org_id AND p.id = i.person_id
     LEFT JOIN public.crm_email_suppressions s
       ON s.org_id = i.org_id AND s.email_norm = i.email_norm
     WHERE i.email_norm = ANY($1::text[])
       AND p.consent_state = 'withdrawn'
       AND NOT (s.status = 'reconsented' AND s.reconsented_at IS NOT NULL AND s.reconsented_at >= p.updated_at)
     UNION
     SELECT p.primary_email_norm AS email_norm
     FROM public.crm_people p
     LEFT JOIN public.crm_email_suppressions s
       ON s.org_id = p.org_id AND s.email_norm = p.primary_email_norm
     WHERE p.primary_email_norm = ANY($1::text[])
       AND p.consent_state = 'withdrawn'
       AND NOT (s.status = 'reconsented' AND s.reconsented_at IS NOT NULL AND s.reconsented_at >= p.updated_at)
     UNION
     SELECT u.email_norm
     FROM unnest($1::text[]) AS u(email_norm)
     JOIN public.crm_people p
       ON p.consent_state = 'withdrawn'
       AND (
         (jsonb_typeof(p.emails_json) = 'array' AND p.emails_json ? u.email_norm)
         OR (jsonb_typeof(p.custom_fields->'secondary_emails') = 'array' AND (p.custom_fields->'secondary_emails') ? u.email_norm)
         OR ${buildLegacyCustomFieldsEmailMatchSql('u.email_norm', '$2')}
       )
     LEFT JOIN public.crm_email_suppressions s
       ON s.org_id = p.org_id AND s.email_norm = u.email_norm
     WHERE NOT (s.status = 'reconsented' AND s.reconsented_at IS NOT NULL AND s.reconsented_at >= p.updated_at)`,
    [normalized, LEGACY_CUSTOM_FIELD_EMAIL_KEYS],
  );
  return new Set(res.rows.map((r) => r.email_norm.toLowerCase()));
}

/**
 * Bulk-checks which person IDs are currently suppressed — either because the contact row itself
 * has `consent_state = 'withdrawn'` or because any associated primary, secondary, or historical
 * email identity is durably suppressed (respecting explicit audited re-consent).
 */
export async function findSuppressedPersonIdsTx(
  client: PoolClient,
  personIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(personIds.filter((id) => typeof id === 'string' && id.trim().length > 0))];
  if (uniqueIds.length === 0) return new Set();

  const res = await client.query<{
    id: string;
    primary_email_norm: string | null;
    emails_json: unknown;
    custom_fields: unknown;
    consent_state: string;
    identity_emails: string[] | null;
  }>(
    `SELECT p.id,
            p.primary_email_norm,
            p.emails_json,
            p.custom_fields,
            p.consent_state,
            ARRAY(
              SELECT i.email_norm
              FROM public.crm_contact_email_identities i
              WHERE i.person_id = p.id
            ) AS identity_emails
     FROM public.crm_people p
     WHERE p.id = ANY($1::uuid[])`,
    [uniqueIds],
  );

  const suppressedIds = new Set<string>();
  const emailsByPerson = new Map<string, string[]>();
  const allEmails: string[] = [];

  for (const row of res.rows) {
    if (row.consent_state === 'withdrawn') {
      suppressedIds.add(row.id);
      continue;
    }
    const extracted = extractPersonEmailIdentities({
      primary_email_norm: row.primary_email_norm,
      emails_json: row.emails_json,
      custom_fields: row.custom_fields,
      extraEmails: row.identity_emails ?? [],
    });
    if (extracted.allEmails.length > 0) {
      emailsByPerson.set(row.id, extracted.allEmails);
      allEmails.push(...extracted.allEmails);
    }
  }

  if (allEmails.length > 0) {
    const suppressedEmails = await findSuppressedEmailsTx(client, allEmails);
    if (suppressedEmails.size > 0) {
      for (const [personId, emails] of emailsByPerson) {
        if (emails.some((e) => suppressedEmails.has(e))) {
          suppressedIds.add(personId);
        }
      }
    }
  }

  return suppressedIds;
}

export async function findSuppressedPersonIds(
  pool: Pool,
  orgId: string,
  personIds: readonly string[],
): Promise<Set<string>> {
  if (personIds.length === 0) return new Set();
  return withOrgRead(pool, orgId, (client) => findSuppressedPersonIdsTx(client, personIds));
}

/**
 * Authoritative outbound email suppression check.
 * Checks `crm_email_suppressions` first, then `crm_contact_email_identities`,
 * `crm_people.primary_email_norm`, `crm_people.emails_json`, and `crm_people.custom_fields->'secondary_emails'`
 * across both active and archived contacts.
 */
export async function checkEmailSuppressionTx(
  client: PoolClient,
  email: string,
): Promise<EmailSuppressionCheckResult> {
  const emailNorm = normalizeEmail(email);
  if (!emailNorm) {
    throw new CrmDomainError(422, 'INVALID_EMAIL', `Invalid recipient email '${email}'`);
  }

  const res = await client.query<{
    payload: {
      suppression: {
        status: string;
        reason: string;
        provenance: string;
        source_person_id: string | null;
        reconsented_at: string | null;
      } | null;
      withdrawn_person: { id: string; consent_state: string; updated_at: string } | null;
      active_person: { id: string; consent_state: string } | null;
    };
  }>(
    `SELECT jsonb_build_object(
       'suppression', (
         SELECT row_to_json(s) FROM (
           SELECT status, reason, provenance, source_person_id, reconsented_at
           FROM public.crm_email_suppressions
           WHERE email_norm = $1
           LIMIT 1
         ) s
       ),
       'withdrawn_person', (
         SELECT row_to_json(wp) FROM (
           SELECT p.id, p.consent_state, p.updated_at
           FROM public.crm_people p
           WHERE p.consent_state = 'withdrawn'
             AND (
               p.primary_email_norm = $1
               OR (jsonb_typeof(p.emails_json) = 'array' AND p.emails_json ? $1)
               OR (jsonb_typeof(p.custom_fields->'secondary_emails') = 'array' AND (p.custom_fields->'secondary_emails') ? $1)
               OR ${buildLegacyCustomFieldsEmailMatchSql('$1', '$2')}
               OR EXISTS (
                 SELECT 1 FROM public.crm_contact_email_identities i
                 WHERE i.person_id = p.id AND i.email_norm = $1
               )
             )
           ORDER BY p.archived_at NULLS FIRST, p.updated_at DESC
           LIMIT 1
         ) wp
       ),
       'active_person', (
         SELECT row_to_json(ap) FROM (
           SELECT p.id, p.consent_state
           FROM public.crm_people p
           WHERE p.archived_at IS NULL
             AND (
               p.primary_email_norm = $1
               OR (jsonb_typeof(p.emails_json) = 'array' AND p.emails_json ? $1)
               OR (jsonb_typeof(p.custom_fields->'secondary_emails') = 'array' AND (p.custom_fields->'secondary_emails') ? $1)
               OR ${buildLegacyCustomFieldsEmailMatchSql('$1', '$2')}
               OR EXISTS (
                 SELECT 1 FROM public.crm_contact_email_identities i
                 WHERE i.person_id = p.id AND i.email_norm = $1
               )
             )
           ORDER BY (p.primary_email_norm = $1) DESC, p.updated_at DESC
           LIMIT 1
         ) ap
       )
     ) AS payload`,
    [emailNorm, LEGACY_CUSTOM_FIELD_EMAIL_KEYS],
  );

  const p = res.rows[0]?.payload;
  if (!p) {
    return {
      suppressed: false,
      emailNorm,
      reason: null,
      provenance: null,
      personId: null,
      consentState: null,
    };
  }
  if (p.suppression?.status === 'suppressed') {
    return {
      suppressed: true,
      emailNorm,
      reason: p.suppression.reason,
      provenance: p.suppression.provenance,
      personId: p.active_person?.id ?? p.suppression.source_person_id ?? p.withdrawn_person?.id ?? null,
      consentState: 'withdrawn',
    };
  }
  const reconsentedAtMs =
    p.suppression?.status === 'reconsented' && p.suppression.reconsented_at
      ? Date.parse(p.suppression.reconsented_at)
      : NaN;
  const withdrawnSupersededByReconsent =
    Number.isFinite(reconsentedAtMs) &&
    p.withdrawn_person !== null &&
    Date.parse(p.withdrawn_person.updated_at) <= reconsentedAtMs;
  if (p.withdrawn_person && !withdrawnSupersededByReconsent) {
    return {
      suppressed: true,
      emailNorm,
      reason: 'consent_withdrawn',
      provenance: 'crm_people',
      personId: p.withdrawn_person.id,
      consentState: 'withdrawn',
    };
  }
  const activeConsent =
    p.active_person?.consent_state === 'granted' ||
    p.active_person?.consent_state === 'withdrawn' ||
    p.active_person?.consent_state === 'unknown'
      ? p.active_person.consent_state
      : null;
  if (activeConsent === 'withdrawn' && !Number.isFinite(reconsentedAtMs)) {
    return {
      suppressed: true,
      emailNorm,
      reason: 'consent_withdrawn',
      provenance: 'crm_people',
      personId: p.active_person?.id ?? null,
      consentState: 'withdrawn',
    };
  }
  return {
    suppressed: false,
    emailNorm,
    reason: null,
    provenance: null,
    personId: p.active_person?.id ?? null,
    consentState: activeConsent === 'withdrawn' && Number.isFinite(reconsentedAtMs) ? 'granted' : activeConsent,
  };
}

export async function checkEmailSuppression(
  pool: Pool,
  orgId: string,
  email: string,
): Promise<EmailSuppressionCheckResult> {
  return withOrgRead(pool, orgId, (client) => checkEmailSuppressionTx(client, email));
}

/**
 * Explicit, auditable re-consent workflow. Never invoked by CSV or incumbent imports.
 * Requires a non-empty actor ID and reason, records audit history, and transitions
 * `crm_email_suppressions.status` from `'suppressed'` to `'reconsented'`.
 */
export async function reconsentEmailSuppression(
  pool: Pool,
  ctx: ActorContext,
  input: {
    email: string;
    reason: string;
    updatePersonConsent?: boolean;
  },
): Promise<{ suppression: EmailSuppressionRow | null; updatedPersonIds: string[] }> {
  const emailNorm = normalizeEmail(input.email);
  if (!emailNorm) {
    throw new CrmDomainError(422, 'INVALID_EMAIL', `Invalid email '${input.email}'`);
  }
  const reason = input.reason.trim();
  if (!reason) {
    throw new CrmDomainError(422, 'RECONSENT_REASON_REQUIRED', 'Explicit non-empty reason is required to re-consent a suppressed email');
  }
  const actorId = ctx.actorId.trim();
  if (!actorId) {
    throw new CrmDomainError(422, 'ACTOR_REQUIRED', 'Authenticated actor is required to re-consent a suppressed email');
  }

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const res = await client.query<EmailSuppressionRow>(
      `UPDATE public.crm_email_suppressions
       SET status = 'reconsented',
           reconsented_at = now(),
           reconsented_by = $2,
           reconsent_reason = $3,
           updated_at = now()
       WHERE email_norm = $1 AND status = 'suppressed'
       RETURNING *`,
      [emailNorm, actorId.slice(0, 160), reason.slice(0, 500)],
    );
    const suppression = res.rows[0] ?? null;

    let updatedPersonIds: string[] = [];
    if (input.updatePersonConsent) {
      const pRes = await client.query<{ id: string }>(
        `UPDATE public.crm_people p
         SET consent_state = 'granted', updated_at = now()
         WHERE p.archived_at IS NULL
           AND p.consent_state = 'withdrawn'
           AND (
             p.primary_email_norm = $1
             OR (jsonb_typeof(p.emails_json) = 'array' AND p.emails_json ? $1)
             OR (jsonb_typeof(p.custom_fields->'secondary_emails') = 'array' AND (p.custom_fields->'secondary_emails') ? $1)
             OR ${buildLegacyCustomFieldsEmailMatchSql('$1', '$2', 'p')}
             OR EXISTS (
               SELECT 1 FROM public.crm_contact_email_identities i
               WHERE i.person_id = p.id AND i.email_norm = $1
             )
           )
         RETURNING p.id`,
        [emailNorm, LEGACY_CUSTOM_FIELD_EMAIL_KEYS],
      );
      updatedPersonIds = pRes.rows.map((r) => r.id);
    }

    if (suppression || updatedPersonIds.length > 0) {
      const targetRecordId =
        updatedPersonIds[0] ?? suppression?.source_person_id ?? '00000000-0000-0000-0000-000000000000';
      await client.query(
        `INSERT INTO public.crm_audit_events
           (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         VALUES ($1, 'person', $2::uuid, 'email_suppression.reconsented', $3, $4, $5, $6::jsonb)`,
        [
          ctx.orgId,
          targetRecordId,
          ctx.sourceKind,
          ctx.actorKind,
          actorId,
          JSON.stringify({
            email_norm: emailNorm,
            reconsented_by: actorId,
            reason,
            updated_person_ids: updatedPersonIds,
          }),
        ],
      );
    }

    return { suppression, updatedPersonIds };
  });
}

export async function listEmailSuppressions(
  pool: Pool,
  orgId: string,
  opts: { status?: 'suppressed' | 'reconsented'; limit?: number } = {},
): Promise<EmailSuppressionRow[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000));
  const res = await withOrgReadQuery<EmailSuppressionRow>(
    pool,
    orgId,
    `SELECT *
     FROM public.crm_email_suppressions
     WHERE ($1::text IS NULL OR status = $1)
     ORDER BY updated_at DESC, email_norm ASC
     LIMIT $2`,
    [opts.status ?? null, limit],
  );
  return res.rows;
}
