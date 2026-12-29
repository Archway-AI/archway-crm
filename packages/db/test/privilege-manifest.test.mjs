import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { expectScopedDenial, proveRuntime } from '../runtime-smoke.mjs';
import { withRollback } from '../rollback.mjs';
import { it } from 'node:test';
import { applyCrmMigrations, createCrmPool, withOrgScope } from '../dist/index.js';
import { baseline, capture, compare, serialize, snapshot, withInstallation } from '../../../scripts/db-privileges.mjs';

const adminUrl = process.env.CRM_TEST_DATABASE_URL;
const skip = !adminUrl && process.env.CRM_REQUIRE_PG !== '1';

function changedSnapshot(fixture, change) {
  return withRollback(fixture.pool, async client => {
    await client.query(change);
    return capture(client, fixture);
  }, 'BEGIN ISOLATION LEVEL REPEATABLE READ');
}

it('checks the selected read-only database and reports its missing DELETE grant',
  { skip, timeout: 30_000 }, async () => {
    assert.ok(adminUrl, 'CRM_TEST_DATABASE_URL is required');
    await withInstallation(adminUrl, async fixture => {
      const { pool } = fixture;
      const { rows: [db] } = await pool.query('SELECT quote_ident(current_database()) AS name');
      await pool.query(`ALTER DATABASE ${db.name} SET default_transaction_read_only = on`);
      const script = fileURLToPath(new URL('../../../scripts/db-privileges.mjs', import.meta.url));
      const check = () => promisify(execFile)(process.execPath, [script, '--check'], {
        env: { ...process.env, CRM_TEST_DATABASE_URL: fixture.adminUrl }, timeout: 10_000,
      });
      assert.match((await check()).stdout, /matches PostgreSQL 18/);
      await pool.query('REVOKE DELETE ON public.crm_companies FROM crm_app');
      await assert.rejects(check(), error =>
        error.code === 1 && /tables\.public\.crm_companies\.effective\.0 expected "DELETE"/.test(error.stderr));
    });
  });

it('destroys a failed transaction and preserves both errors', { timeout: 1500 }, async () => {
  const failed = Error('capture failed');
  const rollback = Error('rollback failed');
  let destroyed;
  const client = {
    async query(sql) {
      if (sql === 'ROLLBACK') throw rollback;
    },
    release(flag) { destroyed = flag; },
  };
  await assert.rejects(withRollback({ connect: async () => client }, async () => { throw failed; }),
    error => {
      assert.deepEqual(error.errors, [failed, rollback]);
      return true;
    });
  assert.equal(destroyed, true);
  destroyed = undefined;
  client.query = async () => {};
  client.getTransactionStatus = () => 'T';
  await assert.rejects(withRollback({ connect: async () => client }, async () => {}), /still in transaction/);
  assert.equal(destroyed, true);
});

it('cleans up even when pool construction and database drop fail', { timeout: 1500 }, async () => {
  const calls = [];
  const failed = Error('pool construction failed');
  const drop = Error('database drop failed');
  const server = {
    async query(sql) {
      if (sql.includes('server_version_num')) {
        return { rows: [{ owner: 'admin', login: 'admin', major: 18, existing: false }] };
      }
      calls.push(sql.split(' ').slice(0, 2).join(' '));
      if (sql.startsWith('DROP DATABASE')) throw drop;
    },
    async end() { calls.push('end'); },
  };
  const url = 'postgres://admin@localhost/postgres';
  await assert.rejects(withInstallation(url, assert.fail, false, target => {
    if (target === url) return server;
    throw failed;
  }), error => error.suppressed === failed && error.error === drop);
  assert.deepEqual(calls, ['CREATE DATABASE', 'DROP DATABASE', 'end']);
});

for (const collision of [true, false]) {
  const cause = collision ? 'a concurrent crm_app creation' : 'a failed crm_app OID lookup';
  it(`rolls back without dropping a role after ${cause}`, async () => {
    const failed = collision ? Object.assign(Error('duplicate role'), { code: '42710' }) : Error('lookup failed');
    const calls = [];
    const client = {
      async query(sql) {
        calls.push(sql);
        if (collision && sql === 'CREATE ROLE crm_app NOLOGIN') throw failed;
        if (sql.includes('pg_roles')) throw failed;
        assert.doesNotMatch(sql, /pg_advisory_lock/, 'Migrations started before role reservation');
      },
      release() { calls.push('release'); },
    };
    const pool = {
      async connect() { return client; },
      async query(sql) {
        if (sql.includes('server_version_num')) {
          return { rows: [{ owner: 'admin', login: 'admin', major: 18, existing: false }] };
        }
        if (!sql.includes(' DATABASE ')) calls.push(sql);
      },
      async end() {},
    };
    await assert.rejects(withInstallation('postgres://admin@localhost/postgres', assert.fail, false, () => pool),
      error => error === failed);
    const expected = ['BEGIN', 'CREATE ROLE crm_app NOLOGIN'];
    if (!collision) expected.push("SELECT oid::text AS oid FROM pg_roles WHERE rolname = 'crm_app'");
    assert.deepEqual(calls, [...expected, 'ROLLBACK', 'release']);
  });
}

it('attempts all cleanup after fixture failure and preserves a replacement login',
  { skip, timeout: 30_000 }, async () => {
    assert.ok(adminUrl, 'CRM_TEST_DATABASE_URL is required');
    const admin = createCrmPool(adminUrl, { pipeline: false });
    const login = async () => (await admin.query("SELECT oid FROM pg_roles WHERE rolname = 'crm_app'")).rows[0];
    const failed = Error('fixture failed');
    const drop = Error('database drop reported failure');
    try {
      for (const replace of [false, true]) {
        let replacement;
        let ended = false;
        const server = {
          async query(sql) {
            const result = await admin.query(sql);
            if (!sql.startsWith('DROP DATABASE')) return result;
            if (replace) {
              await admin.query('DROP ROLE crm_app; CREATE ROLE crm_app');
              replacement = await login();
              assert.ok(replacement);
            }
            throw drop;
          },
          async end() { ended = true; },
        };
        const makePool = (target, options) => target === adminUrl ? server : createCrmPool(target, options);
        try {
          await assert.rejects(withInstallation(adminUrl, async () => {
            assert.ok(await login());
            throw failed;
          }, false, makePool), error => error.suppressed === failed && error.error === drop);
          assert.equal(ended, true);
          assert.deepEqual(await login(), replacement);
        } finally {
          if (replacement) await admin.query('DROP ROLE IF EXISTS crm_app');
        }
      }
    } finally {
      await admin.end();
    }
  });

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

it('rejects a same-count tenant table rename under the writer policy', () => {
  const renamed = baseline();
  renamed.tables['public.crm_companies_v2'] = renamed.tables['public.crm_companies'];
  delete renamed.tables['public.crm_companies'];
  assert.throws(() => compare(renamed, renamed), {
    message: 'Privilege drift\ntables missing [public.crm_companies], unexpected [public.crm_companies_v2]',
  });
});

it('requires the exact dispatch claim grants and outbox discovery owner contract', () => {
  const exact = baseline();
  compare(exact, exact);
  const key = 'public.crm_cadence_dispatch_claims.receipt_id';
  const changed = structuredClone(exact);
  changed.columns[key].effective.push('INSERT');
  assert.throws(() => compare(changed, changed), /columns.public.crm_cadence_dispatch_claims.receipt_id/);
  delete changed.columns[key];
  assert.throws(() => compare(changed, changed), /columns.public.crm_cadence_dispatch_claims.receipt_id/);
  const missing = structuredClone(exact);
  missing.routines['public.crm_connections_due_orgs(text)'].prosecdef = false;
  assert.throws(() => compare(missing, missing), /routines.public.crm_connections_due_orgs/);
});

it('rejects a leaf partition under the writer policy', () => {
  const mutated = baseline();
  mutated.tables['public.crm_companies'].relispartition = true;
  assert.throws(() => compare(mutated, mutated), /tables\.public\.crm_companies\.relispartition/);
});

it('rejects independent catalog changes and accepts the restored state after each rollback',
  { skip, timeout: 90_000 }, async (t) => {
    assert.ok(adminUrl, 'CRM_TEST_DATABASE_URL is required');
    const expected = baseline();
    await withInstallation(adminUrl, async (fixture) => {
      const { role, pool, owner } = fixture;
      const other = owner + '/reports';
      const { rows: [quoted] } = await pool.query('SELECT quote_ident($1) AS name', [other]);
      const changedDefaults = await changedSnapshot(fixture, `
        CREATE ROLE ${quoted.name};
        ALTER DEFAULT PRIVILEGES FOR ROLE ${quoted.name} IN SCHEMA public GRANT USAGE ON SEQUENCES TO crm_app`);
      assert.equal(changedDefaults.defaults[other + '/public/S'].owner, other);
      compare(expected, await snapshot(fixture));
      const db = (await pool.query('SELECT quote_ident(current_database()) AS name')).rows[0].name;
      const discover = 'public.crm_discover_active_orgs(integer)';
      const companies = 'public.crm_companies';
      const audit = 'public.crm_audit_events';
      const column = 'public.crm_config_revisions.revision';
      const ledger = 'public.crm_schema_migrations';
      const grant = (privilege, grantee = role, option = false) => ['@creator', grantee, privilege, option];
      const changes = [
        ['ALTER TABLE public.crm_companies OWNER TO pg_database_owner',
          'tables', companies, 'owner', '@creator', 'pg_database_owner'],
        [`GRANT pg_monitor TO ${role}`, 'memberships', 0, 'target', undefined, 'pg_monitor', 'memberships'],
        [`ALTER ROLE ${role} NOINHERIT`, 'role', null, 'rolinherit', true, false],
        [`GRANT TEMP ON DATABASE ${db} TO PUBLIC`,
          'database', 'database', 'grants', null, grant('TEMPORARY', 'PUBLIC'), 'database.public'],
        [`GRANT TEMP ON DATABASE ${db} TO ${role}`,
          'database', 'database', 'grants', null, grant('TEMPORARY'), 'database.effective'],
        [`GRANT UPDATE ON public.crm_audit_events TO ${role}`,
          'tables', audit, 'grants', null, grant('UPDATE'), 'tables.' + audit + '.effective'],
        [`GRANT UPDATE (revision) ON public.crm_config_revisions TO ${role}`,
          'columns', column, 'grants', null, grant('UPDATE'), 'columns.' + column],
        [`GRANT SELECT ON public.crm_companies TO ${role} WITH GRANT OPTION`,
          'tables', companies, 'grants', grant('SELECT'), grant('SELECT', role, true)],
        ['GRANT CREATE ON SCHEMA public TO PUBLIC', 'schemas', 'public', 'grants', null,
          ['pg_database_owner', 'PUBLIC', 'CREATE', false], 'schemas.public.public'],
        [`REVOKE DELETE ON public.crm_companies FROM ${role}`,
          'tables', companies, 'grants', grant('DELETE'), null, 'tables.' + companies + '.effective'],
        ['GRANT SELECT ON public.crm_schema_migrations TO PUBLIC',
          'tables', ledger, 'grants', null, grant('SELECT', 'PUBLIC'), 'tables.' + ledger + '.public'],
        [`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE USAGE ON SEQUENCES FROM ${role}`,
          'defaults', '@creator/public/S', 'grants', grant('USAGE'), null],
        ['ALTER TABLE public.crm_companies NO FORCE ROW LEVEL SECURITY',
          'tables', companies, 'relforcerowsecurity', true, false],
        [`ALTER FUNCTION ${discover} SET search_path TO public`,
          'routines', discover, 'proconfig', ['search_path=pg_catalog, pg_temp'], ['search_path=public']],
        [`GRANT EXECUTE ON FUNCTION ${discover} TO PUBLIC`,
          'routines', discover, 'grants', null, grant('EXECUTE', 'PUBLIC'), 'routines.' + discover + '.public'],
        ['ALTER TABLE public.crm_audit_events DISABLE TRIGGER crm_audit_events_immutable',
          'tables', audit, 'triggers', 'O', 'D'],
      ];
      for (const [sql, section, key, property, before, after, rule] of changes) {
        await t.test(sql, async () => {
          const changed = await changedSnapshot(fixture, sql);
          const read = manifest => {
            const object = key === null ? manifest[section] : manifest[section][key];
            if (property === 'triggers') {
              return object.triggers.find(([, ddl]) => ddl.startsWith('CREATE TRIGGER crm_audit_events_immutable '))[0];
            }
            return object?.[property];
          };
          if (property === 'grants') {
            const grants = [...(read(expected) ?? [])];
            if (before) {
              const index = grants.findIndex(tuple => tuple.every((value, i) => value === before[i]));
              assert.notEqual(index, -1);
              grants.splice(index, 1);
            }
            if (after) grants.push(after);
            assert.deepEqual(read(changed), grants.sort());
          } else {
            assert.deepEqual(read(expected), before);
            assert.deepEqual(read(changed), after);
          }
          assert.throws(() => compare(expected, changed), /Privilege drift/);
          const path = rule ?? [section, key, property].filter(part => part !== null).join('.');
          assert.throws(() => compare(changed, changed), error => error.message.split('\n')[1] === path);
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
      const scoped = (org, sql, params) => withOrgScope(app, org, (client) => client.query(sql, params));
      try {
        const { a, b, id, orgs } = await proveRuntime(app, role);
        assert.deepEqual(orgs.sort(), [a, b].sort());
        await scoped(a, `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
          VALUES ($1, 'company', $2, 'company.created', 'api', 'person', 'tester', '{}')`, [a, id]);
        for (const table of ['crm_audit_events', 'crm_config_revisions']) {
          const read = `SELECT id FROM public.${table}`;
          const before = await scoped(a, read);
          assert.equal(before.rowCount, 1);
          await expectScopedDenial(app, a, `UPDATE public.${table} SET id = id`);
          await expectScopedDenial(app, a, `DELETE FROM public.${table}`);
          await expectScopedDenial(app, a, `TRUNCATE public.${table}`);
          assert.deepEqual((await scoped(a, read)).rows, before.rows);
        }
        assert.deepEqual((await app.query('SELECT id FROM public.crm_config_revisions')).rows, []);

        const insert = "INSERT INTO public.crm_companies (org_id, id, name) VALUES ($1, $2, 'Unexpected')";
        const ids = [randomUUID(), randomUUID()];
        await assert.rejects(expectScopedDenial(app, a, insert, [a, ids[0]]), { code: 'ERR_ASSERTION' });
        await assert.rejects(withRollback(app, async (client) => {
          await client.query("SELECT set_config('app.org_id', $1, true)", [a]);
          await assert.rejects(client.query(insert, [a, ids[1]]), { code: '42501' });
        }), { code: 'ERR_ASSERTION' });
        assert.equal((await scoped(a, 'SELECT id FROM public.crm_companies WHERE id = ANY($1)', [ids])).rowCount, 0);
        await proveRuntime(app, role);
      } finally {
        await app.end();
      }
    });
  });
