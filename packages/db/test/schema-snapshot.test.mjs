import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool } from '../dist/index.js';
import { runPgDumpSchema } from '../../../scripts/db-schema.mjs';

const SCHEMA_SQL_URL = new URL('../../../sql/schema.sql', import.meta.url);
const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe(
  'PostgreSQL 18 schema snapshot & table comments',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    it('documents every crm_* table with COMMENT ON TABLE and keeps sql/schema.sql drift-free', async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      const scratchDb = `crm_schema_test_${randomBytes(5).toString('hex')}`;
      const serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
      let scratchPool;
      try {
        await serverPool.query(`CREATE DATABASE ${scratchDb}`);
        const scratchUrl = new URL(ADMIN_URL);
        scratchUrl.pathname = `/${scratchDb}`;
        scratchPool = createCrmPool(scratchUrl.toString(), { max: 4, pipeline: false });
        await applyCrmMigrations(scratchPool);

        const { rows } = await scratchPool.query(`
          SELECT
            c.relname AS tablename,
            pg_catalog.obj_description(c.oid, 'pg_class') AS description
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relkind IN ('r', 'p')
          ORDER BY c.relname
        `);

        assert.ok(rows.length >= 80, `expected at least 80 CRM tables, found ${rows.length}`);
        const undocumented = rows
          .filter((r) => !r.description || r.description.trim().length < 10)
          .map((r) => r.tablename);
        assert.deepEqual(
          undocumented,
          [],
          `CRM tables missing COMMENT ON TABLE: ${undocumented.join(', ')}`,
        );

        await scratchPool.end();
        scratchPool = undefined;

        const committed = readFileSync(SCHEMA_SQL_URL, 'utf8').replace(/\r\n/g, '\n');
        const actual = runPgDumpSchema(scratchUrl.toString());
        if (committed !== actual) {
          const a = committed.split('\n');
          const b = actual.split('\n');
          let firstDiff = 'length mismatch';
          for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
            if (a[i] !== b[i]) {
              firstDiff = `line ${i + 1}:\n  expected: ${JSON.stringify(a[i])}\n  actual:   ${JSON.stringify(b[i])}`;
              break;
            }
          }
          assert.fail(
            `sql/schema.sql drifted from fresh PostgreSQL 18 migrations. Run \`pnpm db:schema:dump\` to update.\nFirst difference at ${firstDiff}`,
          );
        }
      } finally {
        await scratchPool?.end().catch(() => {});
        await serverPool.query(`DROP DATABASE IF EXISTS ${scratchDb} WITH (FORCE)`).catch(() => {});
        await serverPool.end().catch(() => {});
      }
    });
  },
);
