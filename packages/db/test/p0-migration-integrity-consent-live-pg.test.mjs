import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmPhase2Repository,
  CrmPhase4Repository,
  CrmRepository,
  CrmRevenueRepository,
  withOrgTx,
} from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('P0-1 / P0-2 / P0-3 migration integrity, consent, revenue & forecast live PG18', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const scratch = `crm_p0_mig_${process.pid}_${Date.now()}`;
  const appPassword = 'crm_p0_mig_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let repo;
  let phase2;
  let phase4;
  let revenue;

  const baseCtx = {
    actorId: 'admin_mig',
    actorKind: 'person',
    sourceKind: 'bulk',
    role: 'admin',
  };

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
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
    phase2 = new CrmPhase2Repository(appPool);
    phase4 = new CrmPhase4Repository(appPool, repo);
    revenue = new CrmRevenueRepository(appPool);
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('P0-1: partial re-imports preserve untouched deal/company/person fields, enforce authoritative external IDs, flag ambiguous matches, support dry_run, and audit import_batch_id', async () => {
    const ctx = { ...baseCtx, orgId: 'org_p0_1_integrity' };
    const b2bPack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );
    await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

    // Dry run on empty org leaves DB completely untouched
    const dry1 = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dryRun: true,
      companiesCsv: 'Record ID,Name,Domain,Industry,Lifecycle Stage,Customer ARR,Currency\nco_1,Acme Corp,acme.io,SaaS,Customer,120000,EUR',
      peopleCsv: 'Record ID,First Name,Last Name,Email,Job Title,Company Domain,Consent State\npe_1,Maya,Chen,maya@acme.io,VP Sales,acme.io,granted',
      dealsCsv: 'Record ID,Deal Name,Deal Stage,Amount,Currency,Close Date,Company Domain,Contact Email\n42,Annual,Closed Won,12000,EUR,2027-06-30,acme.io,maya@acme.io',
    });
    assert.equal(dry1.dry_run, true);
    assert.match(dry1.import_batch_id, /^mig_[0-9a-f-]{36}$/);
    assert.deepEqual(dry1.would_create, { companies: 1, people: 1, deals: 1 });
    assert.deepEqual(dry1.would_update, { companies: 0, people: 0, deals: 0 });
    assert.deepEqual(dry1.total_deal_amount_by_currency, { EUR: 1_200_000 });
    assert.equal((await repo.queryRecords(ctx, 'company', { limit: 10 })).rows.length, 0);
    assert.equal((await repo.queryRecords(ctx, 'person', { limit: 10 })).rows.length, 0);
    assert.equal((await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows.length, 0);

    // Live full import
    const full = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      companiesCsv: 'Record ID,Name,Domain,Industry,Lifecycle Stage,Customer ARR,Currency\nco_1,Acme Corp,acme.io,SaaS,Customer,120000,EUR',
      peopleCsv: 'Record ID,First Name,Last Name,Email,Job Title,Company Domain,Consent State\npe_1,Maya,Chen,maya@acme.io,VP Sales,acme.io,granted',
      dealsCsv: 'Record ID,Deal Name,Deal Stage,Amount,Currency,Close Date,Company Domain,Contact Email\n42,Annual,Closed Won,12000,EUR,2027-06-30,acme.io,maya@acme.io',
    });
    assert.equal(full.dry_run, false);
    assert.match(full.import_batch_id, /^mig_[0-9a-f-]{36}$/);
    assert.equal(full.imported.deals, 1);

    const dealBefore = (await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows[0];
    assert.equal(dealBefore.title, 'Annual');
    assert.equal(dealBefore.stage_slug, 'closed_won');
    assert.equal(dealBefore.status, 'won');
    assert.equal(Number(dealBefore.amount_cents), 1_200_000);
    assert.equal(dealBefore.currency, 'EUR');
    assert.equal(Number(dealBefore.probability_bps), 10000);
    assert.ok(dealBefore.company_id);
    assert.ok(dealBefore.primary_person_id);

    // Partial re-import: ONLY Record ID + Deal Name, Domain + Industry, Email + Job Title
    const partial = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      companiesCsv: 'Domain,Industry\nacme.io,Enterprise SaaS',
      peopleCsv: 'Email,Job Title\nmaya@acme.io,CRO',
      dealsCsv: 'Record ID,Deal Name\n42,Renewal',
    });
    assert.match(partial.import_batch_id, /^mig_[0-9a-f-]{36}$/);

    const companyAfter = (await repo.queryRecords(ctx, 'company', { limit: 10 })).rows[0];
    assert.equal(companyAfter.name, 'Acme Corp');
    assert.equal(companyAfter.industry, 'Enterprise SaaS');
    assert.equal(companyAfter.lifecycle_stage, 'customer');
    assert.equal(Number(companyAfter.arr_cents), 12_000_000);
    assert.equal(companyAfter.currency, 'EUR');

    const personAfter = (await repo.queryRecords(ctx, 'person', { limit: 10 })).rows[0];
    assert.equal(personAfter.first_name, 'Maya');
    assert.equal(personAfter.last_name, 'Chen');
    assert.equal(personAfter.title, 'CRO');
    assert.equal(personAfter.company_id, companyAfter.id);
    assert.equal(personAfter.consent_state, 'granted');

    const dealAfter = (await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows[0];
    assert.equal(dealAfter.id, dealBefore.id);
    assert.equal(dealAfter.title, 'Renewal');
    assert.equal(dealAfter.pipeline_slug, 'sales');
    assert.equal(dealAfter.stage_slug, 'closed_won');
    assert.equal(dealAfter.status, 'won');
    assert.equal(Number(dealAfter.amount_cents), 1_200_000);
    assert.equal(dealAfter.currency, 'EUR');
    assert.equal(Number(dealAfter.probability_bps), 10000);
    assert.equal(new Date(dealAfter.close_date).toISOString().slice(0, 10), '2027-06-30');
    assert.equal(dealAfter.company_id, dealBefore.company_id);
    assert.equal(dealAfter.primary_person_id, dealBefore.primary_person_id);

    // Authoritative external IDs: new deal with ext_id='43' and SAME (company, title) creates a distinct deal
    const secondExt = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dealsCsv: 'Record ID,Deal Name,Deal Stage,Amount,Currency,Company Domain\n43,Renewal,Discovery,25000,USD,acme.io',
    });
    assert.equal(secondExt.imported.deals, 1);
    const allDeals = (await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows;
    assert.equal(allDeals.length, 2);
    const deal42 = allDeals.find((d) => d.custom_fields?.external_refs?.hubspot_id === '42');
    const deal43 = allDeals.find((d) => d.custom_fields?.external_refs?.hubspot_id === '43');
    assert.ok(deal42 && deal43 && deal42.id !== deal43.id);
    assert.equal(Number(deal42.amount_cents), 1_200_000);
    assert.equal(Number(deal43.amount_cents), 2_500_000);

    // Unkeyed incoming deal matching multiple existing deals (and existing ext_ids) -> flagged in conflicts + skipped
    const ambiguous = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dealsCsv: 'Deal Name,Amount,Company Domain\nRenewal,99000,acme.io',
    });
    assert.equal(ambiguous.imported.deals, 0);
    assert.equal(ambiguous.conflicts.length, 1);
    assert.equal(ambiguous.conflicts[0].action, 'skipped');
    assert.ok(ambiguous.warnings.some((w) => /ambiguous|conflict/i.test(w)));

    // Neither deal was clobbered
    const dealsAfterAmb = (await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows;
    assert.equal(Number(dealsAfterAmb.find((d) => d.id === deal42.id).amount_cents), 1_200_000);
    assert.equal(Number(dealsAfterAmb.find((d) => d.id === deal43.id).amount_cents), 2_500_000);

    // Verify audit events contain import_batch_id and before/after metadata
    const auditEvents = await withOrgTx(appPool, ctx.orgId, async (client) => {
      const res = await client.query(
        `SELECT object_slug, record_id, action, field_changes_json
         FROM public.crm_audit_events
         WHERE field_changes_json->>'import_batch_id' = $1`,
        [partial.import_batch_id],
      );
      return res.rows;
    });
    const dealAudit = auditEvents.find((e) => e.object_slug === 'deal' && e.record_id === dealBefore.id);
    assert.ok(dealAudit, 'Expected deal audit event tagged with import_batch_id');
    assert.equal(dealAudit.field_changes_json.before.title, 'Annual');
    assert.equal(dealAudit.field_changes_json.after.title, 'Renewal');
    assert.equal(dealAudit.field_changes_json.after.amount_cents, 1_200_000);
  });

  it('P0-2: imported opt-outs persist operational consent_state, stay sticky on re-import, stop active cadences, and expire pending proposals', async () => {
    const ctx = { ...baseCtx, orgId: 'org_p0_2_consent' };

    // Seed an existing contact with active cadence run and pending reply_response proposal
    const existingPerson = await repo.createRecord(ctx, 'person', {
      first_name: 'Pat',
      last_name: 'Buyer',
      primary_email_norm: 'pat@optout.example',
      consent_state: 'granted',
    });
    const { mailboxId, cadenceRunId, proposalId } = await withOrgTx(appPool, ctx.orgId, async (client) => {
      const mb = await client.query(
        `INSERT INTO public.crm_mailboxes (org_id, owner_id, provider, email_address, status, daily_send_cap)
         VALUES ($1, 'admin_mig', 'gmail', 'rep@vendor.example', 'active', 50)
         RETURNING id`,
        [ctx.orgId],
      );
      const run = await client.query(
        `INSERT INTO public.crm_cadence_runs
           (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, next_run_at, started_by)
         VALUES ($1, 'intro_seq', $2, $3, 'active', 0, $4::jsonb, now(), 'admin_mig')
         RETURNING id`,
        [ctx.orgId, mb.rows[0].id, existingPerson.id, JSON.stringify([{ delay_hours: 0, subject: 'Hi', body_text: 'Hello' }])],
      );
      const prop = await client.query(
        `INSERT INTO public.crm_agent_proposals
           (org_id, kind, intent, risk, confidence_bps, object_slug, record_id, person_id, headline, rationale, payload_json, status)
         VALUES ($1, 'reply_response', 'follow_up', 'standard', 8000, 'person', $2, $2, 'Follow up', 'Pending', '{"from_email":"pat@optout.example"}'::jsonb, 'pending')
         RETURNING id`,
        [ctx.orgId, existingPerson.id],
      );
      return { mailboxId: mb.rows[0].id, cadenceRunId: run.rows[0].id, proposalId: prop.rows[0].id };
    });
    assert.ok(mailboxId);

    // Import HubSpot opt-out for existing contact + brand-new opted-out contact
    const mig = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      peopleCsv: [
        'Email,Opted out of email,Consent State',
        'pat@optout.example,TRUE,withdrawn',
        'newopt@optout.example,TRUE,',
        'ok@optout.example,FALSE,granted',
      ].join('\n'),
    });
    assert.equal(mig.suppressed_contacts, 2);

    const state = await withOrgTx(appPool, ctx.orgId, async (client) => {
      const people = await client.query(
        `SELECT primary_email_norm, consent_state FROM public.crm_people ORDER BY primary_email_norm`,
      );
      const run = await client.query(
        `SELECT status, stopped_reason FROM public.crm_cadence_runs WHERE id = $1`,
        [cadenceRunId],
      );
      const prop = await client.query(
        `SELECT status FROM public.crm_agent_proposals WHERE id = $1`,
        [proposalId],
      );
      const audits = await client.query(
        `SELECT action, field_changes_json FROM public.crm_audit_events WHERE action = 'person.consent_withdrawn'`,
      );
      return { people: people.rows, run: run.rows[0], prop: prop.rows[0], audits: audits.rows };
    });

    const byEmail = new Map(state.people.map((r) => [r.primary_email_norm, r.consent_state]));
    assert.equal(byEmail.get('pat@optout.example'), 'withdrawn');
    assert.equal(byEmail.get('newopt@optout.example'), 'withdrawn');
    assert.equal(byEmail.get('ok@optout.example'), 'granted');
    assert.equal(state.run.status, 'stopped_consent');
    assert.equal(state.prop.status, 'expired');
    assert.equal(state.audits.length, 2);

    // Sticky withdrawal: re-importing with omitted, unknown, or granted consent NEVER downgrades withdrawn
    const reimport = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      peopleCsv: [
        'Email,Consent State',
        'pat@optout.example,granted',
        'newopt@optout.example,',
      ].join('\n'),
    });
    assert.equal(reimport.suppressed_contacts, 2);
    assert.ok(reimport.warnings.some((w) => /withdrawn/i.test(w) && w.includes('pat@optout.example')));

    const afterReimport = (await repo.queryRecords(ctx, 'person', { limit: 10 })).rows;
    assert.equal(afterReimport.find((p) => p.primary_email_norm === 'pat@optout.example')?.consent_state, 'withdrawn');
    assert.equal(afterReimport.find((p) => p.primary_email_norm === 'newopt@optout.example')?.consent_state, 'withdrawn');
  });

  it('P0-3: $5M prospect Annual Revenue is not existing customer, $100k negotiation deal gets 80% probability & $80k weighted forecast, and EU 1.234,56 EUR imports as 123456 cents', async () => {
    const ctx = { ...baseCtx, orgId: 'org_p0_3_rev_forecast' };
    const b2bPack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );
    await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

    const today = new Date();
    const closeDate = `${today.getUTCFullYear()}-${String(today.getUTCMonth() + 1).padStart(2, '0')}-28`;
    const quarter = `${today.getUTCFullYear()}-Q${Math.floor(today.getUTCMonth() / 3) + 1}`;

    const mig = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      companiesCsv: [
        'Record ID,Name,Domain,Annual Revenue,Customer ARR',
        'co_p,Mega Prospect Inc,megaprospect.example,"$5,000,000",',
        'co_c,Paying Customer LLC,paying.example,"$20,000,000","$120,000"',
      ].join('\n'),
      peopleCsv: [
        'Email,First Name,Company Domain',
        'vp@megaprospect.example,Alex,megaprospect.example',
        'cfo@paying.example,Sam,paying.example',
      ].join('\n'),
      dealsCsv: [
        'Record ID,Deal Name,Deal Stage,Amount,Currency,Close Date,Company Domain',
        `d_neg,Enterprise Platform,Negotiation,100000,USD,${closeDate},megaprospect.example`,
        `d_eu,Berlin Rollout,Discovery,"1.234,56",EUR,${closeDate},megaprospect.example`,
      ].join('\n'),
    });
    assert.equal(mig.imported.companies, 2);
    assert.equal(mig.imported.deals, 2);
    assert.deepEqual(mig.total_deal_amount_by_currency, { USD: 10_000_000, EUR: 123_456 });

    const companies = (await repo.queryRecords(ctx, 'company', { limit: 10 })).rows;
    const megaProspect = companies.find((c) => c.domain_norm === 'megaprospect.example');
    const payingCustomer = companies.find((c) => c.domain_norm === 'paying.example');
    assert.equal(megaProspect.arr_cents, null);
    assert.equal(megaProspect.custom_fields.annual_revenue_cents, 500_000_000);
    assert.equal(Number(payingCustomer.arr_cents), 12_000_000);

    const people = (await repo.queryRecords(ctx, 'person', { limit: 10 })).rows;
    const vp = people.find((p) => p.primary_email_norm === 'vp@megaprospect.example');
    const cfo = people.find((p) => p.primary_email_norm === 'cfo@paying.example');
    const flags = await phase2.getCommercialEligibilityFlags(ctx, [vp.id, cfo.id]);
    assert.equal(flags[vp.id]?.is_existing_customer, false);
    assert.equal(flags[cfo.id]?.is_existing_customer, true);

    const deals = (await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows;
    const negDeal = deals.find((d) => d.title === 'Enterprise Platform');
    const euDeal = deals.find((d) => d.title === 'Berlin Rollout');
    assert.equal(Number(negDeal.probability_bps), 8000);
    assert.equal(Number(euDeal.amount_cents), 123_456);
    assert.equal(euDeal.currency, 'EUR');
    assert.equal(Number(euDeal.probability_bps), 3000);

    // Forecast for USD sales pipeline reflects $80,000 weighted pipeline for the $100k negotiation deal
    const forecast = await revenue.getQuarterlyForecast(ctx, { quarter, currency: 'USD' });
    assert.equal(forecast.totals.weighted_pipeline_cents, 8_000_000);

    // Stage change on re-import updates probability_bps (Discovery 3000 -> Negotiation 8000)
    await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dealsCsv: 'Record ID,Deal Name,Deal Stage\nd_eu,Berlin Rollout,Negotiation',
    });
    const euDealUpdated = (await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows.find((d) => d.id === euDeal.id);
    assert.equal(euDealUpdated.stage_slug, 'negotiation');
    assert.equal(Number(euDealUpdated.probability_bps), 8000);
    assert.equal(Number(euDealUpdated.amount_cents), 123_456);
    assert.equal(euDealUpdated.currency, 'EUR');
  });

  it('P0-1 regression: partial person re-import without company columns preserves existing company_id instead of clobbering via email-domain fallback', async () => {
    const ctx = { ...baseCtx, orgId: 'org_p0_1_person_company_preserve' };

    // Create Acme Corp (acme.io) and Beta Holdings (beta.io)
    const init = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      companiesCsv: [
        'Record ID,Name,Domain',
        'co_acme,Acme Corp,acme.io',
        'co_beta,Beta Holdings,beta.io',
      ].join('\n'),
      peopleCsv: [
        'Record ID,First Name,Last Name,Email,Job Title,Company Name',
        'pe_maya,Maya,Chen,maya@acme.io,VP Sales,Beta Holdings',
      ].join('\n'),
    });
    assert.equal(init.imported.companies, 2);
    assert.equal(init.imported.people, 1);

    const companies = (await repo.queryRecords(ctx, 'company', { limit: 10 })).rows;
    const acme = companies.find((c) => c.domain_norm === 'acme.io');
    const beta = companies.find((c) => c.domain_norm === 'beta.io');
    assert.ok(acme && beta);

    const mayaInitial = (await repo.queryRecords(ctx, 'person', { limit: 10 })).rows[0];
    assert.equal(mayaInitial.company_id, beta.id, 'Maya must initially be linked to Beta Holdings');

    // Also create an unlinked contact with an @acme.io email to confirm null company_id still falls back
    const unlinked = await repo.createRecord(ctx, 'person', {
      first_name: 'Alex',
      last_name: 'Rivera',
      primary_email_norm: 'alex@acme.io',
      title: 'AE',
      company_id: null,
    });
    assert.equal(unlinked.company_id, null);

    // Title-only partial re-import WITHOUT company columns
    const partial = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      peopleCsv: [
        'Email,Job Title',
        'maya@acme.io,CRO',
        'alex@acme.io,Senior AE',
        'newperson@acme.io,SDR',
      ].join('\n'),
    });
    assert.equal(partial.imported.people, 3);

    const peopleAfter = (await repo.queryRecords(ctx, 'person', { limit: 10 })).rows;
    const mayaAfter = peopleAfter.find((p) => p.primary_email_norm === 'maya@acme.io');
    const alexAfter = peopleAfter.find((p) => p.primary_email_norm === 'alex@acme.io');
    const newPersonAfter = peopleAfter.find((p) => p.primary_email_norm === 'newperson@acme.io');

    assert.equal(mayaAfter.company_id, beta.id, 'Partial re-import without company columns must NOT clobber Beta Holdings with Acme Corp');
    assert.equal(mayaAfter.title, 'CRO');
    assert.equal(mayaAfter.first_name, 'Maya');
    assert.equal(mayaAfter.last_name, 'Chen');
    assert.equal(alexAfter.company_id, acme.id, 'Unlinked existing person still receives email-domain fallback');
    assert.equal(newPersonAfter.company_id, acme.id, 'New person insert still receives email-domain fallback');

    // Explicit company column DOES reassign Maya when intentionally supplied
    await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      peopleCsv: 'Email,Company Domain\nmaya@acme.io,acme.io',
    });
    const mayaExplicit = (await repo.queryRecords(ctx, 'person', { limit: 10 })).rows.find(
      (p) => p.primary_email_norm === 'maya@acme.io',
    );
    assert.equal(mayaExplicit.company_id, acme.id);
  });

  it('P0-1/P0-2/P0-3 regressions: cross-source unkeyed deal conflict guard, hs_deal_stage_probability=1 -> 10000 bps, and hs_email_bounce >= 2 suppression', async () => {
    const ctx = { ...baseCtx, orgId: 'org_p0_cross_source_hs_regs' };
    const b2bPack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );
    await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

    // Import HubSpot company, repeat-bounced contacts (hs_email_bounce=2,3), and Closed Won deal with hs_deal_stage_probability=1
    const hsMig = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      companiesCsv: 'Record ID,Name,Domain\nhsco_1,Acme Corp,acme.io',
      peopleCsv: [
        'Email,hs_email_bounce',
        'bounced2@acme.io,2',
        'bounced3@acme.io,3',
        'clean0@acme.io,0',
      ].join('\n'),
      dealsCsv: [
        'Record ID,Deal Name,Deal Stage,Amount,Currency,Company Domain,hs_deal_stage_probability',
        'hs_deal_99,Global Rollout,Closed Won,80000,USD,acme.io,1',
        'hs_deal_100,Follow-on Expansion,Closed Won,40000,USD,acme.io,1.0',
      ].join('\n'),
    });
    assert.equal(hsMig.suppressed_contacts, 2);
    assert.equal(hsMig.warnings.length, 0, JSON.stringify(hsMig.warnings));

    const people = (await repo.queryRecords(ctx, 'person', { limit: 10 })).rows;
    assert.equal(people.find((p) => p.primary_email_norm === 'bounced2@acme.io')?.consent_state, 'withdrawn');
    assert.equal(people.find((p) => p.primary_email_norm === 'bounced3@acme.io')?.consent_state, 'withdrawn');
    assert.equal(people.find((p) => p.primary_email_norm === 'clean0@acme.io')?.consent_state, 'unknown');

    const hsDeals = (await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows;
    const rollout = hsDeals.find((d) => d.title === 'Global Rollout');
    const followOn = hsDeals.find((d) => d.title === 'Follow-on Expansion');
    assert.equal(Number(rollout.probability_bps), 10000, 'hs_deal_stage_probability=1 must stay 10000 bps (100%), not 100 bps');
    assert.equal(Number(followOn.probability_bps), 10000, 'hs_deal_stage_probability=1.0 must stay 10000 bps (100%)');

    // Unkeyed Salesforce deal matching the HubSpot-keyed deal by (company, title) MUST flag existing_has_external_id and skip
    const sfdcUnkeyed = await phase4.executeIncumbentMigration(ctx, {
      source: 'salesforce',
      dealsCsv: 'Name,StageName,Amount,Account Name\nGlobal Rollout,Qualification,1000,Acme Corp',
    });
    assert.equal(sfdcUnkeyed.imported.deals, 0);
    assert.equal(sfdcUnkeyed.conflicts.length, 1);
    assert.equal(sfdcUnkeyed.conflicts[0].reason, 'existing_has_external_id');
    assert.equal(sfdcUnkeyed.conflicts[0].action, 'skipped');
    assert.ok(sfdcUnkeyed.conflicts[0].existing_external_ids.includes('hubspot_id:hs_deal_99'));

    const rolloutAfterSkip = (await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows.find((d) => d.id === rollout.id);
    assert.equal(Number(rolloutAfterSkip.amount_cents), 8_000_000);
    assert.equal(rolloutAfterSkip.stage_slug, 'closed_won');

    // With confirmAmbiguousMatches: true, the unkeyed Salesforce update proceeds and preserves hubspot_id
    const sfdcConfirmed = await phase4.executeIncumbentMigration(ctx, {
      source: 'salesforce',
      confirmAmbiguousMatches: true,
      dealsCsv: 'Name,Amount,Account Name\nGlobal Rollout,90000,Acme Corp',
    });
    assert.equal(sfdcConfirmed.imported.deals, 1);
    assert.equal(sfdcConfirmed.conflicts.length, 1);
    assert.equal(sfdcConfirmed.conflicts[0].reason, 'existing_has_external_id');
    assert.equal(sfdcConfirmed.conflicts[0].action, 'updated_confirmed');

    const rolloutAfterConfirm = (await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows.find((d) => d.id === rollout.id);
    assert.equal(Number(rolloutAfterConfirm.amount_cents), 9_000_000);
    assert.equal(rolloutAfterConfirm.custom_fields.external_refs.hubspot_id, 'hs_deal_99');
  });

  it('migration edge polish: embedded currency inference, raw EU amount_cents, unknown pipeline fallback, and cross-pipeline deal updates', async () => {
    const ctx = { ...baseCtx, orgId: 'org_mig_edge_polish' };
    const b2bPack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );
    await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

    // Add a non-default 'enterprise' pipeline with custom stages & probabilities
    await withOrgTx(appPool, ctx.orgId, async (client) => {
      const pip = await client.query(
        `INSERT INTO public.crm_pipelines (org_id, slug, name, is_default, display_order)
         VALUES ($1, 'enterprise', 'Enterprise Sales', false, 2)
         RETURNING id`,
        [ctx.orgId],
      );
      const pipId = pip.rows[0].id;
      await client.query(
        `INSERT INTO public.crm_pipeline_stages (org_id, pipeline_id, slug, name, position, probability_bps, stage_category)
         VALUES
           ($1, $2, 'ent_intake', 'Enterprise Intake', 0, 1500, 'open'),
           ($1, $2, 'ent_eval', 'Enterprise Eval', 1, 3500, 'open'),
           ($1, $2, 'security_poc', 'Security POC', 2, 6000, 'open'),
           ($1, $2, 'ent_commit', 'Enterprise Commit', 3, 8500, 'open'),
           ($1, $2, 'ent_won', 'Enterprise Won', 4, 10000, 'won'),
           ($1, $2, 'ent_lost', 'Enterprise Lost', 5, 0, 'lost')`,
        [ctx.orgId, pipId],
      );
    });

    // 1. Embedded currencies without Currency column, unknown Pipeline fallback, and known non-default Pipeline by display name
    const batch1 = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dealsCsv: [
        'Record ID,Deal Name,Pipeline,Deal Stage,Amount',
        'ed_eur,Berlin Expansion,,Proposal,"EUR 1.234,56"',
        'ed_gbp,London Expansion,,Proposal,"£2,500.00"',
        'ed_cad,Toronto Renewal,,Proposal,"CAD 500"',
        'ed_ghost,Ghost Pipe Deal,Nonexistent Pipeline,Discovery,"$1,200.00"',
        'ed_ent,Enterprise Flagship,Enterprise Sales,Enterprise Intake,"CHF 1\'200.00"',
      ].join('\n'),
    });
    assert.equal(batch1.imported.deals, 5);
    assert.deepEqual(batch1.total_deal_amount_by_currency, {
      EUR: 123_456,
      GBP: 250_000,
      CAD: 50_000,
      USD: 120_000,
      CHF: 120_000,
    });
    assert.equal(batch1.warnings.length, 1, JSON.stringify(batch1.warnings));
    assert.match(batch1.warnings[0], /unknown pipeline "Nonexistent Pipeline".*default pipeline "sales"/i);

    const deals1 = (await repo.queryRecords(ctx, 'deal', { limit: 20 })).rows;
    const byExt = new Map(deals1.map((d) => [d.custom_fields?.external_refs?.hubspot_id, d]));
    assert.equal(byExt.get('ed_eur')?.currency, 'EUR');
    assert.equal(Number(byExt.get('ed_eur')?.amount_cents), 123_456);
    assert.equal(byExt.get('ed_gbp')?.currency, 'GBP');
    assert.equal(Number(byExt.get('ed_gbp')?.amount_cents), 250_000);
    assert.equal(byExt.get('ed_cad')?.currency, 'CAD');
    assert.equal(byExt.get('ed_ghost')?.pipeline_slug, 'sales');
    assert.equal(byExt.get('ed_ghost')?.currency, 'USD');
    assert.equal(byExt.get('ed_ent')?.pipeline_slug, 'enterprise');
    assert.equal(byExt.get('ed_ent')?.stage_slug, 'ent_intake');
    assert.equal(byExt.get('ed_ent')?.currency, 'CHF');
    assert.equal(Number(byExt.get('ed_ent')?.probability_bps), 1500);

    // 2. Partial re-import with bare "$" preserves existing CAD currency; raw EU amount_cents is not mangled
    const batch2 = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      numberFormat: 'eu',
      dealsCsv: [
        'Record ID,Deal Name,Amount,amount_cents',
        'ed_cad,Toronto Renewal,"$600",',
        'ed_raw_eu,Raw EU Cents,,123.456',
      ].join('\n'),
    });
    assert.equal(batch2.warnings.length, 0, JSON.stringify(batch2.warnings));
    const deals2 = (await repo.queryRecords(ctx, 'deal', { limit: 20 })).rows;
    const byExt2 = new Map(deals2.map((d) => [d.custom_fields?.external_refs?.hubspot_id, d]));
    assert.equal(byExt2.get('ed_cad')?.currency, 'CAD', 'bare $ must not overwrite existing CAD currency');
    assert.equal(Number(byExt2.get('ed_cad')?.amount_cents), 60_000);
    assert.equal(Number(byExt2.get('ed_raw_eu')?.amount_cents), 123_456, 'raw_import must not mangle EU amount_cents "123.456" to 123');

    // 3. Updating existing enterprise deal Stage WITHOUT Pipeline resolves exact custom stage & fuzzy stage against enterprise
    const batch3Exact = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dealsCsv: 'Record ID,Deal Name,Deal Stage\ned_ent,Enterprise Flagship,Security POC',
    });
    assert.equal(batch3Exact.warnings.length, 0, JSON.stringify(batch3Exact.warnings));
    let entDeal = (await repo.queryRecords(ctx, 'deal', { limit: 20 })).rows.find(
      (d) => d.custom_fields?.external_refs?.hubspot_id === 'ed_ent',
    );
    assert.equal(entDeal?.pipeline_slug, 'enterprise');
    assert.equal(entDeal?.stage_slug, 'security_poc');
    assert.equal(Number(entDeal?.probability_bps), 6000);

    const batch3Fuzzy = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dealsCsv: 'Record ID,Deal Name,Deal Stage\ned_ent,Enterprise Flagship,Negotiation',
    });
    assert.equal(batch3Fuzzy.warnings.length, 0, JSON.stringify(batch3Fuzzy.warnings));
    entDeal = (await repo.queryRecords(ctx, 'deal', { limit: 20 })).rows.find(
      (d) => d.custom_fields?.external_refs?.hubspot_id === 'ed_ent',
    );
    assert.equal(entDeal?.pipeline_slug, 'enterprise');
    assert.equal(entDeal?.stage_slug, 'ent_commit');
    assert.equal(Number(entDeal?.probability_bps), 8500);

    // 4. Changing existing sales deal Pipeline to Enterprise WITHOUT Stage selects enterprise first open stage with warning
    const batch4Move = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dealsCsv: 'Record ID,Deal Name,Pipeline\ned_eur,Berlin Expansion,Enterprise Sales',
    });
    assert.equal(batch4Move.warnings.length, 1, JSON.stringify(batch4Move.warnings));
    assert.match(batch4Move.warnings[0], /changed pipeline.*"sales".*"enterprise".*defaulted stage to "ent_intake"/i);
    const movedDeal = (await repo.queryRecords(ctx, 'deal', { limit: 20 })).rows.find(
      (d) => d.custom_fields?.external_refs?.hubspot_id === 'ed_eur',
    );
    assert.equal(movedDeal?.pipeline_slug, 'enterprise');
    assert.equal(movedDeal?.stage_slug, 'ent_intake');
    assert.equal(Number(movedDeal?.probability_bps), 1500);

    // Re-importing same Pipeline without Stage when deal is ALREADY on enterprise preserves its current stage without warning
    const batch5SamePipe = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dealsCsv: 'Record ID,Deal Name,Pipeline\ned_ent,Enterprise Flagship,enterprise',
    });
    assert.equal(batch5SamePipe.warnings.length, 0, JSON.stringify(batch5SamePipe.warnings));
    entDeal = (await repo.queryRecords(ctx, 'deal', { limit: 20 })).rows.find(
      (d) => d.custom_fields?.external_refs?.hubspot_id === 'ed_ent',
    );
    assert.equal(entDeal?.stage_slug, 'ent_commit');

    // Every deal on enterprise renders in a real board column (zero orphans)
    const entBoard = await repo.getPipelineBoard(ctx, 'enterprise');
    const renderedEntDeals = entBoard.columns.flatMap((col) => col.deals);
    assert.equal(renderedEntDeals.length, entBoard.totals.dealCount);
    assert.equal(renderedEntDeals.length, 2);
  });

  it('R4 P0-3: enforces strict CSV parsing, disambiguates colliding Folk list slugs across batches, supports HubSpot multi-object headers & bounces, preserves Attio secondary emails/domains, and quarantines invalid currencies', async () => {
    const ctx = { ...baseCtx, orgId: 'org_p0_r4_csv_migration_cases' };
    const b2bPack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );
    await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

    // Case A: Unterminated quote rejects with 422 MALFORMED_CSV identifying line 2 (dry_run and live)
    const brokenCsv = 'Email,Name,Unsubscribed\na@example.org,"Hello,Yes\nb@example.org,B,Yes';
    for (const dryRun of [true, false]) {
      await assert.rejects(
        () => phase4.executeIncumbentMigration(ctx, { source: 'hubspot', dryRun, peopleCsv: brokenCsv }),
        (err) => err?.status === 422 && err?.code === 'MALFORMED_CSV' && /line 2/i.test(err?.message ?? ''),
      );
    }

    // Case A2: Inconsistent row width quarantines malformed rows while importing valid rows (and valid multiline cells still succeed)
    const unevenRes = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dryRun: true,
      peopleCsv: [
        'Email,Name,Unsubscribed',
        'short@example.org,Short',
        'multi@example.org,"Line 1\nLine 2",Yes',
      ].join('\n'),
    });
    assert.equal(unevenRes.would_create.people, 1);
    assert.equal(unevenRes.suppressed_contacts, 1);
    assert.equal(unevenRes.conflicts.length, 1);
    assert.equal(unevenRes.conflicts[0].reason, 'malformed_csv_row');
    assert.equal(unevenRes.conflicts[0].line, 2);

    // Case B: Folk group slug collision (VIP! vs VIP+) creates 2 distinct lists in dry-run & live, and later colliding batch never overwrites existing list name
    const folkCsv = 'Email,Groups\na@example.org,VIP!\nb@example.org,VIP+';
    const folkDry = await phase4.executeIncumbentMigration(ctx, {
      source: 'folk',
      dryRun: true,
      peopleCsv: folkCsv,
    });
    assert.equal(folkDry.lists_planned, 2, 'VIP! and VIP+ must plan 2 distinct lists, never 1');
    assert.equal(folkDry.list_memberships_planned, 2);
    assert.ok(folkDry.warnings.some((w) => /List slug collision disambiguated/i.test(w)), JSON.stringify(folkDry.warnings));

    const folkLive = await phase4.executeIncumbentMigration(ctx, {
      source: 'folk',
      peopleCsv: folkCsv,
    });
    assert.equal(folkLive.imported.lists, 2);
    assert.equal(folkLive.imported.listEntries, 2);

    // Second batch importing only "VIP?" (which also base-slugifies to "vip") must NOT overwrite "VIP!"
    const folkSecond = await phase4.executeIncumbentMigration(ctx, {
      source: 'folk',
      peopleCsv: 'Email,Groups\nc@example.org,VIP?',
    });
    assert.equal(folkSecond.imported.lists, 1);
    assert.ok(
      folkSecond.warnings.some((w) => /List slug collision disambiguated: "VIP\?"/i.test(w)),
      JSON.stringify(folkSecond.warnings),
    );
    const vipLists = await withOrgTx(appPool, ctx.orgId, (c) =>
      c.query(`SELECT slug, name FROM public.crm_lists WHERE slug LIKE 'vip%' ORDER BY slug ASC`),
    );
    assert.deepEqual(
      vipLists.rows.map((r) => r.name).sort(),
      ['VIP!', 'VIP+', 'VIP?'],
      `Expected 3 separate preserved VIP list names, got ${JSON.stringify(vipLists.rows)}`,
    );
    assert.equal(new Set(vipLists.rows.map((r) => r.slug)).size, 3);

    // Case C: HubSpot multi-object headers + Email hard bounce reason
    const hsMulti = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      companiesCsv: 'Record ID - Companies,Company Name,Company Domain Name\n456,MultiObj Co,multiobj.example',
      peopleCsv: 'Record ID - Contacts,Email,Record ID - Companies,Email hard bounce reason\n123,alex@example.org,456,UNKNOWN_USER',
      dealsCsv: 'Record ID - Deals,Deal Name,Record ID - Companies,Record ID - Contacts,Amount,Currency\n789,MultiObj Deal,456,123,25000,USD',
    });
    assert.equal(hsMulti.suppressed_contacts, 1);
    assert.equal(hsMulti.created.companies, 1);
    assert.equal(hsMulti.created.people, 1);
    assert.equal(hsMulti.created.deals, 1);
    const alex = (await repo.queryRecords(ctx, 'person', { filter: { op: 'eq', field: 'primary_email_norm', value: 'alex@example.org' }, limit: 1 })).rows[0];
    const multiCo = (await repo.queryRecords(ctx, 'company', { filter: { op: 'eq', field: 'domain_norm', value: 'multiobj.example' }, limit: 1 })).rows[0];
    assert.equal(alex.consent_state, 'withdrawn');
    assert.equal(alex.company_id, multiCo.id);
    assert.equal(alex.custom_fields?.external_refs?.hubspot_id, '123');

    // Case D: Attio secondary emails & domains preserved on custom_fields with warnings
    const attioRes = await phase4.executeIncumbentMigration(ctx, {
      source: 'attio',
      companiesCsv: 'Record ID,Name,Domains\natt_co_1,Attio Multi,"attio-primary.io;attio-secondary.com"',
      peopleCsv: 'Record ID,Email Addresses\natt_p_1,"x@example.org;y@example.org"',
    });
    assert.ok(attioRes.warnings.some((w) => /secondary_domains/.test(w)));
    assert.ok(attioRes.warnings.some((w) => /secondary_emails/.test(w)));
    const attCo = (await repo.queryRecords(ctx, 'company', { filter: { op: 'eq', field: 'domain_norm', value: 'attio-primary.io' }, limit: 1 })).rows[0];
    const attP = (await repo.queryRecords(ctx, 'person', { filter: { op: 'eq', field: 'primary_email_norm', value: 'x@example.org' }, limit: 1 })).rows[0];
    assert.deepEqual(attCo.custom_fields.secondary_domains, ['attio-secondary.com']);
    assert.deepEqual(attP.custom_fields.secondary_emails, ['y@example.org']);

    // Case E: Invalid currency quarantined — NEVER silently coerced into USD totals!
    const badCcyRes = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dealsCsv: [
        'Record ID,Deal Name,Deal Stage,Amount,Currency',
        'd_inv_1,Bad Currency Deal,Proposal,99999,XYZ123',
        'd_usd_1,Good USD Deal,Proposal,1000,USD',
      ].join('\n'),
    });
    assert.equal(badCcyRes.created.deals, 1);
    assert.deepEqual(badCcyRes.total_deal_amount_by_currency, { USD: 100_000 });
    assert.equal(badCcyRes.conflicts.length, 1);
    assert.equal(badCcyRes.conflicts[0].reason, 'invalid_currency');
    assert.equal(badCcyRes.conflicts[0].incoming_currency, 'XYZ123');
    assert.equal(badCcyRes.conflicts[0].action, 'skipped');
  });

  it('R4 P0-3 Case B regression: disambiguates person list slugs against existing non-person crm_lists without inserting people into company lists', async () => {
    const ctx = { ...baseCtx, orgId: 'org_p0_r4_cross_obj_list_collision' };

    const seededCompanyList = await withOrgTx(appPool, ctx.orgId, async (client) => {
      const res = await client.query(
        `INSERT INTO public.crm_lists (org_id, slug, name, target_object_slug)
         VALUES ($1, 'vip', 'VIP Accounts', 'company')
         RETURNING id, slug, name, target_object_slug`,
        [ctx.orgId],
      );
      return res.rows[0];
    });
    assert.equal(seededCompanyList.slug, 'vip');
    assert.equal(seededCompanyList.target_object_slug, 'company');

    const folkCsv = 'Email,Groups\nvip_cross@example.org,VIP!';

    // Dry-run plans disambiguated person list and emits explicit cross-object collision warning
    const dryRes = await phase4.executeIncumbentMigration(ctx, {
      source: 'folk',
      dryRun: true,
      peopleCsv: folkCsv,
    });
    assert.equal(dryRes.lists_planned, 1);
    assert.equal(dryRes.list_memberships_planned, 1);
    assert.ok(
      dryRes.warnings.some((w) => /List slug collision disambiguated against existing company list/i.test(w)),
      JSON.stringify(dryRes.warnings),
    );

    // Live migration creates a separate person list, links the person to it, and leaves the company 'vip' list untouched
    const liveRes = await phase4.executeIncumbentMigration(ctx, {
      source: 'folk',
      peopleCsv: folkCsv,
    });
    assert.equal(liveRes.imported.people, 1);
    assert.equal(liveRes.imported.lists, 1);
    assert.equal(liveRes.imported.listEntries, 1);
    assert.ok(
      liveRes.warnings.some((w) => /List slug collision disambiguated against existing company list/i.test(w)),
      JSON.stringify(liveRes.warnings),
    );

    const dbState = await withOrgTx(appPool, ctx.orgId, async (client) => {
      const lists = await client.query(
        `SELECT id, slug, name, target_object_slug FROM public.crm_lists ORDER BY slug ASC`,
      );
      const entries = await client.query(
        `SELECT e.list_id, e.record_id, l.slug AS list_slug, l.target_object_slug
         FROM public.crm_list_entries e
         JOIN public.crm_lists l ON l.id = e.list_id`,
      );
      const people = await client.query(
        `SELECT id, primary_email_norm FROM public.crm_people WHERE primary_email_norm = 'vip_cross@example.org'`,
      );
      return { lists: lists.rows, entries: entries.rows, people: people.rows };
    });

    assert.equal(dbState.lists.length, 2, `Expected separate company + person lists, got ${JSON.stringify(dbState.lists)}`);
    const companyList = dbState.lists.find((l) => l.id === seededCompanyList.id);
    const personList = dbState.lists.find((l) => l.target_object_slug === 'person');
    assert.ok(companyList && personList);
    assert.equal(companyList.slug, 'vip');
    assert.equal(companyList.name, 'VIP Accounts');
    assert.equal(companyList.target_object_slug, 'company');
    assert.notEqual(personList.slug, 'vip');
    assert.match(personList.slug, /^vip_[0-9a-f]{4,}$/);
    assert.equal(personList.name, 'VIP!');

    assert.equal(dbState.people.length, 1);
    assert.equal(dbState.entries.length, 1);
    assert.equal(dbState.entries[0].list_id, personList.id);
    assert.equal(dbState.entries[0].record_id, dbState.people[0].id);
    assert.equal(dbState.entries[0].target_object_slug, 'person');
    assert.equal(
      dbState.entries.filter((e) => e.list_id === seededCompanyList.id).length,
      0,
      'Company vip list must have 0 person entries',
    );

    // Re-importing the same Folk group reuses the disambiguated person list idempotently
    const secondRes = await phase4.executeIncumbentMigration(ctx, {
      source: 'folk',
      peopleCsv: 'Email,Groups\nvip_cross2@example.org,VIP!',
    });
    assert.equal(secondRes.imported.lists, 1);
    assert.equal(secondRes.imported.listEntries, 1);
    const listsAfterSecond = await withOrgTx(appPool, ctx.orgId, (c) =>
      c.query(`SELECT id, slug, target_object_slug FROM public.crm_lists`),
    );
    assert.equal(listsAfterSecond.rows.length, 2);
  });
});
