import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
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
import { GmailWorkspaceAdapter, SandboxMailTransport } from '@archwayai/crm-mail';
import { advanceRepCadenceStep, enrollRepCadence, runOrgMailboxSyncSweep } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';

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
    await serverPool.query(`CREATE DATABASE ${dbName}`);

    const adminDbUrl = new URL(ADMIN_URL);
    adminDbUrl.pathname = `/${dbName}`;
    adminPool = createCrmPool(adminDbUrl.toString(), { max: 4, pipeline: false });
    await applyCrmMigrations(adminPool, { appRole, appPassword: appPass });

    const appDbUrl = new URL(adminDbUrl.toString());
    appDbUrl.username = appRole;
    appDbUrl.password = appPass;
    appPool = createCrmPool(appDbUrl.toString(), { max: 8, pipeline: false });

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

  it('P0-4: Gmail subject_and_metadata reply pauses cadence + queues opt_out_compliance review; full_content curly-apostrophe opt-out suppresses contact & blocks re-enrollment into another cadence', async () => {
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

    // 1. Active cadence paused fail-safe with metadata_only_reply_requires_review!
    const pausedRunRow = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT status, stopped_reason FROM public.crm_cadence_runs WHERE id = $1`,
      [cadenceRunMeta.id],
    );
    assert.equal(pausedRunRow.rows[0].status, 'paused');
    assert.equal(pausedRunRow.rows[0].stopped_reason, 'metadata_only_reply_requires_review');

    // 2. opt_out_compliance human-review proposal queued!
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

    // 3. Distinct observability event emitted!
    assert.ok(
      emittedEvents.some(
        (e) =>
          e.eventName === 'crm_inbound_reply_metadata_review_required' &&
          e.props.from_email === 'casey.meta@example.test' &&
          e.props.reason === 'metadata_only_reply_requires_review',
      ),
      'Expected crm_inbound_reply_metadata_review_required event',
    );

    // 4. Attempting to advance the paused cadence sends ZERO automated emails!
    const advPaused = await advanceRepCadenceStep(
      { pool: appPool, repo, phase2, adapters: { gmail: gmailMetaAdapter }, resolveConnectToken: async () => 'tok_gmail_meta' },
      ctx,
      String(cadenceRunMeta.id),
    );
    assert.equal(advPaused.outcome, 'noop');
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
  });
});
