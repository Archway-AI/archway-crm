import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { withOrgRead, withOrgTx } from './pool.js';
import type { ActorContext } from './repository.js';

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

const DEFAULT_WORKING_HOURS: WorkingHoursRule = {
  days: [1, 2, 3, 4, 5],
  startHour: 9,
  endHour: 17,
  slotMinutes: 30,
  bufferMinutes: 15,
};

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
  fromDate?: Date;
  daysAhead?: number;
  maxSlots?: number;
  timezone?: string;
}): FreeBusySlot[] {
  const wh: WorkingHoursRule = {
    days: opts.workingHours?.days?.length ? opts.workingHours.days : DEFAULT_WORKING_HOURS.days,
    startHour: opts.workingHours?.startHour ?? DEFAULT_WORKING_HOURS.startHour,
    endHour: opts.workingHours?.endHour ?? DEFAULT_WORKING_HOURS.endHour,
    slotMinutes: Math.max(15, opts.workingHours?.slotMinutes ?? DEFAULT_WORKING_HOURS.slotMinutes),
    bufferMinutes: Math.max(0, opts.workingHours?.bufferMinutes ?? DEFAULT_WORKING_HOURS.bufferMinutes),
  };
  const tz = opts.timezone ?? 'America/New_York';
  const busy = opts.busyIntervals ?? [];
  const bufferMs = wh.bufferMinutes * 60_000;
  const slotMs = wh.slotMinutes * 60_000;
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

    for (let cursor = windowStartMs; cursor + slotMs <= windowEndMs && out.length < maxSlots; cursor += slotMs) {
      if (cursor < minStartMs) continue;
      const slotEnd = cursor + slotMs;
      const conflicts = busy.some((b) => cursor < b.endMs + bufferMs && slotEnd > b.startMs - bufferMs);
      if (conflicts) continue;

      const sDate = new Date(cursor);
      out.push({
        start_at: sDate.toISOString(),
        end_at: new Date(slotEnd).toISOString(),
        duration_minutes: wh.slotMinutes,
        day_label: dayFmt.format(sDate),
        time_label: timeFmt.format(sDate),
      });
    }
  }

  return out;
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
    return withOrgRead(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `SELECT * FROM public.crm_calendar_connections ORDER BY updated_at DESC`,
      );
      return res.rows;
    });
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
    return withOrgRead(this.pool, orgId, async (client) => {
      const res = await client.query<{
        id: string;
        owner_id: string;
        provider: 'google_calendar' | 'm365_calendar' | 'caldav' | 'local';
        calendar_email: string;
        connect_binding_ref: string | null;
        timezone: string;
        meeting_link_template: string | null;
      }>(
        hostOwnerId
          ? `SELECT id, owner_id, provider, calendar_email, connect_binding_ref, timezone, meeting_link_template
             FROM public.crm_calendar_connections
             WHERE owner_id = $1 AND status = 'active'
             ORDER BY updated_at DESC LIMIT 1`
          : `SELECT id, owner_id, provider, calendar_email, connect_binding_ref, timezone, meeting_link_template
             FROM public.crm_calendar_connections
             WHERE status = 'active'
             ORDER BY updated_at DESC LIMIT 1`,
        hostOwnerId ? [hostOwnerId] : [],
      );
      return res.rows[0] ?? null;
    });
  }

  async computeFreeBusySlots(
    orgId: string,
    hostOwnerId: string | null,
    opts: {
      daysAhead?: number;
      maxSlots?: number;
      fromDate?: Date;
      externalBusy?: Array<{ start: string; end: string }>;
    } = {},
  ): Promise<{
    host_owner_id: string;
    timezone: string;
    meeting_link_template: string | null;
    slots: FreeBusySlot[];
  }> {
    const data = await withOrgRead(this.pool, orgId, async (client) => {
      const calRes = await client.query<{
        owner_id: string;
        timezone: string;
        working_hours_json: WorkingHoursRule;
        meeting_link_template: string | null;
      }>(
        hostOwnerId
          ? `SELECT owner_id, timezone, working_hours_json, meeting_link_template
             FROM public.crm_calendar_connections
             WHERE owner_id = $1 AND status = 'active'
             ORDER BY updated_at DESC LIMIT 1`
          : `SELECT owner_id, timezone, working_hours_json, meeting_link_template
             FROM public.crm_calendar_connections
             WHERE status = 'active'
             ORDER BY updated_at DESC LIMIT 1`,
        hostOwnerId ? [hostOwnerId] : [],
      );
      const cal = calRes.rows[0] ?? null;
      const effectiveHost = cal?.owner_id ?? hostOwnerId ?? 'sales_team';

      const bookingsRes = await client.query<{
        slot_start_at: string;
        slot_end_at: string;
      }>(
        `SELECT slot_start_at::text, slot_end_at::text
         FROM public.crm_bookings
         WHERE host_owner_id = $1
           AND status <> 'cancelled'
           AND slot_end_at > now()
           AND slot_start_at <= now() + interval '30 days'`,
        [effectiveHost],
      );
      return { cal, effectiveHost, bookings: bookingsRes.rows };
    });

    const busyIntervals: Array<{ startMs: number; endMs: number }> = data.bookings.map((b) => ({
      startMs: new Date(b.slot_start_at).getTime(),
      endMs: new Date(b.slot_end_at).getTime(),
    }));
    for (const ext of opts.externalBusy ?? []) {
      const s = new Date(ext.start).getTime();
      const e = new Date(ext.end).getTime();
      if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
        busyIntervals.push({ startMs: s, endMs: e });
      }
    }

    const timezone = data.cal?.timezone ?? 'America/New_York';
    const slots = generateFreeBusySlots({
      workingHours: data.cal?.working_hours_json ?? DEFAULT_WORKING_HOURS,
      busyIntervals,
      fromDate: opts.fromDate,
      daysAhead: opts.daysAhead ?? 7,
      maxSlots: opts.maxSlots ?? 9,
      timezone,
    });

    return {
      host_owner_id: data.effectiveHost,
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
    return withOrgRead(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `SELECT * FROM public.crm_deal_documents
         WHERE object_slug = $1 AND record_id = $2
         ORDER BY created_at DESC`,
        [objectSlug, recordId],
      );
      return res.rows;
    });
  }

  async listSharedQuoteDocuments(orgId: string, dealId: string): Promise<Array<Record<string, unknown>>> {
    return withOrgRead(this.pool, orgId, async (client) => {
      const res = await client.query(
        `SELECT id, title, doc_kind, storage_ref, content_type, byte_size, created_at
         FROM public.crm_deal_documents
         WHERE object_slug = 'deal' AND record_id = $1 AND share_with_buyer_portal = true
         ORDER BY created_at DESC`,
        [dealId],
      );
      return res.rows;
    });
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
    return withOrgRead(this.pool, ctx.orgId, async (client) => {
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
      const res = await client.query(
        `SELECT * FROM public.crm_account_memories
         ${where}
         ORDER BY created_at DESC
         LIMIT $${params.length}`,
        params,
      );
      return res.rows;
    });
  }

  async listEmailTemplates(ctx: ActorContext): Promise<Array<Record<string, unknown>>> {
    return withOrgRead(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, slug, name, category, subject_template, body_template, variables_json, created_by, created_at, updated_at
         FROM public.crm_email_templates
         ORDER BY category ASC, name ASC`,
      );
      return res.rows;
    });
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

  async listInboxThreads(
    ctx: ActorContext,
    opts: { limit?: number } = {},
  ): Promise<
    Array<{
      thread_key: string;
      object_slug: string;
      record_id: string;
      /** Owner of the parent record. Null when it is unowned or no longer resolves. */
      owner_id: string | null;
      record_title: string;
      contact_email: string | null;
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
      }>;
    }>
  > {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
    return withOrgRead(this.pool, ctx.orgId, async (client) => {
      const actRes = await client.query<{
        id: string;
        object_slug: string;
        record_id: string;
        summary: string;
        body_text: string | null;
        actor_id: string;
        actor_kind: string;
        occurred_at: string;
      }>(
        `SELECT id, object_slug, record_id, summary, body_text, actor_id, actor_kind, occurred_at::text
         FROM public.crm_activities
         WHERE kind = 'email'
         ORDER BY occurred_at DESC, id DESC
         LIMIT 250`,
      );

      const grouped = new Map<
        string,
        {
          object_slug: string;
          record_id: string;
          messages: Array<{
            id: string;
            direction: 'inbound' | 'outbound';
            summary: string;
            body_text: string | null;
            actor_id: string;
            actor_kind: string;
            occurred_at: string;
          }>;
        }
      >();

      const dealIds = new Set<string>();
      const personIds = new Set<string>();
      const companyIds = new Set<string>();
      const customIds = new Set<string>();

      for (const row of actRes.rows) {
        const key = `${row.object_slug}:${row.record_id}`;
        const lowerSummary = row.summary.toLowerCase();
        const isInbound =
          lowerSummary.startsWith('inbound') ||
          lowerSummary.startsWith('received') ||
          row.actor_kind === 'buyer' ||
          row.actor_id === 'cloudflare-reply-worker';
        let entry = grouped.get(key);
        if (!entry) {
          entry = { object_slug: row.object_slug, record_id: row.record_id, messages: [] };
          grouped.set(key, entry);
          if (row.object_slug === 'deal') dealIds.add(row.record_id);
          else if (row.object_slug === 'person') personIds.add(row.record_id);
          else if (row.object_slug === 'company') companyIds.add(row.record_id);
          else customIds.add(row.record_id);
        }
        entry.messages.push({
          id: row.id,
          direction: isInbound ? 'inbound' : 'outbound',
          summary: row.summary,
          body_text: row.body_text,
          actor_id: row.actor_id,
          actor_kind: row.actor_kind,
          occurred_at: row.occurred_at,
        });
      }

      const titles = new Map<string, { title: string; email: string | null }>();
      const owners = new Map<string, string | null>();

      const [dRes, pRes, cRes, customRes] = await Promise.all([
        dealIds.size > 0
          ? client.query<{
              id: string;
              title: string;
              owner_id: string | null;
              primary_email_norm: string | null;
            }>(
              `SELECT d.id, d.title, d.owner_id, p.primary_email_norm
               FROM public.crm_deals d
               LEFT JOIN public.crm_people p ON p.id = d.primary_person_id
               WHERE d.id = ANY($1::uuid[])`,
              [Array.from(dealIds)],
            )
          : Promise.resolve(null),
        personIds.size > 0
          ? client.query<{
              id: string;
              first_name: string | null;
              last_name: string | null;
              owner_id: string | null;
              primary_email_norm: string | null;
            }>(
              `SELECT id, first_name, last_name, owner_id, primary_email_norm
               FROM public.crm_people
               WHERE id = ANY($1::uuid[])`,
              [Array.from(personIds)],
            )
          : Promise.resolve(null),
        companyIds.size > 0
          ? client.query<{ id: string; name: string; owner_id: string | null }>(
              `SELECT id, name, owner_id FROM public.crm_companies WHERE id = ANY($1::uuid[])`,
              [Array.from(companyIds)],
            )
          : Promise.resolve(null),
        customIds.size > 0
          ? client.query<{ id: string; object_slug: string; owner_id: string | null }>(
              `SELECT r.id, o.slug AS object_slug, r.owner_id
               FROM public.crm_custom_records r
               JOIN public.crm_object_definitions o ON o.org_id = r.org_id AND o.id = r.object_id
               WHERE r.id = ANY($1::uuid[])`,
              [Array.from(customIds)],
            )
          : Promise.resolve(null),
      ]);

      if (dRes) {
        for (const r of dRes.rows) {
          titles.set(`deal:${r.id}`, { title: r.title, email: r.primary_email_norm });
          owners.set(`deal:${r.id}`, r.owner_id);
        }
      }
      if (pRes) {
        for (const r of pRes.rows) {
          const name = `${r.first_name ?? ''} ${r.last_name ?? ''}`.trim() || r.primary_email_norm || r.id;
          titles.set(`person:${r.id}`, { title: name, email: r.primary_email_norm });
          owners.set(`person:${r.id}`, r.owner_id);
        }
      }
      if (cRes) {
        for (const r of cRes.rows) {
          titles.set(`company:${r.id}`, { title: r.name, email: null });
          owners.set(`company:${r.id}`, r.owner_id);
        }
      }
      if (customRes) {
        for (const r of customRes.rows) {
          owners.set(`${r.object_slug}:${r.id}`, r.owner_id);
        }
      }

      const emailRegex = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
      const out = Array.from(grouped.entries()).map(([key, g]) => {
        const latest = g.messages[0]!;
        const meta = titles.get(key);
        const extractedEmail = meta?.email ?? emailRegex.exec(latest.summary)?.[0] ?? null;
        return {
          thread_key: key,
          object_slug: g.object_slug,
          record_id: g.record_id,
          owner_id: owners.get(key) ?? null,
          record_title: meta?.title ?? `${g.object_slug} ${g.record_id.slice(0, 8)}`,
          contact_email: extractedEmail,
          latest_direction: latest.direction,
          latest_subject: latest.summary,
          latest_occurred_at: latest.occurred_at,
          message_count: g.messages.length,
          messages: [...g.messages].reverse(),
        };
      });

      return out.slice(0, limit);
    });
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
    return withOrgRead(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<{
        filename: string;
        content_type: string;
        byte_size: number;
        sha256_hex: string;
        content_bytes: Buffer;
      }>(
        `SELECT filename, content_type, byte_size, sha256_hex, content_bytes
         FROM public.crm_document_blobs
         WHERE document_id = $1`,
        [documentId],
      );
      return res.rows[0] ?? null;
    });
  }

  async getSharedDealDocumentBlob(
    orgId: string,
    dealId: string,
    documentId: string,
  ): Promise<{ filename: string; content_type: string; byte_size: number; sha256_hex: string; content_bytes: Buffer } | null> {
    return withOrgRead(this.pool, orgId, async (client) => {
      const res = await client.query<{
        filename: string;
        content_type: string;
        byte_size: number;
        sha256_hex: string;
        content_bytes: Buffer;
      }>(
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
    });
  }
}
