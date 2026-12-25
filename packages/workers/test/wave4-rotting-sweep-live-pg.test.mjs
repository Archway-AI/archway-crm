import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmPhase2Repository,
  CrmRepository,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { runRottingDealSweep } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const ORG_SMALL = 'org_wave4_rot_small';
const ORG_BIG = 'org_wave4_rot_big';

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
  };
}

describe('Wave 4 runRottingDealSweep O(1) query batching & ordering (Live Postgres 18 + FORCE RLS)', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  const scratch = `crm_wave4_wk_${process.pid}_${Date.now().toString(36)}`;
  const appPassword = 'crm_app_wave4_workers_test_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let counter;
  let repo;
  let phase2;

  const ctxFor = (orgId) => ({
    orgId,
    actorId: 'admin_wave4',
    actorKind: 'person',
    sourceKind: 'api',
    role: 'admin',
  });

  before(async () => {
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });

    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    counter = createQueryCountingPool(appPool);
    repo = new CrmRepository(appPool);
    phase2 = new CrmPhase2Repository(appPool, repo);

    const pack = {
      schema: 'archway.crm.config.v1',
      schema_version: '1',
      pack_slug: 'wave4_rot_pack',
      resources: {
        objects: [],
        relations: [],
        pipelines: [
          {
            slug: 'sales',
            name: 'Sales',
            is_default: true,
            stages: [
              { slug: 'qualification', name: 'Qualification', position: 0, probability_bps: 2500, stage_category: 'open', rotting_days: 7 },
              { slug: 'closed_won', name: 'Closed Won', position: 1, probability_bps: 10000, stage_category: 'won' },
            ],
          },
        ],
        views: [],
        lists: [],
        teams: [],
        mail_transports: [],
      },
    };
    await repo.applyConfigPack(ctxFor(ORG_SMALL), pack, { dryRun: false });
    await repo.applyConfigPack(ctxFor(ORG_BIG), pack, { dryRun: false });
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  async function seedRottingDeals(orgId, count) {
    const created = [];
    for (let i = 0; i < count; i++) {
      // Deliberately insert in non-descending amount order to verify ORDER BY amount_cents DESC
      const amountCents = ((i * 7 + 3) % count + 1) * 100_000;
      const deal = await repo.createRecord(ctxFor(orgId), 'deal', {
        title: `Rotting Deal ${i}`,
        pipeline_slug: 'sales',
        stage_slug: 'qualification',
        amount_cents: amountCents,
        owner_id: `rep_${i % 3}`,
      });
      created.push({ id: String(deal.id), amountCents });
    }
    await withOrgTx(appPool, orgId, async (client) => {
      await client.query(
        `UPDATE public.crm_deals SET stage_entered_at = now() - interval '20 days' WHERE id = ANY($1::uuid[])`,
        [created.map((d) => d.id)],
      );
    });
    return created.sort((a, b) => b.amountCents - a.amountCents);
  }

  it('executes in constant 3 queries for 2 vs 25 rotting deals, preserves amount_cents DESC order, and skips existing tasks idempotently', async () => {
    const smallSorted = await seedRottingDeals(ORG_SMALL, 2);
    const bigSorted = await seedRottingDeals(ORG_BIG, 25);

    const smallEvents = [];
    const depsSmall = {
      pool: counter.pool,
      repo,
      phase2,
      mail: new SandboxMailTransport(),
      mailFrom: 'noreply@archway.example',
      onEvent: async (_orgId, eventName, payload) => {
        smallEvents.push({ eventName, payload });
      },
    };

    counter.reset();
    const outSmall = await runRottingDealSweep(depsSmall, ORG_SMALL);
    const qSmall = counter.count();
    assert.equal(qSmall, 3);
    assert.equal(outSmall.checkedCount, 2);
    assert.equal(outSmall.escalatedCount, 2);
    assert.equal(outSmall.skippedExistingCount, 0);
    assert.equal(outSmall.createdTaskIds.length, 2);
    assert.deepEqual(
      smallEvents.map((e) => e.payload.deal_id),
      smallSorted.map((d) => d.id),
    );

    // Pre-create an open [Rotting SLA] task for 3 of the 25 big deals to verify mixed partitioning
    const preSkippedIds = new Set([bigSorted[0].id, bigSorted[10].id, bigSorted[24].id]);
    for (const dealId of preSkippedIds) {
      await repo.createTask(ctxFor(ORG_BIG), {
        object_slug: 'deal',
        record_id: dealId,
        title: '[Rotting SLA] Pre-existing alert',
        priority: 'high',
      });
    }

    const expectedEscalated = bigSorted.filter((d) => !preSkippedIds.has(d.id));
    const bigEvents = [];
    const depsBig = {
      pool: counter.pool,
      repo,
      phase2,
      mail: new SandboxMailTransport(),
      mailFrom: 'noreply@archway.example',
      onEvent: async (_orgId, eventName, payload) => {
        bigEvents.push({ eventName, payload });
      },
    };

    counter.reset();
    const outBig = await runRottingDealSweep(depsBig, ORG_BIG);
    const qBig = counter.count();
    assert.equal(qBig, 3);
    assert.equal(qBig, qSmall);
    assert.equal(outBig.checkedCount, 25);
    assert.equal(outBig.escalatedCount, 22);
    assert.equal(outBig.skippedExistingCount, 3);
    assert.equal(outBig.createdTaskIds.length, 22);

    // Verify both deps.onEvent order AND createdTaskIds order match amount_cents DESC
    assert.deepEqual(
      bigEvents.map((e) => e.payload.deal_id),
      expectedEscalated.map((d) => d.id),
    );
    const taskRows = await withOrgTx(appPool, ORG_BIG, async (client) => {
      const r = await client.query(
        `SELECT id, record_id FROM public.crm_tasks WHERE id = ANY($1::uuid[])`,
        [outBig.createdTaskIds],
      );
      return r.rows;
    });
    const recordByTaskId = new Map(taskRows.map((r) => [r.id, r.record_id]));
    assert.deepEqual(
      outBig.createdTaskIds.map((tid) => recordByTaskId.get(tid)),
      expectedEscalated.map((d) => d.id),
    );

    // Idempotent second pass: 2 queries (SELECT rotting + SELECT existing), 0 new tasks, 25 skipped
    bigEvents.length = 0;
    counter.reset();
    const outBig2 = await runRottingDealSweep(depsBig, ORG_BIG);
    assert.equal(counter.count(), 2);
    assert.equal(outBig2.checkedCount, 25);
    assert.equal(outBig2.escalatedCount, 0);
    assert.equal(outBig2.skippedExistingCount, 25);
    assert.deepEqual(outBig2.createdTaskIds, []);
    assert.equal(bigEvents.length, 0);
  });
});
