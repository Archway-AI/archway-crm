import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmMailboxBackfillRepository,
  CrmPhase2Repository,
  CrmRepository,
  CrmV24Repository,
  withOrgReadQuery,
} from '@archwayai/crm-db';
import { buildWarrantBinding } from '@archwayai/crm-mcp';
import { runOrgMailboxBackfillTick } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

function createStubMailTransport() {
  const sent = [];
  return {
    provider: 'resend',
    supportsProviderIdempotency: true,
    sent,
    async send(msg) {
      const messageId = `resend_w12b_${sent.length + 1}`;
      sent.push({ ...msg, messageId });
      return { provider: 'resend', messageId, replyTo: msg.replyTo ?? null };
    },
  };
}

function createRecordingMailboxAdapter(provider) {
  const sent = [];
  return {
    provider,
    sent,
    async sync(cursor) {
      return { messages: [], nextCursor: { ...cursor, syncHealth: 'healthy' } };
    },
    async send(input) {
      const seq = sent.length + 1;
      const rfcMessageId = `<probe.${provider}.${seq}@acme.example>`;
      sent.push({ ...input, rfcMessageId });
      return {
        provider,
        externalMessageId: `ext_${provider}_${seq}`,
        threadId: `thr_${provider}_${seq}`,
        rfcMessageId,
      };
    },
  };
}

function createStrictWarrantLedger(opts = {}) {
  const issued = new Map();
  const completed = [];
  const verifiedCalls = [];
  let seq = 0;
  let proposeMode = opts.proposeMode ?? 'pending_approval';
  const ledger = {
    completed,
    verifiedCalls,
    setProposeMode(mode) {
      proposeMode = mode;
    },
    mintApproved(binding) {
      seq += 1;
      const actionId = `act_w12b_${seq}`;
      const warrantToken = `war_v1_w12b_${seq}`;
      issued.set(warrantToken, { actionId, binding });
      return { actionId, warrantToken };
    },
    async propose(req) {
      seq += 1;
      if (proposeMode === 'denied') {
        return {
          status: 'denied',
          actionId: `act_denied_${seq}`,
          reason: 'Policy denied reply-routing probe',
        };
      }
      if (proposeMode === 'approved') {
        const binding = buildWarrantBinding({
          action: req.action,
          target: req.target,
          subject: req.subject,
          input: req.input,
        });
        const minted = ledger.mintApproved(binding);
        return {
          status: 'approved',
          actionId: minted.actionId,
          warrantToken: minted.warrantToken,
        };
      }
      const actionId = `act_pending_${seq}`;
      return {
        status: 'pending_approval',
        actionId,
        approvalUrl: `http://127.0.0.1:3020/governance?warrant=${actionId}`,
        req,
      };
    },
    async verifyWarrant(token, expectedAction, binding) {
      verifiedCalls.push({ token, expectedAction, binding });
      const rec = issued.get(token);
      if (!rec) return { valid: false, reason: 'unknown_warrant' };
      if (
        rec.binding.action !== expectedAction ||
        rec.binding.target !== binding.target ||
        rec.binding.subject !== binding.subject ||
        rec.binding.inputDigest !== binding.inputDigest
      ) {
        return { valid: false, reason: 'binding_mismatch' };
      }
      return { valid: true, actionId: rec.actionId, warrantToken: token };
    },
    async complete(actionId, token, outcome, targetId) {
      completed.push({ actionId, token, outcome, targetId });
      return { receiptId: `rec_w12b_${completed.length}`, status: outcome };
    },
  };
  return ledger;
}

describe('Wave 12B live PG 18.7: Gmail & M365 backfill, deal/person/company relationship intel, reply-routing probe, RBAC & warrants', () => {
  if (!ADMIN_URL && !REQUIRE_PG) {
    it('skips live PG 18.7 tests when CRM_TEST_DATABASE_URL is unset', () => {});
    return;
  }

  const ORG = `org_w12b_${randomBytes(3).toString('hex')}`;
  const TOKEN = `tok_w12b_${randomBytes(16).toString('hex')}`;
  const REPLY_SECRET = 'w12b_reply_signing_secret_32_bytes_min';
  const PORTAL_SECRET = 'w12b_portal_signing_secret_32_bytes_ok';
  const REPLY_DOMAIN = 'inbound.w12b-acme.com';

  let scratch;
  let serverPool;
  let adminPool;
  let appPool;
  let repo;
  let phase2;
  let v24;
  let backfillRepo;
  let companyId;
  let personId;
  let optOutPersonId;
  let committeePersonId;
  let dealId;
  let gmailMailboxId;
  let m365MailboxId;
  let monitoredMailboxId;
  const createdEvents = [];
  const makeEvents = () => {
    const ev = new FixtureEvents();
    createdEvents.push(ev);
    return ev;
  };

  const adminActor = {
    orgId: ORG,
    actorId: 'usr_admin',
    actorKind: 'person',
    sourceKind: 'api',
    role: 'admin',
  };

  async function callApp(app, method, routePath, body, headers = {}) {
    const res = await app.request(routePath, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'x-archway-org-id': ORG,
        'x-archway-actor-id': 'usr_admin',
        'x-archway-role': 'admin',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  }

  before(async () => {
    assert.ok(ADMIN_URL, 'CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    const suffix = randomBytes(4).toString('hex');
    scratch = `crm_w12b_${suffix}`;
    const appPassword = `app_w12b_${randomBytes(10).toString('hex')}`;

    const serverUrl = new URL(ADMIN_URL);
    serverUrl.pathname = '/postgres';
    serverPool = createCrmPool(serverUrl.toString());
    serverPool.on('error', () => {});
    await serverPool.query(`CREATE DATABASE ${scratch}`);

    const dbUrl = new URL(ADMIN_URL);
    dbUrl.pathname = `/${scratch}`;
    adminPool = createCrmPool(dbUrl.toString());
    adminPool.on('error', () => {});
    try {
      await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    } finally {
      await adminPool.end().catch(() => {});
      adminPool = null;
    }

    const appUrl = new URL(dbUrl.toString());
    appUrl.username = scratch;
    appUrl.password = appPassword;
    appPool = createCrmPool(appUrl.toString());
    appPool.on('error', () => {});

    repo = new CrmRepository(appPool);
    phase2 = new CrmPhase2Repository(appPool, repo);
    v24 = new CrmV24Repository(appPool);
    backfillRepo = new CrmMailboxBackfillRepository(appPool);

    const bootstrapApp = createCrmApp({
      repo,
      mail: createStubMailTransport(),
      events: makeEvents(),
      mailFrom: 'sales@acme-w12b.io',
      replyToDomain: REPLY_DOMAIN,
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    }).app;

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );
    const cfgRes = await callApp(bootstrapApp, 'PUT', '/v1/config', { pack, dryRun: false });
    assert.equal(cfgRes.status, 200, JSON.stringify(cfgRes.json));

    const coRes = await callApp(bootstrapApp, 'POST', '/v1/objects/company/records', {
      name: 'Northstar Systems',
      domain_norm: 'northstar-w12b.io',
    });
    assert.equal(coRes.status, 201);
    companyId = coRes.json.record.id;

    const pRes = await callApp(bootstrapApp, 'POST', '/v1/objects/person/records', {
      first_name: 'Elena',
      last_name: 'Vance',
      primary_email_norm: 'elena@northstar-w12b.io',
      company_id: companyId,
      consent_state: 'granted',
    });
    assert.equal(pRes.status, 201);
    personId = pRes.json.record.id;

    const optRes = await callApp(bootstrapApp, 'POST', '/v1/objects/person/records', {
      first_name: 'Devon',
      last_name: 'Optout',
      primary_email_norm: 'devon@northstar-w12b.io',
      company_id: companyId,
      consent_state: 'granted',
    });
    assert.equal(optRes.status, 201);
    optOutPersonId = optRes.json.record.id;

    const cmRes = await callApp(bootstrapApp, 'POST', '/v1/objects/person/records', {
      first_name: 'Marcus',
      last_name: 'Finley',
      primary_email_norm: 'marcus@procurement-partner.io',
      consent_state: 'granted',
    });
    assert.equal(cmRes.status, 201);
    committeePersonId = cmRes.json.record.id;

    const dRes = await callApp(bootstrapApp, 'POST', '/v1/objects/deal/records', {
      title: 'Northstar Annual Platform',
      pipeline_slug: 'sales',
      stage_slug: 'discovery',
      amount_cents: 8_400_000,
      currency: 'USD',
      close_date: '2027-07-15',
      company_id: companyId,
      primary_person_id: personId,
    });
    assert.equal(dRes.status, 201);
    dealId = dRes.json.record.id;

    await repo.createLink(adminActor, {
      relation_slug: 'deal_buying_committee',
      source_object_slug: 'deal',
      source_record_id: dealId,
      target_object_slug: 'person',
      target_record_id: committeePersonId,
      role: 'economic_buyer',
    });

    // Seed mailboxes with healthy live cursors that historical backfill MUST NEVER mutate!
    const gmMb = await phase2.createMailbox(adminActor, {
      email_address: 'alice@acme-w12b.io',
      provider: 'gmail',
      connect_binding_ref: 'connect:google/alice',
      privacy_tier: 'full_content',
      daily_send_cap: 200,
    });
    gmailMailboxId = String(gmMb.id);
    await phase2.ingestMailboxMessages(adminActor, gmailMailboxId, [], {
      historyId: '777123',
      syncHealth: 'healthy',
      lastHealthySyncAt: '2027-01-01T00:00:00.000Z',
    });

    const m365Mb = await phase2.createMailbox(adminActor, {
      email_address: 'bob@acme-w12b.io',
      provider: 'm365',
      connect_binding_ref: 'connect:microsoft/bob',
      privacy_tier: 'full_content',
      daily_send_cap: 200,
    });
    m365MailboxId = String(m365Mb.id);
    await phase2.ingestMailboxMessages(adminActor, m365MailboxId, [], {
      deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=live_inbox_1',
      sentDeltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=live_sent_1',
      syncHealth: 'healthy',
      lastHealthySyncAt: '2027-01-01T00:00:00.000Z',
    });

    const monMb = await phase2.createMailbox(
      { ...adminActor, actorId: 'rep_owner', role: 'rep' },
      {
        email_address: 'carol@acme-w12b.io',
        provider: 'gmail',
        connect_binding_ref: 'connect:google/carol',
        privacy_tier: 'full_content',
        daily_send_cap: 100,
      },
    );
    monitoredMailboxId = String(monMb.id);
  });

  after(async () => {
    for (const ev of createdEvents) {
      await ev.settleHooks().catch(() => {});
    }
    await appPool?.end().catch(() => {});
    await adminPool?.end().catch(() => {});
    if (serverPool && scratch) {
      await serverPool.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`).catch(() => {});
      await serverPool.query(`DROP ROLE IF EXISTS ${scratch}`).catch(() => {});
    }
    await serverPool?.end().catch(() => {});
  });

  it('runs >120-message multi-page Gmail backfill with HTTP 429 pause/resume, DRAFT skipping, sticky opt-out detection, dedupe, and untouched live historyId/syncHealth', async () => {
    const app = createCrmApp({
      repo,
      mail: createStubMailTransport(),
      events: makeEvents(),
      replyToDomain: REPLY_DOMAIN,
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    }).app;

    const anchorAt = '2027-01-01T00:00:00.000Z';
    const startRes = await callApp(app, 'POST', `/v1/mailboxes/${gmailMailboxId}/backfill`, {
      window_days: 90,
      anchor_at: anchorAt,
      max_messages: 500,
    });
    assert.equal(startRes.status, 202, JSON.stringify(startRes.json));
    assert.equal(startRes.json.created, true);
    const jobId = startRes.json.job.id;

    // Idempotent second POST returns same active job with created: false
    const dupStart = await callApp(app, 'POST', `/v1/mailboxes/${gmailMailboxId}/backfill`, {
      window_days: 180,
    });
    assert.equal(dupStart.status, 202);
    assert.equal(dupStart.json.created, false);
    assert.equal(dupStart.json.job.id, jobId);

    // Pause -> Resume lifecycle via REST API
    const pauseRes = await callApp(app, 'POST', `/v1/mailboxes/${gmailMailboxId}/backfill/${jobId}/pause`);
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.json.job.status, 'paused');

    const resumeRes = await callApp(app, 'POST', `/v1/mailboxes/${gmailMailboxId}/backfill/${jobId}/resume`);
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.json.job.status, 'queued');

    // Build 4 pages of Gmail history: 125 real messages + 6 DRAFT messages (131 stubs total)
    // Include paired outbound->inbound threads for Elena (for relationship intel) + 1 opt-out from Devon!
    const baseMs = Date.parse('2026-12-20T00:00:00.000Z');
    const makeGmailPages = () => {
      const all = [];
      // 10 paired outbound->inbound threads for Elena (20 msgs) + 5 unresponded outbound threads (5 msgs)
      for (let t = 0; t < 10; t += 1) {
        all.push({
          id: `gm_elena_out_${t}`,
          threadId: `gm_th_${t}`,
          labelIds: ['SENT'],
          direction: 'outbound',
          from: 'alice@acme-w12b.io',
          to: ['elena@northstar-w12b.io'],
          subject: `Northstar thread ${t}`,
          bodyText: `Following up on proposal thread ${t}`,
          internalDate: String(baseMs + t * 3_600_000),
        });
        all.push({
          id: `gm_elena_in_${t}`,
          threadId: `gm_th_${t}`,
          labelIds: ['INBOX'],
          direction: 'inbound',
          from: 'elena@northstar-w12b.io',
          to: ['alice@acme-w12b.io'],
          subject: `Re: Northstar thread ${t}`,
          bodyText: `Looks great on thread ${t}, let us proceed.`,
          internalDate: String(baseMs + t * 3_600_000 + 1_800_000),
        });
      }
      for (let u = 0; u < 5; u += 1) {
        all.push({
          id: `gm_elena_unans_${u}`,
          threadId: `gm_th_unans_${u}`,
          labelIds: ['SENT'],
          direction: 'outbound',
          from: 'alice@acme-w12b.io',
          to: ['elena@northstar-w12b.io'],
          subject: `Check-in ${u}`,
          bodyText: `Checking in ${u}`,
          internalDate: String(baseMs + 50_000_000 + u * 3_600_000),
        });
      }
      // 1 sticky opt-out inbound from Devon
      all.push({
        id: 'gm_devon_optout',
        threadId: 'gm_th_optout',
        labelIds: ['INBOX'],
        direction: 'inbound',
        from: 'devon@northstar-w12b.io',
        to: ['alice@acme-w12b.io'],
        subject: 'Re: Intro',
        bodyText: 'Please unsubscribe me from future emails.',
        internalDate: String(baseMs + 90_000_000),
      });
      // 99 additional historical messages (includes Marcus buying committee messages on page 1 AND page 3)
      for (let k = 0; k < 99; k += 1) {
        const isCommittee = k < 4 || (k >= 50 && k < 54);
        all.push({
          id: `gm_hist_${k}`,
          threadId: `gm_th_hist_${k}`,
          labelIds: k % 2 === 0 ? ['INBOX'] : ['SENT'],
          direction: k % 2 === 0 ? 'inbound' : 'outbound',
          from: k % 2 === 0 ? (isCommittee ? 'marcus@procurement-partner.io' : 'prospect@other-domain.io') : 'alice@acme-w12b.io',
          to: k % 2 === 0 ? ['alice@acme-w12b.io'] : [isCommittee ? 'marcus@procurement-partner.io' : 'prospect@other-domain.io'],
          subject: `Historical thread ${k}`,
          bodyText: `Historical body ${k}`,
          internalDate: String(baseMs - (k + 1) * 3_600_000),
        });
      }
      // 6 DRAFT messages spread across pages (must ALL be skipped!)
      const drafts = Array.from({ length: 6 }, (_, d) => ({
        id: `gm_draft_${d}`,
        threadId: `gm_th_draft_${d}`,
        labelIds: ['DRAFT'],
        from: 'alice@acme-w12b.io',
        to: ['elena@northstar-w12b.io'],
        subject: `Unsent draft ${d}`,
        bodyText: 'Should never be imported',
        internalDate: String(baseMs + d * 1000),
      }));

      return [
        { token: null, next: 'gm_p2', messages: [...all.slice(0, 35), drafts[0], drafts[1]] },
        { token: 'gm_p2', next: 'gm_p3', messages: [...all.slice(35, 70), drafts[2], drafts[3]] },
        { token: 'gm_p3', next: 'gm_p4', messages: [...all.slice(70, 100), drafts[4]] },
        { token: 'gm_p4', next: null, messages: [...all.slice(100), drafts[5]] },
      ];
    };

    const pages = makeGmailPages();
    let injected429 = false;
    const gmailFetch = async (url) => {
      const parsed = new URL(String(url));
      const token = parsed.searchParams.get('pageToken');
      if (token === 'gm_p2' && !injected429) {
        injected429 = true;
        return new Response('Rate Limit Exceeded', {
          status: 429,
          headers: { 'retry-after': '120' },
        });
      }
      const page = pages.find((p) => p.token === token);
      assert.ok(page, `unexpected Gmail pageToken: ${token}`);
      return new Response(
        JSON.stringify({
          messages: page.messages,
          ...(page.next ? { nextPageToken: page.next } : {}),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const workerDeps = {
      pool: appPool,
      repo,
      phase2,
      resolveConnectToken: async () => 'tok_live_gmail',
    };

    // Tick 1: processes page 1 (35 msgs + 2 drafts), then hits 429 on gm_p2 -> pauses with retry_after_at!
    const t0 = new Date('2027-01-02T01:00:00.000Z');
    const tick1 = await runOrgMailboxBackfillTick(workerDeps, ORG, {
      mailboxId: gmailMailboxId,
      maxPagesPerTick: 5,
      maxMessagesPerTick: 250,
      now: () => t0,
      fetchImpl: gmailFetch,
    });
    assert.equal(tick1.rateLimited, true);
    assert.deepEqual(tick1.errors, []);
    assert.equal(tick1.retryAfterAt, '2027-01-02T01:02:00.000Z');
    assert.equal(tick1.pagesProcessed, 1);
    assert.equal(tick1.messagesImported, 35);
    assert.equal(tick1.job.status, 'queued');
    assert.equal(tick1.job.checkpoint_json.pageToken, 'gm_p2');
    assert.ok(
      tick1.relationshipsRecomputed >= 4,
      `expected tick1 to recompute touched people/company/deal, got ${tick1.relationshipsRecomputed}`,
    );

    // Verify GET /v1/mailboxes/:id/backfill exposes rate-limit retry_after_at + checkpoint
    const statusMid = await callApp(app, 'GET', `/v1/mailboxes/${gmailMailboxId}/backfill`);
    assert.equal(statusMid.status, 200);
    assert.equal(statusMid.json.job.retry_after_at, '2027-01-02T01:02:00.000Z');

    // Tick before retry_after_at MUST NOT claim the rate-limited job!
    const tickEarly = await runOrgMailboxBackfillTick(workerDeps, ORG, {
      mailboxId: gmailMailboxId,
      now: () => new Date('2027-01-02T01:01:00.000Z'),
      fetchImpl: gmailFetch,
    });
    assert.equal(tickEarly.jobsProcessed, 0, 'rate-limited job must not be claimed before retry_after_at');

    // Tick 2 after retry_after_at: resumes from gm_p2 and completes pages 2..4!
    const tick2 = await runOrgMailboxBackfillTick(workerDeps, ORG, {
      mailboxId: gmailMailboxId,
      maxPagesPerTick: 5,
      maxMessagesPerTick: 250,
      now: () => new Date('2027-01-02T01:03:00.000Z'),
      fetchImpl: gmailFetch,
    });
    assert.equal(tick2.rateLimited, false);
    assert.deepEqual(tick2.errors, []);
    assert.equal(tick2.pagesProcessed, 3);
    assert.equal(tick2.messagesImported, 90);
    assert.equal(tick2.job.status, 'completed');
    assert.equal(tick2.job.pages_processed, 4);
    assert.equal(tick2.job.messages_scanned, 131);
    assert.equal(tick2.job.messages_imported, 125);
    assert.equal(tick2.job.messages_deduped, 0);
    assert.ok(
      tick2.relationshipsRecomputed >= 2,
      `expected tick2 to recompute touched committee person + linked deal, got ${tick2.relationshipsRecomputed}`,
    );

    // Verify 0 DRAFT messages were ingested!
    const draftCountRes = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT COUNT(*)::int AS cnt FROM public.crm_mailbox_sync_events WHERE mailbox_id = $1 AND external_message_id LIKE 'gm_draft_%'`,
      [gmailMailboxId],
    );
    assert.equal(draftCountRes.rows[0].cnt, 0, 'DRAFT messages must never be ingested during backfill');

    // Verify sticky opt-out detection withdrawn consent + recorded email suppression!
    const optPersonRes = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT consent_state FROM public.crm_people WHERE id = $1`,
      [optOutPersonId],
    );
    assert.equal(optPersonRes.rows[0].consent_state, 'withdrawn', 'sticky opt-out must withdraw consent during backfill');
    const suppRes = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT COUNT(*)::int AS cnt FROM public.crm_email_suppressions WHERE email_norm = 'devon@northstar-w12b.io'`,
    );
    assert.equal(suppRes.rows[0].cnt, 1, 'sticky opt-out must persist durable email suppression');

    // Verify live Gmail historyId & syncHealth were NEVER mutated!
    const mbAfter = await phase2.getMailbox(adminActor, gmailMailboxId);
    assert.equal(mbAfter.cursor_json.historyId, '777123');
    assert.equal(mbAfter.cursor_json.syncHealth, 'healthy');

    // Start a second backfill over the same window to prove idempotent dedupe (0 new imports, 125 deduped)!
    const rerunStart = await callApp(app, 'POST', `/v1/mailboxes/${gmailMailboxId}/backfill`, {
      window_days: 90,
      anchor_at: anchorAt,
      max_messages: 500,
    });
    assert.equal(rerunStart.status, 202);
    const tickDedupe = await runOrgMailboxBackfillTick(workerDeps, ORG, {
      mailboxId: gmailMailboxId,
      maxPagesPerTick: 10,
      maxMessagesPerTick: 500,
      now: () => new Date('2027-01-02T01:10:00.000Z'),
      fetchImpl: gmailFetch,
    });
    assert.equal(tickDedupe.job.status, 'completed');
    assert.equal(tickDedupe.job.messages_imported, 0);
    assert.equal(tickDedupe.job.messages_deduped, 125);
  });

  it('runs >120-message multi-page M365 backfill (inbox + sentitems) with HTTP 429 resume, isDraft skipping, and untouched live deltaLink/syncHealth', async () => {
    const app = createCrmApp({
      repo,
      mail: createStubMailTransport(),
      events: makeEvents(),
      replyToDomain: REPLY_DOMAIN,
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    }).app;

    const startRes = await callApp(app, 'POST', `/v1/mailboxes/${m365MailboxId}/backfill`, {
      window_days: 180,
      anchor_at: '2027-01-01T00:00:00.000Z',
      max_messages: 500,
    });
    assert.equal(startRes.status, 202);

    const makeM365Items = (prefix, count, isOutbound, startIdx) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `${prefix}_${startIdx + idx}`,
        isDraft: false,
        conversationId: `m365_conv_${startIdx + idx}`,
        internetMessageId: `<${prefix}_${startIdx + idx}@northstar-w12b.io>`,
        subject: `M365 ${prefix} ${startIdx + idx}`,
        bodyPreview: `Preview ${startIdx + idx}`,
        receivedDateTime: new Date(Date.parse('2026-12-01T00:00:00.000Z') + (startIdx + idx) * 600_000).toISOString(),
        sentDateTime: new Date(Date.parse('2026-12-01T00:00:00.000Z') + (startIdx + idx) * 600_000).toISOString(),
        from: { emailAddress: { address: isOutbound ? 'bob@acme-w12b.io' : 'elena@northstar-w12b.io' } },
        toRecipients: [{ emailAddress: { address: isOutbound ? 'elena@northstar-w12b.io' : 'bob@acme-w12b.io' } }],
      }));

    const inboxP1 = [
      ...makeM365Items('m365_in', 40, false, 0),
      { id: 'm365_draft_in_1', isDraft: true, subject: 'Draft in', from: { emailAddress: { address: 'bob@acme-w12b.io' } } },
      { id: 'm365_draft_in_2', isDraft: true, subject: 'Draft in 2', from: { emailAddress: { address: 'bob@acme-w12b.io' } } },
    ];
    const inboxP2 = makeM365Items('m365_in', 30, false, 40);
    const sentP1 = [
      ...makeM365Items('m365_out', 35, true, 0),
      { id: 'm365_draft_out_1', isDraft: true, subject: 'Draft out', from: { emailAddress: { address: 'bob@acme-w12b.io' } } },
    ];
    const sentP2 = makeM365Items('m365_out', 25, true, 35);

    let sent429Injected = false;
    const m365Fetch = async (url) => {
      const s = String(url);
      if (s.includes('skiptoken=inbox_p2')) {
        return new Response(JSON.stringify({ value: inboxP2 }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (s.includes('/mailFolders/inbox/messages')) {
        return new Response(
          JSON.stringify({
            value: inboxP1,
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=inbox_p2',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (s.includes('skiptoken=sent_p2')) {
        if (!sent429Injected) {
          sent429Injected = true;
          return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '60' } });
        }
        return new Response(JSON.stringify({ value: sentP2 }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (s.includes('/mailFolders/sentitems/messages')) {
        return new Response(
          JSON.stringify({
            value: sentP1,
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages?$skiptoken=sent_p2',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected Graph URL: ${s}`);
    };

    const workerDeps = {
      pool: appPool,
      repo,
      phase2,
      resolveConnectToken: async () => 'tok_live_m365',
    };

    const tick1 = await runOrgMailboxBackfillTick(workerDeps, ORG, {
      mailboxId: m365MailboxId,
      maxPagesPerTick: 5,
      maxMessagesPerTick: 250,
      now: () => new Date('2027-01-02T02:00:00.000Z'),
      fetchImpl: m365Fetch,
    });
    assert.equal(tick1.rateLimited, true);
    assert.equal(tick1.retryAfterAt, '2027-01-02T02:01:00.000Z');
    assert.equal(tick1.pagesProcessed, 3);
    assert.equal(tick1.messagesImported, 105);

    const tick2 = await runOrgMailboxBackfillTick(workerDeps, ORG, {
      mailboxId: m365MailboxId,
      maxPagesPerTick: 5,
      maxMessagesPerTick: 250,
      now: () => new Date('2027-01-02T02:02:00.000Z'),
      fetchImpl: m365Fetch,
    });
    assert.equal(tick2.rateLimited, false);
    assert.equal(tick2.job.status, 'completed');
    assert.equal(tick2.job.pages_processed, 4);
    assert.equal(tick2.job.messages_imported, 130, '70 inbox + 60 sentitems imported, 3 drafts skipped');

    const mbAfter = await phase2.getMailbox(adminActor, m365MailboxId);
    assert.equal(
      mbAfter.cursor_json.deltaLink,
      'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=live_inbox_1',
    );
    assert.equal(mbAfter.cursor_json.syncHealth, 'healthy');
  });

  it('persists and retrieves deal, person, and company relationship scores with touch_count, last_inbound_at, last_outbound_at, and response_rate_bps', async () => {
    const app = createCrmApp({
      repo,
      mail: createStubMailTransport(),
      events: makeEvents(),
      replyToDomain: REPLY_DOMAIN,
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    }).app;

    // Add a direct meeting activity on the deal so deal has direct + primary + committee + company signals
    await repo.createActivity(adminActor, {
      object_slug: 'deal',
      record_id: dealId,
      kind: 'meeting',
      summary: 'Executive architecture review on Northstar deal',
      occurred_at: '2026-12-22T15:00:00.000Z',
    });

    const recomputeRes = await callApp(app, 'POST', '/v1/intelligence/relationships/recompute', {});
    assert.equal(recomputeRes.status, 200, JSON.stringify(recomputeRes.json));
    assert.ok(recomputeRes.json.companies_scored >= 1);
    assert.ok(recomputeRes.json.people_scored >= 3);
    assert.ok(recomputeRes.json.deals_scored >= 1);

    const dealScoreRes = await callApp(app, 'GET', `/v1/objects/deal/records/${dealId}/relationship`);
    assert.equal(dealScoreRes.status, 200);
    const dealRel = dealScoreRes.json.relationship;
    assert.ok(dealRel, 'expected persisted deal relationship score');
    assert.equal(dealRel.object_slug, 'deal');
    assert.ok(dealRel.touch_count >= 150, `expected deal touch_count >= 150, got ${dealRel.touch_count}`);
    assert.ok(dealRel.last_inbound_at, 'expected deal last_inbound_at');
    assert.ok(dealRel.last_outbound_at, 'expected deal last_outbound_at');
    assert.ok(
      typeof dealRel.response_rate_bps === 'number' &&
        dealRel.response_rate_bps > 0 &&
        dealRel.response_rate_bps <= 10000,
      `expected deal response_rate_bps in (0..10000], got ${dealRel.response_rate_bps}`,
    );

    const personScoreRes = await callApp(app, 'GET', `/v1/objects/person/records/${personId}/relationship`);
    assert.equal(personScoreRes.status, 200);
    assert.ok(personScoreRes.json.relationship.touch_count >= 150);
    assert.ok(personScoreRes.json.relationship.last_inbound_at);
    assert.ok(personScoreRes.json.relationship.last_outbound_at);
    assert.ok(typeof personScoreRes.json.relationship.response_rate_bps === 'number');

    const companyScoreRes = await callApp(app, 'GET', `/v1/objects/company/records/${companyId}/relationship`);
    assert.equal(companyScoreRes.status, 200);
    assert.ok(companyScoreRes.json.relationship.touch_count >= 150);

    const listDealsRes = await callApp(app, 'GET', '/v1/intelligence/relationships?object_slug=deal');
    assert.equal(listDealsRes.status, 200);
    assert.ok(listDealsRes.json.scores.some((s) => s.record_id === dealId && s.object_slug === 'deal'));
  });

  it('verifies reply-routing round-trip in signed_reply_domain AND mailbox_sync_monitored modes while hashing probe tokens only', async () => {
    const gmailAdapter = createRecordingMailboxAdapter('gmail');
    const signedApp = createCrmApp({
      repo,
      mail: createStubMailTransport(),
      events: makeEvents(),
      mailboxAdapters: { gmail: gmailAdapter },
      replyToDomain: REPLY_DOMAIN,
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    }).app;

    // 1. Trigger 1-click self-test in signed_reply_domain mode
    const probeRes = await callApp(
      signedApp,
      'POST',
      `/v1/mailboxes/${gmailMailboxId}/verify-reply-routing`,
      {},
      { 'x-connect-access-token': 'tok_live_gmail' },
    );
    assert.equal(probeRes.status, 200, JSON.stringify(probeRes.json));
    assert.equal(probeRes.json.mode, 'signed_reply_domain');
    assert.equal(probeRes.json.config_ok, true);
    assert.equal(probeRes.json.signing_ok, true);
    assert.equal(probeRes.json.outbound_ok, true);
    assert.equal(probeRes.json.inbound_verified, false);
    assert.equal(probeRes.json.status, 'sent_awaiting_reply');
    assert.equal(gmailAdapter.sent.length, 1);

    const dispatched = gmailAdapter.sent[0];
    const rawProbeToken = dispatched.headers['X-Archway-Reply-Probe'];
    assert.ok(rawProbeToken && rawProbeToken.length >= 16);

    // Prove raw probe token is NEVER stored anywhere in crm_mailbox_reply_probes!
    const rawRowRes = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT probe_token_hash, checks_json::text AS checks_txt FROM public.crm_mailbox_reply_probes WHERE id = $1`,
      [probeRes.json.probe_id],
    );
    assert.match(rawRowRes.rows[0].probe_token_hash, /^[0-9a-f]{64}$/);
    assert.equal(rawRowRes.rows[0].probe_token_hash.includes(rawProbeToken), false);
    assert.equal(rawRowRes.rows[0].checks_txt.includes(rawProbeToken), false);

    // 2. Deliver unmatched inbound reply to signed mailbox reply+ address -> clean early return, 0 bogus mailbox activities/notifications!
    const unmatchedInboundRes = await callApp(signedApp, 'POST', '/v1/mail/inbound/reply', {
      reply_address: probeRes.json.reply_to_address,
      external_message_id: 'cf_probe_unmatched_1',
      in_reply_to: '<unrelated.message@external.example>',
      from_email: 'stranger@external.example',
      to_emails: [probeRes.json.reply_to_address],
      subject: 'Unrelated reply without probe token',
      body_text: 'Should not create a bogus /records/mailbox activity or notification',
      occurred_at: new Date(Date.now() + 100).toISOString(),
    });
    assert.equal(unmatchedInboundRes.status, 200, JSON.stringify(unmatchedInboundRes.json));
    assert.equal(unmatchedInboundRes.json.ok, true);
    assert.equal(unmatchedInboundRes.json.org_id, ORG);
    assert.equal(unmatchedInboundRes.json.target_kind, 'mailbox');
    assert.equal(unmatchedInboundRes.json.object_slug, null);
    assert.equal(unmatchedInboundRes.json.record_id, gmailMailboxId);
    assert.equal(unmatchedInboundRes.json.activity_id, null);
    assert.equal(unmatchedInboundRes.json.probe_matched, false);
    assert.equal(unmatchedInboundRes.json.reply_intent, null);

    const bogusActivities = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT COUNT(*)::int AS cnt FROM public.crm_activities WHERE object_slug = 'mailbox'`,
    );
    assert.equal(bogusActivities.rows[0].cnt, 0, 'unmatched mailbox reply must never create bogus mailbox activity');
    const bogusNotifs = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT COUNT(*)::int AS cnt FROM public.crm_notifications WHERE href LIKE '/records/mailbox/%'`,
    );
    assert.equal(bogusNotifs.rows[0].cnt, 0, 'unmatched mailbox reply must never create bogus /records/mailbox notification');

    // 3. Deliver matched inbound reply via Cloudflare webhook POST /v1/mail/inbound/reply
    const inboundRes = await callApp(signedApp, 'POST', '/v1/mail/inbound/reply', {
      reply_address: probeRes.json.reply_to_address,
      external_message_id: 'cf_probe_reply_1',
      in_reply_to: dispatched.rfcMessageId,
      from_email: 'alice@acme-w12b.io',
      to_emails: [probeRes.json.reply_to_address],
      subject: `Re: ${dispatched.subject}`,
      body_text: 'Loopback delivery confirmed',
      occurred_at: new Date(Date.now() + 250).toISOString(),
    });
    assert.equal(inboundRes.status, 200, JSON.stringify(inboundRes.json));
    assert.equal(inboundRes.json.reply_probe_verified, true);
    assert.equal(inboundRes.json.probe_matched, true);

    // 3. GET /v1/mailboxes/:id/reply-routing-status returns verified_round_trip!
    const statusRes = await callApp(signedApp, 'GET', `/v1/mailboxes/${gmailMailboxId}/reply-routing-status`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.status, 'verified_round_trip');
    assert.equal(statusRes.json.inbound_verified, true);
    assert.ok(statusRes.json.verified_at);
    assert.ok(typeof statusRes.json.round_trip_ms === 'number');

    // 4. Test mailbox_sync_monitored mode (no replyToDomain configured) verified via mailbox sync!
    const monitoredAdapter = createRecordingMailboxAdapter('gmail');
    const monitoredApp = createCrmApp({
      repo,
      mail: createStubMailTransport(),
      events: makeEvents(),
      mailboxAdapters: { gmail: monitoredAdapter },
      replyToDomain: null,
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    }).app;

    const monProbeRes = await callApp(
      monitoredApp,
      'POST',
      `/v1/mailboxes/${monitoredMailboxId}/verify-reply-routing`,
      {},
      { 'x-archway-actor-id': 'rep_owner', 'x-archway-role': 'rep', 'x-connect-access-token': 'tok_carol' },
    );
    assert.equal(monProbeRes.status, 200, JSON.stringify(monProbeRes.json));
    assert.equal(monProbeRes.json.mode, 'mailbox_sync_monitored');
    assert.equal(monProbeRes.json.signing_ok, false);
    assert.equal(monProbeRes.json.outbound_ok, true);
    assert.ok(monProbeRes.json.remediation_steps.some((s) => s.includes('CRM_MAIL_REPLY_TO_DOMAIN')));

    const monSent = monitoredAdapter.sent[0];
    const syncRes = await callApp(
      monitoredApp,
      'POST',
      `/v1/mailboxes/${monitoredMailboxId}/sync`,
      {
        messages: [
          {
            external_message_id: 'sync_probe_echo_1',
            in_reply_to: monSent.rfcMessageId,
            direction: 'inbound',
            from_email: 'carol@acme-w12b.io',
            to_emails: ['carol@acme-w12b.io'],
            subject: monSent.subject,
            body_text: 'Loopback synced',
            occurred_at: new Date(Date.now() + 150).toISOString(),
          },
        ],
      },
      { 'x-archway-actor-id': 'rep_owner', 'x-archway-role': 'rep' },
    );
    assert.equal(syncRes.status, 200, JSON.stringify(syncRes.json));

    const monStatusAfter = await callApp(
      monitoredApp,
      'GET',
      `/v1/mailboxes/${monitoredMailboxId}/reply-routing-status`,
      undefined,
      { 'x-archway-actor-id': 'rep_owner', 'x-archway-role': 'rep' },
    );
    assert.equal(monStatusAfter.status, 200);
    assert.equal(monStatusAfter.json.status, 'verified_round_trip');
    assert.equal(monStatusAfter.json.inbound_verified, true);
  });

  it('enforces RBAC (read_only 403, non-owner rep 403) and Action Ledger war_v1 warrant gating for agent probes', async () => {
    const ledger = createStrictWarrantLedger();
    const gmailAdapter = createRecordingMailboxAdapter('gmail');
    const AGENT_TOKEN = `agent_tok_w12b_${randomBytes(12).toString('hex')}`;
    const app = createCrmApp({
      repo,
      mail: createStubMailTransport(),
      events: makeEvents(),
      ledger,
      mailboxAdapters: { gmail: gmailAdapter },
      replyToDomain: REPLY_DOMAIN,
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      auth: {
        standaloneToken: TOKEN,
        defaultOrgId: ORG,
        verifyToken: async (tok) =>
          tok === AGENT_TOKEN
            ? {
                orgId: ORG,
                actorId: 'agent:ops_bot',
                actorKind: 'agent',
                sourceKind: 'agent',
                role: 'admin',
                teamIds: [],
              }
            : null,
      },
    }).app;

    // 1. read_only actor rejected 403 on backfill start & verify-reply-routing
    const roBackfill = await callApp(
      app,
      'POST',
      `/v1/mailboxes/${gmailMailboxId}/backfill`,
      { window_days: 30 },
      { 'x-archway-actor-id': 'usr_admin', 'x-archway-role': 'read_only' },
    );
    assert.equal(roBackfill.status, 403);

    const roProbe = await callApp(
      app,
      'POST',
      `/v1/mailboxes/${gmailMailboxId}/verify-reply-routing`,
      {},
      { 'x-archway-actor-id': 'usr_admin', 'x-archway-role': 'read_only' },
    );
    assert.equal(roProbe.status, 403);

    // 2. Non-owner rep actor rejected 403 on another user's mailbox
    const otherRepBackfill = await callApp(
      app,
      'POST',
      `/v1/mailboxes/${monitoredMailboxId}/backfill`,
      { window_days: 30 },
      { 'x-archway-actor-id': 'rep_stranger', 'x-archway-role': 'rep' },
    );
    assert.equal(otherRepBackfill.status, 403);

    const otherRepStatus = await callApp(
      app,
      'GET',
      `/v1/mailboxes/${monitoredMailboxId}/reply-routing-status`,
      undefined,
      { 'x-archway-actor-id': 'rep_stranger', 'x-archway-role': 'rep' },
    );
    assert.equal(otherRepStatus.status, 403);

    // 3. Agent actor calling verify-reply-routing without a ledger configured MUST fail closed with 403 WARRANT_REQUIRED!
    const agentHeaders = {
      authorization: `Bearer ${AGENT_TOKEN}`,
      'x-connect-access-token': 'tok_live_gmail',
    };
    const noLedgerApp = createCrmApp({
      repo,
      mail: createStubMailTransport(),
      events: makeEvents(),
      disableLocalLedger: true,
      mailboxAdapters: { gmail: createRecordingMailboxAdapter('gmail') },
      replyToDomain: REPLY_DOMAIN,
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      auth: {
        standaloneToken: TOKEN,
        defaultOrgId: ORG,
        verifyToken: async (tok) =>
          tok === AGENT_TOKEN
            ? {
                orgId: ORG,
                actorId: 'agent:ops_bot',
                actorKind: 'agent',
                sourceKind: 'agent',
                role: 'admin',
                teamIds: [],
              }
            : null,
      },
    }).app;
    const noLedgerRes = await callApp(
      noLedgerApp,
      'POST',
      `/v1/mailboxes/${gmailMailboxId}/verify-reply-routing`,
      {},
      agentHeaders,
    );
    assert.equal(noLedgerRes.status, 403);
    assert.equal(noLedgerRes.json.error.code, 'WARRANT_REQUIRED');

    // 4. With Action Ledger configured & no warrant_token, propose() runs:
    //    a) pending_approval -> 403 APPROVAL_REQUIRED with actionId + approvalUrl
    const pendingRes = await callApp(
      app,
      'POST',
      `/v1/mailboxes/${gmailMailboxId}/verify-reply-routing`,
      {},
      agentHeaders,
    );
    assert.equal(pendingRes.status, 403, JSON.stringify(pendingRes.json));
    assert.equal(pendingRes.json.error.code, 'APPROVAL_REQUIRED');
    assert.ok(pendingRes.json.actionId, 'pending proposal must include actionId');
    assert.ok(pendingRes.json.approvalUrl, 'pending proposal must include approvalUrl');

    //    b) denied -> 403 ACTION_DENIED
    ledger.setProposeMode('denied');
    const deniedRes = await callApp(
      app,
      'POST',
      `/v1/mailboxes/${gmailMailboxId}/verify-reply-routing`,
      {},
      agentHeaders,
    );
    assert.equal(deniedRes.status, 403, JSON.stringify(deniedRes.json));
    assert.equal(deniedRes.json.error.code, 'ACTION_DENIED');

    //    c) approved -> proceeds through verifyWarrant and executes probe!
    ledger.setProposeMode('approved');
    const autoApprovedRes = await callApp(
      app,
      'POST',
      `/v1/mailboxes/${gmailMailboxId}/verify-reply-routing`,
      {},
      agentHeaders,
    );
    assert.equal(autoApprovedRes.status, 200, JSON.stringify(autoApprovedRes.json));
    assert.equal(autoApprovedRes.json.outbound_ok, true);
    assert.equal(ledger.verifiedCalls.length, 1, 'approved proposal must still pass verifyWarrant');
    assert.equal(ledger.completed.length, 1);
    ledger.setProposeMode('pending_approval');

    // 5. Standalone PostgresLocalActionLedger propose() -> human approve -> agent retry with warrant_token
    const standaloneAdapter = createRecordingMailboxAdapter('gmail');
    const standaloneApp = createCrmApp({
      repo,
      mail: createStubMailTransport(),
      events: makeEvents(),
      mailboxAdapters: { gmail: standaloneAdapter },
      replyToDomain: REPLY_DOMAIN,
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      auth: {
        standaloneToken: TOKEN,
        defaultOrgId: ORG,
        verifyToken: async (tok) =>
          tok === AGENT_TOKEN
            ? {
                orgId: ORG,
                actorId: 'agent:ops_bot',
                actorKind: 'agent',
                sourceKind: 'agent',
                role: 'admin',
                teamIds: [],
              }
            : null,
      },
    }).app;
    const localPending = await callApp(
      standaloneApp,
      'POST',
      `/v1/mailboxes/${gmailMailboxId}/verify-reply-routing`,
      {},
      agentHeaders,
    );
    assert.equal(localPending.status, 403, JSON.stringify(localPending.json));
    assert.equal(localPending.json.error.code, 'APPROVAL_REQUIRED');
    assert.ok(localPending.json.actionId);
    assert.match(String(localPending.json.approvalUrl), /\/governance\?warrant=/);

    const localApprove = await callApp(
      standaloneApp,
      'POST',
      `/v1/warrants/${encodeURIComponent(localPending.json.actionId)}/approve`,
      {},
    );
    assert.equal(localApprove.status, 200, JSON.stringify(localApprove.json));
    assert.ok(localApprove.json.warrant_token);

    const localRetry = await callApp(
      standaloneApp,
      'POST',
      `/v1/mailboxes/${gmailMailboxId}/verify-reply-routing`,
      { warrant_token: localApprove.json.warrant_token },
      agentHeaders,
    );
    assert.equal(localRetry.status, 200, JSON.stringify(localRetry.json));
    assert.equal(localRetry.json.outbound_ok, true);
    assert.equal(standaloneAdapter.sent[0].idempotencyKey, `reply_probe_${localPending.json.actionId}`);

    // Bogus warrant rejected
    const badWarrant = await callApp(
      app,
      'POST',
      `/v1/mailboxes/${gmailMailboxId}/verify-reply-routing`,
      { warrant_token: 'war_v1_tampered_invalid' },
      agentHeaders,
    );
    assert.equal(badWarrant.status, 403);
    assert.equal(badWarrant.json.error.code, 'INVALID_WARRANT');

    // Valid pre-verified Action Ledger war_v1 warrant succeeds & completes in ledger keyed by warrant.actionId!
    const binding = buildWarrantBinding({
      action: 'crm.mail.verify_reply_routing',
      target: `mailbox:${gmailMailboxId}`,
      subject: `org:${ORG}`,
      input: { mailbox_id: gmailMailboxId, target_address: null },
    });
    const { actionId, warrantToken } = ledger.mintApproved(binding);

    const okWarrant = await callApp(
      app,
      'POST',
      `/v1/mailboxes/${gmailMailboxId}/verify-reply-routing`,
      {},
      { ...agentHeaders, 'x-archway-warrant': warrantToken },
    );
    assert.equal(okWarrant.status, 200, JSON.stringify(okWarrant.json));
    assert.equal(okWarrant.json.outbound_ok, true);
    assert.equal(gmailAdapter.sent[1].idempotencyKey, `reply_probe_${actionId}`);
    assert.equal(ledger.completed.length, 2);
    assert.equal(ledger.completed[1].actionId, actionId);
    assert.equal(ledger.completed[1].outcome, 'succeeded');

    // 6. Reject imap_smtp historical backfill honestly with 422 UNSUPPORTED_BACKFILL_PROVIDER
    const imapMb = await phase2.createMailbox(adminActor, {
      email_address: 'dave@acme-w12b.io',
      provider: 'imap_smtp',
      connect_binding_ref: 'vault:imap_smtp/dave',
      privacy_tier: 'full_content',
      daily_send_cap: 100,
    });
    const imapBackfillRes = await callApp(
      app,
      'POST',
      `/v1/mailboxes/${imapMb.id}/backfill`,
      { window_days: 90 },
    );
    assert.equal(imapBackfillRes.status, 422, JSON.stringify(imapBackfillRes.json));
    assert.equal(imapBackfillRes.json.error.code, 'UNSUPPORTED_BACKFILL_PROVIDER');
    assert.equal(
      imapBackfillRes.json.error.message,
      'Historical range backfill is currently supported for Gmail and Microsoft 365 mailboxes.',
    );
    const imapJobsRes = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT COUNT(*)::int AS cnt FROM public.crm_mailbox_backfill_jobs WHERE mailbox_id = $1`,
      [imapMb.id],
    );
    assert.equal(imapJobsRes.rows[0].cnt, 0, 'rejected imap_smtp backfill must create zero backfill job rows');

    // 7. Cancel backfill job lifecycle check
    const startCancel = await callApp(app, 'POST', `/v1/mailboxes/${monitoredMailboxId}/backfill`, {
      window_days: 30,
    });
    assert.equal(startCancel.status, 202);
    const cancelRes = await callApp(
      app,
      'POST',
      `/v1/mailboxes/${monitoredMailboxId}/backfill/${startCancel.json.job.id}/cancel`,
    );
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.json.job.status, 'cancelled');
  });
});
