import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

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

function runInlineEstimatorScript(html, initialState) {
  const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const estimatorScript = scriptMatches.map((m) => m[1]).find((src) => src.includes('estimator-form'));
  assert.ok(estimatorScript, 'Expected SSR estimator HTML to include inline calculation script');

  const state = {
    cycle: initialState.cycle ?? 'annual',
    toggles: { ...(initialState.toggles ?? {}) },
    qtys: { ...(initialState.qtys ?? {}) },
  };
  const totalEl = { textContent: '' };
  const recEl = { textContent: '' };
  const oneEl = { textContent: '' };
  const warnEl = { textContent: '', hidden: true };
  const submitBtn = { disabled: false };
  const listeners = new Map();

  const formEl = {
    querySelector(selector) {
      if (selector === 'button[type="submit"]') return submitBtn;
      if (selector === 'input[name="billing_cycle"]:checked') return { value: state.cycle };
      const toggleMatch = /^\[data-pkg-toggle="([^"]+)"\]$/.exec(selector);
      if (toggleMatch) return { checked: Boolean(state.toggles[toggleMatch[1]]) };
      const qtyMatch = /^\[data-pkg-qty="([^"]+)"\]$/.exec(selector);
      if (qtyMatch) return { value: String(state.qtys[qtyMatch[1]] ?? 1) };
      return null;
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };

  const elementsById = {
    'estimator-form': formEl,
    'est-total': totalEl,
    'est-recurring': recEl,
    'est-onetime': oneEl,
    'est-compat-warn': warnEl,
  };

  vm.runInNewContext(estimatorScript, {
    document: { getElementById: (id) => elementsById[id] ?? null },
    Intl,
    JSON,
    Math,
    Boolean,
    parseInt,
  });

  const dispatch = (eventType = 'change') => {
    for (const fn of listeners.get(eventType) ?? []) fn();
  };

  return {
    state,
    totalEl,
    recEl,
    oneEl,
    warnEl,
    submitBtn,
    dispatch,
  };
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
      if (url.pathname === '/v1/public/estimator/tok_jpy' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            branding: { brand_name: 'Archway Japan' },
            estimator: {
              slug: 'jpy-est',
              preset: 'custom',
              currency: 'JPY',
              eyebrow: 'Pricing Estimator',
              title: 'Tokyo Workspace Plan',
              description: 'Zero-decimal JPY pricing.',
              submit_label: 'Get JPY Proposal',
              annual_discount_pct: 0,
              booking_url: null,
              show_self_reported_attribution: false,
              packages: [
                {
                  id: 'jpy_core',
                  name: 'Tokyo Core',
                  description: 'Annual JPY plan',
                  unit_label: 'workspace',
                  unit_price_cents: 25_000,
                  billing_interval: 'annual',
                  min_qty: 0,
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
      if (url.pathname === '/v1/public/estimator/tok_jpy/submit' && req.method === 'POST') {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            currency: 'JPY',
            quote_total_cents: 25_000,
            quote_room_url: 'https://portals.example/q/jpy-room',
            assigned_owner_id: 'kenji',
          }),
        );
        return;
      }
      if (url.pathname === '/v1/public/estimator/tok_eur' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            branding: { brand_name: 'Archway Europe' },
            estimator: {
              slug: 'eur-est',
              preset: 'custom',
              currency: 'EUR',
              eyebrow: 'Pricing Estimator',
              title: 'EU Workspace Plan',
              description: 'Two-decimal EUR pricing.',
              submit_label: 'Get EUR Proposal',
              annual_discount_pct: 0,
              booking_url: null,
              show_self_reported_attribution: false,
              packages: [
                {
                  id: 'eur_core',
                  name: 'EU Core',
                  description: 'Monthly EUR plan',
                  unit_label: 'workspace',
                  unit_price_cents: 50_000,
                  billing_interval: 'monthly',
                  min_qty: 0,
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
      if (url.pathname === '/v1/public/estimator/tok_eur/submit' && req.method === 'POST') {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            quote_total_cents: 50_000,
            quote_room_url: 'https://portals.example/q/eur-room',
            assigned_owner_id: 'claire',
          }),
        );
        return;
      }
      if (url.pathname === '/v1/public/estimator/tok_kwd' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            branding: { brand_name: 'Archway Gulf' },
            estimator: {
              slug: 'kwd-est',
              preset: 'custom',
              currency: 'KWD',
              eyebrow: 'Pricing Estimator',
              title: 'Kuwait Advisory Plan',
              description: 'Three-decimal KWD pricing.',
              submit_label: 'Get KWD Proposal',
              annual_discount_pct: 0,
              booking_url: null,
              show_self_reported_attribution: false,
              packages: [
                {
                  id: 'kwd_setup',
                  name: 'KWD Setup Package',
                  description: 'Three-decimal one-time fee',
                  unit_label: 'package',
                  unit_price_cents: 12_500,
                  billing_interval: 'one_time',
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
      if (url.pathname === '/v1/public/estimator/tok_kwd/submit' && req.method === 'POST') {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            currency: 'KWD',
            quote_total_cents: 12_500,
            quote_room_url: 'https://portals.example/q/kwd-room',
            assigned_owner_id: 'tariq',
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

  it('renders JPY (0-decimal), EUR (2-decimal), and KWD (3-decimal) estimator portals across SSR, inline script, and submission receipt', async () => {
    const jpyRes = await fetch(`${portalBaseUrl}/estimate/tok_jpy`);
    assert.equal(jpyRes.status, 200);
    const jpyHtml = await jpyRes.text();
    assert.match(jpyHtml, /¥25,000\s+\/yr/);
    assert.doesNotMatch(jpyHtml, /\$250\.00/);
    assert.doesNotMatch(jpyHtml, /Recurring \$0\.00/);

    const jpyRuntime = runInlineEstimatorScript(jpyHtml, {
      cycle: 'annual',
      toggles: { jpy_core: true },
      qtys: { jpy_core: 1 },
    });
    assert.equal(jpyRuntime.totalEl.textContent, '¥25,000 / yr');
    assert.equal(jpyRuntime.recEl.textContent, 'Annual recurring ¥25,000 /yr');
    assert.equal(jpyRuntime.oneEl.textContent, 'One-time ¥0');
    jpyRuntime.state.toggles.jpy_core = false;
    jpyRuntime.dispatch('change');
    assert.equal(jpyRuntime.recEl.textContent, 'Recurring ¥0');

    const jpyPost = await fetch(`${portalBaseUrl}/estimate/tok_jpy`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        billing_cycle: 'annual',
        pkg_enabled_jpy_core: '1',
        pkg_qty_jpy_core: '1',
        first_name: 'Hana',
        email: 'hana@tokyo.example',
        company_name: 'Tokyo Robotics',
      }),
    });
    assert.equal(jpyPost.status, 200);
    const jpyPostHtml = await jpyPost.text();
    assert.match(jpyPostHtml, /¥25,000/);
    assert.doesNotMatch(jpyPostHtml, /\$250\.00/);

    const eurRes = await fetch(`${portalBaseUrl}/estimate/tok_eur`);
    assert.equal(eurRes.status, 200);
    const eurHtml = await eurRes.text();
    assert.match(eurHtml, /€500\.00\s+\/mo/);
    assert.doesNotMatch(eurHtml, /\$500\.00/);
    assert.doesNotMatch(eurHtml, /Recurring \$0\.00/);

    const eurRuntime = runInlineEstimatorScript(eurHtml, {
      cycle: 'monthly',
      toggles: { eur_core: true },
      qtys: { eur_core: 1 },
    });
    assert.equal(eurRuntime.totalEl.textContent, '€500.00 / mo');
    assert.equal(eurRuntime.recEl.textContent, 'Monthly recurring €500.00 /mo');
    assert.equal(eurRuntime.oneEl.textContent, 'One-time €0.00');
    eurRuntime.state.cycle = 'annual';
    eurRuntime.dispatch('change');
    assert.equal(eurRuntime.totalEl.textContent, '€6,000.00 / yr');
    eurRuntime.state.toggles.eur_core = false;
    eurRuntime.dispatch('change');
    assert.equal(eurRuntime.recEl.textContent, 'Recurring €0.00');

    const eurPost = await fetch(`${portalBaseUrl}/estimate/tok_eur`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        billing_cycle: 'monthly',
        pkg_enabled_eur_core: '1',
        pkg_qty_eur_core: '1',
        first_name: 'Claire',
        email: 'claire@paris.example',
        company_name: 'Paris Cloud',
      }),
    });
    assert.equal(eurPost.status, 200);
    const eurPostHtml = await eurPost.text();
    assert.match(eurPostHtml, /€500\.00/);
    assert.doesNotMatch(eurPostHtml, /\$500\.00/);

    const kwdRes = await fetch(`${portalBaseUrl}/estimate/tok_kwd`);
    assert.equal(kwdRes.status, 200);
    const kwdHtml = await kwdRes.text();
    assert.match(kwdHtml, /KWD 12\.500/);
    assert.doesNotMatch(kwdHtml, /\$125\.00/);
    assert.doesNotMatch(kwdHtml, /Recurring \$0\.00/);

    const kwdRuntime = runInlineEstimatorScript(kwdHtml, {
      cycle: 'annual',
      toggles: { kwd_setup: true },
      qtys: { kwd_setup: 1 },
    });
    assert.equal(kwdRuntime.totalEl.textContent, 'KWD 12.500');
    assert.equal(kwdRuntime.oneEl.textContent, 'One-time KWD 12.500');
    assert.equal(kwdRuntime.recEl.textContent, 'Recurring KWD 0.000');

    const kwdPost = await fetch(`${portalBaseUrl}/estimate/tok_kwd`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        billing_cycle: 'annual',
        pkg_enabled_kwd_setup: '1',
        pkg_qty_kwd_setup: '1',
        first_name: 'Tariq',
        email: 'tariq@kuwait.example',
        company_name: 'Gulf Ventures',
      }),
    });
    assert.equal(kwdPost.status, 200);
    const kwdPostHtml = await kwdPost.text();
    assert.match(kwdPostHtml, /KWD 12\.500/);
    assert.doesNotMatch(kwdPostHtml, /\$125\.00/);
  });
});
