import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  encodePipelineStageCursor,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const RUN_ID = `${process.pid}_${Date.now().toString(36)}`;
const ORG_ID = `org_w11p_${RUN_ID}`;
const TOKEN = 'wave11_pipeline_pagination_token_2027';

function summarizeExpected(deals) {
  const byCurrency = {};
  let dealCount = 0;
  let rottingCount = 0;
  for (const d of deals) {
    dealCount += 1;
    if (d.is_rotting) rottingCount += 1;
    const entry = byCurrency[d.currency] ?? { dealCount: 0, rawCents: 0, weightedCents: 0, rottingCount: 0 };
    entry.dealCount += 1;
    entry.rawCents += d.amount_cents;
    entry.weightedCents += d.weighted_cents;
    if (d.is_rotting) entry.rottingCount += 1;
    byCurrency[d.currency] = entry;
  }
  const codes = Object.keys(byCurrency);
  return {
    dealCount,
    rottingCount,
    rawCents: codes.length === 0 ? 0 : codes.length === 1 ? byCurrency[codes[0]].rawCents : null,
    weightedCents: codes.length === 0 ? 0 : codes.length === 1 ? byCurrency[codes[0]].weightedCents : null,
    currency: codes.length === 0 ? 'USD' : codes.length === 1 ? codes[0] : null,
    totalsByCurrency: byCurrency,
  };
}

describe('Wave 11 Per-Stage Paginated Pipeline Board & Bounded Today (Live Postgres 18.7 + FORCE RLS)', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  const scratch = `crm_w11p_${RUN_ID}`;
  const appPassword = 'crm_app_w11p_test_password_2027';
  let serverPool;
  let adminPool;
  let appPool;
  let app;

  let teamAlphaId = '';
  let teamBetaId = '';
  let companyNorthstarId = '';
  let companyHeliosId = '';
  const seededDeals = [];
  const linkedDealIds = new Set();

  const headersFor = (actorId, role = 'admin', extra = {}) => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': ORG_ID,
    'x-archway-actor-id': actorId,
    'x-archway-role': role,
    'content-type': 'application/json',
    ...extra,
  });

  const apiJson = async (path, opts = {}) => {
    const res = await app.request(path, opts);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json, text };
  };

  before(async () => {
    process.env.CRM_LIVE_DOMAIN_ENRICH = '0';
    process.env.CRM_AUTO_ENRICH = '0';

    serverPool = createCrmPool(ADMIN_URL);
    serverPool.on('error', () => {});
    await serverPool.query(`CREATE DATABASE ${scratch}`);

    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    adminPool.on('error', () => {});
    try {
      await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    } finally {
      await adminPool.end().catch(() => {});
      adminPool = null;
    }

    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    appPool.on('error', () => {});

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave11p_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave11p_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: 'wave11p_webhook_master_secret_32_bytes_ok',
      vaultMasterKey: 'wave11p_vault_master_key_32_bytes_ok_1234',
      portalsBaseUrl: 'https://portals.crm.archwayai.com',
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG_ID },
    });
    app = created.app;

    // Apply a clean sales pipeline config pack
    const pack = {
      schema: 'archway.crm.config.v1',
      schema_version: '1',
      pack_slug: 'w11p_sales_pack',
      resources: {
        objects: [],
        relations: [],
        pipelines: [
          {
            slug: 'sales',
            name: 'Sales Pipeline',
            currency: 'USD',
            is_default: true,
            stages: [
              { slug: 'qualification', name: 'Qualification', position: 0, probability_bps: 2000, stage_category: 'open', rotting_days: 14 },
              { slug: 'proposal', name: 'Proposal', position: 1, probability_bps: 5000, stage_category: 'open', rotting_days: 14 },
              { slug: 'negotiation', name: 'Negotiation', position: 2, probability_bps: 8000, stage_category: 'open', rotting_days: 14 },
              { slug: 'closed_won', name: 'Closed Won', position: 3, probability_bps: 10000, stage_category: 'won' },
              { slug: 'closed_lost', name: 'Closed Lost', position: 4, probability_bps: 0, stage_category: 'lost' },
            ],
          },
        ],
        views: [],
        lists: [],
        teams: [
          { slug: 'team_alpha', name: 'Team Alpha' },
          { slug: 'team_beta', name: 'Team Beta' },
        ],
        mail_transports: [],
      },
    };
    const applyRes = await apiJson('/v1/config/apply', {
      method: 'POST',
      headers: headersFor('admin_1', 'admin'),
      body: JSON.stringify({ pack }),
    });
    assert.equal(applyRes.status, 200, applyRes.text);

    // Seed companies, person, 65 deals (56 proposal, 5 qualification, 4 closed_won), links, and role policies
    await withOrgTx(appPool, ORG_ID, async (client) => {
      const teamsRes = await client.query(
        `SELECT id, slug FROM public.crm_teams WHERE slug IN ('team_alpha', 'team_beta')`,
      );
      for (const row of teamsRes.rows) {
        if (row.slug === 'team_alpha') teamAlphaId = String(row.id);
        if (row.slug === 'team_beta') teamBetaId = String(row.id);
      }
      assert.ok(teamAlphaId && teamBetaId, 'expected teams to exist');

      const compRes = await client.query(
        `INSERT INTO public.crm_companies (org_id, name, domain_norm, owner_id)
         VALUES ($1, 'Northstar Corp', 'northstar.example', 'alice'),
                ($1, 'Helios Labs', 'helios.example', 'bob')
         RETURNING id, name`,
        [ORG_ID],
      );
      for (const row of compRes.rows) {
        if (row.name === 'Northstar Corp') companyNorthstarId = String(row.id);
        if (row.name === 'Helios Labs') companyHeliosId = String(row.id);
      }

      const personRes = await client.query(
        `INSERT INTO public.crm_people (org_id, first_name, last_name, primary_email_norm, company_id, owner_id)
         VALUES ($1, 'Maya', 'Chen', 'maya@northstar.example', $2::uuid, 'alice')
         RETURNING id`,
        [ORG_ID, companyNorthstarId],
      );
      const personId = String(personRes.rows[0].id);

      const specs = [];
      const currencies = ['USD', 'EUR', 'JPY'];

      // 56 open deals in 'proposal' (spans 3 pages at limit=25: 25 + 25 + 6)
      for (let i = 0; i < 56; i += 1) {
        const currency = currencies[i % 3];
        // Deliberately introduce amount_cents ties every 4th deal to exercise UUID keyset tie-breaking
        const amount_cents = i % 4 === 0 ? 500_000 : (60 - i) * 100_000;
        let owner_id;
        let visibility_scope = 'org';
        let team_id = null;
        if (i < 20) {
          owner_id = 'alice';
          if (i === 1) {
            visibility_scope = 'owner_only';
          } else if (i === 2) {
            visibility_scope = 'team';
            team_id = teamAlphaId;
          }
        } else if (i < 40) {
          owner_id = 'bob';
          if (i === 21) {
            visibility_scope = 'owner_only';
          } else if (i === 22) {
            visibility_scope = 'team';
            team_id = teamAlphaId;
          }
        } else if (i < 52) {
          owner_id = 'charlie';
          if (i === 41) {
            visibility_scope = 'owner_only';
          } else if (i === 42) {
            visibility_scope = 'team';
            team_id = teamBetaId;
          }
        } else {
          owner_id = null;
        }
        const isRotting = i % 5 === 0; // 12 rotting deals in proposal
        const companyId = i % 2 === 0 ? companyNorthstarId : companyHeliosId;
        const companyName = i % 2 === 0 ? 'Northstar Corp' : 'Helios Labs';
        specs.push({
          title: i === 7 ? 'Enterprise Special_50% Expansion' : `Proposal Deal #${String(i + 1).padStart(2, '0')}`,
          stage_slug: 'proposal',
          status: 'open',
          amount_cents,
          currency,
          probability_bps: 5000,
          weighted_cents: Math.round((amount_cents * 5000) / 10000),
          owner_id,
          team_id,
          visibility_scope,
          company_id: companyId,
          company_name: companyName,
          is_rotting: isRotting,
          stage_age_days: isRotting ? 24 : 3,
          // Distinct updated_at including sub-millisecond microsecond separation for i=10..15
          updated_offset_us: (i + 1) * 750,
        });
      }

      // 5 open deals in 'qualification' -> total 61 open deals (> 50 for /v1/today test!)
      for (let i = 0; i < 5; i += 1) {
        const currency = i % 2 === 0 ? 'USD' : 'EUR';
        const amount_cents = (10 - i) * 50_000;
        const isRotting = i === 0;
        specs.push({
          title: `Qualification Deal #${i + 1}`,
          stage_slug: 'qualification',
          status: 'open',
          amount_cents,
          currency,
          probability_bps: 2000,
          weighted_cents: Math.round((amount_cents * 2000) / 10000),
          owner_id: i < 2 ? 'alice' : 'bob',
          team_id: null,
          visibility_scope: 'org',
          company_id: companyNorthstarId,
          company_name: 'Northstar Corp',
          is_rotting: isRotting,
          stage_age_days: isRotting ? 20 : 2,
          updated_offset_us: (100 + i) * 1_000_000,
        });
      }

      // 4 won deals in 'closed_won' -> total 65 deals
      for (let i = 0; i < 4; i += 1) {
        const currency = i % 2 === 0 ? 'USD' : 'JPY';
        const amount_cents = (i + 1) * 1_000_000;
        specs.push({
          title: `Won Deal #${i + 1}`,
          stage_slug: 'closed_won',
          status: 'won',
          amount_cents,
          currency,
          probability_bps: 10000,
          weighted_cents: amount_cents,
          owner_id: i < 2 ? 'alice' : 'charlie',
          team_id: null,
          visibility_scope: 'org',
          company_id: companyHeliosId,
          company_name: 'Helios Labs',
          is_rotting: false,
          stage_age_days: 30,
          updated_offset_us: (200 + i) * 1_000_000,
        });
      }

      const inserted = await client.query(
        `INSERT INTO public.crm_deals (
           org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency,
           probability_bps, company_id, owner_id, team_id, visibility_scope,
           stage_entered_at, updated_at
         )
         SELECT
           $1, u.title, 'sales', u.stage_slug, u.status, u.amount_cents, u.currency,
           u.probability_bps, u.company_id, u.owner_id, u.team_id, u.visibility_scope,
           now() - make_interval(days => u.stage_age_days),
           timestamptz '2026-12-01T12:00:00Z' + (u.updated_offset_us * interval '1 microsecond')
         FROM UNNEST(
           $2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[],
           $7::smallint[], $8::uuid[], $9::text[], $10::uuid[], $11::text[],
           $12::int[], $13::bigint[]
         ) WITH ORDINALITY AS u(
           title, stage_slug, status, amount_cents, currency,
           probability_bps, company_id, owner_id, team_id, visibility_scope,
           stage_age_days, updated_offset_us, ord
         )
         ORDER BY u.ord
         RETURNING id, title, stage_slug, updated_at`,
        [
          ORG_ID,
          specs.map((s) => s.title),
          specs.map((s) => s.stage_slug),
          specs.map((s) => s.status),
          specs.map((s) => s.amount_cents),
          specs.map((s) => s.currency),
          specs.map((s) => s.probability_bps),
          specs.map((s) => s.company_id),
          specs.map((s) => s.owner_id),
          specs.map((s) => s.team_id),
          specs.map((s) => s.visibility_scope),
          specs.map((s) => s.stage_age_days),
          specs.map((s) => s.updated_offset_us),
        ],
      );

      assert.equal(inserted.rows.length, 65);
      for (let i = 0; i < specs.length; i += 1) {
        seededDeals.push({
          ...specs[i],
          id: String(inserted.rows[i].id),
          updated_at: inserted.rows[i].updated_at,
        });
      }

      // Attach links to 3 proposal deals (one on page 1, one on page 2, one on page 3)
      const linkTargets = [seededDeals[0].id, seededDeals[28].id, seededDeals[54].id];
      for (const did of linkTargets) linkedDealIds.add(did);
      await client.query(
        `INSERT INTO public.crm_record_links (
           org_id, relation_slug, source_object_slug, source_record_id, target_object_slug, target_record_id, role
         )
         SELECT $1, 'deal_person', 'deal', did, 'person', $2::uuid, 'champion'
         FROM UNNEST($3::uuid[]) AS did`,
        [ORG_ID, personId, linkTargets],
      );

      // Seed RBAC policies for owned, team, hidden amount_cents, and no-read deal
      await client.query(
        `INSERT INTO public.crm_role_policies (org_id, slug, name, base_role, rules_json, assigned_actor_ids_json, created_by)
         VALUES
           ($1, 'owned_deals', 'Owned Deals', 'rep', '{"deal":{"row_scope":"owned"}}'::jsonb, '["alice"]'::jsonb, 'admin_1'),
           ($1, 'team_deals', 'Team Deals', 'rep', '{"deal":{"row_scope":"team"}}'::jsonb, '["bob"]'::jsonb, 'admin_1'),
           ($1, 'masked_money', 'Masked Money', 'rep', '{"deal":{"hidden_fields":["amount_cents"]}}'::jsonb, '["viewer_masked"]'::jsonb, 'admin_1'),
           ($1, 'no_deals', 'No Deals', 'rep', '{"deal":{"object_access":{"read":false,"create":false,"update":false,"delete":false}}}'::jsonb, '["no_deal_user"]'::jsonb, 'admin_1')`,
        [ORG_ID],
      );
    });
  });

  after(async () => {
    await appPool?.end().catch(() => {});
    await adminPool?.end().catch(() => {});
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`).catch(() => {});
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`).catch(() => {});
    await serverPool?.end().catch(() => {});
  });

  it('returns bounded per-stage pages, exact multi-currency totals, availableOwners, stage_limit=0 summary, and SQL filters', async () => {
    const res = await apiJson('/v1/pipelines/sales/board?stage_limit=25', {
      headers: headersFor('admin_1', 'admin'),
    });
    assert.equal(res.status, 200, res.text);
    const body = res.json;
    assert.equal(body.ok, true);
    assert.equal(body.sqlScopedAggregates, true);
    assert.equal(body.paginated, true);
    assert.equal(body.stageLimit, 25);
    assert.equal(body.sort, 'amount_desc');
    assert.deepEqual(body.availableOwners, ['alice', 'bob', 'charlie']);

    const expectedAll = summarizeExpected(seededDeals);
    const expectedOpen = summarizeExpected(seededDeals.filter((d) => d.status === 'open'));
    const expectedProposal = summarizeExpected(seededDeals.filter((d) => d.stage_slug === 'proposal'));

    assert.equal(body.totals.dealCount, 65);
    assert.equal(body.totals.openDealCount, 61);
    assert.equal(body.totals.rottingCount, expectedAll.rottingCount);
    assert.equal(body.totals.rawCents, null);
    assert.equal(body.totals.weightedCents, null);
    assert.equal(body.totals.currency, null);
    assert.deepEqual(body.totals.totalsByCurrency, expectedAll.totalsByCurrency);
    assert.deepEqual(body.totals.openTotalsByCurrency, expectedOpen.totalsByCurrency);

    for (const col of body.columns) {
      assert.ok(col.deals.length <= 25, `column ${col.stage.slug} exceeded stage_limit=25`);
    }

    const proposal = body.columns.find((c) => c.stage.slug === 'proposal');
    assert.ok(proposal);
    assert.equal(proposal.dealCount, 56);
    assert.equal(proposal.deals.length, 25);
    assert.equal(proposal.hasMore, true);
    assert.equal(typeof proposal.nextCursor, 'string');
    assert.equal(proposal.rawCents, null);
    assert.deepEqual(proposal.totalsByCurrency, expectedProposal.totalsByCurrency);

    // stage_limit=0 returns summary-only (0 deals hydrated) with exact whole-pipeline totals
    const summaryOnly = await apiJson('/v1/pipelines/sales/board?stage_limit=0', {
      headers: headersFor('admin_1', 'admin'),
    });
    assert.equal(summaryOnly.status, 200, summaryOnly.text);
    assert.equal(summaryOnly.json.totals.dealCount, 65);
    assert.deepEqual(summaryOnly.json.totals.openTotalsByCurrency, expectedOpen.totalsByCurrency);
    const sumProp = summaryOnly.json.columns.find((c) => c.stage.slug === 'proposal');
    assert.equal(sumProp.deals.length, 0);
    assert.equal(sumProp.dealCount, 56);
    assert.equal(sumProp.hasMore, true);
    assert.equal(sumProp.nextCursor, null);

    // SQL filters: owner_id, q (literal % and _ escaped + company name match), rotting_only
    const qSpecial = await apiJson('/v1/pipelines/sales/board?stage_limit=25&q=' + encodeURIComponent('Special_50%'), {
      headers: headersFor('admin_1', 'admin'),
    });
    assert.equal(qSpecial.status, 200);
    assert.equal(qSpecial.json.totals.dealCount, 1);
    assert.deepEqual(qSpecial.json.availableOwners, ['alice', 'bob', 'charlie']);

    const qCompany = await apiJson('/v1/pipelines/sales/board?stage_limit=25&q=Helios&owner_id=bob&rotting_only=true', {
      headers: headersFor('admin_1', 'admin'),
    });
    assert.equal(qCompany.status, 200);
    const expectedFiltered = seededDeals.filter(
      (d) => d.company_name === 'Helios Labs' && d.owner_id === 'bob' && d.is_rotting,
    );
    assert.equal(qCompany.json.totals.dealCount, expectedFiltered.length);
    assert.deepEqual(qCompany.json.availableOwners, ['alice', 'bob', 'charlie']);
  });

  it('walks all pages of proposal via keyset pagination for both amount_desc and updated_desc and rejects tampered cursors', async () => {
    const proposalSeeded = seededDeals.filter((d) => d.stage_slug === 'proposal');

    for (const sort of ['amount_desc', 'updated_desc']) {
      const boardRes = await apiJson(`/v1/pipelines/sales/board?stage_limit=25&sort=${sort}`, {
        headers: headersFor('admin_1', 'admin'),
      });
      assert.equal(boardRes.status, 200, boardRes.text);
      const proposalCol = boardRes.json.columns.find((c) => c.stage.slug === 'proposal');
      assert.equal(proposalCol.deals.length, 25);
      assert.equal(proposalCol.hasMore, true);
      assert.ok(proposalCol.nextCursor);

      const collected = [...proposalCol.deals];
      let cursor = proposalCol.nextCursor;
      let pages = 1;
      let lastHasMore = proposalCol.hasMore;

      while (lastHasMore) {
        pages += 1;
        assert.ok(pages <= 5, `unexpected infinite pagination loop on sort=${sort}`);
        const pageRes = await apiJson(
          `/v1/pipelines/sales/stages/proposal/deals?limit=25&sort=${sort}&cursor=${encodeURIComponent(cursor)}`,
          { headers: headersFor('admin_1', 'admin') },
        );
        assert.equal(pageRes.status, 200, pageRes.text);
        assert.equal(pageRes.json.ok, true);
        assert.equal(pageRes.json.pipeline_slug, 'sales');
        assert.equal(pageRes.json.stage_slug, 'proposal');
        collected.push(...pageRes.json.deals);
        cursor = pageRes.json.next_cursor;
        lastHasMore = pageRes.json.has_more;
      }

      assert.equal(pages, 3, `expected 3 pages (25+25+6) for sort=${sort}`);
      assert.equal(cursor, null);
      assert.equal(lastHasMore, false);
      assert.equal(collected.length, 56, `expected all 56 proposal deals for sort=${sort}`);

      const seenIds = new Set(collected.map((d) => String(d.id)));
      assert.equal(seenIds.size, 56, `duplicate deals detected on sort=${sort}`);
      for (const expected of proposalSeeded) {
        assert.ok(seenIds.has(expected.id), `dropped deal ${expected.id} on sort=${sort}`);
      }

      // Verify monotonic keyset order (using exact seeded microsecond offsets for updated_desc)
      const specById = new Map(proposalSeeded.map((s) => [s.id, s]));
      for (let i = 1; i < collected.length; i += 1) {
        const prev = collected[i - 1];
        const cur = collected[i];
        if (sort === 'amount_desc') {
          const prevAmt = Number(prev.amount_cents);
          const curAmt = Number(cur.amount_cents);
          assert.ok(
            prevAmt > curAmt || (prevAmt === curAmt && String(prev.id) > String(cur.id)),
            `amount_desc ordering violated at index ${i}`,
          );
        } else {
          const prevUs = specById.get(String(prev.id)).updated_offset_us;
          const curUs = specById.get(String(cur.id)).updated_offset_us;
          assert.ok(
            prevUs > curUs || (prevUs === curUs && String(prev.id) > String(cur.id)),
            `updated_desc microsecond ordering violated at index ${i}`,
          );
        }
      }

      // Verify linked_count was hydrated across pages 1, 2, and 3
      for (const linkedId of linkedDealIds) {
        const found = collected.find((d) => String(d.id) === linkedId);
        assert.ok(found, `missing linked deal ${linkedId}`);
        assert.equal(found.linked_count, 1);
      }
    }

    // Tampered and mismatched cursors -> 400 INVALID_CURSOR
    const amountCursor = encodePipelineStageCursor({
      s: 'amount_desc',
      v: 500_000,
      id: seededDeals[0].id,
    });
    const invalidCursors = [
      { sort: 'amount_desc', cursor: '!!!not-base64url!!!' },
      { sort: 'amount_desc', cursor: Buffer.from('{}', 'utf8').toString('base64url') },
      { sort: 'updated_desc', cursor: amountCursor },
      {
        sort: 'amount_desc',
        cursor: Buffer.from(JSON.stringify({ s: 'amount_desc', v: 100, id: 'not-a-uuid' }), 'utf8').toString('base64url'),
      },
      {
        sort: 'updated_desc',
        cursor: Buffer.from(JSON.stringify({ s: 'updated_desc', v: 'not-a-date', id: seededDeals[0].id }), 'utf8').toString('base64url'),
      },
      {
        sort: 'updated_desc',
        cursor: Buffer.from(JSON.stringify({ s: 'updated_desc', v: '2026-02-31T12:00:00.000000Z', id: seededDeals[0].id }), 'utf8').toString('base64url'),
      },
      {
        sort: 'updated_desc',
        cursor: Buffer.from(JSON.stringify({ s: 'updated_desc', v: '2026-04-31T12:00:00.000000Z', id: seededDeals[0].id }), 'utf8').toString('base64url'),
      },
      {
        sort: 'updated_desc',
        cursor: Buffer.from(JSON.stringify({ s: 'updated_desc', v: '0000-01-01T00:00:00.000000Z', id: seededDeals[0].id }), 'utf8').toString('base64url'),
      },
      {
        sort: 'amount_desc',
        cursor: Buffer.from(JSON.stringify({ s: 'amount_desc', v: '9999999999999999999', id: seededDeals[0].id }), 'utf8').toString('base64url'),
      },
      {
        sort: 'amount_desc',
        cursor: Buffer.from(JSON.stringify({ s: 'amount_desc', v: '9223372036854775808', id: seededDeals[0].id }), 'utf8').toString('base64url'),
      },
      {
        sort: 'amount_desc',
        cursor: Buffer.from(JSON.stringify({ s: 'amount_desc', v: '-9223372036854775809', id: seededDeals[0].id }), 'utf8').toString('base64url'),
      },
    ];
    for (const tc of invalidCursors) {
      const bad = await apiJson(
        `/v1/pipelines/sales/stages/proposal/deals?limit=10&sort=${tc.sort}&cursor=${encodeURIComponent(tc.cursor)}`,
        { headers: headersFor('admin_1', 'admin') },
      );
      assert.equal(bad.status, 400, `expected 400 for cursor ${tc.cursor}, got ${bad.status}: ${bad.text}`);
      assert.equal(bad.json.error?.code, 'INVALID_CURSOR');
    }

    // 404 on unknown pipeline or stage
    const missingStage = await apiJson('/v1/pipelines/sales/stages/nonexistent/deals', {
      headers: headersFor('admin_1', 'admin'),
    });
    assert.equal(missingStage.status, 404);
    assert.equal(missingStage.json.error?.code, 'STAGE_NOT_FOUND');

    const missingPipeline = await apiJson('/v1/pipelines/nonexistent/stages/proposal/deals', {
      headers: headersFor('admin_1', 'admin'),
    });
    assert.equal(missingPipeline.status, 404);
    assert.equal(missingPipeline.json.error?.code, 'PIPELINE_NOT_FOUND');
  });

  it('enforces SQL RBAC row_scope (owned, team, all), visibility_scope (org, team, owner_only), and concealed amount_cents without leaks', async () => {
    // 1. alice: row_scope = 'owned' (sees ONLY alice's deals including alice's owner_only and team deals)
    const aliceExpected = seededDeals.filter((d) => d.owner_id === 'alice');
    const aliceOpenExpected = aliceExpected.filter((d) => d.status === 'open');
    const aliceBoard = await apiJson('/v1/pipelines/sales/board?stage_limit=10', {
      headers: headersFor('alice', 'rep'),
    });
    assert.equal(aliceBoard.status, 200, aliceBoard.text);
    assert.equal(aliceBoard.json.totals.dealCount, aliceExpected.length);
    assert.equal(aliceBoard.json.totals.openDealCount, aliceOpenExpected.length);
    assert.deepEqual(aliceBoard.json.totals.totalsByCurrency, summarizeExpected(aliceExpected).totalsByCurrency);
    assert.deepEqual(aliceBoard.json.totals.openTotalsByCurrency, summarizeExpected(aliceOpenExpected).totalsByCurrency);
    assert.deepEqual(aliceBoard.json.availableOwners, ['alice']);
    for (const col of aliceBoard.json.columns) {
      for (const d of col.deals) {
        assert.equal(d.owner_id, 'alice');
      }
    }

    // 2. bob: row_scope = 'team' with teamAlphaId + teammate 'alice'
    // Visible: bob's own deals (all scopes) + alice's deals whose visibility_scope is 'org' OR ('team' AND team_id=teamAlphaId)
    // Excluded: alice's owner_only deal, all of charlie's deals, all unowned deals
    const bobExpected = seededDeals.filter((d) => {
      const inRowScope = d.owner_id === 'bob' || d.owner_id === 'alice';
      const inVisScope =
        d.owner_id === 'bob' ||
        d.visibility_scope === 'org' ||
        (d.visibility_scope === 'team' && d.team_id === teamAlphaId);
      return inRowScope && inVisScope;
    });
    const bobBoard = await apiJson('/v1/pipelines/sales/board?stage_limit=10', {
      headers: headersFor('bob', 'rep', { 'x-archway-team-ids': `${teamAlphaId},alice` }),
    });
    assert.equal(bobBoard.status, 200, bobBoard.text);
    assert.equal(bobBoard.json.totals.dealCount, bobExpected.length);
    assert.deepEqual(bobBoard.json.totals.totalsByCurrency, summarizeExpected(bobExpected).totalsByCurrency);
    const bobPage = await apiJson('/v1/pipelines/sales/stages/proposal/deals?limit=100', {
      headers: headersFor('bob', 'rep', { 'x-archway-team-ids': `${teamAlphaId},alice` }),
    });
    assert.equal(bobPage.status, 200);
    const aliceOwnerOnly = seededDeals.find((d) => d.owner_id === 'alice' && d.visibility_scope === 'owner_only');
    assert.ok(!bobPage.json.deals.some((d) => d.id === aliceOwnerOnly.id), 'leaked alice owner_only deal to bob');
    assert.ok(!bobPage.json.deals.some((d) => d.owner_id === 'charlie' || d.owner_id === null));

    // 3. rep_unrestricted: row_scope = 'all', no team memberships
    // Sees ONLY visibility_scope = 'org' deals (excludes all owner_only and team deals of others)
    const orgOnlyExpected = seededDeals.filter((d) => d.visibility_scope === 'org');
    const repAllBoard = await apiJson('/v1/pipelines/sales/board?stage_limit=25', {
      headers: headersFor('rep_unrestricted', 'rep'),
    });
    assert.equal(repAllBoard.status, 200, repAllBoard.text);
    assert.equal(repAllBoard.json.totals.dealCount, orgOnlyExpected.length);
    assert.deepEqual(repAllBoard.json.totals.totalsByCurrency, summarizeExpected(orgOnlyExpected).totalsByCurrency);

    // 4. viewer_masked: concealed amount_cents -> totals money zeroed, default sort falls back to updated_desc, explicit amount_desc forbidden
    const maskedBoard = await apiJson('/v1/pipelines/sales/board?stage_limit=10', {
      headers: headersFor('viewer_masked', 'rep'),
    });
    assert.equal(maskedBoard.status, 200, maskedBoard.text);
    assert.equal(maskedBoard.json.sort, 'updated_desc');
    assert.equal(maskedBoard.json.totals.dealCount, orgOnlyExpected.length);
    assert.equal(maskedBoard.json.totals.rawCents, 0);
    assert.equal(maskedBoard.json.totals.weightedCents, 0);
    for (const entry of Object.values(maskedBoard.json.totals.totalsByCurrency)) {
      assert.equal(entry.rawCents, 0);
      assert.equal(entry.weightedCents, 0);
    }
    for (const col of maskedBoard.json.columns) {
      assert.equal(col.rawCents, 0);
      assert.equal(col.weightedCents, 0);
      for (const d of col.deals) {
        assert.equal('amount_cents' in d, false);
        assert.equal('weighted_cents' in d, false);
      }
    }

    const probeSort = await apiJson('/v1/pipelines/sales/stages/proposal/deals?sort=amount_desc', {
      headers: headersFor('viewer_masked', 'rep'),
    });
    assert.equal(probeSort.status, 403);
    assert.equal(probeSort.json.error?.code, 'RBAC_FIELD_FORBIDDEN');

    // 4b. viewer_masked on /v1/reports/bootstrap and /v1/reports/executive-digest NEVER ranks by amount_desc or emits amount_desc cursors
    const maskedBoot = await apiJson('/v1/reports/bootstrap', {
      headers: headersFor('viewer_masked', 'rep'),
    });
    assert.equal(maskedBoot.status, 200, maskedBoot.text);
    assert.ok(maskedBoot.json.board, 'expected board in /v1/reports/bootstrap');
    assert.equal(maskedBoot.json.board.sort, 'updated_desc');
    assert.equal(maskedBoot.json.board.totals.rawCents, 0);
    assert.equal(maskedBoot.json.board.totals.weightedCents, 0);
    const maskedProposal = maskedBoot.json.board.columns.find((c) => c.stage.slug === 'proposal');
    assert.ok(maskedProposal && maskedProposal.hasMore, 'expected paginated proposal stage in bootstrap');
    assert.equal(typeof maskedProposal.nextCursor, 'string');
    for (const col of maskedBoot.json.board.columns) {
      assert.equal(col.rawCents, 0);
      assert.equal(col.weightedCents, 0);
      if (col.nextCursor) {
        const decoded = JSON.parse(Buffer.from(col.nextCursor, 'base64url').toString('utf8'));
        assert.equal(decoded.s, 'updated_desc', `bootstrap leaked non-updated_desc cursor: ${col.nextCursor}`);
      }
      for (const d of col.deals) {
        assert.equal('amount_cents' in d, false);
        assert.equal('weighted_cents' in d, false);
      }
    }

    const maskedDigest = await apiJson('/v1/reports/executive-digest', {
      method: 'POST',
      headers: headersFor('viewer_masked', 'rep'),
      body: JSON.stringify({}),
    });
    assert.equal(maskedDigest.status, 200, maskedDigest.text);
    assert.equal(maskedDigest.json.ok, true);

    // 5. no_deal_user: deal read forbidden -> 403 on both board and stage deals
    const deniedBoard = await apiJson('/v1/pipelines/sales/board', {
      headers: headersFor('no_deal_user', 'rep'),
    });
    assert.equal(deniedBoard.status, 403);
    const deniedStage = await apiJson('/v1/pipelines/sales/stages/proposal/deals', {
      headers: headersFor('no_deal_user', 'rep'),
    });
    assert.equal(deniedStage.status, 403);
  });

  it('bounds GET /v1/today openDeals and rottingDeals at <= 50 while returning exact SQL-scoped totals across all 61 open deals', async () => {
    const allOpenExpected = seededDeals.filter((d) => d.status === 'open');
    assert.equal(allOpenExpected.length, 61);
    const expectedOpenSummary = summarizeExpected(allOpenExpected);

    const adminToday = await apiJson('/v1/today', {
      headers: headersFor('admin_1', 'admin'),
    });
    assert.equal(adminToday.status, 200, adminToday.text);
    assert.equal(adminToday.json.sqlScopedSummary, true);
    assert.equal(adminToday.json.summary.openDealsCount, 61);
    assert.equal(adminToday.json.summary.rottingDealsCount, expectedOpenSummary.rottingCount);
    assert.deepEqual(adminToday.json.summary.openTotalsByCurrency, expectedOpenSummary.totalsByCurrency);
    assert.equal(adminToday.json.openDeals.length, 50, 'openDeals must be bounded to <= 50');
    assert.ok(adminToday.json.rottingDeals.length <= 50, 'rottingDeals must be bounded to <= 50');
    // Verify numeric descending order (not text order!)
    for (let i = 1; i < adminToday.json.openDeals.length; i += 1) {
      assert.ok(
        Number(adminToday.json.openDeals[i - 1].amount_cents) >= Number(adminToday.json.openDeals[i].amount_cents),
        `today openDeals order violated at index ${i}`,
      );
    }

    // Owned scope on /v1/today preserves exact SQL-scoped totals with no openTotalsPartial flag
    const aliceOpenExpected = seededDeals.filter((d) => d.status === 'open' && d.owner_id === 'alice');
    const aliceToday = await apiJson('/v1/today', {
      headers: headersFor('alice', 'rep'),
    });
    assert.equal(aliceToday.status, 200, aliceToday.text);
    assert.equal(aliceToday.json.summary.openDealsCount, aliceOpenExpected.length);
    assert.equal(aliceToday.json.summary.openTotalsPartial, undefined);
    assert.deepEqual(
      aliceToday.json.summary.openTotalsByCurrency,
      summarizeExpected(aliceOpenExpected).totalsByCurrency,
    );

    // Masked amount_cents on /v1/today zeroes all money and orders openDeals by updated_at DESC (not amount_cents DESC)
    const maskedToday = await apiJson('/v1/today', {
      headers: headersFor('viewer_masked', 'rep'),
    });
    assert.equal(maskedToday.status, 200, maskedToday.text);
    assert.equal(maskedToday.json.summary.openPipelineCents, 0);
    assert.equal(maskedToday.json.summary.weightedPipelineCents, 0);
    for (const entry of Object.values(maskedToday.json.summary.openTotalsByCurrency)) {
      assert.equal(entry.rawCents, 0);
      assert.equal(entry.weightedCents, 0);
    }
    const seededById = new Map(seededDeals.map((s) => [s.id, s]));
    assert.ok(maskedToday.json.openDeals.length >= 2);
    for (let i = 1; i < maskedToday.json.openDeals.length; i += 1) {
      const prevSpec = seededById.get(String(maskedToday.json.openDeals[i - 1].id));
      const curSpec = seededById.get(String(maskedToday.json.openDeals[i].id));
      assert.ok(prevSpec && curSpec);
      assert.ok(
        prevSpec.updated_offset_us > curSpec.updated_offset_us ||
          (prevSpec.updated_offset_us === curSpec.updated_offset_us &&
            String(maskedToday.json.openDeals[i - 1].id) > String(maskedToday.json.openDeals[i].id)),
        `masked /v1/today openDeals must order by updated_at DESC, id DESC (violated at index ${i})`,
      );
    }

    // Unreadable deals on /v1/today gracefully returns empty lists and zero totals
    const noDealsToday = await apiJson('/v1/today', {
      headers: headersFor('no_deal_user', 'rep'),
    });
    assert.equal(noDealsToday.status, 200, noDealsToday.text);
    assert.equal(noDealsToday.json.summary.openDealsCount, 0);
    assert.equal(noDealsToday.json.summary.openPipelineCents, 0);
    assert.deepEqual(noDealsToday.json.summary.openTotalsByCurrency, {});
    assert.deepEqual(noDealsToday.json.openDeals, []);
    assert.deepEqual(noDealsToday.json.rottingDeals, []);
  });

  it('keeps owned-deal openTasks, recentActivities, and upcomingBookings on deals ranked past top 50 in GET /v1/today', async () => {
    const extraDealIds = [];
    let aliceTaskId = '';
    let bobTaskId = '';
    let aliceActivityId = '';
    let bobActivityId = '';
    let aliceBookingId = '';
    let bobBookingId = '';

    try {
      const bobDeal = seededDeals.find((d) => d.owner_id === 'bob' && d.status === 'open');
      assert.ok(bobDeal, 'expected a bob-owned open deal');

      await withOrgTx(appPool, ORG_ID, async (client) => {
        // Alice already has 22 open deals; add 35 more open deals (total 57 > 55)
        // with the final deal having the lowest amount_cents = 100 and fresh stage_entered_at (not rotting).
        const extraSpecs = Array.from({ length: 35 }, (_, idx) => ({
          title: `Alice Overflow Deal #${idx + 1}`,
          amount_cents: idx === 34 ? 100 : 1_000_000 + (34 - idx) * 10_000,
        }));
        const ins = await client.query(
          `INSERT INTO public.crm_deals (
             org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency,
             probability_bps, company_id, owner_id, visibility_scope, stage_entered_at
           )
           SELECT
             $1, u.title, 'sales', 'proposal', 'open', u.amount_cents, 'USD',
             5000, $2::uuid, 'alice', 'org', now() - interval '1 day'
           FROM UNNEST($3::text[], $4::bigint[]) WITH ORDINALITY AS u(title, amount_cents, ord)
           ORDER BY u.ord
           RETURNING id`,
          [ORG_ID, companyNorthstarId, extraSpecs.map((s) => s.title), extraSpecs.map((s) => s.amount_cents)],
        );
        for (const r of ins.rows) extraDealIds.push(String(r.id));
        const deal55PlusId = extraDealIds[extraDealIds.length - 1];

        // Seed 1 unassigned task + 1 buyer email activity + 1 non-host upcoming booking on Alice's Deal #55+
        // plus matching rows on Bob's deal to prove RBAC still excludes Bob's linked items.
        const taskIns = await client.query(
          `INSERT INTO public.crm_tasks (org_id, object_slug, record_id, title, status, priority, assignee_id)
           VALUES
             ($1, 'deal', $2::uuid, 'Follow up on Deal #55 overflow', 'open', 'urgent', NULL),
             ($1, 'deal', $3::uuid, 'Bob private deal task', 'open', 'urgent', NULL)
           RETURNING id, record_id`,
          [ORG_ID, deal55PlusId, bobDeal.id],
        );
        for (const r of taskIns.rows) {
          if (String(r.record_id) === deal55PlusId) aliceTaskId = String(r.id);
          else bobTaskId = String(r.id);
        }

        const actIns = await client.query(
          `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, occurred_at)
           VALUES
             ($1, 'deal', $2::uuid, 'email', 'Buyer replied on Deal #55', 'person', 'buyer@northstar.example', now()),
             ($1, 'deal', $3::uuid, 'email', 'Bob buyer email', 'person', 'buyer@helios.example', now())
           RETURNING id, record_id`,
          [ORG_ID, deal55PlusId, bobDeal.id],
        );
        for (const r of actIns.rows) {
          if (String(r.record_id) === deal55PlusId) aliceActivityId = String(r.id);
          else bobActivityId = String(r.id);
        }

        const bookIns = await client.query(
          `INSERT INTO public.crm_bookings (
             org_id, host_owner_id, guest_email_norm, guest_name, company_name,
             deal_id, slot_start_at, slot_end_at, timezone, status
           )
           VALUES
             ($1, 'se_specialist', 'buyer@northstar.example', 'Maya Deal55', 'Northstar Corp',
              $2::uuid, now() + interval '2 hours', now() + interval '3 hours', 'UTC', 'confirmed'),
             ($1, 'se_specialist', 'buyer@helios.example', 'Bob Guest', 'Helios Labs',
              $3::uuid, now() + interval '4 hours', now() + interval '5 hours', 'UTC', 'confirmed')
           RETURNING id, deal_id`,
          [ORG_ID, deal55PlusId, bobDeal.id],
        );
        for (const r of bookIns.rows) {
          if (String(r.deal_id) === deal55PlusId) aliceBookingId = String(r.id);
          else bobBookingId = String(r.id);
        }
      });

      const deal55PlusId = extraDealIds[extraDealIds.length - 1];
      const aliceToday = await apiJson('/v1/today', {
        headers: headersFor('alice', 'rep'),
      });
      assert.equal(aliceToday.status, 200, aliceToday.text);
      assert.equal(aliceToday.json.summary.openDealsCount, 57);
      assert.equal(aliceToday.json.openDeals.length, 50);
      assert.ok(
        !aliceToday.json.openDeals.some((d) => String(d.id) === deal55PlusId),
        'Deal #55+ must fall outside the top-50 openDeals window',
      );
      assert.ok(
        !aliceToday.json.rottingDeals.some((d) => String(d.id) === deal55PlusId),
        'Deal #55+ must not be in rottingDeals',
      );

      assert.ok(
        aliceToday.json.openTasks.some((t) => String(t.id) === aliceTaskId),
        'expected unassigned task on Deal #55+ to remain visible in /v1/today',
      );
      assert.ok(
        !aliceToday.json.openTasks.some((t) => String(t.id) === bobTaskId),
        'Bob deal task must remain hidden from alice',
      );
      assert.ok(
        aliceToday.json.recentActivities.some((a) => String(a.id) === aliceActivityId),
        'expected buyer email activity on Deal #55+ to remain visible in /v1/today',
      );
      assert.ok(
        !aliceToday.json.recentActivities.some((a) => String(a.id) === bobActivityId),
        'Bob deal activity must remain hidden from alice',
      );
      assert.ok(
        aliceToday.json.upcomingBookings.some((b) => String(b.id) === aliceBookingId),
        'expected upcoming booking on Deal #55+ to remain visible in /v1/today',
      );
      assert.ok(
        !aliceToday.json.upcomingBookings.some((b) => String(b.id) === bobBookingId),
        'Bob deal booking must remain hidden from alice',
      );
    } finally {
      await withOrgTx(appPool, ORG_ID, async (client) => {
        const taskIds = [aliceTaskId, bobTaskId].filter(Boolean);
        if (taskIds.length) await client.query(`DELETE FROM public.crm_tasks WHERE id = ANY($1::uuid[])`, [taskIds]);
        const actIds = [aliceActivityId, bobActivityId].filter(Boolean);
        if (actIds.length) await client.query(`DELETE FROM public.crm_activities WHERE id = ANY($1::uuid[])`, [actIds]);
        const bookIds = [aliceBookingId, bobBookingId].filter(Boolean);
        if (bookIds.length) await client.query(`DELETE FROM public.crm_bookings WHERE id = ANY($1::uuid[])`, [bookIds]);
        if (extraDealIds.length) await client.query(`DELETE FROM public.crm_deals WHERE id = ANY($1::uuid[])`, [extraDealIds]);
      }).catch(() => {});
    }
  });
});
