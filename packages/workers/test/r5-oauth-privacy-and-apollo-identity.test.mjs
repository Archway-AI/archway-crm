import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assessMailboxSyncHealth,
  GmailWorkspaceAdapter,
  Microsoft365GraphAdapter,
} from '@archwayai/crm-mail';
import {
  advanceRepCadenceStep,
  DEFAULT_OAUTH_MAILBOX_PRIVACY_TIER,
  enrichApolloProspects,
  isSafeSlackResponseUrl,
  OAuthTokenBroker,
  parseSlackInteractionPayload,
  postSlackResponseUrlUpdate,
  resolveOAuthPrivacyTier,
  runOrgMailboxSyncSweep,
} from '../dist/index.js';

const MASTER_KEY = 'r5_test_vault_master_key_32_bytes_minimum';
const STATE_SECRET = 'r5_test_state_hmac_secret_32_bytes_value';
const ACTOR = {
  orgId: 'org_r5',
  actorId: 'usr_founder',
  actorKind: 'person',
  sourceKind: 'api',
  role: 'admin',
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createInMemoryOAuthBroker({ oauthFetch, providers }) {
  const states = new Map();
  const bindings = new Map();
  const createdMailboxes = [];
  const createdCalendars = [];

  const broker = new OAuthTokenBroker({
    pool: {},
    vaultMasterKey: MASTER_KEY,
    stateSigningSecret: STATE_SECRET,
    providers,
    fetchImpl: oauthFetch,
  });

  broker.vault.saveOAuthState = async (ctx, input) => {
    const row = {
      id: `st_${states.size + 1}`,
      org_id: ctx.orgId,
      owner_id: ctx.actorId,
      state_sha256: input.stateSha256,
      provider: input.provider,
      scope_preset: input.scopePreset,
      return_to: input.returnTo,
      key_version: input.keyVersion,
      pkce_iv: input.pkceIv,
      pkce_tag: input.pkceTag,
      pkce_ciphertext: input.pkceCiphertext,
      expires_at: input.expiresAt,
      consumed_at: null,
    };
    states.set(`${ctx.orgId}:${input.stateSha256}`, row);
    return { id: row.id, expires_at: row.expires_at };
  };
  broker.vault.consumeOAuthState = async (orgId, stateSha256) => {
    const key = `${orgId}:${stateSha256}`;
    const row = states.get(key);
    if (!row || row.consumed_at) return null;
    row.consumed_at = new Date().toISOString();
    return row;
  };
  broker.vault.upsertSealedBinding = async (ctx, input) => {
    const row = {
      id: `bnd_${bindings.size + 1}`,
      org_id: ctx.orgId,
      owner_id: ctx.actorId,
      binding_ref: input.bindingRef,
      provider: input.provider,
      account_email: input.accountEmail.toLowerCase(),
      scopes_json: input.scopes,
      key_version: input.keyVersion,
      sealed_iv: input.sealedIv,
      sealed_tag: input.sealedTag,
      sealed_ciphertext: input.sealedCiphertext,
      token_expires_at: input.tokenExpiresAt,
      status: 'active',
      last_refreshed_at: new Date().toISOString(),
      last_error: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    bindings.set(`${ctx.orgId}:${input.bindingRef}`, row);
    return row;
  };
  broker.vault.getSealedBindingByRef = async (orgId, bindingRef) =>
    bindings.get(`${orgId}:${bindingRef}`) ?? null;
  broker.vault.updateSealedCiphertext = async () => {};
  broker.vault.markBindingError = async () => {};

  broker.phase2.createMailbox = async (_ctx, input) => {
    const mb = { id: `mb_${createdMailboxes.length + 1}`, ...input };
    createdMailboxes.push(mb);
    return mb;
  };
  broker.workspace.upsertCalendarConnection = async (_ctx, input) => {
    const cal = { id: `cal_${createdCalendars.length + 1}`, ...input };
    createdCalendars.push(cal);
    return cal;
  };

  return { broker, createdMailboxes, createdCalendars, bindings };
}

test('R5 P0-6: OAuthTokenBroker defaults to subject_and_metadata for threaded inbox and honors explicit privacy_tier / privacy_mode choices', async () => {
  assert.equal(DEFAULT_OAUTH_MAILBOX_PRIVACY_TIER, 'subject_and_metadata');
  assert.equal(resolveOAuthPrivacyTier(undefined), 'subject_and_metadata');
  assert.equal(resolveOAuthPrivacyTier('headers_and_snippet'), 'subject_and_metadata');
  assert.equal(resolveOAuthPrivacyTier('subject_and_metadata'), 'subject_and_metadata');
  assert.equal(resolveOAuthPrivacyTier('full_content'), 'full_content');
  assert.equal(resolveOAuthPrivacyTier('metadata_only'), 'metadata_only');
  assert.throws(
    () => resolveOAuthPrivacyTier('unsupported_tier'),
    (err) => err?.code === 'INVALID_PRIVACY_TIER' && err?.status === 422,
  );

  const googleCfg = {
    provider: 'google',
    clientId: 'gid-r5',
    clientSecret: 'gsec-r5',
    redirectUri: 'https://api.crm.example.com/v1/oauth/google/callback',
  };
  const { broker, createdMailboxes } = createInMemoryOAuthBroker({
    providers: { google: googleCfg },
    oauthFetch: async (url) => {
      const u = String(url);
      if (u.includes('oauth2.googleapis.com/token')) {
        return jsonResponse({
          access_token: 'ya29.r5_token',
          refresh_token: '1//r5_refresh',
          expires_in: 3600,
          scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send',
          token_type: 'Bearer',
        });
      }
      return jsonResponse({ email: 'founder@acme.example' });
    },
  });

  // 1. Default OAuth onboarding uses subject_and_metadata (preserving original Subject for Gmail threading)
  const startedDefault = await broker.startAuthorization(ACTOR, { provider: 'google', scopePreset: 'mail_only' });
  assert.equal(startedDefault.privacy_tier, 'subject_and_metadata');
  const completedDefault = await broker.completeCallback({
    provider: 'google',
    code: 'code_1',
    state: startedDefault.state,
  });
  assert.equal(completedDefault.privacyTier, 'subject_and_metadata');
  assert.equal(createdMailboxes[0].privacy_tier, 'subject_and_metadata');

  // 2. Explicit privacy_mode='headers_and_snippet' maps to subject_and_metadata
  const startedAlias = await broker.startAuthorization(ACTOR, {
    provider: 'google',
    scopePreset: 'mail_only',
    privacyMode: 'headers_and_snippet',
  });
  assert.equal(startedAlias.privacy_tier, 'subject_and_metadata');

  // 3. Explicit privacy_tier='metadata_only' is respected end-to-end through sealed PKCE state
  const startedMeta = await broker.startAuthorization(ACTOR, {
    provider: 'google',
    scopePreset: 'mail_only',
    privacyTier: 'metadata_only',
  });
  assert.equal(startedMeta.privacy_tier, 'metadata_only');
  const completedMeta = await broker.completeCallback({
    provider: 'google',
    code: 'code_2',
    state: startedMeta.state,
  });
  assert.equal(completedMeta.privacyTier, 'metadata_only');
  assert.equal(createdMailboxes[1].privacy_tier, 'metadata_only');

  // 4. Explicit privacy_tier='full_content' is respected end-to-end
  const startedFull = await broker.startAuthorization(ACTOR, {
    provider: 'google',
    scopePreset: 'mail_only',
    privacyTier: 'full_content',
  });
  const completedFull = await broker.completeCallback({
    provider: 'google',
    code: 'code_3',
    state: startedFull.state,
  });
  assert.equal(completedFull.privacyTier, 'full_content');
  assert.equal(createdMailboxes[2].privacy_tier, 'full_content');
});

test('R5 P0-5: OAuthTokenBroker blocks Microsoft 365 sends with 403 MAILBOX_INSUFFICIENT_SCOPE when Mail.ReadWrite was not granted', async () => {
  const msCfg = {
    provider: 'microsoft',
    clientId: 'ms-client-id',
    clientSecret: 'ms-client-secret',
    redirectUri: 'https://api.crm.example.com/v1/oauth/microsoft/callback',
  };
  let returnedScope = 'openid email profile offline_access User.Read Mail.Read Mail.Send';
  const { broker } = createInMemoryOAuthBroker({
    providers: { microsoft: msCfg },
    oauthFetch: async (url) => {
      const u = String(url);
      if (u.includes('/oauth2/v2.0/token')) {
        return jsonResponse({
          access_token: 'm365.access.token',
          refresh_token: 'm365.refresh.token',
          expires_in: 3600,
          scope: returnedScope,
          token_type: 'Bearer',
        });
      }
      return jsonResponse({ mail: 'rep@contoso.example' });
    },
  });

  // Authorization URL requests Mail.ReadWrite + Mail.Send
  const startedLegacy = await broker.startAuthorization(ACTOR, { provider: 'microsoft', scopePreset: 'mail_only' });
  assert.ok(startedLegacy.scopes.includes('Mail.ReadWrite'));
  assert.ok(startedLegacy.scopes.includes('Mail.Send'));

  // Simulate legacy Entra token exchange returning only Mail.Read + Mail.Send
  const completedLegacy = await broker.completeCallback({
    provider: 'microsoft',
    code: 'code_legacy',
    state: startedLegacy.state,
  });
  assert.equal(completedLegacy.reconsentRequired, true);
  assert.deepEqual(completedLegacy.missingSendScopes, ['Mail.ReadWrite']);

  const scopeValidation = await broker.validateBindingScopes(ACTOR.orgId, completedLegacy.bindingRef, 'send');
  assert.equal(scopeValidation?.ok, false);
  assert.equal(scopeValidation?.code, 'MAILBOX_INSUFFICIENT_SCOPE');
  assert.deepEqual(scopeValidation?.missingScopes, ['Mail.ReadWrite']);

  // Sending fails closed with 403 MAILBOX_INSUFFICIENT_SCOPE + reconnect_required
  await assert.rejects(
    () => broker.resolveAccessToken(ACTOR.orgId, completedLegacy.bindingRef, { requiredOperation: 'send' }),
    (err) =>
      err?.status === 403 &&
      err?.code === 'MAILBOX_INSUFFICIENT_SCOPE' &&
      err?.details?.reconnect_required === true &&
      Array.isArray(err?.details?.missing_scopes) &&
      err.details.missing_scopes.includes('Mail.ReadWrite'),
  );

  // Sync-only still resolves token cleanly
  const syncToken = await broker.resolveAccessToken(ACTOR.orgId, completedLegacy.bindingRef, { requiredOperation: 'sync' });
  assert.equal(syncToken, 'm365.access.token');

  // Re-consent with Mail.ReadWrite + Mail.Send unblocks send cleanly
  returnedScope = 'openid email profile offline_access User.Read Mail.ReadWrite Mail.Send';
  const startedUpgraded = await broker.startAuthorization(ACTOR, { provider: 'microsoft', scopePreset: 'mail_only' });
  const completedUpgraded = await broker.completeCallback({
    provider: 'microsoft',
    code: 'code_upgraded',
    state: startedUpgraded.state,
  });
  assert.equal(completedUpgraded.reconsentRequired, false);
  assert.deepEqual(completedUpgraded.missingSendScopes, []);
  const sendToken = await broker.resolveAccessToken(ACTOR.orgId, completedUpgraded.bindingRef, { requiredOperation: 'send' });
  assert.equal(sendToken, 'm365.access.token');
});

test('R5 P0-5: advanceRepCadenceStep pre-flight pauses legacy Mail.Read M365 bindings before dispatch claims/daily caps/Graph HTTP, and sync sweep passes requiredOperation=sync', async () => {
  const msCfg = {
    provider: 'microsoft',
    clientId: 'ms-client-cadence',
    clientSecret: 'ms-secret-cadence',
    redirectUri: 'https://api.crm.example.com/v1/oauth/microsoft/callback',
  };
  let scopeToReturn = 'openid email profile offline_access User.Read Mail.Read Mail.Send';
  const { broker } = createInMemoryOAuthBroker({
    providers: { microsoft: msCfg },
    oauthFetch: async (url) => {
      const u = String(url);
      if (u.includes('/oauth2/v2.0/token')) {
        return jsonResponse({
          access_token: 'm365.cadence.token',
          refresh_token: 'm365.cadence.refresh',
          expires_in: 3600,
          scope: scopeToReturn,
          token_type: 'Bearer',
        });
      }
      return jsonResponse({ mail: 'rep-cadence@contoso.example' });
    },
  });

  const startedLegacy = await broker.startAuthorization(ACTOR, { provider: 'microsoft', scopePreset: 'mail_only' });
  const completedLegacy = await broker.completeCallback({
    provider: 'microsoft',
    code: 'code_cadence_legacy',
    state: startedLegacy.state,
  });

  const runId = '01944444-3000-7000-8000-000000000901';
  const personId = '01944444-3000-7000-8000-000000000902';
  const mailboxId = '01944444-3000-7000-8000-000000000903';
  const freshIso = new Date().toISOString();
  const executedSql = [];
  const seenResolveOpts = [];
  let graphSendCalls = 0;
  let graphSyncCalls = 0;

  const mockPool = {
    async connect() {
      return {
        async query(sql, params) {
          const text = String(sql);
          executedSql.push({ sql: text, params });
          if (text.includes('FROM public.crm_cadence_runs') && text.includes('WHERE id = $1')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: runId,
                  cadence_slug: 'm365_scope_guard',
                  person_id: personId,
                  deal_id: null,
                  mailbox_id: mailboxId,
                  status: 'active',
                  current_step: 0,
                  steps_json: [{ delay_hours: 0, subject: 'Quick check-in', body_text: 'Hello {{first_name}}' }],
                  started_at: freshIso,
                  variant_key: 'A',
                  track_opens: false,
                  track_clicks: false,
                },
              ],
            };
          }
          if (text.includes('FROM public.crm_people')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: personId,
                  first_name: 'Nadia',
                  last_name: 'Chen',
                  primary_email_norm: 'nadia@northstar.example',
                  consent_state: 'subscribed',
                  company_name: 'Northstar',
                },
              ],
            };
          }
          if (text.includes('EXISTS (SELECT 1 FROM public.crm_mailbox_sync_events')) {
            return { rowCount: 1, rows: [{ has_reply: false }] };
          }
          if (text.includes("UPDATE public.crm_cadence_runs SET status = 'paused'")) {
            return { rowCount: 1, rows: [] };
          }
          return { rowCount: 0, rows: [] };
        },
        release() {},
      };
    },
  };

  const workerDeps = {
    pool: mockPool,
    repo: {
      async listRecords() {
        return { records: [] };
      },
    },
    phase2: {
      async getCommercialEligibilityFlags(_ctx, ids) {
        return Object.fromEntries(ids.map((id) => [id, { is_existing_customer: false, has_open_critical_support: false }]));
      },
      async getRecipientConsentAndDailyCount() {
        return {
          recipientConsentState: 'subscribed',
          dailySentCount: 0,
          mailbox: {
            id: mailboxId,
            provider: 'm365',
            status: 'active',
            email_address: 'rep-cadence@contoso.example',
            connect_binding_ref: completedLegacy.bindingRef,
            daily_send_cap: 100,
            privacy_tier: 'subject_and_metadata',
            cursor_json: { syncHealth: 'healthy', lastHealthySyncAt: freshIso },
          },
        };
      },
      async listMailboxes() {
        return [
          {
            id: mailboxId,
            provider: 'm365',
            status: 'active',
            email_address: 'rep-cadence@contoso.example',
            connect_binding_ref: completedLegacy.bindingRef,
            privacy_tier: 'subject_and_metadata',
            cursor_json: { syncHealth: 'healthy', lastHealthySyncAt: freshIso },
          },
        ];
      },
      async ingestMailboxMessages() {
        return { syncedCount: 0, deduplicatedCount: 0, updatedPeopleIds: [], inbound: new Map() };
      },
    },
    adapters: {
      m365: {
        provider: 'm365',
        async sync(cursor) {
          graphSyncCalls += 1;
          return { messages: [], nextCursor: { ...cursor, syncHealth: 'healthy' } };
        },
        async send() {
          graphSendCalls += 1;
          throw new Error('Graph send must never be called for legacy Mail.Read binding');
        },
      },
    },
    resolveConnectToken: (bindingRef, orgId, opts) => {
      seenResolveOpts.push({ bindingRef, orgId, opts });
      return broker.resolveAccessToken(orgId ?? ACTOR.orgId, bindingRef, opts);
    },
  };

  // 1. advanceRepCadenceStep fails closed BEFORE dispatch claims, daily send caps, and Graph HTTP
  const res = await advanceRepCadenceStep(workerDeps, ACTOR, runId);
  assert.equal(res.outcome, 'paused_mailbox_error');
  assert.match(res.reason ?? '', /Mail\.ReadWrite/);
  assert.equal(graphSendCalls, 0);
  assert.equal(seenResolveOpts.length, 1);
  assert.deepEqual(seenResolveOpts[0].opts, { requiredOperation: 'send' });
  assert.equal(
    executedSql.some((q) => q.sql.includes('crm_cadence_dispatch_claims')),
    false,
    'must NOT insert dispatch claims when M365 send scope pre-flight fails',
  );
  assert.equal(
    executedSql.some((q) => q.sql.includes('crm_mailbox_daily_sends')),
    false,
    'must NOT touch daily send cap table when M365 send scope pre-flight fails',
  );

  // 2. Sync sweep passes { requiredOperation: 'sync' }, so legacy Mail.Read binding can still sync cleanly
  const syncOk = await runOrgMailboxSyncSweep(workerDeps, ACTOR.orgId);
  assert.equal(syncOk.errors.length, 0);
  assert.equal(syncOk.mailboxesPolled, 1);
  assert.equal(graphSyncCalls, 1);
  assert.deepEqual(seenResolveOpts[1].opts, { requiredOperation: 'sync' });

  // 3. Binding lacking BOTH Mail.Read and Mail.ReadWrite fails gracefully inside sync sweep without throwing
  scopeToReturn = 'openid email profile offline_access User.Read';
  const startedNoRead = await broker.startAuthorization(ACTOR, { provider: 'microsoft', scopePreset: 'mail_only' });
  const completedNoRead = await broker.completeCallback({
    provider: 'microsoft',
    code: 'code_no_read',
    state: startedNoRead.state,
  });
  workerDeps.phase2.listMailboxes = async () => [
    {
      id: mailboxId,
      provider: 'm365',
      status: 'active',
      email_address: 'rep-cadence@contoso.example',
      connect_binding_ref: completedNoRead.bindingRef,
      privacy_tier: 'subject_and_metadata',
      cursor_json: { syncHealth: 'healthy', lastHealthySyncAt: freshIso },
    },
  ];
  const syncBlocked = await runOrgMailboxSyncSweep(workerDeps, ACTOR.orgId);
  assert.equal(syncBlocked.mailboxesPolled, 0);
  assert.equal(syncBlocked.errors.length, 1);
  assert.match(syncBlocked.errors[0].error, /Mail\.ReadWrite/);
  assert.deepEqual(syncBlocked.failedMailboxIds, [mailboxId]);
  assert.equal(graphSyncCalls, 1, 'adapter.sync must not be called when sync scope pre-flight fails');
  const degradedUpdate = executedSql.find((q) => q.sql.includes('reconsentRequired'));
  assert.ok(degradedUpdate, 'degraded cursor update should persist reconsentRequired flag');
  assert.deepEqual(degradedUpdate.params[3], [true]);
});

test('R5 4.3: Apollo single and bulk enrichment identically reject mismatched and missing provider IDs', async () => {
  const targetA = {
    person_id: '00000000-0000-4000-8000-000000000501',
    apollo_id: 'ap_expected_1',
    first_name: 'Maya',
    domain: 'northstar.example',
  };
  const targetB = {
    person_id: '00000000-0000-4000-8000-000000000502',
    apollo_id: 'ap_expected_2',
    first_name: 'Liam',
    domain: 'northstar.example',
  };

  // 1. Mismatched provider ID returned by Apollo
  const singleMismatch = await enrichApolloProspects({
    apiKey: 'apollo-r5-key',
    targets: [targetA],
    fetchImpl: async () =>
      jsonResponse({
        credits_consumed: 1,
        person: {
          id: 'ap_stranger_999',
          first_name: 'Stranger',
          last_name: 'Wrong',
          email: 'stranger@wrong.example',
          email_status: 'verified',
        },
      }),
  });

  const bulkMismatch = await enrichApolloProspects({
    apiKey: 'apollo-r5-key',
    targets: [targetA, targetB],
    fetchImpl: async () =>
      jsonResponse({
        credits_consumed: 2,
        matches: [
          {
            id: 'ap_stranger_999',
            first_name: 'Stranger',
            last_name: 'Wrong',
            email: 'stranger@wrong.example',
            email_status: 'verified',
          },
          {
            id: 'ap_expected_2',
            first_name: 'Liam',
            last_name: 'Patel',
            email: 'liam@northstar.example',
            email_status: 'verified',
          },
        ],
      }),
  });

  // Both single and bulk reject targetA identically without overwriting apollo_id or leaking stranger email
  assert.deepEqual(singleMismatch.matches[0], bulkMismatch.matches[0]);
  assert.equal(singleMismatch.matches[0].matched, false);
  assert.equal(singleMismatch.matches[0].apollo_id, 'ap_expected_1');
  assert.equal(singleMismatch.matches[0].email, null);
  assert.deepEqual(singleMismatch.matches[0].identity_conflict, {
    expected_apollo_id: 'ap_expected_1',
    returned_apollo_id: 'ap_stranger_999',
    reason: 'apollo_id_mismatch',
  });
  // Unaffected matching sibling in bulk still succeeds
  assert.equal(bulkMismatch.matches[1].matched, true);
  assert.equal(bulkMismatch.matches[1].email, 'liam@northstar.example');

  // 2. Missing person.id when target requested explicit apollo_id is identically rejected in single & bulk
  const singleMissingId = await enrichApolloProspects({
    apiKey: 'apollo-r5-key',
    targets: [targetA],
    fetchImpl: async () =>
      jsonResponse({
        person: {
          first_name: 'Maya',
          email: 'unverified-owner@northstar.example',
          email_status: 'verified',
        },
      }),
  });
  const bulkMissingId = await enrichApolloProspects({
    apiKey: 'apollo-r5-key',
    targets: [targetA, targetB],
    fetchImpl: async () =>
      jsonResponse({
        matches: [
          {
            first_name: 'Maya',
            email: 'unverified-owner@northstar.example',
            email_status: 'verified',
          },
          {
            id: 'ap_expected_2',
            first_name: 'Liam',
            email: 'liam@northstar.example',
            email_status: 'verified',
          },
        ],
      }),
  });
  assert.deepEqual(singleMissingId.matches[0], bulkMissingId.matches[0]);
  assert.equal(singleMissingId.matches[0].matched, false);
  assert.equal(singleMissingId.matches[0].email, null);
  assert.deepEqual(singleMissingId.matches[0].identity_conflict, {
    expected_apollo_id: 'ap_expected_1',
    returned_apollo_id: null,
    reason: 'missing_returned_id',
  });
});

test('R5 4.7: Slack response_url SSRF validation and card POST helper', async () => {
  // Strictly validates https://hooks.slack.com/<non-empty-path>
  assert.equal(isSafeSlackResponseUrl('https://hooks.slack.com/actions/T01/123/secret'), true);
  for (const unsafeUrl of [
    '',
    'http://hooks.slack.com/actions/T01/123/secret',
    'https://hooks.slack.com/',
    'https://hooks.slack.com:8443/actions/T01/123/secret',
    'https://user:pass@hooks.slack.com/actions/T01/123/secret',
    'https://hooks.slack.com.attacker.example/actions/T01/123/secret',
    'https://attacker.example/actions/T01/123/secret',
    'https://169.254.169.254/latest/meta-data',
    'https://127.0.0.1/actions/local',
  ]) {
    assert.equal(isSafeSlackResponseUrl(unsafeUrl), false, `must reject unsafe URL: ${unsafeUrl}`);
  }

  // parseSlackInteractionPayload preserves response_url when supplied
  const parsed = parseSlackInteractionPayload(
    JSON.stringify({
      type: 'block_actions',
      team: { id: 'T01' },
      channel: { id: 'C01' },
      user: { id: 'U01', username: 'alice' },
      response_url: 'https://hooks.slack.com/actions/T01/999/token',
      actions: [{ action_id: 'crm_proposal_approve', value: 'prop_1' }],
    }),
  );
  assert.equal(parsed.response_url, 'https://hooks.slack.com/actions/T01/999/token');

  // SSRF URL never triggers fetch
  let calls = 0;
  const rejected = await postSlackResponseUrlUpdate({
    responseUrl: 'https://evil.example/actions/T01/1/2',
    payload: { replace_original: true, text: 'Approved', blocks: [] },
    fetchImpl: async () => {
      calls += 1;
      return new Response('ok', { status: 200 });
    },
  });
  assert.equal(rejected.status, 'rejected_unsafe_url');
  assert.equal(rejected.attempted, false);
  assert.equal(calls, 0);

  // Valid URL sends replace_original + blocks
  const seen = [];
  const sent = await postSlackResponseUrlUpdate({
    responseUrl: 'https://hooks.slack.com/actions/T01/999/token',
    payload: {
      replace_original: true,
      text: 'Send quote · Approved',
      blocks: [{ type: 'section', text: { type: 'plain_text', text: 'Decision · Approved' } }],
    },
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), method: init.method, body: JSON.parse(String(init.body)) });
      return new Response('ok', { status: 200 });
    },
  });
  assert.equal(sent.status, 'sent');
  assert.equal(sent.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://hooks.slack.com/actions/T01/999/token');
  assert.equal(seen[0].body.replace_original, true);
  assert.equal(seen[0].body.text, 'Send quote · Approved');
});

test('R5 reconsent recovery: runOrgMailboxSyncSweep with REAL Microsoft365GraphAdapter and GmailWorkspaceAdapter clears stale reconsentRequired and restores healthy sync', async () => {
  const m365MailboxId = '01944444-3000-7000-8000-000000000951';
  const gmailMailboxId = '01944444-3000-7000-8000-000000000952';
  const persistedCursors = new Map();

  const realM365 = new Microsoft365GraphAdapter({
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/mailFolders/sentitems/')) {
        return jsonResponse({
          value: [],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=sent_ok',
        });
      }
      return jsonResponse({
        value: [],
        '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=inbox_ok',
      });
    },
  });

  const realGmail = new GmailWorkspaceAdapter({
    retryBaseDelayMs: 0,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/profile')) {
        return jsonResponse({ emailAddress: 'gmail-rep@acme.example', historyId: '4200' });
      }
      return jsonResponse({ historyId: '4200', history: [] });
    },
  });

  const realSweepOut = await runOrgMailboxSyncSweep(
    {
      pool: {
        async connect() {
          return {
            async query() {
              return { rows: [], rowCount: 0 };
            },
            release() {},
          };
        },
      },
      repo: {},
      phase2: {
        async listMailboxes() {
          return [
            {
              id: m365MailboxId,
              provider: 'm365',
              status: 'active',
              email_address: 'm365-rep@acme.example',
              connect_binding_ref: 'vault:microsoft:m365-rep@acme.example',
              privacy_tier: 'subject_and_metadata',
              cursor_json: {
                syncHealth: 'degraded',
                lastSyncError: 'Microsoft 365 mailbox lacks required delegated Graph scope(s) to sync mail: Mail.ReadWrite.',
                reconsentRequired: true,
                missingScopes: ['Mail.ReadWrite'],
              },
            },
            {
              id: gmailMailboxId,
              provider: 'gmail',
              status: 'active',
              email_address: 'gmail-rep@acme.example',
              connect_binding_ref: 'vault:google:gmail-rep@acme.example',
              privacy_tier: 'subject_and_metadata',
              cursor_json: {
                historyId: '4100',
                syncHealth: 'degraded',
                lastSyncError: 'Google Workspace mailbox lacks required Gmail OAuth scope(s): https://www.googleapis.com/auth/gmail.readonly.',
                reconsentRequired: true,
                missingScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
              },
            },
          ];
        },
        async ingestMailboxMessages(_ctx, mailboxId, _msgs, nextCursor) {
          persistedCursors.set(mailboxId, nextCursor);
          return { syncedCount: 0, deduplicatedCount: 0, updatedPeopleIds: [], inbound: new Map() };
        },
      },
      resolveConnectToken: async () => 'tok_reconsented_valid',
      adapters: {
        m365: realM365,
        gmail: realGmail,
      },
    },
    ACTOR.orgId,
  );

  assert.equal(realSweepOut.mailboxesPolled, 2);
  assert.equal(realSweepOut.failedMailboxIds.length, 0);
  assert.equal(realSweepOut.errors.length, 0);

  for (const id of [m365MailboxId, gmailMailboxId]) {
    const cursor = persistedCursors.get(id);
    assert.ok(cursor, `expected persisted cursor for ${id}`);
    assert.equal(cursor.reconsentRequired, undefined);
    assert.equal(cursor.missingScopes, undefined);
    assert.equal(cursor.lastSyncError, undefined);
    assert.equal(cursor.syncHealth, 'healthy');
    assert.equal(assessMailboxSyncHealth(cursor).healthy, true);
  }

  // Also verify normalizeSyncCursor itself strips stale reconsentRequired/missingScopes
  // for BOTH m365 and gmail even if a custom adapter spreads prevCursor into nextCursor.
  const customPersisted = new Map();
  const customSweepOut = await runOrgMailboxSyncSweep(
    {
      pool: {
        async connect() {
          return {
            async query() {
              return { rows: [], rowCount: 0 };
            },
            release() {},
          };
        },
      },
      repo: {},
      phase2: {
        async listMailboxes() {
          return [
            {
              id: m365MailboxId,
              provider: 'm365',
              status: 'active',
              email_address: 'm365-rep@acme.example',
              connect_binding_ref: 'vault:microsoft:m365-rep@acme.example',
              privacy_tier: 'subject_and_metadata',
              cursor_json: {
                syncHealth: 'degraded',
                lastSyncError: 'MAILBOX_INSUFFICIENT_SCOPE: missing Mail.ReadWrite',
                reconsentRequired: true,
                missingScopes: ['Mail.ReadWrite'],
              },
            },
            {
              id: gmailMailboxId,
              provider: 'gmail',
              status: 'active',
              email_address: 'gmail-rep@acme.example',
              connect_binding_ref: 'vault:google:gmail-rep@acme.example',
              privacy_tier: 'subject_and_metadata',
              cursor_json: {
                historyId: '4100',
                syncHealth: 'degraded',
                lastSyncError: 'MAILBOX_INSUFFICIENT_SCOPE: missing gmail.readonly',
                reconsentRequired: true,
                missingScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
              },
            },
          ];
        },
        async ingestMailboxMessages(_ctx, mailboxId, _msgs, nextCursor) {
          customPersisted.set(mailboxId, nextCursor);
          return { syncedCount: 0, deduplicatedCount: 0, updatedPeopleIds: [], inbound: new Map() };
        },
      },
      resolveConnectToken: async () => 'tok_reconsented_valid',
      adapters: {
        m365: {
          provider: 'm365',
          async sync(cursor) {
            return { messages: [], nextCursor: { ...cursor, syncHealth: 'healthy' } };
          },
          async send() {
            throw new Error('unused');
          },
        },
        gmail: {
          provider: 'gmail',
          async sync(cursor) {
            return { messages: [], nextCursor: { ...cursor, syncHealth: 'healthy' } };
          },
          async send() {
            throw new Error('unused');
          },
        },
      },
    },
    ACTOR.orgId,
  );

  assert.equal(customSweepOut.failedMailboxIds.length, 0);
  assert.equal(customSweepOut.errors.length, 0);
  for (const id of [m365MailboxId, gmailMailboxId]) {
    const cursor = customPersisted.get(id);
    assert.ok(cursor, `expected custom persisted cursor for ${id}`);
    assert.equal(cursor.reconsentRequired, undefined);
    assert.equal(cursor.missingScopes, undefined);
    assert.equal(cursor.lastSyncError, undefined);
    assert.equal(cursor.syncHealth, 'healthy');
    assert.equal(assessMailboxSyncHealth(cursor).healthy, true);
  }
});
