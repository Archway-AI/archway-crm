import {
  annualDiscount,
  assertObjectAccess,
  createPortalTokenRequestSchema,
  createSavedViewSchema,
  type EffectiveRolePolicy,
  filterAndMaskPipelineBoard,
  filterAndMaskPipelineStageDeals,
  filterAndMaskTodayBriefing,
  formatCanonicalMoney,
  getObjectRule,
  matchesRowScope,
  portalBrandingSchema,
  publicBookingSubmitSchema,
  publicLeadFormSubmitSchema,
  publicPricingEstimatorSubmitSchema,
  QuotePricingError,
  RbacDeniedError,
  upsertCalendarConnectionSchema,
} from '@archwayai/crm-contracts';
import { mintSignedPortalToken, sha256Hex, verifySignedPortalToken } from '@archwayai/crm-contracts/server';
import {
  type ActorContext,
  beginOutboundMailIntent,
  buildRestIdempotencyActorScope,
  checkEmailSuppression,
  completeOutboundMailIntent,
  completeRestIdempotencyKeyOnClient,
  computeRestIdempotencyDigest,
  CrmDomainError,
  isLivePostgresPool,
  markOutboundMailIntentAccepted,
  markOutboundMailIntentFailed,
  markOutboundMailIntentUncertain,
  type PipelineBoardSort,
} from '@archwayai/crm-db';
import {
  classifyMailSendError,
  transportSupportsProviderIdempotency,
} from '@archwayai/crm-mail';
import {
  dispatchSlackMessage,
  enrichRecordWaterfall,
  resolveEnrichmentProvidersFromPolicy,
} from '@archwayai/crm-workers';
import type { Context } from 'hono';
import { buildErrorRemediation } from '../agent-discovery.js';
import type { ApiApp, CrmAppContext } from '../app-context.js';
import { applicationMessage } from '../buyer-messages.js';
import { type GtmOriginBucket, mergeImmutableOriginBucket } from '../gtm-router.js';
import { buildPublicBookingStaleClaimReconciler } from '../idempotency-reconcile.js';
import { notifyAssignment, notifyLead } from '../lead-events.js';
import { computeEstimatorTotals, resolveEstimatorPackages } from '../pricing-estimator.js';
import {
  buildIdempotentReplayResponse,
  generateMeetingPrepForActor,
  IDEMPOTENCY_TTL_MS,
  parsePipelineSort,
  sanitizePublicHttpsUrl,
  updateRecordLocked,
} from '../services/workspace-helpers.js';
import { approvalCard } from '../slack-decision.js';
import { computeWebLeadQualification, findStarterPack, WORKSPACE_STARTER_PACKS } from '../starter-packs.js';
import { computeWebIntentSignal, parseTrackerEvents, renderArchwayTrackerScript } from '../web-tracker.js';

export function registerPortalsAndWorkspaceRoutes(app: ApiApp, appCtx: CrmAppContext): void {
  const {
    appBaseUrl,
    buildDealRbacScope,
    buyerEffects,
    cfg,
    dealRoom,
    events,
    idempotencyStaleInProgressMs,
    kbBridge,
    mailTransport,
    mcpRuntime,
    oauthBroker,
    phase2,
    pipelinesRepo,
    portalSecret,
    portalsBaseUrl,
    publicBaseUrl,
    resolveActorPolicy,
    restIdempotency,
    revenue,
    v17,
    v20,
    v23,
    v24,
    wave6,
    workerDeps,
    workspace,
  } = appCtx;

  const parseBoundedIntParam = (raw: string | undefined, name: string, min: number, max: number): number | undefined => {
    if (raw === undefined || raw.trim() === '') return undefined;
    if (!/^-?\d+$/.test(raw.trim())) {
      throw new CrmDomainError(400, 'INVALID_QUERY_PARAM', `${name} must be an integer between ${min} and ${max}`);
    }
    const parsed = Number.parseInt(raw.trim(), 10);
    if (!Number.isSafeInteger(parsed) || parsed < min) {
      throw new CrmDomainError(400, 'INVALID_QUERY_PARAM', `${name} must be >= ${min}`);
    }
    return Math.min(max, parsed);
  };

  const parseRottingOnlyParam = (raw: string | undefined): boolean => {
    if (!raw) return false;
    const normalized = raw.trim().toLowerCase();
    return normalized === 'true' || normalized === '1';
  };

  const parsePipelineFilterParams = (
    c: Context,
    policy: EffectiveRolePolicy,
  ): { ownerId?: string; q?: string; rottingOnly: boolean; sort: PipelineBoardSort } => {
    const rawSort = c.req.query('sort');
    const rawOwnerId = c.req.query('owner_id')?.trim() || undefined;
    const rawQ = c.req.query('q')?.trim().slice(0, 200) || undefined;
    const rottingOnly = parseRottingOnlyParam(c.req.query('rotting_only'));
    const sort = parsePipelineSort(rawSort, policy);
    if (rawOwnerId && getObjectRule(policy, 'deal').hidden_fields.includes('owner_id')) {
      throw new RbacDeniedError(
        'RBAC_FIELD_FORBIDDEN',
        "Role policy hides field 'owner_id' on 'deal'",
        ['owner_id'],
      );
    }
    return { ownerId: rawOwnerId, q: rawQ, rottingOnly, sort };
  };

  const applyPublicFormCors = (c: { req: { header: (name: string) => string | undefined }; header: (name: string, value: string) => void }, allowedOrigins?: string[]) => {
    const reqOrigin = c.req.header('origin');
    const normalizedAllowed = (allowedOrigins ?? [])
      .map((o) => o.trim().replace(/\/+$/, '').toLowerCase())
      .filter(Boolean);
    if (normalizedAllowed.length > 0 && reqOrigin) {
      const cleanReqOrigin = reqOrigin.trim().replace(/\/+$/, '').toLowerCase();
      if (normalizedAllowed.includes(cleanReqOrigin)) {
        c.header('Access-Control-Allow-Origin', reqOrigin);
        c.header('Vary', 'Origin');
      }
    } else {
      c.header('Access-Control-Allow-Origin', '*');
    }
    c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Content-Type, X-Turnstile-Token, Idempotency-Key');
    c.header('Access-Control-Max-Age', '86400');
  };

  app.get('/v1/events/stream', (c) => {
    const actor = c.get('actor');
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enqueue = (chunk: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            cleanup();
          }
        };

        // Initial handshake frame strictly reflecting verified actor.orgId
        enqueue(
          `event: ready\ndata: ${JSON.stringify({
            org_id: actor.orgId,
            connected_at: new Date().toISOString(),
          })}\n\n`,
        );

        if (events.subscribe) {
          unsubscribe = events.subscribe(actor.orgId, (event) => {
            enqueue(`id: ${event.event_id}\nevent: crm\ndata: ${JSON.stringify(event)}\n\n`);
          });
        }

        heartbeat = setInterval(() => {
          enqueue(`: heartbeat ${Date.now()}\n\n`);
        }, 20_000);
        heartbeat.unref?.();

        c.req.raw.signal.addEventListener(
          'abort',
          () => {
            cleanup();
            try {
              controller.close();
            } catch {
              // already closed
            }
          },
          { once: true },
        );
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    });
  });

  app.get('/v1/views', async (c) => {
    const actor = c.get('actor');
    const objectSlug = c.req.query('object_slug') || undefined;
    const views = await cfg.repo.listViews(actor, objectSlug);
    return c.json({ ok: true, views });
  });

  app.post('/v1/views', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot save views');
    const parsed = createSavedViewSchema.parse(await c.req.json());
    const view = await cfg.repo.upsertView(actor, {
      slug: parsed.slug,
      name: parsed.name,
      object_slug: parsed.object_slug,
      view_type: parsed.view_type,
      filter_ast_json: parsed.filter_ast ?? null,
      sort_json: parsed.sort ?? null,
      ...(parsed.columns_config !== undefined ? { columns_config_json: parsed.columns_config } : {}),
      visibility: parsed.visibility,
    });
    return c.json({ ok: true, view }, 201);
  });

  app.delete('/v1/views/:slug', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot delete views');
    const out = await cfg.repo.deleteView(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/metadata', async (c) => {
    const actor = c.get('actor');
    const metadata = await cfg.repo.getMetadata(actor.orgId);
    return c.json({ ok: true, ...metadata });
  });

  app.get('/v1/shell', async (c) => {
    const actor = c.get('actor');
    const summary = await cfg.repo.getShellSummary(actor.orgId, actor.actorId);
    return c.json({ ok: true, ...summary });
  });

  app.get('/v1/today', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    const briefing = await cfg.repo.getTodayBriefing(actor, {
      rbacScope: buildDealRbacScope(actor, policy),
      concealAmount: getObjectRule(policy, 'deal').hidden_fields.includes('amount_cents'),
    });
    const filtered = filterAndMaskTodayBriefing(
      briefing as unknown as Record<string, unknown>,
      policy,
      actor.actorId,
      actor.teamIds ?? [],
    ) as Record<string, unknown>;
    const canReadCaptures =
      getObjectRule(policy, 'person').object_access.read || getObjectRule(policy, 'company').object_access.read;
    if (!canReadCaptures) {
      filtered.pendingCaptures = [];
      filtered.pendingCaptureCount = 0;
    }
    const dealRule = getObjectRule(policy, 'deal');
    const rawPreps = Array.isArray(filtered.meetingPreps)
      ? (filtered.meetingPreps as Array<Record<string, unknown>>)
      : [];
    const visibleDealIds = new Set(
      [
        ...(Array.isArray(filtered.openDeals) ? (filtered.openDeals as Array<Record<string, unknown>>) : []),
        ...(Array.isArray(filtered.rottingDeals) ? (filtered.rottingDeals as Array<Record<string, unknown>>) : []),
      ].map((d) => String(d.id)),
    );
    const hideDealOwner = !dealRule.object_access.read || dealRule.hidden_fields.includes('owner_id');
    filtered.meetingPreps = rawPreps
      .filter((p) => {
        const objSlug = String(p.object_slug ?? 'deal');
        if (!getObjectRule(policy, objSlug).object_access.read) return false;
        if (objSlug === 'deal' && dealRule.row_scope !== 'all') {
          if (p.deal_owner_id !== undefined) {
            return matchesRowScope({ owner_id: p.deal_owner_id }, policy, 'deal', actor.actorId, actor.teamIds ?? []);
          }
          return visibleDealIds.has(String(p.record_id ?? ''));
        }
        return true;
      })
      .map((p) => {
        const item: Record<string, unknown> = { ...p, sources: p.kb_sources_json };
        if (hideDealOwner) delete item.deal_owner_id;
        return item;
      });
    return c.json({ ok: true, ...filtered });
  });

  app.get('/v1/pipelines/board', async (c) => {
    const actor = c.get('actor');
    const pipelineQuery = c.req.query('pipeline');
    const rawStageLimit = c.req.query('stage_limit');
    const policy = await resolveActorPolicy(actor);
    const { ownerId, q, rottingOnly, sort } = parsePipelineFilterParams(c, policy);
    const stageLimit = parseBoundedIntParam(rawStageLimit, 'stage_limit', 0, 200);
    assertObjectAccess(policy, 'deal', 'read');
    const board = await cfg.repo.getPipelineBoard(actor, pipelineQuery, {
      stageLimit,
      sort,
      ownerId,
      q,
      rottingOnly,
      rbacScope: buildDealRbacScope(actor, policy),
    });
    const filtered = filterAndMaskPipelineBoard(
      board as unknown as Record<string, unknown>,
      policy,
      actor.actorId,
      actor.teamIds ?? [],
    );
    return c.json({ ok: true, ...filtered });
  });

  app.get('/v1/pipelines/:slug/board', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const rawStageLimit = c.req.query('stage_limit');
    const policy = await resolveActorPolicy(actor);
    const { ownerId, q, rottingOnly, sort } = parsePipelineFilterParams(c, policy);
    const stageLimit = parseBoundedIntParam(rawStageLimit, 'stage_limit', 0, 200);
    assertObjectAccess(policy, 'deal', 'read');
    const board = await cfg.repo.getPipelineBoard(actor, slug, {
      stageLimit,
      sort,
      ownerId,
      q,
      rottingOnly,
      rbacScope: buildDealRbacScope(actor, policy),
    });
    const filtered = filterAndMaskPipelineBoard(
      board as unknown as Record<string, unknown>,
      policy,
      actor.actorId,
      actor.teamIds ?? [],
    );
    return c.json({ ok: true, ...filtered });
  });

  app.get('/v1/pipelines/:slug/stages/:stageSlug/deals', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const stageSlug = c.req.param('stageSlug');
    const rawLimit = c.req.query('limit');
    const rawCursor = c.req.query('cursor');
    const policy = await resolveActorPolicy(actor);
    const { ownerId, q, rottingOnly, sort } = parsePipelineFilterParams(c, policy);
    const limit = parseBoundedIntParam(rawLimit, 'limit', 1, 200);
    assertObjectAccess(policy, 'deal', 'read');
    const page = await cfg.repo.listPipelineStageDeals(actor, slug, stageSlug, {
      limit,
      cursor: rawCursor?.trim() || undefined,
      sort,
      ownerId,
      q,
      rottingOnly,
      rbacScope: buildDealRbacScope(actor, policy),
    });
    const deals = filterAndMaskPipelineStageDeals(
      page.deals,
      policy,
      actor.actorId,
      actor.teamIds ?? [],
    );
    return c.json({
      ok: true,
      pipeline_slug: page.pipeline_slug,
      stage_slug: page.stage_slug,
      deals,
      next_cursor: page.next_cursor,
      has_more: page.has_more,
    });
  });

  app.get('/v1/workspace/portal-branding', async (c) => {
    const actor = c.get('actor');
    const branding = await phase2.getPortalBranding(actor.orgId);
    return c.json({ ok: true, branding });
  });

  app.put('/v1/workspace/portal-branding', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only workspace admins can update portal branding');
    }
    const parsed = portalBrandingSchema.parse(await c.req.json());
    const branding = await phase2.upsertPortalBranding(actor, parsed);
    return c.json({ ok: true, branding });
  });

  app.get('/v1/workspace/sync-readiness', async (c) => {
    const actor = c.get('actor');
    const [mailboxes, calendars, enrichPolicy, slackConn, funnel] = await Promise.all([
      phase2.listMailboxes(actor).catch(() => []),
      workspace.listCalendarConnections(actor).catch(() => []),
      v24.getEnrichmentPolicy(actor).catch(() => null),
      v24.getSlackConnection(actor).catch(() => null),
      phase2.getWebsiteFunnelAnalytics(actor).catch(() => null),
    ]);
    const oauthStatus = oauthBroker.getStatus();
    const activeFormsOrTrackers = Number(funnel?.active_forms ?? 0) + Number(funnel?.active_trackers ?? 0);
    const checks = {
      mailbox_connected: mailboxes.length > 0,
      calendar_connected: calendars.length > 0,
      auto_enrich_enabled: Boolean(enrichPolicy?.auto_enrich_on_create),
      slack_connected: Boolean(slackConn?.enabled),
      web_capture_live: activeFormsOrTrackers > 0,
    };
    const completed = Object.values(checks).filter(Boolean).length;
    const total = Object.keys(checks).length;
    const nextAction = !checks.mailbox_connected
      ? 'connect_mailbox'
      : !checks.calendar_connected
        ? 'connect_calendar'
        : !checks.auto_enrich_enabled
          ? 'enable_enrichment'
          : !checks.slack_connected
            ? 'connect_slack'
            : !checks.web_capture_live
              ? 'install_web_capture'
              : 'ready';
    return c.json({
      ok: true,
      readiness: {
        score_pct: Math.round((completed / total) * 100),
        completed_count: completed,
        total_count: total,
        next_action: nextAction,
        checks,
        counts: {
          mailboxes: mailboxes.length,
          calendars: calendars.length,
          active_forms_or_trackers: activeFormsOrTrackers,
        },
        mailboxes: mailboxes.slice(0, 5).map((m) => ({
          id: String(m.id),
          email_address: String(m.email_address ?? ''),
          provider: String(m.provider ?? 'imap'),
          status: String(m.status ?? 'active'),
        })),
        oauth_providers: oauthStatus,
      },
    });
  });

  app.get('/v1/workspace/starter-packs', async (c) => {
    const actor = c.get('actor');
    const existingPipelines = await pipelinesRepo.listPipelines(actor).catch(() => []);
    const installedSlugs = new Set(existingPipelines.map((p) => p.slug));
    const packs = WORKSPACE_STARTER_PACKS.map((pack) => ({
      id: pack.id,
      name: pack.name,
      audience: pack.audience,
      tagline: pack.tagline,
      installed: installedSlugs.has(pack.pipeline.slug),
      pipeline_slug: pack.pipeline.slug,
      pipeline_name: pack.pipeline.name,
      stage_names: pack.pipeline.stages.map((s) => s.name),
      knowledge_paths: pack.knowledge_files.map((k) => k.path),
      playbook_slug: pack.playbook.slug,
      form_slug: pack.lead_form.slug,
      booking_slug: pack.booking_link.slug,
    }));
    return c.json({ ok: true, packs });
  });

  app.post('/v1/workspace/starter-packs/:packId/apply', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only workspace admins can apply workspace starter packs');
    }
    const pack = findStarterPack(c.req.param('packId'));
    if (!pack) {
      throw new CrmDomainError(404, 'STARTER_PACK_NOT_FOUND', `Starter pack '${c.req.param('packId')}' not found`);
    }

    // 1. Idempotently create the vertical pipeline if it does not already exist
    const existingPipelines = await pipelinesRepo.listPipelines(actor);
    let pipelineCreated = false;
    if (!existingPipelines.some((p) => p.slug === pack.pipeline.slug)) {
      await pipelinesRepo.createPipeline(actor, pack.pipeline);
      pipelineCreated = true;
    }

    // 2. Upsert Knowledge & Skills markdown playbooks into the org VFS
    const knowledgePaths: string[] = [];
    for (const doc of pack.knowledge_files) {
      await v23.putFilesystemFile(actor, {
        path: doc.path,
        title: doc.title,
        tldr: doc.tldr,
        content_markdown: doc.content_markdown,
      });
      knowledgePaths.push(doc.path);
    }

    // 3. Upsert the declarative inbound SLA playbook rule (best-effort if non-admin role)
    let playbookApplied = false;
    try {
      await v17.upsertPlaybookRule(actor, pack.playbook);
      playbookApplied = true;
    } catch {
      // Non-admin operator may lack human-admin playbook privileges; keep rest of pack applying cleanly
    }

    // 4. Mint a linked Booking Scheduler token + Website Lead Form token wired with Form-to-Booking handoff
    const expiresAt = new Date(Date.now() + 365 * 24 * 3_600_000).toISOString();
    const bookingMinted = mintSignedPortalToken(actor.orgId, portalSecret);
    const bookingPortal = await phase2.createPortalToken(actor, {
      kind: 'booking_link',
      slug: pack.booking_link.slug,
      tokenSha256: bookingMinted.tokenSha256,
      expiresAt,
      config: {
        ...pack.booking_link.config,
        host_owner_id: actor.actorId,
        starter_pack_id: pack.id,
      },
    });
    const bookingPath = `/book/${bookingMinted.rawToken}`;
    const bookingUrl = `${portalsBaseUrl}${bookingPath}`;

    const formMinted = mintSignedPortalToken(actor.orgId, portalSecret);
    const formPortal = await phase2.createPortalToken(actor, {
      kind: 'lead_form',
      slug: pack.lead_form.slug,
      tokenSha256: formMinted.tokenSha256,
      expiresAt,
      config: {
        ...pack.lead_form.config,
        booking_url: bookingUrl,
        starter_pack_id: pack.id,
      },
    });
    const formPath = `/apply/${formMinted.rawToken}`;
    const formUrl = `${portalsBaseUrl}${formPath}`;

    return c.json(
      {
        ok: true,
        pack_id: pack.id,
        pack_name: pack.name,
        pipeline_slug: pack.pipeline.slug,
        pipeline_created: pipelineCreated,
        knowledge_files_written: knowledgePaths,
        playbook_slug: pack.playbook.slug,
        playbook_applied: playbookApplied,
        lead_form: {
          id: formPortal.id,
          slug: pack.lead_form.slug,
          token: formMinted.rawToken,
          portal_url: formUrl,
          embed_iframe_url: `${formUrl}?embed=1`,
          submit_url: `${publicBaseUrl}/v1/public/forms/${encodeURIComponent(formMinted.rawToken)}/submit`,
          tracker_script_url: `${publicBaseUrl}/v1/public/tracker/${encodeURIComponent(formMinted.rawToken)}/archway.js`,
          tracker_events_url: `${publicBaseUrl}/v1/public/tracker/${encodeURIComponent(formMinted.rawToken)}/events`,
        },
        booking_link: {
          id: bookingPortal.id,
          slug: pack.booking_link.slug,
          token: bookingMinted.rawToken,
          portal_url: bookingUrl,
          embed_iframe_url: `${bookingUrl}?embed=1`,
        },
      },
      201,
    );
  });

  app.get('/v1/portals/tokens', async (c) => {
    const actor = c.get('actor');
    const rawKind = c.req.query('kind');
    const kind =
      rawKind === 'quote_room' || rawKind === 'lead_form' || rawKind === 'booking_link' ? rawKind : undefined;
    const tokens = await phase2.listPortalTokens(actor, kind);
    return c.json({ ok: true, portals: tokens, portals_base_url: portalsBaseUrl, api_base_url: publicBaseUrl });
  });

  app.delete('/v1/portals/tokens/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot revoke portal links');
    const revoked = await phase2.revokePortalToken(actor, c.req.param('id'));
    return c.json({ ok: true, revoked: true, portal: revoked });
  });

  app.post('/v1/portals/tokens', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot mint portal links');
    const parsed = createPortalTokenRequestSchema.parse(await c.req.json());
    const minted = mintSignedPortalToken(actor.orgId, portalSecret);
    const expiresAt = new Date(Date.now() + parsed.expires_in_hours * 3_600_000).toISOString();
    const record = await phase2.createPortalToken(actor, {
      kind: parsed.kind,
      slug: parsed.slug,
      target_object_slug: parsed.target_object_slug,
      target_record_id: parsed.target_record_id,
      tokenSha256: minted.tokenSha256,
      expiresAt,
      config: parsed.config,
    });
    const pathPrefix =
      parsed.kind === 'quote_room'
        ? '/q/'
        : parsed.kind === 'lead_form'
          ? parsed.config?.mode === 'pricing_estimator'
            ? '/estimate/'
            : '/apply/'
          : '/book/';
    const portalPath = `${pathPrefix}${minted.rawToken}`;
    const portalUrl = `${portalsBaseUrl}${portalPath}`;
    return c.json(
      {
        ok: true,
        token: minted.rawToken,
        portal_path: portalPath,
        portal_url: portalUrl,
        ...(parsed.kind === 'lead_form'
          ? {
              embed_iframe_url: `${portalUrl}?embed=1`,
              estimator_url: `${portalsBaseUrl}/estimate/${minted.rawToken}`,
              estimator_embed_url: `${portalsBaseUrl}/estimate/${minted.rawToken}?embed=1`,
              submit_url:
                parsed.config?.mode === 'pricing_estimator'
                  ? `${publicBaseUrl}/v1/public/estimator/${encodeURIComponent(minted.rawToken)}/submit`
                  : `${publicBaseUrl}/v1/public/forms/${encodeURIComponent(minted.rawToken)}/submit`,
              tracker_script_url: `${publicBaseUrl}/v1/public/tracker/${encodeURIComponent(minted.rawToken)}/archway.js`,
              tracker_events_url: `${publicBaseUrl}/v1/public/tracker/${encodeURIComponent(minted.rawToken)}/events`,
            }
          : parsed.kind === 'booking_link'
            ? {
                embed_iframe_url: `${portalUrl}?embed=1`,
              }
            : parsed.kind === 'quote_room'
              ? {
                  embed_iframe_url: `${portalUrl}?embed=1`,
                }
              : {}),
        portal: record,
      },
      201,
    );
  });

  app.options('/v1/public/forms/:token', (c) => {
    applyPublicFormCors(c);
    return c.body(null, 204);
  });

  app.options('/v1/public/forms/:token/submit', (c) => {
    applyPublicFormCors(c);
    return c.body(null, 204);
  });

  app.get('/v1/public/forms/:token', async (c) => {
    applyPublicFormCors(c);
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const [portal, branding] = await Promise.all([
      phase2.getPublicLeadForm(verified.orgId, verified.tokenSha256),
      phase2.getPortalBranding(verified.orgId),
    ]);
    const cfgJson = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    if (cfgJson.mode === 'site_tracker' && cfgJson.form_disabled === true) {
      return c.json({ ok: false, error: { code: 'FORM_DISABLED', message: 'This token is configured for website tracking only' } }, 404);
    }
    const safeRedirect = sanitizePublicHttpsUrl(cfgJson.redirect_url);
    const safeBookingUrl = sanitizePublicHttpsUrl(cfgJson.booking_url);
    return c.json({
      ok: true,
      branding,
      form: {
        slug: typeof portal.slug === 'string' ? portal.slug : 'lead-capture',
        preset: typeof cfgJson.preset === 'string' ? cfgJson.preset : 'saas_demo',
        eyebrow: typeof cfgJson.eyebrow === 'string' && cfgJson.eyebrow.trim() ? cfgJson.eyebrow.trim() : 'Website Inquiry',
        title: typeof cfgJson.title === 'string' && cfgJson.title.trim() ? cfgJson.title.trim() : 'Talk to Our Team',
        description:
          typeof cfgJson.description === 'string' && cfgJson.description.trim()
            ? cfgJson.description.trim()
            : 'Share a few details about your team and goals. Your inquiry routes directly to the right owner with instant CRM tracking.',
        submit_label:
          typeof cfgJson.submit_label === 'string' && cfgJson.submit_label.trim() ? cfgJson.submit_label.trim() : 'Submit Inquiry',
        success_message:
          typeof cfgJson.success_message === 'string' && cfgJson.success_message.trim()
            ? cfgJson.success_message.trim()
            : 'Thanks for reaching out. Your inquiry has been routed to the right specialist.',
        budget_label:
          typeof cfgJson.budget_label === 'string' && cfgJson.budget_label.trim()
            ? cfgJson.budget_label.trim()
            : 'Estimated Annual Budget (USD)',
        show_budget: cfgJson.show_budget !== false,
        show_company_website: cfgJson.show_company_website !== false,
        show_job_title: cfgJson.show_job_title !== false,
        show_self_reported_attribution: cfgJson.show_self_reported_attribution !== false,
        self_reported_label:
          typeof cfgJson.self_reported_label === 'string' && cfgJson.self_reported_label.trim()
            ? cfgJson.self_reported_label.trim()
            : 'How did you hear about us?',
        notes_label:
          typeof cfgJson.notes_label === 'string' && cfgJson.notes_label.trim()
            ? cfgJson.notes_label.trim()
            : 'How can we help?',
        notes_placeholder:
          typeof cfgJson.notes_placeholder === 'string' && cfgJson.notes_placeholder.trim()
            ? cfgJson.notes_placeholder.trim()
            : 'Timeline, goals, team size, or project scope...',
        redirect_url: safeRedirect,
        booking_url: safeBookingUrl,
        turnstile_required: Boolean(cfg.turnstileSecretKey || cfg.verifyTurnstile),
        turnstile_site_key: cfg.turnstileSiteKey ?? process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ?? null,
      },
    });
  });

  app.post('/v1/public/forms/:token/submit', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) {
      applyPublicFormCors(c);
      return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    }
    const rawBody = (await c.req.json()) as Record<string, unknown>;

    // Optional Cloudflare Turnstile verification when configured
    if (cfg.turnstileSecretKey || cfg.verifyTurnstile) {
      applyPublicFormCors(c);
      const turnstileToken = String(rawBody.turnstile_token ?? c.req.header('x-turnstile-token') ?? '').trim();
      if (!turnstileToken) {
        return c.json({ ok: false, error: { code: 'TURNSTILE_REQUIRED', message: 'Human verification token required' } }, 403);
      }
      const ok = cfg.verifyTurnstile
        ? await cfg.verifyTurnstile(turnstileToken)
        : await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ secret: cfg.turnstileSecretKey!, response: turnstileToken }).toString(),
          })
            .then((r) => r.json() as Promise<{ success?: boolean }>)
            .then((j) => Boolean(j.success))
            .catch(() => false);
      if (!ok) {
        return c.json({ ok: false, error: { code: 'TURNSTILE_FAILED', message: 'Human verification failed' } }, 403);
      }
      delete rawBody.turnstile_token;
    }

    const portal = await phase2.resolvePortalToken(verified.orgId, verified.tokenSha256, 'lead_form');
    const portalCfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    if (portalCfg.mode === 'site_tracker' && portalCfg.form_disabled === true) {
      applyPublicFormCors(c);
      return c.json({ ok: false, error: { code: 'TRACKER_ONLY_TOKEN', message: 'This token is configured for website tracking only' } }, 403);
    }
    const allowedOrigins = Array.isArray(portalCfg.allowed_origins)
      ? portalCfg.allowed_origins.filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
      : [];
    applyPublicFormCors(c, allowedOrigins);
    const reqOrigin = c.req.header('origin');
    if (allowedOrigins.length > 0 && reqOrigin) {
      const normalized = allowedOrigins.map((o) => o.trim().replace(/\/+$/, '').toLowerCase());
      const cleanReq = reqOrigin.trim().replace(/\/+$/, '').toLowerCase();
      if (!normalized.includes(cleanReq)) {
        return c.json({ ok: false, error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Website origin is not allowlisted for this form' } }, 403);
      }
    }

    const parsed = publicLeadFormSubmitSchema.parse(rawBody);
    const safeRedirect = sanitizePublicHttpsUrl(portalCfg.redirect_url);
    const safeBookingBase = sanitizePublicHttpsUrl(portalCfg.booking_url);
    const successMessage =
      typeof portalCfg.success_message === 'string' && portalCfg.success_message.trim()
        ? portalCfg.success_message.trim()
        : undefined;

    // Silent honeypot trap for automated spam bots
    if (parsed.website_hp && parsed.website_hp.trim().length > 0) {
      return c.json({ ok: true, spam_filtered: true, ...(safeRedirect ? { redirect_url: safeRedirect } : {}) }, 201);
    }

    const formSlug = String(portal.slug ?? 'website_intake');
    const inferredCompany =
      parsed.company_name?.trim() ||
      (parsed.domain?.trim()
        ? parsed.domain.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0]!.split('.')[0]!.replace(/^./, (ch) => ch.toUpperCase())
        : `${parsed.first_name.trim()} Inquiry`);

    const routeCtx: ActorContext = {
      orgId: verified.orgId,
      actorId: String(portal.created_by ?? 'public-portal'),
      actorKind: 'flow',
      sourceKind: 'ui',
      role: 'admin',
    };
    const sourceLabel = parsed.utm_source
      ? `web_form:${formSlug}:${parsed.utm_source.trim().toLowerCase().slice(0, 48)}`
      : `portal_form:${formSlug}`;
    const dealTitlePrefix =
      typeof portalCfg.deal_title_prefix === 'string' && portalCfg.deal_title_prefix.trim()
        ? `${portalCfg.deal_title_prefix.trim()}: `
        : '';

    const routed = await cfg.repo.routeInboundLead(routeCtx, {
      email: parsed.email,
      first_name: parsed.first_name,
      last_name: parsed.last_name,
      title: parsed.title,
      company_name: inferredCompany,
      domain: parsed.domain,
      industry: parsed.industry,
      estimated_annual_cents: parsed.estimated_annual_cents,
      source: sourceLabel,
      create_deal: portalCfg.create_deal !== false,
      deal_title: dealTitlePrefix ? `${dealTitlePrefix}${inferredCompany}` : undefined,
      deal_amount_cents: parsed.estimated_annual_cents ?? 0,
      pipeline_slug: typeof portalCfg.pipeline_slug === 'string' && portalCfg.pipeline_slug.trim() ? portalCfg.pipeline_slug.trim() : undefined,
      round_robin_pool: Array.isArray(portalCfg.round_robin_pool) ? (portalCfg.round_robin_pool as string[]) : undefined,
    });

    // Lock immutable first-touch origin_bucket ('website_form') without overwriting prior origins
    {
      let personOriginBucket: GtmOriginBucket = 'website_form';
      await updateRecordLocked(appCtx, routeCtx, 'person', String(routed.person.id), (stored) => {
        const personCf = (stored.custom_fields as Record<string, unknown> | undefined) ?? {};
        const mergedPerson = mergeImmutableOriginBucket(personCf, 'website_form', {
          eventType: 'form_submitted',
          signalScore: 72,
          sourceUrl: parsed.page_url ?? undefined,
          extraFields: { web_form_slug: formSlug },
        });
        personOriginBucket = mergedPerson.origin_bucket;
        return { custom_fields: mergedPerson.custom_fields };
      }).catch(() => null);
      if (routed.deal?.id) {
        await updateRecordLocked(appCtx, routeCtx, 'deal', String(routed.deal.id), (stored) => {
          const dealCf = (stored.custom_fields as Record<string, unknown> | undefined) ?? {};
          const mergedDeal = mergeImmutableOriginBucket(dealCf, personOriginBucket, {
            eventType: 'form_submitted',
            signalScore: 72,
            extraFields: { web_form_slug: formSlug },
          });
          return { custom_fields: mergedDeal.custom_fields };
        }).catch(() => null);
      }
    }

    // Record multi-touch channel & UTM attribution on the routed deal
    if (routed.deal?.id) {
      const channel = (parsed.utm_medium || parsed.utm_source || 'website_form')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .slice(0, 48) || 'website_form';
      await revenue
        .recordAttributionTouch(routeCtx, {
          deal_id: String(routed.deal.id),
          person_id: String(routed.person.id),
          channel,
          campaign_slug: parsed.utm_campaign?.trim() || formSlug,
          utm_source: parsed.utm_source?.trim() || undefined,
          utm_medium: parsed.utm_medium?.trim() || undefined,
          utm_campaign: parsed.utm_campaign?.trim() || undefined,
          weight_bps: 10000,
        })
        .catch(() => null);
    }

    // Persist buyer notes, phone, page URL, referrer, and UTM metadata onto the CRM timeline
    const noteParts: string[] = [];
    if (parsed.notes?.trim()) noteParts.push(`Inquiry notes: ${parsed.notes.trim()}`);
    if (parsed.heard_about_us?.trim()) noteParts.push(`How they heard about us: ${parsed.heard_about_us.trim()}`);
    if (parsed.phone?.trim()) noteParts.push(`Phone: ${parsed.phone.trim()}`);
    const utmBits = [
      parsed.utm_source ? `utm_source=${parsed.utm_source.trim()}` : null,
      parsed.utm_medium ? `utm_medium=${parsed.utm_medium.trim()}` : null,
      parsed.utm_campaign ? `utm_campaign=${parsed.utm_campaign.trim()}` : null,
      parsed.utm_content ? `utm_content=${parsed.utm_content.trim()}` : null,
      parsed.utm_term ? `utm_term=${parsed.utm_term.trim()}` : null,
    ].filter(Boolean);
    if (utmBits.length > 0) noteParts.push(`Attribution: ${utmBits.join(', ')}`);
    if (parsed.page_url?.trim()) noteParts.push(`Page: ${parsed.page_url.trim()}`);
    if (parsed.referrer_url?.trim()) noteParts.push(`Referrer: ${parsed.referrer_url.trim()}`);
    if (noteParts.length > 0) {
      await cfg.repo
        .createActivity(routeCtx, {
          object_slug: routed.deal?.id ? 'deal' : 'person',
          record_id: String(routed.deal?.id ?? routed.person.id),
          kind: 'note',
          summary: `Website form (${formSlug}): ${noteParts.join(' · ').slice(0, 900)}`,
        })
        .catch(() => null);
    }

    // Build pre-filled Form-to-Booking handoff URL when a booking scheduler is linked
    let bookingHandoffUrl: string | null = null;
    if (safeBookingBase) {
      try {
        const bUrl = new URL(safeBookingBase);
        const fullName = [parsed.first_name, parsed.last_name].filter(Boolean).join(' ').trim();
        if (fullName) bUrl.searchParams.set('name', fullName);
        if (parsed.email) bUrl.searchParams.set('email', parsed.email);
        if (inferredCompany) bUrl.searchParams.set('company', inferredCompany);
        bookingHandoffUrl = bUrl.toString();
      } catch {
        bookingHandoffUrl = safeBookingBase;
      }
    }

    // Autonomous AI Lead Qualification + /today first-reply draft + optional domain enrichment
    let qualificationQueued = false;
    let qualificationGrade: 'A' | 'B' | 'C' | undefined;
    let qualificationTier: 'tier_1' | 'tier_2' | 'tier_3' | undefined;
    let qualificationScore: number | undefined;
    let selfReportedBucket: string | null = null;
    if (portalCfg.auto_qualify !== false) {
      const scoringPolicy = await phase2.getGtmScoringPolicy(verified.orgId).catch(() => null);
      const qual = computeWebLeadQualification({
        firstName: parsed.first_name,
        lastName: parsed.last_name,
        email: parsed.email,
        companyName: inferredCompany,
        domain: parsed.domain,
        title: parsed.title,
        industry: parsed.industry,
        estimatedAnnualCents: parsed.estimated_annual_cents,
        notes: parsed.notes,
        heardAboutUs: parsed.heard_about_us,
        utmSource: parsed.utm_source,
        utmCampaign: parsed.utm_campaign,
        formTitle: typeof portalCfg.title === 'string' ? portalCfg.title : undefined,
        assignedOwnerId: routed.assignedOwnerId,
        bookingUrl: bookingHandoffUrl,
        scoringPolicy,
      });
      qualificationGrade = qual.grade;
      qualificationTier = qual.gtmTier;
      qualificationScore = qual.score;
      selfReportedBucket = qual.selfReportedBucket;

      await workspace
        .createAccountMemory(routeCtx, {
          object_slug: routed.deal?.id ? 'deal' : 'company',
          record_id: String(routed.deal?.id ?? routed.company.id),
          category: 'enrichment',
          summary: qual.rationale,
          details: {
            grade: qual.grade,
            gtm_tier: qual.gtmTier,
            score: qual.score,
            signals: qual.signals,
            form_slug: formSlug,
            self_reported_source: parsed.heard_about_us?.trim() || null,
            self_reported_bucket: qual.selfReportedBucket,
            utm_source: parsed.utm_source ?? null,
            utm_campaign: parsed.utm_campaign ?? null,
          },
          confidence_bps: qual.confidenceBps,
        })
        .catch(() => null);

      const proposal = await wave6
        .createAgentProposal(routeCtx, {
          kind: 'reply_response',
          intent: 'inbound_lead_qualification',
          confidenceBps: qual.confidenceBps,
          risk: 'low',
          status: 'pending',
          objectSlug: routed.deal?.id ? 'deal' : 'person',
          recordId: String(routed.deal?.id ?? routed.person.id),
          dealId: routed.deal?.id ? String(routed.deal.id) : undefined,
          personId: String(routed.person.id),
          headline: `${qual.gtmTier === 'tier_1' ? 'Tier 1' : qual.gtmTier === 'tier_2' ? 'Tier 2' : 'Tier 3'} · Grade ${qual.grade} (${qual.score}/100) web lead: reply to ${parsed.first_name} at ${inferredCompany}`,
          rationale: qual.rationale,
          draftReplySubject: qual.draftSubject,
          draftReplyText: qual.draftReplyText,
          payload: {
            recipient_email: parsed.email,
            form_slug: formSlug,
            grade: qual.grade,
            gtm_tier: qual.gtmTier,
            score: qual.score,
            self_reported_source: parsed.heard_about_us?.trim() || null,
            self_reported_bucket: qual.selfReportedBucket,
            booking_handoff_url: bookingHandoffUrl,
          },
        })
        .catch(() => null);
      qualificationQueued = Boolean(proposal);

      if (qual.gtmTier === 'tier_1' && scoringPolicy?.speed_to_lead_webhooks !== false) {
        await notifyLead(events, verified.orgId, 'crm_speed_to_lead_alert', {
          source: 'web_form',
          gtm_tier: qual.gtmTier,
          grade: qual.grade,
          score: qual.score,
          company_id: routed.company.id,
          person_id: routed.person.id,
          deal_id: routed.deal?.id,
          self_reported_bucket: qual.selfReportedBucket,
          message: qual.slackAlertText,
          occurred_at: new Date().toISOString(),
        });
        if (proposal?.id) {
          void (async () => {
            try {
              const slackConn = await v24.getSlackConnection(routeCtx);
              if (!slackConn?.enabled) return;
              const blocks = approvalCard({
                id: String(proposal.id),
                headline: String(proposal.headline),
                rationale: qual.slackAlertText,
                object_slug: routed.deal?.id ? 'deal' : 'person',
                record_id: String(routed.deal?.id ?? routed.person.id),
                appBaseUrl: appBaseUrl,
              });
              await dispatchSlackMessage({ v24, appBaseUrl: appBaseUrl }, routeCtx, {
                event_kind: 'approval_card',
                text: qual.slackAlertText,
                blocks,
                related_object_slug: routed.deal?.id ? 'deal' : 'person',
                related_record_id: String(routed.deal?.id ?? routed.person.id),
                dedupe_key: `t1_form:${String(proposal.id)}`,
              });
            } catch {
              // Best-effort Slack HITL card; never slows or breaks public form submit
            }
          })();
        }
      }
    }

    if (portalCfg.auto_enrich !== false && routed.company?.id && process.env.CRM_LIVE_DOMAIN_ENRICH !== '0') {
      void (async () => {
        try {
          const enrichPolicy = await v24.getEnrichmentPolicy(routeCtx).catch(() => null);
          const commercialProviders = enrichPolicy ? resolveEnrichmentProvidersFromPolicy(enrichPolicy) : [];
          await enrichRecordWaterfall(
            { ...workerDeps, enrichmentProviders: commercialProviders },
            routeCtx,
            'company',
            String(routed.company.id),
            { apply_fields: true },
          );
        } catch {
          // Non-blocking background enrichment; never slows or breaks public form submit
        }
      })();
    }

    if (portalCfg.disable_auto_reply !== true) {
      const formEmailSuppressed =
        String(routed.person?.consent_state ?? '') === 'withdrawn' ||
        (await checkEmailSuppression(cfg.repo.pool, verified.orgId, parsed.email)).suppressed;
      if (!formEmailSuppressed) {
        const autoReplyContent = applicationMessage(
          portalCfg,
          inferredCompany,
          parsed.first_name,
          bookingHandoffUrl,
        );
        const headerIdemKey = c.req.header('idempotency-key')?.trim() || '';
        const submissionId = headerIdemKey
          ? headerIdemKey.length <= 160
            ? headerIdemKey
            : sha256Hex(headerIdemKey)
          : `${String(portal.id)}_${String(routed.person.id)}`;
        const intentKey = `form_submission:${submissionId}:auto_reply`;
        const operationKey = `form_reply_${submissionId}`;
        const requestDigest = sha256Hex(
          JSON.stringify({
            kind: 'form_auto_reply',
            portal_id: String(portal.id),
            person_id: String(routed.person.id),
            to: parsed.email.trim().toLowerCase(),
            subject: autoReplyContent.subject,
            text: autoReplyContent.text,
          }),
        );
        const supportsIdem = transportSupportsProviderIdempotency(mailTransport);
        const mailPayload = {
          to: [parsed.email],
          from: cfg.mailFrom,
          ...autoReplyContent,
          category: 'form_auto_reply' as const,
          idempotencyKey: operationKey,
          orgId: verified.orgId,
          tags: { org_id: verified.orgId, portal_id: String(portal.id) },
        };

        if (isLivePostgresPool(cfg.repo.pool)) {
          const intentCtx = { pool: cfg.repo.pool, orgId: verified.orgId };
          try {
            const intentRes = await beginOutboundMailIntent(intentCtx, {
              intentKey,
              requestDigest,
              recipientEmail: parsed.email,
              transportProvider: mailTransport.provider,
              fromAddress: cfg.mailFrom,
              operationKey,
              supportsProviderIdempotency: supportsIdem,
            });
            if (intentRes.kind === 'resume_after_accept') {
              await completeOutboundMailIntent(intentCtx, {
                intentKey,
                responseJson: {
                  ...(intentRes.intent.response_json ?? {}),
                  ok: true,
                  kind: 'form_auto_reply',
                  portal_id: String(portal.id),
                  person_id: String(routed.person.id),
                  provider: intentRes.intent.transport_provider ?? mailTransport.provider,
                  provider_message_id: intentRes.intent.provider_message_id,
                },
              }).catch(() => {});
            } else if (intentRes.kind === 'dispatch') {
              let sent: Awaited<ReturnType<typeof mailTransport.send>> | null = null;
              try {
                sent = await mailTransport.send(mailPayload);
              } catch (sendErr) {
                const classifiedErr = classifyMailSendError(sendErr);
                const errMsg = sendErr instanceof Error ? sendErr.message : String(sendErr);
                if (!supportsIdem && !classifiedErr.definitePreSendFailure) {
                  await markOutboundMailIntentUncertain(intentCtx, {
                    intentKey,
                    error: `DELIVERY_UNCERTAIN: form auto-reply via ${mailTransport.provider} failed with ambiguous outcome (${errMsg})`,
                    transportProvider: mailTransport.provider,
                  }).catch(() => {});
                } else {
                  await markOutboundMailIntentFailed(intentCtx, {
                    intentKey,
                    error: errMsg,
                    transportProvider: mailTransport.provider,
                    definitePreSendFailure: classifiedErr.definitePreSendFailure,
                  }).catch(() => {});
                }
              }
              if (sent) {
                const simulated = sent.provider === 'sandbox' || sent.provider === 'shadow_sink';
                let accepted = false;
                try {
                  await markOutboundMailIntentAccepted(intentCtx, {
                    intentKey,
                    transportProvider: sent.provider,
                    providerMessageId: sent.messageId,
                    simulated,
                    acceptedMetadata: {
                      kind: 'form_auto_reply',
                      portal_id: String(portal.id),
                      person_id: String(routed.person.id),
                      provider: sent.provider,
                      provider_message_id: sent.messageId,
                    },
                  });
                  accepted = true;
                } catch (acceptErr) {
                  await markOutboundMailIntentUncertain(intentCtx, {
                    intentKey,
                    error: acceptErr instanceof Error ? acceptErr.message : String(acceptErr),
                    transportProvider: sent.provider,
                    providerMessageId: sent.messageId,
                  }).catch(() => {});
                }
                if (accepted) {
                  await completeOutboundMailIntent(intentCtx, {
                    intentKey,
                    responseJson: {
                      ok: true,
                      kind: 'form_auto_reply',
                      portal_id: String(portal.id),
                      person_id: String(routed.person.id),
                      provider: sent.provider,
                      provider_message_id: sent.messageId,
                      simulated,
                      delivery_status: simulated ? 'simulated' : 'provider_accepted',
                    },
                  }).catch(() => {});
                }
              }
            }
          } catch {
            // Never convert a committed public lead capture into HTTP 500; intent row remains durable for reconciliation.
          }
        } else {
          await mailTransport.send(mailPayload).catch(() => {
            console.error('CRM form auto-reply failed after assignment');
          });
        }
      }
    }

    await notifyAssignment(events, verified.orgId, routed, sourceLabel, {
      utm_source: parsed.utm_source ?? undefined,
      utm_medium: parsed.utm_medium ?? undefined,
      utm_campaign: parsed.utm_campaign ?? undefined,
      page_url: parsed.page_url ?? undefined,
      qualification_grade: qualificationGrade,
      qualification_tier: qualificationTier,
      qualification_score: qualificationScore,
      self_reported_bucket: selfReportedBucket ?? undefined,
    });

    return c.json(
      {
        ok: true,
        assigned_owner_id: routed.assignedOwnerId,
        routing_reason: routed.routingReason,
        deal_id: routed.deal?.id ?? null,
        person_id: routed.person.id,
        company_id: routed.company.id,
        qualification_queued: qualificationQueued,
        ...(bookingHandoffUrl ? { booking_handoff_url: bookingHandoffUrl } : {}),
        ...(successMessage ? { success_message: successMessage } : {}),
        ...(safeRedirect ? { redirect_url: safeRedirect } : {}),
      },
      201,
    );
  });

  app.get('/v1/public/bookings/:token/slots', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const portal = await phase2.resolvePortalToken(verified.orgId, verified.tokenSha256, 'booking_link');
    const portalCfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    const hostOwnerId =
      typeof portalCfg.host_owner_id === 'string'
        ? portalCfg.host_owner_id
        : portal.created_by
          ? String(portal.created_by)
          : null;
    const days = c.req.query('days') ? Number(c.req.query('days')) : 7;
    const portalDurationMinutes =
      typeof portalCfg.duration_minutes === 'number' &&
      Number.isFinite(portalCfg.duration_minutes) &&
      portalCfg.duration_minutes >= 15 &&
      portalCfg.duration_minutes <= 120
        ? Math.round(portalCfg.duration_minutes)
        : undefined;
    const externalBusy = await oauthBroker.fetchExternalCalendarBusy(verified.orgId, hostOwnerId, { daysAhead: days });
    const [availability, branding] = await Promise.all([
      workspace.computeFreeBusySlots(verified.orgId, hostOwnerId, {
        daysAhead: days,
        durationMinutes: portalDurationMinutes,
        observedProvider: externalBusy.provider,
        externalBusy: externalBusy.busy,
      }),
      phase2.getPortalBranding(verified.orgId),
    ]);
    const availabilityStatus =
      externalBusy.availability_status === 'verified'
        ? 'verified'
        : externalBusy.availability_status === 'local_only' && availability.working_hours_only
          ? 'local_only'
          : 'unavailable';
    return c.json({
      ok: true,
      ...availability,
      branding,
      availability_status: availabilityStatus,
      external_calendar_synced: externalBusy.synced,
      external_calendar_provider: externalBusy.provider,
      ...(externalBusy.error ? { external_calendar_error: externalBusy.error } : {}),
      booking_meta: {
        slug: typeof portal.slug === 'string' ? portal.slug : 'discovery_call',
        eyebrow:
          typeof portalCfg.eyebrow === 'string' && portalCfg.eyebrow.trim()
            ? portalCfg.eyebrow.trim()
            : '30-Minute Intro Call',
        title:
          typeof portalCfg.title === 'string' && portalCfg.title.trim()
            ? portalCfg.title.trim()
            : 'Book a Discovery Call',
        description:
          typeof portalCfg.description === 'string' && portalCfg.description.trim()
            ? portalCfg.description.trim()
            : 'Choose an available time below.',
        duration_minutes:
          typeof portalCfg.duration_minutes === 'number' && portalCfg.duration_minutes >= 15 && portalCfg.duration_minutes <= 120
            ? Math.round(portalCfg.duration_minutes)
            : 30,
        submit_label:
          typeof portalCfg.submit_label === 'string' && portalCfg.submit_label.trim()
            ? portalCfg.submit_label.trim()
            : 'Confirm Call',
        notes_placeholder:
          typeof portalCfg.notes_placeholder === 'string' && portalCfg.notes_placeholder.trim()
            ? portalCfg.notes_placeholder.trim()
            : 'Share goals, team size, or agenda topics...',
      },
    });
  });

  app.get('/v1/public/bookings/:token', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const portal = await phase2.resolvePortalToken(verified.orgId, verified.tokenSha256, 'booking_link');
    return c.json({
      ok: true,
      portal: {
        id: portal.id,
        slug: portal.slug,
        config: portal.config_json,
        expires_at: portal.expires_at,
      },
    });
  });

  app.post('/v1/public/bookings/:token', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const rawBody = await c.req.raw.clone().text().catch(() => '');
    const parsed = publicBookingSubmitSchema.parse(rawBody ? JSON.parse(rawBody) : await c.req.json());

    const idemKey = c.req.header('idempotency-key')?.trim();
    const usePublicIdem = Boolean(idemKey && idemKey.length <= 128 && restIdempotency);
    let publicActorScope = '';
    let publicDigest = '';
    let publicClaimToken = '';
    let publicCompletedInTx = false;
    let publicShouldRelease = false;

    if (usePublicIdem && idemKey && restIdempotency) {
      const reqUrl = new URL(c.req.url, 'http://local');
      publicActorScope = buildRestIdempotencyActorScope(
        `public_booking:${verified.tokenSha256.slice(0, 32)}`,
        'POST',
        '/v1/public/bookings/:token',
      );
      publicDigest = computeRestIdempotencyDigest('POST', c.req.path, rawBody, {
        searchParams: reqUrl.searchParams,
      });
      const claimResult = await restIdempotency.claim(verified.orgId, {
        actorScope: publicActorScope,
        idempotencyKey: idemKey,
        requestDigestSha256: publicDigest,
        ttlMs: IDEMPOTENCY_TTL_MS,
        staleInProgressMs: idempotencyStaleInProgressMs,
        reconcileStaleClaim: buildPublicBookingStaleClaimReconciler(verified.tokenSha256),
      });
      if (claimResult.kind === 'conflict') {
        return c.json(
          {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_KEY_REUSED',
              message: 'Idempotency-Key was already used with a different booking payload.',
              remediation: buildErrorRemediation('IDEMPOTENCY_KEY_REUSED'),
            },
          },
          409,
        );
      }
      if (claimResult.kind === 'in_progress') {
        return c.json(
          {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_REQUEST_IN_PROGRESS',
              message: 'A booking request with this Idempotency-Key is currently in progress. Retry shortly.',
            },
          },
          409,
          { 'retry-after': '1' },
        );
      }
      if (claimResult.kind === 'receipt_uncertain') {
        return c.json(
          {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_RECEIPT_UNCERTAIN',
              message:
                'A prior booking request with this Idempotency-Key may have committed, but its durable receipt could not be saved.',
              details: {
                idempotency_key: idemKey,
                prior_status: claimResult.statusCode,
                reconciliation_required: true,
                ...(claimResult.details ?? {}),
              },
              remediation: buildErrorRemediation('IDEMPOTENCY_RECEIPT_UNCERTAIN'),
            },
          },
          409,
        );
      }
      if (claimResult.kind === 'reconciled') {
        return buildIdempotentReplayResponse(
          claimResult.statusCode,
          claimResult.contentType,
          claimResult.responseBody,
          idemKey,
          { reconciled: true },
        );
      }
      if (claimResult.kind === 'replay') {
        return buildIdempotentReplayResponse(
          claimResult.statusCode,
          claimResult.contentType,
          claimResult.responseBody,
          idemKey,
        );
      }
      publicClaimToken = claimResult.claimToken;
      publicShouldRelease = true;
    }

    try {
      const portal = await phase2.resolvePortalToken(verified.orgId, verified.tokenSha256, 'booking_link');
      const portalCfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
      const hostOwnerId =
        typeof portalCfg.host_owner_id === 'string' && portalCfg.host_owner_id.trim()
          ? portalCfg.host_owner_id.trim()
          : portal.created_by
            ? String(portal.created_by)
            : null;
      const startMs = Date.parse(parsed.slot_start_at);
      const externalBusy =
        Number.isFinite(startMs) && startMs > Date.now()
          ? await oauthBroker.fetchExternalCalendarBusy(verified.orgId, hostOwnerId, {
              fromDate: new Date(startMs - 2 * 3_600_000),
              daysAhead: 1,
            })
          : { availability_status: 'local_only' as const, synced: false, provider: null, busy: [], error: null };

      if (externalBusy.availability_status === 'unavailable') {
        return c.json(
          {
            ok: false,
            error: {
              code: 'CALENDAR_AVAILABILITY_UNAVAILABLE',
              message:
                'External calendar availability could not be verified right now. Please try booking again shortly.',
              retryable: true,
              details: {
                availability_status: 'unavailable',
                provider: externalBusy.provider,
              },
            },
          },
          503,
        );
      }

      let publicCompletedInsideTx = false;
      const out = await phase2.createPublicBooking(verified.orgId, verified.tokenSha256, parsed, {
        externalBusy: externalBusy.busy,
        restIdempotencyKey: usePublicIdem ? idemKey : null,
        ...(usePublicIdem && idemKey
          ? {
              onBeforeCommitTx: async (client, committed) => {
                publicCompletedInsideTx = await completeRestIdempotencyKeyOnClient(client, verified.orgId, {
                  actorScope: publicActorScope,
                  idempotencyKey: idemKey,
                  requestDigestSha256: publicDigest,
                  claimToken: publicClaimToken,
                  statusCode: 201,
                  contentType: 'application/json; charset=utf-8',
                  responseBody: JSON.stringify({
                    ok: true,
                    booking: committed.booking,
                    personId: committed.personId,
                    companyId: committed.companyId,
                    availability_status: externalBusy.availability_status,
                    delivery_pending: true,
                  }),
                  ttlMs: IDEMPOTENCY_TTL_MS,
                });
              },
            }
          : {}),
      });
      if (publicCompletedInsideTx) {
        publicCompletedInTx = true;
        publicShouldRelease = false;
      }
      const dispatched = await buyerEffects.dispatchByKey(verified.orgId, out.outboxEffectKey);

      const responsePayload = {
        ok: true,
        booking: out.booking,
        personId: out.personId,
        companyId: out.companyId,
        availability_status: externalBusy.availability_status,
        cadences_paused: dispatched.cadencesPaused,
        calendar_event: dispatched.calendarEvent,
        delivery_pending: dispatched.deliveryPending,
        ...(dispatched.deliveryPending ? { pending_effects: dispatched.pendingEffects } : {}),
      };
      if (usePublicIdem && idemKey) {
        c.header('X-Idempotency-Key', idemKey);
      }
      return c.json(responsePayload, 201);
    } finally {
      if (publicShouldRelease && !publicCompletedInTx && restIdempotency && idemKey) {
        await restIdempotency
          .release(verified.orgId, {
            actorScope: publicActorScope,
            idempotencyKey: idemKey,
            requestDigestSha256: publicDigest,
            claimToken: publicClaimToken,
          })
          .catch(() => {});
      }
    }
  });

  app.get('/v1/public/tracker/:token/archway.js', async (c) => {
    const rawToken = c.req.param('token');
    const verified = verifySignedPortalToken(rawToken, portalSecret);
    if (!verified.ok) {
      return c.text('/* invalid archway tracker token */', 401, { 'content-type': 'application/javascript; charset=utf-8' });
    }
    const portal = await phase2.getPublicLeadForm(verified.orgId, verified.tokenSha256);
    const portalCfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    if (portalCfg.tracker_enabled === false) {
      return c.text('/* tracker disabled for this token */', 403, { 'content-type': 'application/javascript; charset=utf-8' });
    }
    const siteName =
      (typeof portalCfg.site_name === 'string' && portalCfg.site_name.trim()) ||
      (typeof portalCfg.title === 'string' && portalCfg.title.trim()) ||
      String(portal.slug ?? 'Website');
    const ingestUrl = `${publicBaseUrl}/v1/public/tracker/${encodeURIComponent(rawToken)}/events`;
    const script = renderArchwayTrackerScript({
      ingestUrl,
      siteName,
      autoPageView: portalCfg.auto_page_view !== false,
    });
    c.header('Content-Type', 'application/javascript; charset=utf-8');
    c.header('Cache-Control', 'public, max-age=300');
    c.header('Cross-Origin-Resource-Policy', 'cross-origin');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.body(script, 200);
  });

  app.options('/v1/public/tracker/:token/events', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    let allowedOrigins: string[] = [];
    if (verified.ok) {
      const portal = await phase2.getPublicLeadForm(verified.orgId, verified.tokenSha256).catch(() => null);
      const portalCfg = (portal?.config_json as Record<string, unknown> | undefined) ?? {};
      if (Array.isArray(portalCfg.allowed_origins)) {
        allowedOrigins = portalCfg.allowed_origins.filter((o): o is string => typeof o === 'string' && o.trim().length > 0);
      }
    }
    applyPublicFormCors(c, allowedOrigins);
    return c.body(null, 204);
  });

  app.post('/v1/public/tracker/:token/events', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) {
      applyPublicFormCors(c);
      return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    }
    const portal = await phase2.resolvePortalToken(verified.orgId, verified.tokenSha256, 'lead_form');
    const portalCfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    if (portalCfg.tracker_enabled === false) {
      applyPublicFormCors(c);
      return c.json({ ok: false, error: { code: 'TRACKER_DISABLED', message: 'Website tracking is disabled for this token' } }, 403);
    }
    const allowedOrigins = Array.isArray(portalCfg.allowed_origins)
      ? portalCfg.allowed_origins.filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
      : [];
    applyPublicFormCors(c, allowedOrigins);
    const reqOrigin = c.req.header('origin');
    if (allowedOrigins.length > 0 && reqOrigin) {
      const normalized = allowedOrigins.map((o) => o.trim().replace(/\/+$/, '').toLowerCase());
      const cleanReq = reqOrigin.trim().replace(/\/+$/, '').toLowerCase();
      if (!normalized.includes(cleanReq)) {
        return c.json({ ok: false, error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Website origin is not allowlisted for this tracker' } }, 403);
      }
    }

    const rawBody = await c.req.json();
    const batch = parseTrackerEvents(rawBody);
    const primaryEmail = batch.find((ev) => ev.email)?.email;
    const primaryDomain = batch.find((ev) => ev.domain)?.domain;
    const firstName = batch.find((ev) => ev.first_name)?.first_name;
    const lastName = batch.find((ev) => ev.last_name)?.last_name;
    const companyNameInput = batch.find((ev) => ev.company_name)?.company_name;
    const jobTitle = batch.find((ev) => ev.job_title)?.job_title;
    const utmSource = batch.find((ev) => ev.utm_source)?.utm_source;
    const utmCampaign = batch.find((ev) => ev.utm_campaign)?.utm_campaign;

    const routeCtx: ActorContext = {
      orgId: verified.orgId,
      actorId: String(portal.created_by ?? 'public-tracker'),
      actorKind: 'flow',
      sourceKind: 'ui',
      role: 'admin',
    };

    let target = await phase2.findTrackerTarget(verified.orgId, {
      email: primaryEmail,
      domain: primaryDomain,
    });

    // If an identified visitor with an email is not yet in CRM, upsert person + company cleanly (no spam deals)
    if (!target.person && primaryEmail && portalCfg.auto_create_identified !== false) {
      const routed = await cfg.repo
        .routeInboundLead(routeCtx, {
          email: primaryEmail,
          first_name: firstName || primaryEmail.split('@')[0] || 'Visitor',
          last_name: lastName,
          title: jobTitle,
          company_name: companyNameInput,
          domain: primaryDomain,
          source: `web_tracker:${String(portal.slug ?? 'site')}`,
          create_deal: false,
          round_robin_pool: Array.isArray(portalCfg.round_robin_pool)
            ? (portalCfg.round_robin_pool as string[])
            : undefined,
        })
        .catch(() => null);
      if (routed) {
        target = {
          person: routed.person,
          company: routed.company,
          openDeal: target.openDeal,
        };
      }
    }

    const matchedRecordId = target.openDeal?.id
      ? String(target.openDeal.id)
      : target.company?.id
        ? String(target.company.id)
        : target.person?.id
          ? String(target.person.id)
          : null;
    const matchedObjectSlug = target.openDeal?.id
      ? 'deal'
      : target.company?.id
        ? 'company'
        : target.person?.id
          ? 'person'
          : null;

    const resolvedCompanyName =
      (target.company?.name ? String(target.company.name) : null) ??
      companyNameInput ??
      primaryDomain ??
      null;
    const resolvedFirstName =
      (target.person?.first_name ? String(target.person.first_name) : null) ??
      firstName ??
      null;
    const resolvedOwner =
      (target.openDeal?.owner_id ? String(target.openDeal.owner_id) : null) ??
      (target.company?.owner_id ? String(target.company.owner_id) : null) ??
      (target.person?.owner_id ? String(target.person.owner_id) : null) ??
      String(portal.created_by ?? 'operator');

    const siteName =
      (typeof portalCfg.site_name === 'string' && portalCfg.site_name.trim()) ||
      (typeof portalCfg.title === 'string' && portalCfg.title.trim()) ||
      String(portal.slug ?? 'Website');
    const customPaths = Array.isArray(portalCfg.high_intent_paths)
      ? portalCfg.high_intent_paths.filter((p): p is string => typeof p === 'string')
      : [];
    const safeBookingUrl = sanitizePublicHttpsUrl(portalCfg.booking_url);

    const scoringPolicy = await phase2.getGtmScoringPolicy(verified.orgId).catch(() => null);
    const signal = computeWebIntentSignal(batch, {
      firstName: resolvedFirstName,
      companyName: resolvedCompanyName,
      siteName,
      assignedOwnerId: resolvedOwner,
      customHighIntentPaths: customPaths,
      keyBuyerPaths: scoringPolicy?.key_buyer_paths,
      tier1MinScore: scoringPolicy?.tier1_min_score,
      tier2MinScore: scoringPolicy?.tier2_min_score,
      bookingUrl: safeBookingUrl,
    });

    let highIntentRecorded = false;
    if (target.person?.id) {
      await updateRecordLocked(appCtx, routeCtx, 'person', String(target.person.id), (stored) => {
        const pCf = (stored.custom_fields as Record<string, unknown> | undefined) ?? {};
        const merged = mergeImmutableOriginBucket(pCf, 'website_intent', {
          eventType: 'archway_js_signal',
          signalScore: signal.score,
          sourceUrl: batch[0]?.page_url ?? undefined,
          extraFields: {
            tracker_slug: portal.slug ?? 'site',
            gtm_tier: signal.gtmTier,
            gtm_motion_lane: signal.gtmTier === 'tier_1' ? 'HIGH' : signal.gtmTier === 'tier_2' ? 'MID' : 'LOW',
            gtm_score: signal.score,
          },
        });
        const promoted =
          merged.previous_motion_lane !== null &&
          ((merged.previous_motion_lane === 'LOW' && (signal.gtmTier === 'tier_2' || signal.gtmTier === 'tier_1')) ||
            (merged.previous_motion_lane === 'MID' && signal.gtmTier === 'tier_1'));
        return {
          custom_fields: {
            ...merged.custom_fields,
            ...(promoted ? { gtm_promoted: true } : {}),
          },
        };
      }).catch(() => null);
    }
    if (matchedRecordId && matchedObjectSlug && (signal.tier === 'hot' || signal.tier === 'warm')) {
      await cfg.repo
        .createActivity(routeCtx, {
          object_slug: matchedObjectSlug,
          record_id: matchedRecordId,
          kind: 'note',
          summary: `${signal.summary.slice(0, 900)}`,
        })
        .catch(() => null);

      if (signal.tier === 'hot') {
        highIntentRecorded = true;
        await workspace
          .createAccountMemory(routeCtx, {
            object_slug: matchedObjectSlug,
            record_id: matchedRecordId,
            category: 'enrichment',
            summary: signal.summary,
            details: {
              source: 'web_tracker',
              site_slug: portal.slug ?? 'site',
              score: signal.score,
              tier: signal.tier,
              gtm_tier: signal.gtmTier,
              signals: signal.matchedSignals,
              paths: signal.matchedPaths,
              skipped_paths: signal.skippedKeyPaths,
              stuck_signal: signal.stuckSignal,
              utm_source: utmSource ?? null,
              utm_campaign: utmCampaign ?? null,
            },
            confidence_bps: signal.confidenceBps,
          })
          .catch(() => null);

        // Deduplicate pending intent proposals for the same record so repeated clicks do not spam /today
        const existingPending = await wave6
          .listAgentProposals(routeCtx, { status: 'pending', limit: 50 })
          .catch(() => []);
        const alreadyQueued = existingPending.some(
          (p) =>
            String(p.intent) === 'web_intent_signal' &&
            String(p.record_id) === matchedRecordId,
        );
        let queuedIntentProposalId: string | null = null;
        if (!alreadyQueued) {
          const createdIntentProp = await wave6
            .createAgentProposal(routeCtx, {
              kind: 'reply_response',
              intent: 'web_intent_signal',
              confidenceBps: signal.confidenceBps,
              risk: 'low',
              status: 'pending',
              objectSlug: matchedObjectSlug,
              recordId: matchedRecordId,
              dealId: target.openDeal?.id ? String(target.openDeal.id) : undefined,
              personId: target.person?.id ? String(target.person.id) : undefined,
              headline: `High-intent signal (${signal.score}/100): ${resolvedCompanyName ?? primaryEmail ?? 'Website buyer'}`,
              rationale: signal.summary,
              draftReplySubject: signal.draftSubject,
              draftReplyText: signal.draftReplyText,
              payload: {
                recipient_email: primaryEmail ?? (target.person?.primary_email_norm ? String(target.person.primary_email_norm) : null),
                site_slug: portal.slug ?? 'site',
                score: signal.score,
                gtm_tier: signal.gtmTier,
                signals: signal.matchedSignals,
                paths: signal.matchedPaths,
                skipped_paths: signal.skippedKeyPaths,
                stuck_signal: signal.stuckSignal,
              },
            })
            .catch(() => null);
          queuedIntentProposalId = createdIntentProp?.id ? String(createdIntentProp.id) : null;
        }

        await events.emit(verified.orgId, 'crm_intent_signal_detected', {
          object_slug: matchedObjectSlug,
          record_id: matchedRecordId,
          company_id: target.company?.id ? String(target.company.id) : undefined,
          person_id: target.person?.id ? String(target.person.id) : undefined,
          deal_id: target.openDeal?.id ? String(target.openDeal.id) : undefined,
          score: signal.score,
          tier: signal.tier,
          gtm_tier: signal.gtmTier,
          signals: signal.matchedSignals,
          paths: signal.matchedPaths,
          skipped_paths: signal.skippedKeyPaths,
          stuck_signal: signal.stuckSignal,
          occurred_at: new Date().toISOString(),
        });

        if (signal.gtmTier === 'tier_1' && scoringPolicy?.speed_to_lead_webhooks !== false) {
          await events.emit(verified.orgId, 'crm_speed_to_lead_alert', {
            source: 'web_tracker',
            gtm_tier: signal.gtmTier,
            score: signal.score,
            object_slug: matchedObjectSlug,
            record_id: matchedRecordId,
            viewed_paths: signal.matchedPaths,
            skipped_paths: signal.skippedKeyPaths,
            stuck_signal: signal.stuckSignal,
            message: signal.slackAlertText,
            occurred_at: new Date().toISOString(),
          });
          if (queuedIntentProposalId) {
            void (async () => {
              try {
                const slackConn = await v24.getSlackConnection(routeCtx);
                if (!slackConn?.enabled) return;
                const blocks = approvalCard({
                  id: queuedIntentProposalId,
                  headline: `Tier 1 Intent (${signal.score}/100): ${resolvedCompanyName ?? primaryEmail ?? 'Website buyer'}`,
                  rationale: signal.slackAlertText,
                  object_slug: matchedObjectSlug,
                  record_id: matchedRecordId,
                  appBaseUrl: appBaseUrl,
                });
                await dispatchSlackMessage({ v24, appBaseUrl: appBaseUrl }, routeCtx, {
                  event_kind: 'approval_card',
                  text: signal.slackAlertText,
                  blocks,
                  related_object_slug: matchedObjectSlug,
                  related_record_id: matchedRecordId,
                  dedupe_key: `t1_intent:${queuedIntentProposalId}`,
                });
              } catch {
                // Best-effort Slack HITL card
              }
            })();
          }
        }
      }
    }

    return c.json(
      {
        ok: true,
        accepted: batch.length,
        high_intent_recorded: highIntentRecorded,
      },
      202,
    );
  });

  app.options('/v1/public/estimator/:token/submit', (c) => {
    applyPublicFormCors(c);
    return c.body(null, 204);
  });

  app.get('/v1/public/estimator/:token', async (c) => {
    applyPublicFormCors(c);
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) {
      return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    }
    const [portal, branding] = await Promise.all([
      phase2.getPublicLeadForm(verified.orgId, verified.tokenSha256),
      phase2.getPortalBranding(verified.orgId),
    ]);
    const cfgJson = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    const preset = typeof cfgJson.preset === 'string' ? cfgJson.preset : 'saas_pricing';
    const packages = resolveEstimatorPackages(cfgJson.packages, preset);
    const annualDiscountPct = annualDiscount(cfgJson.annual_discount_pct);
    const currency =
      typeof cfgJson.currency === 'string' && cfgJson.currency.trim()
        ? cfgJson.currency.trim().toUpperCase()
        : 'USD';
    const safeBookingUrl = sanitizePublicHttpsUrl(cfgJson.booking_url);
    return c.json({
      ok: true,
      branding,
      estimator: {
        slug: typeof portal.slug === 'string' ? portal.slug : 'pricing-estimator',
        preset,
        currency,
        eyebrow:
          typeof cfgJson.eyebrow === 'string' && cfgJson.eyebrow.trim() ? cfgJson.eyebrow.trim() : 'Interactive Pricing & Scope',
        title:
          typeof cfgJson.title === 'string' && cfgJson.title.trim()
            ? cfgJson.title.trim()
            : 'Build Your Custom Estimate & Proposal Room',
        description:
          typeof cfgJson.description === 'string' && cfgJson.description.trim()
            ? cfgJson.description.trim()
            : 'Select your package and volume below to see instant pricing and generate a dedicated proposal room.',
        submit_label:
          typeof cfgJson.submit_label === 'string' && cfgJson.submit_label.trim()
            ? cfgJson.submit_label.trim()
            : 'Generate My Proposal Room',
        annual_discount_pct: annualDiscountPct,
        packages,
        booking_url: safeBookingUrl,
        show_self_reported_attribution: cfgJson.show_self_reported_attribution !== false,
      },
    });
  });

  app.post('/v1/public/estimator/:token/submit', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) {
      applyPublicFormCors(c);
      return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    }
    const portal = await phase2.resolvePortalToken(verified.orgId, verified.tokenSha256, 'lead_form');
    const portalCfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    const allowedOrigins = Array.isArray(portalCfg.allowed_origins)
      ? portalCfg.allowed_origins.filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
      : [];
    applyPublicFormCors(c, allowedOrigins);
    const parsed = publicPricingEstimatorSubmitSchema.parse(await c.req.json());
    if (parsed.website_hp && parsed.website_hp.trim().length > 0) {
      return c.json({ ok: true, spam_filtered: true }, 201);
    }

    const preset = typeof portalCfg.preset === 'string' ? portalCfg.preset : 'saas_pricing';
    const packages = resolveEstimatorPackages(portalCfg.packages, preset);
    const annualDiscountPct = annualDiscount(portalCfg.annual_discount_pct);
    const estimatorCurrency =
      typeof portalCfg.currency === 'string' && portalCfg.currency.trim()
        ? portalCfg.currency.trim().toUpperCase()
        : 'USD';
    let totals;
    try {
      totals = computeEstimatorTotals(packages, parsed.selections, parsed.billing_cycle, annualDiscountPct, {
        currency: estimatorCurrency,
      });
    } catch (err) {
      if (err instanceof QuotePricingError) {
        throw new CrmDomainError(err.status, err.code, err.message, err.details);
      }
      throw err;
    }
    if (totals.line_items.length === 0) {
      throw new CrmDomainError(422, 'INVALID_SELECTIONS', 'Select at least one valid package to generate an estimate');
    }

    const formSlug = String(portal.slug ?? 'pricing_estimator');
    const inferredCompany =
      parsed.company_name?.trim() ||
      (parsed.domain?.trim()
        ? parsed.domain.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0]!.split('.')[0]!.replace(/^./, (ch) => ch.toUpperCase())
        : `${parsed.first_name.trim()} Team`);

    const routeCtx: ActorContext = {
      orgId: verified.orgId,
      actorId: String(portal.created_by ?? 'public-estimator'),
      actorKind: 'flow',
      sourceKind: 'ui',
      role: 'admin',
    };

    const routed = await cfg.repo.routeInboundLead(routeCtx, {
      email: parsed.email,
      first_name: parsed.first_name,
      last_name: parsed.last_name,
      title: parsed.title,
      company_name: inferredCompany,
      domain: parsed.domain,
      industry: parsed.industry,
      estimated_annual_cents:
        totals.annualized_recurring_cents > 0 ? totals.annualized_recurring_cents : totals.quote_total_cents,
      source: `pricing_estimator:${formSlug}`,
      create_deal: true,
      deal_title: `Self-Serve Proposal: ${inferredCompany}`,
      deal_amount_cents: totals.quote_total_cents,
      deal_currency: totals.currency,
      pipeline_slug: typeof portalCfg.pipeline_slug === 'string' && portalCfg.pipeline_slug.trim() ? portalCfg.pipeline_slug.trim() : undefined,
      round_robin_pool: Array.isArray(portalCfg.round_robin_pool) ? (portalCfg.round_robin_pool as string[]) : undefined,
    });

    // Lock immutable first-touch origin_bucket ('pricing_estimator') without overwriting prior origins
    {
      let personOriginBucket: GtmOriginBucket = 'pricing_estimator';
      await updateRecordLocked(appCtx, routeCtx, 'person', String(routed.person.id), (stored) => {
        const personCf = (stored.custom_fields as Record<string, unknown> | undefined) ?? {};
        const mergedPerson = mergeImmutableOriginBucket(personCf, 'pricing_estimator', {
          eventType: 'pricing_estimator_submitted',
          signalScore: 86,
          extraFields: {
            estimator_slug: formSlug,
            gtm_motion_lane: 'HIGH',
          },
        });
        personOriginBucket = mergedPerson.origin_bucket;
        return { custom_fields: mergedPerson.custom_fields };
      }).catch(() => null);
      if (routed.deal?.id) {
        await updateRecordLocked(appCtx, routeCtx, 'deal', String(routed.deal.id), (stored) => {
          const dealCf = (stored.custom_fields as Record<string, unknown> | undefined) ?? {};
          const mergedDeal = mergeImmutableOriginBucket(dealCf, personOriginBucket, {
            eventType: 'pricing_estimator_submitted',
            signalScore: 86,
            extraFields: { estimator_slug: formSlug },
          });
          return { custom_fields: mergedDeal.custom_fields };
        }).catch(() => null);
      }
    }

    const safeBookingBase = sanitizePublicHttpsUrl(portalCfg.booking_url);
    let bookingHandoffUrl: string | null = null;
    if (safeBookingBase) {
      try {
        const bUrl = new URL(safeBookingBase);
        const fullName = [parsed.first_name, parsed.last_name].filter(Boolean).join(' ').trim();
        if (fullName) bUrl.searchParams.set('name', fullName);
        if (parsed.email) bUrl.searchParams.set('email', parsed.email);
        if (inferredCompany) bUrl.searchParams.set('company', inferredCompany);
        bookingHandoffUrl = bUrl.toString();
      } catch {
        bookingHandoffUrl = safeBookingBase;
      }
    }

    let quoteRoomUrl: string | null = null;
    let quoteRoomEmbedUrl: string | null = null;
    let quoteId: string | null = null;

    if (routed.deal?.id) {
      const dealId = String(routed.deal.id);
      const quoteOut = await cfg.repo.createQuote(routeCtx, dealId, {
        title: `${inferredCompany} Custom Estimate (${parsed.billing_cycle === 'annual' ? 'Annual' : 'Monthly'})`,
        currency: totals.currency,
        recipient_email: parsed.email,
        sync_to_deal: portalCfg.sync_quote_to_deal === true,
        line_items: totals.line_items.map(({ line_total_cents: _lt, billing_frequency: _bf, ...li }) => li),
      });
      quoteId = String(quoteOut.quote.id);

      const plusDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
      await dealRoom
        .upsertMilestone(routeCtx, dealId, {
          title: `Review custom estimate with ${routed.assignedOwnerId}`,
          owner_side: 'joint',
          due_date: plusDays(3),
          status: 'in_progress',
          position: 0,
        })
        .catch(() => null);
      await dealRoom
        .upsertMilestone(routeCtx, dealId, {
          title: 'Security review & order form sign-off',
          owner_side: 'buyer',
          due_date: plusDays(10),
          status: 'pending',
          position: 1,
        })
        .catch(() => null);

      const mintedRoom = mintSignedPortalToken(verified.orgId, portalSecret);
      const expiresAt = new Date(Date.now() + 720 * 3_600_000).toISOString();
      await phase2.createPortalToken(routeCtx, {
        kind: 'quote_room',
        slug: `est_${inferredCompany.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 42) || 'quote'}`,
        target_object_slug: 'quote',
        target_record_id: quoteId,
        tokenSha256: mintedRoom.tokenSha256,
        expiresAt,
        config: {
          abm_microsite: true,
          abm_headline: `Custom Estimate Prepared for ${inferredCompany}`,
          abm_welcome_note: `Thanks ${parsed.first_name}! Your self-serve scope and pricing breakdown are live below. Review line items, share procurement documents, or book a live walkthrough with ${routed.assignedOwnerId}.`,
          ...(bookingHandoffUrl ? { booking_url: bookingHandoffUrl } : {}),
        },
      });
      quoteRoomUrl = `${portalsBaseUrl}/q/${mintedRoom.rawToken}`;
      quoteRoomEmbedUrl = `${quoteRoomUrl}?embed=1`;
    }

    const scoringPolicy = await phase2.getGtmScoringPolicy(verified.orgId).catch(() => null);
    const qual = computeWebLeadQualification({
      firstName: parsed.first_name,
      lastName: parsed.last_name,
      email: parsed.email,
      companyName: inferredCompany,
      domain: parsed.domain,
      title: parsed.title,
      industry: parsed.industry,
      estimatedAnnualCents:
        totals.annualized_recurring_cents > 0 ? totals.annualized_recurring_cents : totals.quote_total_cents,
      notes: parsed.notes,
      heardAboutUs: parsed.heard_about_us,
      utmSource: parsed.utm_source,
      utmCampaign: parsed.utm_campaign,
      formTitle: `Pricing Estimator (${formSlug})`,
      assignedOwnerId: routed.assignedOwnerId,
      bookingUrl: bookingHandoffUrl,
      scoringPolicy,
    });

    const estimateTotalFormatted = formatCanonicalMoney(totals.quote_total_cents, totals.currency, {
      trimTrailingZeroDecimals: true,
    });

    await workspace
      .createAccountMemory(routeCtx, {
        object_slug: routed.deal?.id ? 'deal' : 'company',
        record_id: String(routed.deal?.id ?? routed.company.id),
        category: 'enrichment',
        summary: `${qual.rationale} Generated instant ${estimateTotalFormatted} proposal room.`,
        details: {
          grade: qual.grade,
          gtm_tier: qual.gtmTier,
          score: qual.score,
          signals: qual.signals,
          form_slug: formSlug,
          estimator_total_cents: totals.quote_total_cents,
          self_reported_source: parsed.heard_about_us?.trim() || null,
          self_reported_bucket: qual.selfReportedBucket,
          utm_source: parsed.utm_source ?? null,
          utm_campaign: parsed.utm_campaign ?? null,
        },
        confidence_bps: qual.confidenceBps,
      })
      .catch(() => null);

    const proposal = await wave6
      .createAgentProposal(routeCtx, {
        kind: 'reply_response',
        intent: 'inbound_lead_qualification',
        confidenceBps: qual.confidenceBps,
        risk: 'low',
        status: 'pending',
        objectSlug: routed.deal?.id ? 'deal' : 'person',
        recordId: String(routed.deal?.id ?? routed.person.id),
        dealId: routed.deal?.id ? String(routed.deal.id) : undefined,
        personId: String(routed.person.id),
        headline: `${qual.gtmTier === 'tier_1' ? 'Tier 1' : 'Self-Serve'} ${estimateTotalFormatted} estimate: follow up with ${parsed.first_name} at ${inferredCompany}`,
        rationale: `${qual.rationale}${quoteRoomUrl ? ` Instant 1:1 Proposal Room: ${quoteRoomUrl}` : ''}`,
        draftReplySubject: qual.draftSubject,
        draftReplyText: `${qual.draftReplyText}${quoteRoomUrl ? `\n\nYour interactive proposal room is ready here: ${quoteRoomUrl}` : ''}`,
        payload: {
          recipient_email: parsed.email,
          form_slug: formSlug,
          grade: qual.grade,
          gtm_tier: qual.gtmTier,
          score: qual.score,
          quote_room_url: quoteRoomUrl,
          self_reported_source: parsed.heard_about_us?.trim() || null,
          self_reported_bucket: qual.selfReportedBucket,
        },
      })
      .catch(() => null);

    if (qual.gtmTier === 'tier_1' && scoringPolicy?.speed_to_lead_webhooks !== false) {
      await events.emit(verified.orgId, 'crm_speed_to_lead_alert', {
        source: 'pricing_estimator',
        gtm_tier: qual.gtmTier,
        score: qual.score,
        quote_total_cents: totals.quote_total_cents,
        quote_room_url: quoteRoomUrl,
        message: `${qual.slackAlertText}${quoteRoomUrl ? `\nProposal Room: ${quoteRoomUrl}` : ''}`,
        occurred_at: new Date().toISOString(),
      });
      if (proposal?.id) {
        void (async () => {
          try {
            const slackConn = await v24.getSlackConnection(routeCtx);
            if (!slackConn?.enabled) return;
            const blocks = approvalCard({
              id: String(proposal.id),
              headline: String(proposal.headline),
              rationale: qual.slackAlertText,
              object_slug: routed.deal?.id ? 'deal' : 'person',
              record_id: String(routed.deal?.id ?? routed.person.id),
              appBaseUrl: appBaseUrl,
            });
            await dispatchSlackMessage({ v24, appBaseUrl: appBaseUrl }, routeCtx, {
              event_kind: 'approval_card',
              text: qual.slackAlertText,
              blocks,
              related_object_slug: routed.deal?.id ? 'deal' : 'person',
              related_record_id: String(routed.deal?.id ?? routed.person.id),
              dedupe_key: `t1_est:${String(proposal.id)}`,
            });
          } catch {
            // Best-effort Slack HITL card
          }
        })();
      }
    }

    return c.json(
      {
        ok: true,
        assigned_owner_id: routed.assignedOwnerId,
        deal_id: routed.deal ? String(routed.deal.id) : null,
        quote_id: quoteId,
        quote_room_url: quoteRoomUrl,
        quote_room_embed_url: quoteRoomEmbedUrl,
        booking_handoff_url: bookingHandoffUrl,
        currency: totals.currency,
        quote_total_cents: totals.quote_total_cents,
        monthly_recurring_cents: totals.monthly_recurring_cents,
        annual_recurring_cents: totals.annual_recurring_cents,
        one_time_cents: totals.one_time_cents,
        one_time_total_cents: totals.one_time_total_cents,
        initial_due_cents: totals.initial_due_cents,
        contract_term_months: totals.contract_term_months,
        total_contract_value_cents: totals.total_contract_value_cents,
        gtm_tier: qual.gtmTier,
        qualification_score: qual.score,
      },
      201,
    );
  });

  app.get('/v1/calendars', async (c) => {
    const actor = c.get('actor');
    const calendars = await workspace.listCalendarConnections(actor);
    return c.json({ ok: true, calendars });
  });

  app.put('/v1/calendars', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot configure calendars');
    }
    const parsed = upsertCalendarConnectionSchema.parse(await c.req.json());
    const calendar = await workspace.upsertCalendarConnection(actor, parsed);
    return c.json({ ok: true, calendar });
  });

  app.get('/v1/notifications', async (c) => {
    const actor = c.get('actor');
    const unreadOnly = c.req.query('unread_only') === '1' || c.req.query('unread_only') === 'true';
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : undefined;
    const recipientActorId = c.req.query('recipient_actor_id') || undefined;
    const out = await v20.listNotifications(actor, { unreadOnly, limit, recipientActorId });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/notifications/read', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      ids?: string[];
      all?: boolean;
      recipient_actor_id?: string;
    };
    const out = await v20.markNotificationsRead(actor, {
      ids: body.ids,
      all: body.all,
      recipientActorId: body.recipient_actor_id,
    });
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/filesystem', async (c) => {
    const actor = c.get('actor');
    const out = await mcpRuntime.listFilesystem(actor, {
      root: c.req.query('root') || undefined,
      scope: c.req.query('scope') || undefined,
      query: c.req.query('q') || undefined,
    });
    return c.json({ ok: true, ...(out as Record<string, unknown>) });
  });

  app.get('/v1/filesystem/*', async (c) => {
    const actor = c.get('actor');
    const rawPath = decodeURIComponent(c.req.path.replace(/^\/v1\/filesystem\/?/, ''));
    const out = await mcpRuntime.readFilesystem(actor, rawPath);
    return c.json({ ok: true, ...(out as Record<string, unknown>) });
  });

  app.put('/v1/filesystem/*', async (c) => {
    const actor = c.get('actor');
    const rawPath = decodeURIComponent(c.req.path.replace(/^\/v1\/filesystem\/?/, ''));
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: string;
      tldr?: string;
      content_markdown?: string;
      frontmatter?: Record<string, unknown>;
    };
    const file = await v23.putFilesystemFile(actor, {
      path: rawPath,
      title: body.title,
      tldr: body.tldr,
      content_markdown: String(body.content_markdown ?? ''),
      frontmatter: body.frontmatter,
    });
    return c.json({ ok: true, mode: kbBridge.mode, file });
  });

  app.patch('/v1/filesystem/*', async (c) => {
    const actor = c.get('actor');
    const fromPath = decodeURIComponent(c.req.path.replace(/^\/v1\/filesystem\/?/, ''));
    const body = (await c.req.json().catch(() => ({}))) as { to_path?: string };
    if (!body.to_path) throw new CrmDomainError(422, 'INVALID_REQUEST', 'to_path is required');
    const file = await v23.moveFilesystemFile(actor, fromPath, body.to_path);
    return c.json({ ok: true, file });
  });

  app.delete('/v1/filesystem/*', async (c) => {
    const actor = c.get('actor');
    const rawPath = decodeURIComponent(c.req.path.replace(/^\/v1\/filesystem\/?/, ''));
    const out = await v23.deleteFilesystemFile(actor, rawPath);
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/meetings/prep', async (c) => {
    const actor = c.get('actor');
    const preps = await v23.listMeetingPreps(actor, {
      object_slug: c.req.query('object_slug') || undefined,
      record_id: c.req.query('record_id') || undefined,
      booking_id: c.req.query('booking_id') || undefined,
    });
    return c.json({
      ok: true,
      preps: preps.map((p) => ({ ...p, sources: p.kb_sources_json })),
    });
  });

  app.post('/v1/meetings/prep', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      object_slug?: string;
      record_id?: string;
      booking_id?: string;
      title?: string;
    };
    const out = await generateMeetingPrepForActor(appCtx, actor, {
      object_slug: String(body.object_slug ?? 'deal'),
      record_id: String(body.record_id ?? ''),
      booking_id: body.booking_id,
      title: body.title,
    });
    return c.json({ ok: true, ...out }, 201);
  });

  app.patch('/v1/meetings/prep/:id/correction', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { correction?: string; section?: string };
    const text = String(body.correction ?? '').trim();
    if (!text) throw new CrmDomainError(422, 'INVALID_REQUEST', 'correction is required');
    const prep = await v23.saveMeetingPrepCorrection(actor, c.req.param('id'), {
      text,
      section: body.section ?? null,
    });
    return c.json({ ok: true, prep: { ...prep, sources: prep.kb_sources_json } });
  });
}
