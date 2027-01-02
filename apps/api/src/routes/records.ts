import { createHash, randomUUID } from 'node:crypto';
import {
  applyReadFieldMask,
  assertFieldWriteAllowed,
  assertObjectAccess,
  batchUpsertRequestSchema,
  chunkedCsvIngestRequestSchema,
  composeRecordEmailSchema,
  compositeRequestSchema,
  createAccountMemorySchema,
  createActivityRequestSchema,
  createBulkJobRequestSchema,
  createDealDocumentSchema,
  createLinkRequestSchema,
  createTaskRequestSchema,
  csvBulkRequestSchema,
  CsvMalformedError,
  enrichRecordRequestSchema,
  evaluateFormulaFieldsForRecord,
  fieldSlugSchema,
  filterAndMaskHybridSearchHits,
  filterAndMaskRecordContext,
  type FormulaFieldDefinition,
  getObjectRule,
  hybridSearchRequestSchema,
  listEntryRequestSchema,
  matchesRowScope,
  mergeRecordsRequestSchema,
  migrationImportRequestSchema,
  nlFilterRequestSchema,
  parseCsvRecords,
  parseFormulaExpression,
  parseNaturalLanguageFilter,
  slugSchema,
  updateTaskRequestSchema,
  uploadDealDocumentSchema,
} from '@archwayai/crm-contracts';
import {
  type ActorContext,
  assertChannelPolicyAllowed,
  beginOutboundMailIntent,
  checkEmailSuppression,
  completeOutboundMailIntent,
  CrmDomainError,
  isLivePostgresPool,
  markOutboundMailIntentAccepted,
  markOutboundMailIntentFailed,
  markOutboundMailIntentUncertain,
  type TerritoryRuleRow,
} from '@archwayai/crm-db';
import type { CursorSpec, FilterNode, SortSpec } from '@archwayai/crm-kernel-wasm';
import {
  classifyMailSendError,
  type MailboxDeliveryStatus,
  MailPolicyError,
  resolveOutboundRecordReplyTo,
  transportSupportsProviderIdempotency,
} from '@archwayai/crm-mail';
import { buildRecordUpdateWarrantBinding } from '@archwayai/crm-mcp';
import {
  embedTexts,
  enrichRecordWaterfall,
  enrichRecordWithOrgPolicy,
  evaluateTerritoryRules,
  indexSingleContentChunk,
  resolveEnrichmentProvidersFromPolicy,
  runChunkedCsvIngest,
} from '@archwayai/crm-workers';
import { compactRecordContext, projectQueryRows } from '../agent-discovery.js';
import type { ApiApp, CrmAppContext } from '../app-context.js';
import { type ClassifiedMailDelivery, classifyMailDeliveryResult } from '../delivery-status.js';
import { computeComposeEmailIntentDigest } from '../idempotency-reconcile.js';
import { assertMergeAllowed, assertRecordWritableAndValidate } from '../mcp-rbac.js';
import { mutateWithRecordEvent } from '../record-events.js';
import { enforceRecordMergeAgentWarrant, type VerifiedMergeWarrant } from '../routes-lists-merges.js';
import { executeMailboxSendForActor } from '../services/mailbox-sync.js';
import { isAgentActor, restoreDeletedRecordForActor } from '../services/workspace-helpers.js';

export function registerRecordsRoutes(app: ApiApp, appCtx: CrmAppContext): void {
  const {
    cfg,
    effectiveLedger,
    events,
    localLedger,
    mailTransport,
    mcpRepo,
    phase2,
    phase4,
    pipelinesRepo,
    rbacDeps,
    resolveActorPolicy,
    shadow,
    v20,
    v23,
    v24,
    wave6,
    workerDeps,
    workspace,
  } = appCtx;

  const parseConfigRequest = (raw: unknown) => {
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const isRawPack = 'schema' in body && !('pack' in body) && !('config' in body);
    const pack = isRawPack ? body : (body.pack ?? body.config);
    const dryRun =
      typeof body.dryRun === 'boolean'
        ? body.dryRun
        : typeof body.dry_run === 'boolean'
          ? body.dry_run
          : undefined;
    const expectedRevision =
      body.expectedRevision !== undefined
        ? (body.expectedRevision as string | null)
        : body.expected_revision !== undefined
          ? (body.expected_revision as string | null)
          : undefined;
    const expectedPlanHash =
      body.expectedPlanHash !== undefined
        ? (body.expectedPlanHash as string | null)
        : body.expected_plan_hash !== undefined
          ? (body.expected_plan_hash as string | null)
          : undefined;
    return {
      pack,
      dryRun,
      prune: Boolean(body.prune ?? false),
      expectedRevision,
      expectedPlanHash,
    };
  };

  const buildContextPayload = async (actor: ActorContext, slug: string, id: string, compact: boolean) => {
    const [ctxOut, policy] = await Promise.all([
      cfg.repo.getRecordContext(actor, slug, id),
      resolveActorPolicy(actor),
    ]);
    const filteredCtx = filterAndMaskRecordContext(
      ctxOut as unknown as Record<string, unknown>,
      slug,
      policy,
      actor.actorId,
      actor.teamIds ?? [],
    ) as unknown as typeof ctxOut;
    return {
      redirectedFrom: filteredCtx.redirectedFrom,
      redirectTargetId: String(filteredCtx.record.id),
      body: compact ? { ok: true, ...compactRecordContext(filteredCtx) } : { ok: true, ...filteredCtx },
    };
  };

  app.get('/v1/config', async (c) => {
    const actor = c.get('actor');
    const latest = await cfg.repo.getLatestConfig(actor.orgId);
    return c.json({ ok: true, config: latest });
  });

  app.get('/v1/config/export', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can export CRM config packs');
    }
    const [latest, livePipelines] = await Promise.all([
      cfg.repo.getLatestConfig(actor.orgId),
      pipelinesRepo.listPipelines(actor, { includeArchived: false }),
    ]);
    const livePack =
      latest?.pack && livePipelines
        ? {
            ...latest.pack,
            resources: {
              ...latest.pack.resources,
              pipelines: livePipelines.map((p) => ({
                slug: p.slug,
                name: p.name,
                ...(p.description ? { description: p.description } : {}),
                ...(p.currency ? { currency: p.currency } : {}),
                display_order: p.display_order,
                is_default: p.is_default,
                stages: p.stages.map((s) => ({
                  slug: s.slug,
                  name: s.name,
                  position: s.position,
                  probability_bps: s.probability_bps,
                  stage_category: s.stage_category,
                  ...(s.rotting_days != null ? { rotting_days: s.rotting_days } : {}),
                  stage_gate: s.stage_gate_json,
                })),
              })),
            },
          }
        : latest?.pack ?? null;
    return c.json({
      ok: true,
      config: latest ? { ...latest, pack: livePack ?? latest.pack } : null,
      revision: latest?.revision ?? null,
      content_sha256: latest?.content_sha256 ?? null,
      pack: livePack,
    });
  });

  app.put('/v1/config', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can apply CRM config packs');
    }
    const parsed = parseConfigRequest(await c.req.json());
    const out = await cfg.repo.applyConfigPack(actor, parsed.pack, {
      dryRun: parsed.dryRun ?? true,
      prune: parsed.prune,
      expectedRevision: parsed.expectedRevision,
      expectedPlanHash: parsed.expectedPlanHash,
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/config/plan', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can plan CRM config packs');
    }
    const parsed = parseConfigRequest(await c.req.json());
    const out = await cfg.repo.applyConfigPack(actor, parsed.pack, {
      dryRun: true,
      prune: parsed.prune,
      expectedRevision: parsed.expectedRevision,
      expectedPlanHash: parsed.expectedPlanHash,
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/config/apply', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can apply CRM config packs');
    }
    const parsed = parseConfigRequest(await c.req.json());
    const out = await cfg.repo.applyConfigPack(actor, parsed.pack, {
      dryRun: parsed.dryRun ?? false,
      prune: parsed.prune,
      expectedRevision: parsed.expectedRevision,
      expectedPlanHash: parsed.expectedPlanHash,
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/objects/:slug/query', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, slug, 'read');
    const body = (await c.req.json().catch(() => ({}))) as {
      filter?: FilterNode | null;
      sort?: SortSpec | null;
      cursor?: CursorSpec | null;
      limit?: number;
      compact?: boolean;
      fields?: string[];
    };
    const out = await cfg.repo.queryRecords(actor, slug, {
      filter: body.filter ?? null,
      sort: body.sort ?? null,
      cursor: body.cursor ?? null,
      limit: body.limit ?? 50,
    });
    const scopedRows = out.rows
      .filter((row) => matchesRowScope(row, policy, slug, actor.actorId, actor.teamIds))
      .map((row) => applyReadFieldMask(row, policy, slug));
    const rows = projectQueryRows(slug, scopedRows, { compact: body.compact, fields: body.fields });
    return c.json({ ok: true, rows, nextCursor: out.nextCursor });
  });

  app.post('/v1/objects/:slug/records', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot create records');
    const slug = c.req.param('slug');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, slug, 'create');
    await phase4.assertRecordQuotaAvailable(actor.orgId, 1);
    const body = (await c.req.json()) as Record<string, unknown>;
    assertFieldWriteAllowed(body, policy, slug);
    let territoryMatchedSlug: string | null = null;
    let rotation: TerritoryRuleRow | undefined;
    if (
      cfg.repo.pool &&
      (slug === 'company' || slug === 'person' || slug === 'deal') &&
      !body.owner_id &&
      !body.team_id
    ) {
      const tRules = await v24.listTerritoryRules(actor, slug).catch(() => []);
      if (tRules.length > 0) {
        const evalOut = evaluateTerritoryRules(tRules, body);
        if (evalOut.matched_rule) {
          territoryMatchedSlug = evalOut.matched_rule.slug;
          if (evalOut.next_round_robin_cursor !== null) rotation = evalOut.matched_rule;
          else if (evalOut.assign_owner_id) body.owner_id = evalOut.assign_owner_id;
          if (evalOut.assign_team_id) body.team_id = evalOut.assign_team_id;
        }
      }
    }
    const record = await mutateWithRecordEvent(events, actor.orgId, 'crm_record_created',
      beforeCommit => cfg.repo.createRecord(actor, slug, body, {
        beforeCommit,
        resolveOwner: rotation ? async client => {
          const turn = await v24.takeTerritoryTurnTx(client, actor, rotation);
          const assignment = evaluateTerritoryRules([turn], body);
          if (!assignment.assign_owner_id) throw new CrmDomainError(409, 'TERRITORY_CHANGED', 'Retry territory assignment.');
          return assignment.assign_owner_id;
        } : undefined,
      }),
      record => ({
        object_slug: slug,
        record_id: String(record.id),
        title: String(record.title ?? record.name ?? record.primary_email_norm ?? record.id),
        amount_cents: typeof record.amount_cents === 'number' ? record.amount_cents : undefined,
        stage_slug: typeof record.stage_slug === 'string' ? record.stage_slug : undefined,
        territory_rule: territoryMatchedSlug ?? undefined,
        occurred_at: new Date().toISOString(),
      }),
    );
    if (cfg.repo.pool && (slug === 'company' || slug === 'person' || slug === 'deal')) {
      const textToEmbed = [
        String(record.title ?? record.name ?? ''),
        String(record.industry ?? ''),
        String(record.domain_norm ?? ''),
        String(record.primary_email_norm ?? ''),
      ]
        .filter(Boolean)
        .join(' | ');
      if (textToEmbed.length >= 4) {
        void indexSingleContentChunk(v24, actor, {
          source_kind: slug,
          source_id: String(record.id),
          object_slug: slug,
          record_id: String(record.id),
          text: textToEmbed,
        }).catch(() => null);
      }
      if ((slug === 'company' || slug === 'person') && process.env.CRM_AUTO_ENRICH !== '0') {
        void (async () => {
          const enrichPolicy = await v24.getEnrichmentPolicy(actor).catch(() => null);
          if (!enrichPolicy?.auto_enrich_on_create) return;
          const commercialProviders = resolveEnrichmentProvidersFromPolicy(enrichPolicy);
          if (process.env.CRM_LIVE_DOMAIN_ENRICH === '0' && commercialProviders.length === 0) return;
          const domainOrEmail = String(record.domain_norm ?? record.primary_email_norm ?? '');
          if (!domainOrEmail) return;
          await enrichRecordWaterfall(
            { ...workerDeps, enrichmentProviders: commercialProviders },
            actor,
            slug,
            String(record.id),
            { apply_fields: true },
          ).catch(() => null);
        })();
      }
    }
    return c.json({ ok: true, record: applyReadFieldMask(record, policy, slug), territory_rule: territoryMatchedSlug }, 201);
  });

  app.get('/v1/objects/:slug/records/:id', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, slug, 'read');
    const { record, redirectedFrom } = await cfg.repo.getRecord(actor, slug, id);
    if (!matchesRowScope(record, policy, slug, actor.actorId, actor.teamIds)) {
      throw new CrmDomainError(403, 'RBAC_ROW_FORBIDDEN', `Role policy restricts access to '${slug}' record '${id}'`);
    }
    if (redirectedFrom) {
      c.header('X-Merged-Into', String(record.id));
    }
    return c.json({ ok: true, record: applyReadFieldMask(record, policy, slug), redirectedFrom });
  });

  app.patch('/v1/objects/:slug/records/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot update records');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const body = (await c.req.json()) as Record<string, unknown>;
    const { policy, existing } = await assertRecordWritableAndValidate(rbacDeps, actor, slug, id, body);
    const before = slug === 'deal' ? existing : null;

    // Optional Action Ledger warrant header for approval-gated stage moves
    let warrantToken = c.req.header('x-archway-warrant') ?? undefined;
    let hasApprovalWarrant = false;
    let ledgerActionId: string | null = null;
    if (warrantToken && effectiveLedger) {
      const binding = buildRecordUpdateWarrantBinding({
        objectSlug: slug,
        recordId: existing?.id ? String(existing.id) : id,
        subject: `org:${actor.orgId}`,
        patch: body,
      });
      const verified = await effectiveLedger.verifyWarrant(warrantToken, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (!verified.valid) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? 'Invalid warrant');
      }
      hasApprovalWarrant = true;
      ledgerActionId = verified.actionId;
    } else if (
      !warrantToken &&
      localLedger &&
      !cfg.ledger &&
      slug === 'deal' &&
      body.stage_slug !== undefined &&
      !isAgentActor(actor) &&
      actor.role === 'admin'
    ) {
      const dealRecord = existing ?? (await cfg.repo.getRecord(actor, 'deal', id).catch(() => null))?.record ?? null;
      const pipelineSlug = String(body.pipeline_slug ?? dealRecord?.pipeline_slug ?? '');
      const targetPip = pipelineSlug
        ? await pipelinesRepo.getPipeline(actor, pipelineSlug).catch(() => null)
        : (await pipelinesRepo.listPipelines(actor).catch(() => [])).find((p) => p.is_default) ?? null;
      const targetStage = targetPip?.stages.find((s) => s.slug === String(body.stage_slug));
      const needsApproval =
        Boolean(targetStage?.stage_gate_json?.requires_approval) || targetStage?.stage_category === 'won';
      if (needsApproval) {
        const canonicalId = dealRecord?.id ? String(dealRecord.id) : id;
        const binding = buildRecordUpdateWarrantBinding({
          objectSlug: slug,
          recordId: canonicalId,
          subject: `org:${actor.orgId}`,
          patch: body,
        });
        const proposal = await localLedger.propose({
          action: binding.action,
          target: binding.target,
          subject: binding.subject,
          input: binding.input,
          risk: 'high',
          amountCents: Number(dealRecord?.amount_cents ?? 0),
          currency: String(dealRecord?.currency ?? 'USD'),
          idempotencyKey: `crm_stage_direct_${actor.orgId}_${canonicalId}_${String(body.stage_slug)}_${binding.inputDigest.slice(0, 16)}`,
        });
        if (proposal.status === 'approved') {
          const verified = await localLedger.verifyWarrant(proposal.warrantToken, binding.action, {
            target: binding.target,
            subject: binding.subject,
            inputDigest: binding.inputDigest,
          });
          if (verified.valid) {
            hasApprovalWarrant = true;
            ledgerActionId = verified.actionId;
            warrantToken = proposal.warrantToken;
          }
        }
      }
    }

    const record = await mutateWithRecordEvent(events, actor.orgId, 'crm_deal_stage_changed',
      async beforeCommit => {
        try {
          const updated = await cfg.repo.updateRecord(actor, slug, id, body, {
            hasApprovalWarrant,
            preloadedExisting: existing ?? undefined,
            // A verified warrant must complete in the external Action Ledger before publication.
            beforeCommit: !hasApprovalWarrant && slug === 'deal' && body.stage_slug !== undefined ? beforeCommit : undefined,
          });
          if (warrantToken && ledgerActionId && effectiveLedger) {
            await effectiveLedger.complete(ledgerActionId, warrantToken, 'succeeded', String(updated.id));
          }
          return updated;
        } catch (err) {
          if (warrantToken && ledgerActionId && effectiveLedger) {
            await effectiveLedger.complete(ledgerActionId, warrantToken, 'failed').catch(() => {});
          }
          throw err;
        }
      },
      (record, locked) => {
        const original = locked ?? before;
        if (slug !== 'deal' || body.stage_slug === undefined || !original || original.stage_slug === record.stage_slug) return null;
        return {
          deal_id: String(record.id),
          pipeline_slug: String(record.pipeline_slug),
          from_stage: String(original.stage_slug),
          to_stage: String(record.stage_slug),
          amount_cents: Number(record.amount_cents),
          currency: String(record.currency),
          company_id: record.company_id ? String(record.company_id) : undefined,
          occurred_at: new Date().toISOString(),
        };
      },
    );

    return c.json({ ok: true, record: applyReadFieldMask(record, policy, slug) });
  });

  app.delete('/v1/objects/:slug/records/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot archive records');
    }
    if (actor.actorKind === 'agent' || actor.agentPrincipal) {
      throw new CrmDomainError(
        403,
        'WARRANT_REQUIRED',
        'Agents cannot archive CRM records directly; request human review.',
      );
    }
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    if (cfg.repo.pool) {
      const wsPolicy = await v23.getWorkspacePolicy(actor);
      assertChannelPolicyAllowed(wsPolicy, actor, 'deletion');
    }
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, slug, 'delete');
    if (policy.policy_slugs.length > 0) {
      const existing = (await cfg.repo.getRecord(actor, slug, id)).record;
      if (!matchesRowScope(existing, policy, slug, actor.actorId, actor.teamIds)) {
        throw new CrmDomainError(403, 'RBAC_ROW_FORBIDDEN', `Role policy restricts archiving '${slug}' record '${id}'`);
      }
    }
    const archived = await mutateWithRecordEvent(events, actor.orgId, 'crm_record_archived',
      beforeCommit => cfg.repo.archiveRecord(actor, slug, id, beforeCommit),
      record => ({ object_slug: slug, record_id: record.id, archived_at: record.archived_at }),
    );
    return c.json({ ok: true, archived });
  });

  app.put('/v1/objects/:slug/upsert/:uniqueField/:value', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot upsert');
    const slug = c.req.param('slug');
    const uniqueField = c.req.param('uniqueField');
    const value = decodeURIComponent(c.req.param('value'));
    const body = (await c.req.json()) as Record<string, unknown>;
    const out = await cfg.repo.upsertByUniqueField(actor, slug, uniqueField, value, body);
    return c.json({ ok: true, ...out }, out.action === 'created' ? 201 : 200);
  });

  app.post('/v1/objects/:slug/batch/upsert', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot batch upsert');
    const slug = c.req.param('slug');
    const parsed = batchUpsertRequestSchema.parse(await c.req.json());
    const out = await cfg.repo.batchUpsert(actor, slug, parsed.uniqueField, parsed.records);
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/objects/:slug/merge', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot merge');
    const slug = c.req.param('slug');
    const parsed = mergeRecordsRequestSchema.parse(await c.req.json());
    await assertMergeAllowed(rbacDeps, actor, slug, parsed.winner_id, parsed.loser_id, parsed.winning_fields);

    let verifiedWarrant: VerifiedMergeWarrant | null = null;
    if (isAgentActor(actor)) {
      const headerRaw = c.req.header('x-archway-warrant');
      const rawToken = parsed.warrant_token ?? headerRaw;
      const gate = await enforceRecordMergeAgentWarrant(
        c,
        actor,
        { ledger: effectiveLedger, isLocalLedger: Boolean(localLedger && !cfg.ledger), events },
        {
          action: 'crm.merge_records',
          target: `${slug}:${parsed.winner_id}`,
          warrantToken: rawToken,
          rawWarrantTokenProvided: parsed.warrant_token !== undefined || headerRaw !== undefined,
          input: {
            object_slug: slug,
            winner_id: parsed.winner_id,
            loser_id: parsed.loser_id,
            reason: parsed.reason ?? null,
            winning_fields: parsed.winning_fields ?? null,
          },
          details: {
            object_slug: slug,
            winner_id: parsed.winner_id,
            loser_id: parsed.loser_id,
          },
          message: `Agent merge of '${slug}' records '${parsed.loser_id}' -> '${parsed.winner_id}' requires a pre-verified Action Ledger warrant`,
          idempotencyPrefix: 'crm_w12c_merge',
        },
      );
      if (!gate.allowed) return gate.response;
      verifiedWarrant = gate.warrant;
    }

    const effectiveActor: ActorContext = verifiedWarrant
      ? { ...actor, ledgerReceiptId: verifiedWarrant.actionId }
      : actor;

    try {
      const out = await cfg.repo.mergeRecords(
        effectiveActor,
        slug,
        parsed.winner_id,
        parsed.loser_id,
        parsed.reason,
        parsed.winning_fields,
      );
      if (verifiedWarrant && effectiveLedger) {
        await effectiveLedger.complete(
          verifiedWarrant.actionId,
          verifiedWarrant.warrantToken,
          'succeeded',
          out.merge_id ?? parsed.winner_id,
        );
      }
      cfg.repo.invalidateOrgCache?.(actor.orgId);
      return c.json({ ok: true, ...out });
    } catch (err) {
      if (verifiedWarrant && effectiveLedger) {
        await effectiveLedger
          .complete(verifiedWarrant.actionId, verifiedWarrant.warrantToken, 'failed', parsed.winner_id)
          .catch(() => {});
      }
      throw err;
    }
  });

  app.get('/v1/objects/:slug/duplicates', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const minScoreBps = c.req.query('min_score_bps') ? Number(c.req.query('min_score_bps')) : 6500;
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 25;
    const candidates = await cfg.repo.findDuplicateCandidates(actor, slug, { minScoreBps, limit });
    return c.json({ ok: true, object_slug: slug, count: candidates.length, candidates });
  });

  app.get('/v1/objects/:slug/records/:id/history', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const field = c.req.query('field');
    const history = await cfg.repo.getRecordHistory(actor, slug, id, field);
    return c.json({ ok: true, history });
  });

  app.post('/v1/composite', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot mutate');
    const parsed = compositeRequestSchema.parse(await c.req.json());
    const out = await mcpRepo.executeComposite(actor, parsed);
    return c.json({ ok: true, ...out }, 201);
  });

  app.post('/v1/records/links', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot link');
    const parsed = createLinkRequestSchema.parse(await c.req.json());
    const link = await cfg.repo.createLink(actor, parsed);
    return c.json({ ok: true, link }, 201);
  });

  app.delete('/v1/records/links/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot unlink');
    const result = await cfg.repo.deleteLink(actor, c.req.param('id'));
    return c.json({ ok: true, ...result });
  });

  app.post('/v1/bulk/jobs', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot run bulk jobs');
    const parsed = createBulkJobRequestSchema.parse(await c.req.json());
    if (parsed.kind !== 'ingest' || !parsed.unique_field || !parsed.rows) {
      throw new CrmDomainError(422, 'INVALID_BULK_JOB', 'Phase 0 bulk jobs require kind=ingest, unique_field, and rows[]');
    }
    const job = await cfg.repo.createBulkIngestJob(actor, parsed.object_slug, parsed.unique_field, parsed.rows);
    return c.json({ ok: true, job }, 201);
  });

  app.get('/v1/objects/:slug/records/:id/context', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const compact = c.req.query('compact') === '1' || c.req.query('compact') === 'true';
    const [out, allFormulas, relationship, recordLayout] = await Promise.all([
      buildContextPayload(actor, slug, id, compact),
      cfg.repo.pool ? v23.listFormulaFields(actor, slug).catch(() => []) : Promise.resolve([]),
      cfg.repo.pool && (slug === 'company' || slug === 'person' || slug === 'deal')
        ? v24.getRelationshipScore(actor, slug, id).catch(() => null)
        : Promise.resolve(null),
      cfg.repo.pool ? v24.getRecordLayout(actor, slug).catch(() => null) : Promise.resolve(null),
    ]);
    const bodyOut = out.body as Record<string, unknown>;
    if (relationship) bodyOut.relationship = relationship;
    if (recordLayout) bodyOut.record_layout = recordLayout.layout;
    const formulaDefs = allFormulas.filter((f) => f.enabled);
    if (formulaDefs.length > 0) {
      const b = out.body as Record<string, unknown>;
      const rel = (b.related ?? {}) as Record<string, unknown>;
      b.computed_formulas = evaluateFormulaFieldsForRecord(
        formulaDefs.map((f) => ({
          slug: f.slug,
          label: f.label,
          output_type: f.output_type,
          expression: f.expression,
          enabled: f.enabled,
        })) as FormulaFieldDefinition[],
        {
          record: (b.record ?? {}) as Record<string, unknown>,
          related: {
            deals: (rel.deals ?? []) as Array<Record<string, unknown>>,
            people: (rel.people ?? []) as Array<Record<string, unknown>>,
            quotes: (rel.quotes ?? []) as Array<Record<string, unknown>>,
            activities: (b.activities ?? []) as Array<Record<string, unknown>>,
          },
        },
      );
    }
    if (out.redirectedFrom) c.header('X-Merged-Into', out.redirectTargetId);
    return c.json(out.body);
  });

  app.get('/v1/objects/:slug/records/:id/360', async (c) => {
    const compact = c.req.query('compact') === '1' || c.req.query('compact') === 'true';
    const out = await buildContextPayload(c.get('actor'), c.req.param('slug'), c.req.param('id'), compact);
    if (out.redirectedFrom) c.header('X-Merged-Into', out.redirectTargetId);
    return c.json(out.body);
  });

  app.post('/v1/nl-filter', async (c) => {
    const actor = c.get('actor');
    const parsed = nlFilterRequestSchema.parse(await c.req.json());
    const meta = await cfg.repo.getMetadata(actor.orgId);
    const obj = meta.objects.find((o) => o.slug === parsed.object_slug);
    const customFields = Array.isArray(obj?.fields)
      ? (obj.fields as Array<{ slug: string; label: string; field_type: string }>)
      : [];
    const compiled = parseNaturalLanguageFilter(parsed.object_slug, parsed.query, { customFields });
    return c.json({ ok: true, ...compiled });
  });

  app.post('/v1/activities', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot log activities');
    const parsed = createActivityRequestSchema.parse(await c.req.json());
    const activity = await cfg.repo.createActivity(actor, parsed);
    await events.emit(actor.orgId, 'crm_activity_logged', {
      activity_id: String(activity.id),
      object_slug: parsed.object_slug,
      record_id: parsed.record_id,
      kind: parsed.kind,
      summary: parsed.summary,
      occurred_at: new Date().toISOString(),
    });
    const mentionText = [parsed.summary, parsed.body_text ?? ''].filter(Boolean).join('\n');
    const mentions = await v20
      .notifyMentionsInText(actor, {
        text: mentionText,
        objectSlug: parsed.object_slug,
        recordId: parsed.record_id,
        href: `/records/${parsed.object_slug}/${parsed.record_id}`,
        contextLabel: `${parsed.object_slug} activity`,
      })
      .catch(() => []);
    for (const row of mentions) {
      await events
        .emit(actor.orgId, 'crm_notification_created', {
          notification_id: row.id,
          recipient_actor_id: row.recipient_actor_id,
          kind: row.kind,
          title: row.title,
          href: row.href,
          occurred_at: new Date().toISOString(),
        })
        .catch(() => {});
    }
    return c.json({ ok: true, activity, mentions_notified: mentions.length }, 201);
  });

  app.post('/v1/tasks', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot create tasks');
    const parsed = createTaskRequestSchema.parse(await c.req.json());
    const task = await cfg.repo.createTask(actor, parsed);
    await events.emit(actor.orgId, 'crm_task_created', {
      task_id: String(task.id),
      title: parsed.title,
      priority: parsed.priority ?? 'normal',
      occurred_at: new Date().toISOString(),
    });
    return c.json({ ok: true, task }, 201);
  });

  app.patch('/v1/tasks/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot update tasks');
    const parsed = updateTaskRequestSchema.parse(await c.req.json());
    const task = await cfg.repo.updateTask(actor, c.req.param('id'), parsed);
    await events.emit(actor.orgId, 'crm_task_updated', {
      task_id: String(task.id),
      status: String(task.status ?? parsed.status ?? 'open'),
      occurred_at: new Date().toISOString(),
    });
    return c.json({ ok: true, task });
  });

  app.get('/v1/lists', async (c) => {
    const actor = c.get('actor');
    const lists = await cfg.repo.listLists(actor);
    return c.json({ ok: true, lists });
  });

  app.post('/v1/lists/:slug/entries', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot edit lists');
    const parsed = listEntryRequestSchema.parse(await c.req.json());
    const entry = await cfg.repo.upsertListEntry(actor, c.req.param('slug'), parsed.record_id, parsed.entry_values, parsed.add_only);
    if (!entry) return c.json({ ok: true, skipped: true });
    return c.json({ ok: true, entry }, 201);
  });

  app.delete('/v1/lists/:slug/entries/:recordId', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot edit lists');
    const out = await cfg.repo.removeListEntry(actor, c.req.param('slug'), c.req.param('recordId'));
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/bulk/csv', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot import CSV');
    const parsed = csvBulkRequestSchema.parse(await c.req.json());
    const csv = parseCsvRecords(parsed.csv_text, parsed.object_slug, parsed.column_map);
    if (csv.fatalError) {
      throw new CrmDomainError(422, 'MALFORMED_CSV', csv.fatalError.message, csv.fatalError.details);
    }
    if (parsed.dry_run) {
      const preview = await cfg.repo.previewCsvDedupe(actor, parsed.object_slug, parsed.unique_field, csv.rows);
      return c.json({ ok: true, dryRun: true, headers: csv.headers, warnings: csv.warnings, errors: csv.errors, ...preview });
    }
    if (csv.errors.length > 0) {
      throw new CrmDomainError(422, 'INVALID_CSV_VALUE', csv.errors[0]!.message, {
        errors: csv.errors,
        warnings: csv.warnings,
      });
    }
    const job = await cfg.repo.createBulkIngestJob(actor, parsed.object_slug, parsed.unique_field, csv.rows);
    return c.json({ ok: true, dryRun: false, headers: csv.headers, warnings: csv.warnings, job }, 201);
  });

  app.post('/v1/bulk/csv/chunked', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot import CSV');
    const parsed = chunkedCsvIngestRequestSchema.parse(await c.req.json());
    const idemCtx = c.get('restIdempotency');
    try {
      const out = await runChunkedCsvIngest(workerDeps, actor, {
        objectSlug: parsed.object_slug,
        uniqueField: parsed.unique_field,
        csvText: parsed.csv_text,
        chunkSize: parsed.chunk_size,
        chunkIndex: parsed.chunk_index,
        manifestId: parsed.manifest_id,
        fileSha256: parsed.file_sha256,
        resume: parsed.resume,
        mapping: parsed.mapping,
        restIdempotencyKey: idemCtx?.idempotencyKey ?? null,
      });
      return c.json({ ok: true, ...out }, 201);
    } catch (err) {
      if (err instanceof CsvMalformedError) {
        throw new CrmDomainError(422, 'MALFORMED_CSV', err.message, err.details);
      }
      throw err;
    }
  });

  app.get('/v1/bulk/csv/manifests', async (c) => {
    const actor = c.get('actor');
    const rawObjectSlug = c.req.query('object_slug')?.trim();
    const rawFileSha256 = c.req.query('file_sha256')?.trim();
    const rawUniqueField = c.req.query('unique_field')?.trim();
    const rawLimit = c.req.query('limit')?.trim();

    let objectSlug: string | undefined;
    if (rawObjectSlug) {
      const check = slugSchema.safeParse(rawObjectSlug);
      if (!check.success) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid object_slug '${rawObjectSlug}'`);
      }
      objectSlug = check.data;
    }

    let fileSha256: string | undefined;
    if (rawFileSha256) {
      if (!/^[0-9a-f]{64}$/i.test(rawFileSha256)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'file_sha256 must be a 64-character lowercase hex SHA-256 digest');
      }
      fileSha256 = rawFileSha256.toLowerCase();
    }

    let uniqueField: string | undefined;
    if (rawUniqueField) {
      const check = fieldSlugSchema.safeParse(rawUniqueField);
      if (!check.success) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid unique_field '${rawUniqueField}'`);
      }
      uniqueField = check.data;
    }

    let limit = 20;
    if (rawLimit) {
      if (!/^\d+$/.test(rawLimit)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'limit must be an integer between 1 and 100');
      }
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'limit must be an integer between 1 and 100');
      }
      limit = parsedLimit;
    }

    c.header('cache-control', 'no-store');
    const manifests =
      typeof cfg.repo.listIncompleteImportManifests === 'function'
        ? await cfg.repo.listIncompleteImportManifests(actor, {
            objectSlug,
            fileSha256,
            uniqueField,
            limit,
          })
        : [];
    return c.json({ ok: true, manifests });
  });

  app.post('/v1/import/migrate', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot run migrations');
    const parsed = migrationImportRequestSchema.parse(await c.req.json());
    const out = await phase4.executeIncumbentMigration(actor, {
      source: parsed.source,
      defaultPipelineSlug: parsed.default_pipeline_slug,
      companiesCsv: parsed.companies_csv,
      peopleCsv: parsed.people_csv,
      dealsCsv: parsed.deals_csv,
      dryRun: parsed.dry_run,
      numberFormat: parsed.number_format,
      dateFormat: parsed.date_format,
      confirmAmbiguousMatches: parsed.confirm_ambiguous_matches,
      stageMap: parsed.stage_map,
    });
    return c.json({ ok: true, ...out }, parsed.dry_run ? 200 : 201);
  });

  app.post('/v1/search/hybrid', async (c) => {
    const actor = c.get('actor');
    const parsed = hybridSearchRequestSchema.parse(await c.req.json());
    const [result, policy, semanticChunks] = await Promise.all([
      wave6.hybridSearch(actor, {
        query: parsed.query,
        objectSlugs: parsed.object_slugs,
        limit: parsed.limit,
      }),
      resolveActorPolicy(actor),
      cfg.repo.pool
        ? embedTexts([parsed.query])
            .then((emb) =>
              v24.searchSemanticEmbeddings(actor, emb.vectors[0]!, {
                limit: Math.min(parsed.limit ?? 15, 15),
                minSimilarity: 0.15,
              }),
            )
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    const hits = filterAndMaskHybridSearchHits(result.hits, policy, actor.actorId, actor.teamIds ?? []);
    const safeSemanticChunks = semanticChunks.filter((ch) => {
      if (ch.object_slug === 'workspace_file') return true;
      const rule = getObjectRule(policy, ch.object_slug);
      return rule.object_access.read && rule.row_scope === 'all' && rule.hidden_fields.length === 0;
    });
    return c.json({ ok: true, ...result, hits, semantic_chunks: safeSemanticChunks });
  });

  app.get('/v1/objects/:slug/records/:id/documents', async (c) => {
    const actor = c.get('actor');
    const documents = await workspace.listDealDocuments(actor, c.req.param('slug'), c.req.param('id'));
    return c.json({ ok: true, documents });
  });

  app.post('/v1/objects/:slug/records/:id/documents', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot attach documents');
    }
    const parsed = createDealDocumentSchema.parse(await c.req.json());
    const document = await workspace.createDealDocument(actor, c.req.param('slug'), c.req.param('id'), parsed);
    return c.json({ ok: true, document }, 201);
  });

  app.post('/v1/objects/:slug/records/:id/documents/upload', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot upload documents');
    }
    const parsed = uploadDealDocumentSchema.parse(await c.req.json());
    const bytes = Buffer.from(parsed.content_base64, 'base64');
    if (bytes.byteLength === 0 || bytes.byteLength > 5_242_880) {
      throw new CrmDomainError(413, 'FILE_TOO_LARGE', 'Uploaded file must be between 1 byte and 5 MiB');
    }
    const document = await workspace.uploadDealDocumentBlob(actor, c.req.param('slug'), c.req.param('id'), {
      title: parsed.title,
      doc_kind: parsed.doc_kind,
      filename: parsed.filename,
      content_type: parsed.content_type,
      bytes,
      share_with_buyer_portal: parsed.share_with_buyer_portal,
    });
    return c.json({ ok: true, document }, 201);
  });

  app.get('/v1/documents/:id/download', async (c) => {
    const actor = c.get('actor');
    const blob = await workspace.getDealDocumentBlob(actor, c.req.param('id'));
    if (!blob) {
      throw new CrmDomainError(404, 'DOCUMENT_BLOB_NOT_FOUND', 'Document file payload not found');
    }
    return new Response(new Uint8Array(blob.content_bytes), {
      status: 200,
      headers: {
        'content-type': blob.content_type,
        'content-disposition': `attachment; filename="${blob.filename}"`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
        etag: `"${blob.sha256_hex}"`,
      },
    });
  });

  app.post('/v1/objects/:slug/records/:id/compose-email', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot send email');
    }
    if (actor.actorKind === 'agent' || actor.agentPrincipal) {
      throw new CrmDomainError(
        403,
        'WARRANT_REQUIRED',
        'Agents cannot send external 1:1 email directly; queue an approval proposal or use governed workflows',
      );
    }
    const slug = c.req.param('slug');
    const recordId = c.req.param('id');
    const parsed = composeRecordEmailSchema.parse(await c.req.json());

    // Validate target record exists under FORCE RLS before any external mail send
    await cfg.repo.getRecord(actor, slug, recordId);

    const headerIdemKey = c.req.header('idempotency-key')?.trim() || '';
    const requestDigest = computeComposeEmailIntentDigest(slug, recordId, parsed);
    const intentKey = headerIdemKey
      ? headerIdemKey.length <= 240
        ? `compose:${headerIdemKey}`
        : `compose:sha256:${createHash('sha256').update(headerIdemKey).digest('hex')}`
      : `compose_once:${randomUUID()}`;
    const stableKey = headerIdemKey || `compose_${requestDigest.slice(0, 32)}`;
    const useDurableIntent = isLivePostgresPool(cfg.repo.pool);

    let initialTransportProvider: string = parsed.mailbox_id ? 'mailbox' : mailTransport.provider;
    if (parsed.mailbox_id && useDurableIntent) {
      const mb = await phase2.getMailbox(actor, parsed.mailbox_id).catch(() => null);
      if (mb && typeof mb.provider === 'string' && mb.provider.trim()) {
        initialTransportProvider = mb.provider.trim();
      }
    }

    let transportProvider = initialTransportProvider;
    let providerMessageId = '';
    let senderEmail = '';
    let mailboxId: string | null = parsed.mailbox_id ?? null;
    let resolvedThreadId: string | null = parsed.thread_id?.trim() || null;
    let resolvedRfcMessageId: string | null = null;
    let replyTo: string | null = null;
    let classified!: ClassifiedMailDelivery;
    let mailboxSendMeta: { personId: string | null; privacyTier: string } | null = null;
    let skipTransport = false;

    if (useDurableIntent) {
      const intentRes = await beginOutboundMailIntent(
        { pool: cfg.repo.pool, orgId: actor.orgId },
        {
          intentKey,
          requestDigest,
          recipientEmail: parsed.to_email,
          mailboxId: parsed.mailbox_id ?? null,
          transportProvider: initialTransportProvider,
          fromAddress: parsed.mailbox_id ? null : cfg.mailFrom,
          operationKey: stableKey,
          supportsProviderIdempotency: parsed.mailbox_id
            ? false
            : transportSupportsProviderIdempotency(mailTransport),
        },
      );
      if (intentRes.kind === 'conflict') {
        throw new CrmDomainError(
          409,
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency-Key was already used with a different compose-email payload.',
          { intent_key: intentKey },
        );
      }
      if (intentRes.kind === 'delivery_uncertain') {
        throw new CrmDomainError(
          409,
          'EMAIL_DELIVERY_UNCERTAIN',
          'A prior outbound email with this Idempotency-Key is still in flight or has an uncertain delivery status. Reconcile sent mail before retrying.',
          {
            intent_key: intentKey,
            state: intentRes.intent.state,
            transport_provider: intentRes.intent.transport_provider,
            provider_message_id: intentRes.intent.provider_message_id,
            last_error: intentRes.intent.last_error,
            reconciliation_required: true,
            reconciliation_guidance:
              'Check provider/SES delivery logs first. Confirm delivery via POST /v1/ops/delivery-health/outbound-mail/:intentKey/confirm-sent or release for retry via POST /v1/ops/delivery-health/outbound-mail/:intentKey/release-for-retry.',
          },
        );
      }
      if (intentRes.kind === 'completed' && intentRes.intent.response_json) {
        return c.json(intentRes.intent.response_json, 201);
      }
      if (intentRes.kind === 'resume_after_accept') {
        skipTransport = true;
        const meta = (intentRes.intent.response_json ?? {}) as Record<string, unknown>;
        transportProvider =
          intentRes.intent.transport_provider ??
          (typeof meta.transport_provider === 'string' ? meta.transport_provider : mailTransport.provider);
        providerMessageId =
          intentRes.intent.provider_message_id ??
          (typeof meta.provider_message_id === 'string' ? meta.provider_message_id : '');
        senderEmail = typeof meta.sender_email === 'string' ? meta.sender_email : cfg.mailFrom;
        mailboxId = intentRes.intent.mailbox_id ?? (typeof meta.mailbox_id === 'string' ? meta.mailbox_id : mailboxId);
        resolvedThreadId = typeof meta.thread_id === 'string' ? meta.thread_id : resolvedThreadId;
        resolvedRfcMessageId = typeof meta.rfc_message_id === 'string' ? meta.rfc_message_id : null;
        replyTo = typeof meta.reply_to === 'string' ? meta.reply_to : null;
        classified = classifyMailDeliveryResult({
          provider: transportProvider,
          messageId: providerMessageId,
          simulated: intentRes.intent.simulated,
          delivery_status:
            typeof meta.delivery_status === 'string'
              ? (meta.delivery_status as MailboxDeliveryStatus)
              : undefined,
        });
        if (mailboxId) {
          mailboxSendMeta = {
            personId: typeof meta.person_id === 'string' ? meta.person_id : null,
            privacyTier: typeof meta.privacy_tier === 'string' ? meta.privacy_tier : 'metadata_only',
          };
        }
      }
    }

    if (!skipTransport) {
      try {
        if (parsed.mailbox_id) {
          const sent = await executeMailboxSendForActor(appCtx, actor, parsed.mailbox_id, {
            toEmail: parsed.to_email,
            subject: parsed.subject,
            text: parsed.text,
            threadId: parsed.thread_id,
            inReplyTo: parsed.in_reply_to_message_id,
            references: parsed.references,
            idempotencyKey: stableKey,
            explicitAccessToken: c.req.header('x-connect-access-token') ?? undefined,
          });
          transportProvider = sent.provider;
          providerMessageId = sent.externalMessageId;
          senderEmail = sent.senderEmail;
          resolvedThreadId = sent.threadId;
          resolvedRfcMessageId = sent.rfcMessageId;
          classified = sent.classified;
          mailboxSendMeta = {
            personId: sent.state.personId,
            privacyTier: String(sent.mailbox.privacy_tier ?? 'metadata_only'),
          };
        } else {
          // Fail closed if recipient has durable suppression or withdrawn consent (primary, secondary, renamed, or archived)
          if (isLivePostgresPool(cfg.repo.pool)) {
            const sup = await checkEmailSuppression(cfg.repo.pool, actor.orgId, parsed.to_email);
            if (sup.suppressed) {
              throw new MailPolicyError(
                'CONSENT_WITHDRAWN',
                `Cannot send email to ${parsed.to_email}: recipient is suppressed (${sup.reason ?? 'consent_withdrawn'})`,
              );
            }
          } else {
            const resolved = await wave6.resolveContactAndOpenDealByEmail(actor, parsed.to_email);
            if (resolved.person && String(resolved.person.consent_state) === 'withdrawn') {
              throw new MailPolicyError(
                'CONSENT_WITHDRAWN',
                `Cannot send email to ${parsed.to_email}: recipient withdrew consent`,
              );
            }
          }

          replyTo =
            resolveOutboundRecordReplyTo({
              orgId: actor.orgId,
              targetKind: slug,
              recordId,
              replyToDomain: cfg.replyToDomain,
              replySigningSecret: cfg.replySigningSecret,
              fallbackReplyTo: cfg.mailFrom,
              allowArchwayHostedDefault: cfg.allowArchwayHostedReplyDomain,
            }) ?? null;
          const sent = await mailTransport.send({
            to: [parsed.to_email],
            from: cfg.mailFrom,
            replyTo: replyTo ?? undefined,
            subject: parsed.subject,
            text: parsed.text,
            category: 'quote_proposal',
            idempotencyKey: stableKey,
            orgId: actor.orgId,
            tags: { org_id: actor.orgId, object_slug: slug, record_id: recordId },
          });
          transportProvider = sent.provider;
          providerMessageId = sent.messageId;
          senderEmail = cfg.mailFrom;
          classified = classifyMailDeliveryResult({
            provider: sent.provider,
            messageId: sent.messageId,
            shadow: shadow?.enabled,
          });
        }
      } catch (transportErr) {
        const errCode =
          transportErr instanceof CrmDomainError || transportErr instanceof MailPolicyError
            ? transportErr.code
            : null;
        const classifiedErr = classifyMailSendError(transportErr);
        const isMailboxPreSendBlock =
          errCode === 'MAILBOX_CREDENTIALS_UNAVAILABLE' ||
          errCode === 'MAILBOX_INSUFFICIENT_SCOPE' ||
          errCode === 'MAILBOX_NOT_FOUND';
        const isExplicitUncertain =
          errCode === 'MAILBOX_DELIVERY_UNCONFIRMED' ||
          errCode === 'MAILBOX_SEND_DELIVERY_UNCERTAIN' ||
          errCode === 'EMAIL_DELIVERY_UNCERTAIN' ||
          errCode === 'DELIVERY_UNCERTAIN';
        const isDefinitePreSend =
          !isExplicitUncertain && (isMailboxPreSendBlock || classifiedErr.definitePreSendFailure);
        const supportsIdem = parsed.mailbox_id
          ? false
          : transportSupportsProviderIdempotency(mailTransport);
        const isUncertain = isExplicitUncertain || (!supportsIdem && !isDefinitePreSend);
        const errMsg = transportErr instanceof Error ? transportErr.message : String(transportErr);
        const effectiveProvider = transportProvider || initialTransportProvider || null;

        if (useDurableIntent) {
          if (isUncertain) {
            await markOutboundMailIntentUncertain(
              { pool: cfg.repo.pool, orgId: actor.orgId },
              { intentKey, error: errMsg, transportProvider: effectiveProvider },
            ).catch(() => {});
          } else {
            await markOutboundMailIntentFailed(
              { pool: cfg.repo.pool, orgId: actor.orgId },
              {
                intentKey,
                error: errMsg,
                transportProvider: effectiveProvider,
                definitePreSendFailure: isDefinitePreSend,
              },
            ).catch(() => {});
          }
        }
        if (useDurableIntent && isUncertain && !isExplicitUncertain) {
          throw new CrmDomainError(
            502,
            'EMAIL_DELIVERY_UNCERTAIN',
            `Outbound email delivery outcome is uncertain via non-idempotent provider '${effectiveProvider ?? 'unknown'}': ${errMsg}. Reconcile provider logs before retrying.`,
            {
              intent_key: intentKey,
              state: 'delivery_uncertain',
              transport_provider: effectiveProvider,
              reconciliation_required: true,
              reconciliation_guidance:
                'Check provider/SES delivery logs first. Confirm delivery via POST /v1/ops/delivery-health/outbound-mail/:intentKey/confirm-sent or release for retry via POST /v1/ops/delivery-health/outbound-mail/:intentKey/release-for-retry.',
            },
          );
        }
        throw transportErr;
      }

      if (useDurableIntent) {
        try {
          await markOutboundMailIntentAccepted(
            { pool: cfg.repo.pool, orgId: actor.orgId },
            {
              intentKey,
              transportProvider,
              providerMessageId,
              simulated: classified.simulated,
              mailboxId,
              acceptedMetadata: {
                object_slug: slug,
                record_id: recordId,
                actor_id: actor.actorId,
                transport_provider: transportProvider,
                provider_message_id: providerMessageId,
                sender_email: senderEmail,
                mailbox_id: mailboxId,
                thread_id: resolvedThreadId,
                rfc_message_id: resolvedRfcMessageId,
                reply_to: replyTo,
                delivery_status: classified.delivery_status,
                event_name: classified.event_name,
                person_id: mailboxSendMeta?.personId ?? null,
                privacy_tier: mailboxSendMeta?.privacyTier ?? null,
              },
            },
          );
        } catch (acceptErr) {
          await markOutboundMailIntentUncertain(
            { pool: cfg.repo.pool, orgId: actor.orgId },
            {
              intentKey,
              error: acceptErr instanceof Error ? acceptErr.message : String(acceptErr),
              transportProvider,
              providerMessageId,
            },
          ).catch(() => {});
          throw acceptErr;
        }
      }
    }

    const summary = classified.simulated
      ? mailboxId
        ? `[Simulated (${transportProvider})] Email via ${senderEmail} to ${parsed.to_email}: ${parsed.subject}`
        : `[Simulated (${transportProvider})] Email to ${parsed.to_email}: ${parsed.subject}`
      : mailboxId
        ? `Email via ${senderEmail} to ${parsed.to_email}: ${parsed.subject}`
        : `Email to ${parsed.to_email}: ${parsed.subject}`;

    const activity = await cfg.repo.createActivity(actor, {
      object_slug: slug,
      record_id: recordId,
      kind: 'email',
      summary,
      body_text: parsed.text,
      visibility_level: 'workspace',
      skip_contact_touch: classified.simulated,
    });

    if (mailboxId && mailboxSendMeta && !classified.simulated) {
      await phase2.recordOutboundMailboxSendEvent(actor, {
        mailboxId,
        externalMessageId: providerMessageId,
        toEmail: parsed.to_email,
        personId: slug === 'person' ? recordId : mailboxSendMeta.personId,
        companyId: slug === 'company' ? recordId : null,
        activityId: typeof activity.id === 'string' ? activity.id : null,
        privacyTier: mailboxSendMeta.privacyTier,
        threadId: resolvedThreadId,
        rfcMessageId: resolvedRfcMessageId,
        inReplyTo: parsed.in_reply_to_message_id ?? null,
        subjectMetadata: parsed.subject,
      });
    }

    const deliveryMetadata = {
      simulated: classified.simulated,
      delivery_status: classified.delivery_status,
      transport: transportProvider,
      sender_email: senderEmail,
      ...(mailboxId ? { mailbox_id: mailboxId } : {}),
      ...(resolvedThreadId ? { thread_id: resolvedThreadId } : {}),
    };

    const activityResponse = {
      ...activity,
      simulated: classified.simulated,
      delivery_status: classified.delivery_status,
      transport: transportProvider,
      delivery_metadata: deliveryMetadata,
    };

    const responseBody = {
      ok: true,
      provider: transportProvider,
      transport_provider: transportProvider,
      sender_email: senderEmail,
      mailbox_id: mailboxId,
      thread_id: resolvedThreadId,
      providerMessageId,
      simulated: classified.simulated,
      delivery_status: classified.delivery_status,
      replyTo,
      activity: activityResponse,
    };

    if (useDurableIntent) {
      await completeOutboundMailIntent(
        { pool: cfg.repo.pool, orgId: actor.orgId },
        {
          intentKey,
          activityId: typeof activity.id === 'string' ? activity.id : null,
          responseJson: responseBody,
        },
      );
    }

    await events.emit(actor.orgId, classified.event_name, {
      object_slug: slug,
      record_id: recordId,
      to_email: parsed.to_email,
      sender_email: senderEmail,
      mailbox_id: mailboxId,
      thread_id: resolvedThreadId,
      subject: parsed.subject,
      provider: transportProvider,
      transport_provider: transportProvider,
      provider_message_id: providerMessageId,
      simulated: classified.simulated,
      delivery_status: classified.delivery_status,
      occurred_at: new Date().toISOString(),
    });

    return c.json(responseBody, 201);
  });

  app.get('/v1/memory', async (c) => {
    const actor = c.get('actor');
    const memories = await workspace.listAccountMemories(actor, {
      objectSlug: c.req.query('object_slug') ?? undefined,
      recordId: c.req.query('record_id') ?? undefined,
      category: c.req.query('category') ?? undefined,
      limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
    });
    return c.json({ ok: true, memories });
  });

  app.post('/v1/memory', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot record institutional memories');
    }
    const parsed = createAccountMemorySchema.parse(await c.req.json());
    const memory = await workspace.createAccountMemory(actor, parsed);
    await events.emit(actor.orgId, 'crm_memory_recorded', {
      object_slug: parsed.object_slug,
      record_id: parsed.record_id,
      category: parsed.category,
      summary: parsed.summary,
      occurred_at: new Date().toISOString(),
    });
    return c.json({ ok: true, memory }, 201);
  });

  app.post('/v1/objects/:slug/records/:id/enrich', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot enrich records');
    }
    const raw = await c.req.json().catch(() => ({}));
    const parsed = enrichRecordRequestSchema.parse(raw);
    const enrichment = await enrichRecordWithOrgPolicy(
      { ...workerDeps, v24, fetchImpl: cfg.enrichmentFetch },
      actor,
      c.req.param('slug'),
      c.req.param('id'),
      parsed,
    );
    return c.json({ ok: true, enrichment });
  });

  app.get('/v1/deleted-items', async (c) => {
    const actor = c.get('actor');
    const items = await v23.listDeletedItems(actor, {
      objectSlug: c.req.query('object_slug') || undefined,
      limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
    });
    return c.json({ ok: true, items });
  });

  app.post('/v1/objects/:slug/records/:id/restore', async (c) => {
    const actor = c.get('actor');
    const out = await restoreDeletedRecordForActor(appCtx, actor, c.req.param('slug'), c.req.param('id'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/validation-rules', async (c) => {
    const actor = c.get('actor');
    const rules = await v23.listValidationRules(actor, c.req.query('object_slug') || undefined);
    return c.json({ ok: true, rules });
  });

  app.post('/v1/validation-rules', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawName = String(body.name ?? '').trim();
    const rawSlug =
      typeof body.slug === 'string' && body.slug.trim()
        ? body.slug.trim()
        : rawName.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'custom_rule';
    const rule = await v23.upsertValidationRule(actor, {
      object_slug: String(body.object_slug ?? 'deal'),
      slug: rawSlug,
      name: rawName || rawSlug,
      description: typeof body.description === 'string' ? body.description : undefined,
      enabled: body.enabled !== false,
      conditions: (body.conditions ?? body.conditions_json ?? {}) as Record<string, unknown>,
      requirements: (body.requirements ?? body.requirements_json ?? {}) as Record<string, unknown>,
    });
    return c.json({ ok: true, rule }, 201);
  });

  app.delete('/v1/validation-rules/:id', async (c) => {
    const actor = c.get('actor');
    const out = await v23.deleteValidationRuleById(actor, c.req.param('id'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/formula-fields', async (c) => {
    const actor = c.get('actor');
    const fields = await v23.listFormulaFields(actor, c.req.query('object_slug') || undefined);
    return c.json({ ok: true, fields });
  });

  app.post('/v1/formula-fields', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const expr = String(body.expression ?? '').trim();
    try {
      parseFormulaExpression(expr);
    } catch (err) {
      throw new CrmDomainError(422, 'INVALID_FORMULA_EXPRESSION', err instanceof Error ? err.message : 'Invalid formula expression');
    }
    const field = await v23.upsertFormulaField(actor, {
      object_slug: String(body.object_slug ?? 'deal'),
      slug: String(body.slug ?? ''),
      label: String(body.label ?? body.slug ?? ''),
      description: typeof body.description === 'string' ? body.description : undefined,
      output_type: (body.output_type === 'currency' || body.output_type === 'text' || body.output_type === 'boolean'
        ? body.output_type
        : 'number'),
      expression: expr,
      enabled: body.enabled !== false,
    });
    return c.json({ ok: true, field }, 201);
  });

  app.delete('/v1/formula-fields/:id', async (c) => {
    const actor = c.get('actor');
    const out = await v23.deleteFormulaFieldById(actor, c.req.param('id'));
    return c.json({ ok: true, ...out });
  });
}
