import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, withOrgTx } from '../dist/index.js';

const SQL_DIR = fileURLToPath(new URL('../../../sql', import.meta.url));
const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('sql/setup-app-role.sql table coverage and idempotency', () => {
  it('covers every crm_* table across all numbered migrations dynamically and explicitly, preserves append-only tables, and grants sequences', () => {
    const migrationFiles = readdirSync(SQL_DIR)
      .filter((f) => /^\d{4}_.+\.sql$/.test(f))
      .sort();
    assert.ok(migrationFiles.length >= 8, `expected at least 8 migration files, got ${migrationFiles.length}`);

    const migrationTables = new Set();
    for (const file of migrationFiles) {
      const sql = readFileSync(path.join(SQL_DIR, file), 'utf8');
      for (const match of sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?(crm_[a-z0-9_]+)/gi)) {
        migrationTables.add(match[1]);
      }
    }

    assert.ok(migrationTables.size >= 50, `expected >= 50 crm_* tables across migrations, got ${migrationTables.size}`);
    for (const required of [
      'crm_agent_leases',
      'crm_agent_runs',
      'crm_oauth_sealed_bindings',
      'crm_oauth_states',
      'crm_audit_events',
      'crm_config_revisions',
    ]) {
      assert.ok(migrationTables.has(required), `migration table missing: ${required}`);
    }

    const setupSql = readFileSync(path.join(SQL_DIR, 'setup-app-role.sql'), 'utf8');

    // Explicit coverage of every table created across all numbered migrations
    for (const table of migrationTables) {
      assert.ok(
        setupSql.includes(`'${table}'`),
        `sql/setup-app-role.sql known_tables must explicitly include ${table}`,
      );
    }

    // Dynamic discovery of all public.crm_* tables (so running before or after migrations is idempotent)
    assert.match(setupSql, /FROM\s+pg_catalog\.pg_class/i);
    assert.match(setupSql, /c\.relname\s+LIKE\s+'crm\\_\%'\s+ESCAPE\s+'\\'/i);

    // Append-only restrictions preserved on audit & config revision tables
    assert.match(setupSql, /append_only_tables[\s\S]*'crm_audit_events'[\s\S]*'crm_config_revisions'/i);
    assert.match(setupSql, /IF\s+table_name\s*=\s*ANY\s*\(append_only_tables\)\s+THEN[\s\S]*GRANT\s+SELECT,\s*INSERT\s+ON\s+TABLE/i);

    // Sequences covered
    assert.match(setupSql, /GRANT\s+USAGE,\s*SELECT\s+ON\s+ALL\s+SEQUENCES\s+IN\s+SCHEMA\s+public/i);
    assert.match(setupSql, /NOSUPERUSER\s+NOBYPASSRLS/i);
  });

  it(
    'is idempotent when executed both before and after all numbered migrations against live Postgres',
    { skip: !ADMIN_URL && !REQUIRE_PG },
    async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      const appPassword = 'crm_setup_role_idempotency_pw_2026';
      const adminPool = createCrmPool(ADMIN_URL);
      let appPool;
      try {
        const roleSql = readFileSync(path.join(SQL_DIR, 'setup-app-role.sql'), 'utf8');

        // 1. Run setup-app-role.sql BEFORE migrations (must succeed cleanly even on empty/fresh DB)
        const preClient = await adminPool.connect();
        try {
          await preClient.query('BEGIN');
          await preClient.query(`SELECT set_config('crm.app_role', 'crm_app', true)`);
          await preClient.query(`SELECT set_config('crm.app_password', $1, true)`, [appPassword]);
          await preClient.query(roleSql);
          await preClient.query('COMMIT');
        } catch (err) {
          await preClient.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          preClient.release();
        }

        // 2. Run all numbered migrations AND setup-app-role.sql AFTER migrations
        await applyCrmMigrations(adminPool, { appRole: 'crm_app', appPassword });

        // 3. Re-run setup-app-role.sql a second time to verify post-migration idempotency
        const postClient = await adminPool.connect();
        try {
          await postClient.query('BEGIN');
          await postClient.query(`SELECT set_config('crm.app_role', 'crm_app', true)`);
          await postClient.query(`SELECT set_config('crm.app_password', $1, true)`, [appPassword]);
          await postClient.query(roleSql);
          await postClient.query('COMMIT');
        } catch (err) {
          await postClient.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          postClient.release();
        }

        const parsed = new URL(ADMIN_URL);
        parsed.username = 'crm_app';
        parsed.password = appPassword;
        appPool = createCrmPool(parsed.toString());

        // 4. Verify crm_app can read/write 0007 & 0008 tables without 42501 permission denied
        await withOrgTx(appPool, 'org_role_check', async (client) => {
          for (const tbl of [
            'crm_agent_leases',
            'crm_agent_runs',
            'crm_oauth_sealed_bindings',
            'crm_oauth_states',
          ]) {
            const res = await client.query(`SELECT count(*)::int AS c FROM public.${tbl}`);
            assert.equal(typeof res.rows[0]?.c, 'number');
          }
        });

        const claims = await appPool.query(
          `SELECT has_column_privilege('crm_cadence_dispatch_claims', 'run_id', 'INSERT') AS can_claim,
                  has_column_privilege('crm_cadence_dispatch_claims', 'receipt_id', 'UPDATE') AS can_ack,
                  has_column_privilege('crm_cadence_dispatch_claims', 'run_id', 'UPDATE') AS can_reassign,
                  has_table_privilege('crm_cadence_dispatch_claims', 'DELETE') AS can_delete`,
        );
        assert.deepEqual(claims.rows[0], { can_claim: true, can_ack: true, can_reassign: false, can_delete: false });

        // 5. Verify crm_app does NOT hold UPDATE or DELETE privileges on append-only tables
        const privRes = await adminPool.query(
          `SELECT table_name,
                  has_table_privilege('crm_app', format('public.%I', table_name), 'SELECT') AS can_select,
                  has_table_privilege('crm_app', format('public.%I', table_name), 'INSERT') AS can_insert,
                  has_table_privilege('crm_app', format('public.%I', table_name), 'UPDATE') AS can_update,
                  has_table_privilege('crm_app', format('public.%I', table_name), 'DELETE') AS can_delete
           FROM unnest(ARRAY['crm_audit_events', 'crm_config_revisions']) AS table_name`,
        );
        for (const row of privRes.rows) {
          assert.equal(row.can_select, true, `${row.table_name} should grant SELECT`);
          assert.equal(row.can_insert, true, `${row.table_name} should grant INSERT`);
          assert.equal(row.can_update, false, `${row.table_name} must NOT grant UPDATE`);
          assert.equal(row.can_delete, false, `${row.table_name} must NOT grant DELETE`);
        }
      } finally {
        await appPool?.end();
        await adminPool.end();
      }
    },
  );
});
