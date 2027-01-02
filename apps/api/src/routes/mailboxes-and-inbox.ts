import { randomUUID } from 'node:crypto';
import {
  applyReadFieldMask,
  createMailboxRequestSchema,
  createWebhookSubscriptionSchema,
  enrollCadenceRequestSchema,
  extractTemplateVariables,
  filterAndMaskInboxThreads,
  getObjectRule,
  inboundBccWebhookSchema,
  inboundReplyWebhookSchema,
  matchesRowScope,
  sendMailboxEmailRequestSchema,
  syncMailboxRequestSchema,
  updateWebhookSubscriptionSchema,
  upsertEmailTemplateSchema,
} from '@archwayai/crm-contracts';
import {
  type ActorContext,
  CrmDomainError,
  CrmV20Repository,
  findComplianceReviewHoldsByPersonIds,
  findSuppressedPersonIds,
  isLivePostgresPool,
  type SequenceStep,
} from '@archwayai/crm-db';
import {
  applyPrivacyTier,
  buildSignedBccAddress,
  type MailboxPrivacyTier,
  type OAuthScopePreset,
  parseImapSmtpConfig,
  sealImapSmtpCredentials,
  verifySignedBccAddress,
  verifySignedRecordReplyTo,
} from '@archwayai/crm-mail';
import { computeCanonicalInputDigest } from '@archwayai/crm-mcp';
import {
  advanceRepCadenceStep,
  enrollRepCadence,
  type InboxCopilotTone,
  isAutomatedOutboundInterlocked,
  listCadenceRuns,
  prepareMailboxMessage,
  processInboundReplyIntent,
} from '@archwayai/crm-workers';
import type { Context } from 'hono';
import type { ApiApp, ApiVariables, CrmAppContext } from '../app-context.js';
import { planMultiInboxBatchEnrollment, summarizeCadenceRunHealth } from '../cadence-rotation.js';
import {
  addInboxThreadNoteForActor,
  assertThreadReadable,
  draftInboxCopilotForActor,
  executeMailboxSendForActor,
  runMailboxSyncForActor,
  updateInboxThreadStateForActor,
} from '../services/mailbox-sync.js';
import {
  buildIntegrationsSnapshot,
  isAgentActor,
  serializeMailboxForActor,
  timingSafeTokenEqual,
} from '../services/workspace-helpers.js';

export function registerMailboxesAndInboxRoutes(app: ApiApp, appCtx: CrmAppContext): void {
  const {
    appBaseUrl,
    cfg,
    configuredReplyToDomain,
    effectiveLedger,
    enterprise,
    events,
    mailTransport,
    mailboxBackfillRepo,
    mcpRuntime,
    notifyAndBroadcast,
    oauthBroker,
    oauthVault,
    phase2,
    phase4,
    portalsBaseUrl,
    resolveActorPolicy,
    shadow,
    v20,
    v22,
    wave6,
    webhookMasterSecret,
    workerDeps,
    workspace,
  } = appCtx;

  const verifyBccForwardSecret = (c: Context): Response | null => {
    const expected =
      cfg.bccForwardSecret?.trim() ||
      process.env.CRM_BCC_FORWARD_SECRET?.trim() ||
      process.env.BCC_FORWARD_BEARER_TOKEN?.trim() ||
      '';
    if (!expected) return null;
    const authHeader = c.req.header('authorization') ?? '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const supplied = bearer || c.req.header('x-archway-bcc-secret')?.trim() || '';
    if (!timingSafeTokenEqual(supplied, expected)) {
      return c.json(
        { ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid or missing BCC forward secret' } },
        401,
      );
    }
    return null;
  };

  const savedSteps = (steps: SequenceStep[], requiresApproval: boolean) => steps.map(step => ({
    delay_hours: step.delay_days * 24,
    subject: step.subject,
    body_text: step.body_template,
    ...(step.subject_b ? { subject_b: step.subject_b } : {}),
    ...(step.body_template_b ? { body_text_b: step.body_template_b } : {}),
    requires_approval: requiresApproval,
  }));

  const batchEnrollment = async (c: Context<{ Variables: ApiVariables }>, mode: 'preview' | 'review' | 'enroll') => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot enroll batch cadences');
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      sequence_slug?: string;
      template_id?: string;
      template_revision?: string;
      person_ids?: string[];
      mailbox_ids?: string[];
      max_batch_size?: number;
    };
    const sequenceSlug = typeof body.sequence_slug === 'string' ? body.sequence_slug.trim() : '';
    const personIds = Array.isArray(body.person_ids)
      ? Array.from(new Set(body.person_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)))
      : [];
    if (!sequenceSlug) {
      throw new CrmDomainError(422, 'MISSING_SEQUENCE_SLUG', 'sequence_slug is required');
    }
    if (personIds.length === 0) {
      throw new CrmDomainError(422, 'MISSING_PEOPLE', 'At least one person_id is required');
    }

    const { tpl, plan, enrolled } = await v20.withSequenceEnrollment(
      actor, sequenceSlug, mode === 'preview' ? null : body, async (tpl, openRuns) => {
        const personRecords = await cfg.repo.getRecordsByIds(actor, 'person', personIds.slice(0, 100));
        const recordIds = personRecords.map(person => String(person.id));
        const mailboxes = await phase2.listMailboxes(actor);
        const existingRuns = await openRuns(recordIds);
        const eligibilityFlags = await phase2.getCommercialEligibilityFlags(actor, recordIds);
        const suppressedPersonIds = await findSuppressedPersonIds(cfg.repo.pool, actor.orgId, recordIds);
        const complianceHoldMap = isLivePostgresPool(cfg.repo.pool)
          ? await findComplianceReviewHoldsByPersonIds(cfg.repo.pool, actor.orgId, recordIds)
          : new Map();

        const people = personRecords
          .filter((r): r is Record<string, unknown> => Boolean(r && r.id))
          .map((r) => {
            const pid = String(r.id);
            const flags = eligibilityFlags[pid];
            return {
              id: pid,
              primary_email_norm: typeof r.primary_email_norm === 'string' ? r.primary_email_norm : null,
              primary_email: typeof r.primary_email === 'string' ? r.primary_email : null,
              consent_state: suppressedPersonIds.has(pid)
                ? 'withdrawn'
                : typeof r.consent_state === 'string'
                  ? r.consent_state
                  : 'unknown',
              has_compliance_review_hold: complianceHoldMap.has(pid),
              is_existing_customer: flags?.is_existing_customer ?? false,
              has_open_critical_support: flags?.has_open_critical_support ?? false,
            };
          });

        const plan = planMultiInboxBatchEnrollment({
          cadenceSlug: tpl.slug,
          mailboxes: mailboxes.map((m) => ({
            id: String(m.id),
            email_address: String(m.email_address ?? ''),
            provider: typeof m.provider === 'string' ? m.provider : 'gmail',
            status: typeof m.status === 'string' ? m.status : 'active',
            daily_send_cap: Number(m.daily_send_cap ?? 100),
            sent_today: Number(m.sent_today ?? 0),
          })),
          people,
          existingRuns,
          mailboxIds: Array.isArray(body.mailbox_ids) ? body.mailbox_ids : null,
          maxBatchSize: body.max_batch_size,
          outboundInterlocked: isAutomatedOutboundInterlocked(),
        });

        if (mode === 'preview') return { tpl, plan, enrolled: [] };

        const steps = savedSteps(tpl.steps_json, mode === 'review');

        const enrolled: Array<{ run_id: string; person_id: string; email: string; mailbox_id: string; mailbox_email: string }> = [];
        for (const assignment of plan.assignments) {
          const run = await enrollRepCadence(workerDeps, actor, {
            cadence_slug: tpl.slug,
            mailbox_id: assignment.mailbox_id,
            person_id: assignment.person_id,
            steps,
            ab_enabled: tpl.ab_enabled,
          });
          enrolled.push({
            run_id: String(run.id),
            person_id: assignment.person_id,
            email: assignment.email,
            mailbox_id: assignment.mailbox_id,
            mailbox_email: assignment.mailbox_email,
          });
        }

        return { tpl, plan, enrolled };
      },
    );
    if (mode === 'preview') {
      return c.json({
        ok: true, template_id: tpl.id, template_revision: tpl.template_revision, template_name: tpl.name,
        assigned: plan.assignments.map(row => row.person_id), skipped: plan.skipped,
      });
    }

    if (enrolled.length > 0) {
      await events.emit(actor.orgId, 'crm_cadence_updated', {
        cadence_slug: tpl.slug,
        action: 'batch_enrolled',
        enrolled_count: enrolled.length,
        mailbox_count: new Set(enrolled.map((e) => e.mailbox_id)).size,
        occurred_at: new Date().toISOString(),
      });
    }

    return c.json(
      {
        ok: true,
        cadence_slug: tpl.slug,
        enrolled_count: enrolled.length,
        skipped_count: plan.skipped.length,
        enrolled,
        skipped: plan.skipped,
        mailbox_summary: plan.mailbox_summary,
      },
      201,
    );
  };

  app.get('/v1/mailboxes', async (c) => {
    const actor = c.get('actor');
    const mailboxes = await phase2.listMailboxes(actor);
    return c.json({
      ok: true,
      mailboxes: mailboxes.map((m) => serializeMailboxForActor(appCtx, actor, m)),
    });
  });

  app.post('/v1/mailboxes', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot connect mailboxes');
    await phase4.assertMailboxQuotaAvailable(actor.orgId);
    const parsed = createMailboxRequestSchema.parse(await c.req.json());
    const mailbox = await phase2.createMailbox(actor, parsed);
    const bccAddress =
      isAgentActor(actor) || !configuredReplyToDomain || !cfg.replySigningSecret?.trim()
        ? undefined
        : buildSignedBccAddress(actor.orgId, String(mailbox.id), configuredReplyToDomain, cfg.replySigningSecret);
    return c.json({ ok: true, mailbox, ...(bccAddress ? { bcc_address: bccAddress } : {}) }, 201);
  });

  app.post('/v1/mailboxes/imap', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot connect IMAP mailboxes');
    if (!cfg.vaultMasterKey) {
      throw new CrmDomainError(
        503,
        'VAULT_NOT_CONFIGURED',
        'CRM_VAULT_MASTER_KEY is required to seal IMAP/SMTP/CalDAV credentials safely.',
      );
    }
    await phase4.assertMailboxQuotaAvailable(actor.orgId);
    const body = (await c.req.json()) as Record<string, unknown>;
    const emailAddress = typeof body.email_address === 'string' ? body.email_address.trim().toLowerCase() : '';
    if (!emailAddress || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAddress)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'A valid email_address is required');
    }
    const privacyTier =
      body.privacy_tier === 'subject_and_metadata' || body.privacy_tier === 'full_content'
        ? body.privacy_tier
        : 'metadata_only';
    const dailySendCapRaw = Number(body.daily_send_cap ?? 100);
    const dailySendCap =
      Number.isInteger(dailySendCapRaw) && dailySendCapRaw >= 1 && dailySendCapRaw <= 500 ? dailySendCapRaw : 100;

    const creds = parseImapSmtpConfig({
      imapHost: body.imap_host,
      imapPort: Number(body.imap_port),
      smtpHost: body.smtp_host,
      smtpPort: Number(body.smtp_port),
      ...(body.caldav_url ? { caldavUrl: body.caldav_url } : {}),
      username: typeof body.username === 'string' && body.username.trim() ? body.username.trim() : emailAddress,
      password: body.password,
      tls: true,
    });

    const emailSlug = emailAddress.replace(/[^a-z0-9._-]/g, '_').slice(0, 120);
    const bindingRef = `vault:imap_smtp/${emailSlug}`;
    const sealed = sealImapSmtpCredentials(creds, `${actor.orgId}:${bindingRef}`, cfg.vaultMasterKey);
    const binding = await oauthVault.upsertSealedBinding(actor, {
      bindingRef,
      provider: 'imap_smtp',
      accountEmail: emailAddress,
      scopes: creds.caldavUrl ? ['imap', 'smtp', 'caldav'] : ['imap', 'smtp'],
      keyVersion: sealed.keyVersion,
      sealedIv: sealed.iv,
      sealedTag: sealed.tag,
      sealedCiphertext: sealed.ciphertext,
      tokenExpiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString(),
    });

    const mailbox = await phase2.createMailbox(actor, {
      email_address: emailAddress,
      provider: 'imap_smtp',
      connect_binding_ref: bindingRef,
      privacy_tier: privacyTier,
      daily_send_cap: dailySendCap,
    });
    const bccAddress =
      isAgentActor(actor) || !configuredReplyToDomain || !cfg.replySigningSecret?.trim()
        ? undefined
        : buildSignedBccAddress(actor.orgId, String(mailbox.id), configuredReplyToDomain, cfg.replySigningSecret);

    let calendar: Record<string, unknown> | null = null;
    if (creds.caldavUrl) {
      calendar = await workspace.upsertCalendarConnection(actor, {
        provider: 'caldav',
        calendar_email: emailAddress,
        connect_binding_ref: bindingRef,
        timezone: typeof body.timezone === 'string' && body.timezone.trim() ? body.timezone.trim() : 'America/New_York',
      });
    }

    return c.json(
      {
        ok: true,
        sealed: true,
        binding_ref: binding.binding_ref,
        mailbox,
        ...(bccAddress ? { bcc_address: bccAddress } : {}),
        calendar,
      },
      201,
    );
  });

  app.post('/v1/mailboxes/:id/sync', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot sync mailboxes');
    const mailboxId = c.req.param('id');
    const parsed = syncMailboxRequestSchema.parse(await c.req.json().catch(() => ({})));
    const out = await runMailboxSyncForActor(appCtx, actor, mailboxId, {
      messages: parsed.messages,
      nextCursor: parsed.next_cursor,
      explicitAccessToken: c.req.header('x-connect-access-token') ?? undefined,
    });
    return c.json(out);
  });

  app.post('/v1/mailboxes/:id/send', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot send mail');
    const mailboxId = c.req.param('id');
    const parsed = sendMailboxEmailRequestSchema.parse(await c.req.json());
    const idempotencyKey =
      parsed.idempotency_key ??
      c.req.header('idempotency-key')?.trim() ??
      `l1_${mailboxId.slice(0, 8)}_${Date.now()}_${randomUUID().slice(0, 8)}`;

    const sent = await executeMailboxSendForActor(appCtx, actor, mailboxId, {
      toEmail: parsed.to_email,
      subject: parsed.subject,
      text: parsed.text,
      threadId: parsed.thread_id,
      inReplyTo: parsed.in_reply_to_message_id,
      references: parsed.references,
      idempotencyKey,
      explicitAccessToken: c.req.header('x-connect-access-token') ?? undefined,
      persistPendingClaim: true,
    });

    const redacted = applyPrivacyTier(
      {
        externalMessageId: sent.externalMessageId,
        threadId: sent.threadId,
        rfcMessageId: sent.rfcMessageId,
        inReplyTo: parsed.in_reply_to_message_id ?? null,
        direction: 'outbound',
        fromEmail: sent.senderEmail,
        toEmails: [parsed.to_email],
        subject: parsed.subject,
        bodyText: parsed.text,
        occurredAt: new Date().toISOString(),
      },
      sent.tier,
    );
    try {
      await phase2.finalizeOutboundMailboxSend(actor, {
        mailboxId,
        pendingEventId: sent.pendingClaim!.pendingEventId,
        pendingExternalMessageId: sent.pendingClaim!.pendingExternalMessageId,
        idempotencyKey,
        provider: sent.provider,
        deliveryStatus: sent.classified.delivery_status,
        message: redacted,
      });
    } catch (persistErr) {
      await phase2
        .recordUncertainOutboundMailboxSend(actor, {
          mailboxId,
          pendingEventId: sent.pendingClaim!.pendingEventId,
          pendingExternalMessageId: sent.pendingClaim!.pendingExternalMessageId,
          idempotencyKey,
          provider: sent.provider,
          externalMessageId: sent.externalMessageId,
          deliveryStatus: sent.classified.delivery_status,
          toEmail: parsed.to_email,
          errorMessage: persistErr instanceof Error ? persistErr.message : String(persistErr),
        })
        .catch(() => {});
      throw new CrmDomainError(
        502,
        'MAILBOX_DELIVERY_PERSISTENCE_UNCERTAIN',
        'Mail provider accepted the message, but CRM could not finalize the outbound sync record. Reconcile before retrying.',
        {
          mailbox_id: mailboxId,
          provider: sent.provider,
          external_message_id: sent.externalMessageId,
          delivery_status: sent.classified.delivery_status,
          idempotency_key: idempotencyKey,
          pending_event_id: sent.pendingClaim!.pendingEventId,
          reconciliation_required: true,
        },
      );
    }
    return c.json({
      ok: true,
      provider: sent.provider,
      transport_provider: sent.provider,
      sender_email: sent.senderEmail,
      mailbox_id: mailboxId,
      thread_id: sent.threadId,
      delivery_status: sent.classified.delivery_status,
      simulated: sent.classified.simulated,
      external_message_id: sent.externalMessageId,
      daily_sent_count: sent.dailySentCount,
      daily_send_cap: Number(sent.mailbox.daily_send_cap ?? 100),
    });
  });

  app.post('/v1/mail/inbound/bcc', async (c) => {
    const secretErr = verifyBccForwardSecret(c);
    if (secretErr) return secretErr;
    const parsed = inboundBccWebhookSchema.parse(await c.req.json());
    const verified = verifySignedBccAddress(parsed.bcc_address, cfg.replySigningSecret);
    if (!verified.ok) {
      return c.json({ ok: false, error: { code: 'INVALID_BCC_SIGNATURE', message: 'Invalid signed BCC address' } }, 401);
    }
    const actor: ActorContext = {
      orgId: verified.orgId,
      actorId: 'cloudflare-bcc-worker',
      actorKind: 'sync',
      sourceKind: 'sync',
      role: 'admin',
    };
    const mailbox = await phase2.getMailbox(actor, verified.mailboxId);
    const tier = String(mailbox.privacy_tier ?? 'metadata_only') as MailboxPrivacyTier;
    const isOutbound = parsed.from_email.toLowerCase().includes(String(mailbox.email_address).toLowerCase());
    const redacted = prepareMailboxMessage(
      {
        externalMessageId: parsed.external_message_id,
        threadId: parsed.thread_id ?? null,
        rfcMessageId: parsed.rfc_message_id ?? null,
        inReplyTo: parsed.in_reply_to ?? null,
        direction: isOutbound ? 'outbound' : 'inbound',
        fromEmail: parsed.from_email,
        toEmails: parsed.to_emails,
        subject: parsed.subject,
        bodyText: parsed.body_text ?? null,
        occurredAt: parsed.occurred_at ?? new Date().toISOString(),
      },
      tier,
    );
    const { inbound, ...out } = await phase2.ingestMailboxMessages(actor, verified.mailboxId, [redacted]);
    let replyIntent: Record<string, unknown> | null = null;
    const event = inbound.get(parsed.external_message_id);
    if (event && !isOutbound && (parsed.body_text || parsed.subject)) {
      const classified = await processInboundReplyIntent(workerDeps, actor, {
        fromEmail: parsed.from_email,
        subject: parsed.subject,
        bodyText: parsed.body_text ?? '',
        externalMessageId: parsed.external_message_id,
      }, { mailboxEvent: { ...event, tier } }).catch(() => null);
      if (classified) {
        replyIntent = {
          intent: classified.classification.intent,
          confidence_bps: classified.classification.confidenceBps,
          proposal_id: classified.proposal ? String(classified.proposal.id) : null,
          compliance_enforced: Boolean(classified.complianceEnforcement?.personUpdated),
        };
      }
    }
    return c.json({
      ok: true,
      org_id: verified.orgId,
      mailbox_id: verified.mailboxId,
      privacy_tier: tier,
      ...out,
      reply_intent: replyIntent,
    });
  });

  app.post('/v1/mail/inbound/reply', async (c) => {
    const secretErr = verifyBccForwardSecret(c);
    if (secretErr) return secretErr;
    const parsed = inboundReplyWebhookSchema.parse(await c.req.json());
    const verified = verifySignedRecordReplyTo(parsed.reply_address, cfg.replySigningSecret);
    if (!verified.ok) {
      return c.json(
        { ok: false, error: { code: 'INVALID_REPLY_SIGNATURE', message: 'Invalid signed Reply-To address' } },
        401,
      );
    }

    const actor: ActorContext = {
      orgId: verified.orgId,
      actorId: 'cloudflare-reply-worker',
      actorKind: 'sync',
      sourceKind: 'sync',
      role: 'admin',
    };

    const matchedProbe = isLivePostgresPool(cfg.repo.pool)
      ? await mailboxBackfillRepo
          .matchInboundReplyProbe(
            actor,
            verified.targetKind === 'mailbox' ? verified.recordId : null,
            {
              toAddresses: [parsed.reply_address, ...parsed.to_emails],
              inReplyTo: parsed.in_reply_to ?? null,
              subject: parsed.subject,
              receivedAt: parsed.occurred_at ?? new Date().toISOString(),
            },
          )
          .catch(() => null)
      : null;

    if (verified.targetKind === 'mailbox') {
      if (matchedProbe) {
        await events.emit(actor.orgId, 'crm_mailbox_reply_probe_verified', {
          mailbox_id: matchedProbe.mailbox_id,
          probe_id: matchedProbe.id,
          verified_at: matchedProbe.verified_at,
          occurred_at: parsed.occurred_at ?? new Date().toISOString(),
        });
        return c.json({
          ok: true,
          org_id: verified.orgId,
          target_kind: 'mailbox',
          object_slug: 'mailbox',
          record_id: verified.recordId,
          activity_id: null,
          probe_matched: true,
          reply_intent: null,
          reply_probe_verified: true,
          reply_probe_id: matchedProbe.id,
        });
      }
      return c.json({
        ok: true,
        org_id: verified.orgId,
        target_kind: 'mailbox',
        object_slug: null,
        record_id: verified.recordId,
        activity_id: null,
        probe_matched: false,
        reply_intent: null,
      });
    }

    let targetObjectSlug: string = verified.targetKind;
    let targetRecordId: string = verified.recordId;
    let dealId: string | undefined = verified.targetKind === 'deal' ? verified.recordId : undefined;
    let personId: string | undefined = verified.targetKind === 'person' ? verified.recordId : undefined;

    if (verified.targetKind === 'quote') {
      const quote = await cfg.repo.getQuote(actor, verified.recordId).catch(() => null);
      if (quote?.deal_id) {
        targetObjectSlug = 'deal';
        targetRecordId = String(quote.deal_id);
        dealId = targetRecordId;
      }
    } else if (verified.targetKind === 'proposal') {
      const proposal = await wave6.getAgentProposal(actor, verified.recordId).catch(() => null);
      if (proposal?.object_slug && proposal?.record_id) {
        targetObjectSlug = String(proposal.object_slug);
        targetRecordId = String(proposal.record_id);
        if (proposal.deal_id) dealId = String(proposal.deal_id);
        if (proposal.person_id) personId = String(proposal.person_id);
      }
    }

    let activity: Record<string, unknown> | null = null;
    if (targetObjectSlug !== 'quote' && targetObjectSlug !== 'proposal') {
      activity = await cfg.repo
        .createActivity(actor, {
          object_slug: targetObjectSlug,
          record_id: targetRecordId,
          kind: 'email',
          summary: `Inbound reply from ${parsed.from_email}: ${parsed.subject || '(No subject)'}`.slice(0, 240),
          body_text: parsed.body_text ?? parsed.subject ?? '',
          visibility_level: 'workspace',
          occurred_at: parsed.occurred_at,
        })
        .catch(() => null);
    }

    await events.emit(actor.orgId, 'crm_email_received', {
      object_slug: targetObjectSlug,
      record_id: targetRecordId,
      from_email: parsed.from_email,
      subject: parsed.subject,
      external_message_id: parsed.external_message_id,
      activity_id: activity ? String(activity.id) : null,
      occurred_at: parsed.occurred_at ?? new Date().toISOString(),
    });

    const targetRec =
      targetObjectSlug !== 'quote' && targetObjectSlug !== 'proposal'
        ? await cfg.repo.getRecord(actor, targetObjectSlug, targetRecordId).catch(() => null)
        : null;
    await notifyAndBroadcast(actor, {
      recipient_actor_id: targetRec?.record?.owner_id ? String(targetRec.record.owner_id) : 'operator',
      kind: 'buyer_reply',
      title: `Reply from ${parsed.from_email}: ${parsed.subject || '(No subject)'}`,
      body: parsed.body_text ?? parsed.subject ?? null,
      object_slug: targetObjectSlug,
      record_id: targetRecordId,
      href: targetObjectSlug === 'quote' || targetObjectSlug === 'proposal' ? '/inbox' : `/records/${targetObjectSlug}/${targetRecordId}`,
    });

    let replyIntent: Record<string, unknown> | null = null;
    if (parsed.body_text || parsed.subject) {
      const classified = await processInboundReplyIntent(workerDeps, actor, {
        fromEmail: parsed.from_email,
        subject: parsed.subject,
        bodyText: parsed.body_text || parsed.subject,
        dealId,
        personId,
        externalMessageId: parsed.external_message_id,
      }).catch(() => null);
      if (classified) {
        replyIntent = {
          intent: classified.classification.intent,
          confidence_bps: classified.classification.confidenceBps,
          proposal_id: classified.proposal ? String(classified.proposal.id) : null,
          compliance_enforced: Boolean(classified.complianceEnforcement?.personUpdated),
        };
      }
    }

    return c.json({
      ok: true,
      org_id: verified.orgId,
      target_kind: verified.targetKind,
      object_slug: targetObjectSlug,
      record_id: targetRecordId,
      activity_id: activity ? String(activity.id) : null,
      reply_intent: replyIntent,
    });
  });

  app.get('/v1/cadences', async (c) => {
    const actor = c.get('actor');
    const runs = await listCadenceRuns(workerDeps, actor.orgId);
    return c.json({ ok: true, runs, health: summarizeCadenceRunHealth(runs) });
  });

  app.post('/v1/cadences/preview-batch', c => batchEnrollment(c, 'preview'));

  app.post('/v1/cadences/enroll-reviewed', c => batchEnrollment(c, 'review'));

  app.post('/v1/cadences/enroll-batch', c => batchEnrollment(c, 'enroll'));

  app.post('/v1/cadences/enroll', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot enroll cadences');
    const raw = (await c.req.json()) as Record<string, unknown>;
    const { sequence_slug, template_id, template_revision, steps: _steps, cadence_slug: _slug, ...recipient } = raw;
    if (typeof sequence_slug === 'string' && sequence_slug.trim()) {
      const run = await v20.withSequenceEnrollment(actor, sequence_slug.trim(), { template_id, template_revision }, async (tpl, openRuns) => {
        const input = enrollCadenceRequestSchema.omit({ cadence_slug: true, steps: true }).parse(recipient);
        const existing = await openRuns([input.person_id]);
        if (existing.some(row => row.legacy_alias_ambiguous)) {
          throw new CrmDomainError(409, 'CADENCE_LEGACY_ALIAS_AMBIGUOUS',
            'Multiple saved sequences match an open historical enrollment. Ask an administrator to reconcile it before retrying.');
        }
        if (existing.length) {
          throw new CrmDomainError(409, 'ALREADY_ENROLLED', 'This person is already in the sequence.');
        }
        return enrollRepCadence(workerDeps, actor, {
          ...input, cadence_slug: tpl.slug, steps: savedSteps(tpl.steps_json, false), ab_enabled: tpl.ab_enabled,
        });
      });
      return c.json({ ok: true, run }, 201);
    }
    const input = enrollCadenceRequestSchema.parse(raw);
    if (await v20.getSequenceTemplateBySlug(actor, input.cadence_slug)) {
      throw new CrmDomainError(409, 'CADENCE_SLUG_IN_USE', 'This identifier belongs to a saved sequence. Choose a different custom identifier.');
    }
    const run = await enrollRepCadence(workerDeps, actor, input);
    return c.json({ ok: true, run }, 201);
  });

  app.post('/v1/cadences/:id/advance', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot advance cadences');
    const warrantToken = c.req.header('x-archway-warrant') ?? undefined;
    let hasApprovalWarrant = false;
    const cadenceId = c.req.param('id');
    if (warrantToken && effectiveLedger) {
      const verified = await effectiveLedger.verifyWarrant(warrantToken, 'crm.send.cadence_email', {
        target: `cadence:${cadenceId}`,
        subject: actor.actorId,
        inputDigest: computeCanonicalInputDigest({ cadence_id: cadenceId }),
      });
      if (!verified.valid) throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? 'Invalid warrant');
      hasApprovalWarrant = true;
    }
    const out = await advanceRepCadenceStep(workerDeps, actor, cadenceId, { hasApprovalWarrant });
    return c.json({
      ok: true,
      ...out,
      ...(out.proposalId ? { proposal_id: out.proposalId } : {}),
      ...(out.governanceUrl ? { governance_url: out.governanceUrl } : {}),
    });
  });

  app.post('/v1/cadences/:id/pause', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const out = await mcpRuntime.manageCadenceRun(actor, {
      cadence_run_id: c.req.param('id'),
      action: 'pause',
      reason: body.reason,
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/cadences/:id/resume', async (c) => {
    const actor = c.get('actor');
    const out = await mcpRuntime.manageCadenceRun(actor, {
      cadence_run_id: c.req.param('id'),
      action: 'resume',
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/cadences/:id/cancel', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const out = await mcpRuntime.manageCadenceRun(actor, {
      cadence_run_id: c.req.param('id'),
      action: 'cancel',
      reason: body.reason,
    });
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/webhooks', async (c) => {
    const actor = c.get('actor');
    const subscriptions = await enterprise.listWebhookSubscriptions(actor);
    return c.json({ ok: true, subscriptions });
  });

  app.post('/v1/webhooks', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can manage outbound webhook subscriptions');
    }
    const parsed = createWebhookSubscriptionSchema.parse(await c.req.json());
    const out = await enterprise.createWebhookSubscription(actor, parsed, webhookMasterSecret, {
      allowPrivateUrls: cfg.allowPrivateWebhookUrls,
    });
    return c.json({ ok: true, ...out }, 201);
  });

  app.patch('/v1/webhooks/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can update outbound webhook subscriptions');
    }
    const parsed = updateWebhookSubscriptionSchema.parse(await c.req.json());
    const subscription = await enterprise.updateWebhookSubscription(actor, c.req.param('id'), parsed);
    return c.json({ ok: true, subscription });
  });

  app.delete('/v1/webhooks/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can delete outbound webhook subscriptions');
    }
    const out = await enterprise.deleteWebhookSubscription(actor, c.req.param('id'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/webhooks/deliveries', async (c) => {
    const actor = c.get('actor');
    const deliveries = await enterprise.listWebhookDeliveries(actor, {
      subscriptionId: c.req.query('subscription_id') ?? undefined,
      status: c.req.query('status') ?? undefined,
      limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
    });
    return c.json({ ok: true, deliveries });
  });

  app.post('/v1/webhooks/:id/test', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can test outbound webhook subscriptions');
    }
    const delivery = await enterprise.testWebhookSubscription(actor, c.req.param('id'), webhookMasterSecret, {
      fetchImpl: shadow?.enabled ? (cfg.shadowFetch ?? cfg.webhookFetch) : cfg.webhookFetch,
      allowPrivateUrls: cfg.allowPrivateWebhookUrls,
      shadow,
    });
    return c.json({ ok: true, delivery });
  });

  app.post('/v1/webhooks/deliveries/:id/replay', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can replay webhook deliveries');
    }
    const delivery = await enterprise.replayWebhookDelivery(actor, c.req.param('id'), webhookMasterSecret, {
      fetchImpl: shadow?.enabled ? (cfg.shadowFetch ?? cfg.webhookFetch) : cfg.webhookFetch,
      allowPrivateUrls: cfg.allowPrivateWebhookUrls,
      shadow,
    });
    return c.json({ ok: true, delivery });
  });

  app.get('/v1/email-templates', async (c) => {
    const actor = c.get('actor');
    const templates = await workspace.listEmailTemplates(actor);
    return c.json({ ok: true, templates });
  });

  app.post('/v1/email-templates', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot manage email templates');
    }
    const parsed = upsertEmailTemplateSchema.parse(await c.req.json());
    const variables = extractTemplateVariables(`${parsed.subject_template}\n${parsed.body_template}`);
    const template = await workspace.upsertEmailTemplate(actor, {
      ...parsed,
      variables,
    });
    return c.json({ ok: true, template }, 201);
  });

  app.delete('/v1/email-templates/:slug', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot delete email templates');
    }
    const out = await workspace.deleteEmailTemplate(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/inbox/threads', async (c) => {
    const actor = c.get('actor');
    const rawLimit = c.req.query('limit');
    let limit = 50;
    if (rawLimit !== undefined && rawLimit !== '') {
      if (!/^\d+$/.test(rawLimit)) {
        throw new CrmDomainError(422, 'INVALID_LIMIT', 'limit must be an integer between 1 and 100');
      }
      const parsedLimit = Number(rawLimit);
      if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new CrmDomainError(422, 'INVALID_LIMIT', 'limit must be an integer between 1 and 100');
      }
      limit = parsedLimit;
    }
    const cursor = c.req.query('cursor') || undefined;
    const status = c.req.query('status') || undefined;
    const assignee = c.req.query('assignee') || undefined;
    const normalizedAssignee =
      assignee === 'unassigned' ? '__unassigned__' : assignee === 'mine' ? actor.actorId : assignee;
    const [page, policy] = await Promise.all([
      workspace.listInboxThreadsPage(actor, { limit, cursor, status, assignee: normalizedAssignee }),
      resolveActorPolicy(actor),
    ]);
    const threads = filterAndMaskInboxThreads(page.threads, policy, actor.actorId, actor.teamIds ?? []);
    return c.json({ ok: true, threads, next_cursor: page.next_cursor });
  });

  app.patch('/v1/inbox/threads/:threadKey/state', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      status?: 'open' | 'snoozed' | 'closed';
      assignee_actor_id?: string | null;
      priority?: 'normal' | 'high' | 'urgent';
      snoozed_until?: string | null;
      tags?: string[];
    };
    const out = await updateInboxThreadStateForActor(appCtx, actor, c.req.param('threadKey'), body);
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/inbox/threads/:threadKey/notes', async (c) => {
    const actor = c.get('actor');
    const { parsed } = await assertThreadReadable(appCtx, actor, c.req.param('threadKey'));
    const notes = await v22.listThreadNotes(actor, parsed.threadKey);
    return c.json({ ok: true, notes });
  });

  app.post('/v1/inbox/threads/:threadKey/notes', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { body_text?: string; author_name?: string };
    if (!body.body_text?.trim()) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'body_text is required');
    }
    const out = await addInboxThreadNoteForActor(appCtx, actor, c.req.param('threadKey'), {
      body_text: body.body_text,
      author_name: body.author_name,
    });
    return c.json({ ok: true, ...out }, 201);
  });

  app.post('/v1/inbox/threads/:threadKey/copilot-draft', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { tone?: InboxCopilotTone; instruction?: string };
    const out = await draftInboxCopilotForActor(appCtx, actor, c.req.param('threadKey'), body);
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/integrations/status', async (c) => {
    const actor = c.get('actor');
    return c.json(await buildIntegrationsSnapshot(appCtx, actor));
  });

  app.post('/v1/oauth/:provider/start', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only' || actor.actorKind === 'agent' || actor.agentPrincipal) {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only human operators can initiate OAuth mailbox and calendar connections');
    }
    const provider = c.req.param('provider');
    if (provider !== 'google' && provider !== 'microsoft') {
      throw new CrmDomainError(422, 'INVALID_PROVIDER', "OAuth provider must be 'google' or 'microsoft'");
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      scope_preset?: string;
      privacy_tier?: string;
      privacy_mode?: string;
      return_to?: string;
      login_hint?: string;
    };
    const preset: OAuthScopePreset =
      body.scope_preset === 'mail_only' || body.scope_preset === 'calendar_only'
        ? body.scope_preset
        : 'mail_and_calendar';
    const started = await oauthBroker.startAuthorization(actor, {
      provider,
      scopePreset: preset,
      privacyTier: body.privacy_tier ?? body.privacy_mode,
      returnTo: body.return_to,
      loginHint: body.login_hint,
    });
    return c.json({ ok: true, provider, ...started });
  });

  app.get('/v1/oauth/:provider/callback', async (c) => {
    const provider = c.req.param('provider');
    if (provider !== 'google' && provider !== 'microsoft') {
      throw new CrmDomainError(422, 'INVALID_PROVIDER', "OAuth provider must be 'google' or 'microsoft'");
    }
    const errParam = c.req.query('error');
    if (errParam) {
      const desc = c.req.query('error_description') ?? errParam;
      if (c.req.query('format') === 'json' || c.req.header('accept')?.includes('application/json')) {
        return c.json({ ok: false, error: { code: 'OAUTH_DENIED', message: desc } }, 400);
      }
      return c.redirect(`${appBaseUrl}/governance?oauth_error=${encodeURIComponent(desc)}`, 302);
    }
    const code = c.req.query('code') ?? '';
    const state = c.req.query('state') ?? '';
    if (!code || !state) {
      throw new CrmDomainError(400, 'INVALID_OAUTH_CALLBACK', 'Missing code or state query parameters');
    }
    const completed = await oauthBroker.completeCallback({
      provider,
      code,
      state,
      timezone: c.req.query('timezone') ?? undefined,
    });
    if (c.req.query('format') === 'json' || c.req.header('accept')?.includes('application/json')) {
      return c.json({ ok: true, ...completed });
    }
    const target = new URL(completed.returnTo, appBaseUrl);
    target.searchParams.set('connected', provider);
    target.searchParams.set('account', completed.accountEmail);
    return c.redirect(target.toString(), 302);
  });

  app.post('/v1/oauth/bindings/revoke', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only' || actor.actorKind === 'agent' || actor.agentPrincipal) {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only human operators can revoke OAuth bindings');
    }
    const body = (await c.req.json().catch(() => ({}))) as { binding_ref?: string };
    const bindingRef = (body.binding_ref ?? '').trim();
    if (!bindingRef) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'binding_ref is required');
    }
    const result = await oauthBroker.revokeBinding(actor, bindingRef);
    return c.json({ ok: true, ...result });
  });

  app.get('/v1/sequence-templates', async (c) => {
    const actor = c.get('actor');
    const templates = await v20.listSequenceTemplates(actor);
    return c.json({ ok: true, templates, automated_outbound_interlocked: isAutomatedOutboundInterlocked() });
  });

  app.post('/v1/sequence-templates', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json()) as Parameters<CrmV20Repository['upsertSequenceTemplate']>[1];
    const template = await v20.upsertSequenceTemplate(actor, body);
    return c.json({ ok: true, template }, 201);
  });

  app.delete('/v1/sequence-templates/:slug', async (c) => {
    const actor = c.get('actor');
    const out = await v20.deleteSequenceTemplate(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/inbox/bootstrap', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    const canReadPeople = getObjectRule(policy, 'person').object_access.read;
    const canReadDeals = getObjectRule(policy, 'deal').object_access.read;
    const [threadsPage, support, peopleRes, dealsRes] = await Promise.all([
      workspace.listInboxThreadsPage(actor, { limit: 50 }).catch(() => ({ threads: [], next_cursor: null as string | null })),
      workspace.getInboxSupportBootstrap(actor).catch(() => null),
      canReadPeople ? cfg.repo.queryRecords(actor, 'person', { limit: 40 }).catch(() => ({ rows: [] })) : Promise.resolve({ rows: [] }),
      canReadDeals ? cfg.repo.queryRecords(actor, 'deal', { limit: 40 }).catch(() => ({ rows: [] })) : Promise.resolve({ rows: [] }),
    ]);
    const threads = filterAndMaskInboxThreads(threadsPage.threads, policy, actor.actorId, actor.teamIds ?? []);
    const mailboxes = (support?.mailboxes ?? []).map((m) => serializeMailboxForActor(appCtx, actor, m));
    const integrations = support
      ? {
          ok: true,
          oauth: oauthBroker.getStatus(),
          mail_transport: {
            provider: mailTransport.provider,
            from: cfg.mailFrom,
            reply_to_domain: configuredReplyToDomain,
            cloudflare_bcc_ready: Boolean(configuredReplyToDomain && cfg.replySigningSecret?.trim()),
          },
          portals_base_url: portalsBaseUrl,
          bindings: support.bindings,
          mailboxes,
          calendars: support.calendars,
        }
      : null;
    const filterRows = (slug: string, rows: Array<Record<string, unknown>>) =>
      rows
        .filter((row) => matchesRowScope(row, policy, slug, actor.actorId, actor.teamIds ?? []))
        .map((row) => applyReadFieldMask(row, policy, slug));
    return c.json({
      ok: true,
      threads,
      next_cursor: threadsPage.next_cursor,
      templates: support?.templates ?? [],
      cadences: support?.cadences ?? [],
      mailboxes,
      integrations,
      people: filterRows('person', peopleRes.rows),
      deals: filterRows('deal', dealsRes.rows),
      sequence_templates: support?.sequence_templates ?? [],
    });
  });
}
