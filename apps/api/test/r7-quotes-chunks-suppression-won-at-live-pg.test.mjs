import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCsvRecords } from '@archwayai/crm-contracts';
import {
  applyCrmMigrations,
  checkEmailSuppression,
  createCrmPool,
  CrmPhase2Repository,
  CrmRepository,
  CrmRevenueRepository,
  CrmWave6Repository,
  withOrgReadQuery,
  withOrgTx,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import { MailTransportError, SandboxMailTransport } from '@archwayai/crm-mail';
import { deliverQuoteProposalEmail } from '@archwayai/crm-mcp';
import {
  advanceRepCadenceStep,
  assembleMeetingBrief,
  enrollRepCadence,
  prepareMailboxMessage,
  processInboundReplyIntent,
  runChunkedCsvIngest,
} from '@archwayai/crm-workers';
import { createBuyerEffectDispatcher } from '../dist/buyer-effects.js';
import { buildGtmCommandSweepSummary, summarizeCadenceRunHealth } from '../dist/cadence-rotation.js';
import { createCrmApp } from '../dist/index.js';
import { buildRenewalCheckinProposal } from '../dist/renewal-radar.js';
import { approvalCard, slackDecision } from '../dist/slack-decision.js';

const REPO_SQL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../sql');

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const UNIT_CTX = {
  orgId: 'org_r7_unit',
  actorId: 'usr_admin',
  actorKind: 'person',
  sourceKind: 'api',
  role: 'admin',
};

describe('Round 7 P0-4 / P0-7 / P0-8 non-live behavioral regressions', () => {
  it('P0-4: slack-decision formats JPY and KWD quote revisions using ISO-4217 exponents', () => {
    const jpyCard = approvalCard({
      proposal_id: 'prop_jp',
      action_kind: 'quote_revision',
      headline: 'Tokyo Renewal v2',
      payload_json: {
        autopilot: 'pricing_objection',
        from_email: 'buyer@tokyo.example',
        pricing: { total_cents: 12_000, currency: 'JPY' },
      },
    });
    const jpyJson = JSON.stringify(jpyCard);
    assert.match(jpyJson, /¥12,000/);
    assert.doesNotMatch(jpyJson, /¥120/);

    const kwdDecision = slackDecision({
      kind: 'quote_revision',
      status: 'approved',
      headline: 'Kuwait Annual v2',
      decisionName: 'Admin',
      payload_json: {
        autopilot: 'pricing_objection',
        from_email: 'buyer@kuwait.example',
        pricing: { total_cents: 12_000_500, currency: 'KWD' },
      },
    });
    const kwdJson = JSON.stringify(kwdDecision);
    assert.match(kwdJson, /KWD 12,000\.500/);
    assert.doesNotMatch(kwdJson, /120,005/);
  });

  it('P0-4: buyer-effects owner notification, assembleMeetingBrief, renewal-radar, and cadence-rotation honor ISO-4217 exponents for JPY and KWD', async () => {
    // 1. buyer-effects owner notification for accepted JPY 12,000 quote
    const notifications = [];
    const jpyItem = {
      org_id: 'org_jpy_notify',
      effect_key: 'quote_accept:01944444-1111-7000-8000-000000000001',
      kind: 'quote_accepted',
      status: 'pending',
      attempt_count: 1,
      payload_json: {
        quote: {
          id: '01944444-1111-7000-8000-000000000001',
          version_num: 2,
          title: 'Tokyo Annual Plan',
          total_cents: 12_000,
          currency: 'JPY',
          signed_at: '2026-10-01T00:00:00.000Z',
        },
        dealId: '01944444-1111-7000-8000-000000000099',
        deal: { id: '01944444-1111-7000-8000-000000000099', title: 'Tokyo Enterprise', owner_id: 'usr_owner' },
        company: { id: 'co_jp', name: 'Tokyo Robotics' },
        line_items: [{ id: 'li_1', name: 'Core License', quantity: 1, unit_price_cents: 12_000, discount_bps: 0, line_total_cents: 12_000, billing_interval: 'annual' }],
        signers: [],
        signer: { signer_name: 'Kenji Sato', signer_email: 'kenji@tokyo.example' },
        dealTransitionedToWon: false,
        wonStageSlug: null,
      },
      step_receipts_json: {
        mail_sent: { completed_at: '2026-10-01T00:00:01Z' },
        event_emitted: { completed_at: '2026-10-01T00:00:01Z' },
      },
      lease_id: 'lease_jpy_1',
    };
    const dispatcher = createBuyerEffectDispatcher({
      outbox: {
        async claimByKey() {
          return jpyItem;
        },
        async recordStepReceipts() {
          return jpyItem;
        },
        async getByKey() {
          return jpyItem;
        },
        async markCompleted() {
          return true;
        },
        async markFailedAttempt() {
          return { status: 'retrying' };
        },
      },
      phase2: {},
      oauthBroker: {},
      mailTransport: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      events: { async emit() {} },
      notifyOwner: async (_actor, input) => {
        notifications.push(input);
        return { id: 'notif_jpy_1' };
      },
    });
    const dispatchOut = await dispatcher.dispatchByKey('org_jpy_notify', jpyItem.effect_key);
    assert.equal(dispatchOut.status, 'completed');
    assert.equal(notifications.length, 1);
    assert.match(notifications[0].body, /JPY 12,000/);
    assert.doesNotMatch(notifications[0].body, /120\.00/);

    // 2. assembleMeetingBrief formats JPY and KWD quotes via canonical ISO-4217 exponents (never hardcoded $ / 100)
    const jpyBrief = await assembleMeetingBrief(
      {
        repo: {
          async getRecordContext() {
            return {
              record: { id: 'deal_jp', title: 'Tokyo Deal', currency: 'JPY' },
              related: {
                company: null,
                people: [],
                quotes: [{ version_num: 1, status: 'sent', total_cents: 12_000, currency: 'JPY' }],
              },
              activities: [],
              tasks: [],
            };
          },
        },
      },
      UNIT_CTX,
      'deal',
      'deal_jp',
    );
    const jpyTalkingPoint = jpyBrief.talkingPoints.find((tp) => tp.includes('Quote v1')) ?? '';
    assert.match(jpyTalkingPoint, /¥12,000/);
    assert.doesNotMatch(jpyTalkingPoint, /\$120|¥120/);

    const kwdBrief = await assembleMeetingBrief(
      {
        repo: {
          async getRecordContext() {
            return {
              record: { id: 'deal_kw', title: 'Kuwait Deal', currency: 'KWD' },
              related: {
                company: null,
                people: [],
                quotes: [{ version_num: 2, status: 'draft', total_cents: 12_000_500, currency: 'KWD' }],
              },
              activities: [],
              tasks: [],
            };
          },
        },
      },
      UNIT_CTX,
      'deal',
      'deal_kw',
    );
    const kwdTalkingPoint = kwdBrief.talkingPoints.find((tp) => tp.includes('Quote v2')) ?? '';
    assert.match(kwdTalkingPoint, /KWD 12,000\.500/);
    assert.doesNotMatch(kwdTalkingPoint, /\$120,005/);

    // 3. renewal-radar & cadence-rotation honor JPY exponents
    const jpyRenewal = buildRenewalCheckinProposal({
      company_id: 'co_jp',
      company_name: 'Tokyo Robotics',
      deal_id: 'deal_jp',
      owner_id: 'usr_owner',
      arr_cents: 12_000,
      currency: 'JPY',
      renewal_date: '2026-12-15',
      days_until_renewal: 14,
      window: 'next_30d',
      risk_level: 'high',
      risk_reasons: ['Renewal within 30 days'],
      subscription_contract_id: null,
      open_renewal_deal_id: 'deal_jp',
    });
    assert.match(jpyRenewal.headline, /¥12,000 ARR/);
    assert.doesNotMatch(jpyRenewal.headline, /¥120 ARR/);

    const jpySweep = buildGtmCommandSweepSummary({
      dryRun: true,
      cadenceHealth: summarizeCadenceRunHealth([]),
      queuedRevivals: 0,
      queuedThreading: 0,
      threadingGaps: {
        generated_at: '2026-12-01T00:00:00Z',
        min_amount_cents: 0,
        open_deals_evaluated: 1,
        avg_stakeholders_per_deal: 1,
        single_threaded_count: 1,
        missing_champion_count: 1,
        at_risk_pipeline_cents: 12_000,
        gaps: [
          {
            deal_id: 'deal_jp',
            deal_title: 'Tokyo Deal',
            company_id: 'co_jp',
            company_name: 'Tokyo Robotics',
            stage_slug: 'negotiation',
            owner_id: 'usr_owner',
            primary_person_id: null,
            amount_cents: 12_000,
            currency: 'JPY',
            close_date: '2026-12-15',
            stakeholder_count: 1,
            roles_present: [],
            missing_roles: ['champion'],
            severity: 'high',
            gap_codes: ['SINGLE_THREADED'],
            summary: 'Tokyo Deal: single-threaded',
          },
        ],
      },
    });
    const mtAction = jpySweep.top_actions.find((a) => a.code === 'MULTI_THREAD_DEALS');
    assert.ok(mtAction);
    assert.match(mtAction.detail, /JPY 12,000/);
    assert.doesNotMatch(mtAction.detail, /120 USD/);
  });

  it('P0-7: SES lost-response transitions initial quote delivery to delivery_uncertain and blocks blind resend (transport called ONCE)', async () => {
    let sendCalls = 0;
    const state = {
      id: '01944444-7000-7000-8000-000000000001',
      deal_id: '01944444-7000-7000-8000-000000000099',
      version_num: 1,
      title: 'Enterprise Order Form',
      status: 'draft',
      delivery_status: 'not_sent',
      total_cents: 120_000,
      currency: 'USD',
      recipient_email: 'buyer@acme.example',
      delivery_attempts_json: [],
    };
    const mockRepo = {
      async reserveQuoteIssueDispatch(_ctx, _quoteId, opts) {
        if (state.delivery_status === 'queued' || state.delivery_status === 'delivery_uncertain') {
          const err = new Error('Quote delivery uncertain');
          err.status = 409;
          err.code = 'QUOTE_DELIVERY_UNCERTAIN';
          throw err;
        }
        state.delivery_status = 'queued';
        state.delivery_attempts_json.push({ event_kind: 'mail_attempt_started', ...opts });
        return { ...state };
      },
      async recordQuoteDeliveryAttempt(_ctx, _quoteId, attempt) {
        state.delivery_status = attempt.delivery_status;
        state.delivery_attempts_json.push(attempt);
        return { ...state };
      },
      async listQuoteLineItems() {
        return [];
      },
    };
    const sesLostResponse = {
      provider: 'ses',
      supportsProviderIdempotency: false,
      async send() {
        sendCalls += 1;
        throw new Error('socket hang up / ECONNRESET after SES submit');
      },
    };

    const runtime = {
      repo: mockRepo,
      mail: sesLostResponse,
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'secret_reply_signing_32_bytes_minimum_value',
    };

    await assert.rejects(
      deliverQuoteProposalEmail(runtime, UNIT_CTX, { ...state }, 'buyer@acme.example', {
        ledgerActionId: 'act_1',
        idempotencyKey: 'idem_ses_1',
      }),
      /ECONNRESET/,
    );
    assert.equal(sendCalls, 1);
    assert.equal(state.delivery_status, 'delivery_uncertain');
    assert.equal(state.delivery_attempts_json[0].event_kind, 'mail_attempt_started');
    assert.equal(state.delivery_attempts_json[1].delivery_status, 'delivery_uncertain');

    // Blind retry MUST fail closed with 409 QUOTE_DELIVERY_UNCERTAIN and NEVER call transport a second time
    await assert.rejects(
      deliverQuoteProposalEmail(runtime, UNIT_CTX, { ...state }, 'buyer@acme.example', {
        ledgerActionId: 'act_2',
        idempotencyKey: 'idem_ses_2',
      }),
      (err) => err?.status === 409 && err?.code === 'QUOTE_DELIVERY_UNCERTAIN',
    );
    assert.equal(sendCalls, 1);

    // Definitive 422 pre-send error on SES records 'failed' (safe to retry)
    const state422 = { ...state, delivery_status: 'not_sent', delivery_attempts_json: [] };
    const ses422 = {
      provider: 'ses',
      supportsProviderIdempotency: false,
      async send() {
        throw new MailTransportError('ses', 422, true, 'SES API error 422: invalid recipient');
      },
    };
    const runtime422 = {
      ...runtime,
      repo: {
        ...mockRepo,
        async reserveQuoteIssueDispatch() {
          state422.delivery_status = 'queued';
          return { ...state422 };
        },
        async recordQuoteDeliveryAttempt(_c, _q, attempt) {
          state422.delivery_status = attempt.delivery_status;
          return { ...state422 };
        },
      },
      mail: ses422,
    };
    await assert.rejects(
      deliverQuoteProposalEmail(runtime422, UNIT_CTX, { ...state422 }, 'bad@acme.example', {
        ledgerActionId: 'act_422',
        idempotencyKey: 'idem_ses_422',
      }),
      /422/,
    );
    assert.equal(state422.delivery_status, 'failed');
  });

  it('P0-8: markQuoteDeclined rejects an accepted quote with 409 QUOTE_ALREADY_TERMINAL without issuing UPDATE', async () => {
    const queries = [];
    const mockClient = {
      release() {},
      async query(sql) {
        const text = String(sql).replace(/\s+/g, ' ').trim();
        queries.push(text);
        if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
        if (text.startsWith('SELECT status FROM public.crm_quotes')) {
          return { rows: [{ status: 'accepted' }], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL after accepted terminal check: ${text}`);
      },
    };
    const repo = new CrmRepository({ connect: async () => mockClient });
    await assert.rejects(
      repo.markQuoteDeclined(UNIT_CTX, '01944444-8000-7000-8000-000000000001', {
        reasonCode: 'stale_tab',
      }),
      (err) => err?.status === 409 && err?.code === 'QUOTE_ALREADY_TERMINAL',
    );
    assert.equal(
      queries.some((q) => q.startsWith('UPDATE public.crm_quotes')),
      false,
    );
  });
});

describe(
  'Round 7 showstoppers live PostgreSQL 18.7 proof (P0-2, P0-4, P0-5, P0-7, P0-8, P1-1)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const dbName = `crm_r7_pg_${randomBytes(4).toString('hex')}`;
    const appRole = `crm_r7_app_${randomBytes(4).toString('hex')}`;
    const appPassword = `r7_pw_${randomBytes(16).toString('hex')}`;
    let serverPool;
    let adminPool;
    let appPool;
    let repo;
    let phase2;
    let revenue;
    let wave6;

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
      serverPool.on('error', () => {});
      await serverPool.query(`CREATE DATABASE ${dbName}`);
      const targetUrl = new URL(ADMIN_URL);
      targetUrl.pathname = `/${dbName}`;
      adminPool = createCrmPool(targetUrl.toString(), { max: 4, pipeline: false });
      adminPool.on('error', () => {});
      await applyCrmMigrations(adminPool, { appRole, appPassword });

      const appUrl = new URL(targetUrl.toString());
      appUrl.username = appRole;
      appUrl.password = appPassword;
      appPool = createCrmPool(appUrl.toString(), { max: 8, pipeline: false });
      appPool.on('error', () => {});

      repo = new CrmRepository(appPool);
      phase2 = new CrmPhase2Repository(appPool, repo);
      revenue = new CrmRevenueRepository(appPool);
      wave6 = new CrmWave6Repository(appPool);
    });

    after(async () => {
      await appPool?.end().catch(() => {});
      await adminPool?.end().catch(() => {});
      if (serverPool) {
        await serverPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
        await serverPool.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
        await serverPool.end().catch(() => {});
      }
    });

    const makeCtx = (orgId, role = 'admin') => ({
      orgId,
      actorId: role === 'admin' ? 'usr_r7_admin' : 'usr_r7_rep',
      actorKind: 'person',
      sourceKind: 'api',
      role,
    });

    it('P0-2 live PG18: secondary-email unsubscribe suppresses all identities, stops cadence, blocks future sends, and distinguishes unresolved/ambiguous senders', async () => {
      const orgId = `org_r7_p02_${randomBytes(3).toString('hex')}`;
      const ctx = makeCtx(orgId);

      // Seed person with primary + secondary email identities
      const person = await repo.createRecord(ctx, 'person', {
        first_name: 'Maya',
        last_name: 'Tanaka',
        primary_email_norm: 'maya.primary@acme.example',
        emails_json: ['maya.primary@acme.example', 'maya.secondary@acme.example'],
        consent_state: 'granted',
      });
      const mailbox = await phase2.createMailbox(ctx, {
        email_address: 'rep@archway.example',
        provider: 'gmail',
        connect_binding_ref: 'connect:google/rep-maya',
        privacy_tier: 'full_content',
      });

      // Enroll active cadence on Maya
      const run = await enrollRepCadence(
        { pool: appPool, repo, phase2 },
        ctx,
        {
          cadence_slug: 'r7_secondary_unsub',
          mailbox_id: String(mailbox.id),
          person_id: String(person.id),
          steps: [
            { delay_hours: 0, subject: 'Step 1', body_text: 'Hello Maya', requires_approval: false },
            { delay_hours: 24, subject: 'Step 2', body_text: 'Follow-up', requires_approval: false },
          ],
        },
      );
      assert.equal(run.status, 'active');

      // Ingest inbound unsubscribe from Maya's SECONDARY email address + an UNRESOLVED sender
      const rawSecondary = {
        externalMessageId: 'ext_unsub_secondary_1',
        direction: 'inbound',
        fromEmail: 'maya.secondary@acme.example',
        toEmails: ['rep@archway.example'],
        subject: 'Re: Step 1',
        bodyText: 'Please unsubscribe me immediately.',
        occurredAt: new Date().toISOString(),
      };
      const rawUnresolved = {
        externalMessageId: 'ext_unsub_unresolved_1',
        direction: 'inbound',
        fromEmail: 'stranger@nowhere.example',
        toEmails: ['rep@archway.example'],
        subject: 'Stop',
        bodyText: 'Please unsubscribe me.',
        occurredAt: new Date().toISOString(),
      };
      const ingested = await phase2.ingestMailboxMessages(ctx, String(mailbox.id), [
        prepareMailboxMessage(rawSecondary, 'full_content'),
        prepareMailboxMessage(rawUnresolved, 'full_content'),
      ]);

      const secEvent = ingested.inbound.get('ext_unsub_secondary_1');
      assert.equal(secEvent?.personId, String(person.id));
      assert.equal(secEvent?.identityResolution, 'resolved');
      assert.equal(secEvent?.withdrawal?.personUpdated, true);
      assert.deepEqual(secEvent?.withdrawal?.stoppedCadenceIds, [String(run.id)]);

      const unresEvent = ingested.inbound.get('ext_unsub_unresolved_1');
      assert.equal(unresEvent?.personId, null);
      assert.equal(unresEvent?.identityResolution, 'unresolved');
      assert.equal(unresEvent?.addressSuppressed, true);

      // Verify durable suppressions for BOTH primary & secondary of Maya AND the unresolved stranger
      const supPrimary = await checkEmailSuppression(appPool, orgId, 'maya.primary@acme.example');
      const supSecondary = await checkEmailSuppression(appPool, orgId, 'maya.secondary@acme.example');
      const supStranger = await checkEmailSuppression(appPool, orgId, 'stranger@nowhere.example');
      assert.equal(supPrimary.suppressed, true);
      assert.equal(supSecondary.suppressed, true);
      assert.equal(supStranger.suppressed, true);
      assert.equal(supStranger.reason, 'unsubscribe');

      // Run reply-intent handler and verify distinct events
      const events = [];
      const workerDeps = {
        pool: appPool,
        repo,
        phase2,
        onEvent: async (_org, name, payload) => {
          events.push({ name, payload });
        },
      };
      await processInboundReplyIntent(workerDeps, ctx, rawSecondary, {
        mailboxEvent: { ...secEvent, tier: 'full_content' },
      });
      await processInboundReplyIntent(workerDeps, ctx, rawUnresolved, {
        mailboxEvent: { ...unresEvent, tier: 'full_content' },
      });

      assert.equal(events[0].name, 'crm_consent_optout_enforced');
      assert.equal(events[0].payload.person_id, String(person.id));
      assert.equal(events[0].payload.stopped_cadences, 1);
      assert.equal(events[1].name, 'crm_consent_address_suppressed_only');
      assert.equal(events[1].payload.person_id, null);

      // Advancing cadence produces ZERO sends
      let sendsAttempted = 0;
      const stepRes = await advanceRepCadenceStep(
        {
          pool: appPool,
          repo,
          phase2,
          adapters: {
            gmail: {
              provider: 'gmail',
              async sync() {
                return { messages: [], nextCursor: {} };
              },
              async send() {
                sendsAttempted += 1;
                return { externalMessageId: 'should_never_send' };
              },
            },
          },
        },
        ctx,
        String(run.id),
      );
      assert.equal(sendsAttempted, 0);
      assert.notEqual(stepRes.status, 'sent');

      // Ambiguous sender shared by 2 people -> suppresses address immediately + queues review proposal + emits crm_consent_optout_ambiguous
      const a1 = await repo.createRecord(ctx, 'person', {
        first_name: 'Alex',
        last_name: 'One',
        primary_email_norm: 'alex1@shared.example',
        emails_json: ['alex1@shared.example', 'team@shared.example'],
      });
      const a2 = await repo.createRecord(ctx, 'person', {
        first_name: 'Alex',
        last_name: 'Two',
        primary_email_norm: 'alex2@shared.example',
        emails_json: ['alex2@shared.example', 'team@shared.example'],
      });
      const rawAmbig = {
        externalMessageId: 'ext_unsub_ambig_1',
        direction: 'inbound',
        fromEmail: 'team@shared.example',
        toEmails: ['rep@archway.example'],
        subject: 'Unsubscribe',
        bodyText: 'Please unsubscribe me.',
        occurredAt: new Date().toISOString(),
      };
      const ingAmbig = await phase2.ingestMailboxMessages(ctx, String(mailbox.id), [
        prepareMailboxMessage(rawAmbig, 'full_content'),
      ]);
      const ambigEv = ingAmbig.inbound.get('ext_unsub_ambig_1');
      assert.equal(ambigEv?.identityResolution, 'ambiguous');
      assert.equal(ambigEv?.addressSuppressed, true);
      assert.ok(ambigEv?.ambiguousProposalId);
      assert.deepEqual([...(ambigEv?.ambiguousPersonIds ?? [])].sort(), [String(a1.id), String(a2.id)].sort());

      const supAmbig = await checkEmailSuppression(appPool, orgId, 'team@shared.example');
      assert.equal(supAmbig.suppressed, true);

      const ambigEvents = [];
      await processInboundReplyIntent(
        {
          ...workerDeps,
          onEvent: async (_org, name, payload) => {
            ambigEvents.push({ name, payload });
          },
        },
        ctx,
        rawAmbig,
        { mailboxEvent: { ...ambigEv, tier: 'full_content' } },
      );
      assert.equal(ambigEvents[0].name, 'crm_consent_optout_ambiguous');
      assert.equal(ambigEvents[0].payload.address_suppressed, true);
    });

    it('P0-4 live PG18: previewQuotePricing and createQuote produce identical EUR totals for $9.99 * 1000 @ 0.925 and persist pricing_metadata_json', async () => {
      const orgId = `org_r7_p04_${randomBytes(3).toString('hex')}`;
      const ctx = makeCtx(orgId);

      await revenue.createProduct(ctx, {
        sku: 'SKU-SEAT-999',
        name: 'Seat License',
        billing_interval: 'annual',
        default_unit_price_cents: 999,
        currency: 'USD',
      });
      await revenue.upsertFxRate(ctx, {
        from_currency: 'USD',
        to_currency: 'EUR',
        rate_micros: 925_000,
      });

      const deal = await repo.createRecord(ctx, 'deal', {
        title: 'Berlin Seat Rollout',
        amount_cents: 500_000,
        currency: 'USD',
      });

      const preview = await revenue.previewQuotePricing(ctx, {
        target_currency: 'EUR',
        items: [{ sku: 'SKU-SEAT-999', quantity: 1000 }],
      });
      assert.equal(preview.total_cents, 924_000);
      assert.equal(preview.line_items[0].unit_price_cents, 924);
      assert.equal(preview.line_items[0].line_total_cents, 924_000);

      const created = await repo.createQuote(ctx, String(deal.id), {
        title: 'Berlin Seat Rollout · Quote v1',
        currency: 'EUR',
        sync_to_deal: false,
        line_items: preview.line_items.map((li) => ({
          name: li.name,
          sku: li.sku,
          quantity: li.quantity,
          unit_price_cents: li.unit_price_cents,
          discount_bps: li.effective_discount_bps,
          billing_interval: li.billing_interval,
        })),
      });

      assert.equal(Number(created.quote.total_cents), preview.total_cents);
      assert.equal(Number(created.line_items[0].line_total_cents), preview.line_items[0].line_total_cents);
      assert.equal(created.quote.pricing_metadata_json.rounding_policy, 'half_up_converted_unit_v1');
      assert.equal(created.quote.pricing_metadata_json.currency_exponent, 2);
      assert.ok(created.quote.pricing_metadata_json.calculated_at);

      // Deal stays untouched because sync_to_deal: false
      const dealAfter = (await repo.getRecord(ctx, 'deal', String(deal.id))).record;
      assert.equal(Number(dealAfter.amount_cents), 500_000);
      assert.equal(dealAfter.currency, 'USD');
    });

    it('P0-5 live PG18: atomic chunked import rolls back zero phantom rows on mid-chunk failure, rejects completed while unconfirmed > 0, and prevents concurrent duplicate chunks', async () => {
      const orgId = `org_r7_p05_${randomBytes(3).toString('hex')}`;
      const ctx = makeCtx(orgId);
      const csvText = 'Email,First Name\nalice@chunk.example,Alice\nbob@chunk.example,Bob';

      // 1. Inject failure AFTER bulk write + manifest row recording inside the chunk transaction
      await assert.rejects(
        runChunkedCsvIngest(
          { pool: appPool, repo },
          ctx,
          {
            objectSlug: 'person',
            uniqueField: 'primary_email_norm',
            csvText,
            chunkSize: 2,
            onChunkAfterRowRecordingTx: () => async () => {
              throw new Error('INJECTED_MID_CHUNK_CRASH');
            },
          },
        ),
        /INJECTED_MID_CHUNK_CRASH/,
      );

      // ZERO phantom writes in crm_people, ZERO committed chunks, ZERO rows in crm_import_manifest_rows!
      const peopleAfterCrash = await withOrgReadQuery(appPool, orgId, `SELECT count(*)::int AS c FROM public.crm_people`);
      assert.equal(peopleAfterCrash.rows[0].c, 0, 'Rolled-back chunk must leave ZERO phantom people rows');

      const manifests = await withOrgReadQuery(appPool, orgId, `SELECT * FROM public.crm_import_manifests`);
      assert.equal(manifests.rows.length, 1);
      const manifestId = String(manifests.rows[0].id);
      assert.equal(manifests.rows[0].status, 'failed');
      assert.equal(manifests.rows[0].reconciliation_json.unconfirmed, 2);
      assert.equal(manifests.rows[0].reconciliation_json.balanced, false);

      // Attempting to mark manifest completed while unconfirmed > 0 MUST fail with 409 IMPORT_RECONCILIATION_UNBALANCED
      await assert.rejects(
        repo.updateImportManifestProgress(ctx, manifestId, {
          committedChunks: [0],
          reconciliation: {
            total_source_rows: 2,
            created: 0,
            updated: 0,
            matched_unchanged: 0,
            consolidated_duplicate: 0,
            rejected: 0,
            skipped: 0,
            unconfirmed: 2,
            balanced: false,
          },
          status: 'completed',
        }),
        (err) => err?.status === 409 && err?.code === 'IMPORT_RECONCILIATION_UNBALANCED',
      );

      // 2. Resume cleanly -> commits atomically with unconfirmed: 0, balanced: true, status: 'completed'
      const resumed = await runChunkedCsvIngest(
        { pool: appPool, repo },
        ctx,
        {
          objectSlug: 'person',
          uniqueField: 'primary_email_norm',
          csvText,
          chunkSize: 2,
          manifestId,
          resume: true,
        },
      );
      assert.equal(resumed.status, 'completed');
      assert.equal(resumed.reconciliation.unconfirmed, 0);
      assert.equal(resumed.reconciliation.balanced, true);
      assert.equal(resumed.reconciliation.created, 2);

      const peopleAfterResume = await withOrgReadQuery(appPool, orgId, `SELECT count(*)::int AS c FROM public.crm_people`);
      assert.equal(peopleAfterResume.rows[0].c, 2);

      // 3. Concurrent chunk execution race on create-only deals (two simultaneous workers on chunk 0) -> ONLY ONE creates rows!
      const orgRace = `org_r7_p05_race_${randomBytes(3).toString('hex')}`;
      const raceCtx = makeCtx(orgRace);
      const { manifest: raceManifest } = await repo.getOrCreateImportManifest(raceCtx, {
        objectSlug: 'deal',
        uniqueField: 'none',
        fileSha256: 'a'.repeat(64),
        chunkSize: 2,
        totalSourceRows: 2,
        totalChunks: 1,
      });

      const indexedRows = [
        { sourceRowNumber: 1, row: { title: 'Concurrent Deal One', amount_cents: 100_000 } },
        { sourceRowNumber: 2, row: { title: 'Concurrent Deal Two', amount_cents: 200_000 } },
      ];
      const [r1, r2] = await Promise.all([
        repo.executeImportManifestChunk(raceCtx, {
          manifestId: raceManifest.id,
          chunkIndex: 0,
          rowStart: 0,
          totalSourceRows: 2,
          totalChunks: 1,
          objectSlug: 'deal',
          uniqueField: 'none',
          indexedRows,
        }),
        repo.executeImportManifestChunk(raceCtx, {
          manifestId: raceManifest.id,
          chunkIndex: 0,
          rowStart: 0,
          totalSourceRows: 2,
          totalChunks: 1,
          objectSlug: 'deal',
          uniqueField: 'none',
          indexedRows,
        }),
      ]);

      const alreadyFlags = [r1.alreadyCommitted, r2.alreadyCommitted].sort();
      assert.deepEqual(alreadyFlags, [false, true], 'Exactly one concurrent worker must execute the chunk and the other must return idempotently');
      const dealsCount = await withOrgReadQuery(appPool, orgRace, `SELECT count(*)::int AS c FROM public.crm_deals`);
      assert.equal(dealsCount.rows[0].c, 2, 'Zero duplicate deals under concurrent chunk execution');
    });

    it('P0-7 live PG18: uncertain SES quote delivery surfaces in /v1/ops/delivery-health and reconciles via confirm-sent and release-for-retry', async () => {
      const orgId = `org_r7_p07_${randomBytes(3).toString('hex')}`;
      const ctx = makeCtx(orgId);
      const token = `tok_r7_p07_${randomBytes(16).toString('hex')}`;

      const { app } = createCrmApp({
        repo,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'r7_reply_signing_secret_32_bytes_minimum',
        portalSigningSecret: 'r7_portal_signing_secret_32_bytes_minimum',
        auth: { standaloneToken: token, defaultOrgId: orgId },
      });

      const deal = await repo.createRecord(ctx, 'deal', { title: 'SES Uncertain Deal', amount_cents: 50_000 });
      const { quote: q1 } = await repo.createQuote(ctx, String(deal.id), {
        title: 'Quote Uncertain Confirm',
        currency: 'USD',
        recipient_email: 'buyer1@example.test',
        line_items: [{ name: 'Platform', quantity: 1, unit_price_cents: 50_000 }],
      });
      const { quote: q2 } = await repo.createQuote(ctx, String(deal.id), {
        title: 'Quote Uncertain Release',
        currency: 'JPY',
        recipient_email: 'buyer2@example.test',
        line_items: [{ name: 'APAC Add-on', quantity: 1, unit_price_cents: 12_000 }],
      });

      let sesCalls = 0;
      const sesFailingRuntime = {
        repo,
        mail: {
          provider: 'ses',
          supportsProviderIdempotency: false,
          async send() {
            sesCalls += 1;
            throw new Error('ETIMEDOUT waiting for SES SendEmail response');
          },
        },
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'r7_reply_signing_secret_32_bytes_minimum',
      };

      // Trigger uncertain delivery on both q1 and q2
      await assert.rejects(
        deliverQuoteProposalEmail(sesFailingRuntime, ctx, q1, 'buyer1@example.test', {
          ledgerActionId: 'act_q1',
          idempotencyKey: 'idem_q1',
        }),
        /ETIMEDOUT/,
      );
      await assert.rejects(
        deliverQuoteProposalEmail(sesFailingRuntime, ctx, q2, 'buyer2@example.test', {
          ledgerActionId: 'act_q2',
          idempotencyKey: 'idem_q2',
        }),
        /ETIMEDOUT/,
      );
      assert.equal(sesCalls, 2);

      // Blind retry on q1 MUST fail closed with 409 QUOTE_DELIVERY_UNCERTAIN
      const q1Fresh = await repo.getQuote(ctx, String(q1.id));
      assert.equal(q1Fresh.delivery_status, 'delivery_uncertain');
      assert.equal(
        q1Fresh.delivery_attempts_json.length,
        1,
        'Finalized delivery_uncertain attempt must coalesce the in-flight queued entry into 1 entry',
      );
      assert.equal(q1Fresh.delivery_attempts_json[0].delivery_status, 'delivery_uncertain');
      assert.equal(q1Fresh.delivery_attempts_json[0].mail_attempt_started, true);
      assert.ok(q1Fresh.delivery_attempts_json[0].mail_attempt_started_at);
      await assert.rejects(
        deliverQuoteProposalEmail(sesFailingRuntime, ctx, q1Fresh, 'buyer1@example.test', {
          ledgerActionId: 'act_q1_retry',
          idempotencyKey: 'idem_q1_retry',
        }),
        (err) => err?.status === 409 && err?.code === 'QUOTE_DELIVERY_UNCERTAIN',
      );
      assert.equal(sesCalls, 2);

      // Crash-before-finalize durability: reserveQuoteIssueDispatch alone persists 1 queued + mail_attempt_started entry
      const { quote: qCrash } = await repo.createQuote(ctx, String(deal.id), {
        title: 'Quote Crash Before Finalize',
        currency: 'USD',
        recipient_email: 'crash@example.test',
        line_items: [{ name: 'Core', quantity: 1, unit_price_cents: 10_000 }],
      });
      await repo.reserveQuoteIssueDispatch(ctx, String(qCrash.id), {
        ledgerActionId: 'act_crash_1',
        provider: 'ses',
        recipientEmail: 'crash@example.test',
      });
      const qCrashRow = await repo.getQuote(ctx, String(qCrash.id));
      assert.equal(qCrashRow.delivery_status, 'queued');
      assert.equal(qCrashRow.delivery_attempts_json.length, 1);
      assert.equal(qCrashRow.delivery_attempts_json[0].delivery_status, 'queued');
      assert.equal(qCrashRow.delivery_attempts_json[0].mail_attempt_started, true);
      assert.ok(qCrashRow.delivery_attempts_json[0].mail_attempt_started_at);

      // GET /v1/ops/delivery-health surfaces both uncertain quotes
      const healthRes = await app.fetch(
        new Request('http://local/v1/ops/delivery-health', {
          headers: { authorization: `Bearer ${token}` },
        }),
      );
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.equal(healthJson.summary.uncertain_quote_deliveries_count, 2);
      assert.equal(healthJson.uncertain_quote_deliveries.length, 2);

      // Admin confirm-sent on q1 -> delivery_status='provider_accepted', status='sent'
      const confirmRes = await app.fetch(
        new Request(`http://local/v1/ops/delivery-health/quotes/${q1.id}/confirm-sent`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            provider_message_id: 'ses_confirmed_001',
            reason: 'Confirmed sent in SES delivery log',
          }),
        }),
      );
      assert.equal(confirmRes.status, 200);
      const confirmJson = await confirmRes.json();
      assert.equal(confirmJson.quote.delivery_status, 'provider_accepted');
      assert.equal(confirmJson.quote.status, 'sent');
      assert.equal(confirmJson.quote.provider_message_id, 'ses_confirmed_001');
      assert.equal(confirmJson.quote.delivery_attempts_json.length, 2);
      assert.equal(confirmJson.quote.delivery_attempts_json[0].delivery_status, 'delivery_uncertain');
      assert.equal(confirmJson.quote.delivery_attempts_json[1].event_kind, 'operator_confirmed_sent');

      // Admin release-for-retry on q2 -> delivery_status='failed' -> explicit retry now succeeds!
      const releaseRes = await app.fetch(
        new Request(`http://local/v1/ops/delivery-health/quotes/${q2.id}/release-for-retry`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ reason: 'Verified zero SES delivery records for recipient' }),
        }),
      );
      assert.equal(releaseRes.status, 200);
      const releaseJson = await releaseRes.json();
      assert.equal(releaseJson.quote.delivery_status, 'failed');
      assert.equal(releaseJson.quote.delivery_attempts_json.length, 2);
      assert.equal(releaseJson.quote.delivery_attempts_json[1].event_kind, 'operator_released_for_retry');

      const q2Released = await repo.getQuote(ctx, String(q2.id));
      const retrySuccess = await deliverQuoteProposalEmail(
        {
          ...sesFailingRuntime,
          mail: {
            provider: 'ses',
            supportsProviderIdempotency: false,
            async send() {
              return { provider: 'ses', messageId: 'ses_retry_ok_2', replyTo: null };
            },
          },
        },
        ctx,
        q2Released,
        'buyer2@example.test',
        { ledgerActionId: 'act_q2_retry', ledgerReceiptId: 'rcpt_q2_retry', idempotencyKey: 'idem_q2_retry' },
      );
      assert.equal(retrySuccess.delivery_status, 'provider_accepted');
      assert.equal(retrySuccess.status, 'sent');
      const q2Final = await repo.getQuote(ctx, String(q2.id));
      assert.equal(q2Final.delivery_attempts_json.length, 3);
      assert.equal(q2Final.delivery_attempts_json[2].delivery_status, 'provider_accepted');
      assert.equal(q2Final.delivery_attempts_json[2].mail_attempt_started, true);
      assert.ok(q2Final.delivery_attempts_json[2].mail_attempt_started_at);
    });

    it('P0-8 & P1-1 live PG18: accepting v2 supersedes open v1 atomically, blocks stale decline with 409 QUOTE_ALREADY_TERMINAL, and anchors won revenue to won_at across edits', async () => {
      const orgId = `org_r7_p08_p11_${randomBytes(3).toString('hex')}`;
      const ctx = makeCtx(orgId);

      const deal = await repo.createRecord(ctx, 'deal', {
        title: 'Multi-Version Deal',
        amount_cents: 100_000,
        currency: 'USD',
      });
      const { quote: v1 } = await repo.createQuote(ctx, String(deal.id), {
        title: 'Proposal v1',
        currency: 'USD',
        recipient_email: 'buyer@example.test',
        line_items: [{ name: 'Core', quantity: 1, unit_price_cents: 100_000 }],
      });
      const { quote: v2 } = await repo.createQuote(ctx, String(deal.id), {
        title: 'Proposal v2',
        currency: 'USD',
        recipient_email: 'buyer@example.test',
        line_items: [{ name: 'Core + Support', quantity: 1, unit_price_cents: 200_000 }],
      });

      // Mark both v1 and v2 sent
      await repo.markQuoteIssued(ctx, String(v1.id), {
        ledgerActionId: 'act_v1',
        ledgerReceiptId: 'rcpt_v1',
        providerMessageId: 'msg_v1',
      });
      await repo.markQuoteIssued(ctx, String(v2.id), {
        ledgerActionId: 'act_v2',
        ledgerReceiptId: 'rcpt_v2',
        providerMessageId: 'msg_v2',
      });

      const tok1 = randomBytes(32).toString('hex');
      const tok2 = randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
      await phase2.createPortalToken(ctx, {
        kind: 'quote_room',
        target_object_slug: 'quote',
        target_record_id: String(v1.id),
        tokenSha256: tok1,
        expiresAt,
      });
      await phase2.createPortalToken(ctx, {
        kind: 'quote_room',
        target_object_slug: 'quote',
        target_record_id: String(v2.id),
        tokenSha256: tok2,
        expiresAt,
      });

      // Accept v2 -> v2 becomes accepted, v1 is atomically superseded, deal is won with won_at populated!
      const accepted = await phase2.acceptPublicQuote(orgId, tok2, {
        signer_name: 'Casey Buyer',
        signer_email: 'buyer@example.test',
        mark_deal_won: true,
      });
      assert.equal(accepted.quote.status, 'accepted');
      assert.equal(accepted.dealTransitionedToWon, true);

      const v1After = await repo.getQuote(ctx, String(v1.id));
      assert.equal(v1After.status, 'superseded', 'Competing open v1 must be superseded atomically when v2 is accepted');

      // Stale decline on accepted v2 MUST fail with 409 QUOTE_ALREADY_TERMINAL and leave v2 accepted
      await assert.rejects(
        repo.markQuoteDeclined(ctx, String(v2.id), { reasonCode: 'stale_approval_tab' }),
        (err) => err?.status === 409 && err?.code === 'QUOTE_ALREADY_TERMINAL',
      );
      const v2AfterDeclineAttempt = await repo.getQuote(ctx, String(v2.id));
      assert.equal(v2AfterDeclineAttempt.status, 'accepted');

      // Accepting superseded v1 MUST fail with 409
      await assert.rejects(
        phase2.acceptPublicQuote(orgId, tok1, {
          signer_name: 'Casey Buyer',
          signer_email: 'buyer@example.test',
        }),
        (err) => err?.status === 409,
      );

      // P1-1: Astra exact counterexample — $2,000 won deal won_at=2026-12-01, close_date=null, edited in 2027-01-01
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_deals
         SET won_at = '2026-12-01T00:00:00Z'::timestamptz,
             close_date = NULL,
             updated_at = '2026-12-01T00:00:00Z'::timestamptz
         WHERE id = $1::uuid`,
        [deal.id],
      );

      // Edit deal title & bump updated_at to 2027-01-01 (unrelated edit!)
      const editedDeal = await repo.updateRecord(ctx, 'deal', String(deal.id), {
        title: 'Multi-Version Deal (Updated Owner Notes)',
        owner_id: 'usr_new_owner',
      });
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_deals SET updated_at = '2027-01-01T00:00:00Z'::timestamptz WHERE id = $1::uuid`,
        [deal.id],
      );
      assert.equal(new Date(String(editedDeal.won_at)).toISOString(), '2026-12-01T00:00:00.000Z');

      const fc2026Q4 = await revenue.getQuarterlyForecast(ctx, { quarter: '2026-Q4', currency: 'USD' });
      const fc2027Q1 = await revenue.getQuarterlyForecast(ctx, { quarter: '2027-Q1', currency: 'USD' });
      assert.equal(fc2026Q4.totals.closed_won_cents, 200_000, 'Q4 2026 must retain $2,000 booked revenue');
      assert.equal(fc2027Q1.totals.closed_won_cents, 0, 'Q1 2027 must stay $0 after unrelated edit');

      // Legacy won deal with NULL won_at and NULL close_date -> tracked in unattributedWonCents, NEVER attributed via updated_at
      const legacyDeal = await repo.createRecord(ctx, 'deal', {
        title: 'Legacy Unattributed Won Deal',
        amount_cents: 50_000,
        currency: 'USD',
      });
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_deals
         SET status = 'won', stage_slug = 'closed_won', forecast_category = 'closed',
             won_at = NULL, close_date = NULL, updated_at = '2027-01-15T00:00:00Z'::timestamptz
         WHERE id = $1::uuid`,
        [legacyDeal.id],
      );
      const fcWithLegacy = await revenue.getQuarterlyForecast(ctx, { quarter: '2027-Q1', currency: 'USD' });
      assert.equal(fcWithLegacy.totals.closed_won_cents, 0);
      assert.equal(fcWithLegacy.totals.unattributed_won_cents, 50_000);
      assert.equal(fcWithLegacy.unattributedWonCents, 50_000);

      // Reopening the won deal clears won_at = NULL
      const reopened = await repo.updateRecord(ctx, 'deal', String(deal.id), {
        stage_slug: 'proposal',
        status: 'open',
      });
      assert.equal(reopened.won_at, null);
    });

    it('P0-5 & P1-1 live PG18 upgrade + runtime guard: legacy committed_chunks_json=[0] without chunk rows resumes without duplicates AND America/Chicago TimeZone attributes close_date=2026-10-01 to 2026-Q4 ($1,500) and 2026-Q3 ($0)', async () => {
      // Part 1: Runtime guard for a legacy manifest with committed_chunks_json=[0] and NO crm_import_manifest_chunks row
      const legacyOrg = `org_r7_legacy_rt_${randomBytes(3).toString('hex')}`;
      const legacyCtx = makeCtx(legacyOrg);
      const legacyCsv = [
        'title,amount_cents',
        'Legacy Deal 1,100000',
        'Legacy Deal 2,200000',
        'Legacy Deal 3,300000',
        'Legacy Deal 4,400000',
      ].join('\n');
      const legacySha = createHash('sha256').update(legacyCsv, 'utf8').digest('hex');
      const parsedLegacy = parseCsvRecords(legacyCsv, 'deal');
      const { manifest: legacyManifest } = await repo.getOrCreateImportManifest(legacyCtx, {
        objectSlug: 'deal',
        uniqueField: 'none',
        fileSha256: legacySha,
        chunkSize: 2,
        totalSourceRows: 4,
        totalChunks: 2,
      });
      const legacyChunk0 = await repo.createBulkIngestJob(legacyCtx, 'deal', 'none', parsedLegacy.rows.slice(0, 2));
      await repo.recordImportManifestRows(
        legacyCtx,
        legacyManifest.id,
        legacyChunk0.rowDispositions.map((d, idx) => ({
          sourceRowNumber: idx + 1,
          chunkIndex: 0,
          disposition: d.disposition,
          recordId: d.recordId ?? null,
          uniqueValue: d.uniqueValue ?? '',
        })),
      );
      await repo.updateImportManifestProgress(legacyCtx, legacyManifest.id, {
        committedChunks: [0],
        status: 'running',
        reconciliation: {
          total_source_rows: 4,
          created: 2,
          updated: 0,
          matched_unchanged: 0,
          consolidated_duplicate: 0,
          rejected: 0,
          skipped: 0,
          unconfirmed: 2,
          balanced: false,
        },
      });
      const chunkRowsBefore = await withOrgReadQuery(
        appPool,
        legacyOrg,
        `SELECT count(*)::int AS c FROM public.crm_import_manifest_chunks WHERE manifest_id = $1::uuid`,
        [legacyManifest.id],
      );
      assert.equal(chunkRowsBefore.rows[0].c, 0, 'Precondition: zero rows in crm_import_manifest_chunks');

      // Direct executeImportManifestChunk(chunkIndex=0) MUST treat chunk 0 as already committed and NEVER re-insert deals!
      const directChunk0 = await repo.executeImportManifestChunk(legacyCtx, {
        manifestId: legacyManifest.id,
        chunkIndex: 0,
        rowStart: 0,
        totalSourceRows: 4,
        totalChunks: 2,
        objectSlug: 'deal',
        uniqueField: 'none',
        indexedRows: [
          { sourceRowNumber: 1, row: parsedLegacy.rows[0] },
          { sourceRowNumber: 2, row: parsedLegacy.rows[1] },
        ],
      });
      assert.equal(directChunk0.alreadyCommitted, true);
      assert.deepEqual(directChunk0.committedChunks, [0]);

      // Resume via runChunkedCsvIngest commits chunk 1 ONLY and preserves [0, 1] -> completed with 4 deals total!
      const resumedLegacy = await runChunkedCsvIngest(
        { pool: appPool, repo },
        legacyCtx,
        {
          objectSlug: 'deal',
          uniqueField: 'none',
          csvText: legacyCsv,
          chunkSize: 2,
          manifestId: legacyManifest.id,
          resume: true,
        },
      );
      assert.equal(resumedLegacy.status, 'completed');
      assert.equal(resumedLegacy.resumedChunks, 1);
      assert.equal(resumedLegacy.chunksProcessed, 1);
      assert.equal(resumedLegacy.reconciliation.created, 4);
      const legacyDealsCount = await withOrgReadQuery(appPool, legacyOrg, `SELECT count(*)::int AS c FROM public.crm_deals`);
      assert.equal(legacyDealsCount.rows[0].c, 4, 'Zero duplicate deals when resuming legacy manifest');

      // Part 2: True pre-0037 -> 0037 migration upgrade + America/Chicago TimeZone quarter-boundary verification
      const upgDbName = `crm_r7_upg_${randomBytes(4).toString('hex')}`;
      const upgAppRole = `crm_r7_upg_app_${randomBytes(4).toString('hex')}`;
      const upgAppPass = `r7_upg_${randomBytes(16).toString('hex')}`;
      const pre0037Dir = mkdtempSync(path.join(tmpdir(), 'crm-pre0037-'));
      let upgAdminPool;
      let upgAppPool;
      let chicagoPool;
      try {
        for (const f of readdirSync(REPO_SQL_DIR)) {
          if (/^\d{4}_/.test(f) && Number(f.slice(0, 4)) >= 37) continue;
          symlinkSync(path.join(REPO_SQL_DIR, f), path.join(pre0037Dir, f));
        }

        await serverPool.query(`CREATE DATABASE ${upgDbName}`);
        const upgUrl = new URL(ADMIN_URL);
        upgUrl.pathname = `/${upgDbName}`;
        upgAdminPool = createCrmPool(upgUrl.toString(), { max: 4, pipeline: false });
        upgAdminPool.on('error', () => {});

        // Migrate only through 0036
        await applyCrmMigrations(upgAdminPool, {
          sqlDir: pre0037Dir,
          appRole: upgAppRole,
          appPassword: upgAppPass,
        });

        const upgOrg = `org_r7_upg_${randomBytes(3).toString('hex')}`;
        const upgManifestId = randomUUID();
        const upgDealId = randomUUID();
        await withOrgTx(upgAdminPool, upgOrg, async (client) => {
          await client.query(
            `INSERT INTO public.crm_import_manifests
               (id, org_id, object_slug, unique_field, file_sha256, mapping_json, chunk_size, total_source_rows, total_chunks, committed_chunks_json, reconciliation_json, status, created_by)
             VALUES ($1::uuid, $2, 'deal', 'none', $3, '{}'::jsonb, 2, 5, 3, '[0, 2]'::jsonb, '{}'::jsonb, 'running', 'usr_pre0037')`,
            [upgManifestId, upgOrg, 'b'.repeat(64)],
          );
          await client.query(
            `INSERT INTO public.crm_deals
               (id, org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, forecast_category, close_date)
             VALUES ($1::uuid, $2, 'Q4 Boundary Deal', 'default', 'closed_won', 'won', 150000, 'USD', 10000, 'closed', '2026-10-01')`,
            [upgDealId, upgOrg],
          );
        });

        // Upgrade through 0037!
        await applyCrmMigrations(upgAdminPool, {
          appRole: upgAppRole,
          appPassword: upgAppPass,
        });

        const upgAppUrl = new URL(upgUrl.toString());
        upgAppUrl.username = upgAppRole;
        upgAppUrl.password = upgAppPass;
        upgAppPool = createCrmPool(upgAppUrl.toString(), { max: 4, pipeline: false });
        upgAppPool.on('error', () => {});

        // Verify 0037 backfilled crm_import_manifest_chunks from legacy committed_chunks_json=[0, 2]
        const backfilledChunks = await withOrgReadQuery(
          upgAppPool,
          upgOrg,
          `SELECT chunk_index, status, row_start, row_count, committed_at
           FROM public.crm_import_manifest_chunks
           WHERE manifest_id = $1::uuid
           ORDER BY chunk_index ASC`,
          [upgManifestId],
        );
        assert.equal(backfilledChunks.rows.length, 2);
        assert.equal(Number(backfilledChunks.rows[0].chunk_index), 0);
        assert.equal(backfilledChunks.rows[0].status, 'committed');
        assert.equal(Number(backfilledChunks.rows[0].row_start), 0);
        assert.equal(Number(backfilledChunks.rows[0].row_count), 2);
        assert.ok(backfilledChunks.rows[0].committed_at);
        assert.equal(Number(backfilledChunks.rows[1].chunk_index), 2);
        assert.equal(backfilledChunks.rows[1].status, 'committed');
        assert.equal(Number(backfilledChunks.rows[1].row_start), 4);
        assert.equal(Number(backfilledChunks.rows[1].row_count), 1);

        // Verify under explicit SET LOCAL TimeZone = 'America/Chicago' that raw won_at::text shifts to 2026-09-30
        // while our UTC-formatted SQL & CrmRevenueRepository keep 2026-Q3 = $0 and 2026-Q4 = $1,500!
        await withOrgTx(upgAppPool, upgOrg, async (client) => {
          await client.query(`SET LOCAL TimeZone = 'America/Chicago'`);
          const tzCheck = await client.query(
            `SELECT current_setting('TimeZone') AS tz,
                    won_at::text AS local_won_at,
                    to_char(won_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS utc_won_at
             FROM public.crm_deals
             WHERE id = $1::uuid`,
            [upgDealId],
          );
          assert.equal(tzCheck.rows[0].tz, 'America/Chicago');
          assert.match(String(tzCheck.rows[0].local_won_at), /^2026-09-30/);
          assert.equal(tzCheck.rows[0].utc_won_at, '2026-10-01T00:00:00Z');
        });

        // Dedicated app pool forced to America/Chicago session TimeZone via PG options
        const chicagoUrl = new URL(upgAppUrl.toString());
        chicagoUrl.searchParams.set('options', '-c TimeZone=America/Chicago');
        chicagoPool = createCrmPool(chicagoUrl.toString(), { max: 2, pipeline: false });
        chicagoPool.on('error', () => {});
        const sessionTz = await chicagoPool.query(`SELECT current_setting('TimeZone') AS tz`);
        assert.equal(sessionTz.rows[0].tz, 'America/Chicago');

        const chicagoRevenue = new CrmRevenueRepository(chicagoPool);
        const upgCtx = makeCtx(upgOrg);
        const q3 = await chicagoRevenue.getQuarterlyForecast(upgCtx, { quarter: '2026-Q3', currency: 'USD' });
        const q4 = await chicagoRevenue.getQuarterlyForecast(upgCtx, { quarter: '2026-Q4', currency: 'USD' });
        assert.equal(q3.totals.closed_won_cents, 0, 'America/Chicago TZ must NOT shift 2026-10-01 deal into 2026-Q3');
        assert.equal(q4.totals.closed_won_cents, 150_000, 'America/Chicago TZ must keep 2026-10-01 deal ($1,500) in 2026-Q4');
      } finally {
        await chicagoPool?.end().catch(() => {});
        await upgAppPool?.end().catch(() => {});
        await upgAdminPool?.end().catch(() => {});
        await serverPool.query(`DROP DATABASE IF EXISTS ${upgDbName} WITH (FORCE)`).catch(() => {});
        await serverPool.query(`DROP ROLE IF EXISTS ${upgAppRole}`).catch(() => {});
        rmSync(pre0037Dir, { recursive: true, force: true });
      }
    });
  },
);
