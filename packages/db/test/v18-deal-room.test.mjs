import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmWorkspaceRepository, withOrgTx } from '../dist/index.js';
import {
  assertSignerTurn,
  buildPostSignEstateHandoff,
  CrmDealRoomRepository,
  summarizeSignerChain,
} from '../dist/v18-deal-room.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const TABLES = ['crm_deal_room_milestones', 'crm_deal_room_comments', 'crm_quote_signers', 'crm_agent_eval_runs'];

const signer = (email, order, status = 'pending', extra = {}) => ({
  signer_email: email,
  signer_name: email.split('@')[0],
  signer_role: 'business',
  signing_order: order,
  status,
  po_number: null,
  signed_at: status === 'signed' ? '2026-12-20T10:00:00.000Z' : null,
  ...extra,
});

describe('0012 migration structure', () => {
  const sql = readFileSync(new URL('../../../sql/0012_deal_room_map_and_evals.sql', import.meta.url), 'utf8');

  it('creates exactly the four deal room and eval tables, each with the org_id check', () => {
    const created = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS public\.(crm_[a-z_]+) \(([\s\S]*?)\n\);/g)];
    assert.deepEqual(created.map((m) => m[1]).sort(), [...TABLES].sort());
    for (const [, name, body] of created) {
      assert.ok(body.includes("org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$')"), name);
    }
  });

  it('puts every table through FORCE RLS, tenant_isolation, and crm_app grants', () => {
    const loop = /new_tables text\[\] := ARRAY\[([^\]]+)\];([\s\S]*?)END \$\$;/.exec(sql);
    assert.ok(loop);
    assert.deepEqual([...loop[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort(), [...TABLES].sort());
    assert.match(loop[2], /ENABLE ROW LEVEL SECURITY/);
    assert.match(loop[2], /FORCE ROW LEVEL SECURITY/);
    assert.match(loop[2], /CREATE POLICY tenant_isolation[\s\S]*USING \(org_id = [\s\S]*WITH CHECK \(org_id = /);
    assert.match(loop[2], /REVOKE ALL ON TABLE public\.%I FROM PUBLIC/);
    assert.match(loop[2], /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.%I TO crm_app/);
  });
});

describe('sequential signer rules', () => {
  const codeOf = (fn) => {
    try {
      fn();
    } catch (err) {
      return err.code;
    }
    return null;
  };

  it('lets only the earliest pending signer act', () => {
    const chain = [signer('cfo@x.co', 2), signer('legal@x.co', 1), signer('ceo@x.co', 3)];
    assert.equal(assertSignerTurn(chain, ' Legal@X.co ').signer_email, 'legal@x.co');
    assert.equal(codeOf(() => assertSignerTurn(chain, 'cfo@x.co')), 'SIGNER_OUT_OF_ORDER');
    assert.equal(codeOf(() => assertSignerTurn(chain, 'ceo@x.co')), 'SIGNER_OUT_OF_ORDER');
    assert.equal(codeOf(() => assertSignerTurn(chain, 'nobody@x.co')), 'SIGNER_NOT_FOUND');
    assert.equal(summarizeSignerChain(chain).nextPendingSigner.signer_email, 'legal@x.co');
  });

  it('moves to the next signer after a signature and refuses a second one', () => {
    const chain = [signer('legal@x.co', 1, 'signed'), signer('cfo@x.co', 2)];
    assert.equal(assertSignerTurn(chain, 'cfo@x.co').signer_email, 'cfo@x.co');
    assert.equal(codeOf(() => assertSignerTurn(chain, 'legal@x.co')), 'SIGNER_ALREADY_RECORDED');
    assert.equal(summarizeSignerChain(chain).allSigned, false);
  });

  it('lets signers with the same order sign in parallel', () => {
    const chain = [signer('a@x.co', 1), signer('b@x.co', 1), signer('c@x.co', 2)];
    assert.ok(assertSignerTurn(chain, 'a@x.co'));
    assert.ok(assertSignerTurn(chain, 'b@x.co'));
    assert.equal(codeOf(() => assertSignerTurn(chain, 'c@x.co')), 'SIGNER_OUT_OF_ORDER');
  });

  it('stops the chain on a decline', () => {
    const chain = [signer('legal@x.co', 1, 'declined'), signer('cfo@x.co', 2)];
    assert.equal(codeOf(() => assertSignerTurn(chain, 'cfo@x.co')), 'SIGNER_CHAIN_DECLINED');
    assert.deepEqual(summarizeSignerChain(chain), { allSigned: false, nextPendingSigner: null });
  });

  it('is complete only when a non-empty chain is fully signed', () => {
    assert.equal(summarizeSignerChain([]).allSigned, false);
    assert.deepEqual(summarizeSignerChain([signer('a@x.co', 1, 'signed')]), {
      allSigned: true,
      nextPendingSigner: null,
    });
  });
});

describe('buildPostSignEstateHandoff', () => {
  const line = (id, interval, total, extra = {}) => ({
    id,
    name: `Item ${id}`,
    quantity: 1,
    unit_price_cents: total,
    discount_bps: 0,
    line_total_cents: total,
    billing_interval: interval,
    ...extra,
  });
  const base = {
    orgId: 'org_a',
    quote: { id: 'q1', version_num: 2, title: 'Rollout', currency: 'USD', recipient_email: 'buyer@x.co' },
    deal: { id: 'd1', title: 'Rollout deal', owner_id: 'rep_1' },
    company: { id: 'c1', name: 'Northstar', domain_norm: 'x.co', commerce_company_id: 'cc_1' },
    signers: [
      signer('cfo@x.co', 2, 'signed', { signer_role: 'finance', po_number: 'PO-9', signed_at: '2026-12-21T10:00:00.000Z' }),
      signer('legal@x.co', 1, 'signed', { signer_role: 'legal' }),
    ],
    lineItems: [
      // Strings, as pg returns bigint columns.
      line('m', 'monthly', '1000', { selling_plan_id: 'sp_1' }),
      line('a', 'annual', '5000'),
      line('o', 'one_time', '7000', { commerce_variant_id: 'v_1' }),
    ],
  };

  it('sends recurring lines to Subscriptions and one-time lines to Commerce', () => {
    const { subscriptions, commerce } = buildPostSignEstateHandoff(base);
    assert.equal(subscriptions.target, 'archway-subscriptions');
    assert.deepEqual(subscriptions.payload.line_items.map((l) => l.quote_line_item_id), ['m', 'a']);
    assert.equal(subscriptions.payload.line_items[0].selling_plan_id, 'sp_1');
    assert.equal(subscriptions.payload.monthly_total_cents, 1000);
    assert.equal(subscriptions.payload.annual_total_cents, 5000);
    assert.equal(subscriptions.payload.annualized_value_cents, 17000);

    assert.equal(commerce.target, 'archway-commerce');
    assert.deepEqual(commerce.payload.line_items.map((l) => l.quote_line_item_id), ['o']);
    assert.equal(commerce.payload.line_items[0].commerce_variant_id, 'v_1');
    assert.equal(commerce.payload.total_cents, 7000);
    assert.equal(commerce.payload.po_number, 'PO-9');
    assert.equal(commerce.source.signed_at, '2026-12-21T10:00:00.000Z');
  });

  it('always opens a Helpdesk kickoff ticket for the first signer', () => {
    const { helpdesk } = buildPostSignEstateHandoff(base);
    assert.equal(helpdesk.target, 'archway-helpdesk');
    assert.equal(helpdesk.payload.contact_email, 'legal@x.co');
    assert.equal(helpdesk.payload.subject, 'Onboarding kickoff: Northstar');
    assert.equal(helpdesk.payload.assignee_id, 'rep_1');
    assert.match(helpdesk.payload.body_text, /PO number: PO-9/);
    assert.match(helpdesk.payload.body_text, /Item m \(monthly\)[\s\S]*Item o \(one-time\)/);
  });

  it('gives each target its own stable idempotency key', () => {
    const out = buildPostSignEstateHandoff(base);
    const keys = [out.subscriptions, out.commerce, out.helpdesk].map((e) => e.idempotency_key);
    assert.equal(new Set(keys).size, 3);
    assert.deepEqual(buildPostSignEstateHandoff(base), out);
  });

  it('omits an envelope that would have no lines', () => {
    assert.equal(buildPostSignEstateHandoff({ ...base, lineItems: [line('o', 'one_time', 1)] }).subscriptions, null);
    assert.equal(buildPostSignEstateHandoff({ ...base, lineItems: [line('m', 'monthly', 1)] }).commerce, null);
  });

  it('refuses a partly signed quote and an unknown billing interval', () => {
    assert.throws(
      () => buildPostSignEstateHandoff({ ...base, signers: [...base.signers, signer('ceo@x.co', 3)] }),
      { code: 'QUOTE_NOT_FULLY_SIGNED' },
    );
    assert.throws(() => buildPostSignEstateHandoff({ ...base, lineItems: [line('w', 'weekly', 1)] }), {
      code: 'INVALID_DEAL_ROOM_INPUT',
    });
  });

  it('falls back to the quote recipient when there is no signer chain', () => {
    const { helpdesk } = buildPostSignEstateHandoff({ ...base, signers: [] });
    assert.equal(helpdesk.payload.contact_email, 'buyer@x.co');
  });
});

describe('CrmDealRoomRepository on live Postgres 18 under FORCE RLS', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const run = Date.now().toString(36);
  const ORG_A = `org_v18_a_${run}`;
  const ORG_B = `org_v18_b_${run}`;
  const ctx = { orgId: ORG_A, actorId: 'rep_1', actorKind: 'person', sourceKind: 'ui', role: 'rep' };
  // node --test runs files in parallel, and two files migrating one database deadlock.
  // This suite therefore gets its own database and login role.
  const scratch = `crm_v18_test_${run}`;
  const appPassword = 'crm_app_v18_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let repo;
  let dealId;
  let otherDealId;
  let foreignDealId;

  const createDeal = (orgId) =>
    withOrgTx(appPool, orgId, async (client) => {
      const res = await client.query(`INSERT INTO public.crm_deals (org_id, title) VALUES ($1, 'Rollout') RETURNING id`, [
        orgId,
      ]);
      return res.rows[0].id;
    });
  const createQuote = (deal, version, status = 'sent') =>
    withOrgTx(appPool, ORG_A, async (client) => {
      const res = await client.query(
        `INSERT INTO public.crm_quotes (org_id, deal_id, version_num, title, status) VALUES ($1, $2, $3, 'Q', $4) RETURNING id`,
        [ORG_A, deal, version, status],
      );
      return res.rows[0].id;
    });

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    // Twice, because every deploy replays all migrations.
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    repo = new CrmDealRoomRepository(appPool);
    dealId = await createDeal(ORG_A);
    otherDealId = await createDeal(ORG_A);
    foreignDealId = await createDeal(ORG_B);
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('has FORCE RLS on all four tables and still rejects unknown actor kinds', async () => {
    const res = await adminPool.query(
      `SELECT relname FROM pg_class WHERE relname = ANY($1) AND relrowsecurity AND relforcerowsecurity`,
      [TABLES],
    );
    assert.equal(res.rows.length, TABLES.length);
    await assert.rejects(
      withOrgTx(appPool, ORG_A, (client) =>
        client.query(
          `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id)
           VALUES ($1, 'deal', $2, 'email', 's', 'martian', 'x')`,
          [ORG_A, dealId],
        ),
      ),
      { code: '23514' },
    );
  });

  it('shows a buyer question and the seller reply in the team inbox, in the right directions', async () => {
    const quoteId = await createQuote(dealId, 1);
    const question = await repo.addComment(ORG_A, dealId, {
      author_side: 'buyer',
      author_name: 'Maya\nChen',
      author_email: 'Maya@X.co',
      body_text: 'Can we split delivery?',
      quote_id: quoteId,
    });
    await repo.addComment(ORG_A, dealId, { author_side: 'seller', author_name: 'Sam', body_text: 'Yes.' });

    assert.deepEqual((await repo.listComments(ORG_A, dealId)).map((c) => c.author_side), ['buyer', 'seller']);
    const threads = await new CrmWorkspaceRepository(appPool).listInboxThreads(ctx);
    const thread = threads.find((t) => t.record_id === dealId);
    const inbound = thread.messages.find((m) => m.id === question.activity_id);
    assert.equal(inbound.direction, 'inbound');
    assert.equal(inbound.actor_kind, 'buyer');
    assert.equal(inbound.summary, 'Inbound deal room Q&A from Maya Chen (maya@x.co)');
    assert.equal(inbound.body_text, 'Can we split delivery?');
    const reply = thread.messages.find((m) => m.id !== question.activity_id);
    assert.equal(reply.direction, 'outbound');
    assert.equal(reply.summary, 'Deal room reply from Sam');
  });

  it('keeps tenants and deals apart', async () => {
    const comment = { author_side: 'buyer', author_name: 'Eve', body_text: 'hi' };
    await assert.rejects(repo.addComment(ORG_A, foreignDealId, comment), { code: 'DEAL_NOT_FOUND' });
    await assert.rejects(repo.upsertMilestone(ctx, foreignDealId, { title: 'x' }), { code: 'DEAL_NOT_FOUND' });
    const quoteId = await createQuote(dealId, 2);
    await assert.rejects(repo.addComment(ORG_A, otherDealId, { ...comment, quote_id: quoteId }), {
      code: 'QUOTE_NOT_FOUND',
    });
    assert.deepEqual(await repo.listComments(ORG_B, dealId), []);
    assert.deepEqual(await repo.listComments(ORG_A, otherDealId), []);
  });

  it('creates, orders, edits, and completes milestones', async () => {
    const first = await repo.upsertMilestone(ctx, dealId, { title: 'Security review', owner_side: 'buyer', due_date: '2027-01-08' });
    const second = await repo.upsertMilestone(ctx, dealId, { title: 'Kickoff', owner_side: 'seller' });
    assert.deepEqual([first.position, second.position], [0, 1]);
    assert.equal(first.due_date, '2027-01-08');

    const done = await repo.updateMilestoneStatus(ORG_A, dealId, first.id, 'completed', { actingSide: 'buyer' });
    assert.ok(done.completed_at);
    const renamed = await repo.upsertMilestone(ctx, dealId, { id: first.id, title: 'SOC 2 review' });
    assert.equal(renamed.status, 'completed');
    assert.equal(renamed.due_date, '2027-01-08');
    assert.deepEqual(renamed.completed_at, done.completed_at);
    assert.equal((await repo.updateMilestoneStatus(ORG_A, dealId, first.id, 'pending')).completed_at, null);

    await assert.rejects(repo.updateMilestoneStatus(ORG_A, dealId, second.id, 'completed', { actingSide: 'buyer' }), {
      code: 'MILESTONE_SELLER_OWNED',
    });
    await assert.rejects(repo.updateMilestoneStatus(ORG_A, otherDealId, first.id, 'completed'), {
      code: 'MILESTONE_NOT_FOUND',
    });
    await assert.rejects(repo.updateMilestoneStatus(ORG_A, dealId, 'not-a-uuid', 'completed'), {
      code: 'MILESTONE_NOT_FOUND',
    });
    await assert.rejects(repo.upsertMilestone({ ...ctx, role: 'read_only' }, dealId, { title: 'x' }), { code: 'FORBIDDEN' });
    assert.deepEqual((await repo.listMilestones(ORG_A, dealId)).map((m) => m.title), ['SOC 2 review', 'Kickoff']);
  });

  it('signs in order, survives concurrent attempts, and then locks the chain', async () => {
    const quoteId = await createQuote(dealId, 3);
    const chain = [
      { signer_role: 'legal', signer_name: 'Lee', signer_email: 'Legal@x.co' },
      { signer_role: 'finance', signer_name: 'Fay', signer_email: 'cfo@x.co' },
    ];
    await repo.setQuoteSigners(ctx, quoteId, [{ signer_name: 'Old', signer_email: 'old@x.co' }]);
    assert.deepEqual(
      (await repo.setQuoteSigners(ctx, quoteId, chain)).map((s) => [s.signer_email, s.signing_order]),
      [['legal@x.co', 1], ['cfo@x.co', 2]],
    );
    await assert.rejects(repo.recordSignerAction(ORG_A, quoteId, { signer_email: 'cfo@x.co' }), {
      code: 'SIGNER_OUT_OF_ORDER',
    });

    const attempts = await Promise.allSettled(
      [1, 2, 3].map(() => repo.recordSignerAction(ORG_A, quoteId, { signer_email: 'legal@x.co' })),
    );
    const [won, ...extra] = attempts.filter((a) => a.status === 'fulfilled');
    assert.equal(extra.length, 0);
    assert.equal(won.value.allSigned, false);
    assert.equal(won.value.nextPendingSigner.signer_email, 'cfo@x.co');

    await assert.rejects(repo.setQuoteSigners(ctx, quoteId, []), { code: 'SIGNING_IN_PROGRESS' });
    const last = await repo.recordSignerAction(ORG_A, quoteId, { signer_email: 'cfo@x.co', po_number: 'PO-1' });
    assert.equal(last.allSigned, true);
    assert.equal(last.nextPendingSigner, null);
    assert.equal(last.signer.po_number, 'PO-1');
    assert.ok(last.signer.signed_at);
    assert.equal((await repo.listQuoteSigners(ORG_A, quoteId)).length, 2);
    assert.deepEqual(await repo.listQuoteSigners(ORG_B, quoteId), []);
  });

  it('refuses signatures on a superseded quote', async () => {
    const quoteId = await createQuote(dealId, 4);
    await repo.setQuoteSigners(ctx, quoteId, [{ signer_name: 'Lee', signer_email: 'legal@x.co' }]);
    await withOrgTx(appPool, ORG_A, (client) =>
      client.query(`UPDATE public.crm_quotes SET status = 'superseded' WHERE id = $1`, [quoteId]),
    );
    await assert.rejects(repo.recordSignerAction(ORG_A, quoteId, { signer_email: 'legal@x.co' }), {
      code: 'QUOTE_NOT_SIGNABLE',
    });
  });
});
