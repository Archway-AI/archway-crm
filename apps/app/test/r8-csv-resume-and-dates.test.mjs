import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { registerAppTsxLoader } from './_tsx-loader.mjs';
import {
  autoMapCsvHeaders,
  buildNormalizedCsv,
  computeCsvOperationFingerprint,
  computeCsvTextSha256,
  findMatchingIncompleteImport,
  parseMigrationDryRunPlan,
  parsePreviewCsv,
  readPersistedCsvImportOperations,
  removePersistedCsvImportOperation,
  shouldBlockNewCreateOnlyImport,
  upsertPersistedCsvImportOperation,
} from '../src/lib/csv-import.ts';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { CsvImportWizardDialog } = require('../src/components/CsvImportWizardDialog.tsx');

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function depsChanged(prev, next) {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function flattenText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flattenText).join('');
  if (typeof node === 'object' && node.props) return flattenText(node.props.children);
  return '';
}

function findElements(tree, predicate, out = []) {
  if (tree == null || typeof tree !== 'object') return out;
  if (Array.isArray(tree)) {
    for (const child of tree) findElements(child, predicate, out);
    return out;
  }
  if (predicate(tree)) out.push(tree);
  if (tree.props) {
    if (tree.props.children !== undefined) findElements(tree.props.children, predicate, out);
    if (tree.props.actions !== undefined) findElements(tree.props.actions, predicate, out);
    if (tree.props.menu !== undefined) findElements(tree.props.menu, predicate, out);
  }
  return out;
}

/**
 * Minimal stateful React 19 hook runner for exercising CsvImportWizardDialog clicks,
 * refs, state transitions, and useEffect fetches in the same session without page reload.
 */
function mountComponent(Component, initialProps) {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const hooks = [];
  const effects = [];
  let cursor = 0;
  let tree = null;
  let currentProps = initialProps;
  let scheduled = false;

  const flushEffects = () => {
    while (effects.length > 0) {
      const eff = effects.shift();
      if (typeof eff.cleanup === 'function') eff.cleanup();
      const cleanup = eff.create();
      eff.slot.cleanup = typeof cleanup === 'function' ? cleanup : null;
    }
  };

  const renderNow = () => {
    scheduled = false;
    cursor = 0;
    const prevDispatcher = internals.H;
    internals.H = {
      useContext(ctx) {
        return ctx._currentValue;
      },
      useState(init) {
        const idx = cursor++;
        if (hooks.length <= idx) {
          const value = typeof init === 'function' ? init() : init;
          const setState = (updater) => {
            const nextVal = typeof updater === 'function' ? updater(hooks[idx].value) : updater;
            if (!Object.is(nextVal, hooks[idx].value)) {
              hooks[idx].value = nextVal;
              if (!scheduled) {
                scheduled = true;
                queueMicrotask(() => {
                  if (scheduled) renderNow();
                });
              }
            }
          };
          hooks.push({ value, setState });
        }
        return [hooks[idx].value, hooks[idx].setState];
      },
      useRef(init) {
        const idx = cursor++;
        if (hooks.length <= idx) {
          hooks.push({ current: init });
        }
        return hooks[idx];
      },
      useMemo(factory, deps) {
        const idx = cursor++;
        if (hooks.length <= idx || depsChanged(hooks[idx].deps, deps)) {
          const value = factory();
          hooks[idx] = { value, deps };
        }
        return hooks[idx].value;
      },
      useCallback(fn, deps) {
        const idx = cursor++;
        if (hooks.length <= idx || depsChanged(hooks[idx].deps, deps)) {
          hooks[idx] = { value: fn, deps };
        }
        return hooks[idx].value;
      },
      useEffect(create, deps) {
        const idx = cursor++;
        const prev = hooks[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          const slot = prev ?? { deps, cleanup: null };
          slot.deps = deps;
          hooks[idx] = slot;
          effects.push({ create, cleanup: slot.cleanup, slot });
        }
      },
      useLayoutEffect() {
        cursor++;
      },
      useId() {
        return `id-${cursor++}`;
      },
    };
    try {
      tree = Component(currentProps);
    } finally {
      internals.H = prevDispatcher;
    }
    flushEffects();
    return tree;
  };

  renderNow();

  return {
    getTree: () => tree,
    flush: async () => {
      for (let i = 0; i < 12; i += 1) {
        await new Promise((r) => setImmediate(r));
        if (scheduled) renderNow();
      }
    },
    findButtonByText: (text) =>
      findElements(tree, (el) => typeof el.props?.onClick === 'function' && flattenText(el.props.children).trim() === text)[0] ?? null,
    findInputByAriaLabel: (label) =>
      findElements(tree, (el) => el.type === 'input' && el.props?.['aria-label'] === label)[0] ?? null,
    unmount: () => {
      for (const h of hooks) {
        if (h && typeof h.cleanup === 'function') h.cleanup();
      }
    },
  };
}

describe('Round 8 P1-1/P1-2/P1-3: Browser CSV date parsing, HubSpot internal headers, and create-only reload recovery', () => {
  it('computeCsvTextSha256 matches Node crypto SHA-256 byte-for-byte including multi-byte UTF-8', () => {
    const samples = [
      'title,amount\nAnnual,50000',
      'title,amount,currency\n東京エンタープライズ,25000,JPY\n"Quoted, Deal",12500,KWD',
    ];
    for (const s of samples) {
      const expected = createHash('sha256').update(s, 'utf8').digest('hex');
      assert.equal(computeCsvTextSha256(s), expected);
    }
  });

  it('auto-maps HubSpot internal API headers and validates unambiguous vs ambiguous close dates', () => {
    const hsDealCsv = [
      'hs_object_id,dealname,dealstage,amount,deal_currency_code,closedate',
      '9001,Enterprise Renewal,closed_won,25000,JPY,12/31/2024',
    ].join('\n');
    const parsed = parsePreviewCsv(hsDealCsv);
    const mapping = autoMapCsvHeaders(parsed.headers, 'deal', undefined, 'hubspot');
    assert.equal(mapping.hs_object_id, 'external_id');
    assert.equal(mapping.dealname, 'title');
    assert.equal(mapping.dealstage, 'stage_slug');
    assert.equal(mapping.deal_currency_code, 'currency');
    assert.equal(mapping.closedate, 'close_date');

    const norm = buildNormalizedCsv(parsed, mapping, 'external_id', { dateFormat: 'auto' });
    assert.equal(norm.validRowCount, 1);
    assert.equal(norm.previewRows[0]?.close_date, '2024-12-31');

    const ambigCsv = 'Deal Name,Close Date\nSpring Deal,04/05/2024';
    const ambigParsed = parsePreviewCsv(ambigCsv);
    const ambigMap = autoMapCsvHeaders(ambigParsed.headers, 'deal');
    const autoNorm = buildNormalizedCsv(ambigParsed, ambigMap, 'none', { dateFormat: 'auto', requiredField: 'title' });
    assert.equal(autoNorm.validRowCount, 0);
    assert.equal(autoNorm.rejectedRows.length, 1);
    assert.match(autoNorm.rejectedRows[0]?.reason ?? '', /mdy.*dmy/i);

    const mdyNorm = buildNormalizedCsv(ambigParsed, ambigMap, 'none', { dateFormat: 'mdy', requiredField: 'title' });
    assert.equal(mdyNorm.validRowCount, 1);
    assert.equal(mdyNorm.previewRows[0]?.close_date, '2024-04-05');

    const dmyNorm = buildNormalizedCsv(ambigParsed, ambigMap, 'none', { dateFormat: 'dmy', requiredField: 'title' });
    assert.equal(dmyNorm.validRowCount, 1);
    assert.equal(dmyNorm.previewRows[0]?.close_date, '2024-05-04');
  });

  it('persists active create-only CSV operations across reloads and matches authoritative server manifests', () => {
    const storage = createMemoryStorage();
    const csvText = 'title,amount\nDeal 1,1000\nDeal 2,2000';
    const fileSha256 = computeCsvTextSha256(csvText);
    const fp = computeCsvOperationFingerprint({
      objectSlug: 'deal',
      uniqueField: 'none',
      csvText,
      mapping: { title: 'title', amount: 'amount_cents' },
    });

    upsertPersistedCsvImportOperation(
      {
        operationFingerprint: fp,
        fileSha256,
        manifestId: null,
        objectSlug: 'deal',
        uniqueField: 'none',
        totalRows: 251,
        chunkSize: 250,
        fileName: 'deals-251.csv',
        startedAt: '2027-01-01T12:00:00Z',
        status: 'running',
        committedChunks: [],
        totalChunks: 2,
      },
      storage,
    );

    const reloaded = readPersistedCsvImportOperations(storage);
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0]?.fileSha256, fileSha256);

    const serverManifest = {
      id: '01950000-0000-7000-8000-000000000251',
      object_slug: 'deal',
      unique_field: 'none',
      file_sha256: fileSha256,
      chunk_size: 250,
      total_source_rows: 251,
      total_chunks: 2,
      committed_chunks_json: [0],
      status: 'partial',
      created_at: '2027-01-01T12:00:01Z',
      updated_at: '2027-01-01T12:00:05Z',
    };

    const matched = findMatchingIncompleteImport({
      objectSlug: 'deal',
      uniqueField: 'none',
      fileSha256,
      operationFingerprint: fp,
      localOps: reloaded,
      serverManifests: [serverManifest],
    });
    assert.ok(matched);
    assert.equal(matched.source, 'server');
    assert.equal(matched.manifestId, serverManifest.id);
    assert.deepEqual(matched.committedChunks, [0]);
    assert.equal(matched.exactFileMatch, true);
    assert.equal(shouldBlockNewCreateOnlyImport(matched, 'none', false), true);
    assert.equal(shouldBlockNewCreateOnlyImport(matched, 'none', true), false);

    // Clear only after confirmed completion
    const afterClear = removePersistedCsvImportOperation(
      { manifestId: serverManifest.id, fileSha256, objectSlug: 'deal', uniqueField: 'none' },
      storage,
    );
    assert.equal(afterClear.length, 0);
  });

  it('SSR-renders interrupted create-only recovery banner with Resume existing import and blocks Start another import until confirmed', () => {
    const csvRaw = 'Deal Name,Amount\nEnterprise 1,50000\nEnterprise 2,25000';
    const parsed = parsePreviewCsv(csvRaw);
    const mapping = autoMapCsvHeaders(parsed.headers, 'deal');
    const norm = buildNormalizedCsv(parsed, mapping, 'none', { requiredField: 'title' });
    const fileSha256 = computeCsvTextSha256(norm.csvText);
    const manifestId = '01950000-0000-7000-8000-000000000999';

    const html = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'deal',
        initialCsvRaw: csvRaw,
        initialStep: 3,
        initialDealImportMode: 'none',
        initialIncompleteManifests: [
          {
            id: manifestId,
            object_slug: 'deal',
            unique_field: 'none',
            file_sha256: fileSha256,
            chunk_size: 250,
            total_source_rows: 251,
            total_chunks: 2,
            committed_chunks_json: [0],
            status: 'partial',
            created_at: '2027-01-01T12:00:00Z',
            updated_at: '2027-01-01T12:01:00Z',
          },
        ],
        initialPersistedOperations: [],
        onClose: () => {},
        onImported: () => {},
      }),
    );

    assert.match(html, /Interrupted deals import detected/);
    assert.match(html, new RegExp(manifestId));
    assert.match(html, /1 of 2 chunks committed across 251 rows/);
    assert.match(html, /Confirm duplicate creation risk for create-only import/);
    const hasDisabledAttr = (tag) => /\sdisabled(?:=""|="disabled"|\s|>)/.test(tag);
    // Resume existing import button is present and enabled (no HTML disabled attribute)
    const resumeBtnMatch = html.match(/<button[^>]*>Resume existing import<\/button>/);
    assert.ok(resumeBtnMatch && !hasDisabledAttr(resumeBtnMatch[0]), `Resume button should be enabled: ${resumeBtnMatch?.[0]}`);
    // Start another import button MUST have HTML disabled attribute until confirmation checkbox is ticked
    const startAnotherBtnMatch = html.match(/<button[^>]*>Start another import<\/button>/);
    assert.ok(
      startAnotherBtnMatch && hasDisabledAttr(startAnotherBtnMatch[0]),
      `Start another import button must be disabled before confirmation: ${startAnotherBtnMatch?.[0]}`,
    );
    // Primary Step 3 Import button MUST ALSO be disabled while create-only recovery is un-dismissed
    const importBtnMatch = html.match(/<button[^>]*>Import 2 rows<\/button>/);
    assert.ok(
      importBtnMatch && hasDisabledAttr(importBtnMatch[0]),
      `Primary Import button must be disabled during un-dismissed create-only recovery: ${importBtnMatch?.[0]}`,
    );
  });

  it('parseMigrationDryRunPlan parses won_revenue_by_quarter and unattributed_won_cents', () => {
    const plan = parseMigrationDryRunPlan(
      {
        ok: true,
        import_batch_id: 'mig_123',
        would_create: { companies: 0, people: 0, deals: 2 },
        would_update: { companies: 0, people: 0, deals: 0 },
        conflicts: [],
        suppressed_contacts: 0,
        total_deal_amount_by_currency: { USD: 9_000_000 },
        won_revenue_by_quarter: {
          '2024-Q4': { USD: 5_000_000 },
          unattributed: { USD: 4_000_000 },
        },
        unattributed_won_cents: 4_000_000,
        warnings: [],
      },
      'hubspot',
    );
    assert.ok(plan);
    assert.deepEqual(plan.wonRevenueByQuarter, {
      '2024-Q4': { USD: 5_000_000 },
      unattributed: { USD: 4_000_000 },
    });
    assert.equal(plan.unattributedWonCents, 4_000_000);
  });

  it('same-session recovery after 5xx dispatches Resume existing import without page reload while blocking accidental repeat main Import clicks', async (t) => {
    const csvRaw = 'Deal Name,Amount\nEnterprise 1,50000\nEnterprise 2,25000';
    const parsed = parsePreviewCsv(csvRaw);
    const mapping = autoMapCsvHeaders(parsed.headers, 'deal');
    const norm = buildNormalizedCsv(parsed, mapping, 'none', { requiredField: 'title' });
    const fileSha256 = computeCsvTextSha256(norm.csvText);
    const manifestId = '01950000-0000-7000-8000-000000000503';

    const storage = createMemoryStorage();
    const prevWindow = globalThis.window;
    globalThis.window = { localStorage: storage };

    const chunkedPosts = [];
    let manifestPollCount = 0;
    const importedSummaries = [];

    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith('/api/crm/bulk/csv/manifests')) {
        manifestPollCount += 1;
        // First mount poll has no incomplete manifest; post-503 poll surfaces the server partial manifest
        const manifests =
          chunkedPosts.length > 0
            ? [
                {
                  id: manifestId,
                  object_slug: 'deal',
                  unique_field: 'none',
                  file_sha256: fileSha256,
                  chunk_size: 250,
                  total_source_rows: 2,
                  total_chunks: 1,
                  committed_chunks_json: [],
                  status: 'partial',
                  created_at: '2027-01-01T12:00:00Z',
                  updated_at: '2027-01-01T12:00:05Z',
                },
              ]
            : [];
        return new Response(JSON.stringify({ ok: true, manifests }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (urlStr === '/api/crm/bulk/csv/chunked') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        chunkedPosts.push(body);
        if (chunkedPosts.length === 1) {
          return new Response(
            JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: 'Upstream gateway timeout' } }),
            { status: 503, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            manifestId,
            status: 'completed',
            processedRows: 2,
            failedRows: 0,
            resumed: true,
            reconciliation: { balanced: true, unconfirmed: 0 },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${urlStr}`);
    });

    const mounted = mountComponent(CsvImportWizardDialog, {
      open: true,
      objectSlug: 'deal',
      initialCsvRaw: csvRaw,
      initialStep: 3,
      initialDealImportMode: 'none',
      onClose: () => {},
      onImported: (summary) => importedSummaries.push(summary),
    });

    try {
      await mounted.flush();

      // 1. Initial click on main Import button -> hits 503
      const importBtn = mounted.findButtonByText('Import 2 rows');
      assert.ok(importBtn, 'Main Import button should be rendered on step 3');
      assert.equal(Boolean(importBtn.props.disabled), false);
      importBtn.props.onClick();
      await mounted.flush();

      assert.equal(chunkedPosts.length, 1);
      assert.equal(chunkedPosts[0].manifest_id, undefined);
      assert.ok(manifestPollCount >= 2, '5xx must refresh incomplete server manifests');

      // 2. Main Import button is hidden/blocked while awaiting explicit recovery choice
      assert.equal(
        mounted.findButtonByText('Import 2 rows'),
        null,
        'Unintentional repeat click on main Import button must stay blocked after 5xx until recovery is chosen',
      );

      // 3. Recovery banner surfaces in the SAME session; clicking Resume existing import dispatches resume POST!
      const resumeBtn = mounted.findButtonByText('Resume existing import');
      assert.ok(resumeBtn, 'Resume existing import button must render after 5xx');
      assert.equal(Boolean(resumeBtn.props.disabled), false, 'Resume existing import must be enabled once manifest is loaded');

      const startAnotherBtn = mounted.findButtonByText('Start another import');
      assert.ok(startAnotherBtn);
      assert.equal(Boolean(startAnotherBtn.props.disabled), true, 'Start another import must stay disabled before duplicate-risk confirmation');

      resumeBtn.props.onClick();
      await mounted.flush();

      assert.equal(chunkedPosts.length, 2, 'Clicking Resume existing import immediately after 5xx must dispatch the resume POST in the same session');
      assert.equal(chunkedPosts[1].manifest_id, manifestId);
      assert.equal(chunkedPosts[1].resume, true);
      assert.equal(chunkedPosts[1].file_sha256, fileSha256);
      assert.equal(importedSummaries.length, 1);
      assert.match(importedSummaries[0], /2 deals imported/);
    } finally {
      mounted.unmount();
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    }
  });

  it('same-session recovery after network error allows confirmed Start another import to unlock and dispatch a new manifest without page reload', async (t) => {
    const csvRaw = 'Deal Name,Amount\nEnterprise 1,50000\nEnterprise 2,25000';
    const parsed = parsePreviewCsv(csvRaw);
    const mapping = autoMapCsvHeaders(parsed.headers, 'deal');
    const norm = buildNormalizedCsv(parsed, mapping, 'none', { requiredField: 'title' });
    const fileSha256 = computeCsvTextSha256(norm.csvText);
    const manifestId = '01950000-0000-7000-8000-000000000504';

    const storage = createMemoryStorage();
    const prevWindow = globalThis.window;
    globalThis.window = { localStorage: storage };

    const chunkedPosts = [];
    const importedSummaries = [];

    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith('/api/crm/bulk/csv/manifests')) {
        const manifests =
          chunkedPosts.length > 0
            ? [
                {
                  id: manifestId,
                  object_slug: 'deal',
                  unique_field: 'none',
                  file_sha256: fileSha256,
                  chunk_size: 250,
                  total_source_rows: 2,
                  total_chunks: 1,
                  committed_chunks_json: [],
                  status: 'partial',
                  created_at: '2027-01-01T12:00:00Z',
                  updated_at: '2027-01-01T12:00:05Z',
                },
              ]
            : [];
        return new Response(JSON.stringify({ ok: true, manifests }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (urlStr === '/api/crm/bulk/csv/chunked') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        chunkedPosts.push(body);
        if (chunkedPosts.length === 1) {
          throw new TypeError('Failed to fetch');
        }
        return new Response(
          JSON.stringify({
            ok: true,
            manifestId: '01950000-0000-7000-8000-000000000505',
            status: 'completed',
            processedRows: 2,
            failedRows: 0,
            reconciliation: { balanced: true, unconfirmed: 0 },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${urlStr}`);
    });

    const mounted = mountComponent(CsvImportWizardDialog, {
      open: true,
      objectSlug: 'deal',
      initialCsvRaw: csvRaw,
      initialStep: 3,
      initialDealImportMode: 'none',
      onClose: () => {},
      onImported: (summary) => importedSummaries.push(summary),
    });

    try {
      await mounted.flush();

      // 1. Initial click hits network error
      const firstImportBtn = mounted.findButtonByText('Import 2 rows');
      assert.ok(firstImportBtn);
      firstImportBtn.props.onClick();
      await mounted.flush();

      assert.equal(chunkedPosts.length, 1);
      assert.equal(mounted.findButtonByText('Import 2 rows'), null);

      // 2. Confirm duplicate-creation checkbox, then click Start another import
      const checkbox = mounted.findInputByAriaLabel('Confirm duplicate creation risk for create-only import');
      assert.ok(checkbox, 'Duplicate-risk confirmation checkbox must render');
      checkbox.props.onChange({ target: { checked: true } });
      await mounted.flush();

      const startAnotherBtn = mounted.findButtonByText('Start another import');
      assert.ok(startAnotherBtn);
      assert.equal(Boolean(startAnotherBtn.props.disabled), false, 'Start another import must enable after duplicate-risk confirmation');
      startAnotherBtn.props.onClick();
      await mounted.flush();

      // 3. Main Step 3 Import button reappears and dispatches a fresh manifest without page reload
      const secondImportBtn = mounted.findButtonByText('Import 2 rows');
      assert.ok(secondImportBtn, 'Main Import button must reappear after confirmed Start another import');
      assert.equal(Boolean(secondImportBtn.props.disabled), false);
      secondImportBtn.props.onClick();
      await mounted.flush();

      assert.equal(chunkedPosts.length, 2, 'Confirmed Start another import must allow dispatching a new manifest in the same session');
      assert.equal(chunkedPosts[1].manifest_id, undefined);
      assert.equal(chunkedPosts[1].resume, undefined);
      assert.equal(importedSummaries.length, 1);
    } finally {
      mounted.unmount();
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    }
  });

  it('SSR-renders Close date format selector in generic CSV deal mode on Step 1 and Step 3 (and omits it for non-deal objects)', () => {
    const dealStep1Html = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'deal',
        initialStep: 1,
        initialDateFormat: 'dmy',
        onClose: () => {},
        onImported: () => {},
      }),
    );
    assert.match(dealStep1Html, /for="csv-date-format"[^>]*>Close date format<\/label>/);
    assert.match(dealStep1Html, /id="csv-date-format"/);
    assert.match(dealStep1Html, /aria-label="Close date format"/);

    const dealStep3Html = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'deal',
        initialCsvRaw: 'Deal Name,Close Date\nSpring Deal,04/05/2024',
        initialStep: 3,
        initialDateFormat: 'dmy',
        onClose: () => {},
        onImported: () => {},
      }),
    );
    assert.match(dealStep3Html, /for="review-date-format"[^>]*>Close date format<\/label>/);
    assert.match(dealStep3Html, /id="review-date-format"/);
    assert.match(dealStep3Html, /Ready/);

    const companyStep1Html = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'company',
        initialStep: 1,
        onClose: () => {},
        onImported: () => {},
      }),
    );
    assert.doesNotMatch(companyStep1Html, /Close date format/);
  });
});
