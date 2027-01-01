import type { Pool, PoolClient } from 'pg';
import { withOrgReadQuery, withOrgWriteQuery } from './pool.js';

export interface MailboxDailyCapContext {
  pool: Pool;
  orgId: string;
}

export interface ReserveMailboxDailySendInput {
  mailboxId: string;
  dailyCap: number;
  now?: Date | number;
}

export interface ReserveMailboxDailySendResult {
  allowed: boolean;
  sendCount: number;
  dailyCap: number;
  remaining: number;
  sendDateUtc: string;
}

export interface ReleaseMailboxDailySendInput {
  mailboxId: string;
  now?: Date | number;
}

export interface MailboxDailySendUsage {
  sendCount: number;
  dailyCap: number;
  remaining: number;
  sendDateUtc: string;
}

interface DailySendRow {
  send_count: number;
  send_date_utc: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeMailboxId(raw: string): string {
  const trimmed = raw.trim();
  if (!UUID_RE.test(trimmed)) {
    throw new Error(`Invalid mailboxId '${raw}' for daily send cap reservation`);
  }
  return trimmed;
}

function normalizeNow(now?: Date | number): { nowIso: string; dateUtc: string } {
  const date =
    now instanceof Date
      ? now
      : typeof now === 'number' && Number.isFinite(now)
        ? new Date(now)
        : new Date();
  const iso = date.toISOString();
  return { nowIso: iso, dateUtc: iso.slice(0, 10) };
}

function normalizeCap(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.trunc(raw));
}

const RESERVE_SLOT_SQL = `
  INSERT INTO public.crm_mailbox_daily_sends (
    org_id,
    mailbox_id,
    send_date_utc,
    send_count,
    updated_at
  )
  VALUES (
    public.archway_org_id(),
    $1::uuid,
    ($2::timestamptz AT TIME ZONE 'UTC')::date,
    1,
    now()
  )
  ON CONFLICT (org_id, mailbox_id, send_date_utc)
  DO UPDATE SET
    send_count = public.crm_mailbox_daily_sends.send_count + 1,
    updated_at = now()
  WHERE public.crm_mailbox_daily_sends.send_count < $3
  RETURNING send_count, send_date_utc::text AS send_date_utc
`;

/**
 * Atomically reserves 1 daily outbound send slot for a mailbox on an already-scoped
 * org transaction client (useful when coupling cap reservation with a dispatch claim).
 */
export async function reserveMailboxDailySendSlotOnClient(
  client: PoolClient,
  input: ReserveMailboxDailySendInput,
): Promise<ReserveMailboxDailySendResult> {
  const mailboxId = normalizeMailboxId(input.mailboxId);
  const dailyCap = normalizeCap(input.dailyCap);
  const { nowIso, dateUtc } = normalizeNow(input.now);

  if (dailyCap <= 0) {
    return {
      allowed: false,
      sendCount: 0,
      dailyCap: 0,
      remaining: 0,
      sendDateUtc: dateUtc,
    };
  }

  const res = await client.query<DailySendRow>(RESERVE_SLOT_SQL, [mailboxId, nowIso, dailyCap]);
  const row = res.rows[0];
  if (row) {
    const sendCount = Number(row.send_count);
    return {
      allowed: true,
      sendCount,
      dailyCap,
      remaining: Math.max(0, dailyCap - sendCount),
      sendDateUtc: row.send_date_utc,
    };
  }

  return {
    allowed: false,
    sendCount: dailyCap,
    dailyCap,
    remaining: 0,
    sendDateUtc: dateUtc,
  };
}

/**
 * Atomically reserves 1 daily outbound send slot for a mailbox under FORCE RLS.
 * Fails closed whenever dailyCap <= 0 or send_count >= dailyCap.
 */
export async function reserveMailboxDailySendSlot(
  ctx: MailboxDailyCapContext,
  input: ReserveMailboxDailySendInput,
): Promise<ReserveMailboxDailySendResult> {
  const mailboxId = normalizeMailboxId(input.mailboxId);
  const dailyCap = normalizeCap(input.dailyCap);
  const { nowIso, dateUtc } = normalizeNow(input.now);

  if (dailyCap <= 0) {
    return {
      allowed: false,
      sendCount: 0,
      dailyCap: 0,
      remaining: 0,
      sendDateUtc: dateUtc,
    };
  }

  const res = await withOrgWriteQuery<DailySendRow>(
    ctx.pool,
    ctx.orgId,
    RESERVE_SLOT_SQL,
    [mailboxId, nowIso, dailyCap],
  );
  const row = res.rows[0];
  if (row) {
    const sendCount = Number(row.send_count);
    return {
      allowed: true,
      sendCount,
      dailyCap,
      remaining: Math.max(0, dailyCap - sendCount),
      sendDateUtc: row.send_date_utc,
    };
  }

  return {
    allowed: false,
    sendCount: dailyCap,
    dailyCap,
    remaining: 0,
    sendDateUtc: dateUtc,
  };
}

/**
 * Releases 1 previously reserved daily send slot.
 * Call ONLY when an outbound send fails strictly BEFORE reaching the external mail provider
 * (e.g. credential check or validation failure). Never call after an uncertain provider handoff.
 */
export async function releaseMailboxDailySendSlot(
  ctx: MailboxDailyCapContext,
  input: ReleaseMailboxDailySendInput,
): Promise<{ sendCount: number; sendDateUtc: string } | null> {
  const mailboxId = normalizeMailboxId(input.mailboxId);
  const { nowIso } = normalizeNow(input.now);

  const res = await withOrgWriteQuery<DailySendRow>(
    ctx.pool,
    ctx.orgId,
    `UPDATE public.crm_mailbox_daily_sends
     SET send_count = GREATEST(send_count - 1, 0),
         updated_at = now()
     WHERE org_id = public.archway_org_id()
       AND mailbox_id = $1::uuid
       AND send_date_utc = ($2::timestamptz AT TIME ZONE 'UTC')::date
     RETURNING send_count, send_date_utc::text AS send_date_utc`,
    [mailboxId, nowIso],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    sendCount: Number(row.send_count),
    sendDateUtc: row.send_date_utc,
  };
}

export async function getMailboxDailySendUsage(
  ctx: MailboxDailyCapContext,
  input: ReserveMailboxDailySendInput,
): Promise<MailboxDailySendUsage> {
  const mailboxId = normalizeMailboxId(input.mailboxId);
  const dailyCap = normalizeCap(input.dailyCap);
  const { nowIso, dateUtc } = normalizeNow(input.now);

  const res = await withOrgReadQuery<DailySendRow>(
    ctx.pool,
    ctx.orgId,
    `SELECT send_count, send_date_utc::text AS send_date_utc
     FROM public.crm_mailbox_daily_sends
     WHERE org_id = public.archway_org_id()
       AND mailbox_id = $1::uuid
       AND send_date_utc = ($2::timestamptz AT TIME ZONE 'UTC')::date
     LIMIT 1`,
    [mailboxId, nowIso],
  );
  const row = res.rows[0];
  const sendCount = row ? Number(row.send_count) : 0;
  return {
    sendCount,
    dailyCap,
    remaining: Math.max(0, dailyCap - sendCount),
    sendDateUtc: row?.send_date_utc ?? dateUtc,
  };
}
