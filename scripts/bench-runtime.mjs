#!/usr/bin/env node
/**
 * Repeatable end-to-end HTTP and PostgreSQL 18 (FORCE RLS) runtime benchmark for Archway CRM,
 * plus a 1,000-iteration Rust/WASM crm-kernel micro-benchmark.
 *
 * Key measurement principles:
 * - HTTP endpoints run over real loopback TCP (http.createServer + @hono/node-server + fetch()).
 * - client_query_batches counts client-side JS microtask query submission batches on pg,
 *   NOT wire-level TCP round-trips.
 * - Reports cold (first uncached request) and warm (avg, p50, p95, p99, min, max) latency,
 *   error counts, baseline DB SELECT 1 ping latency, and multi-scale (500 and 5,000 companies
 *   plus 205 custom subscription records) results including concurrent HTTP readers.
 *
 * Pass --wasm-only to run only the Rust/WASM crm-kernel micro-benchmark without Postgres.
 */
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { initKernel } from '../packages/kernel-wasm/dist/index.js';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmPhase2Repository,
  CrmPhase4Repository,
  CrmRepository,
} from '../packages/db/dist/index.js';
import { SandboxMailTransport } from '../packages/mail/dist/index.js';
import { createCrmApp } from '../apps/api/dist/app.js';

const requireFromApi = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { getRequestListener } = requireFromApi('@hono/node-server');

const args = process.argv.slice(2);
const WASM_ONLY = args.includes('--wasm-only');

function parseArgValue(flag, fallback) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

const DEFAULT_RUNS = Math.max(5, Number(parseArgValue('--runs', '25')) || 25);
const SCALES = parseArgValue('--scales', '500,5000')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isInteger(n) && n > 0);
const CONCURRENCY = Math.max(2, Number(parseArgValue('--concurrency', '8')) || 8);

const ADMIN_URL = process.env.BENCH_ADMIN_URL;
const APP_URL = process.env.BENCH_APP_URL;
const APP_PW = process.env.BENCH_APP_PASSWORD;

if (!WASM_ONLY && (!ADMIN_URL || !APP_URL || !APP_PW)) {
  console.error(
    'Set BENCH_ADMIN_URL, BENCH_APP_URL, and BENCH_APP_PASSWORD to run the live Postgres benchmark, or pass --wasm-only.',
  );
  process.exit(1);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeDurations(samples, decimals = 2) {
  const sorted = [...samples].sort((a, b) => a - b);
  const total = sorted.reduce((acc, v) => acc + v, 0);
  const round = (v) => Number(v.toFixed(decimals));
  return {
    avgMs: round(total / sorted.length),
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    p99Ms: round(percentile(sorted, 99)),
    minMs: round(sorted[0]),
    maxMs: round(sorted[sorted.length - 1]),
    totalMs: Number(total.toFixed(1)),
  };
}

/**
 * Instruments a pg Pool to count:
 * - queryCount: total SQL statements submitted to pg
 * - client_query_batches: client-side JS microtask query submission batches
 *   (counts how many microtask ticks submit queries; NOT wire-level TCP RTT)
 * - poolCheckouts: pool.connect() checkouts
 */
function instrumentPool(pool) {
  let queryCount = 0;
  let clientQueryBatchCount = 0;
  let poolCheckouts = 0;
  const origPoolQuery = pool.query.bind(pool);
  pool.query = (...qArgs) => {
    queryCount += 1;
    clientQueryBatchCount += 1;
    return origPoolQuery(...qArgs);
  };
  const origConnect = pool.connect.bind(pool);
  pool.connect = async (...cArgs) => {
    poolCheckouts += 1;
    const client = await origConnect(...cArgs);
    if (!client.__benchInstrumented) {
      client.__benchInstrumented = true;
      let queuedInTick = 0;
      const origClientQuery = client.query.bind(client);
      client.query = (...qArgs) => {
        queryCount += 1;
        if (queuedInTick === 0) {
          clientQueryBatchCount += 1;
          queueMicrotask(() => {
            queuedInTick = 0;
          });
        }
        queuedInTick += 1;
        return origClientQuery(...qArgs);
      };
    }
    return client;
  };
  return {
    reset: () => {
      queryCount = 0;
      clientQueryBatchCount = 0;
      poolCheckouts = 0;
    },
    get: () => ({ queryCount, clientQueryBatchCount, poolCheckouts }),
  };
}

async function measure(label, counter, runs, fn) {
  let errors = 0;
  // Cold call (first uncached request, timed separately before warm steady state)
  const coldStart = performance.now();
  try {
    await fn();
  } catch (err) {
    errors += 1;
    throw new Error(`[${label}] cold run failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const coldMs = Number((performance.now() - coldStart).toFixed(2));

  counter.reset();
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    try {
      await fn();
    } catch (err) {
      errors += 1;
      throw new Error(`[${label}] run ${i + 1}/${runs} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    samples.push(performance.now() - t0);
  }
  const counts = counter.get();
  return {
    label,
    runs,
    errors,
    coldMs,
    ...summarizeDurations(samples, 2),
    client_query_batches: Number((counts.clientQueryBatchCount / runs).toFixed(1)),
    queriesPerOp: Number((counts.queryCount / runs).toFixed(1)),
    poolCheckoutsPerOp: Number((counts.poolCheckouts / runs).toFixed(1)),
  };
}

async function measureConcurrent(label, counter, waves, concurrency, fn) {
  // Warmup wave
  await Promise.all(Array.from({ length: concurrency }, () => fn()));
  counter.reset();
  const samples = [];
  let errors = 0;
  for (let w = 0; w < waves; w += 1) {
    const waveResults = await Promise.all(
      Array.from({ length: concurrency }, async () => {
        const t0 = performance.now();
        try {
          await fn();
        } catch (err) {
          errors += 1;
          throw err;
        }
        return performance.now() - t0;
      }),
    );
    samples.push(...waveResults);
  }
  const totalRequests = waves * concurrency;
  const counts = counter.get();
  return {
    label,
    concurrency,
    requests: totalRequests,
    errors,
    ...summarizeDurations(samples, 2),
    client_query_batches: Number((counts.clientQueryBatchCount / totalRequests).toFixed(1)),
    queriesPerOp: Number((counts.queryCount / totalRequests).toFixed(1)),
  };
}

async function runWasmMicroBench(iterations = 1000) {
  const kernel = await initKernel();
  const schema = {
    slug: 'wholesale_contract',
    kind: { custom: { object_id: '01944444-1111-7222-8333-444444444444' } },
    fields: [
      {
        slug: 'tier',
        field_type: 'select',
        storage: { indexed_custom: { field_id: '01944444-aaaa-7bbb-8ccc-111111111111' } },
      },
      {
        slug: 'annual_contract_value',
        field_type: 'money',
        storage: { indexed_custom: { field_id: '01944444-aaaa-7bbb-8ccc-222222222222' } },
      },
      {
        slug: 'is_active',
        field_type: 'boolean',
        storage: { indexed_custom: { field_id: '01944444-aaaa-7bbb-8ccc-333333333333' } },
      },
      { slug: 'region', field_type: 'text', storage: 'jsonb_custom' },
    ],
  };

  const queryReq = {
    schema,
    filter: {
      op: 'and',
      children: [
        { op: 'in', field: 'tier', values: ['enterprise', 'strategic'] },
        { op: 'gte', field: 'annual_contract_value', value: 150_000 },
        { op: 'eq', field: 'region', value: 'NA' },
      ],
    },
    sort: { field: 'annual_contract_value', dir: 'desc' },
    visibility: {
      actor_id: 'rep_01',
      role: 'rep',
      team_ids: ['01944444-dddd-7eee-8fff-111111111111'],
    },
    limit: 50,
  };

  const formulaExpr =
    'if(amount_cents >= 100000 && probability_bps >= 5000, round(amount_cents * probability_bps / 10000), 0)';
  const formulaCtx = { amount_cents: 4_800_000, probability_bps: 7500 };

  const dedupePair = {
    a_name: 'Acme Regional Partner 42',
    b_name: 'Acme Regional Partnr 42 LLC',
    a_domain: 'partner-42.example.com',
    b_domain: 'partner-42.example.com',
    a_email: 'buyer42@partner-42.example.com',
    b_email: 'buyer42+sales@partner-42.example.com',
  };

  const runLoop = (label, fn) => {
    for (let i = 0; i < 50; i += 1) fn(i);
    const samplesUs = [];
    let sink = 0;
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now();
      sink += fn(i);
      samplesUs.push((performance.now() - t0) * 1000);
    }
    if (sink <= 0) throw new Error(`WASM benchmark produced zero work for ${label}`);
    const sorted = [...samplesUs].sort((a, b) => a - b);
    const totalUs = sorted.reduce((acc, v) => acc + v, 0);
    const round = (v) => Number(v.toFixed(2));
    return {
      label,
      iterations,
      errors: 0,
      avgUs: round(totalUs / sorted.length),
      p50Us: round(percentile(sorted, 50)),
      p95Us: round(percentile(sorted, 95)),
      p99Us: round(percentile(sorted, 99)),
      minUs: round(sorted[0]),
      maxUs: round(sorted[sorted.length - 1]),
      opsPerSec: Math.round((iterations / totalUs) * 1_000_000),
    };
  };

  return [
    runLoop('compileViewQuery (compound Filter AST + RBAC -> SQL)', () => {
      const compiled = kernel.compileViewQuery(queryReq);
      if (!compiled.sql.includes('$1') || compiled.params.length < 4) {
        throw new Error('Unexpected compiled SQL output');
      }
      return compiled.sql.length;
    }),
    runLoop('evalFormula (weighted ARR conditional expression)', () => {
      const val = kernel.evalFormula(formulaExpr, formulaCtx);
      if (val !== 3_600_000) throw new Error(`Unexpected formula output: ${String(val)}`);
      return Number(val);
    }),
    runLoop('scoreDedupe (fuzzy name + domain + email match)', () => {
      const out = kernel.scoreDedupe(dedupePair);
      if (out.score_bps < 9000) throw new Error(`Unexpected dedupe score: ${String(out.score_bps)}`);
      return out.score_bps;
    }),
  ];
}

async function seedScaleWorkspace({ repo, phase2, phase4, pack, orgId, companyCount }) {
  const ctx = {
    orgId,
    actorId: 'alice',
    actorKind: 'person',
    sourceKind: 'api',
    role: 'admin',
  };

  await repo.applyConfigPack(ctx, pack, { dryRun: false });
  await phase4.updateOrgQuotas(ctx, { max_records: Math.max(100_000, companyCount * 10), api_rpm_limit: 50_000 });

  const peopleCount = Math.max(200, Math.round(companyCount * 0.4));
  const dealCount = Math.max(60, Math.round(companyCount * 0.12));
  const customCount = 205;

  const companyIds = [];
  const CHUNK = 500;
  for (let offset = 0; offset < companyCount; offset += CHUNK) {
    const size = Math.min(CHUNK, companyCount - offset);
    const batch = Array.from({ length: size }, (_, j) => {
      const i = offset + j;
      return {
        name: `Acme Regional Partner ${i}`,
        domain_norm: `partner-${i}.example.com`,
        industry: i % 2 === 0 ? 'B2B SaaS' : 'Data Infrastructure',
        arr_cents: i % 3 === 0 ? (10 + (i % 90)) * 1_000_000 : null,
        lifecycle_stage: i % 3 === 0 ? 'customer' : 'prospect',
        owner_id: i % 2 === 0 ? 'alice' : 'marcus',
      };
    });
    const out = await repo.batchUpsert(ctx, 'company', 'domain_norm', batch);
    for (const r of out.results) companyIds.push(r.id);
  }

  const personIds = [];
  for (let offset = 0; offset < peopleCount; offset += CHUNK) {
    const size = Math.min(CHUNK, peopleCount - offset);
    const batch = Array.from({ length: size }, (_, j) => {
      const i = offset + j;
      return {
        first_name: `Buyer${i}`,
        last_name: 'Smith',
        primary_email_norm: `buyer${i}@partner-${i % companyCount}.example.com`,
        title: 'VP of Operations',
        company_id: companyIds[i % companyCount],
        relationship_score: 50 + (i % 45),
      };
    });
    const out = await repo.batchUpsert(ctx, 'person', 'primary_email_norm', batch);
    for (const r of out.results) personIds.push(r.id);
  }

  // Batch-insert deals cleanly via executeIncumbentMigration or chunked createRecord
  const stageSlugs = ['qualification', 'discovery', 'proposal', 'negotiation'];
  const stageNames = ['Qualification', 'Discovery', 'Proposal', 'Negotiation'];
  const dealCsvLines = ['Record ID,Deal Name,Deal Stage,Amount,Currency,Close Date,Company Domain,Contact Email'];
  for (let i = 0; i < dealCount; i += 1) {
    const st = stageNames[i % stageNames.length];
    const companyIdx = i % companyCount;
    const personIdx = i % peopleCount;
    dealCsvLines.push(
      `bench_d_${i},Enterprise Rollout #${i},${st},${(25 + (i % 100)) * 1000},USD,2027-06-30,partner-${companyIdx}.example.com,buyer${personIdx}@partner-${personIdx % companyCount}.example.com`,
    );
  }
  await phase4.executeIncumbentMigration(ctx, {
    source: 'hubspot',
    defaultPipelineSlug: 'sales',
    dealsCsv: dealCsvLines.join('\n'),
  });

  const dealsAfter = await repo.queryRecords(ctx, 'deal', { limit: 1 });
  const sampleDealId = String(dealsAfter.rows[0].id);
  const sampleCompanyId = String(companyIds[0]);

  await repo.createLink(ctx, {
    relation_slug: 'deal_buying_committee',
    source_object_slug: 'deal',
    source_record_id: sampleDealId,
    target_object_slug: 'person',
    target_record_id: personIds[0],
    role: 'champion',
  });
  await repo.createQuote(ctx, sampleDealId, {
    title: 'Bench Quote v1',
    currency: 'USD',
    recipient_email: 'buyer0@partner-0.example.com',
    line_items: [{ name: 'Annual License', quantity: 10, unit_price_cents: 250_000 }],
  });

  for (let i = 0; i < 15; i += 1) {
    await repo.createTask(ctx, {
      object_slug: 'deal',
      record_id: sampleDealId,
      title: `Follow up #${i}`,
      priority: i % 3 === 0 ? 'high' : 'normal',
    });
    await repo.createActivity(ctx, {
      object_slug: 'company',
      record_id: sampleCompanyId,
      kind: 'call',
      summary: `Check-in call #${i}`,
    });
  }

  // Seed 205 custom workspace_deployment records with intentional ties and NULLs
  const seatBuckets = [0, 15.5, 25, 50, 100, 250];
  const tierBuckets = ['starter', 'growth', 'enterprise'];
  const deployments = Array.from({ length: customCount }, (_, i) => ({
    deployment_code: `DEP-${String(i + 1).padStart(4, '0')}`,
    display_name: i % 15 === 0 ? `Shared Tier ${i % 3}` : `Deployment ${i + 1}`,
    seat_capacity: i < 150 ? seatBuckets[i % seatBuckets.length] : null,
    environment_tier: i < 175 ? tierBuckets[i % tierBuckets.length] : null,
    active: i % 2 === 0,
  }));
  const depOut = await repo.batchUpsert(ctx, 'workspace_deployment', 'deployment_code', deployments);
  if (depOut.results.length !== customCount) {
    throw new Error(`Expected ${customCount} workspace deployments seeded, got ${depOut.results.length}`);
  }

  const mailbox = await phase2.createMailbox(ctx, {
    provider: 'gmail',
    email_address: `alice-${companyCount}@archway.test`,
    connect_binding_ref: `connect:google-workspace/rep-alice-${companyCount}`,
    privacy_tier: 'metadata_only',
    daily_send_cap: 200,
  });

  return {
    ctx,
    sampleCompanyId,
    sampleDealId,
    mailboxId: String(mailbox.id),
    dataset: {
      companies: companyCount,
      people: peopleCount,
      deals: dealCount,
      customSubscriptions: customCount,
      tasks: 15,
      activities: 15,
      quotes: 1,
      stageSlugsCount: stageSlugs.length,
    },
  };
}

async function main() {
  const loadAvgBefore = os.loadavg().map((v) => Number(v.toFixed(2)));
  const cpuInfo = os.cpus();
  const environment = {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuCount: cpuInfo.length,
    cpuModel: cpuInfo[0]?.model ?? 'unknown',
    totalMemGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    loadAvgBefore,
  };

  const wasmMicroBench = await runWasmMicroBench(1000);
  if (WASM_ONLY) {
    console.log(JSON.stringify({ ok: true, mode: 'wasm-only', environment, wasmMicroBench }, null, 2));
    return;
  }

  const parsedAppUrl = new URL(APP_URL);
  const appRole = process.env.BENCH_APP_ROLE || parsedAppUrl.username || 'crm_app';

  const adminPool = createCrmPool(ADMIN_URL);
  await applyCrmMigrations(adminPool, { appRole, appPassword: APP_PW });
  const pgInfoRes = await adminPool.query(`
    SELECT
      current_setting('server_version') AS server_version,
      (SELECT COUNT(*)::int FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND c.relname LIKE 'crm_%' AND c.relname <> 'crm_schema_migrations'
         AND c.relrowsecurity = true AND c.relforcerowsecurity = true) AS rls_tables
  `);
  await adminPool.end();

  const pool = createCrmPool(APP_URL, { max: 20 });
  const roleInfo = await assertNonPrivilegedRuntimeRole(pool);

  // Measure baseline SELECT 1 RTT on the exact Postgres connection before instrumenting pool
  await pool.query('SELECT 1');
  const pingSamples = [];
  for (let i = 0; i < 25; i += 1) {
    const t0 = performance.now();
    await pool.query('SELECT 1');
    pingSamples.push(performance.now() - t0);
  }
  const dbPing = summarizeDurations(pingSamples, 2);

  const counter = instrumentPool(pool);
  const repo = new CrmRepository(pool);
  const phase2 = new CrmPhase2Repository(pool, repo);
  const phase4 = new CrmPhase4Repository(pool, repo);

  const defaultOrgId = `org_bench_${Date.now().toString(36)}`;
  const { app } = createCrmApp({
    repo,
    mail: new SandboxMailTransport(),
    mailFrom: 'quotes@bench.local',
    replyToDomain: 'inbound.bench.local',
    replySigningSecret: 'bench_reply_secret_32bytes_123456',
    portalSigningSecret: 'bench_portal_secret_32bytes_123456',
    auth: { standaloneToken: 'bench_token', defaultOrgId },
  });

  // Real loopback HTTP TCP server (no in-process app.request() bypass)
  const server = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind benchmark HTTP port');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const packPath = fileURLToPath(new URL('../packs/b2b-core.crm.json', import.meta.url));
  const pack = JSON.parse(readFileSync(packPath, 'utf8'));

  const scaleReports = [];
  let batchResults = [];

  try {
    for (const companyCount of SCALES) {
      const orgId = `org_bench_${companyCount}_${Date.now().toString(36)}`;
      const seeded = await seedScaleWorkspace({ repo, phase2, phase4, pack, orgId, companyCount });

      const headers = {
        authorization: 'Bearer bench_token',
        'x-archway-org-id': orgId,
        'x-archway-actor-id': 'alice',
        'x-archway-role': 'admin',
        'content-type': 'application/json',
      };

      const httpResults = [];

      httpResults.push(
        await measure('GET /v1/today', counter, DEFAULT_RUNS, async () => {
          const r = await fetch(`${baseUrl}/v1/today`, { headers });
          if (r.status !== 200) throw new Error(`/v1/today -> ${r.status}`);
          const body = await r.json();
          if (!body.ok || !body.summary) throw new Error('/v1/today missing summary');
        }),
      );

      httpResults.push(
        await measure('GET /v1/pipelines/board', counter, DEFAULT_RUNS, async () => {
          const r = await fetch(`${baseUrl}/v1/pipelines/board`, { headers });
          if (r.status !== 200) throw new Error(`/v1/pipelines/board -> ${r.status}`);
          const body = await r.json();
          if (!body.ok || !Array.isArray(body.columns) || body.columns.length === 0) {
            throw new Error('/v1/pipelines/board empty');
          }
        }),
      );

      httpResults.push(
        await measure('POST /v1/objects/company/query', counter, DEFAULT_RUNS, async () => {
          const r = await fetch(`${baseUrl}/v1/objects/company/query`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ filter: { op: 'eq', field: 'lifecycle_stage', value: 'customer' }, limit: 50 }),
          });
          if (r.status !== 200) throw new Error(`company query -> ${r.status}`);
          const body = await r.json();
          if (!body.ok || !Array.isArray(body.rows) || body.rows.length !== 50) {
            throw new Error(`company query expected 50 rows, got ${body.rows?.length}`);
          }
        }),
      );

      httpResults.push(
        await measure('POST /v1/objects/workspace_deployment/query', counter, DEFAULT_RUNS, async () => {
          const r = await fetch(`${baseUrl}/v1/objects/workspace_deployment/query`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ sort: { field: 'seat_capacity', dir: 'desc' }, limit: 50 }),
          });
          if (r.status !== 200) throw new Error(`workspace_deployment query -> ${r.status}`);
          const body = await r.json();
          if (!body.ok || !Array.isArray(body.rows) || body.rows.length !== 50 || !body.nextCursor) {
            throw new Error(`workspace_deployment query expected 50 rows + nextCursor, got ${body.rows?.length}`);
          }
        }),
      );

      httpResults.push(
        await measure('GET /v1/objects/company/records/:id/context', counter, DEFAULT_RUNS, async () => {
          const r = await fetch(`${baseUrl}/v1/objects/company/records/${seeded.sampleCompanyId}/context`, { headers });
          if (r.status !== 200) throw new Error(`company context -> ${r.status}`);
          const body = await r.json();
          if (!body.ok || body.record?.id !== seeded.sampleCompanyId) throw new Error('company context mismatch');
        }),
      );

      httpResults.push(
        await measure('GET /v1/objects/deal/records/:id/context', counter, DEFAULT_RUNS, async () => {
          const r = await fetch(`${baseUrl}/v1/objects/deal/records/${seeded.sampleDealId}/context`, { headers });
          if (r.status !== 200) throw new Error(`deal context -> ${r.status}`);
          const body = await r.json();
          if (!body.ok || body.record?.id !== seeded.sampleDealId) throw new Error('deal context mismatch');
        }),
      );

      httpResults.push(
        await measure('GET /v1/shell (5s TTL cache)', counter, DEFAULT_RUNS, async () => {
          const r = await fetch(`${baseUrl}/v1/shell`, { headers });
          if (r.status !== 200) throw new Error(`/v1/shell -> ${r.status}`);
          const body = await r.json();
          if (!body.ok || typeof body.pendingDecisionsCount !== 'number') throw new Error('/v1/shell invalid');
        }),
      );

      httpResults.push(
        await measure('GET /v1/metadata (15s TTL cache)', counter, DEFAULT_RUNS, async () => {
          const r = await fetch(`${baseUrl}/v1/metadata`, { headers });
          if (r.status !== 200) throw new Error(`/v1/metadata -> ${r.status}`);
          const body = await r.json();
          if (!body.ok || !Array.isArray(body.objects) || body.objects.length === 0) {
            throw new Error('/v1/metadata empty');
          }
        }),
      );

      httpResults.push(
        await measure('repo.getMetadata (uncached PG18)', counter, DEFAULT_RUNS, async () => {
          const meta = await repo.getMetadata(orgId, { bypassCache: true });
          if (!Array.isArray(meta.objects) || meta.objects.length === 0) throw new Error('getMetadata empty');
        }),
      );

      let createSeq = 0;
      httpResults.push(
        await measure('POST /v1/objects/company/records', counter, Math.min(15, DEFAULT_RUNS), async () => {
          createSeq += 1;
          const r = await fetch(`${baseUrl}/v1/objects/company/records`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              name: `Bench Created Co ${companyCount}-${createSeq}`,
              domain_norm: `bench-create-${companyCount}-${createSeq}.example.com`,
              industry: 'B2B SaaS',
              arr_cents: 12_000_000,
            }),
          });
          if (r.status !== 201) throw new Error(`company create -> ${r.status}`);
          const body = await r.json();
          if (!body.ok || !body.record?.id) throw new Error('company create missing id');
        }),
      );

      // Concurrent HTTP reads over real loopback TCP
      const concurrentResults = [
        await measureConcurrent(
          `POST /v1/objects/company/query (${CONCURRENCY} concurrent)`,
          counter,
          5,
          CONCURRENCY,
          async () => {
            const r = await fetch(`${baseUrl}/v1/objects/company/query`, {
              method: 'POST',
              headers,
              body: JSON.stringify({ filter: { op: 'eq', field: 'lifecycle_stage', value: 'customer' }, limit: 50 }),
            });
            if (r.status !== 200) throw new Error(`concurrent company query -> ${r.status}`);
            const body = await r.json();
            if (!body.ok || body.rows?.length !== 50) throw new Error('concurrent company query row count mismatch');
          },
        ),
        await measureConcurrent(
          `GET /v1/pipelines/board (${CONCURRENCY} concurrent)`,
          counter,
          5,
          CONCURRENCY,
          async () => {
            const r = await fetch(`${baseUrl}/v1/pipelines/board`, { headers });
            if (r.status !== 200) throw new Error(`concurrent board -> ${r.status}`);
            const body = await r.json();
            if (!body.ok || !Array.isArray(body.columns) || body.columns.length === 0) {
              throw new Error('concurrent board invalid');
            }
          },
        ),
      ];

      // Run bulk repository benchmarks once on the first scale (500 companies)
      if (companyCount === SCALES[0]) {
        let batchSeq = 0;
        batchResults.push(
          await measure('batchUpsert (250 companies)', counter, 5, async () => {
            batchSeq += 1;
            const rows = Array.from({ length: 250 }, (_, i) => ({
              name: `Batch Co ${batchSeq}-${i}`,
              domain_norm: i < 125 ? `partner-${i}.example.com` : `newco-${batchSeq}-${i}.example.com`,
              industry: 'B2B SaaS',
              arr_cents: 50_000_000,
            }));
            const out = await repo.batchUpsert(seeded.ctx, 'company', 'domain_norm', rows);
            if (!out.results || out.results.length !== 250) throw new Error('batchUpsert count mismatch');
          }),
        );

        const dedupeRows = Array.from({ length: 250 }, (_, i) => ({
          name: i < 100 ? `Acme Regional Partner ${i}` : i < 175 ? `Acme Regional Partnr ${i}` : `Fresh Brand Co ${i}`,
          domain_norm: i < 100 ? `partner-${i}.example.com` : `fresh-${i}.example.com`,
        }));
        batchResults.push(
          await measure(`previewCsvDedupe (250 rows vs ${companyCount} existing)`, counter, 5, async () => {
            const out = await repo.previewCsvDedupe(seeded.ctx, 'company', 'domain_norm', dedupeRows);
            if (!out || out.totalRows !== 250) throw new Error('previewCsvDedupe count mismatch');
          }),
        );

        let migSeq = 0;
        batchResults.push(
          await measure('executeIncumbentMigration (100c+100p+50d)', counter, 3, async () => {
            migSeq += 1;
            const companiesCsv = [
              'Account Name,Website,Industry,Annual Revenue',
              ...Array.from(
                { length: 100 },
                (_, i) => `SF Acct ${migSeq}-${i},sf-${migSeq}-${i}.example.com,SaaS,120000`,
              ),
            ].join('\n');
            const peopleCsv = [
              'First Name,Last Name,Email,Title,Account Name',
              ...Array.from(
                { length: 100 },
                (_, i) => `Pat${i},Lee,pat${migSeq}-${i}@sf-${migSeq}-${i}.example.com,VP,SF Acct ${migSeq}-${i}`,
              ),
            ].join('\n');
            const dealsCsv = [
              'Opportunity Name,Stage,Amount,Close Date,Account Name',
              ...Array.from(
                { length: 50 },
                (_, i) => `SF Opp ${migSeq}-${i},Proposal/Price Quote,45000,2027-06-30,SF Acct ${migSeq}-${i}`,
              ),
            ].join('\n');
            const out = await phase4.executeIncumbentMigration(seeded.ctx, {
              source: 'salesforce',
              defaultPipelineSlug: 'sales',
              companiesCsv,
              peopleCsv,
              dealsCsv,
            });
            if (
              !out ||
              (out.imported?.companies ?? 0) < 100 ||
              (out.imported?.people ?? 0) < 100 ||
              (out.imported?.deals ?? 0) < 50
            ) {
              throw new Error(`executeIncumbentMigration count mismatch: ${JSON.stringify(out?.imported)}`);
            }
          }),
        );

        let mailSeq = 0;
        batchResults.push(
          await measure('ingestMailboxMessages (100 emails)', counter, 3, async () => {
            mailSeq += 1;
            const msgs = Array.from({ length: 100 }, (_, i) => ({
              externalMessageId: `msg_${mailSeq}_${i}`,
              direction: i % 2 === 0 ? 'inbound' : 'outbound',
              fromEmail: i % 2 === 0 ? `buyer${i}@partner-${i}.example.com` : 'alice@archway.test',
              toEmails: i % 2 === 0 ? ['alice@archway.test'] : [`buyer${i}@partner-${i}.example.com`],
              summary: `Follow-up #${i}`,
              bodyText: null,
              visibilityLevel: 'metadata_only',
              occurredAt: new Date(Date.now() - i * 3_600_000).toISOString(),
            }));
            const out = await phase2.ingestMailboxMessages(seeded.ctx, seeded.mailboxId, msgs);
            if (!out || (out.syncedCount ?? 0) < 100) {
              throw new Error(`ingestMailboxMessages count mismatch: ${JSON.stringify(out)}`);
            }
          }),
        );
      }

      scaleReports.push({
        scale: companyCount,
        orgId,
        dataset: seeded.dataset,
        httpResults,
        concurrentResults,
      });
    }
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
    await pool.end();
  }

  const loadAvgAfter = os.loadavg().map((v) => Number(v.toFixed(2)));
  console.log(
    JSON.stringify(
      {
        ok: true,
        topology: {
          httpTransport: 'loopback-tcp-fetch (@hono/node-server + node fetch)',
          httpBind: baseUrl,
          dbHost: parsedAppUrl.hostname,
          dbPort: Number(parsedAppUrl.port || 5432),
          dbRole: roleInfo.role,
          batchCounterNote:
            'client_query_batches counts client-side JS microtask query submission batches on pg, NOT wire-level TCP round-trips.',
        },
        environment: {
          ...environment,
          loadAvgAfter,
          postgresVersion: pgInfoRes.rows[0]?.server_version ?? 'unknown',
          rlsTables: Number(pgInfoRes.rows[0]?.rls_tables ?? 0),
        },
        dbPing,
        wasmMicroBench,
        scaleReports,
        batchResults,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
