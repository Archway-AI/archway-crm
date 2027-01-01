import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import { resolveEffectiveRolePolicy } from '@archwayai/crm-contracts';
import { registerV24Routes } from '../dist/routes-v24.js';

const ORG_ID = 'org_slack_r5';
const SIGNING_SECRET = 'r5_slack_signing_secret_for_tests_32bytes';

function signSlackForm(payloadObj, signingSecret = SIGNING_SECRET) {
  const rawForm = `payload=${encodeURIComponent(JSON.stringify(payloadObj))}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac('sha256', signingSecret).update(`v0:${ts}:${rawForm}`).digest('hex')}`;
  return { rawForm, ts, sig };
}

function createSlackCallbackHarness({
  proposals,
  failNextUpdateWith = null,
  slackFetch,
}) {
  const app = new Hono();
  const dedupeSeen = new Set();
  const recordedDeliveries = [];
  const proposalStore = new Map(proposals.map((p) => [p.id, { ...p }]));
  let failError = failNextUpdateWith;

  const prevEnvSecret = process.env.CRM_SLACK_R5_TEST_SECRET;
  process.env.CRM_SLACK_R5_TEST_SECRET = SIGNING_SECRET;

  const fakeV24 = {
    async getSlackConnection() {
      return {
        org_id: ORG_ID,
        workspace_name: 'Acme Slack',
        team_id: 'T_ACME',
        bot_credential_ref: null,
        signing_secret_ref: 'env:CRM_SLACK_R5_TEST_SECRET',
        webhook_url_ref: null,
        default_channel_id: 'C_REVOPS',
        approvals_channel_id: 'C_APPROVALS',
        enabled: true,
      };
    },
    async claimSlackDeliveryDedupeKey(_actor, input) {
      if (dedupeSeen.has(input.dedupe_key)) return false;
      dedupeSeen.add(input.dedupe_key);
      return true;
    },
    async recordSlackDelivery(_actor, input) {
      recordedDeliveries.push(input);
      return { id: `del_${recordedDeliveries.length}`, ...input };
    },
  };

  const fakeV17 = {
    async getEffectivePolicyForActor(actor) {
      return resolveEffectiveRolePolicy([], actor.actorId, 'rep');
    },
  };

  const fakeWave6 = {
    async getAgentProposal(_actor, id) {
      const found = proposalStore.get(id);
      if (!found) throw new Error(`Proposal not found: ${id}`);
      return { ...found };
    },
    async updateAgentProposalDecision(_actor, id, patch) {
      if (failError) {
        const err = failError;
        failError = null;
        throw err;
      }
      const cur = proposalStore.get(id);
      const next = { ...cur, status: patch.status, decline_reason: patch.declineReason ?? null };
      proposalStore.set(id, next);
      return { ...next };
    },
  };

  registerV24Routes(app, {
    repo: { pool: {} },
    v17: fakeV17,
    v23: {},
    v24: fakeV24,
    wave6: fakeWave6,
    workerDeps: { pool: {} },
    publicBaseUrl: 'https://api.crm.example.com',
    appBaseUrl: 'https://crm.example.com',
    trackingSecret: 'tracking_secret_r5_32_bytes_value',
    slackMasterSigningSecret: SIGNING_SECRET,
    slackFetch,
    slackResponseTimeoutMs: 500,
    buildAskSnapshot: async () => ({}),
    emitEvent: async () => {},
  });

  return {
    app,
    proposalStore,
    recordedDeliveries,
    cleanup() {
      if (prevEnvSecret === undefined) delete process.env.CRM_SLACK_R5_TEST_SECRET;
      else process.env.CRM_SLACK_R5_TEST_SECRET = prevEnvSecret;
    },
  };
}

test('R5 4.7: Slack interactive callback validates response_url against https://hooks.slack.com/, posts updated approved/declined/executed/failed cards, and returns fast 200 ACK', async () => {
  const postedUpdates = [];
  const harness = createSlackCallbackHarness({
    proposals: [
      { id: 'prop_approve', headline: 'Send Enterprise Quote', status: 'pending', object_slug: 'deal', record_id: 'deal_1' },
      { id: 'prop_decline', headline: 'Discount 25% Concession', status: 'pending', object_slug: 'deal', record_id: 'deal_2' },
      { id: 'prop_executed', headline: 'Already Sent Reply', status: 'executed', object_slug: 'deal', record_id: 'deal_3' },
      { id: 'prop_ssrf', headline: 'SSRF Test Proposal', status: 'pending', object_slug: 'deal', record_id: 'deal_4' },
    ],
    slackFetch: async (url, init) => {
      postedUpdates.push({
        url: String(url),
        method: init.method,
        body: JSON.parse(String(init.body)),
      });
      return new Response('ok', { status: 200 });
    },
  });

  try {
    // 1. Approve -> persists 'approved' (NOT 'executed'), POSTs updated Block Kit card to response_url, returns 200 ACK
    const approveSigned = signSlackForm({
      type: 'block_actions',
      team: { id: 'T_ACME' },
      channel: { id: 'C_APPROVALS' },
      message: { ts: '1735000001.000100' },
      user: { id: 'U_FOUNDER', username: 'founder' },
      response_url: 'https://hooks.slack.com/actions/T_ACME/1001/valid_approve',
      actions: [{ action_id: 'crm_proposal_approve', value: 'prop_approve' }],
    });
    const approveRes = await harness.app.fetch(
      new Request(`http://local/v1/public/slack/interactions/${ORG_ID}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-slack-request-timestamp': approveSigned.ts,
          'x-slack-signature': approveSigned.sig,
        },
        body: approveSigned.rawForm,
      }),
    );
    assert.equal(approveRes.status, 200);
    const approveJson = await approveRes.json();
    assert.equal(approveJson.ok, true);
    assert.equal(approveJson.outcome_state, 'approved');
    assert.equal(approveJson.decision.status, 'approved');
    assert.equal(approveJson.response_url_update.status, 'sent');
    assert.equal(harness.proposalStore.get('prop_approve').status, 'approved');
    assert.equal(postedUpdates.length, 1);
    assert.equal(postedUpdates[0].url, 'https://hooks.slack.com/actions/T_ACME/1001/valid_approve');
    assert.equal(postedUpdates[0].body.replace_original, true);
    assert.equal(postedUpdates[0].body.text, 'Send Enterprise Quote · Approved');
    const approveBlocksText = JSON.stringify(postedUpdates[0].body.blocks);
    assert.match(approveBlocksText, /Decision · Approved/);
    assert.match(approveBlocksText, /has not executed yet/i, 'approved card must NOT claim execution occurred');

    // 2. Decline -> persists 'declined', POSTs declined card to response_url
    const declineSigned = signSlackForm({
      type: 'block_actions',
      team: { id: 'T_ACME' },
      channel: { id: 'C_APPROVALS' },
      message: { ts: '1735000002.000200' },
      user: { id: 'U_FOUNDER', username: 'founder' },
      response_url: 'https://hooks.slack.com/actions/T_ACME/1002/valid_decline',
      actions: [{ action_id: 'crm_proposal_reject', value: 'prop_decline' }],
    });
    const declineRes = await harness.app.fetch(
      new Request(`http://local/v1/public/slack/interactions/${ORG_ID}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-slack-request-timestamp': declineSigned.ts,
          'x-slack-signature': declineSigned.sig,
        },
        body: declineSigned.rawForm,
      }),
    );
    assert.equal(declineRes.status, 200);
    const declineJson = await declineRes.json();
    assert.equal(declineJson.outcome_state, 'declined');
    assert.equal(declineJson.decision.status, 'declined');
    assert.equal(declineJson.response_url_update.status, 'sent');
    assert.equal(postedUpdates.length, 2);
    assert.equal(postedUpdates[1].body.replace_original, true);
    assert.equal(postedUpdates[1].body.text, 'Discount 25% Concession · Declined');
    assert.match(JSON.stringify(postedUpdates[1].body.blocks), /No action was executed/i);

    // 3. Already-executed proposal -> POSTs 'Executed' card without re-mutating
    const executedSigned = signSlackForm({
      type: 'block_actions',
      team: { id: 'T_ACME' },
      channel: { id: 'C_APPROVALS' },
      message: { ts: '1735000003.000300' },
      user: { id: 'U_FOUNDER', username: 'founder' },
      response_url: 'https://hooks.slack.com/actions/T_ACME/1003/already_executed',
      actions: [{ action_id: 'crm_proposal_approve', value: 'prop_executed' }],
    });
    const executedRes = await harness.app.fetch(
      new Request(`http://local/v1/public/slack/interactions/${ORG_ID}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-slack-request-timestamp': executedSigned.ts,
          'x-slack-signature': executedSigned.sig,
        },
        body: executedSigned.rawForm,
      }),
    );
    assert.equal(executedRes.status, 200);
    const executedJson = await executedRes.json();
    assert.equal(executedJson.outcome_state, 'executed');
    assert.equal(executedJson.response_url_update.status, 'sent');
    assert.equal(postedUpdates.length, 3);
    assert.equal(postedUpdates[2].body.text, 'Already Sent Reply · Executed');
    assert.match(JSON.stringify(postedUpdates[2].body.blocks), /Action executed and recorded in CRM/);

    // 4. SSRF attempt with non-hooks.slack.com response_url -> blocks POST while still persisting & returning 200 ACK
    const ssrfSigned = signSlackForm({
      type: 'block_actions',
      team: { id: 'T_ACME' },
      channel: { id: 'C_APPROVALS' },
      message: { ts: '1735000004.000400' },
      user: { id: 'U_FOUNDER', username: 'founder' },
      response_url: 'https://attacker.example/steal-card',
      actions: [{ action_id: 'crm_proposal_approve', value: 'prop_ssrf' }],
    });
    const ssrfRes = await harness.app.fetch(
      new Request(`http://local/v1/public/slack/interactions/${ORG_ID}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-slack-request-timestamp': ssrfSigned.ts,
          'x-slack-signature': ssrfSigned.sig,
        },
        body: ssrfSigned.rawForm,
      }),
    );
    assert.equal(ssrfRes.status, 200);
    const ssrfJson = await ssrfRes.json();
    assert.equal(ssrfJson.decision.status, 'approved');
    assert.equal(ssrfJson.response_url_update.status, 'rejected_unsafe_url');
    assert.equal(postedUpdates.length, 3, 'SSRF response_url must NEVER be fetched');
  } finally {
    harness.cleanup();
  }
});

test('R5 4.7: Slack callback surfaces failed card state on persistence failure and stays 200 ACK when Slack response_url is unreachable', async () => {
  const failedCardPosts = [];
  const failHarness = createSlackCallbackHarness({
    proposals: [
      { id: 'prop_db_err', headline: 'DB Error Proposal', status: 'pending', object_slug: 'deal', record_id: 'deal_5' },
    ],
    failNextUpdateWith: new Error('serialization conflict'),
    slackFetch: async (url, init) => {
      failedCardPosts.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response('ok', { status: 200 });
    },
  });

  try {
    const signed = signSlackForm({
      type: 'block_actions',
      team: { id: 'T_ACME' },
      channel: { id: 'C_APPROVALS' },
      user: { id: 'U_FOUNDER', username: 'founder' },
      response_url: 'https://hooks.slack.com/actions/T_ACME/2001/failed_card',
      actions: [{ action_id: 'crm_proposal_approve', value: 'prop_db_err' }],
    });
    const res = await failHarness.app.fetch(
      new Request(`http://local/v1/public/slack/interactions/${ORG_ID}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-slack-request-timestamp': signed.ts,
          'x-slack-signature': signed.sig,
        },
        body: signed.rawForm,
      }),
    );
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.outcome_state, 'failed');
    assert.equal(json.decision, null);
    assert.equal(json.error.code, 'PROPOSAL_DECISION_FAILED');
    assert.equal(failedCardPosts.length, 1);
    assert.equal(failedCardPosts[0].body.replace_original, true);
    assert.equal(failedCardPosts[0].body.text, 'DB Error Proposal · Failed');
    assert.match(JSON.stringify(failedCardPosts[0].body.blocks), /Action failed: serialization conflict/);
  } finally {
    failHarness.cleanup();
  }

  // Unreachable Slack response_url is non-fatal and still returns 200 ACK
  const unreachableHarness = createSlackCallbackHarness({
    proposals: [
      { id: 'prop_net_err', headline: 'Network Flake Proposal', status: 'pending', object_slug: 'deal', record_id: 'deal_6' },
    ],
    slackFetch: async () => {
      throw new Error('ECONNRESET');
    },
  });

  try {
    const signed = signSlackForm({
      type: 'block_actions',
      team: { id: 'T_ACME' },
      channel: { id: 'C_APPROVALS' },
      user: { id: 'U_FOUNDER', username: 'founder' },
      response_url: 'https://hooks.slack.com/actions/T_ACME/2002/unreachable',
      actions: [{ action_id: 'crm_proposal_approve', value: 'prop_net_err' }],
    });
    const res = await unreachableHarness.app.fetch(
      new Request(`http://local/v1/public/slack/interactions/${ORG_ID}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-slack-request-timestamp': signed.ts,
          'x-slack-signature': signed.sig,
        },
        body: signed.rawForm,
      }),
    );
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.decision.status, 'approved');
    assert.equal(json.response_url_update.status, 'failed');
    assert.match(json.response_url_update.error ?? '', /ECONNRESET/);
  } finally {
    unreachableHarness.cleanup();
  }
});
