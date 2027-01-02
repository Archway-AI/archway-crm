import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { NextRequest } = require('next/server');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');

const proxyRoute = require('../src/app/api/crm/[...path]/route.ts');
const {
  FirstRunOnboardingChecklist,
  FIRST_RUN_ONBOARDING_DISMISSED_KEY,
  MCP_CONFIG_CLI_COMMAND,
  shouldShowFirstRunOnboarding,
} = require('../src/components/FirstRunOnboardingChecklist.tsx');
const {
  KeyboardShortcutsModal,
  KEYBOARD_SHORTCUT_GROUPS,
  shouldToggleShortcutsModalOnKeydown,
} = require('../src/components/KeyboardShortcutsModal.tsx');
const { crmSearch } = require('../src/components/crm-search.ts');

async function invokePreview(method, segments, body) {
  const prevApiUrl = process.env.CRM_API_URL;
  const prevPreview = process.env.ARCHWAY_PREVIEW_MODE;
  process.env.CRM_API_URL = '';
  process.env.ARCHWAY_PREVIEW_MODE = '1';
  try {
    const req = new NextRequest(`http://127.0.0.1:3020/api/crm/${segments.join('/')}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const handler = proxyRoute[method];
    return await handler(req, { params: Promise.resolve({ path: segments }) });
  } finally {
    if (prevApiUrl === undefined) delete process.env.CRM_API_URL;
    else process.env.CRM_API_URL = prevApiUrl;
    if (prevPreview === undefined) delete process.env.ARCHWAY_PREVIEW_MODE;
    else process.env.ARCHWAY_PREVIEW_MODE = prevPreview;
  }
}

describe('Wave 13B-1: proxy split, first-run onboarding checklist, and keyboard shortcuts modal', () => {
  it('keeps route.ts under 350 lines in release evidence and preserves preview simulator routes and no-store headers', async () => {
    const evidence = JSON.parse(readFileSync(path.join(REPO_ROOT, 'docs/RELEASE-EVIDENCE.json'), 'utf8'));
    const routeLines = evidence?.module_lines?.['route.ts'];
    assert.equal(typeof routeLines, 'number');
    assert.ok(routeLines > 0 && routeLines <= 350, `Expected route.ts <= 350 lines, got ${routeLines}`);

    const metaRes = await invokePreview('GET', ['metadata']);
    assert.equal(metaRes.status, 200);
    const metaJson = await metaRes.json();
    assert.equal(metaJson.ok, true);
    assert.equal(metaJson.previewMode, true);
    assert.ok(Array.isArray(metaJson.objects) && metaJson.objects.length > 0);

    const saasRes = await invokePreview('GET', ['analytics', 'saas-metrics']);
    assert.equal(saasRes.status, 200);
    assert.equal(saasRes.headers.get('cache-control'), 'no-store');
    const saasJson = await saasRes.json();
    assert.equal(saasJson.ok, true);
    assert.equal(saasJson.previewMode, true);
    assert.ok(saasJson.metrics);

    const mergesRes = await invokePreview('GET', ['records', 'merges']);
    assert.equal(mergesRes.status, 200);
    assert.equal(mergesRes.headers.get('cache-control'), 'no-store');
    const mergesJson = await mergesRes.json();
    assert.equal(mergesJson.ok, true);
    assert.equal(mergesJson.previewMode, true);
    assert.ok(Array.isArray(mergesJson.merges));

    const backfillRes = await invokePreview('GET', ['mailboxes', 'mb_demo', 'backfill']);
    assert.equal(backfillRes.status, 200);
    assert.equal(backfillRes.headers.get('cache-control'), 'no-store');
    const backfillJson = await backfillRes.json();
    assert.equal(backfillJson.ok, true);
    assert.equal(backfillJson.previewMode, true);
    assert.equal(backfillJson.job, null);
    assert.ok(Array.isArray(backfillJson.recent_jobs));

    const priceRes = await invokePreview('POST', ['quotes', 'price-preview'], {
      currency: 'USD',
      items: [{ sku_code: 'PRO-SEAT', quantity: 10, unit_price_cents: 4500 }],
    });
    assert.equal(priceRes.status, 200);
    const priceJson = await priceRes.json();
    assert.equal(priceJson.ok, true);
    assert.equal(priceJson.previewMode, true);

    const warrantsRes = await invokePreview('GET', ['warrants', 'pending']);
    assert.equal(warrantsRes.status, 200);
    assert.equal(warrantsRes.headers.get('cache-control'), 'no-store');
    const warrantsJson = await warrantsRes.json();
    assert.equal(warrantsJson.ok, true);
    assert.equal(warrantsJson.previewMode, true);

    const echoRes = await invokePreview('POST', ['unmatched', 'preview-probe'], { hello: 'world' });
    assert.equal(echoRes.status, 200);
    const echoJson = await echoRes.json();
    assert.equal(echoJson.ok, true);
    assert.equal(echoJson.previewMode, true);
    assert.deepEqual(echoJson.echo, { hello: 'world' });
  });

  it('preserves Cache-Control: no-store on live upstream proxy responses for sensitive endpoints', async (t) => {
    const prevApiUrl = process.env.CRM_API_URL;
    const prevPreview = process.env.ARCHWAY_PREVIEW_MODE;
    const prevLocal = process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL;
    process.env.CRM_API_URL = 'http://crm-api.internal:4201';
    delete process.env.ARCHWAY_PREVIEW_MODE;
    process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL = '1';

    t.mock.method(globalThis, 'fetch', async () =>
      new Response(JSON.stringify({ ok: true, metrics: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    try {
      for (const segments of [
        ['analytics', 'saas-metrics'],
        ['records', 'merges'],
        ['mailboxes', 'mb_1', 'backfill'],
        ['warrants', 'pending'],
      ]) {
        const req = new NextRequest(`http://127.0.0.1:3020/api/crm/${segments.join('/')}`, { method: 'GET' });
        const res = await proxyRoute.GET(req, { params: Promise.resolve({ path: segments }) });
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'no-store',
          `Expected Cache-Control: no-store for live /api/crm/${segments.join('/')}`,
        );
      }
    } finally {
      if (prevApiUrl === undefined) delete process.env.CRM_API_URL;
      else process.env.CRM_API_URL = prevApiUrl;
      if (prevPreview === undefined) delete process.env.ARCHWAY_PREVIEW_MODE;
      else process.env.ARCHWAY_PREVIEW_MODE = prevPreview;
      if (prevLocal === undefined) delete process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL;
      else process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL = prevLocal;
    }
  });

  it('shouldShowFirstRunOnboarding returns true only for genuinely empty, undismissed workspaces', () => {
    const emptyBriefing = {
      summary: {
        openDealsCount: 0,
        rottingDealsCount: 0,
        openTasksCount: 0,
        pendingDecisionsCount: 0,
      },
      pendingQuotes: [],
      agentProposals: [],
      rottingDeals: [],
      openTasks: [],
      recentActivities: [],
      upcomingBookings: [],
    };

    assert.equal(FIRST_RUN_ONBOARDING_DISMISSED_KEY, 'archway_crm_onboarding_dismissed_v1');
    assert.equal(shouldShowFirstRunOnboarding(emptyBriefing, false), true);
    assert.equal(shouldShowFirstRunOnboarding(emptyBriefing, true), false);
    assert.equal(shouldShowFirstRunOnboarding(null, false), false);
    assert.equal(shouldShowFirstRunOnboarding(undefined, false), false);

    assert.equal(
      shouldShowFirstRunOnboarding({ ...emptyBriefing, summary: { ...emptyBriefing.summary, openDealsCount: 1 } }, false),
      false,
    );
    assert.equal(
      shouldShowFirstRunOnboarding({ ...emptyBriefing, recentActivities: [{ id: 'a1' }] }, false),
      false,
    );
    assert.equal(
      shouldShowFirstRunOnboarding({ ...emptyBriefing, rottingDeals: [{ id: 'd1' }] }, false),
      false,
    );
    assert.equal(
      shouldShowFirstRunOnboarding({ ...emptyBriefing, openTasks: [{ id: 't1' }] }, false),
      false,
    );
    assert.equal(
      shouldShowFirstRunOnboarding({ ...emptyBriefing, pendingQuotes: [{ id: 'q1' }] }, false),
      false,
    );
    assert.equal(
      shouldShowFirstRunOnboarding({ ...emptyBriefing, agentProposals: [{ id: 'p1' }] }, false),
      false,
    );
  });

  it('FirstRunOnboardingChecklist renders 3 steps and gates sample reload strictly to previewMode=true', () => {
    const liveHtml = renderToStaticMarkup(createElement(FirstRunOnboardingChecklist, { previewMode: false }));
    assert.match(liveHtml, /1\. Import or create your pipeline/);
    assert.match(liveHtml, /2\. Connect a mailbox and test reply routing/);
    assert.match(liveHtml, /3\. Connect your AI agent over MCP/);
    assert.match(liveHtml, /href="\/directory\/company"/);
    assert.match(liveHtml, /href="\/pipeline"/);
    assert.match(liveHtml, /href="\/governance"/);
    assert.ok(liveHtml.includes(MCP_CONFIG_CLI_COMMAND));
    assert.match(liveHtml, /Copy command/);
    assert.match(liveHtml, /Dismiss checklist/);
    assert.doesNotMatch(liveHtml, /Reload sample workspace/);

    const defaultHtml = renderToStaticMarkup(createElement(FirstRunOnboardingChecklist, {}));
    assert.doesNotMatch(defaultHtml, /Reload sample workspace/);

    const previewHtml = renderToStaticMarkup(createElement(FirstRunOnboardingChecklist, { previewMode: true }));
    assert.match(previewHtml, /Reload sample workspace/);
  });

  it('shouldToggleShortcutsModalOnKeydown enforces typing, modifier, and open-modal guards', () => {
    // Toggles on ? when idle and no modal is open
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: '?', target: { tagName: 'BODY' } }, false, false), true);
    assert.equal(
      shouldToggleShortcutsModalOnKeydown({ key: '/', shiftKey: true, target: { tagName: 'DIV' } }, false, false),
      true,
    );

    // Toggles closed on ? when already open even though modalOpen is true
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: '?', target: { tagName: 'BUTTON' } }, true, true), true);

    // Closes on Escape only when open
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: 'Escape', target: { tagName: 'BUTTON' } }, true, true), true);
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: 'Escape', target: { tagName: 'BODY' } }, false, false), false);

    // Never opens when another modal dialog is open
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: '?', target: { tagName: 'BODY' } }, false, true), false);

    // Guards against modifier keys and key repeat
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: '?', metaKey: true }, false, false), false);
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: '?', ctrlKey: true }, false, false), false);
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: '?', altKey: true }, false, false), false);
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: '?', repeat: true }, false, false), false);

    // Guards against typing targets (input, textarea, select, contenteditable)
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: '?', target: { tagName: 'INPUT' } }, false, false), false);
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: '?', target: { tagName: 'TEXTAREA' } }, false, false), false);
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: '?', target: { tagName: 'SELECT' } }, false, false), false);
    assert.equal(
      shouldToggleShortcutsModalOnKeydown({ key: '?', target: { tagName: 'DIV', isContentEditable: true } }, false, false),
      false,
    );
    assert.equal(
      shouldToggleShortcutsModalOnKeydown(
        { key: '?', target: { tagName: 'DIV', getAttribute: (name) => (name === 'contenteditable' ? '' : null) } },
        false,
        false,
      ),
      false,
    );

    // Ignores unrelated keys
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: 'j', target: { tagName: 'BODY' } }, false, false), false);
    assert.equal(shouldToggleShortcutsModalOnKeydown({ key: '/', shiftKey: false, target: { tagName: 'BODY' } }, false, false), false);
  });

  it('KeyboardShortcutsModal renders accessible grouped sections in SSR and wires into Cmd+K search', async () => {
    assert.equal(renderToStaticMarkup(createElement(KeyboardShortcutsModal, { open: false, onClose: () => {} })), '');

    const html = renderToStaticMarkup(createElement(KeyboardShortcutsModal, { open: true, onClose: () => {} }));
    assert.match(html, /role="dialog"/);
    assert.match(html, /aria-modal="true"/);
    assert.match(html, /aria-labelledby="/);
    assert.match(html, /Keyboard shortcuts/);

    for (const group of KEYBOARD_SHORTCUT_GROUPS) {
      const escapedTitle = group.title.replace(/&/g, '&amp;');
      assert.ok(html.includes(escapedTitle), `Expected shortcut group "${group.title}" in modal`);
    }
    assert.match(html, /Command palette/);
    assert.match(html, /Next \/ previous row/);
    assert.match(html, /Toggle row selection/);
    assert.match(html, /Focus filter/);
    assert.match(html, /Move deal to previous \/ next stage/);
    assert.match(html, /Open Deal 360/);
    assert.match(html, /Submit note, email, or Ask prompt/);
    assert.match(html, /then T, I or P/);
    assert.match(html, /This list/);

    let opened = false;
    const search = crmSearch([], [], [], () => {}, () => {}, () => {
      opened = true;
    }, () => {});
    const hits = await search('hotkeys', new AbortController().signal);
    const shortcutItem = hits.find((row) => row.label === 'Keyboard shortcuts');
    assert.ok(shortcutItem, 'Expected "Keyboard shortcuts" action in Cmd+K search results');
    assert.equal(shortcutItem.hint, '?');
    shortcutItem.onSelect();
    assert.equal(opened, true);
  });
});
