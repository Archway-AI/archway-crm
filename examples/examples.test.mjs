import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  commitMigrationV2JobRequestSchema,
  createMigrationV2JobRequestSchema,
  createSubscriptionRequestSchema,
  planMigrationV2JobRequestSchema,
  stageMigrationV2ChunkRequestSchema,
} from '../packages/contracts/dist/index.js';
import {
  createWebhookServer,
  signWebhookPayload,
  verifyWebhookSignature,
} from './04-signed-webhook-receiver.mjs';

const execFileAsync = promisify(execFile);
const EXAMPLES_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(EXAMPLES_DIR, '..');
const EXAMPLE_PLAN_SHA256 = 'b'.repeat(64);
const EXAMPLE_MIGRATION_JOB_ID = '22222222-2222-4222-8222-222222222222';

function makeCanonicalSaasMetricsFixture() {
  const usdBucket = {
    currency: 'USD',
    active_subscriptions: 12,
    active_customers: 10,
    active_arr_cents: 48000000,
    active_mrr_cents: 4000000,
    arpa_cents: 4800000,
    bookings: {
      closed_won_deals_count: 4,
      closed_won_bookings_cents: 12000000,
      recurring_bookings_cents: 10000000,
      one_time_bookings_cents: 2000000,
      unclassified_bookings_cents: 0,
    },
    waterfall: {
      beginning_arr_cents: 40000000,
      beginning_mrr_cents: 3333333,
      new_arr_cents: 6000000,
      expansion_arr_cents: 3400000,
      reactivation_arr_cents: 0,
      contraction_arr_cents: 400000,
      churn_arr_cents: 1000000,
      net_new_arr_cents: 8000000,
      ending_arr_cents: 48000000,
      ending_mrr_cents: 4000000,
    },
    retention: {
      cohort_starting_arr_cents: 40000000,
      cohort_ending_arr_cents: 47400000,
      cohort_grr_retained_arr_cents: 38600000,
      cohort_starting_subscriptions: 10,
      cohort_retained_subscriptions: 9,
      cohort_starting_customers: 8,
      cohort_retained_customers: 8,
      ndr_bps: 11850,
      grr_bps: 9650,
      logo_retention_bps: 10000,
      unavailable_reason: null,
    },
    beginning_arr_cents: 40000000,
    new_arr_cents: 6000000,
    expansion_arr_cents: 3400000,
    reactivation_arr_cents: 0,
    contraction_arr_cents: 400000,
    churn_arr_cents: 1000000,
    net_new_arr_cents: 8000000,
    ending_arr_cents: 48000000,
    cohort_starting_arr_cents: 40000000,
    cohort_ending_arr_cents: 47400000,
    ndr_bps: 11850,
    grr_bps: 9650,
    logo_retention_bps: 10000,
    unavailable_reason: null,
    recurring_bookings_cents: 10000000,
    one_time_bookings_cents: 2000000,
  };
  return {
    generated_at: '2026-12-31T00:00:00.000Z',
    start_date: '2026-01-01',
    end_date: '2026-12-31',
    cohort_grain: 'quarter',
    target_currency: 'USD',
    fx_conversion_complete: true,
    missing_fx_pairs: [],
    data_source: 'canonical_subscriptions',
    by_currency: [usdBucket],
    consolidated: usdBucket,
    cohorts: [],
    consolidated_cohorts: [],
    upcoming_renewals: {
      overdue: 0,
      next_30d: 1,
      next_60d: 1,
      next_90d: 2,
      total_upcoming: 4,
      by_currency: [],
      items: [],
    },
  };
}

function rejectSchemaViolation(res, schemaName, issues) {
  res.statusCode = 422;
  res.end(
    JSON.stringify({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: `${schemaName}: ${issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')}`,
      },
    }),
  );
}

describe('Runnable examples end-to-end suite', () => {
  let server;
  let baseUrl;
  const requests = [];

  before(async () => {
    server = createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const body = rawBody ? JSON.parse(rawBody) : null;
        const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
        requests.push({ method: req.method, pathname: parsed.pathname, query: parsed.search, body });
        res.setHeader('content-type', 'application/json');

        // Example 01 routes
        if (req.method === 'POST' && parsed.pathname === '/v1/objects/deal/query') {
          res.end(
            JSON.stringify({
              ok: true,
              rows: [
                { id: 'deal_1', title: 'Northstar Annual', amount_cents: 4800000 },
                { id: 'deal_2', title: 'Acme Expansion', amount_cents: 2400000 },
              ],
              nextCursor: null,
            }),
          );
          return;
        }
        if (req.method === 'GET' && parsed.pathname === '/v1/pipelines/sales/stages/proposal/deals') {
          res.end(
            JSON.stringify({
              ok: true,
              pipeline_slug: 'sales',
              stage_slug: 'proposal',
              deals: [{ id: 'deal_1', title: 'Northstar Annual', amount_cents: 4800000 }],
              next_cursor: null,
              has_more: false,
            }),
          );
          return;
        }
        if (req.method === 'POST' && parsed.pathname === '/v1/subscriptions') {
          const check = createSubscriptionRequestSchema.safeParse(body);
          if (!check.success) {
            rejectSchemaViolation(res, 'createSubscriptionRequestSchema', check.error.issues);
            return;
          }
          res.statusCode = 201;
          res.end(
            JSON.stringify({
              ok: true,
              subscription: { id: 'sub_example_1', company_id: check.data.company_id, plan_name: check.data.plan_name },
              revision: { id: 'rev_example_1', event_type: 'new' },
            }),
          );
          return;
        }
        if (req.method === 'GET' && parsed.pathname === '/v1/analytics/saas-metrics') {
          res.end(
            JSON.stringify({
              ok: true,
              metrics: makeCanonicalSaasMetricsFixture(),
            }),
          );
          return;
        }

        // Example 02 Migration v2 routes (strictly validated against real Zod contracts)
        if (req.method === 'POST' && parsed.pathname === '/v1/migrations/jobs') {
          const check = createMigrationV2JobRequestSchema.safeParse(body);
          if (!check.success) {
            rejectSchemaViolation(res, 'createMigrationV2JobRequestSchema', check.error.issues);
            return;
          }
          res.statusCode = 201;
          res.end(JSON.stringify({ ok: true, job: { id: EXAMPLE_MIGRATION_JOB_ID, status: 'staging' } }));
          return;
        }
        if (req.method === 'POST' && parsed.pathname === `/v1/migrations/jobs/${EXAMPLE_MIGRATION_JOB_ID}/chunks`) {
          const check = stageMigrationV2ChunkRequestSchema.safeParse(body);
          if (!check.success) {
            rejectSchemaViolation(res, 'stageMigrationV2ChunkRequestSchema', check.error.issues);
            return;
          }
          res.statusCode = 201;
          res.end(
            JSON.stringify({
              ok: true,
              chunk: { id: 'chk_1', status: 'staged', file_sha256: check.data.file_sha256 },
              job: { id: EXAMPLE_MIGRATION_JOB_ID, status: 'staging' },
            }),
          );
          return;
        }
        if (req.method === 'POST' && parsed.pathname === `/v1/migrations/jobs/${EXAMPLE_MIGRATION_JOB_ID}/plan`) {
          const check = planMigrationV2JobRequestSchema.safeParse(body ?? {});
          if (!check.success) {
            rejectSchemaViolation(res, 'planMigrationV2JobRequestSchema', check.error.issues);
            return;
          }
          res.end(
            JSON.stringify({
              ok: true,
              plan: {
                job_id: EXAMPLE_MIGRATION_JOB_ID,
                status: 'planning',
                plan_sha256: EXAMPLE_PLAN_SHA256,
                staged_chunks: 1,
                estimated_counts: {
                  company: { created: 1, updated: 0, skipped: 0, rejected: 0, orphaned: 0 },
                },
                unmapped_stages: [],
                ambiguous_matches: 0,
                warnings: [],
              },
            }),
          );
          return;
        }
        if (req.method === 'POST' && parsed.pathname === `/v1/migrations/jobs/${EXAMPLE_MIGRATION_JOB_ID}/commit`) {
          const check = commitMigrationV2JobRequestSchema.safeParse(body ?? {});
          if (!check.success) {
            rejectSchemaViolation(res, 'commitMigrationV2JobRequestSchema', check.error.issues);
            return;
          }
          res.end(JSON.stringify({ ok: true, job: { id: EXAMPLE_MIGRATION_JOB_ID, status: 'completed' } }));
          return;
        }
        if (req.method === 'GET' && parsed.pathname === `/v1/migrations/jobs/${EXAMPLE_MIGRATION_JOB_ID}/reconciliation`) {
          res.end(
            JSON.stringify({
              ok: true,
              reconciliation: { job_id: EXAMPLE_MIGRATION_JOB_ID, balanced: true, unconfirmed_chunks: 0 },
            }),
          );
          return;
        }

        // Example 03 MCP JSON-RPC 2.0 route
        if (req.method === 'POST' && parsed.pathname === '/v1/mcp') {
          const { id, method, params } = body;
          if (method === 'initialize') {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                result: { protocolVersion: '2025-06-18', serverInfo: { name: 'archway-crm', version: '2.7.0' } },
              }),
            );
            return;
          }
          if (method === 'tools/list') {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                result: {
                  tools: [
                    { name: 'crm_get_saas_metrics' },
                    { name: 'crm_create_subscription' },
                  ],
                },
              }),
            );
            return;
          }
          if (method === 'tools/call' && params?.name === 'crm_get_saas_metrics') {
            const structured = { metrics: makeCanonicalSaasMetricsFixture() };
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                result: {
                  content: [{ type: 'text', text: JSON.stringify(structured) }],
                  structuredContent: structured,
                },
              }),
            );
            return;
          }
          if (method === 'tools/call' && params?.name === 'crm_create_subscription') {
            const structured = params.arguments?.warrant_token
              ? {
                  subscription: { id: 'sub_mcp_1' },
                  ledgerActionId: 'act_mcp_1',
                  ledgerReceiptId: 'rcpt_mcp_1',
                }
              : {
                  governed: 'pending_approval',
                  actionId: 'act_mcp_1',
                  approvalUrl: 'http://127.0.0.1:3020/governance?warrant=act_mcp_1',
                };
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                result: {
                  content: [{ type: 'text', text: JSON.stringify(structured) }],
                  structuredContent: structured,
                },
              }),
            );
            return;
          }
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: parsed.pathname } }));
      });
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(() => {
    server?.close();
  });

  it('executes 01-ts-sdk-pipeline-and-ndr.mjs end to end via @archwayai/crm-sdk', async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [path.join(EXAMPLES_DIR, '01-ts-sdk-pipeline-and-ndr.mjs')],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          ARCHWAY_CRM_API_URL: baseUrl,
          ARCHWAY_CRM_TOKEN: 'tok_example_01',
          ARCHWAY_CRM_ORG_ID: 'org_examples',
        },
      },
    );
    const out = JSON.parse(stdout);
    assert.equal(out.ok, true);
    assert.equal(out.queried_deals, 2);
    assert.equal(out.stage_deals, 1);
    assert.equal(out.subscription_id, 'sub_example_1');
    assert.equal(out.ndr_bps, 11850);
  });

  it('executes 02-python-sdk-migration-v2.py end to end via python3 and archway_crm', async () => {
    const { stdout } = await execFileAsync(
      'python3',
      [path.join(EXAMPLES_DIR, '02-python-sdk-migration-v2.py')],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PYTHONPATH: path.join(REPO_ROOT, 'packages', 'sdk-python'),
          ARCHWAY_CRM_API_URL: baseUrl,
          ARCHWAY_CRM_TOKEN: 'tok_example_02',
          ARCHWAY_CRM_ORG_ID: 'org_examples',
        },
      },
    );
    const out = JSON.parse(stdout);
    assert.equal(out.ok, true);
    assert.equal(out.job_id, EXAMPLE_MIGRATION_JOB_ID);
    assert.match(out.chunk_sha256, /^[0-9a-f]{64}$/);
    assert.equal(out.chunk_status, 'staged');
    assert.equal(out.plan_sha256, EXAMPLE_PLAN_SHA256);
    assert.equal(out.planned_rows, 1);
    assert.equal(out.commit_status, 'completed');
    assert.equal(out.balanced, true);

    const createReq = requests.find((r) => r.method === 'POST' && r.pathname === '/v1/migrations/jobs');
    const commitReq = requests.find(
      (r) => r.method === 'POST' && r.pathname === `/v1/migrations/jobs/${EXAMPLE_MIGRATION_JOB_ID}/commit`,
    );
    assert.equal(createReq.body.options.default_pipeline_slug, 'sales');
    assert.equal('pipeline_slug' in createReq.body.options, false);
    assert.equal(commitReq.body.chunk_limit, 50);
    assert.equal(commitReq.body.expected_plan_sha256, EXAMPLE_PLAN_SHA256);
    assert.equal('apply_schema_changes' in commitReq.body, false);
    assert.equal('confirm_ambiguous_matches' in commitReq.body, false);
  });

  it('executes 03-mcp-agent-warrant-flow.mjs end to end over MCP 2025-06-18 JSON-RPC', async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [path.join(EXAMPLES_DIR, '03-mcp-agent-warrant-flow.mjs')],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          ARCHWAY_CRM_API_URL: baseUrl,
          ARCHWAY_CRM_AGENT_KEY: 'acrm_ag.org_examples.deadbeef',
          ARCHWAY_CRM_WARRANT_TOKEN: 'war_v1.approved_example',
        },
      },
    );
    const out = JSON.parse(stdout);
    assert.equal(out.ok, true);
    assert.equal(out.protocol_version, '2025-06-18');
    assert.equal(out.tool_count, 2);
    assert.equal(out.ndr_bps, 11850);
    assert.equal(out.governed, 'pending_approval');
    assert.equal(out.action_id, 'act_mcp_1');
    assert.equal(out.redeemed_receipt_id, 'rcpt_mcp_1');
  });

  it('executes 04-signed-webhook-receiver.mjs self-test and verifies HMAC-SHA256 replay/tamper rejection', async (t) => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [path.join(EXAMPLES_DIR, '04-signed-webhook-receiver.mjs'), '--self-test'],
      { cwd: REPO_ROOT },
    );
    const out = JSON.parse(stdout);
    assert.equal(out.ok, true);
    assert.equal(out.valid_status, 200);
    assert.equal(out.dispatched_action, 'notify_finance_and_onboarding');
    assert.equal(out.tampered_status, 401);

    // Also verify expired timestamp rejection directly against the HTTP receiver
    const secret = 'whsec_examples_replay_test_32bytes';
    const hookServer = createWebhookServer({ secret, maxAgeSeconds: 60 });
    hookServer.listen(0, '127.0.0.1');
    await once(hookServer, 'listening');
    t.after(() => hookServer.close());
    const { port } = hookServer.address();
    const payload = JSON.stringify({ event: 'crm_subscription_created', data: { id: 'sub_1' } });
    const expiredSig = signWebhookPayload(secret, payload, Math.floor(Date.now() / 1000) - 600);

    const expiredRes = await fetch(`http://127.0.0.1:${port}/webhooks/archway-crm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-signature': expiredSig },
      body: payload,
    });
    assert.equal(expiredRes.status, 401);
    const check = verifyWebhookSignature({
      secret,
      signatureHeader: expiredSig,
      rawBody: payload,
      maxAgeSeconds: 60,
    });
    assert.equal(check.valid, false);
    assert.match(check.reason, /replay window/);
  });
});
