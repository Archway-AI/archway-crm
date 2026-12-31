import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { slugify, slugSchema } from '@archwayai/crm-contracts';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';

export type NotificationKind =
  | 'deal_room_question'
  | 'quote_signed'
  | 'buyer_reply'
  | 'mention'
  | 'booking_created'
  | 'transcript_review'
  | 'autopilot_queued';
export type SequenceTemplateStatus = 'active' | 'paused' | 'archived';

export interface NotificationRow {
  id: string;
  org_id: string;
  recipient_actor_id: string;
  kind: NotificationKind;
  title: string;
  body: string | null;
  object_slug: string | null;
  record_id: string | null;
  href: string | null;
  actor_id: string | null;
  read_at: Date | null;
  created_at: Date;
}

export interface CreateNotificationInput {
  recipient_actor_id: string;
  kind: NotificationKind;
  title: string;
  body?: string | null;
  object_slug?: string | null;
  record_id?: string | null;
  /** An app path (`/records/...`) or an http(s) URL. */
  href?: string | null;
  /** Who caused the alert. Defaults to the calling actor. */
  actor_id?: string | null;
}

export interface SequenceStep {
  step_number: number;
  delay_days: number;
  subject: string;
  body_template: string;
  subject_b?: string;
  body_template_b?: string;
}

export interface SequenceMetrics {
  enrolled: number;
  active: number;
  replied: number;
  completed: number;
  opted_out: number;
  reply_rate_bps: number | null;
}

export interface SequenceTemplateRow {
  id: string;
  org_id: string;
  slug: string;
  name: string;
  description: string | null;
  status: SequenceTemplateStatus;
  steps_json: SequenceStep[];
  stop_on_reply: boolean;
  stop_on_deal_close: boolean;
  ab_enabled?: boolean;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

export type StoredSequence = SequenceTemplateRow & { revision_time: string };
type OpenSequenceRun = {
  person_id: string;
  cadence_slug: string;
  status: string;
  legacy_alias_ambiguous?: boolean;
};
type VersionedSequence = SequenceTemplateRow & { template_revision: string };
export type SequenceTemplateWithMetrics = VersionedSequence & { metrics: SequenceMetrics };

export async function openCadenceRuns(
  client: PoolClient, orgId: string, personIds: string[], slugs: string[], mode: 'preview' | 'enroll',
): Promise<OpenSequenceRun[]> {
  if (mode === 'enroll') {
    // Lock the whole batch in one order. Read in a new statement after waiting for concurrent commits.
    await client.query(
      `SELECT pg_advisory_xact_lock(lock_id)
       FROM (
         SELECT DISTINCT hashtextextended('crm-cadence:' || $1::text || ':' || person_id::text || ':' || slug, 0) AS lock_id
         FROM unnest($2::uuid[]) AS person_id CROSS JOIN unnest($3::text[]) AS slug
       ) keys ORDER BY lock_id`,
      [orgId, personIds, slugs],
    );
  }
  const result = await client.query<OpenSequenceRun>(
    `SELECT DISTINCT person_id, cadence_slug, status FROM public.crm_cadence_runs
     WHERE cadence_slug = ANY($1::text[]) AND person_id = ANY($2::uuid[]) AND status IN ('active', 'paused')`,
    [slugs, personIds],
  );
  return result.rows;
}

export async function openSequenceRuns(
  client: PoolClient, orgId: string, personIds: string[], sequence: VersionedSequence | string, mode: 'preview' | 'enroll',
): Promise<OpenSequenceRun[]> {
  const slug = typeof sequence === 'string' ? sequence : sequence.slug;
  if (typeof sequence === 'string') {
    const saved = await client.query('SELECT slug FROM public.crm_sequence_templates WHERE slug = $1', [slug]);
    if (!saved.rows.length) return openCadenceRuns(client, orgId, personIds, [slug], mode);
  }
  const alias = slugify(slug);
  const hasAlias = alias !== slug && slugSchema.safeParse(alias).success;
  const runs = await openCadenceRuns(client, orgId, personIds, hasAlias ? [slug, alias] : [slug], mode);
  if (!runs.length) return runs;

  const templates = await client.query<{ slug: string }>(
    'SELECT slug FROM public.crm_sequence_templates WHERE slug <> $1', [slug],
  );
  const otherSlugs = new Set(templates.rows.flatMap(other => [other.slug, slugify(other.slug)]));
  return runs.map(row => ({
    ...row, cadence_slug: slug, legacy_alias_ambiguous: otherSlugs.has(row.cadence_slug),
  }));
}

function versionedSequence({ revision_time, ...template }: StoredSequence): VersionedSequence {
  const revision = createHash('sha256').update(JSON.stringify([
    revision_time, template.name, template.description, template.status, template.steps_json,
    template.stop_on_reply, template.stop_on_deal_close, Boolean(template.ab_enabled),
  ])).digest('hex');
  return { ...template, template_revision: revision };
}

/** On update, omitted optional fields keep their stored value. */
export interface UpsertSequenceTemplateInput {
  slug: string;
  name: string;
  steps: unknown;
  description?: string | null;
  status?: SequenceTemplateStatus;
  stop_on_reply?: boolean;
  stop_on_deal_close?: boolean;
  ab_enabled?: boolean;
}

const NOTIFICATION_KINDS: readonly NotificationKind[] = [
  'deal_room_question',
  'quote_signed',
  'buyer_reply',
  'mention',
  'booking_created',
  'transcript_review',
  'autopilot_queued',
];
const TEMPLATE_STATUSES: readonly SequenceTemplateStatus[] = ['active', 'paused', 'archived'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HREF_RE = /^(\/|https?:\/\/)/i;
// The lookbehind rejects email addresses. The lookahead rejects handles over 64 characters
// instead of cutting them down to a different, valid handle.
const MENTION_RE = /(?<![\p{L}\p{N}_%+@-])@([a-zA-Z][a-zA-Z0-9._-]{1,63})(?![a-zA-Z0-9._-])/gu;

const MAX_ACTOR_ID = 256;
const MAX_TITLE = 200;
const MAX_BODY = 2000;
const MAX_HREF = 2048;
const MAX_STEPS = 10;
const MAX_DELAY_DAYS = 90;
const MAX_SUBJECT = 200;
const MAX_STEP_BODY = 8000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

function invalidNotification(message: string): CrmDomainError {
  return new CrmDomainError(422, 'INVALID_NOTIFICATION', message);
}

function invalidSteps(message: string): CrmDomainError {
  return new CrmDomainError(422, 'INVALID_SEQUENCE_STEPS', message);
}

function cadenceSlug(value: unknown): string {
  const slug = slugSchema.safeParse(value);
  if (!slug.success) {
    throw new CrmDomainError(422, 'INVALID_CADENCE_SLUG',
      'Use 2 to 63 lowercase letters, digits or underscores, starting with a letter.');
  }
  return slug.data;
}

function invalidTemplate(message: string): CrmDomainError {
  return new CrmDomainError(422, 'INVALID_SEQUENCE_TEMPLATE', message);
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Display text is shortened rather than refused, so a long subject line never loses an alert. */
function cap(value: unknown, max: number): string | null {
  const text = trimmed(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text || null;
}

/** Finds unique, lowercased `@handle` mentions, in order. Email addresses never match. */
export function extractMentionedHandles(text: string): string[] {
  const handles = new Set<string>();
  for (const match of text.matchAll(MENTION_RE)) {
    // "Ask @maya." ends a sentence; the dot is not part of the handle.
    const handle = match[1]!.replace(/[._-]+$/, '').toLowerCase();
    if (handle.length >= 2) handles.add(handle);
  }
  return [...handles];
}

/** Validates 1 to 10 steps and numbers them 1..N in list order. */
export function normalizeSequenceSteps(rawSteps: unknown): SequenceStep[] {
  if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > MAX_STEPS) {
    throw invalidSteps(`A sequence needs between 1 and ${MAX_STEPS} steps`);
  }
  return rawSteps.map((raw: unknown, idx) => {
    const step = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const label = `Step ${idx + 1}`;
    const delay = step.delay_days;
    if (typeof delay !== 'number' || !Number.isInteger(delay) || delay < 0 || delay > MAX_DELAY_DAYS) {
      throw invalidSteps(`${label}: delay_days must be a whole number from 0 to ${MAX_DELAY_DAYS}`);
    }
    const subject = trimmed(step.subject);
    if (!subject || subject.length > MAX_SUBJECT) {
      throw invalidSteps(`${label}: subject is required and must be at most ${MAX_SUBJECT} characters`);
    }
    const body = trimmed(step.body_template);
    if (!body || body.length > MAX_STEP_BODY) {
      throw invalidSteps(`${label}: body_template is required and must be at most ${MAX_STEP_BODY} characters`);
    }
    const subjectB = trimmed(step.subject_b);
    if (subjectB && subjectB.length > MAX_SUBJECT) {
      throw invalidSteps(`${label}: subject_b must be at most ${MAX_SUBJECT} characters`);
    }
    const bodyB = trimmed(step.body_template_b ?? step.body_text_b);
    if (bodyB && bodyB.length > MAX_STEP_BODY) {
      throw invalidSteps(`${label}: body_template_b must be at most ${MAX_STEP_BODY} characters`);
    }
    return {
      step_number: idx + 1,
      delay_days: delay,
      subject,
      body_template: body,
      ...(subjectB ? { subject_b: subjectB } : {}),
      ...(bodyB ? { body_template_b: bodyB } : {}),
    };
  });
}

function emptyMetrics(): SequenceMetrics {
  return { enrolled: 0, active: 0, replied: 0, completed: 0, opted_out: 0, reply_rate_bps: null };
}

const METRIC_BY_STATUS = new Map<string, 'active' | 'replied' | 'completed' | 'opted_out'>([
  ['active', 'active'],
  ['stopped_reply', 'replied'],
  ['completed', 'completed'],
  ['stopped_consent', 'opted_out'],
]);

/**
 * Aggregates crm_cadence_runs by cadence. Paused, cancelled, and deal-closed runs count as enrolled only.
 * `count` lets a caller pass rows that SQL has already grouped.
 */
export function computeSequenceMetrics(
  runs: Array<{ cadence_name: string; status: string; count?: number }>,
): Record<string, SequenceMetrics> {
  const byName = new Map<string, SequenceMetrics>();
  for (const { cadence_name, status, count = 1 } of runs) {
    const metrics = byName.get(cadence_name) ?? emptyMetrics();
    byName.set(cadence_name, metrics);
    metrics.enrolled += count;
    const bucket = METRIC_BY_STATUS.get(status);
    if (bucket) metrics[bucket] += count;
  }
  for (const metrics of byName.values()) {
    metrics.reply_rate_bps = metrics.enrolled ? Math.round((metrics.replied * 10_000) / metrics.enrolled) : null;
  }
  return Object.fromEntries(byName);
}

export function sequenceTemplatesWithMetrics(
  templates: StoredSequence[],
  runs: Array<{ cadence_name: string; status: string; count: number }>,
): SequenceTemplateWithMetrics[] {
  return templates.map((template) => {
    const matching = runs
      .filter((run) => run.cadence_name === template.slug || run.cadence_name === template.name)
      .map((run) => ({ ...run, cadence_name: template.slug }));
    return { ...versionedSequence(template), metrics: computeSequenceMetrics(matching)[template.slug] ?? emptyMetrics() };
  });
}

function assertCanEditTemplates(ctx: ActorContext): void {
  if (ctx.role === 'read_only') {
    throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot edit sequence templates');
  }
}

function assertCanActFor(ctx: ActorContext, recipient: string): void {
  if (recipient !== ctx.actorId && ctx.role !== 'admin') {
    throw new CrmDomainError(403, 'FORBIDDEN', "Only admins can access another member's notifications");
  }
}

/**
 * Mentions store the lowercased handle while actor ids may be mixed case, so both forms match.
 * Null means the whole org.
 */
function recipientKeys(recipient: string): string[] | null {
  return recipient === '*' ? null : [recipient, recipient.toLowerCase()];
}

async function insertNotifications(
  client: PoolClient,
  ctx: ActorContext,
  recipients: string[],
  input: Omit<CreateNotificationInput, 'recipient_actor_id'>,
): Promise<NotificationRow[]> {
  if (!NOTIFICATION_KINDS.includes(input.kind)) {
    throw invalidNotification(`kind must be one of ${NOTIFICATION_KINDS.join(', ')}`);
  }
  const title = cap(input.title, MAX_TITLE);
  if (!title) throw invalidNotification('title is required');
  if (input.record_id && !UUID_RE.test(input.record_id)) throw invalidNotification('record_id must be a UUID');
  const href = trimmed(input.href) || null;
  if (href && (!HREF_RE.test(href) || href.length > MAX_HREF)) {
    throw invalidNotification('href must be an app path or an http(s) URL');
  }
  const res = await client.query<NotificationRow>(
    `INSERT INTO public.crm_notifications
      (org_id, recipient_actor_id, kind, title, body, object_slug, record_id, href, actor_id)
     SELECT $1, recipient, $3, $4, $5, $6, $7::uuid, $8, $9
     FROM unnest($2::text[]) WITH ORDINALITY AS r(recipient, position)
     ORDER BY position
     RETURNING *`,
    [
      ctx.orgId,
      recipients,
      input.kind,
      title,
      cap(input.body, MAX_BODY),
      cap(input.object_slug, 64),
      input.record_id || null,
      href,
      input.actor_id ?? ctx.actorId,
    ],
  );
  return res.rows;
}

export interface OpenDealMatchCandidateRow {
  deal_id: string;
  deal_title: string;
  stage_slug: string;
  owner_id: string | null;
  company_domain: string | null;
  participant_emails: string[];
}

export class CrmV20Repository {
  constructor(private readonly pool: Pool) {}

  async listOpenDealMatchCandidates(orgId: string): Promise<OpenDealMatchCandidateRow[]> {
    const res = await withOrgReadQuery<OpenDealMatchCandidateRow>(
      this.pool,
      orgId,
      `SELECT
         d.id AS deal_id,
         d.title AS deal_title,
         d.stage_slug,
         d.owner_id,
         c.domain_norm AS company_domain,
         COALESCE(
           array_remove(
             array_agg(DISTINCT lower(p_all.primary_email_norm))
               FILTER (WHERE p_all.primary_email_norm IS NOT NULL),
             NULL
           ),
           '{}'::text[]
         ) AS participant_emails
       FROM public.crm_deals d
       LEFT JOIN public.crm_companies c
         ON c.org_id = d.org_id AND c.id = d.company_id AND c.archived_at IS NULL
       LEFT JOIN public.crm_people p_all
         ON p_all.org_id = d.org_id
        AND p_all.archived_at IS NULL
        AND (
          p_all.id = d.primary_person_id
          OR (d.company_id IS NOT NULL AND p_all.company_id = d.company_id)
          OR EXISTS (
            SELECT 1 FROM public.crm_record_links l
            WHERE l.org_id = d.org_id
              AND (
                (l.source_object_slug = 'deal' AND l.source_record_id = d.id AND l.target_object_slug = 'person' AND l.target_record_id = p_all.id)
                OR (l.target_object_slug = 'deal' AND l.target_record_id = d.id AND l.source_object_slug = 'person' AND l.source_record_id = p_all.id)
              )
          )
        )
       WHERE d.status = 'open' AND d.archived_at IS NULL
       GROUP BY d.id, d.title, d.stage_slug, d.owner_id, c.domain_norm
       ORDER BY d.updated_at DESC
       LIMIT 500`,
    );
    return res.rows;
  }

  async createNotification(ctx: ActorContext, input: CreateNotificationInput): Promise<NotificationRow> {
    const recipient = trimmed(input.recipient_actor_id);
    if (!recipient || recipient.length > MAX_ACTOR_ID) {
      throw invalidNotification(`recipient_actor_id is required and must be at most ${MAX_ACTOR_ID} characters`);
    }
    const rows = await withOrgTx(this.pool, ctx.orgId, (client) =>
      insertNotifications(client, ctx, [recipient], input),
    );
    return rows[0]!;
  }

  /** Unread first, then newest first. `unread_count` covers the whole scope, not just the page. */
  async listNotifications(
    ctx: ActorContext,
    opts: { recipientActorId?: string; unreadOnly?: boolean; limit?: number } = {},
  ): Promise<{ notifications: NotificationRow[]; unread_count: number }> {
    const recipient = opts.recipientActorId ?? ctx.actorId;
    assertCanActFor(ctx, recipient);
    const keys = recipientKeys(recipient);
    const requested = Math.trunc(Number(opts.limit ?? DEFAULT_LIMIT));
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number.isNaN(requested) ? DEFAULT_LIMIT : requested));
    const res = await withOrgReadQuery<{ notifications: NotificationRow[]; unread_count: number }>(
      this.pool,
      ctx.orgId,
      `SELECT
         COALESCE((
           SELECT jsonb_agg(row_to_json(n.*) ORDER BY (n.read_at IS NULL) DESC, n.created_at DESC, n.id DESC)
           FROM (
             SELECT * FROM public.crm_notifications
             WHERE ($1::text[] IS NULL OR recipient_actor_id = ANY($1::text[]))
               AND (NOT $2::boolean OR read_at IS NULL)
             ORDER BY (read_at IS NULL) DESC, created_at DESC, id DESC
             LIMIT $3
           ) n
         ), '[]'::jsonb) AS notifications,
         (
           SELECT count(*)::int FROM public.crm_notifications
           WHERE ($1::text[] IS NULL OR recipient_actor_id = ANY($1::text[])) AND read_at IS NULL
         ) AS unread_count`,
      [keys, opts.unreadOnly ?? false, limit],
    );
    const row = res.rows[0];
    return {
      notifications: row?.notifications ?? [],
      unread_count: Number(row?.unread_count ?? 0),
    };
  }

  /**
   * Members can only mark their own notifications. An admin can mark any notification by id, but
   * `all` still means the admin's own unless `recipientActorId` names a member or '*'.
   */
  async markNotificationsRead(
    ctx: ActorContext,
    input: { ids?: string[]; all?: boolean; recipientActorId?: string },
  ): Promise<{ updated: number }> {
    const all = input.all === true;
    if (!all && !Array.isArray(input.ids)) throw invalidNotification('Pass ids or all: true');
    const ids = all ? null : input.ids!;
    if (ids?.some((id) => !UUID_RE.test(id))) throw invalidNotification('ids must be UUIDs');
    const recipient = input.recipientActorId ?? (ctx.role === 'admin' && !all ? '*' : ctx.actorId);
    assertCanActFor(ctx, recipient);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `UPDATE public.crm_notifications SET read_at = now()
         WHERE read_at IS NULL
           AND ($1::text[] IS NULL OR recipient_actor_id = ANY($1::text[]))
           AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))`,
        [recipientKeys(recipient), ids],
      );
      return { updated: res.rowCount ?? 0 };
    });
  }

  async notifyMentionsInText(
    ctx: ActorContext,
    input: { text: string; objectSlug?: string; recordId?: string; href?: string; contextLabel: string },
  ): Promise<NotificationRow[]> {
    const self = ctx.actorId.toLowerCase();
    const recipients = extractMentionedHandles(input.text).filter((handle) => handle !== self);
    if (recipients.length === 0) return [];
    return withOrgTx(this.pool, ctx.orgId, (client) =>
      insertNotifications(client, ctx, recipients, {
        kind: 'mention',
        title: `${ctx.actorId} mentioned you in ${input.contextLabel}`,
        body: input.text,
        object_slug: input.objectSlug,
        record_id: input.recordId,
        href: input.href,
      }),
    );
  }

  /** Runs store the enrolled cadence in `cadence_slug`; some callers enroll by name, so both match. */
  async listSequenceTemplates(ctx: ActorContext): Promise<SequenceTemplateWithMetrics[]> {
    const res = await withOrgReadQuery<{
      templates: StoredSequence[];
      runs: Array<{ cadence_name: string; status: string; count: number }>;
    }>(
      this.pool,
      ctx.orgId,
      `SELECT
         COALESCE((
           SELECT jsonb_agg(to_jsonb(t) || jsonb_build_object('revision_time', extract(epoch FROM t.updated_at)::text)
                            ORDER BY t.updated_at DESC, t.id DESC)
           FROM public.crm_sequence_templates t
         ), '[]'::jsonb) AS templates,
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object('cadence_name', r.cadence_slug, 'status', r.status, 'count', r.cnt))
           FROM (
             SELECT r.cadence_slug, r.status, count(*)::int AS cnt
             FROM public.crm_cadence_runs r
             WHERE EXISTS (
               SELECT 1 FROM public.crm_sequence_templates t WHERE r.cadence_slug IN (t.slug, t.name)
             )
             GROUP BY r.cadence_slug, r.status
           ) r
         ), '[]'::jsonb) AS runs`,
    );
    return sequenceTemplatesWithMetrics(res.rows[0]?.templates ?? [], res.rows[0]?.runs ?? []);
  }

  async getSequenceTemplateBySlug(ctx: ActorContext, slug: string, lock?: 'for-update'): Promise<VersionedSequence | null> {
    const sql = `SELECT *, extract(epoch FROM updated_at)::text AS revision_time
                 FROM public.crm_sequence_templates WHERE slug = $1`;
    const res = await withOrgReadQuery<StoredSequence>(this.pool, ctx.orgId, lock ? `${sql} FOR UPDATE` : sql, [slug]);
    return res.rows[0] ? versionedSequence(res.rows[0]) : null;
  }

  async withSequenceEnrollment<T>(
    ctx: ActorContext,
    slug: string,
    expected: { template_id?: unknown; template_revision?: unknown } | null,
    run: (template: VersionedSequence, openRuns: (people: string[]) => Promise<OpenSequenceRun[]>) => Promise<T>,
  ): Promise<T> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const template = await this.getSequenceTemplateBySlug(ctx, slug, expected ? 'for-update' : undefined);
      if (!template && !expected) {
        throw new CrmDomainError(404, 'SEQUENCE_TEMPLATE_NOT_FOUND', `Sequence template '${slug}' not found`);
      }
      if (!template || template.status !== 'active' ||
          (expected && (template.id !== expected.template_id || template.template_revision !== expected.template_revision))) {
        throw new CrmDomainError(409, 'CADENCE_TEMPLATE_CHANGED', 'This sequence has changed or is inactive. Preview it again before enrolling.');
      }
      cadenceSlug(template.slug);
      return run(template, people => openSequenceRuns(client, ctx.orgId, people, template, expected ? 'enroll' : 'preview'));
    }, { readOnly: expected === null });
  }

  async upsertSequenceTemplate(ctx: ActorContext, input: UpsertSequenceTemplateInput): Promise<SequenceTemplateRow> {
    assertCanEditTemplates(ctx);
    const slug = cadenceSlug(input.slug);
    const name = trimmed(input.name);
    if (!name || name.length > 160) throw invalidTemplate('name is required and must be at most 160 characters');
    const description = trimmed(input.description) || null;
    if (description && description.length > 1000) {
      throw invalidTemplate('description must be at most 1000 characters');
    }
    if (input.status !== undefined && !TEMPLATE_STATUSES.includes(input.status)) {
      throw invalidTemplate(`status must be one of ${TEMPLATE_STATUSES.join(', ')}`);
    }
    for (const field of ['stop_on_reply', 'stop_on_deal_close', 'ab_enabled'] as const) {
      if (input[field] !== undefined && typeof input[field] !== 'boolean') {
        throw invalidTemplate(`${field} must be true or false`);
      }
    }
    const steps = normalizeSequenceSteps(input.steps);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<SequenceTemplateRow>(
        `INSERT INTO public.crm_sequence_templates AS t
          (org_id, slug, name, description, status, steps_json, stop_on_reply, stop_on_deal_close, ab_enabled, created_by)
         VALUES ($1, $2, $3, $4, COALESCE($5::text, 'active'), $6::jsonb,
                 COALESCE($7::boolean, true), COALESCE($8::boolean, true), COALESCE($11::boolean, false), $9)
         ON CONFLICT (org_id, slug) DO UPDATE SET
           name = EXCLUDED.name,
           description = CASE WHEN $10::boolean THEN EXCLUDED.description ELSE t.description END,
           status = COALESCE($5::text, t.status),
           steps_json = EXCLUDED.steps_json,
           stop_on_reply = COALESCE($7::boolean, t.stop_on_reply),
           stop_on_deal_close = COALESCE($8::boolean, t.stop_on_deal_close),
           ab_enabled = COALESCE($11::boolean, t.ab_enabled),
           updated_at = now()
         RETURNING *`,
        [
          ctx.orgId,
          slug,
          name,
          description,
          input.status ?? null,
          JSON.stringify(steps),
          input.stop_on_reply ?? null,
          input.stop_on_deal_close ?? null,
          ctx.actorId,
          input.description !== undefined,
          input.ab_enabled ?? null,
        ],
      );
      return res.rows[0]!;
    });
  }

  async deleteSequenceTemplate(ctx: ActorContext, slug: string): Promise<{ deleted: true; slug: string }> {
    assertCanEditTemplates(ctx);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(`DELETE FROM public.crm_sequence_templates WHERE slug = $1`, [slug]);
      if (!res.rowCount) {
        throw new CrmDomainError(404, 'SEQUENCE_TEMPLATE_NOT_FOUND', `Sequence template '${slug}' not found`);
      }
      return { deleted: true, slug };
    });
  }
}
