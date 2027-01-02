import type { Pool } from 'pg';
import { formatCanonicalMoney } from '@archwayai/crm-contracts';
import {
  buildPostSignEstateHandoff,
  listDueBuyerEffectOrgs,
  type ActorContext,
  type BuyerEffectKind,
  type BuyerEffectOutboxRow,
  type BuyerEffectStatus,
  type BuyerEffectStepReceipts,
  type CrmBuyerEffectOutboxRepository,
  type CrmPhase2Repository,
  type CrmV20Repository,
  type PostSignEstateHandoff,
  type QuoteSignerRow,
} from '@archwayai/crm-db';
import {
  classifyMailSendError,
  computeMailAttemptRequestDigest,
  computeProviderIdempotencyExpiresAt,
  evaluatePriorMailAttemptRetrySafety,
  transportSupportsProviderIdempotency,
  type CalendarEventResult,
  type TransactionalMailTransport,
} from '@archwayai/crm-mail';
import type { OAuthTokenBroker } from '@archwayai/crm-workers';
import { bookingMessage, quoteMessage } from './buyer-messages.js';
import type { EventEmitterPort } from './events.js';

export class BuyerEffectLeaseLostError extends Error {
  constructor(effectKey: string) {
    super(`Buyer effect lease lost for '${effectKey}'`);
    this.name = 'BuyerEffectLeaseLostError';
  }
}

export interface BuyerEffectDispatchOutcome {
  effectKey: string;
  kind: BuyerEffectKind;
  status: BuyerEffectStatus;
  deliveryPending: boolean;
  pendingEffects: string[];
  estateHandoff: PostSignEstateHandoff | null;
  cadencesPaused: number;
  calendarEvent: CalendarEventResult | null;
}

export interface BuyerEffectDrainResult {
  claimed: number;
  completed: number;
  retrying: number;
  deadLettered: number;
  results: BuyerEffectDispatchOutcome[];
}

export interface BuyerEffectAcrossOrgsDrainResult {
  orgs: string[];
  claimed: number;
  completed: number;
  retrying: number;
  deadLettered: number;
}

export interface BuyerEffectDispatcherDeps {
  outbox: CrmBuyerEffectOutboxRepository;
  phase2: CrmPhase2Repository;
  oauthBroker: OAuthTokenBroker;
  mailTransport: TransactionalMailTransport;
  mailFrom: string;
  events: EventEmitterPort;
  notifyOwner: (
    actor: ActorContext,
    input: Parameters<CrmV20Repository['createNotification']>[1],
  ) => Promise<{ id: string } | null>;
  now?: () => Date;
}

interface QuoteAcceptedPayload {
  quote: {
    id: string;
    version_num: number;
    title: string;
    total_cents: number;
    currency: string;
    signed_at: string;
  };
  dealId: string;
  deal: { id: string; title: string; owner_id: string | null } | null;
  company: {
    id?: string;
    name: string;
    domain_norm?: string | null;
    commerce_company_id?: string | null;
  } | null;
  line_items: Array<Record<string, unknown>>;
  signers: Array<Record<string, unknown>>;
  signer: {
    signer_name: string;
    signer_email: string;
    signer_title?: string | null;
    po_number?: string | null;
  };
  dealTransitionedToWon: boolean;
  wonStageSlug: string | null;
}

interface BookingCreatedPayload {
  booking_id: string;
  host_owner_id: string | null;
  person_id: string | null;
  company_id: string | null;
  guest_name: string;
  guest_email: string;
  company_name: string | null;
  slot_start_at: string;
  slot_end_at: string;
  duration_minutes: number;
  timezone: string;
  notes: string | null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function computeQuoteEstateHandoff(
  orgId: string,
  rawPayload: Record<string, unknown>,
): PostSignEstateHandoff | null {
  const payload = rawPayload as unknown as QuoteAcceptedPayload;
  if (!payload.deal?.id) return null;
  const signedAtIso = payload.quote.signed_at || new Date().toISOString();
  const rawSigners = Array.isArray(payload.signers) ? payload.signers : [];
  const handoffSigners =
    rawSigners.length > 0
      ? rawSigners.map((s) => ({
          signer_role: (String(s.signer_role ?? 'business') as QuoteSignerRow['signer_role']),
          signer_name: String(s.signer_name ?? payload.signer.signer_name),
          signer_email: String(s.signer_email ?? payload.signer.signer_email),
          signing_order: Number(s.signing_order ?? 1),
          status: (String(s.status ?? 'signed') as QuoteSignerRow['status']),
          po_number: s.po_number ? String(s.po_number) : null,
          signed_at: s.signed_at ? String(s.signed_at) : signedAtIso,
        }))
      : [
          {
            signer_role: 'business' as const,
            signer_name: payload.signer.signer_name,
            signer_email: payload.signer.signer_email,
            signing_order: 1,
            status: 'signed' as const,
            po_number: payload.signer.po_number ?? null,
            signed_at: signedAtIso,
          },
        ];

  return buildPostSignEstateHandoff({
    orgId,
    quote: {
      id: payload.quote.id,
      version_num: Number(payload.quote.version_num),
      title: String(payload.quote.title),
      currency: String(payload.quote.currency ?? 'USD'),
      signed_at: signedAtIso,
      recipient_email: payload.signer.signer_email,
    },
    deal: {
      id: String(payload.deal.id),
      title: String(payload.deal.title ?? payload.quote.title),
      owner_id: payload.deal.owner_id ? String(payload.deal.owner_id) : null,
    },
    company: payload.company
      ? {
          id: payload.company.id ? String(payload.company.id) : undefined,
          name: String(payload.company.name ?? ''),
          domain_norm: payload.company.domain_norm ? String(payload.company.domain_norm) : null,
          commerce_company_id: payload.company.commerce_company_id
            ? String(payload.company.commerce_company_id)
            : null,
        }
      : null,
    signers: handoffSigners,
    lineItems: (Array.isArray(payload.line_items) ? payload.line_items : []).map((li) => ({
      id: String(li.id),
      name: String(li.name),
      sku: li.sku ? String(li.sku) : null,
      quantity: Number(li.quantity),
      unit_price_cents: Number(li.unit_price_cents),
      discount_bps: Number(li.discount_bps ?? 0),
      line_total_cents: Number(li.line_total_cents),
      billing_interval: String(li.billing_interval ?? 'one_time') as 'one_time' | 'monthly' | 'annual',
      commerce_variant_id: li.commerce_variant_id ? String(li.commerce_variant_id) : null,
      selling_plan_id: li.selling_plan_id ? String(li.selling_plan_id) : null,
    })),
  });
}

function resolveBookingCalendarLinkDetails(calendarEvent: CalendarEventResult | null) {
  if (!calendarEvent) return null;
  const calendarEventUrl =
    (typeof calendarEvent.calendarEventUrl === 'string' && calendarEvent.calendarEventUrl.trim()) ||
    (typeof calendarEvent.htmlLink === 'string' && calendarEvent.htmlLink.trim()) ||
    null;
  const rawJoinUrl =
    calendarEvent.meetingJoinUrl !== undefined
      ? calendarEvent.meetingJoinUrl
      : calendarEvent.meetingLink ?? null;
  const trimmedJoinUrl =
    typeof rawJoinUrl === 'string' && rawJoinUrl.trim().length > 0 ? rawJoinUrl.trim() : null;
  // Legacy persisted calendar_created receipts stored htmlLink/webLink in meetingLink when no
  // conference URL existed; ignore meeting links equal to the calendar detail URL.
  const meetingJoinUrl =
    trimmedJoinUrl && calendarEventUrl && trimmedJoinUrl === calendarEventUrl ? null : trimmedJoinUrl;
  const conferenceStatus =
    calendarEvent.conferenceStatus ?? (meetingJoinUrl ? 'ready' : 'unavailable');
  return {
    meetingJoinUrl,
    calendarEventUrl,
    conferenceStatus,
  };
}

export function createBuyerEffectDispatcher(deps: BuyerEffectDispatcherDeps) {
  const { outbox, phase2, oauthBroker, mailTransport, mailFrom, events, notifyOwner } = deps;
  const nowFn = deps.now ?? (() => new Date());

  const outcomeFromExisting = (
    effectKey: string,
    existing: BuyerEffectOutboxRow,
    pendingFallback: string[] = [],
  ): BuyerEffectDispatchOutcome => {
    const receipts = existing.step_receipts_json ?? {};
    return {
      effectKey,
      kind: existing.kind,
      status: existing.status,
      deliveryPending: existing.status !== 'completed',
      pendingEffects: existing.status === 'completed' ? [] : pendingFallback,
      estateHandoff:
        existing.kind === 'quote_accepted'
          ? computeQuoteEstateHandoff(existing.org_id, existing.payload_json)
          : null,
      cadencesPaused: Number(receipts.cadences_paused?.count ?? 0),
      calendarEvent:
        (receipts.calendar_created?.calendar_event as CalendarEventResult | null | undefined) ?? null,
    };
  };

  const handleLeaseLost = async (item: BuyerEffectOutboxRow): Promise<BuyerEffectDispatchOutcome> => {
    const latest = await outbox.getByKey(item.org_id, item.effect_key).catch(() => null);
    if (latest) {
      return outcomeFromExisting(item.effect_key, latest, ['lease_lost']);
    }
    return {
      effectKey: item.effect_key,
      kind: item.kind,
      status: 'retrying',
      deliveryPending: true,
      pendingEffects: ['lease_lost'],
      estateHandoff:
        item.kind === 'quote_accepted'
          ? computeQuoteEstateHandoff(item.org_id, item.payload_json)
          : null,
      cadencesPaused: 0,
      calendarEvent: null,
    };
  };

  const persistStep = async (
    orgId: string,
    effectKey: string,
    leaseId: string,
    stepName: string,
    receipt: BuyerEffectStepReceipts[string],
    receipts: BuyerEffectStepReceipts,
  ): Promise<void> => {
    let updated: BuyerEffectOutboxRow | null;
    try {
      updated = await outbox.recordStepReceipts(orgId, effectKey, leaseId, { [stepName]: receipt });
    } catch {
      receipts[stepName] = receipt;
      return;
    }
    if (!updated) {
      throw new BuyerEffectLeaseLostError(effectKey);
    }
    receipts[stepName] = receipt;
  };

  const persistStepStrict = async (
    orgId: string,
    effectKey: string,
    leaseId: string,
    stepName: string,
    receipt: BuyerEffectStepReceipts[string],
    receipts: BuyerEffectStepReceipts,
  ): Promise<void> => {
    const updated = await outbox.recordStepReceipts(orgId, effectKey, leaseId, { [stepName]: receipt });
    if (!updated) {
      throw new BuyerEffectLeaseLostError(effectKey);
    }
    receipts[stepName] = receipt;
  };

  const sendBuyerMailGuarded = async (
    item: BuyerEffectOutboxRow,
    leaseId: string,
    receipts: BuyerEffectStepReceipts,
    msg: Parameters<TransactionalMailTransport['send']>[0],
  ): Promise<
    | { ok: true }
    | { ok: false; deliveryUncertain: boolean; uncertainProvider?: string; error: string }
  > => {
    const supportsIdem = transportSupportsProviderIdempotency(mailTransport);
    const requestDigest = computeMailAttemptRequestDigest(msg);
    const nowDate = nowFn();
    const nowIso = nowDate.toISOString();
    const nowMs = nowDate.getTime();

    // ALWAYS evaluate any existing unresolved mail_attempt_started receipt BEFORE trusting
    // the currently configured transport so switching providers (e.g. SES -> Resend/Sandbox),
    // changing sender identity, or retrying past Resend's 24h idempotency window fails closed.
    const priorAttempt = receipts.mail_attempt_started;
    const retrySafety = evaluatePriorMailAttemptRetrySafety(
      priorAttempt,
      {
        provider: mailTransport.provider,
        supportsProviderIdempotency: supportsIdem,
        fromAddress: msg.from,
        operationKey: msg.idempotencyKey,
        requestDigest,
      },
      nowMs,
    );
    if (!retrySafety.allowRetry) {
      return {
        ok: false,
        deliveryUncertain: true,
        uncertainProvider: retrySafety.priorProvider ?? mailTransport.provider,
        error: `DELIVERY_UNCERTAIN: ${retrySafety.message}`,
      };
    }

    const firstDispatchedAt = retrySafety.reuseOriginalDispatchAt ?? nowIso;
    const idempotencyExpiresAt =
      retrySafety.priorIdempotencyExpiresAt ??
      computeProviderIdempotencyExpiresAt(mailTransport.provider, firstDispatchedAt, supportsIdem);
    const hadEarlierAmbiguous = retrySafety.reuseOriginalDispatchAt !== null;

    await persistStepStrict(
      item.org_id,
      item.effect_key,
      leaseId,
      'mail_attempt_started',
      {
        completed_at: nowIso,
        started_at: nowIso,
        provider: mailTransport.provider,
        from_address: msg.from,
        operation_key: msg.idempotencyKey,
        request_digest: requestDigest,
        first_dispatched_at: firstDispatchedAt,
        idempotency_expires_at: idempotencyExpiresAt,
        supports_provider_idempotency: supportsIdem,
        state: 'dispatched_unresolved',
      },
      receipts,
    );

    try {
      const sent = await mailTransport.send(msg);
      const sentAtIso = nowFn().toISOString();
      await persistStep(
        item.org_id,
        item.effect_key,
        leaseId,
        'mail_sent',
        {
          completed_at: sentAtIso,
          provider: sent.provider,
          message_id: sent.messageId,
        },
        receipts,
      );
      return { ok: true };
    } catch (err) {
      if (err instanceof BuyerEffectLeaseLostError) throw err;
      const classified = classifyMailSendError(err);
      if (classified.definitePreSendFailure && !hadEarlierAmbiguous) {
        const clearedAtIso = nowFn().toISOString();
        await persistStep(
          item.org_id,
          item.effect_key,
          leaseId,
          'mail_attempt_started',
          {
            completed_at: clearedAtIso,
            started_at: nowIso,
            provider: mailTransport.provider,
            from_address: msg.from,
            operation_key: msg.idempotencyKey,
            request_digest: requestDigest,
            first_dispatched_at: firstDispatchedAt,
            idempotency_expires_at: idempotencyExpiresAt,
            supports_provider_idempotency: supportsIdem,
            state: 'cleared_definite_pre_send_failure',
            cleared_definite_pre_send_failure: true,
          },
          receipts,
        );
        return { ok: false, deliveryUncertain: false, error: `mail_sent: ${errorMessage(err)}` };
      }
      if (!supportsIdem) {
        return {
          ok: false,
          deliveryUncertain: true,
          uncertainProvider: mailTransport.provider,
          error: `DELIVERY_UNCERTAIN: mail_sent via ${mailTransport.provider} failed with ambiguous outcome (${errorMessage(err)})`,
        };
      }
      return { ok: false, deliveryUncertain: false, error: `mail_sent: ${errorMessage(err)}` };
    }
  };

  const runQuoteAccepted = async (item: BuyerEffectOutboxRow): Promise<BuyerEffectDispatchOutcome> => {
    const leaseId = item.lease_id;
    if (!leaseId) {
      throw new BuyerEffectLeaseLostError(item.effect_key);
    }
    const payload = item.payload_json as unknown as QuoteAcceptedPayload;
    const receipts: BuyerEffectStepReceipts = { ...(item.step_receipts_json ?? {}) };
    const pendingEffects: string[] = [];
    const errors: string[] = [];
    let mailDeliveryUncertain = false;
    let mailDeliveryUncertainProvider: string = mailTransport.provider;

    let estateHandoff: PostSignEstateHandoff | null = null;
    try {
      estateHandoff = computeQuoteEstateHandoff(item.org_id, item.payload_json);
      if (!receipts.estate_handoff) {
        const targets = [
          ...(estateHandoff?.subscriptions ? ['archway-subscriptions'] : []),
          ...(estateHandoff?.commerce ? ['archway-commerce'] : []),
          ...(estateHandoff?.helpdesk ? ['archway-helpdesk'] : []),
        ];
        await persistStep(
          item.org_id,
          item.effect_key,
          leaseId,
          'estate_handoff',
          { completed_at: new Date().toISOString(), targets },
          receipts,
        );
      }
    } catch (err) {
      if (err instanceof BuyerEffectLeaseLostError) throw err;
      pendingEffects.push('estate_handoff');
      errors.push(`estate_handoff: ${errorMessage(err)}`);
    }

    if (!receipts.mail_sent) {
      const mailOut = await sendBuyerMailGuarded(item, leaseId, receipts, {
        to: [payload.signer.signer_email],
        from: mailFrom,
        ...quoteMessage(payload.quote, payload.signer.signer_name),
        category: 'quote_proposal',
        idempotencyKey: `quote_accept_${String(payload.quote.id)}`,
        orgId: item.org_id,
        tags: {
          org_id: item.org_id,
          quote_id: String(payload.quote.id),
          deal_id: payload.dealId,
        },
      });
      if (!mailOut.ok) {
        pendingEffects.push('mail_sent');
        if (mailOut.deliveryUncertain) {
          mailDeliveryUncertain = true;
          mailDeliveryUncertainProvider = mailOut.uncertainProvider ?? mailTransport.provider;
          errors.unshift(mailOut.error);
        } else {
          errors.push(mailOut.error);
        }
      }
    }

    if (!receipts.event_emitted) {
      if (payload.dealTransitionedToWon) {
        try {
          const targets = Array.isArray(receipts.estate_handoff?.targets)
            ? (receipts.estate_handoff.targets as string[])
            : [
                ...(estateHandoff?.subscriptions ? ['archway-subscriptions'] : []),
                ...(estateHandoff?.commerce ? ['archway-commerce'] : []),
                ...(estateHandoff?.helpdesk ? ['archway-helpdesk'] : []),
              ];
          await events.emit(item.org_id, 'crm_deal_won', {
            deal_id: payload.dealId,
            stage_slug: payload.wonStageSlug ?? 'closed_won',
            amount_cents: Number(payload.quote.total_cents),
            currency: String(payload.quote.currency),
            estate_handoff_targets: targets,
            occurred_at: new Date().toISOString(),
          });
          await persistStep(
            item.org_id,
            item.effect_key,
            leaseId,
            'event_emitted',
            { completed_at: new Date().toISOString(), event_name: 'crm_deal_won' },
            receipts,
          );
        } catch (err) {
          if (err instanceof BuyerEffectLeaseLostError) throw err;
          pendingEffects.push('event_emitted');
          errors.push(`event_emitted: ${errorMessage(err)}`);
        }
      } else {
        await persistStep(
          item.org_id,
          item.effect_key,
          leaseId,
          'event_emitted',
          { completed_at: new Date().toISOString(), skipped: true },
          receipts,
        );
      }
    }

    if (!receipts.owner_notified) {
      try {
        const row = await notifyOwner(
          {
            orgId: item.org_id,
            actorId: payload.signer.signer_name,
            actorKind: 'sync',
            sourceKind: 'sync',
            role: 'admin',
          },
          {
            recipient_actor_id: payload.deal?.owner_id ? String(payload.deal.owner_id) : 'operator',
            kind: 'quote_signed',
            title: `${payload.signer.signer_name} signed ${String(payload.quote.title)}`,
            body: `Quote v${payload.quote.version_num} accepted (${formatCanonicalMoney(Number(payload.quote.total_cents), String(payload.quote.currency), { symbol: false, includeCode: true })}).`,
            object_slug: 'deal',
            record_id: payload.dealId,
            href: `/records/deal/${payload.dealId}`,
          },
        );
        await persistStep(
          item.org_id,
          item.effect_key,
          leaseId,
          'owner_notified',
          { completed_at: new Date().toISOString(), notification_id: row?.id ?? null },
          receipts,
        );
      } catch (err) {
        if (err instanceof BuyerEffectLeaseLostError) throw err;
        pendingEffects.push('owner_notified');
        errors.push(`owner_notified: ${errorMessage(err)}`);
      }
    }

    if (pendingEffects.length === 0) {
      const completed = await outbox.markCompleted(item.org_id, item.effect_key, leaseId, receipts);
      if (!completed) {
        throw new BuyerEffectLeaseLostError(item.effect_key);
      }
      return {
        effectKey: item.effect_key,
        kind: 'quote_accepted',
        status: 'completed',
        deliveryPending: false,
        pendingEffects: [],
        estateHandoff,
        cadencesPaused: 0,
        calendarEvent: null,
      };
    }

    const updated = await outbox.markFailedAttempt(item.org_id, item.effect_key, leaseId, {
      error: errors.join('; '),
      receiptsPatch: receipts,
      ...(mailDeliveryUncertain
        ? {
            forceDeadLetter: true,
            payloadPatch: {
              delivery_uncertain: true,
              delivery_uncertain_step: 'mail_sent',
              delivery_uncertain_provider: mailDeliveryUncertainProvider,
              delivery_uncertain_at: nowFn().toISOString(),
            },
          }
        : {}),
    });
    if (!updated) {
      throw new BuyerEffectLeaseLostError(item.effect_key);
    }
    return {
      effectKey: item.effect_key,
      kind: 'quote_accepted',
      status: updated.status,
      deliveryPending: true,
      pendingEffects,
      estateHandoff,
      cadencesPaused: 0,
      calendarEvent: null,
    };
  };

  const runBookingCreated = async (item: BuyerEffectOutboxRow): Promise<BuyerEffectDispatchOutcome> => {
    const leaseId = item.lease_id;
    if (!leaseId) {
      throw new BuyerEffectLeaseLostError(item.effect_key);
    }
    const payload = item.payload_json as unknown as BookingCreatedPayload;
    const receipts: BuyerEffectStepReceipts = { ...(item.step_receipts_json ?? {}) };
    const pendingEffects: string[] = [];
    const errors: string[] = [];
    let mailDeliveryUncertain = false;
    let mailDeliveryUncertainProvider: string = mailTransport.provider;

    let calendarEvent: CalendarEventResult | null = null;
    if (!receipts.calendar_created) {
      try {
        calendarEvent = await oauthBroker.createExternalCalendarEvent(
          item.org_id,
          payload.host_owner_id,
          {
            orgId: item.org_id,
            bookingId: payload.booking_id,
            summary: `B2B Discovery Call · ${payload.company_name || payload.guest_name}`,
            description: payload.notes || 'Scheduled via Archway CRM Booking Portal.',
            startAt: payload.slot_start_at,
            endAt: payload.slot_end_at,
            attendeeEmail: payload.guest_email,
            attendeeName: payload.guest_name,
            timezone: payload.timezone,
            createConferenceLink: true,
          },
          { throwOnError: true },
        );
        await persistStep(
          item.org_id,
          item.effect_key,
          leaseId,
          'calendar_created',
          {
            completed_at: new Date().toISOString(),
            skipped: calendarEvent === null,
            calendar_event: calendarEvent,
          },
          receipts,
        );
      } catch (err) {
        if (err instanceof BuyerEffectLeaseLostError) throw err;
        pendingEffects.push('calendar_created');
        errors.push(`calendar_created: ${errorMessage(err)}`);
      }
    } else {
      calendarEvent = (receipts.calendar_created.calendar_event as CalendarEventResult | null | undefined) ?? null;
    }

    if (!receipts.mail_sent) {
      if (!receipts.calendar_created) {
        // Gate buyer confirmation email behind external calendar creation so buyers
        // never receive an incomplete confirmation without their meeting link.
        pendingEffects.push('mail_sent');
      } else {
        const mailOut = await sendBuyerMailGuarded(item, leaseId, receipts, {
          to: [payload.guest_email],
          from: mailFrom,
          ...bookingMessage(
            payload.guest_name,
            payload.duration_minutes,
            payload.slot_start_at,
            payload.timezone,
            resolveBookingCalendarLinkDetails(calendarEvent),
          ),
          category: 'booking_confirmation',
          idempotencyKey: `booking_${payload.booking_id}`,
          orgId: item.org_id,
          tags: { org_id: item.org_id },
        });
        if (!mailOut.ok) {
          pendingEffects.push('mail_sent');
          if (mailOut.deliveryUncertain) {
            mailDeliveryUncertain = true;
            mailDeliveryUncertainProvider = mailOut.uncertainProvider ?? mailTransport.provider;
            errors.unshift(mailOut.error);
          } else {
            errors.push(mailOut.error);
          }
        }
      }
    }

    let cadencesPausedCount = 0;
    if (!receipts.cadences_paused) {
      try {
        const pausedCadences = payload.person_id
          ? await phase2.pauseActiveCadencesForPerson(item.org_id, payload.person_id, 'meeting_booked')
          : [];
        cadencesPausedCount = pausedCadences.length;
        for (const paused of pausedCadences) {
          await events.emit(item.org_id, 'crm_cadence_updated', {
            cadence_run_id: paused.id,
            cadence_slug: paused.cadence_slug,
            action: 'pause',
            status: 'paused',
            reason: 'meeting_booked',
            occurred_at: new Date().toISOString(),
          });
        }
        await persistStep(
          item.org_id,
          item.effect_key,
          leaseId,
          'cadences_paused',
          {
            completed_at: new Date().toISOString(),
            count: cadencesPausedCount,
            paused_ids: pausedCadences.map((p) => p.id),
          },
          receipts,
        );
      } catch (err) {
        if (err instanceof BuyerEffectLeaseLostError) throw err;
        pendingEffects.push('cadences_paused');
        errors.push(`cadences_paused: ${errorMessage(err)}`);
      }
    } else {
      cadencesPausedCount = Number(receipts.cadences_paused.count ?? 0);
    }

    if (!receipts.event_emitted) {
      try {
        await events.emit(item.org_id, 'crm_booking_created', {
          booking_id: payload.booking_id,
          guest_name: payload.guest_name,
          guest_email: payload.guest_email,
          slot_start_at: payload.slot_start_at,
          cadences_paused: cadencesPausedCount,
          calendar_event_id: calendarEvent?.externalEventId ?? null,
          occurred_at: new Date().toISOString(),
        });
        await persistStep(
          item.org_id,
          item.effect_key,
          leaseId,
          'event_emitted',
          { completed_at: new Date().toISOString(), event_name: 'crm_booking_created' },
          receipts,
        );
      } catch (err) {
        if (err instanceof BuyerEffectLeaseLostError) throw err;
        pendingEffects.push('event_emitted');
        errors.push(`event_emitted: ${errorMessage(err)}`);
      }
    }

    if (!receipts.owner_notified) {
      try {
        const row = await notifyOwner(
          {
            orgId: item.org_id,
            actorId: payload.guest_name,
            actorKind: 'sync',
            sourceKind: 'sync',
            role: 'admin',
          },
          {
            recipient_actor_id: payload.host_owner_id ?? 'operator',
            kind: 'booking_created',
            title: `${payload.guest_name} booked a ${payload.duration_minutes}m meeting`,
            body: `${payload.company_name ? `${payload.company_name} · ` : ''}${payload.slot_start_at} (${payload.timezone})`,
            href: '/today',
          },
        );
        await persistStep(
          item.org_id,
          item.effect_key,
          leaseId,
          'owner_notified',
          { completed_at: new Date().toISOString(), notification_id: row?.id ?? null },
          receipts,
        );
      } catch (err) {
        if (err instanceof BuyerEffectLeaseLostError) throw err;
        pendingEffects.push('owner_notified');
        errors.push(`owner_notified: ${errorMessage(err)}`);
      }
    }

    if (pendingEffects.length === 0) {
      const completed = await outbox.markCompleted(item.org_id, item.effect_key, leaseId, receipts);
      if (!completed) {
        throw new BuyerEffectLeaseLostError(item.effect_key);
      }
      return {
        effectKey: item.effect_key,
        kind: 'booking_created',
        status: 'completed',
        deliveryPending: false,
        pendingEffects: [],
        estateHandoff: null,
        cadencesPaused: cadencesPausedCount,
        calendarEvent,
      };
    }

    const updated = await outbox.markFailedAttempt(item.org_id, item.effect_key, leaseId, {
      error: errors.join('; '),
      receiptsPatch: receipts,
      ...(mailDeliveryUncertain
        ? {
            forceDeadLetter: true,
            payloadPatch: {
              delivery_uncertain: true,
              delivery_uncertain_step: 'mail_sent',
              delivery_uncertain_provider: mailDeliveryUncertainProvider,
              delivery_uncertain_at: nowFn().toISOString(),
            },
          }
        : {}),
    });
    if (!updated) {
      throw new BuyerEffectLeaseLostError(item.effect_key);
    }
    return {
      effectKey: item.effect_key,
      kind: 'booking_created',
      status: updated.status,
      deliveryPending: true,
      pendingEffects,
      estateHandoff: null,
      cadencesPaused: cadencesPausedCount,
      calendarEvent,
    };
  };

  const dispatchRow = async (item: BuyerEffectOutboxRow): Promise<BuyerEffectDispatchOutcome> => {
    try {
      let activeItem = item;
      if (item.lease_id && typeof outbox.renewLease === 'function') {
        const renewed = await outbox.renewLease(item.org_id, item.effect_key, item.lease_id);
        if (!renewed) {
          throw new BuyerEffectLeaseLostError(item.effect_key);
        }
        activeItem = renewed;
      }
      if (activeItem.kind === 'quote_accepted') {
        return await runQuoteAccepted(activeItem);
      }
      return await runBookingCreated(activeItem);
    } catch (err) {
      if (err instanceof BuyerEffectLeaseLostError) {
        return handleLeaseLost(item);
      }
      throw err;
    }
  };

  const dispatchByKey = async (
    orgId: string,
    effectKey: string,
  ): Promise<BuyerEffectDispatchOutcome> => {
    try {
      const claimed = await outbox.claimByKey(orgId, effectKey);
      if (claimed) {
        return await dispatchRow(claimed);
      }
      const existing = await outbox.getByKey(orgId, effectKey);
      if (existing) {
        return outcomeFromExisting(effectKey, existing);
      }
    } catch {
      // Never convert a committed buyer mutation into HTTP 500; row stays durable for worker retry.
    }
    return {
      effectKey,
      kind: effectKey.startsWith('booking_create:') ? 'booking_created' : 'quote_accepted',
      status: 'retrying',
      deliveryPending: true,
      pendingEffects: ['outbox_dispatch'],
      estateHandoff: null,
      cadencesPaused: 0,
      calendarEvent: null,
    };
  };

  const drainBuyerEffectOutbox = async (
    orgId: string,
    opts: { forceDue?: boolean; limit?: number } = {},
  ): Promise<BuyerEffectDrainResult> => {
    const claimed = await outbox.claimDue(orgId, opts);
    const results: BuyerEffectDispatchOutcome[] = [];
    for (const item of claimed) {
      results.push(await dispatchRow(item));
    }
    return {
      claimed: claimed.length,
      completed: results.filter((r) => r.status === 'completed').length,
      retrying: results.filter((r) => r.status === 'retrying').length,
      deadLettered: results.filter((r) => r.status === 'dead_letter').length,
      results,
    };
  };

  return {
    dispatchByKey,
    drainBuyerEffectOutbox,
  };
}

export async function drainDueBuyerEffectsAcrossOrgs(opts: {
  pool: Pool;
  drainBuyerEffectOutbox: (
    orgId: string,
    drainOpts?: { forceDue?: boolean; limit?: number },
  ) => Promise<BuyerEffectDrainResult>;
  maxOrgs?: number;
  perOrgLimit?: number;
  fallbackOrgIds?: string[];
  onError?: (orgId: string | null, err: unknown) => void;
}): Promise<BuyerEffectAcrossOrgsDrainResult> {
  let orgs: string[] = [];
  try {
    orgs = await listDueBuyerEffectOrgs(opts.pool, opts.maxOrgs ?? 100);
  } catch (err) {
    opts.onError?.(null, err);
    orgs = [...new Set((opts.fallbackOrgIds ?? []).map((id) => id.trim()).filter(Boolean))];
  }

  let claimed = 0;
  let completed = 0;
  let retrying = 0;
  let deadLettered = 0;
  for (const orgId of orgs) {
    try {
      const res = await opts.drainBuyerEffectOutbox(orgId, { limit: opts.perOrgLimit });
      claimed += res.claimed;
      completed += res.completed;
      retrying += res.retrying;
      deadLettered += res.deadLettered;
    } catch (err) {
      opts.onError?.(orgId, err);
    }
  }

  return { orgs, claimed, completed, retrying, deadLettered };
}
