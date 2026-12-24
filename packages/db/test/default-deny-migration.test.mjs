import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, withOrgTx } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const SQL_DIR = new URL('../../../sql/', import.meta.url);
// The number in front of the name may change; the name does not.
const MIGRATION = readdirSync(SQL_DIR).find((f) => f.endsWith('_default_deny_agent_principals.sql'));
const ORGS = ['org_legacy_a', 'org_legacy_b'];
const PASSWORD = 'crm_default_deny_migration_password_2026';

const GET_TOOLS = [
  'crm_get_360_context',
  'crm_get_estate_signals',
  'crm_get_forecast',
  'crm_get_meeting_brief',
  'crm_get_pipeline_board',
  'crm_get_record',
  'crm_get_record_history',
  'crm_get_relationships',
  'crm_get_revenue_report',
  'crm_get_today_briefing',
  'crm_get_transcript_webhook_config',
  'crm_get_worker_status',
  'crm_get_workspace_policy',
];

// The old API took 50 entries of any text, so a wildcard could sit beside 49 names of no tool.
const DEAD_NAMES = Array.from({ length: 49 }, (_, i) => `no_such_tool_${i}`);

// Stored values the previous code accepted or a person could write by hand.
const LEGACY = {
  star: '["*"]',
  prefix: '["crm_get_*"]',
  mixed: '["crm_create_task", "crm_get_*", "crm_create_task"]',
  junk: '["crm_get_record", "foo bar", 5, "*_record", ""]',
  object: '{"tools": "*"}',
  string: '"*"',
  exact: '["crm_get_record", "crm_create_task"]',
  empty: '[]',
  crowded_star: JSON.stringify(['*', ...DEAD_NAMES]),
  crowded_prefix: JSON.stringify(['crm_*', ...DEAD_NAMES]),
};

const MIGRATORS = [
  { migrator: 'superuser', tag: 'super' },
  { migrator: 'table owner with BYPASSRLS', tag: 'bypass', role: 'NOSUPERUSER BYPASSRLS' },
  { migrator: 'table owner without BYPASSRLS', tag: 'owner', role: 'NOSUPERUSER NOBYPASSRLS' },
];

for (const { migrator, tag, role } of MIGRATORS) {
  describe(`default-deny backfill as ${migrator}`, { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
    const scratch = `crm_mig_${tag}_${process.pid}_${Date.now()}`;
    let serverPool;
    let pool;
    let untouchedBefore;
    let rowSecurityAfterFirstRun;

    const inOrg = (orgId, sql, values) =>
      withOrgTx(pool, orgId, (client) => client.query(sql, values)).then((res) => res.rows);
    const insert = (orgId, slug, stored) =>
      inOrg(
        orgId,
        `INSERT INTO public.crm_agent_principals (org_id, slug, display_name, key_hash, key_prefix, created_by${
          stored === undefined ? '' : ', allowed_tools_json'
        }) VALUES ($1, $2, $2, $3, 'acrm_ag', 'seed'${stored === undefined ? '' : ', $4::jsonb'})`,
        [orgId, slug, `${orgId}:${slug}`, ...(stored === undefined ? [] : [stored])],
      );
    const snapshot = async (orgId) =>
      Object.fromEntries(
        (
          await inOrg(
            orgId,
            'SELECT slug, allowed_tools_json AS tools, xmin::text FROM public.crm_agent_principals WHERE org_id = $1',
            [orgId],
          )
        ).map((row) => [row.slug, row]),
      );

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      serverPool = createCrmPool(ADMIN_URL);
      const url = new URL(ADMIN_URL);
      url.pathname = `/${scratch}`;
      if (!role) {
        await serverPool.query(`CREATE DATABASE ${scratch}`);
      } else {
        await serverPool.query(`CREATE ROLE ${scratch} LOGIN ${role} PASSWORD '${PASSWORD}'`);
        await serverPool.query(`CREATE DATABASE ${scratch} OWNER ${scratch}`);
        url.username = scratch;
        url.password = PASSWORD;
      }
      pool = createCrmPool(url.toString());
      const earlier = readdirSync(SQL_DIR)
        .filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < MIGRATION)
        .sort();
      for (const file of earlier) await pool.query(readFileSync(new URL(file, SQL_DIR), 'utf8'));
      for (const orgId of ORGS) {
        await insert(orgId, 'column_default', undefined);
        for (const [slug, stored] of Object.entries(LEGACY)) await insert(orgId, slug, stored);
      }
      untouchedBefore = await snapshot(ORGS[0]);
      // Run this migration alone and read the flags before anything else can force row security again.
      await pool.query(readFileSync(new URL(MIGRATION, SQL_DIR), 'utf8'));
      rowSecurityAfterFirstRun = (
        await pool.query(
          `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
           WHERE oid IN ('public.crm_agent_principals'::regclass, 'public.crm_audit_events'::regclass)
           ORDER BY relname`,
        )
      ).rows;
      // Every deploy replays all migrations.
      await applyCrmMigrations(pool);
    });

    after(async () => {
      await pool?.end();
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
      await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
      await serverPool?.end();
    });

    it('rewrites legacy rows in every org to the tools they matched before', async () => {
      for (const orgId of ORGS) {
        const rows = await snapshot(orgId);
        for (const slug of ['star', 'column_default', 'crowded_star', 'crowded_prefix']) {
          assert.equal(rows[slug].tools.length, 94, slug);
          assert.ok(rows[slug].tools.includes('crm_propose_merge'), slug);
          assert.ok(rows[slug].tools.every((t) => /^crm_[a-z0-9_]+$/.test(t)), slug);
        }
        assert.deepEqual([...rows.prefix.tools].sort(), GET_TOOLS);
        assert.deepEqual([...rows.mixed.tools].sort(), ['crm_create_task', ...GET_TOOLS]);
        assert.deepEqual(rows.junk.tools, ['crm_get_record']);
        assert.deepEqual(rows.object.tools, []);
        assert.deepEqual(rows.string.tools, []);
        assert.deepEqual(rows.exact.tools, ['crm_get_record', 'crm_create_task']);
        assert.deepEqual(rows.empty.tools, []);
      }
    });

    it('records the previous value of each rewritten row and no others', async () => {
      const events = await inOrg(
        ORGS[0],
        `SELECT p.slug, a.field_changes_json AS changes
         FROM public.crm_audit_events a JOIN public.crm_agent_principals p ON p.id = a.record_id
         WHERE a.actor_id = 'migration:default_deny_agent_principals' AND a.org_id = $1 ORDER BY p.slug`,
        [ORGS[0]],
      );
      assert.deepEqual(
        events.map((e) => e.slug),
        ['column_default', 'crowded_prefix', 'crowded_star', 'junk', 'mixed', 'object', 'prefix', 'star', 'string'],
      );
      assert.deepEqual(events.find((e) => e.slug === 'prefix').changes.allowed_tools.from, ['crm_get_*']);
    });

    it('changes nothing when replayed', async () => {
      const first = await snapshot(ORGS[0]);
      await applyCrmMigrations(pool);
      assert.deepEqual(await snapshot(ORGS[0]), first);
      assert.equal(first.exact.xmin, untouchedBefore.exact.xmin);
    });

    it('leaves FORCE RLS on and the new default and constraint in place', async () => {
      assert.deepEqual(
        rowSecurityAfterFirstRun.map((r) => [r.relname, r.relrowsecurity, r.relforcerowsecurity]),
        [['crm_agent_principals', true, true], ['crm_audit_events', true, true]],
      );
      const constraint = await pool.query(
        `SELECT convalidated FROM pg_constraint WHERE conname = 'crm_agent_principals_allowed_tools_check'`,
      );
      assert.deepEqual(constraint.rows, [{ convalidated: true }]);
      await insert(ORGS[0], 'fresh', undefined);
      assert.deepEqual((await snapshot(ORGS[0])).fresh.tools, []);
    });

    it('rejects anything but a list of exact names from then on', async () => {
      const rejected = [
        '["*"]',
        '["crm_*"]',
        '["crm_get_record", "crm_get_*"]',
        '[""]',
        '["crm get"]',
        '["crm_get_record\\n"]',
        '[5]',
        '[null]',
        '[["crm_get_record"]]',
        '{}',
        '"*"',
        'null',
        JSON.stringify(Array.from({ length: 129 }, (_, i) => `crm_tool_${i}`)),
        JSON.stringify(['a'.repeat(129)]),
      ];
      for (const [index, stored] of rejected.entries()) {
        await assert.rejects(insert(ORGS[0], `rejected_${index}`, stored), { code: '23514' }, stored);
      }
      await insert(ORGS[0], 'longest', JSON.stringify(['a'.repeat(128), 'mcp.server:tool-1']));
    });
  });
}
