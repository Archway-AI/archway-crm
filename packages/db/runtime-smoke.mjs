import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createCrmPool, withOrgScope } from './dist/index.js';
import { withRollback } from './rollback.mjs';

const denied = { code: '42501' };

export async function expectScopedDenial(app, org, sql, params) {
  await withOrgScope(app, org, async (client) => {
    await client.query('SAVEPOINT denial');
    try {
      await assert.rejects(client.query(sql, params), denied);
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT denial');
    }
  });
}

export async function proveRuntime(app, role) {
  const a = randomUUID();
  const b = randomUUID();
  const scoped = (org, sql, params) => withOrgScope(app, org, (client) => client.query(sql, params));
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
  await withRollback(app, async (client) => {
    await assert.rejects(client.query('CREATE TEMP TABLE privilege_probe (id integer)'), denied);
  });

  const insert = 'INSERT INTO public.crm_companies (org_id, id, name) VALUES ($1, $2, $3)';
  const read = 'SELECT org_id, name FROM public.crm_companies WHERE id = $1';
  const id = randomUUID();
  const other = randomUUID();
  await scoped(a, insert, [a, id, 'Alpha']);
  await scoped(b, insert, [b, other, 'Beta']);
  assert.deepEqual((await scoped(a, read, [id])).rows, [{ org_id: a, name: 'Alpha' }]);
  assert.deepEqual((await scoped(b, read, [other])).rows, [{ org_id: b, name: 'Beta' }]);
  assert.deepEqual((await scoped(b, read, [id])).rows, []);
  await withOrgScope(app, b, async (client) => {
    const update = await client.query("UPDATE public.crm_companies SET name = 'Changed' WHERE id = $1", [id]);
    assert.equal(update.rowCount, 0);
  });
  const wrong = randomUUID();
  const missing = randomUUID();
  await expectScopedDenial(app, b, insert, [a, wrong, 'Wrong scope']);
  assert.deepEqual((await app.query(read, [id])).rows, []);
  await withRollback(app, async (client) => {
    await assert.rejects(client.query(insert, [a, missing, 'Missing scope']), denied);
  });
  for (const attempted of [wrong, missing]) {
    assert.deepEqual((await scoped(a, read, [attempted])).rows, []);
  }
  assert.deepEqual((await scoped(a, read, [id])).rows, [{ org_id: a, name: 'Alpha' }]);

  for (const org of [a, b]) {
    await scoped(org, `INSERT INTO public.crm_config_revisions
      (org_id, revision, plan_hash, content_sha256, snapshot_json, applied_by)
      VALUES ($1, 'v1', 'plan', 'content', '{}', 'tester')`, [org]);
  }
  const discovered = await app.query('SELECT org_id FROM public.crm_discover_active_orgs(1000)');
  const orgs = discovered.rows.map((row) => row.org_id);
  assert.ok(orgs.includes(a) && orgs.includes(b), 'Discovery must include both smoke orgs');
  return { a, b, id, orgs };
}

if (import.meta.main) {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required');
  assert.ok(process.argv[2], 'Expected runtime login is required');
  const deadline = setTimeout(() => {
    console.error('Runtime smoke exceeded 45 seconds');
    process.exit(1);
  }, 45_000);
  const app = createCrmPool(process.env.DATABASE_URL, { max: 1, pipeline: false });
  try {
    await proveRuntime(app, process.argv[2]);
    console.log('Runtime privilege smoke passed');
  } finally {
    await app.end();
    clearTimeout(deadline);
  }
}
