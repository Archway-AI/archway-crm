import { withdrawConsent } from './withdraw-consent.js';
import type { Pool, PoolClient } from 'pg';
import { formatCanonicalMoney, normalizeEmail } from '@archwayai/crm-contracts';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import {
  buildCanonicalEmailIdentityMatchesSql,
  LEGACY_CUSTOM_FIELD_EMAIL_KEYS,
  recordEmailSuppressionsTx,
} from './suppressions.js';
import { CrmDomainError, type ActorContext } from './repository.js';
import { checkEmailSuppressionTx, findSuppressedPersonIdsTx } from './suppressions.js';

export type HybridSearchObjectSlug = 'deal' | 'company' | 'person' | 'activity' | 'quote' | 'memory';

export interface HybridSearchHit {
  object_slug: HybridSearchObjectSlug;
  record_id: string;
  href: string;
  title: string;
  subtitle: string;
  snippet: string;
  rrf_score: number;
  fts_rank: number | null;
  trigram_score: number;
  semantic_score: number;
  match_signals: Array<'fts' | 'trigram' | 'semantic'>;
  owner_id?: string | null;
  metadata: Record<string, unknown>;
}

export interface HybridSearchResult {
  query: string;
  expandedTerms: string[];
  totalCandidates: number;
  hits: HybridSearchHit[];
}

export interface CreateAgentProposalInput {
  kind:
    | 'reply_response'
    | 'quote_revision'
    | 'stage_move'
    | 'buying_committee_add'
    | 'opt_out_compliance'
    | 'portal_link_send'
    | 'cadence_send'
    | 'create_task'
    | 'log_note';
  intent: string;
  confidenceBps: number;
  risk: 'low' | 'standard' | 'high';
  status?: 'pending' | 'approved' | 'executing' | 'declined' | 'executed' | 'failed' | 'delivery_uncertain' | 'expired';
  objectSlug: string;
  recordId: string;
  dealId?: string | null;
  personId?: string | null;
  headline: string;
  rationale: string;
  draftReplySubject?: string | null;
  draftReplyText?: string | null;
  payload?: Record<string, unknown>;
  ledgerActionId?: string | null;
  ledgerReceiptId?: string | null;
}

export const DEFAULT_STALE_PROPOSAL_EXECUTING_MS = 5 * 60 * 1000;

export interface InternalProposalAtomicExecutionResult<T> {
  proposal: Record<string, unknown>;
  result: T;
}

export interface StaleExecutingProposalItem {
  proposal_id: string;
  kind: string;
  intent: string;
  object_slug: string;
  record_id: string;
  ledger_action_id: string | null;
  decided_by: string | null;
  execution_started_at: string;
  updated_at: string;
  age_seconds: number;
  recommended_action: string;
}

/**
 * Curated B2B CRM semantic concept expansion map so hybrid search matches
 * conceptual buyer language even when exact lexical terms differ (e.g.
 * "discount" <-> "pricing"/"quote"/"net-30", "churn" <-> "escalation"/"billing").
 */
const CRM_CONCEPT_EXPANSIONS: Record<string, string[]> = {
  pricing: ['quote', 'discount', 'proposal', 'net', 'margin', 'tier', 'price'],
  discount: ['pricing', 'quote', 'proposal', 'net', 'concession', 'tier'],
  quote: ['proposal', 'pricing', 'discount', 'contract', 'esign', 'sign'],
  proposal: ['quote', 'pricing', 'contract', 'negotiation'],
  contract: ['agreement', 'legal', 'redlines', 'sign', 'procurement', 'quote'],
  procurement: ['legal', 'security', 'vendor', 'onboarding', 'w9', 'soc2', 'contract'],
  legal: ['procurement', 'redlines', 'contract', 'security', 'compliance'],
  security: ['soc2', 'questionnaire', 'procurement', 'compliance', 'legal'],
  renewal: ['subscription', 'billing', 'churn', 'expansion', 'contract'],
  churn: ['renewal', 'escalation', 'ticket', 'billing', 'risk', 'rotting'],
  support: ['helpdesk', 'ticket', 'escalation', 'issue', 'vip'],
  wholesale: ['pallet', 'b2b', 'distributor', 'rollout', 'commerce', 'order'],
  logistics: ['cold', 'chain', 'delivery', 'shipping', 'freight', 'pallet'],
  cold: ['chain', 'logistics', 'delivery', 'roasters', 'wholesale'],
  sign: ['esign', 'accept', 'purchase', 'order', 'po', 'won', 'quote'],
  delay: ['quarter', 'timeline', 'budget', 'freeze', 'revisit', 'close'],
  optout: ['unsubscribe', 'consent', 'withdrawn', 'remove', 'stop'],
  unsubscribe: ['optout', 'consent', 'withdrawn', 'remove'],
};

const EMBED_DIM = 128;

function fnv1a32(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function tokenizeAndExpand(text: string): { tokens: string[]; expanded: string[] } {
  const rawTokens = text
    .toLowerCase()
    .replace(/[^a-z0-9@._-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const splitTokens: string[] = [];
  for (const tok of rawTokens) {
    splitTokens.push(tok);
    if (tok.includes('-') || tok.includes('_')) {
      for (const part of tok.split(/[-_]+/)) {
        if (part.length >= 2) splitTokens.push(part);
      }
    }
  }
  const unique = Array.from(new Set(splitTokens));
  const expanded = new Set<string>(unique);
  for (const tok of unique) {
    const syns = CRM_CONCEPT_EXPANSIONS[tok];
    if (syns) {
      for (const s of syns) expanded.add(s);
    }
  }
  return { tokens: unique, expanded: Array.from(expanded) };
}

/**
 * Deterministic 128-dim L2-normalized semantic hashing vector over expanded
 * tokens + character 3-grams. Zero external embedding API dependency and
 * fully compatible with standard Postgres 18 + Neon Postgres 18.
 */
export function computeDeterministicEmbedding(text: string): Float32Array {
  const vec = new Float32Array(EMBED_DIM);
  const { tokens, expanded } = tokenizeAndExpand(text);

  const addFeature = (feature: string, weight: number) => {
    const h = fnv1a32(feature);
    const idx = h % EMBED_DIM;
    const sign = (h & 0x80000000) === 0 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign * weight;
  };

  for (const tok of tokens) {
    addFeature(`w:${tok}`, 2.0);
    if (tok.length >= 3) {
      for (let i = 0; i <= tok.length - 3; i += 1) {
        addFeature(`g:${tok.slice(i, i + 3)}`, 0.45);
      }
    }
  }
  for (const exp of expanded) {
    if (!tokens.includes(exp)) {
      addFeature(`w:${exp}`, 0.9);
    }
  }

  let normSq = 0;
  for (let i = 0; i < EMBED_DIM; i += 1) normSq += vec[i]! * vec[i]!;
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < EMBED_DIM; i += 1) vec[i] = vec[i]! / norm;
  }
  return vec;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < EMBED_DIM; i += 1) dot += a[i]! * b[i]!;
  return Math.max(0, Math.min(1, dot));
}

export function computeHybridRrfRanking(
  query: string,
  candidates: Array<{
    object_slug: HybridSearchObjectSlug;
    record_id: string;
    href: string;
    title: string;
    subtitle: string;
    snippet: string;
    searchableText: string;
    ftsScore: number;
    trigramScore: number;
    metadata: Record<string, unknown>;
  }>,
  limit = 15,
): HybridSearchResult {
  const { expanded } = tokenizeAndExpand(query);
  const queryVec = computeDeterministicEmbedding(query);
  const K = 60;

  const scored = candidates.map((c) => {
    const docVec = computeDeterministicEmbedding(c.searchableText);
    const semanticScore = Number(cosineSimilarity(queryVec, docVec).toFixed(4));
    const trigramScore = Number(Math.max(0, Math.min(1, c.trigramScore)).toFixed(4));
    const ftsScore = Number(Math.max(0, c.ftsScore).toFixed(4));
    return { ...c, ftsScore, trigramScore, semanticScore };
  });

  // Compute ordinal ranks for each signal independently
  const ftsOrder = [...scored]
    .filter((x) => x.ftsScore > 0)
    .sort((a, b) => b.ftsScore - a.ftsScore);
  const trgmOrder = [...scored]
    .filter((x) => x.trigramScore >= 0.14)
    .sort((a, b) => b.trigramScore - a.trigramScore);
  const semOrder = [...scored]
    .filter((x) => x.semanticScore >= 0.16)
    .sort((a, b) => b.semanticScore - a.semanticScore);

  const keyOf = (x: { object_slug: string; record_id: string }) => `${x.object_slug}:${x.record_id}`;
  const ftsRankMap = new Map(ftsOrder.map((x, i) => [keyOf(x), i + 1]));
  const trgmRankMap = new Map(trgmOrder.map((x, i) => [keyOf(x), i + 1]));
  const semRankMap = new Map(semOrder.map((x, i) => [keyOf(x), i + 1]));

  const hits: HybridSearchHit[] = [];
  for (const item of scored) {
    const key = keyOf(item);
    const rFts = ftsRankMap.get(key) ?? null;
    const rTrgm = trgmRankMap.get(key) ?? null;
    const rSem = semRankMap.get(key) ?? null;
    if (rFts === null && rTrgm === null && rSem === null) continue;

    const rrf =
      (rFts !== null ? 1 / (K + rFts) : 0) +
      (rTrgm !== null ? 1 / (K + rTrgm) : 0) +
      (rSem !== null ? 1 / (K + rSem) : 0);

    const matchSignals: Array<'fts' | 'trigram' | 'semantic'> = [];
    if (rFts !== null) matchSignals.push('fts');
    if (rTrgm !== null) matchSignals.push('trigram');
    if (rSem !== null) matchSignals.push('semantic');

    hits.push({
      object_slug: item.object_slug,
      record_id: item.record_id,
      href: item.href,
      title: item.title,
      subtitle: item.subtitle,
      snippet: item.snippet,
      rrf_score: Number(rrf.toFixed(6)),
      fts_rank: rFts,
      trigram_score: item.trigramScore,
      semantic_score: item.semanticScore,
      match_signals: matchSignals,
      owner_id: typeof item.metadata.owner_id === 'string' ? item.metadata.owner_id : null,
      metadata: item.metadata,
    });
  }

  hits.sort((a, b) => b.rrf_score - a.rrf_score || b.semantic_score - a.semantic_score);

  return {
    query,
    expandedTerms: expanded.slice(0, 12),
    totalCandidates: candidates.length,
    hits: hits.slice(0, limit),
  };
}

const supportedCurrencies = new Set(Intl.supportedValuesOf('currency'));
const centCurrencies = new Map<string, boolean>();

// Build the whole subtitle before role masking. Only cents-based currencies have an unambiguous scale here.
function searchSubtitle(slug: HybridSearchObjectSlug, subtitle: string, metadata: Record<string, unknown>): string {
  if (slug !== 'deal' && slug !== 'quote') return subtitle;
  const cents = slug === 'deal' ? metadata.amount_cents : metadata.total_cents;
  const currency = metadata.currency;
  if (typeof cents !== 'number' || !Number.isSafeInteger(cents) || cents < 0) return subtitle;
  if (typeof currency !== 'string' || !supportedCurrencies.has(currency)) return subtitle;
  const formatted = formatCanonicalMoney(cents, currency, { symbol: false, includeCode: true });
  return formatted ? `${subtitle} · ${formatted}` : subtitle;
}

export class CrmWave6Repository {
  private hybridDefinerAvailable: boolean | null = null;

  constructor(private readonly pool: Pool) {}

  private async hasHybridDefinerHelper(orgId: string): Promise<boolean> {
    if (this.hybridDefinerAvailable !== null) return this.hybridDefinerAvailable;
    try {
      const res = await withOrgReadQuery<{ available: boolean }>(
        this.pool,
        orgId,
        `SELECT
           CASE
             WHEN fn_oid IS NULL THEN false
             ELSE pg_catalog.has_function_privilege(current_user, fn_oid, 'EXECUTE')
           END AS available
         FROM (
           SELECT pg_catalog.to_regprocedure(
             'public.crm_hybrid_search_candidate_ids(text[],text,text,boolean,text,uuid[])'
           ) AS fn_oid
         ) t`,
        [],
      );
      const available = res.rows[0]?.available === true;
      this.hybridDefinerAvailable = available;
      return available;
    } catch {
      return false;
    }
  }

  /**
   * Hybrid Cross-Object Search strictly isolated by Postgres 18 FORCE ROW LEVEL SECURITY.
   * Executes a single read-only tenant transaction across deals, companies, people,
   * activities/transcripts, and quotes, then fuses FTS + pg_trgm + semantic cosine via RRF.
   */
  async hybridSearch(
    ctx: ActorContext,
    input: {
      query: string;
      objectSlugs?: HybridSearchObjectSlug[];
      limit?: number;
    },
  ): Promise<HybridSearchResult> {
    const query = input.query.trim();
    if (!query) {
      return { query: '', expandedTerms: [], totalCandidates: 0, hits: [] };
    }
    const scopes = new Set<HybridSearchObjectSlug>(
      input.objectSlugs && input.objectSlugs.length > 0
        ? input.objectSlugs
        : ['deal', 'company', 'person', 'activity', 'quote', 'memory'],
    );
    const allSlugs: readonly HybridSearchObjectSlug[] = ['deal', 'company', 'person', 'activity', 'quote', 'memory'];
    const activeSlugs = allSlugs.filter((slug) => scopes.has(slug));
    if (activeSlugs.length === 0) {
      return { query, expandedTerms: [], totalCandidates: 0, hits: [] };
    }
    const limit = Math.min(Math.max(input.limit ?? 15, 1), 50);

    const { expanded } = tokenizeAndExpand(query);
    const expandedOrLexemes = Array.from(
      new Set(
        expanded
          .map((t) => t.replace(/[^a-z0-9]+/gi, '').toLowerCase())
          .filter((t) => t.length >= 2),
      ),
    )
      .slice(0, 16)
      .join(' | ');

    type CandidateRow = {
      object_slug: HybridSearchObjectSlug;
      record_id: string;
      href: string;
      title: string;
      subtitle: string;
      snippet: string;
      searchable_text: string;
      fts_score: number;
      trgm_score: number;
      metadata_json: Record<string, unknown>;
    };

    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const isAdmin = ctx.role === 'admin';
    const teamIds = (ctx.teamIds ?? []).filter((t) => UUID_RE.test(t));

    const whereClause = (...conds: string[]): string => {
      const active = conds.filter(Boolean);
      return active.length > 0 ? `WHERE ${active.join('\n  AND ')}` : '';
    };

    const buildVisibilityConds = (
      bind: (val: unknown) => string,
      preset?: { actorParam: string; teamParam: string },
    ) => {
      if (isAdmin) {
        return { deal: '', company: '', person: '', activity: '', quote: '' };
      }
      const needsTeamVis = activeSlugs.some(
        (slug) => slug === 'deal' || slug === 'company' || slug === 'person' || slug === 'quote',
      );
      const needsActorVis = needsTeamVis || activeSlugs.includes('activity');
      const actorParam = preset ? preset.actorParam : needsActorVis ? bind(ctx.actorId ?? '') : '';
      const teamParam = preset ? preset.teamParam : needsTeamVis ? bind(teamIds) : '';
      const scopedCond = (alias: 'd' | 'c' | 'p') =>
        `(${alias}.visibility_scope = 'org' OR ${alias}.owner_id = ${actorParam}::text OR (${alias}.visibility_scope = 'team' AND ${alias}.team_id = ANY(${teamParam}::uuid[])))`;
      return {
        deal: scopedCond('d'),
        company: scopedCond('c'),
        person: scopedCond('p'),
        activity: `(a.visibility_level <> 'private' OR a.actor_id = ${actorParam}::text)`,
        quote: `(d.id IS NULL OR d.visibility_scope = 'org' OR d.owner_id = ${actorParam}::text OR (d.visibility_scope = 'team' AND d.team_id = ANY(${teamParam}::uuid[])))`,
      };
    };

    // Pass 'definer': calls hardened SECURITY DEFINER candidate-ID helper (migration 0041) so
    // PostgreSQL 18 uses the 12 GIN FTS/trigram indexes despite non-leakproof operators under
    // FORCE ROW LEVEL SECURITY, then joins those UUIDs back through FORCE RLS tables as crm_app.
    // Pass 'indexed': direct GIN-predicate query used when migration 0041 is absent.
    // Pass 'fallback': invoked only when indexed matching returns 0 rows; bounds each scope to a
    // recent index-ordered slice before scoring so 500k+ activity tables are never full-scanned.
    const runHybridPass = async (mode: 'definer' | 'indexed' | 'fallback'): Promise<CandidateRow[]> => {
      const params: unknown[] = [query];
      const bind = (val: unknown): string => {
        params.push(val);
        return `$${params.length}`;
      };
      const tsqRankSql = `websearch_to_tsquery('english', $1::text)`;
      const tsqExpSql =
        mode === 'indexed' && expandedOrLexemes.length > 0
          ? `to_tsquery('english', ${bind(expandedOrLexemes)}::text)`
          : tsqRankSql;

      const ctes: string[] = [];
      const unions: string[] = [];
      let vis: ReturnType<typeof buildVisibilityConds>;

      if (mode === 'definer') {
        const scopesParam = bind(activeSlugs);
        const expParam = bind(expandedOrLexemes || null);
        const isAdminParam = bind(isAdmin);
        const actorDefParam = bind(ctx.actorId ?? '');
        const teamDefParam = bind(teamIds);
        vis = buildVisibilityConds(bind, { actorParam: actorDefParam, teamParam: teamDefParam });
        ctes.push(`candidate_ids AS MATERIALIZED (
          SELECT ci.object_slug, ci.record_id
          FROM public.crm_hybrid_search_candidate_ids(
            ${scopesParam}::text[],
            $1::text,
            ${expParam}::text,
            ${isAdminParam}::boolean,
            ${actorDefParam}::text,
            ${teamDefParam}::uuid[]
          ) ci
        )`);
      } else {
        vis = buildVisibilityConds(bind);
      }

      const memoryParentLiveConds = [
        `NOT (m.object_slug = 'deal' AND EXISTS (SELECT 1 FROM public.crm_deals d WHERE d.id = m.record_id AND d.archived_at IS NOT NULL))`,
        `NOT (m.object_slug = 'company' AND EXISTS (SELECT 1 FROM public.crm_companies c WHERE c.id = m.record_id AND c.archived_at IS NOT NULL))`,
        `NOT (m.object_slug = 'person' AND EXISTS (SELECT 1 FROM public.crm_people p WHERE p.id = m.record_id AND p.archived_at IS NOT NULL))`,
      ];

      for (const slug of activeSlugs) {
        switch (slug) {
          case 'deal': {
            if (mode === 'indexed') {
              ctes.push(`deal_matched_ids AS (
                SELECT d.id
                FROM public.crm_deals d
                ${whereClause(
                  'd.archived_at IS NULL',
                  vis.deal,
                  `(to_tsvector('english', COALESCE(d.title, '') || ' ' || COALESCE(d.stage_slug, '')) @@ ${tsqExpSql} OR $1::text <% d.title)`,
                )}
                UNION
                SELECT d.id
                FROM public.crm_companies c
                JOIN public.crm_deals d ON d.org_id = c.org_id AND d.company_id = c.id
                ${whereClause(
                  'c.archived_at IS NULL',
                  'd.archived_at IS NULL',
                  'd.company_id IS NOT NULL',
                  vis.deal,
                  `(to_tsvector('english', COALESCE(c.name, '') || ' ' || COALESCE(c.industry, '') || ' ' || COALESCE(c.domain_norm, '')) @@ ${tsqExpSql} OR $1::text <% c.name)`,
                )}
              )`);
            }
            const dealFrom =
              mode === 'definer'
                ? `FROM candidate_ids ci
                   JOIN public.crm_deals d ON d.id = ci.record_id
                   LEFT JOIN public.crm_companies c ON c.org_id = d.org_id AND c.id = d.company_id
                   ${whereClause(`ci.object_slug = 'deal'`, 'd.archived_at IS NULL', vis.deal)}`
                : mode === 'indexed'
                  ? `FROM deal_matched_ids dm
                     JOIN public.crm_deals d ON d.id = dm.id
                     LEFT JOIN public.crm_companies c ON c.org_id = d.org_id AND c.id = d.company_id`
                  : `FROM (
                       SELECT d.*
                       FROM public.crm_deals d
                       ${whereClause('d.archived_at IS NULL', vis.deal)}
                       ORDER BY d.updated_at DESC, d.id ASC
                       LIMIT 200
                     ) d
                     LEFT JOIN public.crm_companies c ON c.org_id = d.org_id AND c.id = d.company_id`;
            ctes.push(`deal_rows AS (
              SELECT
                'deal'::text AS object_slug,
                d.id::text AS record_id,
                ('/records/deal/' || d.id::text) AS href,
                d.title AS title,
                (COALESCE(c.name, 'Deal') || ' · ' || d.stage_slug) AS subtitle,
                (d.title || ' (' || d.pipeline_slug || ' / ' || d.stage_slug || ')') AS snippet,
                (d.title || ' ' || COALESCE(c.name, '') || ' ' || d.stage_slug || ' ' || d.pipeline_slug || ' ' || COALESCE(d.custom_fields::text, '')) AS searchable_text,
                ts_rank_cd(
                  to_tsvector('english', COALESCE(d.title, '') || ' ' || COALESCE(d.stage_slug, '')),
                  ${tsqRankSql}
                )::double precision AS fts_score,
                GREATEST(
                  word_similarity($1::text, d.title),
                  word_similarity($1::text, COALESCE(c.name, ''))
                )::double precision AS trgm_score,
                jsonb_build_object(
                  'stage_slug', d.stage_slug,
                  'status', d.status,
                  'amount_cents', d.amount_cents,
                  'currency', d.currency,
                  'company_name', c.name,
                  'owner_id', d.owner_id
                ) AS metadata_json
              ${dealFrom}
              ORDER BY fts_score DESC, trgm_score DESC, d.updated_at DESC
              LIMIT 40
            )`);
            unions.push('SELECT * FROM deal_rows');
            break;
          }

          case 'company': {
            const companyFrom =
              mode === 'definer'
                ? `FROM candidate_ids ci
                   JOIN public.crm_companies c ON c.id = ci.record_id
                   ${whereClause(`ci.object_slug = 'company'`, 'c.archived_at IS NULL', vis.company)}`
                : mode === 'indexed'
                  ? `FROM public.crm_companies c
                     ${whereClause(
                       'c.archived_at IS NULL',
                       vis.company,
                       `(to_tsvector('english', COALESCE(c.name, '') || ' ' || COALESCE(c.industry, '') || ' ' || COALESCE(c.domain_norm, '')) @@ ${tsqExpSql} OR $1::text <% (COALESCE(c.name, '') || ' ' || COALESCE(c.domain_norm, '')))`,
                     )}`
                  : `FROM (
                       SELECT c.*
                       FROM public.crm_companies c
                       ${whereClause('c.archived_at IS NULL', vis.company)}
                       ORDER BY c.created_at DESC, c.id DESC
                       LIMIT 200
                     ) c`;
            ctes.push(`company_rows AS (
              SELECT
                'company'::text AS object_slug,
                c.id::text AS record_id,
                ('/records/company/' || c.id::text) AS href,
                c.name AS title,
                (COALESCE(c.domain_norm, 'Account') || COALESCE(' · ' || c.industry, '')) AS subtitle,
                (c.name || COALESCE(' (' || c.industry || ')', '') || COALESCE(' · ' || c.domain_norm, '')) AS snippet,
                (c.name || ' ' || COALESCE(c.domain_norm, '') || ' ' || COALESCE(c.industry, '') || ' ' || c.lifecycle_stage || ' ' || COALESCE(c.custom_fields::text, '')) AS searchable_text,
                ts_rank_cd(
                  to_tsvector('english', COALESCE(c.name, '') || ' ' || COALESCE(c.industry, '') || ' ' || COALESCE(c.domain_norm, '')),
                  ${tsqRankSql}
                )::double precision AS fts_score,
                GREATEST(
                  word_similarity($1::text, c.name),
                  word_similarity($1::text, COALESCE(c.domain_norm, ''))
                )::double precision AS trgm_score,
                jsonb_build_object(
                  'domain_norm', c.domain_norm,
                  'industry', c.industry,
                  'arr_cents', c.arr_cents,
                  'lifecycle_stage', c.lifecycle_stage,
                  'owner_id', c.owner_id
                ) AS metadata_json
              ${companyFrom}
              ORDER BY fts_score DESC, trgm_score DESC, c.updated_at DESC
              LIMIT 40
            )`);
            unions.push('SELECT * FROM company_rows');
            break;
          }

          case 'person': {
            const personFrom =
              mode === 'definer'
                ? `FROM candidate_ids ci
                   JOIN public.crm_people p ON p.id = ci.record_id
                   LEFT JOIN public.crm_companies c ON c.org_id = p.org_id AND c.id = p.company_id
                   ${whereClause(`ci.object_slug = 'person'`, 'p.archived_at IS NULL', vis.person)}`
                : mode === 'indexed'
                  ? `FROM public.crm_people p
                     LEFT JOIN public.crm_companies c ON c.org_id = p.org_id AND c.id = p.company_id
                     ${whereClause(
                       'p.archived_at IS NULL',
                       vis.person,
                       `(to_tsvector('english', COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '') || ' ' || COALESCE(p.title, '') || ' ' || COALESCE(p.primary_email_norm, '')) @@ ${tsqExpSql} OR $1::text <% (COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '') || ' ' || COALESCE(p.primary_email_norm, '')))`,
                     )}`
                  : `FROM (
                       SELECT p.*
                       FROM public.crm_people p
                       ${whereClause('p.archived_at IS NULL', vis.person)}
                       ORDER BY p.created_at DESC, p.id DESC
                       LIMIT 200
                     ) p
                     LEFT JOIN public.crm_companies c ON c.org_id = p.org_id AND c.id = p.company_id`;
            ctes.push(`person_rows AS (
              SELECT
                'person'::text AS object_slug,
                p.id::text AS record_id,
                ('/records/person/' || p.id::text) AS href,
                TRIM(COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '')) AS title,
                (COALESCE(p.title, 'Contact') || COALESCE(' · ' || p.primary_email_norm, '')) AS subtitle,
                (TRIM(COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '')) || COALESCE(' — ' || p.title, '') || COALESCE(' (' || c.name || ')', '')) AS snippet,
                (COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '') || ' ' || COALESCE(p.primary_email_norm, '') || ' ' || COALESCE(p.title, '') || ' ' || COALESCE(c.name, '')) AS searchable_text,
                ts_rank_cd(
                  to_tsvector('english', COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '') || ' ' || COALESCE(p.title, '') || ' ' || COALESCE(p.primary_email_norm, '')),
                  ${tsqRankSql}
                )::double precision AS fts_score,
                word_similarity(
                  $1::text,
                  COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '') || ' ' || COALESCE(p.primary_email_norm, '')
                )::double precision AS trgm_score,
                jsonb_build_object(
                  'primary_email_norm', p.primary_email_norm,
                  'title', p.title,
                  'company_name', c.name,
                  'relationship_score', p.relationship_score,
                  'consent_state', p.consent_state,
                  'owner_id', p.owner_id
                ) AS metadata_json
              ${personFrom}
              ORDER BY fts_score DESC, trgm_score DESC, p.updated_at DESC
              LIMIT 40
            )`);
            unions.push('SELECT * FROM person_rows');
            break;
          }

          case 'activity': {
            const activityFrom =
              mode === 'definer'
                ? `FROM candidate_ids ci
                   JOIN public.crm_activities a ON a.id = ci.record_id
                   ${whereClause(`ci.object_slug = 'activity'`, vis.activity)}`
                : mode === 'indexed'
                  ? `FROM public.crm_activities a
                     ${whereClause(
                       `(to_tsvector('english', COALESCE(a.summary, '') || ' ' || COALESCE(a.body_text, '')) @@ ${tsqExpSql} OR $1::text <% a.summary)`,
                       vis.activity,
                     )}`
                  : `FROM (
                       SELECT a.*
                       FROM public.crm_activities a
                       ${whereClause(vis.activity)}
                       ORDER BY a.occurred_at DESC, a.id DESC
                       LIMIT 250
                     ) a`;
            ctes.push(`activity_rows AS (
              SELECT
                'activity'::text AS object_slug,
                a.id::text AS record_id,
                ('/records/' || a.object_slug || '/' || a.record_id::text) AS href,
                a.summary AS title,
                (a.kind || ' · ' || a.object_slug || ' · ' || a.actor_id) AS subtitle,
                LEFT(COALESCE(a.body_text, a.summary), 200) AS snippet,
                (a.summary || ' ' || COALESCE(a.body_text, '') || ' ' || a.kind) AS searchable_text,
                ts_rank_cd(
                  to_tsvector('english', COALESCE(a.summary, '') || ' ' || COALESCE(a.body_text, '')),
                  ${tsqRankSql}
                )::double precision AS fts_score,
                word_similarity($1::text, a.summary)::double precision AS trgm_score,
                jsonb_build_object(
                  'parent_object_slug', a.object_slug,
                  'parent_record_id', a.record_id,
                  'kind', a.kind,
                  'occurred_at', a.occurred_at,
                  'owner_id', a.actor_id,
                  'visibility_level', a.visibility_level
                ) AS metadata_json
              ${activityFrom}
              ORDER BY fts_score DESC, trgm_score DESC, a.occurred_at DESC
              LIMIT 50
            )`);
            unions.push('SELECT * FROM activity_rows');
            break;
          }

          case 'quote': {
            const quoteFrom =
              mode === 'definer'
                ? `FROM candidate_ids ci
                   JOIN public.crm_quotes qt ON qt.id = ci.record_id
                   LEFT JOIN public.crm_deals d ON d.org_id = qt.org_id AND d.id = qt.deal_id
                   ${whereClause(`ci.object_slug = 'quote'`, '(d.id IS NULL OR d.archived_at IS NULL)', vis.quote)}`
                : mode === 'indexed'
                  ? `FROM public.crm_quotes qt
                     LEFT JOIN public.crm_deals d ON d.org_id = qt.org_id AND d.id = qt.deal_id
                     ${whereClause(
                       '(d.id IS NULL OR d.archived_at IS NULL)',
                       `(to_tsvector('english', COALESCE(qt.title, '')) @@ ${tsqExpSql} OR $1::text <% qt.title)`,
                       vis.quote,
                     )}`
                  : `FROM (
                       SELECT qt.*
                       FROM public.crm_quotes qt
                       LEFT JOIN public.crm_deals d ON d.org_id = qt.org_id AND d.id = qt.deal_id
                       ${whereClause('(d.id IS NULL OR d.archived_at IS NULL)', vis.quote)}
                       ORDER BY qt.updated_at DESC
                       LIMIT 200
                     ) qt
                     LEFT JOIN public.crm_deals d ON d.org_id = qt.org_id AND d.id = qt.deal_id`;
            ctes.push(`quote_rows AS (
              SELECT
                'quote'::text AS object_slug,
                qt.id::text AS record_id,
                ('/records/deal/' || qt.deal_id::text) AS href,
                qt.title AS title,
                ('Quote v' || qt.version_num::text || ' · ' || qt.status) AS subtitle,
                (qt.title || ' (' || qt.status || COALESCE(' · ' || qt.recipient_email, '') || ')') AS snippet,
                (qt.title || ' ' || COALESCE(qt.recipient_email, '') || ' ' || qt.status || ' quote proposal') AS searchable_text,
                ts_rank_cd(to_tsvector('english', COALESCE(qt.title, '')), ${tsqRankSql})::double precision AS fts_score,
                word_similarity($1::text, qt.title)::double precision AS trgm_score,
                jsonb_build_object(
                  'deal_id', qt.deal_id,
                  'version_num', qt.version_num,
                  'status', qt.status,
                  'total_cents', qt.total_cents,
                  'currency', qt.currency,
                  'owner_id', d.owner_id
                ) AS metadata_json
              ${quoteFrom}
              ORDER BY fts_score DESC, trgm_score DESC, qt.updated_at DESC
              LIMIT 30
            )`);
            unions.push('SELECT * FROM quote_rows');
            break;
          }

          case 'memory': {
            const memoryFrom =
              mode === 'definer'
                ? `FROM candidate_ids ci
                   JOIN public.crm_account_memories m ON m.id = ci.record_id
                   ${whereClause(`ci.object_slug = 'memory'`, ...memoryParentLiveConds)}`
                : mode === 'indexed'
                  ? `FROM public.crm_account_memories m
                     ${whereClause(
                       `(to_tsvector('english', m.summary) @@ ${tsqExpSql} OR $1::text <% m.summary)`,
                       ...memoryParentLiveConds,
                     )}`
                  : `FROM (
                       SELECT m.*
                       FROM public.crm_account_memories m
                       ${whereClause(...memoryParentLiveConds)}
                       ORDER BY m.created_at DESC
                       LIMIT 200
                     ) m`;
            ctes.push(`memory_rows AS (
              SELECT
                'memory'::text AS object_slug,
                m.id::text AS record_id,
                ('/records/' || m.object_slug || '/' || m.record_id::text) AS href,
                m.summary AS title,
                ('Memory · ' || m.category || ' · ' || m.object_slug) AS subtitle,
                LEFT(m.summary, 200) AS snippet,
                (m.summary || ' ' || m.category || ' ' || COALESCE(m.details_json::text, '')) AS searchable_text,
                ts_rank_cd(to_tsvector('english', m.summary), ${tsqRankSql})::double precision AS fts_score,
                word_similarity($1::text, m.summary)::double precision AS trgm_score,
                jsonb_build_object(
                  'parent_object_slug', m.object_slug,
                  'parent_record_id', m.record_id,
                  'category', m.category,
                  'confidence_bps', m.confidence_bps,
                  'owner_id', m.created_by
                ) AS metadata_json
              ${memoryFrom}
              ORDER BY fts_score DESC, trgm_score DESC, m.created_at DESC
              LIMIT 30
            )`);
            unions.push('SELECT * FROM memory_rows');
            break;
          }
        }
      }

      const sql = `WITH ${ctes.join(',\n')}\n${unions.join('\nUNION ALL ')}`;
      const qRes = await withOrgReadQuery<CandidateRow>(this.pool, ctx.orgId, sql, params);
      return qRes.rows;
    };

    const useDefiner = await this.hasHybridDefinerHelper(ctx.orgId);
    let rows = await runHybridPass(useDefiner ? 'definer' : 'indexed');
    if (rows.length === 0) {
      rows = await runHybridPass('fallback');
    }

    const candidates = rows.map((row) => ({
      object_slug: row.object_slug,
      record_id: row.record_id,
      href: row.href,
      title: row.title || row.record_id,
      subtitle: searchSubtitle(row.object_slug, row.subtitle, row.metadata_json ?? {}),
      snippet: row.snippet,
      searchableText: row.searchable_text,
      ftsScore: Number(row.fts_score ?? 0),
      trigramScore: Number(row.trgm_score ?? 0),
      metadata: row.metadata_json ?? {},
    }));

    return computeHybridRrfRanking(query, candidates, limit);
  }

  // =========================================================================
  // AGENT PROPOSALS (REPLY-INTENT CARDS ON /TODAY) & CONSENT ENFORCEMENT
  // =========================================================================

  async createAgentProposal(
    ctx: ActorContext,
    input: CreateAgentProposalInput,
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_agent_proposals (
           org_id, kind, intent, confidence_bps, risk, status,
           object_slug, record_id, deal_id, person_id,
           headline, rationale, draft_reply_subject, draft_reply_text,
           payload_json, ledger_action_id, ledger_receipt_id, created_by
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10,
           $11, $12, $13, $14,
           $15::jsonb, $16, $17, $18
         )
         RETURNING *`,
        [
          ctx.orgId,
          input.kind,
          input.intent,
          Math.max(0, Math.min(10000, Math.round(input.confidenceBps))),
          input.risk,
          input.status ?? 'pending',
          input.objectSlug,
          input.recordId,
          input.dealId ?? null,
          input.personId ?? null,
          input.headline,
          input.rationale,
          input.draftReplySubject ?? null,
          input.draftReplyText ?? null,
          JSON.stringify(input.payload ?? {}),
          input.ledgerActionId ?? null,
          input.ledgerReceiptId ?? null,
          ctx.actorId,
        ],
      );
      return res.rows[0]!;
    });
  }

  /**
   * Idempotently queues an Ask agent proposal keyed by `(org_id, ask_session_id, ask_action_id)`
   * backed by the partial unique index `crm_agent_proposals_ask_action_uidx`.
   */
  async createOrGetAskAgentProposal(
    ctx: ActorContext,
    input: CreateAgentProposalInput,
  ): Promise<{ proposal: Record<string, unknown>; deduplicated: boolean }> {
    const payload = input.payload ?? {};
    const askSessionId = typeof payload.ask_session_id === 'string' ? payload.ask_session_id.trim() : '';
    const askActionId = typeof payload.ask_action_id === 'string' ? payload.ask_action_id.trim() : '';
    if (!askSessionId || !askActionId) {
      const proposal = await this.createAgentProposal(ctx, input);
      return { proposal, deduplicated: false };
    }
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_agent_proposals (
           org_id, kind, intent, confidence_bps, risk, status,
           object_slug, record_id, deal_id, person_id,
           headline, rationale, draft_reply_subject, draft_reply_text,
           payload_json, ledger_action_id, ledger_receipt_id, created_by
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10,
           $11, $12, $13, $14,
           $15::jsonb, $16, $17, $18
         )
         ON CONFLICT (org_id, (payload_json->>'ask_session_id'), (payload_json->>'ask_action_id'))
           WHERE payload_json->>'ask_session_id' IS NOT NULL
             AND payload_json->>'ask_action_id' IS NOT NULL
         DO NOTHING
         RETURNING *`,
        [
          ctx.orgId,
          input.kind,
          input.intent,
          Math.max(0, Math.min(10000, Math.round(input.confidenceBps))),
          input.risk,
          input.status ?? 'pending',
          input.objectSlug,
          input.recordId,
          input.dealId ?? null,
          input.personId ?? null,
          input.headline,
          input.rationale,
          input.draftReplySubject ?? null,
          input.draftReplyText ?? null,
          JSON.stringify(payload),
          input.ledgerActionId ?? null,
          input.ledgerReceiptId ?? null,
          ctx.actorId,
        ],
      );
      if (inserted.rows[0]) {
        return { proposal: inserted.rows[0], deduplicated: false };
      }
      const existing = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_agent_proposals
         WHERE org_id = $1
           AND (payload_json->>'ask_session_id') = $2
           AND (payload_json->>'ask_action_id') = $3
         ORDER BY created_at ASC
         LIMIT 1`,
        [ctx.orgId, askSessionId, askActionId],
      );
      if (!existing.rows[0]) {
        throw new CrmDomainError(409, 'PROPOSAL_CONFLICT', 'Ask proposal conflict could not be resolved.');
      }
      return { proposal: existing.rows[0], deduplicated: true };
    });
  }

  async listAgentProposals(
    ctx: ActorContext,
    opts: { status?: string; limit?: number } = {},
  ): Promise<Array<Record<string, unknown>>> {
    const status = opts.status ?? 'pending';
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT p.*,
              d.title AS deal_title,
              d.stage_slug AS deal_stage_slug,
              d.amount_cents::text AS deal_amount_cents,
              d.currency AS deal_currency,
              c.name AS company_name,
              pe.primary_email_norm AS person_email,
              TRIM(COALESCE(pe.first_name, '') || ' ' || COALESCE(pe.last_name, '')) AS person_name
       FROM public.crm_agent_proposals p
       LEFT JOIN public.crm_deals d ON d.org_id = p.org_id AND d.id = p.deal_id
       LEFT JOIN public.crm_companies c ON c.org_id = p.org_id AND c.id = d.company_id
       LEFT JOIN public.crm_people pe ON pe.org_id = p.org_id AND pe.id = p.person_id
       WHERE ($1 = 'all' OR p.status = $1)
       ORDER BY p.created_at DESC
       LIMIT $2`,
      [status, limit],
    );
    return res.rows.map((r) => ({
      ...r,
      deal_amount_cents: r.deal_amount_cents !== null && r.deal_amount_cents !== undefined ? Number(r.deal_amount_cents) : null,
    }));
  }

  async getAgentProposal(ctx: ActorContext, proposalId: string): Promise<Record<string, unknown>> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_agent_proposals WHERE id = $1`,
      [proposalId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new CrmDomainError(404, 'PROPOSAL_NOT_FOUND', `Agent proposal '${proposalId}' not found`);
    }
    return row;
  }

  async updateAgentProposalDecision(
    ctx: ActorContext,
    proposalId: string,
    opts: {
      status: 'approved' | 'executing' | 'declined' | 'executed' | 'failed' | 'delivery_uncertain';
      recipient?: { email: string; personId: string };
      declineReason?: string | null;
      failureReason?: string | null;
      executionResult?: Record<string, unknown> | null;
      ledgerActionId?: string | null;
      ledgerReceiptId?: string | null;
      activitySummary?: string;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      if (opts.recipient) {
        // Match withdrawal's lock order. Keep the recipient eligible until the decision commits.
        const { rows: [person] } = await client.query<{ id: string; consent_state: string }>(
          `SELECT id, consent_state FROM public.crm_people
           WHERE primary_email_norm = $1 AND archived_at IS NULL FOR SHARE`,
          [opts.recipient.email.trim().toLowerCase()],
        );
        const suppression = await checkEmailSuppressionTx(client, opts.recipient.email);
        if (suppression.suppressed) {
          throw new CrmDomainError(
            403,
            'CONSENT_WITHDRAWN',
            'The recipient email is suppressed and cannot receive outbound mail.',
          );
        }
        if (!person || person.id !== opts.recipient.personId) {
          throw new CrmDomainError(409, 'RECIPIENT_CHANGED', 'The recipient changed. Review the contact before sending.');
        }
        if (person.consent_state === 'withdrawn') {
          throw new CrmDomainError(403, 'CONSENT_WITHDRAWN', 'The recipient withdrew consent.');
        }
        const suppressedPersonIds = await findSuppressedPersonIdsTx(client, [person.id]);
        if (suppressedPersonIds.has(person.id)) {
          throw new CrmDomainError(
            403,
            'CONSENT_WITHDRAWN',
            'The recipient has a suppressed email address and cannot receive outbound mail.',
          );
        }

        if (person.consent_state !== 'granted') {
          throw new CrmDomainError(403, 'CONSENT_REQUIRED', 'Confirm the contact has granted consent before sending.');
        }

        // Mailbox expiry can already hold the draft and need this contact for scoring.
        const draft = await client.query(
          'SELECT id FROM public.crm_agent_proposals WHERE id = $1 FOR UPDATE SKIP LOCKED',
          [proposalId],
        );
        if (!draft.rowCount) {
          throw new CrmDomainError(409, 'PROPOSAL_UNAVAILABLE', 'This proposal is being updated. Refresh to review it.');
        }
      }
      const payloadPatch: Record<string, unknown> = {};
      if (opts.status === 'executing') {
        payloadPatch.execution_started_at = new Date().toISOString();
      }
      if (opts.executionResult !== undefined && opts.executionResult !== null) {
        payloadPatch.execution_result = opts.executionResult;
        payloadPatch.execution_effect = opts.executionResult;
      }
      if (opts.failureReason !== undefined && opts.failureReason !== null) {
        payloadPatch.failure_reason = opts.failureReason;
      }
      const hasPayloadPatch = Object.keys(payloadPatch).length > 0;

      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_agent_proposals SET
           status = $2,
           decline_reason = COALESCE($3, decline_reason),
           ledger_action_id = COALESCE($4, ledger_action_id),
           ledger_receipt_id = COALESCE($5, ledger_receipt_id),
           payload_json = CASE
             WHEN $7::jsonb IS NOT NULL THEN COALESCE(payload_json, '{}'::jsonb) || $7::jsonb
             ELSE payload_json
           END,
           decided_by = $6,
           decided_at = now(),
           updated_at = now()
         WHERE id = $1 AND (
           ($2 IN ('approved', 'declined', 'failed') AND status = 'pending')
           OR ($2 = 'executing' AND status = 'approved' AND decided_by = $6
             AND ledger_action_id IS NOT DISTINCT FROM $4)
           OR ($2 IN ('executed', 'failed', 'delivery_uncertain') AND status = 'executing' AND decided_by = $6
             AND ledger_action_id IS NOT DISTINCT FROM $4)
           OR ($2 = 'executed' AND status = 'approved' AND kind = 'cadence_send' AND decided_by = $6
             AND ledger_action_id IS NOT DISTINCT FROM $4)
         )
         RETURNING *`,
        [
          proposalId,
          opts.status,
          opts.declineReason ?? opts.failureReason ?? null,
          opts.ledgerActionId ?? null,
          opts.ledgerReceiptId ?? null,
          ctx.actorId,
          hasPayloadPatch ? JSON.stringify(payloadPatch) : null,
        ],
      );
      const row = res.rows[0];
      if (!row) {
        const current = await client.query(
          `SELECT status FROM public.crm_agent_proposals WHERE id = $1`,
          [proposalId],
        );
        if (!current.rowCount) {
          throw new CrmDomainError(404, 'PROPOSAL_NOT_FOUND', `Agent proposal '${proposalId}' not found`);
        }
        if (current.rows[0].status === 'expired') {
          throw new CrmDomainError(409, 'PROPOSAL_EXPIRED', 'This suggestion expired. Refresh to review the latest reply.');
        }
        throw new CrmDomainError(409, 'PROPOSAL_ALREADY_DECIDED', 'This proposal already has a decision. Refresh to review it.');
      }

      if (opts.activitySummary) {
        await client.query(
          `INSERT INTO public.crm_activities
             (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, ledger_action_id, ledger_receipt_id)
           VALUES ($1, $2, $3, 'note', $4, $5, $6, $7, $8)`,
          [
            ctx.orgId,
            String(row.object_slug),
            String(row.record_id),
            opts.activitySummary,
            ctx.actorKind,
            ctx.actorId,
            opts.ledgerActionId ?? null,
            opts.ledgerReceiptId ?? null,
          ],
        );
      }

      await client.query(
        `INSERT INTO public.crm_audit_events
           (org_id, actor_kind, actor_id, source_kind, object_slug, record_id, action, field_changes_json, ledger_receipt_id)
         VALUES ($1, $2, $3, $4, 'agent_proposal', $5, $6, $7::jsonb, $8)`,
        [
          ctx.orgId,
          ctx.actorKind,
          ctx.actorId,
          ctx.sourceKind,
          proposalId,
          `agent_proposal.${opts.status}`,
          JSON.stringify({
            intent: row.intent,
            kind: row.kind,
            decline_reason: opts.declineReason ?? null,
            failure_reason: opts.failureReason ?? null,
            execution_effect: opts.executionResult ?? null,
            execution_result: opts.executionResult ?? null,
            ledger_action_id: opts.ledgerActionId ?? null,
          }),
          opts.ledgerReceiptId ?? null,
        ],
      );

      return row;
    });
  }

  /**
   * Executes an internal DB-only agent proposal (claim `FOR UPDATE`, domain mutation,
   * `'executed'` status update with `execution_effect`, activity note, and audit event)
   * inside ONE single atomic PostgreSQL transaction.
   */
  async executeInternalAgentProposalTx<
    T extends { effect: Record<string, unknown>; activitySummary: string },
  >(
    ctx: ActorContext,
    proposalId: string,
    opts: {
      ledgerActionId?: string | null;
      ledgerReceiptPending?: boolean;
      runMutation: (lockedProposal: Record<string, unknown>, client: PoolClient) => Promise<T>;
      beforeCommit?: (args: {
        proposal: Record<string, unknown>;
        result: T;
        client: PoolClient;
      }) => Promise<void> | void;
    },
  ): Promise<InternalProposalAtomicExecutionResult<T>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const lockedRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_agent_proposals WHERE id = $1 FOR UPDATE`,
        [proposalId],
      );
      const locked = lockedRes.rows[0];
      if (!locked) {
        throw new CrmDomainError(404, 'PROPOSAL_NOT_FOUND', `Agent proposal '${proposalId}' not found`);
      }
      if (locked.status === 'expired') {
        throw new CrmDomainError(409, 'PROPOSAL_EXPIRED', 'This suggestion expired. Refresh to review the latest reply.');
      }
      if (locked.status !== 'pending') {
        throw new CrmDomainError(
          409,
          'PROPOSAL_ALREADY_DECIDED',
          'This proposal already has a decision. Refresh to review it.',
        );
      }

      const result = await opts.runMutation(locked, client);

      const payloadPatch: Record<string, unknown> = {
        execution_effect: result.effect,
        execution_result: result.effect,
      };
      if (opts.ledgerReceiptPending) {
        payloadPatch.ledger_receipt_pending = true;
      }

      const updatedRes = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_agent_proposals
         SET status = 'executed',
             ledger_action_id = COALESCE($2, ledger_action_id),
             payload_json = COALESCE(payload_json, '{}'::jsonb) || $3::jsonb,
             decided_by = $4,
             decided_at = now(),
             updated_at = now()
         WHERE id = $1 AND status = 'pending'
         RETURNING *`,
        [proposalId, opts.ledgerActionId ?? null, JSON.stringify(payloadPatch), ctx.actorId],
      );
      const row = updatedRes.rows[0];
      if (!row) {
        throw new CrmDomainError(
          409,
          'PROPOSAL_ALREADY_DECIDED',
          'This proposal already has a decision. Refresh to review it.',
        );
      }

      if (result.activitySummary) {
        await client.query(
          `INSERT INTO public.crm_activities
             (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, ledger_action_id, ledger_receipt_id)
           VALUES ($1, $2, $3, 'note', $4, $5, $6, $7, NULL)`,
          [
            ctx.orgId,
            String(row.object_slug),
            String(row.record_id),
            result.activitySummary,
            ctx.actorKind,
            ctx.actorId,
            opts.ledgerActionId ?? null,
          ],
        );
      }

      const lifecycleAuditBase = JSON.stringify({
        intent: row.intent,
        kind: row.kind,
        decline_reason: null,
        failure_reason: null,
        execution_effect: null,
        execution_result: null,
        ledger_action_id: opts.ledgerActionId ?? null,
      });
      const executedAuditPayload = JSON.stringify({
        intent: row.intent,
        kind: row.kind,
        decline_reason: null,
        failure_reason: null,
        execution_effect: result.effect,
        execution_result: result.effect,
        ledger_action_id: opts.ledgerActionId ?? null,
        ledger_receipt_pending: Boolean(opts.ledgerReceiptPending),
      });

      await client.query(
        `INSERT INTO public.crm_audit_events
           (org_id, actor_kind, actor_id, source_kind, object_slug, record_id, action, field_changes_json, ledger_receipt_id)
         VALUES
           ($1, $2, $3, $4, 'agent_proposal', $5, 'agent_proposal.approved', $6::jsonb, NULL),
           ($1, $2, $3, $4, 'agent_proposal', $5, 'agent_proposal.executing', $6::jsonb, NULL),
           ($1, $2, $3, $4, 'agent_proposal', $5, 'agent_proposal.executed', $7::jsonb, NULL)`,
        [
          ctx.orgId,
          ctx.actorKind,
          ctx.actorId,
          ctx.sourceKind,
          proposalId,
          lifecycleAuditBase,
          executedAuditPayload,
        ],
      );

      if (opts.beforeCommit) {
        await opts.beforeCommit({ proposal: row, result, client });
      }

      return { proposal: row, result };
    });
  }

  /**
   * Post-commit best-effort reconciliation attaching an Action Ledger receipt onto an
   * already-committed `'executed'` internal proposal, or flagging `ledger_receipt_pending`
   * without rolling back or duplicating the committed domain mutation.
   */
  async reconcileExecutedProposalLedgerReceipt(
    ctx: ActorContext,
    proposalId: string,
    opts: { ledgerReceiptId?: string | null; error?: string | null },
  ): Promise<Record<string, unknown> | null> {
    const nowIso = new Date().toISOString();
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      if (opts.ledgerReceiptId?.trim()) {
        const receiptId = opts.ledgerReceiptId.trim();
        const res = await client.query<Record<string, unknown>>(
          `UPDATE public.crm_agent_proposals
           SET ledger_receipt_id = $2,
               payload_json = (COALESCE(payload_json, '{}'::jsonb) - 'ledger_receipt_pending' - 'ledger_receipt_error' - 'ledger_receipt_failed_at')
                              || jsonb_build_object('ledger_receipt_reconciled_at', $3::text),
               updated_at = now()
           WHERE id = $1 AND status = 'executed'
           RETURNING *`,
          [proposalId, receiptId, nowIso],
        );
        return res.rows[0] ?? null;
      }
      const errText = (opts.error ?? 'LEDGER_RECEIPT_UNCONFIRMED').slice(0, 500);
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_agent_proposals
         SET payload_json = COALESCE(payload_json, '{}'::jsonb)
                            || jsonb_build_object(
                              'ledger_receipt_pending', true,
                              'ledger_receipt_error', $2::text,
                              'ledger_receipt_failed_at', $3::text
                            ),
             updated_at = now()
         WHERE id = $1 AND status = 'executed'
         RETURNING *`,
        [proposalId, errText, nowIso],
      );
      return res.rows[0] ?? null;
    });
  }

  /**
   * Lists external-effect proposals stranded in `status = 'executing'` past the stale lease threshold
   * so ops health and reconciliation tooling can surface and recover them cleanly.
   */
  async listStaleExecutingProposals(
    ctx: ActorContext,
    opts: { staleThresholdMs?: number; now?: Date; limit?: number } = {},
  ): Promise<StaleExecutingProposalItem[]> {
    const staleMs =
      typeof opts.staleThresholdMs === 'number' && Number.isFinite(opts.staleThresholdMs) && opts.staleThresholdMs >= 0
        ? Math.min(86_400_000, Math.trunc(opts.staleThresholdMs))
        : DEFAULT_STALE_PROPOSAL_EXECUTING_MS;
    const limit = Math.max(1, Math.min(200, Math.trunc(opts.limit ?? 50)));
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();
    const staleSeconds = staleMs / 1000;

    const res = await withOrgReadQuery<{
      id: string;
      kind: string;
      intent: string;
      object_slug: string;
      record_id: string;
      ledger_action_id: string | null;
      decided_by: string | null;
      effective_started_at: Date | string;
      updated_at: Date | string;
      age_seconds: number;
    }>(
      this.pool,
      ctx.orgId,
      `WITH executing_rows AS (
         SELECT
           id,
           kind,
           intent,
           object_slug,
           record_id,
           ledger_action_id,
           decided_by,
           CASE
             WHEN (payload_json->>'execution_started_at') ~ '^\\d{4}-\\d{2}-\\d{2}T'
               THEN (payload_json->>'execution_started_at')::timestamptz
             ELSE updated_at
           END AS effective_started_at,
           updated_at
         FROM public.crm_agent_proposals
         WHERE status = 'executing'
       )
       SELECT
         id,
         kind,
         intent,
         object_slug,
         record_id,
         ledger_action_id,
         decided_by,
         effective_started_at,
         updated_at,
         GREATEST(0, FLOOR(EXTRACT(EPOCH FROM ($1::timestamptz - effective_started_at))))::int AS age_seconds
       FROM executing_rows
       WHERE effective_started_at <= ($1::timestamptz - make_interval(secs => $2::double precision))
       ORDER BY effective_started_at ASC, id ASC
       LIMIT $3`,
      [nowIso, staleSeconds, limit],
    );

    return res.rows.map((row) => ({
      proposal_id: String(row.id),
      kind: String(row.kind),
      intent: String(row.intent),
      object_slug: String(row.object_slug),
      record_id: String(row.record_id),
      ledger_action_id: row.ledger_action_id ? String(row.ledger_action_id) : null,
      decided_by: row.decided_by ? String(row.decided_by) : null,
      execution_started_at:
        row.effective_started_at instanceof Date
          ? row.effective_started_at.toISOString()
          : new Date(String(row.effective_started_at)).toISOString(),
      updated_at:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : new Date(String(row.updated_at)).toISOString(),
      age_seconds: Number(row.age_seconds ?? 0),
      recommended_action:
        row.kind === 'reply_response'
          ? 'Verify outbound provider logs, then reconcile to delivery_uncertain, executed, or failed.'
          : 'Inspect domain record state, then reconcile stranded executing proposal.',
    }));
  }

  /**
   * Transitions a stale `'executing'` proposal to a terminal or operator-reconciled state
   * (`'delivery_uncertain'`, `'failed'`, or `'executed'`) under a `FOR UPDATE` row lock.
   */
  async reconcileStaleExecutingProposal(
    ctx: ActorContext,
    proposalId: string,
    opts: {
      resolution?: 'delivery_uncertain' | 'failed' | 'executed';
      reason: string;
      executionEffect?: Record<string, unknown> | null;
      ledgerReceiptId?: string | null;
      staleThresholdMs?: number;
      now?: Date;
    },
  ): Promise<{ alreadyResolved: boolean; proposal: Record<string, unknown> }> {
    const resolution = opts.resolution ?? 'delivery_uncertain';
    const staleMs =
      typeof opts.staleThresholdMs === 'number' && Number.isFinite(opts.staleThresholdMs) && opts.staleThresholdMs >= 0
        ? Math.min(86_400_000, Math.trunc(opts.staleThresholdMs))
        : DEFAULT_STALE_PROPOSAL_EXECUTING_MS;
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const lockedRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_agent_proposals WHERE id = $1 FOR UPDATE`,
        [proposalId],
      );
      const locked = lockedRes.rows[0];
      if (!locked) {
        throw new CrmDomainError(404, 'PROPOSAL_NOT_FOUND', `Agent proposal '${proposalId}' not found`);
      }
      if (locked.status !== 'executing') {
        return { alreadyResolved: true, proposal: locked };
      }

      const payload = (locked.payload_json ?? {}) as Record<string, unknown>;
      const rawStarted =
        typeof payload.execution_started_at === 'string' && payload.execution_started_at.trim()
          ? payload.execution_started_at
          : String(locked.updated_at ?? '');
      const startedMs = Date.parse(rawStarted);
      if (Number.isFinite(startedMs) && now.getTime() - startedMs < staleMs) {
        throw new CrmDomainError(
          409,
          'PROPOSAL_EXECUTION_IN_FLIGHT',
          `Proposal '${proposalId}' is actively executing and has not exceeded the stale lease threshold.`,
        );
      }

      const patch: Record<string, unknown> = {
        reconciled_from_stale_executing: true,
        reconciled_at: nowIso,
        reconciled_by: ctx.actorId,
        reconciled_reason: opts.reason.slice(0, 500),
      };
      if (resolution !== 'executed') {
        patch.failure_reason = opts.reason.slice(0, 500);
      }
      if (opts.executionEffect) {
        patch.execution_effect = opts.executionEffect;
        patch.execution_result = opts.executionEffect;
      }

      const updRes = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_agent_proposals
         SET status = $2,
             decline_reason = CASE WHEN $2 = 'executed' THEN decline_reason ELSE COALESCE($3, decline_reason) END,
             ledger_receipt_id = COALESCE($4, ledger_receipt_id),
             payload_json = COALESCE(payload_json, '{}'::jsonb) || $5::jsonb,
             updated_at = now()
         WHERE id = $1 AND status = 'executing'
         RETURNING *`,
        [
          proposalId,
          resolution,
          resolution === 'executed' ? null : opts.reason.slice(0, 500),
          opts.ledgerReceiptId ?? null,
          JSON.stringify(patch),
        ],
      );
      const updated = updRes.rows[0]!;

      await client.query(
        `INSERT INTO public.crm_audit_events
           (org_id, actor_kind, actor_id, source_kind, object_slug, record_id, action, field_changes_json, ledger_receipt_id)
         VALUES ($1, $2, $3, $4, 'agent_proposal', $5, 'agent_proposal.stale_executing_reconciled', $6::jsonb, $7)`,
        [
          ctx.orgId,
          ctx.actorKind,
          ctx.actorId,
          ctx.sourceKind,
          proposalId,
          JSON.stringify({
            from_status: 'executing',
            to_status: resolution,
            reason: opts.reason.slice(0, 500),
            execution_effect: opts.executionEffect ?? null,
            ledger_action_id: updated.ledger_action_id ?? null,
          }),
          opts.ledgerReceiptId ?? null,
        ],
      );

      return { alreadyResolved: false, proposal: updated };
    });
  }

  async attachApprovedCadenceProposalAction(
    ctx: ActorContext,
    proposalId: string,
    ledgerActionId: string,
  ): Promise<Record<string, unknown> | null> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_agent_proposals
         SET ledger_action_id = $2,
             updated_at = now()
         WHERE id = $1
           AND kind = 'cadence_send'
           AND status = 'approved'
           AND decided_by = $3
           AND ledger_action_id IS NULL
         RETURNING *`,
        [proposalId, ledgerActionId, ctx.actorId],
      );
      return res.rows[0] ?? null;
    });
  }

  async revertApprovedCadenceProposalToPending(
    ctx: ActorContext,
    proposalId: string,
    ledgerActionId?: string | null,
  ): Promise<Record<string, unknown> | null> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_agent_proposals
         SET status = 'pending',
             decided_by = NULL,
             decided_at = NULL,
             ledger_action_id = NULL,
             updated_at = now()
         WHERE id = $1
           AND kind = 'cadence_send'
           AND status = 'approved'
           AND decided_by = $3
           AND ledger_action_id IS NOT DISTINCT FROM $2
         RETURNING *`,
        [proposalId, ledgerActionId ?? null, ctx.actorId],
      );
      return res.rows[0] ?? null;
    });
  }

  async expireAgentProposal(
    ctx: ActorContext,
    proposalId: string,
    opts: { declineReason?: string | null; allowedStatuses?: ReadonlyArray<'pending' | 'approved'> } = {},
  ): Promise<Record<string, unknown> | null> {
    const allowed = opts.allowedStatuses ?? ['pending', 'approved'];
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_agent_proposals
         SET status = 'expired',
             decline_reason = COALESCE($2, decline_reason),
             updated_at = now()
         WHERE id = $1
           AND status = ANY($3::text[])
         RETURNING *`,
        [proposalId, opts.declineReason ?? null, [...allowed]],
      );
      return res.rows[0] ?? null;
    });
  }

  /**
   * Immediately enforces unsubscribe/opt-out compliance:
   * flips person.consent_state = 'withdrawn', halts any active cadences for that person,
   * suppresses all email identities, and writes an immutable audit event — zero human lag.
   */
  async enforceOptOutCompliance(
    ctx: ActorContext,
    personId: string,
    opts: { reason: string; dealId?: string | null; extraEmails?: readonly string[] },
  ): Promise<{ personUpdated: boolean; stoppedCadenceIds: string[] }> {
    return withOrgTx(this.pool, ctx.orgId, client => withdrawConsent(client, ctx, personId, opts));
  }

  /**
   * Persists an explicit address-level unsubscribe suppression in `public.crm_email_suppressions`
   * even when the sender email does not uniquely resolve to a CRM contact.
   */
  async suppressInboundUnsubscribeAddress(
    ctx: ActorContext,
    email: string,
    opts: { sourcePersonId?: string | null; provenance?: string } = {},
  ): Promise<{ emailNorm: string | null; suppressed: boolean }> {
    const emailNorm = normalizeEmail(email);
    if (!emailNorm) return { emailNorm: null, suppressed: false };
    const count = await withOrgTx(this.pool, ctx.orgId, (client) =>
      recordEmailSuppressionsTx(client, ctx.orgId, [
        {
          email: emailNorm,
          reason: 'unsubscribe',
          sourcePersonId: opts.sourcePersonId ?? null,
          provenance: opts.provenance ?? 'inbound_unsubscribe',
        },
      ]),
    );
    return { emailNorm, suppressed: count > 0 };
  }

  /**
   * Resolves a contact by primary or secondary email identity + their most recent open deal
   * for inbound reply classification.
   */
  async resolveContactAndOpenDealByEmail(
    ctx: ActorContext,
    email: string,
  ): Promise<{
    person: Record<string, unknown> | null;
    deal: Record<string, unknown> | null;
    identityResolution: 'resolved' | 'ambiguous' | 'unresolved';
    ambiguousPersonIds: string[];
  }> {
    const emailNorm = normalizeEmail(email) ?? email.trim().toLowerCase();
    const res = await withOrgReadQuery<{
      payload: {
        person: Record<string, unknown> | null;
        deal: Record<string, unknown> | null;
        matched_person_ids?: string[] | null;
      };
    }>(
      this.pool,
      ctx.orgId,
      `WITH targets AS (
         SELECT $1::text AS email_norm
       ),
       matches AS (
         ${buildCanonicalEmailIdentityMatchesSql('targets', '$2', '$3')}
       ),
       matched_ids AS (
         SELECT DISTINCT person_id FROM matches ORDER BY person_id ASC
       ),
       p AS (
         SELECT cp.*
         FROM public.crm_people cp
         WHERE cp.id = (SELECT person_id FROM matched_ids LIMIT 1)
           AND (SELECT count(*) FROM matched_ids) = 1
           AND cp.archived_at IS NULL
         LIMIT 1
       ),
       d AS (
         SELECT d.*
         FROM public.crm_deals d
         JOIN p ON true
         WHERE d.archived_at IS NULL
           AND d.status = 'open'
           AND (
             d.primary_person_id = p.id
             OR (p.company_id IS NOT NULL AND d.company_id = p.company_id)
             OR EXISTS (
               SELECT 1 FROM public.crm_record_links l
               WHERE l.org_id = d.org_id
                 AND (
                   (l.source_object_slug = 'deal' AND l.source_record_id = d.id AND l.target_object_slug = 'person' AND l.target_record_id = p.id)
                   OR (l.target_object_slug = 'deal' AND l.target_record_id = d.id AND l.source_object_slug = 'person' AND l.source_record_id = p.id)
                 )
             )
           )
         ORDER BY d.updated_at DESC
         LIMIT 1
       )
       SELECT jsonb_build_object(
         'person', (SELECT row_to_json(p) FROM p LIMIT 1),
         'deal', (SELECT row_to_json(d) FROM d LIMIT 1),
         'matched_person_ids', COALESCE((SELECT jsonb_agg(person_id ORDER BY person_id ASC) FROM matched_ids), '[]'::jsonb)
       ) AS payload`,
      [emailNorm, LEGACY_CUSTOM_FIELD_EMAIL_KEYS, ctx.orgId],
    );
    const out = res.rows[0]?.payload;
    const matchedIds = Array.isArray(out?.matched_person_ids)
      ? out.matched_person_ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : null;
    if (matchedIds && matchedIds.length > 1) {
      return {
        person: null,
        deal: null,
        identityResolution: 'ambiguous',
        ambiguousPersonIds: matchedIds,
      };
    }
    const person = out?.person ?? null;
    const deal = out?.deal ?? null;
    return {
      person,
      deal,
      identityResolution: person ? 'resolved' : 'unresolved',
      ambiguousPersonIds: [],
    };
  }
}
