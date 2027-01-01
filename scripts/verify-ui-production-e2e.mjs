#!/usr/bin/env node
/**
 * Production-backed Headless Chromium E2E Release Gate for Archway CRM.
 *
 * Boots a real isolated PostgreSQL 18 database (all 32 migrations + least-privilege
 * NOSUPERUSER NOBYPASSRLS role with FORCE ROW LEVEL SECURITY), a real loopback HTTP
 * crm-api server, and a real production Next.js `apps/app` server with `CRM_API_URL`
 * configured (ZERO preview/sample mode fallback). Drives real end-to-end user flows
 * through headless Chromium via `gstack/browse/dist/browse`.
 *
 * Usage:
 *   CRM_TEST_DATABASE_URL="postgres://user@127.0.0.1:5432/postgres" \
 *     CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod
 *
 * Optional env vars:
 *   FOUNDER_E2E_ADMIN_URL  Admin PostgreSQL connection URL (overrides CRM_TEST_DATABASE_URL)
 *   CRM_BROWSE_BIN         Path to gstack browse binary
 *   CRM_REQUIRE_BROWSER    Set to 1 to fail instead of skipping when browse binary is absent
 *   CRM_E2E_SCREENSHOTS    Optional directory for saving QA screenshots
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  bootstrapWorkspace,
  createCrmPool,
  CrmBuyerEffectOutboxRepository,
  CrmRepository,
  withOrgReadQuery,
  withOrgTx,
} from '../packages/db/dist/index.js';
import { initKernel } from '../packages/kernel-wasm/dist/index.js';
import { ConnectionsEventEmitter, createCrmApp } from '../apps/api/dist/index.js';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_DIR = path.join(ROOT, 'apps/app');
const OUT_DIR = process.env.CRM_E2E_SCREENSHOTS ? path.resolve(process.env.CRM_E2E_SCREENSHOTS) : '';
const requireFromApi = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { getRequestListener } = requireFromApi('@hono/node-server');

function locateBrowseBinary() {
  const candidates = [
    process.env.CRM_BROWSE_BIN,
    path.join(os.homedir(), '.gemini/antigravity-cli/skills/gstack/browse/dist/browse'),
    path.join(os.homedir(), '.claude/skills/gstack/browse/dist/browse'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const BROWSE = locateBrowseBinary();
if (!BROWSE) {
  const msg =
    'Skipping production UI E2E suite (no browse binary found; set CRM_BROWSE_BIN or install gstack browse).';
  if (process.env.CRM_REQUIRE_BROWSER === '1') {
    console.error(msg);
    process.exit(1);
  }
  console.log(msg);
  process.exit(0);
}

const ADMIN_URL = process.env.FOUNDER_E2E_ADMIN_URL || process.env.CRM_TEST_DATABASE_URL;
if (!ADMIN_URL) {
  console.error(
    'Set FOUNDER_E2E_ADMIN_URL or CRM_TEST_DATABASE_URL (PostgreSQL 18 admin URL) to run scripts/verify-ui-production-e2e.mjs.',
  );
  process.exit(1);
}

if (!fs.existsSync(path.join(APP_DIR, '.next', 'BUILD_ID'))) {
  console.error('apps/app production build is missing (.next/BUILD_ID not found). Run `pnpm -r build` first.');
  process.exit(1);
}

if (OUT_DIR) {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
}

const SUFFIX = `${process.pid}_${Date.now().toString(36)}`;
const DB_NAME = `archway_test_ui_prod_${SUFFIX}`;
const APP_ROLE = `crm_app_uiprod_${SUFFIX}`;
const APP_PASSWORD = `ui_prod_e2e_${randomBytes(16).toString('hex')}`;
const ORG_ID = `org_uiprod_${SUFFIX}`;
const STATIC_TOKEN = `uiprod_static_${randomBytes(24).toString('hex')}`;
const STANDALONE_AUTH_SECRET = `uiprod_auth_${randomBytes(24).toString('hex')}`;
const SESSION_SECRET = `uiprod_sess_${randomBytes(24).toString('hex')}`;
const ADMIN_EMAIL = 'founder@prod-e2e.example';
const ADMIN_PASSWORD = 'ProdE2eAdmin2027!Strong';
const BROWSE_SESSION = `crm_uiprod_${SUFFIX}`;

const IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;
if (!IDENT_RE.test(DB_NAME)) throw new Error(`Invalid temporary DB identifier: ${DB_NAME}`);
if (!IDENT_RE.test(APP_ROLE)) throw new Error(`Invalid application role identifier: ${APP_ROLE}`);

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 3090));
    });
    srv.on('error', reject);
  });
}

async function waitForHttp(url, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function stripUntrustedEnvelope(raw) {
  return raw
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('--- BEGIN UNTRUSTED EXTERNAL CONTENT') && !line.startsWith('--- END UNTRUSTED EXTERNAL CONTENT'))
    .join('\n')
    .trim();
}

async function runB(...args) {
  const { stdout } = await execFileAsync(BROWSE, args, {
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, BROWSE_SESSION },
  });
  return stdout.trim();
}

async function snap(filename) {
  if (!OUT_DIR) return;
  await runB('screenshot', path.join(OUT_DIR, filename));
}

async function waitForJs(expr, description, timeoutMs = 15000, pollMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let lastVal = '';
  while (Date.now() < deadline) {
    lastVal = await runB('js', expr);
    if (lastVal === 'true') return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  const pageText = await runB('js', `(document.body?.innerText ?? '').slice(0, 600)`).catch(() => '');
  throw new Error(`Timed out waiting for ${description} (last=${lastVal}). Page snippet:\n${pageText}`);
}

function createStubMailTransport() {
  let seq = 0;
  const sent = [];
  return {
    provider: 'resend',
    sent,
    async send(msg) {
      sent.push(msg);
      return {
        provider: 'resend',
        messageId: `resend_uiprod_${++seq}`,
        replyTo: msg.replyTo ?? null,
      };
    },
  };
}

function formatSummaryTable(rows) {
  const header = ['Step', 'Production UI Flow', 'Status', 'Duration', 'Detail'];
  const matrix = [
    header,
    ...rows.map((r) => [
      String(r.id).padStart(2, '0'),
      r.name,
      r.ok ? 'PASS' : 'FAIL',
      `${r.durationMs.toFixed(1)} ms`,
      r.detail,
    ]),
  ];
  const widths = header.map((_, col) => Math.max(...matrix.map((row) => row[col].length)));
  const fmt = (row) => `| ${row.map((cell, i) => cell.padEnd(widths[i])).join(' | ')} |`;
  const sep = `|-${widths.map((w) => '-'.repeat(w)).join('-|-')}-|`;
  return [fmt(matrix[0]), sep, ...matrix.slice(1).map(fmt)].join('\n');
}

async function killChildCleanly(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 4000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function main() {
  let serverPool;
  let adminPool;
  let appPool;
  let apiServer;
  let nextChild;
  let cleanupPromise = null;

  const nextStderrLines = [];
  const apiStatusLog = [];
  const results = [];

  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      await runB('goto', 'about:blank').catch(() => {});
      await runB('closetab').catch(() => {});
      await killChildCleanly(nextChild);
      nextChild = undefined;
      if (apiServer) {
        await new Promise((resolve) => apiServer.close(() => resolve()));
        apiServer = undefined;
      }
      await appPool?.end().catch(() => {});
      await adminPool?.end().catch(() => {});
      if (serverPool) {
        await serverPool.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`).catch(() => {});
        await serverPool.query(`DROP ROLE IF EXISTS ${APP_ROLE}`).catch(() => {});
        await serverPool.end().catch(() => {});
        serverPool = undefined;
      }
    })();
    return cleanupPromise;
  };

  const handleSignal = (signal, code) => {
    console.error(`\nReceived ${signal}; cleaning up temporary database ${DB_NAME} and child servers...`);
    void cleanup().finally(() => process.exit(code));
  };
  const onSigint = () => handleSignal('SIGINT', 130);
  const onSigterm = () => handleSignal('SIGTERM', 143);
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  try {
    await initKernel();

    // 1. Provision isolated PostgreSQL 18 database + least-privilege role + all 32 migrations
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await serverPool.query(`DROP ROLE IF EXISTS ${APP_ROLE}`);
    await serverPool.query(`CREATE DATABASE ${DB_NAME}`);

    const dbAdminUrl = new URL(ADMIN_URL);
    dbAdminUrl.pathname = `/${DB_NAME}`;
    adminPool = createCrmPool(dbAdminUrl.toString());
    adminPool.on('error', () => {});
    await applyCrmMigrations(adminPool, { appRole: APP_ROLE, appPassword: APP_PASSWORD });

    const pgMeta = await adminPool.query(`
      SELECT
        current_setting('server_version') AS server_version,
        (SELECT COUNT(*)::int FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r'
           AND c.relname LIKE 'crm_%' AND c.relname <> 'crm_schema_migrations'
           AND c.relrowsecurity = true AND c.relforcerowsecurity = true) AS rls_tables
    `);

    const dbAppUrl = new URL(dbAdminUrl.toString());
    dbAppUrl.username = APP_ROLE;
    dbAppUrl.password = APP_PASSWORD;
    appPool = createCrmPool(dbAppUrl.toString(), { max: 20 });
    appPool.on('error', () => {});
    const roleCheck = await assertNonPrivilegedRuntimeRole(appPool);

    const boot = await bootstrapWorkspace(appPool, {
      orgId: ORG_ID,
      env: { CRM_SEED_DEMO_RECORDS: '0' },
    });
    assert.equal(boot.ok, true);
    assert.equal(boot.seededDemoRecords, false);

    // 2. Boot real loopback HTTP crm-api (with response status recorder)
    const appPort = await findFreePort();
    const appBaseUrl = `http://127.0.0.1:${appPort}`;

    let apiFetch = null;
    apiServer = http.createServer(
      getRequestListener(async (request, env) => {
        if (!apiFetch) return new Response('Initializing', { status: 503 });
        const res = await apiFetch(request, env);
        const u = new URL(request.url);
        apiStatusLog.push({ method: request.method, path: u.pathname, status: res.status });
        return res;
      }),
    );
    await new Promise((resolve, reject) => {
      apiServer.once('error', reject);
      apiServer.listen(0, '127.0.0.1', resolve);
    });
    const apiAddr = apiServer.address();
    if (!apiAddr || typeof apiAddr === 'string') throw new Error('Failed to bind crm-api loopback port');
    const apiBaseUrl = `http://127.0.0.1:${apiAddr.port}`;

    const mail = createStubMailTransport();
    const events = new ConnectionsEventEmitter();
    const { app } = createCrmApp({
      repo: new CrmRepository(appPool),
      mail,
      events,
      mailFrom: 'quotes@prod-e2e.example',
      replyToDomain: 'inbound.prod-e2e.example',
      replySigningSecret: 'uiprod_reply_secret_32_bytes_min_ok',
      portalSigningSecret: 'uiprod_portal_secret_32_bytes_min_ok',
      standaloneAuthSecret: STANDALONE_AUTH_SECRET,
      publicBaseUrl: apiBaseUrl,
      portalsBaseUrl: 'https://portals.prod-e2e.example',
      appBaseUrl,
      auth: {
        standaloneToken: STATIC_TOKEN,
        defaultOrgId: ORG_ID,
      },
    });
    apiFetch = app.fetch;

    const apiCall = async (method, apiPath, { body, bearer = STATIC_TOKEN, unauth = false } = {}) => {
      const headers = {};
      if (!unauth) {
        if (bearer) headers.authorization = `Bearer ${bearer}`;
        headers['x-archway-org-id'] = ORG_ID;
        if (bearer === STATIC_TOKEN) {
          headers['x-archway-actor-id'] = 'prod_e2e_seed';
          headers['x-archway-role'] = 'admin';
        }
      } else {
        headers['x-archway-org-id'] = ORG_ID;
      }
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(`${apiBaseUrl}${apiPath}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await res.json().catch(() => null);
      return { status: res.status, json };
    };

    // 3. Seed realistic production state in PG18 via real HTTP crm-api:
    //    - Deterministic standalone admin user
    //    - 1 disconnected Gmail mailbox (credentials unavailable)
    //    - 1 pending local Action Ledger warrant created by a real scoped agent over /v1/mcp
    //    - 1 retrying buyer-effect outbox item
    const setupRes = await apiCall('POST', '/v1/auth/standalone/setup', {
      unauth: true,
      body: {
        email: ADMIN_EMAIL,
        display_name: 'Founder Operator',
        password: ADMIN_PASSWORD,
      },
    });
    assert.equal(setupRes.status, 201, JSON.stringify(setupRes.json));
    const adminUserId = setupRes.json.user.id;

    const mbRes = await apiCall('POST', '/v1/mailboxes', {
      body: {
        email_address: 'disconnected-founder@prod-e2e.example',
        provider: 'gmail',
        connect_binding_ref: 'connect:google-workspace/disconnected-prod-e2e',
        privacy_tier: 'full_content',
        daily_send_cap: 50,
      },
    });
    assert.equal(mbRes.status, 201, JSON.stringify(mbRes.json));
    const disconnectedMailboxId = mbRes.json.mailbox.id;

    // Trigger one sync attempt so cursor_json records syncHealth='degraded' for Delivery Health too
    const seedSyncRes = await apiCall('POST', `/v1/mailboxes/${disconnectedMailboxId}/sync`, { body: {} });
    assert.equal(seedSyncRes.status, 503, JSON.stringify(seedSyncRes.json));
    // Clear seed setup API logs so the browser run audit tracks only live browser traffic
    apiStatusLog.length = 0;

    // Mint an agent principal and propose a real gated quote send via /v1/mcp to produce a genuine pending warrant
    const agentMint = await apiCall('POST', '/v1/agents/principals', {
      body: {
        slug: `uiprod_quote_agent_${SUFFIX}`,
        display_name: 'Browser Approval Agent',
        role: 'admin',
        autonomy_rung: 'bounded_autonomous',
        allowed_tools: ['crm_issue_quote'],
      },
    });
    assert.equal(agentMint.status, 201, JSON.stringify(agentMint.json));

    const seedDeal = await apiCall('POST', '/v1/objects/deal/records', {
      body: {
        title: 'Browser Warrant Approval Deal',
        pipeline_slug: 'sales',
        stage_slug: 'proposal',
        amount_cents: 1_500_000,
        currency: 'USD',
      },
    });
    assert.equal(seedDeal.status, 201, JSON.stringify(seedDeal.json));
    const seedDealId = seedDeal.json.record.id;

    const seedQuote = await apiCall('POST', `/v1/deals/${seedDealId}/quotes`, {
      body: {
        title: 'Browser Approval Order Form',
        recipient_email: 'buyer@prod-e2e.example',
        currency: 'USD',
        line_items: [{ name: 'Annual Platform', quantity: 1, unit_price_cents: 1_500_000 }],
      },
    });
    assert.equal(seedQuote.status, 201, JSON.stringify(seedQuote.json));
    const seedQuoteId = seedQuote.json.quote.id;

    const mcpPropose = await apiCall('POST', '/v1/mcp', {
      bearer: agentMint.json.api_key,
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'crm_issue_quote',
          arguments: { quote_id: seedQuoteId, recipient_email: 'buyer@prod-e2e.example' },
        },
      },
    });
    assert.equal(mcpPropose.status, 200, JSON.stringify(mcpPropose.json));
    const pendingActionId = mcpPropose.json.result.structuredContent.actionId;
    assert.match(pendingActionId, /^act_local_/);

    // Clean up seed deal so /pipeline starts as an empty sales pipeline (while quote warrant still exists in crm_local_warrants)
    await apiCall('DELETE', `/v1/objects/deal/records/${seedDealId}`);

    // Seed 1 retrying buyer-effect outbox item so Delivery & Operations Health shows live outbox recovery state
    const outboxRepo = new CrmBuyerEffectOutboxRepository(appPool);
    const retryingEffectKey = `quote_accept:${randomUUID()}`;
    await withOrgTx(appPool, ORG_ID, async (client) => {
      await outboxRepo.enqueueTx(client, {
        orgId: ORG_ID,
        effectKey: retryingEffectKey,
        kind: 'quote_accepted',
        payload: {
          quote: {
            id: seedQuoteId,
            version_num: 1,
            title: 'Browser Approval Order Form',
            total_cents: 1_500_000,
            currency: 'USD',
            signed_at: new Date().toISOString(),
          },
          dealId: seedDealId,
          deal: { id: seedDealId, title: 'Browser Warrant Approval Deal', owner_id: adminUserId },
          company: null,
          line_items: [],
          signers: [],
          signer: { signer_name: 'Maya Buyer', signer_email: 'buyer@prod-e2e.example' },
          dealTransitionedToWon: false,
          wonStageSlug: null,
        },
      });
      await client.query(
        `UPDATE public.crm_buyer_effect_outbox
         SET status = 'retrying',
             attempts = 2,
             lease_id = NULL,
             next_attempt_at = now() + interval '15 minutes',
             last_error = 'mail_sent: Resend 503 transient outage'
         WHERE org_id = $1 AND effect_key = $2`,
        [ORG_ID, retryingEffectKey],
      );
    });

    // Clear seed traffic logs right before booting Next.js and running browser flows
    apiStatusLog.length = 0;

    // 4. Boot real production Next.js apps/app server pointing at live loopback crm-api (ZERO preview fallback!)
    const nextEnv = {
      ...process.env,
      NODE_ENV: 'production',
      CRM_API_URL: apiBaseUrl,
      ARCHWAY_CRM_API_URL: apiBaseUrl,
      CRM_PUBLIC_API_URL: apiBaseUrl,
      CRM_APP_URL: appBaseUrl,
      ARCHWAY_CRM_ORG_ID: ORG_ID,
      ARCHWAY_CRM_SESSION_SECRET: SESSION_SECRET,
      ARCHWAY_PREVIEW_MODE: '0',
      ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL: '0',
      ARCHWAY_CONSOLE_URL: '',
      ARCHWAY_CONSOLE_ISSUER: '',
      ARCHWAY_CONSOLE_COOKIE_KEYS: '',
    };
    nextChild = spawn(
      path.join(APP_DIR, 'node_modules/.bin/next'),
      ['start', '-H', '127.0.0.1', '-p', String(appPort)],
      {
        cwd: APP_DIR,
        env: nextEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    nextChild.stderr?.on('data', (chunk) => {
      nextStderrLines.push(chunk.toString('utf8'));
    });

    await waitForHttp(`${appBaseUrl}/api/health`, 25000);

    // Prepare isolated browser tab
    await runB('viewport', '1440x900');
    await runB('goto', 'about:blank');
    await runB('console', '--clear');
    await runB('network', '--clear');

    const runStep = async (id, name, fn) => {
      const t0 = performance.now();
      try {
        const detail = await fn();
        results.push({ id, name, ok: true, durationMs: performance.now() - t0, detail: detail ?? 'ok' });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        results.push({
          id,
          name,
          ok: false,
          durationMs: performance.now() - t0,
          detail: msg.replace(/\s+/g, ' ').slice(0, 140),
        });
        console.error(`[FAIL] Step ${id} (${name}):`, err);
        throw err;
      }
    };

    const assertNoPreviewMode = async (routeLabel) => {
      const hasSampleBadge = await runB(
        'js',
        `(() => {
          const text = document.body?.innerText ?? '';
          return text.includes('Sample data') || text.includes('preview mode');
        })()`,
      );
      assert.equal(hasSampleBadge, 'false', `Preview/sample mode banner unexpectedly rendered on ${routeLabel}`);
    };

    // -------------------------------------------------------------------------
    // Step 1: Real standalone /sign-in -> authenticated workspace, ZERO preview mode
    // -------------------------------------------------------------------------
    await runStep(1, 'Standalone /sign-in -> authenticated workspace (zero preview fallback)', async () => {
      await runB('goto', `${appBaseUrl}/sign-in`);
      await waitForJs(
        `Boolean(document.querySelector('input[name="email"]:not([disabled])') && document.body.innerText.includes('Sign in to CRM'))`,
        'Sign in to CRM form ready',
      );
      await runB('fill', 'input[name="email"]', ADMIN_EMAIL);
      await runB('fill', 'input[name="password"]', ADMIN_PASSWORD);
      await runB('click', 'button[type="submit"]');
      await waitForJs(
        `location.pathname !== '/sign-in' && location.pathname.startsWith('/')`,
        'redirect away from /sign-in after login',
      );
      await runB('wait', '--load');
      const landedPath = await runB('js', `location.pathname`);
      await assertNoPreviewMode(landedPath);

      // Confirm live /api/crm/metadata returns previewMode !== true under real session cookie
      const metaRaw = await runB(
        'js',
        `(async () => {
          const r = await fetch('/api/crm/metadata', { cache: 'no-store' });
          const j = await r.json();
          return JSON.stringify({ status: r.status, ok: j.ok, previewMode: Boolean(j.previewMode) });
        })()`,
      );
      const meta = JSON.parse(metaRaw);
      assert.equal(meta.status, 200);
      assert.equal(meta.ok, true);
      assert.equal(meta.previewMode, false, 'Live authenticated metadata must NOT return previewMode=true');
      await snap('01-prod-signed-in.png');
      return `signed in -> ${landedPath}, previewMode=false`;
    });

    // -------------------------------------------------------------------------
    // Step 2: /pipeline loads empty `sales` pipeline cleanly from real crm-api
    // -------------------------------------------------------------------------
    await runStep(2, '/pipeline empty sales pipeline loads cleanly from real crm-api', async () => {
      await runB('goto', `${appBaseUrl}/pipeline`);
      await waitForJs(
        `(() => {
          const t = document.body?.innerText ?? '';
          return t.includes('Discovery') || t.includes('Proposal') || t.includes('Qualified') || t.includes('Sales');
        })()`,
        'sales pipeline stages rendered',
      );
      await assertNoPreviewMode('/pipeline');
      const dealCards = Number(await runB('js', `document.querySelectorAll('.crm-deal-card').length`));
      assert.equal(dealCards, 0, `Expected empty sales pipeline (0 deal cards), got ${dealCards}`);
      await snap('02-prod-pipeline-empty.png');
      return 'sales pipeline rendered with 0 deals (live API)';
    });

    // -------------------------------------------------------------------------
    // Step 3: /directory/company -> CSV Import Wizard dry-run preview -> apply to PG18 -> visible in table
    // -------------------------------------------------------------------------
    await runStep(3, '/directory/company CSV import dry-run preview -> live PG18 apply -> table verify', async () => {
      await runB('goto', `${appBaseUrl}/directory/company`);
      await waitForJs(`Boolean(document.getElementById('import-records'))`, 'Import button on /directory/company');
      await assertNoPreviewMode('/directory/company');

      await runB('click', '#import-records');
      await waitForJs(`Boolean(document.getElementById('csv-source'))`, 'CSV Import wizard Step 1');

      // Choose HubSpot Export CSV preset so live POST /api/crm/import/migrate dry_run=true runs
      await runB('click', '#csv-source');
      await waitForJs(
        `Boolean([...document.querySelectorAll('[role="option"]')].find((el) => el.textContent?.includes('HubSpot Export CSV')))`,
        'HubSpot Export CSV select option',
      );
      await runB(
        'js',
        `[...document.querySelectorAll('[role="option"]')].find((el) => el.textContent?.includes('HubSpot Export CSV')).click()`,
      );
      await waitForJs(
        `Boolean([...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Use a sample file'))`,
        'Use a sample file button',
      );
      await runB(
        'js',
        `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Use a sample file').click()`,
      );
      await waitForJs(
        `Boolean(document.getElementById('csv-paste')?.value.includes('Velocity Cloud'))`,
        'HubSpot Companies sample loaded into textarea',
      );

      // Step 1 -> Step 2 (Columns)
      await runB(
        'js',
        `[...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.trim() === 'Next').click()`,
      );
      await waitForJs(
        `Boolean(document.querySelector('table[aria-label="Recognized preset columns"]'))`,
        'Step 2 recognized preset columns table',
      );

      // Step 2 -> Step 3 (Check -> triggers live POST /api/crm/import/migrate dry_run:true)
      await runB(
        'js',
        `[...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.trim() === 'Next').click()`,
      );
      await waitForJs(
        `Boolean(document.querySelector('[aria-label="Server migration dry-run plan"]')?.innerText.includes('2'))`,
        'live server dry-run plan counts rendered',
      );

      const dryRunText = await runB(
        'js',
        `document.querySelector('[aria-label="Server migration dry-run plan"]')?.innerText ?? ''`,
      );
      assert.match(dryRunText, /Will create[\s\S]*2/);
      await snap('03-prod-csv-dryrun.png');

      // Check confirmation box and apply live migration to PostgreSQL 18
      await runB(
        'js',
        `(() => {
          const cb = [...document.querySelectorAll('input[type="checkbox"]')].find((el) =>
            el.closest('label')?.textContent?.includes('I reviewed this server dry-run plan')
          );
          if (!cb) throw new Error('Dry-run confirmation checkbox not found');
          cb.click();
        })()`,
      );
      await waitForJs(
        `Boolean([...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.includes('Confirm & apply migration')))`,
        'Confirm & apply migration button enabled',
      );
      await runB(
        'js',
        `[...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.includes('Confirm & apply migration')).click()`,
      );
      await waitForJs(
        `Boolean(document.body.innerText.includes('Imported 2 companies'))`,
        'live migration completion summary',
      );

      // Return to companies directory and verify Velocity Cloud + Northstar Studio render in real table
      await runB(
        'js',
        `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Back to companies').click()`,
      );
      await waitForJs(
        `(() => {
          const t = document.body?.innerText ?? '';
          return t.includes('Velocity Cloud') && t.includes('Northstar Studio');
        })()`,
        'imported companies rendered in /directory/company table',
      );

      // Verify persisted directly in PostgreSQL 18
      const dbCos = (
        await withOrgReadQuery(
          appPool,
          ORG_ID,
          `SELECT domain_norm, arr_cents, custom_fields FROM public.crm_companies ORDER BY domain_norm`,
        )
      ).rows;
      assert.deepEqual(
        dbCos.map((r) => r.domain_norm),
        ['northstarstudio.co', 'velocitycloud.io'],
      );
      assert.equal(dbCos[1].arr_cents, null, 'Annual Revenue must stay out of arr_cents');
      assert.equal(Number(dbCos[1].custom_fields.annual_revenue_cents), 1_200_000_000);
      await snap('04-prod-directory-imported.png');
      return 'dry-run=2 -> applied to PG18 -> Velocity Cloud & Northstar Studio visible in table';
    });

    // -------------------------------------------------------------------------
    // Step 4: /directory/person -> ApolloProspectModal opens with real inputs & closes cleanly
    // -------------------------------------------------------------------------
    await runStep(4, '/directory/person two-step ApolloProspectModal open/close cleanly', async () => {
      await runB('goto', `${appBaseUrl}/directory/person`);
      await waitForJs(`Boolean(document.getElementById('apollo-prospect-search'))`, 'Apollo button on /directory/person');
      await assertNoPreviewMode('/directory/person');

      await runB('click', '#apollo-prospect-search');
      await waitForJs(
        `Boolean(document.querySelector('[role="dialog"][aria-label="Find prospects (Apollo)"]'))`,
        'ApolloProspectModal dialog visible',
      );
      const inputCount = Number(
        await runB(
          'js',
          `document.querySelectorAll('[role="dialog"][aria-label="Find prospects (Apollo)"] input').length`,
        ),
      );
      assert.ok(inputCount >= 3, `Expected real search filter inputs in Apollo modal, got ${inputCount}`);
      await snap('05-prod-apollo-modal.png');

      await runB('press', 'Escape');
      await waitForJs(
        `!document.querySelector('[role="dialog"][aria-label="Find prospects (Apollo)"]')`,
        'ApolloProspectModal closed cleanly',
      );
      return `ApolloProspectModal opened (${inputCount} filter inputs) & closed with 0 errors`;
    });

    // Verify 0 console errors across Flows 1-4 before triggering the intentional 503 disconnected-mailbox send in Flow 5
    const preInboxConsole = stripUntrustedEnvelope(await runB('console', '--errors'));
    assert.ok(
      !preInboxConsole || preInboxConsole.includes('(no console errors)'),
      `Unexpected console errors before /inbox:\n${preInboxConsole}`,
    );

    // -------------------------------------------------------------------------
    // Step 5: /inbox disconnected mailbox fail-closed reconnect banner against real crm-api
    // -------------------------------------------------------------------------
    await runStep(5, '/inbox disconnected mailbox 503 reconnect banner against real crm-api', async () => {
      await runB('goto', `${appBaseUrl}/inbox`);
      await waitForJs(
        `Boolean([...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.trim() === 'Compose email'))`,
        'Compose email button enabled on /inbox',
      );
      await assertNoPreviewMode('/inbox');

      await runB(
        'js',
        `[...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.trim() === 'Compose email').click()`,
      );
      await waitForJs(`Boolean(document.querySelector('input[type="email"][placeholder="founder@company.com"]'))`, 'Compose email panel');

      await runB('fill', 'input[type="email"][placeholder="founder@company.com"]', 'buyer@velocitycloud.io');
      await runB(
        'js',
        `(() => {
          const panel = document.querySelector('.aui-side-panel');
          const inputs = [...panel.querySelectorAll('input[type="text"], input:not([type])')];
          const subj = inputs.find((i) => !i.readOnly && !i.closest('[role="combobox"]') && i.placeholder !== 'Search contacts...');
          const area = panel.querySelector('textarea');
          if (!subj || !area) throw new Error('Missing subject or body input in Compose email panel');
          const setVal = (el, val) => {
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          };
          setVal(subj, 'Checking disconnected mailbox');
          setVal(area, 'Must fail closed with 503 and show reconnect CTA.');
        })()`,
      );
      await waitForJs(
        `Boolean([...document.querySelectorAll('.aui-side-panel button[type="submit"]')].find((b) => !b.disabled))`,
        'Send email submit button enabled',
      );
      await runB('click', '.aui-side-panel button[type="submit"]');

      await waitForJs(
        `(() => {
          const alert = document.querySelector('.aui-side-panel [role="alert"]');
          const link = alert?.querySelector('a[href="/governance?section=mailboxes"]');
          return Boolean(alert && link && /reconnect|unavailable|disconnected/i.test(alert.textContent ?? ''));
        })()`,
        'disconnected mailbox reconnect alert banner',
      );
      await snap('06-prod-inbox-disconnected.png');

      // Confirm only the expected 503 browser network resource log appeared (zero JS/React/uncaught errors)
      const inboxConsole = stripUntrustedEnvelope(await runB('console', '--errors'));
      if (inboxConsole && !inboxConsole.includes('(no console errors)')) {
        const unexpectedLines = inboxConsole
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0 && !/status of 503/i.test(l));
        assert.deepEqual(unexpectedLines, [], `Unexpected console errors on /inbox:\n${inboxConsole}`);
      }
      await runB('console', '--clear');

      const seen503 = apiStatusLog.some(
        (e) => e.method === 'POST' && e.path === `/v1/mailboxes/${disconnectedMailboxId}/send` && e.status === 503,
      );
      assert.equal(seen503, true, 'Expected live crm-api to return 503 on disconnected mailbox send');
      return '503 MAILBOX_CREDENTIALS_UNAVAILABLE rendered alert + Reconnect mailbox CTA';
    });

    // -------------------------------------------------------------------------
    // Step 6: /governance Delivery & Operations Health + /governance?warrant=<id> real browser approval -> PG18
    // -------------------------------------------------------------------------
    await runStep(6, '/governance Delivery Health panel + browser warrant approval verified in PG18', async () => {
      await runB('goto', `${appBaseUrl}/governance`);
      await waitForJs(
        `(() => {
          const sec = document.querySelector('section[aria-label="Delivery and operations health"]');
          if (!sec) return false;
          const t = sec.innerText ?? '';
          return t.includes('Delivery & Operations Health') &&
            !t.includes('Checking delivery health') &&
            t.includes('Buyer Effects Outbox') &&
            t.includes('Unhealthy Mailboxes') &&
            t.includes('Pending Approvals');
        })()`,
        'Delivery & Operations Health panel loaded from real GET /v1/ops/delivery-health',
      );
      await assertNoPreviewMode('/governance');
      const healthPanelText = await runB(
        'js',
        `document.querySelector('section[aria-label="Delivery and operations health"]').innerText`,
      );
      assert.match(healthPanelText, /disconnected-founder@prod-e2e\.example/);
      assert.match(healthPanelText, /quote_accept:/);
      await snap('07-prod-governance-delivery-health.png');

      // Navigate to focused warrant URL and approve in the browser
      await runB('goto', `${appBaseUrl}/governance?warrant=${encodeURIComponent(pendingActionId)}`);
      await waitForJs(
        `Boolean(document.querySelector('article[data-warrant-id="${pendingActionId}"][data-warrant-status="pending"]'))`,
        'focused pending warrant card rendered',
      );
      await runB(
        'js',
        `(() => {
          const card = document.querySelector('article[data-warrant-id="${pendingActionId}"][data-warrant-status="pending"]');
          const btn = [...card.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Approve');
          if (!btn) throw new Error('Approve button not found on warrant card');
          btn.click();
        })()`,
      );
      await waitForJs(
        `Boolean(
          document.querySelector('article[data-warrant-id="${pendingActionId}"][data-warrant-status="approved"]') &&
          document.querySelector('input[aria-label="Issued warrant token"]')?.value.startsWith('war_local_v1.')
        )`,
        'warrant approved and war_local_v1 token rendered in browser',
      );
      await snap('08-prod-governance-warrant-approved.png');

      // Verify directly in PostgreSQL 18 (public.crm_local_warrants)
      const dbWarrant = (
        await withOrgReadQuery(
          appPool,
          ORG_ID,
          `SELECT status, approved_by, warrant_sha256 FROM public.crm_local_warrants WHERE action_id = $1`,
          [pendingActionId],
        )
      ).rows[0];
      assert.ok(dbWarrant, 'Expected warrant row in PostgreSQL 18');
      assert.equal(dbWarrant.status, 'approved');
      assert.ok(dbWarrant.approved_by, 'Expected approved_by recorded in PG18');
      assert.match(String(dbWarrant.warrant_sha256 ?? ''), /^[0-9a-f]{64}$/, 'Expected SHA-256 warrant digest in PG18');
      return `Delivery Health live + ${pendingActionId.slice(0, 18)}... approved in browser & PG18`;
    });

    // -------------------------------------------------------------------------
    // Step 7: Global zero console errors, zero uncaught page errors, zero unexpected HTTP 5xx
    // -------------------------------------------------------------------------
    await runStep(7, 'Zero console errors, zero uncaught page errors, zero unexpected HTTP 5xx', async () => {
      const postConsole = stripUntrustedEnvelope(await runB('console', '--errors'));
      assert.ok(
        !postConsole || postConsole.includes('(no console errors)'),
        `Unexpected browser console errors:\n${postConsole}`,
      );

      const unexpectedApi5xx = apiStatusLog.filter(
        (e) =>
          e.status >= 500 &&
          !(e.method === 'POST' && e.path === `/v1/mailboxes/${disconnectedMailboxId}/send` && e.status === 503),
      );
      assert.deepEqual(
        unexpectedApi5xx,
        [],
        `Unexpected crm-api HTTP 5xx responses: ${JSON.stringify(unexpectedApi5xx)}`,
      );

      const networkRaw = stripUntrustedEnvelope(await runB('network'));
      const unexpectedBrowser5xx = networkRaw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(
          (line) =>
            /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+\s+(?:→|->)\s+5\d{2}\b/.test(line) &&
            !line.includes(`/api/crm/mailboxes/${disconnectedMailboxId}/send`),
        );
      assert.deepEqual(
        unexpectedBrowser5xx,
        [],
        `Unexpected browser HTTP 5xx responses:\n${unexpectedBrowser5xx.join('\n')}`,
      );

      return `${apiStatusLog.length} live API calls audited; 0 console errors, 0 unexpected 5xx`;
    });

    console.log('');
    console.log(
      `Production UI E2E Gate (PostgreSQL ${pgMeta.rows[0]?.server_version ?? 'unknown'}, role=${roleCheck.role}, rls_tables=${pgMeta.rows[0]?.rls_tables ?? 0}, mode=live-api-zero-preview)`,
    );
    console.log(formatSummaryTable(results));
    console.log(`\nSummary: ${results.filter((r) => r.ok).length}/${results.length} PASS.`);
  } catch (err) {
    if (results.length > 0) {
      console.log('');
      console.log(formatSummaryTable(results));
    }
    if (nextStderrLines.length > 0) {
      console.error('Next.js stderr tail:\n' + nextStderrLines.slice(-10).join(''));
    }
    throw err;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    await cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
