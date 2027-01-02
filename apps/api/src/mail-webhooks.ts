import type { Context, Hono } from 'hono';
import { normalizeEmail } from '@archwayai/crm-contracts';
import {
  CrmRepository,
  CrmWave6Repository,
  recordEmailSuppressionsTx,
  suppressAllPersonEmailsTx,
  withOrgTx,
  type ActorContext,
} from '@archwayai/crm-db';
import { verifyResendSvixSignature, verifySignedRecordReplyTo } from '@archwayai/crm-mail';
import { verifyUnsubscribeToken } from '@archwayai/crm-workers';

const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface MailWebhookRoutesDeps {
  repo: CrmRepository;
  wave6: CrmWave6Repository;
  trackingSecret: string;
  replySigningSecret?: string;
  resendWebhookSecret?: string;
  emitEvent?: (orgId: string, eventName: string, properties: Record<string, unknown>) => Promise<void>;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderUnsubscribeHtml(opts: { ok: boolean; email?: string; message: string }): string {
  const title = opts.ok ? 'You have been unsubscribed' : 'Unsubscribe link unavailable';
  const emailLine = opts.email ? `<p style="color:#475569;font-size:14px;">Address: <strong>${escapeHtml(opts.email)}</strong></p>` : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:48px 16px;">
  <main style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:32px;box-shadow:0 1px 2px rgba(15,23,42,0.06);">
    <h1 style="margin:0 0 12px;font-size:20px;line-height:1.3;">${escapeHtml(title)}</h1>
    <p style="margin:0 0 12px;color:#334155;font-size:15px;line-height:1.5;">${escapeHtml(opts.message)}</p>
    ${emailLine}
  </main>
</body>
</html>`;
}

function renderUnsubscribeConfirmHtml(opts: { token: string; email?: string }): string {
  const title = 'Confirm Unsubscribe';
  const actionUrl = `/v1/public/unsubscribe/${encodeURIComponent(opts.token)}`;
  const emailLine = opts.email
    ? `<p style="margin:0 0 16px;color:#475569;font-size:14px;">Address: <strong>${escapeHtml(opts.email)}</strong></p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:48px 16px;">
  <main style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:32px;box-shadow:0 1px 2px rgba(15,23,42,0.06);">
    <h1 style="margin:0 0 12px;font-size:20px;line-height:1.3;">${escapeHtml(title)}</h1>
    <p style="margin:0 0 16px;color:#334155;font-size:15px;line-height:1.5;">Click the button below to opt out of future outreach emails.</p>
    ${emailLine}
    <form method="POST" action="${escapeHtml(actionUrl)}">
      <input type="hidden" name="List-Unsubscribe" value="One-Click" />
      <button type="submit" style="background:#0f172a;color:#ffffff;border:0;border-radius:8px;padding:10px 18px;font-size:14px;font-weight:600;cursor:pointer;">Confirm Unsubscribe</button>
    </form>
  </main>
</body>
</html>`;
}

function extractResendTags(rawTags: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (Array.isArray(rawTags)) {
    for (const item of rawTags) {
      if (item && typeof item === 'object' && 'name' in item && 'value' in item) {
        const name = String((item as { name?: unknown }).name ?? '').trim().toLowerCase();
        const value = String((item as { value?: unknown }).value ?? '').trim();
        if (name && value) map.set(name, value);
      }
    }
  } else if (rawTags && typeof rawTags === 'object') {
    for (const [k, v] of Object.entries(rawTags as Record<string, unknown>)) {
      const name = k.trim().toLowerCase();
      const value = typeof v === 'string' ? v.trim() : v != null ? String(v).trim() : '';
      if (name && value) map.set(name, value);
    }
  }
  return map;
}

function extractEmailAddresses(raw: unknown): string[] {
  const rawItems: string[] = [];
  if (typeof raw === 'string') {
    rawItems.push(raw);
  } else if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === 'string') rawItems.push(entry);
    }
  }
  const addrs: string[] = [];
  for (const item of rawItems) {
    for (const part of item.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const bracketMatch = /<([^>]+)>/.exec(trimmed);
      const addr = (bracketMatch ? bracketMatch[1]! : trimmed).trim();
      if (addr) addrs.push(addr);
    }
  }
  return addrs;
}

function extractReplyToCandidates(data: { reply_to?: unknown; headers?: unknown } | undefined): string[] {
  if (!data) return [];
  const candidates: string[] = [];
  candidates.push(...extractEmailAddresses(data.reply_to));
  const rawHeaders = data.headers;
  if (Array.isArray(rawHeaders)) {
    for (const item of rawHeaders) {
      if (item && typeof item === 'object' && 'name' in item && 'value' in item) {
        const name = String((item as { name?: unknown }).name ?? '').trim().toLowerCase();
        if (name === 'reply-to') {
          candidates.push(...extractEmailAddresses((item as { value?: unknown }).value));
        }
      }
    }
  } else if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
      if (k.trim().toLowerCase() === 'reply-to') {
        candidates.push(...extractEmailAddresses(v));
      }
    }
  }
  return [...new Set(candidates)];
}

function resolveSignedResendOrgId(
  data: { tags?: unknown; reply_to?: unknown; headers?: unknown } | undefined,
  tags: Map<string, string>,
  replySigningSecret?: string,
): string | null {
  const tagOrgId = (tags.get('org_id') ?? '').trim();
  if (tagOrgId) {
    return ORG_ID_RE.test(tagOrgId) ? tagOrgId : null;
  }
  const secret = (replySigningSecret ?? '').trim();
  if (!secret) return null;
  for (const candidate of extractReplyToCandidates(data)) {
    const verified = verifySignedRecordReplyTo(candidate, secret);
    if (verified.ok && ORG_ID_RE.test(verified.orgId)) {
      return verified.orgId;
    }
  }
  return null;
}

function wantsHtml(c: Context): boolean {
  const accept = (c.req.header('accept') ?? '').toLowerCase();
  return accept.includes('text/html') && !accept.includes('application/json');
}

function wantsJson(c: Context): boolean {
  const accept = (c.req.header('accept') ?? '').toLowerCase();
  return accept.includes('application/json') && !accept.includes('text/html');
}

export function registerMailWebhookRoutes<V extends { actor: ActorContext }>(
  app: Hono<{ Variables: V }>,
  deps: MailWebhookRoutesDeps,
): void {
  // RFC 8058 safety: GET validates the signed token and renders a confirmation form with ZERO DB mutations
  // so email security gateways and link scanners prefetching the URL never silently unsubscribe buyers.
  app.get('/v1/public/unsubscribe/:token', (c) => {
    const token = c.req.param('token') ?? '';
    const payload = verifyUnsubscribeToken(token, deps.trackingSecret);
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    if (!payload || !ORG_ID_RE.test(payload.org_id)) {
      if (wantsJson(c)) {
        return c.json(
          { ok: false, error: { code: 'INVALID_UNSUBSCRIBE_TOKEN', message: 'Invalid or expired unsubscribe token' } },
          400,
        );
      }
      return c.html(
        renderUnsubscribeHtml({
          ok: false,
          message: 'This unsubscribe link is invalid or has expired.',
        }),
        400,
      );
    }

    const emailNorm = normalizeEmail(payload.email) ?? payload.email;
    return c.html(renderUnsubscribeConfirmHtml({ token, email: emailNorm }), 200);
  });

  // RFC 8058 POST performs idempotent consent withdrawal and suppression for both
  // one-click mail clients (`List-Unsubscribe=One-Click` or empty body) and browser form submits.
  app.post('/v1/public/unsubscribe/:token', async (c) => {
    const token = c.req.param('token') ?? '';
    const payload = verifyUnsubscribeToken(token, deps.trackingSecret);
    if (!payload || !ORG_ID_RE.test(payload.org_id)) {
      if (wantsHtml(c)) {
        c.header('Cache-Control', 'no-store');
        c.header('X-Content-Type-Options', 'nosniff');
        c.header('Referrer-Policy', 'no-referrer');
        return c.html(
          renderUnsubscribeHtml({
            ok: false,
            message: 'This unsubscribe link is invalid or has expired.',
          }),
          400,
        );
      }
      return c.json(
        { ok: false, error: { code: 'INVALID_UNSUBSCRIBE_TOKEN', message: 'Invalid or expired unsubscribe token' } },
        400,
      );
    }

    const emailNorm = normalizeEmail(payload.email);
    const sysActor: ActorContext = {
      orgId: payload.org_id,
      actorId: 'public_unsubscribe',
      actorKind: 'sync',
      sourceKind: 'sync',
      role: 'admin',
      teamIds: [],
    };

    let resolvedPersonId: string | null = null;
    if (payload.person_id) {
      const byId = await withOrgTx(deps.repo.pool, payload.org_id, async (client) => {
        const res = await client.query<{ id: string }>(
          `SELECT id FROM public.crm_people WHERE id = $1::uuid AND archived_at IS NULL LIMIT 1`,
          [payload.person_id],
        );
        return res.rows[0]?.id ?? null;
      }).catch(() => null);
      resolvedPersonId = byId;
    }
    if (!resolvedPersonId && emailNorm) {
      const resolved = await deps.wave6.resolveContactAndOpenDealByEmail(sysActor, emailNorm).catch(() => null);
      resolvedPersonId = resolved?.person?.id ? String(resolved.person.id) : null;
    }

    let personUpdated = false;
    let stoppedCadenceIds: string[] = [];
    if (resolvedPersonId) {
      const reason = 'One-click unsubscribe (RFC 8058)';
      const enforced = await deps.wave6.enforceOptOutCompliance(sysActor, resolvedPersonId, { reason });
      personUpdated = enforced.personUpdated;
      stoppedCadenceIds = enforced.stoppedCadenceIds;

      await withOrgTx(deps.repo.pool, payload.org_id, async (client) => {
        await client.query(
          `UPDATE public.crm_people
           SET custom_fields = jsonb_set(COALESCE(custom_fields, '{}'::jsonb), '{marketing_opt_out}', 'true'::jsonb, true),
               updated_at = now()
           WHERE id = $1::uuid`,
          [resolvedPersonId],
        );
      });
    } else if (emailNorm) {
      await withOrgTx(deps.repo.pool, payload.org_id, async (client) => {
        await recordEmailSuppressionsTx(client, payload.org_id, [
          {
            email: emailNorm,
            reason: 'unsubscribe',
            sourcePersonId: null,
            provenance: 'public_unsubscribe:rfc8058',
          },
        ]);
      });
    }

    const messageRef = payload.message_ref || `unsub_${payload.cadence_run_id ?? emailNorm ?? 'direct'}`;
    await withOrgTx(deps.repo.pool, payload.org_id, async (client) => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2 || ':unsubscribe', 0))`,
        [payload.org_id, messageRef],
      );
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM public.crm_email_tracking_events
         WHERE org_id = $1 AND message_ref = $2 AND event_type = 'unsubscribe'
         LIMIT 1`,
        [payload.org_id, messageRef],
      );
      if (existing.rows.length === 0) {
        await client.query(
          `INSERT INTO public.crm_email_tracking_events (
             org_id, message_ref, cadence_run_id, template_slug, variant_key,
             object_slug, record_id, recipient_email, event_type, user_agent
           ) VALUES ($1, $2, $3::uuid, $4, $5, $6, $7::uuid, $8, 'unsubscribe', $9)`,
          [
            payload.org_id,
            messageRef,
            payload.cadence_run_id ?? null,
            payload.template_slug ?? null,
            payload.variant_key === 'B' ? 'B' : 'A',
            resolvedPersonId ? 'person' : null,
            resolvedPersonId,
            emailNorm ?? payload.email,
            (c.req.header('user-agent') ?? 'rfc8058_post').slice(0, 300),
          ],
        );
      }
    }).catch(() => null);

    if (deps.emitEvent) {
      await deps
        .emitEvent(payload.org_id, 'crm_consent_optout_enforced', {
          email: emailNorm ?? payload.email,
          person_id: resolvedPersonId,
          cadence_run_id: payload.cadence_run_id ?? null,
          stopped_cadences: stoppedCadenceIds.length,
          source: 'rfc8058_one_click',
          occurred_at: new Date().toISOString(),
        })
        .catch(() => null);
    }

    if (wantsHtml(c)) {
      c.header('Cache-Control', 'no-store');
      c.header('X-Content-Type-Options', 'nosniff');
      c.header('Referrer-Policy', 'no-referrer');
      return c.html(
        renderUnsubscribeHtml({
          ok: true,
          email: emailNorm ?? payload.email,
          message: 'You have been removed from future outreach and any active email sequences have been paused.',
        }),
        200,
      );
    }

    return c.json(
      {
        ok: true,
        unsubscribed: true,
        email: emailNorm ?? payload.email,
        person_id: resolvedPersonId,
        person_updated: personUpdated,
        stopped_cadence_ids: stoppedCadenceIds,
      },
      200,
    );
  });

  app.post('/v1/mail/webhooks/resend', async (c) => {
    const secret = (deps.resendWebhookSecret ?? process.env.RESEND_WEBHOOK_SECRET ?? '').trim();
    if (!secret) {
      return c.json(
        { ok: false, error: { code: 'RESEND_WEBHOOK_NOT_CONFIGURED', message: 'RESEND_WEBHOOK_SECRET is not configured' } },
        503,
      );
    }

    const rawBody = await c.req.text();
    const svixId = c.req.header('svix-id') ?? '';
    const svixTimestamp = c.req.header('svix-timestamp') ?? '';
    const svixSignature = c.req.header('svix-signature') ?? '';
    if (
      !svixId ||
      !svixTimestamp ||
      !svixSignature ||
      !verifyResendSvixSignature(rawBody, { id: svixId, timestamp: svixTimestamp, signature: svixSignature }, secret)
    ) {
      return c.json(
        { ok: false, error: { code: 'INVALID_RESEND_SIGNATURE', message: 'Invalid Resend Svix webhook signature' } },
        401,
      );
    }

    let parsed: {
      type?: string;
      created_at?: string;
      data?: {
        email_id?: string;
        to?: string | string[];
        from?: string;
        reply_to?: unknown;
        headers?: unknown;
        subject?: string;
        bounce?: { message?: string; type?: string };
        tags?: unknown;
      };
    };
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return c.json({ ok: false, error: { code: 'INVALID_JSON', message: 'Invalid JSON webhook body' } }, 400);
    }

    const eventType = typeof parsed.type === 'string' ? parsed.type.trim() : '';
    if (eventType !== 'email.bounced' && eventType !== 'email.complained') {
      return c.json({ ok: true, ignored: true, event_type: eventType }, 200);
    }

    const tags = extractResendTags(parsed.data?.tags);
    const orgId = resolveSignedResendOrgId(parsed.data, tags, deps.replySigningSecret);
    if (!orgId) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'MISSING_ORG_ID',
            message: 'Signed Resend webhook payload must contain a valid org_id tag or verified signed reply-to address',
          },
        },
        422,
      );
    }

    const rawRecipients = Array.isArray(parsed.data?.to)
      ? parsed.data.to
      : typeof parsed.data?.to === 'string'
        ? [parsed.data.to]
        : [];
    const recipientEmails = [
      ...new Set(
        rawRecipients
          .map((addr) => normalizeEmail(String(addr)))
          .filter((addr): addr is string => Boolean(addr)),
      ),
    ];
    if (recipientEmails.length === 0) {
      return c.json({ ok: true, handled: false, reason: 'no_recipients', event_type: eventType }, 200);
    }

    const isComplaint = eventType === 'email.complained';
    const messageRef = String(parsed.data?.email_id ?? svixId).trim() || svixId;
    const templateSlug = tags.get('template_slug') ?? null;
    const variantKey: 'A' | 'B' = tags.get('variant_key') === 'B' ? 'B' : 'A';
    const reasonDetail =
      parsed.data?.bounce?.message?.trim() ||
      parsed.data?.bounce?.type?.trim() ||
      (isComplaint ? 'Recipient reported spam complaint via Resend' : 'Email bounced via Resend');
    const nowIso = new Date().toISOString();

    const outcome = await withOrgTx(deps.repo.pool, orgId, async (client) => {
      const trackingEventType = isComplaint ? 'unsubscribe' : 'bounce';
      const trackingAgent = isComplaint ? 'resend_complaint' : 'resend_bounce';
      await client.query(
        `SELECT pg_advisory_xact_lock(lock_id)
         FROM (
           SELECT DISTINCT hashtextextended($1 || ':' || $2 || ':' || $3 || ':' || recipient, 0) AS lock_id
           FROM unnest($4::text[]) AS recipient
           ORDER BY lock_id
         ) keys`,
        [orgId, messageRef, trackingEventType, recipientEmails],
      );
      const existingTracking = await client.query<{ recipient_email: string }>(
        `SELECT DISTINCT lower(recipient_email) AS recipient_email
         FROM public.crm_email_tracking_events
         WHERE org_id = $1
           AND message_ref = $2
           AND event_type = $3
           AND lower(recipient_email) = ANY($4::text[])`,
        [orgId, messageRef, trackingEventType, recipientEmails],
      );
      const seenRecipients = new Set(existingTracking.rows.map((r) => r.recipient_email));
      const newRecipients = recipientEmails.filter((email) => !seenRecipients.has(email));
      const deduplicated = newRecipients.length === 0;

      const peopleRes = await client.query<{ id: string; primary_email_norm: string | null }>(
        `SELECT p.id, p.primary_email_norm
         FROM public.crm_people p
         WHERE p.archived_at IS NULL
           AND (
             p.primary_email_norm = ANY($1::text[])
             OR EXISTS (
               SELECT 1 FROM public.crm_contact_email_identities i
               WHERE i.person_id = p.id AND i.email_norm = ANY($1::text[])
             )
           )`,
        [recipientEmails],
      );
      const personByEmail = new Map<string, string>();
      for (const p of peopleRes.rows) {
        if (p.primary_email_norm) {
          personByEmail.set(p.primary_email_norm.toLowerCase(), p.id);
        }
      }
      const personIds = peopleRes.rows.map((p) => p.id);
      const newPersonIds = peopleRes.rows
        .filter((p) => !p.primary_email_norm || !seenRecipients.has(p.primary_email_norm.toLowerCase()))
        .map((p) => p.id);

      const suppressionReason = isComplaint ? 'unsubscribe' : 'hard_bounce';
      const suppressionProvenance = isComplaint
        ? 'resend_webhook:email.complained'
        : 'resend_webhook:email.bounced';
      await recordEmailSuppressionsTx(
        client,
        orgId,
        recipientEmails.map((email) => ({
          email,
          reason: suppressionReason,
          sourcePersonId: personByEmail.get(email) ?? null,
          provenance: suppressionProvenance,
        })),
      );

      let pausedCadenceIds: string[] = [];
      if (personIds.length > 0) {
        const patchFields = isComplaint
          ? {
              email_complained: true,
              email_suppressed: true,
              marketing_opt_out: true,
              email_complained_at: nowIso,
              email_suppression_reason: reasonDetail,
            }
          : {
              email_bounced: true,
              email_suppressed: true,
              email_bounced_at: nowIso,
              email_bounce_reason: reasonDetail,
            };

        await client.query(
          `UPDATE public.crm_people
           SET consent_state = 'withdrawn',
               custom_fields = COALESCE(custom_fields, '{}'::jsonb) || $2::jsonb,
               updated_at = now()
           WHERE id = ANY($1::uuid[])`,
          [personIds, JSON.stringify(patchFields)],
        );

        await suppressAllPersonEmailsTx(client, orgId, personIds, {
          reason: suppressionReason,
          provenance: suppressionProvenance,
        });

        const nextCadenceStatus = isComplaint ? 'stopped_consent' : 'paused';
        const cadenceReason = isComplaint
          ? `Spam complaint received (${reasonDetail})`
          : `Email bounce suppressed (${reasonDetail})`;
        const cadenceRes = await client.query<{ id: string }>(
          `UPDATE public.crm_cadence_runs
           SET status = $2,
               stopped_reason = $3,
               updated_at = now()
           WHERE person_id = ANY($1::uuid[]) AND status = 'active'
           RETURNING id`,
          [personIds, nextCadenceStatus, cadenceReason],
        );
        pausedCadenceIds = cadenceRes.rows.map((r) => r.id);

        if (newPersonIds.length > 0) {
          const auditAction = isComplaint ? 'person.email_complained' : 'person.email_bounced';
          const auditPayload = JSON.stringify({
            event_type: eventType,
            email_id: messageRef,
            reason: reasonDetail,
            consent_state: { after: 'withdrawn' },
            suppressed: true,
            paused_cadence_ids: pausedCadenceIds,
          });
          await client.query(
            `INSERT INTO public.crm_audit_events
               (org_id, actor_kind, actor_id, source_kind, object_slug, record_id, action, field_changes_json)
             SELECT $1, 'sync', 'resend_webhook', 'sync', 'person', u.person_id, $3, $4::jsonb
             FROM unnest($2::uuid[]) AS u(person_id)`,
            [orgId, newPersonIds, auditAction, auditPayload],
          );
        }
      }

      if (newRecipients.length > 0) {
        await client.query(
          `INSERT INTO public.crm_email_tracking_events (
             org_id, message_ref, template_slug, variant_key,
             object_slug, record_id, recipient_email, event_type, user_agent
           )
           SELECT $1, $2, $3, $4,
                  CASE WHEN u.person_id IS NOT NULL THEN 'person' ELSE NULL END,
                  u.person_id,
                  u.recipient_email,
                  $5,
                  $6
           FROM unnest($7::text[], $8::uuid[]) AS u(recipient_email, person_id)`,
          [
            orgId,
            messageRef,
            templateSlug,
            variantKey,
            trackingEventType,
            trackingAgent,
            newRecipients,
            newRecipients.map((email) => personByEmail.get(email) ?? null),
          ],
        );
      }

      return { personIds, newPersonIds, newRecipients, pausedCadenceIds, deduplicated };
    });

    if (deps.emitEvent && !outcome.deduplicated) {
      await deps
        .emitEvent(orgId, isComplaint ? 'crm_email_complained' : 'crm_email_bounced', {
          email_id: messageRef,
          recipients: outcome.newRecipients,
          person_ids: outcome.newPersonIds,
          paused_cadence_ids: outcome.pausedCadenceIds,
          reason: reasonDetail,
          occurred_at: nowIso,
        })
        .catch(() => null);
    }

    return c.json(
      {
        ok: true,
        handled: true,
        deduplicated: outcome.deduplicated,
        event_type: eventType,
        org_id: orgId,
        affected_emails: recipientEmails,
        affected_person_ids: outcome.personIds,
        paused_cadence_ids: outcome.pausedCadenceIds,
      },
      200,
    );
  });
}
