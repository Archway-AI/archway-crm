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
  },
);
