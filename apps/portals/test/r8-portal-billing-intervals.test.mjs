import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const PORTALS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(PORTALS_DIR, 'dist/server/entry.mjs');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 4331));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // retry until server listens
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health`);
}

describe('Round 8 P0-2: Live Astro buyer quote & estimator portals render billing intervals', { skip: !existsSync(ENTRY) }, () => {
  let apiServer;
  let portalChild;
  let portalBaseUrl;

  before(async () => {
    const apiPort = await findFreePort();
    const portalPort = await findFreePort();
    portalBaseUrl = `http://127.0.0.1:${portalPort}`;

    const quotePayload = (id, billingInterval) => ({
      ok: true,
      branding: { brand_name: 'Archway Cloud', support_email: 'sales@archway.example' },
      quote: {
        id,
        version_num: 1,
        title: 'Core License Proposal',
        status: 'sent',
        total_cents: 120_000,
        currency: 'USD',
      },
      line_items: [
        {
          id: 'li-1',
          name: 'License',
          sku: 'CORE-LIC',
          quantity: 1,
          unit_price_cents: 120_000,
          discount_bps: 0,
          line_total_cents: 120_000,
          billing_interval: billingInterval,
        },
      ],
      deal: { id: 'deal-1', title: 'Core Deal', stage_slug: 'proposal' },
      company: { name: 'Orbit SaaS' },
      documents: [],
      milestones: [],
      comments: [],
      signers: [],
    });

    apiServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${apiPort}`);
      if (url.pathname === '/v1/public/quotes/tok_monthly') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(quotePayload('q-monthly', 'monthly')));
        return;
      }
      if (url.pathname === '/v1/public/quotes/tok_annual') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(quotePayload('q-annual', 'annual')));
        return;
      }
      if (url.pathname === '/v1/public/quotes/tok_mixed') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            branding: { brand_name: 'Archway Cloud' },
            quote: {
              id: 'q-mixed',
              version_num: 2,
              title: 'Mixed SaaS Order Form',
              status: 'sent',
              total_cents: 420_000,
              currency: 'USD',
            },
            line_items: [
              { id: 'li-1', name: 'Setup Fee', sku: 'SETUP', quantity: 1, unit_price_cents: 250_000, discount_bps: 0, line_total_cents: 250_000, billing_interval: 'one_time' },
              { id: 'li-2', name: 'Team Seats', sku: 'SEATS', quantity: 10, unit_price_cents: 5_000, discount_bps: 0, line_total_cents: 50_000, billing_interval: 'monthly' },
              { id: 'li-3', name: 'Platform Core', sku: 'CORE', quantity: 1, unit_price_cents: 120_000, discount_bps: 0, line_total_cents: 120_000, billing_interval: 'annual' },
            ],
            deal: { id: 'deal-2', title: 'Mixed Deal', stage_slug: 'proposal' },
            company: { name: 'Orbit SaaS' },
            documents: [],
            milestones: [],
            comments: [],
            signers: [],
          }),
        );
        return;
      }
      if (url.pathname === '/v1/public/estimator/tok_custom_est') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            branding: { brand_name: 'Archway Cloud' },
            estimator: {
              slug: 'custom-est',
              preset: 'custom',
              eyebrow: 'Pricing Estimator',
              title: 'Configure Plan',
              description: 'Select plan and cycle.',
              submit_label: 'Generate Proposal',
              annual_discount_pct: 15,
              booking_url: null,
              show_self_reported_attribution: false,
              packages: [
                {
                  id: 'annual_core',
                  name: 'Annual Core License',
                  description: 'Annual base license',
                  unit_label: 'workspace',
                  unit_price_cents: 120_000,
                  billing_interval: 'annual',
                  min_qty: 1,
                  max_qty: 10,
                  default_qty: 1,
                  included_by_default: true,
                },
              ],
            },
          }),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }));
    });

    await new Promise((resolve) => apiServer.listen(apiPort, '127.0.0.1', resolve));
    portalChild = spawn(process.execPath, [ENTRY], {
      cwd: PORTALS_DIR,
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(portalPort),
        CRM_API_URL: `http://127.0.0.1:${apiPort}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForHealth(portalBaseUrl);
  });

  after(async () => {
    portalChild?.kill('SIGTERM');
    await new Promise((resolve) => apiServer?.close(resolve));
  });

  it('renders distinct Monthly vs Annual buyer quote portal pages with Billing column and recurring summary', async () => {
    const monthlyRes = await fetch(`${portalBaseUrl}/q/tok_monthly`);
    const annualRes = await fetch(`${portalBaseUrl}/q/tok_annual`);
    assert.equal(monthlyRes.status, 200);
    assert.equal(annualRes.status, 200);

    const monthlyHtml = await monthlyRes.text();
    const annualHtml = await annualRes.text();
    assert.notEqual(monthlyHtml, annualHtml);

    assert.match(monthlyHtml, /<th[^>]*>Billing<\/th>/);
    assert.match(monthlyHtml, /Total \(Monthly\)/);
    assert.match(monthlyHtml, /\$1,200\.00 \/mo/);
    assert.match(monthlyHtml, /Monthly recurring/);
    assert.match(monthlyHtml, /Due initially/);

    assert.match(annualHtml, /<th[^>]*>Billing<\/th>/);
    assert.match(annualHtml, /Total \(Annual\)/);
    assert.match(annualHtml, /\$1,200\.00 \/yr/);
    assert.match(annualHtml, /Annual recurring/);
    assert.match(annualHtml, /12-month term/);
  });

  it('renders mixed one-time, monthly, annual, initial due, and TCV breakdown on buyer quote portal and estimator', async () => {
    const mixedRes = await fetch(`${portalBaseUrl}/q/tok_mixed`);
    assert.equal(mixedRes.status, 200);
    const mixedHtml = await mixedRes.text();
    assert.match(mixedHtml, /One-time charges/);
    assert.match(mixedHtml, /Monthly recurring/);
    assert.match(mixedHtml, /\$500\.00 \/mo/);
    assert.match(mixedHtml, /Annual recurring/);
    assert.match(mixedHtml, /\$1,200\.00 \/yr/);
    assert.match(mixedHtml, /Due initially/);
    assert.match(mixedHtml, /\$4,200\.00/);
    assert.match(mixedHtml, /Total contract value \(12 mo\)/);
    assert.match(mixedHtml, /\$9,700\.00/);

    const estRes = await fetch(`${portalBaseUrl}/estimate/tok_custom_est`);
    assert.equal(estRes.status, 200);
    const estHtml = await estRes.text();
    assert.match(estHtml, /\$1,200\.00\s+\/yr/);
    assert.match(estHtml, /Annual/);
    assert.match(estHtml, /Due initially/);
  });
});
