import { Hono } from 'hono';
import {
  batchUpsertRequestSchema,
  compositeRequestSchema,
  createBulkJobRequestSchema,
  createLinkRequestSchema,
  createQuoteRequestSchema,
  mergeRecordsRequestSchema,
} from '@archwayai/crm-contracts';
import {
  CrmDomainError,
  type ActorContext,
  type CrmRepository,
} from '@archwayai/crm-db';
import { loadCrmFlowExtensionManifest } from '@archwayai/crm-flow-extension';
import {
  KernelError,
  type CursorSpec,
  type FilterNode,
  type SortSpec,
} from '@archwayai/crm-kernel-wasm';
import type { TransactionalMailTransport } from '@archwayai/crm-mail';
import {
  executeGovernedQuoteSend,
  handleCrmMcpRequest,
  type ActionLedgerPort,
  type JsonRpcRequest,
} from '@archwayai/crm-mcp';
import { ConnectionsEventEmitter, type EventEmitterPort } from './events.js';

export interface CrmApiConfig {
  repo: CrmRepository;
  mail: TransactionalMailTransport;
  mailFrom: string;
  replyToDomain: string;
  replySigningSecret: string;
  ledger?: ActionLedgerPort;
  events?: EventEmitterPort;
  auth: {
    standaloneToken?: string;
    defaultOrgId?: string;
    verifyToken?: (token: string, headers: Headers) => Promise<ActorContext | null>;
  };
}

type ApiVariables = {
  actor: ActorContext;
};

export function createCrmApp(cfg: CrmApiConfig) {
  const app = new Hono<{ Variables: ApiVariables }>();
  const events: EventEmitterPort = cfg.events ?? new ConnectionsEventEmitter();
  const mcpRuntime = {
    repo: cfg.repo,
    mail: cfg.mail,
    mailFrom: cfg.mailFrom,
    replyToDomain: cfg.replyToDomain,
    replySigningSecret: cfg.replySigningSecret,
    ledger: cfg.ledger,
  };

  // Global error handler translating domain/kernel/Zod errors cleanly
  app.onError((err, c) => {
    if (err instanceof CrmDomainError) {
      return c.json(
        { ok: false, error: { code: err.code, message: err.message, details: err.details } },
        err.status as 400 | 403 | 404 | 409 | 422,
      );
    }
    if (err instanceof KernelError) {
      return c.json({ ok: false, error: { code: err.code, message: err.message } }, 400);
    }
    if (err && typeof err === 'object' && 'name' in err && err.name === 'ZodError') {
      return c.json({ ok: false, error: { code: 'INVALID_REQUEST', message: err.message } }, 422);
    }
    return c.json(
      { ok: false, error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : 'Internal error' } },
      500,
    );
  });

  app.get('/healthz', (c) => c.json({ ok: true, service: 'archway-crm-api', version: '0.1.0' }));
  app.get('/readyz', (c) => c.json({ ok: true, ready: true }));
  app.get('/v1/extensions/manifest', (c) => c.json(loadCrmFlowExtensionManifest()));

  // Fail-closed authentication middleware for all /v1/* mutations and reads
  app.use('/v1/*', async (c, next) => {
    if (c.req.path === '/v1/extensions/manifest') return next();

    const authHeader = c.req.header('authorization') ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Missing Bearer token' } }, 401);
    }

    let actor: ActorContext | null = null;
    if (cfg.auth.verifyToken) {
      actor = await cfg.auth.verifyToken(token, c.req.raw.headers);
    } else if (cfg.auth.standaloneToken && token === cfg.auth.standaloneToken) {
      const orgId = c.req.header('x-archway-org-id') ?? cfg.auth.defaultOrgId ?? 'org_demo';
      const roleHeader = c.req.header('x-archway-role');
      const role: ActorContext['role'] =
        roleHeader === 'rep' || roleHeader === 'read_only' ? roleHeader : 'admin';
      const actorId = c.req.header('x-archway-actor-id') ?? 'standalone_operator';
      const teamIdsHeader = c.req.header('x-archway-team-ids');
      const teamIds = teamIdsHeader ? teamIdsHeader.split(',').map((s) => s.trim()).filter(Boolean) : [];
      actor = {
        orgId,
        actorId,
        actorKind: 'person',
        sourceKind: 'api',
        role,
        teamIds,
      };
    }

    if (!actor) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid Bearer token' } }, 401);
    }
    c.set('actor', actor);
    await next();
  });

  // =========================================================================
  // CONFIG-AS-CODE (archway.crm.config.v1)
  // =========================================================================

  app.get('/v1/config', async (c) => {
    const actor = c.get('actor');
    const latest = await cfg.repo.getLatestConfig(actor.orgId);
    return c.json({ ok: true, config: latest });
  });

  app.put('/v1/config', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can apply CRM config packs');
    }
    const body = (await c.req.json()) as {
      pack: unknown;
      dryRun?: boolean;
      prune?: boolean;
      expectedRevision?: string | null;
      expectedPlanHash?: string | null;
    };
    const out = await cfg.repo.applyConfigPack(actor, body.pack, {
      dryRun: body.dryRun ?? true,
      prune: body.prune ?? false,
      expectedRevision: body.expectedRevision,
      expectedPlanHash: body.expectedPlanHash,
    });
    return c.json({ ok: true, ...out });
  });

  // =========================================================================
  // RECORDS, QUERY, EXTERNAL-ID UPSERT, DUPLICATE-SAFE BATCH UPSERT, MERGE
  // =========================================================================

  app.post('/v1/objects/:slug/query', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const body = (await c.req.json().catch(() => ({}))) as {
      filter?: FilterNode | null;
      sort?: SortSpec | null;
      cursor?: CursorSpec | null;
      limit?: number;
    };
    const out = await cfg.repo.queryRecords(actor, slug, {
      filter: body.filter ?? null,
      sort: body.sort ?? null,
      cursor: body.cursor ?? null,
      limit: body.limit ?? 50,
    });
    return c.json({ ok: true, rows: out.rows, nextCursor: out.nextCursor });
  });

  app.post('/v1/objects/:slug/records', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot create records');
    const slug = c.req.param('slug');
    const body = (await c.req.json()) as Record<string, unknown>;
    const record = await cfg.repo.createRecord(actor, slug, body);
    return c.json({ ok: true, record }, 201);
  });

  app.get('/v1/objects/:slug/records/:id', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const { record, redirectedFrom } = await cfg.repo.getRecord(actor, slug, id);
    if (redirectedFrom) {
      c.header('X-Merged-Into', String(record.id));
    }
    return c.json({ ok: true, record, redirectedFrom });
  });

  app.patch('/v1/objects/:slug/records/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot update records');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const body = (await c.req.json()) as Record<string, unknown>;

    const before = slug === 'deal' ? (await cfg.repo.getRecord(actor, 'deal', id)).record : null;

    // Optional Action Ledger warrant header for approval-gated stage moves
    const warrantToken = c.req.header('x-archway-warrant') ?? undefined;
    let hasApprovalWarrant = false;
    let ledgerActionId: string | null = null;
    if (warrantToken && cfg.ledger) {
      const verified = await cfg.ledger.verifyWarrant(warrantToken, `crm.update.${slug}`);
      if (!verified.valid) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? 'Invalid warrant');
      }
      hasApprovalWarrant = true;
      ledgerActionId = verified.actionId;
    }

    const record = await cfg.repo.updateRecord(actor, slug, id, body, { hasApprovalWarrant });

    if (warrantToken && ledgerActionId && cfg.ledger) {
      await cfg.ledger.complete(ledgerActionId, warrantToken, 'succeeded', String(record.id));
    }

    if (slug === 'deal' && before && before.stage_slug !== record.stage_slug) {
      await events.emit(actor.orgId, 'crm_deal_stage_changed', {
        deal_id: String(record.id),
        pipeline_slug: String(record.pipeline_slug),
        from_stage: String(before.stage_slug),
        to_stage: String(record.stage_slug),
        amount_cents: Number(record.amount_cents),
        currency: String(record.currency),
        company_id: record.company_id ? String(record.company_id) : undefined,
        occurred_at: new Date().toISOString(),
      });
    }

    return c.json({ ok: true, record });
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
    const out = await cfg.repo.mergeRecords(actor, slug, parsed.winner_id, parsed.loser_id, parsed.reason);
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/objects/:slug/records/:id/history', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const field = c.req.query('field');
    const history = await cfg.repo.getRecordHistory(actor, slug, id, field);
    return c.json({ ok: true, history });
  });

  // =========================================================================
  // ATOMIC COMPOSITE MULTI-OBJECT WRITES & LABELED ASSOCIATIONS
  // =========================================================================

  app.post('/v1/composite', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot mutate');
    const parsed = compositeRequestSchema.parse(await c.req.json());
    const out = await cfg.repo.executeComposite(actor, parsed);
    return c.json({ ok: true, ...out }, 201);
  });

  app.post('/v1/records/links', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot link');
    const parsed = createLinkRequestSchema.parse(await c.req.json());
    const link = await cfg.repo.createLink(actor, parsed);
    return c.json({ ok: true, link }, 201);
  });

  // =========================================================================
  // VERSIONED QUOTES (DECOUPLED FROM DEAL + ACTION LEDGER GOVERNED ISSUE)
  // =========================================================================

  app.post('/v1/deals/:dealId/quotes', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot create quotes');
    const dealId = c.req.param('dealId');
    const parsed = createQuoteRequestSchema.parse(await c.req.json());
    const out = await cfg.repo.createQuote(actor, dealId, parsed);
    return c.json({ ok: true, ...out }, 201);
  });

  app.post('/v1/quotes/:quoteId/issue', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot issue quotes');
    const quoteId = c.req.param('quoteId');
    const body = (await c.req.json()) as { recipient_email?: string; warrant_token?: string };
    const quote = await cfg.repo.getQuote(actor, quoteId);
    const recipient = body.recipient_email ?? (quote.recipient_email ? String(quote.recipient_email) : '');
    if (!recipient) throw new CrmDomainError(422, 'MISSING_RECIPIENT', 'recipient_email is required to issue quote');

    const warrantToken = body.warrant_token ?? c.req.header('x-archway-warrant');
    if (!warrantToken) {
      throw new CrmDomainError(403, 'WARRANT_REQUIRED', 'Issuing a quote requires a verified Action Ledger warrant');
    }

    const out = await executeGovernedQuoteSend(mcpRuntime, actor, quote, recipient, warrantToken);
    await events.emit(actor.orgId, 'crm_quote_issued', {
      quote_id: String(quote.id),
      deal_id: String(quote.deal_id),
      version_num: Number(quote.version_num),
      total_cents: Number(quote.total_cents),
      currency: String(quote.currency),
      occurred_at: new Date().toISOString(),
    });
    return c.json({ ok: true, ...out });
  });

  // =========================================================================
  // ASYNC BULK JOBS API (Salesforce Bulk 2.0 / HubSpot Imports pattern)
  // =========================================================================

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

  // =========================================================================
  // AGENT-SAFE MCP ENDPOINT (JSON-RPC 2.0)
  // =========================================================================

  app.post('/v1/mcp', async (c) => {
    const actor = c.get('actor');
    const rpc = (await c.req.json()) as JsonRpcRequest;
    const response = await handleCrmMcpRequest(mcpRuntime, actor, rpc);
    return c.json(response);
  });

  return { app, events };
}
