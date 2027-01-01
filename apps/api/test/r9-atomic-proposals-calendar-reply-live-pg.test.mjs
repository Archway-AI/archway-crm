import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmBuyerEffectOutboxRepository,
  CrmPhase2Repository,
  CrmRepository,
  CrmWave6Repository,
  enqueueBuyerEffectTx,
  withOrgReadQuery,
  withOrgTx,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import {
  computeDeterministicGoogleCalendarEventId,
  GoogleCalendarAdapter,
  verifySignedBccAddress,
  verifySignedRecordReplyTo,
} from '@archwayai/crm-mail';
import { createBuyerEffectDispatcher, createCrmApp } from '../dist/index.js';
import { executeApprovedProposal } from '../dist/proposal-executor.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const COMPOSE_FILE = path.join(ROOT, 'deploy', 'docker-compose.prod.yml');

function createAutoApprovingLedger({ failComplete = false } = {}) {
  const calls = [];
  let seq = 0;
  return {
    calls,
    async propose(req) {
      seq += 1;
      const actionId = `act_r9_${seq}`;
      const warrantToken = `war_v1_r9_${seq}`;
      calls.push({ op: 'propose', actionId, req });
      return { status: 'approved', actionId, warrantToken };
    },
    async verifyWarrant(token) {
      const matched = calls.find((c) => c.op === 'propose' && `war_v1_r9_${c.actionId.slice(7)}` === token);
      if (!matched) return { valid: false, reason: 'unknown_warrant' };
      return { valid: true, actionId: matched.actionId, warrantToken: token };
    },
    async complete(actionId, _token, outcome, targetId) {
      calls.push({ op: 'complete', actionId, outcome, targetId });
      if (failComplete && outcome === 'succeeded') {
        throw new Error('SIMULATED_LEDGER_TIMEOUT');
      }
      return { receiptId: `rec_r9_${calls.length}`, status: outcome };
    },
  };
}

function createStubMailTransport(provider = 'resend') {
  const sent = [];
  let seq = 0;
  return {
    provider,
    supportsProviderIdempotency: true,
    sent,
    async send(msg) {
      seq += 1;
      const messageId = `${provider}_r9_${seq}`;
      sent.push({ ...msg, messageId });
      return { provider, messageId, replyTo: msg.replyTo ?? null };
    },
  };
}

describe('R9 P1-5 Compose contract: CRM_MAIL_REPLY_TO_DOMAIN defaults empty (never inbound.example.com)', () => {
  it('renders empty CRM_MAIL_REPLY_TO_DOMAIN by default and forwards operator domain when set', () => {
    const baseEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      POSTGRES_ADMIN_PASSWORD: 'fixture_admin_password_32_bytes_min',
      CRM_APP_PASSWORD: 'fixture_app_password_32_bytes_min_ok',
      ARCHWAY_CRM_TOKEN: 'fixture_crm_token_32_bytes_min_value',
      CRM_REPLY_SIGNING_SECRET: 'fixture_reply_secret_32_bytes_minimum',
      CRM_PORTAL_SIGNING_SECRET: 'fixture_portal_secret_32_bytes_min_ok',
    };

    const defaultCfg = JSON.parse(
      execFileSync(
        'docker',
        ['compose', '--env-file', '/dev/null', '-f', COMPOSE_FILE, 'config', '--format', 'json'],
        { cwd: ROOT, encoding: 'utf8', env: baseEnv },
      ),
    );
    assert.equal(
      defaultCfg.services['crm-api'].environment.CRM_MAIL_REPLY_TO_DOMAIN,
      '',
      'docker-compose.prod.yml must leave CRM_MAIL_REPLY_TO_DOMAIN empty by default instead of inbound.example.com',
    );

    const configuredCfg = JSON.parse(
      execFileSync(
        'docker',
        ['compose', '--env-file', '/dev/null', '-f', COMPOSE_FILE, 'config', '--format', 'json'],
        {
          cwd: ROOT,
          encoding: 'utf8',
          env: { ...baseEnv, CRM_MAIL_REPLY_TO_DOMAIN: 'inbound.acme-crm.com' },
        },
      ),
    );
    assert.equal(
      configuredCfg.services['crm-api'].environment.CRM_MAIL_REPLY_TO_DOMAIN,
      'inbound.acme-crm.com',
    );
  });
});

describe('R9 P1-3, P1-4, P1-5 live PG18 behavioral verification', () => {
  if (!ADMIN_URL && !REQUIRE_PG) {
    it('skips live PG18 tests when CRM_TEST_DATABASE_URL is unset', () => {});
    return;
  }

  const ORG = `org_r9_w10c_${randomBytes(3).toString('hex')}`;
  const TOKEN = `tok_r9_w10c_${randomBytes(16).toString('hex')}`;
  const REPLY_SECRET = 'r9_w10c_reply_secret_32_bytes_minimum';
  const PORTAL_SECRET = 'r9_w10c_portal_secret_32_bytes_minimum';
  const MAIL_FROM = 'sales@acme-founder.com';

  let scratch;
  let serverPool;
  let adminPool;
  let appPool;
  let repo;
  let wave6;
  let outbox;
  let phase2;
  let companyId;
  let personId;
  let buyerPersonId;
  let dealId;
  const createdEvents = [];
  const makeEvents = () => {
    const ev = new FixtureEvents();
    createdEvents.push(ev);
    return ev;
  };

  const ctx = {
    orgId: ORG,
    actorId: 'usr_founder',
    actorKind: 'person',
    sourceKind: 'api',
    role: 'admin',
  };

  async function callApp(app, method, routePath, body) {
    const res = await app.request(routePath, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'x-archway-org-id': ORG,
        'x-archway-actor-id': 'usr_founder',
        'x-archway-role': 'admin',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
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
    scratch = `crm_r9_w10c_${suffix}`;
    const appPassword = `app_r9_${randomBytes(10).toString('hex')}`;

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
    wave6 = new CrmWave6Repository(appPool);
    outbox = new CrmBuyerEffectOutboxRepository(appPool);
    phase2 = new CrmPhase2Repository(appPool, repo);

    const bootstrapApp = createCrmApp({
      repo,
      mail: createStubMailTransport('resend'),
      events: makeEvents(),
      ledger: createAutoApprovingLedger(),
      mailFrom: MAIL_FROM,
      replyToDomain: null,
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
      name: 'Acme Buyer Corp',
      domain_norm: 'acmebuyer.io',
    });
    assert.equal(coRes.status, 201, JSON.stringify(coRes.json));
    companyId = coRes.json.record.id;

    const personRes = await callApp(bootstrapApp, 'POST', '/v1/objects/person/records', {
      first_name: 'Jordan',
      last_name: 'Lee',
      primary_email_norm: 'jordan@acmebuyer.io',
      company_id: companyId,
      consent_state: 'granted',
    });
    assert.equal(personRes.status, 201, JSON.stringify(personRes.json));
    personId = personRes.json.record.id;

    const buyerRes = await callApp(bootstrapApp, 'POST', '/v1/objects/person/records', {
      first_name: 'Priya',
      last_name: 'Patel',
      primary_email_norm: 'priya@acmebuyer.io',
      company_id: companyId,
      consent_state: 'granted',
    });
    assert.equal(buyerRes.status, 201, JSON.stringify(buyerRes.json));
    buyerPersonId = buyerRes.json.record.id;

    const dealRes = await callApp(bootstrapApp, 'POST', '/v1/objects/deal/records', {
      title: 'Acme Platform Expansion',
      pipeline_slug: 'sales',
      stage_slug: 'discovery',
      amount_cents: 4_800_000,
      currency: 'USD',
      close_date: '2027-06-30',
      company_id: companyId,
      primary_person_id: personId,
    });
    assert.equal(dealRes.status, 201, JSON.stringify(dealRes.json));
    dealId = dealRes.json.record.id;

    await repo.createLink(ctx, {
      relation_slug: 'deal_buying_committee',
      source_object_slug: 'deal',
      source_record_id: dealId,
      target_object_slug: 'person',
      target_record_id: personId,
      role: 'champion',
    });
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

  it('P1-3: rolls back BOTH task mutation and proposal status on crash after createTask inside atomic TX, then retry succeeds with exact 1 task', async () => {
    const uniqueTitle = `Atomic rollback task ${randomBytes(4).toString('hex')}`;
    const prop = await wave6.createAgentProposal(ctx, {
      kind: 'create_task',
      intent: 'ask_agent_create_task',
      confidenceBps: 9000,
      risk: 'standard',
      objectSlug: 'deal',
      recordId: dealId,
      dealId,
      headline: uniqueTitle,
      rationale: 'Verify atomic single-TX rollback on crash.',
      payload: { object_slug: 'deal', record_id: dealId, title: uniqueTitle, priority: 'high' },
    });

    let shouldCrashAfterTask = true;
    const crashingRepo = Object.create(repo);
    crashingRepo.createTask = async (actorArg, inputArg) => {
      const created = await repo.createTask(actorArg, inputArg);
      if (shouldCrashAfterTask) {
        shouldCrashAfterTask = false;
        throw new Error('SIMULATED_CRASH_RIGHT_AFTER_CREATE_TASK');
      }
      return created;
    };

    const app = createCrmApp({
      repo: crashingRepo,
      mail: createStubMailTransport('resend'),
      events: makeEvents(),
      ledger: createAutoApprovingLedger(),
      mailFrom: MAIL_FROM,
      replyToDomain: null,
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    }).app;

    // 1. Fault right after createTask inserts inside TX -> entire PG TX rolls back!
    const crashed = await callApp(app, 'POST', `/v1/agent-proposals/${prop.id}/decide`, { decision: 'approve' });
    assert.equal(crashed.status, 500, JSON.stringify(crashed.json));

    const tasksAfterCrash = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT count(*)::int AS n FROM public.crm_tasks WHERE title = $1`,
      [uniqueTitle],
    );
    assert.equal(tasksAfterCrash.rows[0].n, 0, 'PostgreSQL MUST roll back the task when proposal TX aborts');

    const propAfterCrash = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT status, payload_json->>'execution_effect' AS execution_effect FROM public.crm_agent_proposals WHERE id = $1`,
      [prop.id],
    );
    assert.equal(propAfterCrash.rows[0].status, 'pending', 'Proposal MUST remain pending after crash rollback');
    assert.equal(propAfterCrash.rows[0].execution_effect, null);

    // 2. Retry succeeds cleanly with exact 1 task and execution_effect durably stored
    const retried = await callApp(app, 'POST', `/v1/agent-proposals/${prop.id}/decide`, { decision: 'approve' });
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    assert.equal(retried.json.status, 'executed');
    assert.equal(retried.json.effect.type, 'create_task');

    const tasksAfterRetry = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT id, title FROM public.crm_tasks WHERE title = $1`,
      [uniqueTitle],
    );
    assert.equal(tasksAfterRetry.rows.length, 1, 'Retry MUST create exact 1 task');

    const propAfterRetry = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT status, payload_json FROM public.crm_agent_proposals WHERE id = $1`,
      [prop.id],
    );
    assert.equal(propAfterRetry.rows[0].status, 'executed');
    assert.equal(propAfterRetry.rows[0].payload_json.execution_effect.task_id, tasksAfterRetry.rows[0].id);
  });

  it('P1-3: rolls back stage_move + executed update when fault triggers immediately before COMMIT, with zero phantom events', async () => {
    const stageProp = await wave6.createAgentProposal(ctx, {
      kind: 'stage_move',
      intent: 'ask_agent_stage_move',
      confidenceBps: 9000,
      risk: 'standard',
      objectSlug: 'deal',
      recordId: dealId,
      dealId,
      headline: 'Move Acme Platform Expansion to proposal',
      rationale: 'Buyer requested formal pricing.',
      payload: { deal_id: dealId, stage_slug: 'proposal' },
    });

    const emittedEvents = [];
    let crashBeforeCommit = true;
    const deps = {
      repo,
      wave6,
      mailTransport: createStubMailTransport('resend'),
      mailFrom: MAIL_FROM,
      replyToDomain: null,
      replySigningSecret: REPLY_SECRET,
      resolveActorPolicy: async () => ({}),
      emitEvent: async (_orgId, eventName, properties) => {
        emittedEvents.push({ eventName, properties });
      },
      beforeInternalCommit: async () => {
        if (crashBeforeCommit) {
          crashBeforeCommit = false;
          throw new Error('SIMULATED_CRASH_BEFORE_PG_COMMIT');
        }
      },
    };

    const approval = { kind: 'stage_move', dealId, stageSlug: 'proposal' };
    await assert.rejects(
      () =>
        executeApprovedProposal(deps, ctx, stageProp, approval, {
          proposalId: String(stageProp.id),
          ledgerActionId: null,
          hasApprovalWarrant: false,
          completeLedger: async () => null,
        }),
      /SIMULATED_CRASH_BEFORE_PG_COMMIT/,
    );

    const dealAfterCrash = await repo.getRecord(ctx, 'deal', dealId);
    assert.equal(dealAfterCrash.record.stage_slug, 'discovery', 'Deal stage MUST roll back on pre-commit crash');
    assert.equal(emittedEvents.length, 0, 'Must emit zero stage-changed events on rolled-back TX');

    const propAfterCrash = await wave6.getAgentProposal(ctx, String(stageProp.id));
    assert.equal(propAfterCrash.status, 'pending', 'Proposal MUST remain pending on pre-commit crash');

    // Retry commits atomically and emits exactly 1 event post-commit
    const ok = await executeApprovedProposal(deps, ctx, stageProp, approval, {
      proposalId: String(stageProp.id),
      ledgerActionId: null,
      hasApprovalWarrant: false,
      completeLedger: async () => null,
    });
    assert.equal(ok.proposal.status, 'executed');
    assert.equal(ok.proposal.payload_json.execution_effect.stage_slug, 'proposal');
    assert.equal(emittedEvents.length, 1);
    assert.equal(emittedEvents[0].eventName, 'crm_deal_stage_changed');

    const dealAfterRetry = await repo.getRecord(ctx, 'deal', dealId);
    assert.equal(dealAfterRetry.record.stage_slug, 'proposal');
  });

  it('P1-3: executes log_note, buying_committee_add, and warrant-gated closed_won stage_move atomically; post-commit ledger failure keeps status=executed and prevents replay duplication', async () => {
    const ledger = createAutoApprovingLedger({ failComplete: true });
    const app = createCrmApp({
      repo,
      mail: createStubMailTransport('resend'),
      events: makeEvents(),
      ledger,
      mailFrom: MAIL_FROM,
      replyToDomain: null,
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    }).app;

    // 1. log_note
    const noteProp = await wave6.createAgentProposal(ctx, {
      kind: 'log_note',
      intent: 'ask_agent_log_note',
      confidenceBps: 8800,
      risk: 'standard',
      objectSlug: 'deal',
      recordId: dealId,
      dealId,
      headline: 'Security review completed',
      rationale: 'SOC 2 report accepted by buyer security team.',
      payload: {
        object_slug: 'deal',
        record_id: dealId,
        summary: 'Security review completed',
        body_text: 'SOC 2 report accepted by buyer security team.',
      },
    });
    const noteRes = await callApp(app, 'POST', `/v1/agent-proposals/${noteProp.id}/decide`, { decision: 'approve' });
    assert.equal(noteRes.status, 200, JSON.stringify(noteRes.json));
    assert.equal(noteRes.json.status, 'executed');
    assert.ok(noteRes.json.proposal.payload_json.execution_effect.activity_id);

    // 2. buying_committee_add
    const bcProp = await wave6.createAgentProposal(ctx, {
      kind: 'buying_committee_add',
      intent: 'ask_agent_buying_committee_add',
      confidenceBps: 9100,
      risk: 'standard',
      objectSlug: 'deal',
      recordId: dealId,
      dealId,
      personId: buyerPersonId,
      headline: 'Add Priya Patel to buying committee',
      rationale: 'Confirmed economic buyer.',
      payload: { deal_id: dealId, person_id: buyerPersonId, role: 'economic_buyer' },
    });
    const bcRes = await callApp(app, 'POST', `/v1/agent-proposals/${bcProp.id}/decide`, { decision: 'approve' });
    assert.equal(bcRes.status, 200, JSON.stringify(bcRes.json));
    assert.equal(bcRes.json.status, 'executed');
    assert.ok(bcRes.json.proposal.payload_json.execution_effect.link_id);

    // 3. Warrant-gated closed_won stage_move where ledger.complete('succeeded') fails post-commit
    const wonProp = await wave6.createAgentProposal(ctx, {
      kind: 'stage_move',
      intent: 'ask_agent_stage_move',
      confidenceBps: 9500,
      risk: 'high',
      objectSlug: 'deal',
      recordId: dealId,
      dealId,
      headline: 'Close deal as won',
      rationale: 'Signed order form received.',
      payload: { deal_id: dealId, stage_slug: 'closed_won' },
    });
    const wonRes = await callApp(app, 'POST', `/v1/agent-proposals/${wonProp.id}/decide`, { decision: 'approve' });
    assert.equal(wonRes.status, 200, JSON.stringify(wonRes.json));
    assert.equal(wonRes.json.status, 'executed');
    assert.equal(wonRes.json.ledger_receipt_pending, true);
    assert.equal(wonRes.json.ledgerReceiptId, null);

    const wonStored = await wave6.getAgentProposal(ctx, String(wonProp.id));
    assert.equal(wonStored.status, 'executed');
    assert.equal(wonStored.payload_json.execution_effect.stage_slug, 'closed_won');
    assert.equal(wonStored.payload_json.ledger_receipt_pending, true);

    const dealWon = await repo.getRecord(ctx, 'deal', dealId);
    assert.equal(dealWon.record.stage_slug, 'closed_won');

    // Replay MUST return 409 PROPOSAL_ALREADY_DECIDED (never duplicate/re-run committed effect)
    const replay = await callApp(app, 'POST', `/v1/agent-proposals/${wonProp.id}/decide`, { decision: 'approve' });
    assert.equal(replay.status, 409);
    assert.equal(replay.json.error.code, 'PROPOSAL_ALREADY_DECIDED');
  });

  it('P1-3: surfaces stale executing external proposals and reconciles them idempotently without disturbing active in-flight work', async () => {
    const staleProp = await wave6.createAgentProposal(ctx, {
      kind: 'reply_response',
      intent: 'pricing_question',
      confidenceBps: 8500,
      risk: 'standard',
      objectSlug: 'deal',
      recordId: dealId,
      dealId,
      personId,
      headline: 'Stale reply execution',
      rationale: 'Simulated crash mid-send.',
      draftReplySubject: 'Re: Pricing',
      draftReplyText: 'Attached details.',
      payload: { from_email: 'jordan@acmebuyer.io' },
    });
    const freshProp = await wave6.createAgentProposal(ctx, {
      kind: 'reply_response',
      intent: 'pricing_question',
      confidenceBps: 8500,
      risk: 'standard',
      objectSlug: 'deal',
      recordId: dealId,
      dealId,
      personId,
      headline: 'Active in-flight reply execution',
      rationale: 'Active send.',
      draftReplySubject: 'Re: Pricing 2',
      draftReplyText: 'Details.',
      payload: { from_email: 'jordan@acmebuyer.io' },
    });

    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await withOrgWriteQuery(
      appPool,
      ORG,
      `UPDATE public.crm_agent_proposals
       SET status = 'executing',
           ledger_action_id = 'act_stale_1',
           payload_json = payload_json || jsonb_build_object('execution_started_at', $2::text),
           updated_at = $2::timestamptz
       WHERE id = $1`,
      [staleProp.id, tenMinutesAgo],
    );
    await withOrgWriteQuery(
      appPool,
      ORG,
      `UPDATE public.crm_agent_proposals
       SET status = 'executing',
           ledger_action_id = 'act_fresh_1',
           payload_json = payload_json || jsonb_build_object('execution_started_at', now()::text),
           updated_at = now()
       WHERE id = $1`,
      [freshProp.id],
    );

    const staleList = await wave6.listStaleExecutingProposals(ctx);
    assert.equal(staleList.some((p) => p.proposal_id === staleProp.id), true);
    assert.equal(staleList.some((p) => p.proposal_id === freshProp.id), false);

    await assert.rejects(
      () =>
        wave6.reconcileStaleExecutingProposal(ctx, String(freshProp.id), {
          reason: 'Should not touch active lease',
        }),
      (err) => err?.code === 'PROPOSAL_EXECUTION_IN_FLIGHT',
    );

    const reconciled = await wave6.reconcileStaleExecutingProposal(ctx, String(staleProp.id), {
      resolution: 'delivery_uncertain',
      reason: 'Worker crashed after claiming executing lease; provider reconciliation required',
    });
    assert.equal(reconciled.alreadyResolved, false);
    assert.equal(reconciled.proposal.status, 'delivery_uncertain');
    assert.equal(reconciled.proposal.payload_json.reconciled_from_stale_executing, true);

    const reconciledAgain = await wave6.reconcileStaleExecutingProposal(ctx, String(staleProp.id), {
      resolution: 'delivery_uncertain',
      reason: 'Repeat reconcile must be idempotent',
    });
    assert.equal(reconciledAgain.alreadyResolved, true);
    assert.equal(reconciledAgain.proposal.status, 'delivery_uncertain');
  });

  it('P1-4: buyer-outbox renews active leases, aborts stale batch items before external calendar calls, and deduplicates concurrent Google Calendar deliveries via deterministic id + 409 reconcile', async () => {
    const bookingId = `01944444-5555-7000-8000-${randomBytes(6).toString('hex')}`;
    const effectKey = `booking_create:${bookingId}`;
    await withOrgTx(appPool, ORG, (client) =>
      enqueueBuyerEffectTx(client, {
        orgId: ORG,
        effectKey,
        kind: 'booking_created',
        payload: {
          booking_id: bookingId,
          host_owner_id: 'usr_founder',
          person_id: personId,
          company_id: companyId,
          guest_name: 'Jordan Lee',
          guest_email: 'jordan@acmebuyer.io',
          company_name: 'Acme Buyer Corp',
          slot_start_at: '2027-04-01T16:00:00Z',
          slot_end_at: '2027-04-01T16:30:00Z',
          duration_minutes: 30,
          timezone: 'UTC',
          notes: 'Renewal sync',
        },
      }),
    );

    // 1. renewLease extends active lease and rejects stolen lease
    const claimed1 = await outbox.claimByKey(ORG, effectKey, { leaseSeconds: 30 });
    assert.ok(claimed1?.lease_id);
    const renewed = await outbox.renewLease(ORG, effectKey, claimed1.lease_id, { leaseSeconds: 120 });
    assert.ok(renewed);
    assert.ok(new Date(renewed.next_attempt_at).getTime() > Date.now() + 90_000);

    // Simulate lease expiry and reclaim by worker 2
    await withOrgWriteQuery(
      appPool,
      ORG,
      `UPDATE public.crm_buyer_effect_outbox SET next_attempt_at = now() - interval '1 second' WHERE effect_key = $1`,
      [effectKey],
    );
    const claimed2 = await outbox.claimByKey(ORG, effectKey, { leaseSeconds: 60 });
    assert.ok(claimed2?.lease_id && claimed2.lease_id !== claimed1.lease_id);
    assert.equal(await outbox.renewLease(ORG, effectKey, claimed1.lease_id), null);

    // 2. Two concurrent mocked Google Calendar deliveries for the same booking converge to ONE event
    const expectedEventId = computeDeterministicGoogleCalendarEventId(ORG, bookingId);
    const eventsById = new Map();
    let listCount = 0;
    let releaseBarrier;
    const barrier = new Promise((resolve) => {
      releaseBarrier = resolve;
    });

    const gcal = new GoogleCalendarAdapter({
      baseUrl: 'https://gcal.r9.pg.test/calendar/v3',
      fetch: async (url, init) => {
        const u = String(url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'GET' && u.includes('privateExtendedProperty=')) {
          listCount += 1;
          if (listCount === 2) releaseBarrier();
          await barrier;
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        }
        if (method === 'POST' && u.includes('/events?')) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          if (eventsById.has(body.id)) {
            return new Response(JSON.stringify({ error: { code: 409, message: 'already exists' } }), { status: 409 });
          }
          const created = {
            id: body.id,
            status: 'confirmed',
            htmlLink: `https://calendar.google.com/event?eid=${body.id}`,
            hangoutLink: 'https://meet.google.com/pg1-r9c-id1',
          };
          eventsById.set(body.id, created);
          return new Response(JSON.stringify(created), { status: 200 });
        }
        if (method === 'GET' && u.endsWith(`/events/${encodeURIComponent(expectedEventId)}`)) {
          return new Response(JSON.stringify(eventsById.get(expectedEventId)), { status: 200 });
        }
        return new Response('unexpected', { status: 404 });
      },
    });

    // Verify stale batch row is fenced by renewLease BEFORE calling calendar adapter
    let staleCalendarCalls = 0;
    const staleDispatcher = createBuyerEffectDispatcher({
      outbox: {
        ...outbox,
        claimDue: async () => [claimed1],
        renewLease: outbox.renewLease.bind(outbox),
        getByKey: outbox.getByKey.bind(outbox),
        recordStepReceipts: outbox.recordStepReceipts.bind(outbox),
        markCompleted: outbox.markCompleted.bind(outbox),
        markFailedAttempt: outbox.markFailedAttempt.bind(outbox),
      },
      phase2,
      oauthBroker: {
        createExternalCalendarEvent: async () => {
          staleCalendarCalls += 1;
          return null;
        },
      },
      mailTransport: createStubMailTransport('resend'),
      mailFrom: MAIL_FROM,
      events: makeEvents(),
      notifyOwner: async () => null,
    });
    const staleDrain = await staleDispatcher.drainBuyerEffectOutbox(ORG);
    assert.equal(staleDrain.claimed, 1);
    assert.equal(staleCalendarCalls, 0, 'Worker with expired/stolen lease must NOT call Google Calendar');

    // Concurrent provider delivery for the same booking creates ONLY 1 event
    const [calA, calB] = await Promise.all([
      gcal.createEvent(
        {
          orgId: ORG,
          bookingId,
          calendarEmail: 'founder@acme-founder.com',
          summary: 'Renewal sync',
          startAt: '2027-04-01T16:00:00Z',
          endAt: '2027-04-01T16:30:00Z',
          attendeeEmail: 'jordan@acmebuyer.io',
          attendeeName: 'Jordan Lee',
          createConferenceLink: true,
        },
        { accessToken: 'tok_gcal_pg' },
      ),
      gcal.createEvent(
        {
          orgId: ORG,
          bookingId,
          calendarEmail: 'founder@acme-founder.com',
          summary: 'Renewal sync',
          startAt: '2027-04-01T16:00:00Z',
          endAt: '2027-04-01T16:30:00Z',
          attendeeEmail: 'jordan@acmebuyer.io',
          attendeeName: 'Jordan Lee',
          createConferenceLink: true,
        },
        { accessToken: 'tok_gcal_pg' },
      ),
    ]);
    assert.equal(eventsById.size, 1);
    assert.equal(calA.externalEventId, expectedEventId);
    assert.equal(calB.externalEventId, expectedEventId);
    assert.equal(calA.meetingJoinUrl, calB.meetingJoinUrl);

    await outbox.markCompleted(ORG, effectKey, claimed2.lease_id);
  });

  it('P1-5: reply_response approval, send-email, and quote issuance fall back to monitored mailFrom when replyToDomain is unset/placeholder and sign when configured', async () => {
    for (const badDomain of [null, 'inbound.example.com', 'inbound.crm.archwayai.com']) {
      const mail = createStubMailTransport('resend');
      const app = createCrmApp({
        repo,
        mail,
        events: makeEvents(),
        ledger: createAutoApprovingLedger(),
        mailFrom: MAIL_FROM,
        replyToDomain: badDomain,
        replySigningSecret: REPLY_SECRET,
        portalSigningSecret: PORTAL_SECRET,
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
      }).app;

      // 1. Reply proposal decide
      const replyProp = await wave6.createAgentProposal(ctx, {
        kind: 'reply_response',
        intent: 'pricing_question',
        confidenceBps: 9000,
        risk: 'standard',
        objectSlug: 'deal',
        recordId: dealId,
        dealId,
        personId,
        headline: `Reply with domain=${String(badDomain)}`,
        rationale: 'Buyer asked for details.',
        draftReplySubject: 'Re: Pricing details',
        draftReplyText: 'Here are the details.',
        payload: { from_email: 'jordan@acmebuyer.io' },
      });
      const propRes = await callApp(app, 'POST', `/v1/agent-proposals/${replyProp.id}/decide`, {
        decision: 'approve',
      });
      assert.equal(propRes.status, 200, JSON.stringify(propRes.json));
      assert.equal(mail.sent.at(-1).replyTo, MAIL_FROM, `proposal reply with domain=${String(badDomain)}`);

      // 2. Direct record email send
      const sendRes = await callApp(app, 'POST', `/v1/objects/deal/records/${dealId}/compose-email`, {
        to_email: 'jordan@acmebuyer.io',
        subject: `Direct email ${String(badDomain)}`,
        text: 'Checking in.',
      });
      assert.equal(sendRes.status, 201, JSON.stringify(sendRes.json));
      assert.equal(mail.sent.at(-1).replyTo, MAIL_FROM, `compose-email with domain=${String(badDomain)}`);
      assert.equal(sendRes.json.replyTo, MAIL_FROM);

      // 3. Quote proposal issuance
      const quoteRes = await callApp(app, 'POST', `/v1/deals/${dealId}/quotes`, {
        title: `Quote with domain=${String(badDomain)}`,
        recipient_email: 'jordan@acmebuyer.io',
        currency: 'USD',
        line_items: [{ name: 'Platform Seat', quantity: 1, unit_price_cents: 100_000 }],
      });
      assert.equal(quoteRes.status, 201, JSON.stringify(quoteRes.json));
      const decideQuoteRes = await callApp(app, 'POST', `/v1/quotes/${quoteRes.json.quote.id}/decide`, {
        decision: 'approve',
        recipient_email: 'jordan@acmebuyer.io',
      });
      assert.equal(decideQuoteRes.status, 200, JSON.stringify(decideQuoteRes.json));
      assert.equal(mail.sent.at(-1).replyTo, MAIL_FROM, `quote decide with domain=${String(badDomain)}`);

      // 4. Mailbox BCC address is omitted when self-hosted without a configured inbound domain
      const mboxTag = badDomain ? badDomain.replace(/[^a-z0-9]/gi, '_') : 'null';
      const mboxCreateRes = await callApp(app, 'POST', '/v1/mailboxes', {
        email_address: `bcc-${mboxTag}@acme-founder.com`,
        provider: 'bcc',
        privacy_tier: 'metadata_only',
      });
      assert.equal(mboxCreateRes.status, 201, JSON.stringify(mboxCreateRes.json));
      assert.equal(
        mboxCreateRes.json.bcc_address,
        undefined,
        `POST /v1/mailboxes must omit bcc_address when domain=${String(badDomain)}`,
      );
      const mboxListRes = await callApp(app, 'GET', '/v1/mailboxes');
      assert.equal(mboxListRes.status, 200);
      const createdRow = mboxListRes.json.mailboxes.find((m) => m.id === mboxCreateRes.json.mailbox.id);
      assert.ok(createdRow, 'created mailbox should be listed');
      assert.equal(
        createdRow.bcc_address,
        undefined,
        `GET /v1/mailboxes must omit bcc_address when domain=${String(badDomain)}`,
      );
      const unconfiguredIntRes = await callApp(app, 'GET', '/v1/integrations/status');
      assert.equal(unconfiguredIntRes.status, 200);
      assert.equal(unconfiguredIntRes.json.mail_transport.reply_to_domain, null);
      assert.equal(unconfiguredIntRes.json.mail_transport.cloudflare_bcc_ready, false);
    }

    // Configured real operator inbound MX domain stamps verified signed reply+ and bcc+ addresses
    const configuredMail = createStubMailTransport('resend');
    const configuredApp = createCrmApp({
      repo,
      mail: configuredMail,
      events: makeEvents(),
      ledger: createAutoApprovingLedger(),
      mailFrom: MAIL_FROM,
      replyToDomain: 'inbound.acme-crm.com',
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    }).app;

    const okProp = await wave6.createAgentProposal(ctx, {
      kind: 'reply_response',
      intent: 'pricing_question',
      confidenceBps: 9000,
      risk: 'standard',
      objectSlug: 'deal',
      recordId: dealId,
      dealId,
      personId,
      headline: 'Reply with configured domain',
      rationale: 'Buyer asked for details.',
      draftReplySubject: 'Re: Configured domain',
      draftReplyText: 'Here are the details.',
      payload: { from_email: 'jordan@acmebuyer.io' },
    });
    const okPropRes = await callApp(configuredApp, 'POST', `/v1/agent-proposals/${okProp.id}/decide`, {
      decision: 'approve',
    });
    assert.equal(okPropRes.status, 200, JSON.stringify(okPropRes.json));
    const signedPropReplyTo = configuredMail.sent.at(-1).replyTo;
    assert.ok(signedPropReplyTo.endsWith('@inbound.acme-crm.com'));
    assert.deepEqual(verifySignedRecordReplyTo(signedPropReplyTo, REPLY_SECRET), {
      ok: true,
      orgId: ORG,
      targetKind: 'proposal',
      recordId: okProp.id,
    });

    const configuredMboxRes = await callApp(configuredApp, 'POST', '/v1/mailboxes', {
      email_address: 'bcc-custom@acme-founder.com',
      provider: 'bcc',
      privacy_tier: 'metadata_only',
    });
    assert.equal(configuredMboxRes.status, 201, JSON.stringify(configuredMboxRes.json));
    assert.ok(
      typeof configuredMboxRes.json.bcc_address === 'string' &&
        configuredMboxRes.json.bcc_address.endsWith('@inbound.acme-crm.com'),
      `expected custom signed bcc_address, got ${JSON.stringify(configuredMboxRes.json.bcc_address)}`,
    );
    assert.deepEqual(verifySignedBccAddress(configuredMboxRes.json.bcc_address, REPLY_SECRET), {
      ok: true,
      orgId: ORG,
      mailboxId: configuredMboxRes.json.mailbox.id,
    });

    const integrationsRes = await callApp(configuredApp, 'GET', '/v1/integrations/status');
    assert.equal(integrationsRes.status, 200);
    assert.equal(integrationsRes.json.mail_transport.reply_to_domain, 'inbound.acme-crm.com');
    assert.equal(integrationsRes.json.mail_transport.cloudflare_bcc_ready, true);
    const listedCustomMbox = integrationsRes.json.mailboxes.find((m) => m.id === configuredMboxRes.json.mailbox.id);
    assert.equal(listedCustomMbox?.bcc_address, configuredMboxRes.json.bcc_address);

    // Hosted mode (CRM_HOSTED_MODE=1 -> allowArchwayHostedReplyDomain: true) keeps signed inbound.crm.archwayai.com reply+ and bcc+ routing active
    const hostedMail = createStubMailTransport('resend');
    const hostedApp = createCrmApp({
      repo,
      mail: hostedMail,
      events: makeEvents(),
      ledger: createAutoApprovingLedger(),
      mailFrom: 'quotes@crm.archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      allowArchwayHostedReplyDomain: true,
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: PORTAL_SECRET,
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    }).app;

    const hostedSendRes = await callApp(hostedApp, 'POST', `/v1/objects/deal/records/${dealId}/compose-email`, {
      to_email: 'jordan@acmebuyer.io',
      subject: 'Hosted mode signed reply-to',
      text: 'Checking hosted reply routing.',
    });
    assert.equal(hostedSendRes.status, 201, JSON.stringify(hostedSendRes.json));
    assert.ok(hostedMail.sent.at(-1).replyTo.endsWith('@inbound.crm.archwayai.com'));
    assert.deepEqual(verifySignedRecordReplyTo(hostedMail.sent.at(-1).replyTo, REPLY_SECRET), {
      ok: true,
      orgId: ORG,
      targetKind: 'deal',
      recordId: dealId,
    });

    const hostedMboxRes = await callApp(hostedApp, 'POST', '/v1/mailboxes', {
      email_address: 'bcc-hosted@crm.archwayai.com',
      provider: 'bcc',
      privacy_tier: 'metadata_only',
    });
    assert.equal(hostedMboxRes.status, 201, JSON.stringify(hostedMboxRes.json));
    assert.ok(
      typeof hostedMboxRes.json.bcc_address === 'string' &&
        hostedMboxRes.json.bcc_address.endsWith('@inbound.crm.archwayai.com'),
      `expected hosted signed bcc_address, got ${JSON.stringify(hostedMboxRes.json.bcc_address)}`,
    );
    assert.deepEqual(verifySignedBccAddress(hostedMboxRes.json.bcc_address, REPLY_SECRET), {
      ok: true,
      orgId: ORG,
      mailboxId: hostedMboxRes.json.mailbox.id,
    });

    const hostedIntRes = await callApp(hostedApp, 'GET', '/v1/integrations/status');
    assert.equal(hostedIntRes.status, 200);
    assert.equal(hostedIntRes.json.mail_transport.reply_to_domain, 'inbound.crm.archwayai.com');
    assert.equal(hostedIntRes.json.mail_transport.cloudflare_bcc_ready, true);
    const listedHostedMbox = hostedIntRes.json.mailboxes.find((m) => m.id === hostedMboxRes.json.mailbox.id);
    assert.equal(listedHostedMbox?.bcc_address, hostedMboxRes.json.bcc_address);
  });
});
