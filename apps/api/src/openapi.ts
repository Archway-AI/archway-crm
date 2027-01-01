export function buildCrmOpenApiSpec(serverUrl = 'http://127.0.0.1:4201'): Record<string, unknown> {
  const bearerSecurity = [{ bearerAuth: [] }];
  const jsonBody = (_description: string, schema: Record<string, unknown>) => ({
    required: true,
    content: { 'application/json': { schema } },
  });
  const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const okResponse = (description: string, schema?: string) =>
    schema
      ? {
          '200': {
            description,
            content: { 'application/json': { schema: schemaRef(schema) } },
          },
        }
      : { '200': { $ref: '#/components/responses/Ok' } };
  const jsonResponse = (status: string, description: string, schema: string) => ({
    [status]: {
      description,
      content: { 'application/json': { schema: schemaRef(schema) } },
    },
  });
  const errRef = (status: string) => ({ [status]: { $ref: '#/components/responses/Error' } });

  return {
    openapi: '3.1.0',
    info: {
      title: 'Archway CRM API',
      version: '2.7.0',
      summary: 'Apache-2.0 B2B CRM API for records, pipelines, quotes, buyer rooms, messaging, analytics, and 94-tool MCP, enforced by PostgreSQL 18 FORCE RLS (94 tables) and Action Ledger approvals.',
      license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
    },
    servers:
      serverUrl === 'http://127.0.0.1:4201'
        ? [{ url: 'http://127.0.0.1:4201', description: 'Local standalone development' }]
        : [
            { url: serverUrl, description: 'Archway CRM API' },
            { url: 'http://127.0.0.1:4201', description: 'Local standalone development' },
          ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'Console OIDC JWT, Standalone User/Operator Token, or Scoped Agent Key (acrm_ag.<org>.<hex>)',
        },
      },
      responses: {
        Ok: {
          description: 'OK',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/OkEnvelope' } } },
        },
        Error: {
          description: 'Error',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } },
        },
      },
      schemas: {
        OkEnvelope: {
          type: 'object',
          required: ['ok'],
          properties: { ok: { type: 'boolean' } },
          additionalProperties: true,
        },
        ErrorEnvelope: {
          type: 'object',
          required: ['ok', 'error'],
          properties: {
            ok: { type: 'boolean', const: false },
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
                details: { type: 'object', additionalProperties: true },
                remediation: { type: 'object', additionalProperties: true },
              },
            },
          },
        },
        RecordEnvelope: {
          type: 'object',
          required: ['ok'],
          properties: {
            ok: { type: 'boolean' },
            record: { type: 'object', additionalProperties: true },
            redirectedFrom: { type: ['string', 'null'] },
          },
          additionalProperties: true,
        },
        ListEnvelope: {
          type: 'object',
          required: ['ok'],
          properties: {
            ok: { type: 'boolean' },
            rows: { type: 'array', items: { type: 'object', additionalProperties: true } },
            nextCursor: { type: ['string', 'null'] },
          },
          additionalProperties: true,
        },
        MigrationResult: {
          type: 'object',
          required: ['ok', 'source', 'dry_run', 'import_batch_id', 'imported', 'conflicts', 'warnings'],
          properties: {
            ok: { type: 'boolean' },
            source: { type: 'string', enum: ['salesforce', 'hubspot', 'folk', 'attio', 'apollo'] },
            dry_run: { type: 'boolean' },
            import_batch_id: { type: 'string' },
            imported: { type: 'object', additionalProperties: { type: 'integer' } },
            conflicts: { type: 'array', items: { type: 'object', additionalProperties: true } },
            suppressed_contacts: { type: 'integer' },
            total_deal_amount_by_currency: { type: 'object', additionalProperties: { type: 'integer' } },
            warnings: { type: 'array', items: { type: 'string' } },
          },
          additionalProperties: true,
        },
        WarrantEnvelope: {
          type: 'object',
          required: ['ok'],
          properties: {
            ok: { type: 'boolean' },
            mode: { type: 'string', enum: ['local', 'external'] },
            actionId: { type: 'string' },
            status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'consumed', 'expired'] },
            warrant_token: { type: 'string' },
            expires_at: { type: 'string', format: 'date-time' },
            warrant: { type: ['object', 'null'], additionalProperties: true },
            warrants: { type: 'array', items: { type: 'object', additionalProperties: true } },
          },
          additionalProperties: true,
        },
        ApolloSearchResult: {
          type: 'object',
          required: ['ok', 'prospects', 'pagination', 'credits_estimated_to_enrich'],
          properties: {
            ok: { type: 'boolean' },
            prospects: { type: 'array', items: { type: 'object', additionalProperties: true } },
            pagination: { type: 'object', additionalProperties: true },
            imported: { type: 'object', additionalProperties: true },
            credits_estimated_to_enrich: { type: 'integer' },
          },
        },
        ApolloEnrichResult: {
          type: 'object',
          required: ['ok', 'confirmation_required'],
          properties: {
            ok: { type: 'boolean' },
            confirmation_required: { type: 'boolean' },
            estimated_credits: { type: 'integer' },
            credits_estimated: { type: 'integer' },
            credits_consumed: { type: 'integer' },
            enriched: { type: 'integer' },
            updated: { type: 'integer' },
            unresolved: { type: 'integer' },
            duplicates: { type: 'integer' },
            suppressed: { type: 'integer' },
            people: { type: 'array', items: { type: 'object', additionalProperties: true } },
          },
          additionalProperties: true,
        },
        QuoteEnvelope: {
          type: 'object',
          required: ['ok'],
          properties: {
            ok: { type: 'boolean' },
            quote: { type: 'object', additionalProperties: true },
            delivery_status: { type: 'string', enum: ['not_sent', 'simulated', 'queued', 'provider_accepted', 'delivered', 'failed'] },
            buyer_room_url: { type: ['string', 'null'] },
            allSigned: { type: 'boolean' },
            already_accepted: { type: 'boolean' },
          },
          additionalProperties: true,
        },
        BookingEnvelope: {
          type: 'object',
          required: ['ok'],
          properties: {
            ok: { type: 'boolean' },
            portal: { type: 'object', additionalProperties: true },
            booking: { type: 'object', additionalProperties: true },
            cadences_paused: { type: 'integer' },
          },
          additionalProperties: true,
        },
      },
    },
    paths: {
      '/healthz': {
        get: { tags: ['System'], summary: 'Health & AI gateway readiness probe', responses: okResponse('Healthy') },
      },
      '/readyz': {
        get: {
          tags: ['System'],
          summary: 'Database readiness probe executing SELECT 1 (200 ready, 503 unavailable)',
          responses: {
            ...okResponse('Ready'),
            '503': { description: 'Database unavailable' },
          },
        },
      },
      '/llms.txt': {
        get: {
          tags: ['Agent Discovery'],
          summary: 'Root plain-text quick-connect specification alias for /v1/llms.txt',
          responses: {
            '200': {
              description: 'Plain-text llms.txt specification',
              content: { 'text/plain': { schema: { type: 'string' } } },
            },
          },
        },
      },
      '/v1/openapi.json': {
        get: { tags: ['System'], summary: 'Machine-readable OpenAPI 3.1 specification', responses: okResponse('OpenAPI 3.1 JSON') },
      },
      '/v1/docs': {
        get: {
          tags: ['System'],
          summary: 'Self-contained interactive OpenAPI 3.1 API explorer',
          responses: {
            '200': {
              description: 'Interactive HTML API explorer',
              content: { 'text/html': { schema: { type: 'string' } } },
            },
          },
        },
      },
      '/v1/agent-card.json': {
        get: {
          tags: ['Agent Discovery'],
          summary: 'A2A Agent Card with MCP, auth schemes, budget headers, and safety invariants',
          responses: okResponse('Agent Card JSON'),
        },
      },
      '/v1/llms.txt': {
        get: {
          tags: ['Agent Discovery'],
          summary: 'Plain-text quick-connect spec for autonomous agents',
          responses: {
            '200': {
              description: 'Plain-text llms.txt specification',
              content: { 'text/plain': { schema: { type: 'string' } } },
            },
          },
        },
      },
      '/v1/config': {
        get: { tags: ['Config'], security: bearerSecurity, summary: 'Fetch latest applied archway.crm.config.v1 revision', responses: okResponse('Latest config revision') },
        put: {
          tags: ['Config'],
          security: bearerSecurity,
          summary: 'Plan (dryRun=true) or apply an archway.crm.config.v1 config pack',
          requestBody: jsonBody('Config pack request', { type: 'object' }),
          responses: okResponse('Config plan or apply result'),
        },
      },
      '/v1/config/export': {
        get: { tags: ['Config'], security: bearerSecurity, summary: 'Export active archway.crm.config.v1 pack and revision (Estate standard alias)', responses: okResponse('Exported config pack') },
      },
      '/v1/config/plan': {
        post: {
          tags: ['Config'],
          security: bearerSecurity,
          summary: 'Dry-run plan for an archway.crm.config.v1 config pack (Estate standard alias)',
          requestBody: jsonBody('Config pack plan request', { type: 'object' }),
          responses: okResponse('Dry-run config plan'),
        },
      },
      '/v1/config/apply': {
        post: {
          tags: ['Config'],
          security: bearerSecurity,
          summary: 'Apply an archway.crm.config.v1 pack with optional CAS guards',
          requestBody: jsonBody('Config pack apply request', { type: 'object' }),
          responses: okResponse('Config apply result'),
        },
      },
      '/v1/today': {
        get: { tags: ['Workspace'], security: bearerSecurity, summary: 'Calm Today action briefing', responses: okResponse('Today briefing') },
      },
      '/v1/metadata': {
        get: { tags: ['Metadata'], security: bearerSecurity, summary: 'List active objects, fields, pipelines, and relations', responses: okResponse('Metadata registry') },
      },
      '/v1/pipelines/{slug}/board': {
        get: {
          tags: ['Pipeline'],
          security: bearerSecurity,
          summary: 'Fetch pipeline board with Stage-Gate Blueprints and integer-cents totals',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Pipeline board'),
        },
      },
      '/v1/objects/{slug}/records': {
        post: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Create a standard or custom object record',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody('Record payload', { type: 'object' }),
          responses: { ...jsonResponse('201', 'Created record', 'RecordEnvelope'), ...errRef('409') },
        },
      },
      '/v1/objects/{slug}/records/{id}': {
        get: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Fetch a single record by ID (follows X-Merged-Into redirects)',
          parameters: [
            { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: okResponse('Record', 'RecordEnvelope'),
        },
        patch: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Update record fields with crm-kernel validation, Stage-Gate Blueprints, and immutable audit diff',
          parameters: [
            { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: jsonBody('Field patch payload', { type: 'object' }),
          responses: okResponse('Updated record', 'RecordEnvelope'),
        },
        delete: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Soft-archive a record under FORCE RLS while preserving immutable audit history',
          parameters: [
            { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: okResponse('Archived record', 'RecordEnvelope'),
        },
      },
      '/v1/records/links': {
        post: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Link two CRM records with an optional Buying Committee role',
          requestBody: jsonBody('Record link spec', {
            type: 'object',
            required: ['relation_slug', 'source_object_slug', 'source_record_id', 'target_object_slug', 'target_record_id'],
          }),
          responses: okResponse('Created link'),
        },
      },
      '/v1/records/links/{id}': {
        delete: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Remove a record link under FORCE RLS',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: okResponse('Deleted link'),
        },
      },
      '/v1/objects/{slug}/query': {
        post: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Query records with validated crm-kernel Filter AST and keyset pagination',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody('Filter AST query', { type: 'object' }),
          responses: okResponse('Query results', 'ListEnvelope'),
        },
      },
      '/v1/objects/{slug}/export.csv': {
        post: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Export matching records as RFC 4180 CSV with crm-kernel filtering, RBAC masking, and formula neutralization',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody('Filtered CSV export', { type: 'object' }),
          responses: {
            '200': {
              description: 'RFC 4180 CSV attachment',
              content: { 'text/csv': { schema: { type: 'string' } } },
            },
          },
        },
      },
      '/v1/objects/{slug}/records/{id}/360': {
        get: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Fetch 360 record context (links, quotes, activities, tasks, history, memories, documents)',
          parameters: [
            { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: okResponse('Record 360 context'),
        },
      },
      '/v1/objects/{slug}/records/{id}/compose-email': {
        post: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Send a 1:1 email directly from Record 360 with consent enforcement and timeline logging',
          parameters: [
            { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: jsonBody('Email payload', { type: 'object', required: ['to_email', 'subject', 'text'] }),
          responses: okResponse('Email sent and logged'),
        },
      },
      '/v1/objects/{slug}/records/{id}/documents': {
        get: {
          tags: ['Documents'],
          security: bearerSecurity,
          summary: 'List deal/account documents (W-9, MSA, SOC 2, Order Forms)',
          parameters: [
            { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: okResponse('Document list'),
        },
        post: {
          tags: ['Documents'],
          security: bearerSecurity,
          summary: 'Attach a document reference to a record (optionally shared in Buyer Quote Room)',
          parameters: [
            { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: jsonBody('Document metadata', { type: 'object', required: ['title', 'storage_ref'] }),
          responses: okResponse('Attached document'),
        },
      },
      '/v1/objects/{slug}/records/{id}/enrich': {
        post: {
          tags: ['Agents'],
          security: bearerSecurity,
          summary: 'Run waterfall domain + AI firmographic enrichment and persist institutional memory',
          parameters: [
            { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: jsonBody('Enrichment input', { type: 'object' }),
          responses: okResponse('Enrichment result'),
        },
      },
      '/v1/search/hybrid': {
        post: {
          tags: ['Search'],
          security: bearerSecurity,
          summary: 'Tenant-isolated Hybrid Full-Text + Trigram + Memory RRF Search',
          requestBody: jsonBody('Search query', { type: 'object', required: ['query'] }),
          responses: okResponse('Ranked RRF hits'),
        },
      },
      '/v1/webhooks': {
        get: { tags: ['Webhooks'], security: bearerSecurity, summary: 'List outbound signed webhook subscriptions', responses: okResponse('Webhook subscriptions') },
        post: {
          tags: ['Webhooks'],
          security: bearerSecurity,
          summary: 'Create outbound HMAC-signed webhook subscription (returns signing_secret once)',
          requestBody: jsonBody('Webhook subscription', { type: 'object', required: ['name', 'target_url'] }),
          responses: okResponse('Created subscription'),
        },
      },
      '/v1/webhooks/{id}': {
        patch: {
          tags: ['Webhooks'],
          security: bearerSecurity,
          summary: 'Pause, resume, or update a webhook subscription',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: okResponse('Updated subscription'),
        },
        delete: {
          tags: ['Webhooks'],
          security: bearerSecurity,
          summary: 'Delete a webhook subscription',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: okResponse('Deleted subscription'),
        },
      },
      '/v1/webhooks/deliveries': {
        get: { tags: ['Webhooks'], security: bearerSecurity, summary: 'List outbound webhook delivery logs & DLQ', responses: okResponse('Webhook deliveries') },
      },
      '/v1/webhooks/deliveries/{id}/replay': {
        post: {
          tags: ['Webhooks'],
          security: bearerSecurity,
          summary: 'Replay a failed or dead-lettered webhook delivery',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: okResponse('Replayed delivery'),
        },
      },
      '/v1/webhooks/{id}/test': {
        post: {
          tags: ['Webhooks'],
          security: bearerSecurity,
          summary: 'Send a live signed test delivery (with native Slack/Discord formatting) to a webhook subscription',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: okResponse('Test delivery result'),
        },
      },
      '/v1/agents/principals': {
        get: { tags: ['Agent Governance'], security: bearerSecurity, summary: 'List scoped AI agent principals and Autonomy Ladder readiness', responses: okResponse('Agent principals') },
        post: {
          tags: ['Agent Governance'],
          security: bearerSecurity,
          summary: 'Mint a scoped agent principal & API key (acrm_ag.<org>.<hex>)',
          requestBody: jsonBody('Agent principal spec', {
            type: 'object',
            required: ['slug', 'display_name'],
            properties: {
              allowed_tools: {
                type: 'array',
                description: 'Exact MCP tool names allowed (empty = none).',
                default: [],
                maxItems: 128,
                items: { type: 'string', maxLength: 128, pattern: '^[A-Za-z][A-Za-z0-9_.:-]*$' },
              },
            },
          }),
          responses: okResponse('Created agent principal'),
        },
      },
      '/v1/agents/principals/{id}': {
        patch: {
          tags: ['Agent Governance'],
          security: bearerSecurity,
          summary: 'Update agent autonomy rung, tool allowlist, hourly budget, or pause/kill status',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: okResponse('Updated principal'),
        },
      },
      '/v1/agents/kill-switch': {
        post: {
          tags: ['Agent Governance'],
          security: bearerSecurity,
          summary: 'Org-wide kill switch revoking all active agent principals',
          responses: okResponse('Kill switch result'),
        },
      },
      '/v1/agents/simulate': {
        post: {
          tags: ['Agent Governance'],
          security: bearerSecurity,
          summary: 'Zero-write simulation sandbox (stage gates, forecast delta, merge blast radius)',
          responses: okResponse('Simulation result'),
        },
      },
      '/v1/agent-proposals': {
        get: {
          tags: ['Agent Governance'],
          security: bearerSecurity,
          summary: 'List pending or decided proposals queued for /today',
          responses: okResponse('Agent proposals'),
        },
        post: {
          tags: ['Agent Governance'],
          security: bearerSecurity,
          summary: 'Queue a human-approval proposal into /today',
          requestBody: jsonBody('Agent proposal', {
            type: 'object',
            required: ['kind', 'object_slug', 'record_id', 'headline', 'rationale'],
          }),
          responses: okResponse('Queued proposal'),
        },
      },
      '/v1/agents/leases': {
        get: {
          tags: ['Multi-Agent Coordination'],
          security: bearerSecurity,
          summary: 'List active unexpired per-record leases held by agents',
          responses: okResponse('Active leases'),
        },
        post: {
          tags: ['Multi-Agent Coordination'],
          security: bearerSecurity,
          summary: 'Claim or renew an exclusive time-bounded record lease',
          requestBody: jsonBody('Lease claim', {
            type: 'object',
            required: ['object_slug', 'record_id', 'purpose'],
          }),
          responses: okResponse('Claimed lease'),
        },
      },
      '/v1/agents/leases/release': {
        post: {
          tags: ['Multi-Agent Coordination'],
          security: bearerSecurity,
          summary: 'Release an active record lease using lease_token or admin privileges',
          requestBody: jsonBody('Lease release', {
            type: 'object',
            required: ['object_slug', 'record_id'],
          }),
          responses: okResponse('Released lease'),
        },
      },
      '/v1/agents/runs': {
        get: {
          tags: ['Multi-Agent Coordination'],
          security: bearerSecurity,
          summary: 'List recent cross-bot runs and handoffs',
          responses: okResponse('Agent runs'),
        },
        post: {
          tags: ['Multi-Agent Coordination'],
          security: bearerSecurity,
          summary: 'Record a cross-bot run or handoff trace (emits crm_agent_handoff SSE and webhook event)',
          requestBody: jsonBody('Run or handoff trace', {
            type: 'object',
            required: ['summary'],
          }),
          responses: okResponse('Logged run'),
        },
      },
      '/v1/agents/eval': {
        post: {
          tags: ['Agent Governance'],
          security: bearerSecurity,
          summary: 'Run deterministic vs live AI shadow-evaluation suite',
          responses: okResponse('Shadow-eval scorecard'),
        },
      },
      '/v1/forecast': {
        get: {
          tags: ['Revenue & CPQ'],
          security: bearerSecurity,
          summary: 'Quarterly revenue forecast rollup with quotas and FX',
          parameters: [
            { name: 'quarter', in: 'query', schema: { type: 'string', example: '2026-Q4' } },
            { name: 'currency', in: 'query', schema: { type: 'string', default: 'USD' } },
          ],
          responses: okResponse('Forecast rollup'),
        },
      },
      '/v1/forecast/quotas': {
        put: { tags: ['Revenue & CPQ'], security: bearerSecurity, summary: 'Upsert rep/team quarterly quota and manager commit override', responses: okResponse('Saved quota') },
      },
      '/v1/analytics/attribution': {
        get: { tags: ['Revenue & CPQ'], security: bearerSecurity, summary: 'Multi-touch campaign & channel revenue attribution report', responses: okResponse('Attribution breakdown') },
      },
      '/v1/analytics/web-funnel': {
        get: { tags: ['Revenue & CPQ'], security: bearerSecurity, summary: 'Website lead capture, intent signals, attribution, and booking funnel', responses: okResponse('Website funnel analytics') },
      },
      '/v1/analytics/renewals': {
        get: { tags: ['Revenue & CPQ'], security: bearerSecurity, summary: 'ARR/MRR, expansion pipeline, NRR, and renewal radar', responses: okResponse('Renewal radar analytics') },
      },
      '/v1/renewals/queue-proposals': {
        post: {
          tags: ['Revenue & CPQ'],
          security: bearerSecurity,
          summary: 'Queue deduplicated renewal check-in proposals to /today',
          requestBody: jsonBody('Renewal queue options', { type: 'object' }),
          responses: okResponse('Queued renewal proposals'),
        },
      },
      '/v1/workspace/gtm-scoring': {
        get: { tags: ['Portals & Capture'], security: bearerSecurity, summary: 'Read workspace GTM ICP scoring rules and key buyer pages', responses: okResponse('GTM scoring policy') },
        put: {
          tags: ['Portals & Capture'],
          security: bearerSecurity,
          summary: 'Update workspace GTM ICP scoring policy (admin only)',
          requestBody: jsonBody('GTM scoring policy', { type: 'object' }),
          responses: okResponse('Saved GTM scoring policy'),
        },
      },
      '/v1/workspace/sync-readiness': {
        get: {
          tags: ['Portals & Capture'],
          security: bearerSecurity,
          summary: 'Workspace live sync readiness summary',
          responses: okResponse('Workspace sync readiness'),
        },
      },
      '/v1/abm/rooms': {
        post: {
          tags: ['Portals & Capture'],
          security: bearerSecurity,
          summary: 'Generate a personalized 1:1 ABM Buyer Quote Room',
          requestBody: jsonBody('ABM room config', { type: 'object' }),
          responses: okResponse('Generated 1:1 ABM Buyer Room'),
        },
      },
      '/v1/gtm/config/export': {
        get: {
          tags: ['Portals & Capture'],
          security: bearerSecurity,
          summary: 'Export the full workspace GTM engine (branding, ICP scoring, pipelines, sequences, playbooks, knowledge) as a versioned GitOps JSON bundle with SHA-256 hash',
          responses: okResponse('Exported GTM config bundle'),
        },
      },
      '/v1/gtm/config/diff': {
        post: {
          tags: ['Portals & Capture'],
          security: bearerSecurity,
          summary: 'Dry-run diff a proposed archway.gtm.bundle.v1 JSON payload against the live workspace before applying',
          requestBody: jsonBody('Proposed GTM bundle', { type: 'object' }),
          responses: okResponse('GTM config diff'),
        },
      },
      '/v1/gtm/config/apply': {
        post: {
          tags: ['Portals & Capture'],
          security: bearerSecurity,
          summary: 'Idempotently apply a versioned archway.gtm.bundle.v1 JSON bundle (branding, scoring, pipelines, sequences, playbooks, knowledge)',
          requestBody: jsonBody('GTM bundle to apply', { type: 'object' }),
          responses: okResponse('Applied GTM config bundle'),
        },
      },
      '/v1/public/estimator/{token}': {
        get: {
          tags: ['Portals & Capture'],
          summary: 'Read public white-label interactive pricing estimator configuration and package catalog',
          responses: okResponse('Pricing estimator config'),
        },
      },
      '/v1/public/estimator/{token}/submit': {
        post: {
          tags: ['Portals & Capture'],
          summary: 'Submit interactive pricing selections to route lead, create draft Quote + Mutual Action Plan, and return an instant 1:1 Buyer Quote Room URL',
          requestBody: jsonBody('Pricing estimator submission', { type: 'object' }),
          responses: okResponse('Generated instant proposal room'),
        },
      },
      '/v1/reports/executive-digest': {
        post: {
          tags: ['Revenue & CPQ'],
          security: bearerSecurity,
          summary: 'Generate an AI-ready Executive Pipeline Review & Weekly GTM Digest with optional Slack/Discord/webhook dispatch',
          requestBody: jsonBody('Executive digest options', { type: 'object' }),
          responses: okResponse('Digest with source_incomplete and incomplete_reason for renewals'),
        },
      },
      '/v1/products': {
        get: { tags: ['Revenue & CPQ'], security: bearerSecurity, summary: 'List CPQ product catalog items with volume tiers', responses: okResponse('Products') },
        post: { tags: ['Revenue & CPQ'], security: bearerSecurity, summary: 'Create CPQ product SKU', responses: okResponse('Created product') },
      },
      '/v1/price-books': {
        get: { tags: ['Revenue & CPQ'], security: bearerSecurity, summary: 'List CPQ price books', responses: okResponse('Price books') },
        post: { tags: ['Revenue & CPQ'], security: bearerSecurity, summary: 'Create CPQ price book', responses: okResponse('Created price book') },
      },
      '/v1/quotes/price-preview': {
        post: { tags: ['Revenue & CPQ'], security: bearerSecurity, summary: 'Compute integer-cents CPQ quote pricing with price book, volume tiers, and FX conversion', responses: okResponse('Priced quote preview') },
      },
      '/v1/quotes/{quoteId}/issue': {
        post: {
          tags: ['Revenue & CPQ'],
          security: bearerSecurity,
          summary: 'Issue and send a quote behind Action Ledger approval with separated delivery state',
          parameters: [{ name: 'quoteId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          requestBody: jsonBody('Quote issue request', {
            type: 'object',
            properties: {
              recipient_email: { type: 'string', format: 'email' },
              warrant_token: { type: 'string' },
            },
          }),
          responses: { ...okResponse('Issued quote', 'QuoteEnvelope'), ...errRef('403') },
        },
      },
      '/v1/fx-rates': {
        get: { tags: ['Revenue & CPQ'], security: bearerSecurity, summary: 'List org FX conversion rates (integer micros)', responses: okResponse('FX rates') },
        put: { tags: ['Revenue & CPQ'], security: bearerSecurity, summary: 'Upsert FX conversion rate', responses: okResponse('Saved FX rate') },
      },
      '/v1/memory': {
        get: { tags: ['Institutional Memory'], security: bearerSecurity, summary: 'List institutional deal/account memories (objections, concessions, competitors, commitments)', responses: okResponse('Memories') },
        post: { tags: ['Institutional Memory'], security: bearerSecurity, summary: 'Record an institutional account/deal memory', responses: okResponse('Created memory') },
      },
      '/v1/calendars': {
        get: { tags: ['Scheduling'], security: bearerSecurity, summary: 'List two-way calendar connections and working-hours availability rules', responses: okResponse('Calendar connections') },
        put: { tags: ['Scheduling'], security: bearerSecurity, summary: 'Upsert calendar connection & working-hours rule', responses: okResponse('Saved calendar connection') },
      },
      '/v1/integrations/status': {
        get: {
          tags: ['Integrations & OAuth'],
          security: bearerSecurity,
          summary: 'Inspect Google Workspace and Microsoft 365 OAuth provider readiness, sealed token bindings, mailboxes (with signed BCC addresses), and calendars',
          responses: okResponse('Integrations status'),
        },
      },
      '/v1/oauth/{provider}/start': {
        post: {
          tags: ['Integrations & OAuth'],
          security: bearerSecurity,
          summary: 'Start OAuth 2.0 PKCE authorization flow for Google Workspace or Microsoft 365 mail and calendar',
          parameters: [{ name: 'provider', in: 'path', required: true, schema: { type: 'string', enum: ['google', 'microsoft'] } }],
          requestBody: jsonBody('OAuth start options', { type: 'object' }),
          responses: okResponse('Authorize URL and PKCE state'),
        },
      },
      '/v1/oauth/{provider}/callback': {
        get: {
          tags: ['Integrations & OAuth'],
          summary: 'OAuth 2.0 PKCE callback verifying HMAC state, sealing encrypted credentials into the vault, and auto-provisioning mailbox and calendar',
          parameters: [
            { name: 'provider', in: 'path', required: true, schema: { type: 'string', enum: ['google', 'microsoft'] } },
            { name: 'code', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'state', in: 'query', required: true, schema: { type: 'string' } },
          ],
          responses: okResponse('Connected binding'),
        },
      },
      '/v1/oauth/bindings/revoke': {
        post: {
          tags: ['Integrations & OAuth'],
          security: bearerSecurity,
          summary: 'Revoke a sealed OAuth binding, wipe ciphertext, and pause associated mailboxes and calendars',
          requestBody: jsonBody('Binding reference', { type: 'object', required: ['binding_ref'] }),
          responses: okResponse('Revoked binding'),
        },
      },
      '/v1/mailboxes/imap': {
        post: {
          tags: ['Integrations & OAuth'],
          security: bearerSecurity,
          summary: 'Seal and connect an SSRF-hardened generic IMAP/SMTP/CalDAV mailbox into the AES-256-GCM vault',
          requestBody: jsonBody('IMAP/SMTP/CalDAV connector config', {
            type: 'object',
            required: ['email_address', 'password', 'imap_host', 'imap_port', 'smtp_host', 'smtp_port'],
          }),
          responses: okResponse('Sealed IMAP/SMTP mailbox connected'),
        },
      },
      '/v1/mail/inbound/bcc': {
        post: {
          tags: ['Integrations & OAuth'],
          summary: 'HMAC-verified Cloudflare Email Routing webhook for signed bcc+ rep mailbox logging and buyer reply-intent classification',
          requestBody: jsonBody('Inbound BCC payload', { type: 'object', required: ['bcc_address', 'external_message_id', 'from_email', 'to_emails'] }),
          responses: okResponse('Ingested BCC message'),
        },
      },
      '/v1/mail/inbound/reply': {
        post: {
          tags: ['Integrations & OAuth'],
          summary: 'HMAC-verified Cloudflare Email Routing webhook for signed reply+ buyer responses, Record 360 timeline logging, and automated opt-out/proposal routing',
          requestBody: jsonBody('Inbound reply payload', { type: 'object', required: ['reply_address', 'external_message_id', 'from_email', 'to_emails'] }),
          responses: okResponse('Ingested buyer reply'),
        },
      },
      '/v1/workspace/starter-packs': {
        get: {
          tags: ['Workspace'],
          security: bearerSecurity,
          summary: 'List curated vertical workspace starter packs (B2B SaaS GTM, Digital Agency & Studio, B2B Wholesale)',
          responses: okResponse('Starter packs catalog'),
        },
      },
      '/v1/workspace/starter-packs/{packId}/apply': {
        post: {
          tags: ['Workspace'],
          security: bearerSecurity,
          summary: 'Idempotently install a vertical starter pack (pipeline, ICP knowledge docs, SLA playbook, linked web form + booking scheduler)',
          responses: okResponse('Applied starter pack'),
        },
      },
      '/v1/workspace/portal-branding': {
        get: {
          tags: ['Workspace'],
          security: bearerSecurity,
          summary: 'Read workspace white-label portal branding (brand name, logo URL, accent color, support email, footer copy)',
          responses: okResponse('Portal branding settings'),
        },
        put: {
          tags: ['Workspace'],
          security: bearerSecurity,
          summary: 'Update workspace white-label branding applied across Quote Rooms, Web Forms, and Booking Schedulers',
          requestBody: jsonBody('Portal branding settings', { type: 'object', required: ['brand_name'] }),
          responses: okResponse('Saved portal branding'),
        },
      },
      '/v1/portals/tokens': {
        get: {
          tags: ['Public Portals'],
          security: bearerSecurity,
          summary: 'List minted website lead forms, booking links, and quote room tokens',
          responses: okResponse('Portal tokens'),
        },
        post: {
          tags: ['Public Portals'],
          security: bearerSecurity,
          summary: 'Mint a signed, expiring buyer portal URL (quote_room, lead_form, or booking_link)',
          requestBody: jsonBody('Portal link request', { type: 'object', required: ['kind'] }),
          responses: okResponse('Minted portal link'),
        },
      },
      '/v1/portals/tokens/{id}': {
        delete: {
          tags: ['Public Portals'],
          security: bearerSecurity,
          summary: 'Revoke a minted portal token or website lead capture form immediately',
          responses: okResponse('Revoked portal link'),
        },
      },
      '/v1/public/forms/{token}': {
        get: {
          tags: ['Public Portals'],
          summary: 'Fetch public display configuration for a hosted or embedded website lead form',
          responses: okResponse('Public lead form config'),
        },
      },
      '/v1/public/forms/{token}/submit': {
        post: {
          tags: ['Public Portals'],
          summary: 'CORS-enabled website form submission with UTM attribution, spam honeypot, optional Turnstile, and deterministic lead routing',
          requestBody: jsonBody('Lead form submission', { type: 'object', required: ['email', 'first_name'] }),
          responses: okResponse('Routed inbound website lead'),
        },
      },
      '/v1/public/tracker/{token}/archway.js': {
        get: {
          tags: ['Public Portals'],
          summary: 'Serve the zero-dependency archway.js website and SaaS product intent tracking SDK for a signed portal token',
          responses: okResponse('JavaScript tracker SDK'),
        },
      },
      '/v1/public/tracker/{token}/events': {
        post: {
          tags: ['Public Portals'],
          summary: 'CORS-enabled website and SaaS product intent event ingestion with real-time buying signal scoring and deduplicated /today outreach proposals',
          requestBody: jsonBody('Tracker event or batch', { type: 'object' }),
          responses: okResponse('Accepted intent events'),
        },
      },
      '/v1/public/quotes/{token}/documents': {
        post: {
          tags: ['Public Portals'],
          summary: 'Allow buyers and agency clients to submit signed POs, brand asset links, or security documents directly inside a Deal Room',
          requestBody: jsonBody('Buyer document submission', { type: 'object', required: ['title', 'url', 'submitted_by_name'] }),
          responses: okResponse('Shared buyer document'),
        },
      },
      '/v1/public/bookings/{token}': {
        get: {
          tags: ['Public Portals'],
          summary: 'Fetch public booking portal metadata for a signed booking link token',
          parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { ...okResponse('Booking portal', 'BookingEnvelope'), ...errRef('401') },
        },
        post: {
          tags: ['Public Portals'],
          summary: 'Book a meeting slot atomically under GiST overlap exclusion and pause active cadences',
          parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody('Booking submission', {
            type: 'object',
            required: ['guest_name', 'guest_email', 'slot_start_at'],
            properties: {
              guest_name: { type: 'string' },
              guest_email: { type: 'string', format: 'email' },
              company_name: { type: 'string' },
              slot_start_at: { type: 'string', format: 'date-time' },
              duration_minutes: { type: 'integer' },
              timezone: { type: 'string' },
              notes: { type: 'string' },
            },
          }),
          responses: { ...jsonResponse('201', 'Created booking', 'BookingEnvelope'), ...errRef('409') },
        },
      },
      '/v1/public/bookings/{token}/slots': {
        get: { tags: ['Public Portals'], summary: 'Compute live free-busy meeting slots merging connected Google/M365 calendars and CRM bookings', responses: okResponse('Available slots') },
      },
      '/v1/public/quotes/{token}': {
        get: {
          tags: ['Public Portals'],
          summary: 'Fetch signed public Buyer Quote Room payload',
          parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { ...okResponse('Public quote room', 'QuoteEnvelope'), ...errRef('401') },
        },
      },
      '/v1/public/quotes/{token}/accept': {
        post: {
          tags: ['Public Portals'],
          summary: 'Idempotently accept and e-sign a quote in the Buyer Quote Room',
          parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody('Quote acceptance', {
            type: 'object',
            required: ['signer_name', 'signer_email'],
            properties: {
              signer_name: { type: 'string' },
              signer_email: { type: 'string', format: 'email' },
              signer_title: { type: 'string' },
              po_number: { type: 'string' },
              mark_deal_won: { type: 'boolean', default: true },
            },
          }),
          responses: { ...okResponse('Accepted quote', 'QuoteEnvelope'), ...errRef('401') },
        },
      },
      '/v1/public/quotes/{token}/checkout': {
        post: { tags: ['Public Portals'], summary: 'Initiate pending ACH/card/PO settlement intent after buyer quote e-signature', responses: okResponse('Checkout intent initiated') },
      },
      '/v1/import/migrate': {
        post: {
          tags: ['Migration'],
          security: bearerSecurity,
          summary: 'Import or dry-run migrate companies, people, and deals from Salesforce, HubSpot, Folk, Attio, or Apollo CSVs',
          requestBody: jsonBody('Migration CSV payload', {
            type: 'object',
            required: ['source'],
            properties: {
              source: { type: 'string', enum: ['salesforce', 'hubspot', 'folk', 'attio', 'apollo'] },
              default_pipeline_slug: { type: 'string' },
              companies_csv: { type: 'string' },
              people_csv: { type: 'string' },
              deals_csv: { type: 'string' },
              dry_run: { type: 'boolean' },
              number_format: { type: 'string', enum: ['auto', 'us', 'eu'] },
              confirm_ambiguous_matches: { type: 'boolean' },
            },
          }),
          responses: {
            ...okResponse('Dry-run migration preview', 'MigrationResult'),
            ...jsonResponse('201', 'Committed migration result', 'MigrationResult'),
            ...errRef('422'),
          },
        },
      },
      '/v1/warrants/pending': {
        get: {
          tags: ['Agent Governance'],
          security: bearerSecurity,
          summary: 'List standalone local Action Ledger warrants filtered by status',
          parameters: [
            { name: 'status', in: 'query', schema: { type: 'string', enum: ['pending', 'approved', 'rejected', 'consumed', 'expired', 'all'], default: 'pending' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
          ],
          responses: { ...okResponse('Warrants list', 'WarrantEnvelope'), ...errRef('403') },
        },
      },
      '/v1/warrants/{actionId}': {
        get: {
          tags: ['Agent Governance'],
          security: bearerSecurity,
          summary: 'Inspect a single standalone local Action Ledger warrant by actionId',
          parameters: [{ name: 'actionId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { ...okResponse('Warrant details', 'WarrantEnvelope'), ...errRef('404') },
        },
      },
      '/v1/warrants/{actionId}/approve': {
        post: {
          tags: ['Agent Governance'],
          security: bearerSecurity,
          summary: 'Approve a pending standalone warrant and mint a single-use war_local_v1 token',
          parameters: [{ name: 'actionId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { ...okResponse('Approved warrant', 'WarrantEnvelope'), ...errRef('403') },
        },
      },
      '/v1/warrants/{actionId}/reject': {
        post: {
          tags: ['Agent Governance'],
          security: bearerSecurity,
          summary: 'Reject a pending standalone warrant with optional audit reason',
          parameters: [{ name: 'actionId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody('Rejection reason', { type: 'object', properties: { reason: { type: 'string', maxLength: 500 } } }),
          responses: { ...okResponse('Rejected warrant', 'WarrantEnvelope'), ...errRef('403') },
        },
      },
      '/v1/commerce/payments/webhook': {
        post: {
          tags: ['Revenue & CPQ'],
          summary: 'HMAC-SHA256 verified server-side Commerce/Stripe/ACH settlement webhook transitioning accepted quotes to paid',
          responses: okResponse('Payment settlement recorded'),
        },
      },
      '/v1/objects/{slug}/merge': {
        post: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Lossless record merge with optional side-by-side winning_fields overrides, link/activity transfer, and tombstone redirect',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: jsonBody('Merge request', { type: 'object', required: ['winner_id', 'loser_id'] }),
          responses: okResponse('Merged record'),
        },
      },
      '/v1/objects/{slug}/duplicates': {
        get: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Scan active companies or people for fuzzy and exact duplicate pairs using Rust crm-kernel dedupe scoring',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string', enum: ['company', 'person'] } }],
          responses: okResponse('Duplicate candidates'),
        },
      },
      '/v1/views': {
        get: {
          tags: ['Directory & Views'],
          security: bearerSecurity,
          summary: 'List saved Directory views (filters, column layouts, sort specs)',
          responses: okResponse('Saved views'),
        },
        post: {
          tags: ['Directory & Views'],
          security: bearerSecurity,
          summary: 'Create or update a workspace saved view',
          requestBody: jsonBody('Saved view', { type: 'object', required: ['slug', 'name', 'object_slug'] }),
          responses: okResponse('Saved view'),
        },
      },
      '/v1/views/{slug}': {
        delete: {
          tags: ['Directory & Views'],
          security: bearerSecurity,
          summary: 'Delete a saved Directory view',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Deleted view'),
        },
      },
      '/v1/email-templates': {
        get: {
          tags: ['Inbox & Sequences'],
          security: bearerSecurity,
          summary: 'List reusable email templates with extracted {{variable}} merge tokens',
          responses: okResponse('Email templates'),
        },
        post: {
          tags: ['Inbox & Sequences'],
          security: bearerSecurity,
          summary: 'Create or update a reusable email template',
          requestBody: jsonBody('Email template', { type: 'object', required: ['slug', 'name', 'subject_template', 'body_template'] }),
          responses: okResponse('Saved email template'),
        },
      },
      '/v1/email-templates/{slug}': {
        delete: {
          tags: ['Inbox & Sequences'],
          security: bearerSecurity,
          summary: 'Delete a reusable email template',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Deleted email template'),
        },
      },
      '/v1/inbox/threads': {
        get: {
          tags: ['Inbox & Sequences'],
          security: bearerSecurity,
          summary: 'List unified inbound and outbound email threads grouped by CRM record',
          responses: okResponse('Inbox threads'),
        },
      },
      '/v1/objects/{slug}/records/{id}/documents/upload': {
        post: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Upload a binary deal-room document (PDF/PNG/JPEG/CSV/DOCX/XLSX up to 5 MiB) into tenant-isolated FORCE RLS blob storage',
          parameters: [
            { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: jsonBody('Uploaded file', { type: 'object', required: ['title', 'filename', 'content_base64'] }),
          responses: okResponse('Uploaded document'),
        },
      },
      '/v1/documents/{id}/download': {
        get: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Download a tenant-isolated binary deal-room document with SHA-256 ETag and nosniff headers',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Binary file download'),
        },
      },
      '/v1/public/quotes/{token}/documents/{docId}/download': {
        get: {
          tags: ['Buyer Portals'],
          summary: 'Download a buyer-shared deal-room document via a verified signed quote room portal token',
          parameters: [
            { name: 'token', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'docId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: okResponse('Shared binary deal-room file download'),
        },
      },
      '/v1/rbac/policies': {
        get: {
          tags: ['Governance & RBAC'],
          security: bearerSecurity,
          summary: 'List custom human RBAC policies (object access, hidden fields, read-only fields, row scope)',
          responses: okResponse('RBAC policies'),
        },
        post: {
          tags: ['Governance & RBAC'],
          security: bearerSecurity,
          summary: 'Create or update a custom human RBAC policy (human admin only)',
          requestBody: jsonBody('Role policy', { type: 'object', required: ['slug', 'name'] }),
          responses: okResponse('Saved RBAC policy'),
        },
      },
      '/v1/playbook-rules': {
        get: {
          tags: ['Automation'],
          security: bearerSecurity,
          summary: 'List declarative When -> If Filter AST -> Do Action automation rules',
          responses: okResponse('Playbook rules'),
        },
        post: {
          tags: ['Automation'],
          security: bearerSecurity,
          summary: 'Create or update a declarative automation rule (human admin only)',
          requestBody: jsonBody('Playbook rule', { type: 'object', required: ['slug', 'name', 'trigger_event', 'actions_json'] }),
          responses: okResponse('Saved playbook rule'),
        },
      },
      '/v1/reports/widgets': {
        get: {
          tags: ['Analytics'],
          security: bearerSecurity,
          summary: 'List saved custom report widgets for /reports',
          responses: okResponse('Report widgets'),
        },
        post: {
          tags: ['Analytics'],
          security: bearerSecurity,
          summary: 'Create or update a saved custom report widget',
          requestBody: jsonBody('Report widget', { type: 'object', required: ['slug', 'title', 'widget_type', 'object_slug', 'metric'] }),
          responses: okResponse('Saved report widget'),
        },
      },
      '/v1/reports/widgets/reorder': {
        put: {
          tags: ['Analytics'],
          security: bearerSecurity,
          summary: 'Persist shared display_order for custom report widgets on a dashboard tab',
          requestBody: jsonBody('Widget order', { type: 'object', required: ['slugs'] }),
          responses: okResponse('Reordered report widgets'),
        },
      },
      '/v1/analytics/query': {
        post: {
          tags: ['Analytics'],
          security: bearerSecurity,
          summary: 'Run a bounded zero-raw-SQL crm-kernel aggregate query over standard or custom objects under FORCE RLS and RBAC',
          requestBody: jsonBody('Custom analytics query', { type: 'object', required: ['object_slug', 'metric'] }),
          responses: okResponse('Analytics aggregate result'),
        },
      },
      '/v1/deals/{id}/milestones': {
        get: { tags: ['Buyer Portals'], security: bearerSecurity, summary: 'List Mutual Action Plan milestones for a deal room', responses: okResponse('Milestones') },
        post: { tags: ['Buyer Portals'], security: bearerSecurity, summary: 'Create or update a Mutual Action Plan milestone', requestBody: jsonBody('Milestone', { type: 'object', required: ['title'] }), responses: okResponse('Saved milestone') },
      },
      '/v1/deals/{id}/comments': {
        get: { tags: ['Buyer Portals'], security: bearerSecurity, summary: 'List Buyer Deal Room 2.0 Q&A comments', responses: okResponse('Deal room comments') },
        post: { tags: ['Buyer Portals'], security: bearerSecurity, summary: 'Post a seller reply to Buyer Deal Room 2.0 Q&A thread', requestBody: jsonBody('Comment', { type: 'object', required: ['body_text'] }), responses: okResponse('Posted comment') },
      },
      '/v1/quotes/{id}/signers': {
        get: { tags: ['Buyer Portals'], security: bearerSecurity, summary: 'List sequential multi-signer approval chain on a quote', responses: okResponse('Quote signers') },
        put: { tags: ['Buyer Portals'], security: bearerSecurity, summary: 'Configure sequential Legal / Finance / Executive e-sign chain on a quote', requestBody: jsonBody('Signers', { type: 'object', required: ['signers'] }), responses: okResponse('Updated quote signers') },
      },
      '/v1/public/quotes/{token}/comments': {
        post: { tags: ['Buyer Portals'], summary: 'Post a live buyer Q&A comment from Buyer Deal Room 2.0 directly into Team Inbox (/inbox)', requestBody: jsonBody('Buyer comment', { type: 'object', required: ['author_name', 'body_text'] }), responses: okResponse('Posted buyer comment') },
      },
      '/v1/public/quotes/{token}/milestones/{milestoneId}': {
        post: { tags: ['Buyer Portals'], summary: 'Toggle a buyer-owned or joint Mutual Action Plan milestone from Buyer Deal Room 2.0 (seller-owned milestones rejected 403)', requestBody: jsonBody('Status update', { type: 'object', required: ['status'] }), responses: okResponse('Updated milestone') },
      },
      '/v1/estate/signals': {
        get: { tags: ['Estate & Analytics'], security: bearerSecurity, summary: 'Aggregate live Archway Estate revenue graph signals (Commerce GMV, Subscription MRR, Helpdesk P1 upsell guard, Campaign touches)', responses: okResponse('Estate revenue signals') },
      },
      '/v1/agents/eval/runs': {
        get: { tags: ['Governance & RBAC'], security: bearerSecurity, summary: 'List recorded agent shadow-eval and promotion gate runs', responses: okResponse('Eval runs') },
        post: { tags: ['Governance & RBAC'], security: bearerSecurity, summary: 'Execute and persist an agent shadow-eval run enforcing 100% opt-out safety and >=1 opt-out test case', requestBody: jsonBody('Eval run', { type: 'object', required: ['agent_slug'] }), responses: okResponse('Recorded eval run') },
      },
      '/v1/autopilot/pricing-objection': {
        post: { tags: ['Autopilot & AI'], security: bearerSecurity, summary: 'Run closed-loop Deal Desk Pricing Objection Autopilot respecting policy ceilings and /today approval gates', requestBody: jsonBody('Pricing objection', { type: 'object', required: ['deal_id', 'buyer_email', 'requested_discount_bps'] }), responses: okResponse('Autopilot result') },
      },
      '/v1/autopilot/stale-deal-rescue': {
        post: { tags: ['Autopilot & AI'], security: bearerSecurity, summary: 'Run Stale Deal Rescue Autopilot with zero-lag opt-out compliance enforcement', requestBody: jsonBody('Stale deal', { type: 'object', required: ['deal_id'] }), responses: okResponse('Autopilot result') },
      },
      '/v1/webhooks/transcripts/{provider}': {
        post: { tags: ['Autopilot & AI'], security: bearerSecurity, summary: 'Ingest Granola, Fireflies, Zoom, Google Meet, or Recall.ai call transcript, extract verbatim MEDDPICC memories, and queue Stage-Gate auto-fill diffs', requestBody: jsonBody('Transcript payload', { type: 'object', required: ['deal_id'] }), responses: okResponse('Processed transcript') },
      },
      '/v1/webhooks/transcripts/config': {
        get: { tags: ['Autopilot & AI'], security: bearerSecurity, summary: 'List per-org direct public transcript webhook URLs and HMAC signing configuration across all 5 providers', responses: okResponse('Transcript webhook config') },
      },
      '/v1/public/webhooks/transcripts/{orgId}/{provider}': {
        post: {
          tags: ['Autopilot & AI'],
          summary: 'Direct zero-middleware public per-org HMAC-verified call transcript webhook with automatic attendee-email and company-domain open-deal matching',
          parameters: [
            { name: 'orgId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'provider', in: 'path', required: true, schema: { type: 'string', enum: ['granola', 'fireflies', 'zoom', 'google_meet', 'recall_ai'] } },
          ],
          responses: okResponse('Matched deal or queued review card'),
        },
      },
      '/v1/notifications': {
        get: { tags: ['Collaboration'], security: bearerSecurity, summary: 'List rep notifications (@mentions, buyer Deal Room Q&A, quote signatures, transcript review cards) with unread count', responses: okResponse('Notifications') },
      },
      '/v1/notifications/read': {
        post: { tags: ['Collaboration'], security: bearerSecurity, summary: 'Mark specific notification IDs or all unread notifications as read', requestBody: jsonBody('Mark read request', { type: 'object' }), responses: okResponse('Updated count') },
      },
      '/v1/sequence-templates': {
        get: { tags: ['Inbox & Sequences'], security: bearerSecurity, summary: 'List reusable multi-step sequence templates with live enrollment and reply-rate metrics', responses: okResponse('Sequence templates') },
        post: { tags: ['Inbox & Sequences'], security: bearerSecurity, summary: 'Create or update a reusable multi-step sequence template (1 to 10 steps)', requestBody: jsonBody('Sequence template', {
          type: 'object', required: ['slug', 'name', 'steps'], properties: { slug: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,62}$' } },
        }), responses: okResponse('Saved sequence template') },
      },
      '/v1/sequence-templates/{slug}': {
        delete: {
          tags: ['Inbox & Sequences'],
          security: bearerSecurity,
          summary: 'Delete a reusable multi-step sequence template by slug',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Deleted sequence template'),
        },
      },
      '/v1/cadences/{id}/pause': {
        post: {
          tags: ['Inbox & Sequences'],
          security: bearerSecurity,
          summary: 'Pause an active enrolled sequence run',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Paused cadence run'),
        },
      },
      '/v1/cadences/{id}/resume': {
        post: {
          tags: ['Inbox & Sequences'],
          security: bearerSecurity,
          summary: 'Resume a paused sequence run immediately when overdue',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Resumed cadence run'),
        },
      },
      '/v1/cadences/{id}/cancel': {
        post: {
          tags: ['Inbox & Sequences'],
          security: bearerSecurity,
          summary: 'Cancel an active or paused sequence run permanently',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Cancelled cadence run'),
        },
      },
      '/v1/workers/status': {
        get: {
          tags: ['System'],
          security: bearerSecurity,
          summary: 'Inspect the latest per-org durable worker heartbeat and registered workflow specs',
          responses: okResponse('Worker status'),
        },
      },
      '/v1/agent/ask': {
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Run the grounded Ask & Act Revenue Agent across live CRM data with verified citations and proposed actions',
          responses: okResponse('Grounded Ask session'),
        },
      },
      '/v1/agent/ask/execute': {
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Execute or queue in Autopilot an approved proposed action from a saved Ask session',
          responses: okResponse('Executed Ask action receipt'),
        },
      },
      '/v1/agent/ask/history': {
        get: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'List recent grounded Ask & Act sessions for the current actor (or org for admins)',
          responses: okResponse('Ask history'),
        },
      },
      '/v1/capture/suggestions': {
        get: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'List zero-entry auto-captured contact and company suggestions from synced emails, bookings, and transcripts',
          responses: okResponse('Capture suggestions'),
        },
      },
      '/v1/capture/scan': {
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Scan recent synced activity for uncaptured external contacts and companies',
          responses: okResponse('Capture scan summary'),
        },
      },
      '/v1/capture/suggestions/accept-batch': {
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Accept multiple high-confidence auto-capture suggestions atomically',
          responses: okResponse('Batch capture acceptance'),
        },
      },
      '/v1/capture/suggestions/{id}/accept': {
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Accept an auto-capture suggestion, creating or enriching company and contact records atomically',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Accepted capture suggestion'),
        },
      },
      '/v1/capture/suggestions/{id}/dismiss': {
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Dismiss an auto-capture suggestion permanently so future scans do not resurrect it',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Dismissed capture suggestion'),
        },
      },
      '/v1/inbox/threads/{threadKey}/state': {
        patch: {
          tags: ['Inbox & Sequences'],
          security: bearerSecurity,
          summary: 'Assign, snooze, close, reopen, tag, or reprioritize a shared inbox thread',
          parameters: [{ name: 'threadKey', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Updated inbox thread state'),
        },
      },
      '/v1/inbox/threads/{threadKey}/notes': {
        get: {
          tags: ['Inbox & Sequences'],
          security: bearerSecurity,
          summary: 'List private internal team notes on an inbox thread',
          parameters: [{ name: 'threadKey', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Internal team notes'),
        },
        post: {
          tags: ['Inbox & Sequences'],
          security: bearerSecurity,
          summary: 'Post a private internal team note with @mentions on an inbox thread',
          parameters: [{ name: 'threadKey', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Created internal note'),
        },
      },
      '/v1/inbox/threads/{threadKey}/copilot-draft': {
        post: {
          tags: ['Inbox & Sequences'],
          security: bearerSecurity,
          summary: 'Draft a context-grounded buyer reply using Inbox AI Copilot without leaking internal team notes',
          parameters: [{ name: 'threadKey', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Inbox Copilot draft'),
        },
      },
      '/v1/llms-full.txt': {
        get: {
          tags: ['System'],
          summary: 'Single-file Markdown API, MCP, SDK, and agent specification for coding agents',
          responses: okResponse('Full LLMs text reference'),
        },
      },
      '/v1/filesystem': {
        get: {
          tags: ['Knowledge & Skills'],
          security: bearerSecurity,
          summary: 'List or search Knowledge and Skills virtual filesystem (Dual-Mode archway-kb bridge or standalone)',
          responses: okResponse('Filesystem entries'),
        },
      },
      '/v1/filesystem/{path}': {
        get: {
          tags: ['Knowledge & Skills'],
          security: bearerSecurity,
          summary: 'Read a Knowledge or Skills Markdown file by virtual path',
          parameters: [{ name: 'path', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Filesystem file'),
        },
        put: {
          tags: ['Knowledge & Skills'],
          security: bearerSecurity,
          summary: 'Create or update a standalone Knowledge or Skills Markdown file',
          parameters: [{ name: 'path', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Saved file'),
        },
        delete: {
          tags: ['Knowledge & Skills'],
          security: bearerSecurity,
          summary: 'Delete a non-system Knowledge or Skills file',
          parameters: [{ name: 'path', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Deleted file'),
        },
      },
      '/v1/kb/propose': {
        post: {
          tags: ['Knowledge & Skills'],
          security: bearerSecurity,
          summary: 'Submit a governed kb_propose_update draft to archway-kb (or standalone fallback) with Action Ledger decline codes',
          responses: okResponse('KB proposal receipt'),
        },
      },
      '/v1/agent/memory': {
        get: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'List private per-user cross-chat agent preferences and corrections',
          responses: okResponse('User agent memories'),
        },
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Save a private per-user cross-chat agent preference or correction',
          responses: okResponse('Created user memory'),
        },
      },
      '/v1/agent/memory/{id}': {
        delete: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Forget a private per-user cross-chat agent memory',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Deleted user memory'),
        },
      },
      '/v1/governance/policies': {
        get: {
          tags: ['Governance'],
          security: bearerSecurity,
          summary: 'Read the three-channel workspace governance policy matrix (in_app, agents, api)',
          responses: okResponse('Workspace channel policy'),
        },
        put: {
          tags: ['Governance'],
          security: bearerSecurity,
          summary: 'Update the three-channel workspace governance policy matrix',
          responses: okResponse('Updated channel policy'),
        },
      },
      '/v1/governance/bootstrap': {
        get: {
          tags: ['Governance'],
          security: bearerSecurity,
          summary: 'Fetch principals, webhooks, deliveries, playbooks, leases, runs, integrations, worker health, policies, connectors, deleted items, transcript config, and eval runs in one request',
          responses: okResponse('Governance bootstrap snapshot'),
        },
      },
      '/v1/inbox/bootstrap': {
        get: {
          tags: ['Inbox'],
          security: bearerSecurity,
          summary: 'Fetch inbox threads, email templates, cadences, mailboxes, people, deals, and sequence templates in one request',
          responses: okResponse('Inbox bootstrap snapshot'),
        },
      },
      '/v1/catalog/bootstrap': {
        get: {
          tags: ['Catalog'],
          security: bearerSecurity,
          summary: 'Fetch products, price books, FX rates, and calendars in one request',
          responses: okResponse('Catalog bootstrap snapshot'),
        },
      },
      '/v1/reports/bootstrap': {
        get: {
          tags: ['Analytics'],
          security: bearerSecurity,
          summary: 'Fetch revenue measures, pipeline board, quarterly forecast, multi-touch attribution, report widgets with pre-evaluated analytics, and object metadata in one request',
          responses: okResponse('Reports bootstrap snapshot'),
        },
      },
      '/v1/agent/settings': {
        get: {
          tags: ['Governance'],
          security: bearerSecurity,
          summary: 'Read personal agent autonomy settings (ask every time vs auto-run)',
          responses: okResponse('Personal agent settings'),
        },
        put: {
          tags: ['Governance'],
          security: bearerSecurity,
          summary: 'Update personal agent autonomy settings while preserving mandatory delete confirmation',
          responses: okResponse('Updated agent settings'),
        },
      },
      '/v1/deleted-items': {
        get: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'List soft-deleted companies, contacts, deals, and custom records available for restore',
          responses: okResponse('Deleted items'),
        },
      },
      '/v1/objects/{slug}/records/{id}/restore': {
        post: {
          tags: ['Records'],
          security: bearerSecurity,
          summary: 'Restore a soft-deleted CRM record back to active state',
          parameters: [
            { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: okResponse('Restored record'),
        },
      },
      '/v1/capture/policy': {
        get: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Read mailbox auto-capture mode and plain-English exclusion categories',
          responses: okResponse('Capture policy'),
        },
        put: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Update mailbox auto-capture mode and exclusion categories',
          responses: okResponse('Updated capture policy'),
        },
      },
      '/v1/capture/exclusions': {
        get: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'List reversibly quarantined emails and meetings excluded by capture rules',
          responses: okResponse('Quarantined activities'),
        },
      },
      '/v1/capture/exclusions/{id}/restore': {
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Restore a quarantined activity back into the CRM',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Restored activity'),
        },
      },
      '/v1/connectors/mcp': {
        get: {
          tags: ['Connectors'],
          security: bearerSecurity,
          summary: 'List registered outbound MCP client connectors',
          responses: okResponse('MCP connectors'),
        },
        post: {
          tags: ['Connectors'],
          security: bearerSecurity,
          summary: 'Register or update an outbound MCP client connector with sealed credential refs',
          responses: okResponse('Saved MCP connector'),
        },
      },
      '/v1/connectors/mcp/{slug}': {
        delete: {
          tags: ['Connectors'],
          security: bearerSecurity,
          summary: 'Remove an outbound MCP client connector',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Deleted connector'),
        },
      },
      '/v1/connectors/mcp/{slug}/discover': {
        post: {
          tags: ['Connectors'],
          security: bearerSecurity,
          summary: 'Discover remote tools from an SSRF-verified outbound MCP server',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Discovered tools'),
        },
      },
      '/v1/connectors/mcp/{slug}/invoke': {
        post: {
          tags: ['Connectors'],
          security: bearerSecurity,
          summary: 'Invoke a tool on a registered outbound MCP connector under SSRF and Action Ledger guards',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Connector tool result'),
        },
      },
      '/v1/validation-rules': {
        get: {
          tags: ['Data Model'],
          security: bearerSecurity,
          summary: 'List cross-record validation rules',
          responses: okResponse('Validation rules'),
        },
        post: {
          tags: ['Data Model'],
          security: bearerSecurity,
          summary: 'Create or update a cross-record validation rule',
          responses: okResponse('Saved validation rule'),
        },
      },
      '/v1/validation-rules/{id}': {
        delete: {
          tags: ['Data Model'],
          security: bearerSecurity,
          summary: 'Delete a cross-record validation rule by ID',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Deleted rule'),
        },
      },
      '/v1/formula-fields': {
        get: {
          tags: ['Data Model'],
          security: bearerSecurity,
          summary: 'List computed formula and rollup field definitions',
          responses: okResponse('Formula fields'),
        },
        post: {
          tags: ['Data Model'],
          security: bearerSecurity,
          summary: 'Create or update a safe computed formula or rollup field',
          responses: okResponse('Saved formula field'),
        },
      },
      '/v1/formula-fields/{id}': {
        delete: {
          tags: ['Data Model'],
          security: bearerSecurity,
          summary: 'Delete a formula field by ID',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Deleted formula field'),
        },
      },
      '/v1/meetings/prep': {
        get: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'List saved autonomous CRM-first Meeting Prep briefs',
          responses: okResponse('Meeting preps'),
        },
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Generate an autonomous CRM-first Meeting Prep brief combining CRM records, KB/Skills, and prior corrections',
          responses: okResponse('Generated meeting prep'),
        },
      },
      '/v1/meetings/prep/{id}/correction': {
        patch: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Save a rep correction on a Meeting Prep brief so future briefs incorporate it',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Saved correction'),
        },
      },
      '/v1/playbooks/runs/{id}/release': {
        post: {
          tags: ['Playbooks'],
          security: bearerSecurity,
          summary: 'Release a held durable playbook run back to queued execution',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Released playbook run'),
        },
      },
      '/v1/playbooks/runs/{id}/dismiss': {
        post: {
          tags: ['Playbooks'],
          security: bearerSecurity,
          summary: 'Dismiss a held durable playbook run permanently',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Dismissed playbook run'),
        },
      },
      '/v1/playbooks/runs/{id}/retry': {
        post: {
          tags: ['Playbooks'],
          security: bearerSecurity,
          summary: 'Retry a failed durable playbook run from its last checkpointed step',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Retried playbook run'),
        },
      },
      '/v1/ask/bootstrap': {
        get: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: '1-RTT bootstrap for the full-screen Ask & Act workspace (threads, active turns, backfill jobs, embedding stats)',
          responses: okResponse('Ask workspace bootstrap'),
        },
      },
      '/v1/agent/ask/threads': {
        get: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'List actor-scoped multi-turn Ask & Act threads',
          responses: okResponse('Ask threads'),
        },
      },
      '/v1/agent/ask/threads/{threadId}': {
        get: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Fetch an Ask & Act thread with all multi-turn messages, tool traces, and rich artifacts',
          parameters: [{ name: 'threadId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Ask thread turns'),
        },
        delete: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Delete an actor-scoped Ask & Act thread',
          parameters: [{ name: 'threadId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Deleted thread'),
        },
      },
      '/v1/agent/ask/v2': {
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Multi-turn Ask & Act with dynamic tool calling, inline tables/charts, schema proposals, and governed actions',
          responses: okResponse('Ask v2 response'),
        },
      },
      '/v1/agent/ask/stream': {
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'SSE streaming Ask & Act endpoint emitting status, tool_call, delta, artifact, schema_proposal, proposal, and done events',
          responses: okResponse('SSE stream'),
        },
      },
      '/v1/agent/ask/apply-schema': {
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Apply a chat-proposed custom field to workspace schema config and optionally launch batch AI backfill',
          responses: okResponse('Applied schema field'),
        },
      },
      '/v1/agents/backfill-jobs': {
        get: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'List governed batch AI field backfill jobs',
          responses: okResponse('Backfill jobs'),
        },
      },
      '/v1/agents/backfill-field': {
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Run a governed batch AI custom field backfill job across emails, transcripts, and memories',
          responses: okResponse('Created backfill job'),
        },
      },
      '/v1/agents/backfill-jobs/{id}/apply': {
        post: {
          tags: ['AI & Agents'],
          security: bearerSecurity,
          summary: 'Apply approved proposals from a batch AI field backfill job',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Applied backfill job'),
        },
      },
      '/v1/search/embeddings/stats': {
        get: {
          tags: ['Search'],
          security: bearerSecurity,
          summary: 'Inspect dense semantic embedding index coverage and model metadata',
          responses: okResponse('Embedding stats'),
        },
      },
      '/v1/search/embeddings/reindex': {
        post: {
          tags: ['Search'],
          security: bearerSecurity,
          summary: 'Reindex org records, emails, transcripts, notes, and workspace files into dense semantic embeddings',
          responses: okResponse('Reindex summary'),
        },
      },
      '/v1/search/semantic': {
        post: {
          tags: ['Search'],
          security: bearerSecurity,
          summary: 'Query dense semantic embeddings across CRM conversations and records using SQL cosine similarity',
          responses: okResponse('Semantic hits'),
        },
      },
      '/v1/integrations/slack': {
        get: {
          tags: ['Integrations'],
          security: bearerSecurity,
          summary: 'Get Slack connector configuration and recent Block Kit deliveries',
          responses: okResponse('Slack status'),
        },
        put: {
          tags: ['Integrations'],
          security: bearerSecurity,
          summary: 'Configure native Slack bot, channels, and signing secret ref',
          responses: okResponse('Updated Slack config'),
        },
        delete: {
          tags: ['Integrations'],
          security: bearerSecurity,
          summary: 'Disconnect native Slack integration',
          responses: okResponse('Deleted Slack config'),
        },
      },
      '/v1/integrations/slack/notify': {
        post: {
          tags: ['Integrations'],
          security: bearerSecurity,
          summary: 'Dispatch a Slack Deal Alert or interactive Action Ledger Approval card',
          responses: okResponse('Slack delivery'),
        },
      },
      '/v1/integrations/slack/meeting-prep/{prepId}/send': {
        post: {
          tags: ['Integrations'],
          security: bearerSecurity,
          summary: 'Send a Meeting Prep brief Block Kit message to Slack',
          parameters: [{ name: 'prepId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Sent Meeting Prep'),
        },
      },
      '/v1/public/slack/interactions/{orgId}': {
        post: {
          tags: ['Integrations'],
          summary: 'HMAC-SHA256 verified Slack interactive Block Kit callback for Action Ledger approvals',
          parameters: [{ name: 'orgId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Interaction acknowledged'),
        },
      },
      '/v1/enrichment/policy': {
        get: {
          tags: ['Enrichment'],
          security: bearerSecurity,
          summary: 'Get always-on enrichment waterfall policy and commercial provider order',
          responses: okResponse('Enrichment policy'),
        },
        put: {
          tags: ['Enrichment'],
          security: bearerSecurity,
          summary: 'Update always-on enrichment policy and Apollo/PDL/Clearbit/Webhook provider waterfall',
          responses: okResponse('Updated enrichment policy'),
        },
      },
      '/v1/enrichment/apollo/search': {
        post: {
          tags: ['Enrichment'],
          security: bearerSecurity,
          summary: 'Search prospects via BYO Apollo People Search and optionally persist email-less prospects by apollo_id',
          requestBody: jsonBody('Apollo prospect search filters', {
            type: 'object',
            properties: {
              q_keywords: { type: 'string' },
              person_titles: { type: 'array', items: { type: 'string' } },
              q_organization_domains: { type: 'array', items: { type: 'string' } },
              page: { type: 'integer', default: 1 },
              per_page: { type: 'integer', default: 20 },
              import_to_crm: { type: 'boolean', default: false },
              selected_apollo_ids: { type: 'array', items: { type: 'string' } },
            },
          }),
          responses: { ...okResponse('Apollo prospect search results', 'ApolloSearchResult'), ...errRef('422') },
        },
      },
      '/v1/enrichment/apollo/enrich': {
        post: {
          tags: ['Enrichment'],
          security: bearerSecurity,
          summary: 'Estimate credits with confirmation gate and run Apollo People Enrichment (/people/match or /people/bulk_match)',
          requestBody: jsonBody('Apollo enrichment targets', {
            type: 'object',
            properties: {
              person_ids: { type: 'array', items: { type: 'string', format: 'uuid' } },
              apollo_ids: { type: 'array', items: { type: 'string' } },
              reveal_personal_emails: { type: 'boolean', default: false },
              reveal_phone_number: { type: 'boolean', default: false },
              confirm_credit_spend: { type: 'boolean', default: false },
            },
          }),
          responses: { ...okResponse('Credit confirmation preview or enrichment outcomes', 'ApolloEnrichResult'), ...errRef('422') },
        },
      },
      '/v1/objects/{slug}/enrich-batch': {
        post: {
          tags: ['Enrichment'],
          security: bearerSecurity,
          summary: 'Run policy-ordered commercial + live web/DNS enrichment across a batch of records',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Batch enrichment results'),
        },
      },
      '/v1/intelligence/relationships': {
        get: {
          tags: ['Intelligence'],
          security: bearerSecurity,
          summary: 'List computed relationship strength scores and warm-intro team graphs',
          responses: okResponse('Relationship scores'),
        },
      },
      '/v1/intelligence/relationships/recompute': {
        post: {
          tags: ['Intelligence'],
          security: bearerSecurity,
          summary: 'Recompute live relationship strength, reply velocity, and warm-intro team graphs across org accounts',
          responses: okResponse('Recomputed relationships'),
        },
      },
      '/v1/layouts/{objectSlug}': {
        get: {
          tags: ['Workspace'],
          security: bearerSecurity,
          summary: 'Get customizable Record 360 layout sections for an object',
          parameters: [{ name: 'objectSlug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Record layout'),
        },
        put: {
          tags: ['Workspace'],
          security: bearerSecurity,
          summary: 'Save customizable Record 360 layout sections for an object',
          parameters: [{ name: 'objectSlug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Saved record layout'),
        },
      },
      '/v1/views/{slug}/columns': {
        put: {
          tags: ['Workspace'],
          security: bearerSecurity,
          summary: 'Persist spreadsheet column order, widths, pinned state, and joined parent columns on a saved view',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Saved view columns'),
        },
      },
      '/v1/reports/dashboards': {
        get: {
          tags: ['Analytics'],
          security: bearerSecurity,
          summary: 'List multi-tab custom report dashboards and digest schedules',
          responses: okResponse('Dashboards'),
        },
        post: {
          tags: ['Analytics'],
          security: bearerSecurity,
          summary: 'Create or update a custom report dashboard tab',
          responses: okResponse('Saved dashboard'),
        },
      },
      '/v1/reports/dashboards/{slug}/preview-digest': {
        get: {
          tags: ['Analytics'],
          security: bearerSecurity,
          summary: 'Preview a dashboard digest without delivery',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Digest preview'),
        },
      },
      '/v1/reports/dashboards/{slug}/send-digest': {
        post: {
          tags: ['Analytics'],
          security: bearerSecurity,
          summary: 'Dispatch a report dashboard digest summary to Slack or configured channel',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Digest sent'),
        },
      },
      '/v1/mailboxes/{id}/limits': {
        patch: {
          tags: ['Mail'],
          security: bearerSecurity,
          summary: 'Configure per-mailbox hourly/daily send limits and opt-in open/click tracking',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Updated mailbox limits'),
        },
      },
      '/v1/email-tracking/stats': {
        get: {
          tags: ['Mail'],
          security: bearerSecurity,
          summary: 'Get sequence A/B variant open, click, reply, and bounce engagement statistics',
          responses: okResponse('Email tracking stats'),
        },
      },
      '/v1/public/track/open/{token}': {
        get: {
          tags: ['Mail'],
          summary: 'HMAC-signed opt-in email open tracking pixel (1x1 transparent GIF)',
          parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('1x1 GIF'),
        },
      },
      '/v1/public/track/click/{token}': {
        get: {
          tags: ['Mail'],
          summary: 'HMAC-signed SSRF-safe email link click redirect tracker',
          parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('302 Redirect'),
        },
      },
      '/v1/clipper/upsert': {
        post: {
          tags: ['Extension'],
          security: bearerSecurity,
          summary: 'Upsert clipped record; a match keeps its stored names',
          responses: okResponse('Clipped record'),
        },
      },
      '/v1/connectors/catalog': {
        get: {
          tags: ['Integrations'],
          security: bearerSecurity,
          summary: 'List connector templates',
          responses: okResponse('Connector catalog'),
        },
      },
      '/v1/admin/teams': {
        get: {
          tags: ['Admin'],
          security: bearerSecurity,
          summary: 'List teams',
          responses: okResponse('Teams'),
        },
        post: {
          tags: ['Admin'],
          security: bearerSecurity,
          summary: 'Save team',
          responses: okResponse('Saved team'),
        },
      },
      '/v1/admin/territories': {
        get: {
          tags: ['Admin'],
          security: bearerSecurity,
          summary: 'List territory rules',
          responses: okResponse('Territory rules'),
        },
        post: {
          tags: ['Admin'],
          security: bearerSecurity,
          summary: 'Save territory rule',
          responses: okResponse('Saved territory rule'),
        },
      },
      '/v1/admin/sso': {
        get: {
          tags: ['Admin'],
          security: bearerSecurity,
          summary: 'List SSO providers',
          responses: okResponse('SSO providers'),
        },
        post: {
          tags: ['Admin'],
          security: bearerSecurity,
          summary: 'Save SSO provider',
          responses: okResponse('Saved SSO provider'),
        },
      },
      '/v1/admin/scim/tokens': {
        get: {
          tags: ['Admin'],
          security: bearerSecurity,
          summary: 'List SCIM tokens',
          responses: okResponse('SCIM tokens'),
        },
        post: {
          tags: ['Admin'],
          security: bearerSecurity,
          summary: 'Mint SCIM token',
          responses: okResponse('Created SCIM token'),
        },
      },
      '/v1/scim/v2/Users': {
        get: {
          tags: ['SCIM'],
          security: bearerSecurity,
          summary: 'List SCIM users',
          responses: okResponse('SCIM ListResponse'),
        },
        post: {
          tags: ['SCIM'],
          security: bearerSecurity,
          summary: 'Upsert SCIM user',
          responses: okResponse('SCIM User'),
        },
      },
      '/v1/scim/v2/Groups': {
        get: {
          tags: ['SCIM'],
          security: bearerSecurity,
          summary: 'SCIM 2.0 Groups list mapped to CRM teams',
          responses: okResponse('SCIM ListResponse'),
        },
      },
      '/v1/pipelines': {
        get: {
          tags: ['Pipelines'],
          security: bearerSecurity,
          summary: 'List deal pipelines, stages, and templates',
          responses: okResponse('Pipelines'),
        },
        post: {
          tags: ['Pipelines'],
          security: bearerSecurity,
          summary: 'Create a deal pipeline with stages',
          responses: okResponse('Created pipeline'),
        },
      },
      '/v1/pipelines/{slug}': {
        get: {
          tags: ['Pipelines'],
          security: bearerSecurity,
          summary: 'Get one deal pipeline and stage counts',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Pipeline'),
        },
        patch: {
          tags: ['Pipelines'],
          security: bearerSecurity,
          summary: 'Update pipeline settings',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Updated pipeline'),
        },
        delete: {
          tags: ['Pipelines'],
          security: bearerSecurity,
          summary: 'Archive or delete pipeline (MCP: crm_manage_pipeline)',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Pipeline removal result'),
        },
      },
      '/v1/pipelines/{slug}/set-default': {
        post: {
          tags: ['Pipelines'],
          security: bearerSecurity,
          summary: 'Set default pipeline',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Updated default pipeline'),
        },
      },
      '/v1/pipelines/{slug}/stages': {
        post: {
          tags: ['Pipelines'],
          security: bearerSecurity,
          summary: 'Add a stage to a pipeline',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Updated pipeline'),
        },
        put: {
          tags: ['Pipelines'],
          security: bearerSecurity,
          summary: 'Reorder, upsert, or remove stages',
          parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okResponse('Updated pipeline'),
        },
      },
      '/v1/pipelines/{slug}/stages/{stageSlug}': {
        patch: {
          tags: ['Pipelines'],
          security: bearerSecurity,
          summary: 'Update pipeline stage and gates',
          parameters: [
            { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'stageSlug', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: okResponse('Updated stage'),
        },
        delete: {
          tags: ['Pipelines'],
          security: bearerSecurity,
          summary: 'Delete pipeline stage with deal migration',
          parameters: [
            { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'stageSlug', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: okResponse('Stage deletion result'),
        },
      },
      '/v1/deals/{id}/transfer-pipeline': {
        post: {
          tags: ['Pipelines'],
          security: bearerSecurity,
          summary: 'Transfer deal across pipelines',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: okResponse('Transferred deal'),
        },
      },
      '/v1/deals/{id}/outcome': {
        post: {
          tags: ['GTM Router'],
          security: bearerSecurity,
          summary: 'Record feedback for the current closed deal outcome',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { ...okResponse('Deal outcome'), '409': { description: 'The recorded outcome conflicts with the deal. Move it to the matching closed stage first.' } },
        },
      },
      '/v1/gtm/capture': {
        post: {
          tags: ['GTM Router'],
          security: bearerSecurity,
          summary: 'Capture lead into GTM router with immutable origin bucket',
          responses: okResponse('Routed lead'),
        },
      },
      '/v1/analytics/origin-buckets': {
        get: {
          tags: ['Analytics'],
          security: bearerSecurity,
          summary: 'Origin-bucket ROI and motion lanes',
          responses: okResponse('Origin-bucket ROI'),
        },
      },
      '/v1/analytics/revival-radar': {
        get: {
          tags: ['Analytics'],
          security: bearerSecurity,
          summary: 'Closed-lost revival timing radar',
          responses: okResponse('Revival radar'),
        },
      },
      '/v1/revivals/queue-proposals': {
        post: {
          tags: ['Agents'],
          security: bearerSecurity,
          summary: 'Queue closed-lost revival drafts to Today',
          responses: okResponse('Queued revivals'),
        },
      },
      '/v1/reports/evidence-drop': {
        post: {
          tags: ['Analytics'],
          security: bearerSecurity,
          summary: 'Generate zero-PII GTM evidence drop brief',
          responses: okResponse('Evidence drop'),
        },
      },
      '/v1/records/{slug}/{id}/gtm-journey': {
        get: {
          tags: ['GTM Router'],
          security: bearerSecurity,
          summary: 'Get account GTM journey, signals, and motion lane',
          responses: okResponse('Account GTM journey'),
        },
      },
      '/v1/records/{slug}/{id}/promote-lane': {
        post: {
          tags: ['GTM Router'],
          security: bearerSecurity,
          summary: 'Promote record motion lane',
          responses: okResponse('Promoted motion lane'),
        },
      },
      '/v1/gtm/dream': {
        post: {
          tags: ['GTM Router'],
          security: bearerSecurity,
          summary: 'Synthesize or apply GTM Knowledge Dreaming diff',
          responses: okResponse('Dreaming proposal'),
        },
      },
      '/v1/analytics/threading-gaps': {
        get: {
          tags: ['Analytics'],
          security: bearerSecurity,
          summary: 'Buying committee multi-threading gaps',
          responses: okResponse('Threading gaps'),
        },
      },
      '/v1/analytics/threading-gaps/queue-proposals': {
        post: {
          tags: ['Agents'],
          security: bearerSecurity,
          summary: 'Queue multi-threading drafts to Today',
          responses: okResponse('Queued drafts'),
        },
      },
      '/v1/gtm/simulate-journey': {
        post: {
          tags: ['GTM Router'],
          security: bearerSecurity,
          summary: 'Run simulated buyer journey test',
          responses: okResponse('Simulation result'),
        },
      },
      '/v1/gtm/command-sweep': {
        post: {
          tags: ['GTM Router'],
          security: bearerSecurity,
          summary: 'Run daily GTM command sweep',
          responses: okResponse('Sweep with source_incomplete and incomplete_reason for renewals'),
        },
      },
      '/v1/cadences/preview-batch': {
        post: {
          tags: ['Mail'],
          security: bearerSecurity,
          summary: 'Preview assignments and obtain template_id and template_revision for enrollment',
          responses: { ...okResponse('Batch preview'), '409': { description: 'Inactive sequence' } },
        },
      },
      '/v1/cadences/enroll-batch': {
        post: {
          tags: ['Mail'],
          security: bearerSecurity,
          summary: 'Enroll with multi-inbox rotation using template_id and template_revision from preview-batch',
          responses: { '201': { description: 'Batch enrollment' }, '409': { description: 'Preview the sequence again' } },
        },
      },
      '/v1/cadences/enroll-reviewed': {
        post: {
          tags: ['Mail'],
          security: bearerSecurity,
          summary: 'Enroll for step approval using template_id and template_revision from preview-batch',
          responses: { '201': { description: 'Batch enrollment' }, '409': { description: 'Preview the sequence again' } },
        },
      },
      '/v1/agent/ask/apply-pipeline': {
        post: {
          tags: ['Agents'],
          security: bearerSecurity,
          summary: 'Apply Ask & Act pipeline proposal',
          responses: okResponse('Applied pipeline proposal'),
        },
      },
      '/v1/mcp': {
        post: {
          tags: ['MCP'],
          security: bearerSecurity,
          summary: 'JSON-RPC 2.0 MCP endpoint (94 tools, 6 resources, 4 prompts)',
          responses: okResponse('JSON-RPC 2.0 response'),
        },
      },
    },
  };
}
