import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, withOrgTx } from '@archwayai/crm-db';
import { CRM_MCP_TOOLS } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const SQL_DIR = new URL('../../../sql/', import.meta.url);
// The number in front of the name may change; the name does not.
const MIGRATION = readdirSync(SQL_DIR).find((f) => f.endsWith('_default_deny_agent_principals.sql'));
const ORG = 'org_legacy_catalog';

describe('default-deny wildcard backfill against the MCP tool catalog', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const scratch = `crm_mig_catalog_${process.pid}_${Date.now()}`;
  let serverPool;
  let pool;

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    pool = createCrmPool(url.toString());
    const earlier = readdirSync(SQL_DIR)
      .filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < MIGRATION)
      .sort();
    for (const file of earlier) await pool.query(readFileSync(new URL(file, SQL_DIR), 'utf8'));
    await withOrgTx(pool, ORG, (client) =>
      client.query(
        `INSERT INTO public.crm_agent_principals
           (org_id, slug, display_name, key_hash, key_prefix, created_by, allowed_tools_json)
         VALUES ($1, 'star', 'star', 'org_legacy_catalog:star', 'acrm_ag', 'seed', '["*"]'::jsonb)`,
        [ORG],
      ),
    );
    await applyCrmMigrations(pool);
  });

  after(async () => {
    await pool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  // One direction only: the migration is frozen, so a tool added later must not fail here.
  // The db suite pins the count, which catches a missing name.
  it('grants a former "*" row only names in the catalog', async () => {
    const { rows } = await withOrgTx(pool, ORG, (client) =>
      client.query(`SELECT allowed_tools_json AS tools FROM public.crm_agent_principals WHERE org_id = $1`, [ORG]),
    );
    const catalog = new Set(CRM_MCP_TOOLS.map((t) => t.name));
    assert.ok(rows[0].tools.length > 0);
    assert.deepEqual(rows[0].tools.filter((name) => !catalog.has(name)), []);
  });
});
