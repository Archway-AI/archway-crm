import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyCrmMigrations,
  bootstrapWorkspace,
  createCrmPool,
  CrmDomainError,
  CrmPhase4Repository,
  CrmRepository,
  CrmPipelineAdminRepository,
  parseSeedDemoRecordsFlag,
  runWorkspaceBootstrapCli,
  withOrgReadQuery,
} from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const SEED_CLI_PATH = fileURLToPath(new URL('../dist/seed.js', import.meta.url));

describe('parseSeedDemoRecordsFlag', () => {
  it('defaults to false and fails closed on invalid values', () => {
    assert.equal(parseSeedDemoRecordsFlag(undefined), false);
    assert.equal(parseSeedDemoRecordsFlag(''), false);
    assert.equal(parseSeedDemoRecordsFlag('0'), false);
    assert.equal(parseSeedDemoRecordsFlag('false'), false);
    assert.equal(parseSeedDemoRecordsFlag('1'), true);
    assert.equal(parseSeedDemoRecordsFlag('TRUE'), true);
    assert.throws(() => parseSeedDemoRecordsFlag('yes'), /CRM_SEED_DEMO_RECORDS/);
  });
});

describe('bootstrapWorkspace fail-closed demo records guard', () => {
  const unusedPool = {
    async connect() {
      throw new Error('DB pool must not be touched when demo records are requested');
    },
    async query() {
      throw new Error('DB pool must not be touched when demo records are requested');
    },
  };

  it('rejects includeDemoRecords: true and CRM_SEED_DEMO_RECORDS=1 without touching the database', async () => {
    await assert.rejects(
      () => bootstrapWorkspace(unusedPool, { orgId: 'org_fail_closed', includeDemoRecords: true }),
      /packages\/db\/src\/seed\.ts.*node packages\/cli\/dist\/index\.js seed.*up\.sh --seed/i,
    );

    await assert.rejects(
      () =>
        bootstrapWorkspace(unusedPool, {
          orgId: 'org_fail_closed',
          env: { CRM_SEED_DEMO_RECORDS: '1' },
        }),
      /node packages\/cli\/dist\/index\.js seed/i,
    );
  });

  it('rejects unsupported --demo-records flag and CRM_SEED_DEMO_RECORDS=1 in runWorkspaceBootstrapCli', async () => {
    await assert.rejects(
      () =>
        runWorkspaceBootstrapCli(
          ['--database-url', 'postgres://unused:unused@127.0.0.1:5432/unused', '--demo-records'],
          { CRM_SEED_DEMO_RECORDS: '0' },
        ),
      /node packages\/cli\/dist\/index\.js seed/i,
    );

    await assert.rejects(
      () =>
        runWorkspaceBootstrapCli(
          ['--database-url', 'postgres://unused:unused@127.0.0.1:5432/unused'],
          { CRM_SEED_DEMO_RECORDS: '1' },
        ),
      /node packages\/cli\/dist\/index\.js seed/i,
    );
  });
});

describe(
  'Empty production workspace onboarding (live PG18)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const scratch = `crm_empty_onboard_${process.pid}_${Date.now()}`;
    const appPassword = 'crm_empty_onboard_test_password_2027';
    let serverPool;
    let adminPool;
    let appPool;
    let appDbUrl;
    let repo;
    let pipelines;
    let phase4;

    const orgId = 'org_empty_prod';
    const ctx = {
      orgId,
      actorId: 'founder_admin',
      actorKind: 'person',
      sourceKind: 'api',
      role: 'admin',
    };

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      serverPool = createCrmPool(ADMIN_URL);
      await serverPool.query(`CREATE DATABASE ${scratch}`);
      const url = new URL(ADMIN_URL);
      url.pathname = `/${scratch}`;
      adminPool = createCrmPool(url.toString());
      await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
      url.username = scratch;
      url.password = appPassword;
      appDbUrl = url.toString();
      appPool = createCrmPool(appDbUrl);
      repo = new CrmRepository(appPool);
      pipelines = new CrmPipelineAdminRepository(appPool, repo);
      phase4 = new CrmPhase4Repository(appPool, repo);
    });

    after(async () => {
      await appPool?.end();
      await adminPool?.end();
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
      await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
      await serverPool?.end();
    });

    it('bootstraps b2b-core pipeline idempotently with zero demo records so board and imported deals work immediately', async () => {
      // Before bootstrap, a fresh workspace raises NO_PIPELINES (404).
      await assert.rejects(
        () => repo.getPipelineBoard(ctx),
        (err) => err instanceof CrmDomainError && err.status === 404 && err.code === 'NO_PIPELINES',
      );

      // Run 1: empty bootstrap with CRM_SEED_DEMO_RECORDS=0
      const first = await bootstrapWorkspace(appPool, {
        orgId,
        env: { CRM_SEED_DEMO_RECORDS: '0' },
      });
      assert.equal(first.ok, true);
      assert.equal(first.appliedPack, true);
      assert.equal(first.alreadyInitialized, false);
      assert.equal(first.includeDemoRecords, false);
      assert.equal(first.seededDemoRecords, false);
      assert.equal(first.defaultPipelineSlug, 'sales');
      assert.equal(first.pipelineCount, 1);
      assert.ok(first.revision);

      // Run 2: completely idempotent, appends no duplicate config revision
      const second = await bootstrapWorkspace(appPool, {
        orgId,
        env: { CRM_SEED_DEMO_RECORDS: '0' },
      });
      assert.equal(second.ok, true);
      assert.equal(second.appliedPack, false);
      assert.equal(second.alreadyInitialized, true);
      assert.equal(second.revision, first.revision);
      assert.equal(second.defaultPipelineSlug, 'sales');
      assert.equal(second.pipelineCount, 1);

      // Active sales pipeline & stages with configured probabilities exist
      const activePipelines = await pipelines.listPipelines(ctx, { includeArchived: false });
      assert.equal(activePipelines.length, 1);
      const sales = activePipelines[0];
      assert.equal(sales.slug, 'sales');
      assert.equal(sales.is_default, true);
      assert.deepEqual(
        sales.stages.map((s) => [s.slug, s.probability_bps]),
        [
          ['qualification', 1500],
          ['discovery', 3000],
          ['proposal', 6000],
          ['negotiation', 8000],
          ['closed_won', 10000],
          ['closed_lost', 0],
        ],
      );

      // Board succeeds with 6 empty columns (never 404 NO_PIPELINES)
      const emptyBoard = await repo.getPipelineBoard(ctx);
      assert.equal(emptyBoard.pipeline.slug, 'sales');
      assert.equal(emptyBoard.columns.length, 6);
      assert.equal(emptyBoard.totals.dealCount, 0);

      // Zero demo records inserted across all CRM entity tables, and only 1 config revision
      const counts = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT
           (SELECT COUNT(*)::int FROM public.crm_companies) AS companies,
           (SELECT COUNT(*)::int FROM public.crm_people) AS people,
           (SELECT COUNT(*)::int FROM public.crm_deals) AS deals,
           (SELECT COUNT(*)::int FROM public.crm_quotes) AS quotes,
           (SELECT COUNT(*)::int FROM public.crm_activities) AS activities,
           (SELECT COUNT(*)::int FROM public.crm_tasks) AS tasks,
           (SELECT COUNT(*)::int FROM public.crm_cadence_runs) AS cadence_runs,
           (SELECT COUNT(*)::int FROM public.crm_sequence_templates) AS sequence_templates,
           (SELECT COUNT(*)::int FROM public.crm_custom_records) AS custom_records,
           (SELECT COUNT(*)::int FROM public.crm_config_revisions) AS config_revisions,
           (SELECT COUNT(*)::int FROM public.crm_object_definitions WHERE slug = 'workspace_deployment') AS deployment_defs,
           (SELECT COUNT(*)::int FROM public.crm_object_definitions WHERE slug = 'subscription') AS subscription_defs,
           (SELECT COUNT(*)::int FROM public.crm_views) AS views`,
      );
      const row = counts.rows[0];
      assert.equal(row.companies, 0);
      assert.equal(row.people, 0);
      assert.equal(row.deals, 0);
      assert.equal(row.quotes, 0);
      assert.equal(row.activities, 0);
      assert.equal(row.tasks, 0);
      assert.equal(row.cadence_runs, 0);
      assert.equal(row.sequence_templates, 0);
      assert.equal(row.custom_records, 0);
      assert.equal(row.config_revisions, 1);
      assert.equal(row.deployment_defs, 1);
      assert.equal(row.subscription_defs, 0);
      assert.ok(row.views >= 2);

      // Importing a deal into the fresh workspace immediately surfaces it on the sales board
      const migration = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        dealsCsv: [
          'Record ID,Deal Name,Deal Stage,Amount,Currency',
          'hs_1001,Founder First Deal,Proposal,24000,USD',
        ].join('\n'),
      });
      assert.equal(migration.imported.deals, 1);

      const boardAfterImport = await repo.getPipelineBoard(ctx);
      assert.equal(boardAfterImport.totals.dealCount, 1);
      const proposalCol = boardAfterImport.columns.find((c) => c.stage.slug === 'proposal');
      assert.ok(proposalCol);
      assert.equal(proposalCol.deals.length, 1);
      assert.equal(proposalCol.deals[0].title, 'Founder First Deal');
    });

    it('preserves operator custom default pipeline when bootstrap reruns and works via dist/seed.js CLI', async () => {
      // Create a second pipeline and promote it to default; rerunning bootstrap must stay idempotent and not clash with unique default index.
      const customPip = await pipelines.createPipeline(ctx, {
        slug: 'enterprise_direct',
        name: 'Enterprise Direct',
        is_default: true,
        stages: [
          { slug: 'qualify', name: 'Qualify', position: 0, probability_bps: 2000, stage_category: 'open' },
          { slug: 'won', name: 'Won', position: 1, probability_bps: 10000, stage_category: 'won' },
        ],
      });
      assert.equal(customPip.is_default, true);

      const rerun = await bootstrapWorkspace(appPool, {
        orgId,
        includeDemoRecords: false,
      });
      assert.equal(rerun.alreadyInitialized, true);
      assert.equal(rerun.appliedPack, false);
      assert.equal(rerun.defaultPipelineSlug, 'enterprise_direct');
      assert.equal(rerun.pipelineCount, 2);

      // Exercise the exact CLI command deploy/single-host/up.sh runs on a brand new org
      const cliOrg = 'org_cli_empty_up';
      const cliOut1 = JSON.parse(
        execFileSync(
          process.execPath,
          [SEED_CLI_PATH, '--database-url', appDbUrl, '--org', cliOrg],
          {
            encoding: 'utf8',
            cwd: path.resolve(path.dirname(SEED_CLI_PATH), '../../..'),
            env: {
              PATH: process.env.PATH,
              HOME: process.env.HOME,
              CRM_SEED_DEMO_RECORDS: '0',
            },
          },
        ),
      );
      assert.equal(cliOut1.ok, true);
      assert.equal(cliOut1.appliedPack, true);
      assert.equal(cliOut1.defaultPipelineSlug, 'sales');
      assert.equal(cliOut1.seededDemoRecords, false);

      const cliOut2 = JSON.parse(
        execFileSync(
          process.execPath,
          [SEED_CLI_PATH, '--database-url', appDbUrl, '--org', cliOrg],
          {
            encoding: 'utf8',
            cwd: path.resolve(path.dirname(SEED_CLI_PATH), '../../..'),
            env: {
              PATH: process.env.PATH,
              HOME: process.env.HOME,
              CRM_SEED_DEMO_RECORDS: '0',
            },
          },
        ),
      );
      assert.equal(cliOut2.ok, true);
      assert.equal(cliOut2.appliedPack, false);
      assert.equal(cliOut2.alreadyInitialized, true);
      assert.equal(cliOut2.defaultPipelineSlug, 'sales');

      // Requesting demo records fails closed even on an already-initialized workspace
      await assert.rejects(
        () => bootstrapWorkspace(appPool, { orgId, includeDemoRecords: true }),
        /node packages\/cli\/dist\/index\.js seed/i,
      );
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [SEED_CLI_PATH, '--database-url', appDbUrl, '--org', cliOrg],
            {
              encoding: 'utf8',
              cwd: path.resolve(path.dirname(SEED_CLI_PATH), '../../..'),
              env: {
                PATH: process.env.PATH,
                HOME: process.env.HOME,
                CRM_SEED_DEMO_RECORDS: '1',
              },
              stdio: 'pipe',
            },
          ),
        /node packages\/cli\/dist\/index\.js seed/i,
      );
    });
  },
);
