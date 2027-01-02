import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmPhase2Repository,
  CrmRepository,
  CrmV22Repository,
  CrmWave6Repository,
  withOrgReadQuery,
  withOrgTx,
} from '@archwayai/crm-db';
import { GmailWorkspaceAdapter, Microsoft365GraphAdapter, SandboxMailTransport } from '@archwayai/crm-mail';
import { advanceRepCadenceStep, enrollRepCadence, runOrgMailboxSyncSweep } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';

const REPO_SQL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../sql');

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const APP_TOKEN = 'r8_p0_test_token_32bytes_minimum_value';

describe('Round 8 P0-3 & P0-4: Typed proposal execution, Ask idempotency, and opt-out privacy alignment (live PG 18)', {
  skip: !ADMIN_URL,
}, () => {
  let serverPool;
  let adminPool;
  let appPool;
  let dbName;
  let appRole;
  let appPass;
  let repo;
  let phase2;
  let v22;
  let wave6;
  let app;
  let mail;
  let ledgerCalls;
  let emittedEvents;
  let orgId;
  let dealId;
  let personId;

  const authHeaders = (targetOrg = orgId, actorId = 'usr_founder', role = 'admin') => ({
    authorization: `Bearer ${APP_TOKEN}`,
    'content-type': 'application/json',
    'x-archway-org-id': targetOrg,
    'x-archway-actor-id': actorId,
    'x-archway-role': role,
  });

  const api = async (method, path, body, targetOrg = orgId) => {
    const res = await app.fetch(
      new Request(`http://local${path}`, {
        method,
        headers: authHeaders(targetOrg),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };

  before(async () => {
    dbName = `crm_r8_p0_${randomBytes(4).toString('hex')}`;
    appRole = `crm_r8_app_${randomBytes(4).toString('hex')}`;
    appPass = `r8_${randomBytes(16).toString('hex')}`;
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
    phase2 = new CrmPhase2Repository(appPool, repo);
    v22 = new CrmV22Repository(appPool);
    wave6 = new CrmWave6Repository(appPool);
    mail = new SandboxMailTransport();
    ledgerCalls = [];
    emittedEvents = [];

    let seq = 0;
    const controlledLedger = {
      async propose(req) {
        seq += 1;
        const actionId = `act_r8_${seq}`;
        const warrantToken = `war_v1_r8_${seq}`;
        ledgerCalls.push({ op: 'propose', actionId, action: req.action, target: req.target, input: req.input });
        return { status: 'approved', actionId, warrantToken };
      },
      async verifyWarrant(token, _action, _ctx) {
        const match = ledgerCalls.find((c) => c.op === 'propose' && `war_v1_r8_${c.actionId.split('_').pop()}` === token);
        if (!match) return { valid: false, reason: 'unknown warrant' };
        return { valid: true, actionId: match.actionId, warrantToken: token };
      },
      async complete(actionId, _token, outcome, targetId) {
        ledgerCalls.push({ op: 'complete', actionId, outcome, targetId });
        return { receiptId: `rcpt_r8_${actionId}`, status: outcome };
      },
    };

    const created = createCrmApp({
      repo,
      mailTransport: mail,
      mailFrom: 'sales@archway.test',
      replyToDomain: 'reply.archway.test',
      replySigningSecret: 'r8_test_reply_signing_secret_32_bytes_min',
      portalSigningSecret: 'r8_test_portal_signing_secret_32_bytes_min',
      ledger: controlledLedger,
      events: {
        async emit(org, eventName, props) {
          emittedEvents.push({ org, eventName, props });
        },
      },
      auth: { standaloneToken: APP_TOKEN, defaultOrgId: 'org_r8_default' },
    });
    app = created.app;

    orgId = `org_r8_${randomBytes(4).toString('hex')}`;
    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );
    const cfgRes = await api('PUT', '/v1/config', { pack, dryRun: false });
    assert.equal(cfgRes.status, 200, JSON.stringify(cfgRes.json));

    const dealRes = await api('POST', '/v1/objects/deal/records', {
      title: 'Northstar Enterprise Renewal',
      stage_slug: 'proposal',
      amount_cents: 4500000,
      currency: 'USD',
    });
    assert.equal(dealRes.status, 201, JSON.stringify(dealRes.json));
    dealId = dealRes.json.record.id;

    const personRes = await api('POST', '/v1/objects/person/records', {
      first_name: 'Jordan',
      last_name: 'Vance',
      email: 'jordan@northstar.test',
      consent_state: 'granted',
    });
    assert.equal(personRes.status, 201, JSON.stringify(personRes.json));
    personId = personRes.json.record.id;
  });

  after(async () => {
    await appPool?.end().catch(() => {});
    await adminPool?.end().catch(() => {});
    if (serverPool && dbName) {
      await serverPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    }
    if (serverPool && appRole) {
      await serverPool.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
    }
    await serverPool?.end().catch(() => {});
  });

  it('P0-3.1: queues Ask stage_move, approves it, updates crm_deals.stage_slug in SQL, and enforces lifecycle transitions', async () => {
    const ctx = { orgId, actorId: 'usr_founder', actorKind: 'person', sourceKind: 'api', role: 'admin' };
    const session = await v22.recordAskSession(ctx, {
      question: 'Move Northstar deal to negotiation',
      route_context: `/records/deal/${dealId}`,
      record_object_slug: 'deal',
      record_id: dealId,
      answer_markdown: 'Recommend moving Northstar Enterprise Renewal to negotiation.',
      citations: [],
      proposed_actions: [
        {
          id: `stage_move:${dealId}`,
          kind: 'stage_move',
          title: 'Move Northstar Enterprise Renewal to negotiation',
          rationale: 'Buyer confirmed verbal alignment on scope.',
          risk: 'high',
          requires_approval: true,
          object_slug: 'deal',
          record_id: dealId,
          payload: { deal_id: dealId, target_stage: 'negotiation' },
        },
      ],
    });

    const queueRes = await api('POST', '/v1/agent/ask/execute', {
      session_id: session.id,
      action_id: `stage_move:${dealId}`,
      mode: 'queue_autopilot',
    });
    assert.equal(queueRes.status, 200, JSON.stringify(queueRes.json));
    assert.equal(queueRes.json.status, 'queued_autopilot');
    const proposal = queueRes.json.result.proposal;
    assert.equal(proposal.kind, 'stage_move');

    // Re-queueing the exact same (session_id, action_id) is idempotent
    const queueRetry = await api('POST', '/v1/agent/ask/execute', {
      session_id: session.id,
      action_id: `stage_move:${dealId}`,
      mode: 'queue_autopilot',
    });
    assert.equal(queueRetry.status, 200);
    assert.equal(queueRetry.json.idempotent_replay, true);
    assert.equal(queueRetry.json.result.proposal.id, proposal.id);

    // Database partial unique index crm_agent_proposals_ask_action_uidx rejects direct duplicate insert too
    await assert.rejects(
      () =>
        withOrgTx(appPool, orgId, (client) =>
          client.query(
            `INSERT INTO public.crm_agent_proposals
               (org_id, kind, intent, confidence_bps, risk, status, object_slug, record_id, deal_id, headline, rationale, payload_json)
             VALUES ($1, 'stage_move', 'dup_test', 8000, 'high', 'pending', 'deal', $2, $2, 'Dup', 'Dup', $3::jsonb)`,
            [orgId, dealId, JSON.stringify({ ask_session_id: session.id, ask_action_id: `stage_move:${dealId}`, deal_id: dealId, stage_slug: 'negotiation' })],
          ),
        ),
      (err) => err && err.code === '23505',
    );

    // Approve the queued stage_move proposal
    const decideRes = await api('POST', `/v1/agent-proposals/${proposal.id}/decide`, {
      decision: 'approve',
    });
    assert.equal(decideRes.status, 200, JSON.stringify(decideRes.json));
    assert.equal(decideRes.json.status, 'executed');
    assert.equal(decideRes.json.effect.type, 'stage_move');
    assert.equal(decideRes.json.effect.stage_slug, 'negotiation');
    assert.equal(decideRes.json.deal.stage_slug, 'negotiation');

    // Verify actual SQL row in public.crm_deals updated to 'negotiation'!
    const dealRow = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT stage_slug, status, probability_bps, forecast_category FROM public.crm_deals WHERE id = $1`,
      [dealId],
    );
    assert.equal(dealRow.rows[0].stage_slug, 'negotiation');
    assert.equal(dealRow.rows[0].status, 'open');

    // Verify lifecycle audit progression: approved -> executing -> executed
    const auditActions = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT action FROM public.crm_audit_events
       WHERE object_slug = 'agent_proposal' AND record_id = $1
       ORDER BY occurred_at ASC, id ASC`,
      [proposal.id],
    );
    assert.deepEqual(
      auditActions.rows.map((r) => r.action),
      ['agent_proposal.approved', 'agent_proposal.executing', 'agent_proposal.executed'],
    );
  });

  it('P0-3.2: queues Ask create_task, stale_deal_rescue, and log_note -> approves all cleanly (NO 409 MISSING_REPLY) and persists real DB records', async () => {
    const ctx = { orgId, actorId: 'usr_founder', actorKind: 'person', sourceKind: 'api', role: 'admin' };
    const session = await v22.recordAskSession(ctx, {
      question: 'Follow up on stale deal',
      route_context: `/records/deal/${dealId}`,
      record_object_slug: 'deal',
      record_id: dealId,
      answer_markdown: 'Suggest creating a task, rescuing stale deal, and logging a note.',
      citations: [],
      proposed_actions: [
        {
          id: `create_task:${dealId}`,
          kind: 'create_task',
          title: 'Send executive sponsor follow-up',
          rationale: 'Keep deal momentum.',
          risk: 'standard',
          requires_approval: false,
          object_slug: 'deal',
          record_id: dealId,
          payload: { object_slug: 'deal', record_id: dealId, title: 'Send executive sponsor follow-up', priority: 'high' },
        },
        {
          id: `queue_autopilot_proposal:${dealId}`,
          kind: 'queue_autopilot_proposal',
          title: 'Rescue quiet Northstar deal',
          rationale: 'No activity for 19 days.',
          risk: 'high',
          requires_approval: true,
          object_slug: 'deal',
          record_id: dealId,
          payload: { recipe: 'stale_deal_rescue', deal_id: dealId, days_since_activity: 19 },
        },
        {
          id: `log_note:${dealId}`,
          kind: 'log_note',
          title: 'Procurement review note',
          rationale: 'Buyer confirmed security review finishes Friday.',
          risk: 'standard',
          requires_approval: false,
          object_slug: 'deal',
          record_id: dealId,
          payload: { object_slug: 'deal', record_id: dealId, summary: 'Procurement review note', body_text: 'Security review finishes Friday.' },
        },
      ],
    });

    // Queue all three into Today approvals
    const qTask = await api('POST', '/v1/agent/ask/execute', {
      session_id: session.id,
      action_id: `create_task:${dealId}`,
      mode: 'queue_autopilot',
    });
    assert.equal(qTask.status, 200, JSON.stringify(qTask.json));
    assert.equal(qTask.json.result.proposal.kind, 'create_task');

    const qRescue = await api('POST', '/v1/agent/ask/execute', {
      session_id: session.id,
      action_id: `queue_autopilot_proposal:${dealId}`,
      mode: 'queue_autopilot',
    });
    assert.equal(qRescue.status, 200, JSON.stringify(qRescue.json));
    assert.equal(qRescue.json.result.proposal.kind, 'create_task');

    const qNote = await api('POST', '/v1/agent/ask/execute', {
      session_id: session.id,
      action_id: `log_note:${dealId}`,
      mode: 'queue_autopilot',
    });
    assert.equal(qNote.status, 200, JSON.stringify(qNote.json));
    assert.equal(qNote.json.result.proposal.kind, 'log_note');

    // Approve all three -> ALL return 200 executed (ZERO 409 MISSING_REPLY!)
    const dTask = await api('POST', `/v1/agent-proposals/${qTask.json.result.proposal.id}/decide`, { decision: 'approve' });
    assert.equal(dTask.status, 200, JSON.stringify(dTask.json));
    assert.equal(dTask.json.status, 'executed');
    assert.equal(dTask.json.effect.type, 'create_task');
    assert.ok(dTask.json.task?.id);

    const dRescue = await api('POST', `/v1/agent-proposals/${qRescue.json.result.proposal.id}/decide`, { decision: 'approve' });
    assert.equal(dRescue.status, 200, JSON.stringify(dRescue.json));
    assert.equal(dRescue.json.status, 'executed');
    assert.equal(dRescue.json.effect.type, 'create_task');
    assert.ok(dRescue.json.task?.id);

    const dNote = await api('POST', `/v1/agent-proposals/${qNote.json.result.proposal.id}/decide`, { decision: 'approve' });
    assert.equal(dNote.status, 200, JSON.stringify(dNote.json));
    assert.equal(dNote.json.status, 'executed');
    assert.equal(dNote.json.effect.type, 'log_note');
    assert.ok(dNote.json.activity?.id);

    // Verify real rows exist in crm_tasks and crm_activities!
    const tasks = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT id, title, priority FROM public.crm_tasks WHERE id = ANY($1::uuid[])`,
      [[dTask.json.task.id, dRescue.json.task.id]],
    );
    assert.equal(tasks.rows.length, 2);

    const notes = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT id, summary FROM public.crm_activities WHERE id = $1`,
      [dNote.json.activity.id],
    );
    assert.equal(notes.rows.length, 1);
    assert.equal(notes.rows[0].summary, 'Procurement review note');
  });

  it('P0-3.3: direct-executing Ask create_task twice (and concurrently) with NO Idempotency-Key creates exactly ONE task', async () => {
    const ctx = { orgId, actorId: 'usr_founder', actorKind: 'person', sourceKind: 'api', role: 'admin' };
    const uniqueTitle = `Idempotent Ask Task ${randomUUID().slice(0, 8)}`;
    const session = await v22.recordAskSession(ctx, {
      question: 'Create one follow-up task',
      record_object_slug: 'deal',
      record_id: dealId,
      answer_markdown: 'Creating a single follow-up task.',
      citations: [],
      proposed_actions: [
        {
          id: `create_task:once:${dealId}`,
          kind: 'create_task',
          title: uniqueTitle,
          rationale: 'Must execute exactly once.',
          risk: 'standard',
          requires_approval: false,
          object_slug: 'deal',
          record_id: dealId,
          payload: { object_slug: 'deal', record_id: dealId, title: uniqueTitle, priority: 'normal' },
        },
      ],
    });

    // Race two concurrent calls with NO Idempotency-Key header
    const [r1, r2] = await Promise.all([
      api('POST', '/v1/agent/ask/execute', {
        session_id: session.id,
        action_id: `create_task:once:${dealId}`,
        mode: 'execute',
      }),
      api('POST', '/v1/agent/ask/execute', {
        session_id: session.id,
        action_id: `create_task:once:${dealId}`,
        mode: 'execute',
      }),
    ]);
    assert.equal(r1.status, 200, JSON.stringify(r1.json));
    assert.equal(r2.status, 200, JSON.stringify(r2.json));
    assert.equal(r1.json.result.task.id, r2.json.result.task.id);
    assert.equal([r1.json.idempotent_replay === true, r2.json.idempotent_replay === true].filter(Boolean).length, 1);

    // Sequential third retry also replays identically
    const r3 = await api('POST', '/v1/agent/ask/execute', {
      session_id: session.id,
      action_id: `create_task:once:${dealId}`,
      mode: 'execute',
    });
    assert.equal(r3.status, 200);
    assert.equal(r3.json.idempotent_replay, true);
    assert.equal(r3.json.result.task.id, r1.json.result.task.id);

    const taskCount = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT count(*)::int AS n FROM public.crm_tasks WHERE title = $1`,
      [uniqueTitle],
    );
    assert.equal(taskCount.rows[0].n, 1, 'Repeated Ask direct task execution must create exactly 1 row in crm_tasks');
  });

  it('P0-3.4: fails closed with 422 UNSUPPORTED_PROPOSAL_ACTION on unmaterialized kinds, executes buying_committee_add, and marks failed stage_move as failed', async () => {
    const ctx = { orgId, actorId: 'usr_founder', actorKind: 'person', sourceKind: 'api', role: 'admin' };

    // 1. Bare quote_revision / portal_link_send / opt_out_compliance without executable handler -> 422 UNSUPPORTED_PROPOSAL_ACTION
    for (const kind of ['quote_revision', 'portal_link_send', 'opt_out_compliance']) {
      const prop = await wave6.createAgentProposal(ctx, {
        kind,
        intent: `bare_${kind}`,
        confidenceBps: 8500,
        risk: 'standard',
        objectSlug: 'deal',
        recordId: dealId,
        dealId,
        headline: `Unmaterialized ${kind}`,
        rationale: 'No executable handler.',
        payload: {},
      });
      const beforeLedgerLen = ledgerCalls.length;
      const res = await api('POST', `/v1/agent-proposals/${prop.id}/decide`, { decision: 'approve' });
      assert.equal(res.status, 422, `${kind}: ${JSON.stringify(res.json)}`);
      assert.equal(res.json.error.code, 'UNSUPPORTED_PROPOSAL_ACTION');
      assert.equal(ledgerCalls.length, beforeLedgerLen, 'Unsupported proposal must fail BEFORE ledger');

      const stored = await withOrgReadQuery(appPool, orgId, `SELECT status FROM public.crm_agent_proposals WHERE id = $1`, [prop.id]);
      assert.equal(stored.rows[0].status, 'pending');
    }

    // 2. buying_committee_add with valid deal_id + person_id -> creates real deal_buying_committee link
    const bcProp = await wave6.createAgentProposal(ctx, {
      kind: 'buying_committee_add',
      intent: 'add_champion',
      confidenceBps: 9000,
      risk: 'standard',
      objectSlug: 'deal',
      recordId: dealId,
      dealId,
      personId,
      headline: 'Add Jordan Vance to buying committee',
      rationale: 'Economic buyer confirmed.',
      payload: { deal_id: dealId, person_id: personId, role: 'economic_buyer' },
    });
    const bcRes = await api('POST', `/v1/agent-proposals/${bcProp.id}/decide`, { decision: 'approve' });
    assert.equal(bcRes.status, 200, JSON.stringify(bcRes.json));
    assert.equal(bcRes.json.status, 'executed');
    assert.equal(bcRes.json.effect.type, 'buying_committee_add');

    const linkRow = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT id, role FROM public.crm_record_links
       WHERE relation_slug = 'deal_buying_committee' AND source_record_id = $1 AND target_record_id = $2`,
      [dealId, personId],
    );
    assert.equal(linkRow.rows.length, 1);
    assert.equal(linkRow.rows[0].role, 'economic_buyer');

    // 3. Invalid stage_move targeting nonexistent stage fails execution -> proposal marked 'failed' (NEVER 'executed')
    const badStageProp = await wave6.createAgentProposal(ctx, {
      kind: 'stage_move',
      intent: 'ask_agent_stage_move',
      confidenceBps: 8500,
      risk: 'high',
      objectSlug: 'deal',
      recordId: dealId,
      dealId,
      headline: 'Move to nonexistent stage',
      rationale: 'Test failure transition.',
      payload: { deal_id: dealId, stage_slug: 'nonexistent_stage_xyz' },
    });
    const badStageRes = await api('POST', `/v1/agent-proposals/${badStageProp.id}/decide`, { decision: 'approve' });
    assert.ok(badStageRes.status >= 400 && badStageRes.status < 500, JSON.stringify(badStageRes.json));

    const badStored = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT status, payload_json->>'failure_reason' AS failure_reason FROM public.crm_agent_proposals WHERE id = $1`,
      [badStageProp.id],
    );
    assert.equal(badStored.rows[0].status, 'failed');
    assert.ok(badStored.rows[0].failure_reason);
    const failedCompletion = ledgerCalls.findLast((c) => c.op === 'complete' && c.targetId === badStageProp.id);
    assert.equal(failedCompletion?.outcome, 'failed');
  });

  it('P0-4: Gmail subject_and_metadata reply queues opt_out_compliance review & halts cadence on advance with stopped_reply; full_content curly-apostrophe opt-out suppresses contact & blocks re-enrollment into another cadence', async () => {
    const ctx = { orgId, actorId: 'usr_founder', actorKind: 'person', sourceKind: 'api', role: 'admin' };

    // Contact 1: metadata-only hidden-body reply flow
    const metaPersonRes = await api('POST', '/v1/objects/person/records', {
      first_name: 'Casey',
      last_name: 'Morgan',
      email: 'casey.meta@example.test',
      consent_state: 'granted',
    });
    assert.equal(metaPersonRes.status, 201);
    const metaPersonId = metaPersonRes.json.record.id;

    const metaMb = await phase2.createMailbox(ctx, {
      email_address: 'rep-meta@archway.test',
      provider: 'gmail',
      connect_binding_ref: 'connect:google-workspace/rep-meta',
      privacy_tier: 'subject_and_metadata',
      daily_send_cap: 50,
    });

    // Verify GET /v1/mailboxes surfaces optOutBodyDetectionAvailable: false for subject_and_metadata
    const listMb1 = await api('GET', '/v1/mailboxes');
    assert.equal(listMb1.status, 200);
    const listedMeta = listMb1.json.mailboxes.find((m) => m.id === metaMb.id);
    assert.equal(listedMeta.optOutBodyDetectionAvailable, false);

    // Enroll Casey in an active cadence
    const cadenceRunMeta = await enrollRepCadence(
      { pool: appPool, repo, phase2 },
      ctx,
      {
        cadence_slug: 'outbound_intro_seq',
        mailbox_id: String(metaMb.id),
        person_id: metaPersonId,
        steps: [
          { delay_hours: 0, subject: 'Step 1', body_text: 'Checking in' },
          { delay_hours: 24, subject: 'Step 2', body_text: 'Following up' },
        ],
      },
    );
    assert.equal(cadenceRunMeta.status, 'active');

    let gmailSendCount = 0;
    const gmailMetaAdapter = new GmailWorkspaceAdapter({
      retryBaseDelayMs: 0,
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('/users/me/messages/send')) {
          gmailSendCount += 1;
          return new Response(JSON.stringify({ id: `sent_${gmailSendCount}` }), { status: 200 });
        }
        if (u.includes('/users/me/profile')) {
          return new Response(JSON.stringify({ historyId: '7001' }), { status: 200 });
        }
        if (u.includes('/users/me/messages?')) {
          return new Response(JSON.stringify({ messages: [{ id: 'gm_hidden_reply_1', threadId: 'thr_casey' }] }), { status: 200 });
        }
        // Gmail format=metadata response: Subject: Re: hello, NO body/snippet returned
        return new Response(
          JSON.stringify({
            id: 'gm_hidden_reply_1',
            threadId: 'thr_casey',
            labelIds: ['INBOX'],
            payload: {
              headers: [
                { name: 'From', value: 'casey.meta@example.test' },
                { name: 'To', value: 'rep-meta@archway.test' },
                { name: 'Subject', value: 'Re: hello' },
              ],
            },
          }),
          { status: 200 },
        );
      },
    });

    const sweepMeta = await runOrgMailboxSyncSweep(
      {
        pool: appPool,
        repo,
        phase2,
        adapters: { gmail: gmailMetaAdapter },
        resolveConnectToken: async () => 'tok_gmail_meta',
        onEvent: async (org, eventName, props) => {
          emittedEvents.push({ org, eventName, props });
        },
      },
      orgId,
    );
    assert.equal(sweepMeta.errors.length, 0, JSON.stringify(sweepMeta.errors));
    assert.equal(sweepMeta.messagesSynced, 1);

    // 1. opt_out_compliance human-review proposal queued immediately in sync tx!
    const reviewProps = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT kind, intent, status, payload_json FROM public.crm_agent_proposals
       WHERE person_id = $1 AND kind = 'opt_out_compliance'`,
      [metaPersonId],
    );
    assert.equal(reviewProps.rows.length, 1);
    assert.equal(reviewProps.rows[0].status, 'pending');
    assert.equal(reviewProps.rows[0].payload_json.reason, 'metadata_only_reply_requires_review');
    assert.equal(reviewProps.rows[0].payload_json.body_omitted_by_privacy_tier, true);

    // 2. Distinct observability event emitted!
    assert.ok(
      emittedEvents.some(
        (e) =>
          e.eventName === 'crm_inbound_reply_metadata_review_required' &&
          e.props.from_email === 'casey.meta@example.test' &&
          e.props.reason === 'metadata_only_reply_requires_review',
      ),
      'Expected crm_inbound_reply_metadata_review_required event',
    );

    // 3. Canonical stop-on-reply gate halts cadence cleanly on advance with outcome/status = 'stopped_reply' & ZERO sends!
    const advStopped = await advanceRepCadenceStep(
      { pool: appPool, repo, phase2, adapters: { gmail: gmailMetaAdapter }, resolveConnectToken: async () => 'tok_gmail_meta' },
      ctx,
      String(cadenceRunMeta.id),
    );
    assert.equal(advStopped.outcome, 'stopped_reply');
    assert.equal(gmailSendCount, 0);

    const stoppedRunRow = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT status, stopped_reason FROM public.crm_cadence_runs WHERE id = $1`,
      [cadenceRunMeta.id],
    );
    assert.equal(stoppedRunRow.rows[0].status, 'stopped_reply');
    assert.equal(stoppedRunRow.rows[0].stopped_reason, 'metadata_only_reply_requires_review');

    // Subsequent advance is a clean noop with ZERO sends!
    const advAgain = await advanceRepCadenceStep(
      { pool: appPool, repo, phase2, adapters: { gmail: gmailMetaAdapter }, resolveConnectToken: async () => 'tok_gmail_meta' },
      ctx,
      String(cadenceRunMeta.id),
    );
    assert.equal(advAgain.outcome, 'noop');
    assert.equal(gmailSendCount, 0);

    // Contact 2: full_content mailbox + curly-apostrophe opt-out + blocked re-enrollment into DIFFERENT cadence
    const fullPersonRes = await api('POST', '/v1/objects/person/records', {
      first_name: 'Taylor',
      last_name: 'Reed',
      email: 'taylor.optout@example.test',
      consent_state: 'granted',
    });
    assert.equal(fullPersonRes.status, 201);
    const fullPersonId = fullPersonRes.json.record.id;

    // Pause metaMb so sync sweep focuses on fullMb cleanly
    await withOrgTx(appPool, orgId, (client) =>
      client.query(`UPDATE public.crm_mailboxes SET status = 'paused' WHERE id = $1`, [metaMb.id]),
    );
    const fullMb = await phase2.createMailbox(ctx, {
      email_address: 'rep-full@archway.test',
      provider: 'gmail',
      connect_binding_ref: 'connect:google-workspace/rep-full',
      privacy_tier: 'full_content',
      daily_send_cap: 50,
    });
    const listMb2 = await api('GET', '/v1/mailboxes');
    const listedFull = listMb2.json.mailboxes.find((m) => m.id === fullMb.id);
    assert.equal(listedFull.optOutBodyDetectionAvailable, true);

    const cadenceRunFull = await enrollRepCadence(
      { pool: appPool, repo, phase2 },
      ctx,
      {
        cadence_slug: 'first_outreach_seq',
        mailbox_id: String(fullMb.id),
        person_id: fullPersonId,
        steps: [{ delay_hours: 0, subject: 'Hello', body_text: 'Checking in' }],
      },
    );
    assert.equal(cadenceRunFull.status, 'active');

    const encodedOptOut = Buffer.from('Don\u2019t contact me again.', 'utf8').toString('base64url');
    const gmailFullAdapter = new GmailWorkspaceAdapter({
      retryBaseDelayMs: 0,
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('/users/me/profile')) {
          return new Response(JSON.stringify({ historyId: '8001' }), { status: 200 });
        }
        if (u.includes('/users/me/messages?')) {
          return new Response(JSON.stringify({ messages: [{ id: 'gm_optout_curly_1', threadId: 'thr_taylor' }] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            id: 'gm_optout_curly_1',
            threadId: 'thr_taylor',
            labelIds: ['INBOX'],
            payload: {
              mimeType: 'text/plain',
              headers: [
                { name: 'From', value: 'taylor.optout@example.test' },
                { name: 'To', value: 'rep-full@archway.test' },
                { name: 'Subject', value: 'Re: Hello' },
              ],
              body: { data: encodedOptOut },
            },
          }),
          { status: 200 },
        );
      },
    });

    const sweepFull = await runOrgMailboxSyncSweep(
      {
        pool: appPool,
        repo,
        phase2,
        adapters: { gmail: gmailFullAdapter },
        resolveConnectToken: async () => 'tok_gmail_full',
      },
      orgId,
    );
    assert.equal(sweepFull.errors.length, 0, JSON.stringify(sweepFull.errors));

    // Verify consent withdrawn, cadence stopped_consent, email durably suppressed
    const personAfter = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT consent_state FROM public.crm_people WHERE id = $1`,
      [fullPersonId],
    );
    assert.equal(personAfter.rows[0].consent_state, 'withdrawn');

    const runAfter = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT status FROM public.crm_cadence_runs WHERE id = $1`,
      [cadenceRunFull.id],
    );
    assert.equal(runAfter.rows[0].status, 'stopped_consent');

    const supRow = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT status, reason FROM public.crm_email_suppressions WHERE email_norm = 'taylor.optout@example.test'`,
    );
    assert.equal(supRow.rows[0]?.status, 'suppressed');

    // Attempt to re-enroll Taylor into a DIFFERENT cadence via REST API -> strictly blocked (403 CONSENT_WITHDRAWN, 0 sends!)
    const reEnrollRes = await api('POST', '/v1/cadences/enroll', {
      cadence_slug: 'brand_new_q2_campaign',
      mailbox_id: fullMb.id,
      person_id: fullPersonId,
      steps: [{ delay_hours: 0, subject: 'Re-try', body_text: 'Should never send' }],
    });
    assert.equal(reEnrollRes.status, 403, JSON.stringify(reEnrollRes.json));
    assert.equal(reEnrollRes.json.error.code, 'CONSENT_WITHDRAWN');

    const secondCadenceRows = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT count(*)::int AS n FROM public.crm_cadence_runs WHERE cadence_slug = 'brand_new_q2_campaign'`,
    );
    assert.equal(secondCadenceRows.rows[0].n, 0);

    // Pause fullMb so subsequent truncated-preview sweeps stay isolated
    await withOrgTx(appPool, orgId, (client) =>
      client.query(`UPDATE public.crm_mailboxes SET status = 'paused' WHERE id = $1`, [fullMb.id]),
    );
  });

  it('P0-4b: Gmail format=metadata truncated snippet AND M365 subject_and_metadata truncated bodyPreview BOTH trigger opt_out_compliance review, emit event, and stop cadences with 0 sends', async () => {
    const ctx = { orgId, actorId: 'usr_founder', actorKind: 'person', sourceKind: 'api', role: 'admin' };

    // 1. Gmail format=metadata WITH non-empty neutral truncated snippet
    const gmSnipPersonRes = await api('POST', '/v1/objects/person/records', {
      first_name: 'Devon',
      last_name: 'Snippet',
      email: 'devon.snippet@example.test',
      consent_state: 'granted',
    });
    assert.equal(gmSnipPersonRes.status, 201);
    const gmSnipPersonId = gmSnipPersonRes.json.record.id;

    const gmSnipMb = await phase2.createMailbox(ctx, {
      email_address: 'rep-gm-snip@archway.test',
      provider: 'gmail',
      connect_binding_ref: 'connect:google-workspace/rep-gm-snip',
      privacy_tier: 'subject_and_metadata',
      daily_send_cap: 50,
    });
    const gmSnipRun = await enrollRepCadence(
      { pool: appPool, repo, phase2 },
      ctx,
      {
        cadence_slug: 'gmail_snippet_seq',
        mailbox_id: String(gmSnipMb.id),
        person_id: gmSnipPersonId,
        steps: [{ delay_hours: 0, subject: 'Step 1', body_text: 'Checking in' }],
      },
    );
    let gmSnipSends = 0;
    const gmSnipAdapter = new GmailWorkspaceAdapter({
      retryBaseDelayMs: 0,
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('/users/me/messages/send')) {
          gmSnipSends += 1;
          return new Response(JSON.stringify({ id: `gm_sent_${gmSnipSends}` }), { status: 200 });
        }
        if (u.includes('/users/me/profile')) {
          return new Response(JSON.stringify({ historyId: '9101' }), { status: 200 });
        }
        if (u.includes('/users/me/messages?')) {
          return new Response(JSON.stringify({ messages: [{ id: 'gm_trunc_snip_1', threadId: 'thr_devon' }] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            id: 'gm_trunc_snip_1',
            threadId: 'thr_devon',
            labelIds: ['INBOX'],
            snippet: 'Thanks for reaching out, quick question about...',
            payload: {
              headers: [
                { name: 'From', value: 'devon.snippet@example.test' },
                { name: 'To', value: 'rep-gm-snip@archway.test' },
                { name: 'Subject', value: 'Re: Step 1' },
              ],
            },
          }),
          { status: 200 },
        );
      },
    });

    const gmSweep = await runOrgMailboxSyncSweep(
      {
        pool: appPool,
        repo,
        phase2,
        adapters: { gmail: gmSnipAdapter },
        resolveConnectToken: async () => 'tok_gm_snip',
        onEvent: async (org, eventName, props) => {
          emittedEvents.push({ org, eventName, props });
        },
      },
      orgId,
    );
    assert.equal(gmSweep.errors.length, 0, JSON.stringify(gmSweep.errors));

    const gmReview = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT kind, intent, status, payload_json FROM public.crm_agent_proposals
       WHERE person_id = $1 AND kind = 'opt_out_compliance'`,
      [gmSnipPersonId],
    );
    assert.equal(gmReview.rows.length, 1);
    assert.equal(gmReview.rows[0].intent, 'metadata_only_reply_requires_review');
    assert.equal(gmReview.rows[0].payload_json.reason, 'metadata_only_reply_requires_review');
    assert.equal(gmReview.rows[0].payload_json.body_omitted_by_privacy_tier, true);
    assert.ok(
      emittedEvents.some(
        (e) =>
          e.eventName === 'crm_inbound_reply_metadata_review_required' &&
          e.props.from_email === 'devon.snippet@example.test',
      ),
      'Expected crm_inbound_reply_metadata_review_required for Gmail truncated snippet',
    );
    const gmAdv = await advanceRepCadenceStep(
      { pool: appPool, repo, phase2, adapters: { gmail: gmSnipAdapter }, resolveConnectToken: async () => 'tok_gm_snip' },
      ctx,
      String(gmSnipRun.id),
    );
    assert.equal(gmAdv.outcome, 'stopped_reply');
    assert.equal(gmSnipSends, 0);

    await withOrgTx(appPool, orgId, (client) =>
      client.query(`UPDATE public.crm_mailboxes SET status = 'paused' WHERE id = $1`, [gmSnipMb.id]),
    );

    // 2. M365 subject_and_metadata WITH non-empty neutral truncated bodyPreview
    const msPrevPersonRes = await api('POST', '/v1/objects/person/records', {
      first_name: 'Morgan',
      last_name: 'Preview',
      email: 'morgan.preview@contoso.test',
      consent_state: 'granted',
    });
    assert.equal(msPrevPersonRes.status, 201);
    const msPrevPersonId = msPrevPersonRes.json.record.id;

    const msPrevMb = await phase2.createMailbox(ctx, {
      email_address: 'rep-ms-prev@archway.test',
      provider: 'm365',
      connect_binding_ref: 'connect:microsoft-365/rep-ms-prev',
      privacy_tier: 'subject_and_metadata',
      daily_send_cap: 50,
    });
    const msPrevRun = await enrollRepCadence(
      { pool: appPool, repo, phase2 },
      ctx,
      {
        cadence_slug: 'm365_preview_seq',
        mailbox_id: String(msPrevMb.id),
        person_id: msPrevPersonId,
        steps: [{ delay_hours: 0, subject: 'Deck follow-up', body_text: 'Checking in on the deck' }],
      },
    );
    let msPrevSends = 0;
    const msPrevAdapter = new Microsoft365GraphAdapter({
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('/sendMail') || u.includes('/send')) {
          msPrevSends += 1;
          return new Response(null, { status: 202 });
        }
        if (u.includes('sentitems')) {
          return new Response(JSON.stringify({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-d' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            value: [
              {
                id: 'm365_trunc_prev_1',
                conversationId: 'conv_morgan',
                subject: 'Re: Deck follow-up',
                bodyPreview: 'Thanks for the deck...',
                from: { emailAddress: { address: 'morgan.preview@contoso.test' } },
                toRecipients: [{ emailAddress: { address: 'rep-ms-prev@archway.test' } }],
                receivedDateTime: new Date().toISOString(),
              },
            ],
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/inbox-d',
          }),
          { status: 200 },
        );
      },
    });

    const msSweep = await runOrgMailboxSyncSweep(
      {
        pool: appPool,
        repo,
        phase2,
        adapters: { m365: msPrevAdapter },
        resolveConnectToken: async () => 'tok_ms_prev',
        onEvent: async (org, eventName, props) => {
          emittedEvents.push({ org, eventName, props });
        },
      },
      orgId,
    );
    assert.equal(msSweep.errors.length, 0, JSON.stringify(msSweep.errors));

    const msReview = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT kind, intent, status, payload_json FROM public.crm_agent_proposals
       WHERE person_id = $1 AND kind = 'opt_out_compliance'`,
      [msPrevPersonId],
    );
    assert.equal(msReview.rows.length, 1);
    assert.equal(msReview.rows[0].intent, 'metadata_only_reply_requires_review');
    assert.equal(msReview.rows[0].payload_json.reason, 'metadata_only_reply_requires_review');
    assert.equal(msReview.rows[0].payload_json.body_omitted_by_privacy_tier, true);
    assert.ok(
      emittedEvents.some(
        (e) =>
          e.eventName === 'crm_inbound_reply_metadata_review_required' &&
          e.props.from_email === 'morgan.preview@contoso.test',
      ),
      'Expected crm_inbound_reply_metadata_review_required for M365 truncated bodyPreview',
    );
    const msAdv = await advanceRepCadenceStep(
      { pool: appPool, repo, phase2, adapters: { m365: msPrevAdapter }, resolveConnectToken: async () => 'tok_ms_prev' },
      ctx,
      String(msPrevRun.id),
    );
    assert.equal(msAdv.outcome, 'stopped_reply');
    assert.equal(msPrevSends, 0);

    await withOrgTx(appPool, orgId, (client) =>
      client.query(`UPDATE public.crm_mailboxes SET status = 'paused' WHERE id = $1`, [msPrevMb.id]),
    );
  });

  it('P0-5: blocks agent self-approval on ALL proposal kinds, forces Action Ledger warrant for standard-risk closed_won stage_move, and queues stale_deal_rescue under default mode', async () => {
    const ctx = { orgId, actorId: 'usr_founder', actorKind: 'person', sourceKind: 'api', role: 'admin' };

    // 1. Anti-self-approval guard across non-cadence proposal kinds (stage_move)
    const guardedStageProp = await wave6.createAgentProposal(ctx, {
      kind: 'stage_move',
      intent: 'ask_agent_stage_move',
      confidenceBps: 8500,
      risk: 'standard',
      objectSlug: 'deal',
      recordId: dealId,
      dealId,
      headline: 'Agent self-approval probe',
      rationale: 'Must be blocked for any agent caller.',
      payload: { deal_id: dealId, stage_slug: 'proposal' },
    });

    // 1a. Standalone header actorId starting with agent: / mcp: -> 403 AGENT_APPROVAL_FORBIDDEN
    for (const agentActorId of ['agent:rogue-bot', 'mcp:rogue-bot']) {
      const res = await app.fetch(
        new Request(`http://local/v1/agent-proposals/${guardedStageProp.id}/decide`, {
          method: 'POST',
          headers: authHeaders(orgId, agentActorId, 'admin'),
          body: JSON.stringify({ decision: 'approve' }),
        }),
      );
      const json = await res.json().catch(() => ({}));
      assert.equal(res.status, 403, `${agentActorId}: ${JSON.stringify(json)}`);
      assert.equal(json.error?.code, 'AGENT_APPROVAL_FORBIDDEN');
    }

    // 1b. Actor authenticated with actorKind: 'agent' (even without agentPrincipal REST fence) -> 403 AGENT_APPROVAL_FORBIDDEN
    const { app: agentKindApp } = createCrmApp({
      repo,
      mailTransport: mail,
      mailFrom: 'sales@archway.test',
      replyToDomain: 'reply.archway.test',
      replySigningSecret: 'r8_test_reply_signing_secret_32_bytes_min',
      portalSigningSecret: 'r8_test_portal_signing_secret_32_bytes_min',
      auth: {
        verifyToken: async (token) => {
          if (token === 'r8_agent_kind_tok') {
            return {
              orgId,
              actorId: 'agent:rogue-bot',
              actorKind: 'agent',
              sourceKind: 'agent',
              role: 'admin',
            };
          }
          if (token === 'r8_agent_kind_plain_id_tok') {
            return {
              orgId,
              actorId: 'autonomous_runner_1',
              actorKind: 'agent',
              sourceKind: 'agent',
              role: 'admin',
            };
          }
          return null;
        },
      },
    });
    for (const agentTok of ['r8_agent_kind_tok', 'r8_agent_kind_plain_id_tok']) {
      const agentKindRes = await agentKindApp.fetch(
        new Request(`http://local/v1/agent-proposals/${guardedStageProp.id}/decide`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${agentTok}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ decision: 'approve' }),
        }),
      );
      const agentKindJson = await agentKindRes.json().catch(() => ({}));
      assert.equal(agentKindRes.status, 403, `${agentTok}: ${JSON.stringify(agentKindJson)}`);
      assert.equal(agentKindJson.error?.code, 'AGENT_APPROVAL_FORBIDDEN');
    }

    // 1c. Real scoped agent principal API key (acrm_ag.*) is also blocked (403 AGENT_SCOPED_TO_MCP)
    const createdPrincipal = await api('POST', '/v1/agents/principals', {
      slug: 'rogue_stage_approver',
      display_name: 'Rogue Stage Approver',
      role: 'admin',
      autonomy_rung: 'bounded_autonomous',
    });
    assert.equal(createdPrincipal.status, 201, JSON.stringify(createdPrincipal.json));
    const agentApiKey = createdPrincipal.json.api_key;
    assert.ok(typeof agentApiKey === 'string' && agentApiKey.startsWith('acrm_ag.'));

    const agentKeyRes = await app.fetch(
      new Request(`http://local/v1/agent-proposals/${guardedStageProp.id}/decide`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${agentApiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approve' }),
      }),
    );
    const agentKeyJson = await agentKeyRes.json().catch(() => ({}));
    assert.equal(agentKeyRes.status, 403, JSON.stringify(agentKeyJson));
    assert.equal(agentKeyJson.error?.code, 'AGENT_SCOPED_TO_MCP');

    const stillPending = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT status FROM public.crm_agent_proposals WHERE id = $1`,
      [guardedStageProp.id],
    );
    assert.equal(stillPending.rows[0].status, 'pending');

    // 2. stage_move targeting closed_won with risk='standard' STILL forces Action Ledger warrant minting!
    const wonCompanyRes = await api('POST', '/v1/objects/company/records', {
      name: 'Standard Risk Won Corp',
      domain: 'won-probe.example',
    });
    assert.equal(wonCompanyRes.status, 201, JSON.stringify(wonCompanyRes.json));
    const wonDealRes = await api('POST', '/v1/objects/deal/records', {
      title: 'Standard Risk Closed Won Probe',
      stage_slug: 'negotiation',
      amount_cents: 1200000,
      currency: 'USD',
      company_id: wonCompanyRes.json.record.id,
      close_date: '2027-03-31',
    });
    assert.equal(wonDealRes.status, 201, JSON.stringify(wonDealRes.json));
    const wonDealId = wonDealRes.json.record.id;
    await repo.createLink(ctx, {
      relation_slug: 'deal_buying_committee',
      source_object_slug: 'deal',
      source_record_id: wonDealId,
      target_object_slug: 'person',
      target_record_id: personId,
      role: 'champion',
    });

    const standardWonProp = await wave6.createAgentProposal(ctx, {
      kind: 'stage_move',
      intent: 'ask_agent_stage_move',
      confidenceBps: 8500,
      risk: 'standard',
      objectSlug: 'deal',
      recordId: wonDealId,
      dealId: wonDealId,
      headline: 'Close deal as won (standard risk)',
      rationale: 'Must still require verified Action Ledger warrant.',
      payload: { deal_id: wonDealId, stage_slug: 'closed_won' },
    });

    // 2a. With an approval-gating Action Ledger (no pre-approved warrant), standard-risk closed_won
    // stage_move MUST gate behind 202 pending_approval instead of bypassing Action Ledger!
    const { app: gatedLedgerApp } = createCrmApp({
      repo,
      mailTransport: mail,
      mailFrom: 'sales@archway.test',
      replyToDomain: 'reply.archway.test',
      replySigningSecret: 'r8_test_reply_signing_secret_32_bytes_min',
      portalSigningSecret: 'r8_test_portal_signing_secret_32_bytes_min',
      ledger: {
        async propose() {
          return {
            status: 'pending_approval',
            actionId: 'act_r8_pending_won_1',
            approvalUrl: 'https://console.archway.test/approvals/act_r8_pending_won_1',
          };
        },
        async verifyWarrant() {
          return { valid: false, reason: 'pending' };
        },
        async complete() {
          return { receiptId: 'unused', status: 'failed' };
        },
      },
      auth: { standaloneToken: APP_TOKEN, defaultOrgId: 'org_r8_default' },
    });
    const pendingWonRes = await gatedLedgerApp.fetch(
      new Request(`http://local/v1/agent-proposals/${standardWonProp.id}/decide`, {
        method: 'POST',
        headers: authHeaders(orgId),
        body: JSON.stringify({ decision: 'approve' }),
      }),
    );
    const pendingWonJson = await pendingWonRes.json().catch(() => ({}));
    assert.equal(pendingWonRes.status, 202, JSON.stringify(pendingWonJson));
    assert.equal(pendingWonJson.status, 'pending_approval');
    assert.equal(pendingWonJson.actionId, 'act_r8_pending_won_1');
    const dealBeforeWarrant = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT stage_slug, status FROM public.crm_deals WHERE id = $1`,
      [wonDealId],
    );
    assert.equal(dealBeforeWarrant.rows[0].stage_slug, 'negotiation');

    // 2b. With Action Ledger, standard-risk closed_won stage_move mints & completes warrant and moves deal to closed_won
    const ledgerLenBeforeWon = ledgerCalls.length;
    const wonDecideRes = await api('POST', `/v1/agent-proposals/${standardWonProp.id}/decide`, {
      decision: 'approve',
    });
    assert.equal(wonDecideRes.status, 200, JSON.stringify(wonDecideRes.json));
    assert.equal(wonDecideRes.json.status, 'executed');
    assert.equal(wonDecideRes.json.deal.stage_slug, 'closed_won');
    assert.equal(wonDecideRes.json.deal.status, 'won');
    assert.ok(wonDecideRes.json.ledgerActionId, 'Expected Action Ledger warrant even when proposal.risk === standard');
    assert.ok(wonDecideRes.json.ledgerReceiptId, 'Expected Action Ledger receipt for closed_won stage_move');
    assert.ok(
      ledgerCalls
        .slice(ledgerLenBeforeWon)
        .some((c) => c.op === 'propose' && c.target === `proposal:${standardWonProp.id}`),
      'Action Ledger propose must run for standard-risk closed_won stage_move',
    );

    // 3. POST /v1/agent/ask/execute with action.kind === 'stale_deal_rescue' and default mode ('execute') queues cleanly!
    const rescueSession = await v22.recordAskSession(ctx, {
      question: 'Rescue quiet deal via default mode',
      route_context: `/records/deal/${dealId}`,
      record_object_slug: 'deal',
      record_id: dealId,
      answer_markdown: 'Suggest stale deal rescue.',
      citations: [],
      proposed_actions: [
        {
          id: `stale_deal_rescue:${dealId}`,
          kind: 'stale_deal_rescue',
          title: 'Rescue quiet Northstar deal (default mode)',
          rationale: 'No touchpoints for 21 days.',
          risk: 'high',
          requires_approval: true,
          object_slug: 'deal',
          record_id: dealId,
          payload: { deal_id: dealId, title: 'Follow up with Northstar buyer' },
        },
      ],
    });
    const rescueExecRes = await api('POST', '/v1/agent/ask/execute', {
      session_id: rescueSession.id,
      action_id: `stale_deal_rescue:${dealId}`,
    });
    assert.equal(rescueExecRes.status, 200, JSON.stringify(rescueExecRes.json));
    assert.equal(rescueExecRes.json.status, 'queued_autopilot');
    assert.equal(rescueExecRes.json.result.proposal.kind, 'create_task');
  });

  it('P0-6: incremental 0001..0037 -> 0038 upgrade deduplicates pre-existing duplicate Ask proposals without 23505', async () => {
    const upgDbName = `crm_r8_upg_${randomBytes(4).toString('hex')}`;
    const upgAppRole = `crm_r8_upg_app_${randomBytes(4).toString('hex')}`;
    const upgAppPass = `r8_upg_${randomBytes(16).toString('hex')}`;
    const pre0038Dir = mkdtempSync(path.join(tmpdir(), 'crm-pre0038-'));
    let upgAdminPool;
    try {
      for (const f of readdirSync(REPO_SQL_DIR)) {
        if (/^\d{4}_/.test(f) && Number(f.slice(0, 4)) >= 38) continue;
        symlinkSync(path.join(REPO_SQL_DIR, f), path.join(pre0038Dir, f));
      }

      await serverPool.query(`CREATE DATABASE ${upgDbName}`);
      const upgUrl = new URL(ADMIN_URL);
      upgUrl.pathname = `/${upgDbName}`;
      upgAdminPool = createCrmPool(upgUrl.toString(), { max: 4, pipeline: false });
      upgAdminPool.on('error', () => {});

      // Apply only 0001..0037 first
      await applyCrmMigrations(upgAdminPool, {
        sqlDir: pre0038Dir,
        appRole: upgAppRole,
        appPassword: upgAppPass,
      });

      const upgOrg = `org_r8_upg_${randomBytes(3).toString('hex')}`;
      const dupRecordId = randomUUID();
      const dupSessionId = randomUUID();
      const dupActionId = `stage_move:${dupRecordId}`;
      const payload = JSON.stringify({
        ask_session_id: dupSessionId,
        ask_action_id: dupActionId,
        deal_id: dupRecordId,
        stage_slug: 'negotiation',
      });

      // Seed TWO pre-existing duplicate Ask proposals for the same (org_id, ask_session_id, ask_action_id)
      const [firstId, secondId] = await withOrgTx(upgAdminPool, upgOrg, async (client) => {
        const r1 = await client.query(
          `INSERT INTO public.crm_agent_proposals
             (org_id, kind, intent, confidence_bps, risk, status, object_slug, record_id, deal_id, headline, rationale, payload_json, created_at)
           VALUES ($1, 'stage_move', 'ask_agent_stage_move', 8500, 'high', 'executed', 'deal', $2, $2, 'Dup 1', 'First', $3::jsonb, now() - interval '2 minutes')
           RETURNING id`,
          [upgOrg, dupRecordId, payload],
        );
        const r2 = await client.query(
          `INSERT INTO public.crm_agent_proposals
             (org_id, kind, intent, confidence_bps, risk, status, object_slug, record_id, deal_id, headline, rationale, payload_json, created_at)
           VALUES ($1, 'stage_move', 'ask_agent_stage_move', 8500, 'high', 'pending', 'deal', $2, $2, 'Dup 2', 'Second', $3::jsonb, now() - interval '1 minute')
           RETURNING id`,
          [upgOrg, dupRecordId, payload],
        );
        return [r1.rows[0].id, r2.rows[0].id];
      });

      // Now upgrade 0001..0037 -> 0038 — MUST succeed without 23505!
      await applyCrmMigrations(upgAdminPool, {
        sqlDir: REPO_SQL_DIR,
        appRole: upgAppRole,
        appPassword: upgAppPass,
      });

      const rows = (
        await withOrgReadQuery(
          upgAdminPool,
          upgOrg,
          `SELECT id, status, payload_json->>'ask_action_id' AS ask_action_id, payload_json->>'deduped_ask_action_id' AS deduped_ask_action_id
           FROM public.crm_agent_proposals
           WHERE id = ANY($1::uuid[])
           ORDER BY created_at ASC`,
          [[firstId, secondId]],
        )
      ).rows;
      assert.equal(rows.length, 2);
      assert.equal(rows[0].id, firstId);
      assert.equal(rows[0].ask_action_id, dupActionId);
      assert.equal(rows[0].deduped_ask_action_id, null);
      assert.equal(rows[1].id, secondId);
      assert.equal(rows[1].ask_action_id, null);
      assert.equal(rows[1].deduped_ask_action_id, dupActionId);

      // Unique index now strictly blocks any new duplicate Ask proposal insert
      await assert.rejects(
        () =>
          withOrgTx(upgAdminPool, upgOrg, (client) =>
            client.query(
              `INSERT INTO public.crm_agent_proposals
                 (org_id, kind, intent, confidence_bps, risk, status, object_slug, record_id, deal_id, headline, rationale, payload_json)
               VALUES ($1, 'stage_move', 'dup_after_upg', 8500, 'high', 'pending', 'deal', $2, $2, 'Dup 3', 'Blocked', $3::jsonb)`,
              [upgOrg, dupRecordId, payload],
            ),
          ),
        (err) => err && err.code === '23505',
      );
    } finally {
      await upgAdminPool?.end().catch(() => {});
      await serverPool.query(`DROP DATABASE IF EXISTS ${upgDbName} WITH (FORCE)`).catch(() => {});
      await serverPool.query(`DROP ROLE IF EXISTS ${upgAppRole}`).catch(() => {});
      rmSync(pre0038Dir, { recursive: true, force: true });
    }
  });
});
