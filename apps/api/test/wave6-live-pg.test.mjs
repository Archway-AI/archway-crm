import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  runDetachedFromOrgScope,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 6 Live Postgres 18 FORCE RLS E2E: Hybrid Search, Reply-Intent Agent & Simulation Sandbox', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;
  const sandbox = new SandboxMailTransport();
  const ledgerRequests = [];
  const ledgerWarrant = crypto.randomUUID();

  const ORG_A = 'org_wave6_alpha';
  const ORG_B = 'org_wave6_beta';
  const TOKEN = 'wave6_live_token';

  const authHeaders = (orgId = ORG_A) => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': orgId,
    'content-type': 'application/json',
  });

  before(async () => {
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, {
      appRole: 'crm_app',
      appPassword: 'crm_app_wave6_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave6_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: sandbox,
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'replies.archwayai.com',
      replySigningSecret: 'wave6_secret_minimum_32_bytes_value',
      ledger: {
        propose: async input => {
          ledgerRequests.push(input);
          return { status: 'approved', actionId: 'act_w6_1', warrantToken: ledgerWarrant };
        },
        dryRun: async (input) => ({
          verdict: input.risk === 'high' ? 'require_approval' : 'auto_approve',
          reason: 'Mock Action Ledger dry-run policy evaluation',
          policyId: 'pol_w6_high_risk',
          source: 'action_ledger',
        }),
        verifyWarrant: async (token) => ({
          valid: token === ledgerWarrant,
          actionId: 'act_w6_1',
          warrantToken: token,
        }),
        complete: async () => ({ receiptId: 'rcpt_w6_1', status: 'succeeded' }),
      },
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
    if (appPool) await appPool.end();
    if (adminPool) await adminPool.end();
  });

  async function recordConsent(personId, state) {
    const result = await app.request('/v1/objects/person/records/' + personId, {
      method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ consent_state: state }),
    });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).record.consent_state, state);
  }

  it('runs tenant-isolated Hybrid Search, Reply-Intent Classification (including zero-lag opt-out), and Zero-Write Simulation', async () => {
    // Seed Org A and Org B records
    const compA = await app
      .fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            name: 'Alpine Cold-Chain Logistics',
            domain_norm: 'alpinecold.example',
            industry: 'Cold Chain Wholesale',
          }),
        }),
      )
      .then((r) => r.json());
    const personA = await app
      .fetch(
        new Request('http://local/v1/objects/person/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            first_name: 'Elena',
            last_name: 'Vance',
            primary_email_norm: 'elena@alpinecold.example',
            title: 'VP Procurement',
            company_id: compA.record.id,
          }),
        }),
      )
      .then((r) => r.json());
    await recordConsent(personA.record.id, 'granted');
    const dealA = await app
      .fetch(
        new Request('http://local/v1/objects/deal/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Alpine Regional Pallet Rollout',
            pipeline_slug: 'wholesale',
            stage_slug: 'inbound_application',
            amount_cents: 6500000,
            currency: 'USD',
            company_id: compA.record.id,
            primary_person_id: personA.record.id,
          }),
        }),
      )
      .then((r) => r.json());

    // Seed Org B confidential deal to verify zero cross-tenant search leakage
    await app.fetch(
      new Request('http://local/v1/objects/deal/records', {
        method: 'POST',
        headers: authHeaders(ORG_B),
        body: JSON.stringify({
          title: 'Secret Beta Cold-Chain Acquisition',
          pipeline_slug: 'wholesale',
          stage_slug: 'inbound_application',
          amount_cents: 99900000,
          currency: 'USD',
        }),
      }),
    );

    // 1. Hybrid Search strictly scoped to Org A (zero Org B leakage)
    const searchRes = await app.fetch(
      new Request('http://local/v1/search/hybrid', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ query: 'cold chain pallet wholesale', limit: 10 }),
      }),
    );
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.ok(searchJson.hits.length >= 1);
    assert.ok(searchJson.hits.some((h) => h.record_id === dealA.record.id));
    assert.ok(!searchJson.hits.some((h) => String(h.title).includes('Secret Beta')));

    // 2. Reply-Intent Agent: pricing_objection creates pending proposal surfaced in /v1/today
    const replyRes = await app.fetch(
      new Request('http://local/v1/agents/classify-reply', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          from_email: 'elena@alpinecold.example',
          subject: 'Re: Alpine Pallet Rollout',
          body_text: 'Can we look at a 10% discount and Net-45 terms? Slightly over budget.',
        }),
      }),
    );
    assert.equal(replyRes.status, 201);
    const replyJson = await replyRes.json();
    assert.equal(replyJson.classification.intent, 'pricing_objection');
    assert.ok(replyJson.proposal.id);

    const todayA = await app
      .fetch(new Request('http://local/v1/today', { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.ok(todayA.agentProposals.some((p) => p.id === replyJson.proposal.id));

    const todayB = await app
      .fetch(new Request('http://local/v1/today', { headers: authHeaders(ORG_B) }))
      .then((r) => r.json());
    assert.equal(todayB.agentProposals.length, 0);

    // Decide proposal via /v1/agent-proposals/:id/decide
    const decideRes = await app.fetch(
      new Request(`http://local/v1/agent-proposals/${replyJson.proposal.id}/decide`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ decision: 'approve' }),
      }),
    );
    assert.equal(decideRes.status, 200);
    const decideJson = await decideRes.json();
    assert.equal(decideJson.status, 'executed');
    assert.equal(decideJson.ledgerReceiptId, 'rcpt_w6_1');

    // 3. Zero-Write Agent Simulation Sandbox (stage_move to approval-gated closed_won + Action Ledger dry-run)
    const simRes = await app.fetch(
      new Request('http://local/v1/agents/simulate', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          kind: 'stage_move',
          deal_id: dealA.record.id,
          target_stage: 'closed_won',
        }),
      }),
    );
    assert.equal(simRes.status, 200);
    const simJson = await simRes.json();
    assert.equal(simJson.simulation.dry_run, true);
    assert.equal(simJson.simulation.zero_writes, true);
    assert.equal(simJson.simulation.requires_approval, true);
    assert.ok(simJson.simulation.violations.some((v) => v.field === 'close_date'));
    assert.equal(simJson.simulation.ledger_verdict.source, 'action_ledger');
    assert.match(simJson.simulation.simulation_digest, /^sha256:/);

    // Confirm deal stage was NEVER mutated by simulation
    const afterSimDeal = await app
      .fetch(
        new Request(`http://local/v1/objects/deal/records/${dealA.record.id}`, {
          headers: authHeaders(ORG_A),
        }),
      )
      .then((r) => r.json());
    assert.equal(afterSimDeal.record.stage_slug, 'inbound_application');

    // 4. Zero-lag opt-out compliance enforcement flips consent_state='withdrawn' immediately
    const optOutRes = await app.fetch(
      new Request('http://local/v1/agents/classify-reply', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          from_email: 'elena@alpinecold.example',
          subject: 'Stop',
          body_text: 'Please unsubscribe me and do not contact again.',
        }),
      }),
    );
    assert.equal(optOutRes.status, 201);
    const optOutJson = await optOutRes.json();
    assert.equal(optOutJson.classification.intent, 'unsubscribe_optout');
    assert.equal(optOutJson.complianceEnforcement.personUpdated, true);

    const personAfter = await withOrgTx(appPool, ORG_A, async (client) => {
      const r = await client.query(`SELECT consent_state FROM public.crm_people WHERE id = $1`, [
        personA.record.id,
      ]);
      return r.rows[0];
    });
    assert.equal(personAfter.consent_state, 'withdrawn');
  });

  it('delivers an authorized web-form reply to its consenting contact once', async () => {
    const email = 'pat@orchard.example';
    const post = (path, body) => app.request('/v1/' + path, {
      method: 'POST', headers: authHeaders(), body: JSON.stringify(body),
    });
    const person = await post('objects/person/records', { first_name: 'Pat', email });
    assert.equal(person.status, 201);
    const { record } = await person.json();
    const portal = await post('portals/tokens', {
      kind: 'lead_form', slug: 'demo', config: {
        title: 'Request a demo', pipeline_slug: 'wholesale', disable_auto_reply: true, auto_enrich: false,
      },
    });
    assert.equal(portal.status, 201);
    const form = await post('public/forms/' + (await portal.json()).token + '/submit', {
      first_name: 'Pat', email, company_name: 'Orchard', domain: 'orchard.example', notes: 'Please send details.',
    });
    assert.equal(form.status, 201);
    assert.equal((await form.json()).person_id, record.id);
    const list = await app.request('/v1/agent-proposals', { headers: authHeaders() });
    const draft = (await list.json()).proposals.find(p => p.person_id === record.id && p.intent === 'inbound_lead_qualification');
    assert.equal(draft.payload_json.recipient_email, email);
    const decide = (body = {}) => post('agent-proposals/' + draft.id + '/decide', { decision: 'approve', ...body });
    const before = sandbox.sent.length;
    await recordConsent(record.id, 'unknown');
    assert.equal((await decide()).status, 403);
    assert.equal(sandbox.sent.length, before);
    await recordConsent(record.id, 'granted');
    const changed = await decide({ expected_recipient: 'other@orchard.example' });
    assert.equal(changed.status, 409);
    assert.equal((await changed.json()).error.code, 'RECIPIENT_CHANGED');
    assert.equal(sandbox.sent.length, before);
    const result = await decide({ expected_recipient: email });
    assert.equal(result.status, 200);
    const response = await result.json();
    assert.equal(response.status, 'executed');
    assert.equal(sandbox.sent.length - before, 1, 'a successful email decision must deliver the form reply');
    const sent = sandbox.sent.at(-1);
    assert.deepEqual(sent.to, [email]);
    assert.equal(sent.from, 'quotes@archwayai.com');
    assert.equal(sent.text, draft.draft_reply_text);
    assert.equal(sent.messageId, response.providerMessageId);
    assert.equal(ledgerRequests.at(-1).target, 'proposal:' + draft.id);
    assert.equal(ledgerRequests.at(-1).input.recipient_email, email);
    assert.equal(response.ledgerReceiptId, 'rcpt_w6_1');
    assert.equal((await decide()).status, 409);
    assert.equal(sandbox.sent.length - before, 1);
  });

  async function approvalFixture({
    overlap = false, loseAck = false, loseReceipt = false, messageId = 'accepted', overrides = {},
    consent = 'granted', ledger = true, mailFrom = 'rep@wholesale.example',
  } = {}) {
    const effects = [];
    const proposals = [];
    const messages = [];
    const actions = new Map();
    const approvedWarrant = crypto.randomUUID();
    const bothAuthorized = Promise.withResolvers();
    let authorizations = 0;
    const handler = () => createCrmApp({
      repo: new CrmRepository(appPool),
      mail: {
        provider: 'sandbox',
        async send(message) {
          messages.push(message);
          effects.push(['send', message.idempotencyKey]);
          if (loseAck) throw new Error('Simulated acknowledgement lost after acceptance');
          return { provider: 'sandbox', messageId };
        },
      },
      mailFrom, replyToDomain: 'reply.wholesale.example',
      replySigningSecret: 'wave6_secret_minimum_32_bytes_value',
      ledger: !ledger ? undefined : {
        async propose(request) {
          proposals.push(request);
          // The fixture warrant covers only the first revision. Retries reuse its action.
          const key = request.idempotencyKey;
          if (!actions.has(key)) actions.set(key, actions.size ? 'act_revision_' + actions.size : 'act_fixture');
          return { status: 'pending_approval', actionId: actions.get(key), approvalUrl: '/review' };
        },
        async verifyWarrant(token) {
          if (token === 'war_v1_other') return { valid: true, actionId: 'act_other', warrantToken: token };
          if (token !== approvedWarrant) return { valid: false, reason: 'Invalid fixture warrant' };
          if (overlap) {
            if (++authorizations === 2) bothAuthorized.resolve();
            await bothAuthorized.promise;
          }
          return { valid: true, actionId: 'act_fixture', warrantToken: token };
        },
        async complete(id, _token, outcome) {
          effects.push(['ledger', id, outcome]);
          if (loseReceipt) throw new Error('Simulated ledger receipt lost');
          return { receiptId: 'receipt_fixture', status: outcome };
        },
      },
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
    }).app;
    const primary = handler();
    const second = handler();
    const post = (server, path, body, org = ORG_A) => server.request('/v1/' + path, {
      method: 'POST', headers: authHeaders(org), body: JSON.stringify(body),
    });
    const email = crypto.randomUUID() + '@synthetic.example';
    const person = await post(primary, 'objects/person/records', { first_name: 'Rae', email });
    assert.equal(person.status, 201);
    const { record } = await person.json();
    await recordConsent(record.id, consent);
    const queued = await post(primary, 'agent-proposals', {
      kind: 'reply_response', risk: 'high', headline: 'Reply to buyer', rationale: 'Buyer asked for details',
      object_slug: 'person', record_id: record.id, person_id: record.id, payload: { from_email: email },
      draft_reply_text: 'Here are the requested details.',
      ...overrides,
    });
    assert.equal(queued.status, 201);
    const { proposal } = await queued.json();
    const decide = (body = {}, server = primary, org = ORG_A) => post(
      server, 'agent-proposals/' + proposal.id + '/decide',
      { decision: 'approve', warrant_token: approvedWarrant, ...body }, org,
    );
    return { effects, proposals, messages, decide, second, id: proposal.id, personId: record.id, email };
  }

  it('rejects a changed expected recipient before proposing or claiming the draft', async () => {
    const { effects, proposals, decide } = await approvalFixture();
    const changed = await decide({ expected_recipient: 'another@synthetic.example' });
    assert.equal(changed.status, 409);
    assert.equal((await changed.json()).error.code, 'RECIPIENT_CHANGED');
    assert.deepEqual(proposals, []);
    assert.deepEqual(effects, []);
    assert.equal((await decide({ decision: 'decline' })).status, 200);
  });

  it('binds approval to the edited subject and body and delivers only the reviewed revision', async () => {
    const { effects, proposals, messages, decide, second, id, email, personId } = await approvalFixture();
    const reviewed = {
      expected_recipient: email.toUpperCase(),
      edited_reply_subject: 'Delivery on Friday',
      edited_reply_text: 'Your order arrives Friday.',
    };
    const pending = await decide({ ...reviewed, warrant_token: undefined });
    assert.equal(pending.status, 202);
    const request = proposals[0];
    assert.ok(request.idempotencyKey);
    assert.equal(request.input.recipient_email, email);
    assert.equal(request.input.person_id, personId);
    assert.equal(request.input.sender_email, 'rep@wholesale.example');

    for (const change of [
      { edited_reply_subject: 'Delivery on Monday' },
      { edited_reply_text: 'Your order arrives Monday.' },
    ]) {
      const stale = await decide({ ...reviewed, ...change }, second);
      assert.equal(stale.status, 403);
      assert.equal((await stale.json()).error.code, 'INVALID_WARRANT');
      assert.notEqual(proposals.at(-1).idempotencyKey, request.idempotencyKey);
      assert.notEqual(proposals.at(-1).input.content_sha256, request.input.content_sha256);
      assert.deepEqual(effects, []);
    }

    const accepted = await decide(reviewed, second);
    assert.equal(accepted.status, 200);
    assert.equal(proposals.at(-1).idempotencyKey, request.idempotencyKey);
    assert.deepEqual(proposals.at(-1).input, request.input);
    assert.deepEqual(effects, [['send', 'agent_prop_' + id], ['ledger', 'act_fixture', 'succeeded']]);
    assert.deepEqual(messages[0].to, [email]);
    assert.equal(messages[0].subject, reviewed.edited_reply_subject);
    assert.equal(messages[0].text, reviewed.edited_reply_text);
    assert.equal((await decide(reviewed)).status, 409);
    assert.equal(messages.length, 1);
  });

  it('does not execute a draft without an unambiguous authorized recipient and body', async () => {
    for (const overrides of [
      { payload: {} },
      { payload: { simulated: true } },
      { payload: { from_email: 'not-an-address' } },
      { payload: { from_email: 'a@other.example', recipient_email: null } },
      { payload: { from_email: 'a@other.example', recipient_email: 'b@other.example' } },
      { draft_reply_text: ' ' },
      { intent: 'web_intent_signal' },
      { intent: 'gtm_router_high_lane' },
    ]) {
      const { effects, decide } = await approvalFixture({ overrides });
      assert.equal((await decide()).status, 409);
      assert.deepEqual(effects, []);
      assert.equal((await decide({ decision: 'decline' })).status, 200);
    }
  });

  it('rejects missing ledger, wrong action and unknown consent before sending', async () => {
    for (const options of [{ ledger: false }, { consent: 'unknown' }, { body: { warrant_token: 'war_v1_other' } }]) {
      const { effects, decide } = await approvalFixture(options);
      assert.equal((await decide(options.body)).status, 403);
      assert.deepEqual(effects, []);
      assert.equal((await decide({ decision: 'decline' })).status, 200);
    }
  });

  it('rejects an invalid configured sender without claiming the reply', async () => {
    const { effects, decide } = await approvalFixture({ mailFrom: '' });
    assert.equal((await decide()).status, 409);
    assert.deepEqual(effects, []);
    assert.equal((await decide({ decision: 'decline' })).status, 200);
  });

  it('holds a transport response without a message ID', async () => {
    const { effects, decide, id } = await approvalFixture({ messageId: '' });
    assert.equal((await decide()).status, 502);
    assert.equal((await decide()).status, 409);
    assert.deepEqual(effects, [['send', 'agent_prop_' + id], ['ledger', 'act_fixture', 'unknown']]);
  });

  it('never converts a review-only rescue into a send', async () => {
    const { effects, decide } = await approvalFixture({ overrides: {
      intent: 'stale_deal_rescue', risk: 'standard', draft_reply_text: undefined,
      payload: { unsent_draft: { subject: 'Review', text: 'For review only' } },
    } });
    assert.equal((await decide({ edited_reply_subject: 'Turn into mail' })).status, 409);
    assert.equal((await decide({ edited_reply_text: 'Turn into mail' })).status, 409);
    const review = await decide();
    assert.equal(review.status, 200);
    assert.equal((await review.json()).status, 'approved');
    assert.deepEqual(effects, []);
  });

  it('allows only one delivery when two handlers approve the same draft', { timeout: 10000 }, async () => {
    const { effects, decide, second, id } = await approvalFixture({ overlap: true });
    assert.equal((await decide({}, second, ORG_B)).status, 404);
    assert.equal((await decide({ warrant_token: 'invalid' })).status, 403);
    assert.equal((await decide({ warrant_token: undefined })).status, 202);
    assert.deepEqual(effects, []);
    const results = await Promise.all([decide(), decide({}, second)]);
    assert.deepEqual(effects, [['send', 'agent_prop_' + id], ['ledger', 'act_fixture', 'succeeded']]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.equal((await decide({ decision: 'decline' })).status, 409);
    assert.equal((await decide()).status, 409);
    assert.equal(effects.length, 2);
    const audits = await withOrgTx(appPool, ORG_A, client => client.query(
      "SELECT action FROM public.crm_audit_events WHERE record_id=$1 AND action='agent_proposal.executed'", [id],
    ));
    assert.equal(audits.rows.length, 1);
  });

  it('holds an uncertain delivery for reconciliation across handlers', async () => {
    const { effects, decide, second, id } = await approvalFixture({ loseAck: true });
    const first = await decide();
    const retry = await decide({}, second);
    assert.deepEqual(effects, [['send', 'agent_prop_' + id], ['ledger', 'act_fixture', 'unknown']]);
    assert.equal(first.status, 502);
    assert.equal(retry.status, 409);
    assert.equal((await decide({ decision: 'decline' })).status, 409);
  });

  it('does not resend delivered mail if the ledger receipt is lost', async () => {
    const { effects, decide, second, id } = await approvalFixture({ loseReceipt: true });
    const first = await decide();
    const retry = await decide({}, second);
    assert.deepEqual(effects, [['send', 'agent_prop_' + id], ['ledger', 'act_fixture', 'succeeded']]);
    assert.equal(first.status, 502);
    assert.equal((await first.json()).error.code, 'LEDGER_RECEIPT_UNCONFIRMED');
    assert.equal(retry.status, 409);
  });

  // Simulated requests must not inherit the locking transaction through AsyncLocalStorage.
  const independentApproval = decide => runDetachedFromOrgScope(decide);

  async function waitForRowWaiter(client, finished = () => false) {
    const deadline = Date.now() + 5000;
    while (!finished()) {
      const { rows } = await client.query(
        'SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1',
      );
      if (rows.length) return;
      assert.ok(Date.now() < deadline, 'approval did not reach the locked rows');
    }
  }

  it('honors consent withdrawn while the approval waits to claim a draft', async () => {
    const { effects, decide, id, personId } = await approvalFixture();
    let pending;
    await withOrgTx(appPool, ORG_A, async client => {
      // Pause at either the person or proposal row, without relying on a timing delay.
      await client.query('SELECT id FROM public.crm_people WHERE id=$1 FOR UPDATE', [personId]);
      await client.query('SELECT id FROM public.crm_agent_proposals WHERE id=$1 FOR UPDATE', [id]);
      pending = independentApproval(decide);
      await waitForRowWaiter(client);
      await client.query("UPDATE public.crm_people SET consent_state='withdrawn' WHERE id=$1", [personId]);
    });
    const result = await pending;
    assert.deepEqual(effects, []);
    assert.equal(result.status, 403);
    assert.equal((await result.json()).error.code, 'CONSENT_WITHDRAWN');
  });

  it('does not hold up the mailbox contact refresh while a reply expires the draft', async () => {
    const { effects, decide, id, personId } = await approvalFixture();
    let pending;
    let finished = false;
    const eligible = await withOrgTx(appPool, ORG_A, async client => {
      await client.query("UPDATE public.crm_agent_proposals SET status='expired' WHERE id=$1", [id]);
      pending = independentApproval(decide).finally(() => { finished = true; });
      await waitForRowWaiter(client, () => finished);
      const result = await client.query('SELECT id FROM public.crm_people WHERE id=$1 FOR NO KEY UPDATE SKIP LOCKED', [personId]);
      return result.rowCount;
    });
    assert.equal((await pending).status, 409);
    assert.deepEqual(effects, []);
    assert.equal(eligible, 1, 'mailbox scoring would wait on the approval holding its contact');
  });

  it('keeps a draft pending when its address disappears or is reassigned', async () => {
    const { effects, decide, personId, email } = await approvalFixture();
    await withOrgTx(appPool, ORG_A, client => client.query(
      'UPDATE public.crm_people SET archived_at=now() WHERE id=$1', [personId],
    ));
    assert.equal((await decide()).status, 409);
    const replacement = await app.request('/v1/objects/person/records', {
      method: 'POST', headers: authHeaders(),
      body: JSON.stringify({ first_name: 'Lee', email, consent_state: 'granted' }),
    });
    assert.equal(replacement.status, 201);
    const result = await decide();
    assert.equal(result.status, 409);
    assert.equal((await result.json()).error.code, 'RECIPIENT_CHANGED');
    assert.deepEqual(effects, []);
    assert.equal((await decide({ decision: 'decline' })).status, 200);
  });

  it('keeps a declined draft terminal', async () => {
    const { effects, decide, second } = await approvalFixture();
    assert.equal((await decide({ decision: 'decline' })).status, 200);
    assert.equal((await decide({}, second)).status, 409);
    assert.deepEqual(effects, []);
  });
});
