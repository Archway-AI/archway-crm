import { approvalCard, slackDecision } from './slack-decision.js';
import { unavailableTrackingLink } from './docs-html.js';
import type { Context, Hono } from 'hono';
import {
  applyFieldBackfillJobSchema,
  applyReadFieldMask,
  askRequestV24Schema,
  assertFieldWriteAllowed,
  assertObjectAccess,
  clipperUpsertRequestSchema,
  collectFilterFields,
  createFieldBackfillJobSchema,
  enrichBatchRequestSchema,
  enrichmentPolicyUpsertSchema,
  formatCanonicalMoney,
  getObjectRule,
  mailboxLimitsUpdateSchema,
  matchesRowScope,
  RbacDeniedError,
  recordLayoutUpsertSchema,
  reindexEmbeddingsRequestSchema,
  reportDashboardUpsertSchema,
  scimTokenCreateSchema,
  scimUserUpsertSchema,
  slackConnectionUpsertSchema,
  slackNotifyRequestSchema,
  ssoProviderUpsertSchema,
  teamUpsertSchema,
  territoryRuleUpsertSchema,
  viewColumnsConfigSchema,
  type EffectiveRolePolicy,
} from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import {
  CrmDomainError,
  CrmRepository,
  CrmV17Repository,
  CrmV23Repository,
  CrmV24Repository,
  CrmWave6Repository,
  type ActorContext,
} from '@archwayai/crm-db';
import {
  applyFieldBackfillProposals,
  applyScimPatchOperations,
  buildDealAlertSlackBlocks,
  buildMeetingPrepSlackBlocks,
  CRM_CONNECTOR_CATALOG,
  deriveOrgSlackSigningSecret,
  dispatchSlackMessage,
  embedTexts,
  enrichRecordWithOrgPolicy,
  evaluateTerritoryRules,
  formatScimGroupResource,
  formatScimListResponse,
  formatScimUserResource,
  indexOrgSemanticCorpus,
  parseSlackInteractionPayload,
  postSlackResponseUrlUpdate,
  recomputeOrgRelationshipScores,
  resolveSlackSecretRef,
  runAskV24,
  runBatchEnrichment,
  runFieldBackfillJob,
  streamAskV24Events,
  TRANSPARENT_GIF_1X1,
  validateRedirectTargetUrl,
  validateSsoProviderUrls,
  verifySlackSignature,
  verifyTrackingToken,
  type AskRevenueContextSnapshot,
  type CrmAiClient,
  type CrmWorkerDeps,
  type SlackResponseUrlUpdateResult,
} from '@archwayai/crm-workers';
import { storeClip } from './clipper.js';

export interface V24RouteDeps {
  repo: CrmRepository;
  rbacRepo?: CrmRepository;
  v17: CrmV17Repository;
  v23: CrmV23Repository;
  v24: CrmV24Repository;
  wave6: CrmWave6Repository;
  workerDeps: CrmWorkerDeps;
  aiClient?: CrmAiClient;
  publicBaseUrl: string;
  appBaseUrl: string;
  trackingSecret: string;
  slackMasterSigningSecret: string;
  slackFetch?: typeof fetch;
  slackResponseTimeoutMs?: number;
  buildAskSnapshot: (
    ctx: ActorContext,
    input: { question: string; route_context?: string; record_object_slug?: string; record_id?: string },
  ) => Promise<AskRevenueContextSnapshot>;
  emitEvent: (orgId: string, eventType: string, payload: Record<string, unknown>) => Promise<void>;
}

const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function assertHumanAdmin(actor: ActorContext, action: string): void {
  if (actor.role !== 'admin' || actor.agentPrincipal) {
    throw new CrmDomainError(403, 'FORBIDDEN', `Only human admins can ${action}`);
  }
}

function assertNotReadOnly(actor: ActorContext, action: string): void {
  if (actor.role === 'read_only') {
    throw new CrmDomainError(403, 'FORBIDDEN', `Read-only role cannot ${action}`);
  }
}

function assertAllowedEnvRefPrefix(
  ref: string | null | undefined,
  allowedPrefix: string,
  fieldLabel: string,
): void {
  if (!ref || !ref.startsWith('env:')) return;
  const varName = ref.slice(4).trim();
  if (!varName.startsWith(allowedPrefix)) {
    throw new CrmDomainError(
      422,
      'DISALLOWED_SECRET_REF',
      `${fieldLabel} env references must start with env:${allowedPrefix}`,
    );
  }
}

function assertScimAuthorized(
  actor: ActorContext,
  scimScopes: string[] | undefined,
  requiredScope: 'users:read' | 'users:write' | 'groups:read' | 'groups:write',
): void {
  if (actor.agentPrincipal) {
    throw new CrmDomainError(403, 'AGENT_ADMIN_FORBIDDEN', 'Agent principals cannot access SCIM endpoints');
  }
  if (scimScopes) {
    if (!scimScopes.includes(requiredScope)) {
      throw new CrmDomainError(403, 'SCIM_SCOPE_FORBIDDEN', `SCIM token lacks required scope '${requiredScope}'`);
    }
    return;
  }
  if (actor.role !== 'admin') {
    throw new CrmDomainError(403, 'FORBIDDEN', 'Human admin or scoped SCIM token required');
  }
}

export function registerV24Routes(
  app: Hono<{ Variables: { actor: ActorContext; scimScopes?: string[] } }>,
  deps: V24RouteDeps,
): void {
  const { repo, v17, v23, v24, wave6, workerDeps, aiClient } = deps;

  const resolvePolicy = (actor: ActorContext): Promise<EffectiveRolePolicy> =>
    v17.getEffectivePolicyForActor(actor);

  const filterSemanticForPolicy = (
    policy: EffectiveRolePolicy,
    hits: Awaited<ReturnType<CrmV24Repository['searchSemanticEmbeddings']>>,
  ) =>
    hits.filter((h) => {
      if (h.object_slug === 'workspace_file') return true;
      const rule = getObjectRule(policy, h.object_slug);
      return rule.object_access.read && rule.row_scope === 'all' && rule.hidden_fields.length === 0;
    });

  const filterBackfillJobsForActor = (
    actor: ActorContext,
    policy: EffectiveRolePolicy,
    jobs: Awaited<ReturnType<CrmV24Repository['listFieldBackfillJobs']>>,
  ) => {
    const isHumanAdmin = actor.role === 'admin' && !actor.agentPrincipal;
    return jobs.filter((job) => {
      if (!isHumanAdmin && job.created_by !== actor.actorId) return false;
      return getObjectRule(policy, job.object_slug).object_access.read;
    });
  };

  // =========================================================================
  // 1. MULTI-TURN STREAMING ASK & ACT WORKSPACE + SCHEMA EVOLUTION + BACKFILL
  // =========================================================================

  app.get('/v1/ask/bootstrap', async (c) => {
    const actor = c.get('actor');
    const threadId = c.req.query('thread_id') || undefined;
    const [threads, rawBackfillJobs, embeddingStats, policy] = await Promise.all([
      v24.listAskThreads(actor, 30),
      v24.listFieldBackfillJobs(actor, 15),
      v24.getEmbeddingStats(actor).catch(() => ({
        total_chunks: 0,
        by_kind: {},
        models: [],
        last_indexed_at: null,
      })),
      resolvePolicy(actor),
    ]);
    const backfillJobs = filterBackfillJobsForActor(actor, policy, rawBackfillJobs);
    const activeThreadId = threadId ?? threads[0]?.id ?? null;
    const activeThread = activeThreadId ? await v24.getAskThreadWithTurns(actor, activeThreadId) : null;
    return c.json({
      ok: true,
      threads,
      active_thread: activeThread,
      backfill_jobs: backfillJobs,
      embedding_stats: embeddingStats,
    });
  });

  app.get('/v1/agent/ask/threads', async (c) => {
    const actor = c.get('actor');
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 25;
    const threads = await v24.listAskThreads(actor, limit);
    return c.json({ ok: true, threads });
  });

  app.get('/v1/agent/ask/threads/:threadId', async (c) => {
    const actor = c.get('actor');
    const out = await v24.getAskThreadWithTurns(actor, c.req.param('threadId'));
    if (!out) throw new CrmDomainError(404, 'ASK_THREAD_NOT_FOUND', 'Ask thread not found');
    return c.json({ ok: true, ...out });
  });

  app.delete('/v1/agent/ask/threads/:threadId', async (c) => {
    const actor = c.get('actor');
    const deleted = await v24.deleteAskThread(actor, c.req.param('threadId'));
    return c.json({ ok: true, deleted });
  });

  const executeAskV24 = async (actor: ActorContext, rawBody: unknown) => {
    const parsed = askRequestV24Schema.parse(rawBody);
    const startedAt = performance.now();
    const [snapshot, existingThread, policy] = await Promise.all([
      deps.buildAskSnapshot(actor, {
        question: parsed.question,
        route_context: parsed.route_context,
        record_object_slug: parsed.record_object_slug,
        record_id: parsed.record_id,
      }),
      parsed.thread_id ? v24.getAskThreadWithTurns(actor, parsed.thread_id) : Promise.resolve(null),
      resolvePolicy(actor),
    ]);
    const priorTurns = (existingThread?.turns ?? []).map((t) => ({
      question: t.question,
      answer_markdown: t.answer_markdown,
    }));

    const allowedCompanyIds = new Set(snapshot.companies.map((r) => String(r.id)));
    const allowedPersonIds = new Set(snapshot.people.map((r) => String(r.id)));
    const result = await runAskV24(
      {
        pool: repo.pool,
        aiClient,
        filterSemanticHits: (hits) => filterSemanticForPolicy(policy, hits),
        filterRelationships: (scores) =>
          scores.filter((s) => {
            const rule = getObjectRule(policy, s.object_slug);
            if (!rule.object_access.read) return false;
            if (rule.row_scope === 'all') return true;
            return s.object_slug === 'company' ? allowedCompanyIds.has(s.record_id) : allowedPersonIds.has(s.record_id);
          }),
      },
      actor,
      {
        question: parsed.question,
        thread_id: parsed.thread_id,
        route_context: parsed.route_context ?? '/ask',
        record_object_slug: parsed.record_object_slug,
        record_id: parsed.record_id,
        snapshot,
        priorTurns,
        enableTools: parsed.enable_tools,
      },
    );

    const saved = await v24.createOrAppendAskTurn(actor, {
      thread_id: parsed.thread_id,
      question: parsed.question,
      route_context: parsed.route_context ?? '/ask',
      record_object_slug: parsed.record_object_slug,
      record_id: parsed.record_id,
      answer_markdown: result.answer_markdown,
      citations: result.citations,
      proposed_actions: result.proposed_actions,
      tool_calls: result.tool_calls,
      artifacts: result.artifacts,
      schema_proposals: result.schema_proposals,
      ai_provider: result.ai_meta.provider,
      ai_model: result.ai_meta.model,
      latency_ms: Math.round(performance.now() - startedAt),
    });

    return { result, thread: saved.thread, turn: saved.turn };
  };

  app.post('/v1/agent/ask/v2', async (c) => {
    const actor = c.get('actor');
    const body = await c.req.json().catch(() => ({}));
    const { result, thread, turn } = await executeAskV24(actor, body);
    return c.json({
      ok: true,
      session_id: turn.id,
      thread,
      turn,
      ...result,
    });
  });

  app.post('/v1/agent/ask/stream', async (c) => {
    const actor = c.get('actor');
    const body = await c.req.json().catch(() => ({}));
    const { result, thread, turn } = await executeAskV24(actor, body);
    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          controller.enqueue(
            encoder.encode(
              `event: thread\ndata: ${JSON.stringify({ thread, session_id: turn.id, turn_index: turn.turn_index })}\n\n`,
            ),
          );
          for await (const ev of streamAskV24Events(result)) {
            controller.enqueue(encoder.encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
          }
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  });

  app.post('/v1/agent/ask/apply-schema', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'apply chat-proposed schema fields');
    const body = (await c.req.json().catch(() => ({}))) as {
      object_slug?: string;
      field_slug?: string;
      label?: string;
      field_type?: string;
      options?: string[];
      run_backfill?: boolean;
      backfill_prompt?: string;
    };
    const objectSlug = String(body.object_slug ?? '').trim();
    const fieldSlug = String(body.field_slug ?? '').trim();
    const label = String(body.label ?? fieldSlug).trim();
    const fieldType = String(body.field_type ?? 'text').trim();
    if (!/^[a-z][a-z0-9_]{1,62}$/.test(objectSlug) || !/^[a-z][a-z0-9_]{0,62}$/.test(fieldSlug)) {
      throw new CrmDomainError(422, 'INVALID_SCHEMA_FIELD', 'Valid object_slug and field_slug are required');
    }

    const current = await repo.getLatestConfig(actor.orgId);
    if (!current) {
      throw new CrmDomainError(404, 'CONFIG_NOT_FOUND', 'Workspace config pack is not initialized');
    }
    const pack = structuredClone(current.pack) as {
      resources?: { objects?: Array<Record<string, unknown>> };
    };
    if (!pack.resources) pack.resources = {};
    const objects = Array.isArray(pack.resources.objects) ? pack.resources.objects : [];
    pack.resources.objects = objects;
    let targetObj = objects.find((o) => o.slug === objectSlug);
    const standardNames: Record<string, { singular: string; plural: string }> = {
      company: { singular: 'Company', plural: 'Companies' },
      person: { singular: 'Person', plural: 'People' },
      deal: { singular: 'Deal', plural: 'Deals' },
    };
    if (!targetObj) {
      const std = standardNames[objectSlug];
      if (!std) {
        throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Object '${objectSlug}' does not exist in workspace config`);
      }
      targetObj = {
        slug: objectSlug,
        singular_name: std.singular,
        plural_name: std.plural,
        kind: 'standard',
        fields: [],
        validation_rules: [],
      };
      objects.push(targetObj);
    }
    const fields = Array.isArray(targetObj.fields) ? (targetObj.fields as Array<Record<string, unknown>>) : [];
    const alreadyExists = fields.some((f) => f.slug === fieldSlug);
    if (!alreadyExists) {
      fields.push({
        slug: fieldSlug,
        label,
        field_type: fieldType,
        is_required: false,
        is_unique: false,
        is_indexed: true,
        pii_class: 'none',
        ...(Array.isArray(body.options) && body.options.length > 0 ? { options: body.options } : {}),
      });
      targetObj.fields = fields;
    }

    delete (pack as Record<string, unknown>).content_sha256;
    const applied = alreadyExists
      ? { revision: current.revision, planHash: current.content_sha256, already_exists: true }
      : { ...(await repo.applyConfigPack(actor, pack, { dryRun: false })), already_exists: false };

    let backfillJob = null;
    if (body.run_backfill) {
      backfillJob = await runFieldBackfillJob(
        { pool: repo.pool, repo, v24, aiClient },
        actor,
        {
          object_slug: objectSlug,
          field_slug: fieldSlug,
          prompt: body.backfill_prompt || `Extract ${label} from emails, transcripts, and notes`,
          mode: 'propose',
          max_records: 50,
        },
      );
    }

    await deps.emitEvent(actor.orgId, 'crm_schema_evolved', {
      object_slug: objectSlug,
      field_slug: fieldSlug,
      already_exists: alreadyExists,
      backfill_job_id: backfillJob?.id ?? null,
    });

    return c.json({ ok: true, object_slug: objectSlug, field_slug: fieldSlug, applied, backfill_job: backfillJob }, 201);
  });

  app.get('/v1/agents/backfill-jobs', async (c) => {
    const actor = c.get('actor');
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 25;
    const [rawJobs, policy] = await Promise.all([v24.listFieldBackfillJobs(actor, limit), resolvePolicy(actor)]);
    const jobs = filterBackfillJobsForActor(actor, policy, rawJobs);
    return c.json({ ok: true, jobs });
  });

  app.get('/v1/agents/backfill-jobs/:id', async (c) => {
    const actor = c.get('actor');
    const [job, policy] = await Promise.all([
      v24.getFieldBackfillJob(actor, c.req.param('id')),
      resolvePolicy(actor),
    ]);
    if (!job || filterBackfillJobsForActor(actor, policy, [job]).length === 0) {
      throw new CrmDomainError(404, 'BACKFILL_JOB_NOT_FOUND', 'Field backfill job not found');
    }
    return c.json({ ok: true, job });
  });

  app.post('/v1/agents/backfill-field', async (c) => {
    const actor = c.get('actor');
    assertNotReadOnly(actor, 'run AI field backfills');
    const parsed = createFieldBackfillJobSchema.parse(await c.req.json().catch(() => ({})));
    const policy = await resolvePolicy(actor);
    assertObjectAccess(policy, parsed.object_slug, parsed.mode === 'apply' ? 'update' : 'read');
    assertFieldWriteAllowed({ [parsed.field_slug]: '' }, policy, parsed.object_slug);
    const hidden = new Set(getObjectRule(policy, parsed.object_slug).hidden_fields);
    const filterFields = collectFilterFields(parsed.filter_ast as Parameters<typeof collectFilterFields>[0]);
    const blockedFilter = filterFields.filter((f) => hidden.has(f));
    if (blockedFilter.length > 0) {
      throw new CrmDomainError(403, 'RBAC_FIELD_FORBIDDEN', `Role policy hides filter fields: ${blockedFilter.join(', ')}`);
    }
    const job = await runFieldBackfillJob(
      {
        pool: repo.pool,
        repo,
        v24,
        aiClient,
        filterRecord: (record) => {
          if (!matchesRowScope(record, policy, parsed.object_slug, actor.actorId, actor.teamIds ?? [])) return null;
          return applyReadFieldMask(record, policy, parsed.object_slug);
        },
      },
      actor,
      parsed,
    );
    return c.json({ ok: true, job }, 201);
  });

  app.post('/v1/agents/backfill-jobs/:id/apply', async (c) => {
    const actor = c.get('actor');
    assertNotReadOnly(actor, 'apply AI field backfill proposals');
    const parsed = applyFieldBackfillJobSchema.parse(await c.req.json().catch(() => ({})));
    const [existingJob, policy] = await Promise.all([
      v24.getFieldBackfillJob(actor, c.req.param('id')),
      resolvePolicy(actor),
    ]);
    if (!existingJob || filterBackfillJobsForActor(actor, policy, [existingJob]).length === 0) {
      throw new CrmDomainError(404, 'BACKFILL_JOB_NOT_FOUND', 'Field backfill job not found');
    }
    assertObjectAccess(policy, existingJob.object_slug, 'update');
    assertFieldWriteAllowed({ [existingJob.field_slug]: '' }, policy, existingJob.object_slug);
    const job = await applyFieldBackfillProposals(
      {
        repo,
        v24,
        assertRecordWritable: (record) => {
          if (!matchesRowScope(record, policy, existingJob.object_slug, actor.actorId, actor.teamIds ?? [])) {
            throw new CrmDomainError(403, 'RBAC_ROW_FORBIDDEN', 'Role policy restricts updating this record');
          }
        },
      },
      actor,
      c.req.param('id'),
      parsed,
    );
    return c.json({ ok: true, job });
  });

  // =========================================================================
  // 2. DENSE SEMANTIC EMBEDDINGS & CONVERSATION RECALL
  // =========================================================================

  app.get('/v1/search/embeddings/stats', async (c) => {
    const actor = c.get('actor');
    const stats = await v24.getEmbeddingStats(actor);
    return c.json({ ok: true, stats });
  });

  app.post('/v1/search/embeddings/reindex', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'reindex semantic embeddings');
    const parsed = reindexEmbeddingsRequestSchema.parse(await c.req.json().catch(() => ({})));
    const out = await indexOrgSemanticCorpus(repo.pool, actor, {
      sourceKinds: parsed.source_kinds,
      limit: parsed.limit,
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/search/semantic', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      query?: string;
      source_kinds?: string[];
      object_slug?: string;
      limit?: number;
    };
    const query = String(body.query ?? '').trim();
    if (!query) throw new CrmDomainError(422, 'INVALID_REQUEST', 'query is required');
    const [embedded, policy] = await Promise.all([embedTexts([query]), resolvePolicy(actor)]);
    if (body.object_slug) {
      assertObjectAccess(policy, body.object_slug, 'read');
    }
    const rawHits = await v24.searchSemanticEmbeddings(actor, embedded.vectors[0]!, {
      sourceKinds: Array.isArray(body.source_kinds) ? body.source_kinds : undefined,
      objectSlug: body.object_slug,
      limit: body.limit ?? 15,
    });
    const hits = filterSemanticForPolicy(policy, rawHits);
    return c.json({
      ok: true,
      query,
      embedding_model: embedded.model,
      dimensions: embedded.dimensions,
      used_api: embedded.usedApi,
      hits,
    });
  });

  // =========================================================================
  // 3. NATIVE SLACK CONNECTOR & INTERACTIVE BLOCK KIT CALLBACKS
  // =========================================================================

  app.get('/v1/integrations/slack', async (c) => {
    const actor = c.get('actor');
    const [connection, deliveries] = await Promise.all([
      v24.getSlackConnection(actor),
      v24.listSlackDeliveries(actor, 20),
    ]);
    return c.json({
      ok: true,
      connection,
      deliveries,
      interaction_webhook_url: `${deps.publicBaseUrl}/v1/public/slack/interactions/${encodeURIComponent(actor.orgId)}`,
    });
  });

  app.put('/v1/integrations/slack', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'configure Slack integration');
    const parsed = slackConnectionUpsertSchema.parse(await c.req.json().catch(() => ({})));
    assertAllowedEnvRefPrefix(parsed.bot_credential_ref, 'CRM_SLACK_', 'bot_credential_ref');
    assertAllowedEnvRefPrefix(parsed.signing_secret_ref, 'CRM_SLACK_', 'signing_secret_ref');
    assertAllowedEnvRefPrefix(parsed.webhook_url_ref, 'CRM_SLACK_', 'webhook_url_ref');
    const connection = await v24.upsertSlackConnection(actor, parsed);
    return c.json({
      ok: true,
      connection,
      interaction_webhook_url: `${deps.publicBaseUrl}/v1/public/slack/interactions/${encodeURIComponent(actor.orgId)}`,
    });
  });

  app.delete('/v1/integrations/slack', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'remove Slack integration');
    const deleted = await v24.deleteSlackConnection(actor);
    return c.json({ ok: true, deleted });
  });

  app.get('/v1/integrations/slack/deliveries', async (c) => {
    const actor = c.get('actor');
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 30;
    const deliveries = await v24.listSlackDeliveries(actor, limit);
    return c.json({ ok: true, deliveries });
  });

  app.post('/v1/integrations/slack/notify', async (c) => {
    const actor = c.get('actor');
    assertNotReadOnly(actor, 'dispatch Slack notifications');
    const parsed = slackNotifyRequestSchema.parse(await c.req.json().catch(() => ({})));
    let blocks: Record<string, unknown>[];
    let text = `${parsed.headline} — ${parsed.body_markdown.slice(0, 180)}`;
    if (parsed.event_kind === 'approval_card' && parsed.proposal_id) {
      const proposal = await wave6.getAgentProposal(actor, parsed.proposal_id);
      const authHeadline = String(proposal.headline ?? parsed.headline);
      const authRationale = String(proposal.rationale ?? parsed.body_markdown);
      text = `${authHeadline} — ${authRationale.slice(0, 180)}`;
      blocks = approvalCard({
        id: String(proposal.id),
        headline: authHeadline,
        payload_json: proposal.payload_json,
        action_kind: proposal.kind === 'quote_revision' ? 'quote_revision' : undefined,
        rationale: authRationale,
        object_slug: proposal.object_slug ? String(proposal.object_slug) : parsed.related_object_slug,
        record_id: proposal.record_id ? String(proposal.record_id) : parsed.related_record_id,
        appBaseUrl: deps.appBaseUrl,
      });
    } else {
      blocks = buildDealAlertSlackBlocks({
        headline: parsed.headline,
        body_markdown: parsed.body_markdown,
        object_slug: parsed.related_object_slug,
        record_id: parsed.related_record_id,
        appBaseUrl: deps.appBaseUrl,
      });
    }

    const delivery = await dispatchSlackMessage(
      { v24, appBaseUrl: deps.appBaseUrl },
      actor,
      {
        event_kind: parsed.event_kind,
        channel_id: parsed.channel_id,
        text,
        blocks,
        related_object_slug: parsed.related_object_slug,
        related_record_id: parsed.related_record_id,
        dedupe_key: parsed.dedupe_key,
      },
    );
    return c.json({ ok: true, delivery }, 201);
  });

  app.post('/v1/integrations/slack/meeting-prep/:prepId/send', async (c) => {
    const actor = c.get('actor');
    assertNotReadOnly(actor, 'send Meeting Prep briefs to Slack');
    const prepId = c.req.param('prepId');
    const preps = await v23.listMeetingPreps(actor, {});
    const prep = preps.find((p) => p.id === prepId);
    if (!prep) throw new CrmDomainError(404, 'MEETING_PREP_NOT_FOUND', 'Meeting Prep brief not found');
    const blocks = buildMeetingPrepSlackBlocks({
      id: prep.id,
      title: prep.title,
      summary: prep.brief_markdown,
      talking_points: Array.isArray(prep.talking_points_json) ? prep.talking_points_json.map(String) : [],
      risk_flags: Array.isArray(prep.risk_flags_json) ? prep.risk_flags_json.map(String) : [],
      object_slug: prep.object_slug,
      record_id: prep.record_id,
      appBaseUrl: deps.appBaseUrl,
    });
    const delivery = await dispatchSlackMessage(
      { v24, appBaseUrl: deps.appBaseUrl },
      actor,
      {
        event_kind: 'meeting_prep',
        text: `Meeting Prep: ${prep.title}`,
        blocks,
        related_object_slug: prep.object_slug,
        related_record_id: prep.record_id,
        dedupe_key: `meeting_prep:${prep.id}`,
      },
    );
    return c.json({ ok: true, delivery }, 201);
  });

  app.post('/v1/public/slack/interactions/:orgId', async (c) => {
    const orgId = c.req.param('orgId');
    if (!ORG_ID_RE.test(orgId)) {
      return c.json({ ok: false, error: { code: 'INVALID_ORG_ID', message: 'Invalid orgId' } }, 400);
    }
    const rawBody = await c.req.text();
    const systemActor: ActorContext = {
      orgId,
      actorId: 'slack_callback',
      actorKind: 'sync',
      sourceKind: 'sync',
      role: 'admin',
      teamIds: [],
    };
    const conn = await v24.getSlackConnection(systemActor);
    if (!conn || !conn.enabled) {
      return c.json({ ok: false, error: { code: 'SLACK_NOT_ENABLED', message: 'Slack integration is not enabled for this org' } }, 403);
    }
    let signingSecret: string;
    const envSlackSigningSecret = process.env.CRM_SLACK_SIGNING_SECRET?.trim() ?? '';
    if (conn.signing_secret_ref) {
      const resolved = resolveSlackSecretRef(conn.signing_secret_ref);
      if (!resolved) {
        return c.json({ ok: false, error: { code: 'SLACK_SECRET_UNRESOLVED', message: 'Configured Slack signing secret ref could not be resolved' } }, 401);
      }
      signingSecret = resolved;
    } else if (envSlackSigningSecret) {
      signingSecret = envSlackSigningSecret;
    } else if (process.env.NODE_ENV === 'production') {
      return c.json(
        {
          ok: false,
          error: {
            code: 'SLACK_SIGNING_SECRET_NOT_CONFIGURED',
            message: 'Configure CRM_SLACK_SIGNING_SECRET or an org signing_secret_ref (env:CRM_SLACK_*) to verify Slack callbacks in production',
          },
        },
        503,
      );
    } else {
      signingSecret = deriveOrgSlackSigningSecret(deps.slackMasterSigningSecret, orgId);
    }
    const tsHeader = c.req.header('x-slack-request-timestamp');
    const sigHeader = c.req.header('x-slack-signature');
    const verified = verifySlackSignature({
      rawBody,
      timestampHeader: tsHeader,
      signatureHeader: sigHeader,
      signingSecret,
    });
    if (!verified.valid) {
      return c.json({ ok: false, error: { code: 'INVALID_SLACK_SIGNATURE', message: verified.reason ?? 'Invalid signature' } }, 401);
    }

    const parsed = parseSlackInteractionPayload(rawBody);
    if (conn.team_id && parsed.team_id !== conn.team_id) {
      return c.json({ ok: false, error: { code: 'SLACK_TEAM_MISMATCH', message: 'Slack workspace team_id does not match org configuration' } }, 401);
    }

    const replayKey = `slack_cb:${sha256Hex(`${tsHeader ?? ''}:${sigHeader ?? ''}`).slice(0, 32)}`;
    const claimed = await v24.claimSlackDeliveryDedupeKey(systemActor, {
      event_kind: 'interaction_callback',
      channel_id: parsed.channel_id ?? 'interactive',
      message_ts: parsed.message_ts,
      dedupe_key: replayKey,
      payload: { interaction: parsed },
      status: 'queued',
    });
    if (!claimed) {
      return c.json({ ok: true, replace_original: false, text: 'Duplicate Slack interaction ignored.' });
    }

    let decisionResult: Record<string, unknown> | null = null;
    let card: ReturnType<typeof slackDecision> | undefined;
    let decisionError: string | null = null;
    let responseUrlUpdate: SlackResponseUrlUpdateResult = {
      attempted: false,
      ok: false,
      status: 'skipped_no_url',
    };

    const deliverResponseUrlCard = async (
      decisionCard: ReturnType<typeof slackDecision>,
    ): Promise<SlackResponseUrlUpdateResult> =>
      postSlackResponseUrlUpdate({
        responseUrl: parsed.response_url,
        payload: {
          replace_original: decisionCard.replace_original,
          text: decisionCard.text,
          blocks: decisionCard.blocks,
        },
        fetchImpl: deps.slackFetch,
        timeoutMs: deps.slackResponseTimeoutMs,
      });

    if (parsed.proposal_decision) {
      const decActor: ActorContext = {
        orgId,
        actorId: parsed.slack_user_id ? `slack:${parsed.slack_user_id}` : 'slack_approver',
        actorKind: 'person',
        sourceKind: 'api',
        role: 'rep',
        teamIds: [],
      };
      const existingProposal = await wave6.getAgentProposal(decActor, parsed.proposal_decision.proposal_id);
      const decPolicy = await resolvePolicy(decActor);
      assertObjectAccess(decPolicy, String(existingProposal.object_slug ?? 'deal'), 'update');
      if (String(existingProposal.status) !== 'pending') {
        const existingCard = slackDecision(existingProposal, deps.appBaseUrl);
        responseUrlUpdate = await deliverResponseUrlCard(existingCard);
        await v24.recordSlackDelivery(systemActor, {
          event_kind: 'interaction_callback',
          channel_id: parsed.channel_id ?? 'interactive',
          message_ts: parsed.message_ts,
          dedupe_key: replayKey,
          payload: {
            interaction: parsed,
            decision: existingProposal,
            outcome_state: existingCard.outcome_state,
            response_url_update: responseUrlUpdate,
          },
          status: 'acked',
        });
        return c.json({
          ok: true,
          ...existingCard,
          decision: existingProposal,
          response_url_update: responseUrlUpdate,
        });
      }
      try {
        const decided = await wave6.updateAgentProposalDecision(decActor, parsed.proposal_decision.proposal_id, {
          status: parsed.proposal_decision.decision === 'approved' ? 'approved' : 'declined',
          declineReason: parsed.proposal_decision.decision === 'rejected' ? 'Rejected via Slack' : null,
          activitySummary: `Decided via Slack by ${parsed.slack_user_name ?? parsed.slack_user_id ?? 'operator'}`,
        });
        decisionResult = decided as unknown as Record<string, unknown>;
        card = slackDecision(
          {
            ...existingProposal,
            ...decisionResult,
            status: decisionResult.status,
            decisionName: parsed.slack_user_name,
          },
          deps.appBaseUrl,
        );
      } catch (err) {
        if (err instanceof RbacDeniedError) throw err;
        decisionError = err instanceof Error ? err.message : String(err);
        card = slackDecision(
          {
            ...existingProposal,
            status: 'failed',
            failureReason: decisionError,
            decisionName: parsed.slack_user_name,
          },
          deps.appBaseUrl,
        );
      }
      responseUrlUpdate = await deliverResponseUrlCard(card);
    }

    await v24.recordSlackDelivery(systemActor, {
      event_kind: 'interaction_callback',
      channel_id: parsed.channel_id ?? 'interactive',
      message_ts: parsed.message_ts,
      dedupe_key: replayKey,
      payload: {
        interaction: parsed,
        decision: decisionResult,
        outcome_state: card?.outcome_state ?? null,
        response_url_update: responseUrlUpdate,
      },
      status: decisionError ? 'failed' : 'acked',
      ...(decisionError ? { error_message: decisionError.slice(0, 300) } : {}),
    });

    return c.json({
      ok: true,
      ...(card ?? { replace_original: false, text: 'Interaction acknowledged by Archway CRM.' }),
      decision: decisionResult,
      ...(decisionError ? { error: { code: 'PROPOSAL_DECISION_FAILED', message: decisionError } } : {}),
      response_url_update: responseUrlUpdate,
    });
  });

  // =========================================================================
  // 4. ALWAYS-ON ENRICHMENT POLICIES & BATCH ENRICHMENT
  // =========================================================================

  app.get('/v1/enrichment/policy', async (c) => {
    const actor = c.get('actor');
    const policy = await v24.getEnrichmentPolicy(actor);
    return c.json({ ok: true, policy });
  });

  app.put('/v1/enrichment/policy', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'update enrichment waterfall policy');
    const parsed = enrichmentPolicyUpsertSchema.parse(await c.req.json().catch(() => ({})));
    for (const [slug, cfg] of Object.entries(parsed.providers_config ?? {})) {
      if (cfg?.credential_ref) {
        assertAllowedEnvRefPrefix(cfg.credential_ref, 'CRM_ENRICH_', `${slug}.credential_ref`);
      }
    }
    const policy = await v24.upsertEnrichmentPolicy(actor, parsed);
    return c.json({ ok: true, policy });
  });

  app.post('/v1/objects/:slug/enrich-batch', async (c) => {
    const actor = c.get('actor');
    assertNotReadOnly(actor, 'run batch record enrichment');
    const slug = c.req.param('slug');
    const parsed = enrichBatchRequestSchema.parse(await c.req.json().catch(() => ({})));
    const policy = await resolvePolicy(actor);
    assertObjectAccess(policy, slug, parsed.apply_fields ? 'update' : 'read');
    if (getObjectRule(policy, slug).row_scope !== 'all') {
      const records = await Promise.all(parsed.record_ids.map((id) => repo.getRecord(actor, slug, id)));
      for (const { record } of records) {
        if (!matchesRowScope(record, policy, slug, actor.actorId, actor.teamIds ?? [])) {
          throw new CrmDomainError(
            403,
            'RBAC_ROW_FORBIDDEN',
            `Role policy restricts enriching '${slug}' record '${String(record.id)}'`,
          );
        }
      }
    }
    const out = await runBatchEnrichment(
      { ...workerDeps, v24 },
      actor,
      slug,
      parsed.record_ids,
      { applyFields: parsed.apply_fields, overwrite: parsed.overwrite },
    );
    return c.json({ ok: true, ...out });
  });

  // =========================================================================
  // 5. REAL-TIME RELATIONSHIP INTELLIGENCE & WARM-INTRO GRAPH
  // =========================================================================

  app.get('/v1/intelligence/relationships', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.query('object_slug');
    const validSlug =
      slug === 'company' || slug === 'person' || slug === 'deal' ? slug : undefined;
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 100;
    const [policy, rawScores] = await Promise.all([
      resolvePolicy(actor),
      v24.listRelationshipScores(actor, {
        object_slug: validSlug,
        limit,
      }),
    ]);
    if (validSlug) {
      assertObjectAccess(policy, validSlug, 'read');
    }
    const needCompanyScope = getObjectRule(policy, 'company').row_scope !== 'all';
    const needPersonScope = getObjectRule(policy, 'person').row_scope !== 'all';
    const needDealScope = getObjectRule(policy, 'deal').row_scope !== 'all';
    const [compRows, personRows, dealRows] = await Promise.all([
      needCompanyScope ? repo.queryRecords(actor, 'company', { limit: 200 }).catch(() => ({ rows: [] as Record<string, unknown>[] })) : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
      needPersonScope ? repo.queryRecords(actor, 'person', { limit: 200 }).catch(() => ({ rows: [] as Record<string, unknown>[] })) : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
      needDealScope ? repo.queryRecords(actor, 'deal', { limit: 200 }).catch(() => ({ rows: [] as Record<string, unknown>[] })) : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
    ]);
    const allowedCompanies = new Set(
      compRows.rows.filter((r) => matchesRowScope(r, policy, 'company', actor.actorId, actor.teamIds ?? [])).map((r) => String(r.id)),
    );
    const allowedPeople = new Set(
      personRows.rows.filter((r) => matchesRowScope(r, policy, 'person', actor.actorId, actor.teamIds ?? [])).map((r) => String(r.id)),
    );
    const allowedDeals = new Set(
      dealRows.rows.filter((r) => matchesRowScope(r, policy, 'deal', actor.actorId, actor.teamIds ?? [])).map((r) => String(r.id)),
    );
    const scores = rawScores.filter((s) => {
      const rule = getObjectRule(policy, s.object_slug);
      if (!rule.object_access.read) return false;
      if (rule.row_scope === 'all') return true;
      if (s.object_slug === 'company') return allowedCompanies.has(s.record_id);
      if (s.object_slug === 'deal') return allowedDeals.has(s.record_id);
      return allowedPeople.has(s.record_id);
    });
    return c.json({ ok: true, scores });
  });

  app.get('/v1/objects/:slug/records/:id/relationship', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    if (slug !== 'company' && slug !== 'person' && slug !== 'deal') {
      return c.json({ ok: true, relationship: null });
    }
    const policy = await resolvePolicy(actor);
    assertObjectAccess(policy, slug, 'read');
    if (getObjectRule(policy, slug).row_scope !== 'all') {
      const { record } = await repo.getRecord(actor, slug, id);
      if (!matchesRowScope(record, policy, slug, actor.actorId, actor.teamIds ?? [])) {
        throw new CrmDomainError(403, 'RBAC_ROW_FORBIDDEN', `Role policy restricts access to '${slug}' record '${id}'`);
      }
    }
    const relationship = await v24.getRelationshipScore(actor, slug, id);
    return c.json({ ok: true, relationship });
  });

  app.post('/v1/intelligence/relationships/recompute', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'recompute relationship intelligence');
    const out = await recomputeOrgRelationshipScores(repo.pool, v24, actor);
    return c.json({ ok: true, ...out });
  });

  // =========================================================================
  // 6. SPREADSHEET VIEW COLUMNS & RECORD 360 CUSTOM LAYOUTS
  // =========================================================================

  app.put('/v1/views/:slug/columns', async (c) => {
    const actor = c.get('actor');
    assertNotReadOnly(actor, 'update view column layout');
    const slug = c.req.param('slug');
    const [view, policy] = await Promise.all([v24.getViewMeta(actor, slug), resolvePolicy(actor)]);
    if (!view) throw new CrmDomainError(404, 'VIEW_NOT_FOUND', `View '${slug}' not found`);
    assertObjectAccess(policy, view.object_slug, 'read');
    if (view.visibility === 'workspace') {
      assertHumanAdmin(actor, 'update workspace-wide view column layouts');
    }
    const parsed = viewColumnsConfigSchema.parse(await c.req.json().catch(() => ({})));
    const hidden = new Set(getObjectRule(policy, view.object_slug).hidden_fields);
    if (hidden.size > 0) {
      const blocked = parsed.columns.map((col) => col.key).filter((k) => hidden.has(k));
      if (blocked.length > 0) {
        throw new RbacDeniedError(
          'RBAC_FIELD_FORBIDDEN',
          `Role policy hides columns: ${Array.from(new Set(blocked)).join(', ')}`,
          Array.from(new Set(blocked)),
        );
      }
    }
    const updated = await v24.updateViewColumnsConfig(actor, slug, parsed);
    if (!updated) throw new CrmDomainError(404, 'VIEW_NOT_FOUND', `View '${slug}' not found`);
    repo.invalidateOrgCache(actor.orgId);
    return c.json({ ok: true, slug, columns_config: parsed });
  });

  app.get('/v1/layouts/:objectSlug', async (c) => {
    const actor = c.get('actor');
    const layout = await v24.getRecordLayout(actor, c.req.param('objectSlug'));
    return c.json({ ok: true, object_slug: c.req.param('objectSlug'), layout: layout?.layout ?? null });
  });

  app.put('/v1/layouts/:objectSlug', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'customize org-wide Record 360 layouts');
    const parsed = recordLayoutUpsertSchema.parse(await c.req.json().catch(() => ({})));
    const saved = await v24.upsertRecordLayout(actor, c.req.param('objectSlug'), parsed);
    return c.json({ ok: true, ...saved });
  });

  // =========================================================================
  // 7. MULTI-DASHBOARD REPORTING & DIGEST DELIVERY
  // =========================================================================

  app.get('/v1/reports/dashboards', async (c) => {
    const actor = c.get('actor');
    const dashboards = await v24.listReportDashboards(actor);
    return c.json({ ok: true, dashboards });
  });

  app.post('/v1/reports/dashboards', async (c) => {
    const actor = c.get('actor');
    assertNotReadOnly(actor, 'manage report dashboards');
    const parsed = reportDashboardUpsertSchema.parse(await c.req.json().catch(() => ({})));
    const existing = await v24.getReportDashboard(actor, parsed.slug);
    if (existing && (actor.role !== 'admin' || actor.agentPrincipal) && existing.created_by !== actor.actorId) {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins or the dashboard creator can update this dashboard');
    }
    const dashboard = await v24.upsertReportDashboard(actor, parsed);
    return c.json({ ok: true, dashboard }, 201);
  });

  app.delete('/v1/reports/dashboards/:slug', async (c) => {
    const actor = c.get('actor');
    assertNotReadOnly(actor, 'delete report dashboards');
    const slug = c.req.param('slug');
    const existing = await v24.getReportDashboard(actor, slug);
    if (existing && (actor.role !== 'admin' || actor.agentPrincipal) && existing.created_by !== actor.actorId) {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins or the dashboard creator can delete this dashboard');
    }
    const deleted = await v24.deleteReportDashboard(actor, slug);
    return c.json({ ok: true, deleted });
  });

  const dashboardDigest = async (c: Context<{ Variables: { actor: ActorContext; scimScopes?: string[] } }>, slug: string) => {
    const actor = c.get('actor');
    assertNotReadOnly(actor, 'send report digests');
    const [dashboards, widgets] = await Promise.all([
      v24.listReportDashboards(actor),
      v17.listReportWidgets(actor),
    ]);
    const dash = dashboards.find((d) => d.slug === slug);
    if (!dash && slug !== 'overview') throw new CrmDomainError(404, 'DASHBOARD_NOT_FOUND', 'This dashboard is unavailable.');
    const matchingWidgets = widgets.filter((w) => ((w as unknown as { dashboard_slug?: string }).dashboard_slug ?? 'overview') === slug);
    const summaryLines: string[] = [];
    for (const w of matchingWidgets.slice(0, 8)) {
      const q = await v17
        .runCustomAnalyticsQuery(actor, {
          object_slug: w.object_slug,
          metric: w.metric,
          group_by: w.group_by,
          time_bucket: (w as unknown as { time_bucket?: 'day' | 'week' | 'month' | 'quarter' | null }).time_bucket ?? null,
          time_field: (w as unknown as { time_field?: 'created_at' | 'close_date' | 'updated_at' | null }).time_field ?? null,
          join_object: (w as unknown as { join_object?: 'company' | null }).join_object ?? null,
          join_field: (w as unknown as { join_field?: 'industry' | 'lifecycle_stage' | 'currency' | 'owner_id' | 'domain_norm' | null }).join_field ?? null,
          filter_json: w.filter_json,
          limit: 5,
        })
        .catch(() => null);
      const values = q?.rows.filter(row => Number.isFinite(row.value) && row.record_count > 0).map(row => {
        const label = [row.group_key, row.series_key].filter(Boolean).join(' · ').replace(/_/g, ' ');
        const currency = row.currencies?.length === 1 && /^[A-Z]{3}$/.test(row.currencies[0]!) ? row.currencies[0] : null;
        const value = w.metric.endsWith('_cents')
          ? currency ? formatCanonicalMoney(row.value, currency) : 'Currency unavailable'
          : w.metric === 'win_rate' ? `${row.value.toLocaleString('en', {maximumFractionDigits:1})}%`
            : row.value.toLocaleString('en');
        return label ? `${label} ${value}` : value;
      });
      summaryLines.push(`${w.title} · ${values?.length ? values.join(' / ') : 'Unavailable'}`);
    }
    const headline = `${dash?.name ?? 'Overview'} summary`;
    const bodyMd = summaryLines.length > 0 ? summaryLines.join('\n') : 'No saved widgets on this dashboard yet.';
    if (c.req.method !== 'POST' || c.req.query('preview') === '1') {
      return c.json({ok: true, previewOnly: true, preview: {headline, body: bodyMd}});
    }
    const submission = await c.req.json<{expected_preview?: {headline: string; body: string}}>().catch(() => null);
    if (submission?.expected_preview &&
        (submission.expected_preview.headline !== headline || submission.expected_preview.body !== bodyMd)) {
      throw new CrmDomainError(409, 'DIGEST_CHANGED', 'This summary changed. Review it again before sending.');
    }
    const delivery = await dispatchSlackMessage(
      { v24, appBaseUrl: deps.appBaseUrl },
      actor,
      {
        event_kind: 'digest',
        channel_id: dash?.digest_target ?? undefined,
        text: `${headline}: ${matchingWidgets.length} widgets summarized`,
        blocks: buildDealAlertSlackBlocks({ headline, body_markdown: bodyMd, appBaseUrl: deps.appBaseUrl }),
      },
    );
    if (dash && delivery.status === 'sent') await v24.markDashboardDigestSent(actor, slug);
    return c.json({ ok: true, dashboard_slug: slug, widget_count: matchingWidgets.length, delivery });
  };
  app.get('/v1/reports/dashboards/:slug/preview-digest', c => dashboardDigest(c, c.req.param('slug')));
  app.post('/v1/reports/dashboards/:slug/send-digest', c => dashboardDigest(c, c.req.param('slug')));

  // =========================================================================
  // 8. EMAIL ENGAGEMENT TRACKING, MAILBOX LIMITS & A/B STATS
  // =========================================================================

  app.patch('/v1/mailboxes/:id/limits', async (c) => {
    const actor = c.get('actor');
    assertNotReadOnly(actor, 'update mailbox send limits and tracking settings');
    const mailboxId = c.req.param('id');
    const ownerRow = await v24.getMailboxOwner(actor, mailboxId);
    if (!ownerRow) throw new CrmDomainError(404, 'MAILBOX_NOT_FOUND', 'Mailbox not found');
    if ((actor.role !== 'admin' || actor.agentPrincipal) && ownerRow.owner_id !== actor.actorId) {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins or the mailbox owner can update mailbox limits');
    }
    const parsed = mailboxLimitsUpdateSchema.parse(await c.req.json().catch(() => ({})));
    const mailbox = await v24.updateMailboxLimits(actor, mailboxId, parsed);
    if (!mailbox) throw new CrmDomainError(404, 'MAILBOX_NOT_FOUND', 'Mailbox not found');
    return c.json({ ok: true, mailbox });
  });

  app.get('/v1/mailboxes/:id/quota', async (c) => {
    const actor = c.get('actor');
    const quota = await v24.checkMailboxSendQuota(actor, c.req.param('id'));
    return c.json({ ok: true, quota });
  });

  app.get('/v1/email-tracking/stats', async (c) => {
    const actor = c.get('actor');
    const templateSlug = c.req.query('template_slug') || undefined;
    const stats = await v24.getEmailTrackingStats(actor, templateSlug);
    return c.json({ ok: true, stats });
  });

  app.post('/v1/email-tracking/events', async (c) => {
    const actor = c.get('actor');
    assertNotReadOnly(actor, 'record email tracking events');
    const body = (await c.req.json().catch(() => ({}))) as {
      message_ref?: string;
      cadence_run_id?: string;
      template_slug?: string;
      variant_key?: 'A' | 'B';
      object_slug?: string;
      record_id?: string;
      recipient_email?: string;
      event_type?: 'sent' | 'open' | 'click' | 'reply' | 'bounce' | 'unsubscribe';
      target_url?: string;
    };
    if (!body.message_ref || !body.event_type) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'message_ref and event_type are required');
    }
    const event = await v24.recordEmailTrackingEvent(actor, {
      message_ref: body.message_ref,
      cadence_run_id: body.cadence_run_id,
      template_slug: body.template_slug,
      variant_key: body.variant_key === 'B' ? 'B' : 'A',
      object_slug: body.object_slug,
      record_id: body.record_id,
      recipient_email: body.recipient_email,
      event_type: body.event_type,
      target_url: body.target_url,
    });
    return c.json({ ok: true, event }, 201);
  });

  app.get('/v1/public/track/open/:token', async (c) => {
    const token = c.req.param('token');
    const payload = verifyTrackingToken(token, deps.trackingSecret);
    if (payload && payload.kind === 'open' && ORG_ID_RE.test(payload.org_id)) {
      const sysActor: ActorContext = {
        orgId: payload.org_id,
        actorId: 'email_tracker',
        actorKind: 'sync',
        sourceKind: 'sync',
        role: 'admin',
        teamIds: [],
      };
      await v24
        .recordEmailTrackingEvent(sysActor, {
          message_ref: payload.message_ref,
          cadence_run_id: payload.cadence_run_id,
          template_slug: payload.template_slug,
          variant_key: payload.variant_key === 'B' ? 'B' : 'A',
          object_slug: payload.object_slug,
          record_id: payload.record_id,
          recipient_email: payload.recipient_email,
          event_type: 'open',
          user_agent: c.req.header('user-agent') ?? null,
        })
        .catch(() => null);
    }
    return new Response(new Uint8Array(TRANSPARENT_GIF_1X1), {
      status: 200,
      headers: {
        'Content-Type': 'image/gif',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        Pragma: 'no-cache',
      },
    });
  });

  app.get('/v1/public/track/click/:token', async (c) => {
    const token = c.req.param('token');
    const payload = verifyTrackingToken(token, deps.trackingSecret);
    if (!payload || payload.kind !== 'click' || !payload.target_url || !ORG_ID_RE.test(payload.org_id)) {
      if (c.req.header('accept')?.includes('text/html')) {
        c.header('Cache-Control', 'no-store');
        return c.html(unavailableTrackingLink(), 400);
      }
      return c.json({ ok: false, error: { code: 'INVALID_TRACKING_TOKEN', message: 'Invalid or expired tracking link' } }, 400);
    }
    const safeUrl = validateRedirectTargetUrl(payload.target_url);
    if (!safeUrl) {
      if (c.req.header('accept')?.includes('text/html')) {
        c.header('Cache-Control', 'no-store');
        return c.html(unavailableTrackingLink(), 400);
      }
      return c.json({ ok: false, error: { code: 'UNSAFE_REDIRECT_TARGET', message: 'Redirect target is not permitted' } }, 400);
    }
    const sysActor: ActorContext = {
      orgId: payload.org_id,
      actorId: 'email_tracker',
      actorKind: 'sync',
      sourceKind: 'sync',
      role: 'admin',
      teamIds: [],
    };
    await v24
      .recordEmailTrackingEvent(sysActor, {
        message_ref: payload.message_ref,
        cadence_run_id: payload.cadence_run_id,
        template_slug: payload.template_slug,
        variant_key: payload.variant_key === 'B' ? 'B' : 'A',
        object_slug: payload.object_slug,
        record_id: payload.record_id,
        recipient_email: payload.recipient_email,
        event_type: 'click',
        target_url: safeUrl,
        user_agent: c.req.header('user-agent') ?? null,
      })
      .catch(() => null);
    return new Response(null, {
      status: 302,
      headers: {
        Location: safeUrl,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
    });
  });

  // =========================================================================
  // 9. BROWSER CLIPPER UPSERT + ENRICH ENDPOINT
  // =========================================================================

  app.post('/v1/clipper/upsert', async (c) => {
    const actor = c.get('actor');
    assertNotReadOnly(actor, 'clip records from the browser extension');
    const parsed = clipperUpsertRequestSchema.parse(await c.req.json().catch(() => ({})));
    if (!parsed.company && !parsed.person) {
      throw new CrmDomainError(422, 'INVALID_CLIP', 'Clip payload must include at least a company or person');
    }

    const policy = await resolvePolicy(actor);
    if (parsed.company) {
      assertObjectAccess(policy, 'company', 'create');
      assertObjectAccess(policy, 'company', 'update');
      assertFieldWriteAllowed(parsed.company as unknown as Record<string, unknown>, policy, 'company');
    }
    if (parsed.person) {
      assertObjectAccess(policy, 'person', 'create');
      assertObjectAccess(policy, 'person', 'update');
      assertFieldWriteAllowed(parsed.person as unknown as Record<string, unknown>, policy, 'person');
    }
    if (parsed.note?.trim()) {
      assertObjectAccess(policy, 'activity', 'create');
    }

    const clipRepo = deps.rbacRepo ?? repo;
    const {
      company: rawCompanyRecord,
      person: rawPersonRecord,
      origin_bucket: lockedOriginBucket,
      origin_locked: originLocked,
      router: routerDecision,
    } = await storeClip(clipRepo, actor, parsed);
    const companyRecord = rawCompanyRecord ? applyReadFieldMask(rawCompanyRecord, policy, 'company') : rawCompanyRecord;
    const personRecord = rawPersonRecord ? applyReadFieldMask(rawPersonRecord, policy, 'person') : rawPersonRecord;
    let enrichment: Record<string, unknown> | null = null;
    if (parsed.auto_enrich) {
      const enrichTarget = companyRecord
        ? { slug: 'company', id: String(companyRecord.id) }
        : personRecord
          ? { slug: 'person', id: String(personRecord.id) }
          : null;
      if (enrichTarget) {
        enrichment = (await enrichRecordWithOrgPolicy(
          { ...workerDeps, repo: clipRepo, v24 },
          actor,
          enrichTarget.slug,
          enrichTarget.id,
          { apply_fields: true },
        ).catch(() => null)) as Record<string, unknown> | null;
      }
    }

    return c.json({
      ok: true,
      company: companyRecord,
      person: personRecord,
      enrichment,
      origin_bucket: lockedOriginBucket,
      origin_locked: originLocked,
      router: routerDecision,
    }, 201);
  });

  // =========================================================================
  // 10. ENTERPRISE ADMIN: TEAMS, TERRITORIES, SSO, SCIM 2.0 & CONNECTOR CATALOG
  // =========================================================================

  app.get('/v1/connectors/catalog', (c) => {
    return c.json({ ok: true, connectors: CRM_CONNECTOR_CATALOG });
  });

  app.get('/v1/admin/teams', async (c) => {
    const actor = c.get('actor');
    const teams = await v24.listTeams(actor);
    return c.json({ ok: true, teams });
  });

  app.post('/v1/admin/teams', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'manage sales teams');
    const parsed = teamUpsertSchema.parse(await c.req.json().catch(() => ({})));
    const team = await v24.upsertTeam(actor, parsed);
    return c.json({ ok: true, team }, 201);
  });

  app.delete('/v1/admin/teams/:slug', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'delete sales teams');
    const deleted = await v24.deleteTeam(actor, c.req.param('slug'));
    return c.json({ ok: true, deleted });
  });

  app.get('/v1/admin/territories', async (c) => {
    const actor = c.get('actor');
    const objectSlug = c.req.query('object_slug') || undefined;
    const rules = await v24.listTerritoryRules(actor, objectSlug);
    return c.json({ ok: true, rules });
  });

  app.post('/v1/admin/territories', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'manage territory assignment rules');
    const parsed = territoryRuleUpsertSchema.parse(await c.req.json().catch(() => ({})));
    const rule = await v24.upsertTerritoryRule(actor, parsed, c.req.query('create_only') === 'true');
    return c.json({ ok: true, rule }, 201);
  });

  app.delete('/v1/admin/territories/:slug', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'delete territory rules');
    const deleted = await v24.deleteTerritoryRule(actor, c.req.param('slug'));
    return c.json({ ok: true, deleted });
  });

  app.post('/v1/admin/territories/evaluate', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      object_slug?: 'company' | 'person' | 'deal';
      record?: Record<string, unknown>;
      commit_cursor?: boolean;
    };
    const rules = await v24.listTerritoryRules(actor, body.object_slug ?? 'company');
    const evaluation = evaluateTerritoryRules(rules, body.record ?? {});
    if (body.commit_cursor && evaluation.matched_rule && evaluation.next_round_robin_cursor !== null) {
      await v24.advanceTerritoryCursor(actor, evaluation.matched_rule.id, evaluation.next_round_robin_cursor);
    }
    return c.json({ ok: true, evaluation });
  });

  app.get('/v1/admin/sso', async (c) => {
    const actor = c.get('actor');
    const providers = await v24.listSsoProviders(actor);
    return c.json({ ok: true, providers });
  });

  app.post('/v1/admin/sso', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'configure SSO providers');
    const parsed = ssoProviderUpsertSchema.parse(await c.req.json().catch(() => ({})));
    const urlCheck = validateSsoProviderUrls({ issuer_url: parsed.issuer_url, sso_url: parsed.sso_url });
    if (!urlCheck.valid) {
      throw new CrmDomainError(422, 'INVALID_SSO_URL', urlCheck.reason ?? 'Invalid SSO URL');
    }
    const provider = await v24.upsertSsoProvider(actor, parsed);
    return c.json({ ok: true, provider }, 201);
  });

  app.delete('/v1/admin/sso/:slug', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'delete SSO providers');
    const deleted = await v24.deleteSsoProvider(actor, c.req.param('slug'));
    return c.json({ ok: true, deleted });
  });

  app.get('/v1/admin/scim/tokens', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'view SCIM provisioning tokens');
    const tokens = await v24.listScimTokens(actor);
    return c.json({ ok: true, tokens });
  });

  app.post('/v1/admin/scim/tokens', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'create SCIM provisioning tokens');
    const parsed = scimTokenCreateSchema.parse(await c.req.json().catch(() => ({})));
    const created = await v24.createScimToken(actor, parsed);
    return c.json({ ok: true, ...created }, 201);
  });

  app.delete('/v1/admin/scim/tokens/:id', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'revoke SCIM provisioning tokens');
    const revoked = await v24.revokeScimToken(actor, c.req.param('id'));
    return c.json({ ok: true, revoked });
  });

  app.get('/v1/scim/v2/Users', async (c) => {
    const actor = c.get('actor');
    assertScimAuthorized(actor, c.get('scimScopes'), 'users:read');
    const users = await v24.listScimUsers(actor);
    return c.json(formatScimListResponse(users.map((u) => formatScimUserResource(u, deps.publicBaseUrl))));
  });

  app.post('/v1/scim/v2/Users', async (c) => {
    const actor = c.get('actor');
    assertScimAuthorized(actor, c.get('scimScopes'), 'users:write');
    const parsed = scimUserUpsertSchema.parse(await c.req.json().catch(() => ({})));
    const email = parsed.emails?.[0]?.value ?? (parsed.userName.includes('@') ? parsed.userName : `${parsed.userName}@example.local`);
    const displayName =
      parsed.displayName ||
      parsed.name?.formatted ||
      [parsed.name?.givenName, parsed.name?.familyName].filter(Boolean).join(' ') ||
      parsed.userName;
    const roleVal = parsed.roles?.[0]?.value;
    const role = roleVal === 'admin' || roleVal === 'manager' || roleVal === 'read_only' ? roleVal : 'rep';
    const user = await v24.upsertScimUser(actor, {
      external_id: parsed.externalId ?? null,
      user_name: parsed.userName,
      email: email.toLowerCase(),
      display_name: displayName,
      active: parsed.active,
      role,
      team_ids: (parsed.groups ?? []).map((g) => g.value),
      raw_scim: parsed as Record<string, unknown>,
    });
    return c.json(formatScimUserResource(user, deps.publicBaseUrl), 201);
  });

  app.patch('/v1/scim/v2/Users/:id', async (c) => {
    const actor = c.get('actor');
    assertScimAuthorized(actor, c.get('scimScopes'), 'users:write');
    const users = await v24.listScimUsers(actor);
    const existing = users.find((u) => u.id === c.req.param('id'));
    if (!existing) throw new CrmDomainError(404, 'SCIM_USER_NOT_FOUND', 'SCIM user not found');
    const body = (await c.req.json().catch(() => ({}))) as {
      Operations?: Array<{ op: string; path?: string; value?: unknown }>;
    };
    const next = applyScimPatchOperations(
      {
        active: existing.active,
        display_name: existing.display_name,
        email: existing.email,
        role: existing.role,
      },
      Array.isArray(body.Operations) ? body.Operations : [],
    );
    const updated = await v24.upsertScimUser(actor, {
      external_id: existing.external_id,
      user_name: existing.user_name,
      email: next.email,
      display_name: next.display_name,
      active: next.active,
      role: next.role,
      team_ids: existing.team_ids,
      raw_scim: existing.raw_scim,
    });
    return c.json(formatScimUserResource(updated, deps.publicBaseUrl));
  });

  app.delete('/v1/scim/v2/Users/:id', async (c) => {
    const actor = c.get('actor');
    assertScimAuthorized(actor, c.get('scimScopes'), 'users:write');
    const ok = await v24.deactivateScimUser(actor, c.req.param('id'));
    if (!ok) throw new CrmDomainError(404, 'SCIM_USER_NOT_FOUND', 'SCIM user not found');
    return new Response(null, { status: 204 });
  });

  app.get('/v1/scim/v2/Groups', async (c) => {
    const actor = c.get('actor');
    assertScimAuthorized(actor, c.get('scimScopes'), 'groups:read');
    const teams = await v24.listTeams(actor);
    return c.json(formatScimListResponse(teams.map((t) => formatScimGroupResource(t, deps.publicBaseUrl))));
  });
}
