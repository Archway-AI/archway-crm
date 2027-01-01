#!/usr/bin/env node
/**
 * Repeatable runtime benchmark for Archway CRM on live Postgres 18 (FORCE RLS, crm_app)
 * plus a 1,000-iteration Rust/WASM crm-kernel micro-benchmark.
 * Measures wall-clock latency (avg, p50, p95, min, max), pipelined Postgres RTTs,
 * and raw pg protocol queries per operation.
 *
 * Pass --wasm-only to run only the Rust/WASM crm-kernel micro-benchmark without Postgres.
 */
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { initKernel } from '../packages/kernel-wasm/dist/index.js';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmPhase2Repository,
  CrmPhase4Repository,
  CrmRepository,
} from '../packages/db/dist/index.js';
import { SandboxMailTransport } from '../packages/mail/dist/index.js';
import { createCrmApp } from '../apps/api/dist/app.js';

const WASM_ONLY = process.argv.includes('--wasm-only');
const ADMIN_URL = process.env.BENCH_ADMIN_URL;
const APP_URL = process.env.BENCH_APP_URL;
const APP_PW = process.env.BENCH_APP_PASSWORD;

if (!WASM_ONLY && (!ADMIN_URL || !APP_URL || !APP_PW)) {
  console.error(
    'Set BENCH_ADMIN_URL, BENCH_APP_URL, and BENCH_APP_PASSWORD to run the live Postgres benchmark, or pass --wasm-only.',
  );
  process.exit(1);
}

const ORG = `org_bench_${Date.now().toString(36)}`;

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
    minMs: round(sorted[0]),
    maxMs: round(sorted[sorted.length - 1]),
    totalMs: Number(total.toFixed(1)),
  };
}

function instrumentPool(pool) {
  let queryCount = 0;
  let rttCount = 0;
  let poolCheckouts = 0;
  const origPoolQuery = pool.query.bind(pool);
  pool.query = (...args) => {
    queryCount += 1;
    rttCount += 1;
    return origPoolQuery(...args);
  };
  const origConnect = pool.connect.bind(pool);
  pool.connect = async (...args) => {
    poolCheckouts += 1;
    const client = await origConnect(...args);
    if (!client.__benchInstrumented) {
      client.__benchInstrumented = true;
      let queuedInTick = 0;
      const origClientQuery = client.query.bind(client);
      client.query = (...qArgs) => {
        queryCount += 1;
        if (queuedInTick === 0) {
          rttCount += 1;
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
      rttCount = 0;
      poolCheckouts = 0;
    },
    get: () => ({ queryCount, rttCount, poolCheckouts }),
  };
}

async function measure(label, counter, runs, fn) {
  // Warmup once
  await fn();
  counter.reset();
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    await fn();
    samples.push(performance.now() - t0);
  }
  const counts = counter.get();
  return {
    label,
    runs,
    errors: 0,
    ...summarizeDurations(samples, 2),
    rttsPerOp: Number((counts.rttCount / runs).toFixed(1)),
    queriesPerOp: Number((counts.queryCount / runs).toFixed(1)),
    poolCheckoutsPerOp: Number((counts.poolCheckouts / runs).toFixed(1)),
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

  const formulaExpr = 'if(amount_cents >= 100000 && probability_bps >= 5000, round(amount_cents * probability_bps / 10000), 0)';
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

async function main() {
  const cpuInfo = os.cpus();
  const environment = {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuCount: cpuInfo.length,
    cpuModel: cpuInfo[0]?.model ?? 'unknown',
    totalMemGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
  };

  const wasmMicroBench = await runWasmMicroBench(1000);
  if (WASM_ONLY) {
    console.log(JSON.stringify({ ok: true, mode: 'wasm-only', environment, wasmMicroBench }, null, 2));
    return;
  }

  const adminPool = createCrmPool(ADMIN_URL);
  await applyCrmMigrations(adminPool, { appRole: 'crm_app', appPassword: APP_PW });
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
  const counter = instrumentPool(pool);
  const repo = new CrmRepository(pool);
  const phase2 = new CrmPhase2Repository(pool, repo);
  const phase4 = new CrmPhase4Repository(pool, repo);

  const { app } = createCrmApp({
    repo,
    mail: new SandboxMailTransport(),
    mailFrom: 'quotes@bench.local',
    replyToDomain: 'inbound.bench.local',
    replySigningSecret: 'bench_reply_secret_32bytes_123456',
    auth: { standaloneToken: 'bench_token', defaultOrgId: ORG },
  });

  const ctx = {
    orgId: ORG,
    actorId: 'alice',
    actorKind: 'person',
    sourceKind: 'api',
    role: 'admin',
  };

  const packPath = fileURLToPath(new URL('../packs/b2b-wholesale-commerce.crm.json', import.meta.url));
  const pack = JSON.parse(readFileSync(packPath, 'utf8'));
  await repo.applyConfigPack(ctx, pack, { dryRun: false });
  await phase4.updateOrgQuotas(ctx, { max_records: 100_000, api_rpm_limit: 50_000 });

  // Seed realistic scale dataset: 500 companies, 200 people, 60 deals, 15 tasks, 15 activities, 1 quote
  const seedCompanies = Array.from({ length: 500 }, (_, i) => ({
    name: `Acme Regional Partner ${i}`,
    domain_norm: `partner-${i}.example.com`,
    industry: i % 2 === 0 ? 'Specialty Beverage' : 'Regional Retail',
    arr_cents: (10 + (i % 90)) * 1_000_000,
    lifecycle_stage: i % 3 === 0 ? 'customer' : 'prospect',
    owner_id: i % 2 === 0 ? 'alice' : 'marcus',
  }));
  const compBatch = await repo.batchUpsert(ctx, 'company', 'domain_norm', seedCompanies);
  const sampleCompanyId = compBatch.results[0].id;

  const seedPeople = Array.from({ length: 200 }, (_, i) => ({
    first_name: `Buyer${i}`,
    last_name: `Smith`,
    primary_email_norm: `buyer${i}@partner-${i}.example.com`,
    title: 'VP of Wholesale',
    company_id: compBatch.results[i].id,
    relationship_score: 50 + (i % 45),
  }));
  const peopleBatch = await repo.batchUpsert(ctx, 'person', 'primary_email_norm', seedPeople);

  let sampleDealId = '';
  for (let i = 0; i < 60; i += 1) {
    const d = await repo.createRecord(ctx, 'deal', {
      title: `Wholesale Rollout #${i}`,
      pipeline_slug: 'wholesale',
      stage_slug: i % 3 === 0 ? 'proposal' : i % 3 === 1 ? 'sample_review' : 'application',
      amount_cents: (25 + i) * 100_000,
      probability_bps: 6000,
      close_date: '2027-02-15',
      company_id: compBatch.results[i].id,
      primary_person_id: peopleBatch.results[i].id,
    });
    if (i === 0) {
      sampleDealId = String(d.id);
      await repo.createLink(ctx, {
        relation_slug: 'deal_buying_committee',
        source_object_slug: 'deal',
        source_record_id: sampleDealId,
        target_object_slug: 'person',
        target_record_id: peopleBatch.results[0].id,
        role: 'champion',
      });
      await repo.createQuote(ctx, sampleDealId, {
        title: 'Bench Quote v1',
        currency: 'USD',
        recipient_email: 'buyer0@partner-0.example.com',
        line_items: [{ name: 'Wholesale Pallet', quantity: 10, unit_price_cents: 250_000 }],
      });
    }
  }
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

  const mailbox = await phase2.createMailbox(ctx, {
    provider: 'gmail',
    email_address: 'alice@archway.test',
    connect_binding_ref: 'connect:google-workspace/rep-alice',
    privacy_tier: 'metadata_only',
    daily_send_cap: 200,
  });

  const headers = {
    authorization: 'Bearer bench_token',
    'x-archway-org-id': ORG,
    'content-type': 'application/json',
  };

  const results = [];

  results.push(await measure('GET /v1/today', counter, 25, async () => {
    const r = await app.request('/v1/today', { headers });
    if (r.status !== 200) throw new Error(`/v1/today -> ${r.status}`);
    const body = await r.json();
    if (!body.ok || !body.summary) throw new Error('/v1/today missing summary');
  }));

  results.push(await measure('GET /v1/shell (5s TTL cache)', counter, 25, async () => {
    const r = await app.request('/v1/shell', { headers });
    if (r.status !== 200) throw new Error(`/v1/shell -> ${r.status}`);
    const body = await r.json();
    if (!body.ok || typeof body.pendingDecisionsCount !== 'number') throw new Error('/v1/shell invalid payload');
  }));

  results.push(await measure('repo.getMetadata (uncached PG18)', counter, 25, async () => {
    const meta = await repo.getMetadata(ORG, { bypassCache: true });
    if (!Array.isArray(meta.objects) || meta.objects.length === 0) throw new Error('getMetadata empty');
  }));

  results.push(await measure('GET /v1/metadata (15s TTL cache)', counter, 25, async () => {
    const r = await app.request('/v1/metadata', { headers });
    if (r.status !== 200) throw new Error(`/v1/metadata -> ${r.status}`);
    const body = await r.json();
    if (!body.ok || !Array.isArray(body.objects) || body.objects.length === 0) throw new Error('/v1/metadata empty');
  }));

  results.push(await measure('GET /v1/pipelines/board', counter, 25, async () => {
    const r = await app.request('/v1/pipelines/board', { headers });
    if (r.status !== 200) throw new Error(`/v1/pipelines/board -> ${r.status}`);
    const body = await r.json();
    if (!body.ok || !Array.isArray(body.columns) || body.columns.length === 0) throw new Error('/v1/pipelines/board empty');
  }));

  results.push(await measure('GET /v1/objects/company/records/:id/context', counter, 25, async () => {
    const r = await app.request(`/v1/objects/company/records/${sampleCompanyId}/context`, { headers });
    if (r.status !== 200) throw new Error(`company context -> ${r.status}`);
    const body = await r.json();
    if (!body.ok || body.record?.id !== sampleCompanyId) throw new Error('company context mismatch');
  }));

  results.push(await measure('GET /v1/objects/deal/records/:id/context', counter, 25, async () => {
    const r = await app.request(`/v1/objects/deal/records/${sampleDealId}/context`, { headers });
    if (r.status !== 200) throw new Error(`deal context -> ${r.status}`);
    const body = await r.json();
    if (!body.ok || body.record?.id !== sampleDealId) throw new Error('deal context mismatch');
  }));

  results.push(await measure('POST /v1/objects/company/query', counter, 25, async () => {
    const r = await app.request('/v1/objects/company/query', {
      method: 'POST',
      headers,
      body: JSON.stringify({ filter: { op: 'eq', field: 'lifecycle_stage', value: 'customer' }, limit: 50 }),
    });
    if (r.status !== 200) throw new Error(`company query -> ${r.status}`);
    const body = await r.json();
    if (!body.ok || !Array.isArray(body.rows) || body.rows.length !== 50) {
      throw new Error(`company query expected 50 rows, got ${body.rows?.length}`);
    }
  }));

  let repoCreateSeq = 0;
  results.push(await measure('repo.createRecord (company, 1-RTT write)', counter, 15, async () => {
    repoCreateSeq += 1;
    const rec = await repo.createRecord(ctx, 'company', {
      name: `Bench Direct Co ${repoCreateSeq}`,
      domain_norm: `bench-direct-${repoCreateSeq}.example.com`,
      industry: 'B2B SaaS',
      arr_cents: 12_000_000,
    });
    if (!rec?.id) throw new Error('repo.createRecord missing id');
  }));

  let createSeq = 0;
  results.push(await measure('POST /v1/objects/company/records', counter, 15, async () => {
    createSeq += 1;
    const r = await app.request('/v1/objects/company/records', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: `Bench Created Co ${createSeq}`,
        domain_norm: `bench-create-${createSeq}.example.com`,
        industry: 'B2B SaaS',
        arr_cents: 12_000_000,
      }),
    });
    if (r.status !== 201) throw new Error(`company create -> ${r.status}`);
    const body = await r.json();
    if (!body.ok || !body.record?.id) throw new Error('company create missing id');
  }));

  // Batch upsert 250 companies (125 updates + 125 creates)
  let batchSeq = 0;
  results.push(await measure('batchUpsert (250 companies)', counter, 5, async () => {
    batchSeq += 1;
    const rows = Array.from({ length: 250 }, (_, i) => ({
      name: `Batch Co ${batchSeq}-${i}`,
      domain_norm: i < 125 ? `partner-${i}.example.com` : `newco-${batchSeq}-${i}.example.com`,
      industry: 'Wholesale',
      arr_cents: 50_000_000,
    }));
    const out = await repo.batchUpsert(ctx, 'company', 'domain_norm', rows);
    if (!out.results || out.results.length !== 250) throw new Error('batchUpsert count mismatch');
  }));

  // CSV dry-run dedupe preview (250 rows vs 500 existing companies)
  const dedupeRows = Array.from({ length: 250 }, (_, i) => ({
    name: i < 100 ? `Acme Regional Partner ${i}` : i < 175 ? `Acme Regional Partnr ${i}` : `Fresh Brand Co ${i}`,
    domain_norm: i < 100 ? `partner-${i}.example.com` : `fresh-${i}.example.com`,
  }));
  results.push(await measure('previewCsvDedupe (250 rows x 500 existing)', counter, 5, async () => {
    const out = await repo.previewCsvDedupe(ctx, 'company', 'domain_norm', dedupeRows);
    if (!out || out.totalRows !== 250) throw new Error('previewCsvDedupe count mismatch');
  }));

  // Incumbent migration (Salesforce: 100 companies + 100 people + 50 deals)
  let migSeq = 0;
  results.push(await measure('executeIncumbentMigration (100c+100p+50d)', counter, 3, async () => {
    migSeq += 1;
    const companiesCsv = ['Account Name,Website,Industry,Annual Revenue',
      ...Array.from({ length: 100 }, (_, i) => `SF Acct ${migSeq}-${i},sf-${migSeq}-${i}.example.com,Retail,120000`)].join('\n');
    const peopleCsv = ['First Name,Last Name,Email,Title,Account Name',
      ...Array.from({ length: 100 }, (_, i) => `Pat${i},Lee,pat${migSeq}-${i}@sf-${migSeq}-${i}.example.com,VP,SF Acct ${migSeq}-${i}`)].join('\n');
    const dealsCsv = ['Opportunity Name,Stage,Amount,Close Date,Account Name',
      ...Array.from({ length: 50 }, (_, i) => `SF Opp ${migSeq}-${i},Proposal/Price Quote,45000,2027-03-01,SF Acct ${migSeq}-${i}`)].join('\n');
    const out = await phase4.executeIncumbentMigration(ctx, {
      source: 'salesforce',
      defaultPipelineSlug: 'wholesale',
      companiesCsv,
      peopleCsv,
      dealsCsv,
    });
    if (!out || (out.imported?.companies ?? 0) < 100 || (out.imported?.people ?? 0) < 100 || (out.imported?.deals ?? 0) < 50) {
      throw new Error(`executeIncumbentMigration count mismatch: ${JSON.stringify(out?.imported)}`);
    }
  }));

  // Mailbox sync (100 messages)
  let mailSeq = 0;
  results.push(await measure('ingestMailboxMessages (100 emails)', counter, 3, async () => {
    mailSeq += 1;
    const msgs = Array.from({ length: 100 }, (_, i) => ({
      externalMessageId: `msg_${mailSeq}_${i}`,
      direction: i % 2 === 0 ? 'inbound' : 'outbound',
      fromEmail: i % 2 === 0 ? `buyer${i}@partner-${i}.example.com` : 'alice@archway.test',
      toEmails: i % 2 === 0 ? ['alice@archway.test'] : [`buyer${i}@partner-${i}.example.com`],
      summary: `Wholesale follow-up #${i}`,
      bodyText: null,
      visibilityLevel: 'metadata_only',
      occurredAt: new Date(Date.now() - i * 3_600_000).toISOString(),
    }));
    const out = await phase2.ingestMailboxMessages(ctx, String(mailbox.id), msgs);
    if (!out || (out.syncedCount ?? 0) < 100) throw new Error(`ingestMailboxMessages count mismatch: ${JSON.stringify(out)}`);
  }));

  console.log(
    JSON.stringify(
      {
        ok: true,
        orgId: ORG,
        environment: {
          ...environment,
          postgresVersion: pgInfoRes.rows[0]?.server_version ?? 'unknown',
          rlsTables: Number(pgInfoRes.rows[0]?.rls_tables ?? 0),
        },
        wasmMicroBench,
        results,
      },
      null,
      2,
    ),
  );
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
