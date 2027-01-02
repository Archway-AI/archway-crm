import type { Pool, PoolClient } from 'pg';
import { normalizeDomain, normalizeEmail } from '@archwayai/crm-contracts';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';
import { extractMentionedHandles } from './v20-collab-sequences.js';

export type CaptureEntityKind = 'person' | 'company' | 'person_and_company';
export type CaptureActionKind = 'create' | 'enrich';
export type CaptureSourceKind = 'email' | 'calendar' | 'transcript' | 'booking' | 'deal_room';
export type CaptureStatus = 'pending' | 'accepted' | 'dismissed';
export type InboxThreadStatus = 'open' | 'snoozed' | 'closed';
export type InboxThreadPriority = 'normal' | 'high' | 'urgent';

export interface AskSessionRow {
  id: string;
  org_id: string;
  actor_id: string;
  question: string;
  route_context: string | null;
  record_object_slug: string | null;
  record_id: string | null;
  answer_markdown: string;
  citations_json: unknown[];
  proposed_actions_json: unknown[];
  executed_actions_json: unknown[];
  ai_provider: string;
  ai_model: string;
  latency_ms: number;
  created_at: Date;
  updated_at: Date;
}

export interface RecordAskSessionInput {
  question: string;
  answer_markdown: string;
  route_context?: string | null;
  record_object_slug?: string | null;
  record_id?: string | null;
  citations?: unknown[];
  proposed_actions?: unknown[];
  ai_provider?: string;
  ai_model?: string;
  latency_ms?: number;
}

export interface CaptureSuggestionRow {
  id: string;
  org_id: string;
  dedupe_key: string;
  entity_kind: CaptureEntityKind;
  action_kind: CaptureActionKind;
  source_kind: CaptureSourceKind;
  source_ref: string | null;
  source_snippet: string | null;
  email_norm: string | null;
  full_name: string | null;
  first_name: string | null;
  last_name: string | null;
  job_title: string | null;
  company_name: string | null;
  company_domain: string | null;
  matched_person_id: string | null;
  matched_company_id: string | null;
  confidence: number;
  status: CaptureStatus;
  resolved_by: string | null;
  resolved_at: Date | null;
  /** The record the contact ended up on, whether accepting created it or filled in an existing one. */
  created_person_id: string | null;
  created_company_id: string | null;
  metadata_json: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

/** Needs an email or a company domain, because one of them identifies the suggestion. */
export interface UpsertCaptureSuggestionInput {
  entity_kind: CaptureEntityKind;
  action_kind?: CaptureActionKind;
  source_kind: CaptureSourceKind;
  source_ref?: string | null;
  source_snippet?: string | null;
  email_norm?: string | null;
  full_name?: string | null;
  /** Taken from `full_name` when both name parts are omitted. */
  first_name?: string | null;
  last_name?: string | null;
  job_title?: string | null;
  company_name?: string | null;
  company_domain?: string | null;
  matched_person_id?: string | null;
  matched_company_id?: string | null;
  /** 0 to 1. Defaults to 0.8. */
  confidence?: number;
  metadata?: Record<string, unknown>;
}

export interface AcceptCaptureResult {
  suggestion: CaptureSuggestionRow;
  created_company_id: string | null;
  created_person_id: string | null;
  /** True when the contact (or the company, for a company-only suggestion) was already in the CRM. */
  merged_existing: boolean;
}

export interface AcceptCaptureBatchResult {
  accepted: AcceptCaptureResult[];
  /** Requested ids that were not accepted: unknown, already resolved, below `minConfidence`, or past `limit`. */
  skipped_ids: string[];
}

export interface InboxThreadStateRow {
  org_id: string;
  thread_key: string;
  object_slug: string;
  record_id: string;
  status: InboxThreadStatus;
  assignee_actor_id: string | null;
  priority: InboxThreadPriority;
  /** Null on a snoozed thread means it stays snoozed until someone reopens it. */
  snoozed_until: Date | null;
  tags_json: string[];
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

/** On update, omitted optional fields keep their stored value and null clears them. */
export interface UpsertThreadStateInput {
  thread_key: string;
  object_slug: string;
  record_id: string;
  /** Defaults to 'snoozed' when only `snoozed_until` is given. */
  status?: InboxThreadStatus;
  assignee_actor_id?: string | null;
  priority?: InboxThreadPriority;
  snoozed_until?: string | Date | null;
  tags?: string[];
}

export interface InboxThreadNoteRow {
  id: string;
  org_id: string;
  thread_key: string;
  author_actor_id: string;
  author_name: string | null;
  body_text: string;
  mentions_json: string[];
  created_at: Date;
  updated_at: Date;
}

export type ReopenedThreadRow = Pick<
  InboxThreadStateRow,
  'thread_key' | 'object_slug' | 'record_id' | 'assignee_actor_id'
>;

const ENTITY_KINDS: readonly CaptureEntityKind[] = ['person', 'company', 'person_and_company'];
const ACTION_KINDS: readonly CaptureActionKind[] = ['create', 'enrich'];
const SOURCE_KINDS: readonly CaptureSourceKind[] = ['email', 'calendar', 'transcript', 'booking', 'deal_room'];
const CAPTURE_STATUSES: readonly CaptureStatus[] = ['pending', 'accepted', 'dismissed'];
const THREAD_STATUSES: readonly InboxThreadStatus[] = ['open', 'snoozed', 'closed'];
const THREAD_PRIORITIES: readonly InboxThreadPriority[] = ['normal', 'high', 'urgent'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJECT_SLUG_RE = /^[a-z][a-z0-9_]{1,62}$/;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_THREAD_NOTES = 500;
const MAX_ACTOR_ID = 256;
const MAX_NAME = 200;
const MAX_SNIPPET = 500;
const MAX_NOTE = 8000;
const MAX_TAGS = 20;
const MAX_TAG = 40;

// node-postgres returns numeric as a string, so confidence is cast.
const SUGGESTION_COLUMNS = `id, org_id, dedupe_key, entity_kind, action_kind, source_kind, source_ref, source_snippet,
  email_norm, full_name, first_name, last_name, job_title, company_name, company_domain, matched_person_id,
  matched_company_id, confidence::float8 AS confidence, status, resolved_by, resolved_at, created_person_id,
  created_company_id, metadata_json, created_at, updated_at`;

function invalid(code: string, message: string): CrmDomainError {
  return new CrmDomainError(422, code, message);
}

/** Display text is shortened rather than refused. */
function shorten(value: unknown, max: number): string | null {
  const s = typeof value === 'string' ? value.trim() : '';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s || null;
}

function clampLimit(value: number | undefined): number {
  const requested = Math.trunc(Number(value ?? DEFAULT_LIMIT));
  return Number.isNaN(requested) ? DEFAULT_LIMIT : Math.min(MAX_LIMIT, Math.max(1, requested));
}

function optionalUuid(value: string | null | undefined, code: string, field: string): string | null {
  if (!value) return null;
  if (!UUID_RE.test(value)) throw invalid(code, `${field} must be a UUID`);
  return value;
}

function assertCanWrite(ctx: ActorContext, action: string): void {
  if (ctx.role === 'read_only') {
    throw new CrmDomainError(403, 'FORBIDDEN', `Read-only role cannot ${action}`);
  }
}

/** Finds unique, lowercased `@handle` mentions, in order. Email addresses never match. */
export function extractMentionHandles(text: string): string[] {
  return extractMentionedHandles(text);
}

/** Parses the `<object slug>:<record uuid>` key that the inbox gives each legacy record thread. */
export function normalizeThreadKey(
  raw: string,
): { threadKey: string; objectSlug: string; recordId: string } | null {
  if (typeof raw !== 'string') return null;
  const [objectSlug = '', recordId = '', ...rest] = raw.trim().toLowerCase().split(':');
  if (rest.length > 0 || !OBJECT_SLUG_RE.test(objectSlug) || !UUID_RE.test(recordId)) return null;
  return { threadKey: `${objectSlug}:${recordId}`, objectSlug, recordId };
}

/** Parses a provider-threaded mailbox conversation key: `mailbox:<mailbox_uuid>:thread:<provider_thread_id>`. */
export function parseMailboxThreadKey(
  raw: string,
): { threadKey: string; mailboxId: string; providerThreadId: string } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = /^mailbox:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):thread:([^\r\n\0]{1,320})$/i.exec(
    trimmed,
  );
  if (!match) return null;
  const mailboxId = match[1]!.toLowerCase();
  const providerThreadId = match[2]!.trim();
  if (!providerThreadId || providerThreadId.length > 320) return null;
  return {
    threadKey: `mailbox:${mailboxId}:thread:${providerThreadId}`,
    mailboxId,
    providerThreadId,
  };
}

/** The email identifies a person, so the domain only counts when there is no usable email. */
export function buildCaptureDedupeKey(emailNorm?: string | null, domain?: string | null): string | null {
  const email = normalizeEmail(emailNorm);
  if (email) return `email:${email}`;
  const host = normalizeDomain(domain);
  return host ? `domain:${host}` : null;
}

function normalizeAnyThreadKey(raw: string): string | null {
  const rec = normalizeThreadKey(raw);
  if (rec) return rec.threadKey;
  const mb = parseMailboxThreadKey(raw);
  if (mb) return mb.threadKey;
  return null;
}

function requireAnyThreadKey(raw: string): string {
  const key = normalizeAnyThreadKey(raw);
  if (!key) {
    throw invalid(
      'INVALID_THREAD',
      'thread_key must look like <object slug>:<record uuid> or mailbox:<mailbox uuid>:thread:<provider thread id>',
    );
  }
  return key;
}

function validThreadKeys(threadKeys: string[]): string[] {
  return [...new Set(threadKeys.flatMap((raw) => normalizeAnyThreadKey(raw) ?? []))];
}

function normalizeTags(tags: unknown): string[] {
  const list = Array.isArray(tags) ? tags.map((tag: unknown) => (typeof tag === 'string' ? tag.trim() : '')) : null;
  const unique = [...new Set(list)];
  if (!list || unique.length > MAX_TAGS || unique.some((tag) => !tag || tag.length > MAX_TAG)) {
    throw invalid('INVALID_THREAD_STATE', `tags must be up to ${MAX_TAGS} labels of 1 to ${MAX_TAG} characters`);
  }
  return unique;
}

function parseSnoozedUntil(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw invalid('INVALID_THREAD_STATE', 'snoozed_until must be a valid date');
  return date.toISOString();
}

type FieldChanges = Record<string, { before: unknown; after: unknown }>;

/** Audit shape for a new record. Empty fields are left out. */
function createdFields(fields: Record<string, unknown>): FieldChanges {
  return Object.fromEntries(
    Object.entries(fields)
      .filter(([, value]) => value !== null)
      .map(([field, value]) => [field, { before: null, after: value }]),
  );
}

async function appendAudit(
  client: PoolClient,
  ctx: ActorContext,
  objectSlug: string,
  recordId: string,
  action: string,
  changes: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO public.crm_audit_events
      (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [
      ctx.orgId,
      objectSlug,
      recordId,
      action,
      ctx.sourceKind,
      ctx.actorKind,
      ctx.actorId,
      ctx.ledgerReceiptId ?? null,
      JSON.stringify(changes),
    ],
  );
}

interface ResolvedRecord {
  id: string;
  existed: boolean;
}

async function findOrCreateCompany(
  client: PoolClient,
  ctx: ActorContext,
  suggestion: CaptureSuggestionRow,
): Promise<ResolvedRecord | null> {
  const domain = suggestion.company_domain;
  const name = suggestion.company_name ?? domain;
  if (!name) return null;

  if (!domain) {
    // Without a domain there is no unique index to rely on, so an exact name match is the best available.
    const byName = await client.query<{ id: string }>(
      `SELECT id FROM public.crm_companies
       WHERE lower(btrim(name)) = lower($1) AND archived_at IS NULL
       ORDER BY created_at, id
       LIMIT 1`,
      [name],
    );
    if (byName.rows[0]) return { id: byName.rows[0].id, existed: true };
  }

  // Inserting first means two people accepting contacts from the same company cannot both create it.
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO public.crm_companies (org_id, name, domain_norm, owner_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, domain_norm) WHERE domain_norm IS NOT NULL AND archived_at IS NULL DO NOTHING
     RETURNING id`,
    [ctx.orgId, name, domain, ctx.actorId],
  );
  const created = inserted.rows[0];
  if (created) {
    const fields = createdFields({ name, domain_norm: domain, owner_id: ctx.actorId });
    await appendAudit(client, ctx, 'company', created.id, 'record.created', fields);
    return { id: created.id, existed: false };
  }
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM public.crm_companies WHERE domain_norm = $1 AND archived_at IS NULL`,
    [domain],
  );
  return { id: existing.rows[0]!.id, existed: true };
}

type EnrichableField = 'first_name' | 'last_name' | 'title' | 'company_id';

/** Creates the person, or fills in only the fields an existing person is missing. */
async function findOrCreatePerson(
  client: PoolClient,
  ctx: ActorContext,
  suggestion: CaptureSuggestionRow,
  companyId: string | null,
): Promise<ResolvedRecord | null> {
  const email = suggestion.email_norm;
  if (!email) return null;
  const captured: Record<EnrichableField, string | null> = {
    first_name: suggestion.first_name,
    last_name: suggestion.last_name,
    title: suggestion.job_title,
    company_id: companyId,
  };

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO public.crm_people (org_id, first_name, last_name, primary_email_norm, title, company_id, owner_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (org_id, primary_email_norm) WHERE primary_email_norm IS NOT NULL AND archived_at IS NULL DO NOTHING
     RETURNING id`,
    [ctx.orgId, captured.first_name, captured.last_name, email, captured.title, companyId, ctx.actorId],
  );
  const created = inserted.rows[0];
  if (created) {
    const fields = createdFields({ ...captured, primary_email_norm: email, owner_id: ctx.actorId });
    await appendAudit(client, ctx, 'person', created.id, 'record.created', fields);
    return { id: created.id, existed: false };
  }

  const found = await client.query<{ id: string } & Record<EnrichableField, string | null>>(
    `SELECT id, first_name, last_name, title, company_id FROM public.crm_people
     WHERE primary_email_norm = $1 AND archived_at IS NULL
     FOR UPDATE`,
    [email],
  );
  const person = found.rows[0]!;
  const changes: FieldChanges = {};
  for (const field of Object.keys(captured) as EnrichableField[]) {
    if (!person[field]?.trim() && captured[field]) {
      changes[field] = { before: person[field], after: captured[field] };
    }
  }
  if (Object.keys(changes).length > 0) {
    await client.query(
      `UPDATE public.crm_people SET
         first_name = COALESCE($2, first_name),
         last_name = COALESCE($3, last_name),
         title = COALESCE($4, title),
         company_id = COALESCE($5::uuid, company_id),
         updated_at = now()
       WHERE id = $1`,
      [
        person.id,
        changes.first_name?.after ?? null,
        changes.last_name?.after ?? null,
        changes.title?.after ?? null,
        changes.company_id?.after ?? null,
      ],
    );
    await appendAudit(client, ctx, 'person', person.id, 'record.updated', changes);
  }
  return { id: person.id, existed: true };
}

export class CrmV22Repository {
  constructor(private readonly pool: Pool) {}

  // Ask sessions

  async recordAskSession(ctx: ActorContext, input: RecordAskSessionInput): Promise<AskSessionRow> {
    const question = input.question?.trim();
    const answer = input.answer_markdown?.trim();
    if (!question || !answer) {
      throw invalid('INVALID_ASK_SESSION', 'question and answer_markdown are required');
    }
    const recordId = optionalUuid(input.record_id, 'INVALID_ASK_SESSION', 'record_id');
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<AskSessionRow>(
        `INSERT INTO public.crm_agent_ask_sessions
          (org_id, actor_id, question, route_context, record_object_slug, record_id, answer_markdown,
           citations_json, proposed_actions_json, ai_provider, ai_model, latency_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12)
         RETURNING *`,
        [
          ctx.orgId,
          ctx.actorId,
          question,
          input.route_context?.trim() || null,
          input.record_object_slug?.trim() || null,
          recordId,
          answer,
          JSON.stringify(input.citations ?? []),
          JSON.stringify(input.proposed_actions ?? []),
          input.ai_provider ?? 'deterministic',
          input.ai_model ?? 'rule-engine-v1',
          Math.max(0, Math.round(input.latency_ms ?? 0)),
        ],
      );
      return res.rows[0]!;
    });
  }

  /**
   * Newest first. Answers can quote fields that only the asker's role may see, so members get their own
   * sessions. Admins get the whole org unless `actorId` names a member.
   */
  async listAskSessions(ctx: ActorContext, opts: { limit?: number; actorId?: string } = {}): Promise<AskSessionRow[]> {
    const actorId = opts.actorId ?? (ctx.role === 'admin' ? null : ctx.actorId);
    if (ctx.role !== 'admin' && actorId !== ctx.actorId) {
      throw new CrmDomainError(403, 'FORBIDDEN', "Only admins can read another member's Ask history");
    }
    const res = await withOrgReadQuery<AskSessionRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_agent_ask_sessions
       WHERE ($1::text IS NULL OR actor_id = $1)
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [actorId, clampLimit(opts.limit)],
    );
    return res.rows;
  }

  /** Null when the session does not exist or belongs to someone a non-admin may not read. */
  async getAskSession(ctx: ActorContext, id: string): Promise<AskSessionRow | null> {
    if (!UUID_RE.test(id)) return null;
    const res = await withOrgReadQuery<AskSessionRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_agent_ask_sessions WHERE id = $1 AND ($2::boolean OR actor_id = $3)`,
      [id, ctx.role === 'admin', ctx.actorId],
    );
    return res.rows[0] ?? null;
  }

  async appendExecutedAskAction(
    ctx: ActorContext,
    sessionId: string,
    receipt: Record<string, unknown>,
  ): Promise<AskSessionRow> {
    assertCanWrite(ctx, 'run Ask actions');
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
      throw invalid('INVALID_ASK_SESSION', 'receipt must be an object');
    }
    const id = optionalUuid(sessionId, 'INVALID_ASK_SESSION', 'session id');
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<AskSessionRow>(
        `UPDATE public.crm_agent_ask_sessions
         SET executed_actions_json = executed_actions_json || jsonb_build_array($4::jsonb), updated_at = now()
         WHERE id = $1 AND ($2::boolean OR actor_id = $3)
         RETURNING *`,
        [id, ctx.role === 'admin', ctx.actorId, JSON.stringify(receipt)],
      );
      if (!res.rows[0]) throw new CrmDomainError(404, 'ASK_SESSION_NOT_FOUND', `Ask session '${sessionId}' not found`);
      return res.rows[0];
    });
  }

  /**
   * Atomically locks the Ask session row (`FOR UPDATE`), checks `executed_actions_json` for an
   * existing receipt for `actionId`, and either replays that receipt without repeating the side
   * effect OR runs `execute` inside the same org transaction and appends the receipt atomically.
   */
  async executeAskActionOnce(
    ctx: ActorContext,
    sessionId: string,
    actionId: string,
    execute: (session: AskSessionRow) => Promise<{
      kind: string;
      mode: 'execute' | 'queue_autopilot';
      status: 'executed' | 'queued_autopilot';
      summary: string;
      result: Record<string, unknown>;
      deduplicated?: boolean;
    }>,
  ): Promise<{
    idempotentReplay: boolean;
    receipt: Record<string, unknown>;
    session: AskSessionRow;
  }> {
    assertCanWrite(ctx, 'run Ask actions');
    const id = optionalUuid(sessionId, 'INVALID_ASK_SESSION', 'session id');
    if (!id) throw new CrmDomainError(404, 'ASK_SESSION_NOT_FOUND', `Ask session '${sessionId}' not found`);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const locked = await client.query<AskSessionRow>(
        `SELECT * FROM public.crm_agent_ask_sessions
         WHERE id = $1 AND ($2::boolean OR actor_id = $3)
         FOR UPDATE`,
        [id, ctx.role === 'admin', ctx.actorId],
      );
      const session = locked.rows[0];
      if (!session) {
        throw new CrmDomainError(404, 'ASK_SESSION_NOT_FOUND', 'Ask session not found or not accessible');
      }

      const priorList = Array.isArray(session.executed_actions_json) ? session.executed_actions_json : [];
      const existingReceipt = priorList.find((entry): entry is Record<string, unknown> => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        const rec = entry as Record<string, unknown>;
        return (
          rec.action_id === actionId &&
          (rec.status === 'executed' || rec.status === 'queued_autopilot')
        );
      });
      if (existingReceipt) {
        return {
          idempotentReplay: true,
          receipt: existingReceipt,
          session,
        };
      }

      const outcome = await execute(session);
      const receipt: Record<string, unknown> = {
        action_id: actionId,
        kind: outcome.kind,
        mode: outcome.mode,
        status: outcome.status,
        summary: outcome.summary,
        result: outcome.result,
        executed_by: ctx.actorId,
        executed_at: new Date().toISOString(),
      };
      const updated = await client.query<AskSessionRow>(
        `UPDATE public.crm_agent_ask_sessions
         SET executed_actions_json = executed_actions_json || jsonb_build_array($4::jsonb),
             updated_at = now()
         WHERE id = $1 AND ($2::boolean OR actor_id = $3)
         RETURNING *`,
        [id, ctx.role === 'admin', ctx.actorId, JSON.stringify(receipt)],
      );
      return {
        idempotentReplay: outcome.deduplicated === true,
        receipt,
        session: updated.rows[0] ?? session,
      };
    });
  }

  // Capture suggestions

  /**
   * Creates or refreshes the pending suggestion for this contact. A refresh never blanks a known field or
   * lowers confidence. A resolved suggestion comes back unchanged.
   */
  async upsertCaptureSuggestion(ctx: ActorContext, input: UpsertCaptureSuggestionInput): Promise<CaptureSuggestionRow> {
    assertCanWrite(ctx, 'add capture suggestions');
    const code = 'INVALID_CAPTURE_SUGGESTION';
    const email = normalizeEmail(input.email_norm);
    const domain = normalizeDomain(input.company_domain);
    const dedupeKey = buildCaptureDedupeKey(email, domain);
    if (!dedupeKey) throw invalid(code, 'A valid email_norm or company_domain is required');
    const actionKind = input.action_kind ?? 'create';
    if (!ENTITY_KINDS.includes(input.entity_kind)) {
      throw invalid(code, `entity_kind must be one of ${ENTITY_KINDS.join(', ')}`);
    }
    if (!ACTION_KINDS.includes(actionKind)) throw invalid(code, `action_kind must be one of ${ACTION_KINDS.join(', ')}`);
    if (!SOURCE_KINDS.includes(input.source_kind)) {
      throw invalid(code, `source_kind must be one of ${SOURCE_KINDS.join(', ')}`);
    }
    const confidence = input.confidence ?? 0.8;
    if (!(confidence >= 0 && confidence <= 1)) throw invalid(code, 'confidence must be between 0 and 1');

    const fullName = shorten(input.full_name, MAX_NAME);
    let firstName = shorten(input.first_name, MAX_NAME);
    let lastName = shorten(input.last_name, MAX_NAME);
    if (!firstName && !lastName && fullName) {
      const [first, ...others] = fullName.split(/\s+/);
      firstName = first ?? null;
      lastName = others.join(' ') || null;
    }

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<CaptureSuggestionRow>(
        `INSERT INTO public.crm_capture_suggestions AS s
          (org_id, dedupe_key, entity_kind, action_kind, source_kind, source_ref, source_snippet, email_norm,
           full_name, first_name, last_name, job_title, company_name, company_domain, matched_person_id,
           matched_company_id, confidence, metadata_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb)
         ON CONFLICT (org_id, dedupe_key) DO UPDATE SET
           entity_kind = EXCLUDED.entity_kind,
           action_kind = EXCLUDED.action_kind,
           source_kind = EXCLUDED.source_kind,
           source_ref = EXCLUDED.source_ref,
           source_snippet = EXCLUDED.source_snippet,
           full_name = COALESCE(EXCLUDED.full_name, s.full_name),
           first_name = COALESCE(EXCLUDED.first_name, s.first_name),
           last_name = COALESCE(EXCLUDED.last_name, s.last_name),
           job_title = COALESCE(EXCLUDED.job_title, s.job_title),
           company_name = COALESCE(EXCLUDED.company_name, s.company_name),
           company_domain = COALESCE(EXCLUDED.company_domain, s.company_domain),
           matched_person_id = EXCLUDED.matched_person_id,
           matched_company_id = EXCLUDED.matched_company_id,
           confidence = GREATEST(EXCLUDED.confidence, s.confidence),
           metadata_json = s.metadata_json || EXCLUDED.metadata_json,
           updated_at = now()
         WHERE s.status = 'pending'
         RETURNING ${SUGGESTION_COLUMNS}`,
        [
          ctx.orgId,
          dedupeKey,
          input.entity_kind,
          actionKind,
          input.source_kind,
          input.source_ref?.trim() || null,
          shorten(input.source_snippet, MAX_SNIPPET),
          email,
          fullName,
          firstName,
          lastName,
          shorten(input.job_title, MAX_NAME),
          shorten(input.company_name, MAX_NAME),
          domain,
          optionalUuid(input.matched_person_id, code, 'matched_person_id'),
          optionalUuid(input.matched_company_id, code, 'matched_company_id'),
          confidence,
          JSON.stringify(input.metadata ?? {}),
        ],
      );
      if (res.rows[0]) return res.rows[0];
      const resolved = await client.query<CaptureSuggestionRow>(
        `SELECT ${SUGGESTION_COLUMNS} FROM public.crm_capture_suggestions WHERE dedupe_key = $1`,
        [dedupeKey],
      );
      return resolved.rows[0]!;
    });
  }

  /** Most confident first. Lists pending suggestions unless `status` says otherwise. */
  async listCaptureSuggestions(
    ctx: ActorContext,
    opts: { status?: CaptureStatus | 'all'; limit?: number } = {},
  ): Promise<CaptureSuggestionRow[]> {
    const status = opts.status ?? 'pending';
    if (status !== 'all' && !CAPTURE_STATUSES.includes(status)) {
      throw invalid('INVALID_CAPTURE_SUGGESTION', `status must be one of ${CAPTURE_STATUSES.join(', ')}, all`);
    }
    const res = await withOrgReadQuery<CaptureSuggestionRow>(
      this.pool,
      ctx.orgId,
      `SELECT ${SUGGESTION_COLUMNS} FROM public.crm_capture_suggestions s
       WHERE ($1::text IS NULL OR s.status = $1)
       ORDER BY s.confidence DESC, s.created_at DESC, s.id
       LIMIT $2`,
      [status === 'all' ? null : status, clampLimit(opts.limit)],
    );
    return res.rows;
  }

  async getCaptureSuggestion(ctx: ActorContext, id: string): Promise<CaptureSuggestionRow | null> {
    if (!UUID_RE.test(id)) return null;
    const res = await withOrgReadQuery<CaptureSuggestionRow>(
      this.pool,
      ctx.orgId,
      `SELECT ${SUGGESTION_COLUMNS} FROM public.crm_capture_suggestions WHERE id = $1`,
      [id],
    );
    return res.rows[0] ?? null;
  }

  /** Dismissing twice is harmless. An accepted suggestion can no longer be dismissed. */
  async dismissCaptureSuggestion(ctx: ActorContext, id: string): Promise<CaptureSuggestionRow> {
    assertCanWrite(ctx, 'dismiss capture suggestions');
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const suggestion = await this.lockSuggestion(client, id);
      if (suggestion.status === 'dismissed') return suggestion;
      if (suggestion.status === 'accepted') {
        throw new CrmDomainError(409, 'CAPTURE_ALREADY_RESOLVED', 'This suggestion was already accepted');
      }
      const res = await client.query<CaptureSuggestionRow>(
        `UPDATE public.crm_capture_suggestions
         SET status = 'dismissed', resolved_by = $2, resolved_at = now(), updated_at = now()
         WHERE id = $1
         RETURNING ${SUGGESTION_COLUMNS}`,
        [id, ctx.actorId],
      );
      return res.rows[0]!;
    });
  }

  /**
   * Turns a pending suggestion into a company and person, or completes the ones already there, in one
   * transaction. Existing values are never overwritten.
   */
  async acceptCaptureSuggestion(ctx: ActorContext, id: string): Promise<AcceptCaptureResult> {
    assertCanWrite(ctx, 'accept capture suggestions');
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const pending = await this.lockSuggestion(client, id);
      if (pending.status !== 'pending') {
        throw new CrmDomainError(409, 'CAPTURE_ALREADY_RESOLVED', `This suggestion was already ${pending.status}`);
      }
      const company = await findOrCreateCompany(client, ctx, pending);
      const person = await findOrCreatePerson(client, ctx, pending, company?.id ?? null);
      const companyId = company?.id ?? null;
      const personId = person?.id ?? null;
      const mergedExisting = (person ?? company)?.existed ?? false;

      const res = await client.query<CaptureSuggestionRow>(
        `UPDATE public.crm_capture_suggestions
         SET status = 'accepted', resolved_by = $2, resolved_at = now(), created_person_id = $3,
             created_company_id = $4, updated_at = now()
         WHERE id = $1
         RETURNING ${SUGGESTION_COLUMNS}`,
        [id, ctx.actorId, personId, companyId],
      );
      await appendAudit(client, ctx, 'capture_suggestion', id, 'capture.accepted', {
        person_id: personId,
        company_id: companyId,
        merged_existing: mergedExisting,
        source_kind: pending.source_kind,
        confidence: pending.confidence,
      });
      return {
        suggestion: res.rows[0]!,
        created_company_id: companyId,
        created_person_id: personId,
        merged_existing: mergedExisting,
      };
    });
  }

  /**
   * Accepts pending suggestions by id, by confidence, or both, each in its own transaction. Retrying after
   * a failure is safe. An agent needs the receipt of an approved Action Ledger warrant.
   */
  async acceptCaptureSuggestionsBatch(
    ctx: ActorContext,
    opts: { ids?: string[]; minConfidence?: number; limit?: number },
  ): Promise<AcceptCaptureBatchResult> {
    assertCanWrite(ctx, 'accept capture suggestions');
    if ((ctx.actorKind === 'agent' || ctx.agentPrincipal) && !ctx.ledgerReceiptId) {
      throw new CrmDomainError(403, 'WARRANT_REQUIRED', 'Agents need an approved warrant to accept suggestions in bulk');
    }
    if (!opts.ids && opts.minConfidence === undefined) {
      throw invalid('INVALID_CAPTURE_SUGGESTION', 'Pass ids or minConfidence');
    }
    const ids = opts.ids ? [...new Set(opts.ids.map((id) => id.toLowerCase()))] : null;
    const candidatesRes = await withOrgReadQuery<{ id: string }>(
      this.pool,
      ctx.orgId,
      `SELECT id FROM public.crm_capture_suggestions
       WHERE status = 'pending'
         AND ($1::uuid[] IS NULL OR id = ANY($1::uuid[]))
         AND ($2::numeric IS NULL OR confidence >= $2::numeric)
       ORDER BY confidence DESC, created_at DESC, id
       LIMIT $3`,
      [ids?.filter((id) => UUID_RE.test(id)) ?? null, opts.minConfidence ?? null, clampLimit(opts.limit ?? ids?.length)],
    );
    const candidates = candidatesRes.rows.map((row) => row.id);

    const accepted: AcceptCaptureResult[] = [];
    for (const id of candidates) {
      try {
        accepted.push(await this.acceptCaptureSuggestion(ctx, id));
      } catch (err) {
        // Someone else resolved it after the query above.
        if (!(err instanceof CrmDomainError && err.code === 'CAPTURE_ALREADY_RESOLVED')) throw err;
      }
    }
    const acceptedIds = new Set(accepted.map((result) => result.suggestion.id));
    return { accepted, skipped_ids: (ids ?? candidates).filter((id) => !acceptedIds.has(id)) };
  }

  private async lockSuggestion(client: PoolClient, id: string): Promise<CaptureSuggestionRow> {
    const res = UUID_RE.test(id)
      ? await client.query<CaptureSuggestionRow>(
          `SELECT ${SUGGESTION_COLUMNS} FROM public.crm_capture_suggestions WHERE id = $1 FOR UPDATE`,
          [id],
        )
      : null;
    const row = res?.rows[0];
    if (!row) throw new CrmDomainError(404, 'CAPTURE_SUGGESTION_NOT_FOUND', `Capture suggestion '${id}' not found`);
    return row;
  }

  // Shared inbox

  /** Threads nobody has touched have no row. Malformed keys are ignored. */
  async getThreadStatesByKeys(ctx: ActorContext, threadKeys: string[]): Promise<InboxThreadStateRow[]> {
    const keys = validThreadKeys(threadKeys);
    if (keys.length === 0) return [];
    const res = await withOrgReadQuery<InboxThreadStateRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_inbox_thread_states WHERE thread_key = ANY($1::text[])`,
      [keys],
    );
    return res.rows;
  }

  /** Only a snoozed thread keeps `snoozed_until`; opening or closing it clears the timer. */
  async upsertThreadState(ctx: ActorContext, input: UpsertThreadStateInput): Promise<InboxThreadStateRow> {
    assertCanWrite(ctx, 'change inbox threads');
    const code = 'INVALID_THREAD_STATE';
    const recordKey = normalizeThreadKey(input.thread_key);
    const mailboxKey = recordKey ? null : parseMailboxThreadKey(input.thread_key);
    if (!recordKey && !mailboxKey) {
      throw invalid(
        'INVALID_THREAD',
        'thread_key must look like <object slug>:<record uuid> or mailbox:<mailbox uuid>:thread:<provider thread id>',
      );
    }
    const threadKey = recordKey ? recordKey.threadKey : mailboxKey!.threadKey;
    const objectSlug = input.object_slug?.trim().toLowerCase() ?? '';
    const recordId = input.record_id?.trim().toLowerCase() ?? '';
    if (!OBJECT_SLUG_RE.test(objectSlug) || !UUID_RE.test(recordId)) {
      throw invalid(code, 'object_slug and record_id must be valid record identifiers');
    }
    if (recordKey && (objectSlug !== recordKey.objectSlug || recordId !== recordKey.recordId)) {
      throw invalid(code, 'object_slug and record_id must match thread_key');
    }
    const snoozedUntil = parseSnoozedUntil(input.snoozed_until);
    const status = input.status ?? (snoozedUntil ? 'snoozed' : null);
    if (status && !THREAD_STATUSES.includes(status)) {
      throw invalid(code, `status must be one of ${THREAD_STATUSES.join(', ')}`);
    }
    if (input.priority && !THREAD_PRIORITIES.includes(input.priority)) {
      throw invalid(code, `priority must be one of ${THREAD_PRIORITIES.join(', ')}`);
    }
    const assignee = input.assignee_actor_id?.trim() || null;
    if (assignee && assignee.length > MAX_ACTOR_ID) {
      throw invalid(code, `assignee_actor_id must be at most ${MAX_ACTOR_ID} characters`);
    }
    const tags = input.tags === undefined ? null : JSON.stringify(normalizeTags(input.tags));

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<InboxThreadStateRow>(
        `INSERT INTO public.crm_inbox_thread_states AS s
          (org_id, thread_key, object_slug, record_id, status, assignee_actor_id, priority, snoozed_until, tags_json, updated_by)
         VALUES ($1, $2, $3, $4, COALESCE($5::text, 'open'), $6, COALESCE($7::text, 'normal'),
                 CASE WHEN $5::text = 'snoozed' THEN $8::timestamptz END, COALESCE($9::jsonb, '[]'::jsonb), $10)
         ON CONFLICT (org_id, thread_key) DO UPDATE SET
           status = COALESCE($5::text, s.status),
           assignee_actor_id = CASE WHEN $11::boolean THEN EXCLUDED.assignee_actor_id ELSE s.assignee_actor_id END,
           priority = COALESCE($7::text, s.priority),
           snoozed_until = CASE
             WHEN COALESCE($5::text, s.status) <> 'snoozed' THEN NULL
             WHEN $12::boolean THEN $8::timestamptz
             ELSE s.snoozed_until
           END,
           tags_json = COALESCE($9::jsonb, s.tags_json),
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
         RETURNING *`,
        [
          ctx.orgId,
          threadKey,
          objectSlug,
          recordId,
          status,
          assignee,
          input.priority ?? null,
          snoozedUntil,
          tags,
          ctx.actorId,
          input.assignee_actor_id !== undefined,
          input.snoozed_until !== undefined,
        ],
      );
      return res.rows[0]!;
    });
  }

  /** For the background worker. Overlapping workers never reopen, and so never announce, a thread twice. */
  async reopenExpiredSnoozedThreads(orgId: string, limit: number = MAX_LIMIT): Promise<ReopenedThreadRow[]> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const res = await client.query<ReopenedThreadRow>(
        `WITH due AS (
           SELECT org_id, thread_key FROM public.crm_inbox_thread_states
           WHERE status = 'snoozed' AND snoozed_until IS NOT NULL AND snoozed_until <= now()
           ORDER BY snoozed_until
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE public.crm_inbox_thread_states s
         SET status = 'open', snoozed_until = NULL, updated_at = now()
         FROM due
         WHERE s.org_id = due.org_id AND s.thread_key = due.thread_key
         RETURNING s.thread_key, s.object_slug, s.record_id, s.assignee_actor_id`,
        [clampLimit(limit)],
      );
      return res.rows;
    });
  }

  /** Oldest first, across all the given threads. Keeps the newest notes if there are more than 500. */
  async listThreadNotesByKeys(ctx: ActorContext, threadKeys: string[]): Promise<InboxThreadNoteRow[]> {
    const keys = validThreadKeys(threadKeys);
    if (keys.length === 0) return [];
    const res = await withOrgReadQuery<InboxThreadNoteRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM (
         SELECT * FROM public.crm_inbox_thread_notes
         WHERE thread_key = ANY($1::text[])
         ORDER BY created_at DESC, id DESC
         LIMIT ${MAX_THREAD_NOTES}
       ) newest
       ORDER BY created_at, id`,
      [keys],
    );
    return res.rows;
  }

  async listThreadNotes(ctx: ActorContext, threadKey: string): Promise<InboxThreadNoteRow[]> {
    return this.listThreadNotesByKeys(ctx, [requireAnyThreadKey(threadKey)]);
  }

  async addThreadNote(
    ctx: ActorContext,
    input: { thread_key: string; body_text: string; author_name?: string },
  ): Promise<InboxThreadNoteRow> {
    assertCanWrite(ctx, 'add thread notes');
    const threadKey = requireAnyThreadKey(input.thread_key);
    const body = input.body_text?.trim();
    if (!body || body.length > MAX_NOTE) {
      throw invalid('INVALID_THREAD_NOTE', `body_text is required and must be at most ${MAX_NOTE} characters`);
    }
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<InboxThreadNoteRow>(
        `INSERT INTO public.crm_inbox_thread_notes
          (org_id, thread_key, author_actor_id, author_name, body_text, mentions_json)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         RETURNING *`,
        [
          ctx.orgId,
          threadKey,
          ctx.actorId,
          shorten(input.author_name, MAX_NAME),
          body,
          JSON.stringify(extractMentionHandles(body)),
        ],
      );
      return res.rows[0]!;
    });
  }
}
