import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  CADENCE_DISPATCH_RELEASED_PREFIX,
  createCrmPool,
  CrmBuyerEffectOutboxRepository,
  CrmEnterpriseRepository,
  CrmLocalWarrantRepository,
  CrmPhase2Repository,
  CrmRepository,
  withOrgReadQuery,
  withOrgTx,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { advanceRepCadenceStep, enrollRepCadence } from '@archwayai/crm-workers';
import { runWorkerTickForOrg } from '../../../packages/workers/dist/runner.js';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe(
  'Solo-Founder Delivery & Operations Health API + Export Completeness Headers (Live PG18 + crm_app FORCE RLS)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(4).toString('hex');
    const scratchDb = `crm_ops_health_${suffix}`;
    const appRole = `crm_ops_app_${suffix}`;
    const appPassword = `crm_ops_pw_${suffix}_2026!`;
    const ORG_A = `org_ops_a_${suffix}`;
    const ORG_B = `org_ops_b_${suffix}`;
    const ADMIN_TOKEN = 'ops_health_admin_token_at_least_32_bytes_0123456';
    const VIEWER_TOKEN = 'ops_health_viewer_token_at_least_32_bytes_012345';
    const REP_TOKEN = 'ops_health_rep_token_at_least_32_bytes_012345678';

    let serverPool;
    let adminPool;
    let appPool;
    let repo;
    let phase2;
    let outbox;
    let warrants;
    let mailTransport;
    let events;
    let app;

    const adminCtx = {
      orgId: ORG_A,
      actorId: 'founder_admin',
      actorKind: 'person',
      sourceKind: 'api',
      role: 'admin',
    };

    const fetchApi = (method, path, body, { bearer = ADMIN_TOKEN, orgId = ORG_A } = {}) =>
      app.fetch(
        new Request(`http://local${path}`, {
          method,
          headers: {
            authorization: `Bearer ${bearer}`,
            'x-archway-org-id': orgId,
            'content-type': 'application/json',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      events = new FixtureEvents();
      mailTransport = new SandboxMailTransport();

      serverPool = createCrmPool(ADMIN_URL, { max: 2 });
      serverPool.on('error', () => {});
      await serverPool.query(`CREATE DATABASE ${scratchDb}`);

      const adminUrl = new URL(ADMIN_URL);
      adminUrl.pathname = `/${scratchDb}`;
      adminPool = createCrmPool(adminUrl.toString(), { max: 4 });
      adminPool.on('error', () => {});
      await applyCrmMigrations(adminPool, { appRole, appPassword });

      const appUrl = new URL(adminUrl.toString());
      appUrl.username = appRole;
      appUrl.password = appPassword;
      appPool = createCrmPool(appUrl.toString(), { max: 6 });
      appPool.on('error', () => {});

      repo = new CrmRepository(appPool);
      phase2 = new CrmPhase2Repository(appPool, repo);
      outbox = new CrmBuyerEffectOutboxRepository(appPool);
      warrants = new CrmLocalWarrantRepository(appPool);

      const created = createCrmApp({
        repo,
        events,
        mail: mailTransport,
        mailFrom: 'founder@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'ops_health_reply_signing_secret_32_bytes_min_01',
        portalSigningSecret: 'ops_health_portal_signing_secret_32_bytes_min_0',
        auth: {
          standaloneToken: ADMIN_TOKEN,
          defaultOrgId: ORG_A,
          verifyToken: async (tok, headers) => {
            const orgId = headers.get('x-archway-org-id') ?? ORG_A;
            if (tok === ADMIN_TOKEN) {
              return { orgId, actorId: 'founder_admin', actorKind: 'person', sourceKind: 'api', role: 'admin' };
            }
            if (tok === VIEWER_TOKEN) {
              return { orgId, actorId: 'readonly_viewer', actorKind: 'person', sourceKind: 'api', role: 'read_only' };
            }
            if (tok === REP_TOKEN) {
              return { orgId, actorId: 'sales_rep', actorKind: 'person', sourceKind: 'api', role: 'rep' };
            }
            return null;
          },
        },
      });
      app = created.app;

      const pack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
      );
      for (const orgId of [ORG_A, ORG_B]) {
        const res = await fetchApi('PUT', '/v1/config', { pack, dryRun: false }, { orgId });
        assert.equal(res.status, 200, `failed to seed pack for ${orgId}`);
      }
      await events.settleHooks().catch(() => {});
    });

    after(async () => {
      await events?.settleHooks().catch(() => {});
      await appPool?.end().catch(() => {});
      await adminPool?.end().catch(() => {});
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratchDb} WITH (FORCE)`).catch(() => {});
      await serverPool?.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
      await serverPool?.end().catch(() => {});
    });

    it('aggregates all 5 health categories, enforces RBAC and tenant isolation, resolves cadence dispatches (confirm_sent & release_for_retry), retries buyer effects, and emits export completeness headers', async () => {
      // 1. Seed mailboxes: 1 healthy Gmail, 1 unhealthy M365 with pending @odata.nextLink, 1 revoked Gmail, 1 Gmail with incomplete reconciliation
      const healthyMailbox = await phase2.createMailbox(adminCtx, {
        email_address: 'healthy@founder.example',
        provider: 'gmail',
        connect_binding_ref: 'connect:google-workspace/founder-healthy',
      });
      const freshSyncIso = new Date().toISOString();
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_mailboxes SET cursor_json = $2::jsonb WHERE id = $1`,
        [
          healthyMailbox.id,
          JSON.stringify({
            historyId: '500',
            syncHealth: 'healthy',
            lastSyncedAt: freshSyncIso,
            lastHealthySyncAt: freshSyncIso,
          }),
        ],
      );
      const gmailReconcilingMailbox = await phase2.createMailbox(adminCtx, {
        email_address: 'gmail-reconciling@founder.example',
        provider: 'gmail',
        connect_binding_ref: 'connect:google-workspace/founder-reconciling',
      });
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_mailboxes SET cursor_json = $2::jsonb WHERE id = $1`,
        [
          gmailReconcilingMailbox.id,
          JSON.stringify({
            historyId: '100',
            syncHealth: 'degraded',
            lastSyncError: 'gmail_reconcile_incomplete',
            reconciliationRequired: true,
            gmailReconcilePending: true,
            gmailReconcileNextPageToken: 'page_11',
            gmailReconcileTargetHistoryId: '9100',
            gmailReconcilePagesProcessed: 10,
            pendingPages: true,
            hasPendingPages: true,
          }),
        ],
      );
      const m365Mailbox = await phase2.createMailbox(adminCtx, {
        email_address: 'm365-paged@founder.example',
        provider: 'm365',
        connect_binding_ref: 'connect:microsoft-365/founder-m365',
      });
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_mailboxes
         SET cursor_json = $2::jsonb
         WHERE id = $1`,
        [
          m365Mailbox.id,
          JSON.stringify({
            inboxNextLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=page2',
            syncHealth: 'healthy',
          }),
        ],
      );
      const revokedMailbox = await phase2.createMailbox(adminCtx, {
        email_address: 'revoked@founder.example',
        provider: 'gmail',
        connect_binding_ref: 'connect:google-workspace/founder-revoked',
      });
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_mailboxes SET status = 'revoked' WHERE id = $1`,
        [revokedMailbox.id],
      );

      // 2. Seed contacts (including 1 consent-suppressed) + company + deal
      const company = await repo.createRecord(adminCtx, 'company', {
        name: 'Harbor Ops Buyer LLC',
        domain_norm: 'harborops.example',
      });
      const personAwaiting = await repo.createRecord(adminCtx, 'person', {
        first_name: 'Maya',
        last_name: 'Awaiting',
        primary_email_norm: 'maya.awaiting@harborops.example',
        company_id: company.id,
      });
      const personUnknown = await repo.createRecord(adminCtx, 'person', {
        first_name: 'Liam',
        last_name: 'Unknown',
        primary_email_norm: 'liam.unknown@harborops.example',
        company_id: company.id,
      });
      const personRetry = await repo.createRecord(adminCtx, 'person', {
        first_name: 'Nora',
        last_name: 'Retry',
        primary_email_norm: 'nora.retry@harborops.example',
        company_id: company.id,
      });
      const personWithdrawn = await repo.createRecord(adminCtx, 'person', {
        first_name: 'Owen',
        last_name: 'OptedOut',
        primary_email_norm: 'owen.optedout@harborops.example',
        company_id: company.id,
      });
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_people SET consent_state = 'withdrawn' WHERE id = $1`,
        [personWithdrawn.id],
      );

      // 3. Seed 4 cadence runs:
      //    - runAwaiting: unacknowledged claim < 5m (awaiting_receipt)
      //    - runUnknown: unacknowledged claim > 5m (unknown_outcome), 2 steps so confirm_sent advances to step 1
      //    - runRetry: unacknowledged claim > 5m (unknown_outcome), 1 step so release_for_retry + worker completes it
      //    - runConsentStopped: status = 'stopped_consent'
      const workerDeps = { pool: appPool, repo, phase2 };
      const stepSpec = [
        { delay_hours: 0, subject: 'Step 1', body_text: 'Hello {{first_name}}' },
        { delay_hours: 24, subject: 'Step 2', body_text: 'Follow up {{first_name}}' },
      ];
      const runAwaiting = await enrollRepCadence(workerDeps, adminCtx, {
        mailbox_id: healthyMailbox.id,
        person_id: personAwaiting.id,
        cadence_slug: 'founder_intro',
        steps: stepSpec,
      });
      const runUnknown = await enrollRepCadence(workerDeps, adminCtx, {
        mailbox_id: healthyMailbox.id,
        person_id: personUnknown.id,
        cadence_slug: 'founder_followup',
        steps: stepSpec,
      });
      const runRetry = await enrollRepCadence(workerDeps, adminCtx, {
        mailbox_id: healthyMailbox.id,
        person_id: personRetry.id,
        cadence_slug: 'founder_retry_seq',
        steps: [{ delay_hours: 0, subject: 'Retry Hello', body_text: 'Checking in {{first_name}}' }],
      });
      const runConsentStopped = await enrollRepCadence(workerDeps, adminCtx, {
        mailbox_id: healthyMailbox.id,
        person_id: personWithdrawn.id,
        cadence_slug: 'founder_stopped_seq',
        steps: [{ delay_hours: 0, subject: 'Stopped', body_text: 'Never send' }],
      });
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_cadence_runs SET status = 'stopped_consent', stopped_reason = 'Recipient withdrew consent' WHERE id = $1`,
        [runConsentStopped.id],
      );

      // Push runRetry next_run_at slightly into the future so we can verify release_for_retry pulls it to <= now().
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_cadence_runs SET next_run_at = now() + interval '4 hours' WHERE id = $1`,
        [runRetry.id],
      );

      // Insert unacknowledged claims via crm_app (only uses authorized INSERT columns!).
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `INSERT INTO public.crm_cadence_dispatch_claims (org_id, run_id, step_index, transport)
         VALUES ($1, $2, 0, 'adapter'), ($1, $3, 0, 'adapter'), ($1, $4, 0, 'adapter')`,
        [ORG_A, runAwaiting.id, runUnknown.id, runRetry.id],
      );
      // Backdate runUnknown and runRetry claimed_at by 12 minutes using adminPool (simulating >5m stale claims).
      await withOrgTx(adminPool, ORG_A, async (client) => {
        await client.query(
          `UPDATE public.crm_cadence_dispatch_claims
           SET claimed_at = now() - interval '12 minutes'
           WHERE run_id = ANY($1::uuid[])`,
          [[runUnknown.id, runRetry.id]],
        );
      });

      // 4. Seed Buyer Effect Outbox rows:
      //    - 1 dead_letter quote_accepted item (will be retried and drained to completed!)
      //    - 1 active in-flight leased booking_created item (must return 409 BUYER_EFFECT_IN_FLIGHT!)
      const deal = await repo.createRecord(adminCtx, 'deal', {
        title: 'Harbor Annual Plan',
        pipeline_slug: 'default',
        stage_slug: 'proposal',
        amount_cents: 120_000,
        currency: 'USD',
        company_id: company.id,
        primary_person_id: personAwaiting.id,
      });
      const quoteId = randomUUID();
      const deadLetterKey = `quote_accept:${quoteId}`;
      const inFlightKey = `booking_create:${randomUUID()}`;

      await withOrgTx(appPool, ORG_A, async (client) => {
        await outbox.enqueueTx(client, {
          orgId: ORG_A,
          effectKey: deadLetterKey,
          kind: 'quote_accepted',
          payload: {
            quote: {
              id: quoteId,
              version_num: 1,
              title: 'Harbor Annual Quote',
              total_cents: 120_000,
              currency: 'USD',
              signed_at: new Date().toISOString(),
            },
            dealId: deal.id,
            deal: { id: deal.id, title: 'Harbor Annual Plan', owner_id: 'founder_admin' },
            company: { id: company.id, name: 'Harbor Ops Buyer LLC', domain_norm: 'harborops.example' },
            line_items: [],
            signers: [],
            signer: { signer_name: 'Maya Awaiting', signer_email: 'maya.awaiting@harborops.example' },
            dealTransitionedToWon: false,
            wonStageSlug: null,
          },
        });
        await client.query(
          `UPDATE public.crm_buyer_effect_outbox
           SET status = 'dead_letter',
               attempts = 10,
               lease_id = NULL,
               next_attempt_at = NULL,
               last_error = 'mail_sent: temporary provider 503'
           WHERE org_id = $1 AND effect_key = $2`,
          [ORG_A, deadLetterKey],
        );

        await outbox.enqueueTx(client, {
          orgId: ORG_A,
          effectKey: inFlightKey,
          kind: 'booking_created',
          payload: {
            booking_id: randomUUID(),
            host_owner_id: 'founder_admin',
            person_id: personAwaiting.id,
            company_id: company.id,
            guest_name: 'Maya Awaiting',
            guest_email: 'maya.awaiting@harborops.example',
            company_name: 'Harbor Ops Buyer LLC',
            slot_start_at: new Date(Date.now() + 86_400_000).toISOString(),
            slot_end_at: new Date(Date.now() + 88_200_000).toISOString(),
            duration_minutes: 30,
            timezone: 'UTC',
            notes: null,
          },
        });
        await client.query(
          `UPDATE public.crm_buyer_effect_outbox
           SET status = 'retrying',
               attempts = 1,
               lease_id = gen_random_uuid(),
               next_attempt_at = now() + interval '5 minutes',
               last_error = 'calendar_created: timeout'
           WHERE org_id = $1 AND effect_key = $2`,
          [ORG_A, inFlightKey],
        );
      });

      // 5. Seed pending local approval warrant (plus 1 expired pending warrant that must be excluded)
      const pendingActionId = `act_local_ops_${suffix}`;
      await warrants.insertWarrant(ORG_A, {
        actionId: pendingActionId,
        action: 'crm.deal.close_won',
        target: `deal:${deal.id}`,
        subject: `org:${ORG_A}`,
        inputDigestSha256: 'a'.repeat(64),
        status: 'pending',
        requestedBy: 'agent:sdr_bot',
        requestedActorKind: 'agent',
        summary: 'Close Harbor Annual Plan as Won',
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      await warrants.insertWarrant(ORG_A, {
        actionId: `act_local_expired_${suffix}`,
        action: 'crm.quote.send',
        target: `quote:${quoteId}`,
        subject: `org:${ORG_A}`,
        inputDigestSha256: 'b'.repeat(64),
        status: 'pending',
        requestedBy: 'agent:sdr_bot',
        requestedActorKind: 'agent',
        summary: 'Expired pending warrant',
        expiresAt: new Date(Date.now() - 60_000),
      });

      // 6. GET /v1/ops/delivery-health returns all 5 categories accurately
      const healthRes = await fetchApi('GET', '/v1/ops/delivery-health');
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.summary.awaiting_receipt_count, 1);
      assert.equal(health.summary.unknown_outcome_count, 2);
      assert.equal(health.summary.pending_buyer_effects_count, 1);
      assert.equal(health.summary.dead_letter_buyer_effects_count, 1);
      assert.equal(health.summary.unhealthy_mailboxes_count, 3);
      assert.equal(health.summary.pending_approvals_count, 1);
      assert.equal(health.summary.consent_suppressed_people_count, 1);
      assert.equal(health.summary.consent_stopped_cadences_count, 1);
      assert.ok(health.summary.next_scheduled_cadence_at);

      const awaitingRow = health.cadence_dispatches.find((r) => r.run_id === runAwaiting.id);
      const unknownRow = health.cadence_dispatches.find((r) => r.run_id === runUnknown.id);
      assert.equal(awaitingRow?.status, 'awaiting_receipt');
      assert.equal(unknownRow?.status, 'unknown_outcome');
      assert.ok(unknownRow.age_seconds >= 600);
      assert.match(unknownRow.recommended_action, /Sent folder/i);

      // Buyer effects ordered with dead_letter first
      assert.equal(health.buyer_effects[0].effect_key, deadLetterKey);
      assert.equal(health.buyer_effects[0].status, 'dead_letter');
      assert.equal(health.buyer_effects[1].effect_key, inFlightKey);
      assert.equal(health.buyer_effects[1].in_flight, true);

      // Mailbox sync health surfaces M365 nextLink continuation, Gmail incomplete reconciliation, + revoked mailbox cleanly
      const m365Health = health.mailboxes.find((m) => m.id === m365Mailbox.id);
      const gmailRecHealth = health.mailboxes.find((m) => m.id === gmailReconcilingMailbox.id);
      const revokedHealth = health.mailboxes.find((m) => m.id === revokedMailbox.id);
      const healthyHealth = health.mailboxes.find((m) => m.id === healthyMailbox.id);
      assert.equal(m365Health?.healthy, false);
      assert.equal(m365Health?.code, 'm365_continuation_pending');
      assert.equal(gmailRecHealth?.healthy, false);
      assert.equal(gmailRecHealth?.code, 'gmail_reconcile_incomplete');
      assert.equal(gmailRecHealth?.cursor_summary.gmail_reconcile_pending, true);
      assert.equal(gmailRecHealth?.cursor_summary.reconciliation_pages_processed, 10);
      assert.equal(gmailRecHealth?.cursor_summary.has_pending_pages, true);
      assert.match(String(gmailRecHealth?.reason), /10 page/);
      assert.equal(revokedHealth?.healthy, false);
      assert.equal(revokedHealth?.code, 'mailbox_revoked');
      assert.equal(healthyHealth?.healthy, true);

      // Pending approvals link directly to /governance?warrant=...
      assert.equal(health.pending_approvals.length, 1);
      assert.equal(health.pending_approvals[0].action_id, pendingActionId);
      assert.equal(health.pending_approvals[0].tool_name, 'crm.deal.close_won');
      assert.equal(health.pending_approvals[0].review_url, `/governance?warrant=${encodeURIComponent(pendingActionId)}`);

      // Upcoming cadences populated
      assert.ok(health.upcoming_cadences.length >= 3);

      // 7. RBAC enforcement: read_only, rep, and agent principals (shadow_mode & bounded_autonomous)
      //    are ALL rejected with 403 on GET /v1/ops/delivery-health and both POST recovery routes.
      for (const token of [VIEWER_TOKEN, REP_TOKEN]) {
        const denyRead = await fetchApi('GET', '/v1/ops/delivery-health', undefined, { bearer: token });
        assert.equal(denyRead.status, 403);
        assert.equal((await denyRead.json()).error.code, 'FORBIDDEN');

        const denyResolve = await fetchApi(
          'POST',
          `/v1/ops/delivery-health/cadence-dispatches/${runUnknown.id}/0/resolve`,
          { action: 'confirm_sent' },
          { bearer: token },
        );
        assert.equal(denyResolve.status, 403);
        assert.equal((await denyResolve.json()).error.code, 'FORBIDDEN');

        const denyRetry = await fetchApi(
          'POST',
          `/v1/ops/delivery-health/buyer-outbox/${encodeURIComponent(deadLetterKey)}/retry`,
          {},
          { bearer: token },
        );
        assert.equal(denyRetry.status, 403);
        assert.equal((await denyRetry.json()).error.code, 'FORBIDDEN');
      }

      const mintedShadow = await fetchApi('POST', '/v1/agents/principals', {
        slug: `ops_shadow_${suffix}`,
        display_name: 'Ops Shadow Agent',
        autonomy_rung: 'shadow_mode',
        allowed_tools: [],
      });
      assert.equal(mintedShadow.status, 201);
      const shadowAgentKey = (await mintedShadow.json()).api_key;
      assert.ok(shadowAgentKey.startsWith('acrm_ag.'));

      const mintedAutonomous = await fetchApi('POST', '/v1/agents/principals', {
        slug: `ops_auto_${suffix}`,
        display_name: 'Ops Autonomous Agent',
        autonomy_rung: 'bounded_autonomous',
        allowed_tools: [],
      });
      assert.equal(mintedAutonomous.status, 201);
      const autonomousAgentKey = (await mintedAutonomous.json()).api_key;
      assert.ok(autonomousAgentKey.startsWith('acrm_ag.'));

      for (const agentKey of [shadowAgentKey, autonomousAgentKey]) {
        const denyAgentRead = await fetchApi('GET', '/v1/ops/delivery-health', undefined, { bearer: agentKey });
        assert.equal(denyAgentRead.status, 403);
        assert.equal((await denyAgentRead.json()).error.code, 'AGENT_ADMIN_FORBIDDEN');

        const denyAgentResolve = await fetchApi(
          'POST',
          `/v1/ops/delivery-health/cadence-dispatches/${runUnknown.id}/0/resolve`,
          { action: 'confirm_sent' },
          { bearer: agentKey },
        );
        assert.equal(denyAgentResolve.status, 403);
        assert.equal((await denyAgentResolve.json()).error.code, 'AGENT_ADMIN_FORBIDDEN');

        const denyAgentRetry = await fetchApi(
          'POST',
          `/v1/ops/delivery-health/buyer-outbox/${encodeURIComponent(deadLetterKey)}/retry`,
          {},
          { bearer: agentKey },
        );
        assert.equal(denyAgentRetry.status, 403);
        assert.equal((await denyAgentRetry.json()).error.code, 'AGENT_ADMIN_FORBIDDEN');
      }

      // 8. Tenant isolation (FORCE RLS): ORG_B sees empty snapshot and gets 404 on ORG_A IDs
      const orgBHealth = await (await fetchApi('GET', '/v1/ops/delivery-health', undefined, { orgId: ORG_B })).json();
      assert.equal(orgBHealth.summary.awaiting_receipt_count, 0);
      assert.equal(orgBHealth.summary.unknown_outcome_count, 0);
      assert.equal(orgBHealth.summary.dead_letter_buyer_effects_count, 0);
      assert.equal(orgBHealth.summary.pending_approvals_count, 0);
      assert.equal(orgBHealth.summary.unhealthy_mailboxes_count, 0);
      assert.equal(
        (
          await fetchApi(
            'POST',
            `/v1/ops/delivery-health/cadence-dispatches/${runUnknown.id}/0/resolve`,
            { action: 'confirm_sent' },
            { orgId: ORG_B },
          )
        ).status,
        404,
      );
      assert.equal(
        (
          await fetchApi(
            'POST',
            `/v1/ops/delivery-health/buyer-outbox/${encodeURIComponent(deadLetterKey)}/retry`,
            {},
            { orgId: ORG_B },
          )
        ).status,
        404,
      );

      // 9. Resolve cadence dispatch claim: confirm_sent (acknowledges, advances step, idempotent, blocks release_for_retry with 409)
      const confirmRes = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/cadence-dispatches/${runUnknown.id}/0/resolve`,
        { action: 'confirm_sent', receipt_id: 'gmail_msg_confirmed_001', note: 'Verified in Sent folder' },
      );
      assert.equal(confirmRes.status, 200);
      const confirmJson = await confirmRes.json();
      assert.equal(confirmJson.ok, true);
      assert.equal(confirmJson.already_resolved, false);
      assert.equal(confirmJson.receipt_id, 'gmail_msg_confirmed_001');
      assert.equal(confirmJson.current_step, 1);
      assert.equal(confirmJson.run_status, 'active');

      // Repeat confirm_sent is idempotent and does NOT double-advance step
      const confirmRepeat = await (
        await fetchApi('POST', `/v1/ops/delivery-health/cadence-dispatches/${runUnknown.id}/0/resolve`, {
          action: 'confirm_sent',
          receipt_id: 'different_receipt_should_not_overwrite',
        })
      ).json();
      assert.equal(confirmRepeat.ok, true);
      assert.equal(confirmRepeat.already_resolved, true);
      assert.equal(confirmRepeat.receipt_id, 'gmail_msg_confirmed_001');
      assert.equal(confirmRepeat.current_step, 1);

      // Attempting release_for_retry on an already acknowledged claim fails with 409
      const releaseAfterConfirm = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/cadence-dispatches/${runUnknown.id}/0/resolve`,
        { action: 'release_for_retry' },
      );
      assert.equal(releaseAfterConfirm.status, 409);
      assert.equal((await releaseAfterConfirm.json()).error.code, 'CADENCE_DISPATCH_ALREADY_ACKNOWLEDGED');

      // 10. Resolve cadence dispatch claim: release_for_retry works under crm_app and lets worker re-claim & send!
      const releaseRes = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/cadence-dispatches/${runRetry.id}/0/resolve`,
        { action: 'release_for_retry', note: 'Confirmed absent from Sent folder' },
      );
      assert.equal(releaseRes.status, 200);
      const releaseJson = await releaseRes.json();
      assert.equal(releaseJson.ok, true);
      assert.equal(releaseJson.released, true);
      assert.equal(releaseJson.already_resolved, false);
      assert.ok(releaseJson.receipt_id.startsWith(CADENCE_DISPATCH_RELEASED_PREFIX));
      assert.ok(Date.parse(releaseJson.next_run_at) <= Date.now() + 2_000, 'next_run_at should be due now');

      // Verify runRetry is eligible again in runner & advanceRepCadenceStep re-claims and completes it!
      let sentCalls = 0;
      const retryWorkerDeps = {
        pool: appPool,
        repo,
        phase2,
        adapters: {
          gmail: {
            send: async () => {
              sentCalls += 1;
              return { externalMessageId: 'gmail_retry_delivered_777' };
            },
          },
        },
        resolveConnectToken: async () => 'tok_live_retry',
      };
      const tickSummary = await runWorkerTickForOrg(
        retryWorkerDeps,
        new CrmEnterpriseRepository(appPool),
        ORG_A,
        'ops_health_worker_secret_32_bytes_min',
      );
      assert.ok(tickSummary.cadencesAdvanced >= 1);
      assert.equal(sentCalls, 1, 'released cadence step must dispatch cleanly on next worker tick');

      const retryClaimAfter = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT receipt_id, acknowledged_at FROM public.crm_cadence_dispatch_claims WHERE run_id = $1 AND step_index = 0`,
        [runRetry.id],
      );
      assert.equal(retryClaimAfter.rows[0].receipt_id, 'gmail_retry_delivered_777');
      assert.ok(retryClaimAfter.rows[0].acknowledged_at);

      const retryRunAfter = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT status, current_step FROM public.crm_cadence_runs WHERE id = $1`,
        [runRetry.id],
      );
      assert.equal(retryRunAfter.rows[0].status, 'completed');
      assert.equal(retryRunAfter.rows[0].current_step, 1);

      // Direct advanceRepCadenceStep after completion is a no-op
      const noopRes = await advanceRepCadenceStep(retryWorkerDeps, adminCtx, runRetry.id, { scheduled: false });
      assert.equal(noopRes.outcome, 'noop');

      // 11. Buyer Effect Outbox retry: dead_letter -> requeued -> live drained to completed + idempotent repeat + 409 in-flight
      const retryOutboxRes = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/buyer-outbox/${encodeURIComponent(deadLetterKey)}/retry`,
        {},
      );
      assert.equal(retryOutboxRes.status, 200);
      const retryOutboxJson = await retryOutboxRes.json();
      assert.equal(retryOutboxJson.ok, true);
      assert.equal(retryOutboxJson.already_completed, false);
      assert.equal(retryOutboxJson.item.status, 'completed');
      assert.ok(retryOutboxJson.drained.completed >= 1);

      // Repeat retry on completed effect is idempotent 200
      const retryCompletedRes = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/buyer-outbox/${encodeURIComponent(deadLetterKey)}/retry`,
        {},
      );
      assert.equal(retryCompletedRes.status, 200);
      const retryCompletedJson = await retryCompletedRes.json();
      assert.equal(retryCompletedJson.ok, true);
      assert.equal(retryCompletedJson.already_completed, true);
      assert.equal(retryCompletedJson.item.status, 'completed');

      // Active-lease buyer effect refuses manual requeue with 409 BUYER_EFFECT_IN_FLIGHT
      const inFlightRes = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/buyer-outbox/${encodeURIComponent(inFlightKey)}/retry`,
        {},
      );
      assert.equal(inFlightRes.status, 409);
      assert.equal((await inFlightRes.json()).error.code, 'BUYER_EFFECT_IN_FLIGHT');

      // Unknown buyer effect returns 404; >200-char effectKey returns 422 matching DB CHECK constraint
      const missingOutbox = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/buyer-outbox/${encodeURIComponent('quote_accept:00000000-0000-7000-8000-000000000000')}/retry`,
        {},
      );
      assert.equal(missingOutbox.status, 404);

      const tooLongKeyRes = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/buyer-outbox/${encodeURIComponent('k'.repeat(201))}/retry`,
        {},
      );
      assert.equal(tooLongKeyRes.status, 422);
      assert.equal((await tooLongKeyRes.json()).error.code, 'INVALID_REQUEST');

      // 11b. Re-claimed 15-minute-old released dispatch MUST immediately report awaiting_receipt (age_seconds < 10),
      //      NOT stale unknown_outcome (~900s), both in summary counts and per-row snapshot while in flight!
      const personReclaim = await repo.createRecord(adminCtx, 'person', {
        first_name: 'Clara',
        last_name: 'Reclaim',
        primary_email_norm: 'clara.reclaim@harborops.example',
        company_id: company.id,
      });
      const runReclaim = await enrollRepCadence(workerDeps, adminCtx, {
        mailbox_id: healthyMailbox.id,
        person_id: personReclaim.id,
        cadence_slug: 'founder_reclaim_fresh',
        steps: [{ delay_hours: 0, subject: 'Reclaim Check', body_text: 'Hi {{first_name}}' }],
      });
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `INSERT INTO public.crm_cadence_dispatch_claims (org_id, run_id, step_index, transport)
         VALUES ($1, $2, 0, 'adapter')`,
        [ORG_A, runReclaim.id],
      );
      await withOrgTx(adminPool, ORG_A, async (client) => {
        await client.query(
          `UPDATE public.crm_cadence_dispatch_claims
           SET claimed_at = now() - interval '15 minutes'
           WHERE run_id = $1 AND step_index = 0`,
          [runReclaim.id],
        );
      });

      const beforeReclaimHealth = await (await fetchApi('GET', '/v1/ops/delivery-health')).json();
      const staleBefore = beforeReclaimHealth.cadence_dispatches.find((r) => r.run_id === runReclaim.id);
      assert.equal(staleBefore?.status, 'unknown_outcome');
      assert.ok(staleBefore.age_seconds >= 840, `expected >= 840s age before release, got ${staleBefore.age_seconds}`);

      const relFreshRes = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/cadence-dispatches/${runReclaim.id}/0/resolve`,
        { action: 'release_for_retry', note: null },
      );
      assert.equal(relFreshRes.status, 200);

      let midFlightHealth = null;
      const reclaimDeps = {
        pool: appPool,
        repo,
        phase2,
        adapters: {
          gmail: {
            send: async () => {
              // Inspect delivery health 0 seconds after re-claim while the outbound send is mid-flight!
              const res = await fetchApi('GET', '/v1/ops/delivery-health');
              assert.equal(res.status, 200);
              midFlightHealth = await res.json();
              return { externalMessageId: 'gmail_reclaimed_fresh_001' };
            },
          },
        },
        resolveConnectToken: async () => 'tok_live_reclaim',
      };
      const reclaimOut = await advanceRepCadenceStep(reclaimDeps, adminCtx, runReclaim.id, { scheduled: true });
      assert.equal(reclaimOut.outcome, 'completed');
      assert.ok(midFlightHealth, 'send callback must have run and captured mid-flight health');
      const midFlightRow = midFlightHealth.cadence_dispatches.find((r) => r.run_id === runReclaim.id);
      assert.ok(midFlightRow, 'reclaimed dispatch must be present in delivery health while in flight');
      assert.equal(midFlightRow.status, 'awaiting_receipt', 'freshly re-claimed dispatch must be awaiting_receipt');
      assert.ok(
        midFlightRow.age_seconds < 10,
        `expected age_seconds < 10 right after re-claim, got ${midFlightRow.age_seconds}`,
      );
      assert.equal(
        midFlightHealth.summary.unknown_outcome_count,
        0,
        'freshly re-claimed dispatch must not be counted under unknown_outcome_count',
      );
      assert.ok(
        midFlightHealth.summary.awaiting_receipt_count >= 1,
        'freshly re-claimed dispatch must be counted under awaiting_receipt_count',
      );

      // 11c. Spoofed receipt_id with '-' instead of '_' MUST NOT match literal starts_with() prefix or cause double-send!
      const personSpoof = await repo.createRecord(adminCtx, 'person', {
        first_name: 'Devon',
        last_name: 'Spoof',
        primary_email_norm: 'devon.spoof@harborops.example',
        company_id: company.id,
      });
      const runSpoof = await enrollRepCadence(workerDeps, adminCtx, {
        mailbox_id: healthyMailbox.id,
        person_id: personSpoof.id,
        cadence_slug: 'founder_spoof_check',
        steps: [
          { delay_hours: 0, subject: 'Spoof Step 1', body_text: 'Hi {{first_name}}' },
          { delay_hours: 24, subject: 'Spoof Step 2', body_text: 'Follow up {{first_name}}' },
        ],
      });
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `INSERT INTO public.crm_cadence_dispatch_claims (org_id, run_id, step_index, transport)
         VALUES ($1, $2, 0, 'adapter')`,
        [ORG_A, runSpoof.id],
      );
      const spoofReceipt = 'archway-released-for-retry:spoofed';
      const confirmSpoofRes = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/cadence-dispatches/${runSpoof.id}/0/resolve`,
        { action: 'confirm_sent', receipt_id: spoofReceipt, note: null },
      );
      assert.equal(confirmSpoofRes.status, 200);
      assert.equal((await confirmSpoofRes.json()).receipt_id, spoofReceipt);

      // Simulate step 0 still being due (e.g., if step progression had not yet happened) to prove BOTH
      // runner selection (NOT starts_with) and advanceRepCadenceStep (ON CONFLICT WHERE starts_with) reject it.
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_cadence_runs
         SET current_step = 0, status = 'active', next_run_at = now() - interval '1 minute', scheduler_polled_at = NULL
         WHERE id = $1`,
        [runSpoof.id],
      );
      let spoofSendCount = 0;
      const spoofDeps = {
        pool: appPool,
        repo,
        phase2,
        adapters: {
          gmail: {
            send: async () => {
              spoofSendCount += 1;
              return { externalMessageId: 'should_never_send' };
            },
          },
        },
        resolveConnectToken: async () => 'tok_live_spoof',
      };
      await runWorkerTickForOrg(
        spoofDeps,
        new CrmEnterpriseRepository(appPool),
        ORG_A,
        'ops_health_worker_secret_32_bytes_min',
      );
      const directSpoof = await advanceRepCadenceStep(spoofDeps, adminCtx, runSpoof.id, { scheduled: true });
      assert.equal(directSpoof.outcome, 'noop');
      assert.equal(spoofSendCount, 0, 'spoofed hyphenated receipt_id must NEVER trigger a duplicate send');

      const spoofClaimRow = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT receipt_id FROM public.crm_cadence_dispatch_claims WHERE run_id = $1 AND step_index = 0`,
        [runSpoof.id],
      );
      assert.equal(spoofClaimRow.rows[0].receipt_id, spoofReceipt);

      // 11d. Concurrent resolve + worker advance uses identical lock order (runs -> claims) with zero deadlocks
      const personConc = await repo.createRecord(adminCtx, 'person', {
        first_name: 'Elena',
        last_name: 'LockOrder',
        primary_email_norm: 'elena.lockorder@harborops.example',
        company_id: company.id,
      });
      const runConc = await enrollRepCadence(workerDeps, adminCtx, {
        mailbox_id: healthyMailbox.id,
        person_id: personConc.id,
        cadence_slug: 'founder_lock_order',
        steps: [{ delay_hours: 0, subject: 'Lock Check', body_text: 'Hi {{first_name}}' }],
      });
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `INSERT INTO public.crm_cadence_dispatch_claims (org_id, run_id, step_index, transport)
         VALUES ($1, $2, 0, 'adapter')`,
        [ORG_A, runConc.id],
      );
      const concDeps = {
        pool: appPool,
        repo,
        phase2,
        adapters: {
          gmail: {
            send: async () => ({ externalMessageId: 'gmail_conc_ok_001' }),
          },
        },
        resolveConnectToken: async () => 'tok_live_conc',
      };
      const [concResolveRes, concAdvanceRes] = await Promise.all([
        fetchApi('POST', `/v1/ops/delivery-health/cadence-dispatches/${runConc.id}/0/resolve`, {
          action: 'release_for_retry',
          receipt_id: null,
          note: null,
        }),
        advanceRepCadenceStep(concDeps, adminCtx, runConc.id, { scheduled: true }),
      ]);
      assert.equal(concResolveRes.status, 200);
      assert.ok(['completed', 'sent', 'noop'].includes(concAdvanceRes.outcome));

      // Verify immutable audit events were written for all operator + reclaim actions
      const audits = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT DISTINCT action FROM public.crm_audit_events
         WHERE action IN (
           'cadence_dispatch.confirmed_sent',
           'cadence_dispatch.released_for_retry',
           'cadence_dispatch.reclaimed_for_retry',
           'buyer_effect.requeued_for_retry'
         )
         ORDER BY action ASC`,
      );
      assert.deepEqual(
        audits.rows.map((r) => r.action),
        [
          'buyer_effect.requeued_for_retry',
          'cadence_dispatch.confirmed_sent',
          'cadence_dispatch.reclaimed_for_retry',
          'cadence_dispatch.released_for_retry',
        ],
      );

      // 12. CSV export completeness metadata headers (Section 5.2)
      const exportRes = await fetchApi('POST', '/v1/objects/company/export.csv', {
        max_rows: 5,
        columns: ['name', 'domain_norm'],
      });
      assert.equal(exportRes.status, 200);
      assert.equal(exportRes.headers.get('x-export-row-count'), '1');
      assert.equal(exportRes.headers.get('x-export-truncated'), 'false');
      assert.equal(exportRes.headers.get('x-export-limit-rows'), '5');
      assert.equal(exportRes.headers.get('x-export-limit-bytes'), String(25 * 1024 * 1024));

      // 13. R4 S5.1: Acknowledged-but-unadvanced cadence dispatch surfaces in GET /v1/ops/delivery-health,
      //     advances via action='advance_acknowledged' with 0 emails re-sent + missing activity reconstructed, and is idempotent!
      const ackBeforeHealth = await (await fetchApi('GET', '/v1/ops/delivery-health')).json();
      const ackCountBefore = ackBeforeHealth.summary.acknowledged_unadvanced_count;
      assert.ok(
        ackBeforeHealth.cadence_dispatches.some((r) => r.run_id === runSpoof.id && r.status === 'acknowledged_unadvanced'),
        'runSpoof (reset to active step 0 with non-release receipt) must already surface as acknowledged_unadvanced',
      );

      const personAckStuck = await repo.createRecord(adminCtx, 'person', {
        first_name: 'Devon',
        last_name: 'AckStuck',
        primary_email_norm: 'devon.ackstuck@harborops.example',
        company_id: company.id,
      });
      const personAckFinal = await repo.createRecord(adminCtx, 'person', {
        first_name: 'Priya',
        last_name: 'AckFinal',
        primary_email_norm: 'priya.ackfinal@harborops.example',
        company_id: company.id,
      });
      const runAckStuck = await enrollRepCadence(workerDeps, adminCtx, {
        mailbox_id: healthyMailbox.id,
        person_id: personAckStuck.id,
        cadence_slug: 'founder_ack_stuck',
        steps: [
          { delay_hours: 0, subject: 'Intro Note', body_text: 'Hello {{first_name}}' },
          { delay_hours: 48, subject: 'Follow Up', body_text: 'Checking back {{first_name}}' },
        ],
      });
      const runAckFinal = await enrollRepCadence(workerDeps, adminCtx, {
        mailbox_id: healthyMailbox.id,
        person_id: personAckFinal.id,
        cadence_slug: 'founder_ack_final',
        steps: [{ delay_hours: 0, subject: 'Final Touch', body_text: 'One last note {{first_name}}' }],
      });

      // Simulate worker crash AFTER recording provider receipt_id, BEFORE recording activity or advancing current_step.
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `INSERT INTO public.crm_cadence_dispatch_claims (org_id, run_id, step_index, transport)
         VALUES ($1, $2, 0, 'adapter'), ($1, $3, 0, 'adapter')`,
        [ORG_A, runAckStuck.id, runAckFinal.id],
      );
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_cadence_dispatch_claims
         SET receipt_id = $2, acknowledged_at = clock_timestamp()
         WHERE run_id = $1 AND step_index = 0`,
        [runAckStuck.id, 'gmail_ack_crash_001'],
      );
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_cadence_dispatch_claims
         SET receipt_id = $2, acknowledged_at = clock_timestamp()
         WHERE run_id = $1 AND step_index = 0`,
        [runAckFinal.id, 'gmail_ack_final_001'],
      );

      const ackHealthRes = await fetchApi('GET', '/v1/ops/delivery-health');
      assert.equal(ackHealthRes.status, 200);
      const ackHealth = await ackHealthRes.json();
      assert.equal(ackHealth.summary.acknowledged_unadvanced_count, ackCountBefore + 2);
      const ackStuckRow = ackHealth.cadence_dispatches.find((r) => r.run_id === runAckStuck.id);
      assert.equal(ackStuckRow?.status, 'acknowledged_unadvanced');
      assert.equal(ackStuckRow?.receipt_id, 'gmail_ack_crash_001');
      assert.ok(ackStuckRow?.acknowledged_at);
      assert.equal(
        ackStuckRow?.recommended_action,
        'Provider already accepted this step; advance the cadence without re-sending.',
      );

      // Unacknowledged claim MUST reject advance_acknowledged with 409 CADENCE_DISPATCH_NOT_ACKNOWLEDGED
      const rejectUnackedAdv = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/cadence-dispatches/${runAwaiting.id}/0/resolve`,
        { action: 'advance_acknowledged' },
      );
      assert.equal(rejectUnackedAdv.status, 409);
      assert.equal((await rejectUnackedAdv.json()).error.code, 'CADENCE_DISPATCH_NOT_ACKNOWLEDGED');

      // Already-acknowledged claim MUST reject release_for_retry with 409 CADENCE_DISPATCH_ALREADY_ACKNOWLEDGED
      const rejectAckRelease = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/cadence-dispatches/${runAckStuck.id}/0/resolve`,
        { action: 'release_for_retry' },
      );
      assert.equal(rejectAckRelease.status, 409);
      assert.equal((await rejectAckRelease.json()).error.code, 'CADENCE_DISPATCH_ALREADY_ACKNOWLEDGED');

      // 1-click advance_acknowledged advances step 0 -> 1 without contacting mail transport, records missing activity + sync event + audit event
      const sentBeforeAckAdvance = mailTransport.sent.length;
      const advStuckRes = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/cadence-dispatches/${runAckStuck.id}/0/resolve`,
        { action: 'advance_acknowledged', note: 'Crash after provider receipt' },
      );
      assert.equal(advStuckRes.status, 200);
      const advStuckJson = await advStuckRes.json();
      assert.equal(advStuckJson.ok, true);
      assert.equal(advStuckJson.action, 'advance_acknowledged');
      assert.equal(advStuckJson.receipt_id, 'gmail_ack_crash_001');
      assert.equal(advStuckJson.already_resolved, false);
      assert.equal(advStuckJson.released, false);
      assert.equal(advStuckJson.run_status, 'active');
      assert.equal(advStuckJson.current_step, 1);
      assert.equal(mailTransport.sent.length, sentBeforeAckAdvance, 'advance_acknowledged must send 0 emails');

      // Final-step acknowledged claim transitions cleanly to 'completed'
      const advFinalRes = await fetchApi(
        'POST',
        `/v1/ops/delivery-health/cadence-dispatches/${runAckFinal.id}/0/resolve`,
        { action: 'advance_acknowledged' },
      );
      assert.equal(advFinalRes.status, 200);
      const advFinalJson = await advFinalRes.json();
      assert.equal(advFinalJson.run_status, 'completed');
      assert.equal(advFinalJson.current_step, 1);
      assert.equal(advFinalJson.already_resolved, false);

      // Missing sync event + activity were reconstructed once
      const reconstructedSync = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT external_message_id, activity_id
         FROM public.crm_mailbox_sync_events
         WHERE mailbox_id = $1 AND external_message_id = 'gmail_ack_crash_001'`,
        [healthyMailbox.id],
      );
      assert.equal(reconstructedSync.rows.length, 1);
      assert.ok(reconstructedSync.rows[0].activity_id);

      // Repeat advance_acknowledged is idempotent: already_resolved=true, no step double-advance, no duplicate activity
      const advStuckRepeat = await (
        await fetchApi('POST', `/v1/ops/delivery-health/cadence-dispatches/${runAckStuck.id}/0/resolve`, {
          action: 'advance_acknowledged',
        })
      ).json();
      assert.equal(advStuckRepeat.ok, true);
      assert.equal(advStuckRepeat.already_resolved, true);
      assert.equal(advStuckRepeat.current_step, 1);
      assert.equal(advStuckRepeat.run_status, 'active');
      assert.equal(mailTransport.sent.length, sentBeforeAckAdvance);

      const syncCountAfterRepeat = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT count(*)::int AS c FROM public.crm_mailbox_sync_events WHERE mailbox_id = $1 AND external_message_id = 'gmail_ack_crash_001'`,
        [healthyMailbox.id],
      );
      assert.equal(syncCountAfterRepeat.rows[0].c, 1);

      const ackAudit = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT action, field_changes_json FROM public.crm_audit_events
         WHERE object_slug = 'cadence_run' AND record_id = $1 AND action = 'cadence_dispatch.advanced_acknowledged'`,
        [runAckStuck.id],
      );
      assert.equal(ackAudit.rows.length, 1);
      assert.equal(ackAudit.rows[0].field_changes_json.receipt_id, 'gmail_ack_crash_001');
      assert.equal(ackAudit.rows[0].field_changes_json.recorded_missing_activity, true);

      // Both resolved rows drop out of acknowledged_unadvanced_count in subsequent delivery-health snapshot
      const ackHealthAfter = await (await fetchApi('GET', '/v1/ops/delivery-health')).json();
      assert.equal(ackHealthAfter.summary.acknowledged_unadvanced_count, ackCountBefore);
      assert.equal(
        ackHealthAfter.cadence_dispatches.some((r) => r.run_id === runAckStuck.id || r.run_id === runAckFinal.id),
        false,
      );
    });
  },
);
