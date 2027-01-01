import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  loadApolloEnrichTargets,
  mergeApolloEnrichmentResults,
  upsertApolloSearchProspects,
  withOrgReadQuery,
  withOrgTx,
} from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Apollo prospects DB repository (Live PG18 + FORCE RLS)', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const scratch = `crm_apollo_db_${process.pid}_${Date.now()}`;
  const appPassword = 'crm_apollo_db_test_password_2026';
  const orgA = 'org_apollo_db_a';
  const orgB = 'org_apollo_db_b';
  const ctxA = {
    orgId: orgA,
    actorId: 'operator_a',
    actorKind: 'person',
    sourceKind: 'api',
    role: 'admin',
  };
  const ctxB = {
    orgId: orgB,
    actorId: 'operator_b',
    actorKind: 'person',
    sourceKind: 'api',
    role: 'admin',
  };

  let serverPool;
  let adminPool;
  let appPool;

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
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('persists email-less prospects by apollo_id, deduplicates idempotently, preserves withdrawn consent, and merges enrichment without email conflicts', async () => {
    // Seed an existing active person (for duplicate-email conflict) and a withdrawn person (for suppression)
    const seeded = await withOrgTx(appPool, orgA, async (client) => {
      const activeDup = await client.query(
        `INSERT INTO public.crm_people (org_id, first_name, last_name, primary_email_norm, consent_state)
         VALUES ($1, 'Existing', 'Owner', 'existing@fjordcold.example', 'granted')
         RETURNING id`,
        [orgA],
      );
      const withdrawnExisting = await client.query(
        `INSERT INTO public.crm_people (org_id, first_name, last_name, primary_email_norm, consent_state, custom_fields)
         VALUES ($1, 'Opted', 'Out', 'optout@fjordcold.example', 'withdrawn', '{"external_refs":{"apollo_id":"ap_withdrawn_direct"}}'::jsonb)
         RETURNING id`,
        [orgA],
      );
      const withdrawnByEmail = await client.query(
        `INSERT INTO public.crm_people (org_id, first_name, last_name, primary_email_norm, consent_state)
         VALUES ($1, 'DoNot', 'Contact', 'dnc@fjordcold.example', 'withdrawn')
         RETURNING id`,
        [orgA],
      );
      return {
        activeDupId: activeDup.rows[0].id,
        withdrawnDirectId: withdrawnExisting.rows[0].id,
        withdrawnByEmailId: withdrawnByEmail.rows[0].id,
      };
    });

    const batch = [
      {
        apollo_id: 'ap_maya',
        first_name: 'Maya',
        last_name: null,
        last_name_obfuscated: 'Ch***',
        full_name: 'Maya Ch***',
        title: 'VP Operations',
        email: null,
        email_status: null,
        has_email: true,
        has_phone: true,
        enrichment_required: true,
        linkedin_url: null,
        hq_region: 'Seattle, WA, US',
        phone: null,
        company: {
          name: 'Fjord Cold',
          domain: 'fjordcold.example',
          industry: 'Cold-Chain Logistics',
          employee_count: 140,
          employee_band: '51-200',
          linkedin_url: 'https://www.linkedin.com/company/fjord-cold',
          logo_url: null,
        },
      },
      {
        apollo_id: 'ap_dup_target',
        first_name: 'Duplicate',
        last_name: null,
        last_name_obfuscated: 'Ow***',
        full_name: 'Duplicate Ow***',
        title: 'Director Ops',
        email: null,
        email_status: null,
        has_email: true,
        has_phone: false,
        enrichment_required: true,
        linkedin_url: null,
        hq_region: null,
        phone: null,
        company: {
          name: 'Fjord Cold',
          domain: 'fjordcold.example',
          industry: null,
          employee_count: null,
          employee_band: null,
          linkedin_url: null,
          logo_url: null,
        },
      },
      {
        apollo_id: 'ap_unresolved',
        first_name: 'Ghost',
        last_name: null,
        last_name_obfuscated: 'Le***',
        full_name: 'Ghost Le***',
        title: 'Advisor',
        email: null,
        email_status: null,
        has_email: false,
        has_phone: false,
        enrichment_required: true,
        linkedin_url: null,
        hq_region: null,
        phone: null,
        company: null,
      },
      {
        apollo_id: 'ap_dnc_match',
        first_name: 'Hidden',
        last_name: null,
        last_name_obfuscated: 'Dn***',
        full_name: 'Hidden Dn***',
        title: 'CFO',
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
      {
        apollo_id: 'ap_withdrawn_direct',
        first_name: 'Opted',
        last_name: null,
        last_name_obfuscated: 'Ou***',
        full_name: 'Opted Ou***',
        title: 'Changed Title Should Not Apply',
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
    ];

    const step1 = await upsertApolloSearchProspects(appPool, ctxA, batch);
    assert.equal(step1.companies, 1);
    assert.equal(step1.people, 4);
    assert.equal(step1.updated, 0);
    assert.equal(step1.enrichment_required, 4);
    assert.equal(step1.duplicates, 0);
    assert.equal(step1.suppressed, 1);
    assert.equal(step1.person_ids.length, 4);

    // Re-running search import deduplicates cleanly with zero new rows or redundant updates
    const step2 = await upsertApolloSearchProspects(appPool, ctxA, batch);
    assert.equal(step2.companies, 0);
    assert.equal(step2.people, 0);
    assert.equal(step2.updated, 0);
    assert.equal(step2.duplicates, 4);
    assert.equal(step2.suppressed, 1);
    assert.equal(step2.enrichment_required, 4);

    // Cross-tenant isolation: orgB sees zero targets from orgA
    const crossTenantTargets = await loadApolloEnrichTargets(appPool, ctxB, {
      personIds: step1.person_ids,
      apolloIds: ['ap_maya'],
    });
    assert.equal(crossTenantTargets.length, 0);

    const targets = await loadApolloEnrichTargets(appPool, ctxA, {
      apolloIds: ['ap_maya', 'ap_dup_target', 'ap_unresolved', 'ap_dnc_match', 'ap_withdrawn_direct'],
    });
    assert.equal(targets.length, 5);
    const byApollo = new Map(targets.map((t) => [t.apollo_id, t]));
    assert.equal(byApollo.get('ap_maya').owner_id, ctxA.actorId, 'loadApolloEnrichTargets must select owner_id for RBAC row_scope');
    assert.equal(byApollo.get('ap_maya').team_id, null, 'loadApolloEnrichTargets must select team_id for RBAC row_scope');
    assert.equal(byApollo.get('ap_maya').company_domain, 'fjordcold.example');
    assert.equal(byApollo.get('ap_maya').enrichment_required, true);
    assert.equal(byApollo.get('ap_maya').primary_email_norm, null);
    assert.equal(byApollo.get('ap_withdrawn_direct').consent_state, 'withdrawn');
    assert.equal(byApollo.get('ap_withdrawn_direct').title, null, 'withdrawn person must never be mutated on search import');

    // Merge enrichment outcomes covering enriched, duplicate-email conflict, unresolved, and suppressed (both direct and email-owner)
    const merged = await mergeApolloEnrichmentResults(appPool, ctxA, [
      {
        person_id: byApollo.get('ap_maya').person_id,
        apollo_id: 'ap_maya',
        matched: true,
        first_name: 'Maya',
        last_name: 'Chen',
        title: 'VP Operations',
        email: 'maya.chen@fjordcold.example',
        email_status: 'verified',
        phone: '+12065550177',
        phones: ['+12065550177'],
        linkedin_url: 'https://www.linkedin.com/in/maya-chen',
        hq_region: 'Seattle, WA, US',
      },
      {
        person_id: byApollo.get('ap_dup_target').person_id,
        apollo_id: 'ap_dup_target',
        matched: true,
        first_name: 'Duplicate',
        last_name: 'Owner',
        email: 'existing@fjordcold.example',
        email_status: 'verified',
      },
      {
        person_id: byApollo.get('ap_unresolved').person_id,
        apollo_id: 'ap_unresolved',
        matched: false,
      },
      {
        person_id: byApollo.get('ap_dnc_match').person_id,
        apollo_id: 'ap_dnc_match',
        matched: true,
        first_name: 'Hidden',
        last_name: 'Dnc',
        email: 'dnc@fjordcold.example',
        email_status: 'verified',
      },
      {
        person_id: seeded.withdrawnDirectId,
        apollo_id: 'ap_withdrawn_direct',
        matched: true,
        first_name: 'Opted',
        last_name: 'Out',
        email: 'newemail@fjordcold.example',
        phone: '+12065550100',
      },
    ]);

    assert.equal(merged.enriched, 1);
    assert.equal(merged.updated, 1);
    assert.equal(merged.duplicates, 1);
    assert.equal(merged.unresolved, 1);
    assert.equal(merged.suppressed, 2);
    assert.equal(merged.duplicate_conflicts.length, 1);
    assert.equal(merged.duplicate_conflicts[0].existing_person_id, seeded.activeDupId);
    assert.equal(merged.duplicate_conflicts[0].email, 'existing@fjordcold.example');

    // Verify real persisted PostgreSQL rows
    const mayaRow = (
      await withOrgReadQuery(
        appPool,
        orgA,
        `SELECT first_name, last_name, primary_email_norm, emails_json, phones_json, linkedin_url_norm, custom_fields
         FROM public.crm_people WHERE id = $1`,
        [byApollo.get('ap_maya').person_id],
      )
    ).rows[0];
    assert.equal(mayaRow.last_name, 'Chen');
    assert.equal(mayaRow.primary_email_norm, 'maya.chen@fjordcold.example');
    assert.deepEqual(mayaRow.emails_json, ['maya.chen@fjordcold.example']);
    assert.deepEqual(mayaRow.phones_json, ['+12065550177']);
    assert.equal(mayaRow.linkedin_url_norm, 'https://www.linkedin.com/in/maya-chen');
    assert.equal(mayaRow.custom_fields.apollo_enrichment_required, false);
    assert.equal(mayaRow.custom_fields.external_refs.apollo_id, 'ap_maya');

    // R5 4.3: Conflicting apollo_id on an established contact MUST be rejected as unresolved
    // and NEVER overwrite external_refs.apollo_id or mutate contact fields
    const hijackMerged = await mergeApolloEnrichmentResults(appPool, ctxA, [
      {
        person_id: byApollo.get('ap_maya').person_id,
        apollo_id: 'ap_hijack_999',
        matched: true,
        first_name: 'Stranger',
        last_name: 'Hijack',
        email: 'hijack@other.example',
        email_status: 'verified',
      },
      {
        person_id: seeded.activeDupId,
        apollo_id: 'ap_maya',
        matched: true,
        first_name: 'Existing',
        last_name: 'Dup',
        email: 'existing@fjordcold.example',
        email_status: 'verified',
      },
    ]);
    assert.equal(hijackMerged.enriched, 0);
    assert.equal(hijackMerged.updated, 0);
    assert.equal(hijackMerged.unresolved, 2);
    assert.equal(hijackMerged.people[0].status, 'unresolved');
    assert.equal(hijackMerged.people[0].apollo_id, 'ap_maya');
    assert.equal(hijackMerged.people[0].reason, 'apollo_id_mismatch');
    assert.equal(hijackMerged.people[0].conflicting_apollo_id, 'ap_hijack_999');
    assert.equal(hijackMerged.people[1].status, 'unresolved');
    assert.equal(hijackMerged.people[1].reason, 'apollo_id_conflict_existing_person');
    assert.equal(hijackMerged.people[1].conflicting_apollo_id, 'ap_maya');

    const mayaAfterHijack = (
      await withOrgReadQuery(
        appPool,
        orgA,
        `SELECT primary_email_norm, custom_fields FROM public.crm_people WHERE id = $1`,
        [byApollo.get('ap_maya').person_id],
      )
    ).rows[0];
    assert.equal(mayaAfterHijack.primary_email_norm, 'maya.chen@fjordcold.example');
    assert.equal(mayaAfterHijack.custom_fields.external_refs.apollo_id, 'ap_maya');

    // Polish 3: Within-batch Apollo ID collision guard — two phone-only targets with null apollo_id
    // resolving to the same Apollo person in one batch must NOT both claim the same apollo_id
    const phoneOnlyIds = await withOrgTx(appPool, orgA, async (client) => {
      const p1 = (
        await client.query(
          `INSERT INTO public.crm_people (org_id, first_name, last_name, primary_email_norm, emails_json, phones_json, custom_fields)
           VALUES ($1, 'Phone', 'One', NULL, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb)
           RETURNING id`,
          [orgA],
        )
      ).rows[0].id;
      const p2 = (
        await client.query(
          `INSERT INTO public.crm_people (org_id, first_name, last_name, primary_email_norm, emails_json, phones_json, custom_fields)
           VALUES ($1, 'Phone', 'Two', NULL, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb)
           RETURNING id`,
          [orgA],
        )
      ).rows[0].id;
      return { p1, p2 };
    });

    const batchCollision = await mergeApolloEnrichmentResults(appPool, ctxA, [
      {
        person_id: phoneOnlyIds.p1,
        apollo_id: 'ap_phone_only_collision_1',
        matched: true,
        email: null,
        phones: ['+14155550191'],
      },
      {
        person_id: phoneOnlyIds.p2,
        apollo_id: 'ap_phone_only_collision_1',
        matched: true,
        email: null,
        phones: ['+14155550191'],
      },
    ]);
    assert.equal(batchCollision.enriched, 1);
    assert.equal(batchCollision.updated, 1);
    assert.equal(batchCollision.unresolved, 1);
    assert.equal(batchCollision.people[0].status, 'enriched');
    assert.equal(batchCollision.people[0].apollo_id, 'ap_phone_only_collision_1');
    assert.equal(batchCollision.people[1].status, 'unresolved');
    assert.equal(batchCollision.people[1].reason, 'apollo_id_conflict_existing_person');
    assert.equal(batchCollision.people[1].existing_person_id, phoneOnlyIds.p1);
    assert.equal(batchCollision.people[1].conflicting_apollo_id, 'ap_phone_only_collision_1');

    const [p1Row, p2Row] = (
      await withOrgReadQuery(
        appPool,
        orgA,
        `SELECT id, phones_json, custom_fields FROM public.crm_people WHERE id = ANY($1::uuid[])`,
        [[phoneOnlyIds.p1, phoneOnlyIds.p2]],
      )
    ).rows.sort((a, b) => (a.id === phoneOnlyIds.p1 ? -1 : 1));
    assert.equal(p1Row.custom_fields.external_refs.apollo_id, 'ap_phone_only_collision_1');
    assert.deepEqual(p1Row.phones_json, ['+14155550191']);
    assert.equal(p2Row.custom_fields?.external_refs?.apollo_id ?? null, null);
    assert.deepEqual(p2Row.phones_json, []);

    // Verify withdrawn direct target and withdrawn email-owner remained untouched
    const withdrawnRow = (
      await withOrgReadQuery(
        appPool,
        orgA,
        `SELECT primary_email_norm, consent_state, phones_json FROM public.crm_people WHERE id = $1`,
        [seeded.withdrawnDirectId],
      )
    ).rows[0];
    assert.equal(withdrawnRow.consent_state, 'withdrawn');
    assert.equal(withdrawnRow.primary_email_norm, 'optout@fjordcold.example');
    assert.deepEqual(withdrawnRow.phones_json, []);

    const dncCandidateRow = (
      await withOrgReadQuery(
        appPool,
        orgA,
        `SELECT primary_email_norm FROM public.crm_people WHERE id = $1`,
        [byApollo.get('ap_dnc_match').person_id],
      )
    ).rows[0];
    assert.equal(dncCandidateRow.primary_email_norm, null);

    // Re-running search import after enrichment preserves enriched email and apollo_enrichment_required=false
    const step3 = await upsertApolloSearchProspects(appPool, ctxA, [batch[0]]);
    assert.equal(step3.people, 0);
    assert.equal(step3.updated, 0);
    assert.equal(step3.duplicates, 1);
    assert.equal(step3.enrichment_required, 0);
  });
});
