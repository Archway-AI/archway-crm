import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assessMailboxSyncHealth,
  assertGrantedMailboxScopes,
  buildM365DeltaSelect,
  buildOAuthAuthorizeUrl,
  GmailWorkspaceAdapter,
  hasRequiredM365SendScopes,
  ImapSmtpAdapter,
  MailPolicyError,
  Microsoft365GraphAdapter,
  resolveProviderScopes,
  validateGrantedMailboxScopes,
} from '../dist/index.js';

test('R5 P0-5: Microsoft 365 OAuth scopes request Mail.ReadWrite + Mail.Send for Draft-then-Send', () => {
  const mailAndCal = resolveProviderScopes('microsoft', 'mail_and_calendar');
  assert.ok(mailAndCal.includes('Mail.ReadWrite'), 'mail_and_calendar must request Mail.ReadWrite');
  assert.ok(mailAndCal.includes('Mail.Send'), 'mail_and_calendar must request Mail.Send');
  assert.ok(mailAndCal.includes('User.Read'));
  assert.ok(mailAndCal.includes('offline_access'));
  assert.ok(mailAndCal.includes('Calendars.ReadWrite'));

  const mailOnly = resolveProviderScopes('microsoft', 'mail_only');
  assert.ok(mailOnly.includes('Mail.ReadWrite'));
  assert.ok(mailOnly.includes('Mail.Send'));
  assert.equal(mailOnly.includes('Calendars.ReadWrite'), false);

  const authUrl = buildOAuthAuthorizeUrl(
    {
      provider: 'microsoft',
      clientId: 'entra-client-id',
      clientSecret: 'entra-secret',
      redirectUri: 'https://api.crm.example.com/v1/oauth/microsoft/callback',
      tenantId: 'organizations',
    },
    {
      state: 'st1.org_alpha.0123456789abcdef0123456789abcdef0123.0123456789abcdef',
      codeChallenge: 'pkce_challenge_value',
      scopes: mailAndCal,
    },
  );
  const parsed = new URL(authUrl);
  const requestedScopes = (parsed.searchParams.get('scope') ?? '').split(/\s+/);
  assert.ok(requestedScopes.includes('Mail.ReadWrite'));
  assert.ok(requestedScopes.includes('Mail.Send'));
});

test('R5 P0-5: granted scope validation blocks legacy Mail.Read-only M365 sends with MAILBOX_INSUFFICIENT_SCOPE and surfaces re-consent in sync health', async () => {
  const legacyScopes = ['openid', 'email', 'profile', 'offline_access', 'User.Read', 'Mail.Read', 'Mail.Send'];
  assert.equal(hasRequiredM365SendScopes(legacyScopes), false);

  const legacySendCheck = validateGrantedMailboxScopes('microsoft', legacyScopes, 'send');
  assert.equal(legacySendCheck.ok, false);
  assert.equal(legacySendCheck.code, 'MAILBOX_INSUFFICIENT_SCOPE');
  assert.equal(legacySendCheck.reconsentRequired, true);
  assert.deepEqual(legacySendCheck.missingScopes, ['Mail.ReadWrite']);
  assert.match(legacySendCheck.message ?? '', /Mail\.ReadWrite/);
  assert.match(legacySendCheck.message ?? '', /re-?consent|reconnect/i);

  // Sync-only still works with legacy Mail.Read
  assert.equal(validateGrantedMailboxScopes('microsoft', legacyScopes, 'sync').ok, true);

  // Graph full URI format is accepted
  const fullUriScopes = 'User.Read https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send';
  assert.equal(hasRequiredM365SendScopes(fullUriScopes), true);
  assert.doesNotThrow(() => assertGrantedMailboxScopes('m365', fullUriScopes, 'send'));

  // Missing Mail.Send fails too
  const missingSend = validateGrantedMailboxScopes('m365', ['User.Read', 'Mail.ReadWrite'], 'send');
  assert.equal(missingSend.ok, false);
  assert.deepEqual(missingSend.missingScopes, ['Mail.Send']);

  // Adapter pre-flight rejects legacy scopes BEFORE making any Graph HTTP request
  let graphCalls = 0;
  const preflightAdapter = new Microsoft365GraphAdapter({
    fetch: async () => {
      graphCalls += 1;
      return new Response('should not be called', { status: 500 });
    },
  });
  await assert.rejects(
    () =>
      preflightAdapter.send(
        {
          fromEmail: 'rep@acme.example',
          toEmail: 'buyer@northstar.example',
          subject: 'Proposal',
          text: 'Attached.',
          idempotencyKey: 'm365_scope_preflight_1',
        },
        { accessToken: 'tok_ms_legacy', grantedScopes: legacyScopes },
      ),
    (err) => err instanceof MailPolicyError && err.code === 'MAILBOX_INSUFFICIENT_SCOPE',
  );
  assert.equal(graphCalls, 0, 'insufficient grantedScopes must fail closed before calling Microsoft Graph');

  // Even without grantedScopes pre-flight, HTTP 403 from Draft create maps to MAILBOX_INSUFFICIENT_SCOPE
  const http403Adapter = new Microsoft365GraphAdapter({
    fetch: async () =>
      new Response(
        JSON.stringify({ error: { code: 'ErrorAccessDenied', message: 'Access is denied. Check credentials and try again.' } }),
        { status: 403 },
      ),
  });
  await assert.rejects(
    () =>
      http403Adapter.send(
        {
          fromEmail: 'rep@acme.example',
          toEmail: 'buyer@northstar.example',
          subject: 'Proposal',
          text: 'Attached.',
          idempotencyKey: 'm365_scope_403_1',
        },
        { accessToken: 'tok_ms_legacy' },
      ),
    (err) =>
      err instanceof MailPolicyError &&
      err.code === 'MAILBOX_INSUFFICIENT_SCOPE' &&
      /Mail\.ReadWrite/i.test(err.message),
  );

  // Sync health surfaces explicit reconsent_required when M365 mailbox lacks Mail.ReadWrite
  const health = assessMailboxSyncHealth(
    { syncHealth: 'healthy', lastHealthySyncAt: '2027-02-01T12:00:00.000Z' },
    {
      now: new Date('2027-02-01T12:01:00.000Z'),
      provider: 'm365',
      grantedScopes: legacyScopes,
    },
  );
  assert.equal(health.healthy, false);
  assert.equal(health.code, 'reconsent_required');
  assert.equal(health.reconsentRequired, true);
  assert.deepEqual(health.missingScopes, ['Mail.ReadWrite']);
});

test('R5 P0-5: M365 delta URLs explicitly request $select with internetMessageHeaders (+ body on full_content) and parse In-Reply-To & References', async () => {
  const seenUrls = [];
  const adapter = new Microsoft365GraphAdapter({
    fetch: async (url) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.includes('/mailFolders/inbox/messages/delta')) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=in1',
            value: [
              {
                id: 'm365_msg_1',
                subject: 'Annual renewal pricing',
                from: { emailAddress: { address: 'chris@northstar.example' } },
                toRecipients: [{ emailAddress: { address: 'founder@acme.example' } }],
                ccRecipients: [],
                bccRecipients: [],
                receivedDateTime: '2027-02-01T12:00:00.000Z',
                sentDateTime: '2027-02-01T11:59:58.000Z',
                conversationId: 'AAQk_conv_renewal',
                internetMessageId: '<reply-2@northstar.example>',
                internetMessageHeaders: [
                  { name: 'In-Reply-To', value: '<orig-1@acme.example>' },
                  { name: 'References', value: '<root-0@northstar.example> <orig-1@acme.example>' },
                ],
                bodyPreview: 'Let us lock in the 2-year option.',
                body: { contentType: 'Text', content: 'Full body: Let us lock in the 2-year option.' },
                isDraft: false,
                isRead: false,
                parentFolderId: 'inbox-folder-id',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=sent1',
          value: [],
        }),
        { status: 200 },
      );
    },
  });

  const expectedFields = [
    'id',
    'subject',
    'from',
    'toRecipients',
    'ccRecipients',
    'bccRecipients',
    'receivedDateTime',
    'sentDateTime',
    'conversationId',
    'internetMessageId',
    'internetMessageHeaders',
    'bodyPreview',
    'isDraft',
    'isRead',
    'parentFolderId',
  ];

  const metaOut = await adapter.sync({}, { accessToken: 'tok_ms', privacyTier: 'subject_and_metadata' });
  assert.equal(seenUrls.length, 2);
  for (const requestedUrl of seenUrls) {
    const parsed = new URL(requestedUrl);
    const select = (parsed.searchParams.get('$select') ?? '').split(',');
    for (const field of expectedFields) {
      assert.ok(select.includes(field), `delta URL ${requestedUrl} missing $select field '${field}'`);
    }
    assert.equal(select.includes('body'), false, 'non-full_content delta must not request body');
  }

  assert.equal(metaOut.messages.length, 1);
  assert.equal(metaOut.messages[0].subject, 'Annual renewal pricing');
  assert.equal(metaOut.messages[0].rfcMessageId, '<reply-2@northstar.example>');
  assert.equal(metaOut.messages[0].inReplyTo, '<orig-1@acme.example>');
  assert.deepEqual(metaOut.messages[0].references, ['<root-0@northstar.example>', '<orig-1@acme.example>']);

  // Full content sync also requests `body` in $select
  seenUrls.length = 0;
  assert.ok(buildM365DeltaSelect(true).split(',').includes('body'));
  const fullOut = await adapter.sync({}, { accessToken: 'tok_ms', privacyTier: 'full_content' });
  for (const requestedUrl of seenUrls) {
    const select = (new URL(requestedUrl).searchParams.get('$select') ?? '').split(',');
    assert.ok(select.includes('internetMessageHeaders'));
    assert.ok(select.includes('body'));
  }
  assert.equal(fullOut.messages[0].bodyText, 'Full body: Let us lock in the 2-year option.');

  // Gmail metadata sync also extracts Subject, Message-ID, In-Reply-To, and References
  const gmail = new GmailWorkspaceAdapter({
    retryBaseDelayMs: 0,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/profile')) return new Response(JSON.stringify({ historyId: '501' }), { status: 200 });
      if (u.includes('/users/me/messages?')) {
        return new Response(JSON.stringify({ messages: [{ id: 'gm_ref_1', threadId: 'gm_thr_ref' }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: 'gm_ref_1',
          threadId: 'gm_thr_ref',
          labelIds: ['INBOX'],
          payload: {
            headers: [
              { name: 'From', value: 'chris@northstar.example' },
              { name: 'To', value: 'founder@acme.example' },
              { name: 'Subject', value: 'Annual renewal pricing' },
              { name: 'Message-ID', value: '<gm-msg-2@northstar.example>' },
              { name: 'In-Reply-To', value: '<gm-msg-1@acme.example>' },
              { name: 'References', value: '<gm-msg-0@northstar.example> <gm-msg-1@acme.example>' },
            ],
          },
        }),
        { status: 200 },
      );
    },
  });
  const gmOut = await gmail.sync({}, { accessToken: 'tok_gm', privacyTier: 'subject_and_metadata' });
  assert.equal(gmOut.messages[0].subject, 'Annual renewal pricing');
  assert.equal(gmOut.messages[0].inReplyTo, '<gm-msg-1@acme.example>');
  assert.deepEqual(gmOut.messages[0].references, ['<gm-msg-0@northstar.example>', '<gm-msg-1@acme.example>']);
});

test('R5 reconsent recovery: Microsoft365GraphAdapter, GmailWorkspaceAdapter, and ImapSmtpAdapter clear stale reconsentRequired and missingScopes on healthy sync', async () => {
  const m365 = new Microsoft365GraphAdapter({
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/mailFolders/sentitems/')) {
        return new Response(
          JSON.stringify({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-delta-recovered' }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/inbox-delta-recovered' }),
        { status: 200 },
      );
    },
  });
  const m365Out = await m365.sync(
    {
      syncHealth: 'degraded',
      lastSyncError: 'MAILBOX_INSUFFICIENT_SCOPE: missing Mail.ReadWrite',
      reconsentRequired: true,
      missingScopes: ['Mail.ReadWrite'],
    },
    { accessToken: 'tok_m365_reconsented' },
  );
  assert.equal(m365Out.nextCursor.syncHealth, 'healthy');
  assert.equal(m365Out.nextCursor.lastSyncError, undefined);
  assert.equal(m365Out.nextCursor.reconsentRequired, undefined);
  assert.equal(m365Out.nextCursor.missingScopes, undefined);
  assert.equal(assessMailboxSyncHealth(m365Out.nextCursor).healthy, true);

  const gmail = new GmailWorkspaceAdapter({
    retryBaseDelayMs: 0,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/profile')) {
        return new Response(JSON.stringify({ emailAddress: 'rep@acme.example', historyId: '900' }), { status: 200 });
      }
      return new Response(JSON.stringify({ historyId: '900', history: [] }), { status: 200 });
    },
  });
  const gmailOut = await gmail.sync(
    {
      historyId: '850',
      syncHealth: 'degraded',
      lastSyncError: 'MAILBOX_INSUFFICIENT_SCOPE: missing gmail.readonly',
      reconsentRequired: true,
      missingScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    },
    { accessToken: 'tok_gmail_reconsented' },
  );
  assert.equal(gmailOut.nextCursor.syncHealth, 'healthy');
  assert.equal(gmailOut.nextCursor.lastSyncError, undefined);
  assert.equal(gmailOut.nextCursor.reconsentRequired, undefined);
  assert.equal(gmailOut.nextCursor.missingScopes, undefined);
  assert.equal(assessMailboxSyncHealth(gmailOut.nextCursor).healthy, true);

  const imap = new ImapSmtpAdapter({
    fetchSinceUid: async (lastUid) => ({ lastUid: lastUid + 1, messages: [] }),
    sendSmtp: async () => ({ messageId: 'msg-1' }),
  });
  const imapOut = await imap.sync({
    lastUid: 10,
    syncHealth: 'degraded',
    lastSyncError: 'old error',
    reconsentRequired: true,
    missingScopes: ['Mail.ReadWrite'],
  });
  assert.equal(imapOut.nextCursor.syncHealth, 'healthy');
  assert.equal(imapOut.nextCursor.lastSyncError, undefined);
  assert.equal(imapOut.nextCursor.reconsentRequired, undefined);
  assert.equal(imapOut.nextCursor.missingScopes, undefined);
  assert.equal(assessMailboxSyncHealth(imapOut.nextCursor).healthy, true);
});
