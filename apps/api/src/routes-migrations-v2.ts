import type { Context, Hono } from 'hono';
import {
  commitMigrationV2JobRequestSchema,
  createMigrationV2JobRequestSchema,
  migrationV2JobStatusSchema,
  planMigrationV2JobRequestSchema,
  rollbackMigrationV2JobRequestSchema,
  stageMigrationV2ChunkRequestSchema,
} from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import {
  CrmDomainError,
  CrmMigrationV2Repository,
  formatMigrationReconciliationCsv,
  type ActorContext,
  type CrmRepository,
} from '@archwayai/crm-db';
import { buildWarrantBinding, type ActionLedgerPort } from '@archwayai/crm-mcp';
import type { EventEmitterPort } from './events.js';

type ApiVariables = {
  actor: ActorContext;
  scimScopes?: string[];
};

type ApiContext = Context<{ Variables: ApiVariables }>;

export interface MigrationV2RoutesDeps {
  repo: CrmRepository;
  migrationsV2: CrmMigrationV2Repository;
  events: EventEmitterPort;
  ledger?: ActionLedgerPort;
  isLocalLedger?: boolean;
}

interface VerifiedWarrant {
  actionId: string;
  warrantToken: string;
}

type WarrantGateOutcome =
  | { allowed: true; warrant: VerifiedWarrant }
  | { allowed: false; response: Response };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuidParam(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!UUID_RE.test(trimmed)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid ${label} UUID '${raw}'`);
  }
  return trimmed;
}

function isAgentActor(actor: ActorContext): boolean {
  return actor.actorKind === 'agent' || Boolean(actor.agentPrincipal);
}

function extractWarrantToken(bodyToken: string | undefined, headerToken: string | undefined): string | undefined {
  const raw = bodyToken ?? headerToken;
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

async function readJsonObject(c: ApiContext, opts: { allowEmpty?: boolean } = {}): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (!text.trim()) {
    if (opts.allowEmpty) return {};
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be a JSON object');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function buildWarrantIdempotencyKey(
  orgId: string,
  action: string,
  target: string,
  input: Record<string, unknown>,
): string {
  const digest = sha256Hex(JSON.stringify({ orgId, action, target, input })).slice(0, 24);
  return `crm_w12a_${action.replace(/[^a-z0-9]/gi, '_')}_${digest}`;
}

export function registerMigrationV2Routes(
  app: Hono<{ Variables: ApiVariables }>,
  deps: MigrationV2RoutesDeps,
): void {
  const { migrationsV2, events, ledger, isLocalLedger } = deps;

  const assertMigrationAdminRole = (actor: ActorContext, actionLabel: string): void => {
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', `Admin role is required to ${actionLabel}`);
    }
  };

  /**
   * Enforces pre-verified Action Ledger `war_v1` warrants keyed by `warrant.actionId`
   * for agent-triggered migration commit and rollback operations (per AGENTS.md).
   */
  const enforceMigrationAgentWarrant = async (
    c: ApiContext,
    actor: ActorContext,
    spec: {
      action: 'crm.migration.commit' | 'crm.migration.rollback' | 'crm.bulk_manifest.rollback';
      target: string;
      warrantToken: string | undefined;
      message: string;
      input: Record<string, unknown>;
      details: Record<string, unknown>;
    },
  ): Promise<WarrantGateOutcome> => {
    const binding = buildWarrantBinding({
      action: spec.action,
      target: spec.target,
      subject: `org:${actor.orgId}`,
      input: spec.input,
    });

    if (spec.warrantToken) {
      if (!ledger) {
        throw new CrmDomainError(
          403,
          'APPROVAL_REQUIRED',
          'Archway Action Ledger must be configured to verify approval warrants for agent migrations',
          { ...spec.details, action: spec.action, ledger_configured: false, requires_warrant: true },
        );
      }
      const verified = await ledger.verifyWarrant(spec.warrantToken, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (!verified.valid || !verified.actionId) {
        throw new CrmDomainError(
          403,
          'INVALID_WARRANT',
          verified.reason ?? spec.message,
          { ...spec.details, action: spec.action, reason: verified.reason ?? 'invalid_warrant' },
        );
      }
      return {
        allowed: true,
        warrant: { actionId: verified.actionId, warrantToken: spec.warrantToken },
      };
    }

    if (!ledger) {
      throw new CrmDomainError(403, 'APPROVAL_REQUIRED', spec.message, {
        ...spec.details,
        action: spec.action,
        ledger_configured: false,
        requires_warrant: true,
      });
    }

    const proposal = await ledger.propose({
      action: binding.action,
      target: binding.target,
      subject: binding.subject,
      input: binding.input,
      risk: 'high',
      idempotencyKey: buildWarrantIdempotencyKey(actor.orgId, binding.action, binding.target, binding.input),
    });

    if (proposal.status === 'denied') {
      throw new CrmDomainError(
        403,
        'ACTION_DENIED',
        proposal.reason || `Action '${spec.action}' denied by Action Ledger`,
        { ...spec.details, action: spec.action, actionId: proposal.actionId },
      );
    }

    if (proposal.status === 'pending_approval') {
      await events.emit(actor.orgId, 'crm_approval_requested', {
        kind: spec.action,
        target: spec.target,
        action_id: proposal.actionId,
        approval_url: proposal.approvalUrl,
        occurred_at: new Date().toISOString(),
      });

      return {
        allowed: false,
        response: c.json(
          {
            ok: false,
            governed: 'pending_approval' as const,
            actionId: proposal.actionId,
            approvalUrl: proposal.approvalUrl,
            error: {
              code: 'APPROVAL_REQUIRED',
              message: spec.message,
              details: {
                ...spec.details,
                action: spec.action,
                governed: 'pending_approval',
                actionId: proposal.actionId,
                approvalUrl: proposal.approvalUrl,
                requires_warrant: true,
              },
            },
          },
          403,
        ),
      };
    }

    if (!proposal.warrantToken || !proposal.actionId) {
      throw new CrmDomainError(403, 'APPROVAL_REQUIRED', spec.message, {
        ...spec.details,
        action: spec.action,
        requires_warrant: true,
      });
    }

    if (isLocalLedger) {
      const verified = await ledger.verifyWarrant(proposal.warrantToken, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (!verified.valid || !verified.actionId) {
        throw new CrmDomainError(
          403,
          'INVALID_WARRANT',
          verified.reason ?? spec.message,
          { ...spec.details, action: spec.action, reason: verified.reason ?? 'invalid_warrant' },
        );
      }
      return {
        allowed: true,
        warrant: { actionId: verified.actionId, warrantToken: proposal.warrantToken },
      };
    }

    return {
      allowed: true,
      warrant: { actionId: proposal.actionId, warrantToken: proposal.warrantToken },
    };
  };

  const runWithWarrantOutcome = async <T>(
    warrant: VerifiedWarrant | null,
    providerRef: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    try {
      const result = await fn();
      if (warrant && ledger) {
        await ledger.complete(warrant.actionId, warrant.warrantToken, 'succeeded', providerRef);
      }
      return result;
    } catch (err) {
      if (warrant && ledger) {
        await ledger.complete(warrant.actionId, warrant.warrantToken, 'failed', providerRef).catch(() => {});
      }
      throw err;
    }
  };

  // =========================================================================
  // 1. POST /v1/migrations/jobs
  // =========================================================================
  app.post('/v1/migrations/jobs', async (c) => {
    const actor = c.get('actor');
    assertMigrationAdminRole(actor, 'create migration jobs');
    const parsed = createMigrationV2JobRequestSchema.parse(await readJsonObject(c));
    const job = await migrationsV2.createMigrationJob(actor, {
      source: parsed.source,
      options: parsed.options,
    });
    return c.json({ ok: true, job }, 201);
  });

  // =========================================================================
  // 2. GET /v1/migrations/jobs
  // =========================================================================
  app.get('/v1/migrations/jobs', async (c) => {
    const actor = c.get('actor');
    assertMigrationAdminRole(actor, 'list migration jobs');
    const rawStatus = c.req.query('status')?.trim();
    const rawLimit = c.req.query('limit')?.trim();

    let status: ReturnType<typeof migrationV2JobStatusSchema.parse> | undefined;
    if (rawStatus) {
      const check = migrationV2JobStatusSchema.safeParse(rawStatus);
      if (!check.success) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid migration job status '${rawStatus}'`);
      }
      status = check.data;
    }

    let limit = 25;
    if (rawLimit) {
      if (!/^\d+$/.test(rawLimit)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'limit must be an integer between 1 and 100');
      }
      const n = Number(rawLimit);
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'limit must be an integer between 1 and 100');
      }
      limit = n;
    }

    c.header('cache-control', 'no-store');
    const jobs = await migrationsV2.listMigrationJobs(actor, { status, limit });
    return c.json({ ok: true, jobs });
  });

  // =========================================================================
  // 3. GET /v1/migrations/jobs/:id
  // =========================================================================
  app.get('/v1/migrations/jobs/:id', async (c) => {
    const actor = c.get('actor');
    assertMigrationAdminRole(actor, 'view migration jobs');
    const jobId = assertUuidParam(c.req.param('id'), 'migration job id');
    c.header('cache-control', 'no-store');
    const detail = await migrationsV2.getMigrationJob(actor, jobId);
    return c.json({ ok: true, ...detail });
  });

  // =========================================================================
  // 4. POST /v1/migrations/jobs/:id/chunks
  // =========================================================================
  app.post('/v1/migrations/jobs/:id/chunks', async (c) => {
    const actor = c.get('actor');
    assertMigrationAdminRole(actor, 'stage migration chunks');
    const jobId = assertUuidParam(c.req.param('id'), 'migration job id');
    const parsed = stageMigrationV2ChunkRequestSchema.parse(await readJsonObject(c));
    const out = await migrationsV2.stageMigrationChunk(actor, jobId, {
      entityType: parsed.entity_type,
      chunkIndex: parsed.chunk_index,
      fileSha256: parsed.file_sha256,
      rowStart: parsed.row_start,
      rowCount: parsed.row_count,
      totalChunks: parsed.total_chunks,
      expectedRows: parsed.expected_rows,
      csvText: parsed.payload_csv,
    });
    return c.json({ ok: true, chunk: out.chunk, job: out.job }, 201);
  });

  // =========================================================================
  // 5. POST /v1/migrations/jobs/:id/plan
  // =========================================================================
  app.post('/v1/migrations/jobs/:id/plan', async (c) => {
    const actor = c.get('actor');
    assertMigrationAdminRole(actor, 'plan migration jobs');
    const jobId = assertUuidParam(c.req.param('id'), 'migration job id');
    const parsed = planMigrationV2JobRequestSchema.parse(await readJsonObject(c, { allowEmpty: true }));
    const plan = await migrationsV2.planMigrationJob(actor, jobId, {
      defaultPipelineSlug: parsed.default_pipeline_slug,
      numberFormat: parsed.number_format,
      dateFormat: parsed.date_format,
      timezone: parsed.timezone,
      confirmAmbiguousMatches: parsed.confirm_ambiguous_matches,
      preserveCustomSchema: parsed.preserve_custom_schema,
      createMissingCustomFields: parsed.create_missing_custom_fields,
      dedupeStrategy: parsed.dedupe_strategy,
      ownerMap: parsed.owner_map,
      pipelineMap: parsed.pipeline_map,
      stageMap: parsed.stage_map,
      columnMaps: parsed.column_maps,
      targetListName: parsed.target_list_name,
      listName: parsed.list_name,
      listFilename: parsed.list_filename,
      manifest: parsed.manifest,
    });
    return c.json({ ok: true, plan });
  });

  // =========================================================================
  // 6. POST /v1/migrations/jobs/:id/commit (warrant-gated for agent actors)
  // =========================================================================
  app.post('/v1/migrations/jobs/:id/commit', async (c) => {
    const actor = c.get('actor');
    assertMigrationAdminRole(actor, 'commit migration jobs');
    const jobId = assertUuidParam(c.req.param('id'), 'migration job id');
    const parsed = commitMigrationV2JobRequestSchema.parse(await readJsonObject(c, { allowEmpty: true }));

    let verifiedWarrant: VerifiedWarrant | null = null;
    if (isAgentActor(actor)) {
      const warrantToken = extractWarrantToken(parsed.warrant_token, c.req.header('x-archway-warrant'));
      const gate = await enforceMigrationAgentWarrant(c, actor, {
        action: 'crm.migration.commit',
        target: `migration_job:${jobId}`,
        warrantToken,
        message: `Agent commit of migration job '${jobId}' requires a pre-verified Action Ledger war_v1 warrant`,
        input: {
          job_id: jobId,
          expected_plan_sha256: parsed.expected_plan_sha256 ?? null,
        },
        details: { job_id: jobId },
      });
      if (!gate.allowed) return gate.response;
      verifiedWarrant = gate.warrant;
    }

    const effectiveActor: ActorContext = verifiedWarrant
      ? { ...actor, ledgerReceiptId: verifiedWarrant.actionId }
      : actor;

    const out = await runWithWarrantOutcome(verifiedWarrant, jobId, () =>
      migrationsV2.commitMigrationJob(effectiveActor, jobId, {
        chunkLimit: parsed.chunk_limit,
        expectedPlanSha256: parsed.expected_plan_sha256,
      }),
    );

    await events.emit(actor.orgId, 'crm_migration_committed', {
      job_id: jobId,
      source: out.job.source,
      status: out.job.status,
      balanced: out.reconciliation.balanced,
      clean: out.reconciliation.clean,
      committed_chunks: out.committed_chunks,
      remaining_chunks: out.remaining_chunks,
      actor_id: actor.actorId,
      warrant_action_id: verifiedWarrant?.actionId ?? null,
      occurred_at: new Date().toISOString(),
    });

    return c.json({
      ok: true,
      job: out.job,
      reconciliation: out.reconciliation,
      committed_chunks: out.committed_chunks,
      remaining_chunks: out.remaining_chunks,
    });
  });

  // =========================================================================
  // 7. GET /v1/migrations/jobs/:id/reconciliation (JSON + ?format=csv)
  // =========================================================================
  app.get('/v1/migrations/jobs/:id/reconciliation', async (c) => {
    const actor = c.get('actor');
    assertMigrationAdminRole(actor, 'view migration reconciliation reports');
    const jobId = assertUuidParam(c.req.param('id'), 'migration job id');
    const formatRaw = c.req.query('format')?.trim().toLowerCase() ?? 'json';
    if (formatRaw !== 'json' && formatRaw !== 'csv') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', `Unsupported reconciliation format '${formatRaw}' (expected json or csv)`);
    }
    const reconciliation = await migrationsV2.getMigrationReconciliation(actor, jobId, {
      includeItems: true,
    });
    if (formatRaw === 'csv') {
      const csv = formatMigrationReconciliationCsv(reconciliation);
      return new Response(csv, {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="migration-${jobId}-reconciliation.csv"`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    c.header('cache-control', 'no-store');
    return c.json({ ok: true, reconciliation });
  });

  // =========================================================================
  // 8. POST /v1/migrations/jobs/:id/rollback (warrant-gated for agent actors)
  // =========================================================================
  app.post('/v1/migrations/jobs/:id/rollback', async (c) => {
    const actor = c.get('actor');
    assertMigrationAdminRole(actor, 'rollback migration jobs');
    const jobId = assertUuidParam(c.req.param('id'), 'migration job id');
    const parsed = rollbackMigrationV2JobRequestSchema.parse(await readJsonObject(c, { allowEmpty: true }));
    const effectiveSkipModified = Boolean(parsed.skip_modified || parsed.force_skip_modified);

    let verifiedWarrant: VerifiedWarrant | null = null;
    if (!parsed.dry_run && isAgentActor(actor)) {
      const warrantToken = extractWarrantToken(parsed.warrant_token, c.req.header('x-archway-warrant'));
      const gate = await enforceMigrationAgentWarrant(c, actor, {
        action: 'crm.migration.rollback',
        target: `migration_job:${jobId}`,
        warrantToken,
        message: `Agent rollback of migration job '${jobId}' requires a pre-verified Action Ledger war_v1 warrant`,
        input: {
          job_id: jobId,
          force: parsed.force,
          force_skip_modified: effectiveSkipModified,
          reason: parsed.reason ?? null,
        },
        details: { job_id: jobId, force: parsed.force, skip_modified: effectiveSkipModified },
      });
      if (!gate.allowed) return gate.response;
      verifiedWarrant = gate.warrant;
    }

    const effectiveActor: ActorContext = verifiedWarrant
      ? { ...actor, ledgerReceiptId: verifiedWarrant.actionId }
      : actor;

    const rollback = await runWithWarrantOutcome(verifiedWarrant, jobId, () =>
      migrationsV2.rollbackMigrationJob(effectiveActor, jobId, {
        reason: parsed.reason,
        force: parsed.force,
        skipModified: parsed.skip_modified,
        forceSkipModified: parsed.force_skip_modified,
        dryRun: parsed.dry_run,
      }),
    );

    if (!parsed.dry_run) {
      await events.emit(actor.orgId, 'crm_migration_rolled_back', {
        job_id: jobId,
        status: rollback.status,
        reverted_created: rollback.reverted_created,
        reverted_updated: rollback.reverted_updated,
        preserved_suppressions_count: rollback.preserved_suppressions_count,
        actor_id: actor.actorId,
        warrant_action_id: verifiedWarrant?.actionId ?? null,
        occurred_at: new Date().toISOString(),
      });
    }

    return c.json({ ok: true, rollback });
  });

  // =========================================================================
  // 9. DELETE /v1/migrations/jobs/:id/staged-payloads (admin-only purge)
  // =========================================================================
  app.delete('/v1/migrations/jobs/:id/staged-payloads', async (c) => {
    const actor = c.get('actor');
    assertMigrationAdminRole(actor, 'purge staged migration payloads');
    const jobId = assertUuidParam(c.req.param('id'), 'migration job id');
    c.header('cache-control', 'no-store');
    const purge = await migrationsV2.purgeMigrationStagedPayloads(actor, jobId);
    return c.json({ ok: true, purge });
  });

  // =========================================================================
  // 10. POST /v1/bulk/csv/manifests/:id/rollback (warrant-gated for agent actors)
  // =========================================================================
  app.post('/v1/bulk/csv/manifests/:id/rollback', async (c) => {
    const actor = c.get('actor');
    assertMigrationAdminRole(actor, 'rollback CSV import manifests');
    const manifestId = assertUuidParam(c.req.param('id'), 'import manifest id');
    const parsed = rollbackMigrationV2JobRequestSchema.parse(await readJsonObject(c, { allowEmpty: true }));
    const effectiveSkipModified = Boolean(parsed.skip_modified || parsed.force_skip_modified);

    let verifiedWarrant: VerifiedWarrant | null = null;
    if (!parsed.dry_run && isAgentActor(actor)) {
      const warrantToken = extractWarrantToken(parsed.warrant_token, c.req.header('x-archway-warrant'));
      const gate = await enforceMigrationAgentWarrant(c, actor, {
        action: 'crm.bulk_manifest.rollback',
        target: `import_manifest:${manifestId}`,
        warrantToken,
        message: `Agent rollback of CSV import manifest '${manifestId}' requires a pre-verified Action Ledger war_v1 warrant`,
        input: {
          manifest_id: manifestId,
          force: parsed.force,
          force_skip_modified: effectiveSkipModified,
          reason: parsed.reason ?? null,
        },
        details: { manifest_id: manifestId, force: parsed.force, skip_modified: effectiveSkipModified },
      });
      if (!gate.allowed) return gate.response;
      verifiedWarrant = gate.warrant;
    }

    const effectiveActor: ActorContext = verifiedWarrant
      ? { ...actor, ledgerReceiptId: verifiedWarrant.actionId }
      : actor;

    const rollback = await runWithWarrantOutcome(verifiedWarrant, manifestId, () =>
      migrationsV2.rollbackImportManifest(effectiveActor, manifestId, {
        reason: parsed.reason,
        force: parsed.force,
        skipModified: parsed.skip_modified,
        forceSkipModified: parsed.force_skip_modified,
        dryRun: parsed.dry_run,
      }),
    );

    if (!parsed.dry_run) {
      await events.emit(actor.orgId, 'crm_import_manifest_rolled_back', {
        manifest_id: manifestId,
        status: rollback.status,
        reverted_created: rollback.reverted_created,
        reverted_updated: rollback.reverted_updated,
        preserved_suppressions_count: rollback.preserved_suppressions_count,
        actor_id: actor.actorId,
        warrant_action_id: verifiedWarrant?.actionId ?? null,
        occurred_at: new Date().toISOString(),
      });
    }

    return c.json({ ok: true, rollback });
  });
}
