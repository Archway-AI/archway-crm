import type { Pool } from 'pg';
import { withOrgReadQuery, withOrgWriteQuery } from './pool.js';

const HOUR_MS = 3_600_000;

export interface AgentMutationBudgetContext {
  pool: Pool;
  orgId: string;
}

export interface AgentMutationBudgetInput {
  principalId: string;
  maxPerHour: number;
  now?: Date | number;
}

export interface AgentMutationBudgetResult {
  allowed: boolean;
  count: number;
  limit: number;
  remaining: number;
  windowStart: string;
  resetAt: string;
}

export interface AgentMutationBudgetUsage {
  count: number;
  limit: number;
  remaining: number;
  windowStart: string;
  resetAt: string;
}

interface BudgetRow {
  mutation_count: number;
  window_start: Date | string;
}

function normalizeBudgetParams(input: AgentMutationBudgetInput): {
  principalId: string;
  limit: number;
  nowDate: Date;
  windowStartDate: Date;
  resetAtIso: string;
} {
  const principalId = input.principalId.trim();
  if (!principalId || principalId.length > 200) {
    throw new Error('Invalid agent principalId for mutation budget');
  }
  const limit = Number.isFinite(input.maxPerHour) ? Math.max(0, Math.trunc(input.maxPerHour)) : 0;
  const nowMs =
    input.now instanceof Date
      ? input.now.getTime()
      : typeof input.now === 'number' && Number.isFinite(input.now)
        ? input.now
        : Date.now();
  const windowStartMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  return {
    principalId,
    limit,
    nowDate: new Date(nowMs),
    windowStartDate: new Date(windowStartMs),
    resetAtIso: new Date(windowStartMs + HOUR_MS).toISOString(),
  };
}

function formatWindowIso(value: Date | string | undefined, fallback: Date): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return fallback.toISOString();
}

export async function consumeAgentMutationBudget(
  ctx: AgentMutationBudgetContext,
  input: AgentMutationBudgetInput,
): Promise<AgentMutationBudgetResult> {
  const { principalId, limit, nowDate, windowStartDate, resetAtIso } = normalizeBudgetParams(input);
  if (limit <= 0) {
    return {
      allowed: false,
      count: 0,
      limit: 0,
      remaining: 0,
      windowStart: windowStartDate.toISOString(),
      resetAt: resetAtIso,
    };
  }

  const res = await withOrgWriteQuery<BudgetRow>(
    ctx.pool,
    ctx.orgId,
    `INSERT INTO public.crm_agent_mutation_budgets (
       org_id,
       principal_id,
       window_start,
       mutation_count,
       updated_at
     )
     VALUES (
       current_setting('app.org_id', true),
       $1,
       date_trunc('hour', $2::timestamptz, 'UTC'),
       1,
       now()
     )
     ON CONFLICT (org_id, principal_id, window_start)
     DO UPDATE SET
       mutation_count = public.crm_agent_mutation_budgets.mutation_count + 1,
       updated_at = now()
     WHERE public.crm_agent_mutation_budgets.mutation_count < $3
     RETURNING mutation_count, window_start`,
    [principalId, nowDate.toISOString(), limit],
  );

  const row = res.rows[0];
  if (row) {
    const count = Number(row.mutation_count);
    const windowStart = formatWindowIso(row.window_start, windowStartDate);
    const resetAt = new Date(Date.parse(windowStart) + HOUR_MS).toISOString();
    return {
      allowed: true,
      count,
      limit,
      remaining: Math.max(0, limit - count),
      windowStart,
      resetAt,
    };
  }

  return {
    allowed: false,
    count: limit,
    limit,
    remaining: 0,
    windowStart: windowStartDate.toISOString(),
    resetAt: resetAtIso,
  };
}

export async function getAgentMutationBudgetUsage(
  ctx: AgentMutationBudgetContext,
  input: AgentMutationBudgetInput,
): Promise<AgentMutationBudgetUsage> {
  const { principalId, limit, nowDate, windowStartDate, resetAtIso } = normalizeBudgetParams(input);
  const res = await withOrgReadQuery<BudgetRow>(
    ctx.pool,
    ctx.orgId,
    `SELECT mutation_count, window_start
     FROM public.crm_agent_mutation_budgets
     WHERE org_id = current_setting('app.org_id', true)
       AND principal_id = $1
       AND window_start = date_trunc('hour', $2::timestamptz, 'UTC')
     LIMIT 1`,
    [principalId, nowDate.toISOString()],
  );
  const row = res.rows[0];
  const count = row ? Number(row.mutation_count) : 0;
  const windowStart = formatWindowIso(row?.window_start, windowStartDate);
  const resetAt = row ? new Date(Date.parse(windowStart) + HOUR_MS).toISOString() : resetAtIso;
  return {
    count,
    limit,
    remaining: Math.max(0, limit - count),
    windowStart,
    resetAt,
  };
}
