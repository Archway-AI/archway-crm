import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  listSubscriptions,
  withOrgTx,
} from '@archwayai/crm-db';

const CLI = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

function runSeedCli(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH } }, (err, stdout, stderr) => {
      resolve({ code: err?.code ?? 0, stdout, stderr });
    });
  });
}

describe(
  'archway-crm seed b2b-core double-seed idempotency (Live PG18 + FORCE RLS)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const scratch = `crm_cli_seed_idem_${process.pid}_${Date.now()}`;
    const appPassword = 'crm_cli_seed_idem_test_password_2026';
    const portalSecret = 'cli_seed_idem_portal_secret_32bytes_min_2026';
    const orgId = 'org_b2b_seed_idem';
    let serverPool;
    let adminPool;
    let appPool;
    let appUrl;
    let repo;

    const ctx = {
      orgId,
      actorId: 'alice',
      actorKind: 'person',
      sourceKind: 'cli',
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
      appUrl = url.toString();
      appPool = createCrmPool(appUrl);
      repo = new CrmRepository(appPool);
    });

    after(async () => {
      await appPool?.end();
      await adminPool?.end();
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
      await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
      await serverPool?.end();
    });

    it('re-running b2b-core seed twice converges with zero duplicate companies, people, deals, subscriptions, quotes, tasks, activities, links, or portal tokens', async () => {
      const seedArgs = [
        'seed',
        '--database-url',
        appUrl,
        '--org',
        orgId,
        '--pack',
        'b2b-core',
        '--portal-secret',
        portalSecret,
      ];

      const run1 = await runSeedCli(seedArgs);
      assert.equal(run1.code, 0, `First seed failed: ${run1.stderr}`);
      const out1 = JSON.parse(run1.stdout);
      assert.equal(out1.ok, true);
      assert.equal(out1.pack, 'b2b-core');
      assert.equal(out1.idempotent_reused, false);
      assert.equal(out1.seeded.companies, 3);
      assert.equal(out1.seeded.people, 3);
      assert.equal(out1.seeded.deals, 3);
      assert.equal(out1.seeded.deals_created, 3);
      assert.equal(out1.seeded.workspace_deployments, 2);
      assert.equal(out1.seeded.workspace_deployments_created, 2);
      assert.equal(out1.seeded.subscriptions, 2);
      assert.equal(out1.seeded.subscriptions_created, 2);
      assert.equal(out1.seeded.quotes, 1);
      assert.equal(out1.seeded.quotes_created, 1);
      assert.ok(typeof out1.portals.quote_room === 'string' && out1.portals.quote_room.startsWith('/q/'));
      assert.ok(typeof out1.portals.lead_form === 'string' && out1.portals.lead_form.startsWith('/apply/'));
      assert.ok(typeof out1.portals.booking_link === 'string' && out1.portals.booking_link.startsWith('/book/'));

      const run2 = await runSeedCli(seedArgs);
      assert.equal(run2.code, 0, `Second seed failed: ${run2.stderr}`);
      const out2 = JSON.parse(run2.stdout);
      assert.equal(out2.ok, true);
      assert.equal(out2.pack, 'b2b-core');
      assert.equal(out2.idempotent_reused, true);
      assert.equal(out2.seeded.deals_created, 0);
      assert.equal(out2.seeded.workspace_deployments_created, 0);
      assert.equal(out2.seeded.subscriptions_created, 0);
      assert.equal(out2.seeded.quotes_created, 0);
      assert.equal(out2.portals.quote_room, null);
      assert.equal(out2.portals.lead_form, null);
      assert.equal(out2.portals.booking_link, null);

      const companies = (await repo.queryRecords(ctx, 'company', { limit: 50 })).rows;
      assert.deepEqual(
        companies.map((c) => c.domain_norm).sort(),
        ['acmecloud.io', 'meridiandata.dev', 'veridian.ai'],
      );

      const people = (await repo.queryRecords(ctx, 'person', { limit: 50 })).rows;
      assert.deepEqual(
        people.map((p) => p.primary_email_norm).sort(),
        ['devon@meridiandata.dev', 'elena@veridian.ai', 'maya@acmecloud.io'],
      );

      const deployments = (await repo.queryRecords(ctx, 'workspace_deployment', { limit: 50 })).rows;
      assert.deepEqual(
        deployments.map((d) => d.values_json?.deployment_code).sort(),
        ['DEP-2027-001', 'DEP-2027-002'],
      );

      const canonicalSubs = await listSubscriptions(appPool, ctx, { limit: 50 });
      assert.equal(canonicalSubs.total_count, 2);
      assert.deepEqual(
        canonicalSubs.subscriptions.map((s) => s.external_contract_key).sort(),
        ['SUB-2027-001', 'SUB-2027-002'],
      );

      const deals = (await repo.queryRecords(ctx, 'deal', { limit: 50 })).rows;
      assert.equal(deals.length, 3);
      const board = await repo.getPipelineBoard(ctx, 'sales');
      assert.equal(board.totals.dealCount, 3);
      assert.equal(board.columns.flatMap((c) => c.deals).length, 3);

      const counts = await withOrgTx(appPool, orgId, async (client) => {
        const res = await client.query(`
          SELECT
            (SELECT COUNT(*)::int FROM public.crm_quotes) AS quotes,
            (SELECT COUNT(*)::int FROM public.crm_tasks) AS tasks,
            (SELECT COUNT(*)::int FROM public.crm_activities) AS activities,
            (SELECT COUNT(*)::int FROM public.crm_record_links WHERE relation_slug = 'deal_buying_committee') AS links,
            (SELECT COUNT(*)::int FROM public.crm_portal_tokens WHERE revoked_at IS NULL) AS portal_tokens
        `);
        return res.rows[0];
      });
      assert.deepEqual(counts, {
        quotes: 1,
        tasks: 2,
        activities: 3,
        links: 1,
        portal_tokens: 3,
      });
    });
  },
);
