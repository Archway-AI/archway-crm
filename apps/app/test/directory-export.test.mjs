import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { NextRequest } = require('next/server');

const { AppRouterContext } = require('next/dist/shared/lib/app-router-context.shared-runtime');
const { SearchParamsContext } = require('next/dist/shared/lib/hooks-client-context.shared-runtime');
const crmProxy = require('../src/app/api/crm/[...path]/route.ts');
const { CsvImportWizardDialog } = require('../src/components/CsvImportWizardDialog.tsx');
const {
  buildDirectoryExportRequest,
  DirectoryView,
  parseExportFilename,
} = require('../src/components/DirectoryView.tsx');
const { CSV_IMPORT_SOURCES } = require('../src/lib/csv-import.ts');
const { sealStandaloneSessionCookie } = require('../src/lib/standalone-session.ts');

const TEST_SECRET = 'directory_export_proxy_secret_at_least_32_bytes_ok';

describe('CsvImportWizardDialog unified source selector', () => {
  it('exposes Attio and Apollo in the unified registry and renders source guidance', () => {
    assert.deepEqual(
      CSV_IMPORT_SOURCES.map((s) => s.id),
      ['generic', 'hubspot', 'salesforce', 'folk', 'attio', 'apollo'],
    );
    const html = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'company',
        onClose: () => {},
        onImported: () => {},
      }),
    );
    assert.match(html, /Where the file comes from/);
    assert.match(html, /Any CSV, columns matched for you/);
    assert.match(html, /Include a header row with a matching key/);
  });
});

describe('DirectoryView export controls SSR behavior', () => {
  const baseProps = {
    activeSlug: 'company',
    objects: [{ slug: 'company', singular_name: 'Company', plural_name: 'Companies', kind: 'standard', fields: [] }],
    initialRows: [
      { id: '01944444-1000-7000-8000-000000000001', name: 'Northstar Roasters', domain_norm: 'northstar.example', lifecycle_stage: 'customer', owner_id: 'alice' },
    ],
    initialViews: [],
    lists: [],
    initialPipelines: [],
    initialQuery: '',
    initialFilterAst: null,
    initialSort: null,
    initialHasMore: true,
    initialNextCursor: { sort_value: '2027-01-01T00:00:00Z', record_id: '01944444-1000-7000-8000-000000000001' },
    dataSource: 'preview',
    policyKey: 'preview',
    canCreate: true,
    initialReadError: '',
    initialRetryAfter: null,
  };

  const renderDirectory = (props) =>
    renderToStaticMarkup(
      createElement(
        AppRouterContext.Provider,
        {
          value: {
            back: () => {},
            forward: () => {},
            refresh: () => {},
            push: () => {},
            replace: () => {},
            prefetch: () => {},
          },
        },
        createElement(
          SearchParamsContext.Provider,
          { value: new URLSearchParams() },
          createElement(DirectoryView, props),
        ),
      ),
    );

  it('renders the Export menu trigger when records are accessible and hides it when access is refused', () => {
    const html = renderDirectory(baseProps);
    assert.match(html, />Export</);

    const deniedHtml = renderDirectory({
      ...baseProps,
      initialRows: [],
      initialReadError: 'You don’t have access to these records.',
    });
    assert.doesNotMatch(deniedHtml, />Export</);
  });
});

describe('DirectoryView export request builder & filename parser', () => {
  it('combines filterAst, category, owner, kernel-safe sort, and strips UI-only columns', () => {
    const req = buildDirectoryExportRequest({
      objectSlug: 'company',
      filterAst: { op: 'contains', field: 'industry', value: 'Coffee' },
      category: 'customer',
      owner: 'alice',
      sortField: 'arr_cents',
      sortDir: 'desc',
      visibleColumns: [
        { key: 'name', label: 'Company' },
        { key: 'ai_score', label: 'Score' },
        { key: 'open_deal_cents', label: 'Open deals' },
        { key: 'last_contacted_at', label: 'Last contact' },
        { key: 'domain_norm', label: 'Domain' },
        { key: 'arr_cents', label: 'Yearly revenue' },
      ],
    });
    assert.deepEqual(req.filter, {
      op: 'and',
      children: [
        { op: 'contains', field: 'industry', value: 'Coffee' },
        { op: 'eq', field: 'lifecycle_stage', value: 'customer' },
        { op: 'eq', field: 'owner_id', value: 'alice' },
      ],
    });
    assert.deepEqual(req.sort, { field: 'arr_cents', dir: 'desc' });
    assert.deepEqual(req.columns, [
      { key: 'name', label: 'Company' },
      { key: 'domain_norm', label: 'Domain' },
      { key: 'arr_cents', label: 'Yearly revenue' },
    ]);
    assert.equal(req.bom, true);

    // Client-only sort (ai_score) is omitted; person name maps to first_name
    const personReq = buildDirectoryExportRequest({
      objectSlug: 'person',
      filterAst: null,
      category: 'granted',
      owner: '',
      sortField: 'name',
      sortDir: 'asc',
      visibleColumns: [
        { key: 'name', label: 'Person' },
        { key: 'company_name', label: 'Company' },
        { key: 'primary_email_norm', label: 'Email' },
      ],
    });
    assert.equal(personReq.filter, null, 'person consent_state category is not sent as unknown kernel filter');
    assert.deepEqual(personReq.sort, { field: 'first_name', dir: 'asc' });
    assert.deepEqual(personReq.columns, [
      { key: 'name', label: 'Person' },
      { key: 'primary_email_norm', label: 'Email' },
    ]);

    const aiSortReq = buildDirectoryExportRequest({
      objectSlug: 'deal',
      filterAst: null,
      category: 'open',
      sortField: 'ai_score',
      sortDir: 'desc',
      visibleColumns: [
        { key: 'title', label: 'Deal' },
        { key: 'deal_health', label: 'Health' },
        { key: 'amount_cents', label: 'Amount' },
      ],
    });
    assert.deepEqual(aiSortReq.filter, { op: 'eq', field: 'status', value: 'open' });
    assert.equal(aiSortReq.sort, null);
    assert.deepEqual(aiSortReq.columns, [
      { key: 'title', label: 'Deal' },
      { key: 'amount_cents', label: 'Amount' },
    ]);
  });

  it('extracts safe filenames from Content-Disposition headers with clean fallback', () => {
    assert.equal(parseExportFilename('attachment; filename="company-export.csv"', 'company'), 'company-export.csv');
    assert.equal(parseExportFilename('attachment; filename=deal-export.csv', 'deal'), 'deal-export.csv');
    assert.equal(parseExportFilename('attachment; filename="../bad/name.csv"', 'person'), '..badname.csv');
    assert.equal(parseExportFilename(null, 'company'), 'company-export.csv');
  });
});

describe('BFF /api/crm/objects/:slug/export.csv proxy & preview handler', () => {
  it('handles filtered preview-mode CSV export with truncation header and no-store cache', async (t) => {
    const prevApiUrl = process.env.CRM_API_URL;
    const prevPreview = process.env.ARCHWAY_PREVIEW_MODE;
    t.after(() => {
      if (prevApiUrl === undefined) delete process.env.CRM_API_URL;
      else process.env.CRM_API_URL = prevApiUrl;
      if (prevPreview === undefined) delete process.env.ARCHWAY_PREVIEW_MODE;
      else process.env.ARCHWAY_PREVIEW_MODE = prevPreview;
    });

    delete process.env.CRM_API_URL;
    process.env.ARCHWAY_PREVIEW_MODE = '1';

    const fullRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/objects/company/export.csv', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          columns: [
            { key: 'name', label: 'Company' },
            { key: 'domain_norm', label: 'Domain' },
          ],
        }),
      }),
      { params: Promise.resolve({ path: ['objects', 'company', 'export.csv'] }) },
    );
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(fullRes.headers.get('content-disposition'), 'attachment; filename="company-export.csv"');
    assert.equal(fullRes.headers.get('x-export-truncated'), 'false');
    assert.equal(fullRes.headers.get('cache-control'), 'no-store');
    const fullText = await fullRes.text();
    const lines = fullText.split('\r\n');
    assert.equal(lines[0], 'Company,Domain');
    assert.ok(lines.length > 2, 'exports multiple preview companies');

    // Truncated preview export when max_rows=1
    const truncRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/objects/company/export.csv', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ max_rows: 1, columns: ['name'] }),
      }),
      { params: Promise.resolve({ path: ['objects', 'company', 'export.csv'] }) },
    );
    assert.equal(truncRes.status, 200);
    assert.equal(truncRes.headers.get('x-export-truncated'), 'true');
    assert.equal(truncRes.headers.get('x-export-row-count'), '1');
    assert.equal((await truncRes.text()).split('\r\n').length, 2);
  });

  it('streams text/csv and preserves Content-Disposition, X-Export-Truncated, and Cache-Control in live proxy mode', async (t) => {
    const prevEnv = {
      CRM_API_URL: process.env.CRM_API_URL,
      ARCHWAY_CRM_SESSION_SECRET: process.env.ARCHWAY_CRM_SESSION_SECRET,
      ARCHWAY_PREVIEW_MODE: process.env.ARCHWAY_PREVIEW_MODE,
      ARCHWAY_CONSOLE_URL: process.env.ARCHWAY_CONSOLE_URL,
    };
    t.after(() => {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    delete process.env.ARCHWAY_PREVIEW_MODE;
    delete process.env.ARCHWAY_CONSOLE_URL;
    process.env.CRM_API_URL = 'http://127.0.0.1:4299';
    process.env.ARCHWAY_CRM_SESSION_SECRET = TEST_SECRET;

    const csvPayload = 'name,domain_norm\r\nAcme,acme.example\r\nBeta,beta.example';
    t.mock.method(globalThis, 'fetch', async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(csvPayload));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="company-export.csv"',
          'x-export-truncated': 'false',
          'x-export-row-count': '2',
          'cache-control': 'no-store',
        },
      });
    });

    const sealed = sealStandaloneSessionCookie(
      {
        token: 'acrm_usr.test_payload.test_sig',
        user: {
          id: '00000000-0000-4000-8000-000000000099',
          orgId: 'org_acme',
          email: 'founder@acme.example',
          name: 'Founder',
          role: 'admin',
        },
        expiresAtMs: Date.now() + 3600_000,
      },
      { secure: false },
    );

    const res = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/objects/company/export.csv', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `${sealed.name}=${sealed.value}`,
        },
        body: JSON.stringify({ columns: ['name', 'domain_norm'] }),
      }),
      { params: Promise.resolve({ path: ['objects', 'company', 'export.csv'] }) },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="company-export.csv"');
    assert.equal(res.headers.get('x-export-truncated'), 'false');
    assert.equal(res.headers.get('x-export-row-count'), '2');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(await res.text(), csvPayload);
  });
});
