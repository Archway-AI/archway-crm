import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConnectionsEventEmitter, createCrmApp } from '../dist/index.js';

function createMockPool() {
  return {
    connect: async () => ({
      query: async () => ({ rows: [] }),
      release: () => {},
    }),
  };
}

function createMockRepo() {
  const quotes = new Map([
    [
      'qt_1',
      {
        id: 'qt_1',
        deal_id: 'deal_1',
        version_num: 1,
        title: 'Northstar Wholesale Q2',
        status: 'draft',
        total_cents: 4800000,
        currency: 'USD',
        recipient_email: 'maya@northstarroasters.com',
      },
    ],
  ]);
  const deals = new Map([
    [
      'deal_1',
      {
        id: 'deal_1',
        title: 'Northstar Q2 Rollout',
        pipeline_slug: 'wholesale_b2b',
        stage_slug: 'proposal',
        amount_cents: 4800000,
        currency: 'USD',
      },
    ],
  ]);
  const activities = [];
  const calls = [];

  return {
    pool: createMockPool(),
    quotes,
    deals,
    activities,
    calls,
    async getQuote(_ctx, id) {
      const q = quotes.get(id);
      if (!q) throw new Error(`quote not found: ${id}`);
      return { ...q };
    },
    async markQuoteIssued(_ctx, id, opts) {
      const q = quotes.get(id);
      const updated = {
        ...q,
        status: 'sent',
        ledger_action_id: opts.ledgerActionId,
        ledger_receipt_id: opts.ledgerReceiptId,
        provider_message_id: opts.providerMessageId,
      };
      quotes.set(id, updated);
      calls.push(['markQuoteIssued', id, opts]);
      return updated;
    },
    async markQuotePendingApproval(_ctx, id, opts) {
      const q = quotes.get(id);
      const updated = { ...q, status: 'pending_approval', ledger_action_id: opts.ledgerActionId };
      quotes.set(id, updated);
      calls.push(['markQuotePendingApproval', id, opts]);
      return updated;
    },
    async markQuoteDeclined(_ctx, id, opts) {
      const q = quotes.get(id);
      const updated = { ...q, status: 'superseded' };
      quotes.set(id, updated);
      calls.push(['markQuoteDeclined', id, opts]);
      return updated;
    },
    async getRecord(_ctx, slug, id) {
      if (slug === 'deal') {
        const d = deals.get(id);
        if (!d) throw new Error(`deal not found: ${id}`);
        return { record: { ...d }, redirectedFrom: null };
      }
      throw new Error(`unexpected getRecord(${slug}, ${id})`);
    },
    async updateRecord(_ctx, slug, id, patch, opts) {
      calls.push(['updateRecord', slug, id, patch, opts]);
      const d = deals.get(id);
      const updated = { ...d, ...patch };
      deals.set(id, updated);
      return updated;
    },
    async createActivity(_ctx, input) {
      const act = { id: `act_${activities.length + 1}`, ...input };
      activities.push(act);
      return act;
    },
  };
}

function createMockLedger(mode = 'pending_approval') {
  let seq = 0;
  return {
    mode,
    completed: [],
    async propose(input) {
      const actionId = `act_ledger_${++seq}`;
      if (this.mode === 'approved') {
        return { status: 'approved', actionId, warrantToken: `war_${actionId}` };
      }
      if (this.mode === 'denied') {
        return { status: 'denied', actionId, reason: 'Blocked by test policy' };
      }
      return {
        status: 'pending_approval',
        actionId,
        approvalUrl: `https://ledger.archwayai.com/requests/${actionId}`,
      };
    },
    async verifyWarrant(token) {
      if (!token.startsWith('war_')) {
        return { valid: false, actionId: '', warrantToken: token, reason: 'bad token' };
      }
      return { valid: true, actionId: token.slice(4), warrantToken: token };
    },
    async complete(actionId, warrantToken, outcome, providerRef) {
      this.completed.push({ actionId, warrantToken, outcome, providerRef });
      return { receiptId: `rcpt_${actionId}`, status: outcome };
    },
  };
}

async function readNextChunk(reader) {
  const { value, done } = await reader.read();
  if (done) return '';
  return new TextDecoder().decode(value);
}

describe('CRM API SSE isolation, governed decisions, and 18-tool MCP', () => {
  it('enforces strict per-org SSE isolation and cleans up subscribers on disconnect', async () => {
    const repo = createMockRepo();
    const events = new ConnectionsEventEmitter();
    const { app } = createCrmApp({
      repo,
      events,
      mail: { send: async () => ({ provider: 'mock', messageId: 'msg_1', replyTo: null }) },
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'replies.archwayai.com',
      replySigningSecret: 'test_secret_32_bytes_minimum_value',
      auth: { standaloneToken: 'tok_test' },
    });

    const acAlpha = new AbortController();
    const acBeta = new AbortController();

    const resAlpha = await app.fetch(
      new Request('http://local/v1/events/stream', {
        headers: { authorization: 'Bearer tok_test', 'x-archway-org-id': 'org_alpha' },
        signal: acAlpha.signal,
      }),
    );
    const resBeta = await app.fetch(
      new Request('http://local/v1/events/stream', {
        headers: { authorization: 'Bearer tok_test', 'x-archway-org-id': 'org_beta' },
        signal: acBeta.signal,
      }),
    );

    assert.equal(resAlpha.status, 200);
    assert.equal(resBeta.status, 200);
    assert.match(resAlpha.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.equal(events.subscriberCount('org_alpha'), 1);
    assert.equal(events.subscriberCount('org_beta'), 1);

    const readerAlpha = resAlpha.body.getReader();
    const readerBeta = resBeta.body.getReader();

    const readyAlpha = await readNextChunk(readerAlpha);
    const readyBeta = await readNextChunk(readerBeta);
    assert.match(readyAlpha, /event: ready/);
    assert.match(readyAlpha, /"org_id":"org_alpha"/);
    assert.match(readyBeta, /"org_id":"org_beta"/);

    // Emit org-isolated events
    await events.emit('org_alpha', 'crm_quote_issued', { quote_id: 'qt_alpha_only' });
    await events.emit('org_beta', 'crm_deal_won', { deal_id: 'deal_beta_only' });

    const chunkAlpha = await readNextChunk(readerAlpha);
    const chunkBeta = await readNextChunk(readerBeta);

    assert.match(chunkAlpha, /crm_quote_issued/);
    assert.match(chunkAlpha, /qt_alpha_only/);
    assert.doesNotMatch(chunkAlpha, /deal_beta_only/);
    assert.doesNotMatch(chunkAlpha, /org_beta/);

    assert.match(chunkBeta, /crm_deal_won/);
    assert.match(chunkBeta, /deal_beta_only/);
    assert.doesNotMatch(chunkBeta, /qt_alpha_only/);
    assert.doesNotMatch(chunkBeta, /org_alpha/);

    // Clean disconnect removes all listeners
    await readerAlpha.cancel();
    await readerBeta.cancel();
    assert.equal(events.subscriberCount(), 0);
  });

  it('executes closed-loop quote decisions (pending_approval, approved send, and decline)', async () => {
    const repo = createMockRepo();
    const ledger = createMockLedger('pending_approval');
    const sentEmails = [];
    const { app, events } = createCrmApp({
      repo,
      ledger,
      mail: {
        send: async (msg) => {
          sentEmails.push(msg);
          return { provider: 'resend', messageId: 're_msg_99', replyTo: msg.replyTo ?? null };
        },
      },
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'replies.archwayai.com',
      replySigningSecret: 'test_secret_32_bytes_minimum_value',
      auth: { standaloneToken: 'tok_test', defaultOrgId: 'org_archwayai' },
    });

    // 1. Approve -> pending_approval (202 + Action Ledger approvalUrl)
    const pendingRes = await app.fetch(
      new Request('http://local/v1/quotes/qt_1/decide', {
        method: 'POST',
        headers: {
          authorization: 'Bearer tok_test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approve' }),
      }),
    );
    assert.equal(pendingRes.status, 202);
    const pendingJson = await pendingRes.json();
    assert.equal(pendingJson.status, 'pending_approval');
    assert.match(pendingJson.approvalUrl, /ledger\.archwayai\.com/);
    assert.equal(repo.quotes.get('qt_1').status, 'pending_approval');

    // 2. Approve when Action Ledger grants warrant -> sends Lane 2 email + completes receipt (200)
    ledger.mode = 'approved';
    const sentRes = await app.fetch(
      new Request('http://local/v1/quotes/qt_1/decide', {
        method: 'POST',
        headers: {
          authorization: 'Bearer tok_test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approve' }),
      }),
    );
    assert.equal(sentRes.status, 200);
    const sentJson = await sentRes.json();
    assert.equal(sentJson.status, 'sent');
    assert.equal(sentJson.provider, 'resend');
    assert.match(sentJson.ledgerReceiptId, /^rcpt_/);
    assert.equal(sentEmails.length, 1);
    assert.equal(repo.quotes.get('qt_1').status, 'sent');

    // 3. Decline with structured DeclineReasonCode -> superseded (200)
    const declineRes = await app.fetch(
      new Request('http://local/v1/quotes/qt_1/decide', {
        method: 'POST',
        headers: {
          authorization: 'Bearer tok_test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          decision: 'decline',
          reason_code: 'bad_timing',
          note: 'Wait for Q3 budget cycle',
        }),
      }),
    );
    assert.equal(declineRes.status, 200);
    const declineJson = await declineRes.json();
    assert.equal(declineJson.status, 'superseded');
    assert.equal(repo.quotes.get('qt_1').status, 'superseded');
    assert.ok(events.emitted.some((e) => e.event.event_name === 'crm_approval_requested'));
    assert.ok(events.emitted.some((e) => e.event.event_name === 'crm_quote_issued'));
    assert.ok(events.emitted.some((e) => e.event.event_name === 'crm_quote_declined'));
  });

  it('executes closed-loop deal stage approval requests and advertises all 25 MCP tools', async () => {
    const repo = createMockRepo();
    const ledger = createMockLedger('pending_approval');
    const { app } = createCrmApp({
      repo,
      ledger,
      mail: { send: async () => ({ provider: 'mock', messageId: 'msg_1', replyTo: null }) },
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'replies.archwayai.com',
      replySigningSecret: 'test_secret_32_bytes_minimum_value',
      auth: { standaloneToken: 'tok_test', defaultOrgId: 'org_archwayai' },
    });

    // Pending approval stage request
    const reqPending = await app.fetch(
      new Request('http://local/v1/deals/deal_1/request-stage-approval', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_test', 'content-type': 'application/json' },
        body: JSON.stringify({ target_stage: 'negotiation' }),
      }),
    );
    assert.equal(reqPending.status, 202);
    const pendingBody = await reqPending.json();
    assert.equal(pendingBody.status, 'pending_approval');
    assert.match(pendingBody.approvalUrl, /ledger\.archwayai\.com/);
    assert.equal(repo.activities.length, 1);

    // Approved stage request applies patch with hasApprovalWarrant=true
    ledger.mode = 'approved';
    const reqApproved = await app.fetch(
      new Request('http://local/v1/deals/deal_1/request-stage-approval', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_test', 'content-type': 'application/json' },
        body: JSON.stringify({ target_stage: 'negotiation' }),
      }),
    );
    assert.equal(reqApproved.status, 200);
    const approvedBody = await reqApproved.json();
    assert.equal(approvedBody.status, 'approved');
    assert.equal(approvedBody.record.stage_slug, 'negotiation');
    const updateCall = repo.calls.find((c) => c[0] === 'updateRecord');
    assert.equal(updateCall[4].hasApprovalWarrant, true);

    // MCP tools/list advertises all 25 risk-tiered tools over HTTP
    const mcpRes = await app.fetch(
      new Request('http://local/v1/mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_test', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
    );
    assert.equal(mcpRes.status, 200);
    const mcpBody = await mcpRes.json();
    assert.equal(mcpBody.result.tools.length, 25);

    // Reply-intent classification endpoint returns structured classification + SSE event
    const classifyRes = await app.fetch(
      new Request('http://local/v1/agents/classify-reply', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_test', 'content-type': 'application/json' },
        body: JSON.stringify({
          from_email: 'maya@northstarroasters.com',
          subject: 'Re: Quote v1',
          body_text: 'Can we get a 10% discount and Net-45 terms? Slightly over budget.',
        }),
      }),
    );
    assert.equal(classifyRes.status, 201);
    const classifyBody = await classifyRes.json();
    assert.equal(classifyBody.classification.intent, 'pricing_objection');
    assert.equal(classifyBody.classification.extractedSignals.mentionedDiscountPct, 10);
    assert.equal(classifyBody.classification.extractedSignals.netTermsDays, 45);
    assert.equal(classifyBody.aiMeta.provider, 'deterministic');

    // /healthz returns version 0.8.3 and AI provider readiness
    const healthRes = await app.fetch(new Request('http://local/healthz'));
    const healthBody = await healthRes.json();
    assert.equal(healthBody.version, '0.8.3');
    assert.equal(healthBody.ai.provider, 'deterministic');

    // Interactive OpenAPI explorer renders without Bearer auth and /docs redirects to /v1/docs
    const docsRes = await app.fetch(new Request('http://local/v1/docs'));
    assert.equal(docsRes.status, 200);
    assert.match(docsRes.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(docsRes.headers.get('x-content-type-options'), 'nosniff');
    const docsHtml = await docsRes.text();
    assert.ok(docsHtml.includes('/v1/openapi.json'));
    assert.ok(docsHtml.includes('Archway CRM API Explorer'));

    const docsRedirect = await app.fetch(new Request('http://local/docs'));
    assert.equal(docsRedirect.status, 302);
    assert.equal(docsRedirect.headers.get('location'), '/v1/docs');

    const openapiRes = await app.fetch(new Request('http://local/v1/openapi.json'));
    assert.equal(openapiRes.status, 200);
    const openapiJson = await openapiRes.json();
    assert.equal(openapiJson.info.version, '0.8.3');
    assert.ok(openapiJson.paths['/v1/docs']);
    assert.ok(openapiJson.paths['/v1/objects/{slug}/records/{id}']?.delete);
    assert.ok(openapiJson.paths['/v1/records/links/{id}']?.delete);

    // Postgres 23505 unique constraint maps to clean 409 DUPLICATE_RECORD
    repo.createRecord = async () => {
      const err = new Error('duplicate key value violates unique constraint');
      err.code = '23505';
      throw err;
    };
    const dupRes = await app.fetch(
      new Request('http://local/v1/objects/person/records', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_test', 'content-type': 'application/json' },
        body: JSON.stringify({ primary_email_norm: 'maya@northstarroasters.com' }),
      }),
    );
    assert.equal(dupRes.status, 409);
    const dupJson = await dupRes.json();
    assert.equal(dupJson.error.code, 'DUPLICATE_RECORD');

    // Soft-archive and link-delete enforce read_only fail-closed and succeed for operators
    repo.archiveRecord = async (_ctx, slug, id) => ({
      id,
      object_slug: slug,
      archived_at: '2026-12-23T15:00:00.000Z',
    });
    repo.deleteLink = async (_ctx, id) => ({ id, deleted: true });

    const roArchiveRes = await app.fetch(
      new Request('http://local/v1/objects/deal/records/deal_1', {
        method: 'DELETE',
        headers: { authorization: 'Bearer tok_test', 'x-archway-role': 'read_only' },
      }),
    );
    assert.equal(roArchiveRes.status, 403);

    const archiveRes = await app.fetch(
      new Request('http://local/v1/objects/deal/records/deal_1', {
        method: 'DELETE',
        headers: { authorization: 'Bearer tok_test' },
      }),
    );
    assert.equal(archiveRes.status, 200);
    const archiveJson = await archiveRes.json();
    assert.equal(archiveJson.archived.id, 'deal_1');
    assert.equal(archiveJson.archived.object_slug, 'deal');

    const unlinkRes = await app.fetch(
      new Request('http://local/v1/records/links/lnk_1', {
        method: 'DELETE',
        headers: { authorization: 'Bearer tok_test' },
      }),
    );
    assert.equal(unlinkRes.status, 200);
    const unlinkJson = await unlinkRes.json();
    assert.equal(unlinkJson.deleted, true);
  });
});
