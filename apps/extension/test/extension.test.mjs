import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';

import {
  buildClipperPayload,
  detectPageContext,
  extractGmailThread,
  extractLinkedInCompany,
  extractLinkedInPerson,
  extractWebpageMetadata,
  normalizeDomain,
  pageHost,
} from '../src/extractors.js';
import {
  capturePageSnapshot,
  createSnapshotDocument,
  extractTabPageContext,
} from '../src/dom-snapshot.js';
import {
  ArchwayApiError,
  ArchwayCrmExtensionClient,
  DEFAULT_BASE_URL,
  describeClipResult,
} from '../src/api-client.js';
import { buildExtension, RUNTIME_FILES, validateDistBundle } from '../scripts/build.mjs';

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
    assert.equal(result.auto_enrich, false);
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

  it('offers the host of the page, not a word after an "@" in its address', () => {
    for (const [url, host] of [
      ['https://x.example/?u=bob@acme.com', 'x.example'],
      ['https://tiktok.com/@acme.co', 'tiktok.com'],
      ['https://www.x.example/#owner@acme.com', 'x.example'],
    ]) {
      assert.equal(pageHost(detectPageContext(makeFakeDoc({ url }), url)), host, url);
    }
  });

  it('normalizeDomain reads a typed address, an email or a URL', () => {
    for (const [typed, domain] of [
      ['bob@acme.com', 'acme.com'],
      ['mailto:bob@acme.com', 'acme.com'],
      ['tiktok.com/@acme.co', 'tiktok.com'],
      ['acme.com:8443/?u=bob@other.com', 'acme.com'],
      ['https://www.acme.com/@other.com', 'acme.com'],
    ]) {
      assert.equal(normalizeDomain(typed), domain, typed);
    }
  });

  it('a plain web page never sets the company domain, from its address or from an email on it', () => {
    const url = 'https://directory.example/organization/alpha';
    const doc = makeFakeDoc({
      title: 'Alpha Foods - Directory',
      url,
      multiSelectors: { 'a[href^="mailto:"]': [makeFakeElement({ attrs: { href: 'mailto:sam@beta-banking.example' } })] },
    });

    const result = detectPageContext(doc, url);
    assert.equal(result.company.domain, undefined);
    assert.equal(result.person.email, 'sam@beta-banking.example');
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

const ID = {
  person: '00000000-0000-4000-8000-000000000011',
  company: '00000000-0000-4000-8000-000000000022',
};

function toolValue(value) {
  return mockResponse({
    json: {
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value },
    },
  });
}

function toolRefusal(code, message = 'refused') {
  return mockResponse({
    json: {
      jsonrpc: '2.0',
      id: 1,
      result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message }) }] },
    },
  });
}

function mcpClient(tools, { calls = [], ...options } = {}) {
  const client = new ArchwayCrmExtensionClient({
    baseUrl: 'https://crm.example.com///',
    bearerToken: 'fake_test_key',
    orgId: 'org_acme',
    ...options,
    fetch: async (url, init) => {
      const rpc = init.body ? JSON.parse(init.body) : null;
      calls.push({ url, init, rpc, tool: rpc?.params?.name, args: rpc?.params?.arguments });
      const reply = tools[rpc?.params?.name];
      if (!reply) throw new Error(`Unexpected request: ${url} ${rpc?.params?.name}`);
      return reply(rpc.params.arguments);
    },
  });
  return { client, calls };
}

const FULL_CLIP = {
  source_url: 'https://www.linkedin.com/in/maya-patel',
  source_kind: 'linkedin_person',
  person: {
    first_name: 'Maya',
    last_name: 'Patel',
    full_name: 'Maya Patel',
    email: 'maya@acmerobotics.io',
    title: 'VP of Engineering',
    linkedin_url: 'https://www.linkedin.com/in/maya-patel',
  },
  company: {
    name: 'Acme Robotics',
    domain: 'acmerobotics.io',
    industry: 'Robotics',
    linkedin_url: 'https://www.linkedin.com/company/acme-robotics',
  },
  note: 'Met at the Austin summit.',
  auto_enrich: false,
};

/** What a server that stores only the core columns returns. */
const bareRecords = () =>
  toolValue({
    company: { id: ID.company, name: 'Acme Robotics', domain_norm: 'acmerobotics.io', industry: null, custom_fields: {} },
    person: { id: ID.person, first_name: 'Maya', last_name: 'Patel', custom_fields: {} },
  });
const loggedActivity = () => toolValue({ activity: { id: 'act_1' } });
const storedClip = (args, { companyName, personName } = {}) => {
  const custom_fields = { source_url: args.source_url, source_kind: args.source_kind };
  const [first_name, last_name] = personName ?? [args.person?.first_name, args.person?.last_name];
  return toolValue({
    company: args.company && {
      id: ID.company,
      name: companyName ?? args.company.name,
      domain_norm: args.company.domain,
      industry: args.company.industry,
      custom_fields: { ...custom_fields, linkedin_url: args.company.linkedin_url },
    },
    person: args.person && {
      id: ID.person,
      first_name,
      last_name,
      custom_fields: { ...custom_fields, linkedin_url: args.person.linkedin_url },
    },
    note: args.note ? { id: 'act_1' } : null,
  });
};

describe('ArchwayCrmExtensionClient saving', () => {
  it('sends every clip field, the note included, in one crm_clip_upsert call', async () => {
    const { client, calls } = mcpClient({ crm_clip_upsert: storedClip });

    await client.upsertClip(FULL_CLIP);

    assert.deepEqual(calls.map((c) => c.tool), ['crm_clip_upsert']);
    const [call] = calls;
    assert.equal(call.url, 'https://crm.example.com/v1/mcp');
    assert.equal(call.init.method, 'POST');
    assert.equal(call.rpc.method, 'tools/call');
    assert.equal(call.init.headers.Authorization, 'Bearer fake_test_key');
    assert.equal(call.init.headers['x-archway-org-id'], 'org_acme');
    assert.equal('Idempotency-Key' in call.init.headers, false);
    assert.deepEqual(call.args, FULL_CLIP);
  });

  it('never asks for enrichment, which is started in the CRM', async () => {
    const { client, calls } = mcpClient({ crm_clip_upsert: storedClip });

    for (const auto_enrich of [true, undefined]) await client.upsertClip({ ...FULL_CLIP, auto_enrich });

    assert.deepEqual(calls.map((c) => c.args.auto_enrich), [false, false]);
  });

  it('names what an older server did not store, the note included, and sends nothing else', async () => {
    const { client, calls } = mcpClient({ crm_clip_upsert: bareRecords, crm_log_activity: loggedActivity });

    const outcome = describeClipResult(await client.upsertClip(FULL_CLIP));

    assert.equal(outcome.complete, false);
    for (const part of ['company industry', 'company LinkedIn URL', 'contact LinkedIn URL', 'page address', 'source type', 'note']) {
      assert.match(outcome.detail, new RegExp(`Not stored:.*${part}`));
    }
    assert.deepEqual(calls.map((c) => c.tool), ['crm_clip_upsert']);
  });

  it('reports a full save when the server stored every field and the note', async () => {
    const { client } = mcpClient({ crm_clip_upsert: storedClip });

    const outcome = describeClipResult(await client.upsertClip(FULL_CLIP));

    assert.equal(outcome.complete, true);
    assert.equal(outcome.title, 'Saved to Archway CRM');
    assert.doesNotMatch(outcome.detail, /Not stored|kept/);
  });

  it('says which names the CRM kept', async () => {
    const { client } = mcpClient({
      crm_clip_upsert: (args) => storedClip(args, { companyName: 'Acme Inc', personName: ['Maya', 'Shah'] }),
    });

    const outcome = describeClipResult(await client.upsertClip(FULL_CLIP));

    assert.match(outcome.detail, /kept the name it had: Acme Inc, Maya Shah\./);
  });

  it('does not call a name kept when only its capitals differ', async () => {
    const { client } = mcpClient({
      crm_clip_upsert: (args) =>
        storedClip(args, { personName: [args.person.first_name.toUpperCase(), args.person.last_name.toUpperCase()] }),
    });

    const outcome = describeClipResult(await client.upsertClip(FULL_CLIP));

    assert.doesNotMatch(outcome.detail, /kept/);
  });

  it('warns of a partial save when a company with a note fails', async () => {
    const { client } = mcpClient({ crm_clip_upsert: () => toolRefusal('TOOL_ERROR', 'database unavailable') });
    const { person, ...companyOnly } = FULL_CLIP;

    await assert.rejects(() => client.upsertClip(companyOnly), /Part of this may have been saved.*database unavailable/s);
  });

  it('says in plain words that a clip the server does not accept saved nothing', async () => {
    const issues = [{ code: 'too_big', message: 'String must contain at most 200 character(s)', path: ['company', 'name'] }];
    const { client } = mcpClient({
      crm_clip_upsert: () => toolRefusal('TOOL_ERROR', JSON.stringify(issues, null, 2)),
    });

    await assert.rejects(() => client.upsertClip(FULL_CLIP), {
      code: 'INVALID_REQUEST',
      message: 'Nothing was saved. The CRM did not accept company name (String must contain at most 200 character(s)).',
    });
  });

  it('writes a refused field name as words', async () => {
    const issues = [{ message: 'Invalid url', path: ['person', 'linkedin_url'] }];
    const { client } = mcpClient({ crm_clip_upsert: () => toolRefusal('TOOL_ERROR', JSON.stringify(issues)) });

    await assert.rejects(() => client.upsertClip(FULL_CLIP), /did not accept person linkedin url \(Invalid url\)/);
  });

  it('says "no domain" only of a company it sent', async () => {
    const { client } = mcpClient({ crm_clip_upsert: storedClip });
    const { company, ...personOnly } = FULL_CLIP;

    assert.doesNotMatch(describeClipResult(await client.upsertClip(personOnly)).detail, /domain/);
  });

  for (const [name, reply, code, message] of [
    ['a key that does not name the tool', () => toolRefusal('TOOL_NOT_ALLOWED'), 'TOOL_NOT_ALLOWED', /does not name crm_clip_upsert.*Nothing was saved/s],
    ['a key in shadow mode', () => toolRefusal('SHADOW_MODE_ONLY'), 'SHADOW_MODE_ONLY', /shadow mode.*Nothing was saved/s],
    ['a JSON-RPC error', () => mockResponse({ json: { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } } }), 'MCP_ERROR', /Method not found/],
    ['a tool error', () => toolRefusal('TOOL_ERROR', 'database unavailable'), 'TOOL_ERROR', /may have been saved.*database unavailable/s],
    ['a reply with no records', () => toolValue({ company: null, person: null }), 'BAD_RESPONSE', /may have been saved/],
    ['a reply that is not MCP', () => mockResponse({ json: { ok: true } }), 'BAD_RESPONSE', /may have been saved/],
    ['a server failure', () => mockResponse({ status: 502, json: null }), 'HTTP_502', /may have been saved/],
    ['a lost connection', () => { throw new TypeError('fetch failed'); }, 'NETWORK_ERROR', /may have been saved/],
    ['a paused key', () => mockResponse({ status: 403, json: { ok: false, error: { code: 'AGENT_PAUSED', message: 'Agent is paused' } } }), 'AGENT_PAUSED', /^Agent is paused$/],
  ]) {
    it(`throws after one attempt on ${name}`, async () => {
      const { client, calls } = mcpClient({ crm_clip_upsert: reply });

      await assert.rejects(
        () => client.upsertClip(FULL_CLIP),
        (err) => {
          assert.ok(err instanceof ArchwayApiError);
          assert.equal(err.code, code);
          assert.match(err.message, message);
          return true;
        },
      );
      assert.equal(calls.length, 1);
    });
  }

  it('sends nothing when the clip has neither a person nor a company', async () => {
    const { client, calls } = mcpClient({});

    await assert.rejects(() => client.upsertClip({ source_url: 'https://example.com/' }), /Nothing to save/);
    assert.equal(calls.length, 0);
  });
});

describe('ArchwayCrmExtensionClient lookup, ask, and notes', () => {
  it('looks up with crm_hybrid_search and reads the hits', async () => {
    const { client, calls } = mcpClient({
      crm_hybrid_search: () =>
        toolValue({ hits: [{ object_slug: 'company', record_id: ID.company, title: 'Northstar AI' }] }),
    });

    assert.equal((await client.lookupDuplicate({})).found, false);
    assert.equal(calls.length, 0);

    const found = await client.lookupDuplicate({ domain: 'Northstar.ai' });
    assert.equal(found.found, true);
    assert.equal(found.company.title, 'Northstar AI');
    assert.equal(found.person, null);
    assert.deepEqual(calls[0].args, { query: 'northstar.ai', object_slugs: ['person', 'company'], limit: 10 });
  });

  it('asks with crm_ask_revenue_agent and logs notes with crm_log_activity', async () => {
    const { client, calls } = mcpClient({
      crm_ask_revenue_agent: () => toolValue({ answer_markdown: 'Deal is in Security Review.' }),
      crm_log_activity: loggedActivity,
    });

    const answer = await client.askQuick('What is the latest deal status?', {
      record_object_slug: 'person',
      record_id: ID.person,
    });
    assert.equal(answer.answer_markdown, 'Deal is in Security Review.');
    assert.deepEqual(calls[0].args, {
      question: 'What is the latest deal status?',
      route_context: 'browser_extension_sidepanel',
      record_object_slug: 'person',
      record_id: ID.person,
    });

    const logged = await client.logNote('person', ID.person, 'Signed off', 'Target date is Tuesday.');
    assert.equal(logged.activity.id, 'act_1');
    assert.deepEqual(calls[1].args, {
      object_slug: 'person',
      record_id: ID.person,
      kind: 'note',
      summary: 'Signed off',
      body_text: 'Target date is Tuesday.',
      visibility_level: 'workspace',
    });
  });

  it('keeps HTTP errors, network errors, and relationship endpoint path accurate', async () => {
    const requestedUrls = [];
    const answering = (reply) =>
      new ArchwayCrmExtensionClient({
        baseUrl: DEFAULT_BASE_URL,
        bearerToken: 'fake_test_key',
        fetch: async (url) => {
          requestedUrls.push(String(url));
          return reply();
        },
      });
    const error = (status, code) => mockResponse({ status, json: { ok: false, error: { code, message: code } } });

    await assert.rejects(
      () => answering(() => error(401, 'UNAUTHORIZED')).lookupDuplicate({ email: 'maya@acmerobotics.io' }),
      { code: 'UNAUTHORIZED', status: 401 },
    );
    await assert.rejects(
      () => answering(() => { throw new TypeError('fetch failed'); }).askQuick('Hello?'),
      { code: 'NETWORK_ERROR', status: 0 },
    );
    assert.equal(await answering(() => error(404, 'NOT_FOUND')).getRelationshipScore('person', ID.person), null);
    const score = await answering(() =>
      mockResponse({ json: { ok: true, relationship: { score: 82, tier: 'very_strong' } } }),
    ).getRelationshipScore('person', ID.person);
    assert.deepEqual(score, { score: 82, tier: 'very_strong' });
    assert.equal(
      requestedUrls.at(-1),
      `${DEFAULT_BASE_URL}/v1/objects/person/records/${ID.person}/relationship`,
    );
  });

  it('uses configured baseUrl origin instead of hardcoded hosted URL when source_url is absent', async () => {
    const empty = buildClipperPayload({ source_kind: 'webpage' });
    assert.equal(empty.source_url, '');

    const { client, calls } = mcpClient(
      { crm_clip_upsert: storedClip },
      { baseUrl: 'https://crm.selfhosted.example/api' },
    );
    await client.upsertClip({
      source_url: '',
      source_kind: 'webpage',
      person: { full_name: 'Maya Patel', email: 'maya@acmerobotics.io' },
    });
    assert.equal(calls[0].args.source_url, 'https://crm.selfhosted.example/');
  });

  it('extractTabPageContext runs self-contained capturePageSnapshot via chrome.scripting.executeScript', async () => {
    const vm = await import('node:vm');
    const url = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQXK999';
    const pageDoc = makeFakeDoc({
      title: 'Renewal Quote - rep@acme.io - Gmail',
      url,
      selectors: {
        'h2.hP': makeFakeElement({ text: 'Annual Renewal Pricing' }),
        'span.gD[email]': makeFakeElement({
          text: 'Elena Vasquez',
          attrs: { email: 'elena@helix-bio.com', name: 'Elena Vasquez' },
        }),
        '.a3s.aiL': makeFakeElement({ text: 'Ready to sign 120 seats on Friday.' }),
      },
    });

    const scriptCalls = [];
    const scriptingApi = {
      async executeScript(details) {
        scriptCalls.push(details);
        // Execute serialized function in a fresh VM realm to prove it has zero module closures.
        const fnSource = `(${details.func.toString()})()`;
        const result = vm.runInNewContext(fnSource, {
          document: pageDoc,
          location: { href: url },
        });
        return [{ result }];
      },
    };

    const ctx = await extractTabPageContext(
      { id: 42, url, title: 'Renewal Quote - rep@acme.io - Gmail' },
      scriptingApi,
    );
    assert.equal(scriptCalls.length, 1);
    assert.deepEqual(scriptCalls[0].target, { tabId: 42 });
    assert.equal(scriptCalls[0].func, capturePageSnapshot);
    assertMatchesClipperSchema(ctx);
    assert.equal(ctx.source_kind, 'gmail_thread');
    assert.equal(ctx.person.email, 'elena@helix-bio.com');
    assert.equal(ctx.company.domain, 'helix-bio.com');
    assert.match(ctx.note, /Annual Renewal Pricing/);
    assert.match(ctx.note, /120 seats on Friday/);

    const restricted = await extractTabPageContext({ id: 7, url: 'chrome://extensions/', title: 'Extensions' }, scriptingApi);
    assert.equal(restricted, null);
    assert.equal(scriptCalls.length, 1);

    const fallback = await extractTabPageContext(
      { id: 99, url: 'https://www.linkedin.com/in/liam-chen/', title: 'Liam Chen - CTO - Orbit Cloud | LinkedIn' },
      {
        async executeScript() {
          throw new Error('Cannot access contents of url');
        },
      },
    );
    assert.equal(fallback.source_kind, 'linkedin_person');
    assert.equal(fallback.person.first_name, 'Liam');
    assert.equal(fallback.company.name, 'Orbit Cloud');

    const rebuilt = createSnapshotDocument({ title: 'Test', url: 'https://example.com/' });
    assert.equal(rebuilt.title, 'Test');
    assert.equal(rebuilt.querySelector('h1'), null);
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

  it('exposes newsletter_sub and demo_or_early_access choices in popup and sidepanel HTML', () => {
    const popupHtml = readFileSync(path.join(EXTENSION_ROOT, 'popup.html'), 'utf8');
    const sidepanelHtml = readFileSync(path.join(EXTENSION_ROOT, 'sidepanel.html'), 'utf8');

    for (const [label, html] of [
      ['popup.html', popupHtml],
      ['sidepanel.html', sidepanelHtml],
    ]) {
      const selector = label === 'popup.html' ? 'origin-bucket-group' : 'sp-bucket-group';
      assert.equal(html.split('id="' + selector + '"').length, 2, label + ' must have a single source picker');
      const values = label === 'popup.html' ? /<option value="([^"]+)"/g : /data-bucket="([^"]+)"/g;
      const buckets = [...html.matchAll(values)].map((m) => m[1]);
      assert.ok(buckets.includes('newsletter_sub'), `${label} must include newsletter_sub choice`);
      assert.ok(buckets.includes('demo_or_early_access'), `${label} must include demo_or_early_access choice`);
      for (const bucket of buckets) {
        const built = buildClipperPayload({
          source_url: 'https://example.com/demo',
          source_kind: 'webpage',
          origin_bucket: bucket,
          person: { full_name: 'Alex Rivera', email: 'alex@example.com' },
        });
        assertMatchesClipperSchema(built);
        assert.equal(built.origin_bucket, bucket, `${label} capture bucket ${bucket} must pass clipper validation`);
      }
    }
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
    assert.equal(manifest.version, '2.7.0');
    assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'storage', 'sidePanel']);
    assert.deepEqual(manifest.host_permissions, ['https://api.crm.archwayai.com/*']);
    assert.deepEqual(manifest.optional_host_permissions, [
      'https://*/*',
      'http://localhost/*',
      'http://127.0.0.1/*',
    ]);
    assert.equal(manifest.action.default_popup, 'popup.html');
    assert.equal(manifest.side_panel.default_path, 'sidepanel.html');
    assert.equal(manifest.background.service_worker, 'background.js');
    assert.equal(manifest.background.type, 'module');

    for (const size of ['16', '32', '48', '128']) {
      assert.equal(manifest.icons[size], `icons/icon-${size}.png`);
      assert.equal(manifest.action.default_icon[size], `icons/icon-${size}.png`);
      const pngBytes = readFileSync(path.join(DIST_DIR, `icons/icon-${size}.png`));
      assert.deepEqual([...pngBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    }

    for (const rel of [
      'manifest.json',
      'popup.html',
      'popup.js',
      'sidepanel.html',
      'sidepanel.js',
      'background.js',
      'styles.css',
      'src/extractors.js',
      'src/dom-snapshot.js',
      'src/api-client.js',
    ]) {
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

  it('packages a standards-compliant release ZIP archive with valid PK headers and all runtime files', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'archway-ext-zip-'));
    try {
      execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: EXTENSION_ROOT, stdio: 'pipe' });
      execFileSync(process.execPath, ['scripts/package-zip.mjs'], { cwd: EXTENSION_ROOT, stdio: 'pipe' });

      const defaultZipPath = path.join(DIST_DIR, 'archway-crm-clipper-v2.7.0.zip');
      assert.equal(existsSync(defaultZipPath), true, 'Expected release ZIP in apps/extension/dist/');

      const tmpZipPath = path.join(tmpDir, 'archway-crm-clipper-v2.7.0.zip');
      execFileSync(process.execPath, ['scripts/package-zip.mjs', '--out', tmpZipPath], {
        cwd: EXTENSION_ROOT,
        stdio: 'pipe',
      });

      const zip = readFileSync(tmpZipPath);
      assert.equal(statSync(defaultZipPath).size, zip.length, 'Default dist ZIP must match deterministic size');
      assert.equal(zip.readUInt32LE(0), 0x04034b50, 'ZIP must start with PK local file header signature');

      let eocdOffset = -1;
      for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i -= 1) {
        if (zip.readUInt32LE(i) === 0x06054b50) {
          eocdOffset = i;
          break;
        }
      }
      assert.ok(eocdOffset >= 0, 'ZIP must contain an End of Central Directory record');

      const totalEntries = zip.readUInt16LE(eocdOffset + 10);
      const cdSize = zip.readUInt32LE(eocdOffset + 12);
      const cdOffset = zip.readUInt32LE(eocdOffset + 16);
      assert.equal(totalEntries, RUNTIME_FILES.length);
      assert.equal(cdOffset + cdSize, eocdOffset);

      const extracted = new Map();
      let cursor = cdOffset;
      for (let i = 0; i < totalEntries; i += 1) {
        assert.equal(zip.readUInt32LE(cursor), 0x02014b50, 'Central directory entry must have PK0102 signature');
        const method = zip.readUInt16LE(cursor + 10);
        const expectedCrc = zip.readUInt32LE(cursor + 16);
        const compressedSize = zip.readUInt32LE(cursor + 20);
        const uncompressedSize = zip.readUInt32LE(cursor + 24);
        const nameLen = zip.readUInt16LE(cursor + 28);
        const extraLen = zip.readUInt16LE(cursor + 30);
        const commentLen = zip.readUInt16LE(cursor + 32);
        const localOffset = zip.readUInt32LE(cursor + 42);
        const entryName = zip.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
        cursor += 46 + nameLen + extraLen + commentLen;

        assert.equal(zip.readUInt32LE(localOffset), 0x04034b50, `Local header missing for ${entryName}`);
        const localNameLen = zip.readUInt16LE(localOffset + 26);
        const localExtraLen = zip.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + localNameLen + localExtraLen;
        const payload = zip.subarray(dataStart, dataStart + compressedSize);
        const content = method === 0 ? payload : method === 8 ? inflateRawSync(payload) : null;
        assert.ok(content !== null, `Unsupported compression method ${method} for ${entryName}`);
        assert.equal(content.length, uncompressedSize, `Uncompressed length mismatch for ${entryName}`);
        assert.equal(crc32(content) >>> 0, expectedCrc, `CRC-32 mismatch for ${entryName}`);
        extracted.set(entryName, content);
      }

      assert.deepEqual([...extracted.keys()], [...RUNTIME_FILES]);

      const zippedManifest = JSON.parse(extracted.get('manifest.json').toString('utf8'));
      assert.equal(zippedManifest.manifest_version, 3);
      assert.equal(zippedManifest.version, '2.7.0');
      assert.equal(extracted.has('package.json'), false);
      assert.equal(extracted.has('archway-crm-clipper-v2.7.0.zip'), false);

      for (const size of ['16', '32', '48', '128']) {
        const iconBuf = extracted.get(`icons/icon-${size}.png`);
        assert.ok(iconBuf, `Missing icon-${size}.png inside ZIP`);
        assert.deepEqual([...iconBuf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
