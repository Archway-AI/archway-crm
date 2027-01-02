import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  CrmV17Repository,
  withOrgTx,
} from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe(
  'Custom-object and compiled-query keyset cursor pagination live PG18',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const scratch =
      process.env.CRM_TEST_SCRATCH_DB || `crm_custom_pag_${process.pid}_${Date.now()}`;
    const appPassword = 'crm_custom_pag_test_password_2026';
    let serverPool;
    let adminPool;
    let appPool;
    let repo;
    let v17;

    const ctx = {
      orgId: 'org_custom_pag_205',
      actorId: 'admin_pag',
      actorKind: 'person',
      sourceKind: 'bulk',
      role: 'admin',
    };

    const TOTAL_RECORDS = 205;
    const PAGE_LIMIT = 50;

    async function drainAllPages(objectSlug, opts = {}) {
      const allRows = [];
      const pageSizes = [];
      const cursors = [];
      let cursor = null;

      for (let guard = 0; guard < 20; guard++) {
        const res = await repo.queryRecords(ctx, objectSlug, {
          filter: opts.filter ?? null,
          sort: opts.sort ?? null,
          cursor,
          limit: opts.limit ?? PAGE_LIMIT,
        });
        pageSizes.push(res.rows.length);
        for (const row of res.rows) {
          assert.equal(
            Object.prototype.hasOwnProperty.call(row, '_sort_val'),
            false,
            `Row ${row.id} leaked internal _sort_val property`,
          );
        }
        allRows.push(...res.rows);
        if (!res.nextCursor) {
          return { allRows, pageSizes, cursors };
        }
        cursors.push(res.nextCursor);
        cursor = res.nextCursor;
      }
      throw new Error('Pagination loop exceeded guard (infinite pagination detected)');
    }

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      serverPool = createCrmPool(ADMIN_URL);
      await serverPool.query(`DROP DATABASE IF EXISTS ${scratch}`);
      await serverPool.query(`DROP ROLE IF EXISTS ${scratch}`);
      await serverPool.query(`CREATE DATABASE ${scratch}`);
      const url = new URL(ADMIN_URL);
      url.pathname = `/${scratch}`;
      adminPool = createCrmPool(url.toString());
      await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
      url.username = scratch;
      url.password = appPassword;
      appPool = createCrmPool(url.toString());
      repo = new CrmRepository(appPool);
      v17 = new CrmV17Repository(appPool);

      const b2bPack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
      );
      await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

      // Seed 205 workspace_deployment records with intentional ties across page boundaries,
      // microsecond timestamps, zero/decimal numerics, and NULLs (both indexed-null
      // and missing-index rows).
      const seatBuckets = [0, 15.5, 25, 50, 100, 250];
      const tierBuckets = ['starter', 'growth', 'enterprise'];
      const regionBuckets = ['us_east', 'us_west', 'eu_central', 'ap_northeast'];
      const records = [];
      for (let i = 0; i < TOTAL_RECORDS; i++) {
        // 150 non-null seat_capacity (hits exact page boundary before 55 NULLs) + 55 NULLs
        const seatCapacity = i < 150 ? seatBuckets[i % seatBuckets.length] : null;
        // 175 non-null environment_tier (hits mid-page transition before 30 NULLs) + 30 NULLs
        const envTier = i < 175 ? tierBuckets[i % tierBuckets.length] : null;
        // 175 non-null go_live_date with tied groups and microsecond offsets + 30 NULLs
        let goLiveDate = null;
        if (i < 175) {
          const day = String(1 + (Math.floor(i / 7) % 28)).padStart(2, '0');
          // Deliberate microsecond variation on indices 100..120; exact ties on other indices
          const us = i >= 100 && i < 120 ? String((i - 100) * 137).padStart(6, '0') : '123456';
          goLiveDate = `2027-05-${day}T12:00:00.${us}Z`;
        }
        records.push({
          deployment_code: `DEP-${String(i + 1).padStart(4, '0')}`,
          display_name: i % 15 === 0 ? `Shared Tier Account ${i % 3}` : `Deployment Record ${String(i + 1).padStart(4, '0')}`,
          region: regionBuckets[i % regionBuckets.length],
          seat_capacity: seatCapacity,
          environment_tier: envTier,
          go_live_date: goLiveDate,
          active: i % 2 === 0,
        });
      }

      const upserted = await repo.batchUpsert(ctx, 'workspace_deployment', 'deployment_code', records);
      assert.equal(upserted.results.length, TOTAL_RECORDS);

      // Shape created_at timestamps with deterministic ties spanning page boundaries
      // AND sub-millisecond (microsecond) differences across consecutive rows,
      // plus remove crm_field_index rows for 10 NULL-seat_capacity records so LEFT JOIN handles
      // missing index rows identically to NULL index values.
      await withOrgTx(appPool, ctx.orgId, async (client) => {
        const ids = upserted.results.map((r) => r.id);
        const createdAtValues = ids.map((_, idx) => {
          if (idx >= 40 && idx < 65) {
            // 25 identical timestamps spanning page 1 -> page 2 boundary
            return '2026-06-15T10:00:00.555555Z';
          }
          if (idx >= 90 && idx < 115) {
            // Microsecond-separated timestamps spanning page 2 -> page 3 boundary
            const us = String(100000 + (idx - 90) * 17).padStart(6, '0');
            return `2026-06-16T10:00:00.${us}Z`;
          }
          const sec = String(idx % 60).padStart(2, '0');
          const min = String(Math.floor(idx / 60)).padStart(2, '0');
          return `2026-06-10T08:${min}:${sec}.000420Z`;
        });
        await client.query(
          `UPDATE public.crm_custom_records AS r
           SET created_at = u.ts
           FROM unnest($1::uuid[], $2::timestamptz[]) AS u(id, ts)
           WHERE r.id = u.id`,
          [ids, createdAtValues],
        );

        // Delete crm_field_index rows for 10 of the NULL-seat_capacity records to simulate
        // records created before a custom indexed field existed.
        const missingIndexIds = ids.slice(195, 205);
        await client.query(
          `DELETE FROM public.crm_field_index fi
           USING public.crm_field_definitions fd
           WHERE fi.field_id = fd.id
             AND fd.slug = 'seat_capacity'
             AND fi.record_id = ANY($1::uuid[])`,
          [missingIndexIds],
        );
      });
    });

    after(async () => {
      await appPool?.end();
      await adminPool?.end();
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
      await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
      await serverPool?.end();
    });

    it('paginates all 205 custom records on default created_at DESC sort with ties, microseconds, and no leaked _sort_val', async () => {
      const { allRows, pageSizes } = await drainAllPages('workspace_deployment');
      assert.deepEqual(pageSizes, [50, 50, 50, 50, 5]);
      assert.equal(allRows.length, TOTAL_RECORDS);

      const uniqueIds = new Set(allRows.map((r) => String(r.id)));
      assert.equal(uniqueIds.size, TOTAL_RECORDS, 'Expected 205 unique IDs with 0 duplicates');

      for (const row of allRows) {
        assert.ok(row.created_at, `Expected created_at on custom record ${row.id}`);
        assert.ok(row.updated_at, `Expected updated_at on custom record ${row.id}`);
      }

      const expectedIds = await withOrgTx(appPool, ctx.orgId, async (client) => {
        const res = await client.query(
          `SELECT r.id
           FROM public.crm_custom_records r
           JOIN public.crm_object_definitions o ON o.id = r.object_id AND o.org_id = r.org_id
           WHERE o.slug = 'workspace_deployment' AND r.archived_at IS NULL
           ORDER BY r.created_at DESC, r.id DESC`,
        );
        return res.rows.map((r) => String(r.id));
      });
      assert.deepEqual(
        allRows.map((r) => String(r.id)),
        expectedIds,
      );
    });

    it('paginates all 205 custom records on indexed numeric field (seat_capacity) ASC and DESC with ties, zeros, and NULLS LAST', async () => {
      for (const dir of ['desc', 'asc']) {
        const dirSql = dir.toUpperCase();
        const { allRows, pageSizes, cursors } = await drainAllPages('workspace_deployment', {
          sort: { field: 'seat_capacity', dir },
        });
        assert.deepEqual(pageSizes, [50, 50, 50, 50, 5], `seat_capacity ${dir} page sizes`);
        assert.equal(allRows.length, TOTAL_RECORDS);
        assert.equal(new Set(allRows.map((r) => String(r.id))).size, TOTAL_RECORDS);

        // Cursor after page 4 (row 200) must be inside the NULL tail with sort_value === null
        assert.equal(cursors[3]?.sort_value, null, `seat_capacity ${dir} page 4 cursor should have null sort_value`);

        const expectedIds = await withOrgTx(appPool, ctx.orgId, async (client) => {
          const res = await client.query(
            `SELECT r.id
             FROM public.crm_custom_records r
             JOIN public.crm_object_definitions o ON o.id = r.object_id AND o.org_id = r.org_id
             JOIN public.crm_field_definitions fd ON fd.object_id = o.id AND fd.org_id = o.org_id AND fd.slug = 'seat_capacity'
             LEFT JOIN public.crm_field_index fi
               ON fi.org_id = r.org_id AND fi.object_id = r.object_id AND fi.field_id = fd.id AND fi.record_id = r.id
             WHERE o.slug = 'workspace_deployment' AND r.archived_at IS NULL
             ORDER BY fi.val_num ${dirSql} NULLS LAST, r.id ${dirSql}`,
          );
          return res.rows.map((r) => String(r.id));
        });
        assert.deepEqual(
          allRows.map((r) => String(r.id)),
          expectedIds,
          `seat_capacity ${dir} order mismatch`,
        );

        // Last 55 rows must all have null seat_capacity
        const tail = allRows.slice(150);
        assert.equal(tail.length, 55);
        for (const r of tail) {
          assert.equal(r.values_json?.seat_capacity ?? null, null);
        }
      }
    });

    it('paginates all 205 custom records on indexed text field (environment_tier) ASC and DESC with heavy ties and mid-page NULLS LAST', async () => {
      for (const dir of ['desc', 'asc']) {
        const dirSql = dir.toUpperCase();
        const { allRows, pageSizes, cursors } = await drainAllPages('workspace_deployment', {
          sort: { field: 'environment_tier', dir },
        });
        assert.deepEqual(pageSizes, [50, 50, 50, 50, 5], `environment_tier ${dir} page sizes`);
        assert.equal(allRows.length, TOTAL_RECORDS);
        assert.equal(new Set(allRows.map((r) => String(r.id))).size, TOTAL_RECORDS);
        assert.equal(cursors[3]?.sort_value, null, `environment_tier ${dir} page 4 cursor should have null sort_value`);

        const expectedIds = await withOrgTx(appPool, ctx.orgId, async (client) => {
          const res = await client.query(
            `SELECT r.id
             FROM public.crm_custom_records r
             JOIN public.crm_object_definitions o ON o.id = r.object_id AND o.org_id = r.org_id
             JOIN public.crm_field_definitions fd ON fd.object_id = o.id AND fd.org_id = o.org_id AND fd.slug = 'environment_tier'
             LEFT JOIN public.crm_field_index fi
               ON fi.org_id = r.org_id AND fi.object_id = r.object_id AND fi.field_id = fd.id AND fi.record_id = r.id
             WHERE o.slug = 'workspace_deployment' AND r.archived_at IS NULL
             ORDER BY fi.val_text ${dirSql} NULLS LAST, r.id ${dirSql}`,
          );
          return res.rows.map((r) => String(r.id));
        });
        assert.deepEqual(
          allRows.map((r) => String(r.id)),
          expectedIds,
          `environment_tier ${dir} order mismatch`,
        );
      }
    });

    it('paginates all 205 custom records on indexed timestamp field (go_live_date) and core display_name ASC/DESC without drift', async () => {
      for (const dir of ['desc', 'asc']) {
        const dirSql = dir.toUpperCase();
        const { allRows, pageSizes } = await drainAllPages('workspace_deployment', {
          sort: { field: 'go_live_date', dir },
        });
        assert.deepEqual(pageSizes, [50, 50, 50, 50, 5]);
        assert.equal(new Set(allRows.map((r) => String(r.id))).size, TOTAL_RECORDS);

        const expectedIds = await withOrgTx(appPool, ctx.orgId, async (client) => {
          const res = await client.query(
            `SELECT r.id
             FROM public.crm_custom_records r
             JOIN public.crm_object_definitions o ON o.id = r.object_id AND o.org_id = r.org_id
             JOIN public.crm_field_definitions fd ON fd.object_id = o.id AND fd.org_id = o.org_id AND fd.slug = 'go_live_date'
             LEFT JOIN public.crm_field_index fi
               ON fi.org_id = r.org_id AND fi.object_id = r.object_id AND fi.field_id = fd.id AND fi.record_id = r.id
             WHERE o.slug = 'workspace_deployment' AND r.archived_at IS NULL
             ORDER BY fi.val_ts ${dirSql} NULLS LAST, r.id ${dirSql}`,
          );
          return res.rows.map((r) => String(r.id));
        });
        assert.deepEqual(
          allRows.map((r) => String(r.id)),
          expectedIds,
          `go_live_date ${dir} order mismatch`,
        );
      }

      // Core column ASC sort on custom object
      const { allRows: nameRows, pageSizes: namePages } = await drainAllPages('workspace_deployment', {
        sort: { field: 'display_name', dir: 'asc' },
      });
      assert.deepEqual(namePages, [50, 50, 50, 50, 5]);
      assert.equal(new Set(nameRows.map((r) => String(r.id))).size, TOTAL_RECORDS);
    });

    it('paginates standard objects with nullable date and tied money columns and preserves v17 analytics compatibility', async () => {
      // Seed 15 deals with ties and NULL close_date, paginate with limit=4
      for (let i = 0; i < 15; i++) {
        await repo.createRecord(ctx, 'deal', {
          title: `Deal ${String(i + 1).padStart(2, '0')}`,
          amount_cents: i < 10 ? (i % 3) * 100000 : 0,
          close_date: i < 9 ? `2027-07-0${1 + (i % 3)}` : null,
        });
      }

      for (const dir of ['desc', 'asc']) {
        const dirSql = dir.toUpperCase();
        const { allRows, pageSizes } = await drainAllPages('deal', {
          sort: { field: 'close_date', dir },
          limit: 4,
        });
        assert.deepEqual(pageSizes, [4, 4, 4, 3]);
        assert.equal(new Set(allRows.map((r) => String(r.id))).size, 15);
        const expectedIds = await withOrgTx(appPool, ctx.orgId, async (client) => {
          const res = await client.query(
            `SELECT id FROM public.crm_deals WHERE archived_at IS NULL ORDER BY close_date ${dirSql} NULLS LAST, id ${dirSql}`,
          );
          return res.rows.map((r) => String(r.id));
        });
        assert.deepEqual(
          allRows.map((r) => String(r.id)),
          expectedIds,
          `deal close_date ${dir} order mismatch`,
        );
      }

      // Tied bigint money sort on standard deal + exact-multiple-of-limit boundary (15 / 5 = 3 full pages + empty terminator)
      for (const dir of ['desc', 'asc']) {
        const dirSql = dir.toUpperCase();
        const { allRows, pageSizes } = await drainAllPages('deal', {
          sort: { field: 'amount_cents', dir },
          limit: 5,
        });
        assert.deepEqual(pageSizes, [5, 5, 5, 0]);
        assert.equal(new Set(allRows.map((r) => String(r.id))).size, 15);
        const expectedIds = await withOrgTx(appPool, ctx.orgId, async (client) => {
          const res = await client.query(
            `SELECT id FROM public.crm_deals WHERE archived_at IS NULL ORDER BY amount_cents ${dirSql} NULLS LAST, id ${dirSql}`,
          );
          return res.rows.map((r) => String(r.id));
        });
        assert.deepEqual(
          allRows.map((r) => String(r.id)),
          expectedIds,
          `deal amount_cents ${dir} order mismatch`,
        );
      }

      // Ensure v17 liftKernelScope continues to lift default-sort compiled queries cleanly
      const depAnalytics = await v17.runCustomAnalyticsQuery(ctx, {
        object_slug: 'workspace_deployment',
        metric: 'count',
      });
      assert.equal(depAnalytics.rows[0]?.record_count, TOTAL_RECORDS);

      const dealAnalytics = await v17.runCustomAnalyticsQuery(ctx, {
        object_slug: 'deal',
        metric: 'count',
      });
      assert.equal(dealAnalytics.rows[0]?.record_count, 15);
    });
  },
);
