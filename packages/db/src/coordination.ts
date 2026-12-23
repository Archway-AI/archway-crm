import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { withOrgRead, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';

export interface AgentLeaseRecord {
  id: string;
  org_id: string;
  object_slug: string;
  record_id: string;
  holder_agent_slug: string;
  lease_token: string;
  purpose: string;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface AgentRunRecord {
  id: string;
  org_id: string;
  agent_slug: string;
  run_kind: 'tool_call' | 'workflow' | 'handoff' | 'proposal' | 'eval';
  status: 'running' | 'completed' | 'handoff' | 'blocked' | 'failed';
  object_slug: string | null;
  record_id: string | null;
  handoff_to_agent: string | null;
  summary: string;
  input_json: Record<string, unknown>;
  output_json: Record<string, unknown>;
  duration_ms: number | null;
  created_at: string;
}

export class CrmCoordinationRepository {
  constructor(private readonly pool: Pool) {}

  async claimLease(
    ctx: ActorContext,
    input: {
      object_slug: string;
      record_id: string;
      purpose: string;
      ttl_seconds?: number;
      holder_agent_slug?: string;
    },
  ): Promise<AgentLeaseRecord> {
    const holder = (ctx.agentPrincipal?.slug ?? input.holder_agent_slug ?? ctx.actorId).trim();
    const ttlSeconds = Math.min(Math.max(Math.round(input.ttl_seconds ?? 300), 30), 3600);
    const leaseToken = `acl_${randomBytes(18).toString('hex')}`;

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<AgentLeaseRecord>(
        `INSERT INTO public.crm_agent_leases (
           org_id, object_slug, record_id, holder_agent_slug, lease_token, purpose, expires_at
         )
         VALUES ($1, $2, $3::uuid, $4, $5, $6, now() + ($7 * interval '1 second'))
         ON CONFLICT (org_id, object_slug, record_id)
         DO UPDATE SET
           holder_agent_slug = EXCLUDED.holder_agent_slug,
           lease_token = EXCLUDED.lease_token,
           purpose = EXCLUDED.purpose,
           expires_at = EXCLUDED.expires_at,
           updated_at = now()
         WHERE public.crm_agent_leases.expires_at <= now()
            OR public.crm_agent_leases.holder_agent_slug = EXCLUDED.holder_agent_slug
         RETURNING *`,
        [ctx.orgId, input.object_slug, input.record_id, holder, leaseToken, input.purpose, ttlSeconds],
      );

      if (res.rows[0]) {
        return res.rows[0];
      }

      const active = await client.query<{
        holder_agent_slug: string;
        purpose: string;
        expires_at: string;
      }>(
        `SELECT holder_agent_slug, purpose, expires_at
         FROM public.crm_agent_leases
         WHERE object_slug = $1 AND record_id = $2::uuid
         LIMIT 1`,
        [input.object_slug, input.record_id],
      );
      const current = active.rows[0];
      throw new CrmDomainError(
        409,
        'RECORD_LEASE_HELD',
        `Record ${input.object_slug}:${input.record_id} is currently leased by '${current?.holder_agent_slug ?? 'another agent'}' until ${current?.expires_at ?? 'later'}.`,
        current
          ? {
              holder_agent_slug: current.holder_agent_slug,
              purpose: current.purpose,
              expires_at: current.expires_at,
            }
          : undefined,
      );
    });
  }

  async releaseLease(
    ctx: ActorContext,
    input: {
      object_slug: string;
      record_id: string;
      lease_token?: string;
    },
  ): Promise<{ released: boolean; object_slug: string; record_id: string }> {
    const holder = ctx.agentPrincipal?.slug ?? ctx.actorId;
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const existing = await client.query<AgentLeaseRecord>(
        `SELECT * FROM public.crm_agent_leases
         WHERE object_slug = $1 AND record_id = $2::uuid
         LIMIT 1`,
        [input.object_slug, input.record_id],
      );
      const row = existing.rows[0];
      if (!row) {
        return { released: false, object_slug: input.object_slug, record_id: input.record_id };
      }

      const isAdminHuman = ctx.role === 'admin' && !ctx.agentPrincipal;
      const matchesToken = Boolean(input.lease_token && input.lease_token === row.lease_token);
      const matchesHolder = row.holder_agent_slug === holder;
      if (!isAdminHuman && !matchesToken && !matchesHolder) {
        throw new CrmDomainError(
          403,
          'LEASE_NOT_OWNED',
          `Cannot release lease held by '${row.holder_agent_slug}' without matching lease_token or admin privileges.`,
        );
      }

      await client.query(`DELETE FROM public.crm_agent_leases WHERE id = $1`, [row.id]);
      return { released: true, object_slug: input.object_slug, record_id: input.record_id };
    });
  }

  async listActiveLeases(
    ctx: ActorContext,
    opts: { objectSlug?: string; recordId?: string; holderAgentSlug?: string } = {},
  ): Promise<Array<Omit<AgentLeaseRecord, 'lease_token'>>> {
    return withOrgRead(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Omit<AgentLeaseRecord, 'lease_token'>>(
        `SELECT id, org_id, object_slug, record_id, holder_agent_slug, purpose, expires_at, created_at, updated_at
         FROM public.crm_agent_leases
         WHERE expires_at > now()
           AND ($1::text IS NULL OR object_slug = $1)
           AND ($2::uuid IS NULL OR record_id = $2::uuid)
           AND ($3::text IS NULL OR holder_agent_slug = $3)
         ORDER BY expires_at ASC
         LIMIT 100`,
        [opts.objectSlug ?? null, opts.recordId ?? null, opts.holderAgentSlug ?? null],
      );
      return res.rows;
    });
  }

  async logAgentRun(
    ctx: ActorContext,
    input: {
      agent_slug?: string;
      run_kind: AgentRunRecord['run_kind'];
      status?: AgentRunRecord['status'];
      object_slug?: string | null;
      record_id?: string | null;
      handoff_to_agent?: string | null;
      summary: string;
      input?: Record<string, unknown>;
      output?: Record<string, unknown>;
      duration_ms?: number | null;
    },
  ): Promise<AgentRunRecord> {
    const agentSlug = (ctx.agentPrincipal?.slug ?? input.agent_slug ?? ctx.actorId).trim();
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<AgentRunRecord>(
        `INSERT INTO public.crm_agent_runs (
           org_id, agent_slug, run_kind, status, object_slug, record_id,
           handoff_to_agent, summary, input_json, output_json, duration_ms
         ) VALUES ($1, $2, $3, $4, $5, $6::uuid, $7, $8, $9::jsonb, $10::jsonb, $11)
         RETURNING *`,
        [
          ctx.orgId,
          agentSlug,
          input.run_kind,
          input.status ?? (input.handoff_to_agent ? 'handoff' : 'completed'),
          input.object_slug ?? null,
          input.record_id ?? null,
          input.handoff_to_agent ?? null,
          input.summary,
          JSON.stringify(input.input ?? {}),
          JSON.stringify(input.output ?? {}),
          input.duration_ms ?? null,
        ],
      );
      return res.rows[0]!;
    });
  }

  async listAgentRuns(
    ctx: ActorContext,
    opts: {
      agentSlug?: string;
      handoffToAgent?: string;
      objectSlug?: string;
      recordId?: string;
      limit?: number;
    } = {},
  ): Promise<AgentRunRecord[]> {
    const limit = Math.min(Math.max(opts.limit ?? 40, 1), 100);
    return withOrgRead(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<AgentRunRecord>(
        `SELECT *
         FROM public.crm_agent_runs
         WHERE ($1::text IS NULL OR agent_slug = $1)
           AND ($2::text IS NULL OR handoff_to_agent = $2)
           AND ($3::text IS NULL OR object_slug = $3)
           AND ($4::uuid IS NULL OR record_id = $4::uuid)
         ORDER BY created_at DESC
         LIMIT $5`,
        [
          opts.agentSlug ?? null,
          opts.handoffToAgent ?? null,
          opts.objectSlug ?? null,
          opts.recordId ?? null,
          limit,
        ],
      );
      return res.rows;
    });
  }
}
