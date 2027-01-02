import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  resolveOrderedMigrationFiles,
  withOrgTx,
} from '../dist/index.js';

const SQL_DIR = fileURLToPath(new URL('../../../sql', import.meta.url));
const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('SQL migration prefix uniqueness and ordering', () => {
  it('assigns every sql/NNNN_*.sql migration a unique 4-digit numeric prefix in strictly ascending order', () => {
    const allSql = readdirSync(SQL_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    const numberedFiles = allSql.filter((f) => /^\d/.test(f));
    assert.ok(numberedFiles.length >= 21, `expected at least 21 numbered SQL migrations, got ${numberedFiles.length}`);

    const seenPrefixes = new Map();
    let prevSeq = 0;
    for (const file of numberedFiles) {
      const match = /^(\d{4})_.+\.sql$/.exec(file);
      assert.ok(match, `migration filename '${file}' must match NNNN_<name>.sql`);
      const prefix = match[1];
      assert.equal(
        seenPrefixes.has(prefix),
        false,
        `duplicate SQL migration prefix '${prefix}': '${seenPrefixes.get(prefix)}' and '${file}'`,
      );
      const seq = Number(prefix);
      assert.ok(
        seq > prevSeq,
        `SQL migration '${file}' (${seq}) must be strictly ascending after ${String(prevSeq).padStart(4, '0')}`,
      );
      seenPrefixes.set(prefix, file);
      prevSeq = seq;
    }

    assert.equal(seenPrefixes.get('0020'), '0020_harden_definer_search_path_and_temp.sql');
    assert.equal(seenPrefixes.get('0021'), '0021_v25_pipeline_customization.sql');
    assert.deepEqual(resolveOrderedMigrationFiles(SQL_DIR), numberedFiles);
  });

  it('rejects duplicate 4-digit prefixes, malformed prefixes, and 0000 slots', () => {
    const withFixtureDir = (files, fn) => {
      const dir = mkdtempSync(path.join(tmpdir(), 'crm-sql-mig-'));
      try {
        for (const name of files) writeFileSync(path.join(dir, name), '-- fixture\n', 'utf8');
        fn(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    withFixtureDir(
      ['0001_init.sql', '0020_harden_definer.sql', '0020_v25_pipelines.sql'],
      (dir) => {
        assert.throws(
          () => resolveOrderedMigrationFiles(dir),
          /Duplicate SQL migration prefix '0020'/,
        );
      },
    );

    withFixtureDir(['0001_init.sql', '021_bad_width.sql'], (dir) => {
      assert.throws(
        () => resolveOrderedMigrationFiles(dir),
        /Invalid SQL migration filename '021_bad_width\.sql'/,
      );
    });

    withFixtureDir(['0000_zero.sql', '0001_init.sql'], (dir) => {
      assert.throws(
        () => resolveOrderedMigrationFiles(dir),
        /strictly ascending/,
      );
    });

    withFixtureDir(['0001_init.sql', '0002_next.sql', 'setup-app-role.sql'], (dir) => {
      assert.deepEqual(resolveOrderedMigrationFiles(dir), ['0001_init.sql', '0002_next.sql']);
    });
  });
});

describe('PostgreSQL SECURITY DEFINER search_path & TEMP hardening SQL invariants', () => {
  const sql0020 = readFileSync(path.join(SQL_DIR, '0020_harden_definer_search_path_and_temp.sql'), 'utf8');
  const setupRoleSql = readFileSync(path.join(SQL_DIR, 'setup-app-role.sql'), 'utf8');

  it('hardens all CRM functions in 0020 and revokes database TEMP from PUBLIC and crm_app', () => {
    assert.match(sql0020, /ALTER FUNCTION public\.crm_discover_active_orgs\(integer\) SET search_path = pg_catalog, pg_temp;/);
    assert.match(sql0020, /ALTER FUNCTION public\.crm_reject_immutable_change\(\) SET search_path = pg_catalog, pg_temp;/);
    assert.match(sql0020, /ALTER FUNCTION public\.crm_cosine_similarity\(real\[\], real\[\]\) SET search_path = pg_catalog, pg_temp;/);
    assert.match(sql0020, /REVOKE ALL ON FUNCTION public\.crm_discover_active_orgs\(integer\) FROM PUBLIC;/);
    assert.match(sql0020, /REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC/);
    assert.match(sql0020, /REVOKE TEMPORARY ON DATABASE %I FROM %I/);
    assert.match(sql0020, /ARRAY\['search_path=pg_catalog, pg_temp'\]/);
  });

  it('revokes database TEMP from PUBLIC and app_role in sql/setup-app-role.sql', () => {
    assert.match(setupRoleSql, /REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC, %I/);
    assert.match(setupRoleSql, /has_database_privilege\('public', current_database\(\), 'TEMP'\)/);
    assert.match(setupRoleSql, /has_database_privilege\(app_role, current_database\(\), 'TEMP'\)/);
    assert.match(setupRoleSql, /REVOKE ALL ON FUNCTION public\.crm_discover_active_orgs\(integer\) FROM PUBLIC/);
    assert.match(setupRoleSql, /REVOKE ALL ON FUNCTION public\.crm_connections_due_orgs\(text\) FROM PUBLIC/);
    assert.match(setupRoleSql, /REVOKE ALL ON FUNCTION public\.crm_buyer_effect_due_orgs\(integer\) FROM PUBLIC/);
    assert.match(
      setupRoleSql,
      /REVOKE ALL ON FUNCTION public\.crm_hybrid_search_candidate_ids\(text\[\], text, text, boolean, text, uuid\[\]\) FROM PUBLIC/,
    );
  });

  it('requires every SECURITY DEFINER function in migrations after 0020 to pin pg_catalog, pg_temp', () => {
    const files = readdirSync(SQL_DIR)
      .filter((f) => /^\d{4}_.+\.sql$/.test(f))
      .sort();

    for (const file of files) {
      const seq = Number(file.slice(0, 4));
      if (seq <= 20) continue;
      const text = readFileSync(path.join(SQL_DIR, file), 'utf8');
      for (const match of text.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([^\s(]+)\s*\([^)]*\)[\s\S]*?AS\s+\$/gi)) {
        if (!/SECURITY\s+DEFINER/i.test(match[0])) continue;
        assert.match(
          match[0],
          /SET\s+search_path\s*=\s*pg_catalog\s*,\s*pg_temp\b/i,
          `${file}: ${match[1]} must set search_path = pg_catalog, pg_temp`,
        );
      }
    }
  });
});

describe('PostgreSQL SECURITY DEFINER search_path & TEMP hardening on live Postgres 18', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const run = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const scratch = `crm_definer_test_${run}`;
  const appPassword = 'crm_definer_harden_pw_2026!';
  const ORG_A = `org_def_a_${run}`;
  const ORG_B = `org_def_b_${run}`;
  let serverPool;
  let adminPool;
  let appPool;

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    adminPool.on('error', () => {});
    // Apply twice to confirm full migration replay safety.
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    appPool.on('error', () => {});
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('pins search_path=pg_catalog, pg_temp on every SECURITY DEFINER and CRM helper function and revokes PUBLIC EXECUTE', async () => {
    const res = await adminPool.query(
      `SELECT p.oid::regprocedure::text AS sig,
              p.prosecdef,
              p.proconfig,
              has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
              has_function_privilege($1, p.oid, 'EXECUTE') AS app_exec
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND NOT EXISTS (
            SELECT 1
              FROM pg_catalog.pg_depend d
             WHERE d.classid = 'pg_catalog.pg_proc'::regclass
               AND d.objid = p.oid
               AND d.deptype = 'e'
          )
        ORDER BY 1`,
      [scratch],
    );

    const expectedDefiners = [
      'crm_buyer_effect_due_orgs(integer)',
      'crm_connections_due_orgs(text)',
      'crm_discover_active_orgs(integer)',
      'crm_hybrid_search_candidate_ids(text[],text,text,boolean,text,uuid[])',
    ];
    const definers = res.rows.filter((r) => r.prosecdef).map((r) => r.sig).sort();
    assert.deepEqual(definers, expectedDefiners);

    const byName = new Map(res.rows.map((r) => [r.sig, r]));
    for (const sig of [
      ...expectedDefiners,
      'crm_reject_immutable_change()',
      'crm_cosine_similarity(real[],real[])',
    ]) {
      const row = byName.get(sig);
      assert.ok(row, `missing function ${sig} in pg_proc`);
      assert.ok(
        Array.isArray(row.proconfig) && row.proconfig.includes('search_path=pg_catalog, pg_temp'),
        `${sig} proconfig must include search_path=pg_catalog, pg_temp, got ${JSON.stringify(row.proconfig)}`,
      );
      assert.equal(row.pub_exec, false, `${sig} must revoke EXECUTE from PUBLIC`);
    }

    for (const sig of expectedDefiners) assert.equal(byName.get(sig).app_exec, true, sig);
    assert.equal(byName.get('crm_cosine_similarity(real[],real[])').app_exec, true);
    assert.equal(byName.get('crm_reject_immutable_change()').app_exec, false);
  });

  it('revokes TEMPORARY on database from PUBLIC and runtime role and blocks CREATE TEMP TABLE', async () => {
    const privs = await adminPool.query(
      `SELECT has_database_privilege('public', current_database(), 'TEMP') AS pub_temp,
              has_database_privilege($1, current_database(), 'TEMP') AS app_temp`,
      [scratch],
    );
    assert.deepEqual(privs.rows, [{ pub_temp: false, app_temp: false }]);

    await assert.rejects(appPool.query('CREATE TEMP TABLE pg_temp_probe (x int)'), { code: '42501' });

    // Re-granting TEMP and re-running setup-app-role.sql must converge back to revoked.
    await adminPool.query(`GRANT TEMPORARY ON DATABASE ${scratch} TO ${scratch}`);
    const roleSql = readFileSync(path.join(SQL_DIR, 'setup-app-role.sql'), 'utf8');
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('crm.app_role', $1, true)`, [scratch]);
      await client.query(`SELECT set_config('crm.app_password', $1, true)`, [appPassword]);
      await client.query(roleSql);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    await assert.rejects(appPool.query('CREATE TEMP TABLE pg_temp_probe_after (x int)'), { code: '42501' });

    // Verify 0020 itself revokes TEMP from literal `crm_app` (when present) while preserving crm_app EXECUTE.
    const existingCrmApp = await adminPool.query(
      `SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = 'crm_app'`,
    );
    let createdLiteralCrmApp = false;
    try {
      if (existingCrmApp.rows.length === 0) {
        try {
          await adminPool.query(
            `CREATE ROLE crm_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`,
          );
          createdLiteralCrmApp = true;
        } catch (err) {
          if (err?.code !== '42710') throw err;
        }
      }
      if (!existingCrmApp.rows[0]?.rolsuper) {
        await adminPool.query(`GRANT TEMPORARY ON DATABASE ${scratch} TO crm_app`);
        await adminPool.query(readFileSync(path.join(SQL_DIR, '0020_harden_definer_search_path_and_temp.sql'), 'utf8'));
        const check = await adminPool.query(
          `SELECT has_database_privilege('crm_app', current_database(), 'TEMP') AS has_temp,
                  has_function_privilege('crm_app', 'public.crm_discover_active_orgs(integer)', 'EXECUTE') AS has_exec,
                  has_function_privilege('public', 'public.crm_discover_active_orgs(integer)', 'EXECUTE') AS pub_exec`,
        );
        assert.deepEqual(check.rows, [{ has_temp: false, has_exec: true, pub_exec: false }]);
      }
    } finally {
      if (createdLiteralCrmApp) {
        await adminPool.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM crm_app`);
        await adminPool.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM crm_app`);
        await adminPool.query(`REVOKE ALL ON DATABASE ${scratch} FROM crm_app`);
        // Never DROP the cluster-global `crm_app` role here: parallel test suites run
        // migrations that check `pg_roles` and GRANT to `crm_app`, so dropping it creates
        // a cross-database TOCTOU race (42704). Revoking grants on `${scratch}` is sufficient.
      }
    }
  });

  it('executes crm_discover_active_orgs, crm_cosine_similarity, and crm_reject_immutable_change cleanly under pg_catalog, pg_temp', async () => {
    for (const org of [ORG_B, ORG_A]) {
      await withOrgTx(appPool, org, (client) =>
        client.query(`INSERT INTO public.crm_deals (org_id, title, stage_slug) VALUES ($1, 'Deal', 'qualification')`, [org]),
      );
    }

    const discovered = await appPool.query('SELECT org_id FROM public.crm_discover_active_orgs($1)', [500]);
    assert.deepEqual(discovered.rows.map((r) => r.org_id), [ORG_A, ORG_B]);

    // Direct tenant table query outside org context remains fail-closed under FORCE RLS.
    assert.equal((await appPool.query('SELECT * FROM public.crm_deals')).rows.length, 0);

    const simSame = await appPool.query(
      'SELECT public.crm_cosine_similarity(ARRAY[1, 0]::real[], ARRAY[1, 0]::real[]) AS s',
    );
    const simOrtho = await appPool.query(
      'SELECT public.crm_cosine_similarity(ARRAY[1, 0]::real[], ARRAY[0, 1]::real[]) AS s',
    );
    const simMismatch = await appPool.query(
      'SELECT public.crm_cosine_similarity(ARRAY[1, 0]::real[], ARRAY[1]::real[]) AS s',
    );
    assert.equal(simSame.rows[0].s, 1);
    assert.equal(simOrtho.rows[0].s, 0);
    assert.equal(simMismatch.rows[0].s, 0);

    // Immutability trigger rejects UPDATE on append-only audit table even when invoked under hardened search_path.
    const auditId = await withOrgTx(appPool, ORG_A, async (client) => {
      const inserted = await client.query(
        `INSERT INTO public.crm_audit_events (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         VALUES ($1, 'deal', $2, 'deal.created', 'ui', 'person', 'actor_1', '{}'::jsonb)
         RETURNING id`,
        [ORG_A, randomUUID()],
      );
      return inserted.rows[0].id;
    });
    await assert.rejects(
      adminPool.query(`UPDATE public.crm_audit_events SET action = 'tampered' WHERE id = $1`, [auditId]),
      /immutable and append-only/,
    );
  });

  it('defeats pg_temp function shadowing inside hardened functions even if TEMP is temporarily granted', async () => {
    await adminPool.query(`GRANT TEMPORARY ON DATABASE ${scratch} TO ${scratch}`);
    const client = await appPool.connect();
    try {
      await client.query(`
        CREATE FUNCTION pg_temp.array_length(anyarray, integer) RETURNS integer
        LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'pg_temp.array_length hijacked search_path!';
        END;
        $$
      `);

      const sim = await client.query(
        'SELECT public.crm_cosine_similarity(ARRAY[3, 4]::real[], ARRAY[3, 4]::real[]) AS s',
      );
      assert.ok(Math.abs(sim.rows[0].s - 1) < 1e-9);

      const discovered = await client.query('SELECT org_id FROM public.crm_discover_active_orgs($1)', [500]);
      assert.deepEqual(discovered.rows.map((r) => r.org_id), [ORG_A, ORG_B]);
    } finally {
      client.release(true);
      await adminPool.query(`REVOKE TEMPORARY ON DATABASE ${scratch} FROM ${scratch}`);
    }
  });
});
