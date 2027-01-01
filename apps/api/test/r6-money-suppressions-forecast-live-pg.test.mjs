import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { formatCanonicalMoney } from '@archwayai/crm-contracts';
import { renderQuotePdfWithMeta } from '@archwayai/crm-contracts/server';
import {
  applyCrmMigrations,
  bootstrapWorkspace,
  checkEmailSuppression,
  createCrmPool,
  CrmPhase4Repository,
  CrmRepository,
  CrmRevenueRepository,
  CrmPipelineAdminRepository,
  extractPersonEmailIdentities,
  findSuppressedEmailsTx,
  inspectDealIntegrity,
  repairDealIntegrity,
  withOrgRead,
  withOrgReadQuery,
  withOrgTx,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import { buildQuoteAcceptedEmail, buildQuoteProposalEmail, SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const ADMIN_TOKEN = 'r6_w7a_admin_token_001';

describe(
  'Astra Round 6 Wave 7A: P0-1 Money, P0-2 Multi-Column Suppressions, P0-6 Forecast Category & 4.1 PDF Live PG18 + FORCE RLS',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(4).toString('hex');
    const scratchDb = `crm_r6_w7a_${suffix}`;
    const appRole = `crm_app_r6_w7a_${suffix}`;
    const appPassword = `r6_w7a_pw_${randomBytes(12).toString('hex')}`;

    let serverPool;
    let adminPool;
    let appPool;
    let repo;
    let phase4;
    let revenue;
    let pipelines;
    let mail;
    let events;
    let app;

    async function api(orgId, method, path, body, extraHeaders = {}) {
      const res = await app.fetch(
        new Request(`http://local${path}`, {
          method,
          headers: {
            authorization: `Bearer ${ADMIN_TOKEN}`,
            'x-archway-org-id': orgId,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...extraHeaders,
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
      return { status: res.status, headers: res.headers, text, json };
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
      phase4 = new CrmPhase4Repository(appPool, repo);
      revenue = new CrmRevenueRepository(appPool);
      pipelines = new CrmPipelineAdminRepository(appPool, repo);

      const ledger = {
        async propose({ action, target, subject, input }) {
          const actionId = `act_r6_${randomUUID().slice(0, 8)}`;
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
        mailFrom: 'founder@r6-test.archway.local',
        replyToDomain: 'inbound.archway.local',
        replySigningSecret: 'r6_w7a_reply_secret_32bytes!!!!!',
        portalSigningSecret: 'r6_w7a_portal_secret_32bytes!!!!',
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

    it('P0-1: end-to-end USD/JPY/KWD/EUR/CHF import, partial re-import, currency-change rejection, FX forecast, email, PDF, and CSV export preserve exact economic amounts', async () => {
      const orgId = `org_r6_money_${suffix}`;
      const ctx = await bootstrapOrg(orgId);

      // 1. Initial multi-currency import across all 5 currencies (companies + deals)
      const initial = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        companiesCsv: [
          'Record ID,Name,Domain,Customer ARR,Currency',
          'co_usd,US Corp,us.example,10000,USD',
          'co_jpy,Tokyo Corp,tokyo.example,10000,JPY',
          'co_kwd,Kuwait Corp,kuwait.example,1.250,KWD',
          'co_eur,Berlin GmbH,berlin.example,1200.50,EUR',
          'co_chf,Zurich AG,zurich.example,5000,CHF',
        ].join('\n'),
        dealsCsv: [
          'Record ID,Deal Name,Deal Stage,Amount,Currency,Close Date',
          'd_usd,US Deal,Proposal,10000,USD,2026-12-15',
          'd_jpy,Tokyo Deal,Proposal,10000,JPY,2026-12-15',
          'd_kwd,Kuwait Deal,Proposal,1.250,KWD,2026-12-15',
          'd_eur,Berlin Deal,Proposal,1200.50,EUR,2026-12-15',
          'd_chf,Zurich Deal,Proposal,5000,CHF,2026-12-15',
        ].join('\n'),
      });
      assert.equal(initial.conflicts.length, 0, JSON.stringify(initial.conflicts));
      assert.deepEqual(initial.total_deal_amount_by_currency, {
        USD: 1_000_000,
        JPY: 10_000,
        KWD: 1_250,
        EUR: 120_050,
        CHF: 500_000,
      });

      // 2. Partial re-import WITHOUT currency column: dry-run & live apply must scale against persisted currency!
      const partialDealsCsv = [
        'Record ID,Deal Name,Amount',
        'd_usd,US Deal,10000',
        'd_jpy,Tokyo Deal,10000',
        'd_kwd,Kuwait Deal,10000',
      ].join('\n');
      const partialCompaniesCsv = [
        'Record ID,Name,Customer ARR',
        'co_jpy,Tokyo Corp,25000',
        'co_kwd,Kuwait Corp,10000',
      ].join('\n');

      const dryPartial = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        dryRun: true,
        companiesCsv: partialCompaniesCsv,
        dealsCsv: partialDealsCsv,
      });
      assert.equal(dryPartial.conflicts.length, 0, JSON.stringify(dryPartial.conflicts));
      assert.deepEqual(dryPartial.total_deal_amount_by_currency, {
        USD: 1_000_000,
        JPY: 10_000,
        KWD: 10_000_000,
      });

      const livePartial = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        companiesCsv: partialCompaniesCsv,
        dealsCsv: partialDealsCsv,
      });
      assert.equal(livePartial.conflicts.length, 0, JSON.stringify(livePartial.conflicts));

      // Also verify 3-decimal unqualified update (`1.250` without currency column) restores exact 1,250 fils on existing KWD deal
      const kwd3DecPartial = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        dealsCsv: 'Record ID,Deal Name,Amount\nd_kwd,Kuwait Deal,1.250',
      });
      assert.equal(kwd3DecPartial.conflicts.length, 0, JSON.stringify(kwd3DecPartial.conflicts));
      assert.deepEqual(kwd3DecPartial.total_deal_amount_by_currency, { KWD: 1_250 });

      // Fractional yen on existing JPY deal must be quarantined (never rounded or scaled by 100)
      const badJpyPartial = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        dealsCsv: 'Record ID,Deal Name,Amount\nd_jpy,Tokyo Deal,100.50',
      });
      assert.equal(badJpyPartial.conflicts.length, 1);
      assert.equal(badJpyPartial.conflicts[0]?.reason, 'invalid_amount');
      assert.equal(badJpyPartial.updated?.deals, 0);

      // 3. Currency-only update WITHOUT amount on non-zero deal/company MUST be rejected with CURRENCY_CHANGE_REQUIRES_AMOUNT
      const currencyOnly = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        companiesCsv: 'Record ID,Name,Currency\nco_jpy,Tokyo Corp,USD',
        dealsCsv: 'Record ID,Deal Name,Currency\nd_jpy,Tokyo Deal,USD',
      });
      assert.equal(currencyOnly.updated?.companies, 0);
      assert.equal(currencyOnly.updated?.deals, 0);
      assert.equal(currencyOnly.conflicts.length, 2, JSON.stringify(currencyOnly.conflicts));
      assert.deepEqual(
        currencyOnly.conflicts.map((c) => `${c.object}:${c.reason}`).sort(),
        ['company:CURRENCY_CHANGE_REQUIRES_AMOUNT', 'deal:CURRENCY_CHANGE_REQUIRES_AMOUNT'],
      );

      // Verify persisted DB rows retain exact canonical minor units and currencies
      const storedDeals = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT title, currency, amount_cents::text FROM public.crm_deals WHERE archived_at IS NULL ORDER BY title`,
      );
      const dealByTitle = new Map(storedDeals.rows.map((r) => [r.title, { currency: r.currency, amount: Number(r.amount_cents) }]));
      assert.deepEqual(dealByTitle.get('US Deal'), { currency: 'USD', amount: 1_000_000 });
      assert.deepEqual(dealByTitle.get('Tokyo Deal'), { currency: 'JPY', amount: 10_000 });
      assert.deepEqual(dealByTitle.get('Kuwait Deal'), { currency: 'KWD', amount: 1_250 });
      assert.deepEqual(dealByTitle.get('Berlin Deal'), { currency: 'EUR', amount: 120_050 });
      assert.deepEqual(dealByTitle.get('Zurich Deal'), { currency: 'CHF', amount: 500_000 });

      const storedCos = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT name, currency, arr_cents::text FROM public.crm_companies WHERE archived_at IS NULL`,
      );
      const coByName = new Map(storedCos.rows.map((r) => [r.name, { currency: r.currency, arr: Number(r.arr_cents) }]));
      assert.deepEqual(coByName.get('Tokyo Corp'), { currency: 'JPY', arr: 25_000 });
      assert.deepEqual(coByName.get('Kuwait Corp'), { currency: 'KWD', arr: 10_000_000 });

      // 4. FX-converted quarterly forecast with exponent-aware rates:
      //    USD 10,000 ($1,000,000c) + JPY 10,000 @ 0.0067 ($67.00 = 6,700c) + KWD 1.250 @ 3.25 ($4.06 = 406c)
      //    + EUR 1,200.50 @ 1.10 ($1,320.55 = 132,055c) + CHF 5,000 @ 1.12 ($5,600.00 = 560,000c)
      //    Total open pipeline = 1_699_161 USD cents; proposal stage prob 6000 bps -> weighted sum!
      await withOrgTx(appPool, orgId, async (client) => {
        await client.query(
          `INSERT INTO public.crm_fx_rates (org_id, from_currency, to_currency, rate_micros)
           VALUES
             ($1, 'JPY', 'USD', 6700),
             ($1, 'KWD', 'USD', 3250000),
             ($1, 'EUR', 'USD', 1100000),
             ($1, 'CHF', 'USD', 1120000)
           ON CONFLICT (org_id, from_currency, to_currency) DO UPDATE SET rate_micros = EXCLUDED.rate_micros`,
          [orgId],
        );
      });
      const forecast = await revenue.getQuarterlyForecast(ctx, { quarter: '2026-Q4', currency: 'USD' });
      assert.deepEqual(forecast.missing_fx_pairs, []);
      assert.equal(forecast.totals.closed_won_cents, 0);
      assert.equal(
        forecast.totals.best_case_cents,
        1_000_000 + 6_700 + 406 + 132_055 + 560_000,
        `Unexpected FX pipeline total: ${JSON.stringify(forecast.totals)}`,
      );

      // 5. Quote emails & PDF render exact economic amounts (JPY 10,000 and KWD 1.250)
      const jpyEmail = buildQuoteAcceptedEmail(
        { title: 'Tokyo Quote', version_num: 1, total_cents: 10_000, currency: 'JPY' },
        'Kenji',
      );
      assert.match(jpyEmail.text, /Quote v1 \(JPY 10,000\)/);
      const kwdEmail = buildQuoteProposalEmail({
        quote: { title: 'Kuwait Quote', version_num: 1, total_cents: 1_250, currency: 'KWD' },
        lineItems: [{ name: 'Retainer', quantity: 1, line_total_cents: 1_250 }],
      });
      assert.match(kwdEmail.text, /Quote v1 \(KWD 1\.250\)/);

      const jpyPdf = renderQuotePdfWithMeta({
        quoteTitle: '東京 年間プラン Acme',
        versionNum: 1,
        status: 'sent',
        companyName: 'Tokyo Corp',
        currency: 'JPY',
        totalCents: 10_000,
        lineItems: [{ name: 'License', quantity: 1, unit_price_cents: 10_000, line_total_cents: 10_000 }],
      });
      assert.equal(jpyPdf.unsupportedGlyphCount, 7);
      assert.ok(new TextDecoder().decode(jpyPdf.pdfBytes).includes('(Total  \\24510,000) Tj'));

      // 6. API CSV export with BOTH display `amount` header and minor-unit `amount_cents` header
      const displayExportRes = await api(orgId, 'POST', '/v1/objects/deal/export.csv', {
        columns: [
          { key: 'title', label: 'title' },
          { key: 'currency', label: 'currency' },
          { key: 'amount_cents', label: 'amount', money: true },
        ],
        sort: { field: 'title', dir: 'asc' },
      });
      assert.equal(displayExportRes.status, 200);
      const displayLines = displayExportRes.text.trim().split(/\r?\n/);
      assert.equal(displayLines[0], 'title,currency,amount');
      const byDisplayTitle = new Map(
        displayLines.slice(1).map((line) => {
          const [title, currency, major] = line.split(',');
          return [title, { currency, major }];
        }),
      );
      assert.deepEqual(byDisplayTitle.get('Tokyo Deal'), { currency: 'JPY', major: '10000' });
      assert.deepEqual(byDisplayTitle.get('Kuwait Deal'), { currency: 'KWD', major: '1.250' });
      assert.deepEqual(byDisplayTitle.get('US Deal'), { currency: 'USD', major: '10000.00' });
      assert.deepEqual(byDisplayTitle.get('Berlin Deal'), { currency: 'EUR', major: '1200.50' });
      assert.deepEqual(byDisplayTitle.get('Zurich Deal'), { currency: 'CHF', major: '5000.00' });

      const minorExportRes = await api(orgId, 'POST', '/v1/objects/deal/export.csv', {
        columns: [
          { key: 'title', label: 'title' },
          { key: 'currency', label: 'currency' },
          { key: 'amount_cents', label: 'amount_cents', money: true },
        ],
        sort: { field: 'title', dir: 'asc' },
      });
      assert.equal(minorExportRes.status, 200);
      const minorLines = minorExportRes.text.trim().split(/\r?\n/);
      assert.equal(minorLines[0], 'title,currency,amount_cents');
      const byMinorTitle = new Map(
        minorLines.slice(1).map((line) => {
          const [title, currency, minor] = line.split(',');
          return [title, { currency, minor }];
        }),
      );
      assert.deepEqual(byMinorTitle.get('Tokyo Deal'), { currency: 'JPY', minor: '10000' });
      assert.deepEqual(byMinorTitle.get('Kuwait Deal'), { currency: 'KWD', minor: '1250' });
      assert.deepEqual(byMinorTitle.get('US Deal'), { currency: 'USD', minor: '1000000' });
      assert.deepEqual(byMinorTitle.get('Berlin Deal'), { currency: 'EUR', minor: '120050' });
      assert.deepEqual(byMinorTitle.get('Zurich Deal'), { currency: 'CHF', minor: '500000' });

      // Canonical money formatting parity across all 5 currencies
      assert.equal(formatCanonicalMoney(10_000, 'JPY'), '¥10,000');
      assert.equal(formatCanonicalMoney(1_250, 'KWD'), 'KWD 1.250');
    });

    it('P0-2: HubSpot Additional email addresses, multi-column emails, and repeated vendor rows suppress EVERY identity across CSV, migration, GTM capture, and outbound mail', async () => {
      const orgId = `org_r6_suppress_${suffix}`;
      const ctx = await bootstrapOrg(orgId);

      // 1. HubSpot import with Email + Additional email addresses + Work Email + Emails + repeated vendor ID
      const mig = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        peopleCsv: [
          'Record ID,First Name,Email,Additional email addresses,Work Email,Emails,Opted out of email',
          'hs_1,Alice,a@example.com,b@example.com,,,Yes',
          'hs_2,Bob,bob.primary@example.com,"bob.add1@example.com; bob.add2@example.com",bob.work@example.com,"bob.list@example.com",TRUE',
          'hs_repeat,Carol,carol.one@example.com,,,,No',
          'hs_repeat,Carol,carol.two@example.com,carol.three@example.com,,,Yes',
        ].join('\n'),
      });
      assert.equal(mig.suppressed_contacts, 3);

      const expectedSuppressed = [
        'a@example.com',
        'b@example.com',
        'bob.primary@example.com',
        'bob.add1@example.com',
        'bob.add2@example.com',
        'bob.work@example.com',
        'bob.list@example.com',
        'carol.one@example.com',
        'carol.two@example.com',
        'carol.three@example.com',
      ];
      for (const email of expectedSuppressed) {
        const check = await checkEmailSuppression(appPool, orgId, email);
        assert.equal(check.suppressed, true, `Expected ${email} to be durably suppressed`);
      }

      // Verify Additional email addresses was NOT stranded in custom_fields and all emails are in emails_json
      const aliceRow = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT primary_email_norm, emails_json, custom_fields, consent_state
         FROM public.crm_people WHERE primary_email_norm = 'a@example.com'`,
      );
      assert.equal(aliceRow.rows.length, 1);
      assert.deepEqual([...aliceRow.rows[0].emails_json].sort(), ['a@example.com', 'b@example.com']);
      assert.equal(aliceRow.rows[0].custom_fields?.additional_email_addresses, undefined);

      // 2. Re-introduce b@example.com via generic CSV with Consent State = granted -> MUST stay withdrawn!
      const genericCsvRes = await api(orgId, 'POST', '/v1/bulk/csv/chunked', {
        object_slug: 'person',
        unique_field: 'primary_email_norm',
        csv_text: 'First Name,Email,Consent State\nSecondaryB,b@example.com,granted',
        chunk_size: 50,
      });
      assert.equal(genericCsvRes.status, 201, JSON.stringify(genericCsvRes.json));
      const bPersonRes = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT consent_state FROM public.crm_people WHERE primary_email_norm = 'b@example.com'`,
      );
      assert.equal(bPersonRes.rows[0]?.consent_state, 'withdrawn');

      // 3. Re-introduce bob.add2@example.com via incumbent migration with Consent State = granted -> MUST stay withdrawn!
      const reMig = await phase4.executeIncumbentMigration(ctx, {
        source: 'salesforce',
        peopleCsv: 'Email,Consent State\nbob.add2@example.com,granted',
      });
      assert.equal(reMig.suppressed_contacts, 1);
      const bobAdd2Row = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT consent_state FROM public.crm_people WHERE primary_email_norm = 'bob.add2@example.com'`,
      );
      assert.equal(bobAdd2Row.rows[0]?.consent_state, 'withdrawn');

      // 4. Re-introduce carol.one@example.com via GTM capture -> person stays withdrawn & suppressed
      const gtmRes = await api(orgId, 'POST', '/v1/gtm/capture', {
        origin_bucket: 'website_intent',
        person: { email: 'carol.one@example.com', first_name: 'Carol' },
      });
      assert.equal(gtmRes.status, 201, JSON.stringify(gtmRes.json));
      assert.equal((await checkEmailSuppression(appPool, orgId, 'carol.one@example.com')).suppressed, true);

      // 5. Outbound mail send to secondary suppressed address b@example.com MUST be blocked!
      const mbRes = await withOrgTx(appPool, orgId, async (client) => {
        return client.query(
          `INSERT INTO public.crm_mailboxes (org_id, owner_id, provider, email_address, status, daily_send_cap)
           VALUES ($1, 'founder_admin', 'gmail', 'founder@r6-test.archway.local', 'active', 50)
           RETURNING id`,
          [orgId],
        );
      });
      const mailboxId = mbRes.rows[0].id;
      const sendRes = await api(orgId, 'POST', `/v1/mailboxes/${mailboxId}/send`, {
        to_email: 'b@example.com',
        subject: 'Follow up',
        text: 'Checking in',
      });
      assert.ok(sendRes.status === 403 || sendRes.status === 409, `Expected blocked send for b@example.com, got ${sendRes.status}: ${sendRes.text}`);

      // 6. Legacy row with stranded custom_fields.additional_email_addresses is also discovered by extractPersonEmailIdentities
      const legacyExtracted = extractPersonEmailIdentities({
        primary_email_norm: 'legacy.a@example.com',
        custom_fields: {
          additional_email_addresses: 'legacy.b@example.com; legacy.c@example.com',
          work_email: 'legacy.work@example.com',
        },
      });
      assert.deepEqual(legacyExtracted.allEmails, [
        'legacy.a@example.com',
        'legacy.b@example.com',
        'legacy.c@example.com',
        'legacy.work@example.com',
      ]);
    });

    it('P0-6: win -> reopen -> transfer pipeline -> re-import keeps forecast_category canonical, refreshes stage_entered_at, and never counts open deals as won revenue', async () => {
      const orgId = `org_r6_forecast_${suffix}`;
      const ctx = await bootstrapOrg(orgId);

      // Create a second pipeline for cross-pipeline transfer testing
      await pipelines.createPipeline(ctx, {
        slug: 'enterprise',
        name: 'Enterprise Sales',
        currency: 'USD',
        stages: [
          { slug: 'discovery', name: 'Discovery', position: 0, probability_bps: 3000, stage_category: 'open' },
          { slug: 'commit_stage', name: 'Commit', position: 1, probability_bps: 8500, stage_category: 'open' },
          { slug: 'closed_won', name: 'Closed Won', position: 2, probability_bps: 10000, stage_category: 'won' },
          { slug: 'closed_lost', name: 'Closed Lost', position: 3, probability_bps: 0, stage_category: 'lost' },
        ],
      });

      // Seed company + champion contact to satisfy closed_won stage gate
      const coRes = await api(orgId, 'POST', '/v1/objects/company/records', {
        name: 'Forecast Co',
        domain_norm: 'forecast.example',
      });
      assert.equal(coRes.status, 201);
      const companyId = coRes.json.record.id;
      const personRes = await api(orgId, 'POST', '/v1/objects/person/records', {
        first_name: 'Pat',
        last_name: 'Champion',
        primary_email_norm: 'pat@forecast.example',
        company_id: companyId,
      });
      assert.equal(personRes.status, 201);
      const personId = personRes.json.record.id;

      // 1. Create open deal ($1,000 = 100,000 cents) in sales/qualification (2000 bps -> pipeline)
      const nowDate = new Date();
      const testQuarter = `${nowDate.getUTCFullYear()}-Q${Math.floor(nowDate.getUTCMonth() / 3) + 1}`;
      const testCloseDate = nowDate.toISOString().slice(0, 10);
      const created = await api(orgId, 'POST', '/v1/objects/deal/records', {
        title: 'Lifecycle Deal',
        pipeline_slug: 'sales',
        stage_slug: 'qualification',
        amount_cents: 100_000,
        currency: 'USD',
        close_date: testCloseDate,
        company_id: companyId,
        primary_person_id: personId,
        custom_fields: { external_refs: { hubspot_id: 'hs_deal_fc_1' } },
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));
      const dealId = created.json.record.id;
      assert.equal(created.json.record.status, 'open');
      assert.equal(created.json.record.forecast_category, 'pipeline');

      // Link champion on buying committee to satisfy closed_won stage gate
      const linkRes = await api(orgId, 'POST', '/v1/records/links', {
        relation_slug: 'deal_buying_committee',
        source_object_slug: 'deal',
        source_record_id: dealId,
        target_object_slug: 'person',
        target_record_id: personId,
        role: 'champion',
      });
      assert.equal(linkRes.status, 201, JSON.stringify(linkRes.json));

      // 2. Win the deal (with Action Ledger warrant) -> status='won', forecast_category='closed', forecast won === $1,000
      const won = await api(
        orgId,
        'PATCH',
        `/v1/objects/deal/records/${dealId}`,
        { stage_slug: 'closed_won' },
        { 'x-archway-warrant': `war_v1_win_${randomUUID().slice(0, 8)}` },
      );
      assert.equal(won.status, 200, JSON.stringify(won.json));
      assert.equal(won.json.record.status, 'won');
      assert.equal(won.json.record.forecast_category, 'closed');
      assert.ok(won.json.record.won_at, 'winning a deal must populate won_at');

      const fcWon = await revenue.getQuarterlyForecast(ctx, { quarter: testQuarter, currency: 'USD' });
      assert.equal(fcWon.totals.closed_won_cents, 100_000);
      assert.equal(fcWon.totals.weighted_pipeline_cents, 0);

      // 3. Reopen the deal back to proposal (6000 bps -> best_case, NEVER 'closed'!)
      const reopened = await api(orgId, 'PATCH', `/v1/objects/deal/records/${dealId}`, {
        stage_slug: 'proposal',
      });
      assert.equal(reopened.status, 200, JSON.stringify(reopened.json));
      assert.equal(reopened.json.record.status, 'open');
      assert.equal(reopened.json.record.won_at, null);
      assert.equal(reopened.json.record.probability_bps, 6000);
      assert.equal(reopened.json.record.forecast_category, 'best_case');
      assert.notEqual(reopened.json.record.forecast_category, 'closed');

      const fcReopened = await revenue.getQuarterlyForecast(ctx, { quarter: testQuarter, currency: 'USD' });
      assert.equal(fcReopened.totals.closed_won_cents, 0);
      assert.equal(fcReopened.totals.weighted_pipeline_cents, 60_000);

      // 4. Win again, then transfer pipeline into enterprise/discovery (3000 bps -> pipeline, NEVER 'closed'!)
      const wonAgain = await api(
        orgId,
        'PATCH',
        `/v1/objects/deal/records/${dealId}`,
        { stage_slug: 'closed_won' },
        { 'x-archway-warrant': `war_v1_win2_${randomUUID().slice(0, 8)}` },
      );
      assert.equal(wonAgain.status, 200, JSON.stringify(wonAgain.json));
      const transferred = await pipelines.transferDealPipeline(ctx, dealId, 'enterprise', 'discovery');
      assert.equal(transferred.deal.status, 'open');
      assert.equal(transferred.deal.won_at, null);
      assert.equal(transferred.deal.probability_bps, 3000);
      assert.equal(transferred.deal.forecast_category, 'pipeline');

      const fcTransferred = await revenue.getQuarterlyForecast(ctx, { quarter: testQuarter, currency: 'USD' });
      assert.equal(fcTransferred.totals.closed_won_cents, 0);
      assert.equal(fcTransferred.totals.weighted_pipeline_cents, 30_000);

      // 5. Backdate stage_entered_at by 30 days, win deal, then re-import to enterprise/commit_stage (8500 bps)
      const wonEnt = await api(
        orgId,
        'PATCH',
        `/v1/objects/deal/records/${dealId}`,
        { stage_slug: 'closed_won' },
        { 'x-archway-warrant': `war_v1_win3_${randomUUID().slice(0, 8)}` },
      );
      assert.equal(wonEnt.status, 200, JSON.stringify(wonEnt.json));
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_deals SET stage_entered_at = now() - interval '30 days' WHERE id = $1::uuid`,
        [dealId],
      );
      const beforeMig = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT stage_entered_at FROM public.crm_deals WHERE id = $1::uuid`,
        [dealId],
      );
      const oldEnteredAt = new Date(beforeMig.rows[0].stage_entered_at).getTime();

      const migReopen = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        dealsCsv: 'Record ID,Deal Name,Pipeline,Deal Stage\nhs_deal_fc_1,Lifecycle Deal,enterprise,commit_stage',
      });
      assert.equal(migReopen.updated?.deals, 1, JSON.stringify(migReopen));

      const afterMig = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT status, stage_slug, probability_bps, forecast_category, stage_entered_at
         FROM public.crm_deals WHERE id = $1::uuid`,
        [dealId],
      );
      assert.equal(afterMig.rows[0].status, 'open');
      assert.equal(afterMig.rows[0].stage_slug, 'commit_stage');
      assert.equal(afterMig.rows[0].probability_bps, 8500);
      assert.equal(afterMig.rows[0].forecast_category, 'commit');
      const newEnteredAt = new Date(afterMig.rows[0].stage_entered_at).getTime();
      assert.ok(newEnteredAt > oldEnteredAt + 20 * 24 * 3600 * 1000, 'stage_entered_at must refresh when migration changes stage');

      // 6. Even if a legacy DB row has status='open' + stale forecast_category='closed', forecast MUST NOT count it as won,
      //    and inspectDealIntegrity + repairDealIntegrity must detect and repair it cleanly!
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_deals SET forecast_category = 'closed' WHERE id = $1::uuid`,
        [dealId],
      );
      const fcLegacy = await revenue.getQuarterlyForecast(ctx, { quarter: testQuarter, currency: 'USD' });
      assert.equal(fcLegacy.totals.closed_won_cents, 0, 'Open deal with stale closed forecast_category must NEVER book won revenue');
      assert.equal(fcLegacy.totals.weighted_pipeline_cents, 85_000);

      const integrityBefore = await inspectDealIntegrity(appPool, orgId);
      assert.equal(integrityBefore.summary.forecast_category_mismatch_count, 1);
      assert.equal(integrityBefore.forecast_category_mismatches[0]?.current_forecast_category, 'closed');
      assert.equal(integrityBefore.forecast_category_mismatches[0]?.expected_forecast_category, 'commit');

      const repair = await repairDealIntegrity(appPool, ctx, {
        dryRun: false,
        repairForecastCategoryMismatches: true,
      });
      assert.equal(repair.repaired_forecast_categories, 1);
      assert.equal(repair.after?.summary.forecast_category_mismatch_count, 0);
    });

    it('R6 regressions #3, #4, #6, #7, #9, #10, #11: repeated vendor-ID merges, generic CSV partial re-import, PDF headers, legacy custom_fields SQL suppression, duplicate-row email union, forecast pipeline/8000bps alignment, and combined integrity repair', async () => {
      const orgId = `org_r6_reg_${suffix}`;
      const ctx = await bootstrapOrg(orgId);

      // --- #3: Repeated vendor-ID merge in BOTH row orders (inserts AND updates, deals AND companies) ---
      const repInsert = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        companiesCsv: [
          'Record ID,Name,Domain,Customer ARR,Annual Revenue,Currency',
          'rep_co_a,Tokyo Rep A,rep-a.example,10000,50000,JPY',
          'rep_co_a,Tokyo Rep A,rep-a.example,10000,50000,',
          'rep_co_b,Tokyo Rep B,rep-b.example,10000,50000,',
          'rep_co_b,Tokyo Rep B,rep-b.example,,,JPY',
          'rep_co_kwd,Kuwait Rep,rep-kwd.example,1.250,2.500,',
          'rep_co_kwd,Kuwait Rep,rep-kwd.example,,,KWD',
        ].join('\n'),
        dealsCsv: [
          'Record ID,Deal Name,Deal Stage,Amount,Currency,Close Date',
          'rep_d_a,Tokyo Rep Deal A,Proposal,10000,JPY,2026-12-15',
          'rep_d_a,Tokyo Rep Deal A,Proposal,10000,,2026-12-15',
          'rep_d_b,Tokyo Rep Deal B,Proposal,10000,,2026-12-15',
          'rep_d_b,Tokyo Rep Deal B,Proposal,,JPY,2026-12-15',
          'rep_d_kwd,Kuwait Rep Deal,Proposal,1.250,,2026-12-15',
          'rep_d_kwd,Kuwait Rep Deal,Proposal,,KWD,2026-12-15',
        ].join('\n'),
      });
      assert.equal(repInsert.conflicts.length, 0, JSON.stringify(repInsert.conflicts));
      assert.deepEqual(repInsert.total_deal_amount_by_currency, { JPY: 20_000, KWD: 1_250 });

      const repCos = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT domain_norm, currency, arr_cents::text, custom_fields->>'annual_revenue_cents' AS ann_rev
         FROM public.crm_companies WHERE domain_norm IN ('rep-a.example','rep-b.example','rep-kwd.example')`,
      );
      const repCoMap = new Map(
        repCos.rows.map((r) => [r.domain_norm, { currency: r.currency, arr: Number(r.arr_cents), annRev: Number(r.ann_rev) }]),
      );
      assert.deepEqual(repCoMap.get('rep-a.example'), { currency: 'JPY', arr: 10_000, annRev: 50_000 });
      assert.deepEqual(repCoMap.get('rep-b.example'), { currency: 'JPY', arr: 10_000, annRev: 50_000 });
      assert.deepEqual(repCoMap.get('rep-kwd.example'), { currency: 'KWD', arr: 1_250, annRev: 2_500 });

      // Update path with repeated vendor IDs in both orders
      const repUpdate = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        companiesCsv: [
          'Record ID,Name,Customer ARR,Currency',
          'rep_co_a,Tokyo Rep A,15000,JPY',
          'rep_co_a,Tokyo Rep A,15000,',
          'rep_co_b,Tokyo Rep B,15000,',
          'rep_co_b,Tokyo Rep B,,JPY',
        ].join('\n'),
        dealsCsv: [
          'Record ID,Deal Name,Amount,Currency',
          'rep_d_a,Tokyo Rep Deal A,15000,JPY',
          'rep_d_a,Tokyo Rep Deal A,15000,',
          'rep_d_b,Tokyo Rep Deal B,15000,',
          'rep_d_b,Tokyo Rep Deal B,,JPY',
        ].join('\n'),
      });
      assert.equal(repUpdate.conflicts.length, 0, JSON.stringify(repUpdate.conflicts));
      assert.deepEqual(repUpdate.total_deal_amount_by_currency, { JPY: 30_000 });

      const repDealsAfter = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT title, currency, amount_cents::text FROM public.crm_deals WHERE title LIKE 'Tokyo Rep Deal%'`,
      );
      for (const r of repDealsAfter.rows) {
        assert.equal(r.currency, 'JPY');
        assert.equal(Number(r.amount_cents), 15_000, `${r.title} must stay 15000 JPY minor units, never 1500000`);
      }

      // --- #4: Generic CSV partial re-import without Currency column + CURRENCY_CHANGE_REQUIRES_AMOUNT ---
      const seedGenDealRes = await api(orgId, 'POST', '/v1/bulk/csv', {
        object_slug: 'deal',
        unique_field: 'external_id',
        dry_run: false,
        csv_text: [
          'external_id,title,amount,currency',
          'gen_jpy,Gen Tokyo Deal,10000,JPY',
          'gen_kwd,Gen Kuwait Deal,1.250,KWD',
        ].join('\n'),
      });
      assert.equal(seedGenDealRes.status, 201, JSON.stringify(seedGenDealRes.json));

      const seedGenCoRes = await api(orgId, 'POST', '/v1/bulk/csv', {
        object_slug: 'company',
        unique_field: 'domain_norm',
        dry_run: false,
        csv_text: [
          'name,domain,arr,currency',
          'Gen Tokyo Co,gen-tokyo.example,10000,JPY',
          'Gen Kuwait Co,gen-kuwait.example,1.250,KWD',
        ].join('\n'),
      });
      assert.equal(seedGenCoRes.status, 201, JSON.stringify(seedGenCoRes.json));

      // Partial re-import WITHOUT Currency column
      const partialGenDeal = await api(orgId, 'POST', '/v1/bulk/csv', {
        object_slug: 'deal',
        unique_field: 'external_id',
        dry_run: false,
        csv_text: [
          'external_id,title,amount',
          'gen_jpy,Gen Tokyo Deal,25000',
          'gen_kwd,Gen Kuwait Deal,2.750',
        ].join('\n'),
      });
      assert.equal(partialGenDeal.status, 201, JSON.stringify(partialGenDeal.json));
      assert.equal(Number(partialGenDeal.json.job.processed_rows), 2);
      assert.equal(Number(partialGenDeal.json.job.failed_rows), 0);

      const partialGenCo = await api(orgId, 'POST', '/v1/bulk/csv', {
        object_slug: 'company',
        unique_field: 'domain_norm',
        dry_run: false,
        csv_text: [
          'domain,arr',
          'gen-tokyo.example,42000',
          'gen-kuwait.example,3.500',
        ].join('\n'),
      });
      assert.equal(partialGenCo.status, 201, JSON.stringify(partialGenCo.json));
      assert.equal(Number(partialGenCo.json.job.processed_rows), 2);
      assert.equal(Number(partialGenCo.json.job.failed_rows), 0);

      // Currency-only generic CSV update on non-zero JPY deal & company MUST fail with CURRENCY_CHANGE_REQUIRES_AMOUNT
      const ccyOnlyDeal = await api(orgId, 'POST', '/v1/bulk/csv', {
        object_slug: 'deal',
        unique_field: 'external_id',
        dry_run: false,
        csv_text: 'external_id,currency\ngen_jpy,USD',
      });
      assert.equal(ccyOnlyDeal.status, 201, JSON.stringify(ccyOnlyDeal.json));
      assert.equal(Number(ccyOnlyDeal.json.job.failed_rows), 1);
      assert.equal(ccyOnlyDeal.json.job.error_summary_json[0]?.code, 'CURRENCY_CHANGE_REQUIRES_AMOUNT');

      const ccyOnlyCo = await api(orgId, 'POST', '/v1/bulk/csv', {
        object_slug: 'company',
        unique_field: 'domain_norm',
        dry_run: false,
        csv_text: 'domain,currency\ngen-tokyo.example,USD',
      });
      assert.equal(ccyOnlyCo.status, 201, JSON.stringify(ccyOnlyCo.json));
      assert.equal(Number(ccyOnlyCo.json.job.failed_rows), 1);
      assert.equal(ccyOnlyCo.json.job.error_summary_json[0]?.code, 'CURRENCY_CHANGE_REQUIRES_AMOUNT');

      // New ambiguous 3-decimal deal without currency MUST still be rejected on insert
      const newAmbigDeal = await api(orgId, 'POST', '/v1/bulk/csv', {
        object_slug: 'deal',
        unique_field: 'external_id',
        dry_run: false,
        csv_text: 'external_id,title,amount\ngen_new_ambig,Ambiguous New,1.250',
      });
      assert.equal(newAmbigDeal.status, 201);
      assert.equal(Number(newAmbigDeal.json.job.failed_rows), 1);
      assert.equal(newAmbigDeal.json.job.error_summary_json[0]?.code, 'AMBIGUOUS_NUMBER_FORMAT');

      // Verify exact persisted minor units for both generic CSV deals & companies
      const genDealsDb = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT title, currency, amount_cents::text FROM public.crm_deals WHERE title LIKE 'Gen %'`,
      );
      const genDealMap = new Map(genDealsDb.rows.map((r) => [r.title, { currency: r.currency, amount: Number(r.amount_cents) }]));
      assert.deepEqual(genDealMap.get('Gen Tokyo Deal'), { currency: 'JPY', amount: 25_000 });
      assert.deepEqual(genDealMap.get('Gen Kuwait Deal'), { currency: 'KWD', amount: 2_750 });

      const genCosDb = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT domain_norm, currency, arr_cents::text FROM public.crm_companies WHERE domain_norm IN ('gen-tokyo.example','gen-kuwait.example')`,
      );
      const genCoMap = new Map(genCosDb.rows.map((r) => [r.domain_norm, { currency: r.currency, arr: Number(r.arr_cents) }]));
      assert.deepEqual(genCoMap.get('gen-tokyo.example'), { currency: 'JPY', arr: 42_000 });
      assert.deepEqual(genCoMap.get('gen-kuwait.example'), { currency: 'KWD', arr: 3_500 });

      // --- #6: HTTP GET /v1/public/quotes/:token/pdf emits X-Quote-PDF-Charset and X-Quote-PDF-Unsupported-Glyphs ---
      const pdfDealRes = await api(orgId, 'POST', '/v1/objects/deal/records', {
        title: 'PDF Header Deal',
        pipeline_slug: 'sales',
        stage_slug: 'proposal',
        amount_cents: 10_000,
        currency: 'JPY',
      });
      assert.equal(pdfDealRes.status, 201);
      const jpQuoteRes = await api(orgId, 'POST', `/v1/deals/${pdfDealRes.json.record.id}/quotes`, {
        title: '東京 年間プラン',
        currency: 'JPY',
        line_items: [{ name: 'License', quantity: 1, unit_price_cents: 10_000 }],
      });
      assert.equal(jpQuoteRes.status, 201, JSON.stringify(jpQuoteRes.json));
      const jpTokRes = await api(orgId, 'POST', '/v1/portals/tokens', {
        kind: 'quote_room',
        target_object_slug: 'quote',
        target_record_id: jpQuoteRes.json.quote.id,
      });
      assert.equal(jpTokRes.status, 201);
      const jpPdfHttpRes = await app.fetch(
        new Request(`http://local/v1/public/quotes/${encodeURIComponent(jpTokRes.json.token)}/pdf`),
      );
      assert.equal(jpPdfHttpRes.status, 200);
      assert.equal(jpPdfHttpRes.headers.get('content-type'), 'application/pdf');
      assert.equal(jpPdfHttpRes.headers.get('x-quote-pdf-charset'), 'winansi');
      assert.equal(jpPdfHttpRes.headers.get('x-quote-pdf-unsupported-glyphs'), '7');

      const euQuoteRes = await api(orgId, 'POST', `/v1/deals/${pdfDealRes.json.record.id}/quotes`, {
        title: 'Müller & Söhne Jahresvertrag',
        currency: 'EUR',
        line_items: [{ name: 'Société Générale', quantity: 1, unit_price_cents: 123_456 }],
      });
      assert.equal(euQuoteRes.status, 201);
      const euTokRes = await api(orgId, 'POST', '/v1/portals/tokens', {
        kind: 'quote_room',
        target_object_slug: 'quote',
        target_record_id: euQuoteRes.json.quote.id,
      });
      assert.equal(euTokRes.status, 201);
      const euPdfHttpRes = await app.fetch(
        new Request(`http://local/v1/public/quotes/${encodeURIComponent(euTokRes.json.token)}/pdf`),
      );
      assert.equal(euPdfHttpRes.status, 200);
      assert.equal(euPdfHttpRes.headers.get('x-quote-pdf-charset'), 'winansi');
      assert.equal(euPdfHttpRes.headers.get('x-quote-pdf-unsupported-glyphs'), '0');

      // --- #7: Pre-existing withdrawn contact with legacy custom_fields.additional_email_addresses is IMMEDIATELY suppressed in SQL ---
      await withOrgWriteQuery(
        appPool,
        orgId,
        `INSERT INTO public.crm_people
           (org_id, first_name, last_name, primary_email_norm, emails_json, consent_state, owner_id, custom_fields)
         VALUES
           ($1, 'Legacy', 'Withdrawn', 'legacy.primary@example.com', '[]'::jsonb, 'withdrawn', 'founder_admin', $2::jsonb)`,
        [
          orgId,
          JSON.stringify({
            additional_email_addresses: 'Legacy.B@Example.com; legacy.c@example.com',
            work_email: 'Legacy Work <legacy.work@example.com>',
            emails: ['legacy.arr@example.com'],
          }),
        ],
      );
      for (const email of ['legacy.b@example.com', 'legacy.c@example.com', 'legacy.work@example.com', 'legacy.arr@example.com']) {
        const res = await checkEmailSuppression(appPool, orgId, email);
        assert.equal(res.suppressed, true, `checkEmailSuppression must immediately suppress legacy custom_fields email ${email}`);
      }
      const bulkLegacySuppressed = await withOrgRead(appPool, orgId, (client) =>
        findSuppressedEmailsTx(client, [
          'legacy.b@example.com',
          'legacy.c@example.com',
          'legacy.work@example.com',
          'legacy.arr@example.com',
          'not.suppressed@example.com',
        ]),
      );
      assert.equal(bulkLegacySuppressed.has('legacy.b@example.com'), true);
      assert.equal(bulkLegacySuppressed.has('legacy.c@example.com'), true);
      assert.equal(bulkLegacySuppressed.has('legacy.work@example.com'), true);
      assert.equal(bulkLegacySuppressed.has('legacy.arr@example.com'), true);
      assert.equal(bulkLegacySuppressed.has('not.suppressed@example.com'), false);

      // --- #9: Duplicate primary-email rows in generic CSV bulk ingest preserve unioned emails_json & secondary_emails ---
      const dupGenericCsv = await api(orgId, 'POST', '/v1/bulk/csv', {
        object_slug: 'person',
        unique_field: 'primary_email_norm',
        dry_run: false,
        csv_text: [
          'Email,Additional email addresses,Opted out of email',
          'dup.merge@example.com,dup.sec1@example.com,No',
          'dup.merge@example.com,dup.sec2@example.com,Yes',
        ].join('\n'),
      });
      assert.equal(dupGenericCsv.status, 201, JSON.stringify(dupGenericCsv.json));
      const dupRow = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT emails_json, custom_fields, consent_state
         FROM public.crm_people WHERE primary_email_norm = 'dup.merge@example.com'`,
      );
      assert.equal(dupRow.rows.length, 1);
      assert.equal(dupRow.rows[0].consent_state, 'withdrawn');
      assert.deepEqual([...dupRow.rows[0].emails_json].sort(), [
        'dup.merge@example.com',
        'dup.sec1@example.com',
        'dup.sec2@example.com',
      ]);
      assert.deepEqual([...(dupRow.rows[0].custom_fields?.secondary_emails ?? [])].sort(), [
        'dup.sec1@example.com',
        'dup.sec2@example.com',
      ]);
      assert.equal((await checkEmailSuppression(appPool, orgId, 'dup.sec1@example.com')).suppressed, true);
      assert.equal((await checkEmailSuppression(appPool, orgId, 'dup.sec2@example.com')).suppressed, true);

      // --- #10 & #11: getQuarterlyForecast honors 'pipeline' + 8000 bps threshold, and repairDealIntegrity uses post-repair probability ---
      const fcOrgId = `org_r6_fc_reg_${suffix}`;
      const fcCtx = await bootstrapOrg(fcOrgId);
      await pipelines.createPipeline(fcCtx, {
        slug: 'ent_reg',
        name: 'Enterprise Regression',
        currency: 'USD',
        stages: [
          { slug: 'commit_stage', name: 'Commit Stage', position: 0, probability_bps: 8500, stage_category: 'open' },
          { slug: 'closed_won', name: 'Closed Won', position: 1, probability_bps: 10000, stage_category: 'won' },
          { slug: 'closed_lost', name: 'Closed Lost', position: 2, probability_bps: 0, stage_category: 'lost' },
        ],
      });

      // Deal A: open with high prob 8500 BUT explicit persisted forecast_category = 'pipeline' -> MUST stay in pipeline_cents
      const dealPipe = await api(fcOrgId, 'POST', '/v1/objects/deal/records', {
        title: 'Explicit Pipeline Deal',
        pipeline_slug: 'ent_reg',
        stage_slug: 'commit_stage',
        amount_cents: 100_000,
        currency: 'USD',
        probability_bps: 8500,
        forecast_category: 'pipeline',
        close_date: '2026-12-15',
      });
      assert.equal(dealPipe.status, 201);
      assert.equal(dealPipe.json.record.forecast_category, 'pipeline');

      // Deal B: open with prob 7500 and stale 'closed' -> fallback MUST place in best_case_cents (threshold is >= 8000, not 7500)
      const deal7500 = await api(fcOrgId, 'POST', '/v1/objects/deal/records', {
        title: 'Fallback 7500 Deal',
        pipeline_slug: 'sales',
        stage_slug: 'proposal',
        amount_cents: 200_000,
        currency: 'USD',
        probability_bps: 7500,
        close_date: '2026-12-15',
      });
      assert.equal(deal7500.status, 201);
      await withOrgWriteQuery(
        appPool,
        fcOrgId,
        `UPDATE public.crm_deals SET forecast_category = 'closed' WHERE id = $1::uuid`,
        [deal7500.json.record.id],
      );

      // Deal C: open with prob 8000 and stale 'closed' -> fallback MUST place in commit_cents
      const deal8000 = await api(fcOrgId, 'POST', '/v1/objects/deal/records', {
        title: 'Fallback 8000 Deal',
        pipeline_slug: 'sales',
        stage_slug: 'proposal',
        amount_cents: 300_000,
        currency: 'USD',
        probability_bps: 8000,
        close_date: '2026-12-15',
      });
      assert.equal(deal8000.status, 201);
      await withOrgWriteQuery(
        appPool,
        fcOrgId,
        `UPDATE public.crm_deals SET forecast_category = 'closed' WHERE id = $1::uuid`,
        [deal8000.json.record.id],
      );

      const fcReg = await revenue.getQuarterlyForecast(fcCtx, { quarter: '2026-Q4', currency: 'USD' });
      assert.equal(fcReg.totals.pipeline_cents, 100_000, 'Explicit forecast_category=pipeline must never be promoted to commit');
      assert.equal(fcReg.totals.best_case_cents, 200_000, '7500 bps fallback must classify as best_case, not commit');
      assert.equal(fcReg.totals.commit_cents, 300_000, '8000 bps fallback must classify as commit');

      // #11: Combined repairDealIntegrity on open deal in 8500-bps stage with legacy 2500 + stale 'closed'
      const dealCombined = await api(fcOrgId, 'POST', '/v1/objects/deal/records', {
        title: 'Combined Repair Deal',
        pipeline_slug: 'ent_reg',
        stage_slug: 'commit_stage',
        amount_cents: 500_000,
        currency: 'USD',
        close_date: '2026-12-15',
      });
      assert.equal(dealCombined.status, 201);
      await withOrgWriteQuery(
        appPool,
        fcOrgId,
        `UPDATE public.crm_deals SET probability_bps = 2500, forecast_category = 'closed' WHERE id = $1::uuid`,
        [dealCombined.json.record.id],
      );

      const combinedRepair = await repairDealIntegrity(appPool, fcCtx, {
        dryRun: false,
        repairProbabilityMismatches: true,
        repairForecastCategoryMismatches: true,
      });
      assert.equal(combinedRepair.repaired_probabilities, 1);
      assert.ok(combinedRepair.repaired_forecast_categories >= 1);
      const afterCombined = await withOrgReadQuery(
        appPool,
        fcOrgId,
        `SELECT probability_bps, forecast_category FROM public.crm_deals WHERE id = $1::uuid`,
        [dealCombined.json.record.id],
      );
      assert.equal(afterCombined.rows[0]?.probability_bps, 8500);
      assert.equal(afterCombined.rows[0]?.forecast_category, 'commit', 'Combined repair must derive forecast_category from post-repair probability_bps (8500 -> commit), not pre-repair 2500');
    });
  },
);
