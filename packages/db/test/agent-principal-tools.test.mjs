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
  let repo;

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
    repo = new CrmEnterpriseRepository(appPool);
  });

  after(async () => {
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
});
