import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();

const STUB_NEXT_NAV = 'stub:delivery-health-next-navigation';
registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier === 'next/navigation') {
      return { url: STUB_NEXT_NAV, format: 'commonjs', shortCircuit: true };
    }
    return next(specifier, context);
  },
  load: (url, context, next) => {
    if (url === STUB_NEXT_NAV) {
      return {
        format: 'commonjs',
        source: `
          exports.useRouter = () => ({ push() {}, refresh() {}, replace() {}, back() {} });
          exports.usePathname = () => '/governance';
          exports.useSearchParams = () => new URLSearchParams('');
        `,
        shortCircuit: true,
      };
    }
    return next(url, context);
  },
});

const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { NextRequest } = require('next/server');

const {
  DeliveryHealthPanel,
  classifyBuyerEffectBadge,
  classifyDispatchBadge,
  formatDeliveryHealthSummary,
  formatDispatchAge,
} = require('../src/components/DeliveryHealthPanel.tsx');
const { GovernanceView } = require('../src/components/GovernanceView.tsx');
const crmProxy = require('../src/app/api/crm/[...path]/route.ts');

function makeSnapshot(overrides = {}) {
  return {
    ok: true,
    generated_at: '2027-01-01T12:00:00.000Z',
    stale_claim_ms: 300_000,
    summary: {
      awaiting_receipt_count: 0,
      unknown_outcome_count: 0,
      acknowledged_unadvanced_count: 0,
      pending_buyer_effects_count: 0,
      dead_letter_buyer_effects_count: 0,
      unhealthy_mailboxes_count: 0,
      pending_approvals_count: 0,
      consent_suppressed_people_count: 0,
      consent_stopped_cadences_count: 0,
      next_scheduled_cadence_at: null,
    },
    cadence_dispatches: [],
    buyer_effects: [],
    mailboxes: [],
    pending_approvals: [],
    upcoming_cadences: [],
    ...overrides,
  };
}

describe('DeliveryHealthPanel formatting & classification helpers', () => {
  it('classifies dispatch and buyer effect badges and formats dispatch ages', () => {
    assert.deepEqual(classifyDispatchBadge('awaiting_receipt'), { label: 'Awaiting receipt', tone: 'warn' });
    assert.deepEqual(classifyDispatchBadge('unknown_outcome'), { label: 'Outcome unknown', tone: 'err' });
    assert.deepEqual(classifyDispatchBadge('acknowledged_unadvanced'), {
      label: 'Acknowledged · step stuck',
      tone: 'warn',
    });
    assert.deepEqual(classifyBuyerEffectBadge('pending'), { label: 'Pending', tone: 'warn' });
    assert.deepEqual(classifyBuyerEffectBadge('retrying'), { label: 'Retrying', tone: 'warn' });
    assert.deepEqual(classifyBuyerEffectBadge('dead_letter'), { label: 'Dead letter', tone: 'err' });
    assert.equal(formatDispatchAge(45), '45s ago');
    assert.equal(formatDispatchAge(180), '3m ago');
    assert.equal(formatDispatchAge(3_720), '1h 2m ago');
    assert.equal(formatDispatchAge(90_000), '1d ago');
  });

  it('computes healthy and degraded summary metrics accurately', () => {
    const clean = formatDeliveryHealthSummary(makeSnapshot());
    assert.equal(clean.hasIssues, false);
    assert.equal(clean.label, 'All clear');
    assert.equal(clean.metrics.length, 6);
    assert.equal(clean.metrics.find((m) => m.id === 'next_outreach').value, 'None scheduled');

    const degraded = formatDeliveryHealthSummary(
      makeSnapshot({
        summary: {
          awaiting_receipt_count: 1,
          unknown_outcome_count: 2,
          pending_buyer_effects_count: 1,
          dead_letter_buyer_effects_count: 1,
          unhealthy_mailboxes_count: 1,
          pending_approvals_count: 3,
          consent_suppressed_people_count: 4,
          consent_stopped_cadences_count: 2,
          next_scheduled_cadence_at: '2027-01-01T15:00:00.000Z',
        },
      }),
    );
    assert.equal(degraded.hasIssues, true);
    assert.equal(degraded.totalAttentionCount, 9);
    assert.equal(degraded.pillClass, 'crm-pill-err');
    assert.equal(degraded.metrics.find((m) => m.id === 'dispatches').value, '3');
    assert.equal(degraded.metrics.find((m) => m.id === 'buyer_effects').value, '2');
    assert.equal(degraded.metrics.find((m) => m.id === 'consent').detail, '2 stopped sequences');
  });
});

describe('DeliveryHealthPanel SSR rendering & GovernanceView mount', () => {
  it('renders loading state, healthy All clear state, and actionable recovery controls', () => {
    const loadingHtml = renderToStaticMarkup(createElement(DeliveryHealthPanel, { deferLoad: true }));
    assert.match(loadingHtml, /Checking delivery health/);

    const clearHtml = renderToStaticMarkup(
      createElement(DeliveryHealthPanel, { initialSnapshot: makeSnapshot() }),
    );
    assert.match(clearHtml, /All clear/);
    assert.match(clearHtml, /Unresolved Dispatches/);
    assert.match(clearHtml, /Consent-Suppressed/);

    const unauthorizedHtml = renderToStaticMarkup(
      createElement(DeliveryHealthPanel, { initialUnauthorized: true }),
    );
    assert.match(unauthorizedHtml, /Admin access required/);
    assert.doesNotMatch(unauthorizedHtml, /could not load right now/);
    assert.doesNotMatch(unauthorizedHtml, /Refresh/);

    const awaitingHtml = renderToStaticMarkup(
      createElement(
        DeliveryHealthPanel,
        {
          initialSnapshot: makeSnapshot({
            summary: {
              awaiting_receipt_count: 1,
              unknown_outcome_count: 0,
              pending_buyer_effects_count: 0,
              dead_letter_buyer_effects_count: 0,
              unhealthy_mailboxes_count: 0,
              pending_approvals_count: 0,
              consent_suppressed_people_count: 0,
              consent_stopped_cadences_count: 0,
              next_scheduled_cadence_at: null,
            },
            cadence_dispatches: [
              {
                run_id: '01944444-1111-7222-8333-000000000102',
                step_index: 0,
                cadence_slug: 'founder_retry',
                run_status: 'active',
                current_step: 0,
                person_id: '01944444-1111-7222-8333-000000000202',
                person_name: 'Clara Reclaim',
                person_email: 'clara@northstar.example',
                mailbox_id: '01944444-1111-7222-8333-000000000301',
                mailbox_email: 'founder@archway.example',
                transport: 'adapter',
                status: 'awaiting_receipt',
                claimed_at: '2027-01-01T11:59:55.000Z',
                age_seconds: 5,
                recommended_action: 'Awaiting provider receipt.',
              },
            ],
          }),
        },
      ),
    );
    assert.match(awaitingHtml, /Awaiting receipt/);
    assert.match(awaitingHtml, /unlocks after 60s to prevent duplicate sends/);
    assert.match(awaitingHtml, /disabled=""[^>]*title="Wait 60 seconds after claim/);

    const issueHtml = renderToStaticMarkup(
      createElement(
        DeliveryHealthPanel,
        {
          initialSnapshot: makeSnapshot({
            summary: {
              awaiting_receipt_count: 0,
              unknown_outcome_count: 1,
              pending_buyer_effects_count: 0,
              dead_letter_buyer_effects_count: 1,
              unhealthy_mailboxes_count: 1,
              pending_approvals_count: 1,
              consent_suppressed_people_count: 2,
              consent_stopped_cadences_count: 1,
              next_scheduled_cadence_at: '2027-01-02T10:00:00.000Z',
            },
            cadence_dispatches: [
              {
                run_id: '01944444-1111-7222-8333-000000000101',
                step_index: 0,
                cadence_slug: 'founder_intro',
                run_status: 'active',
                current_step: 0,
                person_id: '01944444-1111-7222-8333-000000000201',
                person_name: 'Maya Chen',
                person_email: 'maya@northstar.example',
                mailbox_id: '01944444-1111-7222-8333-000000000301',
                mailbox_email: 'founder@archway.example',
                transport: 'adapter',
                status: 'unknown_outcome',
                claimed_at: '2027-01-01T11:45:00.000Z',
                age_seconds: 900,
                recommended_action: 'Check your Sent folder first before confirming or retrying.',
              },
            ],
            buyer_effects: [
              {
                effect_key: 'quote_accept:01944444-1111-7222-8333-000000000401',
                kind: 'quote_accepted',
                status: 'dead_letter',
                attempts: 10,
                next_attempt_at: null,
                last_error: 'mail_sent: HTTP 503',
                step_receipts_json: {},
                in_flight: false,
                created_at: '2027-01-01T10:00:00.000Z',
                updated_at: '2027-01-01T11:50:00.000Z',
                recommended_action: 'Fix mail transport and click Retry now.',
              },
            ],
            mailboxes: [
              {
                id: '01944444-1111-7222-8333-000000000302',
                owner_id: 'founder',
                email_address: 'sales@archway.example',
                provider: 'm365',
                status: 'active',
                binding_status: 'active',
                connect_binding_ref: 'connect:m365/sales',
                healthy: false,
                code: 'm365_continuation_pending',
                reason: 'Microsoft 365 delta continuation page pending',
                next_action: 'Run Sync on this mailbox in Mail and services.',
                cursor_summary: {
                  sync_health: 'healthy',
                  last_synced_at: null,
                  last_healthy_sync_at: null,
                  pending_count: 0,
                  has_pending_pages: true,
                  reconciliation_required: false,
                  stale: false,
                  last_sync_error: null,
                  has_m365_continuation: true,
                },
                updated_at: '2027-01-01T11:55:00.000Z',
              },
            ],
            pending_approvals: [
              {
                action_id: 'act_local_test_42',
                action: 'crm.deal.close_won',
                tool_name: 'crm.deal.close_won',
                target: 'deal:01944444-1111-7222-8333-000000000501',
                requested_by: 'agent:closer',
                summary: 'Move Northstar deal to Closed Won',
                created_at: '2027-01-01T11:00:00.000Z',
                expires_at: '2027-01-01T18:00:00.000Z',
                review_url: '/governance?warrant=act_local_test_42',
              },
            ],
          }),
        },
      ),
    );
    assert.match(issueHtml, /Outcome unknown/);
    assert.match(issueHtml, /Confirm sent/);
    assert.match(issueHtml, /Release &amp; retry/);
    assert.match(issueHtml, /Dead letter/);
    assert.match(issueHtml, /Retry now/);
    assert.match(issueHtml, /Reconnect mailbox/);
    assert.match(issueHtml, /href="\/governance\?section=mailboxes"/);
    assert.match(issueHtml, /href="\/inbox"/);
    assert.match(issueHtml, /href="\/governance\?warrant=act_local_test_42"/);

    const ackUnadvancedHtml = renderToStaticMarkup(
      createElement(DeliveryHealthPanel, {
        initialSnapshot: makeSnapshot({
          summary: {
            awaiting_receipt_count: 0,
            unknown_outcome_count: 0,
            acknowledged_unadvanced_count: 1,
            pending_buyer_effects_count: 0,
            dead_letter_buyer_effects_count: 0,
            unhealthy_mailboxes_count: 0,
            pending_approvals_count: 0,
            consent_suppressed_people_count: 0,
            consent_stopped_cadences_count: 0,
            next_scheduled_cadence_at: null,
          },
          cadence_dispatches: [
            {
              run_id: '01944444-1111-7222-8333-000000000199',
              step_index: 0,
              cadence_slug: 'founder_ack_stuck',
              run_status: 'active',
              current_step: 0,
              person_id: '01944444-1111-7222-8333-000000000299',
              person_name: 'Devon Stuck',
              person_email: 'devon@northstar.example',
              mailbox_id: '01944444-1111-7222-8333-000000000301',
              mailbox_email: 'founder@archway.example',
              transport: 'adapter',
              status: 'acknowledged_unadvanced',
              claimed_at: '2027-01-01T11:50:00.000Z',
              receipt_id: 'gmail_ack_199',
              acknowledged_at: '2027-01-01T11:50:02.000Z',
              age_seconds: 598,
              recommended_action: 'Provider already accepted this step; advance the cadence without re-sending.',
            },
          ],
        }),
      }),
    );
    assert.match(ackUnadvancedHtml, /Acknowledged · step stuck/);
    assert.match(ackUnadvancedHtml, /gmail_ack_199/);
    assert.match(ackUnadvancedHtml, /Advance step \(no resend\)/);
    assert.doesNotMatch(ackUnadvancedHtml, /Release &amp; retry/);
    assert.doesNotMatch(ackUnadvancedHtml, /Confirm sent/);
  });

  it('mounts DeliveryHealthPanel inside GovernanceView on both Agents and Agents at work sections', () => {
    const initialData = { ok: true, principals: [] };
    const agentsHtml = renderToStaticMarkup(createElement(GovernanceView, { initialData, section: 'agents' }));
    assert.match(agentsHtml, /Delivery &amp; Operations Health/);

    const runtimeHtml = renderToStaticMarkup(
      createElement(GovernanceView, { initialData, section: 'runtime', initialView: 'Agents at work' }),
    );
    assert.match(runtimeHtml, /Delivery &amp; Operations Health/);
  });

  it('surfaces Microsoft 365 re-consent notice directly in the GovernanceView Accounts table row', () => {
    const legacyHtml = renderToStaticMarkup(
      createElement(GovernanceView, {
        section: 'connectors',
        initialData: {
          ok: true,
          principals: [],
          integrations: {
            oauth: {
              vault_configured: true,
              providers: {
                google: { configured: true, client_id_present: true, redirect_uri: 'http://local/g' },
                microsoft: { configured: true, client_id_present: true, redirect_uri: 'http://local/ms' },
              },
            },
            mail_transport: {
              provider: 'resend',
              from: 'founder@archway.example',
              reply_to_domain: 'replies.archway.example',
              cloudflare_bcc_ready: false,
            },
            bindings: [
              {
                id: 'bnd_ms_legacy',
                binding_ref: 'vault:microsoft/legacy',
                provider: 'microsoft',
                account_email: 'legacy-ms@contoso.example',
                scopes_json: ['openid', 'email', 'User.Read', 'Mail.Read', 'Mail.Send'],
                status: 'active',
                token_expires_at: null,
                last_error: null,
              },
            ],
            mailboxes: [
              {
                id: 'mb_ms_legacy',
                email_address: 'legacy-ms@contoso.example',
                provider: 'm365',
                privacy_tier: 'subject_and_metadata',
                status: 'active',
              },
            ],
            calendars: [],
          },
        },
      }),
    );
    assert.match(legacyHtml, /legacy-ms@contoso\.example/);
    assert.match(legacyHtml, /Re-consent required \(missing Mail\.ReadWrite \/ Mail\.Send\)/);

    const upgradedHtml = renderToStaticMarkup(
      createElement(GovernanceView, {
        section: 'connectors',
        initialData: {
          ok: true,
          principals: [],
          integrations: {
            oauth: {
              vault_configured: true,
              providers: {
                google: { configured: true, client_id_present: true, redirect_uri: 'http://local/g' },
                microsoft: { configured: true, client_id_present: true, redirect_uri: 'http://local/ms' },
              },
            },
            mail_transport: {
              provider: 'resend',
              from: 'founder@archway.example',
              reply_to_domain: 'replies.archway.example',
              cloudflare_bcc_ready: false,
            },
            bindings: [
              {
                id: 'bnd_ms_ok',
                binding_ref: 'vault:microsoft/upgraded',
                provider: 'microsoft',
                account_email: 'ready-ms@contoso.example',
                scopes_json: ['openid', 'email', 'User.Read', 'Mail.ReadWrite', 'Mail.Send'],
                status: 'active',
                token_expires_at: null,
                last_error: null,
              },
            ],
            mailboxes: [
              {
                id: 'mb_ms_ok',
                email_address: 'ready-ms@contoso.example',
                provider: 'm365',
                privacy_tier: 'subject_and_metadata',
                status: 'active',
              },
            ],
            calendars: [],
          },
        },
      }),
    );
    assert.match(upgradedHtml, /ready-ms@contoso\.example/);
    assert.doesNotMatch(upgradedHtml, /Re-consent required/);
  });
});

describe('Next.js crmProxy preview handlers for delivery health and export headers', () => {
  it('serves preview GET/POST delivery health routes and emits export completeness headers', async () => {
    const prevApi = process.env.CRM_API_URL;
    const prevPreview = process.env.ARCHWAY_PREVIEW_MODE;
    process.env.CRM_API_URL = '';
    process.env.ARCHWAY_PREVIEW_MODE = '1';
    try {
      const getRes = await crmProxy.GET(new NextRequest('http://localhost:3001/api/crm/ops/delivery-health'), {
        params: Promise.resolve({ path: ['ops', 'delivery-health'] }),
      });
      assert.equal(getRes.status, 200);
      const getJson = await getRes.json();
      assert.equal(getJson.ok, true);
      assert.equal(getJson.previewMode, true);
      assert.equal(typeof getJson.summary.awaiting_receipt_count, 'number');
      assert.ok(Array.isArray(getJson.mailboxes));

      const confirmRes = await crmProxy.POST(
        new NextRequest(
          'http://localhost:3001/api/crm/ops/delivery-health/cadence-dispatches/01944444-1111-7222-8333-000000000101/0/resolve',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'confirm_sent', receipt_id: 'preview_msg_1' }),
          },
        ),
        {
          params: Promise.resolve({
            path: ['ops', 'delivery-health', 'cadence-dispatches', '01944444-1111-7222-8333-000000000101', '0', 'resolve'],
          }),
        },
      );
      assert.equal(confirmRes.status, 200);
      const confirmJson = await confirmRes.json();
      assert.equal(confirmJson.ok, true);
      assert.equal(confirmJson.receipt_id, 'preview_msg_1');
      assert.equal(confirmJson.released, false);

      const advanceAckRes = await crmProxy.POST(
        new NextRequest(
          'http://localhost:3001/api/crm/ops/delivery-health/cadence-dispatches/01944444-1111-7222-8333-000000000101/0/resolve',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'advance_acknowledged' }),
          },
        ),
        {
          params: Promise.resolve({
            path: ['ops', 'delivery-health', 'cadence-dispatches', '01944444-1111-7222-8333-000000000101', '0', 'resolve'],
          }),
        },
      );
      assert.equal(advanceAckRes.status, 200);
      const advanceAckJson = await advanceAckRes.json();
      assert.equal(advanceAckJson.ok, true);
      assert.equal(advanceAckJson.action, 'advance_acknowledged');
      assert.equal(advanceAckJson.released, false);
      assert.equal(advanceAckJson.current_step, 1);

      const invalidResolve = await crmProxy.POST(
        new NextRequest(
          'http://localhost:3001/api/crm/ops/delivery-health/cadence-dispatches/01944444-1111-7222-8333-000000000101/0/resolve',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'invalid_action' }),
          },
        ),
        {
          params: Promise.resolve({
            path: ['ops', 'delivery-health', 'cadence-dispatches', '01944444-1111-7222-8333-000000000101', '0', 'resolve'],
          }),
        },
      );
      assert.equal(invalidResolve.status, 422);

      const retryRes = await crmProxy.POST(
        new NextRequest(
          'http://localhost:3001/api/crm/ops/delivery-health/buyer-outbox/quote_accept%3A01944444-1111-7222-8333-000000000401/retry',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          },
        ),
        {
          params: Promise.resolve({
            path: ['ops', 'delivery-health', 'buyer-outbox', 'quote_accept:01944444-1111-7222-8333-000000000401', 'retry'],
          }),
        },
      );
      assert.equal(retryRes.status, 200);
      const retryJson = await retryRes.json();
      assert.equal(retryJson.ok, true);
      assert.equal(retryJson.item.status, 'completed');

      const malformedRetryRes = await crmProxy.POST(
        new NextRequest(
          'http://localhost:3001/api/crm/ops/delivery-health/buyer-outbox/%E0%A4%A/retry',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          },
        ),
        {
          params: Promise.resolve({
            path: ['ops', 'delivery-health', 'buyer-outbox', '%E0%A4%A', 'retry'],
          }),
        },
      );
      assert.equal(malformedRetryRes.status, 400);
      assert.equal((await malformedRetryRes.json()).error.code, 'INVALID_REQUEST');

      const exportRes = await crmProxy.POST(
        new NextRequest('http://localhost:3001/api/crm/objects/company/export.csv', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ max_rows: 25 }),
        }),
        {
          params: Promise.resolve({ path: ['objects', 'company', 'export.csv'] }),
        },
      );
      assert.equal(exportRes.status, 200);
      assert.equal(exportRes.headers.get('x-export-limit-rows'), '25');
      assert.equal(exportRes.headers.get('x-export-limit-bytes'), String(25 * 1024 * 1024));
    } finally {
      if (prevApi === undefined) delete process.env.CRM_API_URL;
      else process.env.CRM_API_URL = prevApi;
      if (prevPreview === undefined) delete process.env.ARCHWAY_PREVIEW_MODE;
      else process.env.ARCHWAY_PREVIEW_MODE = prevPreview;
    }
  });
});
