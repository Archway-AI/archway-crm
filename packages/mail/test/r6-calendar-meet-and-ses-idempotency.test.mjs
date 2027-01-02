import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AmazonSesMailTransport,
  classifyMailSendError,
  GoogleCalendarAdapter,
  MailPolicyError,
  MailTransportError,
  Microsoft365CalendarAdapter,
  ResendMailTransport,
  SandboxMailTransport,
  ShadowSinkMailTransport,
  transportSupportsProviderIdempotency,
} from '../dist/index.js';

describe('Round 6 P0-7: Calendar event URL vs video meetingJoinUrl separation', () => {
  it('Google Calendar pending conference returns meetingJoinUrl=null, conferenceStatus=pending, calendarEventUrl=htmlLink (never falling back to htmlLink)', async () => {
    const htmlLink = 'https://calendar.google.com/calendar/event?eid=pending_conf_abc123';
    const adapter = new GoogleCalendarAdapter({
      baseUrl: 'https://gcal.r6.test/calendar/v3',
      fetch: async (url, init) => {
        const u = String(url);
        if (init?.method === 'GET' && u.includes('privateExtendedProperty=')) {
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            id: 'gcal_pending_1',
            htmlLink,
            conferenceData: {
              createRequest: {
                requestId: 'archway-booking-bk_pending_1',
                conferenceSolutionKey: { type: 'hangoutsMeet' },
                status: { statusCode: 'pending' },
              },
            },
          }),
          { status: 200 },
        );
      },
    });

    const res = await adapter.createEvent(
      {
        bookingId: 'bk_pending_1',
        calendarEmail: 'founder@archway.test',
        summary: 'Discovery Call',
        startAt: '2027-02-01T16:00:00Z',
        endAt: '2027-02-01T16:30:00Z',
        attendeeEmail: 'buyer@acme.test',
        attendeeName: 'Maya Chen',
        createConferenceLink: true,
      },
      { accessToken: 'tok_google' },
    );

    assert.equal(res.externalEventId, 'gcal_pending_1');
    assert.equal(res.calendarEventUrl, htmlLink);
    assert.equal(res.htmlLink, htmlLink);
    assert.equal(res.meetingJoinUrl, null);
    assert.equal(res.meetingLink, null);
    assert.equal(res.conferenceStatus, 'pending');
  });

  it('Google Calendar reconciliation lookup preserves pending status and extracts conferenceData video entryPoint when hangoutLink is absent', async () => {
    const htmlLink = 'https://calendar.google.com/calendar/event?eid=reconcile_1';
    let lookupCount = 0;
    const adapter = new GoogleCalendarAdapter({
      baseUrl: 'https://gcal.r6.test/calendar/v3',
      fetch: async () => {
        lookupCount += 1;
        if (lookupCount === 1) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: 'gcal_reconcile_pending',
                  status: 'confirmed',
                  htmlLink,
                  conferenceData: {
                    createRequest: { status: { statusCode: 'pending' } },
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'gcal_reconcile_ready',
                status: 'confirmed',
                htmlLink,
                conferenceData: {
                  entryPoints: [
                    { entryPointType: 'phone', uri: 'tel:+1-555-0100' },
                    { entryPointType: 'video', uri: 'https://meet.google.com/xyz-uvwx-rst' },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const pendingRes = await adapter.createEvent(
      {
        bookingId: 'bk_rec_1',
        calendarEmail: 'founder@archway.test',
        summary: 'Call',
        startAt: '2027-02-01T16:00:00Z',
        endAt: '2027-02-01T16:30:00Z',
        attendeeEmail: 'buyer@acme.test',
        attendeeName: 'Maya',
        createConferenceLink: true,
      },
      { accessToken: 'tok_google' },
    );
    assert.equal(pendingRes.meetingJoinUrl, null);
    assert.equal(pendingRes.meetingLink, null);
    assert.equal(pendingRes.calendarEventUrl, htmlLink);
    assert.equal(pendingRes.conferenceStatus, 'pending');

    const readyRes = await adapter.createEvent(
      {
        bookingId: 'bk_rec_2',
        calendarEmail: 'founder@archway.test',
        summary: 'Call',
        startAt: '2027-02-01T16:00:00Z',
        endAt: '2027-02-01T16:30:00Z',
        attendeeEmail: 'buyer@acme.test',
        attendeeName: 'Maya',
        createConferenceLink: true,
      },
      { accessToken: 'tok_google' },
    );
    assert.equal(readyRes.meetingJoinUrl, 'https://meet.google.com/xyz-uvwx-rst');
    assert.equal(readyRes.meetingLink, 'https://meet.google.com/xyz-uvwx-rst');
    assert.equal(readyRes.calendarEventUrl, htmlLink);
    assert.equal(readyRes.conferenceStatus, 'ready');
  });

  it('Microsoft 365 pending Teams conference returns meetingJoinUrl=null, conferenceStatus=pending, calendarEventUrl=webLink (never falling back to webLink)', async () => {
    const webLink = 'https://outlook.office365.com/owa/?itemid=evt_m365_pending';
    const adapter = new Microsoft365CalendarAdapter({
      baseUrl: 'https://graph.r6.test/v1.0',
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: 'm365_evt_pending',
            webLink,
            isOnlineMeeting: true,
            onlineMeeting: null,
          }),
          { status: 201 },
        ),
    });

    const res = await adapter.createEvent(
      {
        bookingId: 'bk_m365_1',
        calendarEmail: 'founder@archway.test',
        summary: 'Teams Discovery',
        startAt: '2027-02-02T16:00:00Z',
        endAt: '2027-02-02T16:30:00Z',
        attendeeEmail: 'buyer@acme.test',
        attendeeName: 'Alex',
        createConferenceLink: true,
      },
      { accessToken: 'tok_m365' },
    );

    assert.equal(res.externalEventId, 'm365_evt_pending');
    assert.equal(res.calendarEventUrl, webLink);
    assert.equal(res.htmlLink, webLink);
    assert.equal(res.meetingJoinUrl, null);
    assert.equal(res.meetingLink, null);
    assert.equal(res.conferenceStatus, 'pending');
  });
});

describe('Round 6 P0-5: Provider idempotency capabilities and mail error classification', () => {
  it('sets supportsProviderIdempotency accurately across all mail transports (Resend/Sandbox/Shadow=true, SES/custom=false)', () => {
    const resend = new ResendMailTransport('re_test', { fetch: async () => new Response('{}', { status: 200 }) });
    const ses = new AmazonSesMailTransport(
      { region: 'us-east-1', accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
      { fetch: async () => new Response('{}', { status: 200 }) },
    );
    const sandbox = new SandboxMailTransport();
    const shadow = new ShadowSinkMailTransport({ logger: { info: () => {}, warn: () => {} } });

    assert.equal(resend.supportsProviderIdempotency, true);
    assert.equal(sandbox.supportsProviderIdempotency, true);
    assert.equal(shadow.supportsProviderIdempotency, true);
    assert.equal(ses.supportsProviderIdempotency, false);

    assert.equal(transportSupportsProviderIdempotency(resend), true);
    assert.equal(transportSupportsProviderIdempotency(sandbox), true);
    assert.equal(transportSupportsProviderIdempotency(shadow), true);
    assert.equal(transportSupportsProviderIdempotency(ses), false);
    assert.equal(transportSupportsProviderIdempotency({ provider: 'ses' }), false);
    assert.equal(
      transportSupportsProviderIdempotency({ provider: 'resend', supportsProviderIdempotency: false }),
      false,
    );
  });

  it('distinguishes definite pre-send HTTP 4xx rejections from ambiguous 5xx / timeout / dropped-response transport errors', async () => {
    const ses400 = new AmazonSesMailTransport(
      { region: 'us-east-1', accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
      { fetch: async () => new Response('MessageRejected: invalid domain', { status: 400 }) },
    );
    await assert.rejects(
      () =>
        ses400.send({
          to: ['buyer@acme.test'],
          from: 'quotes@archway.test',
          subject: 'Quote',
          text: 'Body',
          category: 'quote_proposal',
          idempotencyKey: 'ses_400_test',
        }),
      (err) => {
        assert.ok(err instanceof MailTransportError);
        assert.equal(err.statusCode, 400);
        assert.equal(err.definitePreSendFailure, true);
        assert.equal(classifyMailSendError(err).definitePreSendFailure, true);
        return true;
      },
    );

    const ses503 = new AmazonSesMailTransport(
      { region: 'us-east-1', accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
      { fetch: async () => new Response('ServiceUnavailable', { status: 503 }) },
    );
    await assert.rejects(
      () =>
        ses503.send({
          to: ['buyer@acme.test'],
          from: 'quotes@archway.test',
          subject: 'Quote',
          text: 'Body',
          category: 'quote_proposal',
          idempotencyKey: 'ses_503_test',
        }),
      (err) => {
        assert.ok(err instanceof MailTransportError);
        assert.equal(err.statusCode, 503);
        assert.equal(err.definitePreSendFailure, false);
        assert.equal(classifyMailSendError(err).definitePreSendFailure, false);
        return true;
      },
    );

    assert.equal(classifyMailSendError(new MailPolicyError('INVALID', 'bad')).definitePreSendFailure, true);
    assert.equal(classifyMailSendError(new Error('socket hang up / ECONNRESET')).definitePreSendFailure, false);
    assert.equal(classifyMailSendError(new Error('HTTP 408 Request Timeout')).definitePreSendFailure, false);
    assert.equal(classifyMailSendError(new Error('SES API error 422: invalid')).definitePreSendFailure, true);
  });
});
