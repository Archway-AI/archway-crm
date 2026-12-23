import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, withOrgTx } from '@archwayai/crm-db';
import { buildCaptureDedupeKey, CrmV22Repository } from '../../db/dist/v22-intelligence-collab.js';
import {
  extractParticipantsFromText,
  inferCompanyNameFromDomain,
  isExcludedCaptureEmail,
  isFreemailDomain,
  scanOrgAutoCaptureSuggestions,
} from '../dist/auto-capture.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const DEAL = '01944444-3000-7000-8000-000000000001';

describe('isExcludedCaptureEmail', () => {
  it('excludes machine senders', () => {
    for (const email of [
      'noreply@vendor.io',
      'no-reply@vendor.io',
      'No_Reply@vendor.io',
      'do-not-reply@vendor.io',
      'drive-shares-noreply@google.com',
      'mailer-daemon@vendor.io',
      'notifications@github.com',
      'calendar-notification@google.com',
      'postmaster@vendor.io',
      'bounce@vendor.io',
      'bounces+123=abc@mail.vendor.io',
      'support@google.com',
    ]) {
      assert.equal(isExcludedCaptureEmail(email), true, email);
    }
  });

  it('excludes reserved domains, CRM reply addresses, and text that is not an email', () => {
    for (const email of [
      'maya@example.com',
      'maya@mail.example.com',
      'quotes@crm.archway.local',
      'reply+org_a.d.abc.def@inbound.acme.io',
      '',
      'maya',
      '@acme.io',
      'maya@localhost',
    ]) {
      assert.equal(isExcludedCaptureEmail(email), true, email);
    }
  });

  it('excludes internal domains and their subdomains only', () => {
    const internal = ['Archway.ai', '@roastery.co', ' '];
    assert.equal(isExcludedCaptureEmail('rep@archway.ai', internal), true);
    assert.equal(isExcludedCaptureEmail('REP@eu.archway.ai', internal), true);
    assert.equal(isExcludedCaptureEmail('rep@roastery.co', internal), true);
    assert.equal(isExcludedCaptureEmail('rep@notarchway.ai', internal), false);
  });

  it('keeps real people, including names that resemble machine words', () => {
    for (const email of ['maya@northstar.co', 'bouncer@club.io', 'support@vendor.io', 'reply@vendor.io', 'noreplyson@vendor.io']) {
      assert.equal(isExcludedCaptureEmail(email), false, email);
    }
  });
});

describe('isFreemailDomain', () => {
  it('knows the consumer providers', () => {
    for (const domain of ['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'proton.me', 'protonmail.com', 'me.com', 'aol.com', 'live.com', ' Gmail.com ']) {
      assert.equal(isFreemailDomain(domain), true, domain);
    }
    for (const domain of ['northstar.co', 'notgmail.com', '']) assert.equal(isFreemailDomain(domain), false, domain);
  });
});

describe('inferCompanyNameFromDomain', () => {
  it('turns a domain into a readable name', () => {
    const cases = {
      'northstar-roasters.co': 'Northstar Roasters',
      'acme.com': 'Acme',
      'www.acme.com': 'Acme',
      'mail.acme.com': 'Acme',
      'oak_and_elm.co.uk': 'Oak And Elm',
      'shop.oak.com.au': 'Oak',
      '3m.com': '3m',
      'co.uk': 'Co',
      '': '',
    };
    for (const [domain, name] of Object.entries(cases)) assert.equal(inferCompanyNameFromDomain(domain), name, domain);
  });
});

describe('extractParticipantsFromText', () => {
  const maya = { email: 'maya@northstar.co', fullName: 'Maya Chen' };

  it('reads display names', () => {
    for (const text of [
      'Maya Chen <maya@northstar.co>',
      'From: Maya Chen <Maya@Northstar.co>',
      '"Maya Chen" <maya@northstar.co>',
      '"Chen, Maya" <maya@northstar.co>',
      'Maya Chen <mailto:maya@northstar.co>',
      'Met with Maya Chen <maya@northstar.co> today',
    ]) {
      assert.deepEqual(extractParticipantsFromText(text), [maya], text);
    }
  });

  it('reads attendee lists, matching each name to its own email', () => {
    assert.deepEqual(
      extractParticipantsFromText('Attendees: Maya Chen <maya@northstar.co>, Bob Stone, José de la Cruz <jcruz@oak.com>; pat@elm.io'),
      [maya, { email: 'jcruz@oak.com', fullName: 'José de la Cruz' }, { email: 'pat@elm.io' }],
    );
  });

  it('reads job titles beside a name', () => {
    const withTitle = { ...maya, jobTitle: 'VP of Wholesale' };
    for (const text of [
      'Maya Chen, VP of Wholesale <maya@northstar.co>',
      'Maya Chen (VP of Wholesale) <maya@northstar.co>',
      'Maya Chen, VP of Wholesale, maya@northstar.co',
      'Maya Chen | VP of Wholesale | maya@northstar.co',
      'maya@northstar.co (Maya Chen, VP of Wholesale)',
    ]) {
      assert.deepEqual(extractParticipantsFromText(text), [withTitle], text);
    }
  });

  it('reads a signature block', () => {
    const text = 'Thanks!\n\nMaya Chen\nVP of Wholesale\nNorthstar Roasters\nEmail: maya@northstar.co\n555-0100';
    assert.deepEqual(extractParticipantsFromText(text), [{ ...maya, jobTitle: 'VP of Wholesale' }]);
  });

  it('takes a name from prose only when it fits the email', () => {
    assert.deepEqual(extractParticipantsFromText('Met Maya Chen (maya@northstar.co)'), [maya]);
    assert.deepEqual(extractParticipantsFromText('Intro to Maya Chen - mchen@northstar.co'), [{ email: 'mchen@northstar.co', fullName: 'Maya Chen' }]);
    assert.deepEqual(extractParticipantsFromText('Call with Northstar Roasters maya@northstar.co'), [{ email: 'maya@northstar.co' }]);
    assert.deepEqual(extractParticipantsFromText('Bob Stone, CEO, maya@northstar.co'), [{ email: 'maya@northstar.co' }]);
  });

  it('never mistakes CRM activity wording for a name', () => {
    for (const text of [
      'Email from maya@northstar.co: Hello',
      'Email to maya@northstar.co [subject redacted · metadata_only]',
      'Inbound reply from maya@northstar.co: Re: Pricing',
      'Reply Team <maya@northstar.co>',
    ]) {
      assert.deepEqual(extractParticipantsFromText(text), [{ email: 'maya@northstar.co' }], text);
    }
  });

  it('merges repeats, keeping the fullest name', () => {
    assert.deepEqual(
      extractParticipantsFromText('maya@northstar.co\nMaya <maya@northstar.co>\nMaya Chen <MAYA@northstar.co>.'),
      [maya],
    );
  });

  it('finds nothing in text without emails and survives hostile input', () => {
    for (const text of ['', 'no emails here', 'a@b', '@handle', "'@x.co"]) assert.deepEqual(extractParticipantsFromText(text), [], text);
    const started = performance.now();
    for (const chunk of ['a.', 'a@a.', 'A ', '(', '"A, ', '- ']) extractParticipantsFromText(chunk.repeat(25_000));
    assert.ok(performance.now() - started < 3000, 'extraction must not backtrack catastrophically');
  });
});

/** Answers each scan query from plain fixtures and echoes written drafts the way RETURNING does. */
function scanPool({ mailboxes = [], bookings = [], activities = [], correspondents = [], people = [], companies = [], stored = [] } = {}) {
  const calls = [];
  let written = [];
  const sources = [
    ['FROM public.crm_mailboxes', () => mailboxes.map((email_address) => ({ email_address }))],
    ['FROM public.crm_bookings', () => bookings],
    ['FROM public.crm_activities', () => activities],
    ['FROM public.crm_mailbox_sync_events', () => correspondents],
    ['FROM public.crm_people', () => people],
    ['FROM public.crm_companies', () => companies],
    ['INSERT INTO public.crm_capture_suggestions', (values) => {
      written = JSON.parse(values[1]);
      const known = new Set(stored.map((s) => s.dedupe_key));
      return written.map((draft, i) => ({ ...draft, id: `s${i}`, status: 'pending', inserted: !known.has(draft.dedupe_key) }));
    }],
    ['FROM public.crm_capture_suggestions', () => stored],
  ];
  const query = async (text, values) => {
    calls.push({ text, values });
    const match = sources.find(([marker]) => text.includes(marker));
    return { rows: match ? match[1](values) : [] };
  };
  return { calls, written: () => written, connect: async () => ({ query, release() {} }) };
}

const activity = (overrides = {}) => ({
  id: 'act_1', kind: 'email', summary: 'Hello', body_text: null, object_slug: 'deal', record_id: DEAL, ...overrides,
});
const correspondent = (email, overrides = {}) => ({
  email, events: 1, unlogged_events: 1, is_two_way: false, latest_message_id: `msg:${email}`, ...overrides,
});
const booking = (overrides = {}) => ({
  id: 'book_1', guest_email_norm: 'maya@northstar.co', guest_name: 'Maya Chen', company_name: null, ...overrides,
});
const person = (overrides = {}) => ({
  id: 'p1', primary_email_norm: 'maya@northstar.co', first_name: 'Maya', last_name: 'Chen', title: 'VP', company_id: 'c1', archived: false, ...overrides,
});

describe('scanOrgAutoCaptureSuggestions with a mock pool', () => {
  it('suggests a new person and company from mail that no record matched', async () => {
    const pool = scanPool({ correspondents: [correspondent('maya@northstar-roasters.co', { events: 2, unlogged_events: 2 })] });
    const result = await scanOrgAutoCaptureSuggestions(pool, 'org_a');
    assert.deepEqual(
      [result.scannedActivities, result.scannedBookings, result.scannedSyncEvents, result.suggestionsCreated, result.suggestionsUpdated],
      [0, 0, 2, 1, 0],
    );
    assert.deepEqual(pool.written(), [
      {
        dedupe_key: 'email:maya@northstar-roasters.co',
        entity_kind: 'person_and_company',
        action_kind: 'create',
        source_kind: 'email',
        source_ref: 'msg:maya@northstar-roasters.co',
        source_snippet: null,
        email_norm: 'maya@northstar-roasters.co',
        full_name: null,
        first_name: null,
        last_name: null,
        job_title: null,
        company_name: 'Northstar Roasters',
        company_domain: 'northstar-roasters.co',
        matched_person_id: null,
        matched_company_id: null,
        confidence: 0.74,
        metadata_json: { interactions: 2 },
      },
    ]);
    assert.ok(!('inserted' in result.suggestions[0]));
  });

  it('uses the same dedupe key as the repository', async () => {
    const pool = scanPool({ correspondents: [correspondent('maya@northstar.co')] });
    await scanOrgAutoCaptureSuggestions(pool, 'org_a');
    assert.equal(pool.written()[0].dedupe_key, buildCaptureDedupeKey('maya@northstar.co', 'northstar.co'));
  });

  it('treats mailbox domains as internal, but not the freemail ones', async () => {
    const pool = scanPool({
      mailboxes: ['Rep@Archway.ai', 'founder@gmail.com'],
      correspondents: ['boss@archway.ai', 'founder@gmail.com', 'buyer@gmail.com', 'agency@partner.io', 'noreply@vendor.io'].map((e) => correspondent(e)),
    });
    await scanOrgAutoCaptureSuggestions(pool, 'org_a', { internalDomains: ['partner.io'] });
    assert.deepEqual(pool.written().map((d) => [d.email_norm, d.entity_kind, d.company_domain]), [['buyer@gmail.com', 'person', null]]);
  });

  it('labels each source and keeps the line that mentions the contact', async () => {
    const pool = scanPool({
      bookings: [booking({ guest_email_norm: 'ann@oak.com', guest_name: 'Ann Oak', company_name: 'Oak & Co' })],
      activities: [
        activity({ id: 'a1', kind: 'call', summary: 'zoom call: Intro', body_text: 'Welcome.\nAttendees: Bo Elm <bo@elm.io>' }),
        activity({ id: 'a2', kind: 'meeting', summary: 'Lunch with Cy Fir (cy@fir.io)' }),
      ],
    });
    await scanOrgAutoCaptureSuggestions(pool, 'org_a');
    assert.deepEqual(
      pool.written().map((d) => [d.email_norm, d.source_kind, d.source_ref, d.source_snippet, d.company_name]).sort(),
      [
        ['ann@oak.com', 'booking', 'book_1', 'Meeting booked by Ann Oak (Oak & Co)', 'Oak & Co'],
        ['bo@elm.io', 'transcript', 'a1', 'Attendees: Bo Elm <bo@elm.io>', 'Elm'],
        ['cy@fir.io', 'calendar', 'a2', 'Lunch with Cy Fir (cy@fir.io)', 'Fir'],
      ],
    );
    assert.deepEqual(pool.written().find((d) => d.source_ref === 'a1').metadata_json, { object_slug: 'deal', record_id: DEAL, interactions: 1 });
  });

  it('merges every sighting of a contact and scores it from 0.70 to 0.96', async () => {
    const strongest = scanPool({
      bookings: [booking()],
      activities: [activity({ body_text: 'Maya Chen, VP of Wholesale <maya@northstar.co>' })],
      correspondents: [correspondent('maya@northstar.co', { is_two_way: true, unlogged_events: 4 }), correspondent('x@gmail.com')],
      companies: [{ id: 'c1', name: 'Northstar Inc', domain_norm: 'northstar.co' }],
    });
    await scanOrgAutoCaptureSuggestions(strongest, 'org_a');
    const [first, second] = strongest.written();
    assert.deepEqual(
      [first.source_kind, first.full_name, first.job_title, first.company_name, first.matched_company_id, first.entity_kind, first.metadata_json, first.confidence],
      ['booking', 'Maya Chen', 'VP of Wholesale', 'Northstar Inc', 'c1', 'person', { interactions: 6 }, 0.96],
    );
    assert.equal(second.confidence, 0.7);
  });

  it('skips complete contacts and contacts it can add nothing to', async () => {
    const pool = scanPool({
      activities: [activity({ body_text: 'Maya Chen, VP of Sales <maya@northstar.co>' })],
      correspondents: [correspondent('lee@gmail.com')],
      people: [person(), person({ id: 'p2', primary_email_norm: 'lee@gmail.com', first_name: null, last_name: null, title: null, company_id: null })],
    });
    const result = await scanOrgAutoCaptureSuggestions(pool, 'org_a');
    assert.deepEqual(result.suggestions, []);
    assert.ok(!pool.calls.some((c) => c.text.startsWith('INSERT')));
    assert.equal(result.scannedActivities, 1);
  });

  it('suggests enriching a person with a gap, without proposing a second company', async () => {
    const pool = scanPool({
      activities: [activity({ body_text: 'Maya Chen, VP of Sales <maya@northstar.co>' })],
      people: [person({ title: null })],
    });
    await scanOrgAutoCaptureSuggestions(pool, 'org_a');
    const [draft] = pool.written();
    assert.deepEqual(
      [draft.action_kind, draft.entity_kind, draft.matched_person_id, draft.matched_company_id, draft.job_title, draft.company_name, draft.company_domain],
      ['enrich', 'person', 'p1', 'c1', 'VP of Sales', null, null],
    );
  });

  it('leaves archived people and resolved suggestions alone', async () => {
    const pool = scanPool({
      correspondents: ['old@oak.com', 'dismissed@oak.com', 'accepted@oak.com'].map((e) => correspondent(e)),
      people: [person({ primary_email_norm: 'old@oak.com', archived: true })],
      stored: ['dismissed', 'accepted'].map((status) => ({ dedupe_key: `email:${status}@oak.com`, status, confidence: 0.7 })),
    });
    assert.deepEqual((await scanOrgAutoCaptureSuggestions(pool, 'org_a')).suggestions, []);
  });

  it('rewrites a pending suggestion only when it learns something', async () => {
    const correspondents = [correspondent('maya@northstar.co')];
    const first = scanPool({ correspondents });
    await scanOrgAutoCaptureSuggestions(first, 'org_a');
    const stored = first.written().map((draft) => ({ ...draft, status: 'pending' }));

    const unchanged = await scanOrgAutoCaptureSuggestions(scanPool({ correspondents, stored }), 'org_a');
    assert.deepEqual([unchanged.suggestionsCreated, unchanged.suggestionsUpdated], [0, 0]);

    const named = scanPool({ correspondents, stored, activities: [activity({ summary: 'Hi', body_text: 'Maya Chen <maya@northstar.co>' })] });
    const updated = await scanOrgAutoCaptureSuggestions(named, 'org_a');
    assert.deepEqual([updated.suggestionsCreated, updated.suggestionsUpdated], [0, 1]);
  });

  it('writes the most confident suggestions first when limited, and clamps its options', async () => {
    const pool = scanPool({ bookings: [booking()], correspondents: [correspondent('a@oak.com'), correspondent('b@gmail.com')] });
    const result = await scanOrgAutoCaptureSuggestions(pool, 'org_a', { limit: 2, lookbackDays: 9999 });
    assert.deepEqual(result.suggestions.map((s) => s.email_norm), ['maya@northstar.co', 'a@oak.com']);
    assert.deepEqual(pool.calls.find((c) => c.text.includes('crm_bookings')).values, [365]);
  });
});

describe('scanOrgAutoCaptureSuggestions on live Postgres 18 under FORCE RLS', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const run = Date.now().toString(36);
  const ORG = `org_v22_scan_${run}`;
  const OTHER_ORG = `org_v22_scan_other_${run}`;
  const ctx = { orgId: ORG, actorId: 'rep_1', actorKind: 'person', sourceKind: 'ui', role: 'rep' };
  const scratch = `crm_v22_scan_test_${run}`;
  const appPassword = 'crm_app_v22_scan_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let repo;

  const inOrg = (org, sql, values) => withOrgTx(appPool, org, (client) => client.query(sql, values)).then((res) => res.rows);

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    repo = new CrmV22Repository(appPool);

    for (const org of [ORG, OTHER_ORG]) {
      const [mailbox] = await inOrg(
        org,
        `INSERT INTO public.crm_mailboxes (org_id, owner_id, email_address, provider) VALUES ($1, 'rep_1', 'rep@roastery.co', 'bcc') RETURNING id`,
        [org],
      );
      const event = (id, direction, email, daysAgo) =>
        inOrg(
          org,
          `INSERT INTO public.crm_mailbox_sync_events
            (org_id, mailbox_id, external_message_id, direction, counterparty_email_norm, privacy_tier, occurred_at)
           VALUES ($1, $2, $3, $4, $5, 'metadata_only', now() - make_interval(days => $6))`,
          [org, mailbox.id, id, direction, email, daysAgo],
        );
      await event('m1', 'inbound', 'maya@northstar.co', 3);
      await event('m2', 'outbound', 'maya@northstar.co', 1);
      await event('m3', 'inbound', 'colleague@roastery.co', 1);
      if (org === ORG) await event('m4', 'inbound', 'ancient@oak.com', 90);
    }
    const log = (kind, body, visibility = 'workspace') =>
      inOrg(
        ORG,
        `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, body_text, visibility_level, actor_id)
         VALUES ($1, 'deal', $2, $3, 'Log', $4, $5, 'rep_1')`,
        [ORG, DEAL, kind, body, visibility],
      );
    await log('call', 'Attendees: Maya Chen <maya@northstar.co>, Sam Fir <sam@fir.io>');
    await log('email', 'Secret Person <secret@hidden.io>', 'private');
    await log('email', 'Body Person <body@hidden.io>', 'metadata_only');
    await log('note', 'Note Person <note@hidden.io>');
    await inOrg(
      ORG,
      `INSERT INTO public.crm_bookings (org_id, host_owner_id, guest_email_norm, guest_name, company_name, status, slot_start_at, slot_end_at)
       VALUES ($1, 'rep_1', 'ann@gmail.com', 'Ann Oak', 'Oak & Co', 'confirmed', now(), now() + interval '1 hour'),
              ($1, 'rep_1', 'gone@gmail.com', 'Gone Guest', NULL, 'cancelled', now(), now() + interval '1 hour')`,
      [ORG],
    );
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('captures the org’s own recent contacts and nothing private, stale, cancelled, or internal', async () => {
    const result = await scanOrgAutoCaptureSuggestions(appPool, ORG);
    assert.deepEqual(
      [result.scannedActivities, result.scannedBookings, result.scannedSyncEvents, result.suggestionsCreated, result.suggestionsUpdated],
      [2, 1, 3, 3, 0],
    );
    assert.deepEqual(
      result.suggestions.map((s) => [s.email_norm, s.full_name, s.source_kind, s.company_name, s.confidence, s.status]).sort(),
      [
        ['ann@gmail.com', 'Ann Oak', 'booking', 'Oak & Co', 0.94, 'pending'],
        ['maya@northstar.co', 'Maya Chen', 'transcript', 'Northstar', 0.94, 'pending'],
        ['sam@fir.io', 'Sam Fir', 'transcript', 'Fir', 0.86, 'pending'],
      ],
    );
    assert.deepEqual(result.suggestions.map((s) => s.confidence), [0.94, 0.94, 0.86]);
    assert.deepEqual(await inOrg(OTHER_ORG, 'SELECT id FROM public.crm_capture_suggestions'), []);
  });

  it('settles: rescans change nothing, dismissals stick, and accepted contacts are complete', async () => {
    assert.deepEqual((await scanOrgAutoCaptureSuggestions(appPool, ORG)).suggestions, []);

    const byEmail = new Map((await repo.listCaptureSuggestions(ctx)).map((s) => [s.email_norm, s]));
    await repo.dismissCaptureSuggestion(ctx, byEmail.get('sam@fir.io').id);
    const accepted = await repo.acceptCaptureSuggestion(ctx, byEmail.get('maya@northstar.co').id);
    assert.equal(accepted.merged_existing, false);
    assert.deepEqual(await inOrg(ORG, `SELECT p.first_name, p.last_name, c.name, c.domain_norm FROM public.crm_people p JOIN public.crm_companies c ON c.id = p.company_id`), [
      { first_name: 'Maya', last_name: 'Chen', name: 'Northstar', domain_norm: 'northstar.co' },
    ]);
    assert.deepEqual((await scanOrgAutoCaptureSuggestions(appPool, ORG)).suggestions, []);
    assert.equal((await repo.getCaptureSuggestion(ctx, byEmail.get('sam@fir.io').id)).status, 'dismissed');
  });

  it('enriches a person that already exists, and ignores one that was archived', async () => {
    await inOrg(
      ORG,
      `INSERT INTO public.crm_people (org_id, primary_email_norm, first_name, archived_at)
       VALUES ($1, 'kim@elm.io', 'Kim', NULL), ($1, 'old@elm.io', 'Old', now())`,
      [ORG],
    );
    await inOrg(
      ORG,
      `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, body_text, actor_id)
       VALUES ($1, 'deal', $2, 'meeting', 'Sync', 'Kim Elm, Head of Buying <kim@elm.io>, Old Timer <old@elm.io>', 'rep_1')`,
      [ORG, DEAL],
    );
    const { suggestions } = await scanOrgAutoCaptureSuggestions(appPool, ORG);
    assert.deepEqual(suggestions.map((s) => [s.email_norm, s.action_kind, s.entity_kind, s.job_title]), [
      ['kim@elm.io', 'enrich', 'person_and_company', 'Head of Buying'],
    ]);
    const result = await repo.acceptCaptureSuggestion(ctx, suggestions[0].id);
    assert.deepEqual([result.merged_existing, result.created_person_id], [true, suggestions[0].matched_person_id]);
  });
});
