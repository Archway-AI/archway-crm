import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  withOrgReadQuery,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;

describe('R5 P0-5 + P0-6 live PG18: OAuth privacy tier onboarding and Microsoft 365 scope guard on send', { skip: !ADMIN_URL }, () => {
  let adminPool;
  let appPool;
  let app;
  const ORG = `org_r5_mail_${Date.now()}`;
  const TOKEN = 'r5_live_pg_token_secret';
  let msScopeToGrant = 'openid email profile offline_access User.Read Mail.Read Mail.Send';
  let graphSendCalls = 0;

  const authHeaders = () => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': ORG,
    'x-archway-actor-id': 'usr_founder',
    'x-archway-role': 'admin',
    'content-type': 'application/json',
  });

  before(async () => {
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, {
      appRole: 'crm_app',
      appPassword: 'crm_app_r5_mail_password_2026',
    });
    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_r5_mail_password_2026';
    appPool = createCrmPool(parsed.toString());

    const created = createCrmApp({
      repo: new CrmRepository(appPool),
      events: new FixtureEvents(),
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'replies.archway.example',
      replySigningSecret: 'r5_reply_signing_secret_32_bytes_min',
      vaultMasterKey: 'r5_vault_master_key_32_bytes_minimum',
      oauthProviders: {
        google: {
          provider: 'google',
          clientId: 'google-cid-r5',
          clientSecret: 'google-csec-r5',
          redirectUri: 'https://api.crm.example.com/v1/oauth/google/callback',
        },
        microsoft: {
          provider: 'microsoft',
          clientId: 'ms-cid-r5',
          clientSecret: 'ms-csec-r5',
          redirectUri: 'https://api.crm.example.com/v1/oauth/microsoft/callback',
        },
      },
      oauthFetch: async (url) => {
        const u = String(url);
        if (u.includes('oauth2.googleapis.com/token')) {
          return new Response(
            JSON.stringify({
              access_token: 'ya29.r5_live',
              refresh_token: '1//r5_refresh',
              expires_in: 3600,
              scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send',
              token_type: 'Bearer',
            }),
            { status: 200 },
          );
        }
        if (u.includes('openidconnect.googleapis.com/v1/userinfo')) {
          return new Response(JSON.stringify({ email: 'gmail-founder@acme.example' }), { status: 200 });
        }
        if (u.includes('login.microsoftonline.com') && u.includes('/token')) {
          return new Response(
            JSON.stringify({
              access_token: 'm365.r5_live',
              refresh_token: 'm365.r5_refresh',
              expires_in: 3600,
              scope: msScopeToGrant,
              token_type: 'Bearer',
            }),
            { status: 200 },
          );
        }
        if (u.includes('graph.microsoft.com/v1.0/me')) {
          return new Response(JSON.stringify({ mail: 'ms-founder@acme.example' }), { status: 200 });
        }
        return new Response('not mocked', { status: 404 });
      },
      mailboxAdapters: {
        m365: {
          provider: 'm365',
          async sync(cursor) {
            return { messages: [], nextCursor: { ...(cursor ?? {}), syncHealth: 'healthy' } };
          },
          async send() {
            graphSendCalls += 1;
            return {
              provider: 'm365',
              externalMessageId: '<m365-sent-ok@acme.example>',
              rfcMessageId: '<m365-sent-ok@acme.example>',
              threadId: 'm365_conv_ok',
            };
          },
        },
      },
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    });
    app = created.app;
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it('provisions Gmail OAuth mailboxes with subject_and_metadata by default and honors explicit metadata_only', async () => {
    // Default start (no privacy_tier specified) -> subject_and_metadata
    const startDefault = await app
      .fetch(
        new Request('http://local/v1/oauth/google/start', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ scope_preset: 'mail_only' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(startDefault.ok, true);
    assert.equal(startDefault.privacy_tier, 'subject_and_metadata');

    const cbDefault = await app
      .fetch(
        new Request(
          `http://local/v1/oauth/google/callback?code=g_code_1&state=${encodeURIComponent(startDefault.state)}&format=json`,
        ),
      )
      .then((r) => r.json());
    assert.equal(cbDefault.ok, true);
    assert.equal(cbDefault.privacyTier, 'subject_and_metadata');

    const rowDefault = (
      await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT privacy_tier FROM public.crm_mailboxes WHERE id = $1`,
        [cbDefault.mailboxId],
      )
    ).rows[0];
    assert.equal(rowDefault.privacy_tier, 'subject_and_metadata');

    // Explicit opt-in metadata_only via privacy_mode persists metadata_only
    const startMeta = await app
      .fetch(
        new Request('http://local/v1/oauth/google/start', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ scope_preset: 'mail_only', privacy_mode: 'metadata_only' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(startMeta.privacy_tier, 'metadata_only');
    const cbMeta = await app
      .fetch(
        new Request(
          `http://local/v1/oauth/google/callback?code=g_code_2&state=${encodeURIComponent(startMeta.state)}&format=json`,
        ),
      )
      .then((r) => r.json());
    assert.equal(cbMeta.privacyTier, 'metadata_only');

    const rowMeta = (
      await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT privacy_tier FROM public.crm_mailboxes WHERE id = $1`,
        [cbMeta.mailboxId],
      )
    ).rows[0];
    assert.equal(rowMeta.privacy_tier, 'metadata_only');
  });

  it('requests Mail.ReadWrite + Mail.Send for Microsoft 365, fails closed 403 MAILBOX_INSUFFICIENT_SCOPE for legacy Mail.Read bindings without consuming daily cap, and succeeds after re-consent', async () => {
    const startLegacy = await app
      .fetch(
        new Request('http://local/v1/oauth/microsoft/start', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ scope_preset: 'mail_only' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(startLegacy.ok, true);
    assert.ok(startLegacy.scopes.includes('Mail.ReadWrite'));
    assert.ok(startLegacy.scopes.includes('Mail.Send'));

    // Provider returns legacy Mail.Read + Mail.Send only
    msScopeToGrant = 'openid email profile offline_access User.Read Mail.Read Mail.Send';
    const cbLegacy = await app
      .fetch(
        new Request(
          `http://local/v1/oauth/microsoft/callback?code=ms_code_1&state=${encodeURIComponent(startLegacy.state)}&format=json`,
        ),
      )
      .then((r) => r.json());
    assert.equal(cbLegacy.ok, true);
    assert.equal(cbLegacy.reconsentRequired, true);
    assert.deepEqual(cbLegacy.missingSendScopes, ['Mail.ReadWrite']);

    const sendBlockedRes = await app.fetch(
      new Request(`http://local/v1/mailboxes/${cbLegacy.mailboxId}/send`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          to_email: 'buyer@northstar.example',
          subject: 'Proposal',
          text: 'Hello',
        }),
      }),
    );
    assert.equal(sendBlockedRes.status, 403);
    const sendBlockedJson = await sendBlockedRes.json();
    assert.equal(sendBlockedJson.error.code, 'MAILBOX_INSUFFICIENT_SCOPE');
    assert.equal(sendBlockedJson.error.details.reconnect_required, true);
    assert.ok(sendBlockedJson.error.details.missing_scopes.includes('Mail.ReadWrite'));
    assert.equal(graphSendCalls, 0, 'legacy M365 scope block must happen before adapter send');

    // Verify 0 daily send cap rows were consumed
    const capRows = (
      await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT send_count FROM public.crm_mailbox_daily_sends WHERE mailbox_id = $1`,
        [cbLegacy.mailboxId],
      )
    ).rows;
    assert.equal(capRows.length, 0, 'blocked scope error must not consume daily send cap');

    // Polish 1: GET /v1/ops/delivery-health surfaces reconsent_required for legacy Mail.Read M365 bindings
    const freshSyncIso = new Date().toISOString();
    await withOrgWriteQuery(
      appPool,
      ORG,
      `UPDATE public.crm_mailboxes SET cursor_json = $2::jsonb WHERE id = $1`,
      [cbLegacy.mailboxId, JSON.stringify({ syncHealth: 'healthy', lastSyncedAt: freshSyncIso, lastHealthySyncAt: freshSyncIso })],
    );
    const healthBefore = await app
      .fetch(new Request('http://local/v1/ops/delivery-health', { headers: authHeaders() }))
      .then((r) => r.json());
    assert.equal(healthBefore.ok, true);
    const legacyHealthItem = healthBefore.mailboxes.find((m) => m.id === cbLegacy.mailboxId);
    assert.ok(legacyHealthItem, 'legacy M365 mailbox must appear in delivery health');
    assert.equal(legacyHealthItem.healthy, false);
    assert.equal(legacyHealthItem.code, 'reconsent_required');
    assert.match(legacyHealthItem.reason ?? '', /Mail\.ReadWrite/);
    assert.ok(healthBefore.summary.unhealthy_mailboxes_count >= 1);

    // P0-5 Cadence worker pre-flight: advancing a cadence on legacy Mail.Read M365 binding pauses with
    // paused_mailbox_error and leaves 0 dispatch claims, 0 daily send cap rows, and 0 Graph HTTP calls
    const personRes = await app.fetch(
      new Request('http://local/v1/objects/person/records', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          first_name: 'Clara',
          last_name: 'Scope',
          primary_email_norm: 'clara.scope@northstar.example',
        }),
      }),
    );
    assert.equal(personRes.status, 201);
    const personId = (await personRes.json()).record.id;

    const enrollRes = await app.fetch(
      new Request('http://local/v1/cadences/enroll', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          cadence_slug: 'r5_m365_scope_guard',
          mailbox_id: cbLegacy.mailboxId,
          person_id: personId,
          steps: [{ delay_hours: 0, subject: 'Quick follow-up', body_text: 'Checking in on next steps.' }],
        }),
      }),
    );
    assert.equal(enrollRes.status, 201);
    const cadenceRunId = (await enrollRes.json()).run.id;

    const advanceRes = await app.fetch(
      new Request(`http://local/v1/cadences/${cadenceRunId}/advance`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({}),
      }),
    );
    assert.equal(advanceRes.status, 200);
    const advanceJson = await advanceRes.json();
    assert.equal(advanceJson.outcome, 'paused_mailbox_error');
    assert.match(advanceJson.reason ?? '', /Mail\.ReadWrite/);
    assert.equal(graphSendCalls, 0, 'cadence scope pre-flight must make 0 Graph HTTP calls');

    const claimRows = (
      await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT run_id, step_index FROM public.crm_cadence_dispatch_claims WHERE run_id = $1`,
        [cadenceRunId],
      )
    ).rows;
    assert.equal(claimRows.length, 0, 'cadence scope pre-flight must insert 0 dispatch claim rows');

    const capRowsAfterCadence = (
      await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT send_count FROM public.crm_mailbox_daily_sends WHERE mailbox_id = $1`,
        [cbLegacy.mailboxId],
      )
    ).rows;
    assert.equal(capRowsAfterCadence.length, 0, 'cadence scope pre-flight must consume 0 daily send cap slots');

    // Re-consent with Mail.ReadWrite + Mail.Send unblocks sending
    msScopeToGrant = 'openid email profile offline_access User.Read Mail.ReadWrite Mail.Send';
    const startUpgraded = await app
      .fetch(
        new Request('http://local/v1/oauth/microsoft/start', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ scope_preset: 'mail_only' }),
        }),
      )
      .then((r) => r.json());
    const cbUpgraded = await app
      .fetch(
        new Request(
          `http://local/v1/oauth/microsoft/callback?code=ms_code_2&state=${encodeURIComponent(startUpgraded.state)}&format=json`,
        ),
      )
      .then((r) => r.json());
    assert.equal(cbUpgraded.reconsentRequired, false);

    // Delivery health clears reconsent_required immediately after re-consent
    const healthAfter = await app
      .fetch(new Request('http://local/v1/ops/delivery-health', { headers: authHeaders() }))
      .then((r) => r.json());
    const upgradedHealthItem = healthAfter.mailboxes.find((m) => m.id === cbUpgraded.mailboxId);
    assert.ok(upgradedHealthItem);
    assert.equal(upgradedHealthItem.healthy, true);
    assert.equal(upgradedHealthItem.code, 'healthy');

    const sendOkRes = await app.fetch(
      new Request(`http://local/v1/mailboxes/${cbUpgraded.mailboxId}/send`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          to_email: 'buyer@northstar.example',
          subject: 'Proposal',
          text: 'Hello after re-consent',
        }),
      }),
    );
    assert.equal(sendOkRes.status, 200);
    const sendOkJson = await sendOkRes.json();
    assert.equal(sendOkJson.ok, true);
    assert.equal(graphSendCalls, 1);
  });

  it('persists reconsentRequired on manual POST /v1/mailboxes/:id/sync MAILBOX_INSUFFICIENT_SCOPE and clears it on OAuth re-consent and healthy manual sync', async () => {
    // 1. Connect Microsoft 365 without Mail.Read or Mail.ReadWrite so sync itself lacks required scopes
    msScopeToGrant = 'openid email profile offline_access User.Read';
    const startNoRead = await app
      .fetch(
        new Request('http://local/v1/oauth/microsoft/start', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ scope_preset: 'mail_only' }),
        }),
      )
      .then((r) => r.json());
    const cbNoRead = await app
      .fetch(
        new Request(
          `http://local/v1/oauth/microsoft/callback?code=ms_code_noread&state=${encodeURIComponent(startNoRead.state)}&format=json`,
        ),
      )
      .then((r) => r.json());
    assert.equal(cbNoRead.ok, true);
    assert.equal(cbNoRead.reconsentRequired, true);

    // 2. Manual sync fails closed 403 MAILBOX_INSUFFICIENT_SCOPE and persists reconsentRequired + missingScopes in cursor_json
    const syncBlockedRes = await app.fetch(
      new Request(`http://local/v1/mailboxes/${cbNoRead.mailboxId}/sync`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({}),
      }),
    );
    assert.equal(syncBlockedRes.status, 403);
    const syncBlockedJson = await syncBlockedRes.json();
    assert.equal(syncBlockedJson.error.code, 'MAILBOX_INSUFFICIENT_SCOPE');
    assert.equal(syncBlockedJson.error.details.reconnect_required, true);

    const cursorAfterBlockedSync = (
      await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT cursor_json FROM public.crm_mailboxes WHERE id = $1`,
        [cbNoRead.mailboxId],
      )
    ).rows[0].cursor_json;
    assert.equal(cursorAfterBlockedSync.syncHealth, 'degraded');
    assert.equal(cursorAfterBlockedSync.reconsentRequired, true);
    assert.deepEqual(cursorAfterBlockedSync.missingScopes, ['Mail.ReadWrite']);

    const healthBlocked = await app
      .fetch(new Request('http://local/v1/ops/delivery-health', { headers: authHeaders() }))
      .then((r) => r.json());
    const blockedItem = healthBlocked.mailboxes.find((m) => m.id === cbNoRead.mailboxId);
    assert.equal(blockedItem.healthy, false);
    assert.equal(blockedItem.code, 'reconsent_required');

    // 3. Re-consent with Mail.ReadWrite + Mail.Send clears stale cursor reconsentRequired immediately BEFORE next sync tick
    msScopeToGrant = 'openid email profile offline_access User.Read Mail.ReadWrite Mail.Send';
    const startRecovered = await app
      .fetch(
        new Request('http://local/v1/oauth/microsoft/start', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ scope_preset: 'mail_only' }),
        }),
      )
      .then((r) => r.json());
    const cbRecovered = await app
      .fetch(
        new Request(
          `http://local/v1/oauth/microsoft/callback?code=ms_code_recovered&state=${encodeURIComponent(startRecovered.state)}&format=json`,
        ),
      )
      .then((r) => r.json());
    assert.equal(cbRecovered.ok, true);
    assert.equal(cbRecovered.reconsentRequired, false);

    const cursorAfterReconsent = (
      await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT cursor_json FROM public.crm_mailboxes WHERE id = $1`,
        [cbRecovered.mailboxId],
      )
    ).rows[0].cursor_json;
    assert.equal(cursorAfterReconsent.reconsentRequired, undefined);
    assert.equal(cursorAfterReconsent.missingScopes, undefined);
    assert.equal(cursorAfterReconsent.lastSyncError, undefined);
    assert.equal(cursorAfterReconsent.syncHealth, 'healthy');

    const healthAfterReconsent = await app
      .fetch(new Request('http://local/v1/ops/delivery-health', { headers: authHeaders() }))
      .then((r) => r.json());
    const reconsentedItem = healthAfterReconsent.mailboxes.find((m) => m.id === cbRecovered.mailboxId);
    assert.equal(reconsentedItem.healthy, true);
    assert.equal(reconsentedItem.code, 'healthy');

    // 4. Even if stale reconsentRequired/missingScopes remained on cursor_json, healthy manual sync clears them cleanly
    await withOrgWriteQuery(
      appPool,
      ORG,
      `UPDATE public.crm_mailboxes SET cursor_json = $2::jsonb WHERE id = $1`,
      [
        cbRecovered.mailboxId,
        JSON.stringify({
          syncHealth: 'degraded',
          lastSyncError: 'MAILBOX_INSUFFICIENT_SCOPE: stale pre-reconsent error',
          reconsentRequired: true,
          missingScopes: ['Mail.ReadWrite'],
        }),
      ],
    );

    const syncRecoveredRes = await app.fetch(
      new Request(`http://local/v1/mailboxes/${cbRecovered.mailboxId}/sync`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({}),
      }),
    );
    assert.equal(syncRecoveredRes.status, 200);
    const syncRecoveredJson = await syncRecoveredRes.json();
    assert.equal(syncRecoveredJson.ok, true);
    assert.equal(syncRecoveredJson.sync_health, 'healthy');

    const cursorAfterManualSync = (
      await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT cursor_json FROM public.crm_mailboxes WHERE id = $1`,
        [cbRecovered.mailboxId],
      )
    ).rows[0].cursor_json;
    assert.equal(cursorAfterManualSync.reconsentRequired, undefined);
    assert.equal(cursorAfterManualSync.missingScopes, undefined);
    assert.equal(cursorAfterManualSync.lastSyncError, undefined);
    assert.equal(cursorAfterManualSync.syncHealth, 'healthy');
    assert.ok(typeof cursorAfterManualSync.lastHealthySyncAt === 'string' && cursorAfterManualSync.lastHealthySyncAt.length > 0);

    const healthAfterManualSync = await app
      .fetch(new Request('http://local/v1/ops/delivery-health', { headers: authHeaders() }))
      .then((r) => r.json());
    const syncedItem = healthAfterManualSync.mailboxes.find((m) => m.id === cbRecovered.mailboxId);
    assert.equal(syncedItem.healthy, true);
    assert.equal(syncedItem.code, 'healthy');
  });
});
