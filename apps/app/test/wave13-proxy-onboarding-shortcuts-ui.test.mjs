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
  KeyboardShortcutsContent,
  KeyboardShortcutsModal,
  KEYBOARD_SHORTCUT_GROUPS,
  shouldToggleShortcutsModalOnKeydown,
} = require('../src/components/KeyboardShortcutsModal.tsx');
const {
  hasOpenModalDialog,
  isPrimarySubmitKeydown,
  shouldIgnoreDirectoryShortcutTarget,
} = require('../src/lib/power-user.ts');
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

  it('FirstRunOnboardingChecklist renders 3 steps with deep links and gates sample reload strictly to previewMode=true', () => {
    const liveHtml = renderToStaticMarkup(createElement(FirstRunOnboardingChecklist, { previewMode: false }));
    assert.match(liveHtml, /1\. Import or create your pipeline/);
    assert.match(liveHtml, /2\. Connect a mailbox and test reply routing/);
    assert.match(liveHtml, /3\. Connect your AI agent over MCP/);
    assert.match(liveHtml, /href="\/directory\/company\?task=import"/);
    assert.match(liveHtml, /href="\/pipeline"/);
    assert.match(liveHtml, /href="\/governance\?section=mailboxes"/);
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

  it('isPrimarySubmitKeydown accepts Cmd/Ctrl+Enter and rejects plain Enter, extra modifiers, repeats, and IME composition', () => {
    assert.equal(isPrimarySubmitKeydown({ key: 'Enter', metaKey: true }), true);
    assert.equal(isPrimarySubmitKeydown({ key: 'Enter', ctrlKey: true }), true);
    assert.equal(isPrimarySubmitKeydown({ key: 'Enter' }), false);
    assert.equal(isPrimarySubmitKeydown({ key: 'Enter', shiftKey: true }), false);
    assert.equal(isPrimarySubmitKeydown({ key: 'Enter', metaKey: true, shiftKey: true }), false);
    assert.equal(isPrimarySubmitKeydown({ key: 'Enter', ctrlKey: true, altKey: true }), false);
    assert.equal(isPrimarySubmitKeydown({ key: 'Enter', metaKey: true, repeat: true }), false);
    assert.equal(isPrimarySubmitKeydown({ key: 'Enter', metaKey: true, isComposing: true }), false);
    assert.equal(
      isPrimarySubmitKeydown({ key: 'Enter', ctrlKey: true, nativeEvent: { isComposing: true } }),
      false,
    );
    assert.equal(isPrimarySubmitKeydown({ key: 'k', metaKey: true }), false);
  });

  it('shouldIgnoreDirectoryShortcutTarget blocks typing targets and interactive controls but allows rows and table containers', () => {
    // Non-interactive targets allow directory shortcuts (/ and x)
    assert.equal(shouldIgnoreDirectoryShortcutTarget(null), false);
    assert.equal(shouldIgnoreDirectoryShortcutTarget({ tagName: 'BODY' }), false);
    assert.equal(shouldIgnoreDirectoryShortcutTarget({ tagName: 'DIV' }), false);
    assert.equal(shouldIgnoreDirectoryShortcutTarget({ tagName: 'TR' }), false);
    assert.equal(
      shouldIgnoreDirectoryShortcutTarget({ tagName: 'TD', closest: () => null }),
      false,
    );

    // Typing targets are blocked
    assert.equal(shouldIgnoreDirectoryShortcutTarget({ tagName: 'INPUT' }), true);
    assert.equal(shouldIgnoreDirectoryShortcutTarget({ tagName: 'TEXTAREA' }), true);
    assert.equal(shouldIgnoreDirectoryShortcutTarget({ tagName: 'SELECT' }), true);
    assert.equal(shouldIgnoreDirectoryShortcutTarget({ tagName: 'DIV', isContentEditable: true }), true);

    // Direct interactive controls (buttons, links, ARIA roles) are blocked
    assert.equal(shouldIgnoreDirectoryShortcutTarget({ tagName: 'BUTTON' }), true);
    assert.equal(shouldIgnoreDirectoryShortcutTarget({ tagName: 'A' }), true);
    assert.equal(
      shouldIgnoreDirectoryShortcutTarget({
        tagName: 'DIV',
        getAttribute: (name) => (name === 'role' ? 'button' : null),
      }),
      true,
    );
    assert.equal(
      shouldIgnoreDirectoryShortcutTarget({
        tagName: 'DIV',
        getAttribute: (name) => (name === 'role' ? 'combobox' : null),
      }),
      true,
    );
    assert.equal(
      shouldIgnoreDirectoryShortcutTarget({
        tagName: 'DIV',
        getAttribute: (name) => (name === 'role' ? 'menuitem' : null),
      }),
      true,
    );

    // Descendants inside interactive controls (e.g. SVG icon inside a button or span inside a link) are blocked
    assert.equal(
      shouldIgnoreDirectoryShortcutTarget({
        tagName: 'SVG',
        closest: (selector) => (selector.includes('button') ? { tagName: 'BUTTON' } : null),
      }),
      true,
    );
    assert.equal(
      shouldIgnoreDirectoryShortcutTarget({
        tagName: 'SPAN',
        closest: (selector) => (selector.includes('a,') ? { tagName: 'A' } : null),
      }),
      true,
    );
  });

  it('hasOpenModalDialog detects both aria-modal dialogs and Radix data-state="open" dialogs', () => {
    const prevDocument = globalThis.document;
    try {
      const seenSelectors = [];
      globalThis.document = {
        querySelector(selector) {
          seenSelectors.push(selector);
          return selector.includes('[role="dialog"][data-state="open"]') ? { role: 'dialog' } : null;
        },
      };
      assert.equal(hasOpenModalDialog(), true);
      assert.ok(seenSelectors[0]?.includes('[role="dialog"][aria-modal="true"]'));
      assert.ok(seenSelectors[0]?.includes('[role="dialog"][data-state="open"]'));
      assert.ok(seenSelectors[0]?.includes('[role="alertdialog"][data-state="open"]'));

      globalThis.document = {
        querySelector() {
          return null;
        },
      };
      assert.equal(hasOpenModalDialog(), false);
    } finally {
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
    }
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

  it('KeyboardShortcutsModal uses Radix Dialog with truthful Directory vs List Entries Grid groups and Cmd+K wiring', async () => {
    assert.deepEqual(
      KEYBOARD_SHORTCUT_GROUPS.map((group) => group.title),
      ['Global', 'Directory', 'List Entries Grid', 'Pipeline Board', 'Composers & Forms'],
    );

    const directoryGroup = KEYBOARD_SHORTCUT_GROUPS.find((group) => group.id === 'directory');
    const listGridGroup = KEYBOARD_SHORTCUT_GROUPS.find((group) => group.id === 'list-entries');
    assert.ok(directoryGroup && listGridGroup);

    const directoryKeys = directoryGroup.items.flatMap((item) => [...item.keys]);
    for (const expectedKey of ['j', 'k', 'Enter', 'o', 'x', '/', 'p', 'e', 'c']) {
      assert.ok(directoryKeys.includes(expectedKey), `Expected Directory shortcut key "${expectedKey}"`);
    }

    const listGridKeys = listGridGroup.items.flatMap((item) => [...item.keys]);
    for (const expectedKey of ['j', 'k', 'Arrows', 'o', 'Enter', 'Esc']) {
      assert.ok(listGridKeys.includes(expectedKey), `Expected List Entries Grid shortcut key "${expectedKey}"`);
    }
    for (const unsupportedKey of ['x', '/', 'p', 'e', 'c']) {
      assert.ok(
        !listGridKeys.includes(unsupportedKey),
        `List Entries Grid must not claim unsupported shortcut "${unsupportedKey}"`,
      );
    }

    // Radix Dialog portals only mount on the client, so SSR renders empty cleanly without hydration drift.
    assert.equal(renderToStaticMarkup(createElement(KeyboardShortcutsModal, { open: false, onClose: () => {} })), '');
    assert.equal(renderToStaticMarkup(createElement(KeyboardShortcutsModal, { open: true, onClose: () => {} })), '');

    const compactHtml = renderToStaticMarkup(createElement(KeyboardShortcutsContent, { more: false }));
    for (const group of KEYBOARD_SHORTCUT_GROUPS) {
      const escapedTitle = group.title.replace(/&/g, '&amp;');
      assert.ok(compactHtml.includes(escapedTitle), `Expected shortcut group "${group.title}" in modal body`);
    }
    assert.doesNotMatch(compactHtml, /Directory &amp; Lists/);
    assert.match(compactHtml, /Command palette/);
    assert.match(compactHtml, /Next \/ previous row/);
    assert.match(compactHtml, /Toggle row selection/);
    assert.match(compactHtml, /Focus filter/);
    assert.match(compactHtml, /Move across rows and cells/);
    assert.match(compactHtml, /Edit focused cell/);
    assert.match(compactHtml, /Cancel cell edit/);
    assert.match(compactHtml, /Move deal to previous \/ next stage/);
    assert.match(compactHtml, /Open Deal 360/);
    assert.match(compactHtml, /Submit note, email, or Ask prompt/);
    assert.match(compactHtml, /then T, I or P/);
    assert.match(compactHtml, /This list/);
    assert.doesNotMatch(compactHtml, /CRM settings/);

    const expandedHtml = renderToStaticMarkup(createElement(KeyboardShortcutsContent, { more: true }));
    assert.match(expandedHtml, /More navigation chords/);
    assert.match(expandedHtml, /CRM settings/);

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
