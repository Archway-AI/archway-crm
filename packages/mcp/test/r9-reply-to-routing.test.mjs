import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SandboxMailTransport, verifySignedRecordReplyTo } from '@archwayai/crm-mail';
import { deliverQuoteProposalEmail } from '../dist/index.js';

const QUOTE_ID = '01944444-3000-7000-8000-000000000099';
const DEAL_ID = '01944444-3000-7000-8000-000000000088';
const SECRET = 'r9_mcp_reply_signing_secret_32bytes';
const MAIL_FROM = 'sales@acme-saas.io';

function makeRuntime(mail, replyToDomain, extra = {}) {
  return {
    repo: {
      listQuoteLineItems: async () => [
        {
          id: 'li_1',
          name: 'Annual Platform',
          quantity: 1,
          unit_price_cents: 1200000,
          discount_bps: 0,
          line_total_cents: 1200000,
          billing_interval: 'annual',
        },
      ],
      markQuoteIssued: async (_ctx, _quoteId, opts) => ({
        id: QUOTE_ID,
        deal_id: DEAL_ID,
        status: opts.delivery?.simulated ? 'pending_approval' : 'sent',
        delivery_status: opts.delivery?.delivery_status ?? 'simulated',
      }),
    },
    mail,
    mailFrom: MAIL_FROM,
    replyToDomain,
    replySigningSecret: SECRET,
    portalsBaseUrl: 'https://portals.acme-saas.io',
    publicBaseUrl: 'https://api.acme-saas.io',
    ensureQuoteRoomLinks: async () => ({
      buyerRoomUrl: 'https://portals.acme-saas.io/q/pt1_demo_token',
      pdfUrl: 'https://api.acme-saas.io/v1/public/quotes/pt1_demo_token/pdf',
      token: 'pt1_demo_token',
      reused: false,
    }),
    ...extra,
  };
}

describe('R9 P1-5: MCP deliverQuoteProposalEmail safe self-hosted reply-to routing', () => {
  const ctx = {
    orgId: 'org_r9_mcp',
    actorId: 'usr_founder',
    actorKind: 'person',
    sourceKind: 'api',
    role: 'admin',
  };
  const quote = {
    id: QUOTE_ID,
    deal_id: DEAL_ID,
    title: 'Acme Annual Order',
    version_num: 1,
    status: 'draft',
    total_cents: 1200000,
    currency: 'USD',
  };

  it('falls back to monitored mailFrom when replyToDomain is unset, placeholder, or default hosted domain', async () => {
    for (const domain of [null, undefined, '', 'inbound.example.com', 'mail.example.org', 'inbound.crm.archwayai.com']) {
      const mail = new SandboxMailTransport();
      await deliverQuoteProposalEmail(makeRuntime(mail, domain), ctx, quote, 'buyer@northstar.io', {
        idempotencyKey: `idem_fallback_${String(domain)}`,
        ledgerActionId: 'act_r9_1',
        ledgerReceiptId: 'rec_r9_1',
      });

      assert.equal(mail.sent.length, 1);
      assert.equal(
        mail.sent[0].replyTo,
        MAIL_FROM,
        `domain=${String(domain)} must route replies to monitored mailFrom instead of placeholder/hosted domain`,
      );
      assert.equal(mail.sent[0].replyTo.includes('inbound.example.com'), false);
      assert.equal(mail.sent[0].replyTo.includes('inbound.crm.archwayai.com'), false);
    }
  });

  it('stamps a verified signed reply+ address when an operator inbound MX domain is configured', async () => {
    const mail = new SandboxMailTransport();
    await deliverQuoteProposalEmail(makeRuntime(mail, 'inbound.acme-crm.com'), ctx, quote, 'buyer@northstar.io', {
      idempotencyKey: 'idem_configured_1',
      ledgerActionId: 'act_r9_2',
      ledgerReceiptId: 'rec_r9_2',
    });

    assert.equal(mail.sent.length, 1);
    const replyTo = mail.sent[0].replyTo;
    assert.ok(replyTo && replyTo.endsWith('@inbound.acme-crm.com'), `Expected @inbound.acme-crm.com, got ${replyTo}`);
    assert.deepEqual(verifySignedRecordReplyTo(replyTo, SECRET), {
      ok: true,
      orgId: 'org_r9_mcp',
      targetKind: 'quote',
      recordId: QUOTE_ID,
    });
  });
});
