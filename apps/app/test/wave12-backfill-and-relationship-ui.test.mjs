import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();

const STUB_NEXT_NAV = 'stub:wave12b-next-navigation';
registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier === 'next/navigation') {
      return { url: STUB_NEXT_NAV, format: 'commonjs', shortCircuit: true };
    }
    return next(specifier, context);
  },
  load: (url, context, next) => {
    if (url === STUB_NEXT_NAV) {
      return {
        format: 'commonjs',
        source: `
          exports.useRouter = () => ({ push() {}, refresh() {}, replace() {}, back() {} });
          exports.usePathname = () => '/governance';
          exports.useSearchParams = () => new URLSearchParams('');
        `,
        shortCircuit: true,
      };
    }
    return next(url, context);
  },
});

const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { NextRequest } = require('next/server');

const {
  MailboxBackfillAndDiagnosticCard,
  loadInitialMailboxDiagnostics,
} = require('../src/components/MailboxBackfillAndDiagnosticCard.tsx');
const { RelationshipStrengthBadge, formatResponseRateBps } = require('../src/components/RelationshipStrengthBadge.tsx');
const { RelationshipHealthCard } = require('../src/components/RelationshipHealthCard.tsx');
const { GovernanceView, selectInlineDiagnosticMailboxes } = require('../src/components/GovernanceView.tsx');
const crmProxy = require('../src/app/api/crm/[...path]/route.ts');

describe('Wave 12B UI components & proxy routes', () => {
  it('renders MailboxBackfillAndDiagnosticCard window selector, progress bar, rate-limit countdown, and 4-step reply-routing checklist', () => {
    const futureRetry = new Date(Date.now() + 95_000).toISOString();
    const html = renderToStaticMarkup(
      createElement(MailboxBackfillAndDiagnosticCard, {
        mailboxId: '11111111-1111-4111-8111-111111111111',
        emailAddress: 'alice@acme.io',
        provider: 'gmail',
        deferLoad: true,
        initialBackfill: {
          id: '22222222-2222-4222-8222-222222222222',
          mailbox_id: '11111111-1111-4111-8111-111111111111',
          provider: 'gmail',
          status: 'queued',
          window_days: 180,
          max_messages: 5000,
          pages_processed: 4,
          messages_scanned: 320,
          messages_imported: 280,
          messages_deduped: 40,
          contacts_matched: 37,
          retry_after_at: futureRetry,
          last_error: 'Gmail rate limit (HTTP 429)',
          started_at: '2027-01-01T10:00:00.000Z',
          completed_at: null,
          updated_at: '2027-01-01T10:05:00.000Z',
        },
        initialRoutingStatus: {
          mailbox_id: '11111111-1111-4111-8111-111111111111',
          probe_id: '33333333-3333-4333-8333-333333333333',
          status: 'sent_awaiting_reply',
          mode: 'mailbox_sync_monitored',
          config_ok: true,
          signing_ok: false,
          outbound_ok: true,
          inbound_verified: false,
          remediation_steps: ['Configure MX records for inbound.yourdomain.com -> POST /v1/mail/inbound/reply.'],
        },
      }),
    );

    for (const label of ['30d', '90d', '180d', '1y', '2y']) {
      assert.match(html, new RegExp(`>${label}<`));
    }
    assert.match(html, /role="progressbar"/);
    assert.match(html, /320 scanned/);
    assert.match(html, /280 imported/);
    assert.match(html, /40 deduped/);
    assert.match(html, /37 contacts matched/);
    assert.match(html, /Pause/);
    assert.match(html, /Cancel/);
    assert.match(html, /Provider rate limit active/);
    assert.match(html, /Test Reply Routing/);
    assert.match(html, /1\. Credentials/);
    assert.match(html, /2\. Outbound Send/);
    assert.match(html, /3\. Reply-To \/ Monitor Mode/);
    assert.match(html, /4\. Inbound Match/);
    assert.match(html, /Copy steps/);
    assert.match(html, /inbound\.yourdomain\.com/);
  });

  it('surfaces mount-time fetch rejections, 200 { ok: false }, and invalid JSON via role="alert" instead of silently showing Not tested yet', async () => {
    const rejected = await loadInitialMailboxDiagnostics({
      mailboxId: 'mb-net-fail',
      loadBackfill: true,
      loadRouting: true,
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    assert.deepEqual(rejected.backfill, { ok: false, error: 'Failed to fetch' });
    assert.deepEqual(rejected.routing, { ok: false, error: 'Failed to fetch' });

    const rejectedHtml = renderToStaticMarkup(
      createElement(MailboxBackfillAndDiagnosticCard, {
        mailboxId: 'mb-net-fail',
        emailAddress: 'alice@acme.io',
        provider: 'gmail',
        deferLoad: true,
        initialBackfillError: rejected.backfill.error,
        initialRoutingError: rejected.routing.error,
      }),
    );
    const alertMatches = rejectedHtml.match(/<p role="alert"/g) ?? [];
    assert.equal(alertMatches.length, 2, 'both backfill and routing rejection alerts must render');
    assert.match(rejectedHtml, /role="alert"[^>]*>Failed to fetch<\/p>/);
    assert.match(rejectedHtml, /Status unavailable/);
    assert.doesNotMatch(rejectedHtml, /Not tested yet/);

    const okFalse = await loadInitialMailboxDiagnostics({
      mailboxId: 'mb-ok-false',
      loadBackfill: true,
      loadRouting: true,
      fetchImpl: async (url) => {
        const isBackfill = String(url).endsWith('/backfill');
        return new Response(
          JSON.stringify({
            ok: false,
            error: {
              code: 'BACKEND_DEGRADED',
              message: isBackfill ? 'Backfill query failed' : 'Routing probe query failed',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    assert.deepEqual(okFalse.backfill, { ok: false, error: 'Backfill query failed (HTTP 200)' });
    assert.deepEqual(okFalse.routing, { ok: false, error: 'Routing probe query failed (HTTP 200)' });

    const okFalseHtml = renderToStaticMarkup(
      createElement(MailboxBackfillAndDiagnosticCard, {
        mailboxId: 'mb-ok-false',
        emailAddress: 'alice@acme.io',
        provider: 'gmail',
        deferLoad: true,
        initialBackfillError: okFalse.backfill.error,
        initialRoutingError: okFalse.routing.error,
      }),
    );
    assert.match(okFalseHtml, /role="alert"[^>]*>Backfill query failed \(HTTP 200\)<\/p>/);
    assert.match(okFalseHtml, /role="alert"[^>]*>Routing probe query failed \(HTTP 200\)<\/p>/);

    const invalidJson = await loadInitialMailboxDiagnostics({
      mailboxId: 'mb-bad-json',
      loadBackfill: true,
      loadRouting: true,
      fetchImpl: async () => new Response('<html>502 Bad Gateway</html>', { status: 200 }),
    });
    assert.deepEqual(invalidJson.backfill, { ok: false, error: 'Could not load backfill status (HTTP 200)' });
    assert.deepEqual(invalidJson.routing, { ok: false, error: 'Could not load reply-routing status (HTTP 200)' });
  });

  it('mounts MailboxBackfillAndDiagnosticCard once in GovernanceView mailboxes section and excludes SidePanel-selected mailboxes from inline duplicates', () => {
    const html = renderToStaticMarkup(
      createElement(GovernanceView, {
        section: 'mailboxes',
        initialData: {
          ok: true,
          principals: [],
          integrations: {
            oauth: { providers: {} },
            bindings: [],
            mailboxes: [
              {
                id: 'mb-gov-1',
                email_address: 'founder@acme.io',
                provider: 'gmail',
                status: 'active',
                privacy_tier: 'subject_and_metadata',
              },
            ],
            calendars: [],
          },
        },
      }),
    );
    assert.equal(
      (html.match(/Historical backfill &amp; reply-routing check/g) ?? []).length,
      1,
      'must mount diagnostic card exactly once per active mailbox',
    );
    assert.match(html, /Test Reply Routing/);

    const mailboxes = [
      { id: 'mb-1', status: 'active', provider: 'gmail' },
      { id: 'mb-2', status: 'active', provider: 'm365' },
      { id: 'mb-3', status: 'active', provider: 'bcc' },
    ];
    assert.deepEqual(
      selectInlineDiagnosticMailboxes(mailboxes, new Set()).map((m) => m.id),
      ['mb-1', 'mb-2'],
    );
    assert.deepEqual(
      selectInlineDiagnosticMailboxes(mailboxes, new Set(['mb-1'])).map((m) => m.id),
      ['mb-2'],
      'selected SidePanel mailbox must not render a duplicate inline card',
    );
  });

  it('renders RelationshipStrengthBadge and RelationshipHealthCard for deal, person, and company with Wave 12B metrics', () => {
    assert.equal(formatResponseRateBps(7500), '75%');
    assert.equal(formatResponseRateBps(6667), '66.7%');
    assert.equal(formatResponseRateBps(null), '—');

    const badgeHtml = renderToStaticMarkup(
      createElement(RelationshipStrengthBadge, {
        objectSlug: 'deal',
        score: 84,
        tier: 'very_strong',
        trend: 'rising',
        touchCount: 14,
        lastInboundAt: '2027-01-01T11:00:00.000Z',
        lastOutboundAt: '2027-01-01T10:00:00.000Z',
        responseRateBps: 7500,
        showDetails: true,
      }),
    );
    assert.match(badgeHtml, /84\/100/);
    assert.match(badgeHtml, /Very Strong/i);
    assert.match(badgeHtml, /14 touches/);
    assert.match(badgeHtml, /Response 75%/);

    const nullBadge = renderToStaticMarkup(createElement(RelationshipStrengthBadge, { objectSlug: 'deal', score: null }));
    assert.match(nullBadge, /Score unavailable/);
    assert.doesNotMatch(nullBadge, /0\/100/);

    const dealCardHtml = renderToStaticMarkup(
      createElement(RelationshipHealthCard, {
        objectSlug: 'deal',
        recordId: 'deal-w12b-1',
        initialScore: {
          id: 'rel-deal-1',
          object_slug: 'deal',
          record_id: 'deal-w12b-1',
          score: 78,
          tier: 'strong',
          emails_sent: 4,
          emails_received: 3,
          meetings_count: 2,
          calls_count: 1,
          touch_count: 10,
          median_reply_hours: 1.5,
          response_rate_bps: 7500,
          last_interaction_at: '2027-01-01T11:00:00.000Z',
          last_inbound_at: '2027-01-01T11:00:00.000Z',
          last_outbound_at: '2027-01-01T09:00:00.000Z',
          strongest_actor_id: 'rep-alice',
          strongest_actor_score: 78,
          team_connections: [],
          trend: 'rising',
          computed_at: '2027-01-01T12:00:00.000Z',
        },
      }),
    );
    assert.match(dealCardHtml, /78\/100/);
    assert.match(dealCardHtml, /Response rate/);
    assert.match(dealCardHtml, /75%/);
    assert.match(dealCardHtml, /Last inbound/);
    assert.match(dealCardHtml, /Last outbound/);
  });

  it('proxies backfill and reply-routing routes cleanly with Cache-Control: no-store in preview and live upstream modes', async (t) => {
    const prevEnv = {
      ARCHWAY_PREVIEW_MODE: process.env.ARCHWAY_PREVIEW_MODE,
      CRM_API_URL: process.env.CRM_API_URL,
      ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL: process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL,
      ARCHWAY_CONSOLE_URL: process.env.ARCHWAY_CONSOLE_URL,
    };
    t.after(() => {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    process.env.ARCHWAY_PREVIEW_MODE = '1';
    delete process.env.CRM_API_URL;
    delete process.env.ARCHWAY_CONSOLE_URL;

    const getBackfillRes = await crmProxy.GET(
      new NextRequest('http://127.0.0.1:4200/api/crm/mailboxes/mb-1/backfill'),
      { params: Promise.resolve({ path: ['mailboxes', 'mb-1', 'backfill'] }) },
    );
    assert.equal(getBackfillRes.status, 200);
    assert.equal(getBackfillRes.headers.get('cache-control'), 'no-store');

    const startReq = new NextRequest('http://127.0.0.1:4200/api/crm/mailboxes/mb-1/backfill', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ window_days: 180 }),
    });
    const startRes = await crmProxy.POST(startReq, {
      params: Promise.resolve({ path: ['mailboxes', 'mb-1', 'backfill'] }),
    });
    assert.equal(startRes.status, 202);
    assert.equal(startRes.headers.get('cache-control'), 'no-store');
    const startJson = await startRes.json();
    assert.equal(startJson.ok, true);
    assert.equal(startJson.job.window_days, 180);

    const pauseReq = new NextRequest(
      `http://127.0.0.1:4200/api/crm/mailboxes/mb-1/backfill/${startJson.job.id}/pause`,
      { method: 'POST' },
    );
    const pauseRes = await crmProxy.POST(pauseReq, {
      params: Promise.resolve({ path: ['mailboxes', 'mb-1', 'backfill', startJson.job.id, 'pause'] }),
    });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.headers.get('cache-control'), 'no-store');
    assert.equal((await pauseRes.json()).job.status, 'paused');

    const statusRes = await crmProxy.GET(
      new NextRequest('http://127.0.0.1:4200/api/crm/mailboxes/mb-1/reply-routing-status'),
      { params: Promise.resolve({ path: ['mailboxes', 'mb-1', 'reply-routing-status'] }) },
    );
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.headers.get('cache-control'), 'no-store');

    const verifyReq = new NextRequest('http://127.0.0.1:4200/api/crm/mailboxes/mb-1/verify-reply-routing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const verifyRes = await crmProxy.POST(verifyReq, {
      params: Promise.resolve({ path: ['mailboxes', 'mb-1', 'verify-reply-routing'] }),
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.headers.get('cache-control'), 'no-store');
    const verifyJson = await verifyRes.json();
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.mode, 'mailbox_sync_monitored');
    assert.equal(verifyJson.outbound_ok, true);

    // Live upstream proxy mode MUST also stamp Cache-Control: no-store on all backfill & reply-probe endpoints
    delete process.env.ARCHWAY_PREVIEW_MODE;
    process.env.CRM_API_URL = 'http://127.0.0.1:4299';
    process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL = '1';
    t.mock.method(globalThis, 'fetch', async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const liveCases = [
      ['GET', ['mailboxes', 'mb-1', 'backfill']],
      ['POST', ['mailboxes', 'mb-1', 'backfill']],
      ['POST', ['mailboxes', 'mb-1', 'backfill', 'job-1', 'pause']],
      ['POST', ['mailboxes', 'mb-1', 'backfill', 'job-1', 'resume']],
      ['POST', ['mailboxes', 'mb-1', 'backfill', 'job-1', 'cancel']],
      ['POST', ['mailboxes', 'mb-1', 'verify-reply-routing']],
      ['GET', ['mailboxes', 'mb-1', 'reply-routing-status']],
    ];
    for (const [method, pathParts] of liveCases) {
      const req = new NextRequest(`http://127.0.0.1:3020/api/crm/${pathParts.join('/')}`, {
        method,
        ...(method === 'POST'
          ? { headers: { 'content-type': 'application/json' }, body: '{}' }
          : {}),
      });
      const res = await crmProxy[method](req, { params: Promise.resolve({ path: pathParts }) });
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('cache-control'),
        'no-store',
        `expected Cache-Control: no-store for live proxy ${method} /${pathParts.join('/')}`,
      );
    }
  });
});
