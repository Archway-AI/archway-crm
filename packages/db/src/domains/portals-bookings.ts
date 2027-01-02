import type { Pool, PoolClient } from 'pg';
import { normalizeDomain, normalizeEmail } from '@archwayai/crm-contracts';
import { enqueueBuyerEffectTx } from '../buyer-outbox.js';
import { withOrgReadQuery, withOrgTx, withOrgWriteQuery } from '../pool.js';
import { CrmDomainError, type ActorContext, type CrmRepository } from '../repository.js';
import {
  hasBusyIntervalConflict,
  isSlotWithinWorkingHours,
  normalizeWorkingHours,
  parseExternalBusyIntervals,
  type WorkingHoursRule,
} from '../workspace.js';

function isPgExclusionViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === '23P01');
}

export async function createPortalToken(
  pool: Pool,
  ctx: ActorContext,
  input: {
    kind: 'quote_room' | 'lead_form' | 'booking_link';
    slug?: string;
    target_object_slug?: string;
    target_record_id?: string;
    tokenSha256: string;
    expiresAt: string;
    config?: Record<string, unknown>;
  },
): Promise<Record<string, unknown>> {
  return withOrgTx(pool, ctx.orgId, async (client) => {
    const res = await client.query<Record<string, unknown>>(
      `INSERT INTO public.crm_portal_tokens
        (org_id, kind, slug, target_object_slug, target_record_id, token_sha256, config_json, expires_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::timestamptz, $9)
       RETURNING id, org_id, kind, slug, target_object_slug, target_record_id, config_json, expires_at, created_at`,
      [
        ctx.orgId,
        input.kind,
        input.slug ?? null,
        input.target_object_slug ?? null,
        input.target_record_id ?? null,
        input.tokenSha256,
        JSON.stringify(input.config ?? {}),
        input.expiresAt,
        ctx.actorId,
      ],
    );
    return res.rows[0]!;
  });
}

export async function findActiveQuoteRoomToken(
  pool: Pool,
  ctx: ActorContext,
  quoteId: string,
  tokenSha256: string,
): Promise<Record<string, unknown> | null> {
  const res = await withOrgReadQuery<Record<string, unknown>>(
    pool,
    ctx.orgId,
    `SELECT id, org_id, kind, slug, target_object_slug, target_record_id, config_json, expires_at, created_at
     FROM public.crm_portal_tokens
     WHERE kind = 'quote_room'
       AND target_record_id = $1::uuid
       AND token_sha256 = $2
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > now())
     LIMIT 1`,
    [quoteId, tokenSha256],
  );
  return res.rows[0] ?? null;
}

export async function resolvePortalToken(
  pool: Pool,
  orgId: string,
  tokenSha256: string,
  expectedKind: 'quote_room' | 'lead_form' | 'booking_link',
): Promise<Record<string, unknown>> {
  return withOrgTx(pool, orgId, async (client) => {
    const res = await client.query<Record<string, unknown>>(
      `UPDATE public.crm_portal_tokens
       SET access_count = access_count + 1, last_accessed_at = now()
       WHERE token_sha256 = $1
         AND kind = $2
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > now())
       RETURNING *`,
      [tokenSha256, expectedKind],
    );
    const row = res.rows[0];
    if (!row) {
      throw new CrmDomainError(404, 'PORTAL_TOKEN_INVALID', 'Portal link is invalid, expired, or revoked');
    }
    return row;
  });
}

export async function listPortalTokens(
  pool: Pool,
  ctx: ActorContext,
  kind?: 'quote_room' | 'lead_form' | 'booking_link',
): Promise<Array<Record<string, unknown>>> {
  if (kind === 'quote_room') {
    const rooms = await withOrgReadQuery<Record<string, unknown>>(
      pool,
      ctx.orgId,
      `WITH links AS (
         SELECT id, org_id, kind, slug, target_object_slug, target_record_id, config_json,
                access_count, last_accessed_at, expires_at, revoked_at, created_by, created_at,
                row_number() OVER (ORDER BY created_at DESC, id DESC) AS position
         FROM public.crm_portal_tokens
         WHERE kind = 'quote_room'
       )
       SELECT l.id, l.kind, l.slug, l.target_object_slug, l.target_record_id, l.config_json,
              l.access_count, l.last_accessed_at, l.expires_at, l.revoked_at, l.created_by, l.created_at,
              q.title AS quote_title, q.version_num, c.name AS company_name
       FROM links l
       LEFT JOIN public.crm_quotes q ON q.org_id = l.org_id AND q.id = l.target_record_id
       LEFT JOIN public.crm_deals d ON d.org_id = q.org_id AND d.id = q.deal_id
       LEFT JOIN public.crm_companies c ON c.org_id = d.org_id AND c.id = d.company_id
       WHERE l.position <= 100 OR (l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > now()))
       ORDER BY l.position`,
    );
    return rooms.rows;
  }
  const res = kind
    ? await withOrgReadQuery<Record<string, unknown>>(
        pool,
        ctx.orgId,
        `SELECT id, kind, slug, target_object_slug, target_record_id, config_json,
                access_count, last_accessed_at, expires_at, revoked_at, created_by, created_at
         FROM public.crm_portal_tokens
         WHERE kind = $1
         ORDER BY created_at DESC
         LIMIT 100`,
        [kind],
      )
    : await withOrgReadQuery<Record<string, unknown>>(
        pool,
        ctx.orgId,
        `SELECT id, kind, slug, target_object_slug, target_record_id, config_json,
                access_count, last_accessed_at, expires_at, revoked_at, created_by, created_at
         FROM public.crm_portal_tokens
         ORDER BY created_at DESC
         LIMIT 100`,
      );
  return res.rows;
}

export async function revokePortalToken(
  pool: Pool,
  ctx: ActorContext,
  id: string,
): Promise<Record<string, unknown>> {
  const res = await withOrgWriteQuery<Record<string, unknown>>(
    pool,
    ctx.orgId,
    `UPDATE public.crm_portal_tokens
     SET revoked_at = now()
     WHERE id = $1 AND revoked_at IS NULL
     RETURNING id, kind, slug, revoked_at`,
    [id],
  );
  const row = res.rows[0];
  if (!row) {
    throw new CrmDomainError(404, 'PORTAL_TOKEN_NOT_FOUND', `Active portal token '${id}' not found`);
  }
  return row;
}

export async function getPublicLeadForm(
  pool: Pool,
  orgId: string,
  tokenSha256: string,
): Promise<Record<string, unknown>> {
  const res = await withOrgReadQuery<Record<string, unknown>>(
    pool,
    orgId,
    `SELECT id, slug, config_json, expires_at
     FROM public.crm_portal_tokens
     WHERE token_sha256 = $1
       AND kind = 'lead_form'
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > now())
     LIMIT 1`,
    [tokenSha256],
  );
  const row = res.rows[0];
  if (!row) {
    throw new CrmDomainError(404, 'PORTAL_TOKEN_INVALID', 'Lead form link is invalid, expired, or revoked');
  }
  return row;
}

export async function createPublicBooking(
  pool: Pool,
  core: CrmRepository,
  orgId: string,
  tokenSha256: string,
  input: {
    guest_name: string;
    guest_email: string;
    company_name?: string;
    slot_start_at: string;
    duration_minutes?: number;
    timezone?: string;
    notes?: string;
  },
  opts: {
    externalBusy?: ReadonlyArray<{ start: string; end: string }>;
    restIdempotencyKey?: string | null;
    onBeforeCommitTx?: (
      client: PoolClient,
      committed: {
        booking: Record<string, unknown>;
        personId: string;
        companyId: string | null;
        outboxEffectKey: string;
      },
    ) => Promise<void>;
  } = {},
): Promise<{
  booking: Record<string, unknown>;
  personId: string;
  companyId: string | null;
  outboxEffectKey: string;
}> {
  const portal = await resolvePortalToken(pool, orgId, tokenSha256, 'booking_link');
  const cfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
  const configuredDuration =
    typeof cfg.duration_minutes === 'number' &&
    Number.isFinite(cfg.duration_minutes) &&
    cfg.duration_minutes >= 15 &&
    cfg.duration_minutes <= 120
      ? Math.round(cfg.duration_minutes)
      : null;
  const durationMin = input.duration_minutes ?? configuredDuration ?? 30;
  if (!Number.isInteger(durationMin) || durationMin < 15 || durationMin > 120) {
    throw new CrmDomainError(
      422,
      'INVALID_BOOKING_DURATION',
      'duration_minutes must be an integer between 15 and 120',
    );
  }
  if (configuredDuration !== null && durationMin !== configuredDuration) {
    throw new CrmDomainError(
      422,
      'INVALID_BOOKING_DURATION',
      `This booking link requires a ${configuredDuration}-minute duration`,
    );
  }

  const startMs = Date.parse(input.slot_start_at);
  if (!input.slot_start_at || !Number.isFinite(startMs)) {
    throw new CrmDomainError(422, 'INVALID_BOOKING_SLOT', 'slot_start_at must be a valid ISO-8601 timestamp');
  }
  if (startMs <= Date.now()) {
    throw new CrmDomainError(422, 'BOOKING_SLOT_IN_PAST', 'Cannot book a time slot in the past');
  }
  const startDate = new Date(startMs);
  const endDate = new Date(startMs + durationMin * 60_000);
  const externalBusyIntervals = parseExternalBusyIntervals(opts.externalBusy);
  const portalHost =
    typeof cfg.host_owner_id === 'string' && cfg.host_owner_id.trim()
      ? cfg.host_owner_id.trim()
      : portal.created_by
        ? String(portal.created_by)
        : null;

  try {
    return await withOrgTx(pool, orgId, async (client) => {
      const calRes = await client.query<{
        owner_id: string;
        timezone: string;
        working_hours_json: Partial<WorkingHoursRule> | null;
      }>(
        `SELECT owner_id, timezone, working_hours_json
         FROM public.crm_calendar_connections
         WHERE status = 'active'
           AND ($1::text IS NULL OR owner_id = $1::text)
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
        [portalHost],
      );
      const cal = calRes.rows[0] ?? null;
      const effectiveHost = cal?.owner_id ?? portalHost ?? 'sales_team';
      const hostTimezone = cal?.timezone ?? 'America/New_York';
      const effectiveWorkingHours = normalizeWorkingHours(cal?.working_hours_json);

      if (!isSlotWithinWorkingHours(startDate, endDate, effectiveWorkingHours, hostTimezone)) {
        throw new CrmDomainError(
          409,
          'BOOKING_SLOT_UNAVAILABLE',
          'Selected time slot is outside host availability',
        );
      }

      if (
        externalBusyIntervals.length > 0 &&
        hasBusyIntervalConflict(
          startDate.getTime(),
          endDate.getTime(),
          externalBusyIntervals,
          effectiveWorkingHours.bufferMinutes,
        )
      ) {
        throw new CrmDomainError(
          409,
          'BOOKING_SLOT_UNAVAILABLE',
          'Selected time slot conflicts with an external calendar commitment',
        );
      }

      // Serialize booking inserts per (org, host) before touching the GiST exclusion index
      // so concurrent overlapping requests deterministically hit 23P01 instead of GiST 40P01 deadlocks.
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`crm_booking:${orgId}:${effectiveHost}`],
      );

      // Reserve the slot first so crm_bookings_no_overlapping_confirmed_slots rejects concurrent collisions atomically.
      const bRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_bookings
          (org_id, portal_token_id, host_owner_id, guest_email_norm, guest_name, company_name, slot_start_at, slot_end_at, timezone, notes, rest_idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9, $10, $11)
         RETURNING *`,
        [
          orgId,
          portal.id,
          effectiveHost,
          input.guest_email.trim().toLowerCase(),
          input.guest_name,
          input.company_name ?? null,
          startDate.toISOString(),
          endDate.toISOString(),
          input.timezone ?? 'UTC',
          input.notes ?? null,
          opts.restIdempotencyKey ?? null,
        ],
      );
      const reserved = bRes.rows[0]!;

      const ctx: ActorContext = {
        orgId,
        actorId: effectiveHost,
        actorKind: 'flow',
        sourceKind: 'ui',
        role: 'admin',
      };
      const nameParts = input.guest_name.trim().split(/\s+/);
      const routed = await core.routeInboundLeadTx(client, ctx, {
        email: input.guest_email,
        first_name: nameParts[0] ?? input.guest_name,
        last_name: nameParts.slice(1).join(' ') || undefined,
        company_name: input.company_name,
        source: `booking:${String(portal.slug ?? 'public')}`,
        create_deal: false,
        round_robin_pool: [effectiveHost],
      });

      const linkedRes = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_bookings
         SET person_id = $2, company_id = $3
         WHERE id = $1
         RETURNING *`,
        [reserved.id, routed.person.id, routed.company.id],
      );
      const linked = linkedRes.rows[0]!;
      const bookingId = String(linked.id);
      const outboxEffectKey = `booking_create:${bookingId}`;

      await client.query(
        `INSERT INTO public.crm_activities
          (org_id, object_slug, record_id, kind, summary, body_text, actor_kind, actor_id, occurred_at)
         VALUES ($1, 'person', $2, 'meeting', $3, $4, 'person', $5, $6::timestamptz)`,
        [
          orgId,
          routed.person.id,
          `Booked ${durationMin}m meeting with ${effectiveHost} (${input.timezone ?? 'UTC'})`,
          input.notes ?? null,
          input.guest_email.trim().toLowerCase(),
          startDate.toISOString(),
        ],
      );

      await enqueueBuyerEffectTx(client, {
        orgId,
        effectKey: outboxEffectKey,
        kind: 'booking_created',
        payload: {
          booking_id: bookingId,
          host_owner_id: effectiveHost,
          person_id: String(routed.person.id),
          company_id: String(routed.company.id),
          guest_name: input.guest_name,
          guest_email: input.guest_email.trim().toLowerCase(),
          company_name: input.company_name ?? null,
          slot_start_at: startDate.toISOString(),
          slot_end_at: endDate.toISOString(),
          duration_minutes: durationMin,
          timezone: input.timezone ?? 'UTC',
          notes: input.notes ?? null,
        },
      });

      const result = {
        booking: linked,
        personId: String(routed.person.id),
        companyId: String(routed.company.id),
        outboxEffectKey,
      };
      if (opts.onBeforeCommitTx) {
        await opts.onBeforeCommitTx(client, result);
      }
      return result;
    });
  } catch (err) {
    if (isPgExclusionViolation(err)) {
      throw new CrmDomainError(
        409,
        'BOOKING_SLOT_UNAVAILABLE',
        'Selected time slot is no longer available',
      );
    }
    throw err;
  }
}

/** Automatically pauses active outbound cadences for a person when they book a meeting. */
export async function pauseActiveCadencesForPerson(
  pool: Pool,
  orgId: string,
  personId: string,
  reason = 'meeting_booked',
): Promise<Array<{ id: string; cadence_slug: string }>> {
  const res = await withOrgWriteQuery<{ id: string; cadence_slug: string }>(
    pool,
    orgId,
    `UPDATE public.crm_cadence_runs
     SET status = 'paused',
         stopped_reason = $2,
         updated_at = now()
     WHERE person_id = $1::uuid
       AND status = 'active'
     RETURNING id, cadence_slug`,
    [personId, reason],
  );
  return res.rows;
}

/** Resolves an identified website/product visitor to an existing person, company, and latest open deal. */
export async function findTrackerTarget(
  pool: Pool,
  orgId: string,
  input: { email?: string; domain?: string },
): Promise<{
  person: Record<string, unknown> | null;
  company: Record<string, unknown> | null;
  openDeal: Record<string, unknown> | null;
}> {
  const emailNorm = normalizeEmail(input.email);
  const emailDomain = emailNorm ? emailNorm.split('@')[1] ?? null : null;
  const FREE_DOMAINS = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'proton.me']);
  const domainNorm =
    normalizeDomain(input.domain) ?? (emailDomain && !FREE_DOMAINS.has(emailDomain) ? normalizeDomain(emailDomain) : null);

  if (!emailNorm && !domainNorm) {
    return { person: null, company: null, openDeal: null };
  }

  const res = await withOrgReadQuery<{
    person: Record<string, unknown> | null;
    company: Record<string, unknown> | null;
    open_deal: Record<string, unknown> | null;
  }>(
    pool,
    orgId,
    `WITH matched_person AS (
       SELECT * FROM public.crm_people
       WHERE $1::text IS NOT NULL AND primary_email_norm = $1 AND archived_at IS NULL
       LIMIT 1
     ),
     matched_company AS (
       SELECT c.* FROM public.crm_companies c
       WHERE c.archived_at IS NULL AND (
         c.id = (SELECT company_id FROM matched_person LIMIT 1)
         OR ($2::text IS NOT NULL AND c.domain_norm = $2)
       )
       ORDER BY (c.id = (SELECT company_id FROM matched_person LIMIT 1)) DESC NULLS LAST
       LIMIT 1
     ),
     matched_deal AS (
       SELECT d.* FROM public.crm_deals d
       WHERE d.archived_at IS NULL AND d.status = 'open' AND (
         d.primary_person_id = (SELECT id FROM matched_person LIMIT 1)
         OR d.company_id = (SELECT id FROM matched_company LIMIT 1)
       )
       ORDER BY d.updated_at DESC
       LIMIT 1
     )
     SELECT
       (SELECT row_to_json(matched_person.*) FROM matched_person) AS person,
       (SELECT row_to_json(matched_company.*) FROM matched_company) AS company,
       (SELECT row_to_json(matched_deal.*) FROM matched_deal) AS open_deal`,
    [emailNorm, domainNorm],
  );

  const row = res.rows[0];
  return {
    person: row?.person ?? null,
    company: row?.company ?? null,
    openDeal: row?.open_deal ?? null,
  };
}
