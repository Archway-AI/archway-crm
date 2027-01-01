import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  parseCanonicalMoney,
  parseCsvRecords,
  parseIncumbentCrmExport,
} from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import {
  applyCrmMigrations,
  bootstrapWorkspace,
  checkEmailSuppression,
  createCrmPool,
  CrmPhase2Repository,
  CrmPhase4Repository,
  CrmRepository,
  CrmWave6Repository,
  findSuppressedEmailsTx,
  inspectDealIntegrity,
  loadApolloEnrichTargets,
  mergeApolloEnrichmentResults,
  reconsentEmailSuppression,
  recordEmailSuppressionsTx,
  repairDealIntegrity,
  simulateCrmAction,
  upsertApolloSearchProspects,
  withOrgReadQuery,
  withOrgTx,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import {
  advanceRepCadenceStep,
  enrollRepCadence,
  runChunkedCsvIngest,
} from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const ADMIN_TOKEN = 'r5_wave6c_admin_token_001';
const RESEND_WEBHOOK_SECRET = 'whsec_' + Buffer.from('r5_wave6c_resend_secret_32bytes!').toString('base64');
const PORTAL_SIGNING_SECRET = 'r5_wave6c_portal_secret_32bytes!';

function signSvix(rawBody, secret, id = `msg_${randomUUID()}`) {
  const ts = String(Math.floor(Date.now() / 1000));
  const rawKey = secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret, 'utf8');
  const sig = createHmac('sha256', rawKey).update(`${id}.${ts}.${rawBody}`).digest('base64');
  return {
    'svix-id': id,
    'svix-timestamp': ts,
    'svix-signature': `v1,${sig}`,
  };
}

describe(
  'Astra Round 5 Wave 6C: P0-1/P0-2/P0-3/P0-4/P0-7/4.6 Live PG18 + FORCE RLS',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(4).toString('hex');
    const scratchDb = `crm_r5_w6c_${suffix}`;
    const appRole = `crm_app_r5_w6c_${suffix}`;
    const appPassword = `r5_w6c_pw_${randomBytes(12).toString('hex')}`;

    let serverPool;
    let adminPool;
    let appPool;
    let repo;
    let phase2;
    let phase4;
    let wave6;
    let mail;
    let events;
    let app;

    async function api(orgId, method, path, body) {
      const res = await app.fetch(
        new Request(`http://local${path}`, {
          method,
          headers: {
            authorization: `Bearer ${ADMIN_TOKEN}`,
            'x-archway-org-id': orgId,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
      );
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text };
      }
      return { status: res.status, json };
    }

    async function bootstrapOrg(orgId) {
      const boot = await bootstrapWorkspace(appPool, {
        orgId,
        env: { CRM_SEED_DEMO_RECORDS: '0' },
      });
      assert.equal(boot.ok, true);
      return {
        orgId,
        actorId: 'founder_admin',
        actorKind: 'person',
        sourceKind: 'api',
        role: 'admin',
      };
    }

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
      await serverPool.query(`CREATE DATABASE ${scratchDb}`);
      const dbUrl = new URL(ADMIN_URL);
      dbUrl.pathname = `/${scratchDb}`;
      adminPool = createCrmPool(dbUrl.toString(), { max: 4, pipeline: false });
      adminPool.on('error', () => {});
      await applyCrmMigrations(adminPool, { appRole, appPassword });

      const appUrl = new URL(dbUrl.toString());
      appUrl.username = appRole;
      appUrl.password = appPassword;
      appPool = createCrmPool(appUrl.toString(), { max: 8, pipeline: false });
      appPool.on('error', () => {});

      events = new FixtureEvents();
      mail = new SandboxMailTransport();
      repo = new CrmRepository(appPool, events);
      phase2 = new CrmPhase2Repository(appPool, repo);
      phase4 = new CrmPhase4Repository(appPool, repo);
      wave6 = new CrmWave6Repository(appPool);

      const ledger = {
        async propose({ action, target, subject, input }) {
          const actionId = `act_r5_${randomUUID().slice(0, 8)}`;
          return {
            status: 'approved',
            actionId,
            warrantToken: `war_v1_${actionId}`,
            action,
            target,
            subject,
            input,
          };
        },
        async verifyWarrant(token) {
          const actionId = token.replace(/^war_v1_/, '');
          return { valid: true, actionId, warrantToken: token };
        },
        async complete(actionId, _warrant, outcome) {
          return { receiptId: `rcpt_${actionId}`, status: outcome };
        },
      };

      const created = createCrmApp({
        repo,
        events,
        mail,
        ledger,
        mailFrom: 'founder@r5-test.archway.local',
        replyToDomain: 'inbound.archway.local',
        replySigningSecret: 'r5_wave6c_reply_secret_32bytes!!',
        portalSigningSecret: PORTAL_SIGNING_SECRET,
        resendWebhookSecret: RESEND_WEBHOOK_SECRET,
        auth: {
          standaloneToken: ADMIN_TOKEN,
          defaultOrgId: `org_default_${suffix}`,
          verifyToken: async (tok, headers) => {
            if (tok !== ADMIN_TOKEN) return null;
            return {
              orgId: headers.get('x-archway-org-id') ?? `org_default_${suffix}`,
              actorId: 'founder_admin',
              actorKind: 'person',
              sourceKind: 'api',
              role: 'admin',
            };
          },
        },
      });
      app = created.app;
    });

    after(async () => {
      await events?.settleHooks().catch(() => {});
      await appPool?.end().catch(() => {});
      await adminPool?.end().catch(() => {});
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratchDb} WITH (FORCE)`).catch(() => {});
      await serverPool?.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
      await serverPool?.end().catch(() => {});
    });

    it('P0-1: bundled generic deals CSV yields exact $49,200 weighted forecast, preserves explicit probability overrides, and repairs legacy probability/stage drift', async () => {
      const orgId = `org_p01_${suffix}`;
      const ctx = await bootstrapOrg(orgId);

      // Bundled generic deals CSV ($68k proposal @ 60% = $40,800 + $28k discovery @ 30% = $8,400 -> $49,200)
      const genericDealsCsv = [
        'title,amount_cents,stage_slug,close_date,owner_id',
        'Velocity Cloud Annual Platform,6800000,proposal,2027-02-15,alice',
        'Northstar Website Redesign Sprint,2800000,discovery,2027-01-30,marcus',
      ].join('\n');

      const bulkRes = await api(orgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'deal',
        unique_field: 'none',
        csv_text: genericDealsCsv,
        chunk_size: 250,
      });
      assert.equal(bulkRes.status, 201, JSON.stringify(bulkRes.json));
      assert.equal(bulkRes.json.processedRows, 2);
      assert.equal(bulkRes.json.failedRows, 0);

      const boardRes = await api(orgId, 'GET', '/v1/pipelines/sales/board');
      assert.equal(boardRes.status, 200);
      assert.equal(boardRes.json.totals.dealCount, 2);
      assert.equal(boardRes.json.totals.rawCents, 9_600_000);
      assert.equal(
        boardRes.json.totals.weightedCents,
        4_920_000,
        `Expected exact $49,200 (4920000 cents), got ${boardRes.json.totals.weightedCents}`,
      );

      // Verify explicit probability_bps override is preserved on REST deal create, while omitted derives stage default
      const explicitRes = await api(orgId, 'POST', '/v1/objects/deal/records', {
        title: 'Custom Prob Deal',
        pipeline_slug: 'sales',
        stage_slug: 'proposal',
        amount_cents: 1_000_000,
        probability_bps: 4500,
      });
      assert.equal(explicitRes.status, 201);
      assert.equal(explicitRes.json.record.probability_bps, 4500);

      // Same-stage PATCH with probability_bps: null must preserve existing 4500 instead of coercing to 0
      const nullProbPatch = await api(orgId, 'PATCH', `/v1/objects/deal/records/${explicitRes.json.record.id}`, {
        title: 'Custom Prob Deal Updated',
        probability_bps: null,
      });
      assert.equal(nullProbPatch.status, 200, JSON.stringify(nullProbPatch.json));
      assert.equal(
        Number(nullProbPatch.json.record.probability_bps),
        4500,
        'Same-stage PATCH with probability_bps: null must preserve existing.probability_bps',
      );

      const omittedRes = await api(orgId, 'POST', '/v1/objects/deal/records', {
        title: 'Default Prob Deal',
        pipeline_slug: 'sales',
        stage_slug: 'negotiation',
        amount_cents: 1_000_000,
      });
      assert.equal(omittedRes.status, 201);
      assert.equal(omittedRes.json.record.probability_bps, 8000);

      // Simulate a legacy pre-0035 deal with stale 2500 probability diverging from proposal (6000)
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_deals SET probability_bps = 2500 WHERE title = 'Velocity Cloud Annual Platform'`,
      );
      const reportBefore = await inspectDealIntegrity(appPool, orgId);
      // 2 total mismatches (1 intentional 4500 override + 1 legacy 2500 drift), 1 legacy_default_2500!
      assert.equal(reportBefore.summary.probability_mismatch_count, 2);
      assert.equal(reportBefore.summary.legacy_default_2500_count, 1);
      assert.equal(reportBefore.summary.orphaned_count, 0);

      const dryRepair = await repairDealIntegrity(appPool, ctx, {
        dryRun: true,
        repairProbabilityMismatches: true,
      });
      assert.equal(dryRepair.dry_run, true);
      assert.equal(dryRepair.repaired_probabilities, 1);

      const liveRepair = await repairDealIntegrity(appPool, ctx, {
        dryRun: false,
        repairProbabilityMismatches: true,
      });
      assert.equal(liveRepair.dry_run, false);
      assert.equal(liveRepair.repaired_probabilities, 1);

      const reportAfter = await inspectDealIntegrity(appPool, orgId);
      assert.equal(reportAfter.summary.legacy_default_2500_count, 0);
      // Intentional 4500 override on Custom Prob Deal must remain untouched!
      assert.equal(reportAfter.summary.probability_mismatch_count, 1);
    });

    it('P0-2: rejects unknown stages at API/CSV/DB trigger boundaries and never infers negated or pending phrases as closed_won or qualification', async () => {
      const orgId = `org_p02_${suffix}`;
      await bootstrapOrg(orgId);

      // 1. REST write boundary rejects "Not a stage" with 422 INVALID_PIPELINE_STAGE
      const badRest = await api(orgId, 'POST', '/v1/objects/deal/records', {
        title: 'Ghost Board Deal',
        pipeline_slug: 'sales',
        stage_slug: 'Not a stage',
        amount_cents: 500_000,
      });
      assert.equal(badRest.status, 422, JSON.stringify(badRest.json));
      assert.equal(badRest.json.error.code, 'INVALID_PIPELINE_STAGE');

      // 2. Generic CSV bulk import rejects "Not a stage" and creates ZERO invisible deals
      const badCsv = await api(orgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'deal',
        unique_field: 'none',
        csv_text: 'title,amount_cents,stage_slug\nInvisible Deal,500000,Not a stage\nVisible Deal,500000,Proposal',
      });
      assert.equal(badCsv.status, 201, JSON.stringify(badCsv.json));
      assert.equal(badCsv.json.processedRows, 1);
      assert.equal(badCsv.json.failedRows, 1);
      assert.match(badCsv.json.errorCsv, /Not a stage/);

      const board = await api(orgId, 'GET', '/v1/pipelines/sales/board');
      assert.equal(board.json.totals.dealCount, 1);
      const queried = await api(orgId, 'POST', '/v1/objects/deal/query', { limit: 20 });
      assert.equal(queried.json.rows.length, 1);
      assert.equal(queried.json.rows[0].title, 'Visible Deal');

      // 3. Database trigger crm_deals_validate_pipeline_stage rejects direct SQL bypass (SQLSTATE 23503)
      await assert.rejects(
        () =>
          withOrgWriteQuery(
            appPool,
            orgId,
            `INSERT INTO public.crm_deals (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps)
             VALUES ($1, 'Direct SQL Bypass', 'sales', 'not_a_stage', 'open', 100000, 'USD', 2500)`,
            [orgId],
          ),
        (err) => err?.code === '23503' && err?.constraint === 'crm_deals_valid_pipeline_stage',
      );

      // 4. Incumbent HubSpot import NEVER infers "Not won", "Contract signed pending countersignature", or "Unqualified"
      const trickyDealsCsv = [
        'Record ID,Deal Name,Deal Stage,Amount',
        'hs_1,Should Not Be Won,Not won,100000',
        'hs_2,Pending Countersign,Contract signed pending countersignature,250000',
        'hs_3,Unqualified Lead,Unqualified,50000',
        'hs_4,True Closed Won,Closed Won,75000',
      ].join('\n');

      const dryMig = await api(orgId, 'POST', '/v1/import/migrate', {
        source: 'hubspot',
        dry_run: true,
        deals_csv: trickyDealsCsv,
      });
      assert.equal(dryMig.status, 200, JSON.stringify(dryMig.json));
      assert.equal(dryMig.json.would_create.deals, 1);
      assert.equal(dryMig.json.conflicts.length, 3, JSON.stringify(dryMig.json.conflicts));
      const quarantinedTitles = new Set(dryMig.json.conflicts.map((c) => c.incoming_title));
      assert.ok(quarantinedTitles.has('Should Not Be Won'));
      assert.ok(quarantinedTitles.has('Pending Countersign'));
      assert.ok(quarantinedTitles.has('Unqualified Lead'));
      assert.ok(Array.isArray(dryMig.json.stage_distribution) && dryMig.json.stage_distribution.length >= 4);
      const pendingDist = dryMig.json.stage_distribution.find(
        (d) => d.source_stage === 'Contract signed pending countersignature',
      );
      assert.equal(pendingDist?.requires_mapping, true);
      assert.equal(pendingDist?.destination_stage, null);

      // Providing explicit operator stage_map resolves the quarantined stages cleanly without unsafe inference
      const mappedMig = await api(orgId, 'POST', '/v1/import/migrate', {
        source: 'hubspot',
        dry_run: false,
        deals_csv: trickyDealsCsv,
        stage_map: {
          'Not won': 'closed_lost',
          'Contract signed pending countersignature': 'negotiation',
          Unqualified: 'closed_lost',
        },
      });
      assert.equal(mappedMig.status, 201, JSON.stringify(mappedMig.json));
      assert.equal(mappedMig.json.imported.deals, 4);
      assert.equal(mappedMig.json.conflicts.length, 0);

      const allDeals = (await api(orgId, 'POST', '/v1/objects/deal/query', { limit: 20 })).json.rows;
      const byTitle = new Map(allDeals.map((d) => [d.title, d]));
      assert.equal(byTitle.get('Should Not Be Won')?.stage_slug, 'closed_lost');
      assert.equal(byTitle.get('Should Not Be Won')?.status, 'lost');
      assert.equal(byTitle.get('Pending Countersign')?.stage_slug, 'negotiation');
      assert.equal(byTitle.get('Pending Countersign')?.status, 'open');
      assert.equal(byTitle.get('Pending Countersign')?.probability_bps, 8000);
      assert.equal(byTitle.get('Unqualified Lead')?.stage_slug, 'closed_lost');
      assert.equal(byTitle.get('True Closed Won')?.stage_slug, 'closed_won');
      assert.equal(byTitle.get('True Closed Won')?.status, 'won');
    });

    it('P0-3: enforces canonical money, ISO-4217 exponents, currency conflicts, invalid currencies/amounts, and strict RFC-4180 CSV across generic, incumbent, and REST paths', async () => {
      const orgId = `org_p03_${suffix}`;
      await bootstrapOrg(orgId);

      // 1. Canonical money parser ISO-4217 minor-unit exponents & strict rejection
      const euro = parseCanonicalMoney({ rawAmount: '€500' });
      assert.equal(euro.ok, true);
      assert.equal(euro.minorUnits, 50_000);
      assert.equal(euro.currency, 'EUR');

      const jpy = parseCanonicalMoney({ rawAmount: 'JPY 500' });
      assert.equal(jpy.ok, true);
      assert.equal(jpy.minorUnits, 500);
      assert.equal(jpy.currency, 'JPY');

      const kwd = parseCanonicalMoney({ rawAmount: 'KWD 1.250' });
      assert.equal(kwd.ok, true);
      assert.equal(kwd.minorUnits, 1_250);
      assert.equal(kwd.currency, 'KWD');

      assert.equal(
        parseCanonicalMoney({ rawAmount: '10.125', rawCurrency: 'USD', numberFormat: 'us' }).errorCode,
        'EXCESS_FRACTIONAL_DIGITS',
      );
      assert.equal(
        parseCanonicalMoney({ rawAmount: '10.1255', rawCurrency: 'USD' }).errorCode,
        'EXCESS_FRACTIONAL_DIGITS',
      );
      assert.equal(parseCanonicalMoney({ rawAmount: '500.5', rawCurrency: 'JPY' }).errorCode, 'EXCESS_FRACTIONAL_DIGITS');
      assert.equal(parseCanonicalMoney({ rawAmount: 'EUR 500', rawCurrency: 'USD' }).errorCode, 'CURRENCY_CONFLICT');
      assert.equal(parseCanonicalMoney({ rawAmount: '500', rawCurrency: 'ZZZ' }).errorCode, 'INVALID_CURRENCY');
      assert.equal(parseCanonicalMoney({ rawAmount: 'abc', rawCurrency: 'USD' }).errorCode, 'INVALID_AMOUNT');

      // 2. Generic CSV: €500 -> EUR 50000; JPY 500 -> JPY 500; KWD 1.250 -> KWD 1250;
      //    ZZZ, EUR 500 + USD conflict, and abc amount ALL rejected!
      const genericDeals = [
        'title,amount,currency,stage_slug',
        'Euro Deal,€500,,proposal',
        'Yen Deal,JPY 500,,proposal',
        'Dinar Deal,KWD 1.250,,proposal',
        'Bad Currency Deal,500,ZZZ,proposal',
        'Conflict Currency Deal,EUR 500,USD,proposal',
        'Bad Amount Deal,abc,USD,proposal',
        'Blank Amount Deal,,USD,proposal',
      ].join('\n');

      const bulkDeals = await api(orgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'deal',
        unique_field: 'none',
        csv_text: genericDeals,
      });
      assert.equal(bulkDeals.status, 201, JSON.stringify(bulkDeals.json));
      assert.equal(bulkDeals.json.processedRows, 4, JSON.stringify(bulkDeals.json));
      assert.equal(bulkDeals.json.failedRows, 3, JSON.stringify(bulkDeals.json));

      const storedDeals = (await api(orgId, 'POST', '/v1/objects/deal/query', { limit: 20 })).json.rows;
      const dealByTitle = new Map(storedDeals.map((d) => [d.title, d]));
      assert.equal(Number(dealByTitle.get('Euro Deal')?.amount_cents), 50_000);
      assert.equal(dealByTitle.get('Euro Deal')?.currency, 'EUR');
      assert.equal(Number(dealByTitle.get('Yen Deal')?.amount_cents), 500);
      assert.equal(dealByTitle.get('Yen Deal')?.currency, 'JPY');
      assert.equal(Number(dealByTitle.get('Dinar Deal')?.amount_cents), 1_250);
      assert.equal(dealByTitle.get('Dinar Deal')?.currency, 'KWD');
      assert.equal(Number(dealByTitle.get('Blank Amount Deal')?.amount_cents), 0);
      assert.equal(dealByTitle.get('Bad Currency Deal'), undefined);
      assert.equal(dealByTitle.get('Conflict Currency Deal'), undefined);
      assert.equal(dealByTitle.get('Bad Amount Deal'), undefined);

      // 3. Generic company CSV rejects ZZZ invalid currency instead of defaulting to USD
      const bulkCompanies = await api(orgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'company',
        unique_field: 'domain_norm',
        csv_text: 'name,domain_norm,arr,currency\nBad Ccy Co,badccy.test,352,ZZZ\nGood Euro Co,goodeuro.test,€500,',
      });
      assert.equal(bulkCompanies.status, 201);
      assert.equal(bulkCompanies.json.processedRows, 1);
      assert.equal(bulkCompanies.json.failedRows, 1);
      const companies = (await api(orgId, 'POST', '/v1/objects/company/query', { limit: 10 })).json.rows;
      assert.equal(companies.length, 1);
      assert.equal(companies[0].domain_norm, 'goodeuro.test');
      assert.equal(companies[0].currency, 'EUR');
      assert.equal(Number(companies[0].arr_cents), 50_000);

      // 4. Incumbent HubSpot migration reproduces Astra Round 5 cases:
      //    company ARR 352 + ZZZ quarantined; deal amount abc quarantined; EUR 500 + USD quarantined; €500 -> EUR
      const hsMig = await api(orgId, 'POST', '/v1/import/migrate', {
        source: 'hubspot',
        dry_run: false,
        companies_csv: [
          'Record ID,Company Name,Company Domain Name,Customer ARR,Currency',
          'c_bad,Bad ZZZ Co,badzzz-hs.test,352,ZZZ',
          'c_ok,Good GBP Co,goodgbp-hs.test,£400,',
        ].join('\n'),
        deals_csv: [
          'Record ID,Deal Name,Deal Stage,Amount,Currency',
          'd_bad_amt,Alpha Bad Amount,Proposal,abc,USD',
          'd_conflict,Beta Conflict,Proposal,EUR 500,USD',
          'd_euro,Gamma Euro,Proposal,€500,',
        ].join('\n'),
      });
      assert.equal(hsMig.status, 201, JSON.stringify(hsMig.json));
      assert.equal(hsMig.json.imported.companies, 1);
      assert.equal(hsMig.json.imported.deals, 1);
      assert.equal(hsMig.json.conflicts.length, 3, JSON.stringify(hsMig.json.conflicts));
      const conflictReasons = hsMig.json.conflicts.map((c) => `${c.object}:${c.reason}`).sort();
      assert.deepEqual(conflictReasons, [
        'company:invalid_currency',
        'deal:currency_conflict',
        'deal:invalid_amount',
      ]);

      // 5. Strict RFC-4180 CSV rejects `"Quoted"junk` with 422 MALFORMED_CSV on BOTH generic & incumbent routes!
      const junkCsv = 'title,amount,stage_slug\n"Quoted"junk,500,proposal';
      const genericJunk = await api(orgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'deal',
        unique_field: 'none',
        csv_text: junkCsv,
      });
      assert.equal(genericJunk.status, 422, JSON.stringify(genericJunk.json));
      assert.equal(genericJunk.json.error.code, 'MALFORMED_CSV');

      const incumbentJunk = await api(orgId, 'POST', '/v1/import/migrate', {
        source: 'hubspot',
        dry_run: true,
        deals_csv: 'Deal Name,Deal Stage,Amount\n"Quoted"junk,Proposal,500',
      });
      assert.equal(incumbentJunk.status, 422, JSON.stringify(incumbentJunk.json));
      assert.equal(incumbentJunk.json.error.code, 'MALFORMED_CSV');

      // 6. REST write boundary rejects invalid currency ZZZ on company and deal
      const badRestCo = await api(orgId, 'POST', '/v1/objects/company/records', {
        name: 'REST Bad Ccy',
        domain_norm: 'restbadccy.test',
        currency: 'ZZZ',
      });
      assert.ok(badRestCo.status === 400 || badRestCo.status === 422, JSON.stringify(badRestCo.json));
    });

    it('P0-4 & 4.6: preserves 150+ untruncated row errors with balanced reconciliation and resumes interrupted create-only chunked deal imports with zero duplicates', async () => {
      const orgId = `org_p04_${suffix}`;
      const ctx = await bootstrapOrg(orgId);

      // 1. 155 rows: 150 invalid + 5 valid -> ZERO 100-error cap truncation + balanced reconciliation!
      const lines = ['title,amount,currency,stage_slug'];
      for (let i = 1; i <= 150; i += 1) {
        lines.push(`Invalid Deal ${i},abc,USD,proposal`);
      }
      for (let i = 1; i <= 5; i += 1) {
        lines.push(`Valid Deal ${i},1000,USD,proposal`);
      }
      const bigCsv = lines.join('\n');

      const bigRes = await api(orgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'deal',
        unique_field: 'none',
        csv_text: bigCsv,
        chunk_size: 50,
      });
      assert.equal(bigRes.status, 201, JSON.stringify(bigRes.json));
      assert.equal(bigRes.json.totalRows, 155);
      assert.equal(bigRes.json.processedRows, 5);
      assert.equal(bigRes.json.failedRows, 150);
      assert.equal(bigRes.json.errors.length, 150, 'Errors must NOT be truncated at 100');
      assert.equal(bigRes.json.errors[0].sourceRowNumber, 1);
      assert.equal(bigRes.json.errors[149].sourceRowNumber, 150);

      const rec = bigRes.json.reconciliation;
      assert.equal(rec.total_source_rows, 155);
      assert.equal(rec.created, 5);
      assert.equal(rec.rejected, 150);
      assert.equal(
        rec.created +
          rec.updated +
          rec.matched_unchanged +
          rec.consolidated_duplicate +
          rec.rejected +
          rec.skipped +
          rec.unconfirmed,
        rec.total_source_rows,
      );

      // Verify manifest persisted all 155 source rows untruncated in PostgreSQL
      assert.ok(bigRes.json.manifestId);
      const manifest = await repo.getImportManifest(ctx, bigRes.json.manifestId);
      assert.ok(manifest);
      assert.equal(manifest.rows.length, 155);
      assert.equal(manifest.rows.filter((r) => r.disposition === 'rejected').length, 150);
      assert.equal(manifest.rows.filter((r) => r.disposition === 'created').length, 5);

      // 2. Resumable interrupted create-only chunked deal import (6 deals, chunk_size=2 -> 3 chunks)
      const resumeOrgId = `org_p04_resume_${suffix}`;
      const resumeCtx = await bootstrapOrg(resumeOrgId);
      const resumeCsv = [
        'title,amount,stage_slug',
        'Resume Deal 1,1000,discovery',
        'Resume Deal 2,2000,discovery',
        'Resume Deal 3,3000,proposal',
        'Resume Deal 4,4000,proposal',
        'Resume Deal 5,5000,negotiation',
        'Resume Deal 6,6000,negotiation',
      ].join('\n');
      const fileSha = sha256Hex(resumeCsv);

      // Simulate chunk 0 already committed before an interruption
      const { manifest: preManifest } = await repo.getOrCreateImportManifest(resumeCtx, {
        objectSlug: 'deal',
        uniqueField: 'none',
        fileSha256: fileSha,
        chunkSize: 2,
        totalSourceRows: 6,
        totalChunks: 3,
      });
      const parsedSix = parseCsvRecords(resumeCsv, 'deal');
      const firstChunkJob = await repo.createBulkIngestJob(resumeCtx, 'deal', 'none', parsedSix.rows.slice(0, 2));
      assert.equal(firstChunkJob.processed_rows, 2);
      await repo.recordImportManifestRows(
        resumeCtx,
        preManifest.id,
        firstChunkJob.rowDispositions.map((d, idx) => ({
          sourceRowNumber: idx + 1,
          chunkIndex: 0,
          disposition: d.disposition,
          recordId: d.recordId ?? null,
          uniqueValue: d.uniqueValue ?? null,
        })),
      );
      await repo.updateImportManifestProgress(resumeCtx, preManifest.id, {
        committedChunks: [0],
        status: 'running',
        reconciliation: {
          total_source_rows: 6,
          created: 2,
          updated: 0,
          matched_unchanged: 0,
          consolidated_duplicate: 0,
          rejected: 0,
          skipped: 0,
          unconfirmed: 4,
        },
      });

      // Resume via HTTP API using manifest_id + resume: true -> skips chunk 0, commits chunks 1 & 2 ONLY!
      const resumed = await api(resumeOrgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'deal',
        unique_field: 'none',
        csv_text: resumeCsv,
        chunk_size: 2,
        manifest_id: preManifest.id,
        file_sha256: fileSha,
        resume: true,
      });
      assert.equal(resumed.status, 201, JSON.stringify(resumed.json));
      assert.equal(resumed.json.manifestId, preManifest.id);
      assert.equal(resumed.json.resumed, true);
      assert.equal(resumed.json.resumedChunks, 1);
      assert.equal(resumed.json.processedRows, 6);
      assert.equal(resumed.json.failedRows, 0);
      assert.equal(resumed.json.reconciliation.created, 6);
      assert.equal(resumed.json.reconciliation.total_source_rows, 6);
      assert.equal(resumed.json.reconciliation.balanced, true);

      const dealsAfterResume = (await api(resumeOrgId, 'POST', '/v1/objects/deal/query', { limit: 20 })).json.rows;
      assert.equal(dealsAfterResume.length, 6, 'Resumed create-only deal import must produce ZERO duplicates');

      // Retrying the completed manifest via file_sha256 + resume: true skips ALL 3 chunks (0 duplicates!)
      const retryDone = await runChunkedCsvIngest({ pool: appPool, repo, events }, resumeCtx, {
        objectSlug: 'deal',
        uniqueField: 'none',
        csvText: resumeCsv,
        chunkSize: 2,
        fileSha256: fileSha,
        resume: true,
      });
      assert.equal(retryDone.resumed, true);
      assert.equal(retryDone.resumedChunks, 3);
      assert.equal(retryDone.chunksProcessed, 0);
      const dealsAfterRetry = (await api(resumeOrgId, 'POST', '/v1/objects/deal/query', { limit: 20 })).json.rows;
      assert.equal(dealsAfterRetry.length, 6);

      // 3. Hardened 409 IMPORT_MANIFEST_MISMATCH guards (all three mismatch vectors fail closed, 0 rows skipped/added)
      const mismatchOrgId = `org_p04_mismatch_${suffix}`;
      const mismatchCtx = await bootstrapOrg(mismatchOrgId);
      const mappedCsv = [
        'DealName,DealAmount,Stage',
        'Guard Deal 1,1000,discovery',
        'Guard Deal 2,2000,discovery',
        'Guard Deal 3,3000,proposal',
        'Guard Deal 4,4000,proposal',
      ].join('\n');
      const mappedSha = sha256Hex(mappedCsv);
      const origMapping = { DealName: 'title', DealAmount: 'amount', Stage: 'stage_slug' };
      const reorderedMapping = { Stage: 'stage_slug', DealAmount: 'amount', DealName: 'title' };
      const alteredMapping = { DealName: 'title', DealAmount: 'amount_cents', Stage: 'stage_slug' };

      const { manifest: guardManifest } = await repo.getOrCreateImportManifest(mismatchCtx, {
        objectSlug: 'deal',
        uniqueField: 'none',
        fileSha256: mappedSha,
        mapping: origMapping,
        chunkSize: 2,
        totalSourceRows: 4,
        totalChunks: 2,
      });
      const parsedMapped = parseCsvRecords(mappedCsv, 'deal', origMapping);
      const guardChunk0 = await repo.createBulkIngestJob(mismatchCtx, 'deal', 'none', parsedMapped.rows.slice(0, 2));
      assert.equal(guardChunk0.processed_rows, 2);
      await repo.recordImportManifestRows(
        mismatchCtx,
        guardManifest.id,
        guardChunk0.rowDispositions.map((d, idx) => ({
          sourceRowNumber: idx + 1,
          chunkIndex: 0,
          disposition: d.disposition,
          recordId: d.recordId ?? null,
          uniqueValue: d.uniqueValue ?? null,
        })),
      );
      await repo.updateImportManifestProgress(mismatchCtx, guardManifest.id, {
        committedChunks: [0],
        status: 'running',
        reconciliation: {
          total_source_rows: 4,
          created: 2,
          updated: 0,
          matched_unchanged: 0,
          consolidated_duplicate: 0,
          rejected: 0,
          skipped: 0,
          unconfirmed: 2,
        },
      });

      // (a) Different csv_text with caller-supplied file_sha256 matching prior manifest -> 409 IMPORT_MANIFEST_MISMATCH
      const tamperedCsv = mappedCsv.replace('Guard Deal 3,3000,proposal', 'Tampered Deal 3,9999,proposal');
      const tamperedRes = await api(mismatchOrgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'deal',
        unique_field: 'none',
        csv_text: tamperedCsv,
        chunk_size: 2,
        manifest_id: guardManifest.id,
        file_sha256: mappedSha,
        mapping: origMapping,
        resume: true,
      });
      assert.equal(tamperedRes.status, 409, JSON.stringify(tamperedRes.json));
      assert.equal(tamperedRes.json.error.code, 'IMPORT_MANIFEST_MISMATCH');

      // (b) Different mapping on manifest_id resume -> 409 IMPORT_MANIFEST_MISMATCH
      const badMapById = await api(mismatchOrgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'deal',
        unique_field: 'none',
        csv_text: mappedCsv,
        chunk_size: 2,
        manifest_id: guardManifest.id,
        file_sha256: mappedSha,
        mapping: alteredMapping,
        resume: true,
      });
      assert.equal(badMapById.status, 409, JSON.stringify(badMapById.json));
      assert.equal(badMapById.json.error.code, 'IMPORT_MANIFEST_MISMATCH');

      // (b2) Different mapping on resume: true + file_sha256 (without manifest_id) -> 409 IMPORT_MANIFEST_MISMATCH
      const badMapBySha = await api(mismatchOrgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'deal',
        unique_field: 'none',
        csv_text: mappedCsv,
        chunk_size: 2,
        file_sha256: mappedSha,
        mapping: alteredMapping,
        resume: true,
      });
      assert.equal(badMapBySha.status, 409, JSON.stringify(badMapBySha.json));
      assert.equal(badMapBySha.json.error.code, 'IMPORT_MANIFEST_MISMATCH');

      // (c) Different chunk_size on manifest_id resume -> 409 IMPORT_MANIFEST_MISMATCH
      const badChunkById = await api(mismatchOrgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'deal',
        unique_field: 'none',
        csv_text: mappedCsv,
        chunk_size: 3,
        manifest_id: guardManifest.id,
        file_sha256: mappedSha,
        mapping: origMapping,
        resume: true,
      });
      assert.equal(badChunkById.status, 409, JSON.stringify(badChunkById.json));
      assert.equal(badChunkById.json.error.code, 'IMPORT_MANIFEST_MISMATCH');

      // (c2) Different chunk_size on resume: true + file_sha256 -> 409 IMPORT_MANIFEST_MISMATCH
      const badChunkBySha = await api(mismatchOrgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'deal',
        unique_field: 'none',
        csv_text: mappedCsv,
        chunk_size: 3,
        file_sha256: mappedSha,
        mapping: origMapping,
        resume: true,
      });
      assert.equal(badChunkBySha.status, 409, JSON.stringify(badChunkBySha.json));
      assert.equal(badChunkBySha.json.error.code, 'IMPORT_MANIFEST_MISMATCH');

      // Still only chunk 0's 2 deals exist after all rejected mismatch attempts
      const dealsBeforeGoodResume = (await api(mismatchOrgId, 'POST', '/v1/objects/deal/query', { limit: 20 })).json
        .rows;
      assert.equal(dealsBeforeGoodResume.length, 2);

      // Matching csv_text, chunk_size, and key-order-independent mapping resumes cleanly with all 4 deals!
      const goodResume = await api(mismatchOrgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'deal',
        unique_field: 'none',
        csv_text: mappedCsv,
        chunk_size: 2,
        manifest_id: guardManifest.id,
        file_sha256: mappedSha,
        mapping: reorderedMapping,
        resume: true,
      });
      assert.equal(goodResume.status, 201, JSON.stringify(goodResume.json));
      assert.equal(goodResume.json.resumed, true);
      assert.equal(goodResume.json.resumedChunks, 1);
      assert.equal(goodResume.json.processedRows, 4);
      const dealsAfterGoodResume = (await api(mismatchOrgId, 'POST', '/v1/objects/deal/query', { limit: 20 })).json
        .rows;
      assert.equal(dealsAfterGoodResume.length, 4);
    });

    it('P0-7: durable org-scoped email suppressions cover primary + secondary emails, survive email rename, contact archival, and re-import, block crm_app DELETE, and support audited re-consent', async () => {
      const orgId = `org_p07_${suffix}`;
      const ctx = await bootstrapOrg(orgId);

      // 1. Attio import of a withdrawn contact with primary + secondary email
      const attioCsv = [
        'Record ID,First Name,Last Name,Email Addresses,Unsubscribed',
        'att_p1,Maya,Lin,"primary@suppressed.test; secondary@suppressed.test",TRUE',
      ].join('\n');

      const migRes = await api(orgId, 'POST', '/v1/import/migrate', {
        source: 'attio',
        dry_run: false,
        people_csv: attioCsv,
      });
      assert.equal(migRes.status, 201, JSON.stringify(migRes.json));
      assert.equal(migRes.json.imported.people, 1);
      assert.equal(migRes.json.suppressed_contacts, 1);

      const people = (await api(orgId, 'POST', '/v1/objects/person/query', { limit: 10 })).json.rows;
      assert.equal(people.length, 1);
      const personId = people[0].id;
      assert.equal(people[0].primary_email_norm, 'primary@suppressed.test');
      assert.equal(people[0].consent_state, 'withdrawn');
      assert.ok(Array.isArray(people[0].emails_json) && people[0].emails_json.includes('secondary@suppressed.test'));

      const mailbox = await phase2.createMailbox(ctx, {
        email_address: 'founder@suppressed-sender.test',
        provider: 'gmail',
        connect_binding_ref: 'connect:google-workspace/p07-sender',
      });

      // Both primary AND secondary email are blocked by durable suppression & phase2 consent lookup!
      for (const email of ['primary@suppressed.test', 'secondary@suppressed.test']) {
        const sup = await checkEmailSuppression(appPool, orgId, email);
        assert.equal(sup.suppressed, true, `Expected ${email} suppressed`);
        const consent = await phase2.getRecipientConsentAndDailyCount(ctx, mailbox.id, email);
        assert.equal(consent.recipientConsentState, 'withdrawn', `Expected phase2 consent withdrawn for ${email}`);
      }

      // HTTP compose-email also refuses suppressed secondary email with 403 CONSENT_WITHDRAWN
      const composeSec = await api(orgId, 'POST', `/v1/objects/person/records/${personId}/compose-email`, {
        to_email: 'secondary@suppressed.test',
        subject: 'Follow up',
        text: 'Checking in',
      });
      assert.equal(composeSec.status, 403, JSON.stringify(composeSec.json));
      assert.equal(composeSec.json.error.code, 'CONSENT_WITHDRAWN');

      // 2. Rename primary email -> OLD primary, secondary, AND NEW primary ALL remain suppressed!
      const renameRes = await api(orgId, 'PATCH', `/v1/objects/person/records/${personId}`, {
        primary_email_norm: 'renamed@suppressed.test',
      });
      assert.equal(renameRes.status, 200, JSON.stringify(renameRes.json));
      for (const email of ['primary@suppressed.test', 'secondary@suppressed.test', 'renamed@suppressed.test']) {
        const sup = await checkEmailSuppression(appPool, orgId, email);
        assert.equal(sup.suppressed, true, `Expected ${email} still suppressed after rename`);
        const consent = await phase2.getRecipientConsentAndDailyCount(ctx, mailbox.id, email);
        assert.equal(consent.recipientConsentState, 'withdrawn', `Expected phase2 blocked for ${email} after rename`);
      }

      // 3. Archive contact -> ALL THREE emails STILL remain suppressed!
      const archiveRes = await api(orgId, 'DELETE', `/v1/objects/person/records/${personId}`);
      assert.equal(archiveRes.status, 200, JSON.stringify(archiveRes.json));
      for (const email of ['primary@suppressed.test', 'secondary@suppressed.test', 'renamed@suppressed.test']) {
        const sup = await checkEmailSuppression(appPool, orgId, email);
        assert.equal(sup.suppressed, true, `Expected ${email} still suppressed after archival`);
        const consent = await phase2.getRecipientConsentAndDailyCount(ctx, mailbox.id, email);
        assert.equal(consent.recipientConsentState, 'withdrawn', `Expected phase2 blocked for ${email} after archival`);
      }

      // 4. Re-importing via CSV with consent_state=granted does NOT silently clear durable suppression!
      const reimportRes = await api(orgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'person',
        unique_field: 'primary_email_norm',
        csv_text: 'first_name,primary_email_norm,consent_state\nMaya,primary@suppressed.test,granted',
      });
      assert.equal(reimportRes.status, 201);
      const supAfterReimport = await checkEmailSuppression(appPool, orgId, 'primary@suppressed.test');
      assert.equal(supAfterReimport.suppressed, true, 'CSV re-import must never silently clear durable suppression');
      const consentAfterReimport = await phase2.getRecipientConsentAndDailyCount(
        ctx,
        mailbox.id,
        'primary@suppressed.test',
      );
      assert.equal(consentAfterReimport.recipientConsentState, 'withdrawn');

      // 5. crm_app CANNOT DELETE from public.crm_email_suppressions (no_delete_tables privilege contract)
      await assert.rejects(
        () =>
          withOrgTx(appPool, orgId, async (client) => {
            await client.query(`DELETE FROM public.crm_email_suppressions WHERE email_norm = $1`, [
              'primary@suppressed.test',
            ]);
          }),
        (err) => err?.code === '42501',
      );

      // 6. Explicit audited re-consent transitions status to 'reconsented' with actor + reason
      const reconsented = await reconsentEmailSuppression(appPool, ctx, {
        email: 'primary@suppressed.test',
        reason: 'Signed written opt-in form #2027-01',
      });
      assert.ok(reconsented.suppression);
      assert.equal(reconsented.suppression.status, 'reconsented');
      assert.equal(reconsented.suppression.reconsented_by, 'founder_admin');

      const afterReconsent = await checkEmailSuppression(appPool, orgId, 'primary@suppressed.test');
      assert.equal(afterReconsent.suppressed, false);
      // Secondary & renamed emails remain suppressed independently!
      assert.equal((await checkEmailSuppression(appPool, orgId, 'secondary@suppressed.test')).suppressed, true);
      assert.equal((await checkEmailSuppression(appPool, orgId, 'renamed@suppressed.test')).suppressed, true);

      // 7. Audited re-consent on an archived withdrawn contact is NEVER undone by findSuppressedEmailsTx on create/re-import
      const reconsentOrg = `org_p07_reconsent_${suffix}`;
      const reconsentCtx = await bootstrapOrg(reconsentOrg);
      const createdRe = await api(reconsentOrg, 'POST', '/v1/objects/person/records', {
        first_name: 'Elena',
        email: 'reconsent-archived@suppressed.test',
        consent_state: 'withdrawn',
      });
      assert.equal(createdRe.status, 201);
      const archivedRe = await api(reconsentOrg, 'DELETE', `/v1/objects/person/records/${createdRe.json.record.id}`);
      assert.equal(archivedRe.status, 200);
      await reconsentEmailSuppression(appPool, reconsentCtx, {
        email: 'reconsent-archived@suppressed.test',
        reason: 'Signed paper opt-in after archive',
      });
      const stillSuppressed = await withOrgTx(appPool, reconsentOrg, (client) =>
        findSuppressedEmailsTx(client, ['reconsent-archived@suppressed.test']),
      );
      assert.equal(
        stillSuppressed.has('reconsent-archived@suppressed.test'),
        false,
        'findSuppressedEmailsTx must exclude archived withdrawn rows superseded by audited re-consent',
      );
      const recreatedAfterReconsent = await api(reconsentOrg, 'POST', '/v1/objects/person/records', {
        first_name: 'Elena',
        email: 'reconsent-archived@suppressed.test',
        consent_state: 'granted',
      });
      assert.equal(recreatedAfterReconsent.status, 201, JSON.stringify(recreatedAfterReconsent.json));
      assert.equal(
        recreatedAfterReconsent.json.record.consent_state,
        'granted',
        'Creating contact after audited re-consent must preserve granted consent instead of re-suppressing',
      );
      assert.equal(
        (await checkEmailSuppression(appPool, reconsentOrg, 'reconsent-archived@suppressed.test')).suppressed,
        false,
      );
    });

    it('P0-7 bypass closure: enforces crm_email_suppressions across cadences, proposals, GTM capture, PATCH person, Apollo, Resend webhooks, CDP sync, form auto-reply, and quote simulator', async () => {
      const orgId = `org_p07_bypasses_${suffix}`;
      const ctx = await bootstrapOrg(orgId);

      // Seed an archived withdrawn contact so its primary + secondary emails live ONLY in crm_email_suppressions + archived row
      const seedArchived = await api(orgId, 'POST', '/v1/objects/person/records', {
        first_name: 'Archived',
        last_name: 'Optout',
        email: 'archived-sup@bypasses.test',
        emails_json: ['archived-sup@bypasses.test', 'archived-sec@bypasses.test'],
        consent_state: 'withdrawn',
      });
      assert.equal(seedArchived.status, 201);
      await api(orgId, 'DELETE', `/v1/objects/person/records/${seedArchived.json.record.id}`);

      // Seed a granted contact whose primary email is later durably suppressed via Resend bounce / direct suppression
      const mailbox = await phase2.createMailbox(ctx, {
        email_address: 'sender@bypasses.test',
        provider: 'gmail',
        connect_binding_ref: 'connect:google-workspace/bypasses-sender',
      });

      const grantedPrimary = await api(orgId, 'POST', '/v1/objects/person/records', {
        first_name: 'Grace',
        last_name: 'SuppressedLater',
        email: 'grace-primary@bypasses.test',
        consent_state: 'granted',
      });
      assert.equal(grantedPrimary.status, 201);
      const graceId = grantedPrimary.json.record.id;

      // Record durable suppression in crm_email_suppressions WITHOUT touching crm_people.consent_state (simulating unlinked/archived/bounce suppression)
      await withOrgTx(appPool, orgId, (client) =>
        recordEmailSuppressionsTx(client, orgId, [
          {
            email: 'grace-primary@bypasses.test',
            reason: 'hard_bounce',
            sourcePersonId: null,
            provenance: 'test_durable_suppression',
          },
        ]),
      );

      // 1. Cadence single enroll refuses durably suppressed contact with 403 CONSENT_WITHDRAWN
      const singleEnrollBlocked = await api(orgId, 'POST', '/v1/cadences/enroll', {
        cadence_slug: 'bypasses_single',
        mailbox_id: mailbox.id,
        person_id: graceId,
        steps: [{ delay_hours: 0, subject: 'Hi', body_text: 'Body' }],
      });
      assert.equal(singleEnrollBlocked.status, 403, JSON.stringify(singleEnrollBlocked.json));
      assert.equal(singleEnrollBlocked.json.error.code, 'CONSENT_WITHDRAWN');

      // 2. Cadence preview-batch / enroll-batch / enroll-reviewed skip durably suppressed contact with CONSENT_WITHDRAWN
      const tplRes = await api(orgId, 'POST', '/v1/sequence-templates', {
        slug: 'bypasses_batch_seq',
        name: 'Bypasses Batch Seq',
        steps: [{ delay_days: 0, subject: 'Hello', body_template: 'Body' }],
      });
      assert.equal(tplRes.status, 201, JSON.stringify(tplRes.json));

      const previewBatch = await api(orgId, 'POST', '/v1/cadences/preview-batch', {
        sequence_slug: 'bypasses_batch_seq',
        person_ids: [graceId],
      });
      assert.equal(previewBatch.status, 200, JSON.stringify(previewBatch.json));
      assert.deepEqual(previewBatch.json.assigned, []);
      assert.deepEqual(previewBatch.json.skipped, [{ person_id: graceId, reason: 'CONSENT_WITHDRAWN' }]);

      for (const batchEndpoint of ['/v1/cadences/enroll-batch', '/v1/cadences/enroll-reviewed']) {
        const enrollBatch = await api(orgId, 'POST', batchEndpoint, {
          sequence_slug: 'bypasses_batch_seq',
          person_ids: [graceId],
          template_id: previewBatch.json.template_id,
          template_revision: previewBatch.json.template_revision,
        });
        assert.equal(enrollBatch.status, 201, JSON.stringify(enrollBatch.json));
        assert.equal(enrollBatch.json.enrolled_count, 0);
        assert.deepEqual(enrollBatch.json.skipped, [{ person_id: graceId, reason: 'CONSENT_WITHDRAWN' }]);
      }

      // 3. Cadence advanceRepCadenceStep pre-claim check stops cadence cleanly when a secondary email is later suppressed
      const activeWithSecondary = await api(orgId, 'POST', '/v1/objects/person/records', {
        first_name: 'Sam',
        last_name: 'Secondary',
        email: 'sam-clean@bypasses.test',
        emails_json: ['sam-clean@bypasses.test', 'sam-secondary@bypasses.test'],
        consent_state: 'granted',
      });
      assert.equal(activeWithSecondary.status, 201);
      const samId = activeWithSecondary.json.record.id;
      const samRun = await enrollRepCadence({ pool: appPool, repo, phase2, events }, ctx, {
        cadence_slug: 'sam_secondary_seq',
        mailbox_id: mailbox.id,
        person_id: samId,
        steps: [{ delay_hours: 0, subject: 'Hi Sam', body_text: 'Checking in' }],
      });
      // Suppress ONLY Sam's secondary email in crm_email_suppressions while Sam's crm_people.consent_state stays 'granted'
      await withOrgTx(appPool, orgId, (client) =>
        recordEmailSuppressionsTx(client, orgId, [
          {
            email: 'sam-secondary@bypasses.test',
            reason: 'unsubscribe',
            sourcePersonId: null,
            provenance: 'secondary_optout',
          },
        ]),
      );
      const samAdvance = await advanceRepCadenceStep(
        { pool: appPool, repo, phase2, events },
        ctx,
        String(samRun.id),
        { allowSandboxFallback: true },
      );
      assert.equal(samAdvance.outcome, 'stopped_consent', 'Pre-claim suppression check must stop cadence on suppressed secondary email');

      // 4. Agent proposal decide refuses durably suppressed recipient with 403 CONSENT_WITHDRAWN and sends 0 emails
      const proposal = await wave6.createAgentProposal(ctx, {
        kind: 'reply_response',
        intent: 'follow_up',
        confidenceBps: 8500,
        risk: 'standard',
        status: 'pending',
        objectSlug: 'person',
        recordId: graceId,
        personId: graceId,
        headline: 'Reply to Grace',
        rationale: 'Follow up',
        draftReplySubject: 'Following up',
        draftReplyText: 'Hi Grace, checking in.',
        payload: { from_email: 'grace-primary@bypasses.test' },
      });
      const mailCountBeforeProposal = mail.sent.length;
      const decideRes = await api(orgId, 'POST', `/v1/agent-proposals/${proposal.id}/decide`, {
        decision: 'approve',
      });
      assert.equal(decideRes.status, 403, JSON.stringify(decideRes.json));
      assert.equal(decideRes.json.error.code, 'CONSENT_WITHDRAWN');
      assert.equal(mail.sent.length, mailCountBeforeProposal, 'Must send 0 emails for suppressed agent proposal');

      // Direct DB repository updateAgentProposalDecision ALSO rejects durably suppressed secondary email
      const samProposal = await wave6.createAgentProposal(ctx, {
        kind: 'reply_response',
        intent: 'follow_up',
        confidenceBps: 8500,
        risk: 'standard',
        status: 'pending',
        objectSlug: 'person',
        recordId: samId,
        personId: samId,
        headline: 'Reply to Sam',
        rationale: 'Follow up',
        draftReplySubject: 'Following up',
        draftReplyText: 'Hi Sam, checking in.',
        payload: { from_email: 'sam-clean@bypasses.test' },
      });
      await assert.rejects(
        () =>
          wave6.updateAgentProposalDecision(ctx, String(samProposal.id), {
            status: 'approved',
            recipient: { email: 'sam-clean@bypasses.test', personId: samId },
          }),
        (err) => err?.code === 'CONSENT_WITHDRAWN',
      );

      // 5. PATCH /v1/objects/person/records/:id CANNOT downgrade a durably suppressed contact to 'granted'
      const patchGranted = await api(orgId, 'PATCH', `/v1/objects/person/records/${graceId}`, {
        consent_state: 'granted',
        title: 'VP Engineering',
      });
      assert.equal(patchGranted.status, 200, JSON.stringify(patchGranted.json));
      assert.equal(
        patchGranted.json.record.consent_state,
        'withdrawn',
        'Plain PATCH { consent_state: granted } must never clear durable suppression',
      );

      // 6. /v1/gtm/capture honors crm_email_suppressions on new capture AND idempotent retry (proposal_queued: false)
      const gtmSupCapture = await api(orgId, 'POST', '/v1/gtm/capture', {
        origin_bucket: 'demo_or_early_access',
        event_type: 'demo_request',
        estimated_budget_cents: 12_000_000,
        person: {
          first_name: 'Archived',
          last_name: 'Buyer',
          email: 'archived-sec@bypasses.test',
          title: 'VP of Engineering',
          consent_state: 'granted',
        },
        company: {
          name: 'Bypasses Corp',
          domain: 'bypasses.test',
        },
      });
      assert.equal(gtmSupCapture.status, 201, JSON.stringify(gtmSupCapture.json));
      assert.equal(gtmSupCapture.json.consent_state, 'withdrawn');
      assert.equal(gtmSupCapture.json.suppressed_contacts, 1);
      assert.equal(gtmSupCapture.json.proposal_queued, false);

      // Idempotent retry on a contact that was initially clean, then later durably suppressed
      const subId = `sub_r5_${suffix}`;
      const gtmInitial = await api(orgId, 'POST', '/v1/gtm/capture', {
        origin_bucket: 'website_form',
        event_type: 'form_submit',
        submission_id: subId,
        person: {
          first_name: 'Later',
          last_name: 'Bounced',
          email: 'later-bounced@bypasses.test',
          consent_state: 'granted',
        },
      });
      assert.equal(gtmInitial.status, 201);
      assert.equal(gtmInitial.json.consent_state, 'granted');
      await withOrgTx(appPool, orgId, (client) =>
        recordEmailSuppressionsTx(client, orgId, [
          {
            email: 'later-bounced@bypasses.test',
            reason: 'hard_bounce',
            sourcePersonId: null,
            provenance: 'later_bounce',
          },
        ]),
      );
      const gtmRetry = await api(orgId, 'POST', '/v1/gtm/capture', {
        origin_bucket: 'website_form',
        event_type: 'form_submit',
        submission_id: subId,
        person: {
          first_name: 'Later',
          last_name: 'Bounced',
          email: 'later-bounced@bypasses.test',
          consent_state: 'granted',
        },
      });
      assert.equal(gtmRetry.status, 200, JSON.stringify(gtmRetry.json));
      assert.equal(gtmRetry.json.consent_state, 'withdrawn');
      assert.equal(gtmRetry.json.suppressed_contacts, 1);
      assert.equal(gtmRetry.json.proposal_queued, false);

      // 7. Apollo upsert, load targets, and merge enrichment ALL honor crm_email_suppressions
      const apolloSearchOut = await upsertApolloSearchProspects(appPool, ctx, [
        {
          apollo_id: 'ap_sup_archived',
          first_name: 'Arch',
          last_name: 'Sup',
          last_name_obfuscated: null,
          full_name: 'Arch Sup',
          title: 'CTO',
          email: 'archived-sup@bypasses.test',
          email_status: 'verified',
          has_email: true,
          has_phone: false,
          enrichment_required: false,
          linkedin_url: null,
          hq_region: null,
          phone: null,
          company: null,
        },
        {
          apollo_id: 'ap_enrich_reveal_sup',
          first_name: 'Reveal',
          last_name: 'Sup',
          last_name_obfuscated: null,
          full_name: 'Reveal Sup',
          title: 'VP Ops',
          email: null,
          email_status: null,
          has_email: true,
          has_phone: false,
          enrichment_required: true,
          linkedin_url: null,
          hq_region: null,
          phone: null,
          company: null,
        },
      ]);
      assert.equal(apolloSearchOut.suppressed, 1, 'Durably suppressed archived email must be suppressed in Apollo search');
      assert.equal(apolloSearchOut.imported, 1);
      const revealTargetId = apolloSearchOut.person_ids[0];

      // loadApolloEnrichTargets reports withdrawn for active contact with durably suppressed secondary email
      const loadedTargets = await loadApolloEnrichTargets(appPool, ctx, { personIds: [samId, revealTargetId] });
      const samTarget = loadedTargets.find((t) => t.person_id === samId);
      assert.equal(samTarget?.consent_state, 'withdrawn', 'loadApolloEnrichTargets must mark durably suppressed contact withdrawn');

      // mergeApolloEnrichmentResults revealing an archived-suppressed email marks suppressed + withdraws target
      const mergedApollo = await mergeApolloEnrichmentResults(appPool, ctx, [
        {
          person_id: revealTargetId,
          apollo_id: 'ap_enrich_reveal_sup',
          matched: true,
          first_name: 'Reveal',
          last_name: 'Sup',
          email: 'archived-sup@bypasses.test',
          email_status: 'verified',
        },
      ]);
      assert.equal(mergedApollo.enriched, 0);
      assert.equal(mergedApollo.suppressed, 1);
      assert.equal(mergedApollo.people[0]?.status, 'suppressed');
      const revealRow = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT consent_state, primary_email_norm FROM public.crm_people WHERE id = $1`,
          [revealTargetId],
        )
      ).rows[0];
      assert.equal(revealRow.consent_state, 'withdrawn');
      assert.equal(revealRow.primary_email_norm, null);

      // 8. Resend bounce (unlinked address!) & spam complaint webhooks record into crm_email_suppressions
      const unlinkedBounceBody = JSON.stringify({
        type: 'email.bounced',
        data: {
          email_id: 're_unlinked_bounce_1',
          to: ['unlinked-bounce@bypasses.test'],
          bounce: { type: 'Permanent', message: '550 5.1.1 No such user' },
          tags: [{ name: 'org_id', value: orgId }],
        },
      });
      const bounceRes = await app.fetch(
        new Request('http://local/v1/mail/webhooks/resend', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...signSvix(unlinkedBounceBody, RESEND_WEBHOOK_SECRET) },
          body: unlinkedBounceBody,
        }),
      );
      assert.equal(bounceRes.status, 200);
      const unlinkedBounceCheck = await checkEmailSuppression(appPool, orgId, 'unlinked-bounce@bypasses.test');
      assert.equal(unlinkedBounceCheck.suppressed, true);
      assert.equal(unlinkedBounceCheck.reason, 'hard_bounce');

      const complainTarget = await api(orgId, 'POST', '/v1/objects/person/records', {
        first_name: 'Spam',
        last_name: 'Reporter',
        email: 'complain-pri@bypasses.test',
        emails_json: ['complain-pri@bypasses.test', 'complain-sec@bypasses.test'],
        consent_state: 'granted',
      });
      assert.equal(complainTarget.status, 201);
      const complainBody = JSON.stringify({
        type: 'email.complained',
        data: {
          email_id: 're_complain_1',
          to: ['complain-pri@bypasses.test'],
          tags: [{ name: 'org_id', value: orgId }],
        },
      });
      const complainRes = await app.fetch(
        new Request('http://local/v1/mail/webhooks/resend', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...signSvix(complainBody, RESEND_WEBHOOK_SECRET) },
          body: complainBody,
        }),
      );
      assert.equal(complainRes.status, 200);
      assert.equal((await checkEmailSuppression(appPool, orgId, 'complain-pri@bypasses.test')).suppressed, true);
      assert.equal((await checkEmailSuppression(appPool, orgId, 'complain-sec@bypasses.test')).suppressed, true);
      const complainPersonAfter = await api(orgId, 'GET', `/v1/objects/person/records/${complainTarget.json.record.id}`);
      assert.equal(complainPersonAfter.json.record.consent_state, 'withdrawn');

      // 9. CDP cohort sync never overwrites withdrawn or durably suppressed emails with 'granted'
      const cdpSyncRes = await api(orgId, 'POST', '/v1/cdp/cohort-sync', {
        cohort_slug: 'bypasses_cdp',
        cohort_name: 'Bypasses CDP',
        members: [
          { email: 'complain-pri@bypasses.test', consent_state: 'granted' },
          { email: 'unlinked-bounce@bypasses.test', consent_state: 'granted' },
        ],
      });
      assert.equal(cdpSyncRes.status, 200, JSON.stringify(cdpSyncRes.json));
      assert.equal(cdpSyncRes.json.upserted, 0);
      assert.equal(cdpSyncRes.json.consentSuppressed, 2);
      assert.equal(
        (await api(orgId, 'GET', `/v1/objects/person/records/${complainTarget.json.record.id}`)).json.record.consent_state,
        'withdrawn',
      );

      // 10. Public form auto-reply skips sending to durably suppressed email
      const formTok = await api(orgId, 'POST', '/v1/portals/tokens', {
        kind: 'lead_form',
        slug: 'bypasses_lead_form',
        config: { auto_enrich: false },
      });
      assert.equal(formTok.status, 201, JSON.stringify(formTok.json));
      const mailCountBeforeForm = mail.sent.length;
      const formSubmit = await app.fetch(
        new Request(`http://local/v1/public/forms/${formTok.json.token}/submit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            email: 'unlinked-bounce@bypasses.test',
            first_name: 'Suppressed',
            company_name: 'Suppressed Co',
          }),
        }),
      );
      assert.equal(formSubmit.status, 201);
      assert.equal(
        mail.sent.length,
        mailCountBeforeForm,
        'Public form auto-reply must NOT send mail to a durably suppressed address',
      );

      // 11. Quote simulator flags durably suppressed archived/unlinked recipient as consent_withdrawn
      const dealForQuote = await api(orgId, 'POST', '/v1/objects/deal/records', {
        title: 'Quote Sim Deal',
        pipeline_slug: 'sales',
        stage_slug: 'proposal',
        amount_cents: 250_000,
      });
      assert.equal(dealForQuote.status, 201);
      const quoteCreated = await api(orgId, 'POST', `/v1/deals/${dealForQuote.json.record.id}/quotes`, {
        title: 'Sim Quote',
        recipient_email: 'unlinked-bounce@bypasses.test',
        currency: 'USD',
        line_items: [{ sku: 'SKU-SIM', name: 'Platform Seat', quantity: 5, unit_price_cents: 50_000 }],
      });
      assert.equal(quoteCreated.status, 201, JSON.stringify(quoteCreated.json));
      const simOut = await simulateCrmAction(appPool, ctx, {
        kind: 'quote_issue',
        quote_id: quoteCreated.json.quote.id,
      });
      assert.equal(simOut.would_pass, false);
      assert.ok(
        simOut.violations.some((v) => v.code === 'consent_withdrawn'),
        `Expected quote_issue simulator to flag consent_withdrawn: ${JSON.stringify(simOut.violations)}`,
      );
    });
  },
);
