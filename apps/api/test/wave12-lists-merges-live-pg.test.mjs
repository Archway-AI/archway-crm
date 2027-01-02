import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { buildWarrantBinding } from '@archwayai/crm-mcp';
import { createCrmApp } from '../dist/app.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const APP_TOKEN = 'w12c_lists_merges_test_token_32bytes_min';
const AGENT_TOKEN = 'w12c_agent_direct_test_token_32b_minimum';

describe(
  'Wave 12C: Per-List Custom Attributes, Reversible Record Merges & 1-Click Undo (live PG 18.7)',
  { skip: !ADMIN_URL },
  () => {
    let serverPool;
    let adminPool;
    let appPool;
    let dbName;
    let appRole;
    let appPass;
    let repo;
    let app;
    const emittedEvents = [];

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );

    const issuedWarrants = new Map();
    const completedActions = [];
    const proposedActions = [];
    let nextProposeMode = 'pending_approval';

    const mockLedger = {
      async propose(req) {
        proposedActions.push(req);
        if (nextProposeMode === 'denied') {
          return {
            status: 'denied',
            actionId: `act_denied_${randomBytes(4).toString('hex')}`,
            reason: 'Agent merge undo requires pre-verified war_v1 warrant',
          };
        }
        return {
          status: 'pending_approval',
          actionId: `act_pending_${randomBytes(4).toString('hex')}`,
          approvalUrl: 'https://console.archway.example/approvals/act_pending',
        };
      },
      async verifyWarrant(token, expectedAction, binding) {
        const rec = issuedWarrants.get(token);
        if (!rec) return { valid: false, actionId: '', warrantToken: token, reason: 'unknown warrant' };
        if (rec.action !== expectedAction) {
          return { valid: false, actionId: rec.actionId, warrantToken: token, reason: 'action mismatch' };
        }
        if (binding?.target && rec.target !== binding.target) {
          return { valid: false, actionId: rec.actionId, warrantToken: token, reason: 'target mismatch' };
        }
        if (binding?.subject && rec.subject !== binding.subject) {
          return { valid: false, actionId: rec.actionId, warrantToken: token, reason: 'subject mismatch' };
        }
        if (binding?.inputDigest && rec.inputDigest !== binding.inputDigest) {
          return { valid: false, actionId: rec.actionId, warrantToken: token, reason: 'input digest mismatch' };
        }
        return {
          valid: true,
          actionId: rec.actionId,
          warrantToken: token,
          target: rec.target,
          subject: rec.subject,
          inputDigest: rec.inputDigest,
        };
      },
      async complete(actionId, warrantToken, outcome, providerRef) {
        completedActions.push({ actionId, warrantToken, outcome, providerRef });
        return { receiptId: `rcpt_${actionId}`, status: outcome };
      },
    };

    const headersFor = (orgId, opts = {}) => ({
      authorization: `Bearer ${opts.token ?? APP_TOKEN}`,
      'content-type': 'application/json',
      'x-archway-org-id': orgId,
      'x-archway-actor-id': opts.actorId ?? 'usr_founder',
      'x-archway-role': opts.role ?? 'admin',
      ...(opts.warrant ? { 'x-archway-warrant': opts.warrant } : {}),
    });

    const api = async (method, urlPath, body, orgId, opts = {}) => {
      const res = await app.fetch(
        new Request(`http://local${urlPath}`, {
          method,
          headers: headersFor(orgId, opts),
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
      );
      const json = await res.json().catch(() => ({}));
      return { status: res.status, json, headers: res.headers };
    };

    const provisionOrg = async (prefix) => {
      const orgId = `org_w12c_${prefix}_${randomBytes(3).toString('hex')}`;
      const res = await api('PUT', '/v1/config', { pack, dryRun: false }, orgId);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      return orgId;
    };

    before(async () => {
      dbName = `crm_w12c_${randomBytes(4).toString('hex')}`;
      appRole = `crm_w12c_app_${randomBytes(4).toString('hex')}`;
      appPass = `w12c_${randomBytes(16).toString('hex')}`;

      serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
      serverPool.on('error', () => {});
      await serverPool.query(`CREATE DATABASE ${dbName}`);

      const adminDbUrl = new URL(ADMIN_URL);
      adminDbUrl.pathname = `/${dbName}`;
      adminPool = createCrmPool(adminDbUrl.toString(), { max: 4, pipeline: false });
      adminPool.on('error', () => {});
      try {
        await applyCrmMigrations(adminPool, { appRole, appPassword: appPass });
      } finally {
        await adminPool.end().catch(() => {});
        adminPool = null;
      }

      const appDbUrl = new URL(adminDbUrl.toString());
      appDbUrl.username = appRole;
      appDbUrl.password = appPass;
      appPool = createCrmPool(appDbUrl.toString(), { max: 8, pipeline: false });
      appPool.on('error', () => {});

      repo = new CrmRepository(appPool);
      const created = createCrmApp({
        repo,
        mail: new SandboxMailTransport(),
        mailFrom: 'crm@archway.example',
        replyToDomain: 'reply.archway.example',
        replySigningSecret: 'w12c_reply_signing_secret_32bytes_min',
        portalSigningSecret: 'w12c_portal_signing_secret_32bytes_min',
        ledger: mockLedger,
        auth: {
          standaloneToken: APP_TOKEN,
          defaultOrgId: 'org_w12c_default',
          verifyToken: async (token, headers) => {
            if (token === AGENT_TOKEN) {
              return {
                orgId: headers.get('x-archway-org-id') ?? 'org_w12c_default',
                actorId: headers.get('x-archway-actor-id') ?? 'agent_revops',
                actorKind: 'agent',
                sourceKind: 'agent',
                role: headers.get('x-archway-role') === 'read_only' ? 'read_only' : 'admin',
                teamIds: [],
              };
            }
            return null;
          },
        },
        events: {
          async emit(orgId, eventType, payload) {
            emittedEvents.push({ orgId, eventType, payload });
          },
        },
      });
      app = created.app;
    });

    after(async () => {
      if (adminPool) await adminPool.end().catch(() => {});
      if (appPool) await appPool.end().catch(() => {});
      if (serverPool) {
        try {
          await serverPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
          await serverPool.query(`DROP ROLE IF EXISTS ${appRole}`);
        } finally {
          await serverPool.end().catch(() => {});
        }
      }
    });

    it('1. validates per-list typed attributes CRUD, 422 schema/entry validation, sorting/filtering, and hydrated entries with relationship scores across person, company, deal & custom objects', async () => {
      const orgId = await provisionOrg('lists');

      // Add a custom object + 4 curated lists (company, person, deal, custom object)
      const customPack = {
        ...pack,
        resources: {
          ...pack.resources,
          objects: [
            ...pack.resources.objects,
            {
              slug: 'partner_program',
              singular_name: 'Partner Program',
              plural_name: 'Partner Programs',
              kind: 'custom',
              fields: [{ slug: 'region', label: 'Region', field_type: 'text' }],
            },
          ],
          lists: [
            { slug: 'target_accounts', name: 'Target Accounts', target_object: 'company' },
            { slug: 'vip_contacts', name: 'VIP Contacts', target_object: 'person' },
            { slug: 'closing_deals', name: 'Closing Deals', target_object: 'deal' },
            { slug: 'channel_programs', name: 'Channel Programs', target_object: 'partner_program' },
          ],
        },
      };
      const cfgRes = await api('PUT', '/v1/config', { pack: customPack, dryRun: false }, orgId);
      assert.equal(cfgRes.status, 200, JSON.stringify(cfgRes.json));

      // Create entities
      const co1 = (await api('POST', '/v1/objects/company/records', { name: 'Alpha Robotics', domain_norm: 'alpha.example', arr_cents: 240_000 }, orgId)).json.record;
      const co2 = (await api('POST', '/v1/objects/company/records', { name: 'Beta Systems', domain_norm: 'beta.example', arr_cents: 120_000 }, orgId)).json.record;
      const p1 = (await api('POST', '/v1/objects/person/records', { first_name: 'Ada', last_name: 'Lovelace', primary_email_norm: 'ada@alpha.example', company_id: co1.id }, orgId)).json.record;
      const d1 = (await api('POST', '/v1/objects/deal/records', { title: 'Alpha Annual Platform', company_id: co1.id, primary_person_id: p1.id, amount_cents: 500_000, currency: 'USD' }, orgId)).json.record;
      const cust1 = (await api('POST', '/v1/objects/partner_program/records', { display_name: 'EMEA Reseller Tier', values_json: { region: 'EMEA' } }, orgId)).json.record;

      // Seed relationship scores for company, person, and deal
      await withOrgTx(appPool, orgId, async (client) => {
        await client.query(
          `INSERT INTO public.crm_relationship_scores
             (org_id, object_slug, record_id, score, tier, touch_count, last_inbound_at, last_outbound_at, response_rate_bps)
           VALUES
             ($1, 'company', $2, 88, 'very_strong', 14, '2026-12-01T10:00:00Z', '2026-12-02T10:00:00Z', 8500),
             ($1, 'person',  $3, 76, 'strong',       9, '2026-12-01T12:00:00Z', '2026-12-01T15:00:00Z', 7200),
             ($1, 'deal',    $4, 62, 'warm',         5, '2026-11-28T09:00:00Z', '2026-12-01T08:00:00Z', 6000)`,
          [orgId, co1.id, p1.id, d1.id],
        );
      });

      // GET /v1/lists/:slug
      const listGet = await api('GET', '/v1/lists/target_accounts', undefined, orgId);
      assert.equal(listGet.status, 200);
      assert.deepEqual(listGet.json.list.attributes_schema, []);

      // RBAC: read_only and non-admin member blocked from PATCH /v1/lists/:slug/attributes
      const roSchemaRes = await api(
        'PATCH',
        '/v1/lists/target_accounts/attributes',
        { attributes_schema: [{ slug: 'note', label: 'Note', type: 'text' }] },
        orgId,
        { role: 'read_only', actorId: 'usr_ro' },
      );
      assert.equal(roSchemaRes.status, 403);

      const memberSchemaRes = await api(
        'PATCH',
        '/v1/lists/target_accounts/attributes',
        { attributes_schema: [{ slug: 'note', label: 'Note', type: 'text' }] },
        orgId,
        { role: 'rep', actorId: 'usr_rep' },
      );
      assert.equal(memberSchemaRes.status, 403);

      // Invalid schema (select without options, duplicate slugs) -> 422
      const badSelectSchema = await api(
        'PATCH',
        '/v1/lists/target_accounts/attributes',
        { attributes_schema: [{ slug: 'priority', label: 'Priority', type: 'select' }] },
        orgId,
      );
      assert.equal(badSelectSchema.status, 422);
      assert.equal(badSelectSchema.json.error.code, 'VALIDATION_ERROR');

      const dupSlugSchema = await api(
        'PATCH',
        '/v1/lists/target_accounts/attributes',
        {
          attributes_schema: [
            { slug: 'priority', label: 'Priority 1', type: 'text' },
            { slug: 'priority', label: 'Priority 2', type: 'number' },
          ],
        },
        orgId,
      );
      assert.equal(dupSlugSchema.status, 422);

      // Valid rich typed schema across all Wave 12C attribute types
      const updateSchemaRes = await api(
        'PATCH',
        '/v1/lists/target_accounts/attributes',
        {
          description: 'Strategic Q2 outbound accounts',
          attributes_schema: [
            { slug: 'notes', label: 'Notes', type: 'text' },
            { slug: 'rank', label: 'Rank', type: 'number' },
            { slug: 'target_budget', label: 'Target Budget', type: 'currency', currency: 'USD' },
            { slug: 'tier', label: 'Tier', type: 'select', options: ['Tier 1', 'Tier 2', 'Tier 3'] },
            { slug: 'verticals', label: 'Verticals', type: 'multi_select', options: ['AI', 'Robotics', 'FinTech'] },
            { slug: 'followup_on', label: 'Follow-up Date', type: 'date' },
            { slug: 'exec_aligned', label: 'Exec Aligned', type: 'checkbox' },
            { slug: 'brief_url', label: 'Account Brief', type: 'url' },
            { slug: 'champion_id', label: 'Champion', type: 'person_ref' },
          ],
        },
        orgId,
      );
      assert.equal(updateSchemaRes.status, 200, JSON.stringify(updateSchemaRes.json));
      assert.equal(updateSchemaRes.json.list.description, 'Strategic Q2 outbound accounts');
      assert.equal(updateSchemaRes.json.list.attributes_schema.length, 9);

      // Add entries across all 4 lists
      assert.equal((await api('POST', '/v1/lists/target_accounts/entries', { record_id: co1.id }, orgId)).status, 201);
      assert.equal((await api('POST', '/v1/lists/target_accounts/entries', { record_id: co2.id }, orgId)).status, 201);
      assert.equal((await api('POST', '/v1/lists/vip_contacts/entries', { record_id: p1.id }, orgId)).status, 201);
      assert.equal((await api('POST', '/v1/lists/closing_deals/entries', { record_id: d1.id }, orgId)).status, 201);
      assert.equal((await api('POST', '/v1/lists/channel_programs/entries', { record_id: cust1.id }, orgId)).status, 201);

      // Entry validation rejects unknown key, invalid select option, invalid type, invalid URL, invalid date
      const badOption = await api(
        'PATCH',
        `/v1/lists/target_accounts/entries/${co1.id}`,
        { entry_values: { tier: 'Tier 99' } },
        orgId,
      );
      assert.equal(badOption.status, 422);
      assert.equal(badOption.json.error.code, 'VALIDATION_ERROR');

      const badNumber = await api(
        'PATCH',
        `/v1/lists/target_accounts/entries/${co1.id}`,
        { entry_values: { rank: 'not-a-number' } },
        orgId,
      );
      assert.equal(badNumber.status, 422);

      const badUnknownKey = await api(
        'PATCH',
        `/v1/lists/target_accounts/entries/${co1.id}`,
        { entry_values: { injected_col: 'boom' } },
        orgId,
      );
      assert.equal(badUnknownKey.status, 422);

      const badUrl = await api(
        'PATCH',
        `/v1/lists/target_accounts/entries/${co1.id}`,
        { entry_values: { brief_url: 'javascript:alert(1)' } },
        orgId,
      );
      assert.equal(badUrl.status, 422);

      const badDate = await api(
        'PATCH',
        `/v1/lists/target_accounts/entries/${co1.id}`,
        { entry_values: { followup_on: '2026-02-31' } },
        orgId,
      );
      assert.equal(badDate.status, 422);

      // Valid inline entry patches on co1 and co2
      const patchCo1 = await api(
        'PATCH',
        `/v1/lists/target_accounts/entries/${co1.id}`,
        {
          entry_values: {
            notes: 'CTO warm intro confirmed',
            rank: '1',
            target_budget: 75000,
            tier: 'Tier 1',
            verticals: ['AI', 'Robotics'],
            followup_on: '2026-12-15',
            exec_aligned: true,
            brief_url: 'https://docs.alpha.example/brief',
            champion_id: p1.id,
          },
        },
        orgId,
      );
      assert.equal(patchCo1.status, 200, JSON.stringify(patchCo1.json));
      assert.equal(patchCo1.json.entry.entry_values_json.rank, 1);
      assert.equal(patchCo1.json.entry.entry_values_json.exec_aligned, true);
      assert.equal(patchCo1.json.entry.score, 88);
      assert.equal(patchCo1.json.entry.tier, 'very_strong');
      assert.equal(patchCo1.json.entry.touch_count, 14);
      assert.equal(patchCo1.json.entry.response_rate_bps, 8500);

      const patchCo2 = await api(
        'PATCH',
        `/v1/lists/target_accounts/entries/${co2.id}`,
        {
          entry_values: {
            rank: 10,
            tier: 'Tier 2',
            verticals: ['FinTech'],
          },
        },
        orgId,
      );
      assert.equal(patchCo2.status, 200);

      // Sorting by typed custom attribute + filtering by multi_select + SQL injection rejection
      const sortedDesc = await api(
        'GET',
        '/v1/lists/target_accounts/entries?sort_by=rank&sort_dir=desc',
        undefined,
        orgId,
      );
      assert.equal(sortedDesc.status, 200);
      assert.equal(sortedDesc.json.entries.length, 2);
      assert.equal(sortedDesc.json.entries[0].record_id, co2.id);
      assert.equal(sortedDesc.json.entries[1].record_id, co1.id);

      const filteredMulti = await api(
        'GET',
        '/v1/lists/target_accounts/entries?filter_attr=verticals&filter_value=Robotics',
        undefined,
        orgId,
      );
      assert.equal(filteredMulti.status, 200);
      assert.equal(filteredMulti.json.entries.length, 1);
      assert.equal(filteredMulti.json.entries[0].record_id, co1.id);

      const sqlInjSort = await api(
        'GET',
        `/v1/lists/target_accounts/entries?sort_by=${encodeURIComponent('rank; DROP TABLE crm_lists--')}`,
        undefined,
        orgId,
      );
      assert.equal(sqlInjSort.status, 422);

      // Verify hydrated entries for person, deal, and custom object lists
      const personEntries = await api('GET', '/v1/lists/vip_contacts/entries', undefined, orgId);
      assert.equal(personEntries.status, 200);
      assert.equal(personEntries.json.entries[0].first_name, 'Ada');
      assert.equal(personEntries.json.entries[0].company_name, 'Alpha Robotics');
      assert.equal(personEntries.json.entries[0].score, 76);
      assert.equal(personEntries.json.entries[0].tier, 'strong');
      assert.equal(personEntries.json.entries[0].touch_count, 9);

      const dealEntries = await api('GET', '/v1/lists/closing_deals/entries', undefined, orgId);
      assert.equal(dealEntries.status, 200);
      assert.equal(dealEntries.json.entries[0].title, 'Alpha Annual Platform');
      assert.equal(dealEntries.json.entries[0].company_name, 'Alpha Robotics');
      assert.equal(dealEntries.json.entries[0].score, 62);
      assert.equal(dealEntries.json.entries[0].tier, 'warm');

      const customEntries = await api('GET', '/v1/lists/channel_programs/entries', undefined, orgId);
      assert.equal(customEntries.status, 200);
      assert.equal(customEntries.json.entries[0].display_name, 'EMEA Reseller Tier');
      assert.equal(customEntries.json.entries[0].values_json.region, 'EMEA');
    });

    it('2. executes full reversible company merge repointing child people, deals, subscriptions, activities, tasks, links & list entries, then 1-click undo restores EVERY relation & archived duplicate', async () => {
      const orgId = await provisionOrg('company_merge');

      const listPack = {
        ...pack,
        resources: {
          ...pack.resources,
          lists: [
            { slug: 'list_exclusive', name: 'Exclusive List', target_object: 'company' },
            { slug: 'list_shared', name: 'Shared List', target_object: 'company' },
          ],
        },
      };
      assert.equal((await api('PUT', '/v1/config', { pack: listPack, dryRun: false }, orgId)).status, 200);

      const winner = (
        await api(
          'POST',
          '/v1/objects/company/records',
          { name: 'Helios Corp', domain_norm: 'helios.example', industry: 'Cloud' },
          orgId,
        )
      ).json.record;
      const loser = (
        await api(
          'POST',
          '/v1/objects/company/records',
          { name: 'Helios Holdings LLC', domain_norm: 'helios-holdings.example', industry: 'Enterprise Software' },
          orgId,
        )
      ).json.record;
      const sharedPartner = (
        await api(
          'POST',
          '/v1/objects/company/records',
          { name: 'Shared Partner Co', domain_norm: 'shared-partner.example' },
          orgId,
        )
      ).json.record;
      const loserOnlyPartner = (
        await api(
          'POST',
          '/v1/objects/company/records',
          { name: 'Loser Partner Co', domain_norm: 'loser-partner.example' },
          orgId,
        )
      ).json.record;

      // Child person, deal, subscription, activity, task attached to loser
      const childPerson = (
        await api(
          'POST',
          '/v1/objects/person/records',
          { first_name: 'Grace', last_name: 'Hopper', primary_email_norm: 'grace@helios.example', company_id: loser.id },
          orgId,
        )
      ).json.record;
      const childDeal = (
        await api(
          'POST',
          '/v1/objects/deal/records',
          { title: 'Helios Global Expansion', company_id: loser.id, amount_cents: 1_200_000, currency: 'USD' },
          orgId,
        )
      ).json.record;
      const subRes = await api(
        'POST',
        '/v1/subscriptions',
        {
          company_id: loser.id,
          plan_name: 'Helios Enterprise Annual',
          currency: 'USD',
          billing_interval: 'annual',
          status: 'active',
          current_arr_cents: 1_200_000,
          current_mrr_cents: 100_000,
          started_on: '2026-01-01',
          current_term_start: '2026-01-01',
          current_term_end: '2027-01-01',
        },
        orgId,
      );
      assert.equal(subRes.status, 201, JSON.stringify(subRes.json));
      const childSub = subRes.json.subscription;

      const childActivity = (
        await api(
          'POST',
          '/v1/activities',
          { object_slug: 'company', record_id: loser.id, kind: 'note', summary: 'QBR summary on loser' },
          orgId,
        )
      ).json.activity;
      const childTask = (
        await api(
          'POST',
          '/v1/tasks',
          { object_slug: 'company', record_id: loser.id, title: 'Send renewal order form' },
          orgId,
        )
      ).json.task;

      // Record links: colliding duplicate link (both -> sharedPartner), non-colliding link (loser -> loserOnlyPartner), and loser -> winner edge
      await withOrgTx(appPool, orgId, async (client) => {
        await client.query(
          `INSERT INTO public.crm_record_links
             (org_id, relation_slug, source_object_slug, source_record_id, target_object_slug, target_record_id, role)
           VALUES
             ($1, 'partner_of', 'company', $2, 'company', $4, 'primary'),
             ($1, 'partner_of', 'company', $3, 'company', $4, 'duplicate_edge'),
             ($1, 'partner_of', 'company', $3, 'company', $5, 'exclusive_edge'),
             ($1, 'subsidiary_of', 'company', $3, 'company', $2, 'self_edge')`,
          [orgId, winner.id, loser.id, sharedPartner.id, loserOnlyPartner.id],
        );
      });

      // List entries: loser in list_exclusive (non-colliding), BOTH winner & loser in list_shared (colliding)
      assert.equal(
        (await api('POST', '/v1/lists/list_exclusive/entries', { record_id: loser.id, entry_values: { tag: 'exclusive' } }, orgId)).status,
        201,
      );
      assert.equal(
        (await api('POST', '/v1/lists/list_shared/entries', { record_id: winner.id, entry_values: { tag: 'winner_val' } }, orgId)).status,
        201,
      );
      assert.equal(
        (await api('POST', '/v1/lists/list_shared/entries', { record_id: loser.id, entry_values: { tag: 'loser_val' } }, orgId)).status,
        201,
      );

      // Perform reversible merge
      const mergeRes = await api(
        'POST',
        '/v1/objects/company/merge',
        {
          winner_id: winner.id,
          loser_id: loser.id,
          reason: 'Consolidate duplicate entity',
          winning_fields: { industry: 'Enterprise Software' },
        },
        orgId,
      );
      assert.equal(mergeRes.status, 200, JSON.stringify(mergeRes.json));
      assert.ok(mergeRes.json.merge_id);
      assert.equal(mergeRes.json.undoable, true);
      assert.equal(mergeRes.json.redirectRecorded, true);
      assert.deepEqual(mergeRes.json.appliedFields, ['industry']);
      const mergeId = mergeRes.json.merge_id;

      // Verify post-merge state directly in PG
      await withOrgTx(appPool, orgId, async (client) => {
        const wRow = (await client.query(`SELECT industry, archived_at FROM public.crm_companies WHERE id = $1`, [winner.id])).rows[0];
        const lRow = (await client.query(`SELECT archived_at FROM public.crm_companies WHERE id = $1`, [loser.id])).rows[0];
        assert.equal(wRow.industry, 'Enterprise Software');
        assert.equal(wRow.archived_at, null);
        assert.ok(lRow.archived_at !== null);

        assert.equal((await client.query(`SELECT company_id FROM public.crm_people WHERE id = $1`, [childPerson.id])).rows[0].company_id, winner.id);
        assert.equal((await client.query(`SELECT company_id FROM public.crm_deals WHERE id = $1`, [childDeal.id])).rows[0].company_id, winner.id);
        assert.equal((await client.query(`SELECT company_id FROM public.crm_subscriptions WHERE id = $1`, [childSub.id])).rows[0].company_id, winner.id);
        assert.equal((await client.query(`SELECT record_id FROM public.crm_activities WHERE id = $1`, [childActivity.id])).rows[0].record_id, winner.id);
        assert.equal((await client.query(`SELECT record_id FROM public.crm_tasks WHERE id = $1`, [childTask.id])).rows[0].record_id, winner.id);

        const redir = await client.query(`SELECT merged_into_id FROM public.crm_record_redirects WHERE object_slug = 'company' AND merged_from_id = $1`, [loser.id]);
        assert.equal(redir.rows[0]?.merged_into_id, winner.id);
      });

      // Verify GET /v1/records/merges lists the applied snapshot
      const historyRes = await api('GET', '/v1/records/merges?object_slug=company', undefined, orgId);
      assert.equal(historyRes.status, 200);
      assert.equal(historyRes.json.merges.length, 1);
      assert.equal(historyRes.json.merges[0].id, mergeId);
      assert.equal(historyRes.json.merges[0].status, 'applied');

      // 1-Click Undo!
      const undoRes = await api('POST', `/v1/records/merges/${mergeId}/undo`, { reason: 'Merged wrong subsidiary' }, orgId);
      assert.equal(undoRes.status, 200, JSON.stringify(undoRes.json));
      assert.equal(undoRes.json.status, 'undone');
      assert.equal(undoRes.json.restored_winner, true);
      assert.equal(undoRes.json.restored_loser, true);
      assert.equal(undoRes.json.restored_counts.people, 1);
      assert.equal(undoRes.json.restored_counts.deals, 1);
      assert.equal(undoRes.json.restored_counts.subscriptions, 1);
      assert.equal(undoRes.json.restored_counts.activities, 1);
      assert.equal(undoRes.json.restored_counts.tasks, 1);
      assert.equal(undoRes.json.restored_counts.list_entries, 2);
      assert.equal(undoRes.json.restored_links_count, 3);

      // Verify EVERY single table & archived duplicate is restored in PG
      await withOrgTx(appPool, orgId, async (client) => {
        const wRow = (await client.query(`SELECT industry, archived_at FROM public.crm_companies WHERE id = $1`, [winner.id])).rows[0];
        const lRow = (await client.query(`SELECT name, industry, archived_at FROM public.crm_companies WHERE id = $1`, [loser.id])).rows[0];
        assert.equal(wRow.industry, 'Cloud');
        assert.equal(wRow.archived_at, null);
        assert.equal(lRow.name, 'Helios Holdings LLC');
        assert.equal(lRow.industry, 'Enterprise Software');
        assert.equal(lRow.archived_at, null);

        assert.equal((await client.query(`SELECT company_id FROM public.crm_people WHERE id = $1`, [childPerson.id])).rows[0].company_id, loser.id);
        assert.equal((await client.query(`SELECT company_id FROM public.crm_deals WHERE id = $1`, [childDeal.id])).rows[0].company_id, loser.id);
        assert.equal((await client.query(`SELECT company_id FROM public.crm_subscriptions WHERE id = $1`, [childSub.id])).rows[0].company_id, loser.id);
        assert.equal((await client.query(`SELECT record_id FROM public.crm_activities WHERE id = $1`, [childActivity.id])).rows[0].record_id, loser.id);
        assert.equal((await client.query(`SELECT record_id FROM public.crm_tasks WHERE id = $1`, [childTask.id])).rows[0].record_id, loser.id);

        // Links restored (all 4 original links!)
        const links = (await client.query(`SELECT relation_slug, source_record_id, target_record_id, role FROM public.crm_record_links ORDER BY role`)).rows;
        assert.equal(links.length, 4);
        assert.ok(links.some((l) => l.source_record_id === loser.id && l.target_record_id === sharedPartner.id && l.role === 'duplicate_edge'));
        assert.ok(links.some((l) => l.source_record_id === loser.id && l.target_record_id === loserOnlyPartner.id && l.role === 'exclusive_edge'));
        assert.ok(links.some((l) => l.source_record_id === loser.id && l.target_record_id === winner.id && l.role === 'self_edge'));

        // List entries restored including archived duplicate with original entry_values_json
        const entries = (
          await client.query(
            `SELECT l.slug, e.record_id, e.entry_values_json
             FROM public.crm_list_entries e
             JOIN public.crm_lists l ON l.id = e.list_id`,
          )
        ).rows;
        assert.equal(entries.length, 3);
        assert.ok(entries.some((e) => e.slug === 'list_exclusive' && e.record_id === loser.id && e.entry_values_json.tag === 'exclusive'));
        assert.ok(entries.some((e) => e.slug === 'list_shared' && e.record_id === loser.id && e.entry_values_json.tag === 'loser_val'));
        assert.ok(entries.some((e) => e.slug === 'list_shared' && e.record_id === winner.id && e.entry_values_json.tag === 'winner_val'));

        // Redirect tombstone removed
        const redir = await client.query(`SELECT * FROM public.crm_record_redirects WHERE merged_from_id = $1`, [loser.id]);
        assert.equal(redir.rows.length, 0);

        // Snapshot marked undone & record.merge_undone audit events written for both winner & loser
        const snap = (await client.query(`SELECT status, undone_by, undone_at FROM public.crm_record_merge_snapshots WHERE id = $1`, [mergeId])).rows[0];
        assert.equal(snap.status, 'undone');
        assert.equal(snap.undone_by, 'usr_founder');
        assert.ok(snap.undone_at !== null);

        const audits = (
          await client.query(
            `SELECT record_id FROM public.crm_audit_events WHERE action = 'record.merge_undone' AND object_slug = 'company'`,
          )
        ).rows;
        assert.equal(audits.length, 2);
      });
    });

    it('3. executes reversible person merge & undo preserving sticky consent_state=withdrawn and crm_email_suppressions, plus multi-value emails_json & phones_json updates', async () => {
      const orgId = await provisionOrg('person_compliance');

      const co = (await api('POST', '/v1/objects/company/records', { name: 'Compliance Inc', domain_norm: 'compliance.example' }, orgId)).json.record;
      const winner = (
        await api(
          'POST',
          '/v1/objects/person/records',
          {
            first_name: 'Linus',
            last_name: 'Torvalds',
            primary_email_norm: 'linus@compliance.example',
            emails_json: ['linus@compliance.example'],
            phones_json: [{ label: 'Work', value: '+1 503 555 0101' }],
            consent_state: 'granted',
            company_id: co.id,
          },
          orgId,
        )
      ).json.record;

      const loser = (
        await api(
          'POST',
          '/v1/objects/person/records',
          {
            first_name: 'Linus',
            last_name: 'T.',
            primary_email_norm: 'linus.optout@compliance.example',
            emails_json: ['linus.optout@compliance.example', 'linus.alias@compliance.example'],
            phones_json: [{ label: 'Mobile', value: '+1 503 555 0199' }],
            consent_state: 'withdrawn',
            company_id: co.id,
          },
          orgId,
        )
      ).json.record;

      // Test PATCH multi-value chips (emails_json, phones_json, tags) on winner before merge
      const chipPatchRes = await api(
        'PATCH',
        `/v1/objects/person/records/${winner.id}`,
        {
          primary_email_norm: 'linus@compliance.example',
          emails_json: ['linus@compliance.example', 'linus+vip@compliance.example'],
          phones_json: [
            { label: 'Work', value: '+1 503 555 0101' },
            { label: 'Direct', value: '+1 503 555 0102' },
          ],
          custom_fields: { tags: ['VIP', 'Executive'] },
        },
        orgId,
      );
      assert.equal(chipPatchRes.status, 200, JSON.stringify(chipPatchRes.json));
      assert.deepEqual(chipPatchRes.json.record.emails_json, ['linus@compliance.example', 'linus+vip@compliance.example']);
      assert.equal(chipPatchRes.json.record.phones_json.length, 2);
      assert.deepEqual(chipPatchRes.json.record.custom_fields.tags, ['VIP', 'Executive']);

      // Attach deal + subscription to loser
      const pDeal = (
        await api(
          'POST',
          '/v1/objects/deal/records',
          { title: 'Compliance Deal', company_id: co.id, primary_person_id: loser.id, amount_cents: 90_000, currency: 'USD' },
          orgId,
        )
      ).json.record;
      const pSub = (
        await api(
          'POST',
          '/v1/subscriptions',
          {
            company_id: co.id,
            primary_person_id: loser.id,
            plan_name: 'Compliance Pro',
            currency: 'USD',
            billing_interval: 'monthly',
            status: 'active',
            current_arr_cents: 120_000,
            current_mrr_cents: 10_000,
            started_on: '2026-01-01',
            current_term_start: '2026-01-01',
            current_term_end: '2026-02-01',
          },
          orgId,
        )
      ).json.subscription;

      // Merge loser (withdrawn!) into winner, even trying to pass consent_state: 'granted'
      const mergeRes = await api(
        'POST',
        '/v1/objects/person/merge',
        {
          winner_id: winner.id,
          loser_id: loser.id,
          winning_fields: { consent_state: 'granted' },
        },
        orgId,
      );
      assert.equal(mergeRes.status, 200, JSON.stringify(mergeRes.json));
      const mergeId = mergeRes.json.merge_id;

      // Verify sticky withdrawn consent + merged emails/phones + suppressions
      await withOrgTx(appPool, orgId, async (client) => {
        const w = (await client.query(`SELECT consent_state, emails_json, phones_json FROM public.crm_people WHERE id = $1`, [winner.id])).rows[0];
        assert.equal(w.consent_state, 'withdrawn', 'Merge must never weaken withdrawn consent');
        assert.ok(w.emails_json.includes('linus.optout@compliance.example'));
        assert.ok(w.emails_json.includes('linus.alias@compliance.example'));
        assert.equal(w.phones_json.length, 3);

        const supps = (await client.query(`SELECT email_norm, status FROM public.crm_email_suppressions WHERE status = 'suppressed'`)).rows;
        const suppSet = new Set(supps.map((s) => s.email_norm));
        assert.ok(suppSet.has('linus.optout@compliance.example'));
        assert.ok(suppSet.has('linus.alias@compliance.example'));
        assert.ok(suppSet.has('linus@compliance.example'));
      });

      // Undo the person merge
      const undoRes = await api('POST', `/v1/records/merges/${mergeId}/undo`, {}, orgId);
      assert.equal(undoRes.status, 200, JSON.stringify(undoRes.json));
      assert.equal(undoRes.json.compliance_preserved, true);

      // Verify HARD COMPLIANCE INVARIANT: neither winner nor loser weakened from 'withdrawn', zero suppressions deleted, child FKs + email identities restored!
      await withOrgTx(appPool, orgId, async (client) => {
        const w = (await client.query(`SELECT consent_state, archived_at, emails_json FROM public.crm_people WHERE id = $1`, [winner.id])).rows[0];
        const l = (await client.query(`SELECT consent_state, archived_at, primary_email_norm FROM public.crm_people WHERE id = $1`, [loser.id])).rows[0];
        assert.equal(w.consent_state, 'withdrawn', 'Undo must NEVER weaken winner withdrawn consent');
        assert.equal(l.consent_state, 'withdrawn', 'Undo must NEVER weaken loser withdrawn consent');
        assert.equal(l.archived_at, null);
        assert.equal(l.primary_email_norm, 'linus.optout@compliance.example');

        // Suppressions untouched
        const supps = (await client.query(`SELECT email_norm, status FROM public.crm_email_suppressions WHERE status = 'suppressed'`)).rows;
        const suppSet = new Set(supps.map((s) => s.email_norm));
        assert.ok(suppSet.has('linus.optout@compliance.example'));
        assert.ok(suppSet.has('linus.alias@compliance.example'));
        assert.ok(suppSet.has('linus@compliance.example'));

        // Child deal, subscription, and loser email identities restored
        assert.equal((await client.query(`SELECT primary_person_id FROM public.crm_deals WHERE id = $1`, [pDeal.id])).rows[0].primary_person_id, loser.id);
        assert.equal((await client.query(`SELECT primary_person_id FROM public.crm_subscriptions WHERE id = $1`, [pSub.id])).rows[0].primary_person_id, loser.id);

        const loserIdents = (await client.query(`SELECT email_norm, is_primary FROM public.crm_contact_email_identities WHERE person_id = $1`, [loser.id])).rows;
        assert.ok(loserIdents.some((i) => i.email_norm === 'linus.optout@compliance.example' && i.is_primary === true));
        assert.ok(loserIdents.some((i) => i.email_norm === 'linus.alias@compliance.example'));
      });
    });

    it('4. enforces 409 MERGE_UNDO_CONFLICT on post-merge edit, allows force:true override, and rejects repeat undo with 409 MERGE_ALREADY_UNDONE', async () => {
      const orgId = await provisionOrg('conflict');

      const w = (await api('POST', '/v1/objects/company/records', { name: 'Orbit Original', domain_norm: 'orbit-w.example' }, orgId)).json.record;
      const l = (await api('POST', '/v1/objects/company/records', { name: 'Orbit Duplicate', domain_norm: 'orbit-l.example' }, orgId)).json.record;

      const mergeRes = await api('POST', '/v1/objects/company/merge', { winner_id: w.id, loser_id: l.id }, orgId);
      assert.equal(mergeRes.status, 200);
      const mergeId = mergeRes.json.merge_id;

      // Modify winner after merge
      const patchRes = await api('PATCH', `/v1/objects/company/records/${w.id}`, { name: 'Orbit Edited Post-Merge' }, orgId);
      assert.equal(patchRes.status, 200);

      // Undo without force -> 409 MERGE_UNDO_CONFLICT
      const conflictRes = await api('POST', `/v1/records/merges/${mergeId}/undo`, {}, orgId);
      assert.equal(conflictRes.status, 409);
      assert.equal(conflictRes.json.error.code, 'MERGE_UNDO_CONFLICT');

      // Undo with force: true -> 200 restored
      const forceRes = await api('POST', `/v1/records/merges/${mergeId}/undo`, { force: true, reason: 'Operator confirmed overwrite' }, orgId);
      assert.equal(forceRes.status, 200, JSON.stringify(forceRes.json));
      assert.equal(forceRes.json.status, 'undone');
      assert.ok(forceRes.json.conflicts.includes('winner_modified_post_merge_forced'));

      const wAfter = (await api('GET', `/v1/objects/company/records/${w.id}`, undefined, orgId)).json.record;
      assert.equal(wAfter.name, 'Orbit Original');

      // Repeat undo -> 409 MERGE_ALREADY_UNDONE
      const repeatRes = await api('POST', `/v1/records/merges/${mergeId}/undo`, { force: true }, orgId);
      assert.equal(repeatRes.status, 409);
      assert.equal(repeatRes.json.error.code, 'MERGE_ALREADY_UNDONE');
    });

    it('5. enforces RBAC (read_only 403, org-wide history admin-only, row_scope) and Action Ledger war_v1 warrant gating + replay idempotency on agent undo', async () => {
      const orgId = await provisionOrg('rbac_warrant');

      // Configure owned row_scope role policy for usr_bob on company
      const rbacRes = await api(
        'POST',
        '/v1/rbac/policies',
        {
          slug: 'scoped_rep_w12c',
          name: 'Scoped AE',
          base_role: 'rep',
          assigned_actor_ids_json: ['usr_bob'],
          rules_json: {
            company: {
              object_access: { read: true, create: true, update: true, delete: true },
              row_scope: 'owned',
              hidden_fields: [],
              readonly_fields: [],
            },
          },
        },
        orgId,
      );
      assert.equal(rbacRes.status, 201, JSON.stringify(rbacRes.json));

      const w = (await api('POST', '/v1/objects/company/records', { name: 'Warrant Winner', domain_norm: 'ww.example', owner_id: 'usr_alice' }, orgId)).json.record;
      const l = (await api('POST', '/v1/objects/company/records', { name: 'Warrant Loser', domain_norm: 'wl.example', owner_id: 'usr_alice' }, orgId)).json.record;
      const mergeRes = await api('POST', '/v1/objects/company/merge', { winner_id: w.id, loser_id: l.id }, orgId);
      assert.equal(mergeRes.status, 200);
      const mergeId = mergeRes.json.merge_id;

      // read_only rejected 403 on undo
      const roUndo = await api('POST', `/v1/records/merges/${mergeId}/undo`, {}, orgId, {
        role: 'read_only',
        actorId: 'usr_viewer',
      });
      assert.equal(roUndo.status, 403);

      // non-admin rep rejected 403 on org-wide GET /v1/records/merges (no object_slug)
      const orgWideMember = await api('GET', '/v1/records/merges', undefined, orgId, {
        role: 'rep',
        actorId: 'usr_bob',
      });
      assert.equal(orgWideMember.status, 403);

      // non-admin rep outside owned row_scope rejected 403 RBAC_ROW_FORBIDDEN on undo
      const bobUndo = await api('POST', `/v1/records/merges/${mergeId}/undo`, {}, orgId, {
        role: 'rep',
        actorId: 'usr_bob',
      });
      assert.equal(bobUndo.status, 403);
      assert.equal(bobUndo.json.error.code, 'RBAC_ROW_FORBIDDEN');

      // Agent caller WITHOUT warrant -> blocked 403 APPROVAL_REQUIRED via Action Ledger propose()
      nextProposeMode = 'pending_approval';
      const agentNoWarrant = await api(
        'POST',
        `/v1/records/merges/${mergeId}/undo`,
        { reason: 'Agent automated rollback' },
        orgId,
        { token: AGENT_TOKEN, actorId: 'agent_revops', role: 'admin' },
      );
      assert.equal(agentNoWarrant.status, 403, JSON.stringify(agentNoWarrant.json));
      assert.equal(agentNoWarrant.json.governed, 'pending_approval');
      assert.equal(agentNoWarrant.json.error.code, 'APPROVAL_REQUIRED');

      // Agent caller with wrong inputDigest warrant -> 403 INVALID_WARRANT
      const badToken = `war_v1_bad_${randomBytes(6).toString('hex')}`;
      issuedWarrants.set(badToken, {
        actionId: 'act_bad_digest',
        action: 'crm.record.merge_undo',
        target: `merge:${mergeId}`,
        subject: `org:${orgId}`,
        inputDigest: '0'.repeat(64),
      });
      const agentBadWarrant = await api(
        'POST',
        `/v1/records/merges/${mergeId}/undo`,
        { reason: 'Agent automated rollback' },
        orgId,
        { token: AGENT_TOKEN, actorId: 'agent_revops', role: 'admin', warrant: badToken },
      );
      assert.equal(agentBadWarrant.status, 403);
      assert.equal(agentBadWarrant.json.error.code, 'INVALID_WARRANT');

      // Agent caller with exact pre-verified war_v1 warrant -> 200 succeeds
      const binding = buildWarrantBinding({
        action: 'crm.record.merge_undo',
        target: `merge:${mergeId}`,
        subject: `org:${orgId}`,
        input: {
          merge_id: mergeId,
          object_slug: 'company',
          winner_id: w.id,
          loser_id: l.id,
          force: false,
          reason: 'Agent automated rollback',
        },
      });
      const validToken = `war_v1_ok_${randomBytes(6).toString('hex')}`;
      const actionId = `act_undo_${randomBytes(4).toString('hex')}`;
      issuedWarrants.set(validToken, {
        actionId,
        action: binding.action,
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });

      const agentOk = await api(
        'POST',
        `/v1/records/merges/${mergeId}/undo`,
        { reason: 'Agent automated rollback' },
        orgId,
        { token: AGENT_TOKEN, actorId: 'agent_revops', role: 'admin', warrant: validToken },
      );
      assert.equal(agentOk.status, 200, JSON.stringify(agentOk.json));
      assert.equal(agentOk.json.status, 'undone');
      assert.equal(agentOk.json.already_undone, false);
      assert.ok(completedActions.some((a) => a.actionId === actionId && a.outcome === 'succeeded'));

      // Replay with the SAME war_v1 warrant (same warrant.actionId) -> 200 idempotent replay (already_undone: true)!
      const agentReplay = await api(
        'POST',
        `/v1/records/merges/${mergeId}/undo`,
        { reason: 'Agent automated rollback' },
        orgId,
        { token: AGENT_TOKEN, actorId: 'agent_revops', role: 'admin', warrant: validToken },
      );
      assert.equal(agentReplay.status, 200, JSON.stringify(agentReplay.json));
      assert.equal(agentReplay.json.already_undone, true);
      assert.equal(agentReplay.json.merge_id, mergeId);
    });

    it('6. B1: executes full custom-object merge + undo round-trip including post-merge edit 409 conflict and force:true restore', async () => {
      const orgId = await provisionOrg('custom_merge_undo');

      const customPack = {
        ...pack,
        resources: {
          ...pack.resources,
          objects: [
            ...pack.resources.objects,
            {
              slug: 'partner_program',
              singular_name: 'Partner Program',
              plural_name: 'Partner Programs',
              kind: 'custom',
              fields: [
                { slug: 'partner_code', label: 'Partner Code', field_type: 'text', is_unique: true },
                { slug: 'region', label: 'Region', field_type: 'text' },
              ],
            },
          ],
          lists: [
            { slug: 'partner_list', name: 'Partner List', target_object: 'partner_program' },
          ],
        },
      };
      assert.equal((await api('PUT', '/v1/config', { pack: customPack, dryRun: false }, orgId)).status, 200);

      const w = (
        await api(
          'POST',
          '/v1/objects/partner_program/records',
          { display_name: 'EMEA Gold Winner', values_json: { partner_code: 'PG-WIN-01', region: 'EMEA' } },
          orgId,
        )
      ).json.record;
      const l = (
        await api(
          'POST',
          '/v1/objects/partner_program/records',
          { display_name: 'EMEA Silver Loser', values_json: { partner_code: 'PG-LOS-02', region: 'DACH' } },
          orgId,
        )
      ).json.record;

      const lActivity = (
        await api(
          'POST',
          '/v1/activities',
          { object_slug: 'partner_program', record_id: l.id, kind: 'note', summary: 'Partner onboarding call' },
          orgId,
        )
      ).json.activity;
      assert.equal(
        (await api('POST', '/v1/lists/partner_list/entries', { record_id: l.id }, orgId)).status,
        201,
      );

      // 1) Clean merge -> immediate undo round-trip (proves $3::timestamptz no longer crashes PG on custom objects!)
      const m1 = await api(
        'POST',
        '/v1/objects/partner_program/merge',
        {
          winner_id: w.id,
          loser_id: l.id,
          reason: 'Consolidate duplicate partner record',
          winning_fields: { display_name: 'EMEA Consolidated', values_json: { partner_code: 'PG-WIN-01', region: 'EMEA-All' } },
        },
        orgId,
      );
      assert.equal(m1.status, 200, JSON.stringify(m1.json));
      const u1 = await api('POST', `/v1/records/merges/${m1.json.merge_id}/undo`, {}, orgId);
      assert.equal(u1.status, 200, JSON.stringify(u1.json));
      assert.equal(u1.json.status, 'undone');
      assert.equal(u1.json.restored_counts.activities, 1);
      assert.equal(u1.json.restored_counts.list_entries, 1);

      const wAfterU1 = (await api('GET', `/v1/objects/partner_program/records/${w.id}`, undefined, orgId)).json.record;
      const lAfterU1 = (await api('GET', `/v1/objects/partner_program/records/${l.id}`, undefined, orgId)).json.record;
      assert.equal(wAfterU1.display_name, 'EMEA Gold Winner');
      assert.equal(lAfterU1.display_name, 'EMEA Silver Loser');
      assert.equal(lAfterU1.values_json.partner_code, 'PG-LOS-02');

      await withOrgTx(appPool, orgId, async (client) => {
        const act = (await client.query(`SELECT record_id FROM public.crm_activities WHERE id = $1`, [lActivity.id])).rows[0];
        assert.equal(act.record_id, l.id);
        const uniq = (await client.query(`SELECT norm_value FROM public.crm_field_unique WHERE record_id = $1`, [l.id])).rows;
        assert.ok(uniq.some((r) => r.norm_value === 'pg-los-02'), 'loser crm_field_unique row must be restored');
      });

      // 2) Merge again -> edit winner post-merge -> 409 MERGE_UNDO_CONFLICT -> force:true restores both cleanly
      const m2 = await api(
        'POST',
        '/v1/objects/partner_program/merge',
        { winner_id: w.id, loser_id: l.id, reason: 'Second consolidation' },
        orgId,
      );
      assert.equal(m2.status, 200, JSON.stringify(m2.json));
      const editW = await api(
        'PATCH',
        `/v1/objects/partner_program/records/${w.id}`,
        { display_name: 'EMEA Gold Edited Post-Merge' },
        orgId,
      );
      assert.equal(editW.status, 200, JSON.stringify(editW.json));

      const conflictRes = await api('POST', `/v1/records/merges/${m2.json.merge_id}/undo`, {}, orgId);
      assert.equal(conflictRes.status, 409, JSON.stringify(conflictRes.json));
      assert.equal(conflictRes.json.error.code, 'MERGE_UNDO_CONFLICT');

      const forceRes = await api(
        'POST',
        `/v1/records/merges/${m2.json.merge_id}/undo`,
        { force: true, reason: 'Force restore custom partner object' },
        orgId,
      );
      assert.equal(forceRes.status, 200, JSON.stringify(forceRes.json));
      assert.ok(forceRes.json.conflicts.includes('winner_modified_post_merge_forced'));
      const wRestored = (await api('GET', `/v1/objects/partner_program/records/${w.id}`, undefined, orgId)).json.record;
      assert.equal(wRestored.display_name, 'EMEA Gold Winner');
    });

    it('7. B2 & P1: real PostgresLocalActionLedger (war_local_v1.*) governs agent merge and merge undo end-to-end with replay idempotency', async () => {
      const orgId = await provisionOrg('local_ledger_warrant');

      // Spin up a standalone app instance with NO mock ledger so it instantiates real PostgresLocalActionLedger!
      const standalone = createCrmApp({
        repo,
        mail: new SandboxMailTransport(),
        mailFrom: 'crm@archway.example',
        replyToDomain: 'reply.archway.example',
        replySigningSecret: 'w12c_local_ledger_signing_secret_32bytes_min',
        portalSigningSecret: 'w12c_local_ledger_portal_secret_32bytes_min',
        auth: {
          standaloneToken: APP_TOKEN,
          defaultOrgId: orgId,
          verifyToken: async (token, headers) => {
            if (token === AGENT_TOKEN) {
              return {
                orgId: headers.get('x-archway-org-id') ?? orgId,
                actorId: headers.get('x-archway-actor-id') ?? 'agent_standalone',
                actorKind: 'agent',
                sourceKind: 'agent',
                role: headers.get('x-archway-role') === 'read_only' ? 'read_only' : 'admin',
                teamIds: [],
              };
            }
            return null;
          },
        },
      }).app;

      const localApi = async (method, urlPath, body, opts = {}) => {
        const res = await standalone.fetch(
          new Request(`http://local${urlPath}`, {
            method,
            headers: headersFor(orgId, opts),
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
        );
        const json = await res.json().catch(() => ({}));
        return { status: res.status, json };
      };

      const w = (await localApi('POST', '/v1/objects/company/records', { name: 'Standalone Winner', domain_norm: 'sw.example' })).json.record;
      const l = (await localApi('POST', '/v1/objects/company/records', { name: 'Standalone Loser', domain_norm: 'sl.example' })).json.record;

      // Empty whitespace warrant header rejected 403 INVALID_WARRANT
      const blankMergeWarrant = await localApi(
        'POST',
        '/v1/objects/company/merge',
        { winner_id: w.id, loser_id: l.id, reason: 'Agent dedupe' },
        { token: AGENT_TOKEN, actorId: 'agent_standalone', warrant: '   ' },
      );
      assert.equal(blankMergeWarrant.status, 403);
      assert.equal(blankMergeWarrant.json.error.code, 'INVALID_WARRANT');

      // P1: Agent POST /v1/objects/company/merge without warrant -> 403 pending_approval in crm_local_warrants
      const mergePending = await localApi(
        'POST',
        '/v1/objects/company/merge',
        { winner_id: w.id, loser_id: l.id, reason: 'Agent dedupe' },
        { token: AGENT_TOKEN, actorId: 'agent_standalone' },
      );
      assert.equal(mergePending.status, 403, JSON.stringify(mergePending.json));
      assert.equal(mergePending.json.governed, 'pending_approval');
      assert.ok(mergePending.json.actionId.startsWith('act_local_'));

      // Human admin approves local warrant -> mints real war_local_v1.* token
      const approveMerge = await localApi(
        'POST',
        `/v1/warrants/${encodeURIComponent(mergePending.json.actionId)}/approve`,
        {},
        { actorId: 'usr_founder', role: 'admin' },
      );
      assert.equal(approveMerge.status, 200, JSON.stringify(approveMerge.json));
      const mergeLocalToken = approveMerge.json.warrant_token;
      assert.ok(mergeLocalToken.startsWith('war_local_v1.'), `Expected war_local_v1 token, got ${mergeLocalToken}`);

      // Agent executes POST /v1/objects/company/merge with real war_local_v1.* token -> 200!
      const mergeOk = await localApi(
        'POST',
        '/v1/objects/company/merge',
        { winner_id: w.id, loser_id: l.id, reason: 'Agent dedupe' },
        { token: AGENT_TOKEN, actorId: 'agent_standalone', warrant: mergeLocalToken },
      );
      assert.equal(mergeOk.status, 200, JSON.stringify(mergeOk.json));
      const mergeId = mergeOk.json.merge_id;
      assert.ok(mergeId);

      // B2: Agent POST /v1/records/merges/:id/undo without warrant -> 403 pending_approval in crm_local_warrants
      const undoPending = await localApi(
        'POST',
        `/v1/records/merges/${mergeId}/undo`,
        { reason: 'Agent rollback via local ledger' },
        { token: AGENT_TOKEN, actorId: 'agent_standalone' },
      );
      assert.equal(undoPending.status, 403, JSON.stringify(undoPending.json));
      assert.equal(undoPending.json.governed, 'pending_approval');
      assert.ok(undoPending.json.actionId.startsWith('act_local_'));

      // Human admin approves local undo warrant -> mints real war_local_v1.* token
      const approveUndo = await localApi(
        'POST',
        `/v1/warrants/${encodeURIComponent(undoPending.json.actionId)}/approve`,
        {},
        { actorId: 'usr_founder', role: 'admin' },
      );
      assert.equal(approveUndo.status, 200, JSON.stringify(approveUndo.json));
      const undoLocalToken = approveUndo.json.warrant_token;
      assert.ok(undoLocalToken.startsWith('war_local_v1.'));

      // Agent executes undo with real war_local_v1.* token -> 200!
      const undoOk = await localApi(
        'POST',
        `/v1/records/merges/${mergeId}/undo`,
        { reason: 'Agent rollback via local ledger' },
        { token: AGENT_TOKEN, actorId: 'agent_standalone', warrant: undoLocalToken },
      );
      assert.equal(undoOk.status, 200, JSON.stringify(undoOk.json));
      assert.equal(undoOk.json.status, 'undone');
      assert.equal(undoOk.json.already_undone, false);

      // Exact replay with the SAME consumed war_local_v1.* token + identical payload -> 200 idempotent replay!
      const undoReplay = await localApi(
        'POST',
        `/v1/records/merges/${mergeId}/undo`,
        { reason: 'Agent rollback via local ledger' },
        { token: AGENT_TOKEN, actorId: 'agent_standalone', warrant: undoLocalToken },
      );
      assert.equal(undoReplay.status, 200, JSON.stringify(undoReplay.json));
      assert.equal(undoReplay.json.already_undone, true);
      assert.equal(undoReplay.json.merge_id, mergeId);

      // Replay with tampered payload (different input digest) MUST still fail closed 403 INVALID_WARRANT!
      const undoTamperedReplay = await localApi(
        'POST',
        `/v1/records/merges/${mergeId}/undo`,
        { reason: 'Tampered reason', force: true },
        { token: AGENT_TOKEN, actorId: 'agent_standalone', warrant: undoLocalToken },
      );
      assert.equal(undoTamperedReplay.status, 403, JSON.stringify(undoTamperedReplay.json));
      assert.equal(undoTamperedReplay.json.error.code, 'INVALID_WARRANT');
    });

    it('8. B3: prevents hidden_fields leaks in merge history labels/repointed_json, honors admin-assigned RBAC policies, blocks hidden-field list sort oracles, and masks hidden relationship_score', async () => {
      const orgId = await provisionOrg('rbac_hidden_b3');

      const customPack = {
        ...pack,
        resources: {
          ...pack.resources,
          objects: [
            ...pack.resources.objects,
            {
              slug: 'secret_asset',
              singular_name: 'Secret Asset',
              plural_name: 'Secret Assets',
              kind: 'custom',
              fields: [
                { slug: 'serial_code', label: 'Serial Code', field_type: 'text', is_unique: true },
              ],
            },
          ],
          lists: [
            { slug: 'hidden_people_list', name: 'Hidden People List', target_object: 'person' },
            { slug: 'hidden_co_list', name: 'Hidden Companies List', target_object: 'company' },
          ],
        },
      };
      assert.equal((await api('PUT', '/v1/config', { pack: customPack, dryRun: false }, orgId)).status, 200);

      // Policy 1: Rep with hidden identifying/email/relationship_score/arr_cents/custom fields
      assert.equal(
        (
          await api(
            'POST',
            '/v1/rbac/policies',
            {
              slug: 'masked_rep_b3',
              name: 'Masked Rep B3',
              base_role: 'rep',
              assigned_actor_ids_json: ['usr_masked_rep'],
              rules_json: {
                person: {
                  object_access: { read: true, create: false, update: false, delete: false },
                  row_scope: 'all',
                  hidden_fields: ['first_name', 'last_name', 'primary_email_norm', 'emails_json', 'relationship_score'],
                  readonly_fields: [],
                },
                company: {
                  object_access: { read: true, create: false, update: false, delete: false },
                  row_scope: 'all',
                  hidden_fields: ['name', 'domain_norm', 'arr_cents'],
                  readonly_fields: [],
                },
                secret_asset: {
                  object_access: { read: true, create: false, update: false, delete: false },
                  row_scope: 'all',
                  hidden_fields: ['display_name', 'serial_code'],
                  readonly_fields: [],
                },
              },
            },
            orgId,
          )
        ).status,
        201,
      );

      // Policy 2: Admin-assigned policy hiding company entirely and masking person email
      assert.equal(
        (
          await api(
            'POST',
            '/v1/rbac/policies',
            {
              slug: 'restricted_admin_b3',
              name: 'Restricted Admin B3',
              base_role: 'admin',
              assigned_actor_ids_json: ['usr_restricted_admin'],
              rules_json: {
                company: {
                  object_access: { read: false, create: false, update: false, delete: false },
                  row_scope: 'all',
                  hidden_fields: [],
                  readonly_fields: [],
                },
                person: {
                  object_access: { read: true, create: true, update: true, delete: true },
                  row_scope: 'all',
                  hidden_fields: ['primary_email_norm', 'emails_json'],
                  readonly_fields: [],
                },
              },
            },
            orgId,
          )
        ).status,
        201,
      );

      // Create & merge person, company, and secret_asset records
      const pWin = (
        await api(
          'POST',
          '/v1/objects/person/records',
          {
            first_name: 'SecretWinnerFirst',
            last_name: 'SecretWinnerLast',
            primary_email_norm: 'secret.win@hidden.example',
            emails_json: ['secret.win@hidden.example', 'shared.dup@hidden.example'],
          },
          orgId,
        )
      ).json.record;
      const pLose = (
        await api(
          'POST',
          '/v1/objects/person/records',
          {
            first_name: 'SecretLoserFirst',
            last_name: 'SecretLoserLast',
            primary_email_norm: 'secret.lose@hidden.example',
            emails_json: ['secret.lose@hidden.example', 'shared.dup@hidden.example'],
          },
          orgId,
        )
      ).json.record;
      assert.equal((await api('POST', '/v1/objects/person/merge', { winner_id: pWin.id, loser_id: pLose.id }, orgId)).status, 200);

      const cWin = (await api('POST', '/v1/objects/company/records', { name: 'Confidential Alpha', domain_norm: 'alpha-secret.example', arr_cents: 900_000 }, orgId)).json.record;
      const cLose = (await api('POST', '/v1/objects/company/records', { name: 'Confidential Beta', domain_norm: 'beta-secret.example', arr_cents: 100_000 }, orgId)).json.record;
      assert.equal((await api('POST', '/v1/objects/company/merge', { winner_id: cWin.id, loser_id: cLose.id }, orgId)).status, 200);

      const sWin = (await api('POST', '/v1/objects/secret_asset/records', { display_name: 'Vault Key A', values_json: { serial_code: 'SN-TOPSECRET-001' } }, orgId)).json.record;
      const sLose = (await api('POST', '/v1/objects/secret_asset/records', { display_name: 'Vault Key B', values_json: { serial_code: 'SN-TOPSECRET-002' } }, orgId)).json.record;
      assert.equal((await api('POST', '/v1/objects/secret_asset/merge', { winner_id: sWin.id, loser_id: sLose.id }, orgId)).status, 200);

      // Sub-fix 1 & 2: Person merge labels & repointed_json redact ALL hidden names and emails
      const personHist = await api('GET', '/v1/records/merges?object_slug=person', undefined, orgId, {
        role: 'rep',
        actorId: 'usr_masked_rep',
      });
      assert.equal(personHist.status, 200, JSON.stringify(personHist.json));
      assert.equal(personHist.json.merges.length, 1);
      const pm = personHist.json.merges[0];
      const pmRaw = JSON.stringify(pm);
      assert.doesNotMatch(pmRaw, /SecretWinnerFirst|SecretLoserFirst|secret\.win@hidden\.example|secret\.lose@hidden\.example|shared\.dup@hidden\.example/);
      assert.match(pm.winner_label, /^Record [0-9a-f]{8}$/i);
      assert.match(pm.loser_label, /^Record [0-9a-f]{8}$/i);
      assert.ok(Array.isArray(pm.repointed_json.moved_email_identities));
      for (const item of pm.repointed_json.moved_email_identities) {
        assert.equal(item.email_norm, '[redacted]');
      }
      for (const item of pm.repointed_json.deleted_duplicate_email_identities) {
        assert.equal(item.email_norm, '[redacted]');
      }
      for (const item of pm.repointed_json.added_winner_email_identities) {
        assert.equal(item, '[redacted]');
      }

      // Sub-fix 1: Company merge labels redact hidden name & domain_norm
      const coHist = await api('GET', '/v1/records/merges?object_slug=company', undefined, orgId, {
        role: 'rep',
        actorId: 'usr_masked_rep',
      });
      assert.equal(coHist.status, 200);
      const cmRaw = JSON.stringify(coHist.json.merges[0]);
      assert.doesNotMatch(cmRaw, /Confidential Alpha|Confidential Beta|alpha-secret\.example|beta-secret\.example/);
      assert.match(coHist.json.merges[0].winner_label, /^Record [0-9a-f]{8}$/i);

      // Sub-fix 1 & 2: Custom object merge labels & deleted_field_unique_rows redact display_name & norm_value
      const customHist = await api('GET', '/v1/records/merges?object_slug=secret_asset', undefined, orgId, {
        role: 'rep',
        actorId: 'usr_masked_rep',
      });
      assert.equal(customHist.status, 200);
      const sm = customHist.json.merges[0];
      const smRaw = JSON.stringify(sm);
      assert.doesNotMatch(smRaw, /Vault Key A|Vault Key B|sn-topsecret-001|sn-topsecret-002/i);
      assert.match(sm.winner_label, /^Record [0-9a-f]{8}$/i);
      assert.equal(sm.repointed_json.deleted_field_unique_rows.length, 1);
      assert.equal(sm.repointed_json.deleted_field_unique_rows[0].norm_value, '[redacted]');

      // Sub-fix 3: Admin-assigned RBAC policy enforced on org-wide GET /v1/records/merges (no admin bypass!)
      const restrictedAdminHist = await api('GET', '/v1/records/merges', undefined, orgId, {
        role: 'admin',
        actorId: 'usr_restricted_admin',
      });
      assert.equal(restrictedAdminHist.status, 200, JSON.stringify(restrictedAdminHist.json));
      assert.ok(
        !restrictedAdminHist.json.merges.some((m) => m.object_slug === 'company'),
        'Admin with company read:false policy must NOT see company merges',
      );
      const adminPersonMerge = restrictedAdminHist.json.merges.find((m) => m.object_slug === 'person');
      assert.ok(adminPersonMerge);
      assert.doesNotMatch(JSON.stringify(adminPersonMerge), /secret\.win@hidden\.example|secret\.lose@hidden\.example/);

      // Sub-fix 4 & 5: List entries block hidden-field sort_by oracle with 403 RBAC_FIELD_FORBIDDEN AND mask relationship_score!
      assert.equal((await api('POST', '/v1/lists/hidden_people_list/entries', { record_id: pWin.id }, orgId)).status, 201);
      assert.equal((await api('POST', '/v1/lists/hidden_co_list/entries', { record_id: cWin.id }, orgId)).status, 201);
      await withOrgTx(appPool, orgId, async (client) => {
        await client.query(
          `INSERT INTO public.crm_relationship_scores (org_id, object_slug, record_id, score, tier, touch_count)
           VALUES ($1, 'person', $2, 91, 'very_strong', 12)`,
          [orgId, pWin.id],
        );
      });

      for (const [listSlug, sortField] of [
        ['hidden_co_list', 'arr_cents'],
        ['hidden_co_list', 'name'],
        ['hidden_people_list', 'primary_email_norm'],
        ['hidden_people_list', 'relationship_score'],
        ['hidden_people_list', 'score'],
      ]) {
        const sortProbe = await api(
          'GET',
          `/v1/lists/${listSlug}/entries?sort_by=${encodeURIComponent(sortField)}`,
          undefined,
          orgId,
          { role: 'rep', actorId: 'usr_masked_rep' },
        );
        assert.equal(sortProbe.status, 403, `Expected 403 for hidden sort_by=${sortField} on ${listSlug}`);
        assert.equal(sortProbe.json.error.code, 'RBAC_FIELD_FORBIDDEN');
      }

      const maskedListRes = await api('GET', '/v1/lists/hidden_people_list/entries', undefined, orgId, {
        role: 'rep',
        actorId: 'usr_masked_rep',
      });
      assert.equal(maskedListRes.status, 200, JSON.stringify(maskedListRes.json));
      assert.equal(maskedListRes.json.entries.length, 1);
      const maskedEntry = maskedListRes.json.entries[0];
      assert.equal('relationship_score' in maskedEntry, false, 'Hidden relationship_score must not be copied back onto masked entry');
      assert.equal('score' in maskedEntry, false, 'Score alias must not leak hidden relationship_score');
      assert.equal('relationship_tier' in maskedEntry, false, 'relationship_tier must not leak hidden relationship_score');
      assert.equal('tier' in maskedEntry, false, 'tier must not leak hidden relationship_score');
      assert.equal('primary_email_norm' in maskedEntry, false);
    });

    it('9. B4: denies undo with 403 RBAC_OBJECT_FORBIDDEN when owned-scope survivor was reassigned to another rep, even with force:true', async () => {
      const orgId = await provisionOrg('rbac_reassigned_b4');

      assert.equal(
        (
          await api(
            'POST',
            '/v1/rbac/policies',
            {
              slug: 'owned_rep_a_b4',
              name: 'Owned Rep A',
              base_role: 'rep',
              assigned_actor_ids_json: ['usr_rep_a'],
              rules_json: {
                company: {
                  object_access: { read: true, create: true, update: true, delete: true },
                  row_scope: 'owned',
                  hidden_fields: [],
                  readonly_fields: [],
                },
              },
            },
            orgId,
          )
        ).status,
        201,
      );

      const w = (await api('POST', '/v1/objects/company/records', { name: 'RepA Winner', domain_norm: 'repa-w.example', owner_id: 'usr_rep_a' }, orgId)).json.record;
      const l = (await api('POST', '/v1/objects/company/records', { name: 'RepA Loser', domain_norm: 'repa-l.example', owner_id: 'usr_rep_a' }, orgId)).json.record;

      // Rep A merges their own two companies
      const mergeRes = await api(
        'POST',
        '/v1/objects/company/merge',
        { winner_id: w.id, loser_id: l.id },
        orgId,
        { role: 'rep', actorId: 'usr_rep_a' },
      );
      assert.equal(mergeRes.status, 200, JSON.stringify(mergeRes.json));
      const mergeId = mergeRes.json.merge_id;

      // Admin reassigns the survivor to usr_rep_b
      const reassign = await api(
        'PATCH',
        `/v1/objects/company/records/${w.id}`,
        { owner_id: 'usr_rep_b' },
        orgId,
      );
      assert.equal(reassign.status, 200);

      // Rep A attempts to undo WITHOUT force and WITH force:true -> BOTH MUST fail 403 RBAC_OBJECT_FORBIDDEN!
      for (const body of [{}, { force: true }]) {
        const denied = await api('POST', `/v1/records/merges/${mergeId}/undo`, body, orgId, {
          role: 'rep',
          actorId: 'usr_rep_a',
        });
        assert.equal(denied.status, 403, JSON.stringify(denied.json));
        assert.equal(denied.json.error.code, 'RBAC_OBJECT_FORBIDDEN');
      }

      // Confirm survivor stayed assigned to usr_rep_b and loser stayed archived
      await withOrgTx(appPool, orgId, async (client) => {
        const wRow = (await client.query(`SELECT owner_id, archived_at FROM public.crm_companies WHERE id = $1`, [w.id])).rows[0];
        const lRow = (await client.query(`SELECT archived_at FROM public.crm_companies WHERE id = $1`, [l.id])).rows[0];
        assert.equal(wRow.owner_id, 'usr_rep_b');
        assert.equal(wRow.archived_at, null);
        assert.ok(lRow.archived_at !== null);
      });
    });

    it('10. B5: keeps email-less loser withdrawn after winner withdrawal+undo, stops active cadences & expires outbound proposals when withdrawn loser merges into granted winner, and blocks chained-merge undo even with force:true', async () => {
      const orgId = await provisionOrg('consent_chain_b5');

      // 10a. Email-less (phone-only) loser + post-merge winner withdrawal -> undo MUST keep loser consent_state='withdrawn'
      const pWin = (
        await api(
          'POST',
          '/v1/objects/person/records',
          {
            first_name: 'Maya',
            last_name: 'Lin',
            primary_email_norm: 'maya@studio.example',
            consent_state: 'granted',
          },
          orgId,
        )
      ).json.record;
      const phoneOnlyLoser = (
        await api(
          'POST',
          '/v1/objects/person/records',
          {
            first_name: 'Maya',
            last_name: 'PhoneOnly',
            phones_json: [{ label: 'Mobile', value: '+1 212 555 0144' }],
            consent_state: 'granted',
          },
          orgId,
        )
      ).json.record;

      const mPhone = await api('POST', '/v1/objects/person/merge', { winner_id: pWin.id, loser_id: phoneOnlyLoser.id }, orgId);
      assert.equal(mPhone.status, 200, JSON.stringify(mPhone.json));

      // Post-merge: merged survivor withdraws consent
      const withdrawRes = await api(
        'PATCH',
        `/v1/objects/person/records/${pWin.id}`,
        { consent_state: 'withdrawn' },
        orgId,
      );
      assert.equal(withdrawRes.status, 200, JSON.stringify(withdrawRes.json));

      // Force undo: BOTH winner AND email-less loser MUST remain 'withdrawn'
      const undoPhone = await api('POST', `/v1/records/merges/${mPhone.json.merge_id}/undo`, { force: true }, orgId);
      assert.equal(undoPhone.status, 200, JSON.stringify(undoPhone.json));
      await withOrgTx(appPool, orgId, async (client) => {
        const wRow = (await client.query(`SELECT consent_state FROM public.crm_people WHERE id = $1`, [pWin.id])).rows[0];
        const lRow = (await client.query(`SELECT consent_state, archived_at FROM public.crm_people WHERE id = $1`, [phoneOnlyLoser.id])).rows[0];
        assert.equal(wRow.consent_state, 'withdrawn');
        assert.equal(lRow.consent_state, 'withdrawn', 'Email-less loser must NEVER revert to granted when merged survivor withdrew consent');
        assert.equal(lRow.archived_at, null);
      });

      // 10b. Withdrawn loser merging into granted winner stops active cadence run and expires pending outbound proposal
      const grantedWinner = (
        await api(
          'POST',
          '/v1/objects/person/records',
          {
            first_name: 'Alan',
            last_name: 'Turing',
            primary_email_norm: 'alan@bletchley.example',
            consent_state: 'granted',
          },
          orgId,
        )
      ).json.record;
      const withdrawnLoser = (
        await api(
          'POST',
          '/v1/objects/person/records',
          {
            first_name: 'Alan',
            last_name: 'T. OptOut',
            primary_email_norm: 'alan.optout@bletchley.example',
            consent_state: 'withdrawn',
          },
          orgId,
        )
      ).json.record;

      let cadenceRunId;
      let proposalId;
      await withOrgTx(appPool, orgId, async (client) => {
        const mb = (
          await client.query(
            `INSERT INTO public.crm_mailboxes (org_id, owner_id, email_address, provider, status)
             VALUES ($1, 'usr_founder', 'founder@archway.example', 'gmail', 'active')
             RETURNING id`,
            [orgId],
          )
        ).rows[0];
        cadenceRunId = (
          await client.query(
            `INSERT INTO public.crm_cadence_runs (org_id, cadence_slug, mailbox_id, person_id, status, started_by)
             VALUES ($1, 'outbound_q2', $2, $3, 'active', 'usr_founder')
             RETURNING id`,
            [orgId, mb.id, grantedWinner.id],
          )
        ).rows[0].id;
        proposalId = (
          await client.query(
            `INSERT INTO public.crm_agent_proposals
               (org_id, kind, intent, status, risk, object_slug, record_id, person_id, headline, rationale, payload_json, created_by)
             VALUES ($1, 'cadence_send', 'outbound_cadence_step', 'pending', 'standard', 'person', $2, $2, 'Follow up email', 'Scheduled step 1', $3::jsonb, 'agent_sdr')
             RETURNING id`,
            [orgId, grantedWinner.id, JSON.stringify({ from_email: 'founder@archway.example' })],
          )
        ).rows[0].id;
      });

      const mergeWithdrawn = await api(
        'POST',
        '/v1/objects/person/merge',
        { winner_id: grantedWinner.id, loser_id: withdrawnLoser.id },
        orgId,
      );
      assert.equal(mergeWithdrawn.status, 200, JSON.stringify(mergeWithdrawn.json));

      await withOrgTx(appPool, orgId, async (client) => {
        const pRow = (await client.query(`SELECT consent_state FROM public.crm_people WHERE id = $1`, [grantedWinner.id])).rows[0];
        const cRow = (await client.query(`SELECT status, stopped_reason FROM public.crm_cadence_runs WHERE id = $1`, [cadenceRunId])).rows[0];
        const propRow = (await client.query(`SELECT status FROM public.crm_agent_proposals WHERE id = $1`, [proposalId])).rows[0];
        assert.equal(pRow.consent_state, 'withdrawn');
        assert.equal(cRow.status, 'stopped_consent', 'Active cadence run on winner must be stopped_consent on withdrawn-loser merge');
        assert.equal(propRow.status, 'expired', 'Pending outbound proposal on winner must be expired on withdrawn-loser merge');
      });

      // 10c. Chained merge B -> A -> C rejects undo(B -> A, { force: true }) with 409 MERGE_UNDO_CONFLICT
      const coA = (await api('POST', '/v1/objects/company/records', { name: 'Chain A', domain_norm: 'chain-a.example' }, orgId)).json.record;
      const coB = (await api('POST', '/v1/objects/company/records', { name: 'Chain B', domain_norm: 'chain-b.example' }, orgId)).json.record;
      const coC = (await api('POST', '/v1/objects/company/records', { name: 'Chain C', domain_norm: 'chain-c.example' }, orgId)).json.record;

      const mBA = await api('POST', '/v1/objects/company/merge', { winner_id: coA.id, loser_id: coB.id }, orgId);
      assert.equal(mBA.status, 200);
      const mAC = await api('POST', '/v1/objects/company/merge', { winner_id: coC.id, loser_id: coA.id }, orgId);
      assert.equal(mAC.status, 200);

      // Undoing B -> A while A is archived into C MUST fail 409 EVEN WITH force: true
      const chainBlocked = await api(
        'POST',
        `/v1/records/merges/${mBA.json.merge_id}/undo`,
        { force: true },
        orgId,
      );
      assert.equal(chainBlocked.status, 409, JSON.stringify(chainBlocked.json));
      assert.equal(chainBlocked.json.error.code, 'MERGE_UNDO_CONFLICT');
      assert.match(chainBlocked.json.error.message, /archived or merged/i);

      // Undoing the later merge A -> C first unarchives A, then undoing B -> A succeeds cleanly!
      const undoAC = await api('POST', `/v1/records/merges/${mAC.json.merge_id}/undo`, {}, orgId);
      assert.equal(undoAC.status, 200, JSON.stringify(undoAC.json));
      const undoBA = await api('POST', `/v1/records/merges/${mBA.json.merge_id}/undo`, { force: true }, orgId);
      assert.equal(undoBA.status, 200, JSON.stringify(undoBA.json));
    });

    it('11. P4, P5 & P6: sorts currency {amount_cents,currency} and scalar values accurately, preserves immutable origin_bucket on merge custom_fields, and excludes archived targets from list entry_count', async () => {
      const orgId = await provisionOrg('polish_p4_p5_p6');

      const listPack = {
        ...pack,
        resources: {
          ...pack.resources,
          lists: [{ slug: 'budget_accounts', name: 'Budget Accounts', target_object: 'company' }],
        },
      };
      assert.equal((await api('PUT', '/v1/config', { pack: listPack, dryRun: false }, orgId)).status, 200);
      assert.equal(
        (
          await api(
            'PATCH',
            '/v1/lists/budget_accounts/attributes',
            { attributes_schema: [{ slug: 'budget', label: 'Budget', type: 'currency', currency: 'USD' }] },
            orgId,
          )
        ).status,
        200,
      );

      const cLow = (await api('POST', '/v1/objects/company/records', { name: 'Low Co', domain_norm: 'low-p4.example' }, orgId)).json.record;
      const cMid = (await api('POST', '/v1/objects/company/records', { name: 'Mid Co', domain_norm: 'mid-p4.example' }, orgId)).json.record;
      const cHigh = (await api('POST', '/v1/objects/company/records', { name: 'High Co', domain_norm: 'high-p4.example' }, orgId)).json.record;

      for (const rec of [cLow, cMid, cHigh]) {
        assert.equal((await api('POST', '/v1/lists/budget_accounts/entries', { record_id: rec.id }, orgId)).status, 201);
      }
      assert.equal(
        (await api('PATCH', `/v1/lists/budget_accounts/entries/${cLow.id}`, { entry_values: { budget: { amount_cents: 250_000, currency: 'USD' } } }, orgId)).status,
        200,
      );
      assert.equal(
        (await api('PATCH', `/v1/lists/budget_accounts/entries/${cMid.id}`, { entry_values: { budget: 5000 } }, orgId)).status,
        200,
      );
      assert.equal(
        (await api('PATCH', `/v1/lists/budget_accounts/entries/${cHigh.id}`, { entry_values: { budget: { amount_cents: 750_000, currency: 'USD' } } }, orgId)).status,
        200,
      );

      // P4: currency object + scalar sorting
      const descRes = await api('GET', '/v1/lists/budget_accounts/entries?sort_by=budget&sort_dir=desc', undefined, orgId);
      assert.equal(descRes.status, 200);
      assert.deepEqual(
        descRes.json.entries.map((e) => e.record_id),
        [cHigh.id, cMid.id, cLow.id],
      );
      const ascRes = await api('GET', '/v1/lists/budget_accounts/entries?sort_by=budget&sort_dir=asc', undefined, orgId);
      assert.equal(ascRes.status, 200);
      assert.deepEqual(
        ascRes.json.entries.map((e) => e.record_id),
        [cLow.id, cMid.id, cHigh.id],
      );

      // P6: archiving one company excludes it from getListWithSchema entry_count
      const beforeArchive = await api('GET', '/v1/lists/budget_accounts', undefined, orgId);
      assert.equal(beforeArchive.status, 200);
      assert.equal(beforeArchive.json.list.entry_count, 3);

      assert.equal((await api('DELETE', `/v1/objects/company/records/${cLow.id}`, undefined, orgId)).status, 200);
      const afterArchive = await api('GET', '/v1/lists/budget_accounts', undefined, orgId);
      assert.equal(afterArchive.status, 200);
      assert.equal(afterArchive.json.list.entry_count, 2, 'Archived target records must be excluded from list entry_count');

      // P5: merging with winning_fields.custom_fields preserves immutable origin_bucket, origin_captured_at, first_seen_at
      const origWin = (
        await api(
          'POST',
          '/v1/objects/company/records',
          {
            name: 'Origin Winner',
            domain_norm: 'origin-w.example',
            custom_fields: {
              origin_bucket: 'website_form',
              origin_captured_at: '2026-01-10T00:00:00.000Z',
              first_seen_at: '2026-01-10T00:00:00.000Z',
              segment: 'mid_market',
            },
          },
          orgId,
        )
      ).json.record;
      const origLose = (
        await api(
          'POST',
          '/v1/objects/company/records',
          { name: 'Origin Loser', domain_norm: 'origin-l.example' },
          orgId,
        )
      ).json.record;

      const origMerge = await api(
        'POST',
        '/v1/objects/company/merge',
        {
          winner_id: origWin.id,
          loser_id: origLose.id,
          winning_fields: {
            custom_fields: {
              segment: 'enterprise',
              origin_bucket: 'other',
            },
          },
        },
        orgId,
      );
      assert.equal(origMerge.status, 200, JSON.stringify(origMerge.json));
      const fetchedWin = (await api('GET', `/v1/objects/company/records/${origWin.id}`, undefined, orgId)).json.record;
      assert.equal(fetchedWin.custom_fields.origin_bucket, 'website_form', 'Immutable origin_bucket must be preserved across merge custom_fields');
      assert.equal(fetchedWin.custom_fields.origin_captured_at, '2026-01-10T00:00:00.000Z');
      assert.equal(fetchedWin.custom_fields.first_seen_at, '2026-01-10T00:00:00.000Z');
      assert.equal(fetchedWin.custom_fields.segment, 'enterprise');
    });
  },
);
