import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOAuthAuthorizeUrl,
  buildVaultBindingRef,
  exchangeOAuthCode,
  fetchOAuthAccountEmail,
  generatePkcePair,
  GmailWorkspaceAdapter,
  GoogleCalendarAdapter,
  Microsoft365CalendarAdapter,
  mintSignedOAuthState,
  refreshOAuthToken,
  resolveProviderScopes,
  sealJsonEnvelope,
  unsealJsonEnvelope,
  verifySignedOAuthState,
} from '../dist/index.js';

const MASTER_KEY = 'test_vault_master_key_32_bytes_secret_value';
const STATE_SECRET = 'test_state_hmac_secret_32_bytes_value';

test('AES-256-GCM sealed envelope roundtrips and rejects tampered AAD or ciphertext', () => {
  const aad = 'org_alpha:vault:google/alice_example.com:google:alice@example.com';
  const payload = {
    accessToken: 'ya29.test_access',
    refreshToken: '1//test_refresh',
    expiresAt: '2026-12-23T20:00:00.000Z',
    scope: 'email gmail.readonly',
    tokenType: 'Bearer',
  };
  const sealed = sealJsonEnvelope(payload, aad, MASTER_KEY);
  assert.ok(sealed.ciphertext && sealed.iv && sealed.tag);
  assert.ok(!sealed.ciphertext.includes('ya29.test_access'));

  const restored = unsealJsonEnvelope(sealed, aad, MASTER_KEY);
  assert.deepEqual(restored, payload);

  assert.throws(() => unsealJsonEnvelope(sealed, 'org_beta:wrong_aad', MASTER_KEY));
  const first = sealed.ciphertext.startsWith('A') ? 'B' : 'A';
  const ciphertext = first + sealed.ciphertext.slice(1);
  assert.throws(() => unsealJsonEnvelope({ ...sealed, ciphertext }, aad, MASTER_KEY));
});

test('PKCE S256, signed OAuth state, authorize URL, exchange, refresh, and email lookup', async () => {
  const pkce = generatePkcePair();
  assert.equal(pkce.method, 'S256');
  assert.ok(pkce.verifier.length >= 40 && pkce.challenge.length >= 40);

  const st = mintSignedOAuthState('org_alpha', STATE_SECRET);
  const ok = verifySignedOAuthState(st.rawState, STATE_SECRET);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.orgId, 'org_alpha');
  assert.equal(verifySignedOAuthState(st.rawState + 'x', STATE_SECRET).ok, false);

  const googleCfg = {
    provider: 'google',
    clientId: 'gid-123',
    clientSecret: 'gsec-456',
    redirectUri: 'https://api.crm.archwayai.com/v1/oauth/google/callback',
  };
  const scopes = resolveProviderScopes('google', 'mail_and_calendar');
  assert.ok(scopes.includes('https://www.googleapis.com/auth/gmail.send'));
  assert.ok(scopes.includes('https://www.googleapis.com/auth/calendar.events'));

  const url = buildOAuthAuthorizeUrl(googleCfg, {
    state: st.rawState,
    codeChallenge: pkce.challenge,
    scopes,
  });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(parsed.searchParams.get('access_type'), 'offline');

  const fakeFetch = async (targetUrl) => {
    const u = String(targetUrl);
    if (u.includes('oauth2.googleapis.com/token')) {
      return new Response(
        JSON.stringify({
          access_token: 'ya29.live_token',
          refresh_token: '1//live_refresh',
          expires_in: 3600,
          scope: scopes.join(' '),
          token_type: 'Bearer',
        }),
        { status: 200 },
      );
    }
    if (u.includes('userinfo')) {
      return new Response(JSON.stringify({ email: 'Alice@Northstar.io' }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const exchanged = await exchangeOAuthCode(googleCfg, { code: 'code_123', codeVerifier: pkce.verifier }, fakeFetch);
  assert.equal(exchanged.accessToken, 'ya29.live_token');
  assert.equal(exchanged.refreshToken, '1//live_refresh');

  const email = await fetchOAuthAccountEmail(googleCfg, exchanged.accessToken, fakeFetch);
  assert.equal(email, 'alice@northstar.io');
  assert.match(buildVaultBindingRef('google', email), /^vault:google\/alice_northstar\.io$/);

  const refreshed = await refreshOAuthToken(googleCfg, exchanged.refreshToken, fakeFetch);
  assert.equal(refreshed.accessToken, 'ya29.live_token');
});

test('GmailWorkspaceAdapter hydrates real Gmail API v1 history and metadata stubs', async () => {
  const gmail = new GmailWorkspaceAdapter({
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/history')) {
        return new Response(
          JSON.stringify({
            historyId: '9988',
            history: [{ messagesAdded: [{ message: { id: 'gm_1', threadId: 'th_1' } }] }],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/messages/gm_1')) {
        return new Response(
          JSON.stringify({
            id: 'gm_1',
            threadId: 'th_1',
            labelIds: ['INBOX'],
            snippet: 'Looks great, send the Net-30 quote.',
            internalDate: String(Date.parse('2026-12-23T15:00:00Z')),
            payload: {
              headers: [
                { name: 'From', value: 'Maya Chen <maya@northstar.io>' },
                { name: 'To', value: 'Alice <alice@archwayai.com>' },
                { name: 'Subject', value: 'Re: Wholesale pricing' },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response('unexpected', { status: 404 });
    },
  });

  const out = await gmail.sync({ historyId: '9900' }, { accessToken: 'ya29.live' });
  assert.equal(out.nextCursor.historyId, '9988');
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].fromEmail, 'maya@northstar.io');
  assert.equal(out.messages[0].direction, 'inbound');
  assert.equal(out.messages[0].subject, 'Re: Wholesale pricing');
});

test('GoogleCalendarAdapter and Microsoft365CalendarAdapter fetch free-busy and create events', async () => {
  const gcal = new GoogleCalendarAdapter({
    fetch: async (url) => {
      const u = String(url);
      if (u.endsWith('/freeBusy')) {
        return new Response(
          JSON.stringify({
            calendars: {
              'alice@archwayai.com': {
                busy: [{ start: '2026-12-24T15:00:00Z', end: '2026-12-24T16:00:00Z' }],
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'gevt_1',
          htmlLink: 'https://calendar.google.com/event?eid=1',
          hangoutLink: 'https://meet.google.com/abc-defg-hij',
        }),
        { status: 200 },
      );
    },
  });

  const gBusy = await gcal.fetchFreeBusy({
    calendarEmail: 'alice@archwayai.com',
    timeMin: '2026-12-24T00:00:00Z',
    timeMax: '2026-12-25T00:00:00Z',
    accessToken: 'ya29.cal',
  });
  assert.equal(gBusy.length, 1);
  assert.equal(gBusy[0].start, '2026-12-24T15:00:00Z');

  const gEvt = await gcal.createEvent(
    {
      calendarEmail: 'alice@archwayai.com',
      summary: 'Discovery Call',
      startAt: '2026-12-24T17:00:00Z',
      endAt: '2026-12-24T17:30:00Z',
      attendeeEmail: 'maya@northstar.io',
      attendeeName: 'Maya Chen',
      createConferenceLink: true,
    },
    { accessToken: 'ya29.cal' },
  );
  assert.equal(gEvt.externalEventId, 'gevt_1');
  assert.equal(gEvt.meetingLink, 'https://meet.google.com/abc-defg-hij');

  const mcal = new Microsoft365CalendarAdapter({
    fetch: async (url) => {
      if (String(url).endsWith('/getSchedule')) {
        return new Response(
          JSON.stringify({
            value: [
              {
                scheduleItems: [
                  { status: 'busy', start: { dateTime: '2026-12-24T18:00:00' }, end: { dateTime: '2026-12-24T19:00:00' } },
                  { status: 'free', start: { dateTime: '2026-12-24T19:00:00' }, end: { dateTime: '2026-12-24T20:00:00' } },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'mevt_1',
          webLink: 'https://outlook.office.com/calendar/item/1',
          onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/1' },
        }),
        { status: 200 },
      );
    },
  });

  const mBusy = await mcal.fetchFreeBusy({
    calendarEmail: 'bob@archwayai.com',
    timeMin: '2026-12-24T00:00:00Z',
    timeMax: '2026-12-25T00:00:00Z',
    accessToken: 'm365.cal',
  });
  assert.equal(mBusy.length, 1);
  assert.equal(mBusy[0].start, '2026-12-24T18:00:00Z');

  const mEvt = await mcal.createEvent(
    {
      calendarEmail: 'bob@archwayai.com',
      summary: 'Enterprise Review',
      startAt: '2026-12-24T20:00:00Z',
      endAt: '2026-12-24T20:30:00Z',
      attendeeEmail: 'maya@northstar.io',
      attendeeName: 'Maya Chen',
      createConferenceLink: true,
    },
    { accessToken: 'm365.cal' },
  );
  assert.equal(mEvt.meetingLink, 'https://teams.microsoft.com/l/meetup-join/1');
});
