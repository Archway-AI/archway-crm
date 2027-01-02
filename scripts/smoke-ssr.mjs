#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_DIR = path.join(ROOT, 'apps/app');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 3021));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health`);
}

const port = await findFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const nextBin = path.join(APP_DIR, 'node_modules/.bin/next');

const child = spawn(nextBin, ['start', '-H', '127.0.0.1', '-p', String(port)], {
  cwd: APP_DIR,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, NODE_ENV: 'production' },
});

let logs = '';
child.stdout.on('data', (d) => { logs += d.toString(); });
child.stderr.on('data', (d) => { logs += d.toString(); });

try {
  await waitForHealth(baseUrl);

  // 1. Health endpoint
  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.service, 'archway-crm-app');

  // 2. All operator workspace routes + plural Console deep links + Custom Object 360
  const routes = [
    ['/today', 'Needs your decision'],
    ['/ask', 'Assistant'],
    ['/pipeline', 'B2B Wholesale'],
    ['/inbox', 'Inbox'],
    ['/directory/deal', 'Northstar Q1 Regional Wholesale Rollout'],
    ['/directory/company', 'Northstar Roasters'],
    ['/directory/companies', 'Northstar Roasters'],
    ['/directory/person', 'Maya Chen'],
    ['/directory/people', 'Maya Chen'],
    ['/directory/lists', 'Q1 Target Wholesale Accounts'],
    ['/subscriptions', 'Canonical SaaS ARR'],
    ['/directory/workspace_deployment', 'DEP-2026-014'],
    ['/reports', 'Reports'],
    ['/catalog', 'CRM settings'],
    ['/catalog?tab=forms', 'Web forms'],
    ['/governance', 'Agents'],
    ['/records/deal/01944444-3000-7000-8000-000000000001', 'Buying Committee'],
    ['/records/company/01944444-1000-7000-8000-000000000001', 'example.com'],
    ['/records/person/01944444-2000-7000-8000-000000000001', 'See relationship details'],
    ['/records/workspace_deployment/01944444-4000-7000-8000-000000000001', 'Deployment Code'],
  ];

  for (const [route, expectedText] of routes) {
    const res = await fetch(`${baseUrl}${route}`);
    assert.equal(res.status, 200, `${route} returned HTTP ${res.status}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${route} missing nosniff`);
    assert.equal(res.headers.get('x-frame-options'), 'DENY', `${route} missing X-Frame-Options`);
    const html = await res.text();
    assert.ok(html.includes('<html'), `${route} did not render HTML`);
    assert.ok(!html.includes('__next_error__'), `${route} rendered Next.js error boundary`);
    assert.ok(html.includes(expectedText), `${route} missing expected content "${expectedText}"`);
  }

  // 3. BFF Proxy routes (SSE stream handshake, NL filter, CSV dedupe preview, Stage-Gate 403 approval gate)
  for (const [path, key] of [['webhooks', 'subscriptions'], ['portals/tokens', 'portals']]) {
    const response = await fetch(`${baseUrl}/api/crm/${path}`);
    const data = await response.json();
    assert.equal(data.previewMode, true);
    assert.ok(Array.isArray(data[key]), path);
  }
  const preview = await fetch(`${baseUrl}/api/crm/gtm/config/diff`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bundle: { portal_branding: { brand_name: 'Sales' } } }),
  });
  const { diff } = await preview.json();
  assert.equal(diff.sample, true);
  assert.equal(diff.summary.added, 1);
  assert.equal(diff.changes[0].section, 'portal_branding');

  const sseRes = await fetch(`${baseUrl}/api/crm/events/stream`);
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
  const sseBody = await sseRes.text();
  assert.match(sseBody, /event: ready/);

  const nlRes = await fetch(`${baseUrl}/api/crm/nl-filter`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ object_slug: 'deal', query: 'open deals > $25k in proposal' }),
  });
  assert.equal(nlRes.status, 200);
  const nlJson = await nlRes.json();
  assert.equal(nlJson.ok, true);
  assert.ok(nlJson.chips.length >= 3);

  const csvRes = await fetch(`${baseUrl}/api/crm/bulk/csv`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      object_slug: 'company',
      unique_field: 'domain_norm',
      csv_text: 'Company Name,Domain\nAcme,acme.io',
      dry_run: true,
    }),
  });
  assert.equal(csvRes.status, 200);
  const csvJson = await csvRes.json();
  assert.equal(csvJson.creates, 1);

  const gateRes = await fetch(`${baseUrl}/api/crm/objects/deal/records/01944444-3000-7000-8000-000000000001`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stage_slug: 'negotiation' }),
  });
  assert.equal(gateRes.status, 403);
  const gateJson = await gateRes.json();
  assert.equal(gateJson.error.code, 'APPROVAL_REQUIRED');

  console.log(`SSR Smoke OK: ${routes.length} routes + /api/health + 7 BFF proxy checks passed on ${baseUrl}.`);
} catch (err) {
  console.error('SSR smoke failed:', err);
  if (logs) console.error('Next server output:\n', logs);
  process.exitCode = 1;
} finally {
  child.kill('SIGTERM');
}
