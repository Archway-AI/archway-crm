import type { PoolClient } from 'pg';
import type { ActorContext } from './repository.js';
import { suppressAllPersonEmailsTx } from './suppressions.js';

export async function withdrawConsent(
  client: PoolClient,
  ctx: ActorContext,
  personId: string,
  opts: { reason: string; dealId?: string | null; extraEmails?: readonly string[] },
): Promise<{ personUpdated: boolean; stoppedCadenceIds: string[] }> {
  const pRes = await client.query<{ id: string }>(
    `UPDATE public.crm_people
     SET consent_state = 'withdrawn', updated_at = now()
     WHERE id = $1
     RETURNING id`,
    [personId],
  );
  await suppressAllPersonEmailsTx(client, ctx.orgId, [personId], {
    reason: /bounce/i.test(opts.reason)
      ? 'hard_bounce'
      : /unsub|opt[\s-]?out/i.test(opts.reason)
        ? 'unsubscribe'
        : 'consent_withdrawn',
    provenance: opts.reason || 'withdraw_consent',
    extraEmails: opts.extraEmails,
  });
  await client.query(
    `UPDATE public.crm_agent_proposals
     SET status = 'expired', updated_at = now()
     WHERE org_id = $1 AND person_id = $2 AND status = 'pending'
       AND (kind IN ('reply_response', 'cadence_send') OR payload_json ? 'from_email')`,
    [ctx.orgId, personId],
  );
  const stoppedRes = await client.query<{ id: string }>(
    `UPDATE public.crm_cadence_runs
     SET status = 'stopped_consent',
         stopped_reason = $2,
         updated_at = now()
     WHERE person_id = $1 AND status IN ('active', 'paused')
     RETURNING id`,
    [personId, opts.reason],
  );
  await client.query(
    `INSERT INTO public.crm_activities
       (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id)
     VALUES ($1, 'person', $2, 'note', $3, $4, $5)`,
    [
      ctx.orgId,
      personId,
      `Auto-enforced opt-out compliance: consent set to 'withdrawn' (${stoppedRes.rows.length} cadence(s) stopped)`,
      ctx.actorKind,
      ctx.actorId,
    ],
  );
  await client.query(
    `INSERT INTO public.crm_audit_events
       (org_id, actor_kind, actor_id, source_kind, object_slug, record_id, action, field_changes_json)
     VALUES ($1, $2, $3, $4, 'person', $5, 'person.consent_withdrawn', $6::jsonb)`,
    [
      ctx.orgId,
      ctx.actorKind,
      ctx.actorId,
      ctx.sourceKind,
      personId,
      JSON.stringify({
        consent_state: { after: 'withdrawn' },
        stopped_cadence_ids: stoppedRes.rows.map((r) => r.id),
        reason: opts.reason,
        deal_id: opts.dealId ?? null,
      }),
    ],
  );
  return {
    personUpdated: pRes.rows.length > 0,
    stoppedCadenceIds: stoppedRes.rows.map((r) => r.id),
  };
}
