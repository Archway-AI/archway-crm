import type { Pool } from 'pg';
import { withOrgReadQuery, withOrgWriteQuery } from '../pool.js';
import type { ActorContext } from '../repository.js';

/** Reads workspace white-label portal branding from crm_workspace_policies (`policy_key = 'portal_branding'`). */
export async function getPortalBranding(
  pool: Pool,
  orgId: string,
): Promise<{
  brand_name: string;
  logo_url: string;
  accent_color: string;
  support_email: string;
  footer_text: string;
}> {
  const defaults = {
    brand_name: 'Archway CRM',
    logo_url: '',
    accent_color: '#0f766e',
    support_email: '',
    footer_text: '',
  };
  const res = await withOrgReadQuery<{ policy_json: Record<string, unknown> }>(
    pool,
    orgId,
    `SELECT policy_json
     FROM public.crm_workspace_policies
     WHERE policy_key = 'portal_branding'
     LIMIT 1`,
  ).catch(() => ({ rows: [] as Array<{ policy_json: Record<string, unknown> }> }));
  const raw = res.rows[0]?.policy_json;
  if (!raw || typeof raw !== 'object') return defaults;
  return {
    brand_name: typeof raw.brand_name === 'string' && raw.brand_name.trim() ? raw.brand_name.trim() : defaults.brand_name,
    logo_url: typeof raw.logo_url === 'string' && /^https:\/\//i.test(raw.logo_url.trim()) ? raw.logo_url.trim() : '',
    accent_color:
      typeof raw.accent_color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.accent_color.trim())
        ? raw.accent_color.trim()
        : defaults.accent_color,
    support_email: typeof raw.support_email === 'string' ? raw.support_email.trim() : '',
    footer_text: typeof raw.footer_text === 'string' ? raw.footer_text.trim() : '',
  };
}

export async function upsertPortalBranding(
  pool: Pool,
  ctx: ActorContext,
  branding: {
    brand_name: string;
    logo_url?: string;
    accent_color: string;
    support_email?: string;
    footer_text?: string;
  },
): Promise<{
  brand_name: string;
  logo_url: string;
  accent_color: string;
  support_email: string;
  footer_text: string;
}> {
  const clean = {
    brand_name: branding.brand_name.trim() || 'Archway CRM',
    logo_url: branding.logo_url?.trim() ?? '',
    accent_color: branding.accent_color.trim() || '#0f766e',
    support_email: branding.support_email?.trim() ?? '',
    footer_text: branding.footer_text?.trim() ?? '',
  };
  await withOrgWriteQuery(
    pool,
    ctx.orgId,
    `INSERT INTO public.crm_workspace_policies (org_id, policy_key, policy_json, updated_by)
     VALUES ($1, 'portal_branding', $2::jsonb, $3)
     ON CONFLICT (org_id, policy_key) DO UPDATE SET
       policy_json = EXCLUDED.policy_json,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    [ctx.orgId, JSON.stringify(clean), ctx.actorId],
  );
  return clean;
}

/** Reads workspace 2026-2027 GTM ICP scoring & Speed-to-Lead policy from crm_workspace_policies. */
export async function getGtmScoringPolicy(
  pool: Pool,
  orgId: string,
): Promise<{
  tier1_min_score: number;
  tier2_min_score: number;
  work_email_bonus: number;
  senior_title_bonus: number;
  enterprise_budget_cents: number;
  enterprise_budget_bonus: number;
  target_industries: string[];
  target_industry_bonus: number;
  key_buyer_paths: string[];
  speed_to_lead_webhooks: boolean;
}> {
  const defaults = {
    tier1_min_score: 78,
    tier2_min_score: 58,
    work_email_bonus: 14,
    senior_title_bonus: 16,
    enterprise_budget_cents: 5_000_000,
    enterprise_budget_bonus: 18,
    target_industries: ['saas', 'software', 'ecommerce', 'agency', 'fintech'],
    target_industry_bonus: 10,
    key_buyer_paths: ['/pricing', '/security', '/demo', '/docs', '/case-studies'],
    speed_to_lead_webhooks: true,
  };
  const res = await withOrgReadQuery<{ policy_json: Record<string, unknown> }>(
    pool,
    orgId,
    `SELECT policy_json
     FROM public.crm_workspace_policies
     WHERE policy_key = 'gtm_scoring_rules'
     LIMIT 1`,
  ).catch(() => ({ rows: [] as Array<{ policy_json: Record<string, unknown> }> }));
  const raw = res.rows[0]?.policy_json;
  if (!raw || typeof raw !== 'object') return defaults;
  const cleanNum = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : fallback;
  const cleanStrList = (v: unknown, maxLen: number, fallback: string[]): string[] =>
    Array.isArray(v)
      ? v
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => x.trim())
          .slice(0, maxLen)
      : fallback;
  const tier1 = cleanNum(raw.tier1_min_score, 50, 99, defaults.tier1_min_score);
  const tier2 = Math.min(tier1 - 5, cleanNum(raw.tier2_min_score, 20, 95, defaults.tier2_min_score));
  return {
    tier1_min_score: tier1,
    tier2_min_score: tier2,
    work_email_bonus: cleanNum(raw.work_email_bonus, 0, 40, defaults.work_email_bonus),
    senior_title_bonus: cleanNum(raw.senior_title_bonus, 0, 40, defaults.senior_title_bonus),
    enterprise_budget_cents: cleanNum(raw.enterprise_budget_cents, 0, 100_000_000_00, defaults.enterprise_budget_cents),
    enterprise_budget_bonus: cleanNum(raw.enterprise_budget_bonus, 0, 40, defaults.enterprise_budget_bonus),
    target_industries: cleanStrList(raw.target_industries, 20, defaults.target_industries),
    target_industry_bonus: cleanNum(raw.target_industry_bonus, 0, 30, defaults.target_industry_bonus),
    key_buyer_paths: cleanStrList(raw.key_buyer_paths, 12, defaults.key_buyer_paths),
    speed_to_lead_webhooks: raw.speed_to_lead_webhooks !== false,
  };
}

export async function upsertGtmScoringPolicy(
  pool: Pool,
  ctx: ActorContext,
  policy: {
    tier1_min_score: number;
    tier2_min_score: number;
    work_email_bonus: number;
    senior_title_bonus: number;
    enterprise_budget_cents: number;
    enterprise_budget_bonus: number;
    target_industries: string[];
    target_industry_bonus: number;
    key_buyer_paths: string[];
    speed_to_lead_webhooks: boolean;
  },
): Promise<{
  tier1_min_score: number;
  tier2_min_score: number;
  work_email_bonus: number;
  senior_title_bonus: number;
  enterprise_budget_cents: number;
  enterprise_budget_bonus: number;
  target_industries: string[];
  target_industry_bonus: number;
  key_buyer_paths: string[];
  speed_to_lead_webhooks: boolean;
}> {
  const tier1 = Math.max(50, Math.min(99, Math.round(policy.tier1_min_score)));
  const tier2 = Math.max(20, Math.min(tier1 - 5, Math.round(policy.tier2_min_score)));
  const clean = {
    tier1_min_score: tier1,
    tier2_min_score: tier2,
    work_email_bonus: Math.max(0, Math.min(40, Math.round(policy.work_email_bonus))),
    senior_title_bonus: Math.max(0, Math.min(40, Math.round(policy.senior_title_bonus))),
    enterprise_budget_cents: Math.max(0, Math.round(policy.enterprise_budget_cents)),
    enterprise_budget_bonus: Math.max(0, Math.min(40, Math.round(policy.enterprise_budget_bonus))),
    target_industries: policy.target_industries.map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 20),
    target_industry_bonus: Math.max(0, Math.min(30, Math.round(policy.target_industry_bonus))),
    key_buyer_paths: policy.key_buyer_paths
      .map((p) => {
        const t = p.trim();
        return t.startsWith('/') ? t : `/${t}`;
      })
      .filter((p) => p.length > 1)
      .slice(0, 12),
    speed_to_lead_webhooks: policy.speed_to_lead_webhooks !== false,
  };
  await withOrgWriteQuery(
    pool,
    ctx.orgId,
    `INSERT INTO public.crm_workspace_policies (org_id, policy_key, policy_json, updated_by)
     VALUES ($1, 'gtm_scoring_rules', $2::jsonb, $3)
     ON CONFLICT (org_id, policy_key) DO UPDATE SET
       policy_json = EXCLUDED.policy_json,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    [ctx.orgId, JSON.stringify(clean), ctx.actorId],
  );
  return clean;
}
