import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { applyCrmMigrations, createCrmPool, withOrgScope } from '../dist/index.js';
import { baseline, capture, compare, serialize, snapshot, withInstallation } from '../../../scripts/db-privileges.mjs';

const adminUrl = process.env.CRM_TEST_DATABASE_URL;
const skip = process.env.CRM_PARALLEL_PG === '1' ||
  (!adminUrl && process.env.CRM_REQUIRE_PG !== '1');

async function changedSnapshot(fixture, change) {
  const client = await fixture.pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await client.query(change);
    return await capture(client, fixture);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

it('matches the committed privileges on fresh, replayed and pre-ledger 0023 installs',
  { skip, timeout: 60_000 }, async () => {
    assert.ok(adminUrl, 'CRM_TEST_DATABASE_URL is required');
    const expected = baseline();
    const verify = async (fixture) => {
      const actual = await snapshot(fixture);
      compare(expected, actual);
      assert.equal(serialize(actual), serialize(expected));
    };
    await withInstallation(adminUrl, async (fixture) => {
      await verify(fixture);
      await applyCrmMigrations(fixture.pool, fixture.options);
      await verify(fixture);
    });
    await withInstallation(adminUrl, verify, true);
  });

it('rejects malformed baselines even when JSON serialization hides the extra field', () => {
  const expected = baseline();
  const reordered = { role: expected.role, ...expected };
  assert.deepEqual(reordered, expected);
  assert.notEqual(serialize(reordered), serialize(expected));
  assert.throws(() => compare(reordered, expected), /drift/i);
  const malformed = { ...expected, unexpected: undefined };
  assert.equal(serialize(malformed), serialize(expected));
  const malformedArray = structuredClone(expected);
  malformedArray.tables['public.crm_companies'].policies.extra = true;
  assert.equal(serialize(malformedArray), serialize(expected));
  for (const invalid of [malformed, malformedArray, null, [], [expected], { ...expected, extra: [] }]) {
    assert.throws(() => compare(invalid, expected), /drift/i);
  }
});

it('rejects independent catalog changes and accepts the restored state after each rollback',
  { skip, timeout: 90_000 }, async (t) => {
    assert.ok(adminUrl, 'CRM_TEST_DATABASE_URL is required');
    const expected = baseline();
    await withInstallation(adminUrl, async (fixture) => {
      const { role, pool } = fixture;
      const db = (await pool.query('SELECT quote_ident(current_database()) AS name')).rows[0].name;
      const discover = 'public.crm_discover_active_orgs(integer)';
      const changes = [
        ['tables', 'ALTER TABLE public.crm_companies OWNER TO pg_database_owner'],
        ['memberships', `GRANT pg_monitor TO ${role}`],
        ['role', `ALTER ROLE ${role} NOINHERIT`],
        ['database', `GRANT TEMP ON DATABASE ${db} TO PUBLIC`],
        ['database', `GRANT TEMP ON DATABASE ${db} TO ${role}`],
        ['tables', `GRANT UPDATE ON public.crm_audit_events TO ${role}`],
        ['columns', `GRANT UPDATE (revision) ON public.crm_config_revisions TO ${role}`],
        ['tables', `GRANT SELECT ON public.crm_companies TO ${role} WITH GRANT OPTION`],
        ['schemas', 'GRANT CREATE ON SCHEMA public TO PUBLIC'],
        ['tables', `REVOKE DELETE ON public.crm_companies FROM ${role}`],
        ['tables', 'GRANT SELECT ON public.crm_schema_migrations TO PUBLIC'],
        ['defaults', `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE USAGE ON SEQUENCES FROM ${role}`],
        ['tables', 'ALTER TABLE public.crm_companies NO FORCE ROW LEVEL SECURITY'],
        ['routines', `ALTER FUNCTION ${discover} SET search_path TO public`],
        ['routines', `GRANT EXECUTE ON FUNCTION ${discover} TO PUBLIC`],
        ['tables', 'ALTER TABLE public.crm_audit_events DISABLE TRIGGER crm_audit_events_immutable'],
      ];
      for (const [section, sql] of changes) {
        await t.test(sql, async () => {
          const changed = await changedSnapshot(fixture, sql);
          assert.throws(() => compare(expected, changed), new RegExp(`drift[\\s\\S]*${section}`, 'i'));
          assert.throws(() => compare(changed, changed), /drift/i);
          compare(expected, await snapshot(fixture));
        });
      }
    });
  });

it('commits isolated company writes, discovers active orgs and protects both histories as the app login',
  { skip, timeout: 60_000 }, async () => {
    assert.ok(adminUrl, 'CRM_TEST_DATABASE_URL is required');
    await withInstallation(adminUrl, async ({ appUrl, role }) => {
      const app = createCrmPool(appUrl, { max: 1, pipeline: false });
      const a = randomUUID();
      const b = randomUUID();
      const denied = { code: '42501' };
      const scoped = (org, sql, params) => withOrgScope(app, org, (client) => client.query(sql, params));
      const insert = 'INSERT INTO public.crm_companies (org_id, name) VALUES ($1, $2) RETURNING id';
      const read = 'SELECT org_id, name FROM public.crm_companies WHERE id = $1';
      try {
        const login = await app.query(`
          SELECT session_user, current_user, rolcanlogin, rolsuper, rolbypassrls, rolcreatedb,
                 rolcreaterole, rolreplication, rolinherit, relowner = r.oid AS owns,
                 row_security_active(c.oid) AS active
          FROM pg_roles r, pg_class c
          WHERE r.rolname = current_user AND c.oid = 'public.crm_companies'::regclass`);
        assert.deepEqual(login.rows, [{
          session_user: role, current_user: role, rolcanlogin: true, rolsuper: false, rolbypassrls: false,
          rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolinherit: true, owns: false, active: true,
        }]);
        await assert.rejects(app.query('CREATE TEMP TABLE privilege_probe (id integer)'), denied);
        const id = (await scoped(a, insert, [a, 'Alpha'])).rows[0].id;
        const other = (await scoped(b, insert, [b, 'Beta'])).rows[0].id;
        assert.deepEqual((await scoped(b, read, [other])).rows, [{ org_id: b, name: 'Beta' }]);
        assert.deepEqual((await scoped(b, read, [id])).rows, []);
        assert.equal((await scoped(b, "UPDATE public.crm_companies SET name = 'Changed' WHERE id = $1", [id])).rowCount, 0);
        await assert.rejects(scoped(b, insert, [a, 'Wrong scope']), denied);
        assert.deepEqual((await app.query(read, [id])).rows, []);
        await assert.rejects(app.query(insert, [a, 'Missing scope']), denied);
        assert.deepEqual((await scoped(a, read, [id])).rows, [{ org_id: a, name: 'Alpha' }]);

        await scoped(a, `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
          VALUES ($1, 'company', $2, 'company.created', 'api', 'person', 'tester', '{}')`, [a, id]);
        for (const org of [a, b]) {
          await scoped(org, `INSERT INTO public.crm_config_revisions
            (org_id, revision, plan_hash, content_sha256, snapshot_json, applied_by)
            VALUES ($1, 'v1', 'plan', 'content', '{}', 'tester')`, [org]);
        }
        for (const table of ['crm_audit_events', 'crm_config_revisions']) {
          assert.equal((await scoped(a, `SELECT id FROM public.${table}`)).rowCount, 1);
          await assert.rejects(scoped(a, `UPDATE public.${table} SET id = id`), denied);
          await assert.rejects(scoped(a, `DELETE FROM public.${table}`), denied);
          await assert.rejects(scoped(a, `TRUNCATE public.${table}`), denied);
        }
        assert.deepEqual((await app.query('SELECT id FROM public.crm_config_revisions')).rows, []);
        const orgs = await app.query('SELECT org_id FROM public.crm_discover_active_orgs(500)');
        assert.deepEqual(orgs.rows.map((row) => row.org_id).sort(), [a, b].sort());
      } finally {
        await app.end();
      }
    });
  });
