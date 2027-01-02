import type { Pool } from 'pg';
import { withOrgReadQuery } from '../pool.js';
import type { ActorContext } from '../repository.js';
import { fiscalQuarterRange } from '../revenue.js';

interface AttributionRecord {
  id: string;
  custom_fields: Record<string, unknown>;
}

export interface OriginBucketSourceData {
  fx: Array<{ from_currency: string; to_currency: string; rate_micros: number }>;
  people: Array<AttributionRecord & { company_id: string | null; created_at: string }>;
  companies: Array<AttributionRecord & { name: string }>;
  deals: Array<AttributionRecord & {
    title: string;
    status: 'open' | 'won' | 'lost';
    forecast_category: string | null;
    amount_cents: number;
    currency: string;
    company_id: string | null;
    primary_person_id: string | null;
    created_at: string;
    updated_at: string;
  }>;
}

/**
 * 1-RTT Website Capture, Intent Signal & Booking Funnel summary under FORCE RLS.
 * Powers the `/reports` Live Intent & Funnel Attribution dashboard.
 */
export async function getWebsiteFunnelAnalytics(
  pool: Pool,
  ctx: ActorContext,
): Promise<{
  active_forms: number;
  active_trackers: number;
  active_booking_links: number;
  form_and_portal_views: number;
  bookings_confirmed: number;
  hot_intent_signals: number;
  qualified_web_leads: number;
  grade_a_leads: number;
  recent_signals: Array<{
    id: string;
    object_slug: string;
    record_id: string;
    summary: string;
    source: 'web_tracker' | 'web_form';
    grade: string | null;
    gtm_tier: 'tier_1' | 'tier_2' | 'tier_3' | null;
    score: number | null;
    signals: string[];
    viewed_paths: string[];
    skipped_paths: string[];
    stuck_signal: string | null;
    self_reported_source: string | null;
    utm_source: string | null;
    created_at: string;
  }>;
  self_reported_sources: Array<{
    bucket: string;
    count: number;
    tier_1_count: number;
  }>;
  top_forms: Array<{
    id: string;
    slug: string;
    title: string;
    mode: 'lead_form' | 'site_tracker' | 'booking_link';
    access_count: number;
    last_accessed_at: string | null;
  }>;
}> {
  const res = await withOrgReadQuery<{
    payload: {
      active_forms: number;
      active_trackers: number;
      active_booking_links: number;
      form_and_portal_views: number;
      bookings_confirmed: number;
      hot_intent_signals: number;
      qualified_web_leads: number;
      grade_a_leads: number;
      recent_signals: Array<{
        id: string;
        object_slug: string;
        record_id: string;
        summary: string;
        source: 'web_tracker' | 'web_form';
        grade: string | null;
        gtm_tier: 'tier_1' | 'tier_2' | 'tier_3' | null;
        score: number | null;
        signals: string[];
        viewed_paths: string[];
        skipped_paths: string[];
        stuck_signal: string | null;
        self_reported_source: string | null;
        utm_source: string | null;
        created_at: string;
      }>;
      self_reported_sources: Array<{
        bucket: string;
        count: number;
        tier_1_count: number;
      }>;
      top_forms: Array<{
        id: string;
        slug: string;
        title: string;
        mode: 'lead_form' | 'site_tracker' | 'booking_link';
        access_count: number;
        last_accessed_at: string | null;
      }>;
    };
  }>(
    pool,
    ctx.orgId,
    `SELECT jsonb_build_object(
       'active_forms', (
         SELECT COUNT(*)::int FROM public.crm_portal_tokens
         WHERE kind = 'lead_form' AND revoked_at IS NULL
           AND COALESCE(config_json->>'mode', 'lead_form') <> 'site_tracker'
       ),
       'active_trackers', (
         SELECT COUNT(*)::int FROM public.crm_portal_tokens
         WHERE kind = 'lead_form' AND revoked_at IS NULL
           AND config_json->>'mode' = 'site_tracker'
       ),
       'active_booking_links', (
         SELECT COUNT(*)::int FROM public.crm_portal_tokens
         WHERE kind = 'booking_link' AND revoked_at IS NULL
       ),
       'form_and_portal_views', COALESCE((
         SELECT SUM(access_count)::int FROM public.crm_portal_tokens
         WHERE kind IN ('lead_form', 'booking_link')
       ), 0),
       'bookings_confirmed', (
         SELECT COUNT(*)::int FROM public.crm_bookings
         WHERE status = 'confirmed'
       ),
       'hot_intent_signals', (
         SELECT COUNT(*)::int FROM public.crm_account_memories
         WHERE category = 'enrichment' AND details_json->>'source' = 'web_tracker'
       ),
       'qualified_web_leads', (
         SELECT COUNT(*)::int FROM public.crm_account_memories
         WHERE category = 'enrichment' AND details_json ? 'form_slug'
       ),
       'grade_a_leads', (
         SELECT COUNT(*)::int FROM public.crm_account_memories
         WHERE category = 'enrichment' AND details_json ? 'form_slug' AND details_json->>'grade' = 'A'
       ),
       'recent_signals', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'id', m.id,
           'object_slug', m.object_slug,
           'record_id', m.record_id,
           'summary', m.summary,
           'source', CASE WHEN m.details_json->>'source' = 'web_tracker' THEN 'web_tracker' ELSE 'web_form' END,
           'grade', m.details_json->>'grade',
           'gtm_tier', CASE
             WHEN m.details_json->>'gtm_tier' IN ('tier_1', 'tier_2', 'tier_3') THEN m.details_json->>'gtm_tier'
             WHEN m.details_json->>'grade' = 'A' THEN 'tier_1'
             WHEN m.details_json->>'grade' = 'B' THEN 'tier_2'
             ELSE NULL
           END,
           'score', CASE WHEN (m.details_json->>'score') ~ '^[0-9]+$' THEN (m.details_json->>'score')::int ELSE NULL END,
           'signals', COALESCE(m.details_json->'signals', '[]'::jsonb),
           'viewed_paths', COALESCE(m.details_json->'paths', '[]'::jsonb),
           'skipped_paths', COALESCE(m.details_json->'skipped_paths', '[]'::jsonb),
           'stuck_signal', m.details_json->>'stuck_signal',
           'self_reported_source', m.details_json->>'self_reported_source',
           'utm_source', m.details_json->>'utm_source',
           'created_at', m.created_at
         ) ORDER BY m.created_at DESC)
         FROM (
           SELECT id, object_slug, record_id, summary, details_json, created_at
           FROM public.crm_account_memories
           WHERE category = 'enrichment'
             AND (details_json->>'source' = 'web_tracker' OR details_json ? 'form_slug')
           ORDER BY created_at DESC
           LIMIT 10
         ) m
       ), '[]'::jsonb),
       'self_reported_sources', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'bucket', s.bucket,
           'count', s.cnt,
           'tier_1_count', s.t1_cnt
         ) ORDER BY s.cnt DESC, s.bucket ASC)
         FROM (
           SELECT
             COALESCE(NULLIF(details_json->>'self_reported_bucket', ''), NULLIF(details_json->>'self_reported_source', '')) AS bucket,
             COUNT(*)::int AS cnt,
             COUNT(*) FILTER (WHERE details_json->>'gtm_tier' = 'tier_1' OR details_json->>'grade' = 'A')::int AS t1_cnt
           FROM public.crm_account_memories
           WHERE category = 'enrichment'
             AND COALESCE(NULLIF(details_json->>'self_reported_bucket', ''), NULLIF(details_json->>'self_reported_source', '')) IS NOT NULL
           GROUP BY 1
           ORDER BY 2 DESC, 1 ASC
           LIMIT 8
         ) s
       ), '[]'::jsonb),
       'top_forms', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'id', p.id,
           'slug', COALESCE(p.slug, p.kind),
           'title', COALESCE(NULLIF(p.config_json->>'title', ''), NULLIF(p.config_json->>'site_name', ''), p.slug, p.kind),
           'mode', CASE
             WHEN p.kind = 'booking_link' THEN 'booking_link'
             WHEN p.config_json->>'mode' = 'site_tracker' THEN 'site_tracker'
             ELSE 'lead_form'
           END,
           'access_count', p.access_count,
           'last_accessed_at', p.last_accessed_at
         ) ORDER BY p.access_count DESC, p.created_at DESC)
         FROM (
           SELECT id, kind, slug, config_json, access_count, last_accessed_at, created_at
           FROM public.crm_portal_tokens
           WHERE kind IN ('lead_form', 'booking_link') AND revoked_at IS NULL
           ORDER BY access_count DESC, created_at DESC
           LIMIT 8
         ) p
       ), '[]'::jsonb)
     ) AS payload`,
  );
  return res.rows[0]!.payload;
}

/** Reads companies, deals, and recurring line-item values in 1-RTT under FORCE RLS for SaaS Renewal & Expansion Radar. */
export async function getRenewalRadarSourceData(
  pool: Pool,
  ctx: ActorContext,
): Promise<{
  source_incomplete: boolean;
  companies: Array<{
    id: string;
    name: string;
    domain_norm: string | null;
    currency: string | null;
    arr_cents: number;
    owner_id: string | null;
    lifecycle_stage: string;
    custom_fields: Record<string, unknown>;
    updated_at: string;
  }>;
  deals: Array<{
    id: string;
    title: string;
    stage_slug: string;
    status: 'open' | 'won' | 'lost';
    currency: string | null;
    amount_cents: number;
    recurring_arr_cents: number | null;
    one_time_cents: number | null;
    line_item_count: number;
    close_date: string | null;
    won_at: string | null;
    company_id: string | null;
    primary_person_id: string | null;
    owner_id: string | null;
    subscription_contract_id: string | null;
    custom_fields: Record<string, unknown>;
    updated_at: string;
  }>;
}> {
  const companyLimit = 200;
  const dealLimit = 300;
  const res = await withOrgReadQuery<{
    payload: {
      companies: Array<{
        id: string;
        name: string;
        domain_norm: string | null;
        currency: string | null;
        arr_cents: number;
        owner_id: string | null;
        lifecycle_stage: string;
        custom_fields: Record<string, unknown>;
        updated_at: string;
      }>;
      deals: Array<{
        id: string;
        title: string;
        stage_slug: string;
        status: 'open' | 'won' | 'lost';
        currency: string | null;
        amount_cents: number;
        recurring_arr_cents: number | null;
        one_time_cents: number | null;
        line_item_count: number;
        close_date: string | null;
        won_at: string | null;
        company_id: string | null;
        primary_person_id: string | null;
        owner_id: string | null;
        subscription_contract_id: string | null;
        custom_fields: Record<string, unknown>;
        updated_at: string;
      }>;
    };
  }>(
    pool,
    ctx.orgId,
    `SELECT jsonb_build_object(
       'companies', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'id', c.id,
           'name', c.name,
           'domain_norm', c.domain_norm,
           'currency', c.currency,
           'arr_cents', COALESCE(c.arr_cents, 0)::bigint,
           'owner_id', c.owner_id,
           'lifecycle_stage', c.lifecycle_stage,
           'custom_fields', COALESCE(c.custom_fields, '{}'::jsonb),
           'updated_at', c.updated_at
         ) ORDER BY COALESCE(c.arr_cents, 0) DESC, c.updated_at DESC, c.id)
         FROM (
           SELECT id, name, domain_norm, currency, arr_cents, owner_id, lifecycle_stage, custom_fields, updated_at
           FROM public.crm_companies
           WHERE archived_at IS NULL
           ORDER BY COALESCE(arr_cents, 0) DESC, updated_at DESC, id
           LIMIT $1
         ) c
       ), '[]'::jsonb),
       'deals', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'id', d.id,
           'title', d.title,
           'stage_slug', d.stage_slug,
           'status', d.status,
           'currency', d.currency,
           'amount_cents', COALESCE(d.amount_cents, 0)::bigint,
           'recurring_arr_cents', CASE WHEN li.deal_id IS NOT NULL THEN COALESCE(li.recurring_arr_cents, 0)::bigint ELSE NULL END,
           'one_time_cents', CASE WHEN li.deal_id IS NOT NULL THEN COALESCE(li.one_time_cents, 0)::bigint ELSE NULL END,
           'line_item_count', COALESCE(li.line_item_count, 0),
           'close_date', d.close_date,
           'won_at', CASE WHEN d.won_at IS NOT NULL THEN to_char(d.won_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') ELSE NULL END,
           'company_id', d.company_id,
           'primary_person_id', d.primary_person_id,
           'owner_id', d.owner_id,
           'subscription_contract_id', d.subscription_contract_id,
           'custom_fields', COALESCE(d.custom_fields, '{}'::jsonb),
           'updated_at', d.updated_at
         ) ORDER BY d.updated_at DESC, d.id)
         FROM (
           SELECT id, org_id, title, stage_slug, status, currency, amount_cents, close_date, won_at, company_id, primary_person_id, owner_id, subscription_contract_id, custom_fields, updated_at
           FROM public.crm_deals
           WHERE archived_at IS NULL
           ORDER BY updated_at DESC, id
           LIMIT $2
         ) d
         LEFT JOIN LATERAL (
           SELECT
             deal_id,
             COUNT(*)::integer AS line_item_count,
             SUM(
               ROUND(
                 quantity * unit_price_cents * ((10000 - discount_bps) / 10000.0) *
                 CASE billing_interval WHEN 'monthly' THEN 12 WHEN 'annual' THEN 1 ELSE 0 END
               )
             )::bigint AS recurring_arr_cents,
             SUM(
               ROUND(
                 quantity * unit_price_cents * ((10000 - discount_bps) / 10000.0) *
                 CASE billing_interval WHEN 'one_time' THEN 1 ELSE 0 END
               )
             )::bigint AS one_time_cents
           FROM public.crm_deal_line_items
           WHERE org_id = d.org_id AND deal_id = d.id
           GROUP BY deal_id
         ) li ON true
       ), '[]'::jsonb)
     ) AS payload`,
    [companyLimit + 1, dealLimit + 1],
  );
  const { companies, deals } = res.rows[0]!.payload;
  return {
    source_incomplete: companies.length > companyLimit || deals.length > dealLimit,
    companies: companies.slice(0, companyLimit),
    deals: deals.slice(0, dealLimit),
  };
}

/** Read one consistent population. Project only attribution and revival fields, excluding full capture histories. */
export async function getGtmOriginBucketSourceData(
  pool: Pool,
  ctx: ActorContext,
): Promise<OriginBucketSourceData> {
  const res = await withOrgReadQuery<{ payload: OriginBucketSourceData }>(
    pool,
    ctx.orgId,
    `SELECT jsonb_build_object(
       'fx', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'from_currency', from_currency, 'to_currency', to_currency, 'rate_micros', rate_micros
         )) FROM public.crm_fx_rates
         WHERE from_currency = 'USD' OR to_currency = 'USD'
       ), '[]'::jsonb),
       'people', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'id', p.id, 'company_id', p.company_id, 'created_at', p.created_at,
           'custom_fields', jsonb_build_object(
             'origin_bucket', p.custom_fields->'origin_bucket', 'source_kind', p.custom_fields->'source_kind',
             'web_form_slug', p.custom_fields->'web_form_slug', 'estimator_slug', p.custom_fields->'estimator_slug',
             'tracker_slug', p.custom_fields->'tracker_slug', 'gtm_motion_lane', p.custom_fields->'gtm_motion_lane',
             'gtm_tier', p.custom_fields->'gtm_tier', 'gtm_promoted', p.custom_fields->'gtm_promoted',
             'first_seen_at', p.custom_fields->'first_seen_at'
           )
         )) FROM public.crm_people p WHERE p.archived_at IS NULL
       ), '[]'::jsonb),
       'companies', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'id', c.id, 'name', c.name,
           'custom_fields', jsonb_build_object(
             'origin_bucket', c.custom_fields->'origin_bucket', 'source_kind', c.custom_fields->'source_kind',
             'web_form_slug', c.custom_fields->'web_form_slug', 'estimator_slug', c.custom_fields->'estimator_slug',
             'tracker_slug', c.custom_fields->'tracker_slug', 'gtm_motion_lane', c.custom_fields->'gtm_motion_lane',
             'gtm_tier', c.custom_fields->'gtm_tier', 'first_seen_at', c.custom_fields->'first_seen_at'
           )
         )) FROM public.crm_companies c WHERE c.archived_at IS NULL
       ), '[]'::jsonb),
       'deals', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'id', d.id, 'title', d.title, 'status', d.status, 'forecast_category', d.forecast_category,
           'amount_cents', d.amount_cents, 'currency', d.currency, 'company_id', d.company_id,
           'primary_person_id', d.primary_person_id, 'created_at', d.created_at, 'updated_at', d.updated_at,
           'custom_fields', jsonb_build_object(
             'origin_bucket', d.custom_fields->'origin_bucket', 'source_kind', d.custom_fields->'source_kind',
             'web_form_slug', d.custom_fields->'web_form_slug', 'estimator_slug', d.custom_fields->'estimator_slug',
             'tracker_slug', d.custom_fields->'tracker_slug', 'time_in_motion_days', d.custom_fields->'time_in_motion_days',
             'outcome_recorded_at', d.custom_fields->'outcome_recorded_at', 'reason_for_loss', d.custom_fields->'reason_for_loss',
             'competitor', d.custom_fields->'competitor'
           )
         )) FROM public.crm_deals d WHERE d.archived_at IS NULL
       ), '[]'::jsonb)
     ) AS payload`,
  );
  return res.rows[0]!.payload;
}

/** Reads open deals and their linked person committee roles in 1-RTT under FORCE RLS for multi-threading risk alerts. */
export async function getDealThreadingSourceData(
  pool: Pool,
  ctx: ActorContext,
): Promise<
  Array<{
    id: string;
    title: string;
    stage_slug: string;
    amount_cents: number;
    currency: string;
    close_date: string | null;
    company_id: string | null;
    company_name: string | null;
    owner_id: string | null;
    primary_person_id: string | null;
    linked_people: Array<{ person_id: string; role: string | null }>;
  }>
> {
  const res = await withOrgReadQuery<{
    rows: Array<{
      id: string;
      title: string;
      stage_slug: string;
      amount_cents: number;
      currency: string;
      close_date: string | null;
      company_id: string | null;
      company_name: string | null;
      owner_id: string | null;
      primary_person_id: string | null;
      linked_people: Array<{ person_id: string; role: string | null }>;
    }>;
  }>(
    pool,
    ctx.orgId,
    `SELECT COALESCE(jsonb_agg(jsonb_build_object(
       'id', d.id,
       'title', d.title,
       'stage_slug', d.stage_slug,
       'amount_cents', COALESCE(d.amount_cents, 0)::bigint,
       'currency', COALESCE(d.currency, 'USD'),
       'close_date', d.close_date,
       'company_id', d.company_id,
       'company_name', c.name,
       'owner_id', d.owner_id,
       'primary_person_id', d.primary_person_id,
       'linked_people', COALESCE(lp.people, '[]'::jsonb)
     ) ORDER BY COALESCE(d.amount_cents, 0) DESC, d.updated_at DESC), '[]'::jsonb) AS rows
     FROM (
       SELECT id, title, stage_slug, amount_cents, currency, close_date, company_id, owner_id, primary_person_id, updated_at
       FROM public.crm_deals
       WHERE archived_at IS NULL
         AND status = 'open'
         AND stage_slug NOT IN ('closed_won', 'closed_lost')
       ORDER BY COALESCE(amount_cents, 0) DESC, updated_at DESC
       LIMIT 200
     ) d
     LEFT JOIN public.crm_companies c ON c.id = d.company_id AND c.archived_at IS NULL
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object(
         'person_id', CASE WHEN l.source_object_slug = 'person' THEN l.source_record_id ELSE l.target_record_id END,
         'role', l.role
       )) AS people
       FROM public.crm_record_links l
       WHERE (l.source_object_slug = 'deal' AND l.source_record_id = d.id AND l.target_object_slug = 'person')
          OR (l.target_object_slug = 'deal' AND l.target_record_id = d.id AND l.source_object_slug = 'person')
     ) lp ON true`,
  );
  return res.rows[0]?.rows ?? [];
}

/**
 * 1-RTT FORCE RLS lookup of commercial eligibility suppression signals per person:
 * existing customer status (company lifecycle_stage='customer', arr_cents > 0, or any won deal)
 * and open unresolved HIGH/URGENT Helpdesk escalations within the last 30 days.
 */
export async function getCommercialEligibilityFlags(
  pool: Pool,
  ctx: ActorContext,
  personIds: readonly string[],
): Promise<Record<string, { is_existing_customer: boolean; has_open_critical_support: boolean }>> {
  const cleanIds = Array.from(new Set(personIds.filter((id) => typeof id === 'string' && id.trim().length > 0)));
  if (cleanIds.length === 0) return {};
  const res = await withOrgReadQuery<{
    person_id: string;
    is_existing_customer: boolean;
    has_open_critical_support: boolean;
  }>(
    pool,
    ctx.orgId,
    `SELECT
       p.id AS person_id,
       (
         LOWER(COALESCE(c.lifecycle_stage, '')) = 'customer'
         OR COALESCE(c.arr_cents, 0) > 0
         OR EXISTS (
           SELECT 1 FROM public.crm_deals d
           WHERE d.archived_at IS NULL
             AND (d.status = 'won' OR d.stage_slug = 'closed_won')
             AND (d.primary_person_id = p.id OR (p.company_id IS NOT NULL AND d.company_id = p.company_id))
         )
       ) AS is_existing_customer,
       EXISTS (
         SELECT 1
         FROM public.crm_activities a
         LEFT JOIN LATERAL regexp_matches(
           CASE WHEN a.helpdesk_ticket_json IS NULL THEN a.summary END,
           '^Helpdesk \\[(low|normal|high|urgent)(?: · (open|escalated|resolved))?\\](?: #(.+))?', 'i'
         ) AS ticket(parts) ON true
         CROSS JOIN LATERAL (SELECT string_to_array(ticket.parts[3], ': ') AS fields) legacy
         WHERE a.kind = 'helpdesk_ticket'
           AND a.occurred_at >= now() - interval '30 days'
           AND (
             (a.object_slug = 'person' AND a.record_id = p.id)
             OR (p.company_id IS NOT NULL AND a.object_slug = 'company' AND a.record_id = p.company_id)
           )
         -- Only one separator identifies a legacy ticket. Ambiguous holds expire per activity.
         GROUP BY COALESCE(
           'ticket:' || (a.helpdesk_ticket_json->>'ticket_id'),
           CASE WHEN cardinality(legacy.fields) = 2 AND legacy.fields[1] <> '' AND legacy.fields[2] <> ''
             THEN 'ticket:' || legacy.fields[1] END,
           'activity:' || a.id::text
         )
         HAVING max(a.occurred_at) = max(a.occurred_at) FILTER (
           WHERE CASE
             WHEN a.helpdesk_ticket_json IS NOT NULL THEN
               a.helpdesk_ticket_json->>'priority' IN ('high', 'urgent')
               AND a.helpdesk_ticket_json->>'status' IS DISTINCT FROM 'resolved'
             WHEN ticket.parts IS NOT NULL THEN
               lower(ticket.parts[1]) IN ('high', 'urgent') AND lower(ticket.parts[2]) IS DISTINCT FROM 'resolved'
             ELSE a.summary ~* 'Helpdesk \\[(HIGH|URGENT)'
           END
         )
       ) AS has_open_critical_support
     FROM public.crm_people p
     LEFT JOIN public.crm_companies c ON c.id = p.company_id AND c.archived_at IS NULL
     WHERE p.id = ANY($1::uuid[]) AND p.archived_at IS NULL`,
    [cleanIds],
  );
  const out: Record<string, { is_existing_customer: boolean; has_open_critical_support: boolean }> = {};
  for (const row of res.rows) {
    out[row.person_id] = {
      is_existing_customer: Boolean(row.is_existing_customer),
      has_open_critical_support: Boolean(row.has_open_critical_support),
    };
  }
  return out;
}

// =========================================================================
// SEMANTIC LAYER V3 LIVE REVENUE ANALYTICS ROLLUP (POSTGRES 18 / DUCKDB)
// =========================================================================

export async function getRevenueAnalytics(
  pool: Pool,
  ctx: ActorContext,
  opts: { quarter?: string } = {},
): Promise<{
  group: 'crm_revenue';
  grain: { temporal: 'daily'; entity: 'merchant' };
  basis: 'business';
  period_scope: string;
  generatedAt: string;
  measures: {
    open_pipeline_cents: number | null;
    open_pipeline_currency: string | null;
    weighted_pipeline_cents: number | null;
    closed_won_revenue_cents: number | null;
    closed_won_currency: string | null;
    lifetime_closed_won_revenue_cents: number | null;
    lifetime_closed_won_currency: string | null;
    deals_created: number;
    deals_won: number;
    deals_lost: number;
    win_rate_bps: number | null;
    quotes_issued: number;
    quotes_accepted: number;
    quote_acceptance_rate_bps: number | null;
    bookings_confirmed: number;
  };
}> {
  const quarter = opts.quarter?.trim() || null;
  const range = quarter ? fiscalQuarterRange(quarter) : null;
  const res = await withOrgReadQuery<{
    open_pipeline_cents: string | null;
    open_pipeline_currency?: string | null;
    weighted_pipeline_cents: string | null;
    closed_won_revenue_cents: string | null;
    closed_won_currency?: string | null;
    lifetime_closed_won_revenue_cents?: string | null;
    lifetime_closed_won_currency?: string | null;
    deals_created: string;
    deals_won: string;
    deals_lost: string;
    quotes_issued: string;
    quotes_accepted: string;
    bookings_confirmed: string;
  }>(
    pool,
    ctx.orgId,
    range
      ? `SELECT
           d.open_pipeline_cents,
           d.open_pipeline_currency,
           d.weighted_pipeline_cents,
           d.closed_won_revenue_cents,
           d.closed_won_currency,
           d.lifetime_closed_won_revenue_cents,
           d.lifetime_closed_won_currency,
           d.deals_created,
           d.deals_won,
           d.deals_lost,
           q.issued AS quotes_issued,
           q.accepted AS quotes_accepted,
           b.cnt AS bookings_confirmed
         FROM (
           SELECT
             CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') <= 1
               THEN COALESCE(SUM(amount_cents) FILTER (WHERE status = 'open'), 0)::text
             END AS open_pipeline_cents,
             CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') = 1
               THEN MAX(currency) FILTER (WHERE status = 'open')
             END AS open_pipeline_currency,
             CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') <= 1
               THEN COALESCE(SUM(ROUND((amount_cents * probability_bps) / 10000.0)) FILTER (WHERE status = 'open'), 0)::text
             END AS weighted_pipeline_cents,
             CASE WHEN COUNT(DISTINCT currency) FILTER (
               WHERE status = 'won'
                 AND COALESCE((won_at AT TIME ZONE 'UTC')::date, close_date) BETWEEN $1::date AND $2::date
             ) <= 1
               THEN COALESCE(SUM(amount_cents) FILTER (
                 WHERE status = 'won'
                   AND COALESCE((won_at AT TIME ZONE 'UTC')::date, close_date) BETWEEN $1::date AND $2::date
               ), 0)::text
             END AS closed_won_revenue_cents,
             CASE WHEN COUNT(DISTINCT currency) FILTER (
               WHERE status = 'won'
                 AND COALESCE((won_at AT TIME ZONE 'UTC')::date, close_date) BETWEEN $1::date AND $2::date
             ) = 1
               THEN MAX(currency) FILTER (
                 WHERE status = 'won'
                   AND COALESCE((won_at AT TIME ZONE 'UTC')::date, close_date) BETWEEN $1::date AND $2::date
               )
             END AS closed_won_currency,
             CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'won') <= 1
               THEN COALESCE(SUM(amount_cents) FILTER (WHERE status = 'won'), 0)::text
             END AS lifetime_closed_won_revenue_cents,
             CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'won') = 1
               THEN MAX(currency) FILTER (WHERE status = 'won')
             END AS lifetime_closed_won_currency,
             COUNT(*)::text AS deals_created,
             COUNT(*) FILTER (WHERE status = 'won')::text AS deals_won,
             COUNT(*) FILTER (WHERE status = 'lost')::text AS deals_lost
           FROM public.crm_deals
           WHERE archived_at IS NULL
         ) d
         CROSS JOIN (
           SELECT
             COUNT(*) FILTER (WHERE status IN ('sent', 'accepted', 'expired'))::text AS issued,
             COUNT(*) FILTER (WHERE status = 'accepted')::text AS accepted
           FROM public.crm_quotes
         ) q
         CROSS JOIN (
           SELECT COUNT(*)::text AS cnt FROM public.crm_bookings WHERE status = 'confirmed'
         ) b`
      : `SELECT
           d.open_pipeline_cents,
           d.open_pipeline_currency,
           d.weighted_pipeline_cents,
           d.closed_won_revenue_cents,
           d.closed_won_currency,
           d.closed_won_revenue_cents AS lifetime_closed_won_revenue_cents,
           d.closed_won_currency AS lifetime_closed_won_currency,
           d.deals_created,
           d.deals_won,
           d.deals_lost,
           q.issued AS quotes_issued,
           q.accepted AS quotes_accepted,
           b.cnt AS bookings_confirmed
         FROM (
           SELECT
             CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') <= 1
               THEN COALESCE(SUM(amount_cents) FILTER (WHERE status = 'open'), 0)::text
             END AS open_pipeline_cents,
             CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') = 1
               THEN MAX(currency) FILTER (WHERE status = 'open')
             END AS open_pipeline_currency,
             CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') <= 1
               THEN COALESCE(SUM(ROUND((amount_cents * probability_bps) / 10000.0)) FILTER (WHERE status = 'open'), 0)::text
             END AS weighted_pipeline_cents,
             CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'won') <= 1
               THEN COALESCE(SUM(amount_cents) FILTER (WHERE status = 'won'), 0)::text
             END AS closed_won_revenue_cents,
             CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'won') = 1
               THEN MAX(currency) FILTER (WHERE status = 'won')
             END AS closed_won_currency,
             COUNT(*)::text AS deals_created,
             COUNT(*) FILTER (WHERE status = 'won')::text AS deals_won,
             COUNT(*) FILTER (WHERE status = 'lost')::text AS deals_lost
           FROM public.crm_deals
           WHERE archived_at IS NULL
         ) d
         CROSS JOIN (
           SELECT
             COUNT(*) FILTER (WHERE status IN ('sent', 'accepted', 'expired'))::text AS issued,
             COUNT(*) FILTER (WHERE status = 'accepted')::text AS accepted
           FROM public.crm_quotes
         ) q
         CROSS JOIN (
           SELECT COUNT(*)::text AS cnt FROM public.crm_bookings WHERE status = 'confirmed'
         ) b`,
    range ? [range.start, range.end] : undefined,
  );

  const row = res.rows[0]!;
  const won = Number(row.deals_won);
  const lost = Number(row.deals_lost);
  const closed = won + lost;
  const issued = Number(row.quotes_issued);
  const accepted = Number(row.quotes_accepted);
  const closedWonCents = row.closed_won_revenue_cents === null ? null : Number(row.closed_won_revenue_cents);
  const lifetimeClosedWonCents =
    row.lifetime_closed_won_revenue_cents !== undefined
      ? row.lifetime_closed_won_revenue_cents === null
        ? null
        : Number(row.lifetime_closed_won_revenue_cents)
      : closedWonCents;

  return {
    group: 'crm_revenue',
    grain: { temporal: 'daily', entity: 'merchant' },
    basis: 'business',
    period_scope: quarter ?? 'lifetime',
    generatedAt: new Date().toISOString(),
    measures: {
      open_pipeline_cents: row.open_pipeline_cents === null ? null : Number(row.open_pipeline_cents),
      open_pipeline_currency: row.open_pipeline_currency ?? null,
      weighted_pipeline_cents: row.weighted_pipeline_cents === null ? null : Number(row.weighted_pipeline_cents),
      closed_won_revenue_cents: closedWonCents,
      closed_won_currency: row.closed_won_currency ?? null,
      lifetime_closed_won_revenue_cents: lifetimeClosedWonCents,
      lifetime_closed_won_currency: row.lifetime_closed_won_currency ?? row.closed_won_currency ?? null,
      deals_created: Number(row.deals_created),
      deals_won: won,
      deals_lost: lost,
      win_rate_bps: closed > 0 ? Math.round((won * 10000) / closed) : null,
      quotes_issued: issued,
      quotes_accepted: accepted,
      quote_acceptance_rate_bps: issued > 0 ? Math.round((accepted * 10000) / issued) : null,
      bookings_confirmed: Number(row.bookings_confirmed ?? 0),
    },
  };
}
