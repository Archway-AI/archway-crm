import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);

const {
  ListAttributeEditorDrawer,
  LIST_ATTRIBUTE_TYPE_OPTIONS,
  normalizeAttributeDrafts,
  saveListAttributesRequest,
} = require('../src/components/ListAttributeEditorDrawer.tsx');

const {
  ListEntriesGrid,
  formatAttributeCellValue,
  formatRelationshipRecency,
  patchListEntryCell,
} = require('../src/components/ListEntriesGrid.tsx');

const {
  MultiValueChipEditor,
  parseEmailsFromRecord,
  parsePhonesFromRecord,
  parseTagsFromRecord,
} = require('../src/components/MultiValueChipEditor.tsx');

const {
  MergeHistoryDrawer,
  fetchMergeHistory,
  executeUndoMerge,
} = require('../src/components/MergeHistoryDrawer.tsx');

const { crmSearch } = require('../src/components/crm-search.ts');
const proxyRoute = require('../src/app/api/crm/[...path]/route.ts');

describe('Wave 12C UI: ListAttributeEditorDrawer, ListEntriesGrid, MultiValueChipEditor, MergeHistoryDrawer, Cmd+K & Proxy no-store', () => {
  it('ListAttributeEditorDrawer covers all 9 attribute types, validates schema drafts, and surfaces non-2xx errors', async () => {
    const types = LIST_ATTRIBUTE_TYPE_OPTIONS.map((o) => o.value);
    for (const expected of ['text', 'number', 'currency', 'select', 'multi_select', 'date', 'checkbox', 'url', 'person_ref']) {
      assert.ok(types.includes(expected), `missing attribute type '${expected}'`);
    }

    const dupErr = normalizeAttributeDrafts([
      { slug: 'tier', label: 'Tier A', type: 'text', required: false, optionsText: '', currency: 'USD', description: '' },
      { slug: 'tier', label: 'Tier B', type: 'number', required: false, optionsText: '', currency: 'USD', description: '' },
    ]);
    assert.equal(dupErr.ok, false);
    assert.match(dupErr.error, /Duplicate column slug/);

    const missingOpts = normalizeAttributeDrafts([
      { slug: 'stage', label: 'Stage', type: 'select', required: false, optionsText: '', currency: 'USD', description: '' },
    ]);
    assert.equal(missingOpts.ok, false);
    assert.match(missingOpts.error, /requires at least one option/);

    const valid = normalizeAttributeDrafts([
      { slug: 'priority', label: 'Priority', type: 'select', required: true, optionsText: 'High, Medium, Low', currency: 'USD', description: '' },
      { slug: 'budget', label: 'Budget', type: 'currency', required: false, optionsText: '', currency: 'EUR', description: '' },
    ]);
    assert.equal(valid.ok, true);
    assert.equal(valid.attributes.length, 2);
    assert.deepEqual(valid.attributes[0].options, ['High', 'Medium', 'Low']);
    assert.equal(valid.attributes[1].currency, 'EUR');

    // Surfaces 403 / 422 / network error cleanly
    const err403 = await saveListAttributesRequest(
      'target_accounts',
      { attributes_schema: valid.attributes },
      async () =>
        new Response(JSON.stringify({ ok: false, error: { message: 'Admin role required' } }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
    );
    assert.equal(err403.ok, false);
    assert.equal(err403.error, 'Admin role required');

    const html = renderToStaticMarkup(
      createElement(ListAttributeEditorDrawer, {
        open: true,
        listSlug: 'target_accounts',
        listName: 'Target Accounts',
        initialAttributes: valid.attributes,
        initialError: 'Admin role required',
        onClose: () => {},
        onSaved: () => {},
      }),
    );
    assert.match(html, /List columns · Target Accounts/);
    assert.match(html, /Priority/);
    assert.match(html, /Admin role required/);
    assert.match(html, /\+ Add column/);
  });

  it('ListEntriesGrid renders typed cells, relationship strength indicators, and error banners without swallowing errors as empty state', async () => {
    const schema = [
      { slug: 'tier', label: 'Tier', type: 'select', required: false, options: ['Tier 1', 'Tier 2'] },
      { slug: 'budget', label: 'Budget', type: 'currency', required: false, currency: 'USD' },
      { slug: 'aligned', label: 'Exec Aligned', type: 'checkbox', required: false },
      { slug: 'tags', label: 'Verticals', type: 'multi_select', required: false, options: ['AI', 'FinTech'] },
    ];
    assert.equal(formatAttributeCellValue(schema[1], 50000), '$50,000');
    assert.equal(formatAttributeCellValue(schema[2], true), 'Yes');
    assert.equal(formatAttributeCellValue(schema[3], ['AI', 'FinTech']), 'AI, FinTech');
    assert.equal(
      formatRelationshipRecency('2026-12-01T10:00:00Z', null, Date.parse('2026-12-03T12:00:00Z')),
      '2d ago',
    );

    const html = renderToStaticMarkup(
      createElement(ListEntriesGrid, {
        listSlug: 'target_accounts',
        listName: 'Target Accounts',
        targetObjectSlug: 'company',
        attributesSchema: schema,
        entries: [
          {
            record_id: '01950000-0000-7000-8000-000000000001',
            label: 'Alpha Robotics',
            sublabel: 'alpha.example',
            values: { tier: 'Tier 1', budget: 50000, aligned: true, tags: ['AI'] },
            score: 88,
            tier: 'very_strong',
            touch_count: 14,
            last_inbound_at: new Date(Date.now() - 86_400_000).toISOString(),
          },
        ],
        onAddColumn: () => {},
        onOpenRecord: () => {},
        onEntryUpdated: () => {},
      }),
    );
    assert.match(html, /Alpha Robotics/);
    assert.match(html, /88 · Very Strong/i);
    assert.match(html, /14 touches/);
    assert.match(html, /\$50,000/);
    assert.match(html, /Tier 1/);

    // Load error displays alert and NEVER renders misleading empty-state message
    const errHtml = renderToStaticMarkup(
      createElement(ListEntriesGrid, {
        listSlug: 'target_accounts',
        listName: 'Target Accounts',
        targetObjectSlug: 'company',
        attributesSchema: schema,
        entries: [],
        loadError: 'Database unavailable (HTTP 503)',
        onAddColumn: () => {},
        onOpenRecord: () => {},
        onEntryUpdated: () => {},
      }),
    );
    assert.match(errHtml, /Database unavailable \(HTTP 503\)/);
    assert.doesNotMatch(errHtml, /No entries in this list yet/);

    // Patch cell surfaces 422 validation error cleanly
    const patchErr = await patchListEntryCell(
      'target_accounts',
      '01950000-0000-7000-8000-000000000001',
      'tier',
      'Invalid',
      async () =>
        new Response(JSON.stringify({ ok: false, error: { message: "Invalid option 'Invalid'" } }), {
          status: 422,
          headers: { 'content-type': 'application/json' },
        }),
    );
    assert.equal(patchErr.ok, false);
    assert.equal(patchErr.error, "Invalid option 'Invalid'");
  });

  it('MultiValueChipEditor renders emails with primary + suppression badges, labeled phones, and tags', () => {
    const parsedEmails = parseEmailsFromRecord('ADA@ALPHA.EXAMPLE', ['ada@alpha.example', 'ada+alt@alpha.example']);
    assert.equal(parsedEmails.primary, 'ada@alpha.example');
    assert.deepEqual(parsedEmails.emails, ['ada@alpha.example', 'ada+alt@alpha.example']);

    const parsedPhones = parsePhonesFromRecord([{ label: 'Mobile', value: '+1 415 555 0199' }, '+1 415 555 0100']);
    assert.deepEqual(parsedPhones, [
      { label: 'Mobile', value: '+1 415 555 0199' },
      { label: 'Work', value: '+1 415 555 0100' },
    ]);

    assert.deepEqual(parseTagsFromRecord({ tags: ['VIP', 'vip', 'Enterprise'] }), ['VIP', 'Enterprise']);

    const emailsHtml = renderToStaticMarkup(
      createElement(MultiValueChipEditor, {
        mode: 'emails',
        label: 'Emails',
        emails: ['ada@alpha.example', 'ada.optout@alpha.example'],
        primaryEmail: 'ada@alpha.example',
        suppressedEmails: ['ada.optout@alpha.example'],
        onChange: () => {},
      }),
    );
    assert.match(emailsHtml, /ada@alpha\.example/);
    assert.match(emailsHtml, /Primary/);
    assert.match(emailsHtml, /Suppressed/);

    const phonesHtml = renderToStaticMarkup(
      createElement(MultiValueChipEditor, {
        mode: 'phones',
        label: 'Phones',
        phones: [{ label: 'Mobile', value: '+1 415 555 0199' }],
        onChange: () => {},
      }),
    );
    assert.match(phonesHtml, /Mobile:/);
    assert.match(phonesHtml, /\+1 415 555 0199/);

    const tagsHtml = renderToStaticMarkup(
      createElement(MultiValueChipEditor, {
        mode: 'tags',
        label: 'Tags',
        tags: ['VIP', 'Q2-Focus'],
        onChange: () => {},
      }),
    );
    assert.match(tagsHtml, /VIP/);
    assert.match(tagsHtml, /Q2-Focus/);
  });

  it('MergeHistoryDrawer renders compliance notice, conflict Force undo UI, and surfaces HTTP/409 errors cleanly', async () => {
    const mergeId = '01950000-0000-7000-8000-00000000c001';
    const html = renderToStaticMarkup(
      createElement(MergeHistoryDrawer, {
        open: true,
        objectSlug: 'company',
        initialMerges: [
          {
            id: mergeId,
            object_slug: 'company',
            winner_id: '01950000-0000-7000-8000-000000000001',
            loser_id: '01950000-0000-7000-8000-000000000002',
            winner_label: 'Helios Corp',
            loser_label: 'Helios LLC',
            status: 'applied',
            merged_by: 'usr_founder',
            merged_at: '2026-12-01T10:00:00Z',
          },
        ],
        initialConflictMergeId: mergeId,
        onClose: () => {},
      }),
    );
    assert.match(html, /Compliance preservation notice/);
    assert.match(html, /Helios LLC/);
    assert.match(html, /Helios Corp/);
    assert.match(html, /Force undo/);

    // Error state never renders misleading empty state
    const errHtml = renderToStaticMarkup(
      createElement(MergeHistoryDrawer, {
        open: true,
        initialMerges: [],
        initialError: 'Admin role is required to view org-wide merge history',
        onClose: () => {},
      }),
    );
    assert.match(errHtml, /Admin role is required/);
    assert.doesNotMatch(errHtml, /No record merges recorded/);

    // fetchMergeHistory surfaces 403
    const hist403 = await fetchMergeHistory({}, async () =>
      new Response(JSON.stringify({ ok: false, error: { message: 'Forbidden' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    );
    assert.equal(hist403.ok, false);
    assert.equal(hist403.error, 'Forbidden');

    // executeUndoMerge classifies 409 MERGE_UNDO_CONFLICT and MERGE_ALREADY_UNDONE
    const conflictOut = await executeUndoMerge(mergeId, {}, async () =>
      new Response(
        JSON.stringify({ ok: false, error: { code: 'MERGE_UNDO_CONFLICT', message: 'Winner edited post-merge' } }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      ),
    );
    assert.equal(conflictOut.ok, false);
    assert.equal(conflictOut.conflict, true);

    const alreadyOut = await executeUndoMerge(mergeId, {}, async () =>
      new Response(
        JSON.stringify({ ok: false, error: { code: 'MERGE_ALREADY_UNDONE', message: 'Already undone' } }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      ),
    );
    assert.equal(alreadyOut.ok, false);
    assert.equal(alreadyOut.alreadyUndone, true);
  });

  it('Cmd+K crmSearch exposes all 5 instant founder actions cleanly in Do group', async () => {
    const search = crmSearch([], [], [], () => {}, () => {}, () => {}, () => {}, []);
    const emptyRows = await search('', new AbortController().signal);
    const labels = new Set(emptyRows.map((r) => r.label));
    for (const actionLabel of [
      'Import / Migrate CRM data',
      'Review & merge duplicates',
      'Test mailbox reply routing',
      'Manage subscriptions & ARR',
      'Add list column',
    ]) {
      assert.ok(labels.has(actionLabel), `Missing Cmd+K founder action '${actionLabel}'`);
    }
  });

  it('Proxy and preview routes for lists/attributes, list entries, and record merges set Cache-Control: no-store', async (t) => {
    const prevApiUrl = process.env.CRM_API_URL;
    const prevPreview = process.env.ARCHWAY_PREVIEW_MODE;
    const prevAllowLocal = process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL;

    const makeReq = (method, urlPath, body) => {
      const url = new URL(`http://localhost:3000/api/crm/${urlPath}`);
      return {
        method,
        url: url.toString(),
        nextUrl: url,
        headers: new Headers({ 'content-type': 'application/json' }),
        cookies: { get: () => undefined },
        text: async () => (body !== undefined ? JSON.stringify(body) : ''),
      };
    };

    try {
      // 1. Preview mode checks
      process.env.ARCHWAY_PREVIEW_MODE = '1';
      delete process.env.CRM_API_URL;

      const pMerges = await proxyRoute.GET(makeReq('GET', 'records/merges'), {
        params: Promise.resolve({ path: ['records', 'merges'] }),
      });
      assert.equal(pMerges.status, 200);
      assert.equal(pMerges.headers.get('cache-control'), 'no-store');

      const pUndo = await proxyRoute.POST(
        makeReq('POST', 'records/merges/01950000-0000-7000-8000-00000000c001/undo', { force: false }),
        { params: Promise.resolve({ path: ['records', 'merges', '01950000-0000-7000-8000-00000000c001', 'undo'] }) },
      );
      assert.equal(pUndo.status, 200);
      assert.equal(pUndo.headers.get('cache-control'), 'no-store');

      const pListPatch = await proxyRoute.PATCH(
        makeReq('PATCH', 'lists/target_accounts/entries/rec_1', { entry_values: { tier: 'A' } }),
        { params: Promise.resolve({ path: ['lists', 'target_accounts', 'entries', 'rec_1'] }) },
      );
      assert.equal(pListPatch.status, 200);
      assert.equal(pListPatch.headers.get('cache-control'), 'no-store');

      // 2. Live upstream proxy mode checks
      process.env.ARCHWAY_PREVIEW_MODE = '0';
      process.env.CRM_API_URL = 'http://127.0.0.1:4299';
      process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL = '1';

      t.mock.method(globalThis, 'fetch', async () =>
        new Response(JSON.stringify({ ok: true, merges: [], list: { slug: 'vip' }, entry: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

      for (const [method, segments] of [
        ['GET', ['lists', 'vip']],
        ['PATCH', ['lists', 'vip', 'attributes']],
        ['PATCH', ['lists', 'vip', 'entries', '01950000-0000-7000-8000-000000000001']],
        ['GET', ['records', 'merges']],
        ['POST', ['records', 'merges', '01950000-0000-7000-8000-00000000c001', 'undo']],
      ]) {
        const res = await proxyRoute[method](makeReq(method, segments.join('/'), {}), {
          params: Promise.resolve({ path: segments }),
        });
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('cache-control'),
          'no-store',
          `Expected Cache-Control: no-store on live proxy ${method} /api/crm/${segments.join('/')}`,
        );
      }
    } finally {
      if (prevApiUrl === undefined) delete process.env.CRM_API_URL;
      else process.env.CRM_API_URL = prevApiUrl;
      if (prevPreview === undefined) delete process.env.ARCHWAY_PREVIEW_MODE;
      else process.env.ARCHWAY_PREVIEW_MODE = prevPreview;
      if (prevAllowLocal === undefined) delete process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL;
      else process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL = prevAllowLocal;
    }
  });
});
