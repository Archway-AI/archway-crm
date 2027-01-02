import type { Pool } from 'pg';
import { formatCanonicalMoney, normalizeDomain, normalizeEmail } from '@archwayai/crm-contracts';
import { withOrgTx } from '../pool.js';
import { CrmDomainError, type ActorContext } from '../repository.js';

export async function syncCommerceOrder(
  pool: Pool,
  ctx: ActorContext,
  input: {
    commerce_company_id: string;
    company_name: string;
    company_domain?: string;
    order_id: string;
    order_number?: string;
    total_cents: number;
    currency: string;
    buyer_email?: string;
    occurred_at?: string;
  },
): Promise<{ company: Record<string, unknown>; activity: Record<string, unknown> }> {
  const syncCtx: ActorContext = { ...ctx, actorKind: 'sync', sourceKind: 'sync' };
  const dom = normalizeDomain(input.company_domain ?? (input.buyer_email ? input.buyer_email.split('@')[1] : undefined));

  return withOrgTx(pool, ctx.orgId, async (client) => {
    let companyRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM public.crm_companies WHERE commerce_company_id = $1 AND archived_at IS NULL LIMIT 1`,
      [input.commerce_company_id],
    );
    if (!companyRes.rows[0] && dom) {
      companyRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_companies WHERE domain_norm = $1 AND archived_at IS NULL LIMIT 1`,
        [dom],
      );
    }

    let company: Record<string, unknown>;
    if (companyRes.rows[0]) {
      const existing = companyRes.rows[0]!;
      const nextArr = Number(existing.arr_cents ?? 0) + input.total_cents;
      const upd = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_companies
         SET commerce_company_id = $2, arr_cents = $3, lifecycle_stage = 'customer', updated_at = now()
         WHERE id = $1 RETURNING *`,
        [existing.id, input.commerce_company_id, nextArr],
      );
      company = upd.rows[0]!;
    } else {
      const ins = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_companies
          (org_id, name, domain_norm, arr_cents, currency, owner_id, lifecycle_stage, commerce_company_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'customer', $7)
         RETURNING *`,
        [ctx.orgId, input.company_name, dom, input.total_cents, input.currency, ctx.actorId, input.commerce_company_id],
      );
      company = ins.rows[0]!;
    }

    const actRes = await client.query<Record<string, unknown>>(
      `INSERT INTO public.crm_activities
        (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, occurred_at)
       VALUES ($1, 'company', $2, 'commerce_order', $3, 'sync', 'archway-commerce', COALESCE($4::timestamptz, now()))
       RETURNING *`,
      [
        ctx.orgId,
        company.id,
        `B2B Order ${input.order_number ?? input.order_id} paid (${formatCanonicalMoney(input.total_cents, input.currency, { symbol: false, includeCode: true })})`,
        input.occurred_at ?? null,
      ],
    );

    await client.query(
      `INSERT INTO public.crm_audit_events (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
       VALUES ($1, 'company', $2, 'estate.commerce_order_synced', $3, $4, $5, $6::jsonb)`,
      [
        ctx.orgId,
        company.id,
        syncCtx.sourceKind,
        syncCtx.actorKind,
        'archway-commerce',
        JSON.stringify({ order_id: input.order_id, total_cents: input.total_cents }),
      ],
    );

    return { company: { ...company, arr_cents: Number(company.arr_cents ?? 0) }, activity: actRes.rows[0]! };
  });
}

export async function syncSubscriptionRenewal(
  pool: Pool,
  ctx: ActorContext,
  input: {
    subscription_contract_id: string;
    company_domain: string;
    company_name: string;
    event_kind: 'renewal_upcoming' | 'billing_attempt_failed' | 'cancelled';
    annual_value_cents: number;
    currency: string;
    renewal_date?: string;
    pipeline_slug?: string;
  },
): Promise<{ company: Record<string, unknown>; deal: Record<string, unknown>; task: Record<string, unknown> | null }> {
  const dom = normalizeDomain(input.company_domain);
  return withOrgTx(pool, ctx.orgId, async (client) => {
    const cRes = await client.query<Record<string, unknown>>(
      `INSERT INTO public.crm_companies (org_id, name, domain_norm, arr_cents, currency, owner_id, lifecycle_stage)
       VALUES ($1, $2, $3, $4, $5, $6, 'customer')
       ON CONFLICT (org_id, domain_norm) WHERE domain_norm IS NOT NULL AND archived_at IS NULL
       DO UPDATE SET arr_cents = GREATEST(COALESCE(public.crm_companies.arr_cents, 0), EXCLUDED.arr_cents), updated_at = now()
       RETURNING *`,
      [ctx.orgId, input.company_name, dom, input.annual_value_cents, input.currency, ctx.actorId],
    );
    const company = cRes.rows[0]!;

    const existingDeal = await client.query<Record<string, unknown>>(
      `SELECT * FROM public.crm_deals WHERE subscription_contract_id = $1 AND archived_at IS NULL LIMIT 1`,
      [input.subscription_contract_id],
    );

    let deal: Record<string, unknown>;
    if (existingDeal.rows[0]) {
      const upd = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_deals
         SET amount_cents = $2, close_date = COALESCE($3::date, close_date), updated_at = now()
         WHERE id = $1 RETURNING *`,
        [existingDeal.rows[0].id, input.annual_value_cents, input.renewal_date ?? null],
      );
      deal = upd.rows[0]!;
    } else {
      const ins = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_deals
          (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, close_date, company_id, owner_id, subscription_contract_id)
         VALUES ($1, $2, $3, 'proposal', 'open', $4, $5, 7500, $6::date, $7, $8, $9)
         RETURNING *`,
        [
          ctx.orgId,
          `${input.company_name} — Subscription Renewal (${input.subscription_contract_id})`,
          input.pipeline_slug ?? 'wholesale',
          input.annual_value_cents,
          input.currency,
          input.renewal_date ?? null,
          company.id,
          company.owner_id ?? ctx.actorId,
          input.subscription_contract_id,
        ],
      );
      deal = ins.rows[0]!;
    }

    let task: Record<string, unknown> | null = null;
    if (input.event_kind === 'billing_attempt_failed' || input.event_kind === 'cancelled') {
      const tRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_tasks (org_id, object_slug, record_id, title, priority, assignee_id, due_at)
         VALUES ($1, 'deal', $2, $3, 'urgent', $4, now() + interval '4 hours')
         RETURNING *`,
        [
          ctx.orgId,
          deal.id,
          `Renewal Risk (${input.event_kind}): contact ${input.company_name} regarding ${input.subscription_contract_id}`,
          deal.owner_id ?? ctx.actorId,
        ],
      );
      task = tRes.rows[0]!;
    }

    return {
      company: { ...company, arr_cents: Number(company.arr_cents ?? 0) },
      deal: { ...deal, amount_cents: Number(deal.amount_cents ?? 0) },
      task,
    };
  });
}

export async function syncHelpdeskTicket(
  pool: Pool,
  ctx: ActorContext,
  input: {
    ticket_id: string;
    helpdesk_contact_id?: string;
    contact_email: string;
    subject: string;
    priority: 'low' | 'normal' | 'high' | 'urgent';
    status: 'open' | 'escalated' | 'resolved';
  },
): Promise<{ personId: string | null; companyId: string | null; loggedActivities: number }> {
  const emailNorm = normalizeEmail(input.contact_email);
  if (!emailNorm) throw new CrmDomainError(422, 'INVALID_EMAIL', 'Invalid contact_email');

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const pRes = await client.query<{ id: string; company_id: string | null }>(
      `SELECT id, company_id FROM public.crm_people WHERE primary_email_norm = $1 AND archived_at IS NULL LIMIT 1`,
      [emailNorm],
    );
    const person = pRes.rows[0] ?? null;
    let loggedActivities = 0;
    const summary = `Helpdesk [${input.priority.toUpperCase()} · ${input.status}] #${input.ticket_id}: ${input.subject}`;
    const ticket = JSON.stringify({ ticket_id: input.ticket_id, priority: input.priority, status: input.status });

    if (person) {
      if (input.helpdesk_contact_id) {
        await client.query(
          `UPDATE public.crm_people SET helpdesk_contact_id = $2, updated_at = now() WHERE id = $1`,
          [person.id, input.helpdesk_contact_id],
        );
      }
      await client.query(
        `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, helpdesk_ticket_json)
         VALUES ($1, 'person', $2, 'helpdesk_ticket', $3, 'sync', 'archway-helpdesk', $4::jsonb)`,
        [ctx.orgId, person.id, summary, ticket],
      );
      loggedActivities += 1;

      if (person.company_id) {
        await client.query(
          `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, helpdesk_ticket_json)
           VALUES ($1, 'company', $2, 'helpdesk_ticket', $3, 'sync', 'archway-helpdesk', $4::jsonb)`,
          [ctx.orgId, person.company_id, summary, ticket],
        );
        loggedActivities += 1;
      }
    }

    return { personId: person?.id ?? null, companyId: person?.company_id ?? null, loggedActivities };
  });
}
