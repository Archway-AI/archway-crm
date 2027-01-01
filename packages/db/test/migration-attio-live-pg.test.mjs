import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmPhase4Repository,
  CrmRepository,
  withOrgTx,
} from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Attio/HubSpot/Folk importer live PG18 linking, idempotency, external_refs, and custom_fields', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const scratch = `crm_mig_attio_${process.pid}_${Date.now()}`;
  const appPassword = 'crm_mig_attio_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let repo;
  let phase4;

  const ctx = {
    orgId: 'org_attio_mig',
    actorId: 'admin_importer',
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
    phase4 = new CrmPhase4Repository(appPool, repo);
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('links people & deals to companies from an earlier upload, deduplicates re-imported deals, and preserves custom_fields + external_refs', async () => {
    // Batch 1: companies only (including one with domain and one without domain)
    const batch1 = await phase4.executeIncumbentMigration(ctx, {
      source: 'attio',
      companiesCsv: [
        'Record ID,Name,Domains,Categories,Estimated ARR,HQ City',
        'att_co_1,Nordic Grid,"nordicgrid.eu, nordicgrid.com",Energy,240000,Stockholm',
        'att_co_2,Alpine Goods,,Retail,90000,Zurich',
      ].join('\n'),
    });
    assert.equal(batch1.imported.companies, 2);

    // Batch 2: people + deals referencing companies created in Batch 1
    const dealsCsv = [
      'Record ID,Name,Stage,Value,Currency,Close Date,Associated company,Associated people,Deal Source,Region',
      'att_de_1,Nordic Annual License,Proposal,85000,EUR,2027-03-15,Nordic Grid,Astrid Lindqvist <astrid@nordicgrid.eu>,Outbound,EMEA',
      ',Alpine Expansion,Qualification,45000,USD,2027-04-01,Alpine Goods,lukas@alpine.example,Inbound,DACH',
    ].join('\n');

    const batch2 = await phase4.executeIncumbentMigration(ctx, {
      source: 'attio',
      defaultPipelineSlug: 'sales',
      peopleCsv: [
        'Record ID,Name,Email addresses,Job title,Company,Lists,LinkedIn',
        'att_pe_1,Astrid Lindqvist,"astrid@nordicgrid.eu; personal@gmail.com",VP Sales,Nordic Grid,"EMEA Targets, Founders",https://linkedin.com/in/astrid',
        'att_pe_2,Lukas Weber,lukas@alpine.example,Buyer,Alpine Goods,DACH,https://linkedin.com/in/lukas',
      ].join('\n'),
      dealsCsv,
    });
    assert.equal(batch2.imported.people, 2);
    assert.equal(batch2.imported.deals, 2);
    assert.equal(batch2.imported.lists, 3);

    // Batch 3: re-import both companies and deals (with updated stage/value) -> must upsert, never duplicate!
    const batch3 = await phase4.executeIncumbentMigration(ctx, {
      source: 'attio',
      defaultPipelineSlug: 'sales',
      companiesCsv: [
        'Record ID,Name,Domains,Categories,Estimated ARR,HQ City',
        'att_co_2,Alpine Goods,,Wholesale Retail,95000,Zurich',
      ].join('\n'),
      dealsCsv: dealsCsv
        .replace('Proposal,85000', 'Negotiation,95000')
        .replace('Qualification,45000', 'Proposal,52000'),
    });
    assert.equal(batch3.imported.companies, 1);
    assert.equal(batch3.imported.deals, 2);

    const companies = (await repo.queryRecords(ctx, 'company', { limit: 50 })).rows;
    assert.equal(companies.length, 2, 'No-domain company re-import must not duplicate');
    const nordic = companies.find((c) => c.domain_norm === 'nordicgrid.eu');
    const alpine = companies.find((c) => c.name === 'Alpine Goods');
    assert.ok(nordic && alpine);
    assert.equal(nordic.external_refs.attio_id, 'att_co_1');
    assert.equal(alpine.external_refs.attio_id, 'att_co_2');
    assert.equal(alpine.industry, 'Wholesale Retail');

    const people = (await repo.queryRecords(ctx, 'person', { limit: 50 })).rows;
    assert.equal(people.length, 2);
    const astrid = people.find((p) => p.primary_email_norm === 'astrid@nordicgrid.eu');
    const lukas = people.find((p) => p.primary_email_norm === 'lukas@alpine.example');
    assert.equal(astrid.company_id, nordic.id);
    assert.equal(lukas.company_id, alpine.id);
    assert.equal(astrid.custom_fields.external_refs.attio_id, 'att_pe_1');
    assert.equal(astrid.custom_fields.linkedin, 'https://linkedin.com/in/astrid');

    const deals = (await repo.queryRecords(ctx, 'deal', { limit: 50 })).rows;
    assert.equal(deals.length, 2, 'Deal re-import must deduplicate by external_ref and (company_id, lower(title))');
    const nordicDeal = deals.find((d) => d.title === 'Nordic Annual License');
    const alpineDeal = deals.find((d) => d.title === 'Alpine Expansion');
    assert.equal(nordicDeal.company_id, nordic.id);
    assert.equal(nordicDeal.primary_person_id, astrid.id);
    assert.equal(nordicDeal.stage_slug, 'negotiation');
    assert.equal(Number(nordicDeal.amount_cents), 9_500_000);
    assert.equal(nordicDeal.currency, 'EUR');
    assert.equal(nordicDeal.custom_fields.deal_source, 'Outbound');
    assert.equal(nordicDeal.custom_fields.region, 'EMEA');
    assert.equal(nordicDeal.custom_fields.external_refs.attio_id, 'att_de_1');

    assert.equal(alpineDeal.company_id, alpine.id);
    assert.equal(alpineDeal.primary_person_id, lukas.id);
    assert.equal(alpineDeal.stage_slug, 'proposal');
    assert.equal(Number(alpineDeal.amount_cents), 5_200_000);
    assert.equal(alpineDeal.custom_fields.deal_source, 'Inbound');

    // Batch 4: duplicate rows in one CSV matching the SAME existing no-domain company and SAME existing deal
    // (one by external_ref, one by name/title) must deduplicate by matchedId before batched UPDATE ... FROM unnest(...)
    const batch4 = await phase4.executeIncumbentMigration(ctx, {
      source: 'attio',
      defaultPipelineSlug: 'sales',
      companiesCsv: [
        'Record ID,Name,Domains,Categories,Estimated ARR,HQ City',
        ',Alpine Goods,,Specialty Retail,96000,Zurich',
        'att_co_2,Alpine Goods AG,,Specialty Retail,98000,Basel',
      ].join('\n'),
      dealsCsv: [
        'Record ID,Name,Stage,Value,Currency,Close Date,Associated company,Associated people,Deal Source,Region',
        'att_de_1,Nordic Annual License,Negotiation,96000,EUR,2027-03-15,Nordic Grid,astrid@nordicgrid.eu,Outbound,EMEA',
        ',Nordic Annual License,Closed Won,99000,EUR,2027-03-20,Nordic Grid,astrid@nordicgrid.eu,Partner,Nordics',
      ].join('\n'),
    });
    assert.equal(batch4.imported.companies, 1, 'duplicate CSV rows matching one no-domain company must collapse to 1 update');
    assert.equal(batch4.imported.deals, 1, 'duplicate CSV rows matching one deal must collapse to 1 update');

    const companiesAfter = (await repo.queryRecords(ctx, 'company', { limit: 50 })).rows;
    assert.equal(companiesAfter.length, 2);
    const alpineAfter = companiesAfter.find((c) => c.id === alpine.id);
    assert.equal(alpineAfter.name, 'Alpine Goods AG');
    assert.equal(Number(alpineAfter.arr_cents), 9_800_000);
    assert.equal(alpineAfter.custom_fields.hq_city, 'Basel');

    const dealsAfter = (await repo.queryRecords(ctx, 'deal', { limit: 50 })).rows;
    assert.equal(dealsAfter.length, 2);
    const nordicDealAfter = dealsAfter.find((d) => d.id === nordicDeal.id);
    assert.equal(nordicDealAfter.stage_slug, 'closed_won');
    assert.equal(Number(nordicDealAfter.amount_cents), 9_900_000);
    assert.equal(nordicDealAfter.custom_fields.deal_source, 'Partner');
    assert.equal(nordicDealAfter.custom_fields.region, 'Nordics');
  });

  it('resolves omitted defaultPipelineSlug to the workspace active default pipeline and honors explicit overrides', async () => {
    const fallbackCtx = { ...ctx, orgId: 'org_mig_default_fallback' };
    await phase4.executeIncumbentMigration(fallbackCtx, {
      source: 'hubspot',
      dealsCsv: 'Deal Name,Deal Stage,Amount\nFallback Deal,Proposal,15000',
    });
    const fallbackDeals = (await repo.queryRecords(fallbackCtx, 'deal', { limit: 10 })).rows;
    assert.equal(fallbackDeals.length, 1);
    assert.equal(fallbackDeals[0].pipeline_slug, 'sales');

    const agencyCtx = { ...ctx, orgId: 'org_mig_default_partnerships' };
    await withOrgTx(appPool, agencyCtx.orgId, async (client) => {
      await client.query(
        `INSERT INTO public.crm_pipelines (org_id, slug, name, is_default, display_order)
         VALUES ($1, 'sales', 'Sales', false, 0),
                ($1, 'partnerships', 'Partnerships', true, 1)`,
        [agencyCtx.orgId],
      );
    });
    await phase4.executeIncumbentMigration(agencyCtx, {
      source: 'hubspot',
      dealsCsv: 'Deal Name,Deal Stage,Amount\nPartner Deal,Proposal,25000',
    });
    await phase4.executeIncumbentMigration(agencyCtx, {
      source: 'hubspot',
      defaultPipelineSlug: 'sales',
      dealsCsv: 'Deal Name,Deal Stage,Amount\nExplicit Sales Deal,Proposal,35000',
    });
    const agencyDeals = (await repo.queryRecords(agencyCtx, 'deal', { limit: 10 })).rows;
    const partnerDeal = agencyDeals.find((d) => d.title === 'Partner Deal');
    const explicitDeal = agencyDeals.find((d) => d.title === 'Explicit Sales Deal');
    assert.equal(partnerDeal?.pipeline_slug, 'partnerships');
    assert.equal(explicitDeal?.pipeline_slug, 'sales');
  });
});
