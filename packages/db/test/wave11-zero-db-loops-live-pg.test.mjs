import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmDealRoomRepository,
  CrmEnterpriseRepository,
  CrmPipelineAdminRepository,
  CrmRepository,
  CrmV24Repository,
  resolveOrderedMigrationFiles,
  withOrgTx,
} from '../dist/index.js';

const SQL_DIR = fileURLToPath(new URL('../../../sql', import.meta.url));
const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const ORG_A = 'org_wave11_a';
const ORG_B = 'org_wave11_b';

const actorFor = (orgId, actorId = 'admin_wave11') => ({
  orgId,
  actorId,
  actorKind: 'person',
  sourceKind: 'api',
  role: 'admin',
});

function createQueryCountingPool(basePool) {
  const queries = [];
  const wrappedClients = new WeakSet();
  const proxy = new Proxy(basePool, {
    get(target, prop, receiver) {
      if (prop === 'connect') {
        return async (...args) => {
          const client = await target.connect(...args);
          if (!wrappedClients.has(client)) {
            wrappedClients.add(client);
            const origQuery = client.query.bind(client);
            client.query = (sql, ...rest) => {
              const text = typeof sql === 'string' ? sql : String(sql?.text ?? '');
              const trimmed = text.trim();
              if (
                !/^BEGIN\b/i.test(trimmed) &&
                !/^COMMIT\b/i.test(trimmed) &&
                !/^ROLLBACK\b/i.test(trimmed)
              ) {
                queries.push(trimmed);
              }
              return origQuery(sql, ...rest);
            };
          }
          return client;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  return {
    pool: proxy,
    reset() {
      queries.length = 0;
    },
    count() {
      return queries.length;
    },
    snapshot() {
      return [...queries];
    },
  };
}

describe('Wave 11 Zero N+1 DB Loops (Live Postgres 18 + FORCE RLS)', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  const scratch = `crm_w11_db_${process.pid}_${Date.now().toString(36)}`;
  const appPassword = 'crm_app_wave11_test_password_2027';
  let serverPool;
  let adminPool;
  let appPool;
  let counter;
  let repo;
  let enterprise;
  let dealRoom;
  let v24;
  let pipelines;

  const ctxA = actorFor(ORG_A, 'admin_a');
  const ctxB = actorFor(ORG_B, 'admin_b');

  before(async () => {
    serverPool = createCrmPool(ADMIN_URL);
    serverPool.on('error', () => {});
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    adminPool.on('error', () => {});
    try {
      await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    } finally {
      await adminPool.end().catch(() => {});
      adminPool = null;
    }

    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    appPool.on('error', () => {});

    counter = createQueryCountingPool(appPool);
    repo = new CrmRepository(counter.pool);
    enterprise = new CrmEnterpriseRepository(counter.pool);
    dealRoom = new CrmDealRoomRepository(counter.pool);
    v24 = new CrmV24Repository(counter.pool);
    pipelines = new CrmPipelineAdminRepository(counter.pool, repo);
  });

  after(async () => {
    await appPool?.end().catch(() => {});
    await adminPool?.end().catch(() => {});
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end().catch(() => {});
  });

  it('applyConfigPack batches all 8 tables in O(1) queries and deduplicates duplicate stage slugs without SQLSTATE 21000', async () => {
    const packV1 = {
      schema: 'archway.crm.config.v1',
      schema_version: '1',
      pack_slug: 'w11_dedupe_pack',
      resources: {
        objects: [
          {
            slug: 'w11_asset',
            singular_name: 'Old Asset',
            plural_name: 'Old Assets',
            kind: 'custom',
            fields: [
              { slug: 'asset_code', label: 'Old Code', field_type: 'text', is_required: false, is_unique: true, is_indexed: true, pii_class: 'none' },
              { slug: 'ref_uuid', label: 'Old Ref', field_type: 'uuid', is_required: false, is_unique: false, is_indexed: true, pii_class: 'none' },
            ],
            validation_rules: [],
          },
          {
            slug: 'w11_multi',
            singular_name: 'Multi Key',
            plural_name: 'Multi Keys',
            kind: 'custom',
            fields: [
              { slug: 'k1', label: 'K1', field_type: 'text', is_required: false, is_unique: true, is_indexed: false, pii_class: 'none' },
              { slug: 'k2', label: 'K2', field_type: 'text', is_required: false, is_unique: true, is_indexed: false, pii_class: 'none' },
            ],
            validation_rules: [],
          },
        ],
        relations: [
          { slug: 'w11_rel', source_object: 'company', target_object: 'w11_asset', cardinality: '1:N', roles: ['old'] },
          { slug: 'w11_rel_2', source_object: 'person', target_object: 'w11_asset', cardinality: 'N:M', roles: ['viewer'] },
        ],
        pipelines: [
          {
            slug: 'sales',
            name: 'Old Sales',
            is_default: true,
            stages: [
              // Duplicate stage slug 'qualification' MUST dedupe last-write-wins without PG SQLSTATE 21000!
              { slug: 'qualification', name: 'Old Qual', position: 0, probability_bps: 1000, stage_category: 'open', rotting_days: 7 },
              { slug: 'qualification', name: 'Qualification', position: 0, probability_bps: 2000, stage_category: 'open', rotting_days: 7 },
              { slug: 'proposal', name: 'Proposal', position: 1, probability_bps: 5000, stage_category: 'open', rotting_days: 7 },
              { slug: 'closed_won', name: 'Closed Won', position: 2, probability_bps: 10000, stage_category: 'won' },
              { slug: 'closed_lost', name: 'Closed Lost', position: 3, probability_bps: 0, stage_category: 'lost' },
            ],
          },
          {
            slug: 'renewals',
            name: 'Renewals',
            is_default: false,
            stages: [
              { slug: 'upcoming', name: 'Upcoming', position: 0, probability_bps: 7000, stage_category: 'open' },
              { slug: 'renewed', name: 'Renewed', position: 1, probability_bps: 10000, stage_category: 'won' },
            ],
          },
        ],
        views: [
          { slug: 'w11_view', name: 'Old View', object_slug: 'deal', view_type: 'table', visibility: 'workspace' },
          { slug: 'w11_view_2', name: 'View 2', object_slug: 'company', view_type: 'table', visibility: 'workspace' },
        ],
        lists: [
          { slug: 'w11_list', name: 'Old List', target_object: 'person' },
          { slug: 'w11_list_2', name: 'List 2', target_object: 'company' },
        ],
        teams: [
          { slug: 'w11_team', name: 'Old Team', territory_filter_ast: { op: 'eq', field: 'industry', value: 'Retail' } },
          { slug: 'w11_team_2', name: 'Team 2', territory_filter_ast: { op: 'gte', field: 'arr_cents', value: 10_000_000 } },
        ],
        mail_transports: [],
      },
    };

    const packV2 = {
      ...packV1,
      resources: {
        ...packV1.resources,
        objects: [
          {
            slug: 'w11_asset',
            singular_name: 'Asset',
            plural_name: 'Assets',
            kind: 'custom',
            fields: [
              { slug: 'asset_code', label: 'Asset Code', field_type: 'text', is_required: false, is_unique: true, is_indexed: true, pii_class: 'none' },
              { slug: 'ref_uuid', label: 'Ref UUID', field_type: 'uuid', is_required: false, is_unique: false, is_indexed: true, pii_class: 'none' },
            ],
            validation_rules: [],
          },
          packV1.resources.objects[1],
        ],
        relations: [
          { slug: 'w11_rel', source_object: 'company', target_object: 'w11_asset', cardinality: 'N:M', roles: ['owner', 'operator'] },
          packV1.resources.relations[1],
        ],
        pipelines: [
          { ...packV1.resources.pipelines[0], name: 'Sales' },
          packV1.resources.pipelines[1],
        ],
        views: [
          { slug: 'w11_view', name: 'Final View', object_slug: 'deal', view_type: 'kanban', visibility: 'team' },
          packV1.resources.views[1],
        ],
        lists: [
          { slug: 'w11_list', name: 'Final List', target_object: 'person' },
          packV1.resources.lists[1],
        ],
        teams: [
          { slug: 'w11_team', name: 'Final Team', territory_filter_ast: { op: 'eq', field: 'industry', value: 'SaaS' } },
          packV1.resources.teams[1],
        ],
      },
    };

    counter.reset();
    const res1 = await repo.applyConfigPack(ctxA, packV1, { dryRun: false });
    assert.equal(res1.applied, true);
    const applyQueriesV1 = counter.snapshot();
    // 1 query per table (8 resource tables) + revision read/write = O(1), independent of N items
    assert.equal(applyQueriesV1.filter((q) => q.includes('INSERT INTO public.crm_object_definitions')).length, 1);
    assert.equal(applyQueriesV1.filter((q) => q.includes('INSERT INTO public.crm_field_definitions')).length, 1);
    assert.equal(applyQueriesV1.filter((q) => q.includes('INSERT INTO public.crm_pipeline_stages')).length, 1);

    const res2 = await repo.applyConfigPack(ctxA, packV2, { dryRun: false });
    assert.equal(res2.applied, true);

    const state = await withOrgTx(appPool, ORG_A, async (client) => {
      const obj = await client.query(`SELECT singular_name FROM public.crm_object_definitions WHERE slug = 'w11_asset'`);
      const fields = await client.query(
        `SELECT f.slug, f.label FROM public.crm_field_definitions f
         JOIN public.crm_object_definitions o ON o.id = f.object_id
         WHERE o.slug = 'w11_asset' ORDER BY f.slug ASC`,
      );
      const rel = await client.query(`SELECT cardinality, role_enum_json FROM public.crm_relation_definitions WHERE slug = 'w11_rel'`);
      const pip = await client.query(`SELECT name FROM public.crm_pipelines WHERE slug = 'sales'`);
      const stages = await client.query(
        `SELECT s.slug, s.name, s.probability_bps FROM public.crm_pipeline_stages s
         JOIN public.crm_pipelines p ON p.id = s.pipeline_id
         WHERE p.slug = 'sales' ORDER BY s.slug ASC`,
      );
      const view = await client.query(`SELECT name, view_type, visibility FROM public.crm_views WHERE slug = 'w11_view'`);
      const list = await client.query(`SELECT name FROM public.crm_lists WHERE slug = 'w11_list'`);
      const team = await client.query(`SELECT name, territory_filter_ast_json FROM public.crm_teams WHERE slug = 'w11_team'`);
      return {
        obj: obj.rows[0],
        fields: fields.rows,
        rel: rel.rows[0],
        pip: pip.rows[0],
        stages: stages.rows,
        view: view.rows[0],
        list: list.rows[0],
        team: team.rows[0],
      };
    });

    assert.equal(state.obj.singular_name, 'Asset');
    assert.deepEqual(state.fields, [
      { slug: 'asset_code', label: 'Asset Code' },
      { slug: 'ref_uuid', label: 'Ref UUID' },
    ]);
    assert.equal(state.rel.cardinality, 'N:M');
    assert.deepEqual(state.rel.role_enum_json, ['owner', 'operator']);
    assert.equal(state.pip.name, 'Sales');
    assert.equal(state.stages.find((s) => s.slug === 'qualification')?.name, 'Qualification');
    assert.equal(state.stages.find((s) => s.slug === 'qualification')?.probability_bps, 2000);
    assert.equal(state.stages.find((s) => s.slug === 'proposal')?.name, 'Proposal');
    assert.equal(state.stages.find((s) => s.slug === 'closed_won')?.probability_bps, 10000);
    assert.deepEqual(state.view, { name: 'Final View', view_type: 'kanban', visibility: 'team' });
    assert.equal(state.list.name, 'Final List');
    assert.equal(state.team.name, 'Final Team');
    assert.deepEqual(state.team.territory_filter_ast_json, { op: 'eq', field: 'industry', value: 'SaaS' });

    // Also bootstrap ORG_B for isolation checks
    await repo.applyConfigPack(ctxB, packV2, { dryRun: false });
  });

  it('runBulkIngestJobTx binary-split bisection isolates poisoned rows accurately for companies, people, deals, and custom objects', async () => {
    // 1. Companies: 6 valid + 2 poisoned (bad currency, bad parent_company_id UUID)
    const companyRows = [
      { domain_norm: 'co1.w11.test', name: 'Co 1', currency: 'USD' },
      { domain_norm: 'co2.w11.test', name: 'Co 2', currency: 'BAD_CUR' },
      { domain_norm: 'co3.w11.test', name: 'Co 3', currency: 'EUR' },
      { domain_norm: 'co4.w11.test', name: 'Co 4', parent_company_id: 'not-a-uuid' },
      { domain_norm: 'co5.w11.test', name: 'Co 5', currency: 'GBP' },
      { domain_norm: 'co6.w11.test', name: 'Co 6' },
      { domain_norm: 'co7.w11.test', name: 'Co 7' },
      { domain_norm: 'co8.w11.test', name: 'Co 8' },
    ];
    const coJob = await repo.createBulkIngestJob(ctxA, 'company', 'domain_norm', companyRows);
    assert.equal(Number(coJob.processed_rows), 6);
    assert.equal(Number(coJob.failed_rows), 2);
    assert.deepEqual(coJob.error_summary_json.map((e) => e.rowIndex), [1, 3]);
    assert.equal(coJob.rowDispositions.filter((d) => d.disposition === 'created').length, 6);
    assert.equal(coJob.rowDispositions.filter((d) => d.disposition === 'rejected').length, 2);

    // 2. People: 5 valid + 2 poisoned (bad company_id UUID, invalid email)
    const personRows = [
      { primary_email_norm: 'p1@w11.test', first_name: 'P1' },
      { primary_email_norm: 'p2@w11.test', first_name: 'P2', company_id: 'bad-uuid' },
      { primary_email_norm: 'not-an-email', first_name: 'BadEmail' },
      { primary_email_norm: 'p3@w11.test', first_name: 'P3', consent_state: 'withdrawn' },
      { primary_email_norm: 'p4@w11.test', first_name: 'P4' },
      { primary_email_norm: 'p5@w11.test', first_name: 'P5' },
      { primary_email_norm: 'p6@w11.test', first_name: 'P6' },
    ];
    const pJob = await repo.createBulkIngestJob(ctxA, 'person', 'primary_email_norm', personRows);
    assert.equal(Number(pJob.processed_rows), 5);
    assert.equal(Number(pJob.failed_rows), 2);
    assert.deepEqual(pJob.error_summary_json.map((e) => e.rowIndex), [1, 2]);

    // 3. Deals (uniqueField = 'none'): 6 valid + 2 poisoned (empty title, unknown stage)
    const dealNoneRows = [
      { title: 'Deal 1', stage_slug: 'qualification', amount_cents: 100_000 },
      { title: '   ', stage_slug: 'qualification', amount_cents: 50_000 },
      { title: 'Deal 2', stage_slug: 'proposal', amount_cents: 200_000 },
      { title: 'Deal 3', stage_slug: 'closed_won', amount_cents: 300_000, close_date: '2026-11-01' },
      { title: 'Deal Bad Stage', stage_slug: 'does_not_exist', amount_cents: 150_000 },
      { title: 'Deal 4', stage_slug: 'proposal', amount_cents: 400_000 },
      { title: 'Deal 5', stage_slug: 'qualification', amount_cents: 500_000 },
      { title: 'Deal 6', stage_slug: 'closed_lost', amount_cents: 600_000 },
    ];
    const dNoneJob = await repo.createBulkIngestJob(ctxA, 'deal', 'none', dealNoneRows);
    assert.equal(Number(dNoneJob.processed_rows), 6);
    assert.equal(Number(dNoneJob.failed_rows), 2);
    assert.deepEqual(dNoneJob.error_summary_json.map((e) => e.rowIndex), [1, 4]);
    assert.equal(dNoneJob.error_summary_json[0].code, 'MISSING_DEAL_TITLE');
    assert.equal(dNoneJob.error_summary_json[1].code, 'INVALID_PIPELINE_STAGE');

    // Verify won_at derived from close_date on bulk import for Deal 3
    const wonDealId = dNoneJob.rowDispositions.find((d) => d.rowIndex === 3)?.recordId;
    const wonDeal = (await repo.getRecord(ctxA, 'deal', wonDealId)).record;
    assert.equal(wonDeal.status, 'won');
    assert.equal(Number(wonDeal.probability_bps), 10000);
    assert.ok(wonDeal.won_at && new Date(wonDeal.won_at).toISOString().startsWith('2026-11-01'));

    // 4. Deals (uniqueField = 'external_id'): seed existing, then mixed create + update + coalesce + 2 poisoned
    const seededDealJob = await repo.createBulkIngestJob(ctxA, 'deal', 'external_id', [
      { external_id: 'ext_d_1', title: 'Seeded Ext Deal', amount_cents: 999_000, currency: 'EUR', stage_slug: 'proposal' },
    ]);
    assert.equal(Number(seededDealJob.processed_rows), 1);

    const dealExtJob = await repo.createBulkIngestJob(ctxA, 'deal', 'external_id', [
      { external_id: 'ext_d_1', title: 'Updated Ext Deal' },
      { external_id: 'ext_d_2', title: 'New Ext Deal 2', amount_cents: 250_000 },
      { external_id: 'ext_d_2', stage_slug: 'proposal' },
      { external_id: 'ext_d_bad', title: 'Bad Stage Ext', stage_slug: 'no_such_stage' },
      { external_id: '', title: 'Missing Ext ID' },
      { external_id: 'ext_d_3', title: 'New Ext Deal 3', amount_cents: 350_000 },
    ]);
    assert.equal(Number(dealExtJob.processed_rows), 4);
    assert.equal(Number(dealExtJob.failed_rows), 2);
    assert.deepEqual(dealExtJob.error_summary_json.map((e) => e.rowIndex), [3, 4]);
    assert.equal(dealExtJob.rowDispositions[0].disposition, 'updated');
    assert.equal(dealExtJob.rowDispositions[1].disposition, 'created');
    assert.equal(dealExtJob.rowDispositions[2].disposition, 'consolidated_duplicate');

    const updatedExt = (await repo.getRecord(ctxA, 'deal', dealExtJob.rowDispositions[0].recordId)).record;
    assert.equal(updatedExt.title, 'Updated Ext Deal');
    assert.equal(Number(updatedExt.amount_cents), 999_000);
    assert.equal(updatedExt.currency, 'EUR');
    assert.equal(updatedExt.stage_slug, 'proposal');

    // 5. Single-unique custom object: 5 valid + 1 poisoned (invalid indexed uuid value)
    const customJob = await repo.createBulkIngestJob(ctxA, 'w11_asset', 'asset_code', [
      { asset_code: 'A-1', display_name: 'Asset 1', ref_uuid: '00000000-0000-4000-8000-000000000001' },
      { asset_code: 'A-2', display_name: 'Asset 2', ref_uuid: 'not-a-valid-uuid' },
      { asset_code: 'A-3', display_name: 'Asset 3', ref_uuid: '00000000-0000-4000-8000-000000000003' },
      { asset_code: 'A-4', display_name: 'Asset 4', ref_uuid: '00000000-0000-4000-8000-000000000004' },
      { asset_code: 'A-5', display_name: 'Asset 5', ref_uuid: '00000000-0000-4000-8000-000000000005' },
      { asset_code: 'A-6', display_name: 'Asset 6', ref_uuid: '00000000-0000-4000-8000-000000000006' },
    ]);
    assert.equal(Number(customJob.processed_rows), 5);
    assert.equal(Number(customJob.failed_rows), 1);
    assert.deepEqual(customJob.error_summary_json.map((e) => e.rowIndex), [1]);

    // 6. Multi-unique custom object: 4 valid + 1 secondary-unique collision isolated via bisection
    const multiJob = await repo.createBulkIngestJob(ctxA, 'w11_multi', 'k1', [
      { k1: 'm1', k2: 'sec-shared', display_name: 'M1' },
      { k1: 'm2', k2: 'sec-2', display_name: 'M2' },
      { k1: 'm3', k2: 'sec-shared', display_name: 'M3 Colliding' },
      { k1: 'm4', k2: 'sec-4', display_name: 'M4' },
      { k1: 'm5', k2: 'sec-5', display_name: 'M5' },
    ]);
    assert.equal(Number(multiJob.processed_rows), 4);
    assert.equal(Number(multiJob.failed_rows), 1);
    assert.deepEqual(multiJob.error_summary_json.map((e) => e.rowIndex), [2]);

    // 7. Unsupported object / field rejects cleanly with zero DB loop
    const badObjJob = await repo.createBulkIngestJob(ctxA, 'no_such_object', 'slug', [{ slug: 'x' }, { slug: 'y' }]);
    assert.equal(Number(badObjJob.processed_rows), 0);
    assert.equal(Number(badObjJob.failed_rows), 2);
    assert.deepEqual(badObjJob.error_summary_json.map((e) => e.code), ['OBJECT_NOT_FOUND', 'OBJECT_NOT_FOUND']);
  });

  it('bisectChunkTx 1-row partial updates omitting already-stored required custom fields succeed on both company and custom objects (matching 2-row CSV behavior)', async () => {
    const reqPack = {
      schema: 'archway.crm.config.v1',
      schema_version: '1',
      pack_slug: 'w11_required_partial_pack',
      resources: {
        objects: [
          {
            slug: 'company',
            singular_name: 'Company',
            plural_name: 'Companies',
            kind: 'standard',
            fields: [
              { slug: 'account_tier', label: 'Account Tier', field_type: 'text', is_required: true, is_unique: false, is_indexed: false, pii_class: 'none' },
            ],
            validation_rules: [],
          },
          {
            slug: 'w11_req_asset',
            singular_name: 'Required Asset',
            plural_name: 'Required Assets',
            kind: 'custom',
            fields: [
              { slug: 'asset_code', label: 'Asset Code', field_type: 'text', is_required: true, is_unique: true, is_indexed: true, pii_class: 'none' },
              { slug: 'owner_region', label: 'Owner Region', field_type: 'text', is_required: true, is_unique: false, is_indexed: false, pii_class: 'none' },
            ],
            validation_rules: [],
          },
        ],
        relations: [],
        pipelines: [],
        views: [],
        lists: [],
        teams: [],
        mail_transports: [],
      },
    };
    const applied = await repo.applyConfigPack(ctxB, reqPack, { dryRun: false });
    assert.equal(applied.applied, true);

    // 1. Company with is_required: true custom field (`account_tier`)
    const seedCos = await repo.createBulkIngestJob(ctxB, 'company', 'domain_norm', [
      { domain_norm: 'req1.w11.test', name: 'Req Co 1', custom_fields: { account_tier: 'enterprise' } },
      { domain_norm: 'req2.w11.test', name: 'Req Co 2', custom_fields: { account_tier: 'mid_market' } },
    ]);
    assert.equal(Number(seedCos.processed_rows), 2);
    assert.equal(Number(seedCos.failed_rows), 0);

    // 1-row partial update omitting account_tier MUST fall back to upsertByUniqueFieldTx and succeed
    const oneRowCoUpdate = await repo.createBulkIngestJob(ctxB, 'company', 'domain_norm', [
      { domain_norm: 'req1.w11.test', name: 'Req Co 1 Patched' },
    ]);
    assert.equal(Number(oneRowCoUpdate.processed_rows), 1);
    assert.equal(Number(oneRowCoUpdate.failed_rows), 0);
    assert.equal(oneRowCoUpdate.rowDispositions[0]?.disposition, 'updated');
    const co1 = (await repo.getRecord(ctxB, 'company', oneRowCoUpdate.rowDispositions[0].recordId)).record;
    assert.equal(co1.name, 'Req Co 1 Patched');
    assert.equal(co1.custom_fields?.account_tier, 'enterprise');

    // Matches 2-row CSV partial update behavior
    const twoRowCoUpdate = await repo.createBulkIngestJob(ctxB, 'company', 'domain_norm', [
      { domain_norm: 'req1.w11.test', industry: 'SaaS' },
      { domain_norm: 'req2.w11.test', industry: 'Fintech' },
    ]);
    assert.equal(Number(twoRowCoUpdate.processed_rows), 2);
    assert.equal(Number(twoRowCoUpdate.failed_rows), 0);

    // A 1-row NEW company missing the required custom field must still fail validation
    const missingReqCo = await repo.createBulkIngestJob(ctxB, 'company', 'domain_norm', [
      { domain_norm: 'req-missing.w11.test', name: 'Missing Required Field' },
    ]);
    assert.equal(Number(missingReqCo.processed_rows), 0);
    assert.equal(Number(missingReqCo.failed_rows), 1);
    assert.equal(missingReqCo.error_summary_json[0]?.code, 'VALIDATION_OR_STAGE_GATE_FAILED');

    // 2. Custom object with is_required: true custom field (`owner_region`)
    const seedCustom = await repo.createBulkIngestJob(ctxB, 'w11_req_asset', 'asset_code', [
      { asset_code: 'REQ-1', owner_region: 'NA', display_name: 'Req Asset 1' },
      { asset_code: 'REQ-2', owner_region: 'EMEA', display_name: 'Req Asset 2' },
    ]);
    assert.equal(Number(seedCustom.processed_rows), 2);
    assert.equal(Number(seedCustom.failed_rows), 0);

    // 1-row partial update omitting owner_region MUST fall back to upsertByUniqueFieldTx and succeed
    const oneRowCustomUpdate = await repo.createBulkIngestJob(ctxB, 'w11_req_asset', 'asset_code', [
      { asset_code: 'REQ-1', display_name: 'Req Asset 1 Patched' },
    ]);
    assert.equal(Number(oneRowCustomUpdate.processed_rows), 1);
    assert.equal(Number(oneRowCustomUpdate.failed_rows), 0);
    assert.equal(oneRowCustomUpdate.rowDispositions[0]?.disposition, 'updated');
    const asset1 = (await repo.getRecord(ctxB, 'w11_req_asset', oneRowCustomUpdate.rowDispositions[0].recordId)).record;
    assert.equal(asset1.display_name, 'Req Asset 1 Patched');
    assert.equal(asset1.values_json?.owner_region, 'NA');

    // Matches 2-row CSV partial update behavior
    const twoRowCustomUpdate = await repo.createBulkIngestJob(ctxB, 'w11_req_asset', 'asset_code', [
      { asset_code: 'REQ-1', display_name: 'Req Asset 1 Twice' },
      { asset_code: 'REQ-2', display_name: 'Req Asset 2 Twice' },
    ]);
    assert.equal(Number(twoRowCustomUpdate.processed_rows), 2);
    assert.equal(Number(twoRowCustomUpdate.failed_rows), 0);

    // A 1-row NEW custom record missing owner_region must still fail validation
    const missingReqCustom = await repo.createBulkIngestJob(ctxB, 'w11_req_asset', 'asset_code', [
      { asset_code: 'REQ-MISSING', display_name: 'Missing Required Region' },
    ]);
    assert.equal(Number(missingReqCustom.processed_rows), 0);
    assert.equal(Number(missingReqCustom.failed_rows), 1);
    assert.equal(missingReqCustom.error_summary_json[0]?.code, 'VALIDATION_OR_STAGE_GATE_FAILED');
  });

  it('dispatchWebhookEvent & killAllAgents batch in O(1) queries with exact delivery and audit semantics', async () => {
    const masterSecret = 'w11-webhook-master-secret-test-2027';
    const subConfigs = [
      { name: 'ok-1', url: 'https://hooks.example.test/ok-1', events: ['deal.updated'], maxRetries: 3 },
      { name: 'ok-2', url: 'https://hooks.example.test/ok-2', events: ['deal.*'], maxRetries: 3 },
      { name: 'retry-500', url: 'https://hooks.example.test/retry', events: ['deal.updated'], maxRetries: 3 },
      { name: 'dl-302', url: 'https://hooks.example.test/redir', events: ['deal.updated'], maxRetries: 3 },
      { name: 'dl-500-once', url: 'https://hooks.example.test/fail-once', events: ['deal.updated'], maxRetries: 1 },
      { name: 'other-event', url: 'https://hooks.example.test/other', events: ['person.created'], maxRetries: 3 },
    ];
    for (const sc of subConfigs) {
      await enterprise.createWebhookSubscription(
        ctxA,
        { name: sc.name, target_url: sc.url, event_types: sc.events, max_retries: sc.maxRetries },
        masterSecret,
      );
    }

    const seenDeliveryHeaders = new Map();
    const fakeFetch = async (url, init) => {
      const u = String(url);
      seenDeliveryHeaders.set(u, init.headers['x-archway-delivery-id']);
      if (u.endsWith('/redir')) return new Response(null, { status: 302, headers: { location: 'https://other.test' } });
      if (u.endsWith('/retry') || u.endsWith('/fail-once')) return new Response('err', { status: 500 });
      return new Response('ok', { status: 200 });
    };

    counter.reset();
    const dispatchRes = await enterprise.dispatchWebhookEvent(
      ORG_A,
      {
        event_id: 'evt_w11_wh_1',
        org_id: ORG_A,
        event_name: 'deal.updated',
        occurred_at: '2027-01-01T12:00:00.000Z',
        properties: { deal_id: 'd-1' },
      },
      masterSecret,
      { fetchImpl: fakeFetch },
    );
    const whQueries = counter.count();
    assert.deepEqual(dispatchRes, { dispatched: 5, delivered: 2, retrying: 1, deadLettered: 2 });
    // Exactly 3 SQL statements: 1 SELECT subs + 1 batch INSERT pending + 1 batch UPDATE outcomes
    assert.equal(whQueries, 3);

    const deliveries = await enterprise.listWebhookDeliveries(ctxA, { limit: 20 });
    assert.equal(deliveries.length, 5);
    const byTarget = new Map(deliveries.map((d) => [d.target_url, d]));
    assert.equal(byTarget.get('https://hooks.example.test/ok-1').status, 'delivered');
    assert.ok(byTarget.get('https://hooks.example.test/ok-1').delivered_at);
    assert.equal(byTarget.get('https://hooks.example.test/ok-1').id, seenDeliveryHeaders.get('https://hooks.example.test/ok-1'));
    assert.equal(byTarget.get('https://hooks.example.test/retry').status, 'retrying');
    assert.equal(byTarget.get('https://hooks.example.test/retry').http_status, 500);
    assert.equal(byTarget.get('https://hooks.example.test/redir').status, 'dead_letter');
    assert.match(byTarget.get('https://hooks.example.test/redir').last_error, /REDIRECT_BLOCKED/);
    assert.equal(byTarget.get('https://hooks.example.test/fail-once').status, 'dead_letter');

    // killAllAgents: 4 agents killed + audited in ONE single CTE query
    for (const slug of ['agent_alpha', 'agent_beta', 'agent_gamma', 'agent_delta']) {
      await enterprise.createAgentPrincipal(ctxA, {
        slug,
        display_name: slug,
        role: 'rep',
        agent_profile: 'sdr',
        autonomy_rung: 'human_approved',
        allowed_tools: ['crm.read'],
      });
    }
    counter.reset();
    const killed = await enterprise.killAllAgents(ctxA, 'w11_emergency_stop');
    assert.equal(counter.count(), 1);
    assert.equal(killed.killed_count, 4);
    assert.deepEqual([...killed.killed_slugs].sort(), ['agent_alpha', 'agent_beta', 'agent_delta', 'agent_gamma']);
    assert.equal(killed.reason, 'w11_emergency_stop');

    const auditRows = await withOrgTx(appPool, ORG_A, async (client) => {
      const r = await client.query(
        `SELECT field_changes_json FROM public.crm_audit_events
         WHERE object_slug = 'agent_principal' AND action = 'kill_switch'
         ORDER BY field_changes_json->>'slug' ASC`,
      );
      return r.rows.map((x) => x.field_changes_json);
    });
    assert.deepEqual(auditRows, [
      { slug: 'agent_alpha', reason: 'w11_emergency_stop' },
      { slug: 'agent_beta', reason: 'w11_emergency_stop' },
      { slug: 'agent_delta', reason: 'w11_emergency_stop' },
      { slug: 'agent_gamma', reason: 'w11_emergency_stop' },
    ]);
  });

  it('setQuoteSigners, upsertTeam, routeInboundLead, createPipeline, updateStage, and replaceStages batch in O(1) queries', async () => {
    // 1. setQuoteSigners (4 signers in 1 INSERT UNNEST, then clear to [])
    const deal = await repo.createRecord(ctxA, 'deal', {
      title: 'Signer Test Deal',
      pipeline_slug: 'sales',
      stage_slug: 'qualification',
      amount_cents: 100_000,
    });
    const quote = await repo.createQuote(ctxA, String(deal.id), {
      title: 'W11 Quote',
      currency: 'USD',
      line_items: [{ name: 'Seat', quantity: 1, unit_price_cents: 100_000 }],
    });
    counter.reset();
    const signers = await dealRoom.setQuoteSigners(ctxA, String(quote.quote.id), [
      { signer_role: 'business', signer_name: 'Alice', signer_email: 'alice@buyer.test', signing_order: 1 },
      { signer_role: 'legal', signer_name: 'Bob', signer_email: 'bob@buyer.test', signing_order: 2 },
      { signer_role: 'finance', signer_name: 'Cara', signer_email: 'cara@buyer.test', signing_order: 3 },
      { signer_role: 'executive', signer_name: 'Dan', signer_email: 'dan@buyer.test', signing_order: 4 },
    ]);
    assert.equal(signers.length, 4);
    assert.deepEqual(signers.map((s) => s.signer_email), [
      'alice@buyer.test',
      'bob@buyer.test',
      'cara@buyer.test',
      'dan@buyer.test',
    ]);
    const signerInsertQueries = counter.snapshot().filter((q) => q.includes('INSERT INTO public.crm_quote_signers'));
    assert.equal(signerInsertQueries.length, 1);

    const cleared = await dealRoom.setQuoteSigners(ctxA, String(quote.quote.id), []);
    assert.equal(cleared.length, 0);

    // 2. upsertTeam dedups duplicate user_id last-write-wins + routeInboundLead folds member_ids into crm_teams query
    counter.reset();
    const team = await v24.upsertTeam(ctxA, {
      slug: 'w11_team',
      name: 'Final Team',
      members: [
        { user_id: 'rep_a', member_role: 'member' },
        { user_id: 'rep_b', member_role: 'lead' },
        { user_id: 'rep_c', member_role: 'member' },
        { user_id: 'rep_a', member_role: 'manager' },
      ],
    });
    assert.deepEqual(team.members, [
      { user_id: 'rep_a', member_role: 'manager' },
      { user_id: 'rep_b', member_role: 'lead' },
      { user_id: 'rep_c', member_role: 'member' },
    ]);
    const memberInserts = counter.snapshot().filter((q) => q.includes('INSERT INTO public.crm_team_members'));
    assert.equal(memberInserts.length, 1);

    counter.reset();
    const routed = await repo.routeInboundLead(ctxA, {
      email: 'inbound@saasprospect.test',
      first_name: 'Sam',
      company_name: 'SaaS Prospect Inc',
      industry: 'SaaS',
    });
    assert.equal(routed.routingReason, 'territory:w11_team');
    assert.ok(['rep_a', 'rep_b', 'rep_c'].includes(routed.assignedOwnerId));
    const separateMemberQueries = counter.snapshot().filter((q) =>
      /^SELECT user_id FROM public\.crm_team_members\b/i.test(q),
    );
    assert.equal(separateMemberQueries.length, 0);

    // 3. createPipeline, updateStage, and replaceStages (migrating deals across multiple removed stages)
    counter.reset();
    const createdPip = await pipelines.createPipeline(ctxA, {
      slug: 'enterprise_w11',
      name: 'Enterprise W11',
      currency: 'USD',
      is_default: false,
      stages: [
        { slug: 's0', name: 'Stage 0', position: 0, probability_bps: 1000, stage_category: 'open' },
        { slug: 's1', name: 'Stage 1', position: 1, probability_bps: 3000, stage_category: 'open' },
        { slug: 's2', name: 'Stage 2', position: 2, probability_bps: 6000, stage_category: 'open' },
        { slug: 's3', name: 'Stage 3', position: 3, probability_bps: 8000, stage_category: 'open' },
        { slug: 'won', name: 'Won', position: 4, probability_bps: 10000, stage_category: 'won' },
      ],
    });
    assert.equal(createdPip.stages.length, 5);
    assert.equal(
      counter.snapshot().filter((q) => q.includes('INSERT INTO public.crm_pipeline_stages')).length,
      1,
    );

    counter.reset();
    const reordered = await pipelines.updateStage(ctxA, 'enterprise_w11', 's3', { position: 0 });
    assert.deepEqual(reordered.pipeline.stages.map((s) => s.slug), ['s3', 's0', 's1', 's2', 'won']);
    assert.equal(
      counter.snapshot().filter((q) => q.includes('UPDATE public.crm_pipeline_stages')).length,
      3, // 1 batch UNNEST reorder UPDATE + 1 field patch UPDATE + 1 normalizeStagePositionsTx CTE (O(1) regardless of stage count)
    );

    // Seed deals across s1 (2 open) and s2 (1 open + 1 already-lost)
    const dS1a = await repo.createRecord(ctxA, 'deal', { title: 'S1 A', pipeline_slug: 'enterprise_w11', stage_slug: 's1', amount_cents: 10_000 });
    const dS1b = await repo.createRecord(ctxA, 'deal', { title: 'S1 B', pipeline_slug: 'enterprise_w11', stage_slug: 's1', amount_cents: 20_000 });
    const dS2open = await repo.createRecord(ctxA, 'deal', { title: 'S2 Open', pipeline_slug: 'enterprise_w11', stage_slug: 's2', amount_cents: 30_000 });
    const dS2lost = await repo.createRecord(ctxA, 'deal', { title: 'S2 Lost', pipeline_slug: 'enterprise_w11', stage_slug: 's2', status: 'lost', amount_cents: 40_000 });

    counter.reset();
    const replaced = await pipelines.replaceStages(ctxA, 'enterprise_w11', {
      stages: [
        { slug: 's3', name: 'Stage 3', position: 0, probability_bps: 8000, stage_category: 'open' },
        { slug: 's0', name: 'Stage 0 Updated', position: 1, probability_bps: 1500, stage_category: 'open' },
        { slug: 's_new', name: 'New Stage', position: 2, probability_bps: 4500, stage_category: 'open' },
        { slug: 'won', name: 'Won', position: 3, probability_bps: 10000, stage_category: 'won' },
      ],
      migrate_removed_to: { s1: 's0', s2: 'won' },
    });
    assert.equal(replaced.migrated_deals, 4);
    assert.deepEqual([...replaced.removed_stages].sort(), ['s1', 's2']);
    assert.deepEqual(replaced.pipeline.stages.map((s) => s.slug), ['s3', 's0', 's_new', 'won']);

    const repQueries = counter.snapshot();
    assert.equal(repQueries.filter((q) => q.includes('UPDATE public.crm_deals')).length, 1);
    assert.equal(repQueries.filter((q) => q.includes('DELETE FROM public.crm_pipeline_stages')).length, 1);
    assert.equal(repQueries.filter((q) => q.includes('INSERT INTO public.crm_pipeline_stages')).length, 1);

    const afterS1a = (await repo.getRecord(ctxA, 'deal', String(dS1a.id))).record;
    const afterS1b = (await repo.getRecord(ctxA, 'deal', String(dS1b.id))).record;
    const afterS2open = (await repo.getRecord(ctxA, 'deal', String(dS2open.id))).record;
    const afterS2lost = (await repo.getRecord(ctxA, 'deal', String(dS2lost.id))).record;
    assert.equal(afterS1a.stage_slug, 's0');
    assert.equal(Number(afterS1a.probability_bps), 1500);
    assert.equal(afterS1b.stage_slug, 's0');
    assert.equal(afterS2open.stage_slug, 'won');
    assert.equal(afterS2open.status, 'won');
    assert.ok(afterS2open.won_at);
    assert.equal(afterS2lost.stage_slug, 'won');
    assert.equal(afterS2lost.status, 'lost');
    assert.equal(afterS2lost.won_at, null);
  });

  it('pool.ts batch-records migrations and probes pre-ledger adopted prefix in a single VALUES query', async () => {
    const migScratch = `crm_w11_mig_${process.pid}_${Date.now().toString(36)}`;
    let migAdminPool;
    try {
      await serverPool.query(`CREATE DATABASE ${migScratch}`);
      const url = new URL(ADMIN_URL);
      url.pathname = `/${migScratch}`;
      migAdminPool = createCrmPool(url.toString());
      migAdminPool.on('error', () => {});

      // Seed a realistic pre-ledger database (0001..0023 applied without crm_schema_migrations)
      const allFiles = resolveOrderedMigrationFiles(SQL_DIR);
      const preLedgerFiles = readdirSync(SQL_DIR)
        .filter((f) => /^\d{4}_.+\.sql$/.test(f) && Number(f.slice(0, 4)) <= 23)
        .sort();
      assert.equal(preLedgerFiles.length, 23);
      for (const file of preLedgerFiles) {
        await migAdminPool.query(readFileSync(path.join(SQL_DIR, file), 'utf8'));
      }

      // Now run applyCrmMigrations: probePreLedgerAdoptedPrefix MUST adopt 0001..0023 in ONE VALUES query
      // and batch-insert them with UNNEST, then apply 0024..latest cleanly.
      const migCounter = createQueryCountingPool(migAdminPool);
      await applyCrmMigrations(migCounter.pool);

      const valuesProbes = migCounter.snapshot().filter((q) => q.includes('SELECT idx, applied FROM (VALUES'));
      assert.equal(valuesProbes.length, 1);
      const unnestRecords = migCounter.snapshot().filter((q) =>
        q.includes('INSERT INTO public.crm_schema_migrations') && q.includes('unnest('),
      );
      assert.ok(unnestRecords.length >= 1);
      const recordedRes = await migAdminPool.query(`SELECT COUNT(*)::int AS cnt FROM public.crm_schema_migrations`);
      assert.equal(recordedRes.rows[0].cnt, allFiles.length);
    } finally {
      await migAdminPool?.end().catch(() => {});
      await serverPool.query(`DROP DATABASE IF EXISTS ${migScratch} WITH (FORCE)`);
    }
  });
});
