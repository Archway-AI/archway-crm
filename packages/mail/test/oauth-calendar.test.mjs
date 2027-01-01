import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOAuthAuthorizeUrl,
  buildVaultBindingRef,
  CalendarProviderError,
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

test('R3 P0-5: Google FreeBusy and Microsoft Graph getSchedule throw CalendarProviderError on HTTP 200 per-calendar errors or missing calendar entries', async () => {
  const gcalNotFound = new GoogleCalendarAdapter({
    fetch: async () =>
      new Response(
        JSON.stringify({
          calendars: {
            primary: {
              errors: [{ domain: 'global', reason: 'notFound' }],
            },
          },
        }),
        { status: 200 },
      ),
  });
  await assert.rejects(
    () =>
      gcalNotFound.fetchFreeBusy({
        calendarEmail: 'primary',
        timeMin: '2026-12-24T00:00:00Z',
        timeMax: '2026-12-25T00:00:00Z',
        accessToken: 'ya29.cal',
      }),
    (err) => err instanceof CalendarProviderError && err.provider === 'google_calendar' && err.code === 'notFound',
  );

  const gcalMissing = new GoogleCalendarAdapter({
    fetch: async () =>
      new Response(
        JSON.stringify({
          calendars: {
            'someone-else@archwayai.com': { busy: [] },
          },
        }),
        { status: 200 },
      ),
  });
  await assert.rejects(
    () =>
      gcalMissing.fetchFreeBusy({
        calendarEmail: 'alice@archwayai.com',
        timeMin: '2026-12-24T00:00:00Z',
        timeMax: '2026-12-25T00:00:00Z',
        accessToken: 'ya29.cal',
      }),
    (err) =>
      err instanceof CalendarProviderError &&
      err.provider === 'google_calendar' &&
      err.code === 'CALENDAR_MISSING_IN_RESPONSE',
  );

  const mcalRecipientError = new Microsoft365CalendarAdapter({
    fetch: async () =>
      new Response(
        JSON.stringify({
          value: [
            {
              scheduleId: 'bob@archwayai.com',
              error: {
                message: 'The specified object was not found in the store.',
                responseCode: 'ErrorMailRecipientNotFound',
              },
            },
          ],
        }),
        { status: 200 },
      ),
  });
  await assert.rejects(
    () =>
      mcalRecipientError.fetchFreeBusy({
        calendarEmail: 'bob@archwayai.com',
        timeMin: '2026-12-24T00:00:00Z',
        timeMax: '2026-12-25T00:00:00Z',
        accessToken: 'm365.cal',
      }),
    (err) =>
      err instanceof CalendarProviderError &&
      err.provider === 'm365_calendar' &&
      err.code === 'ErrorMailRecipientNotFound',
  );

  const mcalEmpty = new Microsoft365CalendarAdapter({
    fetch: async () => new Response(JSON.stringify({ value: [] }), { status: 200 }),
  });
  await assert.rejects(
    () =>
      mcalEmpty.fetchFreeBusy({
        calendarEmail: 'bob@archwayai.com',
        timeMin: '2026-12-24T00:00:00Z',
        timeMax: '2026-12-25T00:00:00Z',
        accessToken: 'm365.cal',
      }),
    (err) =>
      err instanceof CalendarProviderError &&
      err.provider === 'm365_calendar' &&
      err.code === 'SCHEDULE_MISSING_IN_RESPONSE',
  );
});

test('R3 P0-5: Google Calendar & Microsoft Graph createEvent derive deterministic retry-idempotent keys and Google reconciles existing events without duplicating', async () => {
  const bookingId = '01944444-5555-7000-8000-000000009999';
  const storedGoogleEvents = [];
  const googlePosts = [];
  const googleGets = [];

  const gcal = new GoogleCalendarAdapter({
    fetch: async (url, init) => {
      const u = String(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && u.includes('privateExtendedProperty=')) {
        googleGets.push(u);
        return new Response(JSON.stringify({ items: storedGoogleEvents }), { status: 200 });
      }
      if (method === 'POST' && u.includes('/events')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        googlePosts.push(body);
        const created = {
          id: `gevt_idem_${googlePosts.length}`,
          status: 'confirmed',
          htmlLink: 'https://calendar.google.com/event?eid=idem1',
          hangoutLink: 'https://meet.google.com/idem-one-two',
          extendedProperties: body.extendedProperties,
        };
        storedGoogleEvents.push(created);
        return new Response(JSON.stringify(created), { status: 200 });
      }
      return new Response('unexpected', { status: 404 });
    },
  });

  const eventInput = {
    bookingId,
    calendarEmail: 'alice@archwayai.com',
    summary: 'Discovery Call',
    startAt: '2026-12-24T17:00:00Z',
    endAt: '2026-12-24T17:30:00Z',
    attendeeEmail: 'maya@northstar.io',
    attendeeName: 'Maya Chen',
    createConferenceLink: true,
  };

  // Attempt 1 creates event with deterministic requestId & extendedProperties.private.archwayBookingId
  const first = await gcal.createEvent(eventInput, { accessToken: 'ya29.cal' });
  assert.equal(first.externalEventId, 'gevt_idem_1');
  assert.equal(googlePosts.length, 1);
  assert.equal(googlePosts[0].conferenceData.createRequest.requestId, `archway-booking-${bookingId}`);
  assert.equal(googlePosts[0].extendedProperties.private.archwayBookingId, bookingId);
  assert.equal(googleGets.length, 1);
  assert.ok(googleGets[0].includes(encodeURIComponent(`archwayBookingId=${bookingId}`)));

  // Attempt 2 (retry after crash before receipt persistence) reconciles existing event with 0 new POSTs
  const second = await gcal.createEvent(eventInput, { accessToken: 'ya29.cal' });
  assert.equal(second.externalEventId, 'gevt_idem_1');
  assert.equal(second.meetingLink, 'https://meet.google.com/idem-one-two');
  assert.equal(googlePosts.length, 1, 'retry must reconcile existing Google Calendar event without duplicate POST');
  assert.equal(googleGets.length, 2);

  // Microsoft Graph createEvent passes deterministic transactionId across retries
  const m365Bodies = [];
  const mcal = new Microsoft365CalendarAdapter({
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      m365Bodies.push(body);
      return new Response(
        JSON.stringify({
          id: 'mevt_idem_1',
          webLink: 'https://outlook.office.com/calendar/item/idem1',
          onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/idem1' },
        }),
        { status: 200 },
      );
    },
  });

  const m1 = await mcal.createEvent({ ...eventInput, calendarEmail: 'bob@archwayai.com' }, { accessToken: 'm365.cal' });
  const m2 = await mcal.createEvent({ ...eventInput, calendarEmail: 'bob@archwayai.com' }, { accessToken: 'm365.cal' });
  assert.equal(m1.externalEventId, 'mevt_idem_1');
  assert.equal(m2.externalEventId, 'mevt_idem_1');
  assert.equal(m365Bodies[0].transactionId, `archway_booking_${bookingId}`);
  assert.equal(m365Bodies[1].transactionId, `archway_booking_${bookingId}`);
});

test('R4 P0-5: Google FreeBusy and Microsoft Graph getSchedule reject malformed busy intervals missing valid start/end timestamps instead of silently returning []', async () => {
  const googleMalformedCases = [
    { label: 'missing end', busy: [{ start: '2026-12-24T15:00:00Z' }] },
    { label: 'missing start', busy: [{ end: '2026-12-24T16:00:00Z' }] },
    { label: 'unparseable end', busy: [{ start: '2026-12-24T15:00:00Z', end: 'not-a-timestamp' }] },
    { label: 'end <= start', busy: [{ start: '2026-12-24T16:00:00Z', end: '2026-12-24T15:00:00Z' }] },
    { label: 'equal start/end', busy: [{ start: '2026-12-24T15:00:00Z', end: '2026-12-24T15:00:00Z' }] },
    { label: 'missing timezone', busy: [{ start: '2026-12-24T15:00:00', end: '2026-12-24T16:00:00' }] },
  ];

  for (const tc of googleMalformedCases) {
    const gcal = new GoogleCalendarAdapter({
      fetch: async () =>
        new Response(
          JSON.stringify({
            calendars: {
              'alice@archwayai.com': { busy: tc.busy },
            },
          }),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () =>
        gcal.fetchFreeBusy({
          calendarEmail: 'alice@archwayai.com',
          timeMin: '2026-12-24T00:00:00Z',
          timeMax: '2026-12-25T00:00:00Z',
          accessToken: 'ya29.cal',
        }),
      (err) =>
        err instanceof CalendarProviderError &&
        err.provider === 'google_calendar' &&
        err.code === 'INVALID_BUSY_INTERVAL',
      `Google malformed case '${tc.label}' must throw CalendarProviderError(INVALID_BUSY_INTERVAL)`,
    );
  }

  const m365MalformedCases = [
    {
      label: 'missing end',
      scheduleItems: [{ status: 'busy', start: { dateTime: '2026-12-24T18:00:00' } }],
    },
    {
      label: 'missing start',
      scheduleItems: [{ status: 'busy', end: { dateTime: '2026-12-24T19:00:00' } }],
    },
    {
      label: 'unparseable start',
      scheduleItems: [{ status: 'busy', start: { dateTime: 'invalid' }, end: { dateTime: '2026-12-24T19:00:00' } }],
    },
    {
      label: 'end <= start',
      scheduleItems: [
        { status: 'busy', start: { dateTime: '2026-12-24T19:00:00' }, end: { dateTime: '2026-12-24T18:00:00' } },
      ],
    },
  ];

  for (const tc of m365MalformedCases) {
    const mcal = new Microsoft365CalendarAdapter({
      fetch: async () =>
        new Response(
          JSON.stringify({
            value: [
              {
                scheduleId: 'bob@archwayai.com',
                scheduleItems: tc.scheduleItems,
              },
            ],
          }),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () =>
        mcal.fetchFreeBusy({
          calendarEmail: 'bob@archwayai.com',
          timeMin: '2026-12-24T00:00:00Z',
          timeMax: '2026-12-25T00:00:00Z',
          accessToken: 'm365.cal',
        }),
      (err) =>
        err instanceof CalendarProviderError &&
        err.provider === 'm365_calendar' &&
        err.code === 'INVALID_BUSY_INTERVAL',
      `M365 malformed case '${tc.label}' must throw CalendarProviderError(INVALID_BUSY_INTERVAL)`,
    );
  }
});

test('R4 P0-5: M365 getSchedule sends Prefer: outlook.timezone="UTC", accepts UTC/fractional/offset instants, and fails closed on zoneless non-UTC timeZone', async () => {
  const capturedPreferHeaders = [];
  const mcalUtc = new Microsoft365CalendarAdapter({
    fetch: async (_url, init) => {
      const headers = new Headers(init?.headers);
      capturedPreferHeaders.push(headers.get('prefer'));
      return new Response(
        JSON.stringify({
          value: [
            {
              scheduleId: 'bob@archwayai.com',
              scheduleItems: [
                {
                  status: 'busy',
                  start: { dateTime: '2026-12-24T18:00:00.0000000', timeZone: 'UTC' },
                  end: { dateTime: '2026-12-24T19:00:00.0000000', timeZone: 'UTC' },
                },
                {
                  status: 'tentative',
                  start: { dateTime: '2026-12-24T20:00:00' },
                  end: { dateTime: '2026-12-24T21:00:00', timeZone: 'Etc/UTC' },
                },
                {
                  status: 'busy',
                  start: { dateTime: '2026-12-24T13:00:00-05:00' },
                  end: { dateTime: '2026-12-24T11:00:00-08:00' },
                },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    },
  });

  const busy = await mcalUtc.fetchFreeBusy({
    calendarEmail: 'bob@archwayai.com',
    timeMin: '2026-12-24T00:00:00Z',
    timeMax: '2026-12-25T00:00:00Z',
    accessToken: 'm365.cal',
  });
  assert.deepEqual(capturedPreferHeaders, ['outlook.timezone="UTC"']);
  assert.equal(busy.length, 3);
  assert.equal(Date.parse(busy[0].start), Date.parse('2026-12-24T18:00:00.000Z'));
  assert.equal(Date.parse(busy[0].end), Date.parse('2026-12-24T19:00:00.000Z'));
  assert.equal(Date.parse(busy[1].start), Date.parse('2026-12-24T20:00:00.000Z'));
  assert.equal(Date.parse(busy[1].end), Date.parse('2026-12-24T21:00:00.000Z'));
  assert.equal(Date.parse(busy[2].start), Date.parse('2026-12-24T18:00:00.000Z'));
  assert.equal(Date.parse(busy[2].end), Date.parse('2026-12-24T19:00:00.000Z'));

  for (const nonUtcTz of ['America/New_York', 'Pacific Standard Time']) {
    const mcalNonUtc = new Microsoft365CalendarAdapter({
      fetch: async () =>
        new Response(
          JSON.stringify({
            value: [
              {
                scheduleId: 'bob@archwayai.com',
                scheduleItems: [
                  {
                    status: 'busy',
                    start: { dateTime: '2026-12-24T13:00:00.0000000', timeZone: nonUtcTz },
                    end: { dateTime: '2026-12-24T14:00:00.0000000', timeZone: nonUtcTz },
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () =>
        mcalNonUtc.fetchFreeBusy({
          calendarEmail: 'bob@archwayai.com',
          timeMin: '2026-12-24T00:00:00Z',
          timeMax: '2026-12-25T00:00:00Z',
          accessToken: 'm365.cal',
        }),
      (err) =>
        err instanceof CalendarProviderError &&
        err.provider === 'm365_calendar' &&
        err.code === 'INVALID_BUSY_INTERVAL',
      `zoneless schedule item carrying non-UTC timeZone '${nonUtcTz}' must fail closed`,
    );
  }
});
