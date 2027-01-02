import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { NextRequest } = require('next/server');
const crmProxy = require('../src/app/api/crm/[...path]/route.ts');
const { mappingRowsToRecord } = require('../src/components/MigrationStudioDialog.tsx');

describe('Wave 12A Migration Studio UI & proxy forwarding', () => {
  it('converts mapping editor rows cleanly into trimmed key-value maps', () => {
    assert.deepEqual(
      mappingRowsToRecord([
        { from: ' hs_owner_1 ', to: ' alice_ae ' },
        { from: '', to: 'ignored' },
        { from: 'ignored_blank_target', to: '   ' },
      ]),
      { hs_owner_1: 'alice_ae' },
    );
  });

  it('forwards /api/crm/migrations/jobs/* JSON, CSV reconciliation, and x-archway-warrant headers with Cache-Control: no-store', async (t) => {
    const prevEnv = {
      CRM_API_URL: process.env.CRM_API_URL,
      ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL: process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL,
      ARCHWAY_CONSOLE_URL: process.env.ARCHWAY_CONSOLE_URL,
      ARCHWAY_PREVIEW_MODE: process.env.ARCHWAY_PREVIEW_MODE,
    };
    t.after(() => {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    delete process.env.ARCHWAY_CONSOLE_URL;
    delete process.env.ARCHWAY_PREVIEW_MODE;
    process.env.CRM_API_URL = 'http://127.0.0.1:4299';
    process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL = '1';

    const captured = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const target = String(url);
      captured.push({ url: target, method: init?.method, headers: init?.headers });
      if (target.includes('format=csv')) {
        return new Response('category,entity_type,source_row_number\norphaned_association,activity,2\n', {
          status: 200,
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': 'attachment; filename="migration-unresolved.csv"',
          },
        });
      }
      return new Response(JSON.stringify({ ok: true, rollback: { status: 'rolled_back', preserved_suppressions_count: 2 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const jobId = '01950000-0000-7000-8000-00000000012a';
    const csvRes = await crmProxy.GET(
      new NextRequest(`http://127.0.0.1:3020/api/crm/migrations/jobs/${jobId}/reconciliation?format=csv`),
      { params: Promise.resolve({ path: ['migrations', 'jobs', jobId, 'reconciliation'] }) },
    );
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get('content-type') ?? '', /text\/csv/);
    assert.match(await csvRes.text(), /orphaned_association,activity,2/);

    const rbRes = await crmProxy.POST(
      new NextRequest(`http://127.0.0.1:3020/api/crm/migrations/jobs/${jobId}/rollback`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-warrant': 'war_v1_test_token',
        },
        body: JSON.stringify({ force: false }),
      }),
      { params: Promise.resolve({ path: ['migrations', 'jobs', jobId, 'rollback'] }) },
    );
    assert.equal(rbRes.status, 200);
    assert.equal(rbRes.headers.get('cache-control'), 'no-store');
    assert.equal(captured[1].headers['x-archway-warrant'], 'war_v1_test_token');
  });
});
