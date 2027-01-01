import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { parseCsvRecords } from '@archwayai/crm-contracts';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmPhase2Repository,
  CrmPhase4Repository,
  CrmRepository,
  withOrgTx,
} from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Astra 6.3 R2 P0-2..P0-5: generic deal import, money/partial-update safety, sticky consent, authoritative external IDs & HubSpot associations (live PG18)', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const scratch = `crm_r2_mig_${process.pid}_${Date.now()}`;
  const appPassword = 'crm_r2_mig_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let repo;
  let phase2;
  let phase4;

  const baseCtx = {
    actorId: 'admin_r2',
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
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('R2 P0-2: imports generic deals in create-only (none) and external_id modes cleanly, preserves duplicate titles, and imports all 6 CRM sample suites cleanly', async () => {
    const ctx = { ...baseCtx, orgId: 'org_r2_p0_2_deals' };
    const b2bPack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );
    await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

    // 1. Bundled generic deal sample via unique_field='none' (previously failed 2/2 with Cannot upsert 'deal' by 'title')
    const genericDealSampleCsv = [
      'Deal Name,Amount,Deal Stage,Close Date,Deal Owner',
      'Velocity Cloud Annual Platform,$68000,proposal,2027-02-15,alice',
      'Northstar Website Redesign Sprint,$28000,discovery,2027-01-30,marcus',
    ].join('\n');
    const parsedGenericDeals = parseCsvRecords(genericDealSampleCsv, 'deal');
    const job1 = await repo.createBulkIngestJob(ctx, 'deal', 'none', parsedGenericDeals.rows);
    assert.equal(Number(job1.processed_rows), 2);
    assert.equal(Number(job1.failed_rows), 0);

    // Repeating create-only import with identical deal names MUST create distinct deals, never silently collide
    const job2 = await repo.createBulkIngestJob(ctx, 'deal', 'none', parsedGenericDeals.rows);
    assert.equal(Number(job2.processed_rows), 2);
    assert.equal(Number(job2.failed_rows), 0);

    const createdDeals = (await repo.queryRecords(ctx, 'deal', { limit: 20 })).rows;
    assert.equal(createdDeals.length, 4);
    const velocityDeals = createdDeals.filter((d) => d.title === 'Velocity Cloud Annual Platform');
    assert.equal(velocityDeals.length, 2);
    assert.equal(Number(velocityDeals[0].amount_cents), 6_800_000);
    assert.equal(Number(createdDeals.find((d) => d.title === 'Northstar Website Redesign Sprint')?.amount_cents), 2_800_000);

    // 2. Generic deal external_id upsert mode via batchUpsert & createBulkIngestJob (non-destructive updates!)
    const extBatch1 = await repo.batchUpsert(ctx, 'deal', 'external_id', [
      {
        external_id: 'gen_deal_1',
        title: 'Initial Expansion',
        amount_cents: 500_000,
        currency: 'EUR',
        stage_slug: 'proposal',
      },
    ]);
    assert.equal(extBatch1.results.length, 1);
    assert.equal(extBatch1.results[0].action, 'created');
    const dealExtId = extBatch1.results[0].id;

    const extBatch2 = await repo.batchUpsert(ctx, 'deal', 'external_id', [
      {
        external_id: 'gen_deal_1',
        title: 'Renamed Expansion',
      },
    ]);
    assert.equal(extBatch2.results.length, 1);
    assert.equal(extBatch2.results[0].action, 'updated');
    assert.equal(extBatch2.results[0].id, dealExtId);

    const updatedExtDeal = (await repo.getRecord(ctx, 'deal', dealExtId)).record;
    assert.equal(updatedExtDeal.title, 'Renamed Expansion');
    assert.equal(Number(updatedExtDeal.amount_cents), 500_000);
    assert.equal(updatedExtDeal.currency, 'EUR');
    assert.equal(updatedExtDeal.stage_slug, 'proposal');

    // 3. All 5 incumbent sample bundles (HubSpot, Salesforce, Folk, Attio, Apollo) import 100% cleanly on live PG18
    const incumbentFixtures = [
      {
        source: 'hubspot',
        companiesCsv: 'Record ID,Company Name,Company Domain Name,Industry,Annual Revenue,Lifecycle Stage\nhs_co_1,Velocity Cloud,velocitycloud.io,SaaS,$12000000,Lead\nhs_co_2,Northstar Studio,northstarstudio.co,Digital Agency,$4500000,Customer',
        peopleCsv: 'Record ID,First Name,Last Name,Work Email,Job Title,Associated Company,Company Domain Name,Opted out of email\nhs_ct_1,Elena,Park,elena@velocitycloud.io,VP RevOps,Velocity Cloud,velocitycloud.io,FALSE\nhs_ct_2,Devon,Brooks,devon@northstarstudio.co,Managing Partner,Northstar Studio,northstarstudio.co,FALSE',
        dealsCsv: 'Record ID,Deal Name,Deal Stage,Amount,Close Date,Associated Company,Associated Company Domain\nhs_d_1,Velocity Cloud Annual Platform,Proposal,$68000,2027-02-15,Velocity Cloud,velocitycloud.io\nhs_d_2,Northstar Website Redesign Sprint,Discovery,$28000,2027-01-30,Northstar Studio,northstarstudio.co',
        expected: { companies: 2, people: 2, deals: 2 },
      },
      {
        source: 'salesforce',
        companiesCsv: 'Id,Account Name,Website,Industry,AnnualRevenue,Type\n001Sf0001,Velocity Cloud,https://velocitycloud.io,SaaS,12000000,Prospect\n001Sf0002,Northstar Studio,https://northstarstudio.co,Digital Agency,4500000,Customer',
        peopleCsv: 'Id,FirstName,LastName,Email,Title,Account Name,Website,HasOptedOutOfEmail\n003Sf0001,Elena,Park,elena@velocitycloud.io,VP RevOps,Velocity Cloud,https://velocitycloud.io,false\n003Sf0002,Devon,Brooks,devon@northstarstudio.co,Managing Partner,Northstar Studio,https://northstarstudio.co,false',
        dealsCsv: 'Id,Opportunity Name,StageName,Amount,CloseDate,Account Name\n006Sf0001,Velocity Cloud Annual Platform,Proposal/Price Quote,68000,2027-02-15,Velocity Cloud\n006Sf0002,Northstar Website Redesign Sprint,Discovery,28000,2027-01-30,Northstar Studio',
        expected: { companies: 2, people: 2, deals: 2 },
      },
      {
        source: 'folk',
        companiesCsv: 'Name,URLs,Industry,Status\nVelocity Cloud,https://velocitycloud.io,SaaS,Prospect\nNorthstar Studio,https://northstarstudio.co,Digital Agency,Customer',
        peopleCsv: 'Full Name,Emails,Job Title,Company,Company Website,Groups\nElena Park,elena@velocitycloud.io,VP RevOps,Velocity Cloud,https://velocitycloud.io,"Target Accounts;Q1 Buyers"\nDevon Brooks,devon@northstarstudio.co,Managing Partner,Northstar Studio,https://northstarstudio.co,Target Accounts',
        dealsCsv: 'Name,Value,Status,Close Date,Company\nVelocity Cloud Annual Platform,$68000,Proposal,2027-02-15,Velocity Cloud\nNorthstar Website Redesign Sprint,$28000,Discovery,2027-01-30,Northstar Studio',
        expected: { companies: 2, people: 2, deals: 2 },
      },
      {
        source: 'attio',
        companiesCsv: 'Record ID,Name,Domains,Categories,Estimated ARR\nattio_co_1,Velocity Cloud,velocitycloud.io,SaaS,$120000\nattio_co_2,Northstar Studio,northstarstudio.co,Digital Agency,$85000',
        peopleCsv: 'Record ID,First Name,Last Name,Primary Email,Job Title,Associated Company,Associated Company Domain,Lists\nattio_p_1,Elena,Park,elena@velocitycloud.io,VP RevOps,Velocity Cloud,velocitycloud.io,Target Accounts\nattio_p_2,Devon,Brooks,devon@northstarstudio.co,Managing Partner,Northstar Studio,northstarstudio.co,Target Accounts',
        dealsCsv: 'Record ID,Name,Deal Stage,Deal Value,Expected Close Date,Associated Company,Associated Company Domain\nattio_d_1,Velocity Cloud Annual Platform,Proposal,$68000,2027-02-15,Velocity Cloud,velocitycloud.io\nattio_d_2,Northstar Redesign Sprint,Discovery,$28000,2027-01-30,Northstar Studio,northstarstudio.co',
        expected: { companies: 2, people: 2, deals: 2 },
      },
      {
        source: 'apollo',
        companiesCsv: 'Company,Website,Company Linkedin Url,Industry,Employees,Annual Revenue\nVelocity Cloud,https://velocitycloud.io,https://www.linkedin.com/company/velocity-cloud,SaaS,140,$12000000\nNorthstar Studio,https://northstarstudio.co,https://www.linkedin.com/company/northstar-studio,Digital Agency,45,$4500000',
        peopleCsv: 'First Name,Last Name,Email,Title,Company,Website,Company Linkedin Url,Employees,Annual Revenue,Email Status,Apollo Contact Id\nElena,Park,elena@velocitycloud.io,VP RevOps,Velocity Cloud,https://velocitycloud.io,https://www.linkedin.com/company/velocity-cloud,140,$12000000,Verified,apollo_ct_101\nDevon,Brooks,devon@northstarstudio.co,Managing Partner,Northstar Studio,https://northstarstudio.co,https://www.linkedin.com/company/northstar-studio,45,$4500000,Verified,apollo_ct_102',
        dealsCsv: 'Deal Name,Amount,Stage,Close Date,Company,Website\nVelocity Cloud Annual Platform,$68000,Proposal,2027-02-15,Velocity Cloud,https://velocitycloud.io',
        expected: { companies: 2, people: 2, deals: 1 },
      },
    ];

    for (const fixture of incumbentFixtures) {
      const srcCtx = { ...baseCtx, orgId: `org_r2_sample_${fixture.source}` };
      await repo.applyConfigPack(srcCtx, b2bPack, { dryRun: false });
      const res = await phase4.executeIncumbentMigration(srcCtx, {
        source: fixture.source,
        companiesCsv: fixture.companiesCsv,
        peopleCsv: fixture.peopleCsv,
        dealsCsv: fixture.dealsCsv,
      });
      assert.equal(res.warnings.length, 0, `${fixture.source} warnings: ${JSON.stringify(res.warnings)}`);
      assert.equal(res.conflicts.length, 0, `${fixture.source} conflicts: ${JSON.stringify(res.conflicts)}`);
      assert.equal(res.imported.companies, fixture.expected.companies, `${fixture.source} companies`);
      assert.equal(res.imported.people, fixture.expected.people, `${fixture.source} people`);
      assert.equal(res.imported.deals, fixture.expected.deals, `${fixture.source} deals`);

      if (fixture.source === 'apollo') {
        const people = (await repo.queryRecords(srcCtx, 'person', { limit: 10 })).rows;
        const elena = people.find((p) => p.primary_email_norm === 'elena@velocitycloud.io');
        assert.equal(elena?.custom_fields?.external_refs?.apollo_id, 'apollo_ct_101');
        assert.equal(elena?.custom_fields?.apollo_contact_id, undefined);
      }
    }
  });

  it('R2 P0-3: fixes CSV money parsing (5000->500000, 5001->500100, amount_cents=12345->12345), keeps Annual Revenue out of arr_cents, and preserves omitted fields on partial company bulkUpsert', async () => {
    const ctx = { ...baseCtx, orgId: 'org_r2_p0_3_money_partial' };

    // 1. Monetary normalization across generic bulk ingest
    const moneyDeals = parseCsvRecords(
      'Deal Name,Amount,amount_cents\nFive Thousand,5000,\nFive Thousand One,5001,\nExact Cents,,12345',
      'deal',
    );
    const dealJob = await repo.createBulkIngestJob(ctx, 'deal', 'none', moneyDeals.rows);
    assert.equal(Number(dealJob.processed_rows), 3);
    assert.equal(Number(dealJob.failed_rows), 0);
    const deals = (await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows;
    const byTitle = new Map(deals.map((d) => [d.title, Number(d.amount_cents)]));
    assert.equal(byTitle.get('Five Thousand'), 500_000);
    assert.equal(byTitle.get('Five Thousand One'), 500_100);
    assert.equal(byTitle.get('Exact Cents'), 12_345);

    // 2. Prospect Annual Revenue via generic CSV keeps arr_cents=null and does NOT classify prospect as existing customer
    const prospectCsv = parseCsvRecords(
      'Company Name,Website,Annual Revenue\nAcme Prospect,acme-prospect.test,$5000000',
      'company',
    );
    const prospectJob = await repo.createBulkIngestJob(ctx, 'company', 'domain_norm', prospectCsv.rows);
    assert.equal(Number(prospectJob.processed_rows), 1);
    const prospectCompany = (await repo.queryRecords(ctx, 'company', {
      filter: { op: 'eq', field: 'domain_norm', value: 'acme-prospect.test' },
    })).rows[0];
    assert.equal(prospectCompany.arr_cents, null);
    assert.equal(Number(prospectCompany.custom_fields.annual_revenue_cents), 500_000_000);

    const prospectPerson = await repo.createRecord(ctx, 'person', {
      first_name: 'Riley',
      primary_email_norm: 'riley@acme-prospect.test',
      company_id: prospectCompany.id,
    });
    const eligFlags = await phase2.getCommercialEligibilityFlags(ctx, [prospectPerson.id]);
    assert.equal(eligFlags[prospectPerson.id]?.is_existing_customer, false);

    // 3. Partial company bulkUpsert (industry-only) preserves name, currency, owner_id, visibility_scope, lifecycle_stage, arr_cents
    const existingCustomer = await repo.createRecord(ctx, 'company', {
      name: 'Northstar Roasters',
      domain_norm: 'northstar.test',
      industry: 'Coffee',
      arr_cents: 12_000_000,
      currency: 'EUR',
      owner_id: 'alice',
      visibility_scope: 'team',
      lifecycle_stage: 'customer',
    });

    const importerCtx = { ...ctx, actorId: 'importer_bot' };
    await repo.batchUpsert(importerCtx, 'company', 'domain_norm', [
      { domain_norm: 'northstar.test', industry: 'Specialty Beverage' },
    ]);

    const afterBatch = (await repo.getRecord(ctx, 'company', existingCustomer.id)).record;
    assert.equal(afterBatch.name, 'Northstar Roasters');
    assert.equal(afterBatch.industry, 'Specialty Beverage');
    assert.equal(afterBatch.currency, 'EUR');
    assert.equal(afterBatch.owner_id, 'alice');
    assert.equal(afterBatch.visibility_scope, 'team');
    assert.equal(afterBatch.lifecycle_stage, 'customer');
    assert.equal(Number(afterBatch.arr_cents), 12_000_000);

    // Also verify through createBulkIngestJob (generic CSV upload path)
    const partialCsv = parseCsvRecords('Domain,Industry\nnorthstar.test,Enterprise Beverage', 'company');
    const partialJob = await repo.createBulkIngestJob(importerCtx, 'company', 'domain_norm', partialCsv.rows);
    assert.equal(Number(partialJob.processed_rows), 1);
    const afterCsv = (await repo.getRecord(ctx, 'company', existingCustomer.id)).record;
    assert.equal(afterCsv.name, 'Northstar Roasters');
    assert.equal(afterCsv.industry, 'Enterprise Beverage');
    assert.equal(afterCsv.currency, 'EUR');
    assert.equal(afterCsv.owner_id, 'alice');
    assert.equal(afterCsv.visibility_scope, 'team');
    assert.equal(afterCsv.lifecycle_stage, 'customer');
    assert.equal(Number(afterCsv.arr_cents), 12_000_000);
  });

  it('R2 P0-4: enforces centralized opt-out consent across generic CSV, sticky withdrawn in bulkUpsert, active cadence stop, and HubSpot subscription opt-out columns', async () => {
    const ctx = { ...baseCtx, orgId: 'org_r2_p0_4_consent' };

    // 1. Seed a granted contact with an active cadence run and pending reply proposal
    const existing = await repo.createRecord(ctx, 'person', {
      first_name: 'Alice',
      last_name: 'Buyer',
      primary_email_norm: 'alice@consent.test',
      title: 'Director',
      consent_state: 'granted',
    });
    const { cadenceRunId, proposalId } = await withOrgTx(appPool, ctx.orgId, async (client) => {
      const mb = await client.query(
        `INSERT INTO public.crm_mailboxes (org_id, owner_id, provider, email_address, status, daily_send_cap)
         VALUES ($1, 'admin_r2', 'gmail', 'rep@vendor.test', 'active', 50)
         RETURNING id`,
        [ctx.orgId],
      );
      const run = await client.query(
        `INSERT INTO public.crm_cadence_runs
           (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, next_run_at, started_by)
         VALUES ($1, 'generic_seq', $2, $3, 'active', 0, $4::jsonb, now(), 'admin_r2')
         RETURNING id`,
        [ctx.orgId, mb.rows[0].id, existing.id, JSON.stringify([{ delay_hours: 0, subject: 'Hi', body_text: 'Hello' }])],
      );
      const prop = await client.query(
        `INSERT INTO public.crm_agent_proposals
           (org_id, kind, intent, risk, confidence_bps, object_slug, record_id, person_id, headline, rationale, payload_json, status)
         VALUES ($1, 'reply_response', 'follow_up', 'standard', 8000, 'person', $2, $2, 'Follow up', 'Pending', '{"from_email":"alice@consent.test"}'::jsonb, 'pending')
         RETURNING id`,
        [ctx.orgId, existing.id],
      );
      return { cadenceRunId: run.rows[0].id, proposalId: prop.rows[0].id };
    });

    // 2. Generic CSV import with Unsubscribed=Yes, Do Not Contact=true withdraws consent and stops active cadence
    const genericConsentCsv = parseCsvRecords(
      [
        'Email,Unsubscribed,Do Not Contact',
        'alice@consent.test,Yes,true',
        'bob@consent.test,No,true',
      ].join('\n'),
      'person',
    );
    const consentJob = await repo.createBulkIngestJob(ctx, 'person', 'primary_email_norm', genericConsentCsv.rows);
    assert.equal(Number(consentJob.processed_rows), 2);
    assert.equal(Number(consentJob.failed_rows), 0);

    const aliceAfterOptOut = (await repo.getRecord(ctx, 'person', existing.id)).record;
    assert.equal(aliceAfterOptOut.consent_state, 'withdrawn');
    assert.equal(aliceAfterOptOut.first_name, 'Alice');
    assert.equal(aliceAfterOptOut.last_name, 'Buyer');
    assert.equal(aliceAfterOptOut.title, 'Director');

    const bob = (await repo.queryRecords(ctx, 'person', {
      filter: { op: 'eq', field: 'primary_email_norm', value: 'bob@consent.test' },
    })).rows[0];
    assert.equal(bob.consent_state, 'withdrawn');

    const sideEffects = await withOrgTx(appPool, ctx.orgId, async (client) => {
      const run = await client.query(`SELECT status FROM public.crm_cadence_runs WHERE id = $1`, [cadenceRunId]);
      const prop = await client.query(`SELECT status FROM public.crm_agent_proposals WHERE id = $1`, [proposalId]);
      return { runStatus: run.rows[0].status, propStatus: prop.rows[0].status };
    });
    assert.equal(sideEffects.runStatus, 'stopped_consent');
    assert.equal(sideEffects.propStatus, 'expired');

    // 3. Sticky 'withdrawn': batchUpsert with 'granted' (and intra-batch withdrawn+granted) NEVER downgrades withdrawn!
    await repo.batchUpsert(ctx, 'person', 'primary_email_norm', [
      { primary_email_norm: 'alice@consent.test', consent_state: 'granted', title: 'VP' },
      { primary_email_norm: 'carol@consent.test', consent_state: 'withdrawn', first_name: 'Carol' },
      { primary_email_norm: 'carol@consent.test', consent_state: 'granted', last_name: 'Smith' },
    ]);
    await repo.upsertByUniqueField(ctx, 'person', 'primary_email_norm', 'alice@consent.test', {
      consent_state: 'granted',
    });

    const aliceAfterReimport = (await repo.getRecord(ctx, 'person', existing.id)).record;
    assert.equal(aliceAfterReimport.consent_state, 'withdrawn', 'bulkUpsert/upsertByUniqueField must NEVER downgrade withdrawn to granted');
    assert.equal(aliceAfterReimport.title, 'VP');
    assert.equal(aliceAfterReimport.first_name, 'Alice');

    const carol = (await repo.queryRecords(ctx, 'person', {
      filter: { op: 'eq', field: 'primary_email_norm', value: 'carol@consent.test' },
    })).rows[0];
    assert.equal(carol.consent_state, 'withdrawn', 'intra-batch withdrawn must stay sticky over later granted row');

    // 4. HubSpot subscription-specific opt-out headers produce operational consent_state='withdrawn'
    const hsMig = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      peopleCsv: [
        'Record ID,Email,Opted out of email: Marketing Information,hs_email_optout_newsletter,Unsubscribed from: Product Updates',
        'hs_s1,sub1@consent.test,TRUE,,',
        'hs_s2,sub2@consent.test,FALSE,yes,',
        'hs_s3,sub3@consent.test,FALSE,FALSE,1',
        'hs_s4,sub4@consent.test,FALSE,FALSE,FALSE',
      ].join('\n'),
    });
    assert.equal(hsMig.suppressed_contacts, 3);
    assert.equal(hsMig.warnings.length, 0, JSON.stringify(hsMig.warnings));

    const hsPeople = (await repo.queryRecords(ctx, 'person', { limit: 20 })).rows;
    const byEmail = new Map(hsPeople.map((p) => [p.primary_email_norm, p]));
    assert.equal(byEmail.get('sub1@consent.test')?.consent_state, 'withdrawn');
    assert.equal(byEmail.get('sub2@consent.test')?.consent_state, 'withdrawn');
    assert.equal(byEmail.get('sub3@consent.test')?.consent_state, 'withdrawn');
    assert.equal(byEmail.get('sub4@consent.test')?.consent_state, 'unknown');
    assert.equal(byEmail.get('sub1@consent.test')?.custom_fields?.opted_out_of_email_marketing_information, undefined);
  });

  it('R2 P0-5: enforces authoritative external-ID matching BEFORE domain/email for companies & people, reports identity_conflict, and resolves HubSpot Associated Company/Contact IDs', async () => {
    const ctx = { ...baseCtx, orgId: 'org_r2_p0_5_identity_assoc' };
    const b2bPack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );
    await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

    // Seed initial HubSpot company ID=1 (old.test), company ID=99 (other.test), and contact ID=ct_1 (old@co.test)
    const init = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      companiesCsv: [
        'Record ID,Company Name,Company Domain Name',
        '1,Old Corp,old.test',
        '99,Other Corp,other.test',
      ].join('\n'),
      peopleCsv: [
        'Record ID,First Name,Last Name,Work Email,Associated Company IDs',
        'ct_1,Ada,Lovelace,old@co.test,1',
      ].join('\n'),
    });
    assert.equal(init.imported.companies, 2);
    assert.equal(init.imported.people, 1);
    assert.equal(init.conflicts.length, 0);

    const companies0 = (await repo.queryRecords(ctx, 'company', { limit: 10 })).rows;
    const co1 = companies0.find((c) => c.external_refs?.hubspot_id === '1');
    const co99 = companies0.find((c) => c.external_refs?.hubspot_id === '99');
    assert.ok(co1 && co99);

    const ct1Initial = (await repo.queryRecords(ctx, 'person', { limit: 10 })).rows[0];
    assert.equal(ct1Initial.company_id, co1.id, 'Person Associated Company IDs=1 must resolve to company 1');

    // A. Company ID 1 changes domain old.test -> new.test: dry-run & live UPDATE existing company (0 duplicates!)
    const dryDomainChange = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dryRun: true,
      companiesCsv: 'Record ID,Company Name,Company Domain Name\n1,Old Corp Renamed,new.test',
    });
    assert.deepEqual(dryDomainChange.would_update, { companies: 1, people: 0, deals: 0 });
    assert.deepEqual(dryDomainChange.would_create, { companies: 0, people: 0, deals: 0 });
    assert.equal(dryDomainChange.conflicts.length, 0);

    const liveDomainChange = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      companiesCsv: 'Record ID,Company Name,Company Domain Name\n1,Old Corp Renamed,new.test',
    });
    assert.equal(liveDomainChange.updated.companies, 1);
    assert.equal(liveDomainChange.created.companies, 0);
    const co1After = (await repo.getRecord(ctx, 'company', co1.id)).record;
    assert.equal(co1After.domain_norm, 'new.test');
    assert.equal(co1After.name, 'Old Corp Renamed');
    assert.equal((await repo.queryRecords(ctx, 'company', { limit: 10 })).rows.length, 2);

    // B. Company ID 2 collides with existing ID 1's domain (new.test): MUST report identity_conflict & SKIP!
    const dryCoCollision = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dryRun: true,
      companiesCsv: 'Record ID,Company Name,Company Domain Name\n2,Hijack Corp,new.test',
    });
    assert.deepEqual(dryCoCollision.would_update, { companies: 0, people: 0, deals: 0 });
    assert.deepEqual(dryCoCollision.would_create, { companies: 0, people: 0, deals: 0 });
    assert.equal(dryCoCollision.conflicts.length, 1);
    assert.equal(dryCoCollision.conflicts[0].object, 'company');
    assert.equal(dryCoCollision.conflicts[0].reason, 'identity_conflict');
    assert.equal(dryCoCollision.conflicts[0].action, 'skipped');

    const liveCoCollision = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      companiesCsv: 'Record ID,Company Name,Company Domain Name\n2,Hijack Corp,new.test',
    });
    assert.equal(liveCoCollision.imported.companies, 0);
    assert.equal(liveCoCollision.conflicts[0].reason, 'identity_conflict');
    const co1Unchanged = (await repo.getRecord(ctx, 'company', co1.id)).record;
    assert.equal(co1Unchanged.external_refs.hubspot_id, '1');
    assert.equal(co1Unchanged.name, 'Old Corp Renamed');

    // C. Company ID 1 attempts to move domain onto other.test (already owned by ID 99): identity_conflict, no 23505 crash!
    const domainSteal = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      companiesCsv: 'Record ID,Company Domain Name\n1,other.test',
    });
    assert.equal(domainSteal.imported.companies, 0);
    assert.equal(domainSteal.conflicts.length, 1);
    assert.equal(domainSteal.conflicts[0].reason, 'identity_conflict');
    assert.equal((await repo.getRecord(ctx, 'company', co1.id)).record.domain_norm, 'new.test');

    // D. Two different company IDs (10 and 11) sharing a brand-new domain in ONE CSV batch -> identity_conflict, NOT collapsed!
    const batchDupDomain = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      companiesCsv: [
        'Record ID,Company Name,Company Domain Name',
        '10,Shared North,shared.test',
        '11,Shared Europe,shared.test',
      ].join('\n'),
    });
    assert.equal(batchDupDomain.imported.companies, 0);
    assert.equal(batchDupDomain.conflicts.length, 1);
    assert.equal(batchDupDomain.conflicts[0].object, 'company');
    assert.equal(batchDupDomain.conflicts[0].reason, 'identity_conflict');
    assert.deepEqual(batchDupDomain.conflicts[0].existing_external_ids, ['10', '11']);
    assert.equal((await repo.queryRecords(ctx, 'company', { limit: 10 })).rows.length, 2);

    // E. Person ID ct_1 changes email old@co.test -> new@co.test: updates existing person (0 duplicates!)
    const dryEmailChange = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dryRun: true,
      peopleCsv: 'Record ID,Work Email,Job Title\nct_1,new@co.test,CTO',
    });
    assert.deepEqual(dryEmailChange.would_update, { companies: 0, people: 1, deals: 0 });
    assert.deepEqual(dryEmailChange.would_create, { companies: 0, people: 0, deals: 0 });
    assert.equal(dryEmailChange.conflicts.length, 0);

    const liveEmailChange = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      peopleCsv: 'Record ID,Work Email,Job Title\nct_1,new@co.test,CTO',
    });
    assert.equal(liveEmailChange.updated.people, 1);
    assert.equal(liveEmailChange.created.people, 0);
    const ct1After = (await repo.getRecord(ctx, 'person', ct1Initial.id)).record;
    assert.equal(ct1After.primary_email_norm, 'new@co.test');
    assert.equal(ct1After.title, 'CTO');
    assert.equal((await repo.queryRecords(ctx, 'person', { limit: 10 })).rows.length, 1);

    // F. Person ID ct_2 collides with existing ID ct_1's email (new@co.test): identity_conflict & SKIP!
    const personCollision = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      peopleCsv: 'Record ID,First Name,Work Email\nct_2,Impostor,new@co.test',
    });
    assert.equal(personCollision.imported.people, 0);
    assert.equal(personCollision.conflicts.length, 1);
    assert.equal(personCollision.conflicts[0].object, 'person');
    assert.equal(personCollision.conflicts[0].reason, 'identity_conflict');
    assert.equal(personCollision.conflicts[0].action, 'skipped');
    const ct1StillClean = (await repo.getRecord(ctx, 'person', ct1Initial.id)).record;
    assert.equal(ct1StillClean.first_name, 'Ada');
    assert.equal(ct1StillClean.custom_fields.external_refs.hubspot_id, 'ct_1');

    // G. Two distinct person IDs sharing one email in the same batch -> identity_conflict!
    const batchDupEmail = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      peopleCsv: [
        'Record ID,First Name,Work Email',
        'ct_20,Alpha,dup@co.test',
        'ct_21,Beta,dup@co.test',
      ].join('\n'),
    });
    assert.equal(batchDupEmail.imported.people, 0);
    assert.equal(batchDupEmail.conflicts.length, 1);
    assert.equal(batchDupEmail.conflicts[0].object, 'person');
    assert.equal(batchDupEmail.conflicts[0].reason, 'identity_conflict');

    // H. HubSpot Associated Company IDs & Associated Contact IDs resolve into real company_id & primary_person_id links
    // even with NO company domain, NO company name, and NO contact email in the deals CSV!
    const assocDeals = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dealsCsv: [
        'Record ID,Deal Name,Deal Stage,Amount,Associated Company IDs,Associated Contact IDs',
        'hs_deal_assoc_1,Enterprise Rollout,Proposal,75000,"1; 99",ct_1',
      ].join('\n'),
    });
    assert.equal(assocDeals.imported.deals, 1);
    assert.equal(assocDeals.warnings.length, 0, JSON.stringify(assocDeals.warnings));
    const linkedDeal = (await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows[0];
    assert.equal(linkedDeal.title, 'Enterprise Rollout');
    assert.equal(linkedDeal.company_id, co1.id, 'Associated Company IDs=1 must resolve into crm_deals.company_id');
    assert.equal(linkedDeal.primary_person_id, ct1Initial.id, 'Associated Contact IDs=ct_1 must resolve into crm_deals.primary_person_id');
    assert.equal(linkedDeal.custom_fields.associated_company_ids, undefined);
    assert.equal(linkedDeal.custom_fields.associated_contact_ids, undefined);
  });
});
