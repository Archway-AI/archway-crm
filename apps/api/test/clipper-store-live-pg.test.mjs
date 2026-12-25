import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmRepository } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { storeClip } from '../dist/clipper.js';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('clip storage, live Postgres 18 with forced row security', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  const RUN = Date.now().toString(36);
  const TOKEN = 'clipper_test_token';
  const PASSWORD = 'crm_app_clipper_test_password_2026';
  let admin;
  let appPool;
  let app;
  let orgNo = 0;
  const newOrg = () => `org_clip_${RUN}_${++orgNo}`;

  before(async () => {
    process.env.CRM_LIVE_DOMAIN_ENRICH = '0';
    process.env.CRM_AUTO_ENRICH = '0';
    admin = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(admin, { appRole: 'crm_app', appPassword: PASSWORD });
    const url = new URL(ADMIN_URL);
    url.username = 'crm_app';
    url.password = PASSWORD;
    appPool = createCrmPool(url.toString());
    app = createCrmApp({
      repo: new CrmRepository(appPool),
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@example.com',
      replyToDomain: 'inbound.example.com',
      replySigningSecret: 'clipper_reply_signing_secret_32_bytes',
      portalSigningSecret: 'clipper_portal_signing_secret_32_byte',
      webhookMasterSecret: 'clipper_webhook_master_secret_32_byte',
      vaultMasterKey: 'clipper_vault_master_key_32_bytes_ok',
      portalsBaseUrl: 'https://portals.example.com',
      auth: { standaloneToken: TOKEN },
    }).app;
  });

  after(async () => {
    await appPool?.end();
    await admin?.end();
  });

  const send = async (org, path, body, token = TOKEN) => {
    const res = await app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'x-archway-org-id': org, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const mcp = (org, args, token) =>
    send(org, '/v1/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'crm_clip_upsert', arguments: args } }, token);

  const CALLERS = {
    REST: async (org, clip) => {
      const res = await send(org, '/v1/clipper/upsert', clip);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body;
    },
    MCP: async (org, clip) => {
      const res = await mcp(org, clip);
      assert.ok(res.body.result?.structuredContent, JSON.stringify(res.body));
      return res.body.result.structuredContent;
    },
  };

  const rows = async (sql, org) => (await admin.query(sql, [org])).rows;
  const stored = async (org) => {
    const companies = await rows(
      'SELECT id, name, domain_norm, industry, custom_fields FROM public.crm_companies WHERE org_id = $1 ORDER BY id',
      org,
    );
    const people = await rows(
      'SELECT first_name, last_name, primary_email_norm, title, company_id, custom_fields FROM public.crm_people WHERE org_id = $1 ORDER BY id',
      org,
    );
    const notes = await rows(
      "SELECT object_slug, kind, summary, body_text, visibility_level FROM public.crm_activities WHERE org_id = $1 AND kind = 'note' ORDER BY id",
      org,
    );
    return {
      companies: companies.map(({ id, ...company }) => company),
      people: people.map(({ company_id, ...person }) => ({ ...person, linked: company_id === (companies[0]?.id ?? null) })),
      notes,
    };
  };

  const PAGE = 'https://www.linkedin.com/in/maya-patel';
  const FULL = {
    source_url: PAGE,
    source_kind: 'linkedin_person',
    company: {
      name: 'Acme Robotics',
      domain: 'https://www.Acme.example/about',
      industry: 'Robotics',
      linkedin_url: 'https://www.linkedin.com/company/acme',
    },
    person: {
      full_name: 'Maya Patel',
      email: 'maya@acme.example',
      title: 'VP Engineering',
      linkedin_url: PAGE,
    },
    note: 'Met at the summit.',
    auto_enrich: false,
  };

  const pickClipFields = (cf) => {
    const out = {};
    for (const key of ['source_url', 'source_kind', 'linkedin_url', 'tier', 'origin_bucket']) {
      if (key in cf) out[key] = cf[key];
    }
    return out;
  };

  const SHAPES = {
    'company with domain, person with email, note': [
      FULL,
      {
        companies: [{
          name: 'Acme Robotics',
          domain_norm: 'acme.example',
          industry: 'Robotics',
          custom_fields: {
            source_url: PAGE,
            linkedin_url: FULL.company.linkedin_url,
            origin_bucket: 'linkedin_profile_viewer',
          },
        }],
        people: [{
          first_name: 'Maya',
          last_name: 'Patel',
          primary_email_norm: 'maya@acme.example',
          title: 'VP Engineering',
          custom_fields: {
            source_url: PAGE,
            source_kind: 'linkedin_person',
            linkedin_url: PAGE,
            origin_bucket: 'linkedin_profile_viewer',
          },
          linked: true,
        }],
        notes: [{
          object_slug: 'person',
          kind: 'note',
          summary: 'Clipped from linkedin_person (linkedin_profile_viewer)',
          body_text: `Met at the summit.\nSource: ${PAGE}`,
          visibility_level: 'workspace',
        }],
      },
    ],
    'company without domain, person without email': [
      { ...FULL, company: { ...FULL.company, domain: undefined }, person: { ...FULL.person, email: undefined }, note: undefined },
      {
        companies: [{
          name: 'Acme Robotics',
          domain_norm: null,
          industry: 'Robotics',
          custom_fields: {
            source_url: PAGE,
            linkedin_url: FULL.company.linkedin_url,
            origin_bucket: 'linkedin_profile_viewer',
          },
        }],
        people: [{
          first_name: 'Maya',
          last_name: 'Patel',
          primary_email_norm: null,
          title: 'VP Engineering',
          custom_fields: {
            source_url: PAGE,
            source_kind: 'linkedin_person',
            linkedin_url: PAGE,
            origin_bucket: 'linkedin_profile_viewer',
          },
          linked: true,
        }],
        notes: [],
      },
    ],
    'company only': [
      { source_url: 'https://acme.example/', source_kind: 'webpage', company: { name: 'Acme', domain: 'acme.example' }, note: 'Pricing page.', auto_enrich: false },
      {
        companies: [{
          name: 'Acme',
          domain_norm: 'acme.example',
          industry: null,
          custom_fields: {
            source_url: 'https://acme.example/',
            source_kind: 'webpage',
            origin_bucket: 'website_intent',
          },
        }],
        people: [],
        notes: [{
          object_slug: 'company',
          kind: 'note',
          summary: 'Clipped from webpage (website_intent)',
          body_text: 'Pricing page.\nSource: https://acme.example/',
          visibility_level: 'workspace',
        }],
      },
    ],
  };

  for (const [shape, [clip, expected]] of Object.entries(SHAPES)) {
    for (const [caller, save] of Object.entries(CALLERS)) {
      it(`${caller} stores every clip field: ${shape}`, async () => {
        const org = newOrg();
        await save(org, clip);
        const actual = await stored(org);
        assert.deepEqual(
          {
            companies: actual.companies.map((c) => ({ ...c, custom_fields: pickClipFields(c.custom_fields) })),
            people: actual.people.map((p) => ({ ...p, custom_fields: pickClipFields(p.custom_fields) })),
            notes: actual.notes,
          },
          expected,
        );
      });
    }
  }

  it('REST keeps its response shape; MCP reports the stored note and that enrichment did not run', async () => {
    const rest = await CALLERS.REST(newOrg(), FULL);
    assert.deepEqual(Object.keys(rest), ['ok', 'company', 'person', 'enrichment', 'origin_bucket', 'origin_locked', 'router']);
    assert.equal(rest.enrichment, null);
    assert.equal(rest.origin_bucket, 'linkedin_profile_viewer');
    assert.equal(rest.origin_locked, false);
    assert.ok(rest.router && typeof rest.router.motion_lane === 'string');

    const org = newOrg();
    const viaMcp = await CALLERS.MCP(org, { ...FULL, origin_bucket: 'linkedin_dm', auto_enrich: true });
    const [note] = await rows("SELECT id FROM public.crm_activities WHERE org_id = $1 AND kind = 'note'", org);
    assert.equal(viaMcp.note.id, note.id);
    assert.equal(viaMcp.origin_bucket, 'linkedin_dm');
    assert.equal(viaMcp.origin_locked, false);
    assert.ok(viaMcp.router && typeof viaMcp.router.motion_lane === 'string');
    assert.equal(viaMcp.enrichment.ran, false);
    assert.match(viaMcp.enrichment.message, /did not run.*crm_enrich_record/);

    const lockedMcp = await CALLERS.MCP(org, { ...FULL, origin_bucket: 'website_intent', note: undefined });
    assert.equal(lockedMcp.origin_bucket, 'linkedin_dm');
    assert.equal(lockedMcp.origin_locked, true);

    const without = await CALLERS.MCP(newOrg(), { ...FULL, note: '  ' });
    assert.equal(without.note, null);
  });

  for (const [caller, save] of Object.entries(CALLERS)) {
    it(`${caller}: a repeat clip keeps names and updates the other fields`, async () => {
      const org = newOrg();
      const first = await save(org, FULL);
      const again = await save(org, {
        ...FULL,
        company: { name: 'Another Name Inc', domain: 'acme.example', industry: 'Software' },
        person: { full_name: 'Someone Else', first_name: 'Someone', last_name: 'Else', email: 'maya@acme.example', title: 'CTO' },
        note: undefined,
      });
      assert.deepEqual([again.company.id, again.person.id], [first.company.id, first.person.id]);
      const { companies, people } = await stored(org);
      assert.deepEqual(
        [companies.length, companies[0].name, companies[0].industry],
        [1, 'Acme Robotics', 'Software'],
      );
      assert.deepEqual(
        [people.length, people[0].first_name, people[0].last_name, people[0].title],
        [1, 'Maya', 'Patel', 'CTO'],
      );
    });

    it(`${caller}: a clip treats first and last name as one name`, async () => {
      const org = newOrg();
      // Stored first and last name, the clip's name, and what is stored afterwards.
      const table = [
        ['Maya', 'Patel', { full_name: 'Someone Else' }, 'Maya', 'Patel'],
        ['Maya', 'Patel', { full_name: 'Maya Chen' }, 'Maya', 'Patel'],
        ['Maya', 'Patel', { full_name: 'Mia Patel' }, 'Maya', 'Patel'],
        ['Maya', '', { full_name: 'maya Patel' }, 'Maya', 'Patel'],
        ['Maya', '', { full_name: 'Mia Patel' }, 'Maya', ''],
        ['Maya', '', { last_name: 'Patel' }, 'Maya', ''],
        ['Maya', '', { full_name: 'Maya' }, 'Maya', ''],
        ['', 'Smith', { full_name: 'Ivy smith' }, 'Ivy', 'Smith'],
        ['', 'Smith', { full_name: 'Ivy Chen' }, '', 'Smith'],
        ['', 'Smith', { first_name: 'Ivy' }, '', 'Smith'],
        ['Contact', 'Patel', { full_name: 'Maya Patel' }, 'Maya', 'Patel'],
        ['Contact', 'Patel', { full_name: 'Maya Chen' }, 'Contact', 'Patel'],
        ['Contact', 'Patel', { first_name: 'Maya' }, 'Contact', 'Patel'],
        ['Contact', '', { full_name: 'Ivy Chen' }, 'Ivy', 'Chen'],
        ['', '', { full_name: 'Ivy Chen' }, 'Ivy', 'Chen'],
        [' ', ' ', { full_name: 'Ivy Chen' }, 'Ivy', 'Chen'],
        ['Contact', '', { last_name: 'Chen' }, 'Contact', 'Chen'],
        ['Contact', '', {}, 'Contact', ''],
        ['Ivy', 'Chen', {}, 'Ivy', 'Chen'],
      ];
      const results = [];
      for (const [index, [first, last, person]] of table.entries()) {
        const email = `row${index}@acme.example`;
        await admin.query(
          'INSERT INTO public.crm_people (org_id, first_name, last_name, primary_email_norm) VALUES ($1, $2, $3, $4)',
          [org, first, last, email],
        );
        const out = await save(org, { source_url: PAGE, person: { email, ...person }, auto_enrich: false });
        results.push([first, last, person, out.person.first_name, out.person.last_name]);
      }
      assert.deepEqual(results, table);
    });

    it(`${caller}: a repeat clip keeps the custom fields already on the record`, async () => {
      const org = newOrg();
      await save(org, FULL);
      for (const table of ['crm_companies', 'crm_people']) {
        await admin.query(
          `UPDATE public.${table} SET custom_fields = custom_fields || '{"tier":"gold"}'::jsonb WHERE org_id = $1`,
          [org],
        );
      }
      await save(org, {
        source_url: 'https://acme.example/team',
        company: { name: 'Acme Robotics', domain: 'acme.example' },
        person: { email: 'maya@acme.example' },
        auto_enrich: false,
      });
      const { companies, people } = await stored(org);
      assert.deepEqual(pickClipFields(companies[0].custom_fields), {
        source_url: 'https://acme.example/team',
        linkedin_url: FULL.company.linkedin_url,
        origin_bucket: 'linkedin_profile_viewer',
        tier: 'gold',
      });
      assert.deepEqual(pickClipFields(people[0].custom_fields), {
        source_url: 'https://acme.example/team',
        source_kind: 'webpage',
        linkedin_url: PAGE,
        origin_bucket: 'linkedin_profile_viewer',
        tier: 'gold',
      });
    });
  }

  /** Runs `write` in an open transaction, starts the clip, and commits once the clip is waiting on it. */
  const clipBehind = async (write, params, clip) => {
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query(write, params);
      const pending = clip();
      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i++) {
        await new Promise((done) => setTimeout(done, 25));
        const res = await admin.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND usename = 'crm_app' AND wait_event_type = 'Lock'",
        );
        waiting = res.rowCount > 0;
      }
      assert.ok(waiting, 'the clip never waited on the open transaction');
      await client.query('COMMIT');
      return await pending;
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  };

  for (const [caller, save] of Object.entries(CALLERS)) {
    it(`${caller}: two clips of a new domain at once give one record and keep the first name`, async () => {
      const org = newOrg();
      const out = await clipBehind(
        "INSERT INTO public.crm_companies (org_id, name, domain_norm) VALUES ($1, 'First Writer', 'race.example')",
        [org],
        () => save(org, { source_url: PAGE, company: { name: 'Second Writer', domain: 'race.example' }, note: 'x', auto_enrich: false }),
      );
      const { companies, notes } = await stored(org);
      assert.deepEqual(companies.map((c) => c.name), ['First Writer']);
      assert.equal(out.company.name, 'First Writer');
      assert.equal(notes.length, 1);
    });

    it(`${caller}: two clips of a new email at once give one person and keep the first name`, async () => {
      const org = newOrg();
      await clipBehind(
        "INSERT INTO public.crm_people (org_id, first_name, last_name, primary_email_norm) VALUES ($1, 'First', 'Writer', 'race@acme.example')",
        [org],
        () => save(org, { source_url: PAGE, person: { full_name: 'Second Writer', email: 'race@acme.example' }, auto_enrich: false }),
      );
      const { people } = await stored(org);
      assert.deepEqual(people.map((p) => `${p.first_name} ${p.last_name}`), ['First Writer']);
    });

    it(`${caller}: a clip does not undo a person rename that commits while it runs`, async () => {
      const org = newOrg();
      await save(org, FULL);
      await clipBehind(
        "UPDATE public.crm_people SET first_name = 'Renamed', last_name = 'By Hand' WHERE org_id = $1",
        [org],
        () => save(org, { source_url: PAGE, person: { full_name: 'Maya Patel', email: 'maya@acme.example' }, auto_enrich: false }),
      );
      assert.deepEqual((await stored(org)).people.map((p) => `${p.first_name} ${p.last_name}`), ['Renamed By Hand']);
    });

    it(`${caller}: a clip does not wait for a transaction that only references the matched records`, async () => {
      const org = newOrg();
      await save(org, FULL);
      const client = await admin.connect();
      let pending;
      try {
        // The lock an insert takes on the row its foreign key points at.
        await client.query('BEGIN');
        await client.query('SELECT 1 FROM public.crm_companies WHERE org_id = $1 FOR KEY SHARE', [org]);
        await client.query('SELECT 1 FROM public.crm_people WHERE org_id = $1 FOR KEY SHARE', [org]);
        pending = save(org, FULL);
        const finished = await Promise.race([
          pending.then(() => true),
          new Promise((done) => setTimeout(done, 5000, false)),
        ]);
        assert.ok(finished, 'the clip waited on the referencing transaction');
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
        await pending;
      }
    });

    it(`${caller}: a clip fills an empty company name`, async () => {
      const org = newOrg();
      await save(org, FULL);
      await admin.query("UPDATE public.crm_companies SET name = '' WHERE org_id = $1", [org]);
      await save(org, FULL);
      assert.deepEqual((await stored(org)).companies.map((c) => c.name), ['Acme Robotics']);
    });

    it(`${caller}: a clip does not undo a company rename that commits while it runs`, async () => {
      const org = newOrg();
      await save(org, FULL);
      await clipBehind(
        "UPDATE public.crm_companies SET name = 'Renamed By Hand' WHERE org_id = $1",
        [org],
        () => save(org, { source_url: PAGE, company: { name: 'Acme Robotics', domain: 'acme.example' }, auto_enrich: false }),
      );
      assert.deepEqual((await stored(org)).companies.map((c) => c.name), ['Renamed By Hand']);
    });
  }

  it('a key that names only crm_clip_upsert saves a clip with its note; a refused key stores nothing', async () => {
    const org = newOrg();
    const mint = async (slug, allowed_tools, autonomy_rung = 'human_approved') => {
      const res = await send(org, '/v1/agents/principals', {
        slug,
        display_name: slug,
        role: 'rep',
        autonomy_rung,
        allowed_tools,
      });
      assert.ok(res.body.api_key, JSON.stringify(res.body));
      return res.body.api_key;
    };

    for (const [slug, tools, rung, code] of [
      ['other_tool', ['crm_log_activity'], 'human_approved', 'TOOL_NOT_ALLOWED'],
      ['shadow', ['crm_clip_upsert'], 'shadow_mode', 'SHADOW_MODE_ONLY'],
    ]) {
      const res = await mcp(org, FULL, await mint(slug, tools, rung));
      assert.equal(JSON.parse(res.body.result.content[0].text).code, code);
      assert.deepEqual(await stored(org), { companies: [], people: [], notes: [] });
    }

    const res = await mcp(org, FULL, await mint('clipper', ['crm_clip_upsert']));
    assert.ok(res.body.result.structuredContent.note.id, JSON.stringify(res.body));
    assert.equal((await stored(org)).notes.length, 1);
  });

  it('preserves immutable first-touch origin_bucket and origin_captured_at across GTM capture and generic PATCH updates (P2-06)', async () => {
    const org = newOrg();
    const initial = await CALLERS.REST(org, {
      ...FULL,
      origin_bucket: 'linkedin_dm',
      note: undefined,
    });
    const personId = initial.person.id;
    const originalCapturedAt = initial.person.custom_fields.origin_captured_at;
    assert.equal(initial.person.custom_fields.origin_bucket, 'linkedin_dm');
    assert.ok(typeof originalCapturedAt === 'string' && originalCapturedAt.length > 0);

    // 1. Concurrent /v1/gtm/capture behind a held row lock preserves origin_bucket, origin_captured_at, and history.
    await clipBehind(
      "UPDATE public.crm_people SET custom_fields = custom_fields || '{\"tier\":\"vip\"}'::jsonb WHERE org_id = $1",
      [org],
      async () => {
        const cap = await send(org, '/v1/gtm/capture', {
          origin_bucket: 'pricing_estimator',
          event_type: 'pricing_submitted',
          company: { name: 'Acme Robotics', domain: 'acme.example' },
          person: { full_name: 'Maya Patel', email: 'maya@acme.example', title: 'VP Engineering' },
        });
        assert.equal(cap.status, 201, JSON.stringify(cap.body));
        assert.equal(cap.body.origin_bucket, 'linkedin_dm');
        assert.equal(cap.body.origin_captured_at, originalCapturedAt);
        assert.equal(cap.body.capture_event_count, 2);
      },
    );

    const afterGtm = (await stored(org)).people[0].custom_fields;
    assert.equal(afterGtm.origin_bucket, 'linkedin_dm');
    assert.equal(afterGtm.origin_captured_at, originalCapturedAt);
    assert.equal(afterGtm.tier, 'vip');
    assert.equal(afterGtm.capture_event_count, 2);
    assert.ok(Array.isArray(afterGtm.capture_history) && afterGtm.capture_history.length === 2);

    // 2. Generic PATCH without custom_fields preserves all attribution fields, even when racing a concurrent write.
    await clipBehind(
      "UPDATE public.crm_people SET custom_fields = custom_fields || '{\"segment\":\"enterprise\"}'::jsonb WHERE org_id = $1",
      [org],
      async () => {
        const res = await app.request(`/v1/objects/person/records/${personId}`, {
          method: 'PATCH',
          headers: { authorization: `Bearer ${TOKEN}`, 'x-archway-org-id': org, 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'SVP Engineering' }),
        });
        assert.equal(res.status, 200);
      },
    );

    const afterNonCfPatch = (await stored(org)).people[0];
    assert.equal(afterNonCfPatch.title, 'SVP Engineering');
    assert.equal(afterNonCfPatch.custom_fields.origin_bucket, 'linkedin_dm');
    assert.equal(afterNonCfPatch.custom_fields.origin_captured_at, originalCapturedAt);
    assert.equal(afterNonCfPatch.custom_fields.segment, 'enterprise');
    assert.equal(afterNonCfPatch.custom_fields.capture_event_count, 2);

    // 3. Generic PATCH supplying custom_fields (including an attempt to overwrite origin_bucket / origin_captured_at)
    //    cannot erase or mutate existing locked first-touch attribution or omitted capture history.
    const cfPatchRes = await app.request(`/v1/objects/person/records/${personId}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${TOKEN}`, 'x-archway-org-id': org, 'content-type': 'application/json' },
      body: JSON.stringify({
        custom_fields: {
          origin_bucket: 'cold_outbound',
          origin_captured_at: '2000-01-01T00:00:00.000Z',
          custom_note: 'manual-edit',
        },
      }),
    });
    assert.equal(cfPatchRes.status, 200);
    const cfPatchedBody = await cfPatchRes.json();
    assert.equal(cfPatchedBody.record.custom_fields.origin_bucket, 'linkedin_dm');
    assert.equal(cfPatchedBody.record.custom_fields.origin_captured_at, originalCapturedAt);
    assert.equal(cfPatchedBody.record.custom_fields.custom_note, 'manual-edit');
    assert.equal(cfPatchedBody.record.custom_fields.capture_event_count, 2);
    assert.ok(Array.isArray(cfPatchedBody.record.custom_fields.capture_history) && cfPatchedBody.record.custom_fields.capture_history.length === 2);

    // 4. Astra Wave 1 P2-06 regression: a stale 1-event editor (holding the initial 1-event snapshot)
    //    cannot erase a concurrently committed 2nd capture event or regress capture counters over HTTP PATCH.
    const staleOneEventCf = initial.person.custom_fields;
    assert.equal(staleOneEventCf.capture_event_count, 1);
    assert.equal(staleOneEventCf.capture_history.length, 1);

    const staleReplayRes = await app.request(`/v1/objects/person/records/${personId}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${TOKEN}`, 'x-archway-org-id': org, 'content-type': 'application/json' },
      body: JSON.stringify({
        custom_fields: {
          ...staleOneEventCf,
          tier: 'stale-editor-save',
        },
      }),
    });
    assert.equal(staleReplayRes.status, 200);
    const staleReplayed = (await staleReplayRes.json()).record.custom_fields;
    assert.equal(staleReplayed.origin_bucket, 'linkedin_dm');
    assert.equal(staleReplayed.origin_captured_at, originalCapturedAt);
    assert.equal(staleReplayed.tier, 'stale-editor-save');
    assert.equal(staleReplayed.capture_event_count, 2);
    assert.equal(staleReplayed.distinct_bucket_count, 2);
    assert.equal(staleReplayed.latest_capture_bucket, 'pricing_estimator');
    assert.equal(staleReplayed.capture_history.length, 2);
    assert.deepEqual(
      staleReplayed.capture_history.map((e) => e.bucket),
      ['linkedin_dm', 'pricing_estimator'],
    );

    // 5. Concurrent lock-ordered race: a PATCH omitting capture_history waits on an open transaction
    //    committing a 3rd capture event and merges monotonically from the locked 3-event row.
    const thirdEvent = {
      bucket: 'website_form',
      event: 'form_submitted',
      signal_score: 76,
      captured_at: new Date(Date.now() + 60_000).toISOString(),
    };
    await clipBehind(
      `UPDATE public.crm_people
       SET custom_fields = custom_fields
         || jsonb_build_object(
              'capture_history', COALESCE(custom_fields->'capture_history', '[]'::jsonb) || $2::jsonb,
              'capture_event_count', 3,
              'distinct_bucket_count', 3,
              'latest_capture_bucket', 'website_form',
              'last_seen_at', $3::text
            )
       WHERE org_id = $1`,
      [org, JSON.stringify([thirdEvent]), thirdEvent.captured_at],
      async () => {
        const res = await app.request(`/v1/objects/person/records/${personId}`, {
          method: 'PATCH',
          headers: { authorization: `Bearer ${TOKEN}`, 'x-archway-org-id': org, 'content-type': 'application/json' },
          body: JSON.stringify({
            custom_fields: {
              ...staleOneEventCf,
              tier: 'locked-race-save',
            },
          }),
        });
        assert.equal(res.status, 200);
      },
    );

    const afterRace = (await stored(org)).people[0].custom_fields;
    assert.equal(afterRace.origin_bucket, 'linkedin_dm');
    assert.equal(afterRace.origin_captured_at, originalCapturedAt);
    assert.equal(afterRace.tier, 'locked-race-save');
    assert.equal(afterRace.capture_event_count, 3);
    assert.equal(afterRace.distinct_bucket_count, 3);
    assert.equal(afterRace.latest_capture_bucket, 'website_form');
    assert.equal(afterRace.last_seen_at, thirdEvent.captured_at);
    assert.deepEqual(
      afterRace.capture_history.map((e) => e.bucket),
      ['linkedin_dm', 'pricing_estimator', 'website_form'],
    );
  });
});

describe('a clip write that fails', () => {
  const clip = { source_url: 'https://acme.example/', company: { name: 'Acme Robotics', domain: 'acme.example' } };
  const failingOnce = (code) => {
    const repo = {
      writes: 0,
      async upsertByUniqueField() {
        if (++repo.writes === 1) throw Object.assign(new Error(code), { code });
        return { record: { id: 'company-1' } };
      },
    };
    return repo;
  };

  it('is tried again after a duplicate key, which means another clip got there first', async () => {
    const repo = failingOnce('23505');
    assert.deepEqual((await storeClip(repo, {}, clip)).company, { id: 'company-1' });
    assert.equal(repo.writes, 2);
  });

  it('is not tried again after any other error', async () => {
    const repo = failingOnce('40001');
    await assert.rejects(() => storeClip(repo, {}, clip), { code: '40001' });
    assert.equal(repo.writes, 1);
  });
});
