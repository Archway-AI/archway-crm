#!/usr/bin/env node
/**
 * Repeatable runtime benchmark for Archway CRM on live Postgres 18 (FORCE RLS, crm_app).
 * Measures both wall-clock latency (ms) and exact Postgres query round-trips per operation.
 */
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmPhase2Repository,
  CrmPhase4Repository,
  CrmRepository,
} from '../packages/db/dist/index.js';
import { SandboxMailTransport } from '../packages/mail/dist/index.js';
import { createCrmApp } from '../apps/api/dist/app.js';

const ADMIN_URL = process.env.BENCH_ADMIN_URL;
const APP_URL = process.env.BENCH_APP_URL;
const APP_PW = process.env.BENCH_APP_PASSWORD;
if (!ADMIN_URL || !APP_URL || !APP_PW) {
  console.error('Set BENCH_ADMIN_URL, BENCH_APP_URL, and BENCH_APP_PASSWORD to run the live Postgres benchmark.');
  process.exit(1);
}
const ORG = `org_bench_${Date.now().toString(36)}`;

function instrumentPool(pool) {
  let queryCount = 0;
  const origPoolQuery = pool.query.bind(pool);
  pool.query = (...args) => {
    queryCount += 1;
    return origPoolQuery(...args);
  };
  const origConnect = pool.connect.bind(pool);
  pool.connect = async (...args) => {
    const client = await origConnect(...args);
    if (!client.__benchInstrumented) {
      client.__benchInstrumented = true;
      const origClientQuery = client.query.bind(client);
      client.query = (...qArgs) => {
        queryCount += 1;
        return origClientQuery(...qArgs);
      };
    }
    return client;
  };
  return {
    reset: () => { queryCount = 0; },
    get: () => queryCount,
  };
}

async function measure(label, counter, runs, fn) {
  // Warmup once
  await fn();
  counter.reset();
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) {
    await fn();
  }
  const elapsedMs = performance.now() - t0;
  const totalQueries = counter.get();
  return {
    label,
    runs,
    avgMs: Number((elapsedMs / runs).toFixed(2)),
    totalMs: Number(elapsedMs.toFixed(1)),
    queriesPerOp: Number((totalQueries / runs).toFixed(1)),
  };
}

async function main() {
  const adminPool = createCrmPool(ADMIN_URL);
  await applyCrmMigrations(adminPool, { appRole: 'crm_app', appPassword: APP_PW });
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

  // Seed realistic scale dataset: 500 companies, 200 people, 100 deals, 30 tasks, 150 activities, 10 quotes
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
  for (let i = 0; i < 60; i++) {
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
  for (let i = 0; i < 15; i++) {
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

  results.push(await measure('GET /v1/today', counter, 15, async () => {
    const r = await app.request('/v1/today', { headers });
    if (r.status !== 200) throw new Error(`/v1/today -> ${r.status}`);
  }));

  results.push(await measure('GET /v1/shell', counter, 15, async () => {
    const r = await app.request('/v1/shell', { headers });
    if (r.status !== 200) throw new Error(`/v1/shell -> ${r.status}`);
  }));

  results.push(await measure('GET /v1/metadata', counter, 15, async () => {
    const r = await app.request('/v1/metadata', { headers });
    if (r.status !== 200) throw new Error(`/v1/metadata -> ${r.status}`);
  }));

  results.push(await measure('GET /v1/pipelines/board', counter, 15, async () => {
    const r = await app.request('/v1/pipelines/board', { headers });
    if (r.status !== 200) throw new Error(`/v1/pipelines/board -> ${r.status}`);
  }));

  results.push(await measure('GET /v1/objects/company/records/:id/context', counter, 15, async () => {
    const r = await app.request(`/v1/objects/company/records/${sampleCompanyId}/context`, { headers });
    if (r.status !== 200) throw new Error(`company context -> ${r.status}`);
  }));

  results.push(await measure('GET /v1/objects/deal/records/:id/context', counter, 15, async () => {
    const r = await app.request(`/v1/objects/deal/records/${sampleDealId}/context`, { headers });
    if (r.status !== 200) throw new Error(`deal context -> ${r.status}`);
  }));

  results.push(await measure('POST /v1/objects/company/query', counter, 15, async () => {
    const r = await app.request('/v1/objects/company/query', {
      method: 'POST',
      headers,
      body: JSON.stringify({ filter: { op: 'eq', field: 'lifecycle_stage', value: 'customer' }, limit: 50 }),
    });
    if (r.status !== 200) throw new Error(`company query -> ${r.status}`);
  }));

  // Batch upsert 250 companies (125 updates + 125 creates)
  let batchSeq = 0;
  results.push(await measure('batchUpsert (250 companies)', counter, 3, async () => {
    batchSeq += 1;
    const rows = Array.from({ length: 250 }, (_, i) => ({
      name: `Batch Co ${batchSeq}-${i}`,
      domain_norm: i < 125 ? `partner-${i}.example.com` : `newco-${batchSeq}-${i}.example.com`,
      industry: 'Wholesale',
      arr_cents: 50_000_000,
    }));
    await repo.batchUpsert(ctx, 'company', 'domain_norm', rows);
  }));

  // CSV dry-run dedupe preview (250 rows vs 500 existing companies)
  const dedupeRows = Array.from({ length: 250 }, (_, i) => ({
    name: i < 100 ? `Acme Regional Partner ${i}` : i < 175 ? `Acme Regional Partnr ${i}` : `Fresh Brand Co ${i}`,
    domain_norm: i < 100 ? `partner-${i}.example.com` : `fresh-${i}.example.com`,
  }));
  results.push(await measure('previewCsvDedupe (250 rows x 500 existing)', counter, 3, async () => {
    await repo.previewCsvDedupe(ctx, 'company', 'domain_norm', dedupeRows);
  }));

  // Incumbent migration (Salesforce: 100 companies + 100 people + 50 deals)
  let migSeq = 0;
  results.push(await measure('executeIncumbentMigration (100c+100p+50d)', counter, 2, async () => {
    migSeq += 1;
    const companiesCsv = ['Account Name,Website,Industry,Annual Revenue',
      ...Array.from({ length: 100 }, (_, i) => `SF Acct ${migSeq}-${i},sf-${migSeq}-${i}.example.com,Retail,120000`)].join('\n');
    const peopleCsv = ['First Name,Last Name,Email,Title,Account Name',
      ...Array.from({ length: 100 }, (_, i) => `Pat${i},Lee,pat${migSeq}-${i}@sf-${migSeq}-${i}.example.com,VP,SF Acct ${migSeq}-${i}`)].join('\n');
    const dealsCsv = ['Opportunity Name,Stage,Amount,Close Date,Account Name',
      ...Array.from({ length: 50 }, (_, i) => `SF Opp ${migSeq}-${i},Proposal/Price Quote,45000,2027-03-01,SF Acct ${migSeq}-${i}`)].join('\n');
    await phase4.executeIncumbentMigration(ctx, {
      source: 'salesforce',
      defaultPipelineSlug: 'wholesale',
      companiesCsv,
      peopleCsv,
      dealsCsv,
    });
  }));

  // Mailbox sync (100 messages)
  let mailSeq = 0;
  results.push(await measure('ingestMailboxMessages (100 emails)', counter, 2, async () => {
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
    await phase2.ingestMailboxMessages(ctx, String(mailbox.id), msgs);
  }));

  console.log(JSON.stringify({ ok: true, orgId: ORG, results }, null, 2));
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
