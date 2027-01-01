import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();

const STUB_NEXT_NAV = 'stub:r6-composer-next-navigation';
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
          exports.usePathname = () => '/inbox';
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
  buildComposeEmailHeaders,
  createDraftIdempotencyState,
  generateDraftIdempotencyKey,
  resolveDraftIdempotencyKey,
  rotateDraftIdempotencyState,
} = await import('../src/lib/composer-idempotency.ts');

const { submitMailboxOrContactEmail } = await import('../src/components/InboxWorkspace.tsx');
const {
  DeliveryHealthPanel,
  classifyBuyerEffectBadge,
} = await import('../src/components/DeliveryHealthPanel.tsx');
const crmProxyRoute = await import('../src/app/api/crm/[...path]/route.ts');

describe('Round 6 P0-5: First-party email composer Idempotency-Key lifecycle', () => {
  it('retains exact Idempotency-Key across retries of the same draft and rotates on confirmed send or payload change', () => {
    const initial = createDraftIdempotencyState('rec360');
    assert.match(initial.key, /^rec360_[0-9a-f-]{12,}$/i);
    assert.equal(initial.fingerprint, null);

    const payload = {
      to_email: 'buyer@northstar.example',
      subject: 'Updated Q2 Pricing',
      text: 'Attached is the revised proposal.',
    };

    // First attempt binds draft key to payload
    const attempt1 = resolveDraftIdempotencyKey(initial, payload, 'rec360');
    assert.equal(attempt1.key, initial.key);
    assert.equal(buildComposeEmailHeaders(attempt1.key)['Idempotency-Key'], initial.key);
    assert.equal(buildComposeEmailHeaders(attempt1.key)['content-type'], 'application/json');

    // Retry after 503 / network drop with identical payload reuses EXACT same Idempotency-Key
    const attempt2 = resolveDraftIdempotencyKey(attempt1.nextState, { ...payload }, 'rec360');
    assert.equal(attempt2.key, attempt1.key);

    // Retry 3 with differently-ordered keys still produces identical fingerprint and key
    const attempt3 = resolveDraftIdempotencyKey(
      attempt2.nextState,
      { text: payload.text, subject: payload.subject, to_email: payload.to_email },
      'rec360',
    );
    assert.equal(attempt3.key, attempt1.key);

    // User edits draft after a validation failure -> rotates to a fresh key (never hits 409 IDEMPOTENCY_KEY_REUSED)
    const edited = resolveDraftIdempotencyKey(
      attempt3.nextState,
      { ...payload, to_email: 'fixed@northstar.example' },
      'rec360',
    );
    assert.notEqual(edited.key, attempt1.key);

    // After confirmed send or draft clear -> rotates to a brand new key
    const nextDraft = rotateDraftIdempotencyState('rec360');
    assert.notEqual(nextDraft.key, edited.key);
    assert.equal(nextDraft.fingerprint, null);
    assert.notEqual(generateDraftIdempotencyKey('inbox_reply'), generateDraftIdempotencyKey('inbox_reply'));
  });

  it('submitMailboxOrContactEmail forwards identical Idempotency-Key across retry on ambiguous failure', async () => {
    const capturedHeaders = [];
    let calls = 0;
    const fakeFetch = async (_url, init) => {
      calls += 1;
      capturedHeaders.push(init.headers);
      if (calls === 1) {
        throw new Error('ECONNRESET after server accepted');
      }
      return new Response(
        JSON.stringify({
          ok: true,
          provider: 'resend',
          delivery_status: 'provider_accepted',
          providerMessageId: 're_idem_1',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    };

    const draftState = createDraftIdempotencyState('inbox_new');
    const draftPayload = {
      mailboxId: '',
      contactId: '01944444-1111-7222-8333-000000000001',
      toEmail: 'buyer@acme.example',
      subject: 'Order confirmation',
      body: 'Confirming shipment.',
    };

    const r1 = resolveDraftIdempotencyKey(draftState, draftPayload, 'inbox_new');
    const first = await submitMailboxOrContactEmail({
      ...draftPayload,
      idempotencyKey: r1.key,
      fetchImpl: fakeFetch,
    });
    assert.equal(first.kind, 'error');

    const r2 = resolveDraftIdempotencyKey(r1.nextState, draftPayload, 'inbox_new');
    const second = await submitMailboxOrContactEmail({
      ...draftPayload,
      idempotencyKey: r2.key,
      fetchImpl: fakeFetch,
    });
    assert.equal(second.kind, 'sent');
    assert.equal(capturedHeaders.length, 2);
    assert.equal(capturedHeaders[0]['idempotency-key'], r1.key);
    assert.equal(capturedHeaders[1]['idempotency-key'], r1.key);
  });
});

describe('Round 6 P0-5: DeliveryHealthPanel uncertain SES delivery reconciliation UI & preview proxy', () => {
  it('classifies uncertain buyer effects distinctly and renders both Confirm sent and Retry now controls', () => {
    assert.deepEqual(classifyBuyerEffectBadge('dead_letter', true), {
      label: 'Delivery uncertain',
      tone: 'err',
    });
    assert.deepEqual(classifyBuyerEffectBadge('dead_letter', false), {
      label: 'Dead letter',
      tone: 'err',
    });

    const html = renderToStaticMarkup(
      createElement(DeliveryHealthPanel, {
        initialSnapshot: {
          generated_at: '2027-01-01T12:00:00.000Z',
          stale_claim_ms: 300_000,
          summary: {
            awaiting_receipt_count: 0,
            unknown_outcome_count: 0,
            acknowledged_unadvanced_count: 0,
            pending_buyer_effects_count: 0,
            dead_letter_buyer_effects_count: 1,
            unhealthy_mailboxes_count: 0,
            pending_approvals_count: 0,
            consent_suppressed_people_count: 0,
            consent_stopped_cadences_count: 0,
            next_scheduled_cadence_at: null,
          },
          cadence_dispatches: [],
          buyer_effects: [
            {
              effect_key: 'quote_accept:01944444-1111-7222-8333-000000000501',
              kind: 'quote_accepted',
              status: 'dead_letter',
              attempts: 1,
              next_attempt_at: null,
              last_error: 'DELIVERY_UNCERTAIN: mail_sent via ses failed with ambiguous outcome (socket hang up)',
              delivery_uncertain: true,
              delivery_uncertain_provider: 'ses',
              step_receipts_json: { estate_handoff: { completed_at: '2027-01-01T11:59:00.000Z' } },
              in_flight: false,
              created_at: '2027-01-01T11:59:00.000Z',
              updated_at: '2027-01-01T11:59:01.000Z',
              recommended_action: 'Delivery outcome uncertain. Check SES logs first.',
            },
          ],
          mailboxes: [],
          pending_approvals: [],
          upcoming_cadences: [],
        },
      }),
    );

    assert.match(html, /Delivery uncertain/);
    assert.match(html, /Confirm sent/);
    assert.match(html, /Retry now/);
    assert.match(html, /Optional SES \/ provider message ID/);
  });

  it('preview proxy serves POST /api/crm/ops/delivery-health/buyer-outbox/:effectKey/confirm-sent cleanly', async () => {
    const prevPreview = process.env.ARCHWAY_PREVIEW_MODE;
    process.env.ARCHWAY_PREVIEW_MODE = '1';
    try {
      const req = new NextRequest(
        'http://localhost:3001/api/crm/ops/delivery-health/buyer-outbox/quote_accept%3A01944444-1111-7222-8333-000000000501/confirm-sent',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider_message_id: 'ses_msg_verified_99' }),
        },
      );
      const res = await crmProxyRoute.POST(req, {
        params: Promise.resolve({
          path: [
            'ops',
            'delivery-health',
            'buyer-outbox',
            'quote_accept:01944444-1111-7222-8333-000000000501',
            'confirm-sent',
          ],
        }),
      });
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.ok, true);
      assert.equal(json.item.status, 'completed');
      assert.equal(json.item.step_receipts_json.mail_sent.provider, 'manual_confirmed');
      assert.equal(json.item.step_receipts_json.mail_sent.message_id, 'ses_msg_verified_99');
    } finally {
      if (prevPreview === undefined) delete process.env.ARCHWAY_PREVIEW_MODE;
      else process.env.ARCHWAY_PREVIEW_MODE = prevPreview;
    }
  });
});
