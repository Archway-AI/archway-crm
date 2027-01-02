import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { applyCrmMigrations, assertNonPrivilegedRuntimeRole, createCrmPool, withOrgTx } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const SQL_DIR = fileURLToPath(new URL('../../../sql', import.meta.url));

const WAVE12_NEW_TABLES = [
  'crm_migration_jobs',
  'crm_migration_job_chunks',
  'crm_migration_job_items',
  'crm_mailbox_backfill_jobs',
  'crm_mailbox_reply_probes',
  'crm_record_merge_snapshots',
  'crm_subscriptions',
  'crm_subscription_revisions',
];

const WAVE12_SCALE_INDEXES = [
  'crm_activities_org_rec_occurred_id_idx',
  'crm_activities_org_occurred_id_idx',
  'crm_activities_helpdesk_rec_occurred_idx',
  'crm_activities_email_thread_cover_idx',
  'crm_audit_events_org_rec_occurred_id_idx',
  'crm_deals_pipeline_stage_updated_idx',
  'crm_deals_pipeline_agg_cover_idx',
  'crm_deals_org_created_id_idx',
  'crm_deals_org_updated_id_idx',
  'crm_deals_org_company_amount_idx',
  'crm_deals_org_primary_person_idx',
  'crm_deals_org_subscription_contract_idx',
  'crm_companies_org_arr_updated_idx',
  'crm_companies_org_created_id_idx',
  'crm_people_org_created_id_idx',
  'crm_people_org_owner_created_idx',
  'crm_people_nonempty_emails_json_idx',
  'crm_people_nonempty_custom_fields_idx',
  'crm_deal_line_items_org_deal_idx',
  'crm_quote_line_items_org_quote_created_idx',
  'crm_quotes_org_deal_version_idx',
  'crm_fi_val_text_trgm_idx',
];

function makeDbUrl(baseUrl, dbName, creds) {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  if (creds) {
    u.username = creds.user;
    u.password = creds.password;
  }
  return u.toString();
}

async function expectPgError(client, expectedCode, sql, params = [], message) {
  await client.query('SAVEPOINT expect_err');
  try {
    await assert.rejects(
      client.query(sql, params),
      (err) => err?.code === expectedCode,
      message ?? `Expected PostgreSQL SQLSTATE ${expectedCode}`,
    );
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT expect_err');
    await client.query('RELEASE SAVEPOINT expect_err');
  }
}

describe(
  'Wave 12 migrations 0039 and 0040 live PostgreSQL 18 verification',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    it('applies fresh 0001..0040 with 111 FORCE RLS tables, 22 scale indexes, strict tenant isolation, and constraints', async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      const suffix = randomBytes(5).toString('hex');
      const dbName = `crm_w12_fresh_${suffix}`;
      const appRole = `crm_app_w12_${suffix}`;
      const appPassword = `w12_pw_${randomBytes(16).toString('hex')}`;

      const serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
      serverPool.on('error', () => {});
      let adminPool;
      let appPool;

      try {
        await serverPool.query(`CREATE DATABASE ${dbName}`);
        adminPool = createCrmPool(makeDbUrl(ADMIN_URL, dbName), { max: 4, pipeline: false });
        adminPool.on('error', () => {});

        await applyCrmMigrations(adminPool, { appRole, appPassword });

        const meta = (
          await adminPool.query(`
            SELECT
              (SELECT count(*)::int FROM public.crm_schema_migrations) AS mig_count,
              (SELECT count(*)::int FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relkind = 'r'
                 AND c.relname LIKE 'crm_%' AND c.relname <> 'crm_schema_migrations'
                 AND c.relrowsecurity = true AND c.relforcerowsecurity = true) AS rls_tables
          `)
        ).rows[0];
        assert.ok(meta.mig_count >= 40, `Expected >= 40 applied migrations, got ${meta.mig_count}`);
        assert.equal(meta.rls_tables, 112, `Expected 112 FORCE RLS tables, got ${meta.rls_tables}`);

        const idxRes = await adminPool.query(
          `SELECT indexname FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND indexname = ANY($1::text[])`,
          [WAVE12_SCALE_INDEXES],
        );
        const foundIndexes = new Set(idxRes.rows.map((r) => r.indexname));
        for (const idx of WAVE12_SCALE_INDEXES) {
          assert.ok(foundIndexes.has(idx), `Missing scale index from 0039: ${idx}`);
        }

        const rlsNew = await adminPool.query(
          `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                  pg_catalog.obj_description(c.oid, 'pg_class') AS comment
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
           ORDER BY c.relname`,
          [WAVE12_NEW_TABLES],
        );
        assert.equal(rlsNew.rows.length, 8);
        for (const row of rlsNew.rows) {
          assert.equal(row.relrowsecurity, true, `${row.relname} must enable RLS`);
          assert.equal(row.relforcerowsecurity, true, `${row.relname} must FORCE RLS`);
          assert.ok(row.comment && row.comment.length >= 20, `${row.relname} must have COMMENT ON TABLE`);
        }

        await adminPool.end();
        adminPool = undefined;

        appPool = createCrmPool(makeDbUrl(ADMIN_URL, dbName, { user: appRole, password: appPassword }), {
          max: 4,
          pipeline: false,
        });
        appPool.on('error', () => {});
        await assertNonPrivilegedRuntimeRole(appPool);

        const orgA = `org_w12_a_${suffix}`;
        const orgB = `org_w12_b_${suffix}`;
        const sha = 'b'.repeat(64);
        const quoteId = randomUUID();

        // Seed all 8 new tables under orgA and orgB through unprivileged crm_app
        const seedOrg = async (orgId) =>
          withOrgTx(appPool, orgId, async (client) => {
            const comp = (
              await client.query(
                `INSERT INTO public.crm_companies (org_id, name, domain_norm)
                 VALUES ($1, $2, $3) RETURNING id`,
                [orgId, `Corp ${orgId}`, `${orgId}.example`],
              )
            ).rows[0];
            const comp2 = (
              await client.query(
                `INSERT INTO public.crm_companies (org_id, name, domain_norm)
                 VALUES ($1, $2, $3) RETURNING id`,
                [orgId, `Dup ${orgId}`, `dup-${orgId}.example`],
              )
            ).rows[0];
            const mailbox = (
              await client.query(
                `INSERT INTO public.crm_mailboxes (org_id, owner_id, email_address, provider)
                 VALUES ($1, 'founder', $2, 'gmail') RETURNING id`,
                [orgId, `founder@${orgId}.example`],
              )
            ).rows[0];
            const job = (
              await client.query(
                `INSERT INTO public.crm_migration_jobs (org_id, source, created_by)
                 VALUES ($1, 'hubspot', 'founder') RETURNING id`,
                [orgId],
              )
            ).rows[0];
            await client.query(
              `INSERT INTO public.crm_migration_job_chunks
                 (org_id, job_id, entity_type, chunk_index, file_sha256, row_start, row_count, payload_csv)
               VALUES ($1, $2, 'company', 0, $3, 0, 1, 'name\nAcme\n')`,
              [orgId, job.id, sha],
            );
            await client.query(
              `INSERT INTO public.crm_migration_job_items
                 (org_id, job_id, entity_type, action, record_id, source_row_number, source_external_id)
               VALUES ($1, $2, 'company', 'created', $3, 1, 'hs_1')`,
              [orgId, job.id, comp.id],
            );
            const backfill = (
              await client.query(
                `INSERT INTO public.crm_mailbox_backfill_jobs
                   (org_id, mailbox_id, provider, window_days, anchor_at, since_at, created_by)
                 VALUES ($1, $2, 'gmail', 90, now(), now() - interval '90 days', 'founder')
                 RETURNING id`,
                [orgId, mailbox.id],
              )
            ).rows[0];
            await client.query(
              `INSERT INTO public.crm_mailbox_reply_probes
                 (org_id, mailbox_id, probe_token_hash, reply_to_address, target_address, expires_at, created_by)
               VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour', 'founder')`,
              [orgId, mailbox.id, sha, `reply+${orgId}@example.com`, `probe@${orgId}.example`],
            );
            await client.query(
              `INSERT INTO public.crm_record_merge_snapshots
                 (org_id, object_slug, winner_id, loser_id, winner_before_json, loser_before_json, winner_updated_at_after, merged_by)
               VALUES ($1, 'company', $2, $3, '{}'::jsonb, '{}'::jsonb, now(), 'founder')`,
              [orgId, comp.id, comp2.id],
            );
            const sub = (
              await client.query(
                `INSERT INTO public.crm_subscriptions
                   (org_id, company_id, external_contract_key, plan_name, currency, billing_interval, status,
                    current_arr_cents, current_mrr_cents, seat_count, started_on, current_term_start, current_term_end)
                 VALUES ($1, $2, 'ext_sub_1', 'Growth Annual', 'USD', 'annual', 'active',
                         1200000, 100000, 10, '2026-01-01', '2026-01-01', '2026-12-31')
                 RETURNING id`,
                [orgId, comp.id],
              )
            ).rows[0];
            const rev = (
              await client.query(
                `INSERT INTO public.crm_subscription_revisions
                   (org_id, subscription_id, revision_num, event_type, effective_from, currency,
                    previous_arr_cents, new_arr_cents, previous_mrr_cents, new_mrr_cents, source_quote_id, created_by)
                 VALUES ($1, $2, 1, 'expansion', '2026-06-01', 'USD', 1200000, 1800000, 100000, 150000, $3, 'founder')
                 RETURNING id, delta_arr_cents`,
                [orgId, sub.id, quoteId],
              )
            ).rows[0];
            assert.equal(Number(rev.delta_arr_cents), 600000);
            return { compId: comp.id, mailboxId: mailbox.id, backfillId: backfill.id, subId: sub.id };
          });

        const seededA = await seedOrg(orgA);
        await seedOrg(orgB);

        // Verify strict FORCE RLS tenant isolation and no-DELETE grants across all 8 tables
        for (const table of WAVE12_NEW_TABLES) {
          const unscoped = await appPool.query(`SELECT count(*)::int AS c FROM public.${table}`);
          assert.equal(unscoped.rows[0].c, 0, `${table} must return 0 rows without app.org_id`);

          await withOrgTx(appPool, orgA, async (client) => {
            const rows = (await client.query(`SELECT org_id FROM public.${table}`)).rows;
            assert.equal(rows.length, 1, `${table} must isolate orgA to exactly 1 row`);
            assert.equal(rows[0].org_id, orgA);
            await expectPgError(client, '42501', `DELETE FROM public.${table}`, [], `${table} must deny DELETE to crm_app`);
          });
        }

        // Verify unique indexes, generated delta column, and check constraints
        await withOrgTx(appPool, orgA, async (client) => {
          // 1. crm_mailbox_backfill_active_uidx blocks second active backfill, allows after completion
          await expectPgError(
            client,
            '23505',
            `INSERT INTO public.crm_mailbox_backfill_jobs
               (org_id, mailbox_id, provider, window_days, anchor_at, since_at, created_by)
             VALUES ($1, $2, 'gmail', 30, now(), now() - interval '30 days', 'founder')`,
            [orgA, seededA.mailboxId],
          );
          await client.query(
            `UPDATE public.crm_mailbox_backfill_jobs SET status = 'completed', completed_at = now() WHERE id = $1`,
            [seededA.backfillId],
          );
          await client.query(
            `INSERT INTO public.crm_mailbox_backfill_jobs
               (org_id, mailbox_id, provider, window_days, anchor_at, since_at, created_by)
             VALUES ($1, $2, 'gmail', 30, now(), now() - interval '30 days', 'founder')`,
            [orgA, seededA.mailboxId],
          );

          // 2. crm_sub_revisions_source_quote_uidx blocks duplicate quote revision + verifies negative delta_arr_cents
          await expectPgError(
            client,
            '23505',
            `INSERT INTO public.crm_subscription_revisions
               (org_id, subscription_id, revision_num, event_type, effective_from, currency,
                previous_arr_cents, new_arr_cents, previous_mrr_cents, new_mrr_cents, source_quote_id, created_by)
             VALUES ($1, $2, 2, 'renewal', '2027-01-01', 'USD', 1800000, 1800000, 150000, 150000, $3, 'founder')`,
            [orgA, seededA.subId, quoteId],
          );
          const contraction = (
            await client.query(
              `INSERT INTO public.crm_subscription_revisions
                 (org_id, subscription_id, revision_num, event_type, effective_from, currency,
                  previous_arr_cents, new_arr_cents, previous_mrr_cents, new_mrr_cents, created_by)
               VALUES ($1, $2, 2, 'contraction', '2026-09-01', 'USD', 1800000, 1200000, 150000, 100000, 'founder')
               RETURNING delta_arr_cents`,
              [orgA, seededA.subId],
            )
          ).rows[0];
          assert.equal(Number(contraction.delta_arr_cents), -600000);

          // 3. crm_activities_org_vendor_ext_uidx enforces per-org vendor deduplication
          await client.query(
            `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_id, source_vendor, source_external_id)
             VALUES ($1, 'company', $2, 'note', 'Migrated note', 'importer', 'hubspot', 'note_42')`,
            [orgA, seededA.compId],
          );
          await expectPgError(
            client,
            '23505',
            `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_id, source_vendor, source_external_id)
             VALUES ($1, 'company', $2, 'note', 'Duplicate migrated note', 'importer', 'hubspot', 'note_42')`,
            [orgA, seededA.compId],
          );

          // 4. crm_relationship_scores supports object_slug = 'deal' and response_rate_bps bounds
          const dealId = randomUUID();
          await client.query(
            `INSERT INTO public.crm_relationship_scores
               (org_id, object_slug, record_id, score, tier, touch_count, last_inbound_at, last_outbound_at, response_rate_bps)
             VALUES ($1, 'deal', $2, 78, 'strong', 14, now(), now(), 6500)`,
            [orgA, dealId],
          );
          await expectPgError(
            client,
            '23514',
            `INSERT INTO public.crm_relationship_scores
               (org_id, object_slug, record_id, score, tier, response_rate_bps)
             VALUES ($1, 'deal', $2, 50, 'warm', 10001)`,
            [orgA, randomUUID()],
          );

          // 5. crm_record_merge_snapshots blocks self-merge and crm_subscriptions blocks inverted terms
          await expectPgError(
            client,
            '23514',
            `INSERT INTO public.crm_record_merge_snapshots
               (org_id, object_slug, winner_id, loser_id, winner_before_json, loser_before_json, winner_updated_at_after, merged_by)
             VALUES ($1, 'company', $2, $2, '{}'::jsonb, '{}'::jsonb, now(), 'founder')`,
            [orgA, seededA.compId],
          );
          await expectPgError(
            client,
            '23514',
            `INSERT INTO public.crm_subscriptions
               (org_id, company_id, plan_name, currency, billing_interval, status,
                current_arr_cents, current_mrr_cents, started_on, current_term_start, current_term_end)
             VALUES ($1, $2, 'Invalid Term', 'USD', 'annual', 'active',
                     100000, 10000, '2026-01-01', '2026-06-01', '2026-05-01')`,
            [orgA, seededA.compId],
          );
        });
      } finally {
        await appPool?.end().catch(() => {});
        await adminPool?.end().catch(() => {});
        await serverPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
        await serverPool.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
        await serverPool.end().catch(() => {});
      }
    });

    it('upgrades cleanly from populated 0001..0038 database to 0039..0040 preserving all existing rows', async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      const suffix = randomBytes(5).toString('hex');
      const dbName = `crm_w12_upg_${suffix}`;
      const appRole = `crm_app_w12u_${suffix}`;
      const appPassword = `w12u_pw_${randomBytes(16).toString('hex')}`;
      const preSqlDir = mkdtempSync(path.join(os.tmpdir(), 'crm-w12-pre0038-'));

      const serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
      serverPool.on('error', () => {});
      let adminPool;
      let appPool;

      try {
        for (const f of readdirSync(SQL_DIR)) {
          if (f === 'setup-app-role.sql') {
            copyFileSync(path.join(SQL_DIR, f), path.join(preSqlDir, f));
            continue;
          }
          const m = /^(\d{4})_.+\.sql$/.exec(f);
          if (m && Number(m[1]) <= 38) {
            copyFileSync(path.join(SQL_DIR, f), path.join(preSqlDir, f));
          }
        }

        await serverPool.query(`CREATE DATABASE ${dbName}`);
        adminPool = createCrmPool(makeDbUrl(ADMIN_URL, dbName), { max: 4, pipeline: false });
        adminPool.on('error', () => {});

        // 1. Migrate to 0001..0038 and populate pre-existing tables altered by 0039/0040
        await applyCrmMigrations(adminPool, { sqlDir: preSqlDir, appRole, appPassword });
        const preCount = (await adminPool.query(`SELECT count(*)::int AS c FROM public.crm_schema_migrations`)).rows[0].c;
        assert.equal(preCount, 38);

        const orgId = `org_w12_upg_${suffix}`;
        appPool = createCrmPool(makeDbUrl(ADMIN_URL, dbName, { user: appRole, password: appPassword }), {
          max: 4,
          pipeline: false,
        });
        appPool.on('error', () => {});

        const seeded = await withOrgTx(appPool, orgId, async (client) => {
          const company = (
            await client.query(
              `INSERT INTO public.crm_companies (org_id, name, domain_norm, arr_cents)
               VALUES ($1, 'Legacy Pre-0039 Corp', 'legacy-pre39.example', 2400000) RETURNING id`,
              [orgId],
            )
          ).rows[0];
          const list = (
            await client.query(
              `INSERT INTO public.crm_lists (org_id, slug, name, target_object_slug)
               VALUES ($1, 'vip_accounts', 'VIP Accounts', 'company') RETURNING id`,
              [orgId],
            )
          ).rows[0];
          await client.query(
            `INSERT INTO public.crm_list_entries (org_id, list_id, record_id, entry_values_json)
             VALUES ($1, $2, $3, '{"priority":"high"}'::jsonb)`,
            [orgId, list.id, company.id],
          );
          await client.query(
            `INSERT INTO public.crm_relationship_scores (org_id, object_slug, record_id, score, tier)
             VALUES ($1, 'company', $2, 72, 'strong')`,
            [orgId, company.id],
          );
          await client.query(
            `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_id)
             VALUES ($1, 'company', $2, 'email', 'Pre-upgrade email', 'founder')`,
            [orgId, company.id],
          );
          return { companyId: company.id, listId: list.id };
        });

        await appPool.end();
        appPool = undefined;

        // 2. Upgrade to full 0001..0040 and verify all pre-upgrade rows + new columns/tables
        await applyCrmMigrations(adminPool, { appRole, appPassword });
        const postCount = (await adminPool.query(`SELECT count(*)::int AS c FROM public.crm_schema_migrations`)).rows[0].c;
        assert.ok(postCount >= 40, `Expected >= 40 migrations after upgrade, got ${postCount}`);

        await adminPool.end();
        adminPool = undefined;

        appPool = createCrmPool(makeDbUrl(ADMIN_URL, dbName, { user: appRole, password: appPassword }), {
          max: 4,
          pipeline: false,
        });
        appPool.on('error', () => {});

        await withOrgTx(appPool, orgId, async (client) => {
          const listRow = (
            await client.query(
              `SELECT name, attributes_schema_json, updated_at FROM public.crm_lists WHERE id = $1`,
              [seeded.listId],
            )
          ).rows[0];
          assert.equal(listRow.name, 'VIP Accounts');
          assert.deepEqual(listRow.attributes_schema_json, []);
          assert.ok(listRow.updated_at);

          const scoreRow = (
            await client.query(
              `SELECT score, touch_count FROM public.crm_relationship_scores WHERE object_slug = 'company' AND record_id = $1`,
              [seeded.companyId],
            )
          ).rows[0];
          assert.equal(scoreRow.score, 72);
          assert.equal(scoreRow.touch_count, 0);

          const actRow = (
            await client.query(
              `SELECT summary, source_vendor, source_external_id FROM public.crm_activities WHERE record_id = $1`,
              [seeded.companyId],
            )
          ).rows[0];
          assert.equal(actRow.summary, 'Pre-upgrade email');
          assert.equal(actRow.source_vendor, null);
          assert.equal(actRow.source_external_id, null);
        });
      } finally {
        await appPool?.end().catch(() => {});
        await adminPool?.end().catch(() => {});
        await serverPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
        await serverPool.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
        await serverPool.end().catch(() => {});
        rmSync(preSqlDir, { recursive: true, force: true });
      }
    });
  },
);
