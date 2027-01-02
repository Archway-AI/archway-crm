import { workingHoursOnly, type CalendarEvidence } from './booking-hours.js';
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';
import {
  sequenceTemplatesWithMetrics,
  type StoredSequence,
  type SequenceTemplateWithMetrics,
} from './v20-collab-sequences.js';

export interface WorkingHoursRule {
  days: number[];
  startHour: number;
  endHour: number;
  slotMinutes: number;
  bufferMinutes: number;
}

export interface FreeBusySlot {
  start_at: string;
  end_at: string;
  duration_minutes: number;
  day_label: string;
  time_label: string;
}

export const DEFAULT_WORKING_HOURS: WorkingHoursRule = {
  days: [1, 2, 3, 4, 5],
  startHour: 9,
  endHour: 17,
  slotMinutes: 30,
  bufferMinutes: 15,
};

const WEEKDAY_NAME_TO_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function normalizeWorkingHours(raw?: Partial<WorkingHoursRule> | null): WorkingHoursRule {
  return {
    days: Array.isArray(raw?.days) && raw.days.length > 0 ? raw.days : DEFAULT_WORKING_HOURS.days,
    startHour:
      typeof raw?.startHour === 'number' && Number.isFinite(raw.startHour)
        ? raw.startHour
        : DEFAULT_WORKING_HOURS.startHour,
    endHour:
      typeof raw?.endHour === 'number' && Number.isFinite(raw.endHour)
        ? raw.endHour
        : DEFAULT_WORKING_HOURS.endHour,
    slotMinutes: Math.max(
      15,
      typeof raw?.slotMinutes === 'number' && Number.isFinite(raw.slotMinutes)
        ? raw.slotMinutes
        : DEFAULT_WORKING_HOURS.slotMinutes,
    ),
    bufferMinutes: Math.max(
      0,
      typeof raw?.bufferMinutes === 'number' && Number.isFinite(raw.bufferMinutes)
        ? raw.bufferMinutes
        : DEFAULT_WORKING_HOURS.bufferMinutes,
    ),
  };
}

function getLocalDateParts(
  date: Date,
  timeZone: string,
): { dateKey: string; dow: number; minutesSinceMidnight: number } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    const dow = WEEKDAY_NAME_TO_INDEX[get('weekday')];
    const hour = Number(get('hour'));
    const minute = Number(get('minute'));
    const second = Number(get('second'));
    if (dow === undefined || !Number.isFinite(hour) || !Number.isFinite(minute) || !Number.isFinite(second)) {
      return null;
    }
    return {
      dateKey: `${get('year')}-${get('month')}-${get('day')}`,
      dow,
      minutesSinceMidnight: hour * 60 + minute + second / 60,
    };
  } catch {
    return null;
  }
}

export function isSlotWithinWorkingHours(
  startDate: Date,
  endDate: Date,
  rawWorkingHours: Partial<WorkingHoursRule> | null | undefined,
  timeZone: string,
): boolean {
  const wh = normalizeWorkingHours(rawWorkingHours);
  const startLocal = getLocalDateParts(startDate, timeZone) ?? getLocalDateParts(startDate, 'UTC');
  const endLocal = getLocalDateParts(endDate, timeZone) ?? getLocalDateParts(endDate, 'UTC');
  if (!startLocal || !endLocal) return false;
  if (!wh.days.includes(startLocal.dow)) return false;

  const endMinutes =
    endLocal.dateKey === startLocal.dateKey
      ? endLocal.minutesSinceMidnight
      : endLocal.minutesSinceMidnight === 0 && endDate.getTime() - startDate.getTime() <= 24 * 3_600_000
        ? 24 * 60
        : -1;
  if (endMinutes <= startLocal.minutesSinceMidnight) return false;
  return startLocal.minutesSinceMidnight >= wh.startHour * 60 && endMinutes <= wh.endHour * 60;
}

export function hasBusyIntervalConflict(
  startMs: number,
  endMs: number,
  busyIntervals: ReadonlyArray<{ startMs: number; endMs: number }>,
  bufferMinutes = 0,
): boolean {
  const bufferMs = Math.max(0, bufferMinutes) * 60_000;
  return busyIntervals.some((b) => startMs < b.endMs + bufferMs && endMs > b.startMs - bufferMs);
}

export function parseExternalBusyIntervals(
  externalBusy?: ReadonlyArray<{ start: string; end: string }>,
): Array<{ startMs: number; endMs: number }> {
  const out: Array<{ startMs: number; endMs: number }> = [];
  for (const ext of externalBusy ?? []) {
    const s = new Date(ext.start).getTime();
    const e = new Date(ext.end).getTime();
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
      out.push({ startMs: s, endMs: e });
    }
  }
  return out;
}

function getTzOffsetMinutesAt(dateUtc: Date, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'shortOffset',
    }).formatToParts(dateUtc);
    const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
    if (tzPart === 'GMT' || tzPart === 'UTC') return 0;
    const m = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(tzPart);
    if (!m) return 0;
    const sign = m[1] === '+' ? 1 : -1;
    const hrs = Number(m[2]);
    const mins = Number(m[3] ?? 0);
    return sign * (hrs * 60 + mins);
  } catch {
    return 0;
  }
}

export function generateFreeBusySlots(opts: {
  workingHours?: Partial<WorkingHoursRule>;
  busyIntervals?: Array<{ startMs: number; endMs: number }>;
  durationMinutes?: number;
  fromDate?: Date;
  daysAhead?: number;
  maxSlots?: number;
  timezone?: string;
}): FreeBusySlot[] {
  const wh = normalizeWorkingHours(opts.workingHours);
  const durationMinutes = Math.max(
    15,
    Math.min(
      120,
      Math.round(
        typeof opts.durationMinutes === 'number' && Number.isFinite(opts.durationMinutes)
          ? opts.durationMinutes
          : wh.slotMinutes,
      ),
    ),
  );
  const tz = opts.timezone ?? 'America/New_York';
  const busy = opts.busyIntervals ?? [];
  const stepMs = wh.slotMinutes * 60_000;
  const durationMs = durationMinutes * 60_000;
  const now = opts.fromDate ?? new Date();
  const minStartMs = now.getTime() + 60 * 60_000;
  const daysAhead = Math.min(Math.max(opts.daysAhead ?? 7, 1), 30);
  const maxSlots = Math.min(Math.max(opts.maxSlots ?? 12, 1), 50);

  const dayFmt = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: tz,
  });
  const timeFmt = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    timeZone: tz,
  });

  const out: FreeBusySlot[] = [];
  const startDayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

  for (let d = 0; d < daysAhead && out.length < maxSlots; d += 1) {
    const dayDate = new Date(startDayUtc.getTime() + d * 86_400_000);
    const dow = dayDate.getUTCDay();
    if (!wh.days.includes(dow)) continue;

    const middayUtc = new Date(dayDate.getTime() + 12 * 3_600_000);
    const tzOffsetMin = getTzOffsetMinutesAt(middayUtc, tz);
    const localMidnightUtcMs = dayDate.getTime() - tzOffsetMin * 60_000;
    const windowStartMs = localMidnightUtcMs + wh.startHour * 3_600_000;
    const windowEndMs = localMidnightUtcMs + wh.endHour * 3_600_000;

    for (let cursor = windowStartMs; cursor + durationMs <= windowEndMs && out.length < maxSlots; cursor += stepMs) {
      if (cursor < minStartMs) continue;
      const slotEnd = cursor + durationMs;
      const sDate = new Date(cursor);
      const eDate = new Date(slotEnd);
      if (!isSlotWithinWorkingHours(sDate, eDate, wh, tz)) continue;
      if (hasBusyIntervalConflict(cursor, slotEnd, busy, wh.bufferMinutes)) continue;

      out.push({
        start_at: sDate.toISOString(),
        end_at: eDate.toISOString(),
        duration_minutes: durationMinutes,
        day_label: dayFmt.format(sDate),
        time_label: timeFmt.format(sDate),
      });
    }
  }

  return out;
}

const INBOX_CURSOR_TIMESTAMPTZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/;

function isValidIsoOrPgTimestamptz(value: string): boolean {
  const match = INBOX_CURSOR_TIMESTAMPTZ_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tz = match[8];
  if (
    !tz ||
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }
  if (tz !== 'Z') {
    const tzHour = Number(tz.slice(1, 3));
    const tzMin = tz.length > 3 ? Number(tz.slice(-2)) : 0;
    if (tzHour > 15 || tzMin > 59) return false;
  }
  const cal = new Date(0);
  cal.setUTCFullYear(year, month - 1, day);
  if (
    cal.getUTCFullYear() !== year ||
    cal.getUTCMonth() !== month - 1 ||
    cal.getUTCDate() !== day
  ) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

export function decodeInboxThreadCursor(raw: string): { occurredAt: string; threadKey: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) {
    throw new CrmDomainError(422, 'INVALID_CURSOR', 'Invalid inbox thread pagination cursor');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(trimmed, 'base64url').toString('utf8'));
  } catch {
    throw new CrmDomainError(422, 'INVALID_CURSOR', 'Invalid inbox thread pagination cursor');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CrmDomainError(422, 'INVALID_CURSOR', 'Invalid inbox thread pagination cursor');
  }
  const { occurred_at, thread_key } = parsed as { occurred_at?: unknown; thread_key?: unknown };
  if (typeof occurred_at !== 'string' || typeof thread_key !== 'string') {
    throw new CrmDomainError(422, 'INVALID_CURSOR', 'Invalid inbox thread pagination cursor');
  }
  const threadKey = thread_key.trim();
  if (!isValidIsoOrPgTimestamptz(occurred_at) || !threadKey || threadKey.length > 512) {
    throw new CrmDomainError(422, 'INVALID_CURSOR', 'Invalid inbox thread pagination cursor');
  }
  return { occurredAt: occurred_at, threadKey };
}

export class CrmWorkspaceRepository {
  constructor(private readonly pool: Pool) {}

  async upsertCalendarConnection(
    ctx: ActorContext,
    input: {
      provider: 'google_calendar' | 'm365_calendar' | 'caldav' | 'local';
      calendar_email: string;
      connect_binding_ref?: string;
      timezone?: string;
      working_hours?: WorkingHoursRule;
      meeting_link_template?: string;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `INSERT INTO public.crm_calendar_connections
          (org_id, owner_id, provider, calendar_email, connect_binding_ref, timezone,
           working_hours_json, meeting_link_template, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, 'active')
         ON CONFLICT (org_id, owner_id, calendar_email)
         DO UPDATE SET
           provider = EXCLUDED.provider,
           connect_binding_ref = COALESCE(EXCLUDED.connect_binding_ref, public.crm_calendar_connections.connect_binding_ref),
           timezone = EXCLUDED.timezone,
           working_hours_json = EXCLUDED.working_hours_json,
           meeting_link_template = EXCLUDED.meeting_link_template,
           status = 'active',
           updated_at = now()
         RETURNING *`,
        [
          ctx.orgId,
          ctx.actorId,
          input.provider,
          input.calendar_email.toLowerCase(),
          input.connect_binding_ref ?? null,
          input.timezone ?? 'America/New_York',
          JSON.stringify(input.working_hours ?? DEFAULT_WORKING_HOURS),
          input.meeting_link_template ?? null,
        ],
      );
      return res.rows[0]!;
    });
  }

  async listCalendarConnections(ctx: ActorContext): Promise<Array<Record<string, unknown>>> {
    const res = await withOrgReadQuery(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_calendar_connections ORDER BY updated_at DESC, id DESC`,
    );
    return res.rows;
  }

  async getActiveCalendarConnection(
    orgId: string,
    hostOwnerId: string | null,
  ): Promise<{
    id: string;
    owner_id: string;
    provider: 'google_calendar' | 'm365_calendar' | 'caldav' | 'local';
    calendar_email: string;
    connect_binding_ref: string | null;
    timezone: string;
    meeting_link_template: string | null;
  } | null> {
    const res = await withOrgReadQuery<{
      id: string;
      owner_id: string;
      provider: 'google_calendar' | 'm365_calendar' | 'caldav' | 'local';
      calendar_email: string;
      connect_binding_ref: string | null;
      timezone: string;
      meeting_link_template: string | null;
    }>(
      this.pool,
      orgId,
      hostOwnerId
        ? `SELECT id, owner_id, provider, calendar_email, connect_binding_ref, timezone, meeting_link_template
           FROM public.crm_calendar_connections
           WHERE owner_id = $1 AND status = 'active'
           ORDER BY updated_at DESC, id DESC LIMIT 1`
        : `SELECT id, owner_id, provider, calendar_email, connect_binding_ref, timezone, meeting_link_template
           FROM public.crm_calendar_connections
           WHERE status = 'active'
           ORDER BY updated_at DESC, id DESC LIMIT 1`,
      hostOwnerId ? [hostOwnerId] : undefined,
    );
    return res.rows[0] ?? null;
  }

  async listHostCalendarHistory(orgId: string, hostOwnerId: string): Promise<CalendarEvidence[]> {
    const res = await withOrgReadQuery<CalendarEvidence>(
      this.pool,
      orgId,
      `SELECT owner_id, provider, status, (connect_binding_ref IS NULL) AS unbound
       FROM public.crm_calendar_connections
       WHERE owner_id = $1
       ORDER BY updated_at DESC, id DESC`,
      [hostOwnerId],
    );
    return res.rows;
  }

  async computeFreeBusySlots(
    orgId: string,
    hostOwnerId: string | null,
    opts: {
      daysAhead?: number;
      maxSlots?: number;
      durationMinutes?: number;
      fromDate?: Date;
      observedProvider?: string | null;
      externalBusy?: Array<{ start: string; end: string }>;
    } = {},
  ): Promise<{
    host_owner_id: string;
    timezone: string;
    meeting_link_template: string | null;
    working_hours_only: boolean;
    slots: FreeBusySlot[];
  }> {
    const availRes = await withOrgReadQuery<{
      payload: {
        calendarHistory: CalendarEvidence[];
        cal: {
          provider: string;
          owner_id: string;
          timezone: string;
          working_hours_json: WorkingHoursRule;
          meeting_link_template: string | null;
        } | null;
        effectiveHost: string;
        bookings: Array<{ slot_start_at: string; slot_end_at: string }>;
      };
    }>(
      this.pool,
      orgId,
      `WITH cal AS (
         SELECT owner_id, timezone, working_hours_json, meeting_link_template, provider
         FROM public.crm_calendar_connections
         WHERE status = 'active'
           AND ($1::text IS NULL OR owner_id = $1::text)
         ORDER BY updated_at DESC, id DESC
         LIMIT 1
       ),
       eff AS (
         SELECT COALESCE((SELECT owner_id FROM cal LIMIT 1), $1::text, 'sales_team') AS host
       )
       SELECT jsonb_build_object(
         'calendarHistory', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'owner_id', owner_id, 'provider', provider, 'status', status,
             'unbound', connect_binding_ref IS NULL
           ))
           FROM public.crm_calendar_connections
           WHERE owner_id = $1::text
         ), '[]'::jsonb),
         'cal', (SELECT row_to_json(cal) FROM cal LIMIT 1),
         'effectiveHost', (SELECT host FROM eff LIMIT 1),
         'bookings', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'slot_start_at', b.slot_start_at::text,
             'slot_end_at', b.slot_end_at::text
           ))
           FROM public.crm_bookings b
           WHERE b.host_owner_id = (SELECT host FROM eff LIMIT 1)
             AND b.status <> 'cancelled'
             AND b.slot_end_at > now()
             AND b.slot_start_at <= now() + interval '30 days'
         ), '[]'::jsonb)
       ) AS payload`,
      [hostOwnerId],
    );
    const data = availRes.rows[0]?.payload ?? {
      calendarHistory: undefined,
      cal: null,
      effectiveHost: hostOwnerId ?? 'sales_team',
      bookings: [],
    };

    const busyIntervals: Array<{ startMs: number; endMs: number }> = [
      ...data.bookings.map((b) => ({
        startMs: new Date(b.slot_start_at).getTime(),
        endMs: new Date(b.slot_end_at).getTime(),
      })),
      ...parseExternalBusyIntervals(opts.externalBusy),
    ];

    const timezone = data.cal?.timezone ?? 'America/New_York';
    const slots = generateFreeBusySlots({
      workingHours: data.cal?.working_hours_json ?? DEFAULT_WORKING_HOURS,
      busyIntervals,
      durationMinutes: opts.durationMinutes,
      fromDate: opts.fromDate,
      daysAhead: opts.daysAhead ?? 7,
      maxSlots: opts.maxSlots ?? 9,
      timezone,
    });

    return {
      host_owner_id: data.effectiveHost,
      working_hours_only: workingHoursOnly(hostOwnerId, data.calendarHistory, data.cal, opts.observedProvider),
      timezone,
      meeting_link_template: data.cal?.meeting_link_template ?? null,
      slots,
    };
  }

  async createDealDocument(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    input: {
      title: string;
      doc_kind?: 'w9' | 'msa' | 'soc2' | 'proposal_pdf' | 'order_form' | 'other';
      storage_ref: string;
      content_type?: string;
      byte_size?: number;
      share_with_buyer_portal?: boolean;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `INSERT INTO public.crm_deal_documents
          (org_id, object_slug, record_id, title, doc_kind, storage_ref, content_type,
           byte_size, share_with_buyer_portal, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          ctx.orgId,
          objectSlug,
          recordId,
          input.title,
          input.doc_kind ?? 'other',
          input.storage_ref,
          input.content_type ?? 'application/pdf',
          input.byte_size ?? 0,
          Boolean(input.share_with_buyer_portal),
          ctx.actorId,
        ],
      );
      const doc = res.rows[0]!;
      await client.query(
        `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         VALUES ($1, $2, $3, 'document_attached', $4, $5, $6, $7::jsonb)`,
        [
          ctx.orgId,
          objectSlug,
          recordId,
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
          JSON.stringify({ document_id: doc.id, title: input.title, doc_kind: input.doc_kind ?? 'other', shared: Boolean(input.share_with_buyer_portal) }),
        ],
      );
      return doc;
    });
  }

  async listDealDocuments(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
  ): Promise<Array<Record<string, unknown>>> {
    const res = await withOrgReadQuery(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_deal_documents
       WHERE object_slug = $1 AND record_id = $2
       ORDER BY created_at DESC`,
      [objectSlug, recordId],
    );
    return res.rows;
  }

  async listSharedQuoteDocuments(orgId: string, dealId: string): Promise<Array<Record<string, unknown>>> {
    const res = await withOrgReadQuery(
      this.pool,
      orgId,
      `SELECT id, title, doc_kind, storage_ref, content_type, byte_size, created_at
       FROM public.crm_deal_documents
       WHERE object_slug = 'deal' AND record_id = $1 AND share_with_buyer_portal = true
       ORDER BY created_at DESC`,
      [dealId],
    );
    return res.rows;
  }

  async createAccountMemory(
    ctx: ActorContext,
    input: {
      object_slug: string;
      record_id: string;
      category: 'objection' | 'concession' | 'competitor' | 'commitment' | 'stakeholder_preference' | 'enrichment';
      summary: string;
      details?: Record<string, unknown>;
      confidence_bps?: number;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `INSERT INTO public.crm_account_memories
          (org_id, object_slug, record_id, category, summary, details_json, confidence_bps, created_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
         RETURNING *`,
        [
          ctx.orgId,
          input.object_slug,
          input.record_id,
          input.category,
          input.summary,
          JSON.stringify(input.details ?? {}),
          input.confidence_bps ?? 8500,
          ctx.actorId,
        ],
      );
      const mem = res.rows[0]!;
      await client.query(
        `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         VALUES ($1, $2, $3, 'memory_recorded', $4, $5, $6, $7::jsonb)`,
        [
          ctx.orgId,
          input.object_slug,
          input.record_id,
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
          JSON.stringify({ memory_id: mem.id, category: input.category, summary: input.summary }),
        ],
      );
      return mem;
    });
  }

  async listAccountMemories(
    ctx: ActorContext,
    opts: { objectSlug?: string; recordId?: string; category?: string; limit?: number } = {},
  ): Promise<Array<Record<string, unknown>>> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts.objectSlug) {
      params.push(opts.objectSlug);
      clauses.push(`object_slug = $${params.length}`);
    }
    if (opts.recordId) {
      params.push(opts.recordId);
      clauses.push(`record_id = $${params.length}`);
    }
    if (opts.category) {
      params.push(opts.category);
      clauses.push(`category = $${params.length}`);
    }
    params.push(limit);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await withOrgReadQuery(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_account_memories
       ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params,
    );
    return res.rows;
  }

  async listEmailTemplates(ctx: ActorContext): Promise<Array<Record<string, unknown>>> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT id, slug, name, category, subject_template, body_template, variables_json, created_by, created_at, updated_at
       FROM public.crm_email_templates
       ORDER BY category ASC, name ASC`,
    );
    return res.rows;
  }

  async upsertEmailTemplate(
    ctx: ActorContext,
    input: {
      slug: string;
      name: string;
      category: string;
      subject_template: string;
      body_template: string;
      variables: string[];
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_email_templates
          (org_id, slug, name, category, subject_template, body_template, variables_json, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
         ON CONFLICT (org_id, slug) DO UPDATE SET
           name = EXCLUDED.name,
           category = EXCLUDED.category,
           subject_template = EXCLUDED.subject_template,
           body_template = EXCLUDED.body_template,
           variables_json = EXCLUDED.variables_json,
           updated_at = now()
         RETURNING id, slug, name, category, subject_template, body_template, variables_json, created_by, created_at, updated_at`,
        [
          ctx.orgId,
          input.slug,
          input.name,
          input.category,
          input.subject_template,
          input.body_template,
          JSON.stringify(input.variables),
          ctx.actorId,
        ],
      );
      return res.rows[0]!;
    });
  }

  async deleteEmailTemplate(ctx: ActorContext, slug: string): Promise<{ slug: string; deleted: boolean }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `DELETE FROM public.crm_email_templates WHERE slug = $1 RETURNING slug`,
        [slug],
      );
      return { slug, deleted: (res.rowCount ?? 0) > 0 };
    });
  }

  async listInboxThreadsPage(
    ctx: ActorContext,
    opts: { limit?: number; cursor?: string | null; status?: string; assignee?: string } = {},
  ): Promise<{
    threads: Array<{
      thread_key: string;
      object_slug: string;
      record_id: string;
      /** Owner of the parent record. Null when it is unowned or no longer resolves. */
      owner_id: string | null;
      record_title: string;
      contact_email: string | null;
      mailbox_id: string | null;
      mailbox_email: string | null;
      mailbox_provider: string | null;
      provider_thread_id: string | null;
      thread_id: string | null;
      in_reply_to_message_id: string | null;
      latest_direction: 'inbound' | 'outbound';
      latest_subject: string;
      latest_occurred_at: string;
      message_count: number;
      messages: Array<{
        id: string;
        direction: 'inbound' | 'outbound';
        summary: string;
        body_text: string | null;
        actor_id: string;
        actor_kind: string;
        occurred_at: string;
        mailbox_id?: string | null;
        external_message_id?: string | null;
        provider_thread_id?: string | null;
        rfc_message_id?: string | null;
        in_reply_to?: string | null;
        subject_metadata?: string | null;
        simulated?: boolean;
      }>;
      triage_state: {
        status: string;
        assignee_actor_id: string | null;
        priority: string;
        snoozed_until: string | null;
        tags: string[];
        updated_at: string | null;
      };
      internal_notes: Array<{
        id: string;
        author_actor_id: string;
        author_name: string | null;
        body_text: string;
        mentions: string[];
        created_at: string;
      }>;
      internal_note_count: number;
    }>;
    next_cursor: string | null;
  }> {
    const rawLimit =
      typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : 50;
    const limit = Math.min(Math.max(rawLimit, 1), 100);
    let cursorOccurredAt: string | null = null;
    let cursorThreadKey: string | null = null;
    if (opts.cursor && opts.cursor.trim()) {
      const decoded = decodeInboxThreadCursor(opts.cursor);
      cursorOccurredAt = decoded.occurredAt;
      cursorThreadKey = decoded.threadKey;
    }
    const statusFilter =
      opts.status && opts.status !== 'all' && ['open', 'snoozed', 'closed'].includes(opts.status)
        ? opts.status
        : null;
    const assigneeFilter = opts.assignee?.trim() ? opts.assignee.trim() : null;

    const res = await withOrgReadQuery<{
      payload: {
        page_threads: Array<{
          thread_key: string;
          latest_occurred_at: string;
          total_message_count: number;
        }>;
        activities: Array<{
          id: string;
          object_slug: string;
          record_id: string;
          summary: string;
          body_text: string | null;
          actor_id: string;
          actor_kind: string;
          occurred_at: string;
          thread_key: string;
          mailbox_id: string | null;
          external_message_id: string | null;
          sync_direction: 'inbound' | 'outbound' | null;
          provider_thread_id: string | null;
          rfc_message_id: string | null;
          in_reply_to: string | null;
          subject_metadata: string | null;
          privacy_tier: string | null;
          mailbox_email: string | null;
          mailbox_provider: string | null;
        }>;
        deals: Array<{ id: string; title: string; owner_id: string | null; primary_email_norm: string | null }>;
        people: Array<{
          id: string;
          first_name: string | null;
          last_name: string | null;
          owner_id: string | null;
          primary_email_norm: string | null;
        }>;
        companies: Array<{ id: string; name: string; owner_id: string | null }>;
        custom_records: Array<{ id: string; object_slug: string; owner_id: string | null }>;
        states: Array<{
          thread_key: string;
          status: string;
          assignee_actor_id: string | null;
          priority: string;
          snoozed_until: string | null;
          tags_json: string[] | null;
          updated_at: string | null;
        }>;
        notes: Array<{
          id: string;
          thread_key: string;
          author_actor_id: string;
          author_name: string | null;
          body_text: string;
          mentions_json: string[] | null;
          created_at: string;
        }>;
      };
    }>(
      this.pool,
      ctx.orgId,
      `WITH email_rows AS (
         SELECT
           a.id,
           a.object_slug,
           a.record_id,
           a.summary,
           a.body_text,
           a.actor_id,
           a.actor_kind,
           a.occurred_at,
           mse.mailbox_id,
           mse.external_message_id,
           mse.direction AS sync_direction,
           mse.provider_thread_id,
           mse.rfc_message_id,
           mse.in_reply_to,
           mse.subject_metadata,
           mse.privacy_tier,
           CASE
             WHEN mse.mailbox_id IS NOT NULL AND mse.provider_thread_id IS NOT NULL
               THEN 'mailbox:' || mse.mailbox_id::text || ':thread:' || mse.provider_thread_id
             ELSE a.object_slug || ':' || a.record_id::text
           END AS thread_key
         FROM public.crm_activities a
         LEFT JOIN LATERAL (
           SELECT
             e.mailbox_id,
             e.external_message_id,
             e.direction,
             e.provider_thread_id,
             e.rfc_message_id,
             e.in_reply_to,
             e.subject_metadata,
             e.privacy_tier
           FROM public.crm_mailbox_sync_events e
           WHERE e.activity_id = a.id
           ORDER BY e.occurred_at DESC, e.id DESC
           LIMIT 1
         ) mse ON true
         WHERE a.kind = 'email'
       ),
       thread_heads AS (
         SELECT
           thread_key,
           MAX(occurred_at) AS latest_occurred_at,
           COUNT(*)::int AS total_message_count
         FROM email_rows
         GROUP BY thread_key
       ),
       page_threads AS (
         SELECT
           th.thread_key,
           th.latest_occurred_at::text AS latest_occurred_at,
           th.total_message_count
         FROM thread_heads th
         LEFT JOIN public.crm_inbox_thread_states s ON s.thread_key = th.thread_key
         WHERE ($1::timestamptz IS NULL OR (th.latest_occurred_at, th.thread_key) < ($1::timestamptz, $2::text))
           AND ($4::text IS NULL OR COALESCE(s.status, 'open') = $4::text)
           AND (
             $5::text IS NULL
             OR ($5::text = '__unassigned__' AND s.assignee_actor_id IS NULL)
             OR ($5::text <> '__unassigned__' AND s.assignee_actor_id = $5::text)
           )
         ORDER BY th.latest_occurred_at DESC, th.thread_key DESC
         LIMIT $3
       ),
       acts AS (
         SELECT
           ranked.id,
           ranked.object_slug,
           ranked.record_id,
           ranked.summary,
           ranked.body_text,
           ranked.actor_id,
           ranked.actor_kind,
           ranked.occurred_at::text AS occurred_at,
           ranked.thread_key,
           ranked.mailbox_id,
           ranked.external_message_id,
           ranked.sync_direction,
           ranked.provider_thread_id,
           ranked.rfc_message_id,
           ranked.in_reply_to,
           ranked.subject_metadata,
           ranked.privacy_tier,
           m.email_address AS mailbox_email,
           m.provider AS mailbox_provider
         FROM (
           SELECT
             er.*,
             row_number() OVER (PARTITION BY er.thread_key ORDER BY er.occurred_at DESC, er.id DESC) AS msg_rn
           FROM email_rows er
           JOIN page_threads pt ON pt.thread_key = er.thread_key
         ) ranked
         LEFT JOIN public.crm_mailboxes m ON m.id = ranked.mailbox_id
         WHERE ranked.msg_rn <= 100
         ORDER BY ranked.occurred_at DESC, ranked.id DESC
       ),
       record_keys AS (
         SELECT DISTINCT object_slug, record_id
         FROM acts
       )
       SELECT jsonb_build_object(
         'page_threads', COALESCE((SELECT jsonb_agg(row_to_json(pt)) FROM page_threads pt), '[]'::jsonb),
         'activities', COALESCE((SELECT jsonb_agg(row_to_json(a)) FROM acts a), '[]'::jsonb),
         'deals', COALESCE((
           SELECT jsonb_agg(row_to_json(d))
           FROM (
             SELECT d.id, d.title, d.owner_id, p.primary_email_norm
             FROM public.crm_deals d
             LEFT JOIN public.crm_people p ON p.id = d.primary_person_id
             WHERE d.id IN (SELECT record_id FROM record_keys WHERE object_slug = 'deal')
           ) d
         ), '[]'::jsonb),
         'people', COALESCE((
           SELECT jsonb_agg(row_to_json(p))
           FROM (
             SELECT id, first_name, last_name, owner_id, primary_email_norm
             FROM public.crm_people
             WHERE id IN (SELECT record_id FROM record_keys WHERE object_slug = 'person')
           ) p
         ), '[]'::jsonb),
         'companies', COALESCE((
           SELECT jsonb_agg(row_to_json(c))
           FROM (
             SELECT id, name, owner_id
             FROM public.crm_companies
             WHERE id IN (SELECT record_id FROM record_keys WHERE object_slug = 'company')
           ) c
         ), '[]'::jsonb),
         'custom_records', COALESCE((
           SELECT jsonb_agg(row_to_json(cr))
           FROM (
             SELECT r.id, o.slug AS object_slug, r.owner_id
             FROM public.crm_custom_records r
             JOIN public.crm_object_definitions o ON o.org_id = r.org_id AND o.id = r.object_id
             WHERE r.id IN (SELECT record_id FROM record_keys WHERE object_slug NOT IN ('deal', 'person', 'company'))
           ) cr
         ), '[]'::jsonb),
         'states', COALESCE((
           SELECT jsonb_agg(row_to_json(s))
           FROM (
             SELECT thread_key, status, assignee_actor_id, priority, snoozed_until, tags_json, updated_at
             FROM public.crm_inbox_thread_states
             WHERE thread_key IN (SELECT thread_key FROM page_threads)
           ) s
         ), '[]'::jsonb),
         'notes', COALESCE((
           SELECT jsonb_agg(row_to_json(n) ORDER BY n.created_at ASC, n.id ASC)
           FROM (
             SELECT id, thread_key, author_actor_id, author_name, body_text, mentions_json, created_at
             FROM public.crm_inbox_thread_notes
             WHERE thread_key IN (SELECT thread_key FROM page_threads)
             ORDER BY created_at DESC, id DESC
             LIMIT 200
           ) n
         ), '[]'::jsonb)
       ) AS payload`,
      [cursorOccurredAt, cursorThreadKey, limit + 1, statusFilter, assigneeFilter],
    );

    const payload = res.rows[0]?.payload;
    const rawPageThreads = payload?.page_threads ?? [];
    const hasMore = rawPageThreads.length > limit;
    const pageThreads = hasMore ? rawPageThreads.slice(0, limit) : rawPageThreads;
    const pageThreadMeta = new Map(pageThreads.map((pt) => [pt.thread_key, pt]));
    const activities = payload?.activities ?? [];

    const grouped = new Map<
      string,
      {
        object_slug: string;
        record_id: string;
        mailbox_id: string | null;
        mailbox_email: string | null;
        mailbox_provider: string | null;
        provider_thread_id: string | null;
        latest_rfc_message_id: string | null;
        latest_external_message_id: string | null;
        latest_subject_metadata: string | null;
        latest_privacy_tier: string | null;
        messages: Array<{
          id: string;
          direction: 'inbound' | 'outbound';
          summary: string;
          body_text: string | null;
          actor_id: string;
          actor_kind: string;
          occurred_at: string;
          mailbox_id?: string | null;
          external_message_id?: string | null;
          provider_thread_id?: string | null;
          rfc_message_id?: string | null;
          in_reply_to?: string | null;
          subject_metadata?: string | null;
          simulated?: boolean;
        }>;
      }
    >();

    for (const row of activities) {
      if (!pageThreadMeta.has(row.thread_key)) continue;
      const lowerSummary = row.summary.toLowerCase();
      const direction: 'inbound' | 'outbound' =
        row.sync_direction === 'inbound' || row.sync_direction === 'outbound'
          ? row.sync_direction
          : lowerSummary.startsWith('inbound') ||
              lowerSummary.startsWith('received') ||
              lowerSummary.startsWith('email from ') ||
              row.actor_kind === 'buyer' ||
              row.actor_id === 'cloudflare-reply-worker'
            ? 'inbound'
            : 'outbound';
      const isSimulated =
        lowerSummary.startsWith('[simulated') ||
        lowerSummary.startsWith('simulated email');
      let entry = grouped.get(row.thread_key);
      if (!entry) {
        entry = {
          object_slug: row.object_slug,
          record_id: row.record_id,
          mailbox_id: null,
          mailbox_email: null,
          mailbox_provider: null,
          provider_thread_id: null,
          latest_rfc_message_id: null,
          latest_external_message_id: null,
          latest_subject_metadata: null,
          latest_privacy_tier: row.privacy_tier ?? null,
          messages: [],
        };
        grouped.set(row.thread_key, entry);
      }
      if (row.mailbox_id && !entry.mailbox_id) {
        entry.mailbox_id = row.mailbox_id;
        entry.mailbox_email = row.mailbox_email;
        entry.mailbox_provider = row.mailbox_provider;
      }
      if (row.provider_thread_id && !entry.provider_thread_id) {
        entry.provider_thread_id = row.provider_thread_id;
      }
      if (row.rfc_message_id && !entry.latest_rfc_message_id) {
        entry.latest_rfc_message_id = row.rfc_message_id;
      }
      if (row.external_message_id && !entry.latest_external_message_id) {
        entry.latest_external_message_id = row.external_message_id;
      }
      if (row.subject_metadata && !entry.latest_subject_metadata && entry.latest_privacy_tier !== 'metadata_only') {
        entry.latest_subject_metadata = row.subject_metadata;
      }
      entry.messages.push({
        id: row.id,
        direction,
        summary: row.summary,
        body_text: row.body_text,
        actor_id: row.actor_id,
        actor_kind: row.actor_kind,
        occurred_at: row.occurred_at,
        ...(row.mailbox_id
          ? {
              mailbox_id: row.mailbox_id,
              external_message_id: row.external_message_id,
              ...(row.provider_thread_id ? { provider_thread_id: row.provider_thread_id } : {}),
              ...(row.rfc_message_id ? { rfc_message_id: row.rfc_message_id } : {}),
              ...(row.in_reply_to ? { in_reply_to: row.in_reply_to } : {}),
              ...(row.subject_metadata ? { subject_metadata: row.subject_metadata } : {}),
            }
          : {}),
        ...(isSimulated ? { simulated: true } : {}),
      });
    }

    const titles = new Map<string, { title: string; email: string | null }>();
    const owners = new Map<string, string | null>();
    for (const r of payload?.deals ?? []) {
      titles.set(`deal:${r.id}`, { title: r.title, email: r.primary_email_norm });
      owners.set(`deal:${r.id}`, r.owner_id);
    }
    for (const r of payload?.people ?? []) {
      const name = `${r.first_name ?? ''} ${r.last_name ?? ''}`.trim() || r.primary_email_norm || r.id;
      titles.set(`person:${r.id}`, { title: name, email: r.primary_email_norm });
      owners.set(`person:${r.id}`, r.owner_id);
    }
    for (const r of payload?.companies ?? []) {
      titles.set(`company:${r.id}`, { title: r.name, email: null });
      owners.set(`company:${r.id}`, r.owner_id);
    }
    for (const r of payload?.custom_records ?? []) {
      owners.set(`${r.object_slug}:${r.id}`, r.owner_id);
    }

    const stateByKey = new Map((payload?.states ?? []).map((s) => [s.thread_key, s]));
    const notesByKey = new Map<
      string,
      Array<{
        id: string;
        author_actor_id: string;
        author_name: string | null;
        body_text: string;
        mentions: string[];
        created_at: string;
      }>
    >();
    for (const n of payload?.notes ?? []) {
      const list = notesByKey.get(n.thread_key) ?? [];
      list.push({
        id: n.id,
        author_actor_id: n.author_actor_id,
        author_name: n.author_name,
        body_text: n.body_text,
        mentions: Array.isArray(n.mentions_json) ? n.mentions_json : [],
        created_at: new Date(n.created_at).toISOString(),
      });
      notesByKey.set(n.thread_key, list);
    }

    const emailRegex = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
    const threads = pageThreads.flatMap((pt) => {
      const g = grouped.get(pt.thread_key);
      if (!g || g.messages.length === 0) return [];
      const latest = g.messages[0]!;
      const recordKey = `${g.object_slug}:${g.record_id}`;
      const meta = titles.get(recordKey);
      const extractedEmail = meta?.email ?? emailRegex.exec(latest.summary)?.[0] ?? null;
      const st = stateByKey.get(pt.thread_key);
      const threadNotes = notesByKey.get(pt.thread_key) ?? [];
      const latestSubject =
        latest.subject_metadata ??
        (g.latest_privacy_tier === 'metadata_only' ? latest.summary : g.latest_subject_metadata ?? latest.summary);
      return [
        {
          thread_key: pt.thread_key,
          object_slug: g.object_slug,
          record_id: g.record_id,
          owner_id: owners.get(recordKey) ?? null,
          record_title: meta?.title ?? `${g.object_slug} ${g.record_id.slice(0, 8)}`,
          contact_email: extractedEmail,
          mailbox_id: g.mailbox_id,
          mailbox_email: g.mailbox_email,
          mailbox_provider: g.mailbox_provider,
          provider_thread_id: g.provider_thread_id,
          thread_id: g.provider_thread_id,
          in_reply_to_message_id: g.latest_rfc_message_id ?? g.latest_external_message_id,
          latest_direction: latest.direction,
          latest_subject: latestSubject,
          latest_occurred_at: latest.occurred_at,
          message_count: Math.max(Number(pt.total_message_count ?? 0), g.messages.length),
          messages: [...g.messages].reverse(),
          triage_state: {
            status: st?.status ?? 'open',
            assignee_actor_id: st?.assignee_actor_id ?? null,
            priority: st?.priority ?? 'normal',
            snoozed_until: st?.snoozed_until ? new Date(st.snoozed_until).toISOString() : null,
            tags: Array.isArray(st?.tags_json) ? st.tags_json : [],
            updated_at: st?.updated_at ? new Date(st.updated_at).toISOString() : null,
          },
          internal_notes: threadNotes,
          internal_note_count: threadNotes.length,
        },
      ];
    });

    const lastPageThread = pageThreads[pageThreads.length - 1];
    const next_cursor =
      hasMore && lastPageThread
        ? Buffer.from(
            JSON.stringify({
              occurred_at: lastPageThread.latest_occurred_at,
              thread_key: lastPageThread.thread_key,
            }),
            'utf8',
          ).toString('base64url')
        : null;

    return { threads, next_cursor };
  }

  async listInboxThreads(
    ctx: ActorContext,
    opts: { limit?: number; cursor?: string | null; status?: string; assignee?: string } = {},
  ) {
    const page = await this.listInboxThreadsPage(ctx, opts);
    return page.threads;
  }

  /**
   * 1-RTT single-connection read for `/v1/inbox/bootstrap` support tables
   * (email templates, cadence runs, sequence templates with metrics, OAuth bindings,
   * mailboxes, and calendars), replacing 7 separate queries and pool checkouts.
   */
  async getInboxSupportBootstrap(ctx: ActorContext): Promise<{
    templates: Array<Record<string, unknown>>;
    cadences: Array<Record<string, unknown>>;
    sequence_templates: SequenceTemplateWithMetrics[];
    bindings: Array<Record<string, unknown>>;
    mailboxes: Array<Record<string, unknown>>;
    calendars: Array<Record<string, unknown>>;
  }> {
    const res = await withOrgReadQuery<{
      payload: {
        templates: Array<Record<string, unknown>>;
        cadences: Array<Record<string, unknown>>;
        seq_templates: StoredSequence[];
        seq_runs: Array<{ cadence_name: string; status: string; count: number }>;
        bindings: Array<Record<string, unknown>>;
        mailboxes: Array<Record<string, unknown>>;
        calendars: Array<Record<string, unknown>>;
      };
    }>(
      this.pool,
      ctx.orgId,
      `SELECT jsonb_build_object(
         'templates', COALESCE((
           SELECT jsonb_agg(row_to_json(t) ORDER BY t.category ASC, t.name ASC)
           FROM (
             SELECT id, slug, name, category, subject_template, body_template, variables_json, created_by, created_at, updated_at
             FROM public.crm_email_templates
             ORDER BY category ASC, name ASC
           ) t
         ), '[]'::jsonb),
         'cadences', COALESCE((
           SELECT jsonb_agg(row_to_json(c) ORDER BY c.started_at DESC)
           FROM (
             SELECT r.*, p.primary_email_norm AS person_email, p.first_name, p.last_name
             FROM public.crm_cadence_runs r
             JOIN public.crm_people p ON p.org_id = r.org_id AND p.id = r.person_id
             ORDER BY r.started_at DESC
             LIMIT 100
           ) c
         ), '[]'::jsonb),
         'seq_templates', COALESCE((
           SELECT jsonb_agg(to_jsonb(st) || jsonb_build_object('revision_time', extract(epoch FROM st.updated_at)::text)
                            ORDER BY st.updated_at DESC, st.id DESC)
           FROM public.crm_sequence_templates st
         ), '[]'::jsonb),
         'seq_runs', COALESCE((
           SELECT jsonb_agg(jsonb_build_object('cadence_name', r.cadence_slug, 'status', r.status, 'count', r.cnt))
           FROM (
             SELECT r.cadence_slug, r.status, count(*)::int AS cnt
             FROM public.crm_cadence_runs r
             WHERE EXISTS (
               SELECT 1 FROM public.crm_sequence_templates t WHERE r.cadence_slug IN (t.slug, t.name)
             )
             GROUP BY r.cadence_slug, r.status
           ) r
         ), '[]'::jsonb),
         'bindings', COALESCE((
           SELECT jsonb_agg(row_to_json(b) ORDER BY b.updated_at DESC)
           FROM (
             SELECT id, owner_id, binding_ref, provider, account_email, scopes_json,
                    token_expires_at::text AS token_expires_at, status, last_refreshed_at::text AS last_refreshed_at,
                    last_error, created_at::text AS created_at, updated_at::text AS updated_at
             FROM public.crm_oauth_sealed_bindings
             ORDER BY updated_at DESC
           ) b
         ), '[]'::jsonb),
         'mailboxes', COALESCE((
           SELECT jsonb_agg(row_to_json(mb) ORDER BY mb.created_at DESC)
           FROM (SELECT * FROM public.crm_mailboxes ORDER BY created_at DESC) mb
         ), '[]'::jsonb),
         'calendars', COALESCE((
           SELECT jsonb_agg(row_to_json(cal) ORDER BY cal.updated_at DESC, cal.id DESC)
           FROM (SELECT * FROM public.crm_calendar_connections ORDER BY updated_at DESC, id DESC) cal
         ), '[]'::jsonb)
       ) AS payload`,
    );
    const p = res.rows[0]?.payload;
    return {
      templates: p?.templates ?? [],
      cadences: p?.cadences ?? [],
      sequence_templates: sequenceTemplatesWithMetrics(p?.seq_templates ?? [], p?.seq_runs ?? []),
      bindings: p?.bindings ?? [],
      mailboxes: p?.mailboxes ?? [],
      calendars: p?.calendars ?? [],
    };
  }

  async uploadDealDocumentBlob(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    input: {
      title: string;
      doc_kind: string;
      filename: string;
      content_type: string;
      bytes: Buffer;
      share_with_buyer_portal?: boolean;
    },
  ): Promise<Record<string, unknown>> {
    const safeFilename = input.filename.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 180) || 'document.pdf';
    const sha256Hex = createHash('sha256').update(input.bytes).digest('hex');
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const docRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_deal_documents
          (org_id, object_slug, record_id, title, doc_kind, storage_ref, content_type, byte_size, share_with_buyer_portal, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, 'blob:pending', $6, $7, $8, $9)
         RETURNING *`,
        [
          ctx.orgId,
          objectSlug,
          recordId,
          input.title,
          input.doc_kind,
          input.content_type,
          input.bytes.byteLength,
          Boolean(input.share_with_buyer_portal),
          ctx.actorId,
        ],
      );
      const doc = docRes.rows[0]!;
      const docId = String(doc.id);
      const storageRef = `blob:${docId}`;
      await client.query(
        `UPDATE public.crm_deal_documents SET storage_ref = $1 WHERE id = $2`,
        [storageRef, docId],
      );
      await client.query(
        `INSERT INTO public.crm_document_blobs
          (org_id, document_id, filename, content_type, byte_size, sha256_hex, content_bytes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [ctx.orgId, docId, safeFilename, input.content_type, input.bytes.byteLength, sha256Hex, input.bytes],
      );
      return { ...doc, storage_ref: storageRef, filename: safeFilename, sha256_hex: sha256Hex };
    });
  }

  async getDealDocumentBlob(
    ctx: ActorContext,
    documentId: string,
  ): Promise<{ filename: string; content_type: string; byte_size: number; sha256_hex: string; content_bytes: Buffer } | null> {
    const res = await withOrgReadQuery<{
      filename: string;
      content_type: string;
      byte_size: number;
      sha256_hex: string;
      content_bytes: Buffer;
    }>(
      this.pool,
      ctx.orgId,
      `SELECT filename, content_type, byte_size, sha256_hex, content_bytes
       FROM public.crm_document_blobs
       WHERE document_id = $1`,
      [documentId],
    );
    return res.rows[0] ?? null;
  }

  async getSharedDealDocumentBlob(
    orgId: string,
    dealId: string,
    documentId: string,
  ): Promise<{ filename: string; content_type: string; byte_size: number; sha256_hex: string; content_bytes: Buffer } | null> {
    const res = await withOrgReadQuery<{
      filename: string;
      content_type: string;
      byte_size: number;
      sha256_hex: string;
      content_bytes: Buffer;
    }>(
      this.pool,
      orgId,
      `SELECT b.filename, b.content_type, b.byte_size, b.sha256_hex, b.content_bytes
       FROM public.crm_document_blobs b
       INNER JOIN public.crm_deal_documents d ON d.id = b.document_id
       WHERE d.object_slug = 'deal'
         AND d.record_id = $1
         AND d.id = $2
         AND d.share_with_buyer_portal = true`,
      [dealId, documentId],
    );
    return res.rows[0] ?? null;
  }
}
