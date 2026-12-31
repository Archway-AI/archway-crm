import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require('react-dom/server');
const { NextRequest } = require('next/server');
const { GET } = require('../src/app/api/crm/[...path]/route.ts');
const { ReadFailure, fetchShellSummary } = require('../src/lib/crm-api.ts');
const { withReadState } = require('../src/components/ReadState.tsx');
const { deliveryError } = require('../src/lib/delivery.ts');
const { formatShortDate } = require('../src/lib/format.ts');

for (const [status, expected] of [[403, /You do not have access to this page.*administrator/], [404, /no longer available.*Go to Today/], [503, /Could not load this page.*Try again/]]) {
  test('read error ' + status, async () => {
    const page = await withReadState(async () => { throw new ReadFailure(status); });
    assert.match(renderToStaticMarkup(page), expected);
  });
}

test('unreachable upstream cannot impersonate an empty account', async t => {
  const original = process.env.CRM_API_URL;
  const originalAllowLocal = process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL;
  t.after(() => {
    if (original === undefined) delete process.env.CRM_API_URL;
    else process.env.CRM_API_URL = original;
    if (originalAllowLocal === undefined) delete process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL;
    else process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL = originalAllowLocal;
  });
  process.env.CRM_API_URL = 'http://localhost';
  delete process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL;
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });

  // Unauthenticated proxy call fails closed with 401 AUTH_REQUIRED when CRM_API_URL is set
  const unauthRes = await GET(new NextRequest('http://localhost/api/crm/tasks'), { params: Promise.resolve({path:['tasks']}) });
  assert.equal(unauthRes.status, 401);
  assert.equal((await unauthRes.json()).error.code, 'AUTH_REQUIRED');

  // With local opt-in enabled, unreachable upstream returns 503 UPSTREAM_UNAVAILABLE and never preview data
  process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL = '1';
  const shell = await fetchShellSummary();
  assert.equal(shell.source, 'failed');
  assert.equal(shell.pendingDecisionsCount, undefined);
  assert.equal(shell.unreadNotificationsCount, undefined);
  const response = await GET(new NextRequest('http://localhost/api/crm/tasks'), { params: Promise.resolve({path:['tasks']}) });
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'UPSTREAM_UNAVAILABLE');
});

test('a send without confirmation warns of possible delivery', () => {
  for (const status of [0, 200, 408, 409, 429, 500, 503]) {
    assert.equal(deliveryError(status, 'Unexpected'), 'We did not get a confirmation. The email may have been sent. Look in History before you send it again.');
  }
  assert.equal(deliveryError(422, 'Invalid recipient'), 'Invalid recipient');
});

test('short dates include the year outside this year', () => {
  const year = new Date().getUTCFullYear();
  assert.equal(formatShortDate(year + '-12-19'), '19 Dec');
  assert.equal(formatShortDate((year + 1) + '-12-19'), '19 Dec ' + (year + 1));
});
