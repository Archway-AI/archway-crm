import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmEnterpriseRepository, withOrgTx } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const ORG = 'org_agent_tools';
const admin = { orgId: ORG, actorId: 'admin_1', actorKind: 'person', sourceKind: 'ui', role: 'admin', teamIds: [] };

describe('agent principal tool allowlist on Postgres 18', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const scratch = `crm_tools_${process.pid}_${Date.now()}`;
  const appPassword = 'crm_agent_tools_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let appPoolB;
  let repo;
  let repoB;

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
    appPool = createCrmPool(url.toString());
    appPoolB = createCrmPool(url.toString());
    repo = new CrmEnterpriseRepository(appPool);
    repoB = new CrmEnterpriseRepository(appPoolB);
  });

  after(async () => {
    await appPoolB?.end();
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  const mint = (slug, extra = {}) => repo.createAgentPrincipal(admin, { slug, display_name: slug, ...extra });
  const toolsAtAuth = async (apiKey) => {
    const auth = await repo.authenticateAgentToken(apiKey);
    assert.equal(auth.ok, true);
    return auth.actor.agentPrincipal.allowedTools;
  };

  it('stores, audits and authenticates an omitted list as no tools', async () => {
    const { principal, api_key } = await mint('omitted');
    assert.deepEqual(principal.allowed_tools_json, []);
    assert.deepEqual(await toolsAtAuth(api_key), []);
    const audit = await withOrgTx(appPool, ORG, (client) =>
      client.query(`SELECT field_changes_json FROM public.crm_audit_events WHERE record_id = $1`, [principal.id]),
    );
    assert.deepEqual(audit.rows[0].field_changes_json.allowed_tools, []);
  });

  it('authenticates exactly the named tools', async () => {
    const { api_key } = await mint('named', { allowed_tools: ['crm_get_record'] });
    assert.deepEqual(await toolsAtAuth(api_key), ['crm_get_record']);
  });

  it('grants no tools when the stored value is malformed, including a partly valid list', async () => {
    // Rows written before the column was constrained.
    await adminPool.query(
      `ALTER TABLE public.crm_agent_principals DROP CONSTRAINT IF EXISTS crm_agent_principals_allowed_tools_check`,
    );
    const malformed = ['{}', '"*"', '"crm_get_record"', 'null', '["*"]', '["crm_*"]', '["crm_get_record", 5]', '["crm_get_record", ""]'];
    for (const [index, stored] of malformed.entries()) {
      const { principal, api_key } = await mint(`malformed_${index}`, { allowed_tools: ['crm_get_record'] });
      await adminPool.query(`UPDATE public.crm_agent_principals SET allowed_tools_json = $2::jsonb WHERE id = $1`, [
        principal.id,
        stored,
      ]);
      assert.deepEqual(await toolsAtAuth(api_key), [], stored);
    }
  });

  it('rejects agent actors on getGovernanceCoreBootstrap (P2-08)', async () => {
    const { api_key } = await mint('gov_blocked');
    const auth = await repo.authenticateAgentToken(api_key);
    assert.equal(auth.ok, true);
    await assert.rejects(
      () => repo.getGovernanceCoreBootstrap(auth.actor),
      (err) => err?.status === 403 && err?.code === 'AGENT_ADMIN_FORBIDDEN',
    );
  });

  it('sees tool revocation, pause, and kill immediately across two independent pools (P1-04)', async () => {
    const { principal, api_key } = await mint('two_pool_agent', { allowed_tools: ['crm_get_record'] });

    // Warm lookup on pool A.
    const warm = await repo.authenticateAgentToken(api_key);
    assert.equal(warm.ok, true);
    assert.deepEqual(warm.actor.agentPrincipal.allowedTools, ['crm_get_record']);

    // Revoke tool on pool B -> pool A immediately sees empty allowlist.
    await repoB.updateAgentPrincipal(admin, principal.id, { allowed_tools: [] });
    const afterRevoke = await repo.authenticateAgentToken(api_key);
    assert.equal(afterRevoke.ok, true);
    assert.deepEqual(afterRevoke.actor.agentPrincipal.allowedTools, []);

    // Pause on pool B -> pool A immediately returns AGENT_PAUSED.
    await repoB.updateAgentPrincipal(admin, principal.id, { status: 'paused' });
    const afterPause = await repo.authenticateAgentToken(api_key);
    assert.equal(afterPause.ok, false);
    assert.equal(afterPause.code, 'AGENT_PAUSED');

    // Reactivate on pool B -> pool A immediately returns ok.
    await repoB.updateAgentPrincipal(admin, principal.id, { status: 'active' });
    const afterResume = await repo.authenticateAgentToken(api_key);
    assert.equal(afterResume.ok, true);

    // Kill switch on pool B -> pool A immediately returns AGENT_KILLED.
    await repoB.killAllAgents(admin, 'two-pool kill test');
    const afterKill = await repo.authenticateAgentToken(api_key);
    assert.equal(afterKill.ok, false);
    assert.equal(afterKill.code, 'AGENT_KILLED');
  });

  it('never lets a concurrent display-name update resurrect revoked tools or killed status (P1-05)', async () => {
    const { principal, api_key } = await mint('race_principal', { allowed_tools: ['crm_get_record', 'crm_get_forecast'] });

    // 1. Deterministic lock-ordered race: hold a row lock that revokes tools and kills the principal,
    //    start an unrelated display_name update on pool A, verify it blocks on FOR UPDATE, commit,
    //    and confirm the display_name edit preserves both the empty allowlist and killed status.
    const holder = await adminPool.connect();
    let pendingRename;
    try {
      await holder.query('BEGIN');
      await holder.query(
        `UPDATE public.crm_agent_principals
         SET allowed_tools_json = '[]'::jsonb, status = 'killed', killed_reason = 'incident-lock', updated_at = now()
         WHERE id = $1`,
        [principal.id],
      );
      pendingRename = repo.updateAgentPrincipal(admin, principal.id, { display_name: 'Renamed During Kill' });

      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i++) {
        await new Promise((done) => setTimeout(done, 20));
        const res = await adminPool.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND usename = $2 AND wait_event_type = 'Lock'`,
          [scratch, scratch],
        );
        waiting = res.rowCount > 0;
      }
      assert.ok(waiting, 'updateAgentPrincipal must wait on SELECT ... FOR UPDATE lock');
      await holder.query('COMMIT');
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
    }

    const updated = await pendingRename;
    assert.equal(updated.display_name, 'Renamed During Kill');
    assert.deepEqual(updated.allowed_tools_json, []);
    assert.equal(updated.status, 'killed');
    assert.equal(updated.killed_reason, 'incident-lock');

    const authAfterLockRace = await repo.authenticateAgentToken(api_key);
    assert.equal(authAfterLockRace.ok, false);
    assert.equal(authAfterLockRace.code, 'AGENT_KILLED');

    // 2. Concurrent Promise.all race between display_name edit, allowlist revocation, and killAllAgents.
    const { principal: raced, api_key: racedKey } = await mint('concurrent_race_agent', {
      allowed_tools: ['crm_get_record'],
    });
    await Promise.all([
      repo.updateAgentPrincipal(admin, raced.id, { display_name: 'Concurrent Rename' }),
      repoB.updateAgentPrincipal(admin, raced.id, { allowed_tools: [] }),
      repoB.killAllAgents(admin, 'concurrent-kill'),
    ]);
    const finalRow = (await repo.listAgentPrincipals(admin)).find((p) => p.id === raced.id);
    assert.equal(finalRow.display_name, 'Concurrent Rename');
    assert.deepEqual(finalRow.allowed_tools_json, []);
    assert.equal(finalRow.status, 'killed');
    const authAfterParallel = await repo.authenticateAgentToken(racedKey);
    assert.equal(authAfterParallel.ok, false);
    assert.equal(authAfterParallel.code, 'AGENT_KILLED');
  });
});
