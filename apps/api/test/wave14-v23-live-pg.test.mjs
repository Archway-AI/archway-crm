import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  CrmV23Repository,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 14 Live Postgres 18 FORCE RLS E2E: v2.3.0 Dual-Mode KB/Skills, User Memory, 3-Channel Governance, Soft Delete Restore, Capture Policies, Outbound MCP, Validation Rules & Formulas, Held Playbooks, Meeting Prep, and 74-Tool MCP', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;
  let v23;

  const ORG_A = 'org_wave14_alpha';
  const ORG_B = 'org_wave14_beta';
  const TOKEN = 'wave14_live_token';

  const authHeaders = (orgId = ORG_A, actorId = 'admin_a', role = 'admin', extra = {}) => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': orgId,
    'x-archway-actor-id': actorId,
    'x-archway-role': role,
    'content-type': 'application/json',
    ...extra,
  });

  before(async () => {
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, {
      appRole: 'crm_app',
      appPassword: 'crm_app_wave14_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave14_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    v23 = new CrmV23Repository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave14_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave14_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: 'wave14_webhook_master_secret_32_bytes_ok',
      vaultMasterKey: 'wave14_vault_master_key_32_bytes_ok_1234',
      portalsBaseUrl: 'https://portals.crm.archwayai.com',
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
    });
    app = created.app;

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    for (const orgId of [ORG_A, ORG_B]) {
      const res = await app.fetch(
        new Request('http://local/v1/config', {
          method: 'PUT',
          headers: authHeaders(orgId),
          body: JSON.stringify({ pack, dryRun: false }),
        }),
      );
      assert.equal(res.status, 200);
    }
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  async function prepRequest(method, path, body, status = 200) {
    const res = await app.request('/v1/' + path, { method, headers: authHeaders(), body: JSON.stringify(body) });
    assert.equal(res.status, status, method + ' ' + path);
    return res.json();
  }

  async function meetingFor(name) {
    const { record } = await prepRequest('POST', 'objects/company/records', { name }, 201);
    const input = { object_slug: 'company', record_id: record.id, title: name };
    return async () => (await prepRequest('POST', 'meetings/prep', input, 201)).prep;
  }

  it('quotes only the document named by each meeting prep citation', async () => {
    const docs = [
      { path: 'knowledge/workspace/freight.md', title: 'OrchardPilot shipping', text: 'Refrigerate freight.' },
      { path: 'knowledge/workspace/billing.md', title: 'OrchardPilot billing', text: 'Net thirty days.' },
    ];
    for (const doc of docs) {
      await prepRequest('PUT', 'filesystem/' + doc.path, { title: doc.title, content_markdown: doc.text });
    }
    const generate = await meetingFor('OrchardPilot');
    const prep = await generate();
    assert.equal(prep.sources.length, docs.length);
    for (const doc of docs) {
      const source = prep.sources.find((s) => s.id === doc.path);
      assert.equal(source.title, doc.title);
      assert.equal(source.excerpt, doc.text);
      assert.ok(prep.brief_markdown.includes(doc.text));
    }
  });

  it('keeps rep corrections through unedited briefs and confines them to the corrected record', async () => {
    const generate = await meetingFor('Redwood');
    const other = await meetingFor('Cypress');
    const original = await generate();
    const correction = 'Confirm the Q2 launch window.';
    await prepRequest('PATCH', 'meetings/prep/' + original.id + '/correction', { correction, section: 'talking_points' });
    assert.ok(!(await other()).brief_markdown.includes(correction));
    for (let i = 1; i <= 4; i++) {
      const prep = await generate();
      assert.ok(prep.brief_markdown.includes(correction), 'missing correction in later brief ' + i);
    }
    const latest = await generate();
    assert.ok(latest.brief_markdown.includes('talking_points: ' + correction));
    assert.ok(!latest.talking_points_json.includes(correction));
  });

  it('keeps the original company and feedback when a booking is reused on another company', async () => {
    const { record: a } = await prepRequest('POST', 'objects/company/records', { name: 'Alder' }, 201);
    const { record: b } = await prepRequest('POST', 'objects/company/records', { name: 'Willow' }, 201);
    const booking = { object_slug: 'company', record_id: a.id, booking_id: crypto.randomUUID() };
    const { prep } = await prepRequest('POST', 'meetings/prep', booking, 201);
    const correction = 'Alder needs a June shipment.';
    await prepRequest('PATCH', 'meetings/prep/' + prep.id + '/correction', { correction });
    const { error } = await prepRequest('POST', 'meetings/prep', { ...booking, record_id: b.id }, 409);
    assert.equal(error.code, 'MEETING_PREP_RECORD_CONFLICT');
    const { prep: again } = await prepRequest('POST', 'meetings/prep', { ...booking, title: 'June order' }, 201);
    assert.equal(again.id, prep.id);
    assert.equal(again.user_corrections_json[0].text, correction);
    assert.ok(again.brief_markdown.includes(correction));
    const { prep: other } = await prepRequest('POST', 'meetings/prep', { object_slug: 'company', record_id: b.id }, 201);
    assert.ok(!other.brief_markdown.includes(correction));
  });

  it('does not move a brief by ID when its object type changes', async () => {
    const actor = { orgId: ORG_A, actorId: 'admin_a', actorKind: 'person', sourceKind: 'ui', role: 'admin' };
    const input = { object_slug: 'deal', record_id: crypto.randomUUID(), title: 'Order', brief_markdown: 'Initial' };
    const { id } = await v23.upsertMeetingPrep(actor, input);
    await assert.rejects(v23.upsertMeetingPrep(actor, { ...input, id, object_slug: 'company' }), {
      status: 409, code: 'MEETING_PREP_RECORD_CONFLICT',
    });
    const updated = await v23.upsertMeetingPrep(actor, { ...input, id, brief_markdown: 'Revised' });
    assert.equal(updated.id, id);
    assert.equal(updated.brief_markdown, 'Revised');
  });

  it('proves all 9 v2.3.0 capabilities end-to-end under live Postgres 18 FORCE RLS', async () => {
    // Seed Company, Person, Deal in ORG_A
    const company = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/company/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              name: 'Timberline Provisions',
              domain_norm: 'timberlineprovisions.com',
              industry: 'Specialty Food',
              arr_cents: 18000000,
              owner_id: 'rep_maya',
            }),
          }),
        )
      ).json()
    ).record;

    const person = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/person/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              first_name: 'Clara',
              last_name: 'Hollis',
              primary_email_norm: 'clara@timberlineprovisions.com',
              title: 'VP Supply Chain',
              company_id: company.id,
              owner_id: 'rep_maya',
            }),
          }),
        )
      ).json()
    ).record;

    const deal = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/deal/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              title: 'Timberline Annual Pallet Contract',
              pipeline_slug: 'wholesale',
              stage_slug: 'proposal',
              amount_cents: 6400000,
              currency: 'USD',
              company_id: company.id,
              primary_person_id: person.id,
              owner_id: 'rep_maya',
            }),
          }),
        )
      ).json()
    ).record;

    // -----------------------------------------------------------------------
    // 1. Dual-Mode Knowledge & Skills Virtual Filesystem
    // -----------------------------------------------------------------------
    const fsList = await (
      await app.fetch(new Request('http://local/v1/filesystem', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.equal(fsList.ok, true);
    assert.equal(fsList.mode, 'standalone');
    assert.ok(fsList.files.some((f) => f.path === 'skills/system/meddicc-qualification.md' && f.read_only === true));

    // Built-in system skills cannot be overwritten
    const roSys = await app.fetch(
      new Request('http://local/v1/filesystem/skills/system/meddicc-qualification.md', {
        method: 'PUT',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ content_markdown: 'overwrite attempt' }),
      }),
    );
    assert.equal(roSys.status, 403);

    // Put workspace file, search it, move it, and verify user-scoped privacy
    const putWs = await app.fetch(
      new Request('http://local/v1/filesystem/knowledge/workspace/icp.md', {
        method: 'PUT',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          title: 'Mid-Market Wholesale ICP',
          tldr: 'Target 50-500 store regional specialty grocers with Net-30 terms.',
          content_markdown: '# Mid-Market Wholesale ICP\n\nFocus on regional specialty grocers ordering 15+ pallets per quarter.',
        }),
      }),
    );
    assert.equal(putWs.status, 200);

    const readWs = await (
      await app.fetch(new Request('http://local/v1/filesystem/knowledge/workspace/icp.md', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.equal(readWs.file.title, 'Mid-Market Wholesale ICP');

    const searchWs = await (
      await app.fetch(new Request('http://local/v1/filesystem?q=grocers', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.ok(searchWs.hits.some((h) => h.ref === 'knowledge/workspace/icp.md'));

    const putUser = await app.fetch(
      new Request('http://local/v1/filesystem/knowledge/user/territory-notes.md', {
        method: 'PUT',
        headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
        body: JSON.stringify({ content_markdown: 'Private Pacific NW notes for Maya.' }),
      }),
    );
    assert.equal(putUser.status, 200);

    const readOtherUser = await app.fetch(
      new Request('http://local/v1/filesystem/knowledge/user/territory-notes.md', {
        headers: authHeaders(ORG_A, 'rep_other', 'rep'),
      }),
    );
    assert.equal(readOtherUser.status, 404);

    const propRes = await app.fetch(
      new Request('http://local/v1/kb/propose', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
        body: JSON.stringify({
          target_ref: 'knowledge/workspace/icp.md',
          rationale: 'Add cold-chain minimum requirement',
          proposed_markdown: 'Cold-chain accounts require 20-pallet minimums.',
        }),
      }),
    );
    assert.equal(propRes.status, 201);
    const propJson = await propRes.json();
    assert.equal(propJson.status, 'draft_saved');

    const moveRes = await app.fetch(
      new Request('http://local/v1/filesystem/knowledge/workspace/icp.md', {
        method: 'PATCH',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ to_path: 'knowledge/workspace/icp-v2.md' }),
      }),
    );
    assert.equal(moveRes.status, 200);

    // Cross-org FORCE RLS on filesystem
    const fsOrgB = await (
      await app.fetch(new Request('http://local/v1/filesystem?scope=workspace', { headers: authHeaders(ORG_B) }))
    ).json();
    assert.equal(fsOrgB.files.length, 0);

    // -----------------------------------------------------------------------
    // 2. Private Per-User Cross-Chat Agent Memory
    // -----------------------------------------------------------------------
    const askPref = await (
      await app.fetch(
        new Request('http://local/v1/agent/ask', {
          method: 'POST',
          headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
          body: JSON.stringify({
            question: 'Always summarize deal risks in three short bullets before suggesting tasks.',
            record_object_slug: 'deal',
            record_id: deal.id,
          }),
        }),
      )
    ).json();
    assert.equal(askPref.ok, true);
    assert.ok(askPref.user_memories_applied >= 1);

    const memMaya = await (
      await app.fetch(new Request('http://local/v1/agent/memory', { headers: authHeaders(ORG_A, 'rep_maya', 'rep') }))
    ).json();
    assert.ok(memMaya.memories.length >= 1);

    const memOther = await (
      await app.fetch(new Request('http://local/v1/agent/memory', { headers: authHeaders(ORG_A, 'rep_other', 'rep') }))
    ).json();
    assert.equal(memOther.memories.length, 0);

    const memOrgB = await (
      await app.fetch(new Request('http://local/v1/agent/memory', { headers: authHeaders(ORG_B) }))
    ).json();
    assert.equal(memOrgB.memories.length, 0);

    // -----------------------------------------------------------------------
    // 3. 3-Channel Governance Policy, Personal Agent Settings, Soft Delete + Restore
    // -----------------------------------------------------------------------
    const polPut = await app.fetch(
      new Request('http://local/v1/governance/policies', {
        method: 'PUT',
        headers: authHeaders(ORG_A, 'admin_a', 'admin', { 'x-archway-channel': 'in_app' }),
        body: JSON.stringify({
          policies: [
            { domain: 'deletion', channel: 'api', level: 'no_one' },
            { domain: 'deletion', channel: 'in_app', level: 'owners_and_admins' },
          ],
        }),
      }),
    );
    assert.equal(polPut.status, 200);

    // Raw API delete is blocked by channel policy
    const delBlocked = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${deal.id}`, {
        method: 'DELETE',
        headers: authHeaders(ORG_A, 'admin_a', 'admin'),
      }),
    );
    assert.equal(delBlocked.status, 403);
    assert.equal((await delBlocked.json()).error.code, 'WORKSPACE_POLICY_DENIED');

    // In-app delete succeeds, appears in Deleted Items, and restores cleanly
    const delOk = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${deal.id}`, {
        method: 'DELETE',
        headers: authHeaders(ORG_A, 'admin_a', 'admin', { 'x-archway-channel': 'in_app' }),
      }),
    );
    assert.equal(delOk.status, 200);

    const deletedList = await (
      await app.fetch(new Request('http://local/v1/deleted-items', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.ok(deletedList.items.some((i) => i.id === deal.id && i.object_slug === 'deal'));

    const deletedOrgB = await (
      await app.fetch(new Request('http://local/v1/deleted-items', { headers: authHeaders(ORG_B) }))
    ).json();
    assert.equal(deletedOrgB.items.length, 0);

    const restoreOk = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${deal.id}/restore`, {
        method: 'POST',
        headers: authHeaders(ORG_A, 'admin_a', 'admin', { 'x-archway-channel': 'in_app' }),
      }),
    );
    assert.equal(restoreOk.status, 200);

    // Personal agent settings keep delete_always_confirms=true invariant
    const settingsRes = await (
      await app.fetch(
        new Request('http://local/v1/agent/settings', {
          method: 'PUT',
          headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
          body: JSON.stringify({ record_edits: 'auto_run', external_calls: 'ask', delete_always_confirms: false }),
        }),
      )
    ).json();
    assert.equal(settingsRes.settings.record_edits, 'auto_run');
    assert.equal(settingsRes.settings.delete_always_confirms, true);

    // -----------------------------------------------------------------------
    // 4. Capture Policies, Plain-English Exclusion Categories & Reversible Quarantine
    // -----------------------------------------------------------------------
    const capPut = await app.fetch(
      new Request('http://local/v1/capture/policy', {
        method: 'PUT',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          mode: 'on_reply',
          exclusion_categories: [
            {
              slug: 'cold_sales_pitches',
              label: 'Cold sales pitches',
              description: 'Unsolicited outbound vendor pitches.',
              applies_to: ['email'],
              enabled: true,
            },
            {
              slug: 'recruiting_spam',
              label: 'Recruiting spam',
              description: 'Third-party staffing agencies.',
              applies_to: ['email'],
              enabled: true,
              keywords: ['staffing agency'],
            },
          ],
        }),
      }),
    );
    assert.equal(capPut.status, 200);
    const capJson = await capPut.json();
    assert.equal(capJson.capture_mode, 'on_reply');
    assert.equal(capJson.exclusion_categories.length, 2);

    const quarantined = await v23.quarantineActivity(
      { orgId: ORG_A, actorId: 'sync-worker', actorKind: 'sync', sourceKind: 'sync', role: 'admin' },
      {
        source_kind: 'email',
        category_slug: 'cold_sales_pitches',
        category_name: 'Cold sales pitches',
        subject: 'Quick 15-min call to boost your pipeline',
        sender_email: 'sdr@coldvendor.io',
        snippet: 'We help companies like yours double pipeline with our agency.',
        payload: { object_slug: 'deal', record_id: deal.id },
        source_ref: 'msg-quarantine-1',
      },
    );
    assert.equal(quarantined.status, 'quarantined');

    const exclListA = await (
      await app.fetch(new Request('http://local/v1/capture/exclusions', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.ok(exclListA.exclusions.some((e) => e.id === quarantined.id));

    const exclListB = await (
      await app.fetch(new Request('http://local/v1/capture/exclusions', { headers: authHeaders(ORG_B) }))
    ).json();
    assert.equal(exclListB.exclusions.length, 0);

    const restoreExcl = await app.fetch(
      new Request(`http://local/v1/capture/exclusions/${quarantined.id}/restore`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
      }),
    );
    assert.equal(restoreExcl.status, 200);

    // -----------------------------------------------------------------------
    // 5. SSRF-Hardened Outbound MCP Connectors
    // -----------------------------------------------------------------------
    const badSsrf = await app.fetch(
      new Request('http://local/v1/connectors/mcp', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          slug: 'bad-local',
          name: 'Localhost',
          endpoint_url: 'http://127.0.0.1:9000/mcp',
          auth_mode: 'none',
        }),
      }),
    );
    assert.equal(badSsrf.status, 422);

    const badEnvRef = await app.fetch(
      new Request('http://local/v1/connectors/mcp', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          slug: 'bad-env',
          name: 'Env Leak',
          endpoint_url: 'https://mcp.example.com/v1',
          auth_mode: 'sealed_vault_ref',
          credential_ref: 'env:OPENAI_API_KEY',
        }),
      }),
    );
    assert.equal(badEnvRef.status, 422);

    const okConn = await app.fetch(
      new Request('http://local/v1/connectors/mcp', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          slug: 'linear-mcp',
          name: 'Linear Workspace',
          endpoint_url: 'https://mcp.linear.app/mcp',
          auth_mode: 'none',
          allow_in_playbooks: true,
          allow_writes: false,
        }),
      }),
    );
    assert.equal(okConn.status, 201);

    const connListB = await (
      await app.fetch(new Request('http://local/v1/connectors/mcp', { headers: authHeaders(ORG_B) }))
    ).json();
    assert.equal(connListB.connectors.length, 0);

    // -----------------------------------------------------------------------
    // 6. Cross-Record Validation Rules & Computed Formula / Rollup Engine
    // -----------------------------------------------------------------------
    const ruleRes = await app.fetch(
      new Request('http://local/v1/validation-rules', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          object_slug: 'deal',
          slug: 'closed_won_requires_next_step',
          name: 'Closed Won requires next step',
          conditions: { stage_slug: ['closed_won'] },
          requirements: {
            required_fields: ['next_step'],
          },
        }),
      }),
    );
    assert.equal(ruleRes.status, 201);

    // Violating the live validation rule returns 422 VALIDATION_RULE_FAILED
    const patchFail = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${deal.id}`, {
        method: 'PATCH',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ stage_slug: 'closed_won' }),
      }),
    );
    assert.equal(patchFail.status, 422);
    const patchFailJson = await patchFail.json();
    assert.equal(patchFailJson.error.code, 'VALIDATION_RULE_FAILED');

    // Create deal formula & company rollup formula
    const f1 = await app.fetch(
      new Request('http://local/v1/formula-fields', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          object_slug: 'deal',
          slug: 'weighted_forecast',
          label: 'Weighted Forecast',
          output_type: 'currency',
          expression: 'ROUND(amount_cents * 0.75, 0)',
        }),
      }),
    );
    assert.equal(f1.status, 201);

    const f2 = await app.fetch(
      new Request('http://local/v1/formula-fields', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          object_slug: 'company',
          slug: 'open_pipeline_total',
          label: 'Open Pipeline Total',
          output_type: 'currency',
          expression: 'SUM(deals.amount_cents)',
        }),
      }),
    );
    assert.equal(f2.status, 201);

    const dealCtx = await (
      await app.fetch(new Request(`http://local/v1/objects/deal/records/${deal.id}/context`, { headers: authHeaders(ORG_A) }))
    ).json();
    assert.equal(dealCtx.computed_formulas.weighted_forecast, 4800000);

    const compCtx = await (
      await app.fetch(new Request(`http://local/v1/objects/company/records/${company.id}/context`, { headers: authHeaders(ORG_A) }))
    ).json();
    assert.equal(compCtx.computed_formulas.open_pipeline_total, 6400000);

    // -----------------------------------------------------------------------
    // 7. Durable Checkpointed Playbook Runs (Hold -> Release & Dismiss)
    // -----------------------------------------------------------------------
    const seedRunningRun = async (eventId) =>
      withOrgTx(appPool, ORG_A, async (client) => {
        const res = await client.query(
          `INSERT INTO public.crm_playbook_runs (org_id, playbook_slug, trigger_event_id, trigger_event_name, status)
           VALUES ($1, 'deal-desk-review', $2, 'crm_deal_stage_changed', 'running')
           RETURNING id`,
          [ORG_A, eventId],
        );
        return res.rows[0].id;
      });
    const runIdA = await seedRunningRun('evt-wave14-a');
    await v23.checkpointPlaybookStep(ORG_A, runIdA, 0, { ok: true });
    await v23.holdPlaybookRun(ORG_A, runIdA, 'Awaiting finance discount sign-off');
    const relRes = await app.fetch(
      new Request(`http://local/v1/playbooks/runs/${runIdA}/release`, {
        method: 'POST',
        headers: authHeaders(ORG_A, 'admin_a', 'admin', { 'x-archway-channel': 'in_app' }),
      }),
    );
    assert.equal(relRes.status, 200);
    const relJson = await relRes.json();
    assert.equal(relJson.run.status, 'queued');
    assert.equal(relJson.run.resume_from_step, 1);

    const runIdB = await seedRunningRun('evt-wave14-b');
    await v23.holdPlaybookRun(ORG_A, runIdB, 'Duplicate trigger');
    const disRunRes = await app.fetch(
      new Request(`http://local/v1/playbooks/runs/${runIdB}/dismiss`, {
        method: 'POST',
        headers: authHeaders(ORG_A, 'admin_a', 'admin', { 'x-archway-channel': 'in_app' }),
      }),
    );
    assert.equal(disRunRes.status, 200);
    assert.equal((await disRunRes.json()).run.status, 'dismissed');

    // -----------------------------------------------------------------------
    // 8. Autonomous Editable CRM-First Meeting Prep Briefs
    // -----------------------------------------------------------------------
    const prepRes = await app.fetch(
      new Request('http://local/v1/meetings/prep', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
        body: JSON.stringify({
          object_slug: 'deal',
          record_id: deal.id,
          title: 'Timberline Pricing Review',
        }),
      }),
    );
    assert.equal(prepRes.status, 201);
    const prepJson = await prepRes.json();
    assert.ok(prepJson.prep.id);
    assert.ok(prepJson.prep.brief_markdown.includes('Timberline'));

    const corrRes = await app.fetch(
      new Request(`http://local/v1/meetings/prep/${prepJson.prep.id}/correction`, {
        method: 'PATCH',
        headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
        body: JSON.stringify({
          correction: 'Focus on Q2 cold-chain launch dates rather than Q1.',
          section: 'talking_points',
        }),
      }),
    );
    assert.equal(corrRes.status, 200);
    assert.equal((await corrRes.json()).prep.user_corrections_json.length, 1);

    const prepOrgB = await (
      await app.fetch(new Request('http://local/v1/meetings/prep', { headers: authHeaders(ORG_B) }))
    ).json();
    assert.equal(prepOrgB.preps.length, 0);

    // -----------------------------------------------------------------------
    // 9. /v1/llms-full.txt, 74-Tool MCP, 123+ OpenAPI Paths & 2.3.0 Agent Card
    // -----------------------------------------------------------------------
    const llmsFull = await app.fetch(new Request('http://local/v1/llms-full.txt'));
    assert.equal(llmsFull.status, 200);
    const llmsText = await llmsFull.text();
    assert.ok(llmsText.includes('crm_list_filesystem'));
    assert.ok(llmsText.includes('/v1/meetings/prep'));

    const mcpList = await (
      await app.fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        }),
      )
    ).json();
    assert.equal(mcpList.result.tools.length, 104);

    const mcpFsCall = await (
      await app.fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'crm_list_filesystem', arguments: { scope: 'system' } },
          }),
        }),
      )
    ).json();
    assert.ok(!mcpFsCall.error);

    const card = await (await app.fetch(new Request('http://local/v1/agent-card.json'))).json();
    assert.equal(card.version, '2.7.0');
    assert.equal(card.capabilities.mcp_tools, 104);

    const openapi = await (await app.fetch(new Request('http://local/v1/openapi.json'))).json();
    assert.equal(openapi.info.version, '2.7.0');
    assert.ok(Object.keys(openapi.paths).length >= 123);
    assert.ok(openapi.paths['/v1/filesystem']);
    assert.ok(openapi.paths['/v1/governance/policies']);
    assert.ok(openapi.paths['/v1/meetings/prep']);
  });
});
