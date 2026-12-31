import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  resolveOrderedMigrationFiles,
  runDetachedFromOrgScope,
  withOrgRead,
  withOrgReadQuery,
  withOrgScope,
  withOrgTx,
  withOrgWriteQuery,
} from '../dist/index.js';

const SQL_DIR = fileURLToPath(new URL('../../../sql', import.meta.url));
const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const MONEY_COL_RE =
  /(?:^|_)(?:amount|price|cost|fee|total|subtotal|discount|tax|revenue|arr|mrr|quota|budget|balance|cents)(?:$|_)/i;
const FLOAT_TYPES = new Set(['real', 'double precision', 'float4', 'float8']);

describe('Pool scoper contract: strict scope-await, safe rollback, and client destroy on uncertain state', () => {
  it('strictly awaits BEGIN + set_config before invoking user callback and never starts callback if scope fails', async () => {
    const events = [];
    let releaseScope;
    const scopeGate = new Promise((resolve) => {
      releaseScope = resolve;
    });
    const released = [];

    const mockPool = {
      connect: async () => ({
        query: async (sql) => {
          events.push(`query:${sql}`);
          if (String(sql).startsWith('BEGIN')) {
            await scopeGate;
          }
          return { rows: [] };
        },
        release: (...args) => {
          released.push(args);
        },
      }),
    };

    const runPromise = withOrgScope(mockPool, 'org_await_ok', async (client) => {
      events.push('callback:start');
      await client.query('SELECT 1');
      events.push('callback:end');
      return 'ok';
    });

    // Yield microtasks while BEGIN + set_config is still in flight; callback MUST NOT have started.
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(events, [`query:BEGIN; SELECT set_config('app.org_id', 'org_await_ok', true)`]);

    releaseScope();
    assert.equal(await runPromise, 'ok');
    assert.deepEqual(events, [
      `query:BEGIN; SELECT set_config('app.org_id', 'org_await_ok', true)`,
      'callback:start',
      'query:SELECT 1',
      'callback:end',
      'query:COMMIT',
    ]);
    assert.deepEqual(released, [[]]);

    // If scope establishment rejects, callback MUST NEVER run and client MUST be destroyed (release(true)).
    let callbackInvoked = false;
    const failReleases = [];
    const failPool = {
      connect: async () => ({
        query: async (sql) => {
          if (String(sql).startsWith('BEGIN')) {
            throw new Error('simulated scope failure');
          }
          return { rows: [] };
        },
        release: (...args) => {
          failReleases.push(args);
        },
      }),
    };

    await assert.rejects(
      withOrgTx(failPool, 'org_await_fail', async () => {
        callbackInvoked = true;
      }),
      /simulated scope failure/,
    );
    assert.equal(callbackInvoked, false, 'user callback must never run when scope setup rejects');
    assert.equal(failReleases.length, 1);
    assert.ok(failReleases[0][0] instanceof Error);
    assert.match(failReleases[0][0].message, /simulated scope failure/);
  });

  it('destroys the pooled client with the Error when ROLLBACK fails, connection errors occur, or tx status remains non-idle', async () => {
    const rollbackFailReleases = [];
    const rollbackFailPool = {
      connect: async () => ({
        query: async (sql) => {
          if (String(sql) === 'ROLLBACK') {
            throw new Error('connection broken during rollback');
          }
          return { rows: [] };
        },
        release: (...args) => {
          rollbackFailReleases.push(args);
        },
      }),
    };

    await assert.rejects(
      withOrgScope(rollbackFailPool, 'org_rb_fail', async () => {
        throw new Error('application error');
      }),
      /application error/,
    );
    assert.equal(rollbackFailReleases.length, 1);
    assert.ok(rollbackFailReleases[0][0] instanceof Error);
    assert.match(rollbackFailReleases[0][0].message, /connection broken during rollback/);

    // Connection error evicts client with err even if getTransactionStatus() reports idle
    const connErrReleases = [];
    const connErrPool = {
      connect: async () => ({
        query: async () => ({ rows: [] }),
        getTransactionStatus: () => 'I',
        release: (...args) => {
          connErrReleases.push(args);
        },
      }),
    };
    const connErr = Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
    await assert.rejects(
      withOrgScope(connErrPool, 'org_conn_err', async () => {
        throw connErr;
      }),
      /Connection terminated unexpectedly/,
    );
    assert.equal(connErrReleases.length, 1);
    assert.equal(connErrReleases[0][0], connErr);

    // Even if ROLLBACK does not throw, a non-idle getTransactionStatus() must destroy the client.
    const stuckTxReleases = [];
    const stuckTxPool = {
      connect: async () => ({
        query: async () => ({ rows: [] }),
        getTransactionStatus: () => 'E',
        release: (...args) => {
          stuckTxReleases.push(args);
        },
      }),
    };

    await assert.rejects(
      withOrgScope(stuckTxPool, 'org_stuck_tx', async () => {
        throw new Error('inner error');
      }),
      /inner error/,
    );
    assert.equal(stuckTxReleases.length, 1);
    assert.ok(stuckTxReleases[0][0] instanceof Error || stuckTxReleases[0][0] === true);

    // Single-statement helpers also destroy the client with err if scope setup fails.
    const readFailReleases = [];
    const readFailPool = {
      connect: async () => ({
        query: async (sql) => {
          if (String(sql).startsWith('BEGIN')) throw new Error('begin read failed');
          return { rows: [] };
        },
        release: (...args) => {
          readFailReleases.push(args);
        },
      }),
    };
    await assert.rejects(withOrgReadQuery(readFailPool, 'org_rq_fail', 'SELECT 1'), /begin read failed/);
    assert.equal(readFailReleases.length, 1);
    assert.ok(readFailReleases[0][0] instanceof Error);

    const writeFailReleases = [];
    const writeFailPool = {
      connect: async () => ({
        query: async (sql) => {
          if (String(sql).startsWith('BEGIN')) throw new Error('begin write failed');
          return { rows: [] };
        },
        release: (...args) => {
          writeFailReleases.push(args);
        },
      }),
    };
    await assert.rejects(withOrgWriteQuery(writeFailPool, 'org_wq_fail', 'SELECT 1'), /begin write failed/);
    assert.equal(writeFailReleases.length, 1);
    assert.ok(writeFailReleases[0][0] instanceof Error);
  });

  it('rejects malformed org_id values before checking out a pool connection', async () => {
    let connectCalls = 0;
    const pool = {
      connect: async () => {
        connectCalls += 1;
        throw new Error('should not connect');
      },
    };
    for (const bad of ['', '   ', "org' OR '1'='1", 'org; DROP TABLE crm_deals', 'a'.repeat(129)]) {
      await assert.rejects(withOrgScope(pool, bad, async () => {}), /Invalid org_id/);
      await assert.rejects(withOrgReadQuery(pool, bad, 'SELECT 1'), /Invalid org_id/);
      await assert.rejects(withOrgWriteQuery(pool, bad, 'SELECT 1'), /Invalid org_id/);
    }
    assert.equal(connectCalls, 0);
  });
});

describe(
  'Wave 2E Live PostgreSQL 18 Catalog, RLS Behavioral, Pooling, and Ledger Integrity Gate',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(4).toString('hex');
    const scratchDb = `crm_gate_${suffix}`;
    const appRole = `crm_gate_app_${suffix}`;
    const appPassword = `crm_gate_pw_${suffix}_2026!`;
    const ORG_A = 'org-a';
    const ORG_B = 'org-b';

    let serverPool;
    let adminPool;
    let appPool;
    let singleConnAppPool;

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
      await serverPool.query(`CREATE DATABASE ${scratchDb}`);

      const adminUrl = new URL(ADMIN_URL);
      adminUrl.pathname = `/${scratchDb}`;
      adminPool = createCrmPool(adminUrl.toString(), { max: 4 });
      adminPool.on('error', () => {});
      await applyCrmMigrations(adminPool, { appRole, appPassword });

      const appUrl = new URL(adminUrl.toString());
      appUrl.username = appRole;
      appUrl.password = appPassword;
      appPool = createCrmPool(appUrl.toString(), { max: 4 });
      appPool.on('error', () => {});
      singleConnAppPool = createCrmPool(appUrl.toString(), { max: 1 });
      singleConnAppPool.on('error', () => {});
    });

    after(async () => {
      await singleConnAppPool?.end().catch(() => {});
      await appPool?.end().catch(() => {});
      await adminPool?.end().catch(() => {});
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratchDb} WITH (FORCE)`).catch(() => {});
      await serverPool?.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
      await serverPool?.end().catch(() => {});
    });

    it('enforces all live PG18 catalog invariants (FORCE RLS, archway_org_id(), types, valid indexes, comments, and least privilege)', async () => {
      // 1. Runtime role posture: strictly non-superuser, NOBYPASSRLS, non-creator.
      const roleCheck = await assertNonPrivilegedRuntimeRole(appPool);
      assert.equal(roleCheck.role, appRole);
      await assert.rejects(assertNonPrivilegedRuntimeRole(adminPool), /Refusing to start runtime with privileged/);

      const roleAttrs = await adminPool.query(
        `SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication
         FROM pg_catalog.pg_roles WHERE rolname = $1`,
        [appRole],
      );
      assert.deepEqual(roleAttrs.rows, [
        {
          rolsuper: false,
          rolbypassrls: false,
          rolcreatedb: false,
          rolcreaterole: false,
          rolreplication: false,
        },
      ]);

      // 2. 100% of tenant tables have ENABLE + FORCE ROW LEVEL SECURITY and 100% of all public tables have COMMENT ON TABLE.
      const tablesRes = await adminPool.query(`
        SELECT
          c.relname AS tablename,
          c.relrowsecurity,
          c.relforcerowsecurity,
          pg_catalog.obj_description(c.oid, 'pg_class') AS description
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p')
        ORDER BY c.relname
      `);
      assert.ok(tablesRes.rows.length >= 92, `expected >= 92 public tables (91 tenant + ledger), found ${tablesRes.rows.length}`);

      const tenantTables = tablesRes.rows.filter((r) => r.tablename !== 'crm_schema_migrations');
      assert.ok(tenantTables.length >= 91, `expected >= 91 tenant tables, found ${tenantTables.length}`);

      const missingRls = tenantTables
        .filter((r) => !r.relrowsecurity || !r.relforcerowsecurity)
        .map((r) => r.tablename);
      assert.deepEqual(missingRls, [], `tenant tables missing ENABLE/FORCE RLS: ${missingRls.join(', ')}`);

      const missingComments = tablesRes.rows
        .filter((r) => !r.description || r.description.trim().length < 10)
        .map((r) => r.tablename);
      assert.deepEqual(missingComments, [], `tables missing COMMENT ON TABLE: ${missingComments.join(', ')}`);

      // 3. 100% of active tenant policies use (SELECT public.archway_org_id()) with zero raw current_setting and zero duplicates.
      const policiesRes = await adminPool.query(`
        SELECT tablename, policyname, permissive, qual, with_check
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
        ORDER BY tablename, policyname
      `);
      const policyMap = new Map();
      for (const p of policiesRes.rows) {
        const list = policyMap.get(p.tablename) ?? [];
        list.push(p);
        policyMap.set(p.tablename, list);
      }

      for (const t of tenantTables) {
        const list = policyMap.get(t.tablename) ?? [];
        assert.equal(list.length, 1, `expected exactly 1 RLS policy on public.${t.tablename}, got ${list.length}`);
        const pol = list[0];
        assert.equal(pol.policyname, 'tenant_isolation', `unexpected policy name on ${t.tablename}`);
        assert.match(pol.qual ?? '', /\(\s*SELECT\s+(?:public\.)?archway_org_id\(\)/i, `${t.tablename} qual`);
        assert.match(pol.with_check ?? '', /\(\s*SELECT\s+(?:public\.)?archway_org_id\(\)/i, `${t.tablename} with_check`);
        assert.doesNotMatch(pol.qual ?? '', /current_setting/i, `${t.tablename} qual regressed to raw current_setting`);
        assert.doesNotMatch(pol.with_check ?? '', /current_setting/i, `${t.tablename} with_check regressed to raw current_setting`);
      }

      // 4. Verify public.archway_org_id() function signature, volatility, parallel safety, search_path, and privileges.
      const fnRes = await adminPool.query(
        `SELECT
           p.provolatile,
           p.prosecdef,
           p.proparallel,
           p.proconfig,
           has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
           has_function_privilege($1, p.oid, 'EXECUTE') AS app_exec
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'archway_org_id' AND p.pronargs = 0`,
        [appRole],
      );
      assert.equal(fnRes.rows.length, 1, 'public.archway_org_id() must exist');
      const fn = fnRes.rows[0];
      assert.equal(fn.provolatile, 's', 'archway_org_id() must be STABLE');
      assert.equal(fn.prosecdef, false, 'archway_org_id() must be SECURITY INVOKER');
      assert.equal(fn.proparallel, 'r', 'archway_org_id() must be PARALLEL RESTRICTED');
      assert.ok(
        Array.isArray(fn.proconfig) && fn.proconfig.includes('search_path=pg_catalog'),
        `archway_org_id() proconfig must pin search_path=pg_catalog, got ${JSON.stringify(fn.proconfig)}`,
      );
      assert.equal(fn.pub_exec, false, 'PUBLIC must not hold EXECUTE on archway_org_id()');
      assert.equal(fn.app_exec, true, 'runtime role must hold EXECUTE on archway_org_id()');

      // 5. Runtime role has ZERO privileges on public.crm_schema_migrations.
      const ledgerPrivs = await adminPool.query(
        `SELECT
           has_table_privilege($1, 'public.crm_schema_migrations', 'SELECT') AS can_select,
           has_table_privilege($1, 'public.crm_schema_migrations', 'INSERT') AS can_insert,
           has_table_privilege($1, 'public.crm_schema_migrations', 'UPDATE') AS can_update,
           has_table_privilege($1, 'public.crm_schema_migrations', 'DELETE') AS can_delete`,
        [appRole],
      );
      assert.deepEqual(ledgerPrivs.rows, [
        { can_select: false, can_insert: false, can_update: false, can_delete: false },
      ]);

      // 6. Zero naive `timestamp without time zone` columns and zero float money columns.
      const colsRes = await adminPool.query(`
        SELECT
          c.relname AS tablename,
          a.attname AS colname,
          pg_catalog.format_type(a.atttypid, a.atttypmod) AS datatype
        FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p')
          AND a.attnum > 0
          AND NOT a.attisdropped
        ORDER BY c.relname, a.attnum
      `);
      const naiveTimestamps = colsRes.rows
        .filter((r) => r.datatype === 'timestamp without time zone')
        .map((r) => `${r.tablename}.${r.colname}`);
      assert.deepEqual(naiveTimestamps, [], `naive timestamp without time zone columns found: ${naiveTimestamps.join(', ')}`);

      const floatMoneyCols = colsRes.rows
        .filter((r) => FLOAT_TYPES.has(r.datatype) && MONEY_COL_RE.test(r.colname))
        .map((r) => `${r.tablename}.${r.colname} (${r.datatype})`);
      assert.deepEqual(floatMoneyCols, [], `float money columns found: ${floatMoneyCols.join(', ')}`);

      // 7. 100% of indexes in public are valid and ready.
      const invalidIdxRes = await adminPool.query(`
        SELECT c.relname AS indexname, i.indisvalid, i.indisready
        FROM pg_catalog.pg_index i
        JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND (NOT i.indisvalid OR NOT i.indisready)
      `);
      assert.deepEqual(invalidIdxRes.rows, [], `invalid indexes found: ${JSON.stringify(invalidIdxRes.rows)}`);

      // 8. Verify PG18 plans an InitPlan for (SELECT public.archway_org_id()) as the runtime role.
      const planJson = await withOrgRead(appPool, ORG_A, async (client) => {
        const res = await client.query(`EXPLAIN (FORMAT JSON) SELECT id FROM public.crm_companies`);
        return JSON.stringify(res.rows[0]?.['QUERY PLAN'] ?? []);
      });
      assert.match(planJson, /InitPlan/, `expected PG18 InitPlan in EXPLAIN plan, got: ${planJson}`);
    });

    it('enforces multi-org isolation, fail-closed missing scope, single-backend pool reuse, safe nesting, and idempotent replays as the non-superuser runtime role', async () => {
      // Seed isolated companies in org-a and org-b as runtime role.
      const compA = await withOrgScope(appPool, ORG_A, async (client) => {
        const res = await client.query(
          `INSERT INTO public.crm_companies (org_id, name, domain_norm) VALUES ($1, 'Alpha Co', 'alpha.example') RETURNING id, org_id, name`,
          [ORG_A],
        );
        return res.rows[0];
      });
      const compB = await withOrgScope(appPool, ORG_B, async (client) => {
        const res = await client.query(
          `INSERT INTO public.crm_companies (org_id, name, domain_norm) VALUES ($1, 'Beta Co', 'beta.example') RETURNING id, org_id, name`,
          [ORG_B],
        );
        return res.rows[0];
      });

      // 1. Two-org isolation (SELECT, UPDATE, DELETE, and WITH CHECK INSERT).
      await withOrgScope(appPool, ORG_A, async (client) => {
        const rows = (await client.query(`SELECT id, org_id FROM public.crm_companies`)).rows;
        assert.deepEqual(rows.map((r) => r.org_id), [ORG_A]);

        const upd = await client.query(`UPDATE public.crm_companies SET name = 'Hijacked' WHERE id = $1`, [compB.id]);
        assert.equal(upd.rowCount, 0);

        const del = await client.query(`DELETE FROM public.crm_companies WHERE id = $1`, [compB.id]);
        assert.equal(del.rowCount, 0);

        await assert.rejects(
          client.query(
            `INSERT INTO public.crm_companies (org_id, name, domain_norm) VALUES ($1, 'Spoofed', 'spoof.example')`,
            [ORG_B],
          ),
          { code: '42501' },
        );
      });

      // 2. Missing / empty / whitespace scope denied (0 rows on SELECT, 42501 on INSERT).
      const unscopedRows = await appPool.query(`SELECT id FROM public.crm_companies`);
      assert.equal(unscopedRows.rows.length, 0);
      const unscopedHelper = await appPool.query(`SELECT public.archway_org_id() AS org_id`);
      assert.equal(unscopedHelper.rows[0].org_id, null);

      await assert.rejects(
        appPool.query(
          `INSERT INTO public.crm_companies (org_id, name, domain_norm) VALUES ($1, 'No Scope', 'noscope.example')`,
          [ORG_A],
        ),
        { code: '42501' },
      );

      // Whitespace-only GUC must also fail closed to NULL / 0 rows.
      const wsClient = await appPool.connect();
      try {
        await wsClient.query('BEGIN');
        await wsClient.query(`SELECT set_config('app.org_id', '   ', true)`);
        assert.equal((await wsClient.query(`SELECT public.archway_org_id() AS org_id`)).rows[0].org_id, null);
        assert.equal((await wsClient.query(`SELECT id FROM public.crm_companies`)).rows.length, 0);
        await wsClient.query('ROLLBACK');
      } finally {
        wsClient.release();
      }

      // 3. Single-backend connection pool reuse (max: 1 -> identical pg_backend_pid() across org-a -> org-b -> unscoped -> rollback -> commit).
      const stepA = await withOrgScope(singleConnAppPool, ORG_A, async (client) => {
        const pid = (await client.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid;
        const org = (await client.query(`SELECT public.archway_org_id() AS org_id`)).rows[0].org_id;
        const rows = (await client.query(`SELECT org_id FROM public.crm_companies`)).rows;
        return { pid, org, orgs: rows.map((r) => r.org_id) };
      });
      assert.equal(stepA.org, ORG_A);
      assert.deepEqual(stepA.orgs, [ORG_A]);

      const stepB = await withOrgScope(singleConnAppPool, ORG_B, async (client) => {
        const pid = (await client.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid;
        const org = (await client.query(`SELECT public.archway_org_id() AS org_id`)).rows[0].org_id;
        const rows = (await client.query(`SELECT org_id FROM public.crm_companies`)).rows;
        return { pid, org, orgs: rows.map((r) => r.org_id) };
      });
      assert.equal(stepB.pid, stepA.pid, 'single-connection pool must reuse the same PostgreSQL backend');
      assert.equal(stepB.org, ORG_B);
      assert.deepEqual(stepB.orgs, [ORG_B]);

      const stepUnscoped = await singleConnAppPool.query(
        `SELECT pg_backend_pid() AS pid, public.archway_org_id() AS org_id, (SELECT count(*)::int FROM public.crm_companies) AS visible`,
      );
      assert.equal(stepUnscoped.rows[0].pid, stepA.pid);
      assert.equal(stepUnscoped.rows[0].org_id, null);
      assert.equal(stepUnscoped.rows[0].visible, 0);

      // Rollback cleanup on the same single backend: failed tx rolls back row & leaves backend unscoped.
      await assert.rejects(
        withOrgScope(singleConnAppPool, ORG_A, async (client) => {
          assert.equal((await client.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid, stepA.pid);
          await client.query(
            `INSERT INTO public.crm_companies (org_id, name, domain_norm) VALUES ($1, 'Rolled Back Co', 'rb.example')`,
            [ORG_A],
          );
          throw new Error('force rollback');
        }),
        /force rollback/,
      );

      const afterRollbackUnscoped = await singleConnAppPool.query(
        `SELECT pg_backend_pid() AS pid, public.archway_org_id() AS org_id`,
      );
      assert.equal(afterRollbackUnscoped.rows[0].pid, stepA.pid);
      assert.equal(afterRollbackUnscoped.rows[0].org_id, null);

      const afterRollbackOrgA = await withOrgReadQuery(
        singleConnAppPool,
        ORG_A,
        `SELECT name FROM public.crm_companies WHERE domain_norm = 'rb.example'`,
      );
      assert.equal(afterRollbackOrgA.rows.length, 0);

      // 4. Safe nesting on the same single-backend pool:
      //    - Same-org savepoint nesting rolls back failed inner while preserving outer commit.
      //    - Cross-org nesting fails closed.
      //    - Read-write inside read-only fails closed.
      await withOrgScope(singleConnAppPool, ORG_A, async (outerClient) => {
        await outerClient.query(
          `INSERT INTO public.crm_companies (org_id, name, domain_norm) VALUES ($1, 'Outer Survives', 'outer.example')`,
          [ORG_A],
        );

        await assert.rejects(
          withOrgScope(singleConnAppPool, ORG_A, async (innerClient) => {
            assert.equal(innerClient, outerClient, 'same-org nesting must reuse the active transaction client');
            await innerClient.query(
              `INSERT INTO public.crm_companies (org_id, name, domain_norm) VALUES ($1, 'Inner Aborted', 'inner.example')`,
              [ORG_A],
            );
            throw new Error('rollback savepoint only');
          }),
          /rollback savepoint only/,
        );

        await assert.rejects(
          withOrgScope(singleConnAppPool, ORG_B, async () => {}),
          /Refusing nested cross-org scope transition/,
        );

        const nestedRead = await withOrgReadQuery(
          singleConnAppPool,
          ORG_A,
          `SELECT name FROM public.crm_companies WHERE domain_norm = 'outer.example'`,
        );
        assert.deepEqual(nestedRead.rows, [{ name: 'Outer Survives' }]);
      });

      const afterNesting = await withOrgReadQuery(
        singleConnAppPool,
        ORG_A,
        `SELECT domain_norm FROM public.crm_companies WHERE domain_norm IN ('outer.example', 'inner.example') ORDER BY domain_norm`,
      );
      assert.deepEqual(afterNesting.rows, [{ domain_norm: 'outer.example' }]);

      await withOrgRead(singleConnAppPool, ORG_A, async () => {
        await assert.rejects(
          withOrgScope(singleConnAppPool, ORG_A, async () => {}),
          /Refusing read-write org scope inside an active read-only transaction/,
        );
        await assert.rejects(
          withOrgWriteQuery(singleConnAppPool, ORG_A, `SELECT 1`),
          /Refusing read-write org scope inside an active read-only transaction/,
        );
      });

      // Detached / post-commit promises inheriting AsyncLocalStorage never reuse a closed/released client.
      let detachedHookPromise;
      let delayedPostCommitPromise;
      await withOrgScope(singleConnAppPool, ORG_A, async (client) => {
        await client.query(`SELECT 1`);
        runDetachedFromOrgScope(() => {
          detachedHookPromise = withOrgReadQuery(
            singleConnAppPool,
            ORG_A,
            `SELECT public.archway_org_id() AS org_id`,
          );
        });
        delayedPostCommitPromise = new Promise((resolve) => setTimeout(resolve, 10)).then(() =>
          withOrgScope(singleConnAppPool, ORG_B, async (c) => {
            const res = await c.query(`SELECT public.archway_org_id() AS org_id`);
            return res.rows[0].org_id;
          }),
        );
      });
      const [detachedRes, delayedOrg] = await Promise.all([detachedHookPromise, delayedPostCommitPromise]);
      assert.equal(detachedRes.rows[0].org_id, ORG_A);
      assert.equal(delayedOrg, ORG_B);

      // 5. Re-running applyCrmMigrations() + setup-app-role.sql is strictly idempotent and NEVER overwrites archway_org_id() policies.
      const ledgerBefore = (
        await adminPool.query(
          `SELECT filename, sha256, applied_at::text AS applied_at FROM public.crm_schema_migrations ORDER BY filename`,
        )
      ).rows;
      assert.equal(ledgerBefore.length, resolveOrderedMigrationFiles(SQL_DIR).length);

      await applyCrmMigrations(adminPool, { appRole, appPassword });

      const roleSql = readFileSync(new URL('../../../sql/setup-app-role.sql', import.meta.url), 'utf8');
      const roleClient = await adminPool.connect();
      try {
        await roleClient.query('BEGIN');
        await roleClient.query(`SELECT set_config('crm.app_role', $1, true)`, [appRole]);
        await roleClient.query(`SELECT set_config('crm.app_password', $1, true)`, [appPassword]);
        await roleClient.query(roleSql);
        await roleClient.query('COMMIT');
      } finally {
        roleClient.release();
      }

      const ledgerAfter = (
        await adminPool.query(
          `SELECT filename, sha256, applied_at::text AS applied_at FROM public.crm_schema_migrations ORDER BY filename`,
        )
      ).rows;
      assert.deepEqual(ledgerAfter, ledgerBefore, 're-running applyCrmMigrations must never replay historical migrations');

      const regressedPolicies = await adminPool.query(`
        SELECT tablename, policyname, qual, with_check
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
          AND tablename LIKE 'crm\\_%' ESCAPE '\\'
          AND tablename <> 'crm_schema_migrations'
          AND (
            COALESCE(qual, '') ~* 'current_setting'
            OR COALESCE(with_check, '') ~* 'current_setting'
            OR COALESCE(qual, '') !~* 'archway_org_id\\(\\)'
            OR COALESCE(with_check, '') !~* 'archway_org_id\\(\\)'
          )
      `);
      assert.deepEqual(regressedPolicies.rows, [], 're-running bootstrap must never overwrite archway_org_id() policies');

      // Append-only restrictions on audit & config revisions remain intact after replay.
      const auditId = await withOrgScope(appPool, ORG_A, async (client) => {
        const res = await client.query(
          `INSERT INTO public.crm_audit_events (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
           VALUES ($1, 'company', $2, 'company.created', 'api', 'person', 'gate_user', '{}'::jsonb)
           RETURNING id`,
          [ORG_A, compA.id],
        );
        return res.rows[0].id;
      });
      await assert.rejects(
        withOrgScope(appPool, ORG_A, (client) =>
          client.query(`UPDATE public.crm_audit_events SET action = 'tampered' WHERE id = $1`, [auditId]),
        ),
        { code: '42501' },
      );
      await assert.rejects(
        adminPool.query(`DELETE FROM public.crm_audit_events WHERE id = $1`, [auditId]),
        /immutable and append-only/,
      );
    });

    it('cleanly adopts pre-ledger databases (0001..0023) without replaying 0001_init.sql and enforces ledger checksum, missing-file, out-of-order, and concurrency integrity', async () => {
      // A. Pre-ledger adoption on an existing DB at 0001..0023 without crm_schema_migrations.
      const preDb = `crm_preledger_${suffix}`;
      const preRole = `crm_preledger_app_${suffix}`;
      let prePool;
      let preAppPool;
      try {
        await serverPool.query(`CREATE DATABASE ${preDb}`);
        const preUrl = new URL(ADMIN_URL);
        preUrl.pathname = `/${preDb}`;
        prePool = createCrmPool(preUrl.toString(), { max: 4 });
        prePool.on('error', () => {});

        const preFiles = readdirSync(SQL_DIR)
          .filter((f) => /^\d{4}_.+\.sql$/.test(f) && Number(f.slice(0, 4)) <= 23)
          .sort();
        assert.equal(preFiles.length, 23);
        for (const file of preFiles) {
          await prePool.query(readFileSync(path.join(SQL_DIR, file), 'utf8'));
        }

        // Seed data before ledger adoption (using admin inside org scope so FORCE RLS passes).
        const seededId = await withOrgScope(prePool, ORG_A, async (client) => {
          const res = await client.query(
            `INSERT INTO public.crm_companies (org_id, name, domain_norm) VALUES ($1, 'Pre-Ledger Co', 'preledger.example') RETURNING id`,
            [ORG_A],
          );
          return res.rows[0].id;
        });

        assert.equal(
          (await prePool.query(`SELECT to_regclass('public.crm_schema_migrations') AS reg`)).rows[0].reg,
          null,
        );

        // Adopt pre-ledger DB and apply 0024 onward + setup-app-role.sql.
        await applyCrmMigrations(prePool, { appRole: preRole, appPassword });

        const adoptedRows = (
          await prePool.query(`SELECT filename FROM public.crm_schema_migrations ORDER BY filename`)
        ).rows.map((r) => r.filename);
        assert.deepEqual(adoptedRows, resolveOrderedMigrationFiles(SQL_DIR));

        const preAppUrl = new URL(preUrl.toString());
        preAppUrl.username = preRole;
        preAppUrl.password = appPassword;
        preAppPool = createCrmPool(preAppUrl.toString(), { max: 2 });
        preAppPool.on('error', () => {});

        const surviving = await withOrgReadQuery(
          preAppPool,
          ORG_A,
          `SELECT id, name FROM public.crm_companies WHERE id = $1`,
          [seededId],
        );
        assert.deepEqual(surviving.rows, [{ id: seededId, name: 'Pre-Ledger Co' }]);

        const rawPoliciesAfterAdoption = await prePool.query(`
          SELECT count(*)::int AS c
          FROM pg_catalog.pg_policies
          WHERE schemaname = 'public'
            AND tablename LIKE 'crm\\_%' ESCAPE '\\'
            AND tablename <> 'crm_schema_migrations'
            AND (COALESCE(qual, '') ~* 'current_setting' OR COALESCE(qual, '') !~* 'archway_org_id\\(\\)')
        `);
        assert.equal(rawPoliciesAfterAdoption.rows[0].c, 0);

        // Second run is a no-op and preserves archway_org_id() policies.
        await applyCrmMigrations(prePool, { appRole: preRole, appPassword });
      } finally {
        await preAppPool?.end().catch(() => {});
        await prePool?.end().catch(() => {});
        await serverPool.query(`DROP DATABASE IF EXISTS ${preDb} WITH (FORCE)`).catch(() => {});
        await serverPool.query(`DROP ROLE IF EXISTS ${preRole}`).catch(() => {});
      }

      // B. Ledger integrity refusals (checksum mismatch, missing historical file, out-of-order file) + concurrent lock safety.
      const ledgerDb = `crm_ledger_int_${suffix}`;
      const tmpSqlDir = mkdtempSync(path.join(tmpdir(), 'crm-ledger-gate-'));
      let ledgerPool;
      try {
        await serverPool.query(`CREATE DATABASE ${ledgerDb}`);
        const ledgerUrl = new URL(ADMIN_URL);
        ledgerUrl.pathname = `/${ledgerDb}`;
        ledgerPool = createCrmPool(ledgerUrl.toString(), { max: 4 });
        ledgerPool.on('error', () => {});

        const f1 = path.join(tmpSqlDir, '0001_init_fixture.sql');
        const f2 = path.join(tmpSqlDir, '0002_out_of_order.sql');
        const f3 = path.join(tmpSqlDir, '0003_third_fixture.sql');
        const f4 = path.join(tmpSqlDir, '0004_append_only.sql');

        const sql1 = `CREATE TABLE IF NOT EXISTS public.ledger_probe_a (id uuid PRIMARY KEY DEFAULT uuidv7());\n`;
        const sql3 = `CREATE TABLE IF NOT EXISTS public.ledger_probe_b (id uuid PRIMARY KEY DEFAULT uuidv7());\n`;
        writeFileSync(f1, sql1, 'utf8');
        writeFileSync(f3, sql3, 'utf8');

        // Concurrent initial invocations serialize cleanly under the PostgreSQL advisory lock.
        await Promise.all([
          applyCrmMigrations(ledgerPool, { sqlDir: tmpSqlDir }),
          applyCrmMigrations(ledgerPool, { sqlDir: tmpSqlDir }),
        ]);

        const initialRecorded = (
          await ledgerPool.query(`SELECT filename FROM public.crm_schema_migrations ORDER BY filename`)
        ).rows.map((r) => r.filename);
        assert.deepEqual(initialRecorded, ['0001_init_fixture.sql', '0003_third_fixture.sql']);

        // 1. Checksum mismatch refusal on an already-recorded migration.
        writeFileSync(f1, `${sql1}-- tampered comment\n`, 'utf8');
        await assert.rejects(
          applyCrmMigrations(ledgerPool, { sqlDir: tmpSqlDir }),
          /Migration ledger checksum mismatch for '0001_init_fixture\.sql'/,
        );
        writeFileSync(f1, sql1, 'utf8');

        // 2. Missing historical migration refusal.
        unlinkSync(f3);
        await assert.rejects(
          applyCrmMigrations(ledgerPool, { sqlDir: tmpSqlDir }),
          /recorded migration '0003_third_fixture\.sql' is missing/,
        );
        writeFileSync(f3, sql3, 'utf8');

        // 3. Out-of-order migration predating already-applied 0003 refused.
        writeFileSync(f2, `CREATE TABLE IF NOT EXISTS public.ledger_probe_ooo (id uuid PRIMARY KEY DEFAULT uuidv7());\n`, 'utf8');
        await assert.rejects(
          applyCrmMigrations(ledgerPool, { sqlDir: tmpSqlDir }),
          /refusing out-of-order migration '0002_out_of_order\.sql'/,
        );
        unlinkSync(f2);

        // 4. Appending a new forward-only migration applies cleanly without replaying 0001/0003.
        const markerId = randomUUID();
        writeFileSync(
          f4,
          `CREATE TABLE IF NOT EXISTS public.ledger_probe_c (id uuid PRIMARY KEY);\nINSERT INTO public.ledger_probe_c (id) VALUES ('${markerId}');\n`,
          'utf8',
        );
        await applyCrmMigrations(ledgerPool, { sqlDir: tmpSqlDir });
        await applyCrmMigrations(ledgerPool, { sqlDir: tmpSqlDir });

        const finalRecorded = (
          await ledgerPool.query(`SELECT filename FROM public.crm_schema_migrations ORDER BY filename`)
        ).rows.map((r) => r.filename);
        assert.deepEqual(finalRecorded, ['0001_init_fixture.sql', '0003_third_fixture.sql', '0004_append_only.sql']);
        assert.equal((await ledgerPool.query(`SELECT count(*)::int AS c FROM public.ledger_probe_c`)).rows[0].c, 1);
      } finally {
        rmSync(tmpSqlDir, { recursive: true, force: true });
        await ledgerPool?.end().catch(() => {});
        await serverPool.query(`DROP DATABASE IF EXISTS ${ledgerDb} WITH (FORCE)`).catch(() => {});
      }
    });
  },
);
