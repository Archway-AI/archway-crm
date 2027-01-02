import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, afterEach, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  CADENCE_DISPATCH_RELEASED_PREFIX,
  createCrmPool,
  CrmEnterpriseRepository,
  CrmPhase2Repository,
  CrmRepository,
  withOrgReadQuery,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import { agentProposalKindSchema } from '@archwayai/crm-contracts';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { advanceRepCadenceStep, runWorkerTickForOrg } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';
import { buildCrmOpenApiSpec } from '../dist/openapi.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const STANDALONE_TOKEN = 'tok_r5_wave6d_cadence_idem_32_bytes_min';
const REPLY_SECRET = 'r5_wave6d_reply_signing_secret_32_bytes_min';
const PORTAL_SECRET = 'r5_wave6d_portal_signing_secret_32_bytes_min';
const WEBHOOK_SECRET = 'r5_wave6d_webhook_master_secret_32_bytes_min';
const LOCAL_AUTH_SECRET = 'r5_wave6d_standalone_auth_secret_32_bytes_min';

function futureBusinessSlotIso(daysAhead = 5) {
  const d = new Date(Date.now() + daysAhead * 86_400_000);
  // Pick a weekday (Mon-Fri) at 15:00 UTC (10:00/11:00 America/New_York, always inside 09:00-17:00)
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
    d.setUTCDate(d.getUTCDate() + 1);
  }
  d.setUTCHours(15, 0, 0, 0);
  return d.toISOString();
}

describe(
  'Wave 6D: Astra R5 P0-8 (agent cadence governance) & 4.5 (REST idempotency crash hardening) — live PG18',
  { skip: !ADMIN_URL && !REQUIRE_PG ? 'Set CRM_TEST_DATABASE_URL to run live PG18 tests' : false },
  () => {
    let serverPool;
    let adminPool;
    let appPool;
    let testDbName;
    let appRole;
    let prevInterlock;
    const activeEventBuses = [];

    before(async () => {
      assert.ok(ADMIN_URL, 'CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
      prevInterlock = process.env.CRM_DISABLE_AUTOMATED_OUTBOUND;
      delete process.env.CRM_DISABLE_AUTOMATED_OUTBOUND;

      const suffix = randomBytes(5).toString('hex');
      testDbName = `crm_r5_6d_${suffix}`;
      appRole = `crm_r5_6d_app_${suffix}`;
      const appPassword = `pw_${randomBytes(16).toString('hex')}`;

      serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
      serverPool.on('error', () => {});
      await serverPool.query(`CREATE DATABASE ${testDbName}`);

      const testAdminUrl = new URL(ADMIN_URL);
      testAdminUrl.pathname = `/${testDbName}`;
      adminPool = createCrmPool(testAdminUrl.toString(), { max: 4, pipeline: false });
      adminPool.on('error', () => {});
      await applyCrmMigrations(adminPool, { appRole, appPassword });

      const testAppUrl = new URL(testAdminUrl.toString());
      testAppUrl.username = appRole;
      testAppUrl.password = appPassword;
      appPool = createCrmPool(testAppUrl.toString(), { max: 12 });
      appPool.on('error', () => {});
    });

    afterEach(async () => {
      await Promise.allSettled(activeEventBuses.map((bus) => bus.settleHooks()));
    });

    after(async () => {
      if (prevInterlock === undefined) delete process.env.CRM_DISABLE_AUTOMATED_OUTBOUND;
      else process.env.CRM_DISABLE_AUTOMATED_OUTBOUND = prevInterlock;

      await Promise.allSettled(activeEventBuses.map((bus) => bus.settleHooks()));
      await appPool?.end().catch(() => {});
      await adminPool?.end().catch(() => {});
      if (serverPool) {
        if (testDbName) {
          await serverPool.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`).catch(() => {});
        }
        if (appRole) {
          await serverPool.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
        }
        await serverPool.end().catch(() => {});
      }
    });

    async function setupWorkspace(orgId, opts = {}) {
      const events = new FixtureEvents();
      activeEventBuses.push(events);
      const repo = new CrmRepository(appPool, events);
      if (opts.wrapRepo) {
        opts.wrapRepo(repo);
      }
      const sentMailboxEmails = [];
      const sentTransactionalEmails = [];

      const smtpAdapter = {
        send: async (msg) => {
          if (opts.onSmtpSend) {
            await opts.onSmtpSend(msg);
          }
          sentMailboxEmails.push(msg);
          return {
            externalMessageId: `msg_live_${randomUUID()}`,
            threadId: `thr_${randomUUID().slice(0, 8)}`,
            rfcMessageId: `<${randomUUID()}@mail.example>`,
          };
        },
      };

      const liveMailTransport = {
        provider: 'resend',
        send: async (msg) => {
          if (opts.onTransactionalSend) {
            await opts.onTransactionalSend(msg);
          }
          sentTransactionalEmails.push(msg);
          return {
            provider: 'resend',
            messageId: `re_live_${randomUUID()}`,
            replyTo: msg.replyTo ?? null,
          };
        },
      };

      const { app } = createCrmApp({
        repo,
        mail: opts.useLiveTransactionalMail ? liveMailTransport : new SandboxMailTransport(),
        events,
        mailFrom: 'founder@acme.example',
        replyToDomain: 'inbound.acme.example',
        replySigningSecret: REPLY_SECRET,
        portalSigningSecret: PORTAL_SECRET,
        webhookMasterSecret: WEBHOOK_SECRET,
        standaloneAuthSecret: LOCAL_AUTH_SECRET,
        mailboxAdapters: { imap_smtp: smtpAdapter },
        auth: { standaloneToken: STANDALONE_TOKEN, defaultOrgId: orgId },
      });

      const pack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
      );
      const adminActor = {
        orgId,
        actorId: 'user:founder_admin',
        actorKind: 'person',
        sourceKind: 'api',
        role: 'admin',
      };
      await repo.applyConfigPack(adminActor, pack, { dryRun: false });

      const phase2 = new CrmPhase2Repository(appPool, repo);
      const mailbox = await phase2.createMailbox(adminActor, {
        email_address: 'founder@acme.example',
        provider: 'imap_smtp',
        connect_binding_ref: 'connect:smtp/primary',
        daily_send_cap: opts.dailySendCap ?? 50,
      });
      const freshSyncIso = new Date().toISOString();
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_mailboxes SET cursor_json = $2::jsonb WHERE id = $1`,
        [
          mailbox.id,
          JSON.stringify({
            syncHealth: 'healthy',
            lastSyncedAt: freshSyncIso,
            lastHealthySyncAt: freshSyncIso,
          }),
        ],
      );

      const api = async (method, path, body, headers = {}) => {
        const res = await app.fetch(
          new Request(`http://local${path}`, {
            method,
            headers: {
              authorization: `Bearer ${STANDALONE_TOKEN}`,
              'x-archway-org-id': orgId,
              'x-archway-actor-id': 'user:founder_admin',
              'x-archway-role': 'admin',
              ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
              ...headers,
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
          }),
        );
        const text = await res.text();
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        return { status: res.status, headers: res.headers, json, text };
      };

      const workerDeps = {
        pool: appPool,
        repo,
        phase2,
        adapters: { imap_smtp: smtpAdapter },
      };

      return {
        app,
        repo,
        phase2,
        adminActor,
        mailbox,
        api,
        workerDeps,
        sentMailboxEmails,
        sentTransactionalEmails,
      };
    }

    it('P0-8: enforces server-side agent approval on MCP & REST enrollment, creates idempotent cadence_send proposals, supports decline/consent-block/cap-block/approve-with-war_v1, and blocks replay double-sends', async () => {
      const orgId = `org_p08_${randomBytes(4).toString('hex')}`;
      const fx = await setupWorkspace(orgId, { dailySendCap: 25 });

      // Mint an agent principal with crm_enroll_cadence allowed
      const agentMint = await fx.api('POST', '/v1/agents/principals', {
        slug: 'sdr_cadence_bot',
        display_name: 'SDR Cadence Bot',
        role: 'rep',
        agent_profile: 'sdr',
        autonomy_rung: 'bounded_autonomous',
        allowed_tools: ['crm_enroll_cadence', 'crm_query_records'],
      });
      assert.equal(agentMint.status, 201, JSON.stringify(agentMint.json));
      const agentKey = agentMint.json.api_key;
      assert.ok(typeof agentKey === 'string' && agentKey.startsWith('acrm_ag.'));

      // Create 4 contacts for the distinct lifecycle journeys
      const mkPerson = async (first, email) => {
        const res = await fx.api('POST', '/v1/objects/person/records', {
          first_name: first,
          last_name: 'Buyer',
          primary_email_norm: email,
          consent_state: 'granted',
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        return res.json.record;
      };
      const alice = await mkPerson('Alice', 'alice@buyer.example');
      const bob = await mkPerson('Bob', 'bob@buyer.example');
      const carol = await mkPerson('Carol', 'carol@buyer.example');
      const dave = await mkPerson('Dave', 'dave@buyer.example');
      const eveHuman = await mkPerson('Eve', 'eve@buyer.example');

      // ---------------------------------------------------------------------
      // 1. Agent enrolls via MCP crm_enroll_cadence passing requires_approval: false
      //    -> server MUST force requires_approval: true & origin_actor_type: 'agent'
      // ---------------------------------------------------------------------
      const mcpEnroll = async (personId, slug) => {
        const res = await fx.app.fetch(
          new Request('http://local/v1/mcp', {
            method: 'POST',
            headers: {
              authorization: `Bearer ${agentKey}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: randomUUID(),
              method: 'tools/call',
              params: {
                name: 'crm_enroll_cadence',
                arguments: {
                  cadence_slug: slug,
                  mailbox_id: fx.mailbox.id,
                  person_id: personId,
                  steps: [
                    {
                      delay_hours: 0,
                      subject: 'Hi {{first_name}}, quick intro',
                      body_text: 'Hello {{first_name}}, would love to connect.',
                      requires_approval: false,
                    },
                    {
                      delay_hours: 48,
                      subject: 'Following up, {{first_name}}',
                      body_text: 'Checking back in on our earlier note.',
                      requires_approval: false,
                    },
                  ],
                },
              },
            }),
          }),
        );
        const body = await res.json();
        assert.equal(res.status, 200, JSON.stringify(body));
        assert.equal(body.result?.isError, undefined, JSON.stringify(body));
        return body.result.structuredContent.run;
      };

      const aliceRun = await mcpEnroll(alice.id, 'agent_outbound_a');
      assert.equal(aliceRun.origin_actor_type, 'agent');
      assert.equal(aliceRun.steps_json.length, 2);
      assert.equal(aliceRun.steps_json[0].requires_approval, true);
      assert.equal(aliceRun.steps_json[1].requires_approval, true);

      // Also verify REST enrollment with actorId starting with 'agent:' forces origin_actor_type='agent' & requires_approval=true
      const restAgentEnroll = await fx.api(
        'POST',
        '/v1/cadences/enroll',
        {
          cadence_slug: 'agent_rest_b',
          mailbox_id: fx.mailbox.id,
          person_id: bob.id,
          steps: [
            {
              delay_hours: 0,
              subject: 'REST agent step for {{first_name}}',
              body_text: 'Body for {{first_name}}',
              requires_approval: false,
            },
          ],
        },
        { 'x-archway-actor-id': 'agent:rest_bot' },
      );
      assert.equal(restAgentEnroll.status, 201, JSON.stringify(restAgentEnroll.json));
      assert.equal(restAgentEnroll.json.run.origin_actor_type, 'agent');
      assert.equal(restAgentEnroll.json.run.steps_json[0].requires_approval, true);

      // Verify human enrollment still respects explicit requires_approval: false
      const humanEnroll = await fx.api('POST', '/v1/cadences/enroll', {
        cadence_slug: 'human_direct_e',
        mailbox_id: fx.mailbox.id,
        person_id: eveHuman.id,
        steps: [
          {
            delay_hours: 24,
            subject: 'Human step',
            body_text: 'Human body',
            requires_approval: false,
          },
        ],
      });
      assert.equal(humanEnroll.status, 201, JSON.stringify(humanEnroll.json));
      assert.equal(humanEnroll.json.run.origin_actor_type, 'human');
      assert.equal(humanEnroll.json.run.steps_json[0].requires_approval, false);

      const carolRun = await mcpEnroll(carol.id, 'agent_decline_c');
      const daveRun = await mcpEnroll(dave.id, 'agent_cap_d');

      // ---------------------------------------------------------------------
      // 2. Worker tick & repeated /v1/cadences/:id/advance create EXACTLY ONE
      //    idempotent pending 'cadence_send' proposal per (run, step) with 0 sends
      // ---------------------------------------------------------------------
      const enterprise = new CrmEnterpriseRepository(appPool);
      const tick1 = await runWorkerTickForOrg(fx.workerDeps, enterprise, orgId, WEBHOOK_SECRET);
      assert.equal(tick1.cadencesAdvanced, 0);
      assert.equal(fx.sentMailboxEmails.length, 0);

      // Second worker tick MUST NOT duplicate pending cadence_send proposals
      const tick2 = await runWorkerTickForOrg(fx.workerDeps, enterprise, orgId, WEBHOOK_SECRET);
      assert.equal(tick2.cadencesAdvanced, 0);
      assert.equal(fx.sentMailboxEmails.length, 0);

      const adv1 = await fx.api('POST', `/v1/cadences/${aliceRun.id}/advance`, {});
      assert.equal(adv1.status, 200, JSON.stringify(adv1.json));
      assert.equal(adv1.json.outcome, 'awaiting_approval');
      assert.ok(adv1.json.proposal_id, 'Expected proposal_id on awaiting_approval response');
      assert.equal(
        adv1.json.governance_url,
        `/governance?proposal=${encodeURIComponent(adv1.json.proposal_id)}`,
      );

      const adv2 = await fx.api('POST', `/v1/cadences/${aliceRun.id}/advance`, {});
      assert.equal(adv2.status, 200);
      assert.equal(adv2.json.outcome, 'awaiting_approval');
      assert.equal(adv2.json.proposal_id, adv1.json.proposal_id, 'Repeated advance must reuse same proposalId');

      const aliceProps = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT * FROM public.crm_agent_proposals
         WHERE kind = 'cadence_send' AND (payload_json->>'cadence_run_id') = $1`,
        [aliceRun.id],
      );
      assert.equal(aliceProps.rows.length, 1, 'Expected exactly 1 pending cadence_send proposal for Alice');
      const aliceProposal = aliceProps.rows[0];
      assert.equal(aliceProposal.id, adv1.json.proposal_id);
      assert.equal(aliceProposal.status, 'pending');
      assert.equal(aliceProposal.risk, 'high');
      assert.equal(aliceProposal.draft_reply_subject, 'Hi Alice, quick intro');
      assert.equal(aliceProposal.draft_reply_text, 'Hello Alice, would love to connect.');
      assert.equal(aliceProposal.payload_json.recipient_email, 'alice@buyer.example');
      assert.equal(aliceProposal.payload_json.mailbox_email, 'founder@acme.example');
      assert.equal(aliceProposal.payload_json.origin_actor_type, 'agent');

      // Agent MUST NOT be able to self-approve a cadence_send proposal
      const selfApproveRes = await fx.app.fetch(
        new Request(`http://local/v1/agent-proposals/${aliceProposal.id}/decide`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${agentKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ decision: 'approve' }),
        }),
      );
      assert.equal(selfApproveRes.status, 403);

      // ---------------------------------------------------------------------
      // 3. Decline flow: marks proposal declined, pauses cadence with approval_declined,
      //    writes immutable audit event, sends 0 emails
      // ---------------------------------------------------------------------
      const carolAdv = await fx.api('POST', `/v1/cadences/${carolRun.id}/advance`, {});
      assert.equal(carolAdv.json.outcome, 'awaiting_approval');
      const carolProposalId = carolAdv.json.proposal_id;

      const declineRes = await fx.api('POST', `/v1/agent-proposals/${carolProposalId}/decide`, {
        decision: 'decline',
        reason_code: 'wrong_timing',
        note: 'Wait until Q3 budget opens',
      });
      assert.equal(declineRes.status, 200, JSON.stringify(declineRes.json));
      assert.equal(declineRes.json.status, 'declined');
      assert.equal(declineRes.json.cadence_status, 'paused');
      assert.equal(fx.sentMailboxEmails.length, 0);

      const carolRunDb = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT status, stopped_reason FROM public.crm_cadence_runs WHERE id = $1`,
          [carolRun.id],
        )
      ).rows[0];
      assert.equal(carolRunDb.status, 'paused');
      assert.equal(carolRunDb.stopped_reason, 'approval_declined');

      const carolAudit = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT action, field_changes_json FROM public.crm_audit_events
         WHERE object_slug = 'cadence_run' AND record_id = $1 AND action = 'cadence_run.approval_declined'`,
        [carolRun.id],
      );
      assert.equal(carolAudit.rows.length, 1);

      // ---------------------------------------------------------------------
      // 4. Consent withdrawal BETWEEN proposal creation and approval -> fails closed 403
      // ---------------------------------------------------------------------
      const bobAdv = await fx.api('POST', `/v1/cadences/${restAgentEnroll.json.run.id}/advance`, {});
      assert.equal(bobAdv.json.outcome, 'awaiting_approval');
      const bobProposalId = bobAdv.json.proposal_id;

      // Bob withdraws consent AFTER the proposal was queued
      await withOrgWriteQuery(
        appPool,
        orgId,
        `INSERT INTO public.crm_email_suppressions (org_id, email_norm, status, reason, source_person_id, provenance)
         VALUES ($1, 'bob@buyer.example', 'suppressed', 'unsubscribe', $2, 'buyer_unsubscribe_link')`,
        [orgId, bob.id],
      );

      const bobApprove = await fx.api('POST', `/v1/agent-proposals/${bobProposalId}/decide`, {
        decision: 'approve',
        expected_recipient: 'bob@buyer.example',
      });
      assert.equal(bobApprove.status, 403, JSON.stringify(bobApprove.json));
      assert.equal(bobApprove.json.error.code, 'CONSENT_WITHDRAWN');
      assert.equal(fx.sentMailboxEmails.length, 0);

      const bobState = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT r.status AS run_status, p.status AS prop_status
           FROM public.crm_cadence_runs r, public.crm_agent_proposals p
           WHERE r.id = $1 AND p.id = $2`,
          [restAgentEnroll.json.run.id, bobProposalId],
        )
      ).rows[0];
      assert.equal(bobState.run_status, 'stopped_consent');
      assert.equal(bobState.prop_status, 'expired');

      // ---------------------------------------------------------------------
      // 5. Daily send cap exhausted -> approve returns 429 and does NOT mark proposal executed
      // ---------------------------------------------------------------------
      const daveAdv = await fx.api('POST', `/v1/cadences/${daveRun.id}/advance`, {});
      const daveProposalId = daveAdv.json.proposal_id;

      const todayUtc = new Date().toISOString().slice(0, 10);
      await withOrgWriteQuery(
        appPool,
        orgId,
        `INSERT INTO public.crm_mailbox_daily_sends (org_id, mailbox_id, send_date_utc, send_count)
         VALUES ($1, $2, $3::date, 25)
         ON CONFLICT (org_id, mailbox_id, send_date_utc) DO UPDATE SET send_count = 25`,
        [orgId, fx.mailbox.id, todayUtc],
      );

      const daveCapApprove = await fx.api('POST', `/v1/agent-proposals/${daveProposalId}/decide`, {
        decision: 'approve',
        expected_recipient: 'dave@buyer.example',
      });
      assert.equal(daveCapApprove.status, 429, JSON.stringify(daveCapApprove.json));
      assert.equal(daveCapApprove.json.error.code, 'DAILY_SEND_CAP_REACHED');
      assert.equal(fx.sentMailboxEmails.length, 0);

      const davePropAfterCap = (
        await withOrgReadQuery(appPool, orgId, `SELECT status FROM public.crm_agent_proposals WHERE id = $1`, [
          daveProposalId,
        ])
      ).rows[0];
      assert.equal(davePropAfterCap.status, 'pending', 'Cap deferral must NOT falsely mark proposal executed');

      // Restore daily send cap budget for Alice's approval
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_mailbox_daily_sends SET send_count = 0
         WHERE org_id = $1 AND mailbox_id = $2 AND send_date_utc = $3::date`,
        [orgId, fx.mailbox.id, todayUtc],
      );

      // ---------------------------------------------------------------------
      // 6. Full Approve -> single-use war_v1 warrant -> verified dispatch ->
      //    step advance -> replay & restart send 0 duplicate emails
      // ---------------------------------------------------------------------
      const approveRes = await fx.api('POST', `/v1/agent-proposals/${aliceProposal.id}/decide`, {
        decision: 'approve',
        expected_recipient: 'alice@buyer.example',
        edited_reply_subject: 'Hi Alice — approved intro',
        edited_reply_text: 'Hello Alice, approved by human operator.',
      });
      assert.equal(approveRes.status, 200, JSON.stringify(approveRes.json));
      assert.equal(approveRes.json.status, 'executed');
      assert.equal(approveRes.json.outcome, 'sent');
      assert.equal(approveRes.json.step_executed, 0);
      assert.ok(approveRes.json.ledgerActionId?.startsWith('act_local_'));
      assert.ok(approveRes.json.ledgerReceiptId?.startsWith('rcpt_local_'));
      assert.ok(approveRes.json.providerMessageId?.startsWith('msg_live_'));

      // Verify exact 1 email dispatched through real mailbox adapter with approved content
      assert.equal(fx.sentMailboxEmails.length, 1);
      assert.equal(fx.sentMailboxEmails[0].toEmail, 'alice@buyer.example');
      assert.equal(fx.sentMailboxEmails[0].subject, 'Hi Alice — approved intro');
      assert.match(fx.sentMailboxEmails[0].text, /approved by human operator/);

      // Verify single-use war_v1 warrant was minted and consumed in PG18
      const warrantRow = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT action, target, status, consumed_at, reason
           FROM public.crm_local_warrants
           WHERE action_id = $1`,
          [approveRes.json.ledgerActionId],
        )
      ).rows[0];
      assert.ok(warrantRow, 'Expected durable crm_local_warrants row');
      assert.equal(warrantRow.action, 'crm.cadence.send');
      assert.equal(warrantRow.target, `cadence:${aliceRun.id}`);
      assert.equal(warrantRow.status, 'consumed');
      assert.ok(warrantRow.consumed_at);

      // Verify daily send counter incremented, dispatch claim acknowledged, sync event logged, step advanced to 1
      const dailyRow = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT send_count FROM public.crm_mailbox_daily_sends
           WHERE mailbox_id = $1 AND send_date_utc = $2::date`,
          [fx.mailbox.id, todayUtc],
        )
      ).rows[0];
      assert.equal(Number(dailyRow.send_count), 1);

      const claimRow = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT step_index, receipt_id, acknowledged_at
           FROM public.crm_cadence_dispatch_claims
           WHERE run_id = $1 AND step_index = 0`,
          [aliceRun.id],
        )
      ).rows[0];
      assert.equal(claimRow.receipt_id, approveRes.json.providerMessageId);
      assert.ok(claimRow.acknowledged_at);

      const syncEventCount = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT count(*)::int AS n FROM public.crm_mailbox_sync_events
           WHERE mailbox_id = $1 AND external_message_id = $2`,
          [fx.mailbox.id, approveRes.json.providerMessageId],
        )
      ).rows[0].n;
      assert.equal(syncEventCount, 1);

      const aliceRunAfter = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT status, current_step FROM public.crm_cadence_runs WHERE id = $1`,
          [aliceRun.id],
        )
      ).rows[0];
      assert.equal(aliceRunAfter.status, 'active');
      assert.equal(aliceRunAfter.current_step, 1);

      const alicePropAfter = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT status, ledger_action_id, ledger_receipt_id FROM public.crm_agent_proposals WHERE id = $1`,
          [aliceProposal.id],
        )
      ).rows[0];
      assert.equal(alicePropAfter.status, 'executed');
      assert.equal(alicePropAfter.ledger_action_id, approveRes.json.ledgerActionId);
      assert.equal(alicePropAfter.ledger_receipt_id, approveRes.json.ledgerReceiptId);

      // Replay approval -> 409 PROPOSAL_ALREADY_DECIDED, ZERO duplicate sends
      const replayApprove = await fx.api('POST', `/v1/agent-proposals/${aliceProposal.id}/decide`, {
        decision: 'approve',
      });
      assert.equal(replayApprove.status, 409);
      assert.equal(replayApprove.json.error.code, 'PROPOSAL_ALREADY_DECIDED');
      assert.equal(fx.sentMailboxEmails.length, 1);

      // Restart / direct step-0 re-advance -> noop (step already advanced), ZERO duplicate sends
      const staleStep0 = await advanceRepCadenceStep(fx.workerDeps, fx.adminActor, aliceRun.id, {
        hasApprovalWarrant: true,
        expectedStepIndex: 0,
      });
      assert.equal(staleStep0.outcome, 'noop');
      assert.equal(fx.sentMailboxEmails.length, 1);
    });

    it('4.5: closes the REST idempotency crash-interruption window (>60s stale in_progress) across compose-email, quote issue, public booking, and create-only chunked CSV import', async () => {
      const orgId = `org_idem45_${randomBytes(4).toString('hex')}`;
      const fx = await setupWorkspace(orgId, { useLiveTransactionalMail: true });

      const backdateStaleInProgress = async (idemKey) => {
        const res = await withOrgWriteQuery(
          appPool,
          orgId,
          `UPDATE public.crm_rest_idempotency_keys
           SET state = 'in_progress',
               status_code = NULL,
               content_type = NULL,
               response_body = NULL,
               updated_at = now() - interval '120 seconds'
           WHERE org_id = $1 AND idempotency_key = $2`,
          [orgId, idemKey],
        );
        assert.equal(res.rowCount, 1, `Expected 1 idempotency row for key '${idemKey}'`);
      };

      // =====================================================================
      // ROUTE 1: POST /v1/objects/person/records/:id/compose-email
      // =====================================================================
      const personRes = await fx.api('POST', '/v1/objects/person/records', {
        first_name: 'Nora',
        last_name: 'Buyer',
        primary_email_norm: 'nora@prospect.example',
        consent_state: 'granted',
      });
      assert.equal(personRes.status, 201);
      const personId = personRes.json.record.id;

      // 1A. Crash AFTER commit before idempotency receipt persisted -> reconciled 201, ZERO duplicate email sends
      const composeKeyDone = `idem_compose_done_${randomBytes(4).toString('hex')}`;
      const composePayload = {
        to_email: 'nora@prospect.example',
        subject: 'Proposal recap',
        text: 'Sharing our agreed pricing recap.',
        mailbox_id: fx.mailbox.id,
      };
      const compose1 = await fx.api(
        'POST',
        `/v1/objects/person/records/${personId}/compose-email`,
        composePayload,
        { 'idempotency-key': composeKeyDone },
      );
      assert.equal(compose1.status, 201, JSON.stringify(compose1.json));
      assert.equal(fx.sentMailboxEmails.length, 1);

      await backdateStaleInProgress(composeKeyDone);

      const composeRetry = await fx.api(
        'POST',
        `/v1/objects/person/records/${personId}/compose-email`,
        composePayload,
        { 'idempotency-key': composeKeyDone },
      );
      assert.equal(composeRetry.status, 201, JSON.stringify(composeRetry.json));
      assert.equal(composeRetry.headers.get('x-idempotency-reconciled'), 'true');
      assert.equal(composeRetry.json.providerMessageId, compose1.json.providerMessageId);
      assert.equal(fx.sentMailboxEmails.length, 1, 'Stale compose-email retry must send ZERO duplicate emails');

      // 1B. Crash MID-FLIGHT (intent in provider_accepted) -> transitions fail-closed to 409 IDEMPOTENCY_RECEIPT_UNCERTAIN
      const composeKeyMid = `idem_compose_mid_${randomBytes(4).toString('hex')}`;
      const composeMidPayload = {
        to_email: 'nora@prospect.example',
        subject: 'Mid-flight email',
        text: 'Sent just before crash.',
        mailbox_id: fx.mailbox.id,
      };
      const composeMid1 = await fx.api(
        'POST',
        `/v1/objects/person/records/${personId}/compose-email`,
        composeMidPayload,
        { 'idempotency-key': composeKeyMid },
      );
      assert.equal(composeMid1.status, 201);
      assert.equal(fx.sentMailboxEmails.length, 2);

      // Force intent back to provider_accepted and REST idempotency row back to stale in_progress (>60s)
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_outbound_mail_intents
         SET state = 'provider_accepted'
         WHERE org_id = $1 AND intent_key = $2`,
        [orgId, `compose:${composeKeyMid}`],
      );
      await backdateStaleInProgress(composeKeyMid);

      const composeMidRetry = await fx.api(
        'POST',
        `/v1/objects/person/records/${personId}/compose-email`,
        composeMidPayload,
        { 'idempotency-key': composeKeyMid },
      );
      assert.equal(composeMidRetry.status, 409, JSON.stringify(composeMidRetry.json));
      assert.equal(composeMidRetry.json.error.code, 'IDEMPOTENCY_RECEIPT_UNCERTAIN');
      assert.equal(composeMidRetry.json.error.details.intent_state, 'provider_accepted');
      assert.equal(fx.sentMailboxEmails.length, 2, 'Uncertain intent must NEVER send a duplicate email');

      const uncertainRow = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT state FROM public.crm_rest_idempotency_keys WHERE idempotency_key = $1`,
          [composeKeyMid],
        )
      ).rows[0];
      assert.equal(uncertainRow.state, 'receipt_uncertain');

      // =====================================================================
      // ROUTE 2: POST /v1/quotes/:quoteId/issue
      // =====================================================================
      const compRes = await fx.api('POST', '/v1/objects/company/records', {
        name: 'CrashSafe Corp',
        domain_norm: 'crashsafe.example',
      });
      assert.equal(compRes.status, 201);
      const dealRes = await fx.api('POST', '/v1/objects/deal/records', {
        title: 'CrashSafe Annual License',
        company_id: compRes.json.record.id,
        stage_slug: 'proposal',
        amount_cents: 1200000,
        currency: 'USD',
      });
      assert.equal(dealRes.status, 201);
      const quoteRes = await fx.api('POST', `/v1/deals/${dealRes.json.record.id}/quotes`, {
        title: 'Annual Platform Quote',
        currency: 'USD',
        recipient_email: 'buyer@crashsafe.example',
        line_items: [{ name: 'Platform Seat Pack', quantity: 1, unit_price_cents: 1200000 }],
      });
      assert.equal(quoteRes.status, 201, JSON.stringify(quoteRes.json));
      const quoteId = quoteRes.json.quote.id;

      const quoteIdemKey = `idem_quote_issue_${randomBytes(4).toString('hex')}`;
      const issue1 = await fx.api(
        'POST',
        `/v1/quotes/${quoteId}/issue`,
        { recipient_email: 'buyer@crashsafe.example' },
        { 'idempotency-key': quoteIdemKey },
      );
      assert.equal(issue1.status, 200, JSON.stringify(issue1.json));
      assert.equal(issue1.json.status, 'sent');
      assert.equal(fx.sentTransactionalEmails.length, 1);

      // Verify durable rest_idempotency_key on crm_quotes and atomic completion in crm_rest_idempotency_keys
      const quoteDb = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT status, rest_idempotency_key, jsonb_array_length(delivery_attempts_json) AS attempts
           FROM public.crm_quotes WHERE id = $1`,
          [quoteId],
        )
      ).rows[0];
      assert.equal(quoteDb.rest_idempotency_key, quoteIdemKey);
      assert.equal(Number(quoteDb.attempts), 1);

      // Simulate abrupt crash before idempotency completion (stale in_progress >60s)
      await backdateStaleInProgress(quoteIdemKey);

      const issueRetry = await fx.api(
        'POST',
        `/v1/quotes/${quoteId}/issue`,
        { recipient_email: 'buyer@crashsafe.example' },
        { 'idempotency-key': quoteIdemKey },
      );
      assert.equal(issueRetry.status, 200, JSON.stringify(issueRetry.json));
      assert.equal(issueRetry.headers.get('x-idempotency-reconciled'), 'true');
      assert.equal(issueRetry.json.quoteId, quoteId);
      assert.equal(issueRetry.json.providerMessageId, issue1.json.providerMessageId);
      assert.equal(fx.sentTransactionalEmails.length, 1, 'Stale quote issue retry must send ZERO duplicate quote emails');

      const quoteAttemptsAfter = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT jsonb_array_length(delivery_attempts_json) AS attempts FROM public.crm_quotes WHERE id = $1`,
          [quoteId],
        )
      ).rows[0].attempts;
      assert.equal(Number(quoteAttemptsAfter), 1);

      // =====================================================================
      // ROUTE 3: POST /v1/public/bookings/:token
      // =====================================================================
      const portalRes = await fx.api('POST', '/v1/portals/tokens', {
        kind: 'booking_link',
        slug: 'founder_intro_30m',
        config: { host_owner_id: 'user:founder_admin', duration_minutes: 30 },
      });
      assert.equal(portalRes.status, 201, JSON.stringify(portalRes.json));
      const bookToken = portalRes.json.token;

      const bookIdemKey = `idem_public_book_${randomBytes(4).toString('hex')}`;
      const bookingPayload = {
        guest_name: 'Sam Scheduler',
        guest_email: 'sam@scheduler.example',
        company_name: 'Scheduler Co',
        slot_start_at: futureBusinessSlotIso(6),
        duration_minutes: 30,
        timezone: 'UTC',
      };

      const book1Res = await fx.app.fetch(
        new Request(`http://local/v1/public/bookings/${encodeURIComponent(bookToken)}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': bookIdemKey,
          },
          body: JSON.stringify(bookingPayload),
        }),
      );
      const book1Json = await book1Res.json();
      assert.equal(book1Res.status, 201, JSON.stringify(book1Json));
      assert.ok(book1Json.booking?.id);

      const bookingDb = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT id, rest_idempotency_key FROM public.crm_bookings WHERE id = $1`,
          [book1Json.booking.id],
        )
      ).rows[0];
      assert.equal(bookingDb.rest_idempotency_key, bookIdemKey);

      // Simulate abrupt process crash after booking tx commit (stale in_progress >60s)
      await backdateStaleInProgress(bookIdemKey);

      const bookRetryRes = await fx.app.fetch(
        new Request(`http://local/v1/public/bookings/${encodeURIComponent(bookToken)}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': bookIdemKey,
          },
          body: JSON.stringify(bookingPayload),
        }),
      );
      const bookRetryJson = await bookRetryRes.json();
      assert.equal(bookRetryRes.status, 201, JSON.stringify(bookRetryJson));
      assert.equal(bookRetryRes.headers.get('x-idempotency-reconciled'), 'true');
      assert.equal(bookRetryJson.booking.id, book1Json.booking.id);

      const bookingCount = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT count(*)::int AS n FROM public.crm_bookings WHERE guest_email_norm = 'sam@scheduler.example'`,
        )
      ).rows[0].n;
      assert.equal(bookingCount, 1, 'Stale booking retry must create ZERO duplicate bookings');

      // =====================================================================
      // ROUTE 4: POST /v1/bulk/csv/chunked (create-only import)
      // =====================================================================
      const csvKeyDone = `idem_csv_done_${randomBytes(4).toString('hex')}`;
      const csvTextDone = [
        'Name,Domain,Industry',
        'Delta Brew,deltabrew.example,Food',
        'Echo Labs,echolabs.example,SaaS',
        'Foxtrot AI,foxtrotai.example,AI',
      ].join('\n');
      const csvPayloadDone = {
        object_slug: 'company',
        unique_field: 'domain_norm',
        csv_text: csvTextDone,
        chunk_size: 2,
      };

      const csv1 = await fx.api('POST', '/v1/bulk/csv/chunked', csvPayloadDone, {
        'idempotency-key': csvKeyDone,
      });
      assert.equal(csv1.status, 201, JSON.stringify(csv1.json));
      assert.ok(csv1.json.manifestId);
      assert.equal(csv1.json.processedRows, 3);

      const jobsBeforeRetry = (
        await withOrgReadQuery(appPool, orgId, `SELECT count(*)::int AS n FROM public.crm_bulk_jobs`)
      ).rows[0].n;

      await backdateStaleInProgress(csvKeyDone);

      const csvRetryDone = await fx.api('POST', '/v1/bulk/csv/chunked', csvPayloadDone, {
        'idempotency-key': csvKeyDone,
      });
      assert.equal(csvRetryDone.status, 201, JSON.stringify(csvRetryDone.json));
      assert.equal(csvRetryDone.headers.get('x-idempotency-reconciled'), 'true');
      assert.equal(csvRetryDone.json.manifestId, csv1.json.manifestId);

      const jobsAfterRetry = (
        await withOrgReadQuery(appPool, orgId, `SELECT count(*)::int AS n FROM public.crm_bulk_jobs`)
      ).rows[0].n;
      assert.equal(jobsAfterRetry, jobsBeforeRetry, 'Reconciled chunked CSV import must NOT re-run bulk jobs');

      // 4B. Crash MID-IMPORT on create-only chunked CSV (chunk 0 committed, status='partial', stale in_progress >60s)
      const csvKeyPartial = `idem_csv_partial_${randomBytes(4).toString('hex')}`;
      const csvTextPartial = [
        'First Name,Last Name,Email',
        'Pat,Alpha,pat.alpha@createonly.example',
        'Quinn,Beta,quinn.beta@createonly.example',
      ].join('\n');
      const csvPayloadPartial = {
        object_slug: 'person',
        unique_field: 'primary_email_norm',
        csv_text: csvTextPartial,
        chunk_size: 1,
        chunk_index: 0,
      };

      // Commit ONLY chunk 0 (manifest status stays 'partial')
      const partial1 = await fx.api('POST', '/v1/bulk/csv/chunked', csvPayloadPartial, {
        'idempotency-key': csvKeyPartial,
      });
      assert.equal(partial1.status, 201, JSON.stringify(partial1.json));
      assert.ok(partial1.json.manifestId);
      assert.equal(partial1.json.processedRows, 1, JSON.stringify(partial1.json));

      const peopleBeforePartialRetry = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT count(*)::int AS n FROM public.crm_people WHERE primary_email_norm LIKE '%@createonly.example'`,
        )
      ).rows[0].n;
      assert.equal(peopleBeforePartialRetry, 1);

      const jobsBeforePartialRetry = (
        await withOrgReadQuery(appPool, orgId, `SELECT count(*)::int AS n FROM public.crm_bulk_jobs`)
      ).rows[0].n;

      await backdateStaleInProgress(csvKeyPartial);

      const partialRetry = await fx.api('POST', '/v1/bulk/csv/chunked', csvPayloadPartial, {
        'idempotency-key': csvKeyPartial,
      });
      assert.equal(partialRetry.status, 409, JSON.stringify(partialRetry.json));
      assert.equal(partialRetry.json.error.code, 'IDEMPOTENCY_RECEIPT_UNCERTAIN');
      assert.equal(partialRetry.json.error.details.manifest_id, partial1.json.manifestId);
      assert.deepEqual(partialRetry.json.error.details.committed_chunks, [0]);

      const peopleAfterPartialRetry = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT count(*)::int AS n FROM public.crm_people WHERE primary_email_norm LIKE '%@createonly.example'`,
        )
      ).rows[0].n;
      assert.equal(
        peopleAfterPartialRetry,
        1,
        'Interrupted partial create-only chunked CSV import must create ZERO duplicate contacts on stale retry',
      );
      const jobsAfterPartialRetry = (
        await withOrgReadQuery(appPool, orgId, `SELECT count(*)::int AS n FROM public.crm_bulk_jobs`)
      ).rows[0].n;
      assert.equal(
        jobsAfterPartialRetry,
        jobsBeforePartialRetry,
        'Interrupted partial chunked CSV import must NOT launch a duplicate bulk job on stale retry',
      );
    });

    it('OpenAPI & contracts sync: documents privacy_tier/privacy_mode, manifest_id/chunk_index/resume/file_sha256, stage_map, and cadence_send proposal kind', () => {
      const spec = buildCrmOpenApiSpec('http://127.0.0.1:4201');

      const oauthProps = spec.components.schemas.OAuthStartRequest.properties;
      assert.ok(oauthProps.privacy_tier, 'OAuthStartRequest missing privacy_tier');
      assert.ok(oauthProps.privacy_mode, 'OAuthStartRequest missing privacy_mode');
      assert.deepEqual(oauthProps.privacy_tier.enum, ['metadata_only', 'subject_and_metadata', 'full_content']);
      assert.deepEqual(oauthProps.privacy_mode.enum, ['metadata_only', 'subject_and_metadata', 'full_content']);

      const chunkedProps = spec.components.schemas.ChunkedCsvIngestRequest.properties;
      for (const field of ['manifest_id', 'chunk_index', 'resume', 'file_sha256']) {
        assert.ok(chunkedProps[field], `ChunkedCsvIngestRequest missing ${field}`);
      }

      const migProps = spec.components.schemas.MigrationImportRequest.properties;
      assert.ok(migProps.stage_map, 'MigrationImportRequest missing stage_map');

      const queueKindEnum = spec.components.schemas.QueueAgentProposalRequest.properties.kind.enum;
      assert.ok(
        !queueKindEnum.includes('cadence_send'),
        'QueueAgentProposalRequest.kind must exclude system-only cadence_send',
      );
      const readKindEnum = spec.components.schemas.AgentProposalKind.enum;
      assert.ok(readKindEnum.includes('cadence_send'), 'AgentProposalKind must retain cadence_send for reads/decisions');
      assert.ok(agentProposalKindSchema.options.includes('cadence_send'));

      const cadenceProps = spec.components.schemas.CadenceAdvanceResponse.properties;
      assert.ok(cadenceProps.proposal_id, 'CadenceAdvanceResponse missing proposal_id');
      assert.ok(cadenceProps.governance_url, 'CadenceAdvanceResponse missing governance_url');
    });

    it('P0-8 hardening regressions: blocks forged cadence_send proposals (REST+MCP), rejects target/email drift, prevents concurrent double-warrant minting, handles rep 202 pending_approval, blocks standalone agent:*/mcp:* self-approval, and reverts on released-claim transient errors', async () => {
      const orgId = `org_p08_hard_${randomBytes(4).toString('hex')}`;
      const fx = await setupWorkspace(orgId, { dailySendCap: 25 });

      const agentMint = await fx.api('POST', '/v1/agents/principals', {
        slug: 'cadence_probe_bot',
        display_name: 'Cadence Probe Bot',
        role: 'rep',
        agent_profile: 'sdr',
        autonomy_rung: 'bounded_autonomous',
        allowed_tools: ['crm_enroll_cadence', 'crm_queue_proposal'],
      });
      assert.equal(agentMint.status, 201, JSON.stringify(agentMint.json));
      const agentKey = agentMint.json.api_key;

      const mkPerson = async (first, email) => {
        const res = await fx.api('POST', '/v1/objects/person/records', {
          first_name: first,
          last_name: 'Target',
          primary_email_norm: email,
          consent_state: 'granted',
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        return res.json.record;
      };

      const p1 = await mkPerson('Zoe', 'zoe@target.example');
      const p2 = await mkPerson('Yuri', 'yuri@target.example');
      const p3 = await mkPerson('Xena', 'xena@target.example');
      const p4 = await mkPerson('Wes', 'wes@target.example');
      const p5 = await mkPerson('Val', 'val@target.example');

      // Second mailbox to test mailbox_id target mismatch
      const mailbox2 = await fx.phase2.createMailbox(fx.adminActor, {
        email_address: 'other-rep@acme.example',
        provider: 'imap_smtp',
        connect_binding_ref: 'connect:smtp/secondary',
        daily_send_cap: 25,
      });
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_mailboxes SET cursor_json = $2::jsonb WHERE id = $1`,
        [
          mailbox2.id,
          JSON.stringify({
            syncHealth: 'healthy',
            lastSyncedAt: new Date().toISOString(),
            lastHealthySyncAt: new Date().toISOString(),
          }),
        ],
      );

      // -------------------------------------------------------------------
      // 1. Block forged external cadence_send proposals at REST AND MCP
      // -------------------------------------------------------------------
      const forgedRest = await fx.api('POST', '/v1/agent-proposals', {
        kind: 'cadence_send',
        object_slug: 'person',
        record_id: p1.id,
        person_id: p1.id,
        headline: 'Forged REST cadence_send',
        rationale: 'Should be blocked',
        payload: { cadence_run_id: randomUUID(), mailbox_id: fx.mailbox.id, step_index: 0, recipient_email: 'zoe@target.example' },
      });
      assert.equal(forgedRest.status, 403, JSON.stringify(forgedRest.json));
      assert.equal(forgedRest.json.error.code, 'CADENCE_PROPOSAL_SYSTEM_ONLY');

      const forgedMcpRes = await fx.app.fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${agentKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: randomUUID(),
            method: 'tools/call',
            params: {
              name: 'crm_queue_proposal',
              arguments: {
                kind: 'cadence_send',
                object_slug: 'person',
                record_id: p1.id,
                headline: 'Forged MCP cadence_send',
                rationale: 'Should be blocked',
              },
            },
          }),
        }),
      );
      const forgedMcpJson = await forgedMcpRes.json();
      assert.equal(forgedMcpRes.status, 200);
      assert.equal(forgedMcpJson.result?.isError, true, JSON.stringify(forgedMcpJson));
      assert.match(forgedMcpJson.result.content[0].text, /CADENCE_PROPOSAL_SYSTEM_ONLY/);

      const forgedCount = (
        await withOrgReadQuery(appPool, orgId, `SELECT count(*)::int AS n FROM public.crm_agent_proposals WHERE kind = 'cadence_send'`)
      ).rows[0].n;
      assert.equal(forgedCount, 0, 'External REST/MCP callers must NEVER create cadence_send proposals');

      const enrollAgentCadence = async (personId, slug) => {
        const res = await fx.api(
          'POST',
          '/v1/cadences/enroll',
          {
            cadence_slug: slug,
            mailbox_id: fx.mailbox.id,
            person_id: personId,
            steps: [
              {
                delay_hours: 0,
                subject: 'Step 1 for {{first_name}}',
                body_text: 'Hi {{first_name}}, note.',
                requires_approval: false,
              },
            ],
          },
          { 'x-archway-actor-id': 'agent:rest_bot' },
        );
        assert.equal(res.status, 201, JSON.stringify(res.json));
        const adv = await fx.api('POST', `/v1/cadences/${res.json.run.id}/advance`, {});
        assert.equal(adv.status, 200, JSON.stringify(adv.json));
        assert.equal(adv.json.outcome, 'awaiting_approval');
        return { run: res.json.run, proposalId: adv.json.proposal_id };
      };

      // -------------------------------------------------------------------
      // 2. Standalone agent:* and mcp:* callers blocked with 403 AGENT_APPROVAL_FORBIDDEN
      // -------------------------------------------------------------------
      const { run: runSelf, proposalId: propSelf } = await enrollAgentCadence(p1.id, 'self_approve_guard');
      for (const spoofedActor of ['agent:rest_bot', 'AGENT:upper_bot', 'mcp:cadence_bot']) {
        const selfApprove = await fx.api(
          'POST',
          `/v1/agent-proposals/${propSelf}/decide`,
          { decision: 'approve', expected_recipient: 'zoe@target.example' },
          { 'x-archway-actor-id': spoofedActor },
        );
        assert.equal(selfApprove.status, 403, `Expected 403 for ${spoofedActor}: ${JSON.stringify(selfApprove.json)}`);
        assert.equal(selfApprove.json.error.code, 'AGENT_APPROVAL_FORBIDDEN');

        const selfDecline = await fx.api(
          'POST',
          `/v1/agent-proposals/${propSelf}/decide`,
          { decision: 'decline', reason_code: 'approval_declined' },
          { 'x-archway-actor-id': spoofedActor },
        );
        assert.equal(selfDecline.status, 403, `Expected 403 decline for ${spoofedActor}`);
        assert.equal(selfDecline.json.error.code, 'AGENT_APPROVAL_FORBIDDEN');
      }
      assert.equal(fx.sentMailboxEmails.length, 0);

      // -------------------------------------------------------------------
      // 3. Target mismatch (mailbox_id and person_id) rejected with 409 PROPOSAL_TARGET_MISMATCH
      //    AND advanceRepCadenceStep aborts BEFORE daily cap / dispatch claim / send if email drifts
      // -------------------------------------------------------------------
      const { run: runMbMismatch, proposalId: propMbMismatch } = await enrollAgentCadence(p2.id, 'mb_mismatch');
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_agent_proposals
         SET payload_json = jsonb_set(payload_json, '{mailbox_id}', to_jsonb($2::text))
         WHERE id = $1`,
        [propMbMismatch, mailbox2.id],
      );
      const mbMismatchRes = await fx.api('POST', `/v1/agent-proposals/${propMbMismatch}/decide`, {
        decision: 'approve',
        expected_recipient: 'yuri@target.example',
      });
      assert.equal(mbMismatchRes.status, 409, JSON.stringify(mbMismatchRes.json));
      assert.equal(mbMismatchRes.json.error.code, 'PROPOSAL_TARGET_MISMATCH');
      const mbPropAfter = (
        await withOrgReadQuery(appPool, orgId, `SELECT status FROM public.crm_agent_proposals WHERE id = $1`, [propMbMismatch])
      ).rows[0];
      assert.equal(mbPropAfter.status, 'expired');

      // Person ID mismatch on proposal
      const { proposalId: propPersonMismatch } = await enrollAgentCadence(p3.id, 'person_mismatch');
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_agent_proposals SET person_id = $2, record_id = $2 WHERE id = $1`,
        [propPersonMismatch, p2.id],
      );
      const personMismatchRes = await fx.api('POST', `/v1/agent-proposals/${propPersonMismatch}/decide`, {
        decision: 'approve',
        expected_recipient: 'xena@target.example',
      });
      assert.equal(personMismatchRes.status, 409, JSON.stringify(personMismatchRes.json));
      assert.equal(personMismatchRes.json.error.code, 'PROPOSAL_TARGET_MISMATCH');

      // Direct advanceRepCadenceStep target-binding check when primary_email_norm mutates before dispatch
      const todayUtc = new Date().toISOString().slice(0, 10);
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_people SET primary_email_norm = 'yuri-renamed@other.example' WHERE id = $1`,
        [p2.id],
      );
      const driftedAdvance = await advanceRepCadenceStep(fx.workerDeps, fx.adminActor, runMbMismatch.id, {
        hasApprovalWarrant: true,
        expectedStepIndex: 0,
        expectedPersonId: p2.id,
        expectedMailboxId: fx.mailbox.id,
        expectedRecipientEmail: 'yuri@target.example',
      });
      assert.equal(driftedAdvance.outcome, 'noop');
      assert.equal(driftedAdvance.reason, 'target_recipient_changed');
      assert.equal(fx.sentMailboxEmails.length, 0);

      // Verify zero dispatch claim and zero daily send cap consumed on drifted abort
      const driftedClaims = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT count(*)::int AS n FROM public.crm_cadence_dispatch_claims WHERE run_id = $1`,
          [runMbMismatch.id],
        )
      ).rows[0].n;
      assert.equal(driftedClaims, 0, 'Drifted target abort must NOT commit a dispatch claim');
      const driftedDaily = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT COALESCE(SUM(send_count), 0)::int AS n FROM public.crm_mailbox_daily_sends WHERE mailbox_id = $1 AND send_date_utc = $2::date`,
          [fx.mailbox.id, todayUtc],
        )
      ).rows[0].n;
      assert.equal(driftedDaily, 0, 'Drifted target abort must NOT consume daily send cap');

      // Also test drift happening MID-FLIGHT between snapshot and FOR UPDATE OF r SKIP LOCKED!
      const wrappedPhase2 = Object.create(fx.phase2);
      let mutatedMidFlight = false;
      wrappedPhase2.getRecipientConsentAndDailyCount = async (...args) => {
        const out = await fx.phase2.getRecipientConsentAndDailyCount(...args);
        if (!mutatedMidFlight) {
          mutatedMidFlight = true;
          await withOrgWriteQuery(
            appPool,
            orgId,
            `UPDATE public.crm_people SET primary_email_norm = 'zoe-changed-midflight@target.example' WHERE id = $1`,
            [p1.id],
          );
        }
        return out;
      };
      const midFlightDrift = await advanceRepCadenceStep(
        { ...fx.workerDeps, phase2: wrappedPhase2 },
        fx.adminActor,
        runSelf.id,
        {
          hasApprovalWarrant: true,
          expectedStepIndex: 0,
          expectedPersonId: p1.id,
          expectedMailboxId: fx.mailbox.id,
          expectedRecipientEmail: 'zoe@target.example',
        },
      );
      assert.equal(midFlightDrift.outcome, 'noop', 'FOR UPDATE claim must abort when email changes mid-flight');
      assert.equal(fx.sentMailboxEmails.length, 0);
      const midFlightClaims = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT count(*)::int AS n FROM public.crm_cadence_dispatch_claims WHERE run_id = $1`,
          [runSelf.id],
        )
      ).rows[0].n;
      assert.equal(midFlightClaims, 0, 'Mid-flight email drift must NOT commit dispatch claim or consume daily cap');

      // -------------------------------------------------------------------
      // 4. Concurrent Promise.all Approve clicks: 1 warrant minted/consumed, 1 email sent, 2nd gets 409
      // -------------------------------------------------------------------
      const { run: runConc, proposalId: propConc } = await enrollAgentCadence(p4.id, 'concurrent_approve');
      const [c1, c2] = await Promise.all([
        fx.api('POST', `/v1/agent-proposals/${propConc}/decide`, {
          decision: 'approve',
          expected_recipient: 'wes@target.example',
        }),
        fx.api('POST', `/v1/agent-proposals/${propConc}/decide`, {
          decision: 'approve',
          expected_recipient: 'wes@target.example',
        }),
      ]);
      const statuses = [c1.status, c2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409], `Expected [200, 409], got ${JSON.stringify([c1, c2])}`);
      const winner = c1.status === 200 ? c1 : c2;
      const loser = c1.status === 409 ? c1 : c2;
      assert.equal(winner.json.status, 'executed');
      assert.equal(loser.json.error.code, 'PROPOSAL_ALREADY_DECIDED');
      assert.equal(fx.sentMailboxEmails.length, 1, 'Concurrent Approve clicks must send EXACTLY 1 email');

      const concWarrants = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT action_id, status FROM public.crm_local_warrants WHERE target = $1`,
        [`cadence:${runConc.id}`],
      );
      assert.equal(concWarrants.rows.length, 1, 'Concurrent Approve clicks must mint EXACTLY 1 warrant (0 orphans)');
      assert.equal(concWarrants.rows[0].status, 'consumed');

      // -------------------------------------------------------------------
      // 5. Non-admin rep Approve returns 202 pending_approval, reverts proposal to 'pending',
      //    then admin-approved warrant completes dispatch cleanly
      // -------------------------------------------------------------------
      const { run: runRep, proposalId: propRep } = await enrollAgentCadence(p5.id, 'rep_pending_approval');
      const repApprove = await fx.api(
        'POST',
        `/v1/agent-proposals/${propRep}/decide`,
        { decision: 'approve', expected_recipient: 'val@target.example' },
        { 'x-archway-actor-id': 'user:rep_alice', 'x-archway-role': 'rep' },
      );
      assert.equal(repApprove.status, 202, JSON.stringify(repApprove.json));
      assert.equal(repApprove.json.status, 'pending_approval');
      assert.ok(repApprove.json.actionId?.startsWith('act_local_'));
      assert.ok(repApprove.json.approvalUrl?.includes(repApprove.json.actionId));
      assert.equal(fx.sentMailboxEmails.length, 1);

      const repPropAfter202 = (
        await withOrgReadQuery(appPool, orgId, `SELECT status, ledger_action_id FROM public.crm_agent_proposals WHERE id = $1`, [
          propRep,
        ])
      ).rows[0];
      assert.equal(repPropAfter202.status, 'pending', '202 pending_approval must revert proposal back to pending');

      const adminApproveWarrant = await fx.api('POST', `/v1/warrants/${repApprove.json.actionId}/approve`, {});
      assert.equal(adminApproveWarrant.status, 200, JSON.stringify(adminApproveWarrant.json));
      assert.ok(adminApproveWarrant.json.warrant_token);

      // -------------------------------------------------------------------
      // 6. Released dispatch claim + pre-reclaim error cleanly reverts proposal to 'pending'
      // -------------------------------------------------------------------
      const seedReleasedDispatchClaim = async (runId, suffix) => {
        await withOrgWriteQuery(
          appPool,
          orgId,
          `INSERT INTO public.crm_cadence_dispatch_claims (org_id, run_id, step_index, transport)
           VALUES ($1, $2, 0, 'adapter')`,
          [orgId, runId],
        );
        await withOrgWriteQuery(
          appPool,
          orgId,
          `UPDATE public.crm_cadence_dispatch_claims
           SET receipt_id = $3, acknowledged_at = now()
           WHERE org_id = $1 AND run_id = $2 AND step_index = 0`,
          [orgId, runId, `${CADENCE_DISPATCH_RELEASED_PREFIX}ops_admin:${suffix}`],
        );
      };
      await seedReleasedDispatchClaim(runRep.id, '1');
      const origApproveWithWarrant = await fx.api(
        'POST',
        `/v1/agent-proposals/${propRep}/decide`,
        {
          decision: 'approve',
          expected_recipient: 'val@target.example',
          warrant_token: adminApproveWarrant.json.warrant_token,
        },
        { 'x-archway-actor-id': 'user:rep_alice', 'x-archway-role': 'rep' },
      );
      assert.equal(origApproveWithWarrant.status, 200, JSON.stringify(origApproveWithWarrant.json));
      assert.equal(origApproveWithWarrant.json.status, 'executed');
      assert.equal(fx.sentMailboxEmails.length, 2);

      // Verify pre-reclaim error after operator release reverts cleanly via decideCadenceSendProposal
      const p6 = await mkPerson('Uma', 'uma@target.example');
      const { run: runRel, proposalId: propRel } = await enrollAgentCadence(p6.id, 'released_claim_revert');
      await seedReleasedDispatchClaim(runRel.id, '2');
      // Temporarily mark mailbox connect_binding_ref to throw an unexpected transport/token error BEFORE reclaim
      // by deleting the cadence_runs row? No, that happens after preflight. Use a fresh app with failing resolveConnectToken or
      // simulate pre-reclaim throw directly through decideCadenceSendProposal!
      const { decideCadenceSendProposal } = await import('../dist/cadence-proposal-decide.js');
      const { CrmWave6Repository } = await import('@archwayai/crm-db');
      const { PostgresLocalActionLedger } = await import('@archwayai/crm-mcp');
      const wave6 = new CrmWave6Repository(appPool);
      const propRelRow = await wave6.getAgentProposal(fx.adminActor, propRel);
      const failingPhase2 = Object.create(fx.phase2);
      failingPhase2.getCommercialEligibilityFlags = async () => {
        throw new Error('transient_pre_reclaim_db_glitch');
      };
      const localLedger = new PostgresLocalActionLedger({
        pool: appPool,
        signingSecret: LOCAL_AUTH_SECRET,
        defaultOrgId: orgId,
      });
      await assert.rejects(
        () =>
          decideCadenceSendProposal(
            {
              workerDeps: { ...fx.workerDeps, phase2: failingPhase2 },
              wave6,
              phase2: fx.phase2,
              effectiveLedger: localLedger,
              emitEvent: async () => {},
              isAgentActor: () => false,
            },
            fx.adminActor,
            propRelRow,
            { decision: 'approve', expected_recipient: 'uma@target.example' },
          ),
        /transient_pre_reclaim_db_glitch/,
      );
      const propRelAfter = (
        await withOrgReadQuery(appPool, orgId, `SELECT status FROM public.crm_agent_proposals WHERE id = $1`, [propRel])
      ).rows[0];
      assert.equal(
        propRelAfter.status,
        'pending',
        'Pre-reclaim error with only a released dispatch claim must cleanly revert proposal to pending (not wedge approved)',
      );
    });

    it('4.5 hardening regressions: isolates cross-token public booking / cross-record compose / cross-actor CSV stale claims with ZERO PII leak, and closes quote issue pre-commit crash double-send window', async () => {
      const orgId = `org_idem45_hard_${randomBytes(4).toString('hex')}`;
      let crashMarkQuoteIssuedOnce = false;
      let failTransactionalMailOnce = false;
      const fx = await setupWorkspace(orgId, {
        useLiveTransactionalMail: true,
        onTransactionalSend: async () => {
          if (failTransactionalMailOnce) {
            failTransactionalMailOnce = false;
            throw new Error('simulated SMTP 503 before provider acceptance');
          }
        },
        wrapRepo: (repo) => {
          const origMark = repo.markQuoteIssued.bind(repo);
          repo.markQuoteIssued = async (...args) => {
            if (crashMarkQuoteIssuedOnce) {
              crashMarkQuoteIssuedOnce = false;
              throw new Error('simulated crash after mail.send() before markQuoteIssued() commit');
            }
            return origMark(...args);
          };
        },
      });

      // =====================================================================
      // 1. Cross-token public booking stale claim collision -> ZERO PII leak
      // =====================================================================
      const portalA = await fx.api('POST', '/v1/portals/tokens', {
        kind: 'booking_link',
        slug: 'link_alpha',
        config: { host_owner_id: 'user:host_alpha', duration_minutes: 30 },
      });
      const portalB = await fx.api('POST', '/v1/portals/tokens', {
        kind: 'booking_link',
        slug: 'link_beta',
        config: { host_owner_id: 'user:host_beta', duration_minutes: 30 },
      });
      assert.equal(portalA.status, 201);
      assert.equal(portalB.status, 201);
      const tokenA = portalA.json.token;
      const tokenB = portalB.json.token;

      const sharedBookKey = `shared_booking_key_${randomBytes(4).toString('hex')}`;
      const guestAPayload = {
        guest_name: 'Guest Alpha Secret',
        guest_email: 'guest.alpha.pii@secret.example',
        company_name: 'Alpha Secret Corp',
        slot_start_at: futureBusinessSlotIso(8),
        duration_minutes: 30,
        timezone: 'UTC',
      };
      const guestBPayload = {
        guest_name: 'Guest Beta Independent',
        guest_email: 'guest.beta@other.example',
        company_name: 'Beta Corp',
        slot_start_at: futureBusinessSlotIso(9),
        duration_minutes: 30,
        timezone: 'UTC',
      };

      // Guest A completes booking on Link A with sharedBookKey
      const bookARes = await fx.app.fetch(
        new Request(`http://local/v1/public/bookings/${encodeURIComponent(tokenA)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': sharedBookKey },
          body: JSON.stringify(guestAPayload),
        }),
      );
      const bookAJson = await bookARes.json();
      assert.equal(bookARes.status, 201, JSON.stringify(bookAJson));

      // Seed a stale (>120s) in_progress idempotency claim for Link B with the SAME Idempotency-Key
      // (simulating Guest B starting a booking on Link B and crashing BEFORE crm_bookings INSERT)
      const { createHash } = await import('node:crypto');
      const { buildRestIdempotencyActorScope, computeRestIdempotencyDigest } = await import('@archwayai/crm-db');
      const tokenBSha = createHash('sha256').update(tokenB).digest('hex');
      const scopeB = buildRestIdempotencyActorScope(
        `public_booking:${tokenBSha.slice(0, 32)}`,
        'POST',
        '/v1/public/bookings/:token',
      );
      const digestB = computeRestIdempotencyDigest(
        'POST',
        `/v1/public/bookings/${encodeURIComponent(tokenB)}`,
        JSON.stringify(guestBPayload),
      );
      await withOrgWriteQuery(
        appPool,
        orgId,
        `INSERT INTO public.crm_rest_idempotency_keys
           (org_id, actor_scope, idempotency_key, request_digest_sha256, state, created_at, updated_at, expires_at)
         VALUES ($1, $2, $3, $4, 'in_progress', now() - interval '120 seconds', now() - interval '120 seconds', now() + interval '15 minutes')`,
        [orgId, scopeB, sharedBookKey, digestB],
      );

      // Guest B retries on Link B with colliding Idempotency-Key -> MUST NOT leak Guest A's booking!
      const bookBRes = await fx.app.fetch(
        new Request(`http://local/v1/public/bookings/${encodeURIComponent(tokenB)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': sharedBookKey },
          body: JSON.stringify(guestBPayload),
        }),
      );
      const bookBJson = await bookBRes.json();
      assert.equal(bookBRes.status, 201, JSON.stringify(bookBJson));
      assert.notEqual(bookBRes.headers.get('x-idempotency-reconciled'), 'true');
      assert.notEqual(bookBJson.booking.id, bookAJson.booking.id, 'Link B must NEVER return Link A booking');
      assert.equal(bookBJson.booking.guest_email_norm, 'guest.beta@other.example');
      assert.doesNotMatch(JSON.stringify(bookBJson), /guest\.alpha\.pii@secret\.example|Guest Alpha Secret/);

      // =====================================================================
      // 2. Cross-record compose-email & cross-actor chunked CSV stale claim scoping
      // =====================================================================
      const pA = (
        await fx.api('POST', '/v1/objects/person/records', {
          first_name: 'Alice',
          last_name: 'Compose',
          primary_email_norm: 'alice.compose@a.example',
          consent_state: 'granted',
        })
      ).json.record;
      const pB = (
        await fx.api('POST', '/v1/objects/person/records', {
          first_name: 'Bob',
          last_name: 'Compose',
          primary_email_norm: 'bob.compose@b.example',
          consent_state: 'granted',
        })
      ).json.record;

      const sharedComposeKey = `shared_compose_key_${randomBytes(4).toString('hex')}`;
      const composeA = await fx.api(
        'POST',
        `/v1/objects/person/records/${pA.id}/compose-email`,
        {
          to_email: 'alice.compose@a.example',
          subject: 'Confidential for Alice',
          text: 'Private pricing for Alice only.',
          mailbox_id: fx.mailbox.id,
        },
        { 'idempotency-key': sharedComposeKey },
      );
      assert.equal(composeA.status, 201, JSON.stringify(composeA.json));

      const composeBPayload = {
        to_email: 'bob.compose@b.example',
        subject: 'Hello Bob',
        text: 'Message for Bob.',
        mailbox_id: fx.mailbox.id,
      };
      const composeBPath = `/v1/objects/person/records/${pB.id}/compose-email`;
      const composeBScope = buildRestIdempotencyActorScope('user:founder_admin', 'POST', composeBPath);
      const composeBDigest = computeRestIdempotencyDigest('POST', composeBPath, JSON.stringify(composeBPayload));
      await withOrgWriteQuery(
        appPool,
        orgId,
        `INSERT INTO public.crm_rest_idempotency_keys
           (org_id, actor_scope, idempotency_key, request_digest_sha256, state, created_at, updated_at, expires_at)
         VALUES ($1, $2, $3, $4, 'in_progress', now() - interval '120 seconds', now() - interval '120 seconds', now() + interval '15 minutes')`,
        [orgId, composeBScope, sharedComposeKey, composeBDigest],
      );
      const composeBRetry = await fx.api('POST', composeBPath, composeBPayload, {
        'idempotency-key': sharedComposeKey,
      });
      // Must NEVER replay Alice's confidential compose-email response (returns 409 IDEMPOTENCY_KEY_REUSED from intent digest check)
      assert.equal(composeBRetry.status, 409, JSON.stringify(composeBRetry.json));
      assert.doesNotMatch(JSON.stringify(composeBRetry.json), /Confidential for Alice|Private pricing for Alice/);

      // Cross-actor chunked CSV stale claim scoping
      const sharedCsvKey = `shared_csv_key_${randomBytes(4).toString('hex')}`;
      const csvActorA = await fx.api(
        'POST',
        '/v1/bulk/csv/chunked',
        {
          object_slug: 'company',
          unique_field: 'domain_norm',
          csv_text: 'Name,Domain\nActorACo,actora.example',
          chunk_size: 10,
        },
        { 'idempotency-key': sharedCsvKey, 'x-archway-actor-id': 'user:actor_a' },
      );
      assert.equal(csvActorA.status, 201, JSON.stringify(csvActorA.json));

      const csvActorBPayload = {
        object_slug: 'company',
        unique_field: 'domain_norm',
        csv_text: 'Name,Domain\nActorBCo,actorb.example',
        chunk_size: 10,
      };
      const csvBScope = buildRestIdempotencyActorScope('user:actor_b', 'POST', '/v1/bulk/csv/chunked');
      const csvBDigest = computeRestIdempotencyDigest('POST', '/v1/bulk/csv/chunked', JSON.stringify(csvActorBPayload));
      await withOrgWriteQuery(
        appPool,
        orgId,
        `INSERT INTO public.crm_rest_idempotency_keys
           (org_id, actor_scope, idempotency_key, request_digest_sha256, state, created_at, updated_at, expires_at)
         VALUES ($1, $2, $3, $4, 'in_progress', now() - interval '120 seconds', now() - interval '120 seconds', now() + interval '15 minutes')`,
        [orgId, csvBScope, sharedCsvKey, csvBDigest],
      );
      const csvActorB = await fx.api('POST', '/v1/bulk/csv/chunked', csvActorBPayload, {
        'idempotency-key': sharedCsvKey,
        'x-archway-actor-id': 'user:actor_b',
      });
      assert.equal(csvActorB.status, 201, JSON.stringify(csvActorB.json));
      assert.notEqual(csvActorB.headers.get('x-idempotency-reconciled'), 'true');
      assert.notEqual(csvActorB.json.manifestId, csvActorA.json.manifestId, 'Actor B must NEVER replay Actor A manifest');

      // =====================================================================
      // 3. Quote issue crash AFTER mail.send() acceptance & BEFORE markQuoteIssued() commit
      //    -> stale >60s retry returns 409 IDEMPOTENCY_RECEIPT_UNCERTAIN with ZERO duplicate email!
      // =====================================================================
      const compRes = await fx.api('POST', '/v1/objects/company/records', {
        name: 'PreCommit Crash Co',
        domain_norm: 'precommit-crash.example',
      });
      const dealRes = await fx.api('POST', '/v1/objects/deal/records', {
        title: 'PreCommit Crash Deal',
        company_id: compRes.json.record.id,
        stage_slug: 'proposal',
        amount_cents: 500000,
        currency: 'USD',
      });
      const quote1Res = await fx.api('POST', `/v1/deals/${dealRes.json.record.id}/quotes`, {
        title: 'Crash-Window Quote',
        currency: 'USD',
        recipient_email: 'cfo@precommit-crash.example',
        line_items: [{ name: 'Enterprise Plan', quantity: 1, unit_price_cents: 500000 }],
      });
      assert.equal(quote1Res.status, 201);
      const quote1Id = quote1Res.json.quote.id;

      const quoteCrashKey = `idem_quote_crash_${randomBytes(4).toString('hex')}`;
      const quoteIssuePayload = { recipient_email: 'cfo@precommit-crash.example' };
      const countQuoteEmails = () =>
        fx.sentTransactionalEmails.filter((m) => m.category === 'quote_proposal').length;
      assert.equal(countQuoteEmails(), 0);
      crashMarkQuoteIssuedOnce = true;

      const crashedIssue = await fx.api('POST', `/v1/quotes/${quote1Id}/issue`, quoteIssuePayload, {
        'idempotency-key': quoteCrashKey,
      });
      assert.equal(crashedIssue.status, 500, 'Expected simulated post-send crash error');
      assert.equal(countQuoteEmails(), 1, 'mail.send() accepted the quote email before crash');

      // Verify reserveQuoteIssueDispatch ALREADY durably persisted delivery_status='queued' & rest_idempotency_key
      const quoteAfterCrash = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT status, delivery_status, rest_idempotency_key FROM public.crm_quotes WHERE id = $1`,
          [quote1Id],
        )
      ).rows[0];
      assert.equal(quoteAfterCrash.status, 'draft');
      assert.equal(quoteAfterCrash.delivery_status, 'queued');
      assert.equal(quoteAfterCrash.rest_idempotency_key, quoteCrashKey);

      // Re-seed stale (>120s) in_progress idempotency claim (as left by abrupt SIGKILL crash before finally/release)
      const quotePath = `/v1/quotes/${quote1Id}/issue`;
      const quoteScope = buildRestIdempotencyActorScope('user:founder_admin', 'POST', quotePath);
      const quoteDigest = computeRestIdempotencyDigest('POST', quotePath, JSON.stringify(quoteIssuePayload));
      await withOrgWriteQuery(
        appPool,
        orgId,
        `INSERT INTO public.crm_rest_idempotency_keys
           (org_id, actor_scope, idempotency_key, request_digest_sha256, state, created_at, updated_at, expires_at)
         VALUES ($1, $2, $3, $4, 'in_progress', now() - interval '120 seconds', now() - interval '120 seconds', now() + interval '15 minutes')
         ON CONFLICT (org_id, actor_scope, idempotency_key) DO UPDATE
           SET state = 'in_progress', updated_at = now() - interval '120 seconds'`,
        [orgId, quoteScope, quoteCrashKey, quoteDigest],
      );

      // Retry with same Idempotency-Key after >60s -> MUST return 409 IDEMPOTENCY_RECEIPT_UNCERTAIN, ZERO duplicate email!
      const staleRetryQuote = await fx.api('POST', quotePath, quoteIssuePayload, {
        'idempotency-key': quoteCrashKey,
      });
      assert.equal(staleRetryQuote.status, 409, JSON.stringify(staleRetryQuote.json));
      assert.equal(staleRetryQuote.json.error.code, 'IDEMPOTENCY_RECEIPT_UNCERTAIN');
      assert.equal(staleRetryQuote.json.error.details.delivery_status, 'queued');
      assert.equal(countQuoteEmails(), 1, 'Stale quote retry after pre-commit crash MUST send ZERO duplicate emails');

      // Even a retry with a DIFFERENT Idempotency-Key while delivery_status='queued' fails closed!
      const freshKeyRetryQuote = await fx.api('POST', quotePath, quoteIssuePayload, {
        'idempotency-key': `fresh_key_${randomBytes(4).toString('hex')}`,
      });
      assert.equal(freshKeyRetryQuote.status, 409, JSON.stringify(freshKeyRetryQuote.json));
      assert.equal(freshKeyRetryQuote.json.error.code, 'QUOTE_DELIVERY_UNCERTAIN');
      assert.equal(countQuoteEmails(), 1);

      // Clean pre-acceptance mail failure transitions delivery_status='failed' and allows safe retry!
      const quote2Res = await fx.api('POST', `/v1/deals/${dealRes.json.record.id}/quotes`, {
        title: 'Retryable Pre-Acceptance Failure Quote',
        currency: 'USD',
        recipient_email: 'buyer2@precommit-crash.example',
        line_items: [{ name: 'Starter Plan', quantity: 1, unit_price_cents: 100000 }],
      });
      assert.equal(quote2Res.status, 201);
      const quote2Id = quote2Res.json.quote.id;
      const quote2Key = `idem_quote_retryable_${randomBytes(4).toString('hex')}`;
      failTransactionalMailOnce = true;

      const failedFirst = await fx.api(
        'POST',
        `/v1/quotes/${quote2Id}/issue`,
        { recipient_email: 'buyer2@precommit-crash.example' },
        { 'idempotency-key': quote2Key },
      );
      assert.equal(failedFirst.status, 500);
      const q2AfterFail = (
        await withOrgReadQuery(appPool, orgId, `SELECT status, delivery_status FROM public.crm_quotes WHERE id = $1`, [quote2Id])
      ).rows[0];
      assert.equal(q2AfterFail.status, 'draft');
      assert.equal(q2AfterFail.delivery_status, 'failed');

      const retrySuccess = await fx.api(
        'POST',
        `/v1/quotes/${quote2Id}/issue`,
        { recipient_email: 'buyer2@precommit-crash.example' },
        { 'idempotency-key': quote2Key },
      );
      assert.equal(retrySuccess.status, 200, JSON.stringify(retrySuccess.json));
      assert.equal(retrySuccess.json.status, 'sent');
      assert.equal(countQuoteEmails(), 2);
    });
  },
);
