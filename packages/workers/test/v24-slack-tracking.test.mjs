import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  buildApprovalCardSlackBlocks,
  buildDealAlertSlackBlocks,
  buildMeetingPrepSlackBlocks,
  dispatchSlackMessage,
  parseSlackInteractionPayload,
  resolveSlackSecretRef,
  verifySlackSignature,
} from '../dist/slack-connector.js';
import {
  TRANSPARENT_GIF_1X1,
  chooseSequenceVariant,
  injectEmailTracking,
  resolveSequenceStepVariant,
  signTrackingToken,
  summarizeAbWinner,
  validateRedirectTargetUrl,
  verifyTrackingToken,
} from '../dist/email-tracking.js';

const ACTOR = {
  orgId: 'org_v24_test',
  actorId: 'usr_revops_1',
  actorKind: 'user',
  sourceKind: 'ui',
  role: 'admin',
};

function makeSlackSignature(secret, timestampSec, rawBody) {
  return `v0=${createHmac('sha256', secret).update(`v0:${timestampSec}:${rawBody}`).digest('hex')}`;
}

function createFakeSlackRepo(connection) {
  const deliveries = [];
  return {
    deliveries,
    async getSlackConnection() {
      return connection;
    },
    async recordSlackDelivery(_ctx, input) {
      const row = {
        id: `del_${deliveries.length + 1}`,
        event_kind: input.event_kind,
        channel_id: input.channel_id,
        message_ts: input.message_ts ?? null,
        dedupe_key: input.dedupe_key ?? null,
        related_object_slug: input.related_object_slug ?? null,
        related_record_id: input.related_record_id ?? null,
        payload: input.payload,
        status: input.status,
        error_message: input.error_message ?? null,
        created_at: new Date('2026-12-24T12:00:00.000Z').toISOString(),
      };
      deliveries.push(row);
      return row;
    },
  };
}

describe('Slack signature verification', () => {
  const secret = 'slack_signing_secret_v24_test';
  const rawBody = 'payload=%7B%22type%22%3A%22block_actions%22%7D';
  const nowMs = 1_760_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  it('accepts a valid signature within the 300-second replay window', () => {
    const sig = makeSlackSignature(secret, nowSec - 300, rawBody);
    assert.deepEqual(
      verifySlackSignature({
        rawBody,
        timestampHeader: String(nowSec - 300),
        signatureHeader: sig,
        signingSecret: secret,
        nowMs,
      }),
      { valid: true },
    );
  });

  it('rejects a tampered body or signature', () => {
    const sig = makeSlackSignature(secret, nowSec, rawBody);
    const tamperedBody = verifySlackSignature({
      rawBody: `${rawBody}&extra=1`,
      timestampHeader: String(nowSec),
      signatureHeader: sig,
      signingSecret: secret,
      nowMs,
    });
    assert.equal(tamperedBody.valid, false);
    assert.equal(tamperedBody.reason, 'signature_mismatch');

    const badPrefix = verifySlackSignature({
      rawBody,
      timestampHeader: String(nowSec),
      signatureHeader: sig.replace('v0=', 'v1='),
      signingSecret: secret,
      nowMs,
    });
    assert.equal(badPrefix.valid, false);
    assert.equal(badPrefix.reason, 'invalid_signature_format');
  });

  it('rejects timestamps older or newer than 300 seconds and missing headers', () => {
    const expiredTs = nowSec - 301;
    const expired = verifySlackSignature({
      rawBody,
      timestampHeader: String(expiredTs),
      signatureHeader: makeSlackSignature(secret, expiredTs, rawBody),
      signingSecret: secret,
      nowMs,
    });
    assert.equal(expired.valid, false);
    assert.equal(expired.reason, 'timestamp_out_of_window');

    const futureTs = nowSec + 301;
    const future = verifySlackSignature({
      rawBody,
      timestampHeader: String(futureTs),
      signatureHeader: makeSlackSignature(secret, futureTs, rawBody),
      signingSecret: secret,
      nowMs,
    });
    assert.equal(future.valid, false);
    assert.equal(future.reason, 'timestamp_out_of_window');

    const missing = verifySlackSignature({
      rawBody,
      timestampHeader: undefined,
      signatureHeader: null,
      signingSecret: secret,
      nowMs,
    });
    assert.equal(missing.valid, false);
    assert.equal(missing.reason, 'missing_headers');
  });
});

describe('Slack Block Kit builders & interaction parsing', () => {
  it('builds meeting prep blocks with points, risks, schedule, and CRM link', () => {
    const blocks = buildMeetingPrepSlackBlocks({
      id: 'prep_1',
      title: 'Acme Q4 Renewal',
      summary: 'Renewal at $120k ARR with procurement review pending.',
      talking_points: ['Confirm security sign-off', 'Align on multi-year discount'],
      risk_flags: ['Economic buyer not invited'],
      scheduled_at: '2026-12-24T15:00:00Z',
      appBaseUrl: 'https://crm.example.com/',
      object_slug: 'deal',
      record_id: 'deal_99',
    });

    assert.equal(blocks[0].type, 'header');
    assert.equal(blocks[0].text.text, 'Acme Q4 Renewal');
    assert.ok(blocks.some((b) => b.type === 'section' && b.text.text.includes('Confirm security sign-off')));
    assert.ok(blocks.some((b) => b.type === 'section' && b.text.text.includes('Economic buyer not invited')));
    const actions = blocks.find((b) => b.type === 'actions');
    assert.equal(actions.elements[0].url, 'https://crm.example.com/records/deal/deal_99');
  });

  it('builds approval card blocks with interactive approve and reject buttons', () => {
    const blocks = buildApprovalCardSlackBlocks({
      id: 'prop_42',
      headline: 'Approve 12% Multi-Year Discount',
      rationale: 'Customer committed to 24-month prepayment.',
      action_kind: 'quote_discount',
      object_slug: 'deal',
      record_id: 'deal_42',
      appBaseUrl: 'https://crm.example.com',
    });

    const actions = blocks.find((b) => b.type === 'actions');
    assert.ok(actions);
    const approveBtn = actions.elements.find((e) => e.action_id === 'crm_proposal_approve');
    const rejectBtn = actions.elements.find((e) => e.action_id === 'crm_proposal_reject');
    assert.equal(approveBtn.value, 'prop_42');
    assert.equal(rejectBtn.value, 'prop_42');
    assert.equal(approveBtn.style, 'primary');
    assert.equal(rejectBtn.style, 'danger');
  });

  it('builds deal alert blocks and omits invalid appBaseUrl links', () => {
    const blocks = buildDealAlertSlackBlocks({
      headline: 'Deal entered Negotiation',
      body_markdown: '*Globex Enterprise* moved to `negotiation` ($95,000).',
      object_slug: 'deal',
      record_id: 'deal_7',
      appBaseUrl: 'javascript:alert(1)',
    });

    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].text.text, 'Deal entered Negotiation');
    assert.match(blocks[1].text.text, /Globex Enterprise/);
  });

  it('parses both urlencoded and raw JSON Slack interaction payloads', () => {
    const rawPayload = {
      type: 'block_actions',
      team: { id: 'T01ABC' },
      channel: { id: 'C02DEF' },
      message: { ts: '1735000000.001200' },
      user: { id: 'U03GHI', username: 'maya.revops' },
      actions: [{ action_id: 'crm_proposal_approve', value: 'prop_888' }],
    };

    const fromForm = parseSlackInteractionPayload(
      `payload=${encodeURIComponent(JSON.stringify(rawPayload))}`,
    );
    assert.deepEqual(fromForm, {
      type: 'block_actions',
      team_id: 'T01ABC',
      channel_id: 'C02DEF',
      message_ts: '1735000000.001200',
      slack_user_id: 'U03GHI',
      slack_user_name: 'maya.revops',
      action_id: 'crm_proposal_approve',
      action_value: 'prop_888',
      proposal_decision: { proposal_id: 'prop_888', decision: 'approved' },
    });

    const rejectJson = JSON.stringify({
      ...rawPayload,
      actions: [{ action_id: 'crm_proposal_reject', value: 'prop_999' }],
    });
    const fromJson = parseSlackInteractionPayload(rejectJson);
    assert.deepEqual(fromJson.proposal_decision, { proposal_id: 'prop_999', decision: 'rejected' });

    assert.throws(() => parseSlackInteractionPayload('not_payload=123'), /missing payload/);
    assert.throws(() => parseSlackInteractionPayload('{broken'), /not valid JSON/);
  });
});

describe('Slack secret resolution & dispatch', () => {
  it('resolves CRM_SLACK_* env: references and refuses arbitrary process.env keys or vault/connect refs', () => {
    const env = { CRM_SLACK_BOT_TOKEN: 'xoxb-test-token', DATABASE_URL: 'postgres://secret' };
    assert.equal(resolveSlackSecretRef('env:CRM_SLACK_BOT_TOKEN', env), 'xoxb-test-token');
    assert.equal(resolveSlackSecretRef('env:DATABASE_URL', env), null);
    assert.equal(resolveSlackSecretRef('env:CRM_SLACK_MISSING', env), null);
    assert.equal(resolveSlackSecretRef('vault:slack/bot', env), null);
    assert.equal(resolveSlackSecretRef('connect:slack-prod', env), null);
    assert.equal(resolveSlackSecretRef(null, env), null);
  });

  it('records simulated delivery when connection is disabled or credentials are unresolved', async () => {
    const repoDisabled = createFakeSlackRepo({
      org_id: ACTOR.orgId,
      workspace_name: 'Acme Slack',
      team_id: 'T1',
      bot_credential_ref: 'env:CRM_SLACK_BOT_TOKEN',
      signing_secret_ref: null,
      webhook_url_ref: null,
      default_channel_id: 'C_DEFAULT',
      meeting_prep_channel_id: 'C_PREP',
      approvals_channel_id: 'C_APPROVALS',
      deal_alerts_channel_id: 'C_ALERTS',
      lead_minutes_before_meeting: 30,
      enabled: false,
      updated_by: ACTOR.actorId,
      updated_at: '2026-12-24T00:00:00Z',
    });

    const blocks = buildDealAlertSlackBlocks({ headline: 'Alert', body_markdown: 'Body' });
    const simDisabled = await dispatchSlackMessage(
      { v24: repoDisabled, env: { CRM_SLACK_BOT_TOKEN: 'xoxb-secret' } },
      ACTOR,
      { event_kind: 'deal_alert', text: 'Alert', blocks },
    );
    assert.equal(simDisabled.status, 'simulated');
    assert.equal(simDisabled.channel_id, 'C_ALERTS');
    assert.deepEqual(simDisabled.payload.blocks, blocks);

    const repoVault = createFakeSlackRepo({
      ... (await repoDisabled.getSlackConnection()),
      enabled: true,
      bot_credential_ref: 'vault:slack/bot',
    });
    const simUnresolved = await dispatchSlackMessage(
      { v24: repoVault, env: {} },
      ACTOR,
      { event_kind: 'meeting_prep', text: 'Prep ready', blocks },
    );
    assert.equal(simUnresolved.status, 'simulated');
    assert.equal(simUnresolved.channel_id, 'C_PREP');
    assert.equal(simUnresolved.payload.reason, 'credentials_not_resolved');
  });

  it('dispatches via Slack chat.postMessage when bot token resolves', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ ok: true, ts: '1735000010.000500', channel: 'C_APPROVALS' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const repo = createFakeSlackRepo({
      org_id: ACTOR.orgId,
      workspace_name: 'Acme Slack',
      team_id: 'T1',
      bot_credential_ref: 'env:CRM_SLACK_BOT',
      signing_secret_ref: null,
      webhook_url_ref: null,
      default_channel_id: 'C_DEFAULT',
      meeting_prep_channel_id: null,
      approvals_channel_id: 'C_APPROVALS',
      deal_alerts_channel_id: null,
      lead_minutes_before_meeting: 30,
      enabled: true,
      updated_by: ACTOR.actorId,
      updated_at: '2026-12-24T00:00:00Z',
    });

    const blocks = buildApprovalCardSlackBlocks({ id: 'p1', headline: 'Approve', rationale: 'Good deal' });
    const delivery = await dispatchSlackMessage(
      { v24: repo, fetchImpl, env: { CRM_SLACK_BOT: 'xoxb-live' } },
      ACTOR,
      { event_kind: 'approval_card', text: 'Approve proposal', blocks, dedupe_key: 'approval:p1' },
    );

    assert.equal(delivery.status, 'sent');
    assert.equal(delivery.message_ts, '1735000010.000500');
    assert.equal(delivery.channel_id, 'C_APPROVALS');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'https://slack.com/api/chat.postMessage');
    assert.equal(seen[0].init.headers.authorization, 'Bearer xoxb-live');

    const failedApi = await dispatchSlackMessage(
      {
        v24: repo,
        fetchImpl: async () =>
          new Response(JSON.stringify({ ok: false, error: 'channel_not_found' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        env: { CRM_SLACK_BOT: 'xoxb-live' },
      },
      ACTOR,
      { event_kind: 'approval_card', text: 'Approve proposal', blocks },
    );
    assert.equal(failedApi.status, 'failed');
    assert.equal(failedApi.error_message, 'slack_api:channel_not_found');
  });

  it('posts to hooks.slack.com webhook and blocks private/non-HTTPS webhook URLs', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, init });
      return new Response('ok', { status: 200 });
    };

    const conn = {
      org_id: ACTOR.orgId,
      workspace_name: 'Acme Slack',
      team_id: 'T1',
      bot_credential_ref: null,
      signing_secret_ref: null,
      webhook_url_ref: 'env:CRM_SLACK_WEBHOOK',
      default_channel_id: 'C_DEFAULT',
      meeting_prep_channel_id: null,
      approvals_channel_id: null,
      deal_alerts_channel_id: null,
      lead_minutes_before_meeting: 30,
      enabled: true,
      updated_by: ACTOR.actorId,
      updated_at: '2026-12-24T00:00:00Z',
    };

    const repo = createFakeSlackRepo(conn);
    const blocks = buildDealAlertSlackBlocks({ headline: 'Won', body_markdown: 'Closed won!' });
    const sent = await dispatchSlackMessage(
      { v24: repo, fetchImpl, env: { CRM_SLACK_WEBHOOK: 'https://hooks.slack.com/services/T00/B00/XXXX' } },
      ACTOR,
      { event_kind: 'deal_alert', text: 'Won', blocks },
    );
    assert.equal(sent.status, 'sent');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'https://hooks.slack.com/services/T00/B00/XXXX');

    const blocked = await dispatchSlackMessage(
      { v24: repo, fetchImpl, env: { CRM_SLACK_WEBHOOK: 'https://169.254.169.254/latest/meta-data' } },
      ACTOR,
      { event_kind: 'deal_alert', text: 'SSRF attempt', blocks },
    );
    assert.equal(blocked.status, 'failed');
    assert.equal(blocked.error_message, 'unsafe_slack_webhook_url');
    assert.equal(seen.length, 1);

    const insecure = await dispatchSlackMessage(
      { v24: repo, fetchImpl, env: { CRM_SLACK_WEBHOOK: 'http://hooks.slack.com/services/T00/B00/XXXX' } },
      ACTOR,
      { event_kind: 'deal_alert', text: 'HTTP attempt', blocks },
    );
    assert.equal(insecure.status, 'failed');
    assert.equal(insecure.error_message, 'unsafe_slack_webhook_url');
    assert.equal(seen.length, 1);

    const noConnRepo = createFakeSlackRepo(null);
    const noConn = await dispatchSlackMessage(
      { v24: noConnRepo, fetchImpl, env: {} },
      ACTOR,
      { event_kind: 'test', text: 'Test', blocks },
    );
    assert.equal(noConn.status, 'simulated');
    assert.equal(noConn.channel_id, '#crm-notifications');
  });
});

describe('Email tracking tokens, pixel, redirect safety & HTML injection', () => {
  const secret = 'tracking_hmac_secret_v24';

  it('exports a valid 43-byte 1x1 transparent GIF89a', () => {
    assert.equal(TRANSPARENT_GIF_1X1.length, 43);
    assert.equal(TRANSPARENT_GIF_1X1.subarray(0, 6).toString('ascii'), 'GIF89a');
    assert.equal(TRANSPARENT_GIF_1X1[42], 0x3b);
  });

  it('signs and verifies tracking tokens and rejects tampering or expiry', () => {
    const token = signTrackingToken(
      {
        org_id: 'org_1',
        message_ref: 'msg_123',
        kind: 'click',
        template_slug: 'outbound-v1',
        variant_key: 'B',
        target_url: 'https://example.com/pricing',
      },
      secret,
      7,
    );

    const verified = verifyTrackingToken(token, secret);
    assert.ok(verified);
    assert.equal(verified.v, 1);
    assert.equal(verified.org_id, 'org_1');
    assert.equal(verified.message_ref, 'msg_123');
    assert.equal(verified.kind, 'click');
    assert.equal(verified.variant_key, 'B');
    assert.equal(verified.target_url, 'https://example.com/pricing');

    const [encoded, sig] = token.split('.');
    const tamperedSig = `${encoded}.${sig.slice(0, -1)}${sig.endsWith('a') ? 'b' : 'a'}`;
    assert.equal(verifyTrackingToken(tamperedSig, secret), null);
    assert.equal(verifyTrackingToken(token, 'wrong_secret'), null);

    const expiredAt = (verified.exp + 1) * 1000;
    assert.equal(verifyTrackingToken(token, secret, expiredAt), null);
  });

  it('validates safe http(s) redirect targets and blocks SSRF, protocols, and credentials', () => {
    assert.equal(validateRedirectTargetUrl('https://acme.example.com/pricing?plan=pro'), 'https://acme.example.com/pricing?plan=pro');
    assert.equal(validateRedirectTargetUrl('http://acme.example.com/docs'), 'http://acme.example.com/docs');
    assert.equal(validateRedirectTargetUrl('https://acme.example.com/@founder/post'), 'https://acme.example.com/@founder/post');

    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'mailto:founder@acme.com',
      'http://localhost:3000/admin',
      'http://127.0.0.1/internal',
      'https://0x7f000001/internal',
      'https://169.254.169.254/latest/meta-data/',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://10.0.0.5/secret',
      'https://[::1]/loopback',
      'https://[::ffff:127.0.0.1]/loopback',
      'https://user:pass@acme.example.com/',
      'https://@acme.example.com/',
      'https://evil.example.com\\@acme.example.com/',
      'not-a-url',
    ]) {
      assert.equal(validateRedirectTargetUrl(bad), null, `expected rejected: ${bad}`);
    }
  });

  it('injects open tracking pixel and rewrites safe links while preserving unsafe/mailto links', () => {
    const rawHtml =
      '<html><body><p>See <a href="https://acme.example.com/demo?a=1&amp;b=2">demo</a>, ' +
      '<a href="mailto:hi@acme.example.com">email</a>, ' +
      '<a href="http://127.0.0.1/local">local</a>, ' +
      '<a href="#top">top</a>.</p></body></html>';

    const result = injectEmailTracking({
      html: rawHtml,
      apiPublicBaseUrl: 'https://api.archway.example.com/',
      secret,
      org_id: 'org_1',
      message_ref: 'msg_456',
      template_slug: 'intro-seq',
      variant_key: 'B',
      recipient_email: 'buyer@acme.example.com',
      trackOpens: true,
      trackClicks: true,
    });

    assert.equal(result.click_links_rewritten, 1);
    assert.ok(result.open_token);

    const openPayload = verifyTrackingToken(result.open_token, secret);
    assert.equal(openPayload?.kind, 'open');
    assert.equal(openPayload?.variant_key, 'B');
    assert.match(result.html, /<img src="https:\/\/api\.archway\.example\.com\/v1\/public\/track\/open\/[^"]+"[^>]*\/><\/body>/);

    const clickMatch = result.html.match(/href="https:\/\/api\.archway\.example\.com\/v1\/public\/track\/click\/([^"]+)"/);
    assert.ok(clickMatch);
    const clickPayload = verifyTrackingToken(decodeURIComponent(clickMatch[1]), secret);
    assert.equal(clickPayload?.kind, 'click');
    assert.equal(clickPayload?.target_url, 'https://acme.example.com/demo?a=1&b=2');

    assert.match(result.html, /href="mailto:hi@acme\.example\.com"/);
    assert.match(result.html, /href="http:\/\/127\.0\.0\.1\/local"/);
    assert.match(result.html, /href="#top"/);

    const untouched = injectEmailTracking({
      html: rawHtml,
      apiPublicBaseUrl: 'https://api.archway.example.com',
      secret,
      org_id: 'org_1',
      message_ref: 'msg_456',
      trackOpens: false,
      trackClicks: false,
    });
    assert.equal(untouched.html, rawHtml);
    assert.equal(untouched.open_token, null);
    assert.equal(untouched.click_links_rewritten, 0);

    const openOnly = injectEmailTracking({
      html: '<p>Hi <a href="https://acme.example.com/x">link</a></p>',
      apiPublicBaseUrl: 'https://api.archway.example.com',
      secret,
      org_id: 'org_1',
      message_ref: 'msg_789',
      trackOpens: true,
      trackClicks: false,
    });
    assert.equal(openOnly.click_links_rewritten, 0);
    assert.ok(openOnly.open_token);
    assert.match(openOnly.html, /href="https:\/\/acme\.example\.com\/x"/);
    assert.match(openOnly.html, /<\/p><img src="https:\/\/api\.archway\.example\.com\/v1\/public\/track\/open\//);
  });
});

describe('Sequence A/B split, step variant resolution & winner summary', () => {
  it('assigns deterministic variants with balanced split distribution', () => {
    assert.equal(
      chooseSequenceVariant({ org_id: 'org_1', template_slug: 'seq', contact_key: 'a@x.com', ab_enabled: false }),
      'A',
    );
    assert.equal(
      chooseSequenceVariant({ org_id: 'org_1', template_slug: 'seq', contact_key: 'a@x.com', ab_enabled: true, split_pct_b: 0 }),
      'A',
    );
    assert.equal(
      chooseSequenceVariant({ org_id: 'org_1', template_slug: 'seq', contact_key: 'a@x.com', ab_enabled: true, split_pct_b: 100 }),
      'B',
    );

    const first = chooseSequenceVariant({
      org_id: 'org_1',
      template_slug: 'seq',
      contact_key: 'Jane@Acme.com',
      ab_enabled: true,
      split_pct_b: 50,
    });
    const second = chooseSequenceVariant({
      org_id: 'org_1',
      template_slug: 'seq',
      contact_key: 'jane@acme.com',
      ab_enabled: true,
      split_pct_b: 50,
    });
    assert.equal(first, second);

    let countB = 0;
    for (let i = 0; i < 1000; i += 1) {
      if (
        chooseSequenceVariant({
          org_id: 'org_1',
          template_slug: 'outbound-ab',
          contact_key: `lead_${i}@example.com`,
          ab_enabled: true,
          split_pct_b: 50,
        }) === 'B'
      ) {
        countB += 1;
      }
    }
    assert.ok(countB >= 430 && countB <= 570, `expected balanced 50/50 split, got ${countB}/1000 B`);
  });

  it('resolves A and B step copy across flat and nested step schemas', () => {
    const flatStep = {
      subject: 'Quick question',
      body_text: 'Body A',
      subject_b: 'Cutting manual CRM entry',
      body_text_b: 'Body B',
    };
    assert.deepEqual(resolveSequenceStepVariant(flatStep, 'A'), {
      subject: 'Quick question',
      body_text: 'Body A',
      variant_key: 'A',
    });
    assert.deepEqual(resolveSequenceStepVariant(flatStep, 'B'), {
      subject: 'Cutting manual CRM entry',
      body_text: 'Body B',
      variant_key: 'B',
    });

    const nestedStep = {
      subject: 'Intro',
      body_template: 'Shared body',
      variant_b: { subject: 'Short intro' },
    };
    assert.deepEqual(resolveSequenceStepVariant(nestedStep, 'B'), {
      subject: 'Short intro',
      body_text: 'Shared body',
      variant_key: 'B',
    });
  });

  it('summarizes A/B winners, ties, and insufficient data', () => {
    const stat = (template_slug, variant_key, sent, replies, reply_rate_pct) => ({
      template_slug,
      variant_key,
      sent,
      opens: sent,
      clicks: Math.floor(sent / 2),
      replies,
      bounces: 0,
      unsubscribes: 0,
      open_rate_pct: 100,
      click_rate_pct: 50,
      reply_rate_pct,
    });

    const summaries = summarizeAbWinner([
      stat('seq-b-wins', 'A', 50, 5, 10.0),
      stat('seq-b-wins', 'B', 50, 9, 18.0),
      stat('seq-a-wins', 'A', 40, 10, 25.0),
      stat('seq-a-wins', 'B', 40, 6, 15.0),
      stat('seq-tie', 'A', 30, 6, 20.0),
      stat('seq-tie', 'B', 30, 6, 20.0),
      stat('seq-low-n', 'A', 5, 2, 40.0),
      stat('seq-low-n', 'B', 5, 0, 0.0),
      stat('seq-single', 'A', 100, 20, 20.0),
    ]);

    const bySlug = Object.fromEntries(summaries.map((s) => [s.template_slug, s]));
    assert.equal(bySlug['seq-b-wins'].winner, 'B');
    assert.equal(bySlug['seq-b-wins'].lift_reply_pct, 8.0);
    assert.equal(bySlug['seq-a-wins'].winner, 'A');
    assert.equal(bySlug['seq-a-wins'].lift_reply_pct, 10.0);
    assert.equal(bySlug['seq-tie'].winner, 'tie');
    assert.equal(bySlug['seq-tie'].lift_reply_pct, 0);
    assert.equal(bySlug['seq-low-n'].winner, 'insufficient_data');
    assert.equal(bySlug['seq-low-n'].lift_reply_pct, 0);
    assert.equal(bySlug['seq-single'].winner, 'insufficient_data');
    assert.equal(bySlug['seq-single'].variant_b, null);
  });
});
