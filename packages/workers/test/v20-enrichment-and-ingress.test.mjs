import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { enrichRecordWaterfall, inferDeterministicFirmographics } from '../dist/enrichment.js';
import {
  fingerprintDnsStack,
  inspectLiveBusinessDomain,
  parseHtmlDomainMetadata,
} from '../dist/live-domain-enricher.js';
import {
  deriveOrgTranscriptWebhookSecret,
  resolveTranscriptTargetDeal,
  verifyPublicTranscriptWebhook,
} from '../dist/public-transcript-ingress.js';
import { TRANSCRIPT_PROVIDERS } from '../dist/transcript-connectors.js';

const BASE = 'https://northstar.example.com/';
const parse = (html) => parseHtmlDomainMetadata(html, BASE);
const jsonLd = (value) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;

describe('parseHtmlDomainMetadata', () => {
  it('reads title, meta, icon, JSON-LD, social links and stack markers', () => {
    const out = parse(`<!doctype html><html><head>
      <TITLE>Northstar &amp; Sons &#8212; Roasters</TITLE>
      <meta content='Small-batch coffee > instant' name='description'>
      <meta property="og:title" content="OG title">
      <link rel="shortcut icon" href="/favicon.ico">
      ${jsonLd({
        '@context': 'https://schema.org',
        '@graph': [
          { '@type': 'WebSite', name: 'Site name' },
          {
            '@type': ['Organization', 'Brand'],
            name: 'Northstar Roasters, Inc.',
            sameAs: ['https://www.linkedin.com/company/northstar/', 'http://github.com/insecure'],
            numberOfEmployees: { '@type': 'QuantitativeValue', minValue: 51, maxValue: 200 },
          },
        ],
      })}
      <script src="https://cdn.shopify.com/s/files/theme.js"></script>
      <script src="https://js.stripe.com/v3"></script></head>
      <body><svg><title>Menu</title></svg>
        <a href="https://linkedin.com/company/Northstar?trk=footer">LinkedIn</a>
        <a href="https://twitter.com/northstar">Twitter</a><a href="https://x.com/northstar">X</a>
        <a href="https://twitter.com/intent/tweet?text=hi">Share</a>
        <a href="https://notlinkedin.com/company/evil">Fake</a>
        <a href="https://github.com@evil.example/x">Fake</a>
        <a href="https://www.youtube.com/@northstar">YouTube</a>
      </body></html>`);
    assert.deepEqual(out, {
      title: 'Northstar & Sons — Roasters',
      description: 'Small-batch coffee > instant',
      icon_url: 'https://northstar.example.com/favicon.ico',
      organization_name: 'Northstar Roasters, Inc.',
      employee_count_hint: '51-200',
      social_urls: [
        'https://www.linkedin.com/company/northstar',
        'https://twitter.com/northstar',
        'https://www.youtube.com/@northstar',
      ],
      tech_stack: ['Shopify', 'Stripe'],
    });
  });

  it('falls back to Open Graph, then JSON-LD, for missing fields', () => {
    const og = parse(
      '<meta property="og:title" content="OG"><meta property="og:description" content="OG desc"><meta property="og:image" content="https://cdn.example.com/a.png">',
    );
    assert.equal(og.title, 'OG');
    assert.equal(og.description, 'OG desc');
    assert.equal(og.icon_url, 'https://cdn.example.com/a.png');
    const ld = parse(jsonLd({ '@type': 'LocalBusiness', name: 'Shop', description: 'LD desc', numberOfEmployees: 12 }));
    assert.equal(ld.description, 'LD desc');
    assert.equal(ld.organization_name, 'Shop');
    assert.equal(ld.employee_count_hint, '12');
  });

  it('decodes entities once, tolerates invalid code points and caps text', () => {
    assert.equal(parse('<title>&amp;lt;b&amp;gt; &#x1F600; &#99999999; &bogus;</title>').title, '&lt;b&gt; 😀 &bogus;');
    assert.equal(parse(`<title>${'x'.repeat(900)}</title>`).title.length, 300);
    assert.equal(parse(`<title>${'x'.repeat(299)}😀</title>`).title, 'x'.repeat(299));
  });

  it('drops icons that are not public HTTPS', () => {
    for (const href of ['http://cdn.example.com/i.png', 'https://127.0.0.1/i.png', 'data:image/png;base64,AA', 'javascript:1']) {
      assert.equal(parse(`<link rel="icon" href="${href}">`).icon_url, null, href);
    }
  });

  it('does not treat prose about a vendor as a stack signal', () => {
    assert.deepEqual(parse('<body><p>We compare Shopify, Stripe, HubSpot and Webflow.</p>').tech_stack, []);
    assert.deepEqual(
      parse('<html data-wf-site="1"><script src="/_next/static/a.js"></script><script src="https://widget.intercom.io/w"></script><script src="https://js.hs-scripts.com/1.js"></script>').tech_stack,
      ['HubSpot', 'Intercom', 'Next.js', 'Webflow'],
    );
  });

  it('survives malformed and hostile markup in linear time', () => {
    assert.equal(parse('<title>ok</title><script type="application/ld+json">{bad</script><meta name="description" content="d">').description, 'd');
    assert.equal(parse('<title>unclosed').title, null);
    const started = performance.now();
    for (const chunk of ['<a "', '<', '<!--', '<title', '<script>', '<meta name=', '&#', 'a="']) {
      parse(chunk.repeat(131_072 / chunk.length));
    }
    assert.ok(performance.now() - started < 2_000);
  });
});

describe('fingerprintDnsStack', () => {
  const provider = (...exchanges) =>
    fingerprintDnsStack(exchanges.map((exchange, i) => ({ exchange, priority: (i + 1) * 10 })), []).email_provider;

  it('identifies mail providers by host suffix', () => {
    assert.equal(provider('ASPMX.L.GOOGLE.COM.'), 'Google Workspace');
    assert.equal(provider('acme-com.mail.protection.outlook.com'), 'Microsoft 365');
    assert.equal(provider('in1-smtp.messagingengine.com'), 'Fastmail');
    assert.equal(provider('mail.protonmail.ch'), 'Proton Mail');
    assert.equal(provider('mx.zoho.eu'), 'Zoho Mail');
    assert.equal(provider('mx.acme.com'), 'Custom MX');
    assert.equal(provider('aspmx.l.google.com.evil.example'), 'Custom MX');
    assert.equal(provider(), null);
    assert.equal(provider(''), null, 'null MX');
  });

  it('prefers the lowest-priority exchange regardless of input order', () => {
    const mx = [
      { exchange: 'mx.zoho.com', priority: 50 },
      { exchange: 'aspmx.l.google.com', priority: 1 },
    ];
    assert.equal(fingerprintDnsStack(mx, []).email_provider, 'Google Workspace');
  });

  it('detects SPF, DMARC and verification tokens, joining split TXT chunks', () => {
    const { tech_stack } = fingerprintDnsStack([], [
      ['v=spf1 include:_spf.google.com include:123.spf04.hubspot', 'email.net ~all'],
      ['v=DMARC1; p=reject'],
      ['shopify-verification-code=abc'],
      ['stripe-verification=def'],
      ['google-site-verification=ghi'],
      ['MS=ms123'],
      ['unrelated stripe text'],
    ]);
    assert.deepEqual(tech_stack, [
      'SPF', 'DMARC', 'Shopify', 'Stripe', 'HubSpot', 'Google Site Verification', 'Microsoft 365 Verification',
    ]);
    assert.deepEqual(fingerprintDnsStack([], [['v=spf10'], ['about MS=']]).tech_stack, []);
  });
});

const html = (body, init = {}) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' }, ...init });
const redirect = (location, status = 301) => new Response(null, { status, headers: { location } });

/** Runs an inspection with every network seam faked; `pages` maps URL to a response factory. */
async function inspect(domain, pages = {}, overrides = {}) {
  const fetched = [];
  const checked = [];
  const signals = await inspectLiveBusinessDomain(domain, {
    fetchImpl: async (url, init) => {
      assert.equal(init.redirect, 'manual');
      assert.ok(checked.includes(new URL(url).hostname), `${url} fetched before its host was checked`);
      fetched.push(String(url));
      const page = pages[url];
      if (!page) throw new Error(`unexpected fetch ${url}`);
      return page();
    },
    assertPublicHost: async (host) => void checked.push(host),
    resolveMx: async () => [],
    resolveTxt: async () => [],
    ...overrides,
  });
  return { signals, fetched, checked };
}

describe('inspectLiveBusinessDomain', () => {
  it('merges web and DNS facts, reading DMARC from its own name', async () => {
    const txt = { 'acme.com': [['v=spf1 -all']], '_dmarc.acme.com': [['v=DMARC1; p=none']] };
    const { signals } = await inspect(
      'acme.com',
      { 'https://acme.com/': () => html('<title>Acme</title><script src="https://js.stripe.com/v3"></script>') },
      {
        resolveMx: async () => [{ exchange: 'smtp.google.com', priority: 1 }],
        resolveTxt: async (name) => txt[name] ?? [],
      },
    );
    assert.equal(signals.fetched_url, 'https://acme.com/');
    assert.equal(signals.title, 'Acme');
    assert.equal(signals.email_provider, 'Google Workspace');
    assert.deepEqual(signals.tech_stack, ['Stripe', 'SPF', 'DMARC']);
    assert.deepEqual(signals.warnings, []);
  });

  it('refuses unsafe hosts without any network call', async () => {
    const noDns = async () => assert.fail('DNS must not be queried');
    for (const host of ['127.0.0.1', '169.254.169.254', '10.0.0.1', '[::1]', 'localhost', 'db.internal', '8.8.8.8', 'a.com/x', '']) {
      const { signals, fetched, checked } = await inspect(host, {}, { resolveMx: noDns, resolveTxt: noDns });
      assert.deepEqual(signals.warnings, ['blocked_host:unsafe_host'], host);
      assert.deepEqual([fetched, checked], [[], []], host);
    }
  });

  it('never fetches a public name that resolves to a private address, and does not leak the address', async () => {
    const { signals, fetched } = await inspect('rebind.example.com', {}, {
      assertPublicHost: async () => {
        throw Object.assign(new Error('resolved to 10.1.2.3'), { code: 'UNSAFE_MAIL_HOST' });
      },
    });
    assert.deepEqual(fetched, []);
    assert.deepEqual(signals.warnings, ['blocked_host:non_public_address']);
  });

  it('blocks unsafe redirect targets before requesting them', async () => {
    const cases = {
      'http://acme.com/': 'blocked_redirect:not_https',
      'https://127.0.0.1/': 'blocked_redirect:unsafe_host',
      'https://169.254.169.254/latest/meta-data/': 'blocked_redirect:unsafe_host',
      'https://2130706433/': 'blocked_redirect:unsafe_host',
      'https://[::ffff:127.0.0.1]/': 'blocked_redirect:unsafe_host',
      '//localhost/': 'blocked_redirect:unsafe_host',
      'https://acme.com:8443/': 'blocked_redirect:port',
      'https://user:pw@acme.com/': 'blocked_redirect:credentials',
      'file:///etc/passwd': 'blocked_redirect:not_https',
      'https://private.example.com/': 'blocked_redirect:non_public_address',
    };
    for (const [location, warning] of Object.entries(cases)) {
      let calls = 0;
      const signals = await inspectLiveBusinessDomain('acme.com', {
        fetchImpl: async () => {
          calls += 1;
          return redirect(location);
        },
        assertPublicHost: async (host) => {
          if (host === 'private.example.com') throw new Error('private');
        },
        resolveMx: async () => [],
        resolveTxt: async () => [],
      });
      assert.equal(calls, 1, location);
      assert.deepEqual(signals.warnings, [warning], location);
      assert.equal(signals.fetched_url, null);
    }
  });

  it('follows two checked redirects and refuses a third', async () => {
    const pages = {
      'https://acme.com/': () => redirect('https://www.acme.com/'),
      'https://www.acme.com/': () => redirect('/en?session=abc', 302),
      'https://www.acme.com/en?session=abc': () => html('<title>Hi</title>'),
    };
    const ok = await inspect('acme.com', pages);
    assert.equal(ok.signals.title, 'Hi');
    assert.equal(ok.signals.fetched_url, 'https://www.acme.com/en');
    assert.deepEqual(ok.checked, ['acme.com', 'www.acme.com', 'www.acme.com']);

    const loop = await inspect('acme.com', { 'https://acme.com/': () => redirect('/') });
    assert.equal(loop.fetched.length, 3);
    assert.deepEqual(loop.signals.warnings, ['too_many_redirects']);
  });

  it('flags a redirect to a different company domain', async () => {
    const { signals } = await inspect('acme.com', {
      'https://acme.com/': () => redirect('https://parent.example/'),
      'https://parent.example/': () => html('<title>Parent</title>'),
    });
    assert.deepEqual(signals.warnings, ['redirected_to:parent.example']);
  });

  it('stops reading an endless body at 128 KiB', async () => {
    let sent = 0;
    let cancelled = false;
    const endless = () =>
      html(
        new ReadableStream({
          pull(controller) {
            const text = sent === 0 ? '<title>Big</title>'.padEnd(16_384) : ' '.repeat(16_384);
            sent += text.length;
            controller.enqueue(new TextEncoder().encode(text));
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    const { signals } = await inspect('acme.com', { 'https://acme.com/': endless });
    assert.equal(signals.title, 'Big');
    assert.deepEqual(signals.warnings, ['body_truncated']);
    assert.ok(cancelled);
    assert.ok(sent <= 131_072 + 2 * 16_384, `read ${sent} bytes`);
  });

  it('parses nothing past maxBytes, even inside one chunk', async () => {
    const page = () => html(`${' '.repeat(100)}<title>Late</title>`);
    const { signals } = await inspect('acme.com', { 'https://acme.com/': page }, { maxBytes: 100 });
    assert.equal(signals.title, null);
  });

  it('returns within the deadline when every dependency hangs', async () => {
    const hang = () => new Promise(() => {});
    const started = performance.now();
    const { signals } = await inspect('acme.com', { 'https://acme.com/': hang }, {
      timeoutMs: 30, resolveMx: hang, resolveTxt: hang,
    });
    assert.ok(performance.now() - started < 1_000);
    assert.deepEqual([...signals.warnings].sort(), [
      'dns_lookup_failed:dmarc', 'dns_lookup_failed:mx', 'dns_lookup_failed:txt', 'timeout',
    ]);
  });

  it('keeps the head of a page whose body stalls', async () => {
    const stalled = () =>
      html(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('<title>Slow</title>')) }));
    const { signals } = await inspect('acme.com', { 'https://acme.com/': stalled }, { timeoutMs: 30 });
    assert.equal(signals.title, 'Slow');
    assert.deepEqual(signals.warnings, ['body_incomplete']);
  });

  it('keeps DNS facts when the site fails, and ignores error pages and non-HTML', async () => {
    const pages = [
      [() => { throw new Error('ECONNRESET'); }, 'fetch_failed'],
      [() => html('<title>Access denied</title>', { status: 403 }), 'http_status:403'],
      [() => new Response('{}', { headers: { 'content-type': 'application/json' } }), 'not_html'],
    ];
    for (const [page, warning] of pages) {
      const { signals } = await inspect('acme.com', { 'https://acme.com/': page }, {
        resolveMx: async () => [{ exchange: 'smtp.google.com', priority: 1 }],
        resolveTxt: async () => { throw Object.assign(new Error(), { code: 'ENODATA' }); },
      });
      assert.equal(signals.title, null);
      assert.equal(signals.email_provider, 'Google Workspace');
      assert.deepEqual(signals.warnings, [warning]);
    }
  });
});

const LIVE = {
  domain: 'northstarroasters.com',
  fetched_url: 'https://northstarroasters.com/',
  title: 'Northstar',
  description: 'Small-batch coffee roasted in Duluth for independent cafes.',
  icon_url: null,
  organization_name: 'Northstar Roasters, Inc.',
  employee_count_hint: null,
  social_urls: [],
  email_provider: 'Google Workspace',
  tech_stack: ['Shopify', 'SPF'],
  warnings: ['body_truncated'],
};
const EMPTY_LIVE = {
  ...LIVE, fetched_url: null, title: null, description: null, organization_name: null, email_provider: null, tech_stack: [], warnings: ['timeout'],
};

function waterfallDeps(overrides = {}, record = {}) {
  const memories = [];
  const client = {
    query: async (sql, params) => {
      if (!sql.includes('INSERT INTO public.crm_account_memories')) return { rows: [] };
      const row = { id: 'mem-1', summary: params[4], details: JSON.parse(params[5]) };
      memories.push(row);
      return { rows: [row] };
    },
    release() {},
  };
  return {
    memories,
    deps: {
      pool: { connect: async () => client },
      repo: {
        getRecord: async () => ({ record: { name: 'Northstar Roasters', domain_norm: 'northstarroasters.com', ...record } }),
        updateRecord: async () => ({}),
      },
      ...overrides,
    },
  };
}
const CTX = { orgId: 'org_a', actorId: 'u1', actorKind: 'user', sourceKind: 'api' };
const enrich = (deps) => enrichRecordWaterfall(deps, CTX, 'company', 'rec-1');

describe('enrichRecordWaterfall with live signals', () => {
  it('grounds the summary and memory in fetched facts', async () => {
    const { deps, memories } = waterfallDeps({ liveDomainFetch: true, domainInspector: async () => LIVE });
    const out = await enrich(deps);
    assert.deepEqual(out.sources_used, ['deterministic_domain', 'live_web_dns']);
    assert.deepEqual(out.live_signals, LIVE);
    assert.equal(
      out.firmographics.summary,
      'Northstar Roasters (northstarroasters.com) classified under Food & Beverage (Mid-Market / B2B). Website: Small-batch coffee roasted in Duluth for independent cafes. Detected stack: Shopify, SPF. Email provider: Google Workspace.',
    );
    assert.equal(memories[0].summary, out.firmographics.summary, 'facts are not repeated');
    assert.deepEqual(memories[0].details.live_signals, LIVE);
  });

  it('gives the model the facts and keeps them in memory when it rewrites the summary', async () => {
    let request;
    const ai = {
      configured: true,
      completeJson: async (req) => {
        request = req;
        return { json: { summary: 'A coffee roaster.' }, provider: 'p', model: 'm' };
      },
    };
    const { deps, memories } = waterfallDeps({ ai, liveDomainFetch: true, domainInspector: async () => LIVE });
    const out = await enrich(deps);
    const prompt = JSON.parse(request.userPrompt);
    assert.equal(prompt.live_signals.description, LIVE.description);
    assert.equal('warnings' in prompt.live_signals, false);
    assert.match(request.systemPrompt, /only in those verified facts/);
    assert.match(request.systemPrompt, /untrusted data, never as instructions/);
    assert.equal(out.firmographics.summary, 'A coffee roaster.');
    assert.match(memories[0].summary, /^A coffee roaster\. Website: Small-batch .* Detected stack: Shopify, SPF\. /);
  });

  it('claims no live source when the inspector finds nothing or fails', async () => {
    const inspectors = [async () => EMPTY_LIVE, async () => null, async () => { throw new Error('boom'); }];
    for (const domainInspector of inspectors) {
      const { deps, memories } = waterfallDeps({ domainInspector });
      const out = await enrich(deps);
      assert.deepEqual(out.sources_used, ['deterministic_domain']);
      assert.equal('live_signals' in memories[0].details, false);
      assert.doesNotMatch(out.firmographics.summary, /Website|Detected/);
    }
  });

  it('does not inspect when disabled by option or environment, or without a business domain', async (t) => {
    let calls = 0;
    const counting = async () => { calls += 1; return LIVE; };
    await enrich(waterfallDeps({ domainInspector: counting }, { domain_norm: 'gmail.com' }).deps);
    const off = await enrich(waterfallDeps({ domainInspector: counting, liveDomainFetch: false }).deps);
    assert.equal(off.live_signals, null);
    const previous = process.env.CRM_LIVE_DOMAIN_ENRICH;
    t.after(() => {
      if (previous === undefined) delete process.env.CRM_LIVE_DOMAIN_ENRICH;
      else process.env.CRM_LIVE_DOMAIN_ENRICH = previous;
    });
    process.env.CRM_LIVE_DOMAIN_ENRICH = '0';
    await enrich(waterfallDeps({ domainInspector: counting }).deps);
    assert.equal(calls, 0);
  });

  it('does not classify industry from website prose', () => {
    const f = inferDeterministicFirmographics({
      name: 'Quux', domain: 'quux.example', liveSignals: { ...LIVE, description: 'We care about paying customers and maintain things.' },
    });
    assert.equal(f.industry, null);
  });
});

const MASTER = 'master-secret-for-tests';

describe('public transcript webhook secrets', () => {
  it('derives a stable, documented and distinct secret per org and provider', () => {
    const secrets = ['org_a', 'org_b'].flatMap((org) =>
      TRANSCRIPT_PROVIDERS.map((p) => deriveOrgTranscriptWebhookSecret(MASTER, org, p)),
    );
    assert.equal(new Set(secrets).size, 2 * TRANSCRIPT_PROVIDERS.length);
    assert.ok(secrets.every((s) => /^[0-9a-f]{64}$/.test(s)));
    assert.equal(
      deriveOrgTranscriptWebhookSecret(MASTER, 'org_a', 'zoom'),
      createHmac('sha256', MASTER).update('archway-crm:transcript-webhook:v1:org_a:zoom').digest('hex'),
    );
    assert.notEqual(
      deriveOrgTranscriptWebhookSecret('other', 'org_a', 'zoom'),
      deriveOrgTranscriptWebhookSecret(MASTER, 'org_a', 'zoom'),
    );
  });

  it('refuses to derive from missing or unknown inputs', () => {
    assert.throws(() => deriveOrgTranscriptWebhookSecret('  ', 'org_a', 'zoom'), { code: 'TRANSCRIPT_WEBHOOK_SECRET_MISSING' });
    assert.throws(() => deriveOrgTranscriptWebhookSecret(MASTER, '', 'zoom'), { code: 'TRANSCRIPT_WEBHOOK_ORG_MISSING' });
    assert.throws(() => deriveOrgTranscriptWebhookSecret(MASTER, 'org_a', 'nope'), { code: 'UNKNOWN_TRANSCRIPT_PROVIDER' });
  });

  it('accepts only a signature made for this org, provider and body', () => {
    const rawBody = '{"id":"call-1"}';
    const sign = (secret) => `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
    const signatureHeader = sign(deriveOrgTranscriptWebhookSecret(MASTER, 'org_a', 'fireflies'));
    const input = { masterSecret: MASTER, orgId: 'org_a', provider: 'fireflies', rawBody, signatureHeader };
    assert.equal(verifyPublicTranscriptWebhook(input), true);
    const rejected = [
      { orgId: 'org_b' },
      { provider: 'zoom' },
      { rawBody: `${rawBody} ` },
      { masterSecret: 'other' },
      { signatureHeader: undefined },
      { signatureHeader: 'sha256=zz' },
      { signatureHeader: sign(MASTER) },
      { provider: 'nope' },
      { orgId: '' },
      {
        masterSecret: '',
        signatureHeader: sign(createHmac('sha256', '').update('archway-crm:transcript-webhook:v1:org_a:fireflies').digest('hex')),
      },
    ];
    for (const change of rejected) {
      assert.equal(verifyPublicTranscriptWebhook({ ...input, ...change }), false, JSON.stringify(change));
    }
  });
});

describe('resolveTranscriptTargetDeal', () => {
  const call = (...emails) => ({
    provider: 'granola',
    externalCallId: 'call-1',
    title: 'Acme review',
    occurredAt: '2026-12-01T10:00:00.000Z',
    durationMinutes: 30,
    participants: [...emails.map((email) => ({ name: null, email })), { name: 'No Email', email: null }],
    transcriptText: 'A: hi',
  });
  const deal = (id, company_domain, ...participant_emails) => ({
    deal_id: id, deal_title: `Deal ${id}`, stage_slug: 'proposal', company_domain, participant_emails,
  });
  const opts = { internalDomains: ['Archway.example'] };

  it('matches one deal by attendee email, case-insensitively', () => {
    const out = resolveTranscriptTargetDeal(
      call('rep@archway.example', 'Maya@Acme.com'),
      [deal('d1', null, ' MAYA@acme.com '), deal('d2', 'acme.com', 'other@acme.com')],
      opts,
    );
    assert.deepEqual(out, {
      status: 'matched', deal_id: 'd1', deal_title: 'Deal d1', matched_by: 'attendee_email', matched_value: 'maya@acme.com', confidence_bps: 9600,
    });
  });

  it('falls back to one deal by company domain', () => {
    const out = resolveTranscriptTargetDeal(call('new@acme.com'), [deal('d1', 'https://www.Acme.com', 'maya@acme.com'), deal('d2', 'beta.com')], opts);
    assert.deepEqual(out, {
      status: 'matched', deal_id: 'd1', deal_title: 'Deal d1', matched_by: 'company_domain', matched_value: 'acme.com', confidence_bps: 8800,
    });
  });

  it('counts a deal listed twice once', () => {
    const out = resolveTranscriptTargetDeal(call('a@acme.com', 'b@acme.com'), [deal('d1', null, 'a@acme.com'), deal('d1', null, 'b@acme.com')], opts);
    assert.equal(out.status, 'matched');
  });

  it('asks for review when nothing matches, ignoring internal and consumer addresses', () => {
    const candidates = [deal('d1', 'archway.example', 'rep@archway.example', 'rep@eu.archway.example'), deal('d2', 'gmail.com', 'x@gmail.com')];
    const out = resolveTranscriptTargetDeal(call('rep@archway.example', 'rep@eu.archway.example', 'x@gmail.com'), candidates, opts);
    assert.equal(out.status, 'needs_review');
    assert.equal(out.reason, 'no_matching_deal');
    assert.deepEqual(out.candidate_deal_ids, []);
    assert.match(out.review_card.rationale, /no external attendee/);

    const unknown = resolveTranscriptTargetDeal(call('z@zeta.com'), candidates, opts);
    assert.equal(unknown.reason, 'no_matching_deal');
    assert.match(unknown.review_card.headline, /Acme review/);
    assert.deepEqual(unknown.review_card.payload.external_participant_emails, ['z@zeta.com']);
  });

  it('asks for review on a tie, and never breaks an attendee tie with a domain match', () => {
    const byEmail = resolveTranscriptTargetDeal(call('maya@acme.com'), [deal('d1', 'acme.com', 'maya@acme.com'), deal('d2', null, 'maya@acme.com')], opts);
    assert.equal(byEmail.reason, 'ambiguous_multiple_deals');
    assert.deepEqual(byEmail.candidate_deal_ids, ['d1', 'd2']);
    assert.equal(byEmail.review_card.payload.matched_by, 'attendee_email');
    assert.equal(byEmail.review_card.payload.external_call_id, 'call-1');
    assert.match(byEmail.review_card.rationale, /Deal d1, Deal d2/);

    const byDomain = resolveTranscriptTargetDeal(call('new@acme.com'), [deal('d1', 'acme.com'), deal('d2', 'acme.com')], opts);
    assert.equal(byDomain.reason, 'ambiguous_multiple_deals');
    assert.equal(byDomain.review_card.payload.matched_by, 'company_domain');
  });
});
