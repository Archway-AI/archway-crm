import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ARCHWAY_HOSTED_REPLY_TO_DOMAIN,
  computeDeterministicGoogleCalendarEventId,
  GoogleCalendarAdapter,
  isConfiguredReplyToDomain,
  resolveOutboundRecordReplyTo,
  verifySignedRecordReplyTo,
} from '../dist/index.js';

describe('R9 P1-4: Deterministic Google Calendar event IDs & concurrent 409 reconciliation', () => {
  it('computes RFC 2938 base32hex [a-v0-9] Google Calendar event IDs deterministically per (orgId, bookingId)', () => {
    const idA1 = computeDeterministicGoogleCalendarEventId('org_alpha', '01944444-5555-7000-8000-000000001111');
    const idA2 = computeDeterministicGoogleCalendarEventId('  org_alpha ', ' 01944444-5555-7000-8000-000000001111 ');
    const idDifferentBooking = computeDeterministicGoogleCalendarEventId(
      'org_alpha',
      '01944444-5555-7000-8000-000000002222',
    );
    const idDifferentOrg = computeDeterministicGoogleCalendarEventId(
      'org_beta',
      '01944444-5555-7000-8000-000000001111',
    );

    assert.equal(idA1, idA2);
    assert.match(idA1, /^acrm[a-v0-9]{32}$/);
    assert.ok(idA1.length >= 5 && idA1.length <= 1024);
    assert.notEqual(idA1, idDifferentBooking);
    assert.notEqual(idA1, idDifferentOrg);
    assert.throws(() => computeDeterministicGoogleCalendarEventId('', 'bk_1'));
    assert.throws(() => computeDeterministicGoogleCalendarEventId('org_alpha', '   '));
  });

  it('reconciles two concurrent Google Calendar inserts (200 + 409 -> GET /events/:id) into one single event', async () => {
    const orgId = 'org_r9_calendar_race';
    const bookingId = '01944444-5555-7000-8000-000000007777';
    const expectedEventId = computeDeterministicGoogleCalendarEventId(orgId, bookingId);

    const eventsById = new Map();
    const postEventIds = [];
    let listLookupCount = 0;
    let reconcileGetCount = 0;
    let releaseListBarrier;
    const bothListsReached = new Promise((resolve) => {
      releaseListBarrier = resolve;
    });

    const adapter = new GoogleCalendarAdapter({
      baseUrl: 'https://gcal.r9.test/calendar/v3',
      fetch: async (url, init) => {
        const u = String(url);
        const method = (init?.method ?? 'GET').toUpperCase();

        // Both concurrent workers run the extended-property list check before either inserts.
        if (method === 'GET' && u.includes('privateExtendedProperty=')) {
          listLookupCount += 1;
          if (listLookupCount === 2) {
            releaseListBarrier();
          }
          await bothListsReached;
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        }

        if (method === 'POST' && u.includes('/events?')) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          assert.equal(typeof body.id, 'string', 'events.insert body must include deterministic client id');
          assert.match(body.id, /^[a-v0-9]{5,1024}$/);
          postEventIds.push(body.id);

          if (eventsById.has(body.id)) {
            return new Response(
              JSON.stringify({
                error: { code: 409, message: 'The requested identifier already exists.' },
              }),
              { status: 409 },
            );
          }

          const created = {
            id: body.id,
            status: 'confirmed',
            htmlLink: `https://calendar.google.com/calendar/event?eid=${body.id}`,
            hangoutLink: `https://meet.google.com/r9c-race-ok1`,
            extendedProperties: body.extendedProperties,
          };
          eventsById.set(body.id, created);
          return new Response(JSON.stringify(created), { status: 200 });
        }

        if (method === 'GET' && u.endsWith(`/events/${encodeURIComponent(expectedEventId)}`)) {
          reconcileGetCount += 1;
          const existing = eventsById.get(expectedEventId);
          if (!existing) {
            return new Response('not found', { status: 404 });
          }
          return new Response(JSON.stringify(existing), { status: 200 });
        }

        return new Response(`unexpected request: ${method} ${u}`, { status: 404 });
      },
    });

    const eventInput = {
      orgId,
      bookingId,
      calendarEmail: 'founder@acme-crm.com',
      summary: 'Discovery Call',
      startAt: '2027-03-01T16:00:00Z',
      endAt: '2027-03-01T16:30:00Z',
      attendeeEmail: 'buyer@northstar.io',
      attendeeName: 'Maya Chen',
      createConferenceLink: true,
    };

    const [first, second] = await Promise.all([
      adapter.createEvent(eventInput, { accessToken: 'tok_gcal_live' }),
      adapter.createEvent(eventInput, { accessToken: 'tok_gcal_live' }),
    ]);

    assert.deepEqual(postEventIds, [expectedEventId, expectedEventId]);
    assert.equal(eventsById.size, 1, 'Exactly one Google Calendar event must be created');
    assert.equal(reconcileGetCount, 1, 'Loser of 409 race must reconcile via GET /events/:id');
    assert.equal(first.externalEventId, expectedEventId);
    assert.equal(second.externalEventId, expectedEventId);
    assert.equal(first.meetingJoinUrl, 'https://meet.google.com/r9c-race-ok1');
    assert.equal(second.meetingJoinUrl, 'https://meet.google.com/r9c-race-ok1');
  });
});

describe('R9 P1-5: Safe self-hosted reply-to domain validation & fallback resolution', () => {
  it('rejects empty, placeholder, local, and default hosted domains while accepting operator inbound domains', () => {
    for (const invalid of [
      '',
      '   ',
      null,
      undefined,
      'inbound.example.com',
      'example.com',
      'mail.example.org',
      'example.org',
      'reply.example.net',
      'example.net',
      'reply.invalid',
      'localhost',
      'mail.localhost',
      'inbound.local',
      'crm.archway.local',
      'not a domain',
      'user@inbound.acme-crm.com',
      ARCHWAY_HOSTED_REPLY_TO_DOMAIN,
    ]) {
      assert.equal(
        isConfiguredReplyToDomain(invalid),
        false,
        `Expected isConfiguredReplyToDomain(${JSON.stringify(invalid)}) === false`,
      );
    }

    assert.equal(isConfiguredReplyToDomain('inbound.acme-crm.com'), true);
    assert.equal(isConfiguredReplyToDomain('  INBOUND.ACME-CRM.COM. '), true);
    assert.equal(isConfiguredReplyToDomain('reply.northstar.io'), true);
    assert.equal(
      isConfiguredReplyToDomain(ARCHWAY_HOSTED_REPLY_TO_DOMAIN, { allowArchwayHostedDefault: true }),
      true,
    );
  });

  it('falls back to monitored mailFrom when replyToDomain is unset or placeholder and signs when configured', () => {
    const secret = 'r9_reply_signing_secret_32bytes_min';
    const fallback = 'founder@acme-crm.com';

    for (const unconfiguredDomain of [null, undefined, '', 'inbound.example.com', ARCHWAY_HOSTED_REPLY_TO_DOMAIN]) {
      const resolved = resolveOutboundRecordReplyTo({
        orgId: 'org_acme',
        targetKind: 'quote',
        recordId: '01944444-3000-7000-8000-000000000001',
        replyToDomain: unconfiguredDomain,
        replySigningSecret: secret,
        fallbackReplyTo: fallback,
      });
      assert.equal(resolved, fallback, `Expected fallback for domain=${String(unconfiguredDomain)}`);
    }

    const signed = resolveOutboundRecordReplyTo({
      orgId: 'org_acme',
      targetKind: 'quote',
      recordId: '01944444-3000-7000-8000-000000000001',
      replyToDomain: 'inbound.acme-crm.com',
      replySigningSecret: secret,
      fallbackReplyTo: fallback,
    });
    assert.ok(signed && signed.endsWith('@inbound.acme-crm.com'), `Unexpected signed reply-to: ${signed}`);
    assert.deepEqual(verifySignedRecordReplyTo(signed, secret), {
      ok: true,
      orgId: 'org_acme',
      targetKind: 'quote',
      recordId: '01944444-3000-7000-8000-000000000001',
    });
  });
});
