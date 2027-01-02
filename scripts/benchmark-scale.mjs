#!/usr/bin/env node
/**
 * Real 25k-People / 5k-Deals / 500k-Activities PostgreSQL 18.7 Scale Benchmark for Archway CRM.
 *
 * Features:
 * - Zero new npm dependencies (Node built-ins + workspace dist + @hono/node-server).
 * - Deterministic server-side PostgreSQL `generate_series(...)` seeding directly inside PG 18.7,
 *   followed by `VACUUM ANALYZE` on every seeded table for accurate planner stats and visibility maps.
 * - Real loopback HTTP TCP server (`http.createServer(getRequestListener(app.fetch))`) backed by a
 *   disposable least-privilege `NOSUPERUSER NOBYPASSRLS` role (`FORCE ROW LEVEL SECURITY` active).
 * - Measures baseline `SELECT 1` RTT first, then records Cold (1st request) separately from Warm
 *   steady-state (p50, p95, p99, avg, min, max, errors) with payload assertions on all 10 hot workloads.
 * - Runs a SEPARATE post-timing `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` pass as `crm_app` on the
 *   exact production SQL statements captured from each workload so profiling never perturbs HTTP timings.
 * - Supports `--scale full` (default) | `--scale smoke` (10x smaller), `--compare-0039`
 *   (apples-to-apples `0001..0038` vs `0001..0041`), `--runs 25`, `--json-out <file>`, and `--admin-url <url>`.
 * - Always drops temporary benchmark databases and roles in `finally` with `DROP DATABASE ... WITH (FORCE)`.
 */
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmPhase2Repository,
  CrmPhase4Repository,
  CrmRepository,
  CrmRevenueRepository,
  resolvePeopleByEmailIdentities,
} from '../packages/db/dist/index.js';
import { SandboxMailTransport } from '../packages/mail/dist/index.js';
import { createCrmApp } from '../apps/api/dist/app.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQL_DIR = path.join(ROOT, 'sql');
const PACK_PATH = path.join(ROOT, 'packs', 'b2b-core.crm.json');
const requireFromApi = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { getRequestListener } = requireFromApi('@hono/node-server');

const argv = process.argv.slice(2);
function getArg(flag, fallback = undefined) {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  return fallback;
}

const SCALE_NAME = (getArg('--scale', 'full') || 'full').toLowerCase();
const COMPARE_0039 = argv.includes('--compare-0039');
const RUNS = Math.max(5, Number(getArg('--runs', '25')) || 25);
const JSON_OUT = getArg('--json-out');
const DEFAULT_PG_USER = process.env.PGUSER || process.env.USER || 'postgres';
const ADMIN_BASE_URL =
  getArg('--admin-url') ||
  process.env.BENCH_ADMIN_URL ||
  `postgres://${DEFAULT_PG_USER}@127.0.0.1:5432/postgres`;

const SCALE_PROFILES = {
  full: {
    name: 'full',
    companies: 5_000,
    people: 25_000,
    deals: 5_000,
    activities: 500_000,
    recordLinks: 10_000,
    dealLineItems: 2_500,
    subscriptions: 2_000,
    fieldIndexRows: 8_000,
    hotPersonActivities: 500,
    proposalDealsTargetPage: 20,
    mailboxBatchSize: 100,
  },
  smoke: {
    name: 'smoke',
    companies: 500,
    people: 2_500,
    deals: 500,
    activities: 50_000,
    recordLinks: 1_000,
    dealLineItems: 250,
    subscriptions: 200,
    fieldIndexRows: 800,
    hotPersonActivities: 150,
    proposalDealsTargetPage: 3,
    mailboxBatchSize: 100,
  },
};

if (!(SCALE_NAME in SCALE_PROFILES)) {
  console.error(`Unknown --scale "${SCALE_NAME}". Supported: full, smoke`);
  process.exit(1);
}
const PROFILE = SCALE_PROFILES[SCALE_NAME];

function makeSafePool(connectionString, opts = {}) {
  const pool = createCrmPool(connectionString, opts);
  pool.on('error', () => {});
  return pool;
}

function withDatabase(baseUrl, dbName, creds) {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  if (creds) {
    u.username = creds.user;
    u.password = creds.password;
  }
  return u.toString();
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeMs(samples, decimals = 2) {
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
  };
}

function deterministicUuid(prefixGroup, seq) {
  return `01950000-000${prefixGroup}-7000-8000-${seq.toString(16).padStart(12, '0')}`;
}

function buildSqlSubsetDir(maxMigrationNum) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `archway-sql-0001-00${maxMigrationNum}-`));
  const files = readdirSync(SQL_DIR)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();
  for (const file of files) {
    const seq = Number(file.slice(0, 4));
    if (seq <= maxMigrationNum) {
      copyFileSync(path.join(SQL_DIR, file), path.join(dir, file));
    }
  }
  return dir;
}

async function seedScaleDataset(adminPool, repo, phase2, phase4, pack, orgId, profile) {
  const tSeedStart = performance.now();
  const ctx = {
    orgId,
    actorId: 'alice',
    actorKind: 'person',
    sourceKind: 'api',
    role: 'admin',
  };

  await repo.applyConfigPack(ctx, pack, { dryRun: false });
  await phase4.updateOrgQuotas(ctx, {
    max_records: Math.max(2_000_000, profile.activities * 4),
    api_rpm_limit: 500_000,
  });

  const mailbox = await phase2.createMailbox(ctx, {
    provider: 'gmail',
    email_address: `alice-scale@archway.test`,
    connect_binding_ref: `connect:google-workspace/rep-alice-scale`,
    privacy_tier: 'metadata_only',
    daily_send_cap: 200,
  });

  // Lookup custom workspace_deployment object + 4 indexed field IDs so crm_field_index has exact count (4 * subscriptions)
  const subMetaRes = await adminPool.query(
    `SELECT o.id AS object_id,
            jsonb_object_agg(f.slug, f.id) AS field_ids
     FROM public.crm_object_definitions o
     JOIN public.crm_field_definitions f ON f.org_id = o.org_id AND f.object_id = o.id
     WHERE o.org_id = $1 AND o.slug = 'workspace_deployment'
     GROUP BY o.id`,
    [orgId],
  );
  if (subMetaRes.rows.length !== 1) {
    throw new Error('Expected workspace_deployment custom object definition after applyConfigPack');
  }
  const subObjectId = String(subMetaRes.rows[0].object_id);
  const subFieldIds = subMetaRes.rows[0].field_ids;
  const subCodeFieldId = String(subFieldIds.deployment_code);
  const planTierFieldId = String(subFieldIds.environment_tier);
  const mrrFieldId = String(subFieldIds.region);
  const seatsFieldId = String(subFieldIds.seat_capacity);

  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.org_id', $1, true)`, [orgId]);

    // 1. Companies (5,000 full / 500 smoke)
    await client.query(
      `INSERT INTO public.crm_companies (
         id, org_id, name, domain_norm, industry, arr_cents, currency,
         owner_id, visibility_scope, lifecycle_stage, custom_fields, created_at, updated_at
       )
       SELECT
         ('01950000-0001-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
         $1,
         CASE
           WHEN g % 250 = 0 THEN 'QuantumScale Cloud ' || g
           WHEN g % 3 = 0 THEN 'Northstar Systems ' || g
           WHEN g % 3 = 1 THEN 'Meridian Labs ' || g
           ELSE 'Vanguard Dynamics ' || g
         END,
         'acct-' || g || '.example.com',
         (ARRAY['B2B SaaS', 'Data Infrastructure', 'FinTech', 'Developer Tools', 'Security'])[(g % 5) + 1],
         CASE WHEN g % 3 = 0 THEN ((20 + (g % 240)) * 100000)::bigint ELSE NULL END,
         'USD',
         (ARRAY['alice', 'marcus', 'priya', 'jordan'])[(g % 4) + 1],
         'org',
         CASE WHEN g % 3 = 0 THEN 'customer' ELSE 'prospect' END,
         CASE
           WHEN g % 3 = 0 THEN jsonb_build_object(
             'renewal_date', to_char(current_date + ((g % 85) + 3), 'YYYY-MM-DD'),
             'segment', CASE WHEN g % 2 = 0 THEN 'enterprise' ELSE 'mid_market' END
           )
           ELSE '{}'::jsonb
         END,
         now() - ((g % 365) || ' days')::interval - ((g % 86400) || ' seconds')::interval,
         now() - ((g * 47) || ' seconds')::interval
       FROM generate_series(1, $2::int) AS g`,
      [orgId, profile.companies],
    );

    // 2. People (25,000 full / 2,500 smoke)
    // Realistic sparse distribution: 2% have non-empty emails_json, 2% have legacy email custom_fields,
    // 96% have default '[]' / '{}' matching the partial indexes in migration 0039.
    await client.query(
      `INSERT INTO public.crm_people (
         id, org_id, first_name, last_name, primary_email_norm,
         emails_json, title, company_id, owner_id, visibility_scope,
         relationship_score, consent_state, custom_fields, created_at, updated_at
       )
       SELECT
         ('01950000-0002-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
         $1,
         'Buyer' || g,
         'Morgan' || (g % 500),
         'contact' || g || '@acct-' || (((g - 1) % $3::int) + 1) || '.example.com',
         CASE
           WHEN g % 50 = 1 THEN jsonb_build_array('alt-contact' || g || '@acct-' || (((g - 1) % $3::int) + 1) || '.example.com')
           ELSE '[]'::jsonb
         END,
         CASE
           WHEN g % 1000 = 0 THEN 'VP QuantumScale Architecture'
           WHEN g % 4 = 0 THEN 'VP of Operations'
           WHEN g % 4 = 1 THEN 'Head of Revenue'
           WHEN g % 4 = 2 THEN 'Director of Engineering'
           ELSE 'Procurement Lead'
         END,
         ('01950000-0001-7000-8000-' || lpad(to_hex(((g - 1) % $3::int) + 1), 12, '0'))::uuid,
         (ARRAY['alice', 'marcus', 'priya', 'jordan'])[(g % 4) + 1],
         'org',
         (20 + (g % 80))::smallint,
         'granted',
         CASE
           WHEN g % 50 = 2 THEN jsonb_build_object('work_email', 'legacy-contact' || g || '@acct-' || (((g - 1) % $3::int) + 1) || '.example.com')
           ELSE '{}'::jsonb
         END,
         now() - ((g * 31) || ' seconds')::interval,
         now() - ((g * 29) || ' seconds')::interval
       FROM generate_series(1, $2::int) AS g`,
      [orgId, profile.people, profile.companies],
    );

    // 3. Deals (5,000 full / 500 smoke)
    // Stage distribution: 20% qualification, 20% discovery, 20% proposal, 20% negotiation, 10% closed_won, 10% closed_lost
    // For 5,000 deals: 1,000 in each open stage (4,000 open), 500 won, 500 lost.
    await client.query(
      `INSERT INTO public.crm_deals (
         id, org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency,
         probability_bps, close_date, loss_reason_code, company_id, primary_person_id,
         owner_id, visibility_scope, stage_entered_at, forecast_category, won_at,
         custom_fields, created_at, updated_at
       )
       SELECT
         ('01950000-0003-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
         $1,
         CASE
           WHEN g % 250 = 0 THEN 'QuantumScale Annual Expansion #' || g
           WHEN g % 10 = 8 THEN 'Annual Renewal Contract #' || g
           ELSE 'Enterprise Rollout #' || g
         END,
         'sales',
         CASE g % 10
           WHEN 0 THEN 'qualification'
           WHEN 1 THEN 'qualification'
           WHEN 2 THEN 'discovery'
           WHEN 3 THEN 'discovery'
           WHEN 4 THEN 'proposal'
           WHEN 5 THEN 'proposal'
           WHEN 6 THEN 'negotiation'
           WHEN 7 THEN 'negotiation'
           WHEN 8 THEN 'closed_won'
           ELSE 'closed_lost'
         END,
         CASE
           WHEN g % 10 = 8 THEN 'won'
           WHEN g % 10 = 9 THEN 'lost'
           ELSE 'open'
         END,
         ((50 + ((g * 7919) % 4500)) * 10000)::bigint,
         'USD',
         CASE g % 10
           WHEN 0 THEN 1500
           WHEN 1 THEN 1500
           WHEN 2 THEN 3000
           WHEN 3 THEN 3000
           WHEN 4 THEN 6000
           WHEN 5 THEN 6000
           WHEN 6 THEN 8000
           WHEN 7 THEN 8000
           WHEN 8 THEN 10000
           ELSE 0
         END::smallint,
         (current_date + ((g % 180) - 30))::date,
         CASE WHEN g % 10 = 9 THEN 'budget' ELSE NULL END,
         ('01950000-0001-7000-8000-' || lpad(to_hex(((g - 1) % $3::int) + 1), 12, '0'))::uuid,
         CASE
           WHEN g <= 10 THEN '01950000-0002-7000-8000-000000000001'::uuid
           ELSE ('01950000-0002-7000-8000-' || lpad(to_hex(((g - 1) % $4::int) + 1), 12, '0'))::uuid
         END,
         (ARRAY['alice', 'marcus', 'priya', 'jordan'])[(g % 4) + 1],
         'org',
         now() - (((g % 28) + 1) || ' days')::interval,
         CASE
           WHEN g % 10 IN (8, 9) THEN 'closed'
           WHEN g % 10 IN (6, 7) THEN 'commit'
           WHEN g % 10 IN (4, 5) THEN 'best_case'
           ELSE 'pipeline'
         END,
         CASE WHEN g % 10 = 8 THEN now() - ((g % 120) || ' days')::interval ELSE NULL END,
         '{}'::jsonb,
         now() - ((g * 83) || ' seconds')::interval,
         now() - ((g * 61) || ' seconds')::interval
       FROM generate_series(1, $2::int) AS g`,
      [orgId, profile.deals, profile.companies, profile.people],
    );

    // 4. Record links (10,000 full / 1,000 smoke: 2 buying-committee links per deal)
    await client.query(
      `INSERT INTO public.crm_record_links (
         id, org_id, relation_slug, source_object_slug, source_record_id,
         target_object_slug, target_record_id, role, metadata_json, created_at
       )
       SELECT
         ('01950000-0005-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
         $1,
         'deal_buying_committee',
         'deal',
         ('01950000-0003-7000-8000-' || lpad(to_hex(((g - 1) % $3::int) + 1), 12, '0'))::uuid,
         'person',
         CASE
           WHEN g <= 10 THEN '01950000-0002-7000-8000-000000000001'::uuid
           ELSE ('01950000-0002-7000-8000-' || lpad(to_hex(((g * 7) % $4::int) + 1), 12, '0'))::uuid
         END,
         CASE WHEN g <= $3::int THEN 'champion' ELSE 'economic_buyer' END,
         '{}'::jsonb,
         now() - ((g * 19) || ' seconds')::interval
       FROM generate_series(1, $2::int) AS g`,
      [orgId, profile.recordLinks, profile.deals, profile.people],
    );

    // 5. Deal line items (2,500 full / 250 smoke: 2 items per deal for the first half of deals,
    // including the top 300 most recently updated deals scanned by Renewal Radar)
    await client.query(
      `INSERT INTO public.crm_deal_line_items (
         id, org_id, deal_id, name, sku, quantity, unit_price_cents,
         discount_bps, billing_interval, created_at
       )
       SELECT
         ('01950000-0006-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
         $1,
         ('01950000-0003-7000-8000-' || lpad(to_hex(((g - 1) / 2) + 1), 12, '0'))::uuid,
         CASE WHEN g % 2 = 1 THEN 'Platform Annual Seat License' ELSE 'Enterprise Onboarding Package' END,
         CASE WHEN g % 2 = 1 THEN 'SKU-PLAT-ANN' ELSE 'SKU-ONB-OT' END,
         (5 + (g % 40))::int,
         CASE WHEN g % 2 = 1 THEN 180000::bigint ELSE 500000::bigint END,
         CASE WHEN g % 5 = 0 THEN 500 ELSE 0 END::smallint,
         CASE
           WHEN g % 2 = 1 AND g % 4 = 1 THEN 'annual'
           WHEN g % 2 = 1 THEN 'monthly'
           ELSE 'one_time'
         END,
         now() - ((g * 37) || ' seconds')::interval
       FROM generate_series(1, $2::int) AS g`,
      [orgId, profile.dealLineItems],
    );

    // 6. Custom workspace_deployment records (2,000 full / 200 smoke) + 8,000 crm_field_index rows (4 per record)
    await client.query(
      `INSERT INTO public.crm_custom_records (
         id, org_id, object_id, display_name, owner_id, visibility_scope,
         values_json, created_at, updated_at
       )
       SELECT
         ('01950000-0007-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
         $1,
         $2::uuid,
         'Workspace Deployment ' || g,
         (ARRAY['alice', 'marcus', 'priya', 'jordan'])[(g % 4) + 1],
         'org',
         jsonb_build_object(
           'deployment_code',
             CASE
               WHEN g % 50 = 0 THEN 'DEP-ENT-QUANTUM-' || lpad(g::text, 5, '0')
               ELSE 'DEP-STD-CORE-' || lpad(g::text, 5, '0')
             END,
           'environment_tier', (ARRAY['starter', 'growth', 'enterprise'])[(g % 3) + 1],
           'region', (ARRAY['us_east', 'us_west', 'eu_central', 'ap_northeast'])[(g % 4) + 1],
           'seat_capacity', (5 + (g % 95))
         ),
         now() - ((g * 71) || ' seconds')::interval,
         now() - ((g * 53) || ' seconds')::interval
       FROM generate_series(1, $3::int) AS g`,
      [orgId, subObjectId, profile.subscriptions],
    );

    // Insert exact 4 indexed fields per workspace_deployment -> 8,000 full / 800 smoke crm_field_index rows
    await client.query(
      `INSERT INTO public.crm_field_index (org_id, object_id, field_id, record_id, val_text, val_num)
       SELECT $1, $2::uuid, $3::uuid,
              ('01950000-0007-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
              CASE
                WHEN g % 50 = 0 THEN 'DEP-ENT-QUANTUM-' || lpad(g::text, 5, '0')
                ELSE 'DEP-STD-CORE-' || lpad(g::text, 5, '0')
              END,
              NULL::numeric
       FROM generate_series(1, $7::int) AS g
       UNION ALL
       SELECT $1, $2::uuid, $4::uuid,
              ('01950000-0007-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
              (ARRAY['starter', 'growth', 'enterprise'])[(g % 3) + 1],
              NULL::numeric
       FROM generate_series(1, $7::int) AS g
       UNION ALL
       SELECT $1, $2::uuid, $5::uuid,
              ('01950000-0007-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
              (ARRAY['us_east', 'us_west', 'eu_central', 'ap_northeast'])[(g % 4) + 1],
              NULL::numeric
       FROM generate_series(1, $7::int) AS g
       UNION ALL
       SELECT $1, $2::uuid, $6::uuid,
              ('01950000-0007-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
              NULL::text,
              (5 + (g % 95))::numeric
       FROM generate_series(1, $7::int) AS g`,
      [orgId, subObjectId, subCodeFieldId, planTierFieldId, mrrFieldId, seatsFieldId, profile.subscriptions],
    );

    await client.query('COMMIT');

    // 7. Activities (500,000 full / 50,000 smoke) in 100k chunks directly inside PostgreSQL.
    // Spread hotPersonId's activities uniformly across the entire 2-year timeline (every hotStride-th row)
    // so Record 360 timeline queries cannot benefit from artificial top-of-table clustering.
    const hotStride = Math.max(1, Math.floor(profile.activities / profile.hotPersonActivities));
    const chunkSize = 100_000;
    for (let start = 1; start <= profile.activities; start += chunkSize) {
      const end = Math.min(profile.activities, start + chunkSize - 1);
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.org_id', $1, true)`, [orgId]);
      await client.query(
        `INSERT INTO public.crm_activities (
           id, org_id, object_slug, record_id, kind, summary, body_text,
           visibility_level, actor_kind, actor_id, occurred_at, created_at
         )
         SELECT
           ('01950000-0004-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
           $1,
           CASE
             WHEN (g % $4::int) = 1 THEN 'person'
             WHEN g % 10 < 6 THEN 'person'
             WHEN g % 10 < 8 THEN 'company'
             ELSE 'deal'
           END,
           CASE
             WHEN (g % $4::int) = 1 THEN '01950000-0002-7000-8000-000000000001'::uuid
             WHEN g % 10 < 6 THEN ('01950000-0002-7000-8000-' || lpad(to_hex(((g - 1) % $5::int) + 1), 12, '0'))::uuid
             WHEN g % 10 < 8 THEN ('01950000-0001-7000-8000-' || lpad(to_hex(((g - 1) % $6::int) + 1), 12, '0'))::uuid
             ELSE ('01950000-0003-7000-8000-' || lpad(to_hex(((g - 1) % $7::int) + 1), 12, '0'))::uuid
           END,
           (ARRAY['email', 'call', 'meeting', 'note', 'stage_change'])[(g % 5) + 1],
           CASE
             WHEN g % 10000 = 0 THEN 'QuantumScale executive review #' || g
             WHEN g % 5 = 0 THEN 'Quarterly pipeline sync #' || g
             WHEN g % 5 = 1 THEN 'Outbound email follow-up #' || g
             WHEN g % 5 = 2 THEN 'Discovery call notes #' || g
             WHEN g % 5 = 3 THEN 'Security architecture Q&A #' || g
             ELSE 'Stage progression update #' || g
           END,
           CASE
             WHEN g % 10000 = 0 THEN 'Reviewed QuantumScale deployment milestones and multi-year pricing schedule.'
             WHEN g % 20 = 0 THEN 'Discussed timeline, technical requirements, and procurement review steps.'
             ELSE NULL
           END,
           'workspace',
           CASE WHEN g % 7 = 0 THEN 'sync' ELSE 'person' END,
           (ARRAY['alice', 'marcus', 'priya', 'jordan'])[(g % 4) + 1],
           now() - ((g * 120) || ' seconds')::interval,
           now() - ((g * 120) || ' seconds')::interval
         FROM generate_series($2::int, $3::int) AS g`,
        [orgId, start, end, hotStride, profile.people, profile.companies, profile.deals],
      );
      await client.query('COMMIT');
    }

    // 8. VACUUM ANALYZE every seeded table so planner histograms and visibility maps are accurate
    const tVacuumStart = performance.now();
    const tablesToVacuum = [
      'crm_companies',
      'crm_people',
      'crm_deals',
      'crm_activities',
      'crm_record_links',
      'crm_deal_line_items',
      'crm_custom_records',
      'crm_field_index',
      'crm_pipelines',
      'crm_pipeline_stages',
      'crm_contact_email_identities',
      'crm_email_suppressions',
      'crm_mailbox_sync_events',
      'crm_mailboxes',
    ];
    for (const tbl of tablesToVacuum) {
      await client.query(`VACUUM ANALYZE public.${tbl}`);
    }
    // Flush dirty seed buffers before timing begins so checkpointer I/O does not perturb latency samples.
    try {
      await client.query('CHECKPOINT');
    } catch {
      // Non-superuser admin roles may not hold CHECKPOINT privilege; safe to skip.
    }
    const vacuumMs = Number((performance.now() - tVacuumStart).toFixed(1));

    const countsRes = await client.query(
      `SELECT
         (SELECT COUNT(*)::int FROM public.crm_companies WHERE org_id = $1) AS companies,
         (SELECT COUNT(*)::int FROM public.crm_people WHERE org_id = $1) AS people,
         (SELECT COUNT(*)::int FROM public.crm_deals WHERE org_id = $1) AS deals,
         (SELECT COUNT(*)::int FROM public.crm_activities WHERE org_id = $1) AS activities,
         (SELECT COUNT(*)::int FROM public.crm_record_links WHERE org_id = $1) AS record_links,
         (SELECT COUNT(*)::int FROM public.crm_deal_line_items WHERE org_id = $1) AS deal_line_items,
         (SELECT COUNT(*)::int FROM public.crm_custom_records WHERE org_id = $1) AS subscriptions,
         (SELECT COUNT(*)::int FROM public.crm_field_index WHERE org_id = $1) AS field_index_rows`,
      [orgId],
    );
    const counts = countsRes.rows[0];
    const expectedChecks = [
      ['companies', profile.companies],
      ['people', profile.people],
      ['deals', profile.deals],
      ['activities', profile.activities],
      ['record_links', profile.recordLinks],
      ['deal_line_items', profile.dealLineItems],
      ['subscriptions', profile.subscriptions],
      ['field_index_rows', profile.fieldIndexRows],
    ];
    for (const [k, exp] of expectedChecks) {
      if (Number(counts[k]) !== exp) {
        throw new Error(`Seed verification mismatch for ${k}: expected ${exp}, got ${counts[k]}`);
      }
    }

    return {
      ctx,
      mailboxId: String(mailbox.id),
      hotPersonId: deterministicUuid(2, 1),
      hotCompanyId: deterministicUuid(1, 1),
      counts,
      seedTotalMs: Number((performance.now() - tSeedStart).toFixed(1)),
      vacuumAnalyzeMs: vacuumMs,
    };
  } finally {
    client.release();
  }
}

async function measureOpInterleaved(name, runs, envList) {
  const states = envList.map((env) => ({
    label: env.label,
    fn: env.fn,
    errors: 0,
    coldMs: 0,
    samples: [],
  }));

  // Cold pass (alternating A, B)
  for (const st of states) {
    const t0 = performance.now();
    try {
      await st.fn(0);
    } catch (err) {
      st.errors += 1;
      throw new Error(`[${st.label}][${name}] cold run failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    st.coldMs = Number((performance.now() - t0).toFixed(2));
  }

  // Warm steady-state pass (strictly interleaved A, B, A, B per iteration so shared-host noise hits both equally)
  for (let i = 1; i <= runs; i += 1) {
    const order = i % 2 === 1 ? states : [...states].reverse();
    for (const st of order) {
      const t0 = performance.now();
      try {
        await st.fn(i);
      } catch (err) {
        st.errors += 1;
        throw new Error(
          `[${st.label}][${name}] warm run ${i}/${runs} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      st.samples.push(performance.now() - t0);
    }
  }

  const out = {};
  for (const st of states) {
    out[st.label] = {
      name,
      runs,
      errors: st.errors,
      coldMs: st.coldMs,
      ...summarizeMs(st.samples, 2),
    };
  }
  return out;
}

function installSqlCapturer(pool) {
  let active = false;
  let captured = [];
  const origPoolQuery = pool.query.bind(pool);
  const origConnect = pool.connect.bind(pool);

  const recordQuery = (args) => {
    if (!active) return;
    const first = args[0];
    let text = '';
    let values = [];
    if (typeof first === 'string') {
      text = first;
      values = Array.isArray(args[1]) ? args[1] : [];
    } else if (first && typeof first === 'object' && typeof first.text === 'string') {
      text = first.text;
      values = Array.isArray(first.values) ? first.values : [];
    }
    const trimmed = text.trim();
    if (!trimmed) return;
    if (/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)/i.test(trimmed)) return;
    if (/^SELECT\s+set_config\(/i.test(trimmed)) return;
    captured.push({ text: trimmed, values });
  };

  pool.query = (...args) => {
    recordQuery(args);
    return origPoolQuery(...args);
  };

  pool.connect = async (...args) => {
    const client = await origConnect(...args);
    if (!client.__scaleBenchCaptureHooked) {
      client.__scaleBenchCaptureHooked = true;
      const origClientQuery = client.query.bind(client);
      client.query = (...qArgs) => {
        recordQuery(qArgs);
        return origClientQuery(...qArgs);
      };
    }
    return client;
  };

  return {
    async capture(fn) {
      captured = [];
      active = true;
      try {
        await fn();
      } finally {
        active = false;
      }
      return [...captured];
    },
  };
}

function extractScanNodes(planNode, out = [], parentRelation = null) {
  if (!planNode || typeof planNode !== 'object') return out;
  const nodeType = String(planNode['Node Type'] || '');
  const ownRelation = planNode['Relation Name'] || planNode['Function Name'] || null;
  const effectiveRelation = ownRelation || (nodeType === 'Bitmap Index Scan' ? parentRelation : null);
  if (/Scan$/i.test(nodeType)) {
    out.push({
      nodeType,
      relation: effectiveRelation,
      indexName: planNode['Index Name'] || null,
      actualRows: Number(planNode['Actual Rows'] ?? 0),
      actualLoops: Number(planNode['Actual Loops'] ?? 1),
      sharedHitBlocks: Number(planNode['Shared Hit Blocks'] ?? 0),
      sharedReadBlocks: Number(planNode['Shared Read Blocks'] ?? 0),
    });
  }
  if (Array.isArray(planNode.Plans)) {
    for (const child of planNode.Plans) extractScanNodes(child, out, ownRelation || parentRelation);
  }
  return out;
}

async function runExplainAsApp(appPool, orgId, label, sql, params, focusRelations = null) {
  const client = await appPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.org_id', $1, true)`, [orgId]);
    const res = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
    await client.query('ROLLBACK');

    const rootWrap = res.rows[0]?.['QUERY PLAN']?.[0];
    if (!rootWrap) throw new Error(`Missing EXPLAIN JSON plan for ${label}`);
    const plan = rootWrap.Plan;
    const allScans = extractScanNodes(plan);
    const focusScans = focusRelations
      ? allScans.filter((s) => s.relation && focusRelations.includes(s.relation))
      : allScans;
    const dedupKey = (s) => `${s.nodeType}|${s.relation || ''}|${s.indexName || ''}`;
    const seen = new Set();
    const uniqueFocusScans = [];
    for (const s of focusScans) {
      const k = dedupKey(s);
      if (seen.has(k)) continue;
      seen.add(k);
      uniqueFocusScans.push(s);
    }

    const planSummary = uniqueFocusScans
      .map((s) => (s.indexName ? `${s.nodeType} (${s.indexName})` : `${s.nodeType} (${s.relation})`))
      .join('; ');

    return {
      label,
      planningMs: Number(Number(rootWrap['Planning Time'] ?? 0).toFixed(3)),
      executionMs: Number(Number(rootWrap['Execution Time'] ?? 0).toFixed(3)),
      sharedHitBlocks: Number(plan['Shared Hit Blocks'] ?? 0),
      sharedReadBlocks: Number(plan['Shared Read Blocks'] ?? 0),
      planSummary: planSummary || String(plan['Node Type'] || 'unknown'),
      focusScans: uniqueFocusScans,
      allScanCount: allScans.length,
    };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw new Error(`EXPLAIN failed for ${label}: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    client.release();
  }
}

function pickPrimaryQuery(captured, predicate) {
  const matches = captured.filter(predicate);
  if (matches.length === 0) {
    throw new Error(
      `Could not capture target SQL query. Captured ${captured.length} statements: ${captured
        .map((c) => c.text.slice(0, 80))
        .join(' | ')}`,
    );
  }
  matches.sort((a, b) => b.text.length - a.text.length);
  return matches[0];
}

function buildMailboxBatch(profile, runIdx) {
  const count = profile.mailboxBatchSize;
  const msgs = [];
  for (let i = 0; i < count; i += 1) {
    let email;
    if (i < 80) {
      // Primary email matches spread across 25k people
      const personSeq = ((i * 251 + runIdx * 13) % profile.people) + 1;
      const compSeq = ((personSeq - 1) % profile.companies) + 1;
      email = `contact${personSeq}@acct-${compSeq}.example.com`;
    } else if (i < 85) {
      // Secondary emails_json matches (people where g % 50 = 1)
      const bucket = (i - 80) + (runIdx % 5);
      const personSeq = bucket * 50 + 1;
      const compSeq = ((personSeq - 1) % profile.companies) + 1;
      email = `alt-contact${personSeq}@acct-${compSeq}.example.com`;
    } else if (i < 90) {
      // Legacy custom_fields.work_email matches (people where g % 50 = 2)
      const bucket = (i - 85) + (runIdx % 5);
      const personSeq = bucket * 50 + 2;
      const compSeq = ((personSeq - 1) % profile.companies) + 1;
      email = `legacy-contact${personSeq}@acct-${compSeq}.example.com`;
    } else {
      // Unresolved external addresses
      email = `prospect-ext-${runIdx}-${i}@unmatched-domain-${i}.example.net`;
    }
    const inbound = i % 2 === 0;
    msgs.push({
      externalMessageId: `scale_msg_${runIdx}_${i}`,
      direction: inbound ? 'inbound' : 'outbound',
      fromEmail: inbound ? email : 'alice-scale@archway.test',
      toEmails: inbound ? ['alice-scale@archway.test'] : [email],
      summary: `Scale sync message #${runIdx}-${i}`,
      bodyText: null,
      visibilityLevel: 'metadata_only',
      occurredAt: new Date(Date.now() - i * 60_000).toISOString(),
    });
  }
  return msgs;
}

async function setupScenario({ label, maxMigrationNum, profile, pack }) {
  const tag = `${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
  const dbName = `archway_scale_${label}_${tag}`;
  const appRole = `crm_app_scale_${label}_${tag}`;
  const appPassword = `scale_pw_${randomBytes(12).toString('hex')}`;
  const orgId = `org_scale_${label}_${tag}`;

  const maintPool = makeSafePool(ADMIN_BASE_URL, { max: 2 });
  const ctxObj = {
    label,
    dbName,
    appRole,
    orgId,
    maintPool,
    adminPool: null,
    appPool: null,
    server: null,
    tempSqlDir: null,
  };

  try {
    await maintPool.query(`CREATE DATABASE "${dbName}"`);
    const adminDbUrl = withDatabase(ADMIN_BASE_URL, dbName);
    const appDbUrl = withDatabase(ADMIN_BASE_URL, dbName, { user: appRole, password: appPassword });

    ctxObj.adminPool = makeSafePool(adminDbUrl, { max: 6 });

    const migrationOpts = { appRole, appPassword };
    if (typeof maxMigrationNum === 'number') {
      ctxObj.tempSqlDir = buildSqlSubsetDir(maxMigrationNum);
      migrationOpts.sqlDir = ctxObj.tempSqlDir;
    }

    const tMigStart = performance.now();
    await applyCrmMigrations(ctxObj.adminPool, migrationOpts);
    const migrateMs = Number((performance.now() - tMigStart).toFixed(1));

    const pgMetaRes = await ctxObj.adminPool.query(`
      SELECT
        current_setting('server_version') AS server_version,
        current_setting('shared_buffers') AS shared_buffers,
        current_setting('work_mem') AS work_mem,
        current_setting('effective_cache_size') AS effective_cache_size,
        (SELECT COUNT(*)::int FROM public.crm_schema_migrations) AS migrations_applied,
        (SELECT COUNT(*)::int FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r'
           AND c.relname LIKE 'crm_%' AND c.relname <> 'crm_schema_migrations'
           AND c.relrowsecurity = true AND c.relforcerowsecurity = true) AS rls_tables,
        (SELECT COUNT(*)::int FROM pg_indexes
         WHERE schemaname = 'public' AND tablename LIKE 'crm_%') AS index_count
    `);
    const pgMeta = pgMetaRes.rows[0];

    ctxObj.appPool = makeSafePool(appDbUrl, { max: 20 });
    const roleCheck = await assertNonPrivilegedRuntimeRole(ctxObj.appPool);

    // 1. Measure baseline SELECT 1 RTT (25 samples) on crm_app pool before seeding/instrumentation
    await ctxObj.appPool.query('SELECT 1');
    const rttSamples = [];
    for (let i = 0; i < 25; i += 1) {
      const t0 = performance.now();
      await ctxObj.appPool.query('SELECT 1');
      rttSamples.push(performance.now() - t0);
    }
    const baselineSelect1Rtt = summarizeMs(rttSamples, 3);
    console.error(
      `[${label}] Baseline SELECT 1 RTT (25 samples, crm_app): p50=${baselineSelect1Rtt.p50Ms}ms, p95=${baselineSelect1Rtt.p95Ms}ms, p99=${baselineSelect1Rtt.p99Ms}ms (min=${baselineSelect1Rtt.minMs}ms, max=${baselineSelect1Rtt.maxMs}ms)`,
    );

    const repo = new CrmRepository(ctxObj.appPool);
    const phase2 = new CrmPhase2Repository(ctxObj.appPool, repo);
    const phase4 = new CrmPhase4Repository(ctxObj.appPool, repo);
    const revenue = new CrmRevenueRepository(ctxObj.appPool);

    const seeded = await seedScaleDataset(ctxObj.adminPool, repo, phase2, phase4, pack, orgId, profile);
    console.error(
      `[${label}] Seeded ${JSON.stringify(seeded.counts)} in ${seeded.seedTotalMs}ms (VACUUM ANALYZE: ${seeded.vacuumAnalyzeMs}ms, migrations: ${pgMeta.migrations_applied}, indexes: ${pgMeta.index_count})`,
    );

    const { app } = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@bench.local',
      replyToDomain: 'inbound.bench.local',
      replySigningSecret: 'bench_scale_reply_secret_32bytes_1',
      portalSigningSecret: 'bench_scale_portal_secret_32bytes_',
      auth: { standaloneToken: 'bench_scale_token', defaultOrgId: orgId },
    });

    ctxObj.server = http.createServer(getRequestListener(app.fetch));
    await new Promise((resolve, reject) => {
      ctxObj.server.once('error', reject);
      ctxObj.server.listen(0, '127.0.0.1', resolve);
    });
    const addr = ctxObj.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind loopback HTTP port');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const headers = {
      authorization: 'Bearer bench_scale_token',
      'x-archway-org-id': orgId,
      'x-archway-actor-id': 'alice',
      'x-archway-role': 'admin',
      'content-type': 'application/json',
    };

    async function obtainDeepStageCursor(sortMode, targetPage) {
      let cursor = null;
      for (let pageNum = 1; pageNum < targetPage; pageNum += 1) {
        const qs = new URLSearchParams({ limit: '25', sort: sortMode });
        if (cursor) qs.set('cursor', cursor);
        const r = await fetch(`${baseUrl}/v1/pipelines/sales/stages/proposal/deals?${qs.toString()}`, { headers });
        if (r.status !== 200) throw new Error(`cursor walk page ${pageNum} (${sortMode}) -> ${r.status}`);
        const body = await r.json();
        if (!body.ok || !body.next_cursor || body.deals?.length !== 25) {
          throw new Error(`cursor walk stopped early at page ${pageNum} (${sortMode}): has_more=${body.has_more}`);
        }
        cursor = body.next_cursor;
      }
      return cursor;
    }

    const proposalCursorAmount = await obtainDeepStageCursor('amount_desc', profile.proposalDealsTargetPage);
    const proposalCursorUpdated = await obtainDeepStageCursor('updated_desc', profile.proposalDealsTargetPage);

    return {
      ...ctxObj,
      repo,
      phase2,
      revenue,
      seeded,
      baseUrl,
      headers,
      proposalCursorAmount,
      proposalCursorUpdated,
      meta: {
        label,
        migrationsApplied: Number(pgMeta.migrations_applied),
        rlsTables: Number(pgMeta.rls_tables),
        indexCount: Number(pgMeta.index_count),
        migrateMs,
        seedTotalMs: seeded.seedTotalMs,
        vacuumAnalyzeMs: seeded.vacuumAnalyzeMs,
        dataset: seeded.counts,
        runtimeRole: roleCheck,
        pgSettings: {
          serverVersion: pgMeta.server_version,
          sharedBuffers: pgMeta.shared_buffers,
          workMem: pgMeta.work_mem,
          effectiveCacheSize: pgMeta.effective_cache_size,
        },
        baselineSelect1Rtt,
      },
    };
  } catch (err) {
    await teardownScenario(ctxObj);
    throw err;
  }
}

async function teardownScenario(env) {
  if (!env) return;
  if (env.server) {
    await new Promise((resolve) => env.server.close(resolve));
  }
  if (env.appPool) {
    await env.appPool.end().catch(() => {});
  }
  if (env.adminPool) {
    await env.adminPool.end().catch(() => {});
  }
  if (env.maintPool) {
    try {
      await env.maintPool.query(`DROP DATABASE IF EXISTS "${env.dbName}" WITH (FORCE)`);
    } catch (err) {
      console.error(`Cleanup warning dropping database ${env.dbName}:`, err instanceof Error ? err.message : String(err));
    }
    try {
      await env.maintPool.query(`DROP ROLE IF EXISTS "${env.appRole}"`);
    } catch (err) {
      console.error(`Cleanup warning dropping role ${env.appRole}:`, err instanceof Error ? err.message : String(err));
    }
    await env.maintPool.end().catch(() => {});
  }
  if (env.tempSqlDir) {
    rmSync(env.tempSqlDir, { recursive: true, force: true });
  }
}

function buildWorkloadSpecs(profile, runs) {
  const openDealsExpected = Math.round(profile.deals * 0.8);
  const quantumSubsExpected = Math.floor(profile.subscriptions / 50);

  return [
    {
      name: 'GET /v1/pipelines/sales/board?stage_limit=25',
      runs,
      makeFn: (env) => async () => {
        const r = await fetch(`${env.baseUrl}/v1/pipelines/sales/board?stage_limit=25`, { headers: env.headers });
        if (r.status !== 200) throw new Error(`status ${r.status}`);
        const body = await r.json();
        const proposalCol = body.columns?.find((c) => c.stage?.slug === 'proposal');
        if (
          !body.ok ||
          body.totals?.dealCount !== profile.deals ||
          !Array.isArray(body.columns) ||
          body.columns.length !== 6 ||
          !proposalCol ||
          proposalCol.hasMore !== true ||
          proposalCol.deals?.length !== 25
        ) {
          throw new Error(`unexpected board payload: dealCount=${body.totals?.dealCount}`);
        }
      },
    },
    {
      name: `GET /v1/pipelines/sales/stages/proposal/deals?limit=25&sort=amount_desc&cursor=page${profile.proposalDealsTargetPage}`,
      runs,
      makeFn: (env) => async () => {
        const qs = new URLSearchParams({ limit: '25', sort: 'amount_desc', cursor: env.proposalCursorAmount });
        const r = await fetch(`${env.baseUrl}/v1/pipelines/sales/stages/proposal/deals?${qs.toString()}`, {
          headers: env.headers,
        });
        if (r.status !== 200) throw new Error(`status ${r.status}`);
        const body = await r.json();
        if (!body.ok || body.deals?.length !== 25 || body.has_more !== true) {
          throw new Error(`unexpected amount_desc stage page: count=${body.deals?.length}, has_more=${body.has_more}`);
        }
      },
    },
    {
      name: `GET /v1/pipelines/sales/stages/proposal/deals?limit=25&sort=updated_desc&cursor=page${profile.proposalDealsTargetPage}`,
      runs,
      makeFn: (env) => async () => {
        const qs = new URLSearchParams({ limit: '25', sort: 'updated_desc', cursor: env.proposalCursorUpdated });
        const r = await fetch(`${env.baseUrl}/v1/pipelines/sales/stages/proposal/deals?${qs.toString()}`, {
          headers: env.headers,
        });
        if (r.status !== 200) throw new Error(`status ${r.status}`);
        const body = await r.json();
        if (!body.ok || body.deals?.length !== 25 || body.has_more !== true) {
          throw new Error(`unexpected updated_desc stage page: count=${body.deals?.length}, has_more=${body.has_more}`);
        }
      },
    },
    {
      name: 'GET /v1/objects/person/records/:hotId/context',
      runs,
      makeFn: (env) => async () => {
        const r = await fetch(`${env.baseUrl}/v1/objects/person/records/${env.seeded.hotPersonId}/context`, {
          headers: env.headers,
        });
        if (r.status !== 200) throw new Error(`status ${r.status}`);
        const body = await r.json();
        if (
          !body.ok ||
          body.record?.id !== env.seeded.hotPersonId ||
          body.activities?.length !== 100 ||
          body.related?.company?.id !== env.seeded.hotCompanyId
        ) {
          throw new Error(`unexpected person context: id=${body.record?.id}, activities=${body.activities?.length}`);
        }
      },
    },
    {
      name: 'GET /v1/today',
      runs,
      makeFn: (env) => async () => {
        const r = await fetch(`${env.baseUrl}/v1/today`, { headers: env.headers });
        if (r.status !== 200) throw new Error(`status ${r.status}`);
        const body = await r.json();
        if (
          !body.ok ||
          body.summary?.openDealsCount !== openDealsExpected ||
          body.recentActivities?.length !== 25 ||
          body.openDeals?.length !== 50
        ) {
          throw new Error(
            `unexpected /v1/today: openDealsCount=${body.summary?.openDealsCount}, recent=${body.recentActivities?.length}`,
          );
        }
      },
    },
    {
      name: 'POST /v1/objects/person/query (LIMIT 50 default sort)',
      runs,
      makeFn: (env) => async () => {
        const r = await fetch(`${env.baseUrl}/v1/objects/person/query`, {
          method: 'POST',
          headers: env.headers,
          body: JSON.stringify({ limit: 50 }),
        });
        if (r.status !== 200) throw new Error(`status ${r.status}`);
        const body = await r.json();
        if (!body.ok || body.rows?.length !== 50 || !body.nextCursor) {
          throw new Error(`unexpected person query: rows=${body.rows?.length}`);
        }
      },
    },
    {
      name: 'POST /v1/objects/workspace_deployment/query (ILIKE contains)',
      runs,
      makeFn: (env) => async () => {
        const r = await fetch(`${env.baseUrl}/v1/objects/workspace_deployment/query`, {
          method: 'POST',
          headers: env.headers,
          body: JSON.stringify({
            filter: { op: 'contains', field: 'deployment_code', value: 'QUANTUM' },
            limit: 50,
          }),
        });
        if (r.status !== 200) throw new Error(`status ${r.status}`);
        const body = await r.json();
        if (!body.ok || body.rows?.length !== quantumSubsExpected) {
          throw new Error(
            `unexpected workspace_deployment ILIKE query: expected ${quantumSubsExpected} rows, got ${body.rows?.length}`,
          );
        }
      },
    },
    {
      name: 'GET /v1/analytics/renewals',
      runs,
      makeFn: (env) => async () => {
        const r = await fetch(`${env.baseUrl}/v1/analytics/renewals`, { headers: env.headers });
        if (r.status !== 200) throw new Error(`status ${r.status}`);
        const body = await r.json();
        if (
          !body.ok ||
          !body.renewals ||
          body.renewals.customer_count <= 0 ||
          body.renewals.source_incomplete !== true
        ) {
          throw new Error(`unexpected renewals payload: customer_count=${body.renewals?.customer_count}`);
        }
      },
    },
    {
      name: 'revenue.getAuthoritativePipelineSummary (5k deals SQL agg)',
      runs,
      makeFn: (env) => async () => {
        const summary = await env.revenue.getAuthoritativePipelineSummary(env.seeded.ctx, {
          pipelineSlug: 'sales',
          status: 'open',
        });
        if (!summary || summary.openDealCount !== openDealsExpected || summary.byCurrency.length === 0) {
          throw new Error(`unexpected pipeline summary: open=${summary?.openDealCount}`);
        }
      },
    },
    {
      name: 'POST /v1/agent/ask/v2 (grounded pipeline summary)',
      runs: Math.min(15, runs),
      makeFn: (env) => async () => {
        const r = await fetch(`${env.baseUrl}/v1/agent/ask/v2`, {
          method: 'POST',
          headers: env.headers,
          body: JSON.stringify({
            question: 'Show open pipeline breakdown across stages',
            route_context: '/pipeline',
            enable_tools: false,
          }),
        });
        if (r.status !== 200) throw new Error(`status ${r.status}`);
        const body = await r.json();
        if (!body.ok || typeof body.answer_markdown !== 'string' || body.answer_markdown.length === 0) {
          throw new Error('unexpected ask/v2 response');
        }
      },
    },
    {
      name: 'POST /v1/search/hybrid (FTS + trigram across 500k activities)',
      runs,
      makeFn: (env) => async () => {
        const r = await fetch(`${env.baseUrl}/v1/search/hybrid`, {
          method: 'POST',
          headers: env.headers,
          body: JSON.stringify({ query: 'QuantumScale', limit: 20 }),
        });
        if (r.status !== 200) throw new Error(`status ${r.status}`);
        const body = await r.json();
        if (!body.ok || !Array.isArray(body.hits) || body.hits.length === 0) {
          throw new Error(`unexpected hybrid search hits: ${body.hits?.length}`);
        }
      },
    },
    {
      name: 'resolvePeopleByEmailIdentities (100 emails vs 25k people)',
      runs,
      makeFn: (env) => async (iter) => {
        const batch = buildMailboxBatch(profile, 10_000 + iter);
        const emails = batch.map((m) => (m.direction === 'inbound' ? m.fromEmail : m.toEmails[0]));
        const resolved = await resolvePeopleByEmailIdentities(env.appPool, env.orgId, emails);
        let matched = 0;
        for (const entry of resolved.values()) {
          if (entry.status === 'resolved') matched += 1;
        }
        if (matched < 80) {
          throw new Error(`expected >= 80 resolved email identities, got ${matched}`);
        }
      },
    },
    {
      name: 'ingestMailboxMessages (100 emails vs 25k people)',
      runs: Math.min(10, runs),
      makeFn: (env) => async (iter) => {
        const batch = buildMailboxBatch(profile, iter + 1);
        const out = await env.phase2.ingestMailboxMessages(env.seeded.ctx, env.seeded.mailboxId, batch);
        if (!out || out.syncedCount !== profile.mailboxBatchSize) {
          throw new Error(`unexpected ingestMailboxMessages count: ${JSON.stringify(out)}`);
        }
      },
    },
  ];
}

async function runExplainPass(env, profile) {
  const capturer = installSqlCapturer(env.appPool);
  const explainResults = [];

  const captureAndExplain = async (explainLabel, focusRelations, triggerFn, pickPred) => {
    const stmts = await capturer.capture(triggerFn);
    const chosen = pickPrimaryQuery(stmts, pickPred);
    const plan = await runExplainAsApp(env.appPool, env.orgId, explainLabel, chosen.text, chosen.values, focusRelations);
    explainResults.push(plan);
  };

  await captureAndExplain(
    'pipeline_board_paginated',
    ['crm_deals', 'crm_companies', 'crm_record_links'],
    async () => {
      const r = await fetch(`${env.baseUrl}/v1/pipelines/sales/board?stage_limit=25`, { headers: env.headers });
      if (r.status !== 200) throw new Error(`capture board -> ${r.status}`);
      await r.json();
    },
    (q) => q.text.includes('stage_currency_totals') && q.text.includes('page_deals'),
  );

  await captureAndExplain(
    'pipeline_stage_deep_cursor_amount_desc',
    ['crm_deals', 'crm_companies', 'crm_record_links'],
    async () => {
      const qs = new URLSearchParams({ limit: '25', sort: 'amount_desc', cursor: env.proposalCursorAmount });
      const r = await fetch(`${env.baseUrl}/v1/pipelines/sales/stages/proposal/deals?${qs.toString()}`, {
        headers: env.headers,
      });
      if (r.status !== 200) throw new Error(`capture amount_desc -> ${r.status}`);
      await r.json();
    },
    (q) => q.text.includes('chosen_stage') && q.text.includes('page_deals'),
  );

  await captureAndExplain(
    'pipeline_stage_deep_cursor_updated_desc',
    ['crm_deals', 'crm_companies', 'crm_record_links'],
    async () => {
      const qs = new URLSearchParams({ limit: '25', sort: 'updated_desc', cursor: env.proposalCursorUpdated });
      const r = await fetch(`${env.baseUrl}/v1/pipelines/sales/stages/proposal/deals?${qs.toString()}`, {
        headers: env.headers,
      });
      if (r.status !== 200) throw new Error(`capture updated_desc -> ${r.status}`);
      await r.json();
    },
    (q) => q.text.includes('chosen_stage') && q.text.includes('page_deals'),
  );

  await captureAndExplain(
    'person_360_context_500k_activities',
    ['crm_people', 'crm_activities', 'crm_deals', 'crm_record_links'],
    async () => {
      const r = await fetch(`${env.baseUrl}/v1/objects/person/records/${env.seeded.hotPersonId}/context`, {
        headers: env.headers,
      });
      if (r.status !== 200) throw new Error(`capture context -> ${r.status}`);
      await r.json();
    },
    (q) => q.text.includes('WITH target_rec AS') && q.text.includes('crm_activities'),
  );

  await captureAndExplain(
    'today_briefing_500k_activities',
    ['crm_deals', 'crm_activities'],
    async () => {
      const r = await fetch(`${env.baseUrl}/v1/today`, { headers: env.headers });
      if (r.status !== 200) throw new Error(`capture today -> ${r.status}`);
      await r.json();
    },
    (q) => q.text.includes('scoped_open_deals') && q.text.includes('recentActivities'),
  );

  await captureAndExplain(
    'person_query_default_sort_25k',
    ['crm_people'],
    async () => {
      const r = await fetch(`${env.baseUrl}/v1/objects/person/query`, {
        method: 'POST',
        headers: env.headers,
        body: JSON.stringify({ limit: 50 }),
      });
      if (r.status !== 200) throw new Error(`capture person query -> ${r.status}`);
      await r.json();
    },
    (q) => q.text.includes('FROM public.crm_people r') && q.text.includes('ORDER BY'),
  );

  await captureAndExplain(
    'workspace_deployment_query_ilike_field_index',
    ['crm_custom_records', 'crm_field_index'],
    async () => {
      const r = await fetch(`${env.baseUrl}/v1/objects/workspace_deployment/query`, {
        method: 'POST',
        headers: env.headers,
        body: JSON.stringify({
          filter: { op: 'contains', field: 'deployment_code', value: 'QUANTUM' },
          limit: 50,
        }),
      });
      if (r.status !== 200) throw new Error(`capture workspace_deployment query -> ${r.status}`);
      await r.json();
    },
    (q) => q.text.includes('crm_field_index') && q.text.includes('ILIKE'),
  );

  await captureAndExplain(
    'renewal_radar_source_data',
    ['crm_companies', 'crm_deals', 'crm_deal_line_items'],
    async () => {
      const r = await fetch(`${env.baseUrl}/v1/analytics/renewals`, { headers: env.headers });
      if (r.status !== 200) throw new Error(`capture renewals -> ${r.status}`);
      await r.json();
    },
    (q) => q.text.includes('crm_deal_line_items') && q.text.includes('crm_companies'),
  );

  await captureAndExplain(
    'authoritative_pipeline_summary_5k',
    ['crm_deals', 'crm_companies'],
    async () => {
      await env.revenue.getAuthoritativePipelineSummary(env.seeded.ctx, { pipelineSlug: 'sales', status: 'open' });
    },
    (q) => q.text.includes('ranked_by_currency') && q.text.includes('crm_deals'),
  );

  await captureAndExplain(
    'hybrid_search_500k_activities',
    ['crm_hybrid_search_candidate_ids', 'crm_deals', 'crm_companies', 'crm_people', 'crm_activities'],
    async () => {
      const r = await fetch(`${env.baseUrl}/v1/search/hybrid`, {
        method: 'POST',
        headers: env.headers,
        body: JSON.stringify({ query: 'QuantumScale', limit: 20 }),
      });
      if (r.status !== 200) throw new Error(`capture hybrid search -> ${r.status}`);
      await r.json();
    },
    (q) => q.text.includes('activity_rows') && q.text.includes('websearch_to_tsquery'),
  );

  if (env.meta.migrationsApplied >= 41) {
    const innerGinPlan = await runExplainAsApp(
      env.adminPool,
      env.orgId,
      'hybrid_search_500k_activities_gin_inner',
      `SELECT 'activity'::text, a.id
       FROM public.crm_activities a
       WHERE a.org_id = $1
         AND (
           pg_catalog.to_tsvector('english', COALESCE(a.summary, '') || ' ' || COALESCE(a.body_text, '')) @@ pg_catalog.to_tsquery('english', $2)
           OR $3::text OPERATOR(public.<%) a.summary
         )
       ORDER BY
         pg_catalog.ts_rank_cd(
           pg_catalog.to_tsvector('english', COALESCE(a.summary, '') || ' ' || COALESCE(a.body_text, '')),
           pg_catalog.websearch_to_tsquery('english', $3)
         ) DESC,
         public.word_similarity($3, a.summary) DESC,
         a.occurred_at DESC
       LIMIT 50`,
      [env.orgId, 'quantumscale', 'QuantumScale'],
      ['crm_activities'],
    );
    explainResults.push(innerGinPlan);
  }

  await captureAndExplain(
    'resolve_email_identities_100_vs_25k',
    ['crm_people', 'crm_contact_email_identities'],
    async () => {
      const batch = buildMailboxBatch(profile, 99_999);
      const emails = batch.map((m) => (m.direction === 'inbound' ? m.fromEmail : m.toEmails[0]));
      await resolvePeopleByEmailIdentities(env.appPool, env.orgId, emails);
    },
    (q) => q.text.includes('emails_json') && q.text.includes('custom_fields'),
  );

  return explainResults;
}

function buildComparisonTable(before, after) {
  const afterByName = new Map(after.workloads.map((w) => [w.name, w]));
  return before.workloads.map((bw) => {
    const aw = afterByName.get(bw.name);
    const p50Speedup = aw && aw.p50Ms > 0 ? Number((bw.p50Ms / aw.p50Ms).toFixed(2)) : null;
    const p95Speedup = aw && aw.p95Ms > 0 ? Number((bw.p95Ms / aw.p95Ms).toFixed(2)) : null;
    return {
      name: bw.name,
      beforeColdMs: bw.coldMs,
      afterColdMs: aw?.coldMs ?? null,
      beforeP50Ms: bw.p50Ms,
      afterP50Ms: aw?.p50Ms ?? null,
      p50SpeedupX: p50Speedup,
      beforeP95Ms: bw.p95Ms,
      afterP95Ms: aw?.p95Ms ?? null,
      p95SpeedupX: p95Speedup,
      beforeP99Ms: bw.p99Ms,
      afterP99Ms: aw?.p99Ms ?? null,
    };
  });
}

async function main() {
  const pack = JSON.parse(readFileSync(PACK_PATH, 'utf8'));
  const cpuInfo = os.cpus();
  const environment = {
    measuredAtUtc: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuCount: cpuInfo.length,
    cpuModel: cpuInfo[0]?.model ?? 'unknown',
    totalMemGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    loadAvgBefore: os.loadavg().map((v) => Number(v.toFixed(2))),
    interleavedCompare: COMPARE_0039,
    adminHost: new URL(ADMIN_BASE_URL).hostname,
    adminPort: Number(new URL(ADMIN_BASE_URL).port || 5432),
  };

  const activeEnvs = [];
  const scenarios = {};

  try {
    if (COMPARE_0039) {
      activeEnvs.push(
        await setupScenario({ label: 'before_0039', maxMigrationNum: 38, profile: PROFILE, pack }),
      );
    }
    activeEnvs.push(
      await setupScenario({ label: 'after_0039', maxMigrationNum: null, profile: PROFILE, pack }),
    );

    const workloadsByLabel = new Map(activeEnvs.map((e) => [e.label, []]));
    const specs = buildWorkloadSpecs(PROFILE, RUNS);

    for (const spec of specs) {
      const results = await measureOpInterleaved(
        spec.name,
        spec.runs,
        activeEnvs.map((env) => ({ label: env.label, fn: spec.makeFn(env) })),
      );
      for (const env of activeEnvs) {
        workloadsByLabel.get(env.label).push(results[env.label]);
      }
    }

    for (const env of activeEnvs) {
      const explainResults = await runExplainPass(env, PROFILE);
      scenarios[env.label] = {
        ...env.meta,
        workloads: workloadsByLabel.get(env.label),
        explainResults,
      };
    }
  } finally {
    for (const env of activeEnvs) {
      await teardownScenario(env);
    }
  }

  environment.loadAvgAfter = os.loadavg().map((v) => Number(v.toFixed(2)));

  const comparison = COMPARE_0039
    ? buildComparisonTable(scenarios.before_0039, scenarios.after_0039)
    : null;

  const report = {
    ok: true,
    scale: PROFILE.name,
    runs: RUNS,
    compare0039: COMPARE_0039,
    environment,
    scenarios,
    comparison,
  };

  const serialized = JSON.stringify(report, null, 2);
  if (JSON_OUT) {
    writeFileSync(JSON_OUT, `${serialized}\n`, 'utf8');
    console.error(`Wrote scale benchmark JSON report to ${JSON_OUT}`);
  }
  console.log(serialized);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
