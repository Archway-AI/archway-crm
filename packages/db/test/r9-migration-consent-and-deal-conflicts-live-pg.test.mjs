import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  checkEmailSuppression,
  createCrmPool,
  CrmPhase4Repository,
  CrmRepository,
  findSuppressedEmailsTx,
  suppressAllPersonEmailsTx,
  withOrgTx,
} from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe(
  'Round 9 P0-1 & P0-2: Email identity suppressions, consent-first conflict reconciliation, and order-independent duplicate deal quarantine (live PG18)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const scratch = `crm_r9_mig_${process.pid}_${Date.now()}`;
    const appPassword = 'crm_r9_mig_test_password_2027';
    let serverPool;
    let adminPool;
    let appPool;
    let repo;
    let phase4;
    let b2bPack;

    const baseCtx = {
      actorId: 'admin_r9',
      actorKind: 'person',
      sourceKind: 'bulk',
      role: 'admin',
    };

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      b2bPack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
      );
      serverPool = createCrmPool(ADMIN_URL);
      await serverPool.query(`CREATE DATABASE ${scratch}`);
      const url = new URL(ADMIN_URL);
      url.pathname = `/${scratch}`;
      adminPool = createCrmPool(url.toString());
      await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
      url.username = scratch;
      url.password = appPassword;
      appPool = createCrmPool(url.toString());
      repo = new CrmRepository(appPool);
      phase4 = new CrmPhase4Repository(appPool, repo);
    });

    after(async () => {
      await appPool?.end();
      await adminPool?.end();
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
      await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
      await serverPool?.end();
    });

    it('R9 P0-1 Part A: HubSpot Email,Billing Email,Backup Email,Unsubscribed suppresses ALL 3 addresses in emails_json, crm_contact_email_identities, and crm_email_suppressions', async () => {
      const ctx = { ...baseCtx, orgId: 'org_r9_p0_1a_identities' };
      await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

      const csv = [
        'Email,Billing Email,Backup Email,Unsubscribed',
        'a@example.com,b@example.com,c@example.com,true',
      ].join('\n');

      const dry = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        dryRun: true,
        peopleCsv: csv,
      });
      assert.equal(dry.suppressed_contacts, 1);
      assert.deepEqual(dry.suppressed_emails, ['a@example.com', 'b@example.com', 'c@example.com']);
      assert.equal(dry.conflicts.length, 0);

      const live = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        peopleCsv: csv,
      });
      assert.equal(live.created.people, 1);
      assert.equal(live.suppressed_contacts, 1);
      assert.deepEqual(live.suppressed_emails, ['a@example.com', 'b@example.com', 'c@example.com']);

      const people = (await repo.queryRecords(ctx, 'person', { limit: 10 })).rows;
      assert.equal(people.length, 1);
      assert.equal(people[0].consent_state, 'withdrawn');
      assert.deepEqual([...people[0].emails_json].sort(), [
        'a@example.com',
        'b@example.com',
        'c@example.com',
      ]);
      assert.equal(people[0].custom_fields?.billing_email, undefined);
      assert.equal(people[0].custom_fields?.backup_email, undefined);

      const dbState = await withOrgTx(appPool, ctx.orgId, async (client) => {
        const ids = await client.query(
          `SELECT email_norm FROM public.crm_contact_email_identities WHERE person_id = $1 ORDER BY email_norm ASC`,
          [people[0].id],
        );
        const sups = await client.query(
          `SELECT email_norm, status FROM public.crm_email_suppressions ORDER BY email_norm ASC`,
        );
        const found = await findSuppressedEmailsTx(client, [
          'a@example.com',
          'b@example.com',
          'c@example.com',
        ]);
        return {
          identities: ids.rows.map((r) => r.email_norm),
          suppressions: sups.rows,
          found: [...found].sort(),
        };
      });

      assert.deepEqual(dbState.identities, ['a@example.com', 'b@example.com', 'c@example.com']);
      assert.deepEqual(dbState.suppressions, [
        { email_norm: 'a@example.com', status: 'suppressed' },
        { email_norm: 'b@example.com', status: 'suppressed' },
        { email_norm: 'c@example.com', status: 'suppressed' },
      ]);
      assert.deepEqual(dbState.found, ['a@example.com', 'b@example.com', 'c@example.com']);

      for (const addr of ['a@example.com', 'b@example.com', 'c@example.com']) {
        const check = await checkEmailSuppression(appPool, ctx.orgId, addr);
        assert.equal(check.suppressed, true, `${addr} must be durably suppressed`);
      }

      // Legacy custom_fields rows written before this fix also resolve through suppression checks
      const legacyPerson = await repo.createRecord(ctx, 'person', {
        first_name: 'Legacy',
        primary_email_norm: 'legacy-primary@example.com',
        consent_state: 'withdrawn',
        custom_fields: {
          billing_email: 'legacy-billing@example.com',
          backup_email: 'legacy-backup@example.com',
        },
      });
      assert.equal((await checkEmailSuppression(appPool, ctx.orgId, 'legacy-billing@example.com')).suppressed, true);
      assert.equal((await checkEmailSuppression(appPool, ctx.orgId, 'legacy-backup@example.com')).suppressed, true);
      await withOrgTx(appPool, ctx.orgId, async (client) => {
        await suppressAllPersonEmailsTx(client, ctx.orgId, [legacyPerson.id], {
          reason: 'consent_withdrawn',
          provenance: 'legacy_backfill',
        });
      });
      const legacySup = await withOrgTx(appPool, ctx.orgId, (client) =>
        findSuppressedEmailsTx(client, ['legacy-primary@example.com', 'legacy-billing@example.com', 'legacy-backup@example.com']),
      );
      assert.deepEqual([...legacySup].sort(), [
        'legacy-backup@example.com',
        'legacy-billing@example.com',
        'legacy-primary@example.com',
      ]);
    });

    it('R9 P0-1 Part B: Astra duplicate/conflict consent counterexample (forward & reversed order) preserves withdrawal and persists conflict suppression', async () => {
      const forwardCsv = [
        'Record ID,Email,Unsubscribed',
        '1,a@example.com,false',
        ',a@example.com,true',
      ].join('\n');
      const reversedCsv = [
        'Record ID,Email,Unsubscribed',
        ',a@example.com,true',
        '1,a@example.com,false',
      ].join('\n');

      for (const [label, csv] of [
        ['forward', forwardCsv],
        ['reversed', reversedCsv],
      ]) {
        const ctx = { ...baseCtx, orgId: `org_r9_p0_1b_${label}` };
        await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

        const dry = await phase4.executeIncumbentMigration(ctx, {
          source: 'hubspot',
          dryRun: true,
          peopleCsv: csv,
        });
        assert.equal(dry.suppressed_contacts, 1, `${label}: dry-run must report suppressed contact`);
        assert.deepEqual(dry.suppressed_emails, ['a@example.com'], `${label}: dry-run must list suppressed email`);
        const consentConflict = dry.conflicts.find((c) => c.reason === 'consent_conflict');
        assert.ok(consentConflict, `${label}: dry-run must report consent_conflict`);
        assert.equal(consentConflict.code, 'CONSENT_WITHDRAWN_CONFLICT');
        assert.equal(consentConflict.incoming_email, 'a@example.com');

        const live = await phase4.executeIncumbentMigration(ctx, {
          source: 'hubspot',
          peopleCsv: csv,
        });
        assert.equal(live.suppressed_contacts, 1);
        assert.deepEqual(live.suppressed_emails, ['a@example.com']);
        assert.ok(live.conflicts.some((c) => c.reason === 'consent_conflict' && c.code === 'CONSENT_WITHDRAWN_CONFLICT'));

        const people = (await repo.queryRecords(ctx, 'person', { limit: 10 })).rows;
        assert.equal(people.length, 1);
        assert.equal(people[0].primary_email_norm, 'a@example.com');
        assert.equal(people[0].consent_state, 'withdrawn', `${label}: persisted contact must be withdrawn`);

        const supRow = await withOrgTx(appPool, ctx.orgId, async (client) => {
          const r = await client.query(
            `SELECT email_norm, status, reason, provenance FROM public.crm_email_suppressions WHERE email_norm = $1`,
            ['a@example.com'],
          );
          return r.rows[0];
        });
        assert.deepEqual(supRow, {
          email_norm: 'a@example.com',
          status: 'suppressed',
          reason: 'unsubscribe',
          provenance: 'incumbent_migration_conflict_suppression',
        });

        const check = await checkEmailSuppression(appPool, ctx.orgId, 'a@example.com');
        assert.equal(check.suppressed, true);
      }

      // Even when BOTH rows are skipped due to distinct Record IDs sharing an email,
      // address-level suppression MUST still be persisted!
      const allSkippedCtx = { ...baseCtx, orgId: 'org_r9_p0_1b_both_skipped' };
      await repo.applyConfigPack(allSkippedCtx, b2bPack, { dryRun: false });
      const distinctIdsCsv = [
        'Record ID,Email,Unsubscribed',
        '1,blocked@example.com,false',
        '2,blocked@example.com,true',
      ].join('\n');

      const drySkipped = await phase4.executeIncumbentMigration(allSkippedCtx, {
        source: 'hubspot',
        dryRun: true,
        peopleCsv: distinctIdsCsv,
      });
      assert.equal(drySkipped.would_create.people, 0);
      assert.equal(drySkipped.suppressed_contacts, 1);
      assert.deepEqual(drySkipped.suppressed_emails, ['blocked@example.com']);
      assert.ok(drySkipped.conflicts.some((c) => c.reason === 'consent_conflict' && c.code === 'CONSENT_WITHDRAWN_CONFLICT'));
      assert.ok(drySkipped.conflicts.some((c) => c.reason === 'identity_conflict'));

      const liveSkipped = await phase4.executeIncumbentMigration(allSkippedCtx, {
        source: 'hubspot',
        peopleCsv: distinctIdsCsv,
      });
      assert.equal(liveSkipped.created.people, 0);
      assert.equal(liveSkipped.suppressed_contacts, 1);
      assert.deepEqual(liveSkipped.suppressed_emails, ['blocked@example.com']);

      const supSkipped = await withOrgTx(appPool, allSkippedCtx.orgId, async (client) => {
        const r = await client.query(
          `SELECT email_norm, status, reason, provenance FROM public.crm_email_suppressions WHERE email_norm = $1`,
          ['blocked@example.com'],
        );
        return r.rows[0];
      });
      assert.deepEqual(supSkipped, {
        email_norm: 'blocked@example.com',
        status: 'suppressed',
        reason: 'unsubscribe',
        provenance: 'incumbent_migration_conflict_suppression',
      });
    });

    it('R9 P0-2: Astra contradictory duplicate deal rows quarantine with DUPLICATE_DEAL_CONFLICT identically in forward & reversed order, emit 0 bogus deal, and keep compatible duplicates merging cleanly', async () => {
      const forwardCsv = [
        'Record ID,Deal Name,Amount,Currency,Deal Stage',
        '1,Acme,10000,USD,Closed Won',
        '1,Beta,,JPY,Closed Lost',
      ].join('\n');
      const reversedCsv = [
        'Record ID,Deal Name,Amount,Currency,Deal Stage',
        '1,Beta,,JPY,Closed Lost',
        '1,Acme,10000,USD,Closed Won',
      ].join('\n');

      const fwdCtx = { ...baseCtx, orgId: 'org_r9_p0_2_fwd' };
      const revCtx = { ...baseCtx, orgId: 'org_r9_p0_2_rev' };
      await repo.applyConfigPack(fwdCtx, b2bPack, { dryRun: false });
      await repo.applyConfigPack(revCtx, b2bPack, { dryRun: false });

      const fwdDry = await phase4.executeIncumbentMigration(fwdCtx, {
        source: 'hubspot',
        dryRun: true,
        dealsCsv: forwardCsv,
      });
      const revDry = await phase4.executeIncumbentMigration(revCtx, {
        source: 'hubspot',
        dryRun: true,
        dealsCsv: reversedCsv,
      });

      assert.equal(fwdDry.would_create.deals, 0);
      assert.equal(fwdDry.would_update.deals, 0);
      assert.deepEqual(fwdDry.total_deal_amount_by_currency, {});
      assert.deepEqual(fwdDry.won_revenue_by_quarter, {});
      assert.equal(fwdDry.conflicts.length, 1);
      assert.equal(fwdDry.conflicts[0].object, 'deal');
      assert.equal(fwdDry.conflicts[0].reason, 'duplicate_deal_conflict');
      assert.equal(fwdDry.conflicts[0].code, 'DUPLICATE_DEAL_CONFLICT');
      assert.equal(fwdDry.conflicts[0].incoming_external_id, '1');
      assert.deepEqual(fwdDry.conflicts[0].source_row_indices, [0, 1]);
      assert.equal(fwdDry.conflicts[0].competing_values?.length, 2);
      assert.ok(fwdDry.conflicts[0].proposed_resolution?.includes('Record ID "1"'));
      assert.deepEqual(fwdDry.conflicts[0].conflicting_fields, ['commercial_value', 'lifecycle_state', 'title']);

      // 100% invariant to input row order
      assert.deepEqual(revDry.would_create, fwdDry.would_create);
      assert.deepEqual(revDry.would_update, fwdDry.would_update);
      assert.deepEqual(revDry.total_deal_amount_by_currency, fwdDry.total_deal_amount_by_currency);
      assert.deepEqual(revDry.won_revenue_by_quarter, fwdDry.won_revenue_by_quarter);
      assert.deepEqual(revDry.conflicts, fwdDry.conflicts);

      // Live apply emits ZERO deals in both orders
      const fwdLive = await phase4.executeIncumbentMigration(fwdCtx, {
        source: 'hubspot',
        dealsCsv: forwardCsv,
      });
      const revLive = await phase4.executeIncumbentMigration(revCtx, {
        source: 'hubspot',
        dealsCsv: reversedCsv,
      });
      assert.equal(fwdLive.created.deals, 0);
      assert.equal(revLive.created.deals, 0);
      assert.deepEqual(fwdLive.conflicts, revLive.conflicts);
      assert.equal((await repo.queryRecords(fwdCtx, 'deal', { limit: 10 })).rows.length, 0);
      assert.equal((await repo.queryRecords(revCtx, 'deal', { limit: 10 })).rows.length, 0);

      // Existing deal protection: re-importing contradictory duplicate rows leaves existing deal untouched
      const existingCtx = { ...baseCtx, orgId: 'org_r9_p0_2_existing' };
      await repo.applyConfigPack(existingCtx, b2bPack, { dryRun: false });
      const seedRes = await phase4.executeIncumbentMigration(existingCtx, {
        source: 'hubspot',
        dealsCsv: 'Record ID,Deal Name,Amount,Currency,Deal Stage\n1,Acme,10000,USD,Closed Won',
      });
      assert.equal(seedRes.created.deals, 1);

      const reimportConflict = await phase4.executeIncumbentMigration(existingCtx, {
        source: 'hubspot',
        dealsCsv: forwardCsv,
      });
      assert.equal(reimportConflict.updated.deals, 0);
      assert.equal(reimportConflict.conflicts[0].reason, 'duplicate_deal_conflict');
      const dealAfter = (await repo.queryRecords(existingCtx, 'deal', { limit: 10 })).rows[0];
      assert.equal(dealAfter.title, 'Acme');
      assert.equal(Number(dealAfter.amount_cents), 1_000_000);
      assert.equal(dealAfter.currency, 'USD');
      assert.equal(dealAfter.stage_slug, 'closed_won');
      assert.equal(dealAfter.status, 'won');

      // Same-currency different-amount duplicate is also quarantined
      const diffAmt = await phase4.executeIncumbentMigration(existingCtx, {
        source: 'hubspot',
        dryRun: true,
        dealsCsv: [
          'Record ID,Deal Name,Amount,Currency,Deal Stage',
          '9,Annual,10000,USD,Proposal',
          '9,Annual,5000,USD,Proposal',
        ].join('\n'),
      });
      assert.equal(diffAmt.would_create.deals, 0);
      assert.equal(diffAmt.conflicts[0].reason, 'duplicate_deal_conflict');
      assert.deepEqual(diffAmt.conflicts[0].conflicting_fields, ['commercial_value']);

      // Identical or strictly complementary duplicate rows merge cleanly in BOTH orders
      const compatCtxA = { ...baseCtx, orgId: 'org_r9_p0_2_compat_a' };
      const compatCtxB = { ...baseCtx, orgId: 'org_r9_p0_2_compat_b' };
      await repo.applyConfigPack(compatCtxA, b2bPack, { dryRun: false });
      await repo.applyConfigPack(compatCtxB, b2bPack, { dryRun: false });

      const companiesCsv = 'Record ID,Company Name,Company Domain Name\nco1,Acme Co,acme.example';
      const compatFwd = [
        'Record ID,Deal Name,Amount,Currency,Deal Stage,Associated Company IDs',
        '100,Acme Expansion,15000,USD,Proposal,',
        '100,Acme Expansion,,,,co1',
      ].join('\n');
      const compatRev = [
        'Record ID,Deal Name,Amount,Currency,Deal Stage,Associated Company IDs',
        '100,Acme Expansion,,,,co1',
        '100,Acme Expansion,15000,USD,Proposal,',
      ].join('\n');

      const resA = await phase4.executeIncumbentMigration(compatCtxA, {
        source: 'hubspot',
        companiesCsv,
        dealsCsv: compatFwd,
      });
      const resB = await phase4.executeIncumbentMigration(compatCtxB, {
        source: 'hubspot',
        companiesCsv,
        dealsCsv: compatRev,
      });
      assert.equal(resA.conflicts.length, 0);
      assert.equal(resB.conflicts.length, 0);
      assert.equal(resA.created.deals, 1);
      assert.equal(resB.created.deals, 1);
      const dealA = (await repo.queryRecords(compatCtxA, 'deal', { limit: 10 })).rows[0];
      const dealB = (await repo.queryRecords(compatCtxB, 'deal', { limit: 10 })).rows[0];
      assert.equal(dealA.title, 'Acme Expansion');
      assert.equal(dealB.title, 'Acme Expansion');
      assert.equal(Number(dealA.amount_cents), 1_500_000);
      assert.equal(Number(dealB.amount_cents), 1_500_000);
      assert.equal(dealA.currency, 'USD');
      assert.equal(dealB.currency, 'USD');
      assert.ok(dealA.company_id && dealB.company_id);
    });
  },
);
