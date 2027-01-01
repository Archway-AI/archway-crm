import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { parseCsvRecords } from '@archwayai/crm-contracts';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmPhase2Repository,
  CrmPhase4Repository,
  CrmPipelineAdminRepository,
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

  it('R2 audit regressions: same-batch keyed domain/email move + unkeyed old key (both CSV orders), multiple_external_id_matches collision guard, and single-record upsertByUniqueField withdrawn side effects', async () => {
    const ctx = { ...baseCtx, orgId: 'org_r2_audit_regressions' };
    const b2bPack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );
    await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

    // 1. Same-batch keyed domain move (old.test -> new.test) + unkeyed row on freed old.test (keyed first, AND unkeyed first)
    await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      companiesCsv: [
        'Record ID,Company Name,Company Domain Name',
        'co_move_1,Alpha Old,old1.test',
        'co_move_2,Beta Old,old2.test',
      ].join('\n'),
      peopleCsv: [
        'Record ID,First Name,Last Name,Work Email',
        'pe_move_1,Alice,One,old1@acme.test',
        'pe_move_2,Bob,Two,old2@acme.test',
      ].join('\n'),
    });

    const initialCos = (await repo.queryRecords(ctx, 'company', { limit: 10 })).rows;
    const coMove1 = initialCos.find((c) => c.external_refs?.hubspot_id === 'co_move_1');
    const coMove2 = initialCos.find((c) => c.external_refs?.hubspot_id === 'co_move_2');
    assert.ok(coMove1 && coMove2);

    const initialPeople = (await repo.queryRecords(ctx, 'person', { limit: 10 })).rows;
    const peMove1 = initialPeople.find((p) => p.custom_fields?.external_refs?.hubspot_id === 'pe_move_1');
    const peMove2 = initialPeople.find((p) => p.custom_fields?.external_refs?.hubspot_id === 'pe_move_2');
    assert.ok(peMove1 && peMove2);

    const sameBatchMoveCompaniesCsv = [
      'Record ID,Company Name,Company Domain Name',
      // Keyed first, then unkeyed on freed old1.test
      'co_move_1,Alpha New,new1.test',
      ',Unkeyed Occupant One,old1.test',
      // Unkeyed first on freed old2.test, then keyed moving co_move_2 to new2.test
      ',Unkeyed Occupant Two,old2.test',
      'co_move_2,Beta New,new2.test',
    ].join('\n');
    const sameBatchMovePeopleCsv = [
      'Record ID,First Name,Last Name,Work Email',
      // Keyed first, then unkeyed on freed old1@acme.test
      'pe_move_1,Alice,Moved,new1@acme.test',
      ',New,OccupantOne,old1@acme.test',
      // Unkeyed first on freed old2@acme.test, then keyed moving pe_move_2 to new2@acme.test
      ',New,OccupantTwo,old2@acme.test',
      'pe_move_2,Bob,Moved,new2@acme.test',
    ].join('\n');

    const drySameBatch = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dryRun: true,
      companiesCsv: sameBatchMoveCompaniesCsv,
      peopleCsv: sameBatchMovePeopleCsv,
    });
    assert.deepEqual(drySameBatch.would_update, { companies: 2, people: 2, deals: 0 });
    assert.deepEqual(drySameBatch.would_create, { companies: 2, people: 2, deals: 0 });
    assert.equal(drySameBatch.conflicts.length, 0);

    const liveSameBatch = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      companiesCsv: sameBatchMoveCompaniesCsv,
      peopleCsv: sameBatchMovePeopleCsv,
    });
    assert.equal(liveSameBatch.updated.companies, 2);
    assert.equal(liveSameBatch.created.companies, 2);
    assert.equal(liveSameBatch.updated.people, 2);
    assert.equal(liveSameBatch.created.people, 2);
    assert.equal(liveSameBatch.conflicts.length, 0);

    const co1After = (await repo.getRecord(ctx, 'company', coMove1.id)).record;
    const co2After = (await repo.getRecord(ctx, 'company', coMove2.id)).record;
    assert.equal(co1After.domain_norm, 'new1.test');
    assert.equal(co1After.name, 'Alpha New');
    assert.equal(co2After.domain_norm, 'new2.test');
    assert.equal(co2After.name, 'Beta New');

    const allCosAfter = (await repo.queryRecords(ctx, 'company', { limit: 20 })).rows;
    assert.equal(allCosAfter.length, 4);
    const freedCo1 = allCosAfter.find((c) => c.domain_norm === 'old1.test');
    const freedCo2 = allCosAfter.find((c) => c.domain_norm === 'old2.test');
    assert.ok(freedCo1 && freedCo1.id !== coMove1.id);
    assert.equal(freedCo1.name, 'Unkeyed Occupant One');
    assert.ok(freedCo2 && freedCo2.id !== coMove2.id);
    assert.equal(freedCo2.name, 'Unkeyed Occupant Two');

    const pe1After = (await repo.getRecord(ctx, 'person', peMove1.id)).record;
    const pe2After = (await repo.getRecord(ctx, 'person', peMove2.id)).record;
    assert.equal(pe1After.primary_email_norm, 'new1@acme.test');
    assert.equal(pe1After.last_name, 'Moved');
    assert.equal(pe2After.primary_email_norm, 'new2@acme.test');
    assert.equal(pe2After.last_name, 'Moved');

    const allPeopleAfter = (await repo.queryRecords(ctx, 'person', { limit: 20 })).rows;
    assert.equal(allPeopleAfter.length, 4);
    const freedPe1 = allPeopleAfter.find((p) => p.primary_email_norm === 'old1@acme.test');
    const freedPe2 = allPeopleAfter.find((p) => p.primary_email_norm === 'old2@acme.test');
    assert.ok(freedPe1 && freedPe1.id !== peMove1.id);
    assert.equal(freedPe1.last_name, 'OccupantOne');
    assert.ok(freedPe2 && freedPe2.id !== peMove2.id);
    assert.equal(freedPe2.last_name, 'OccupantTwo');

    // 2. multiple_external_id_matches with confirm_ambiguous_matches=true where incoming domain/email collides with extMatches[1]:
    // MUST NOT crash with PostgreSQL 23505 — MUST report explicit identity_conflict and skip!
    const dupCoA = await repo.createRecord(ctx, 'company', {
      name: 'Dup Ext A',
      domain_norm: 'dupa.test',
    });
    const dupCoB = await repo.createRecord(ctx, 'company', {
      name: 'Dup Ext B',
      domain_norm: 'dupb.test',
    });
    const dupPeA = await repo.createRecord(ctx, 'person', {
      first_name: 'DupA',
      primary_email_norm: 'dupa@acme.test',
    });
    const dupPeB = await repo.createRecord(ctx, 'person', {
      first_name: 'DupB',
      primary_email_norm: 'dupb@acme.test',
    });
    await withOrgTx(appPool, ctx.orgId, async (client) => {
      await client.query(
        `UPDATE public.crm_companies SET external_refs = '{"hubspot_id":"dup_co_ext"}'::jsonb WHERE id = ANY($1::uuid[])`,
        [[dupCoA.id, dupCoB.id]],
      );
      await client.query(
        `UPDATE public.crm_people SET custom_fields = jsonb_set(custom_fields, '{external_refs}', '{"hubspot_id":"dup_pe_ext"}'::jsonb) WHERE id = ANY($1::uuid[])`,
        [[dupPeA.id, dupPeB.id]],
      );
    });

    const multiCollision = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      confirmAmbiguousMatches: true,
      companiesCsv: 'Record ID,Company Name,Company Domain Name\ndup_co_ext,Renamed Co,dupb.test',
      peopleCsv: 'Record ID,First Name,Work Email\ndup_pe_ext,Renamed Pe,dupb@acme.test',
    });
    assert.equal(multiCollision.imported.companies, 0);
    assert.equal(multiCollision.imported.people, 0);
    const coMultiConflict = multiCollision.conflicts.find((c) => c.object === 'company');
    const peMultiConflict = multiCollision.conflicts.find((c) => c.object === 'person');
    assert.ok(coMultiConflict && peMultiConflict);
    assert.equal(coMultiConflict.reason, 'identity_conflict');
    assert.equal(coMultiConflict.action, 'skipped');
    assert.equal(peMultiConflict.reason, 'identity_conflict');
    assert.equal(peMultiConflict.action, 'skipped');
    assert.ok(multiCollision.warnings.some((w) => w.includes('dup_co_ext') && w.includes('dupb.test')));
    assert.ok(multiCollision.warnings.some((w) => w.includes('dup_pe_ext') && w.includes('dupb@acme.test')));
    // Original records remain completely untouched
    assert.equal((await repo.getRecord(ctx, 'company', dupCoA.id)).record.domain_norm, 'dupa.test');
    assert.equal((await repo.getRecord(ctx, 'company', dupCoB.id)).record.domain_norm, 'dupb.test');
    assert.equal((await repo.getRecord(ctx, 'person', dupPeA.id)).record.primary_email_norm, 'dupa@acme.test');
    assert.equal((await repo.getRecord(ctx, 'person', dupPeB.id)).record.primary_email_norm, 'dupb@acme.test');

    // 3. Single-record upsertByUniqueField transitioning a person to 'withdrawn' stops active cadences and expires pending reply proposals
    const singlePerson = await repo.createRecord(ctx, 'person', {
      first_name: 'Clara',
      last_name: 'Single',
      primary_email_norm: 'clara@single-upsert.test',
      consent_state: 'granted',
    });
    const { singleRunId, singlePropId } = await withOrgTx(appPool, ctx.orgId, async (client) => {
      const mb = await client.query(
        `INSERT INTO public.crm_mailboxes (org_id, owner_id, provider, email_address, status, daily_send_cap)
         VALUES ($1, 'admin_r2', 'gmail', 'single-rep@vendor.test', 'active', 50)
         RETURNING id`,
        [ctx.orgId],
      );
      const run = await client.query(
        `INSERT INTO public.crm_cadence_runs
           (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, next_run_at, started_by)
         VALUES ($1, 'single_upsert_seq', $2, $3, 'active', 0, $4::jsonb, now(), 'admin_r2')
         RETURNING id`,
        [ctx.orgId, mb.rows[0].id, singlePerson.id, JSON.stringify([{ delay_hours: 0, subject: 'Hi', body_text: 'Hello' }])],
      );
      const prop = await client.query(
        `INSERT INTO public.crm_agent_proposals
           (org_id, kind, intent, risk, confidence_bps, object_slug, record_id, person_id, headline, rationale, payload_json, status)
         VALUES ($1, 'reply_response', 'follow_up', 'standard', 8000, 'person', $2, $2, 'Follow up', 'Pending', '{"from_email":"clara@single-upsert.test"}'::jsonb, 'pending')
         RETURNING id`,
        [ctx.orgId, singlePerson.id],
      );
      return { singleRunId: run.rows[0].id, singlePropId: prop.rows[0].id };
    });

    const singleUpsertRes = await repo.upsertByUniqueField(ctx, 'person', 'primary_email_norm', 'clara@single-upsert.test', {
      consent_state: 'withdrawn',
    });
    assert.equal(singleUpsertRes.action, 'updated');
    assert.equal(singleUpsertRes.record.consent_state, 'withdrawn');

    const singleEffects = await withOrgTx(appPool, ctx.orgId, async (client) => {
      const run = await client.query(`SELECT status, stopped_reason FROM public.crm_cadence_runs WHERE id = $1`, [singleRunId]);
      const prop = await client.query(`SELECT status FROM public.crm_agent_proposals WHERE id = $1`, [singlePropId]);
      return { run: run.rows[0], prop: prop.rows[0] };
    });
    assert.equal(singleEffects.run.status, 'stopped_consent');
    assert.equal(singleEffects.prop.status, 'expired');
  });

  it('R3 P0-3: preserves unkeyed duplicate deals in both row orders ($20k total), persists secondary associations via crm_record_links + warns on unresolved additional IDs, previews dry-run list memberships, and enforces net-new apply quota', async () => {
    const b2bPack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );

    // 1. Astra's exact unkeyed duplicate deal CSV in BOTH row orders -> 2 deals totaling $20,000 every time!
    const orders = [
      {
        label: '12000_then_8000',
        orgId: 'org_r3_p0_3_deals_fwd',
        csv: [
          'Deal Name,Amount,Close Date',
          'Renewal,12000,2027-05-01',
          'Renewal,8000,2027-07-01',
        ].join('\n'),
      },
      {
        label: '8000_then_12000',
        orgId: 'org_r3_p0_3_deals_rev',
        csv: [
          'Deal Name,Amount,Close Date',
          'Renewal,8000,2027-07-01',
          'Renewal,12000,2027-05-01',
        ].join('\n'),
      },
    ];
    for (const testCase of orders) {
      const ctx = { ...baseCtx, orgId: testCase.orgId };
      await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

      const dry = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        dryRun: true,
        dealsCsv: testCase.csv,
      });
      assert.equal(dry.would_create.deals, 2, `${testCase.label}: dry-run must plan 2 deals`);
      assert.equal(dry.total_deal_amount_by_currency.USD, 2_000_000, `${testCase.label}: dry-run must total $20,000`);
      assert.ok(
        dry.warnings.some((w) => /preserved 2 unkeyed deals with duplicate title "Renewal"/i.test(w)),
        `${testCase.label}: expected informational duplicate unkeyed deal warning, got ${JSON.stringify(dry.warnings)}`,
      );

      const live = await phase4.executeIncumbentMigration(ctx, {
        source: 'hubspot',
        dealsCsv: testCase.csv,
      });
      assert.equal(live.created.deals, 2, `${testCase.label}: live apply must create 2 deals`);
      assert.equal(live.total_deal_amount_by_currency.USD, 2_000_000);
      const rows = (await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows;
      assert.equal(rows.length, 2, `${testCase.label}: PG must hold 2 distinct Renewal deals`);
      const amounts = rows.map((r) => Number(r.amount_cents)).sort((a, b) => a - b);
      assert.deepEqual(amounts, [800_000, 1_200_000]);
    }

    // 2. Secondary associations persisted via crm_record_links + explicit additional_associations_unlinked warning for unresolved IDs
    const assocCtx = { ...baseCtx, orgId: 'org_r3_p0_3_assoc_lists_quota' };
    await repo.applyConfigPack(assocCtx, b2bPack, { dryRun: false });

    // Dry-run with lists MUST report exact planned lists & list memberships while leaving crm_lists empty
    const dryWithLists = await phase4.executeIncumbentMigration(assocCtx, {
      source: 'hubspot',
      dryRun: true,
      companiesCsv: [
        'Record ID,Company Name,Company Domain Name',
        'c1,Primary Co,primary.example',
        'c2,Secondary Co,secondary.example',
      ].join('\n'),
      peopleCsv: [
        'Record ID,First Name,Last Name,Email,Associated Company IDs,Lists',
        'p1,Ada,Lovelace,ada@primary.example,"c1; c2","VIP Buyers; Q2 Targets"',
        'p2,Grace,Hopper,grace@primary.example,c1,VIP Buyers',
      ].join('\n'),
      dealsCsv: [
        'Record ID,Deal Name,Deal Stage,Amount,Associated Company IDs,Associated Contact IDs',
        'd1,Multi-Stakeholder Rollout,Proposal,50000,"c1; c2; c_ghost","p1; p2; p_ghost"',
      ].join('\n'),
    });
    assert.equal(dryWithLists.lists_planned, 2);
    assert.equal(dryWithLists.list_memberships_planned, 3);
    assert.ok(
      dryWithLists.warnings.some((w) => w.includes('c_ghost') && w.includes('additional_associations_unlinked=1')),
      JSON.stringify(dryWithLists.warnings),
    );
    assert.ok(
      dryWithLists.warnings.some((w) => w.includes('p_ghost') && w.includes('additional_associations_unlinked=1')),
      JSON.stringify(dryWithLists.warnings),
    );
    const listsAfterDry = await withOrgTx(appPool, assocCtx.orgId, async (client) => {
      const r1 = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM public.crm_lists WHERE slug IN ('vip_buyers', 'q2_targets')`,
      );
      const r2 = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.crm_list_entries`);
      return { lists: r1.rows[0].cnt, entries: r2.rows[0].cnt };
    });
    assert.deepEqual(listsAfterDry, { lists: 0, entries: 0 }, 'dry_run must not write migrated crm_lists or crm_list_entries');

    // Live apply creates companies, people, deals, lists, AND secondary crm_record_links
    const liveAssoc = await phase4.executeIncumbentMigration(assocCtx, {
      source: 'hubspot',
      companiesCsv: [
        'Record ID,Company Name,Company Domain Name',
        'c1,Primary Co,primary.example',
        'c2,Secondary Co,secondary.example',
      ].join('\n'),
      peopleCsv: [
        'Record ID,First Name,Last Name,Email,Associated Company IDs,Lists',
        'p1,Ada,Lovelace,ada@primary.example,"c1; c2","VIP Buyers; Q2 Targets"',
        'p2,Grace,Hopper,grace@primary.example,c1,VIP Buyers',
      ].join('\n'),
      dealsCsv: [
        'Record ID,Deal Name,Deal Stage,Amount,Associated Company IDs,Associated Contact IDs',
        'd1,Multi-Stakeholder Rollout,Proposal,50000,"c1; c2; c_ghost","p1; p2; p_ghost"',
      ].join('\n'),
    });
    assert.equal(liveAssoc.imported.lists, 2);
    assert.equal(liveAssoc.imported.listEntries, 3);
    assert.ok(
      liveAssoc.warnings.some((w) => w.includes('c_ghost') && w.includes('additional_associations_unlinked=1')),
      JSON.stringify(liveAssoc.warnings),
    );
    assert.ok(
      liveAssoc.warnings.some((w) => w.includes('p_ghost') && w.includes('additional_associations_unlinked=1')),
      JSON.stringify(liveAssoc.warnings),
    );

    const cos = (await repo.queryRecords(assocCtx, 'company', { limit: 10 })).rows;
    const c1 = cos.find((c) => c.domain_norm === 'primary.example');
    const c2 = cos.find((c) => c.domain_norm === 'secondary.example');
    const ppl = (await repo.queryRecords(assocCtx, 'person', { limit: 10 })).rows;
    const p1 = ppl.find((p) => p.primary_email_norm === 'ada@primary.example');
    const p2 = ppl.find((p) => p.primary_email_norm === 'grace@primary.example');
    const deal = (await repo.queryRecords(assocCtx, 'deal', { limit: 10 })).rows[0];
    assert.equal(deal.company_id, c1.id);
    assert.equal(deal.primary_person_id, p1.id);

    const links = await withOrgTx(appPool, assocCtx.orgId, async (client) => {
      const r = await client.query(
        `SELECT relation_slug, source_object_slug, source_record_id, target_object_slug, target_record_id, role
         FROM public.crm_record_links`,
      );
      return r.rows;
    });
    assert.ok(
      links.some(
        (l) =>
          l.relation_slug === 'deal_buying_committee' &&
          l.source_record_id === deal.id &&
          l.target_record_id === p2.id,
      ),
      `Expected secondary contact p2 linked to deal via crm_record_links, got ${JSON.stringify(links)}`,
    );
    assert.ok(
      links.some(
        (l) =>
          l.relation_slug === 'associated_company' &&
          l.source_record_id === deal.id &&
          l.target_record_id === c2.id,
      ),
      `Expected secondary company c2 linked to deal via crm_record_links, got ${JSON.stringify(links)}`,
    );
    assert.ok(
      links.some(
        (l) =>
          l.relation_slug === 'associated_company' &&
          l.source_record_id === p1.id &&
          l.target_record_id === c2.id,
      ),
      `Expected secondary company c2 linked to person p1 via crm_record_links, got ${JSON.stringify(links)}`,
    );

    // 3. Apply-time record quota counts net NEW records (5 existing records: 2 companies + 2 people + 1 deal)
    await phase4.updateOrgQuotas(assocCtx, { max_records: 5 });

    // Update-only re-import of all 5 existing records MUST PASS even at 5/5 quota!
    const updateOnly = await phase4.executeIncumbentMigration(assocCtx, {
      source: 'hubspot',
      companiesCsv: [
        'Record ID,Company Name,Company Domain Name,Industry',
        'c1,Primary Co Updated,primary.example,FinTech',
        'c2,Secondary Co Updated,secondary.example,Cloud',
      ].join('\n'),
      peopleCsv: [
        'Record ID,Job Title',
        'p1,CTO',
        'p2,VP Eng',
      ].join('\n'),
      dealsCsv: 'Record ID,Deal Name,Amount\nd1,Multi-Stakeholder Rollout,55000',
    });
    assert.equal(updateOnly.updated.companies, 2);
    assert.equal(updateOnly.updated.people, 2);
    assert.equal(updateOnly.updated.deals, 1);
    assert.equal(updateOnly.created.companies, 0);
    assert.equal(updateOnly.created.people, 0);
    assert.equal(updateOnly.created.deals, 0);

    // Creating 1 net new record at 5/5 quota MUST fail with 429 QUOTA_EXCEEDED and roll back updates atomically
    await assert.rejects(
      () =>
        phase4.executeIncumbentMigration(assocCtx, {
          source: 'hubspot',
          dealsCsv: [
            'Record ID,Deal Name,Amount',
            'd1,Should Rollback,99000',
            'd_over,Quota Breaker,10000',
          ].join('\n'),
        }),
      (err) => err?.status === 429 && err?.code === 'QUOTA_EXCEEDED',
    );
    const dealAfterRollback = (await repo.getRecord(assocCtx, 'deal', deal.id)).record;
    assert.equal(dealAfterRollback.title, 'Multi-Stakeholder Rollout');
    assert.equal(Number(dealAfterRollback.amount_cents), 5_500_000);
  });

  it('R3 S5-D: canonical default pipeline resolver aligns board display, deal migration, and inbound routing after switching default pipeline', async () => {
    const ctx = { ...baseCtx, orgId: 'org_r3_s5_d_default_pipeline' };
    const b2bPack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );
    await repo.applyConfigPack(ctx, b2bPack, { dryRun: false });

    const pipAdmin = new CrmPipelineAdminRepository(appPool, repo);
    // Create a second pipeline with HIGHER display_order (2 > 0) and set it as default
    const secondPip = await pipAdmin.createPipeline(ctx, {
      slug: 'enterprise_direct',
      name: 'Enterprise Direct',
      currency: 'USD',
      display_order: 2,
      is_default: false,
      stages: [
        { slug: 'ent_qual', name: 'Qualification', position: 0, probability_bps: 2000, stage_category: 'open' },
        { slug: 'ent_prop', name: 'Proposal', position: 1, probability_bps: 6000, stage_category: 'open' },
        { slug: 'ent_won', name: 'Closed Won', position: 2, probability_bps: 10000, stage_category: 'won' },
      ],
    });
    assert.equal(secondPip.slug, 'enterprise_direct');

    // Switch default to enterprise_direct while sales keeps display_order=0 < 2!
    const promoted = await pipAdmin.setDefaultPipeline(ctx, 'enterprise_direct');
    assert.equal(promoted.is_default, true);
    assert.equal(promoted.display_order, 2);

    // 1. Opening pipeline board WITHOUT explicit pipeline_slug resolves to enterprise_direct
    const board = await repo.getPipelineBoard(ctx);
    assert.equal(board.pipeline.slug, 'enterprise_direct');
    assert.equal(board.pipeline.is_default, true);

    // 2. Importing an unassigned deal WITHOUT defaultPipelineSlug resolves to enterprise_direct
    const mig = await phase4.executeIncumbentMigration(ctx, {
      source: 'hubspot',
      dealsCsv: 'Record ID,Deal Name,Deal Stage,Amount\nd_unassigned,Unassigned Enterprise Deal,Proposal,75000',
    });
    assert.equal(mig.created.deals, 1);
    const importedDeal = (await repo.queryRecords(ctx, 'deal', { limit: 10 })).rows[0];
    assert.equal(importedDeal.pipeline_slug, 'enterprise_direct');
    assert.equal(importedDeal.stage_slug, 'ent_prop');

    // 3. Re-opening board without pipeline_slug displays the newly imported deal
    const boardWithDeal = await repo.getPipelineBoard(ctx);
    assert.equal(boardWithDeal.pipeline.slug, 'enterprise_direct');
    assert.equal(boardWithDeal.totals.dealCount, 1);
    assert.equal(boardWithDeal.columns.flatMap((c) => c.deals)[0]?.title, 'Unassigned Enterprise Deal');

    // 4. Inbound lead routing without explicit pipeline_slug also creates deal in enterprise_direct
    const routed = await repo.routeInboundLead(ctx, {
      email: 'vp@enterprise-inbound.example',
      first_name: 'Morgan',
      company_name: 'Enterprise Inbound Inc',
      company_domain: 'enterprise-inbound.example',
      create_deal: true,
      deal_title: 'Inbound Enterprise Deal',
    });
    assert.equal(routed.deal?.pipeline_slug, 'enterprise_direct');
    assert.equal(routed.deal?.stage_slug, 'ent_qual');
  });
});
