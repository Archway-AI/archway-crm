import { randomBytes } from 'node:crypto';
import type { Context, Hono } from 'hono';
import {
  createMailboxReplyProbeRequestSchema,
  startMailboxBackfillRequestSchema,
} from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import {
  CrmDomainError,
  CrmMailboxBackfillRepository,
  type ActorContext,
  type CrmPhase2Repository,
  type MailboxReplyProbeRow,
} from '@archwayai/crm-db';
import {
  buildSignedRecordReplyTo,
  verifySignedRecordReplyTo,
  type RepMailboxProvider,
} from '@archwayai/crm-mail';
import { buildWarrantBinding, type ActionLedgerPort } from '@archwayai/crm-mcp';

type ApiVariables = {
  actor: ActorContext;
  scimScopes?: string[];
};

const BACKFILL_WINDOWS = [30, 90, 180, 365, 730] as const;
const BACKFILL_WINDOW_SET = new Set<number>(BACKFILL_WINDOWS);

function parseStartBackfillBody(raw: unknown) {
  const parsed = startMailboxBackfillRequestSchema.parse(raw);
  if (!BACKFILL_WINDOW_SET.has(parsed.window_days)) {
    throw new CrmDomainError(
      422,
      'INVALID_BACKFILL_WINDOW',
      `window_days must be one of ${BACKFILL_WINDOWS.join(', ')}`,
    );
  }
  return parsed;
}

function parseVerifyReplyRoutingBody(raw: unknown): {
  target_address?: string;
  ttl_minutes: number;
  warrant_token?: string;
} {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : {};
  let warrantToken: string | undefined;
  if ('warrant_token' in obj) {
    if (typeof obj.warrant_token !== 'string' || obj.warrant_token.trim().length < 8 || obj.warrant_token.length > 4096) {
      throw new CrmDomainError(
        422,
        'INVALID_REQUEST',
        'warrant_token must be a string between 8 and 4096 characters',
      );
    }
    warrantToken = obj.warrant_token.trim();
    delete obj.warrant_token;
  }
  const parsed = createMailboxReplyProbeRequestSchema.parse(obj);
  return {
    ...parsed,
    ...(warrantToken ? { warrant_token: warrantToken } : {}),
  };
}

export type ReplyRoutingMode = 'signed_reply_domain' | 'mailbox_sync_monitored';

export interface ProbeSendExecutorResult {
  provider: RepMailboxProvider;
  externalMessageId: string;
  rfcMessageId: string | null;
  deliveryStatus: string;
  simulated: boolean;
}

export interface MailBackfillRoutesDeps {
  phase2: CrmPhase2Repository;
  backfill: CrmMailboxBackfillRepository;
  configuredReplyToDomain: string | null;
  replySigningSecret: string;
  shadowEnabled: boolean;
  ledger?: ActionLedgerPort;
  executeProbeSend: (
    actor: ActorContext,
    mailboxId: string,
    opts: {
      toEmail: string;
      subject: string;
      text: string;
      headers?: Record<string, string>;
      idempotencyKey: string;
      explicitAccessToken?: string;
    },
  ) => Promise<ProbeSendExecutorResult>;
  emitEvent?: (orgId: string, eventType: string, payload: Record<string, unknown>) => Promise<void>;
}

function isAgentActor(actor: ActorContext): boolean {
  return actor.actorKind === 'agent' || Boolean(actor.agentPrincipal);
}

export function assertMailboxPermission(
  actor: ActorContext,
  mailbox: Record<string, unknown>,
  action: string,
  opts: { write: boolean },
): void {
  if (opts.write && actor.role === 'read_only') {
    throw new CrmDomainError(403, 'FORBIDDEN', `Read-only role cannot ${action}`);
  }
  const ownerId = mailbox.owner_id ? String(mailbox.owner_id) : '';
  const isHumanAdmin = actor.role === 'admin' && !isAgentActor(actor);
  const isAgentAdmin = actor.role === 'admin' && isAgentActor(actor);
  const isOwner = ownerId.length > 0 && ownerId === actor.actorId;
  if (!isHumanAdmin && !isAgentAdmin && !isOwner) {
    throw new CrmDomainError(
      403,
      'FORBIDDEN',
      `Only workspace admins or the mailbox owner can ${action}`,
    );
  }
}

export function evaluateReplyRoutingConfig(
  actor: ActorContext,
  mailbox: Record<string, unknown>,
  deps: Pick<MailBackfillRoutesDeps, 'configuredReplyToDomain' | 'replySigningSecret' | 'shadowEnabled'>,
): {
  mode: ReplyRoutingMode;
  configOk: boolean;
  signingOk: boolean;
  replyToAddress: string;
  remediationSteps: string[];
} {
  const provider = String(mailbox.provider ?? '');
  const status = String(mailbox.status ?? '');
  const emailAddress = String(mailbox.email_address ?? '');
  const hasCredential =
    deps.shadowEnabled ||
    provider === 'bcc' ||
    (typeof mailbox.connect_binding_ref === 'string' && mailbox.connect_binding_ref.trim().length > 0);
  const configOk = status === 'active' && provider !== 'bcc' && hasCredential;

  const secret = deps.replySigningSecret?.trim() ?? '';
  const domain = deps.configuredReplyToDomain?.trim() ?? '';
  const hasSignedDomain = Boolean(domain && secret);
  const mode: ReplyRoutingMode = hasSignedDomain ? 'signed_reply_domain' : 'mailbox_sync_monitored';

  let signingOk = false;
  let replyToAddress = emailAddress;
  if (mode === 'signed_reply_domain') {
    try {
      const signed = buildSignedRecordReplyTo(actor.orgId, 'mailbox', String(mailbox.id), domain, secret);
      const verified = verifySignedRecordReplyTo(signed, secret);
      signingOk = verified.ok && verified.orgId === actor.orgId && verified.recordId === String(mailbox.id);
      replyToAddress = signed;
    } catch {
      signingOk = false;
    }
  }

  const remediationSteps: string[] = [];
  if (status !== 'active') {
    remediationSteps.push(
      `Mailbox status is '${status}'. Reconnect this mailbox in Governance -> Mailboxes before testing reply routing.`,
    );
  } else if (provider === 'bcc') {
    remediationSteps.push(
      'BCC mailboxes are capture-only and cannot send outbound probes. Connect Gmail, Microsoft 365, or IMAP/SMTP for full round-trip verification.',
    );
  } else if (!hasCredential) {
    remediationSteps.push(
      'Mailbox credentials are missing or disconnected. Reconnect the mailbox OAuth or IMAP/SMTP binding in Governance -> Mailboxes.',
    );
  }

  if (mode === 'mailbox_sync_monitored') {
    remediationSteps.push(
      'Dedicated signed Reply-To domain is not configured; CRM is monitoring replies via mailbox sync. To enable instant webhook routing, configure MX records for your inbound subdomain (e.g. inbound.yourdomain.com) pointing to Cloudflare Email Routing -> POST /v1/mail/inbound/reply and set CRM_MAIL_REPLY_TO_DOMAIN + CRM_REPLY_SIGNING_SECRET.',
    );
  } else if (!signingOk) {
    remediationSteps.push(
      'Signed Reply-To address verification failed. Confirm CRM_MAIL_REPLY_TO_DOMAIN is a valid DNS hostname and CRM_REPLY_SIGNING_SECRET is a non-empty >=32-byte secret.',
    );
  }

  return { mode, configOk, signingOk, replyToAddress, remediationSteps };
}

export function buildRoutingStatusPayload(
  mailboxId: string,
  evalOut: ReturnType<typeof evaluateReplyRoutingConfig>,
  probe: MailboxReplyProbeRow | null,
  shadowEnabled: boolean,
) {
  const checks = (probe?.checks_json ?? {}) as Record<string, unknown>;
  const outboundOk =
    probe !== null &&
    (probe.status === 'sent_awaiting_reply' ||
      probe.status === 'outbound_only_verified' ||
      probe.status === 'verified_round_trip' ||
      checks.outbound_ok === true);
  const inboundVerified = probe?.status === 'verified_round_trip';
  const roundTripMs =
    typeof checks.round_trip_ms === 'number' && Number.isFinite(checks.round_trip_ms)
      ? Math.max(0, Math.trunc(checks.round_trip_ms))
      : null;

  const remediationSteps = [...evalOut.remediationSteps];
  if (probe) {
    if (probe.status === 'failed') {
      remediationSteps.push(
        `Outbound probe failed${probe.error_code ? ` (${probe.error_code})` : ''}: ${probe.error_detail ?? 'check mailbox credentials and provider permissions'}.`,
      );
    } else if (probe.status === 'outbound_only_verified' && shadowEnabled) {
      remediationSteps.push(
        'CRM shadow mode intercepted the outbound probe (no live email left the workspace). Disable shadow mode to test real end-to-end provider round-trip delivery.',
      );
    } else if (probe.status === 'sent_awaiting_reply') {
      remediationSteps.push(
        evalOut.mode === 'signed_reply_domain'
          ? 'Probe sent. Waiting for Cloudflare Email Routing webhook delivery to POST /v1/mail/inbound/reply (or next mailbox sync).'
          : 'Probe sent. Waiting for the loopback message to appear in the next mailbox sync tick.',
      );
    }
  } else {
    remediationSteps.push('Run "Test Reply Routing" to send a controlled loopback probe and verify end-to-end reply capture.');
  }

  return {
    ok: true as const,
    mailbox_id: mailboxId,
    probe_id: probe?.id ?? null,
    status: probe?.status ?? 'not_tested',
    mode: evalOut.mode,
    config_ok: evalOut.configOk,
    signing_ok: evalOut.signingOk,
    outbound_ok: outboundOk,
    inbound_verified: inboundVerified,
    shadow_mode: shadowEnabled,
    reply_to_address: probe?.reply_to_address ?? evalOut.replyToAddress,
    target_address: probe?.target_address ?? null,
    outbound_message_id: probe?.outbound_message_id ?? null,
    sent_at: probe?.sent_at ?? null,
    verified_at: probe?.verified_at ?? null,
    round_trip_ms: roundTripMs,
    remediation_steps: remediationSteps,
    probe,
  };
}

export function registerMailBackfillRoutes(
  app: Hono<{ Variables: ApiVariables }>,
  deps: MailBackfillRoutesDeps,
): void {
  const loadAuthorizedMailbox = async (
    c: Context<{ Variables: ApiVariables }>,
    action: string,
    opts: { write: boolean },
  ) => {
    const actor = c.get('actor');
    const mailboxId = c.req.param('id') ?? '';
    const mailbox = await deps.phase2.getMailbox(actor, mailboxId);
    assertMailboxPermission(actor, mailbox, action, opts);
    return { actor, mailboxId, mailbox };
  };

  // 1. POST /v1/mailboxes/:id/backfill
  app.post('/v1/mailboxes/:id/backfill', async (c) => {
    const { actor, mailboxId, mailbox } = await loadAuthorizedMailbox(
      c,
      'start historical mailbox backfill',
      {
        write: true,
      },
    );
    const provider = String(mailbox.provider ?? '');
    if (provider !== 'gmail' && provider !== 'm365') {
      throw new CrmDomainError(
        422,
        'UNSUPPORTED_BACKFILL_PROVIDER',
        'Historical range backfill is currently supported for Gmail and Microsoft 365 mailboxes.',
      );
    }
    const rawBody = await c.req.json().catch(() => ({}));
    const parsed = parseStartBackfillBody(rawBody);
    const out = await deps.backfill.startBackfillJob(actor, {
      mailboxId,
      windowDays: parsed.window_days,
      anchorAt: parsed.anchor_at,
      maxMessages: parsed.max_messages,
    });
    return c.json(
      {
        ok: true,
        created: out.created,
        job: out.job,
      },
      202,
    );
  });

  // 2. GET /v1/mailboxes/:id/backfill
  app.get('/v1/mailboxes/:id/backfill', async (c) => {
    const { actor, mailboxId } = await loadAuthorizedMailbox(c, 'inspect historical mailbox backfill', {
      write: false,
    });
    const [job, recentJobs] = await Promise.all([
      deps.backfill.getActiveOrLatestBackfillJob(actor, mailboxId),
      deps.backfill.listBackfillJobs(actor, mailboxId, 10),
    ]);
    return c.json({
      ok: true,
      mailbox_id: mailboxId,
      job,
      recent_jobs: recentJobs,
    });
  });

  // 3. POST /v1/mailboxes/:id/backfill/:jobId/pause
  app.post('/v1/mailboxes/:id/backfill/:jobId/pause', async (c) => {
    const { actor, mailboxId } = await loadAuthorizedMailbox(c, 'pause historical mailbox backfill', {
      write: true,
    });
    const jobId = c.req.param('jobId');
    const job = await deps.backfill.pauseBackfillJob(actor, mailboxId, jobId);
    return c.json({ ok: true, mailbox_id: mailboxId, job });
  });

  // 4. POST /v1/mailboxes/:id/backfill/:jobId/resume
  app.post('/v1/mailboxes/:id/backfill/:jobId/resume', async (c) => {
    const { actor, mailboxId } = await loadAuthorizedMailbox(c, 'resume historical mailbox backfill', {
      write: true,
    });
    const jobId = c.req.param('jobId');
    const job = await deps.backfill.resumeBackfillJob(actor, mailboxId, jobId);
    return c.json({ ok: true, mailbox_id: mailboxId, job });
  });

  // 5. POST /v1/mailboxes/:id/backfill/:jobId/cancel
  app.post('/v1/mailboxes/:id/backfill/:jobId/cancel', async (c) => {
    const { actor, mailboxId } = await loadAuthorizedMailbox(c, 'cancel historical mailbox backfill', {
      write: true,
    });
    const jobId = c.req.param('jobId');
    const job = await deps.backfill.cancelBackfillJob(actor, mailboxId, jobId);
    return c.json({ ok: true, mailbox_id: mailboxId, job });
  });

  // 6. POST /v1/mailboxes/:id/verify-reply-routing
  app.post('/v1/mailboxes/:id/verify-reply-routing', async (c) => {
    const { actor, mailboxId, mailbox } = await loadAuthorizedMailbox(
      c,
      'run reply-routing self-test',
      { write: true },
    );
    const rawBody = await c.req.json().catch(() => ({}));
    const parsed = parseVerifyReplyRoutingBody(rawBody);

    let verifiedWarrant: { actionId: string; warrantToken: string } | null = null;
    if (isAgentActor(actor)) {
      const binding = buildWarrantBinding({
        action: 'crm.mail.verify_reply_routing',
        target: `mailbox:${mailboxId}`,
        subject: `org:${actor.orgId}`,
        input: {
          mailbox_id: mailboxId,
          target_address: parsed.target_address ?? null,
        },
      });
      const suppliedToken =
        parsed.warrant_token?.trim() || c.req.header('x-archway-warrant')?.trim() || '';
      if (!deps.ledger) {
        throw new CrmDomainError(
          403,
          'WARRANT_REQUIRED',
          suppliedToken
            ? 'Action Ledger is required to verify agent warrants for reply-routing probes'
            : 'Agent-triggered reply-routing verification requires a pre-verified Action Ledger war_v1 warrant',
        );
      }

      if (suppliedToken) {
        const verified = await deps.ledger.verifyWarrant(suppliedToken, binding.action, {
          target: binding.target,
          subject: binding.subject,
          inputDigest: binding.inputDigest,
        });
        if (!verified.valid || !verified.actionId) {
          throw new CrmDomainError(
            403,
            'INVALID_WARRANT',
            verified.reason ?? 'Invalid Action Ledger warrant for reply-routing probe',
          );
        }
        verifiedWarrant = { actionId: verified.actionId, warrantToken: suppliedToken };
      } else {
        const digest = sha256Hex(
          JSON.stringify({
            orgId: actor.orgId,
            action: binding.action,
            target: binding.target,
            input: binding.input,
          }),
        ).slice(0, 24);
        const proposal = await deps.ledger.propose({
          action: binding.action,
          target: binding.target,
          subject: binding.subject,
          input: binding.input,
          risk: 'high',
          idempotencyKey: `crm_w12b_verify_reply_routing_${digest}`,
          metadata: {
            org_id: actor.orgId,
            actor_id: actor.actorId,
            actor_role: actor.role,
            actor_kind: 'agent',
            auto_approve: false,
            summary: `Verify reply routing for mailbox ${String(mailbox.email_address)}`,
          },
        });

        if (proposal.status === 'denied') {
          throw new CrmDomainError(
            403,
            'ACTION_DENIED',
            proposal.reason || 'Reply-routing verification probe denied by Action Ledger',
            { action: binding.action, mailbox_id: mailboxId, actionId: proposal.actionId },
          );
        }

        if (proposal.status === 'pending_approval') {
          await deps.emitEvent?.(actor.orgId, 'crm_approval_requested', {
            kind: binding.action,
            target: binding.target,
            action_id: proposal.actionId,
            approval_url: proposal.approvalUrl,
            occurred_at: new Date().toISOString(),
          }).catch(() => null);

          return c.json(
            {
              ok: false,
              governed: 'pending_approval' as const,
              actionId: proposal.actionId,
              approvalUrl: proposal.approvalUrl,
              error: {
                code: 'APPROVAL_REQUIRED',
                message:
                  'Agent-triggered reply-routing verification requires human approval via Action Ledger',
                details: {
                  action: binding.action,
                  mailbox_id: mailboxId,
                  governed: 'pending_approval',
                  actionId: proposal.actionId,
                  approvalUrl: proposal.approvalUrl,
                  requires_warrant: true,
                },
              },
            },
            403,
          );
        }

        if (!proposal.warrantToken || !proposal.actionId) {
          throw new CrmDomainError(
            403,
            'APPROVAL_REQUIRED',
            'Agent-triggered reply-routing verification requires a pre-verified Action Ledger war_v1 warrant',
            { action: binding.action, mailbox_id: mailboxId, requires_warrant: true },
          );
        }

        const verified = await deps.ledger.verifyWarrant(proposal.warrantToken, binding.action, {
          target: binding.target,
          subject: binding.subject,
          inputDigest: binding.inputDigest,
        });
        if (!verified.valid || !verified.actionId) {
          throw new CrmDomainError(
            403,
            'INVALID_WARRANT',
            verified.reason ?? 'Invalid Action Ledger warrant for reply-routing probe',
            { action: binding.action, mailbox_id: mailboxId, reason: verified.reason ?? 'invalid_warrant' },
          );
        }
        verifiedWarrant = { actionId: verified.actionId, warrantToken: proposal.warrantToken };
      }
    }

    const evalOut = evaluateReplyRoutingConfig(actor, mailbox, deps);
    const rawProbeToken = randomBytes(18).toString('base64url');
    const targetAddress = parsed.target_address ?? String(mailbox.email_address);
    const expiresAt = new Date(Date.now() + parsed.ttl_minutes * 60_000).toISOString();

    const probe = await deps.backfill.createReplyProbe(actor, {
      mailboxId,
      rawProbeToken,
      replyToAddress: evalOut.replyToAddress,
      targetAddress,
      checksJson: {
        mode: evalOut.mode,
        config_ok: evalOut.configOk,
        signing_ok: evalOut.signingOk,
        outbound_ok: false,
        inbound_verified: false,
        shadow_mode: deps.shadowEnabled,
      },
      expiresAt,
    });

    const idempotencyKey = verifiedWarrant
      ? `reply_probe_${verifiedWarrant.actionId}`
      : `reply_probe_${probe.id}`;

    let updatedProbe: MailboxReplyProbeRow = probe;
    let sendOutcome: 'succeeded' | 'failed' = 'failed';

    if (!evalOut.configOk) {
      const failed = await deps.backfill.markReplyProbeSent(actor, probe.id, {
        status: 'failed',
        checksJson: {
          mode: evalOut.mode,
          config_ok: false,
          signing_ok: evalOut.signingOk,
          outbound_ok: false,
          inbound_verified: false,
          shadow_mode: deps.shadowEnabled,
        },
        errorCode: 'MAILBOX_CONFIG_NOT_READY',
        errorDetail: evalOut.remediationSteps[0] ?? 'Mailbox is not ready to send outbound probes',
      });
      if (failed) updatedProbe = failed;
    } else {
      try {
        const sent = await deps.executeProbeSend(actor, mailboxId, {
          toEmail: targetAddress,
          subject: `Archway CRM Reply-Routing Check [ACRM-PROBE:${rawProbeToken}]`,
          text: [
            'This is an automated Archway CRM reply-routing self-test probe.',
            `Mailbox: ${String(mailbox.email_address)}`,
            `Mode: ${evalOut.mode}`,
            `Reply-To: ${evalOut.replyToAddress}`,
            'No action is required; Archway CRM uses this loopback message to verify outbound and inbound routing.',
          ].join('\n'),
          headers: {
            'Reply-To': evalOut.replyToAddress,
            'X-Archway-Reply-Probe': rawProbeToken,
          },
          idempotencyKey,
          explicitAccessToken: c.req.header('x-connect-access-token') ?? undefined,
        });

        const nextStatus = sent.simulated ? 'outbound_only_verified' : 'sent_awaiting_reply';
        sendOutcome = 'succeeded';
        const marked = await deps.backfill.markReplyProbeSent(actor, probe.id, {
          status: nextStatus,
          outboundMessageId: sent.externalMessageId,
          outboundRfcMessageId: sent.rfcMessageId,
          checksJson: {
            mode: evalOut.mode,
            config_ok: evalOut.configOk,
            signing_ok: evalOut.signingOk,
            outbound_ok: true,
            inbound_verified: false,
            shadow_mode: deps.shadowEnabled || sent.simulated,
            delivery_status: sent.deliveryStatus,
          },
          sentAt: new Date().toISOString(),
        });
        if (marked) updatedProbe = marked;
      } catch (err) {
        const errCode =
          err instanceof CrmDomainError ? err.code : 'PROBE_SEND_FAILED';
        const errDetail = err instanceof Error ? err.message : String(err);
        const failed = await deps.backfill.markReplyProbeSent(actor, probe.id, {
          status: 'failed',
          checksJson: {
            mode: evalOut.mode,
            config_ok: evalOut.configOk,
            signing_ok: evalOut.signingOk,
            outbound_ok: false,
            inbound_verified: false,
            shadow_mode: deps.shadowEnabled,
          },
          errorCode: errCode,
          errorDetail: errDetail,
        });
        if (failed) updatedProbe = failed;
      }
    }

    if (verifiedWarrant && deps.ledger) {
      await deps.ledger
        .complete(
          verifiedWarrant.actionId,
          verifiedWarrant.warrantToken,
          sendOutcome,
          updatedProbe.id,
        )
        .catch(() => null);
    }

    // Re-read latest state in case a synchronous loopback adapter already verified it
    const latest = (await deps.backfill.getLatestReplyProbe(actor, mailboxId)) ?? updatedProbe;
    const effectiveProbe = latest.id === updatedProbe.id ? latest : updatedProbe;

    await deps.emitEvent?.(actor.orgId, 'crm_mailbox_reply_probe_dispatched', {
      mailbox_id: mailboxId,
      probe_id: effectiveProbe.id,
      mode: evalOut.mode,
      status: effectiveProbe.status,
    }).catch(() => null);

    return c.json(
      buildRoutingStatusPayload(mailboxId, evalOut, effectiveProbe, deps.shadowEnabled),
    );
  });

  // 7. GET /v1/mailboxes/:id/reply-routing-status
  app.get('/v1/mailboxes/:id/reply-routing-status', async (c) => {
    const { actor, mailboxId, mailbox } = await loadAuthorizedMailbox(
      c,
      'inspect reply-routing status',
      { write: false },
    );
    const evalOut = evaluateReplyRoutingConfig(actor, mailbox, deps);
    const latestProbe = await deps.backfill.getLatestReplyProbe(actor, mailboxId);
    return c.json(
      buildRoutingStatusPayload(mailboxId, evalOut, latestProbe, deps.shadowEnabled),
    );
  });
}

export { BACKFILL_WINDOWS };
