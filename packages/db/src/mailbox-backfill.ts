import type { Pool } from 'pg';
import { normalizeEmail } from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import { withOrgReadQuery, withOrgTx, withOrgWriteQuery } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';

export type MailboxBackfillProvider = 'gmail' | 'm365' | 'imap_smtp';
export type MailboxBackfillStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface MailboxBackfillJobRow {
  id: string;
  org_id: string;
  mailbox_id: string;
  provider: MailboxBackfillProvider;
  status: MailboxBackfillStatus;
  window_days: number;
  anchor_at: string;
  since_at: string;
  max_messages: number;
  checkpoint_json: Record<string, unknown>;
  pages_processed: number;
  messages_scanned: number;
  messages_imported: number;
  messages_deduped: number;
  contacts_matched: number;
  retry_after_at: string | null;
  last_error: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export type MailboxReplyProbeStatus =
  | 'pending_send'
  | 'sent_awaiting_reply'
  | 'verified_round_trip'
  | 'outbound_only_verified'
  | 'failed';

export interface MailboxReplyProbeRow {
  id: string;
  org_id: string;
  mailbox_id: string;
  probe_token_hash: string;
  reply_to_address: string;
  target_address: string;
  outbound_message_id: string | null;
  outbound_rfc_message_id: string | null;
  status: MailboxReplyProbeStatus;
  checks_json: Record<string, unknown>;
  error_code: string | null;
  error_detail: string | null;
  sent_at: string | null;
  verified_at: string | null;
  expires_at: string;
  created_by: string;
  created_at: string;
}

export interface CheckpointBackfillPageStats {
  pagesDelta: number;
  messagesScannedDelta: number;
  messagesImportedDelta: number;
  messagesDedupedDelta: number;
  contactsMatchedDelta: number;
  checkpointJson: Record<string, unknown>;
  nextStatus: 'queued' | 'running' | 'completed' | 'failed';
  retryAfterAt?: string | null;
  lastError?: string | null;
}

export interface InboundReplyProbeMatchInput {
  toAddresses?: readonly string[];
  inReplyTo?: string | null;
  references?: readonly string[];
  subject?: string | null;
  headers?: Record<string, string> | null;
  receivedAt?: string | null;
}

const PROBE_SUBJECT_RE = /\[ACRM-PROBE:([A-Za-z0-9_-]{12,128})\]/gi;

export function hashReplyProbeToken(rawToken: string): string {
  return sha256Hex(rawToken.trim().toLowerCase());
}

export function hasReplyProbeMarker(subject: string | null | undefined): boolean {
  if (typeof subject !== 'string' || !subject) return false;
  return /\[ACRM-PROBE:[A-Za-z0-9_-]{12,128}\]/i.test(subject);
}

export function extractReplyProbeTokenHashes(input: InboundReplyProbeMatchInput): string[] {
  const tokens = new Set<string>();
  const addToken = (raw: string | null | undefined) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (trimmed.length >= 12 && trimmed.length <= 128 && /^[A-Za-z0-9_-]+$/.test(trimmed)) {
      tokens.add(hashReplyProbeToken(trimmed));
    }
  };

  if (input.headers && typeof input.headers === 'object') {
    for (const [k, v] of Object.entries(input.headers)) {
      const lower = k.trim().toLowerCase();
      if (lower === 'x-archway-reply-probe' || lower === 'x-acrm-probe-token') {
        addToken(v);
      }
    }
  }

  if (typeof input.subject === 'string' && input.subject.length > 0) {
    PROBE_SUBJECT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PROBE_SUBJECT_RE.exec(input.subject)) !== null) {
      addToken(m[1]);
    }
  }

  return [...tokens];
}

function collectNormalizedRfcIds(input: InboundReplyProbeMatchInput): string[] {
  const out = new Set<string>();
  const addRfc = (raw: string | null | undefined) => {
    if (typeof raw !== 'string') return;
    const cleaned = raw.replace(/[\r\n\0]+/g, ' ').trim();
    if (!cleaned) return;
    out.add(cleaned);
    out.add(cleaned.toLowerCase());
  };
  addRfc(input.inReplyTo);
  for (const ref of input.references ?? []) {
    addRfc(ref);
  }
  return [...out];
}

function toIsoNullable(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function mapBackfillJob(r: Record<string, unknown>): MailboxBackfillJobRow {
  return {
    id: String(r.id),
    org_id: String(r.org_id),
    mailbox_id: String(r.mailbox_id),
    provider: r.provider as MailboxBackfillProvider,
    status: r.status as MailboxBackfillStatus,
    window_days: Number(r.window_days ?? 90),
    anchor_at: new Date(String(r.anchor_at)).toISOString(),
    since_at: new Date(String(r.since_at)).toISOString(),
    max_messages: Number(r.max_messages ?? 5000),
    checkpoint_json:
      r.checkpoint_json && typeof r.checkpoint_json === 'object' && !Array.isArray(r.checkpoint_json)
        ? (r.checkpoint_json as Record<string, unknown>)
        : {},
    pages_processed: Number(r.pages_processed ?? 0),
    messages_scanned: Number(r.messages_scanned ?? 0),
    messages_imported: Number(r.messages_imported ?? 0),
    messages_deduped: Number(r.messages_deduped ?? 0),
    contacts_matched: Number(r.contacts_matched ?? 0),
    retry_after_at: toIsoNullable(r.retry_after_at),
    last_error: r.last_error ? String(r.last_error) : null,
    started_at: toIsoNullable(r.started_at),
    completed_at: toIsoNullable(r.completed_at),
    created_by: String(r.created_by),
    created_at: new Date(String(r.created_at)).toISOString(),
    updated_at: new Date(String(r.updated_at)).toISOString(),
  };
}

function mapReplyProbe(r: Record<string, unknown>): MailboxReplyProbeRow {
  return {
    id: String(r.id),
    org_id: String(r.org_id),
    mailbox_id: String(r.mailbox_id),
    probe_token_hash: String(r.probe_token_hash),
    reply_to_address: String(r.reply_to_address),
    target_address: String(r.target_address),
    outbound_message_id: r.outbound_message_id ? String(r.outbound_message_id) : null,
    outbound_rfc_message_id: r.outbound_rfc_message_id ? String(r.outbound_rfc_message_id) : null,
    status: r.status as MailboxReplyProbeStatus,
    checks_json:
      r.checks_json && typeof r.checks_json === 'object' && !Array.isArray(r.checks_json)
        ? (r.checks_json as Record<string, unknown>)
        : {},
    error_code: r.error_code ? String(r.error_code) : null,
    error_detail: r.error_detail ? String(r.error_detail) : null,
    sent_at: toIsoNullable(r.sent_at),
    verified_at: toIsoNullable(r.verified_at),
    expires_at: new Date(String(r.expires_at)).toISOString(),
    created_by: String(r.created_by),
    created_at: new Date(String(r.created_at)).toISOString(),
  };
}

function initialCheckpointForProvider(provider: MailboxBackfillProvider): Record<string, unknown> {
  if (provider === 'm365') {
    return {
      provider: 'm365',
      folder: 'inbox',
      inboxNextLink: null,
      sentNextLink: null,
      inboxDone: false,
      sentDone: false,
    };
  }
  if (provider === 'imap_smtp') {
    return { provider: 'imap_smtp', lastUid: null };
  }
  return { provider: 'gmail', pageToken: null };
}

export class CrmMailboxBackfillRepository {
  constructor(public readonly pool: Pool) {}

  // =========================================================================
  // 1. RESUMABLE HISTORICAL BACKFILL JOB STATE MACHINE
  // =========================================================================

  async startBackfillJob(
    ctx: ActorContext,
    input: {
      mailboxId: string;
      windowDays: number;
      anchorAt?: string;
      maxMessages?: number;
    },
  ): Promise<{ job: MailboxBackfillJobRow; created: boolean }> {
    const windowDays = Math.max(1, Math.min(3650, Math.trunc(input.windowDays)));
    const maxMessages = Math.max(1, Math.min(100_000, Math.trunc(input.maxMessages ?? 5000)));
    const anchorMs = input.anchorAt ? Date.parse(input.anchorAt) : Date.now();
    if (!Number.isFinite(anchorMs)) {
      throw new CrmDomainError(422, 'INVALID_ANCHOR_AT', 'anchor_at must be a valid ISO timestamp');
    }
    const anchorIso = new Date(anchorMs).toISOString();
    const sinceIso = new Date(anchorMs - windowDays * 86_400_000).toISOString();

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const mbRes = await client.query<{ id: string; provider: string; status: string }>(
        `SELECT id, provider, status
         FROM public.crm_mailboxes
         WHERE org_id = $1 AND id = $2::uuid
         LIMIT 1`,
        [ctx.orgId, input.mailboxId],
      );
      const mailbox = mbRes.rows[0];
      if (!mailbox) {
        throw new CrmDomainError(404, 'MAILBOX_NOT_FOUND', `Mailbox '${input.mailboxId}' not found`);
      }
      if (
        mailbox.provider !== 'gmail' &&
        mailbox.provider !== 'm365' &&
        mailbox.provider !== 'imap_smtp'
      ) {
        throw new CrmDomainError(
          422,
          'UNSUPPORTED_BACKFILL_PROVIDER',
          `Provider '${mailbox.provider}' does not support historical mailbox backfill`,
        );
      }
      if (mailbox.status !== 'active') {
        throw new CrmDomainError(
          409,
          'MAILBOX_NOT_ACTIVE',
          `Mailbox status is '${mailbox.status}' and cannot start a backfill`,
        );
      }

      const provider = mailbox.provider as MailboxBackfillProvider;
      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_mailbox_backfill_jobs (
           org_id, mailbox_id, provider, status, window_days, anchor_at, since_at,
           max_messages, checkpoint_json, created_by
         ) VALUES ($1, $2::uuid, $3, 'queued', $4, $5::timestamptz, $6::timestamptz, $7, $8::jsonb, $9)
         ON CONFLICT (org_id, mailbox_id) WHERE status IN ('queued', 'running', 'paused') DO NOTHING
         RETURNING *`,
        [
          ctx.orgId,
          input.mailboxId,
          provider,
          windowDays,
          anchorIso,
          sinceIso,
          maxMessages,
          JSON.stringify(initialCheckpointForProvider(provider)),
          ctx.actorId,
        ],
      );
      if (inserted.rows[0]) {
        return { job: mapBackfillJob(inserted.rows[0]), created: true };
      }

      const existing = await client.query<Record<string, unknown>>(
        `SELECT *
         FROM public.crm_mailbox_backfill_jobs
         WHERE org_id = $1 AND mailbox_id = $2::uuid AND status IN ('queued', 'running', 'paused')
         ORDER BY created_at DESC
         LIMIT 1`,
        [ctx.orgId, input.mailboxId],
      );
      if (!existing.rows[0]) {
        throw new CrmDomainError(409, 'BACKFILL_JOB_CONFLICT', 'Active backfill job state changed; retry request');
      }
      return { job: mapBackfillJob(existing.rows[0]), created: false };
    });
  }

  async getActiveOrLatestBackfillJob(
    ctx: ActorContext,
    mailboxId: string,
  ): Promise<MailboxBackfillJobRow | null> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT *
       FROM public.crm_mailbox_backfill_jobs
       WHERE org_id = $1 AND mailbox_id = $2::uuid
       ORDER BY CASE WHEN status IN ('queued', 'running', 'paused') THEN 0 ELSE 1 END, created_at DESC
       LIMIT 1`,
      [ctx.orgId, mailboxId],
    );
    return res.rows[0] ? mapBackfillJob(res.rows[0]) : null;
  }

  async listBackfillJobs(
    ctx: ActorContext,
    mailboxId: string,
    limit = 20,
  ): Promise<MailboxBackfillJobRow[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT *
       FROM public.crm_mailbox_backfill_jobs
       WHERE org_id = $1 AND mailbox_id = $2::uuid
       ORDER BY created_at DESC
       LIMIT $3`,
      [ctx.orgId, mailboxId, safeLimit],
    );
    return res.rows.map(mapBackfillJob);
  }

  async pauseBackfillJob(
    ctx: ActorContext,
    mailboxId: string,
    jobId: string,
  ): Promise<MailboxBackfillJobRow> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const updated = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_mailbox_backfill_jobs
         SET status = 'paused', updated_at = now()
         WHERE org_id = $1 AND mailbox_id = $2::uuid AND id = $3::uuid
           AND status IN ('queued', 'running', 'paused')
         RETURNING *`,
        [ctx.orgId, mailboxId, jobId],
      );
      if (updated.rows[0]) return mapBackfillJob(updated.rows[0]);

      const check = await client.query<{ status: string }>(
        `SELECT status FROM public.crm_mailbox_backfill_jobs
         WHERE org_id = $1 AND mailbox_id = $2::uuid AND id = $3::uuid`,
        [ctx.orgId, mailboxId, jobId],
      );
      if (!check.rows[0]) {
        throw new CrmDomainError(404, 'BACKFILL_JOB_NOT_FOUND', `Backfill job '${jobId}' not found`);
      }
      throw new CrmDomainError(
        409,
        'BACKFILL_JOB_TERMINAL',
        `Cannot pause backfill job in terminal status '${check.rows[0].status}'`,
      );
    });
  }

  async resumeBackfillJob(
    ctx: ActorContext,
    mailboxId: string,
    jobId: string,
  ): Promise<MailboxBackfillJobRow> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const updated = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_mailbox_backfill_jobs
         SET status = CASE WHEN status = 'paused' THEN 'queued' ELSE status END,
             retry_after_at = NULL,
             last_error = CASE WHEN status = 'paused' THEN NULL ELSE last_error END,
             updated_at = now()
         WHERE org_id = $1 AND mailbox_id = $2::uuid AND id = $3::uuid
           AND status IN ('paused', 'queued', 'running')
         RETURNING *`,
        [ctx.orgId, mailboxId, jobId],
      );
      if (updated.rows[0]) return mapBackfillJob(updated.rows[0]);

      const check = await client.query<{ status: string }>(
        `SELECT status FROM public.crm_mailbox_backfill_jobs
         WHERE org_id = $1 AND mailbox_id = $2::uuid AND id = $3::uuid`,
        [ctx.orgId, mailboxId, jobId],
      );
      if (!check.rows[0]) {
        throw new CrmDomainError(404, 'BACKFILL_JOB_NOT_FOUND', `Backfill job '${jobId}' not found`);
      }
      throw new CrmDomainError(
        409,
        'BACKFILL_JOB_TERMINAL',
        `Cannot resume backfill job in terminal status '${check.rows[0].status}'`,
      );
    });
  }

  async cancelBackfillJob(
    ctx: ActorContext,
    mailboxId: string,
    jobId: string,
  ): Promise<MailboxBackfillJobRow> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const updated = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_mailbox_backfill_jobs
         SET status = 'cancelled',
             retry_after_at = NULL,
             completed_at = COALESCE(completed_at, now()),
             updated_at = now()
         WHERE org_id = $1 AND mailbox_id = $2::uuid AND id = $3::uuid
           AND status IN ('queued', 'running', 'paused', 'cancelled')
         RETURNING *`,
        [ctx.orgId, mailboxId, jobId],
      );
      if (updated.rows[0]) return mapBackfillJob(updated.rows[0]);

      const check = await client.query<{ status: string }>(
        `SELECT status FROM public.crm_mailbox_backfill_jobs
         WHERE org_id = $1 AND mailbox_id = $2::uuid AND id = $3::uuid`,
        [ctx.orgId, mailboxId, jobId],
      );
      if (!check.rows[0]) {
        throw new CrmDomainError(404, 'BACKFILL_JOB_NOT_FOUND', `Backfill job '${jobId}' not found`);
      }
      throw new CrmDomainError(
        409,
        'BACKFILL_JOB_TERMINAL',
        `Cannot cancel backfill job in terminal status '${check.rows[0].status}'`,
      );
    });
  }

  async claimNextBackfillJob(
    ctx: ActorContext,
    opts: { mailboxId?: string; staleRunningSeconds?: number; nowIso?: string } = {},
  ): Promise<MailboxBackfillJobRow | null> {
    const staleRunningSec = Math.max(30, Math.trunc(opts.staleRunningSeconds ?? 300));
    const nowIso = opts.nowIso ?? new Date().toISOString();
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const claimed = await client.query<Record<string, unknown>>(
        `WITH candidate AS (
           SELECT id
           FROM public.crm_mailbox_backfill_jobs
           WHERE org_id = $1
             AND ($2::uuid IS NULL OR mailbox_id = $2::uuid)
             AND (
               status = 'queued'
               OR (status = 'running' AND updated_at <= $4::timestamptz - make_interval(secs => $3))
             )
             AND (retry_after_at IS NULL OR retry_after_at <= $4::timestamptz)
           ORDER BY created_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE public.crm_mailbox_backfill_jobs j
         SET status = 'running',
             started_at = COALESCE(j.started_at, now()),
             retry_after_at = NULL,
             updated_at = now()
         FROM candidate
         WHERE j.org_id = $1 AND j.id = candidate.id
         RETURNING j.*`,
        [ctx.orgId, opts.mailboxId ?? null, staleRunningSec, nowIso],
      );
      return claimed.rows[0] ? mapBackfillJob(claimed.rows[0]) : null;
    });
  }

  async checkpointBackfillPage(
    ctx: ActorContext,
    jobId: string,
    stats: CheckpointBackfillPageStats,
  ): Promise<MailboxBackfillJobRow | null> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `UPDATE public.crm_mailbox_backfill_jobs
       SET pages_processed = pages_processed + $3,
           messages_scanned = messages_scanned + $4,
           messages_imported = messages_imported + $5,
           messages_deduped = messages_deduped + $6,
           contacts_matched = contacts_matched + $7,
           checkpoint_json = $8::jsonb,
           retry_after_at = CASE
             WHEN status IN ('paused', 'cancelled') THEN retry_after_at
             ELSE $9::timestamptz
           END,
           last_error = CASE
             WHEN status IN ('paused', 'cancelled') THEN last_error
             ELSE $10
           END,
           status = CASE
             WHEN status IN ('paused', 'cancelled') THEN status
             ELSE $11
           END,
           completed_at = CASE
             WHEN status IN ('paused', 'cancelled') THEN completed_at
             WHEN $11 IN ('completed', 'failed') THEN COALESCE(completed_at, now())
             ELSE completed_at
           END,
           updated_at = now()
       WHERE org_id = $1 AND id = $2::uuid
       RETURNING *`,
      [
        ctx.orgId,
        jobId,
        Math.max(0, Math.trunc(stats.pagesDelta)),
        Math.max(0, Math.trunc(stats.messagesScannedDelta)),
        Math.max(0, Math.trunc(stats.messagesImportedDelta)),
        Math.max(0, Math.trunc(stats.messagesDedupedDelta)),
        Math.max(0, Math.trunc(stats.contactsMatchedDelta)),
        JSON.stringify(stats.checkpointJson),
        stats.retryAfterAt ?? null,
        stats.lastError ? stats.lastError.slice(0, 1000) : null,
        stats.nextStatus,
      ],
    );
    return res.rows[0] ? mapBackfillJob(res.rows[0]) : null;
  }

  // =========================================================================
  // 2. REPLY-ROUTING VERIFICATION PROBES (SHA-256 HASHED TOKENS ONLY)
  // =========================================================================

  async createReplyProbe(
    ctx: ActorContext,
    input: {
      mailboxId: string;
      rawProbeToken: string;
      replyToAddress: string;
      targetAddress: string;
      checksJson?: Record<string, unknown>;
      expiresAt: string;
    },
  ): Promise<MailboxReplyProbeRow> {
    const tokenHash = hashReplyProbeToken(input.rawProbeToken);
    const replyToNorm = normalizeEmail(input.replyToAddress) ?? input.replyToAddress.trim().toLowerCase();
    const targetNorm = normalizeEmail(input.targetAddress) ?? input.targetAddress.trim().toLowerCase();
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_mailbox_reply_probes (
         org_id, mailbox_id, probe_token_hash, reply_to_address, target_address,
         status, checks_json, expires_at, created_by
       ) VALUES ($1, $2::uuid, $3, $4, $5, 'pending_send', $6::jsonb, $7::timestamptz, $8)
       RETURNING *`,
      [
        ctx.orgId,
        input.mailboxId,
        tokenHash,
        replyToNorm,
        targetNorm,
        JSON.stringify(input.checksJson ?? {}),
        input.expiresAt,
        ctx.actorId,
      ],
    );
    return mapReplyProbe(res.rows[0]!);
  }

  async markReplyProbeSent(
    ctx: ActorContext,
    probeId: string,
    input: {
      status: Exclude<MailboxReplyProbeStatus, 'pending_send'>;
      outboundMessageId?: string | null;
      outboundRfcMessageId?: string | null;
      checksJson?: Record<string, unknown>;
      errorCode?: string | null;
      errorDetail?: string | null;
      sentAt?: string | null;
    },
  ): Promise<MailboxReplyProbeRow | null> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `UPDATE public.crm_mailbox_reply_probes
       SET status = CASE WHEN status = 'verified_round_trip' THEN status ELSE $3 END,
           outbound_message_id = COALESCE($4, outbound_message_id),
           outbound_rfc_message_id = COALESCE($5, outbound_rfc_message_id),
           checks_json = CASE
             WHEN $6::jsonb IS NULL THEN checks_json
             ELSE checks_json || $6::jsonb
           END,
           error_code = $7,
           error_detail = $8,
           sent_at = COALESCE($9::timestamptz, sent_at, CASE WHEN $3 IN ('sent_awaiting_reply', 'outbound_only_verified', 'verified_round_trip') THEN now() ELSE NULL END)
       WHERE org_id = $1 AND id = $2::uuid
       RETURNING *`,
      [
        ctx.orgId,
        probeId,
        input.status,
        input.outboundMessageId ?? null,
        input.outboundRfcMessageId ?? null,
        input.checksJson ? JSON.stringify(input.checksJson) : null,
        input.errorCode ?? null,
        input.errorDetail ? input.errorDetail.slice(0, 1000) : null,
        input.sentAt ?? null,
      ],
    );
    return res.rows[0] ? mapReplyProbe(res.rows[0]) : null;
  }

  async matchInboundReplyProbe(
    ctx: ActorContext,
    mailboxId: string | null,
    input: InboundReplyProbeMatchInput,
  ): Promise<MailboxReplyProbeRow | null> {
    const matched = await this.matchInboundReplyProbesBatch(ctx, mailboxId, [input]);
    return matched[0] ?? null;
  }

  async matchInboundReplyProbesBatch(
    ctx: ActorContext,
    mailboxId: string | null,
    inputs: readonly InboundReplyProbeMatchInput[],
  ): Promise<MailboxReplyProbeRow[]> {
    if (inputs.length === 0) return [];
    const tokenHashSet = new Set<string>();
    const rfcIdSet = new Set<string>();
    let latestReceivedMs = 0;

    for (const item of inputs) {
      for (const h of extractReplyProbeTokenHashes(item)) tokenHashSet.add(h);
      for (const r of collectNormalizedRfcIds(item)) rfcIdSet.add(r);
      const ts = item.receivedAt ? Date.parse(item.receivedAt) : Number.NaN;
      if (Number.isFinite(ts) && ts > latestReceivedMs) latestReceivedMs = ts;
    }

    const tokenHashes = [...tokenHashSet];
    const rfcIds = [...rfcIdSet];
    if (tokenHashes.length === 0 && rfcIds.length === 0) {
      return [];
    }

    const receivedIso =
      latestReceivedMs > 0 ? new Date(latestReceivedMs).toISOString() : new Date().toISOString();

    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `UPDATE public.crm_mailbox_reply_probes
       SET status = 'verified_round_trip',
           verified_at = COALESCE(verified_at, $5::timestamptz),
           checks_json = checks_json || jsonb_build_object(
             'inbound_verified', true,
             'verified_at', COALESCE(verified_at, $5::timestamptz),
             'round_trip_ms', GREATEST(
               0,
               FLOOR(EXTRACT(EPOCH FROM (COALESCE(verified_at, $5::timestamptz) - COALESCE(sent_at, created_at))) * 1000)
             )::bigint,
             'matched_by', CASE
               WHEN probe_token_hash = ANY($3::text[]) THEN 'probe_token_hash'
               ELSE 'in_reply_to_rfc_message_id'
             END
           )
       WHERE org_id = $1
         AND ($2::uuid IS NULL OR mailbox_id = $2::uuid)
         AND status IN ('pending_send', 'sent_awaiting_reply', 'outbound_only_verified', 'verified_round_trip')
         AND expires_at >= $5::timestamptz
         AND (
           (cardinality($3::text[]) > 0 AND probe_token_hash = ANY($3::text[]))
           OR (
             cardinality($4::text[]) > 0
             AND outbound_rfc_message_id IS NOT NULL
             AND (
               outbound_rfc_message_id = ANY($4::text[])
               OR lower(outbound_rfc_message_id) = ANY($4::text[])
             )
           )
         )
       RETURNING *`,
      [ctx.orgId, mailboxId, tokenHashes, rfcIds, receivedIso],
    );
    return res.rows.map(mapReplyProbe);
  }

  async getLatestReplyProbe(
    ctx: ActorContext,
    mailboxId: string,
  ): Promise<MailboxReplyProbeRow | null> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT *
       FROM public.crm_mailbox_reply_probes
       WHERE org_id = $1 AND mailbox_id = $2::uuid
       ORDER BY created_at DESC
       LIMIT 1`,
      [ctx.orgId, mailboxId],
    );
    return res.rows[0] ? mapReplyProbe(res.rows[0]) : null;
  }
}
