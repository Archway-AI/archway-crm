import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, withOrgTx } from '../dist/index.js';
import { CrmV21WorkerRepository } from '../dist/v21-worker-heartbeats.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const summary = (overrides = {}) => ({
  workerVersion: '2.1.0',
  webhooksRetried: 1,
  webhooksDelivered: 2,
  rottingEscalated: 3,
  mailboxesPolled: 4,
  cadencesAdvanced: 5,
  ...overrides,
});

describe('0015 migration structure', () => {
  const read = (name) => readFileSync(new URL(`../../../sql/${name}`, import.meta.url), 'utf8');
  const sql = read('0015_worker_heartbeats_and_org_discovery.sql');

  it('uses the RLS and grant block of 0014 word for word', () => {
    const block = (text) => /DO \$\$\nDECLARE[\s\S]*?END \$\$;/.exec(text)[0].replace(/ARRAY\[[^\]]+\]/, 'ARRAY[]');
    assert.equal(block(sql), block(read('0014_notifications_and_sequences.sql')));
    assert.match(sql, /ARRAY\['crm_worker_heartbeats'\]/);
  });

  it('reads only tables that an earlier migration creates', () => {
    const body = /AS \$\$([\s\S]*?)\$\$;/.exec(sql)[1];
    const tables = [...body.matchAll(/FROM public\.(crm_[a-z_]+)/g)].map((m) => m[1]);
    assert.deepEqual(tables, ['crm_config_revisions', 'crm_deals', 'crm_mailboxes', 'crm_cadence_runs']);
    const earlier = read('0001_init.sql') + read('0003_phase3_cadences.sql');
    for (const table of tables) assert.ok(earlier.includes(`CREATE TABLE IF NOT EXISTS public.${table} (`), table);
  });
});

describe('CrmV21WorkerRepository with a mock pool', () => {
  const mockPool = (respond) => {
    const calls = [];
    const query = async (text, values) => {
      calls.push({ text, values });
      return respond(text, values) ?? { rows: [] };
    };
    return { calls, query, connect: async () => ({ query, release() {} }) };
  };

  it('upserts inside an org transaction and fills in the defaults', async () => {
    const pool = mockPool((text) => (text.includes('INSERT') ? { rows: [{ org_id: 'org_a' }] } : undefined));
    assert.deepEqual(await new CrmV21WorkerRepository(pool).recordHeartbeat('org_a', summary()), { org_id: 'org_a' });
    assert.match(pool.calls[0].text, /^BEGIN; SELECT set_config\('app\.org_id', 'org_a', true\)$/);
    assert.match(pool.calls[1].text, /ON CONFLICT \(org_id\) DO UPDATE/);
    assert.deepEqual(pool.calls[1].values, ['org_a', 'ok', '2.1.0', false, 1, 2, 3, 4, 5, 0, 0, null]);
    assert.equal(pool.calls[2].text, 'COMMIT');
  });

  it('reads in a read-only transaction and returns null when there is no heartbeat', async () => {
    const pool = mockPool(() => undefined);
    assert.equal(await new CrmV21WorkerRepository(pool).getHeartbeat({ orgId: 'org_a' }), null);
    assert.match(pool.calls[0].text, /^BEGIN READ ONLY;/);
  });

  it('merges fallback and discovered orgs, dropping duplicates and invalid ids', async () => {
    const pool = mockPool(() => ({ rows: [{ org_id: 'org_b' }, { org_id: 'org_c' }, { org_id: "bad'id" }] }));
    const repo = new CrmV21WorkerRepository(pool);
    assert.deepEqual(await repo.discoverActiveOrgs(['org_a', 'org_b', 'org_a', '', 'no spaces']), ['org_a', 'org_b', 'org_c']);
    assert.deepEqual(pool.calls[0], { text: 'SELECT org_id FROM public.crm_discover_active_orgs($1)', values: [500] });
  });

  it('sends a limit the function accepts', async () => {
    const pool = mockPool(() => undefined);
    const repo = new CrmV21WorkerRepository(pool);
    for (const max of [0, 2.9, 1e12, Number.NaN]) await repo.discoverActiveOrgs([], max);
    assert.deepEqual(pool.calls.map((c) => c.values[0]), [1, 2, 1000, 500]);
  });

  it('returns the fallback orgs when discovery fails', async () => {
    const pool = mockPool(() => {
      throw Object.assign(new Error('function does not exist'), { code: '42883' });
    });
    assert.deepEqual(await new CrmV21WorkerRepository(pool).discoverActiveOrgs(['org_a', 'org_a', 'org_b']), ['org_a', 'org_b']);
  });
});

describe('CrmV21WorkerRepository on live Postgres 18 under FORCE RLS', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const run = Date.now().toString(36);
  const ORG_A = `org_v21_a_${run}`;
  const ORG_B = `org_v21_b_${run}`;
  const actor = (orgId) => ({ orgId, actorId: 'boss', actorKind: 'person', sourceKind: 'ui', role: 'admin' });
  // node --test runs files in parallel, so this suite gets its own database and login role.
  const scratch = `crm_v21_test_${run}`;
  const appPassword = 'crm_app_v21_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let repo;

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    // Twice, because every deploy replays all migrations.
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    repo = new CrmV21WorkerRepository(appPool);
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('has FORCE RLS', async () => {
    const res = await adminPool.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.crm_worker_heartbeats'::regclass`,
    );
    assert.deepEqual(res.rows, [{ relrowsecurity: true, relforcerowsecurity: true }]);
  });

  it('keeps one row per org, and the next tick clears an old error', async () => {
    const first = await repo.recordHeartbeat(ORG_A, summary({ status: 'error', shadowMode: true, lastError: 'smtp down' }));
    assert.equal(first.status, 'error');
    assert.equal(first.shadow_mode, true);
    assert.equal(first.last_error, 'smtp down');

    const second = await repo.recordHeartbeat(ORG_A, summary({ webhooksRetried: 9 }));
    assert.equal(second.status, 'ok');
    assert.equal(second.webhooks_retried, 9);
    assert.equal(second.last_error, null);
    assert.ok(second.last_tick_at >= first.last_tick_at);
    assert.deepEqual(await repo.getHeartbeat(actor(ORG_A)), second);

    const count = await adminPool.query('SELECT count(*)::int AS n FROM public.crm_worker_heartbeats');
    assert.equal(count.rows[0].n, 1);
  });

  it('rejects an unknown status', async () => {
    await assert.rejects(repo.recordHeartbeat(ORG_A, summary({ status: 'nope' })), { code: '23514' });
  });

  it('keeps tenants apart', async () => {
    assert.equal(await repo.getHeartbeat(actor(ORG_B)), null);
    const visible = await withOrgTx(appPool, ORG_B, (client) => client.query('SELECT * FROM public.crm_worker_heartbeats'));
    assert.equal(visible.rows.length, 0);
    await assert.rejects(
      withOrgTx(appPool, ORG_B, (client) =>
        client.query(`INSERT INTO public.crm_worker_heartbeats (org_id) VALUES ($1)`, [`${ORG_A}_x`]),
      ),
      { code: '42501' },
    );
  });

  it('discovers orgs across tenants only once EXECUTE is granted', async () => {
    for (const org of [ORG_B, ORG_A]) {
      await withOrgTx(appPool, org, (client) =>
        client.query(`INSERT INTO public.crm_deals (org_id, title, stage_slug) VALUES ($1, 'Deal', 'qualification')`, [org]),
      );
    }
    const fn = 'FUNCTION public.crm_discover_active_orgs(integer)';
    await adminPool.query(`REVOKE EXECUTE ON ${fn} FROM ${scratch}`);
    await assert.rejects(appPool.query('SELECT * FROM public.crm_discover_active_orgs()'), { code: '42501' });
    assert.deepEqual(await repo.discoverActiveOrgs(['org_configured']), ['org_configured']);

    await adminPool.query(`GRANT EXECUTE ON ${fn} TO ${scratch}`);
    assert.deepEqual(await repo.discoverActiveOrgs([]), [ORG_A, ORG_B]);
    assert.deepEqual(await repo.discoverActiveOrgs([], 1), [ORG_A]);
    assert.deepEqual(await repo.discoverActiveOrgs([ORG_B, 'org_configured']), [ORG_B, 'org_configured', ORG_A]);
    assert.equal((await appPool.query('SELECT * FROM public.crm_deals')).rows.length, 0);
  });
});
