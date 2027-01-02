import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildSignedRecordReplyTo } from '@archwayai/crm-mail';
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

    // MCP tools/list advertises all 30 risk-tiered tools over HTTP
    const mcpRes = await app.fetch(
      new Request('http://local/v1/mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_test', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
    );
    assert.equal(mcpRes.status, 200);
    const mcpBody = await mcpRes.json();
    assert.equal(mcpBody.result.tools.length, 104);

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

    // /healthz returns version 2.7.0 and AI provider readiness
    const healthRes = await app.fetch(new Request('http://local/healthz'));
    const healthBody = await healthRes.json();
    assert.equal(healthBody.version, '2.7.0');
    assert.equal(healthBody.ai.provider, 'deterministic');

    // Public A2A Agent Card and llms.txt discovery endpoints honor x-forwarded-proto
    const cardRes = await app.fetch(
      new Request('http://api.crm.archwayai.com/v1/agent-card.json', {
        headers: { 'x-forwarded-proto': 'https' },
      }),
    );
    assert.equal(cardRes.status, 200);
    const cardJson = await cardRes.json();
    assert.equal(cardJson.version, '2.7.0');
    assert.equal(cardJson.capabilities.mcp_tools, 104);
    assert.equal(cardJson.endpoints.mcp, 'https://api.crm.archwayai.com/v1/mcp');
    assert.equal(cardJson.authentication.schemes[0].mint_ui, 'http://127.0.0.1:3020/governance');

    const wellKnownCard = await app.fetch(new Request('http://local/.well-known/agent-card.json'));
    assert.equal(wellKnownCard.status, 200);

    const llmsRes = await app.fetch(new Request('http://local/v1/llms.txt'));
    assert.equal(llmsRes.status, 200);
    const llmsTxt = await llmsRes.text();
    assert.ok(llmsTxt.includes('/v1/mcp'));
    assert.ok(llmsTxt.includes('Idempotency-Key'));
    assert.ok(llmsTxt.includes('104-tool MCP'));
    assert.equal(llmsTxt.includes('75 tables'), false);

    // Interactive OpenAPI explorer renders without Bearer auth and /docs redirects to /v1/docs
    const docsRes = await app.fetch(new Request('http://local/v1/docs'));
    assert.equal(docsRes.status, 200);
    assert.match(docsRes.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(docsRes.headers.get('x-content-type-options'), 'nosniff');
    const docsHtml = await docsRes.text();
    assert.ok(docsHtml.includes('/v1/openapi.json'));
    assert.ok(docsHtml.includes('Archway CRM API Explorer'));
    assert.ok(docsHtml.includes('href="http://127.0.0.1:3020"'));
    assert.equal(docsHtml.includes('https://crm.archwayai.com'), false);

    const docsRedirect = await app.fetch(new Request('http://local/docs'));
    assert.equal(docsRedirect.status, 302);
    assert.equal(docsRedirect.headers.get('location'), '/v1/docs');

    const openapiRes = await app.fetch(new Request('http://local/v1/openapi.json'));
    assert.equal(openapiRes.status, 200);
    const openapiJson = await openapiRes.json();
    assert.equal(openapiJson.info.version, '2.7.0');
    assert.ok(
      openapiJson.servers.some((entry) => entry.url === 'http://127.0.0.1:4201'),
      'OpenAPI servers should advertise the local standalone API port 4201',
    );
    assert.equal(
      openapiJson.servers.some((entry) => entry.url.includes(':4100')),
      false,
      'OpenAPI servers must not advertise the stale port 4100',
    );
    assert.ok(openapiJson.paths['/v1/workers/status']);
    assert.ok(openapiJson.paths['/v1/cadences/{id}/pause']);
    assert.ok(openapiJson.paths['/v1/cadences/{id}/resume']);
    assert.ok(openapiJson.paths['/v1/cadences/{id}/cancel']);
    assert.ok(openapiJson.paths['/v1/notifications']);
    assert.ok(openapiJson.paths['/v1/notifications/read']);
    assert.ok(openapiJson.paths['/v1/sequence-templates']);
    assert.ok(openapiJson.paths['/v1/sequence-templates/{slug}']);
    assert.ok(openapiJson.paths['/v1/webhooks/transcripts/config']);
    assert.ok(openapiJson.paths['/v1/public/webhooks/transcripts/{orgId}/{provider}']);
    assert.ok(openapiJson.paths['/v1/mailboxes/imap']);
    assert.ok(openapiJson.paths['/v1/deals/{id}/milestones']);
    assert.ok(openapiJson.paths['/v1/estate/signals']);
    assert.ok(openapiJson.paths['/v1/agents/eval/runs']);
    assert.ok(openapiJson.paths['/v1/autopilot/pricing-objection']);
    assert.ok(openapiJson.paths['/v1/webhooks/transcripts/{provider}']);
    assert.ok(openapiJson.paths['/v1/rbac/policies']);
    assert.ok(openapiJson.paths['/v1/playbook-rules']);
    assert.ok(openapiJson.paths['/v1/reports/widgets']);
    assert.ok(openapiJson.paths['/v1/reports/widgets/reorder']);
    assert.ok(openapiJson.paths['/v1/analytics/query']);
    assert.ok(openapiJson.paths['/v1/mail/inbound/reply']);
    assert.ok(openapiJson.paths['/v1/views']);
    assert.ok(openapiJson.paths['/v1/objects/{slug}/duplicates']);
    assert.ok(openapiJson.paths['/v1/email-templates']);
    assert.ok(openapiJson.paths['/v1/inbox/threads']);
    assert.ok(openapiJson.paths['/v1/objects/{slug}/records/{id}/documents/upload']);
    assert.ok(openapiJson.paths['/v1/documents/{id}/download']);
    assert.ok(openapiJson.paths['/v1/public/quotes/{token}/documents/{docId}/download']);
    assert.ok(openapiJson.paths['/v1/docs']);
    assert.ok(openapiJson.paths['/v1/agent-card.json']);
    assert.ok(openapiJson.paths['/v1/llms.txt']);
    assert.ok(openapiJson.paths['/v1/agents/leases']);
    assert.ok(openapiJson.paths['/v1/agents/runs']);
    assert.ok(openapiJson.paths['/v1/objects/{slug}/records/{id}']?.delete);
    assert.ok(openapiJson.paths['/v1/records/links/{id}']?.delete);

    // Retry-safe Idempotency-Key replays identical writes and blocks payload mismatch with 409 + remediation
    let createCalls = 0;
    repo.createRecord = async (_ctx, _slug, body) => {
      createCalls += 1;
      return { id: `rec_${createCalls}`, ...body };
    };
    const firstIdem = await app.fetch(
      new Request('http://local/v1/objects/company/records', {
        method: 'POST',
        headers: {
          authorization: 'Bearer tok_test',
          'content-type': 'application/json',
          'idempotency-key': 'idem-company-001',
        },
        body: JSON.stringify({ name: 'Harbor Wholesale' }),
      }),
    );
    assert.equal(firstIdem.status, 201);
    const replayIdem = await app.fetch(
      new Request('http://local/v1/objects/company/records', {
        method: 'POST',
        headers: {
          authorization: 'Bearer tok_test',
          'content-type': 'application/json',
          'idempotency-key': 'idem-company-001',
        },
        body: JSON.stringify({ name: 'Harbor Wholesale' }),
      }),
    );
    assert.equal(replayIdem.status, 201);
    assert.equal(replayIdem.headers.get('x-idempotent-replayed'), 'true');
    assert.equal(createCalls, 1);

    const mismatchIdem = await app.fetch(
      new Request('http://local/v1/objects/company/records', {
        method: 'POST',
        headers: {
          authorization: 'Bearer tok_test',
          'content-type': 'application/json',
          'idempotency-key': 'idem-company-001',
        },
        body: JSON.stringify({ name: 'Different Company' }),
      }),
    );
    assert.equal(mismatchIdem.status, 409);
    const mismatchJson = await mismatchIdem.json();
    assert.equal(mismatchJson.error.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.ok(mismatchJson.error.remediation?.action);

    // Compact query projection trims non-essential fields for agent context savings
    repo.queryRecords = async () => ({
      rows: [
        {
          id: 'd_1',
          title: 'Northstar Deal',
          stage_slug: 'proposal',
          amount_cents: 4800000,
          custom_fields: { huge_blob: 'omit_me' },
          external_refs: { legacy: 'omit_me' },
        },
      ],
      nextCursor: null,
    });
    const compactRes = await app.fetch(
      new Request('http://local/v1/objects/deal/query', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_test', 'content-type': 'application/json' },
        body: JSON.stringify({ compact: true, limit: 10 }),
      }),
    );
    assert.equal(compactRes.status, 200);
    const compactJson = await compactRes.json();
    assert.equal(compactJson.rows[0].title, 'Northstar Deal');
    assert.equal('custom_fields' in compactJson.rows[0], false);

    // Postgres 23505 unique constraint maps to clean 409 DUPLICATE_RECORD with agent remediation hint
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
    assert.equal(dupJson.error.remediation.suggested_tool, 'crm_hybrid_search');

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

    // Signed Reply-To inbound webhook verifies HMAC fail-closed and logs deal timeline activity
    const badReplyRes = await app.fetch(
      new Request('http://local/v1/mail/inbound/reply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          reply_address: 'reply+org_archwayai.d.deal_1.aaaaaaaaaaaaa@replies.archwayai.com',
          external_message_id: 'msg-bad-1',
          from_email: 'maya@northstarroasters.com',
          to_emails: ['quotes@archwayai.com'],
          subject: 'Re: Quote v1',
          body_text: 'Forged reply',
        }),
      }),
    );
    assert.equal(badReplyRes.status, 401);

    const validReplyAddr = buildSignedRecordReplyTo(
      'org_archwayai',
      'deal',
      'deal_1',
      'replies.archwayai.com',
      'test_secret_32_bytes_minimum_value',
    );
    const activitiesBefore = repo.activities.length;
    const goodReplyRes = await app.fetch(
      new Request('http://local/v1/mail/inbound/reply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          reply_address: validReplyAddr,
          external_message_id: 'msg-good-1',
          from_email: 'maya@northstarroasters.com',
          to_emails: ['quotes@archwayai.com'],
          subject: 'Re: Wholesale Quote v2',
          body_text: 'Approved on our end, ready to sign with PO-2026-99.',
        }),
      }),
    );
    assert.equal(goodReplyRes.status, 200);
    const goodReplyJson = await goodReplyRes.json();
    assert.equal(goodReplyJson.ok, true);
    assert.equal(goodReplyJson.org_id, 'org_archwayai');
    assert.equal(goodReplyJson.object_slug, 'deal');
    assert.equal(goodReplyJson.record_id, 'deal_1');
    assert.ok(repo.activities.length >= activitiesBefore + 1);
    assert.ok(
      repo.activities.some((a) => String(a.summary ?? '').includes('Inbound reply from maya@northstarroasters.com')),
    );

    // Saved Views CRUD & Duplicate Scanner endpoints enforce roles and return structured payloads
    const savedViews = new Map();
    repo.listViews = async (_ctx, objSlug) =>
      [...savedViews.values()].filter((v) => !objSlug || v.object_slug === objSlug);
    repo.upsertView = async (_ctx, input) => {
      const row = { id: 'vw_1', ...input };
      savedViews.set(input.slug, row);
      return row;
    };
    repo.deleteView = async (_ctx, slug) => {
      savedViews.delete(slug);
      return { slug, deleted: true };
    };
    repo.findDuplicateCandidates = async (_ctx, slug) => [
      {
        object_slug: slug,
        score_bps: 9100,
        match_band: 'high',
        reason: 'Matched normalized domain',
        winner: { id: '01944444-1000-7000-8000-000000000001', name: 'Northstar' },
        loser: { id: '01944444-1000-7000-8000-000000000002', name: 'Northstar LLC' },
        differing_fields: ['name'],
      },
    ];

    const saveViewRes = await app.fetch(
      new Request('http://local/v1/views', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_test', 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: 'enterprise_accounts',
          name: 'Enterprise Accounts',
          object_slug: 'company',
          view_type: 'table',
          sort: { field: 'arr_cents', direction: 'desc', columns: ['name', 'arr_cents', 'owner_id'] },
        }),
      }),
    );
    assert.equal(saveViewRes.status, 201);
    const listViewRes = await app.fetch(
      new Request('http://local/v1/views?object_slug=company', {
        headers: { authorization: 'Bearer tok_test' },
      }),
    );
    assert.equal(listViewRes.status, 200);
    const listViewJson = await listViewRes.json();
    assert.equal(listViewJson.views.length, 1);

    const dupScanRes = await app.fetch(
      new Request('http://local/v1/objects/company/duplicates', {
        headers: { authorization: 'Bearer tok_test' },
      }),
    );
    assert.equal(dupScanRes.status, 200);
    const dupScanJson = await dupScanRes.json();
    assert.equal(dupScanJson.count, 1);
    assert.equal(dupScanJson.candidates[0].score_bps, 9100);

    const delViewRes = await app.fetch(
      new Request('http://local/v1/views/enterprise_accounts', {
        method: 'DELETE',
        headers: { authorization: 'Bearer tok_test' },
      }),
    );
    assert.equal(delViewRes.status, 200);
  });
});
