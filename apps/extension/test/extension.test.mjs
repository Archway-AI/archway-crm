import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildClipperPayload,
  detectPageContext,
  extractGmailThread,
  extractLinkedInCompany,
  extractLinkedInPerson,
  extractWebpageMetadata,
} from '../src/extractors.js';
import {
  ArchwayApiError,
  ArchwayCrmExtensionClient,
  DEFAULT_BASE_URL,
} from '../src/api-client.js';
import { buildExtension, validateDistBundle } from '../scripts/build.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_ROOT = path.resolve(TEST_DIR, '..');
const DIST_DIR = path.join(EXTENSION_ROOT, 'dist');

const ALLOWED_TOP_KEYS = new Set(['source_url', 'source_kind', 'origin_bucket', 'person', 'company', 'note', 'auto_enrich']);
const ALLOWED_PERSON_KEYS = new Set(['first_name', 'last_name', 'full_name', 'email', 'title', 'linkedin_url']);
const ALLOWED_COMPANY_KEYS = new Set(['name', 'domain', 'industry', 'linkedin_url']);
const VALID_SOURCE_KINDS = new Set(['linkedin_person', 'linkedin_company', 'gmail_thread', 'webpage']);

function assertMatchesClipperSchema(payload) {
  assert.equal(typeof payload, 'object');
  assert.ok(payload !== null);

  for (const key of Object.keys(payload)) {
    assert.ok(ALLOWED_TOP_KEYS.has(key), `Unexpected top-level key: ${key}`);
  }

  assert.equal(typeof payload.source_url, 'string');
  assert.ok(payload.source_url.length <= 1000);
  const parsedSource = new URL(payload.source_url);
  assert.ok(parsedSource.protocol === 'http:' || parsedSource.protocol === 'https:');

  assert.ok(VALID_SOURCE_KINDS.has(payload.source_kind), `Invalid source_kind: ${payload.source_kind}`);
  assert.equal(typeof payload.auto_enrich, 'boolean');

  if (payload.person !== undefined) {
    assert.equal(typeof payload.person, 'object');
    for (const key of Object.keys(payload.person)) {
      assert.ok(ALLOWED_PERSON_KEYS.has(key), `Unexpected person key: ${key}`);
    }
    if (payload.person.first_name !== undefined) assert.ok(payload.person.first_name.length <= 120);
    if (payload.person.last_name !== undefined) assert.ok(payload.person.last_name.length <= 120);
    if (payload.person.full_name !== undefined) assert.ok(payload.person.full_name.length <= 240);
    if (payload.person.title !== undefined) assert.ok(payload.person.title.length <= 200);
    if (payload.person.email !== undefined) {
      assert.match(payload.person.email, /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/);
      assert.ok(payload.person.email.length <= 240);
    }
    if (payload.person.linkedin_url !== undefined) {
      new URL(payload.person.linkedin_url);
      assert.ok(payload.person.linkedin_url.length <= 500);
    }
  }

  if (payload.company !== undefined) {
    assert.equal(typeof payload.company, 'object');
    for (const key of Object.keys(payload.company)) {
      assert.ok(ALLOWED_COMPANY_KEYS.has(key), `Unexpected company key: ${key}`);
    }
    assert.equal(typeof payload.company.name, 'string');
    assert.ok(payload.company.name.length >= 1 && payload.company.name.length <= 200);
    if (payload.company.domain !== undefined) assert.ok(payload.company.domain.length <= 200);
    if (payload.company.industry !== undefined) assert.ok(payload.company.industry.length <= 120);
    if (payload.company.linkedin_url !== undefined) {
      new URL(payload.company.linkedin_url);
      assert.ok(payload.company.linkedin_url.length <= 500);
    }
  }

  if (payload.note !== undefined) {
    assert.equal(typeof payload.note, 'string');
    assert.ok(payload.note.length <= 4000);
  }
}

function makeFakeElement({ text = '', attrs = {} } = {}) {
  return {
    textContent: text,
    innerText: text,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
  };
}

function makeFakeDoc({ title = '', url = '', selectors = {}, multiSelectors = {} } = {}) {
  return {
    title,
    URL: url,
    location: { href: url },
    querySelector(sel) {
      if (Object.prototype.hasOwnProperty.call(selectors, sel)) {
        return selectors[sel];
      }
      if (Object.prototype.hasOwnProperty.call(multiSelectors, sel) && multiSelectors[sel].length > 0) {
        return multiSelectors[sel][0];
      }
      return null;
    },
    querySelectorAll(sel) {
      if (Object.prototype.hasOwnProperty.call(multiSelectors, sel)) {
        return multiSelectors[sel];
      }
      if (Object.prototype.hasOwnProperty.call(selectors, sel) && selectors[sel]) {
        return [selectors[sel]];
      }
      return [];
    },
  };
}

function mockResponse({ status = 200, statusText = 'OK', json = null, contentType = 'application/json' } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: {
      get(name) {
        return name.toLowerCase() === 'content-type' ? contentType : null;
      },
    },
    async json() {
      return json;
    },
    async text() {
      return json === null ? '' : JSON.stringify(json);
    },
  };
}

describe('Browser Clipper DOM extractors', () => {
  it('extractLinkedInPerson extracts profile, headline, current company, email, and canonical URL', () => {
    const url = 'https://www.linkedin.com/in/maya-patel/?miniProfileUrn=urn%3Ali%3Afs_miniProfile%3A123';
    const doc = makeFakeDoc({
      title: 'Maya Patel - VP of Engineering - Acme Robotics | LinkedIn',
      url,
      selectors: {
        'h1.text-heading-xlarge': makeFakeElement({ text: 'Dr. Maya Patel, PhD' }),
        '.text-body-medium.break-words': makeFakeElement({ text: 'VP of Engineering at Acme Robotics' }),
        'button[aria-label^="Current company:"]': makeFakeElement({
          attrs: { 'aria-label': 'Current company: Acme Robotics. Click to skip to experience' },
        }),
        'a[href*="/company/"]': makeFakeElement({
          text: 'Acme Robotics',
          attrs: { href: '/company/acme-robotics/life/' },
        }),
        'a[href^="mailto:"]': makeFakeElement({
          text: 'maya@acmerobotics.io',
          attrs: { href: 'mailto:Maya@AcmeRobotics.io' },
        }),
        '.pv-about-section': makeFakeElement({
          text: 'Leading autonomous warehouse robotics and industrial fleet software.',
        }),
      },
    });

    const result = extractLinkedInPerson(doc, url);
    assertMatchesClipperSchema(result);
    assert.equal(result.source_kind, 'linkedin_person');
    assert.equal(result.auto_enrich, true);
    assert.deepEqual(result.person, {
      first_name: 'Maya',
      last_name: 'Patel',
      full_name: 'Dr. Maya Patel',
      email: 'maya@acmerobotics.io',
      title: 'VP of Engineering at Acme Robotics',
      linkedin_url: 'https://www.linkedin.com/in/maya-patel',
    });
    assert.deepEqual(result.company, {
      name: 'Acme Robotics',
      domain: 'acmerobotics.io',
      linkedin_url: 'https://www.linkedin.com/company/acme-robotics',
    });
    assert.match(result.note, /autonomous warehouse robotics/);
  });

  it('extractLinkedInPerson falls back cleanly to document title when DOM selectors are absent', () => {
    const url = 'https://www.linkedin.com/in/liam-chen/';
    const doc = makeFakeDoc({
      title: 'Liam Chen - Head of Partnerships - Orbit Cloud | LinkedIn',
      url,
    });

    const result = extractLinkedInPerson(doc, url);
    assertMatchesClipperSchema(result);
    assert.equal(result.person.first_name, 'Liam');
    assert.equal(result.person.last_name, 'Chen');
    assert.equal(result.person.title, 'Head of Partnerships');
    assert.equal(result.person.email, undefined);
    assert.equal(result.company.name, 'Orbit Cloud');
  });

  it('extractLinkedInCompany extracts name, website domain, industry, tagline, and canonical URL', () => {
    const url = 'https://www.linkedin.com/company/northstar-ai/about/?trk=public_profile';
    const doc = makeFakeDoc({
      title: 'Northstar AI: About | LinkedIn',
      url,
      selectors: {
        'h1.org-top-card-summary__title': makeFakeElement({ text: 'Northstar AI' }),
        '[data-test-id="about-us__industry"]': makeFakeElement({ text: 'Enterprise Software' }),
        'a[data-test-id="about-us__website"]': makeFakeElement({
          text: 'https://www.northstar.ai',
          attrs: { href: 'https://www.northstar.ai/?utm_source=linkedin' },
        }),
        '.org-top-card-summary__tagline': makeFakeElement({
          text: 'Operational analytics for distributed supply chains.',
        }),
      },
    });

    const result = extractLinkedInCompany(doc, url);
    assertMatchesClipperSchema(result);
    assert.equal(result.source_kind, 'linkedin_company');
    assert.equal(result.person, undefined);
    assert.deepEqual(result.company, {
      name: 'Northstar AI',
      domain: 'northstar.ai',
      industry: 'Enterprise Software',
      linkedin_url: 'https://www.linkedin.com/company/northstar-ai',
    });
    assert.equal(result.note, 'Operational analytics for distributed supply chains.');
  });

  it('extractGmailThread extracts sender, corporate company, subject, and snippet', () => {
    const url = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQXK12345';
    const doc = makeFakeDoc({
      title: 'Q3 Enterprise Renewal - rep@archwayai.com - Gmail',
      url,
      selectors: {
        'h2.hP': makeFakeElement({ text: 'Q3 Enterprise Renewal & Security Review' }),
        'span.gD[email]': makeFakeElement({
          text: 'Elena Vasquez',
          attrs: { email: 'elena.vasquez@helix-bio.com', name: 'Elena Vasquez' },
        }),
        '.a3s.aiL': makeFakeElement({
          text: 'Hi team, we completed SOC2 review and are ready to finalize 120 seats next Tuesday.',
        }),
      },
    });

    const result = extractGmailThread(doc, url);
    assertMatchesClipperSchema(result);
    assert.equal(result.source_kind, 'gmail_thread');
    assert.deepEqual(result.person, {
      first_name: 'Elena',
      last_name: 'Vasquez',
      full_name: 'Elena Vasquez',
      email: 'elena.vasquez@helix-bio.com',
    });
    assert.deepEqual(result.company, {
      name: 'Helix Bio',
      domain: 'helix-bio.com',
    });
    assert.match(result.note, /^Subject: Q3 Enterprise Renewal & Security Review/);
    assert.match(result.note, /finalize 120 seats/);
  });

  it('extractGmailThread does not fabricate a company from consumer webmail domains', () => {
    const url = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzConsumer';
    const doc = makeFakeDoc({
      title: 'Intro chat - Gmail',
      url,
      selectors: {
        'span.gD[email]': makeFakeElement({
          text: 'Sam Taylor',
          attrs: { email: 'sam.taylor@gmail.com', name: 'Sam Taylor' },
        }),
      },
    });

    const result = extractGmailThread(doc, url);
    assertMatchesClipperSchema(result);
    assert.equal(result.person.email, 'sam.taylor@gmail.com');
    assert.equal(result.company, undefined);
  });

  it('extractWebpageMetadata extracts JSON-LD Organization/Person, OpenGraph tags, and skips role inboxes', () => {
    const url = 'https://www.kestrel-data.io/about';
    const jsonLd = JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'Organization',
          name: 'Kestrel Data',
          industry: 'Data Infrastructure',
          sameAs: ['https://www.linkedin.com/company/kestrel-data/'],
        },
        {
          '@type': 'Person',
          name: 'Priya Nair',
          jobTitle: 'Co-Founder & CTO',
          sameAs: ['https://www.linkedin.com/in/priya-nair/'],
        },
      ],
    });

    const doc = makeFakeDoc({
      title: 'About — Kestrel Data',
      url,
      selectors: {
        'meta[property="og:site_name"]': makeFakeElement({ attrs: { content: 'Kestrel Data' } }),
        'meta[name="description"]': makeFakeElement({
          attrs: { content: 'Zero-copy analytical pipelines for modern engineering teams.' },
        }),
      },
      multiSelectors: {
        'script[type="application/ld+json"]': [
          makeFakeElement({ text: '{ invalid json' }),
          makeFakeElement({ text: jsonLd }),
        ],
        'a[href^="mailto:"]': [
          makeFakeElement({ attrs: { href: 'mailto:noreply@kestrel-data.io' } }),
          makeFakeElement({ attrs: { href: 'mailto:priya@kestrel-data.io' } }),
        ],
      },
    });

    const result = extractWebpageMetadata(doc, url);
    assertMatchesClipperSchema(result);
    assert.equal(result.source_kind, 'webpage');
    assert.deepEqual(result.company, {
      name: 'Kestrel Data',
      domain: 'kestrel-data.io',
      industry: 'Data Infrastructure',
      linkedin_url: 'https://www.linkedin.com/company/kestrel-data',
    });
    assert.deepEqual(result.person, {
      first_name: 'Priya',
      last_name: 'Nair',
      full_name: 'Priya Nair',
      email: 'priya@kestrel-data.io',
      title: 'Co-Founder & CTO',
      linkedin_url: 'https://www.linkedin.com/in/priya-nair',
    });
    assert.match(result.note, /Zero-copy analytical pipelines/);
  });

  it('detectPageContext routes each URL family to the right extractor and sanitizes edited payloads', () => {
    const liPerson = detectPageContext(
      makeFakeDoc({ title: 'Jordan Lee - CEO - Signal Labs | LinkedIn' }),
      'https://www.linkedin.com/in/jordan-lee',
    );
    assert.equal(liPerson.source_kind, 'linkedin_person');
    assertMatchesClipperSchema(liPerson);

    const liCompany = detectPageContext(
      makeFakeDoc({ title: 'Signal Labs | LinkedIn' }),
      'https://www.linkedin.com/company/signal-labs',
    );
    assert.equal(liCompany.source_kind, 'linkedin_company');
    assertMatchesClipperSchema(liCompany);

    const gmail = detectPageContext(
      makeFakeDoc({ title: 'Contract Redlines - Gmail' }),
      'https://mail.google.com/mail/u/0/#inbox/abc',
    );
    assert.equal(gmail.source_kind, 'gmail_thread');
    assertMatchesClipperSchema(gmail);

    const webpage = detectPageContext(
      makeFakeDoc({ title: 'Signal Labs — Revenue Telemetry' }),
      'https://signallabs.dev/pricing',
    );
    assert.equal(webpage.source_kind, 'webpage');
    assertMatchesClipperSchema(webpage);

    const sanitized = buildClipperPayload({
      source_url: 'https://signallabs.dev',
      source_kind: 'webpage',
      person: { full_name: 'Jordan Lee', email: 'not-an-email', linkedin_url: 'javascript:alert(1)', extra: 'strip' },
      company: { name: '   ', domain: 'signallabs.dev', extra: 'strip' },
      extra_top: 'strip',
    });
    assertMatchesClipperSchema(sanitized);
    assert.equal(sanitized.person.email, undefined);
    assert.equal(sanitized.person.linkedin_url, undefined);
    assert.equal(sanitized.company.name, 'Signallabs');
    assert.equal('extra_top' in sanitized, false);
  });
});

describe('ArchwayCrmExtensionClient', () => {
  it('sends auth, org, channel, and idempotency headers and calls clipper endpoints correctly', async () => {
    const calls = [];
    const client = new ArchwayCrmExtensionClient({
      baseUrl: 'https://crm.example.com///',
      bearerToken: 'tok_live_123',
      orgId: 'org_acme',
      fetch: async (url, init) => {
        calls.push({ url, init });
        if (url.includes('/v1/clipper/lookup')) {
          return mockResponse({
            json: {
              ok: true,
              found: true,
              person: { object_slug: 'person', record_id: '00000000-0000-4000-8000-000000000011', full_name: 'Maya Patel' },
              company: null,
              matches: [{ object_slug: 'person', record_id: '00000000-0000-4000-8000-000000000011' }],
            },
          });
        }
        if (url.endsWith('/v1/clipper/upsert')) {
          return mockResponse({ status: 201, json: { ok: true, person_id: '00000000-0000-4000-8000-000000000011', enriched: true } });
        }
        if (url.endsWith('/v1/agent/ask')) {
          return mockResponse({ json: { ok: true, answer_markdown: 'Deal is in Security Review.', proposed_actions: [] } });
        }
        if (url.endsWith('/v1/activities')) {
          return mockResponse({ status: 201, json: { ok: true, activity: { id: 'act_1' } } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    assert.equal(client.baseUrl, 'https://crm.example.com');

    const dup = await client.lookupDuplicate({ email: 'Maya@AcmeRobotics.io', domain: 'acmerobotics.io', query: 'Maya' });
    assert.equal(dup.found, true);
    assert.equal(dup.person.full_name, 'Maya Patel');
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].url, 'https://crm.example.com/v1/clipper/lookup?email=maya%40acmerobotics.io&domain=acmerobotics.io&q=Maya');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer tok_live_123');
    assert.equal(calls[0].init.headers['x-archway-org-id'], 'org_acme');
    assert.equal(calls[0].init.headers['x-archway-channel'], 'browser_extension');

    const clipped = await client.upsertClip(
      {
        source_url: 'https://www.linkedin.com/in/maya-patel',
        source_kind: 'linkedin_person',
        person: { full_name: 'Maya Patel', email: 'maya@acmerobotics.io' },
        auto_enrich: true,
      },
      { idempotencyKey: 'clip_idem_01' },
    );
    assert.equal(clipped.ok, true);
    assert.equal(calls[1].init.method, 'POST');
    assert.equal(calls[1].init.headers['Idempotency-Key'], 'clip_idem_01');
    assert.equal(calls[1].init.headers['Content-Type'], 'application/json');
    const clipBody = JSON.parse(calls[1].init.body);
    assertMatchesClipperSchema(clipBody);

    const askRes = await client.askQuick('What is the latest deal status?', {
      record_object_slug: 'person',
      record_id: '00000000-0000-4000-8000-000000000011',
    });
    assert.equal(askRes.answer_markdown, 'Deal is in Security Review.');
    const askBody = JSON.parse(calls[2].init.body);
    assert.deepEqual(askBody, {
      question: 'What is the latest deal status?',
      route_context: 'browser_extension_sidepanel',
      record_object_slug: 'person',
      record_id: '00000000-0000-4000-8000-000000000011',
      enable_tools: true,
      stream: false,
    });

    const noteRes = await client.logNote(
      'person',
      '00000000-0000-4000-8000-000000000011',
      'Confirmed security questionnaire sign-off',
      'Target signature date is Tuesday.',
    );
    assert.equal(noteRes.activity.id, 'act_1');
    const noteBody = JSON.parse(calls[3].init.body);
    assert.deepEqual(noteBody, {
      object_slug: 'person',
      record_id: '00000000-0000-4000-8000-000000000011',
      kind: 'note',
      summary: 'Confirmed security questionnaire sign-off',
      body_text: 'Target signature date is Tuesday.',
      visibility_level: 'workspace',
    });
  });

  it('short-circuits empty duplicate lookup and falls back to /v1/search/hybrid when /v1/clipper/lookup returns 404', async () => {
    const urls = [];
    const client = new ArchwayCrmExtensionClient({
      baseUrl: DEFAULT_BASE_URL,
      bearerToken: 'tok_test',
      fetch: async (url) => {
        urls.push(url);
        if (url.includes('/v1/clipper/lookup')) {
          return mockResponse({ status: 404, json: { ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } } });
        }
        return mockResponse({
          json: {
            ok: true,
            hits: [
              { object_slug: 'company', record_id: '00000000-0000-4000-8000-000000000022', title: 'Northstar AI', domain_norm: 'northstar.ai' },
            ],
          },
        });
      },
    });

    const emptyRes = await client.lookupDuplicate({});
    assert.equal(emptyRes.found, false);
    assert.equal(urls.length, 0);

    const fallbackRes = await client.lookupDuplicate({ domain: 'northstar.ai' });
    assert.equal(fallbackRes.found, true);
    assert.equal(fallbackRes.company.title, 'Northstar AI');
    assert.equal(urls.length, 2);
    assert.match(urls[0], /\/v1\/clipper\/lookup\?domain=northstar\.ai$/);
    assert.match(urls[1], /\/v1\/search\/hybrid$/);
  });

  it('throws structured ArchwayApiError on HTTP failures and network errors', async () => {
    const unauthorizedClient = new ArchwayCrmExtensionClient({
      baseUrl: DEFAULT_BASE_URL,
      bearerToken: 'bad_token',
      fetch: async () =>
        mockResponse({
          status: 401,
          statusText: 'Unauthorized',
          json: { ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid Bearer token' } },
        }),
    });

    await assert.rejects(
      () => unauthorizedClient.lookupDuplicate({ email: 'maya@acmerobotics.io' }),
      (err) => {
        assert.ok(err instanceof ArchwayApiError);
        assert.equal(err.status, 401);
        assert.equal(err.code, 'UNAUTHORIZED');
        assert.match(err.message, /Invalid Bearer token/);
        return true;
      },
    );

    const offlineClient = new ArchwayCrmExtensionClient({
      baseUrl: DEFAULT_BASE_URL,
      bearerToken: 'tok_123',
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });

    await assert.rejects(
      () => offlineClient.askQuick('Hello?'),
      (err) => {
        assert.ok(err instanceof ArchwayApiError);
        assert.equal(err.status, 0);
        assert.equal(err.code, 'NETWORK_ERROR');
        return true;
      },
    );

    const rel404Client = new ArchwayCrmExtensionClient({
      baseUrl: DEFAULT_BASE_URL,
      bearerToken: 'tok_123',
      fetch: async () => mockResponse({ status: 404, json: { ok: false, error: { code: 'NOT_FOUND', message: 'Missing' } } }),
    });
    assert.equal(await rel404Client.getRelationshipScore('person', '00000000-0000-4000-8000-000000000011'), null);
  });

  it('supports 4-audience LinkedIn origin_bucket selection and captureToRouter() (Wave Q)', async () => {
    const built = buildClipperPayload({
      source_url: 'https://www.linkedin.com/in/maya-patel/',
      source_kind: 'linkedin_person',
      origin_bucket: 'linkedin_post_engager',
      person: { full_name: 'Maya Patel', email: 'maya@northstar.io', title: 'VP Sales' },
      company: { name: 'Northstar', domain: 'northstar.io' },
    });
    assertMatchesClipperSchema(built);
    assert.equal(built.origin_bucket, 'linkedin_post_engager');

    let capturedRequest = null;
    const client = new ArchwayCrmExtensionClient({
      baseUrl: DEFAULT_BASE_URL,
      bearerToken: 'tok_q',
      fetch: async (url, init) => {
        capturedRequest = { url, method: init.method, body: JSON.parse(init.body) };
        return mockResponse({
          status: 201,
          json: {
            ok: true,
            origin_bucket: 'linkedin_dm',
            origin_locked: false,
            router: { motion_lane: 'HIGH', total_score: 89, promoted: false },
          },
        });
      },
    });
    const out = await client.captureToRouter({
      source_url: 'https://www.linkedin.com/in/maya-patel/',
      source_kind: 'linkedin_person',
      origin_bucket: 'linkedin_dm',
      person: { full_name: 'Maya Patel', email: 'maya@northstar.io', title: 'VP Sales' },
    });
    assert.equal(out.router.motion_lane, 'HIGH');
    assert.equal(capturedRequest.url, `${DEFAULT_BASE_URL}/v1/gtm/capture`);
    assert.equal(capturedRequest.body.origin_bucket, 'linkedin_dm');
  });
});

describe('dist/manifest.json bundle integrity', () => {
  it('builds a clean zero-dependency MV3 bundle with valid manifest and all referenced assets', () => {
    if (!existsSync(path.join(DIST_DIR, 'manifest.json'))) {
      buildExtension(EXTENSION_ROOT);
    }

    const validation = validateDistBundle(DIST_DIR);
    assert.equal(validation.ok, true, validation.errors.join('\n'));

    const manifest = validation.manifest;
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.version, '2.5.0');
    assert.deepEqual(manifest.permissions, ['activeTab', 'storage', 'sidePanel']);
    assert.deepEqual(manifest.host_permissions, ['https://api.crm.archwayai.com/*']);
    assert.deepEqual(manifest.optional_host_permissions, ['https://*/*', 'http://localhost/*']);
    assert.equal(manifest.action.default_popup, 'popup.html');
    assert.equal(manifest.side_panel.default_path, 'sidepanel.html');
    assert.equal(manifest.background.service_worker, 'background.js');
    assert.equal(manifest.background.type, 'module');

    for (const rel of ['manifest.json', 'popup.html', 'popup.js', 'sidepanel.html', 'sidepanel.js', 'background.js', 'styles.css', 'src/extractors.js', 'src/api-client.js']) {
      assert.equal(existsSync(path.join(DIST_DIR, rel)), true, `Missing dist file: ${rel}`);
    }

    // Ensure dev/test artifacts never leak into dist/
    assert.equal(existsSync(path.join(DIST_DIR, 'package.json')), false);
    assert.equal(existsSync(path.join(DIST_DIR, 'scripts')), false);
    assert.equal(existsSync(path.join(DIST_DIR, 'test')), false);

    // Ensure zero external CDN dependencies in CSS and HTML
    const css = readFileSync(path.join(DIST_DIR, 'styles.css'), 'utf8');
    assert.doesNotMatch(css, /https?:\/\//i);
    const popupHtml = readFileSync(path.join(DIST_DIR, 'popup.html'), 'utf8');
    const sidepanelHtml = readFileSync(path.join(DIST_DIR, 'sidepanel.html'), 'utf8');
    assert.doesNotMatch(popupHtml, /(?:src|href)=["'](?:https?:)?\/\/|\bon[a-z]+\s*=/i);
    assert.doesNotMatch(sidepanelHtml, /(?:src|href)=["'](?:https?:)?\/\/|\bon[a-z]+\s*=/i);
  });
});
