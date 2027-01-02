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
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 4325));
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

describe('Buyer portals Turnstile, estimator embed, checkout CTA, and upstream error handling', { skip: !existsSync(ENTRY) }, () => {
  let apiServer;
  let portalChild;
  let portalBaseUrl;
  const submittedFormPayloads = [];

  before(async () => {
    const apiPort = await findFreePort();
    const portalPort = await findFreePort();
    portalBaseUrl = `http://127.0.0.1:${portalPort}`;

    apiServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${apiPort}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (url.pathname === '/v1/public/forms/tok_turnstile' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            form: {
              slug: 'partner-intake',
              title: 'Partner Application',
              turnstile_required: true,
              turnstile_site_key: '0x4AAAAAA_test_site_key',
            },
          }));
          return;
        }
        if (url.pathname === '/v1/public/forms/tok_turnstile/submit' && req.method === 'POST') {
          const parsed = JSON.parse(raw);
          submittedFormPayloads.push(parsed);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, success_message: 'Verified and received.' }));
          return;
        }
        if (url.pathname === '/v1/public/forms/tok_bad_gateway' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, form: { slug: 'bad-gw', title: 'Bad GW Form' } }));
          return;
        }
        if (url.pathname === '/v1/public/forms/tok_bad_gateway/submit' && req.method === 'POST') {
          res.writeHead(502, { 'content-type': 'text/html' });
          res.end('<html><body>502 Bad Gateway</body></html>');
          return;
        }
        if (url.pathname === '/v1/public/estimator/tok_bad_gateway' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            estimator: {
              slug: 'est',
              title: 'Bad GW Estimator',
              packages: [
                {
                  id: 'core',
                  name: 'Core',
                  description: 'Core plan',
                  unit_label: 'seat',
                  unit_price_cents: 10000,
                  billing_interval: 'monthly',
                  min_qty: 1,
                  max_qty: 10,
                  default_qty: 1,
                  included_by_default: true,
                },
              ],
            },
          }));
          return;
        }
        if (url.pathname === '/v1/public/estimator/tok_bad_gateway/submit' && req.method === 'POST') {
          res.writeHead(502, { 'content-type': 'text/html' });
          res.end('<html><body>502 Bad Gateway</body></html>');
          return;
        }
        if (url.pathname === '/v1/public/quotes/tok_checkout' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            quote: {
              id: '00000000-0000-4000-8000-000000000077',
              version_num: 1,
              title: 'Accepted Quote with Checkout',
              status: 'accepted',
              total_cents: 250_000,
              currency: 'USD',
              payment_status: 'unpaid',
              payment_checkout_url: 'https://checkout.stripe.com/c/pay/cs_test_123',
            },
            deal: { id: '00000000-0000-4000-8000-000000000078', title: 'Deal', stage_slug: 'proposal' },
            company: { name: 'Northstar' },
            line_items: [],
          }));
          return;
        }
        if (url.pathname === '/v1/public/quotes/tok_draft_preview' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            quote: {
              id: '00000000-0000-4000-8000-000000000081',
              version_num: 1,
              title: 'Draft Proposal v1',
              status: 'draft',
              total_cents: 150_000,
              currency: 'USD',
            },
            deal: { id: '00000000-0000-4000-8000-000000000082', title: 'Deal', stage_slug: 'proposal' },
            company: { name: 'Northstar' },
            line_items: [],
          }));
          return;
        }
        if (url.pathname === '/v1/public/quotes/tok_pending_approval_preview' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            quote: {
              id: '00000000-0000-4000-8000-000000000083',
              version_num: 2,
              title: 'Pending Approval Quote v2',
              status: 'pending_approval',
              total_cents: 250_000,
              currency: 'USD',
            },
            deal: { id: '00000000-0000-4000-8000-000000000084', title: 'Deal', stage_slug: 'proposal' },
            company: { name: 'Northstar' },
            line_items: [],
          }));
          return;
        }
        if (url.pathname === '/v1/public/quotes/tok_expired_sent' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            quote: {
              id: '00000000-0000-4000-8000-000000000085',
              version_num: 1,
              title: 'Expired Issued Quote',
              status: 'sent',
              expires_at: '2020-01-01T00:00:00.000Z',
              total_cents: 100_000,
              currency: 'USD',
            },
            deal: { id: '00000000-0000-4000-8000-000000000086', title: 'Deal', stage_slug: 'proposal' },
            company: { name: 'Northstar' },
            line_items: [],
          }));
          return;
        }
        if (url.pathname === '/v1/public/quotes/tok_bad_gateway' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            quote: {
              id: '00000000-0000-4000-8000-000000000079',
              version_num: 1,
              title: 'Quote',
              status: 'sent',
              total_cents: 100_000,
              currency: 'USD',
            },
            deal: { id: '00000000-0000-4000-8000-000000000080', title: 'Deal', stage_slug: 'proposal' },
            company: { name: 'Northstar' },
            line_items: [],
          }));
          return;
        }
        if (url.pathname === '/v1/public/quotes/tok_bad_gateway/accept' && req.method === 'POST') {
          res.writeHead(502, { 'content-type': 'text/html' });
          res.end('<html><body>502 Bad Gateway</body></html>');
          return;
        }
        if (url.pathname === '/v1/public/bookings/tok_cal_unavailable/slots' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            availability_status: 'verified',
            external_calendar_synced: true,
            external_calendar_provider: 'google_calendar',
            working_hours_only: false,
            timezone: 'America/New_York',
            booking_meta: { title: 'Book a Discovery Call', duration_minutes: 30 },
            slots: [
              { start_at: '2026-12-23T15:00:00.000Z', day_label: 'Wed 23 Dec', time_label: '10:00 AM EST', duration_minutes: 30 },
            ],
          }));
          return;
        }
        if (url.pathname === '/v1/public/bookings/tok_cal_unavailable' && req.method === 'POST') {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: false,
            error: {
              code: 'CALENDAR_AVAILABILITY_UNAVAILABLE',
              message: 'External calendar availability could not be verified right now.',
              retryable: true,
            },
          }));
          return;
        }
        if (
          (url.pathname === '/v1/public/bookings/tok_pending_confirm/slots' ||
            url.pathname === '/v1/public/bookings/tok_booked_confirmed/slots') &&
          req.method === 'GET'
        ) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            availability_status: 'verified',
            external_calendar_synced: true,
            external_calendar_provider: 'google_calendar',
            working_hours_only: false,
            timezone: 'America/New_York',
            booking_meta: { title: 'Book a Discovery Call', duration_minutes: 30, host_name: 'Alice Rivera' },
            slots: [
              { start_at: '2026-12-23T15:00:00.000Z', day_label: 'Wed 23 Dec', time_label: '10:00 AM EST', duration_minutes: 30 },
            ],
          }));
          return;
        }
        if (url.pathname === '/v1/public/bookings/tok_pending_confirm' && req.method === 'POST') {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            delivery_pending: true,
            pending_effects: ['calendar_created', 'mail_sent'],
            calendar_event: null,
          }));
          return;
        }
        if (url.pathname === '/v1/public/bookings/tok_booked_confirmed' && req.method === 'POST') {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            delivery_pending: false,
            calendar_event: {
              htmlLink: 'https://calendar.example/event/confirmed',
              meetingLink: 'https://meet.example/confirmed',
            },
          }));
          return;
        }
        if (url.pathname.includes('tok_drop_conn')) {
          req.socket.destroy();
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
      });
    });

    await new Promise((resolve) => apiServer.listen(apiPort, '127.0.0.1', resolve));

    portalChild = spawn(process.execPath, [ENTRY], {
      cwd: PORTALS_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(portalPort),
        CRM_API_URL: `http://127.0.0.1:${apiPort}`,
      },
    });
    await waitForHealth(portalBaseUrl);
  });

  after(async () => {
    portalChild?.kill('SIGTERM');
    await new Promise((resolve) => apiServer?.close(resolve));
  });

  it('renders real Cloudflare Turnstile script + widget and forwards cf-turnstile-response as turnstile_token', async () => {
    const getRes = await fetch(`${portalBaseUrl}/apply/tok_turnstile`);
    assert.equal(getRes.status, 200);
    const html = await getRes.text();
    assert.ok(html.includes('https://challenges.cloudflare.com/turnstile/v0/api.js'));
    assert.ok(html.includes('class="cf-turnstile"'));
    assert.ok(html.includes('data-sitekey="0x4AAAAAA_test_site_key"'));

    const postRes = await fetch(`${portalBaseUrl}/apply/tok_turnstile`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        first_name: 'Maya',
        email: 'maya@northstar.example',
        company_name: 'Northstar',
        'cf-turnstile-response': 'cf_tok_abc123',
      }),
    });
    assert.equal(postRes.status, 200);
    const postHtml = await postRes.text();
    assert.ok(postHtml.includes('Verified and received.'));
    assert.equal(submittedFormPayloads.length, 1);
    assert.equal(submittedFormPayloads[0].turnstile_token, 'cf_tok_abc123');
  });

  it('renders Pay via Checkout CTA on accepted quotes with https payment_checkout_url', async () => {
    const res = await fetch(`${portalBaseUrl}/q/tok_checkout`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Pay via Checkout'));
    assert.ok(html.includes('href="https://checkout.stripe.com/c/pay/cs_test_123"'));
  });

  it('allows iframe embedding on /estimate/:token?embed=1 and lists Pricing estimator on /', async () => {
    const indexHtml = await (await fetch(`${portalBaseUrl}/`)).text();
    assert.ok(indexHtml.includes('href="/estimate/demo"'));
    assert.ok(indexHtml.includes('Pricing estimator'));

    const embedRes = await fetch(`${portalBaseUrl}/estimate/demo?embed=1`);
    assert.equal(embedRes.status, 200);
    assert.equal(embedRes.headers.get('x-frame-options'), null);
    assert.ok(String(embedRes.headers.get('content-security-policy') ?? '').includes('frame-ancestors'));
  });

  it('handles upstream 502 HTML and dropped connections without raw 500 crashes', async () => {
    const form502 = await fetch(`${portalBaseUrl}/apply/tok_bad_gateway`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ first_name: 'Maya', email: 'maya@example.com', company_name: 'Acme' }),
    });
    assert.equal(form502.status, 200);
    assert.ok((await form502.text()).includes('Check with the recipient before sending again'));

    const est502 = await fetch(`${portalBaseUrl}/estimate/tok_bad_gateway`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        first_name: 'Maya',
        email: 'maya@example.com',
        company_name: 'Acme',
        pkg_enabled_core: '1',
        pkg_qty_core: '2',
      }),
    });
    assert.equal(est502.status, 200);
    assert.ok((await est502.text()).includes('The proposal may already exist'));

    const quote502 = await fetch(`${portalBaseUrl}/q/tok_bad_gateway`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        accept_quote: 'yes',
        signer_name: 'Maya',
        signer_email: 'maya@example.com',
      }),
    });
    assert.equal(quote502.status, 200);
    assert.ok((await quote502.text()).includes('could not confirm your signature'));

    const pdfDrop = await fetch(`${portalBaseUrl}/api/quote-pdf/tok_drop_conn`);
    assert.equal(pdfDrop.status, 502);
    assert.equal(await pdfDrop.text(), 'Quote PDF unavailable');

    const docDrop = await fetch(`${portalBaseUrl}/api/quote-doc/tok_drop_conn/doc-1`);
    assert.equal(docDrop.status, 502);
    assert.equal(await docDrop.text(), 'Document unavailable');
  });

  it('returns a clean 400 error message on malformed POST payloads to /book/:token instead of 500', async () => {
    const jsonPost = await fetch(`${portalBaseUrl}/book/demo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"bad":"payload"}',
    });
    assert.equal(jsonPost.status, 400);
    const jsonHtml = await jsonPost.text();
    assert.ok(jsonHtml.includes('Could not read your booking submission. Please try again.'), jsonHtml);

    const brokenMultipart = await fetch(`${portalBaseUrl}/book/demo`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=---broken-boundary' },
      body: 'not valid multipart content',
    });
    assert.equal(brokenMultipart.status, 400);
    const multipartHtml = await brokenMultipart.text();
    assert.ok(multipartHtml.includes('Could not read your booking submission. Please try again.'), multipartHtml);
  });

  it('renders calendar-unavailable retry UX with preserved draft on POST 503 CALENDAR_AVAILABILITY_UNAVAILABLE', async () => {
    const res = await fetch(`${portalBaseUrl}/book/tok_cal_unavailable`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        slot_start_at: '2026-12-23T15:00:00.000Z',
        guest_name: 'Maya Chen',
        guest_email: 'maya@northstar.example',
        company_name: 'Northstar',
        notes: 'Discuss rollout timeline',
        timezone: 'America/New_York',
      }),
    });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('We could not check the calendar.'), html);
    assert.match(html, /name="intent" value="check-times"[^>]*>\s*Try again/);
    assert.ok(html.includes('value="Maya Chen"'), html);
    assert.ok(html.includes('value="maya@northstar.example"'), html);
    assert.ok(html.includes('value="Northstar"'), html);
    assert.ok(html.includes('Discuss rollout timeline'), html);
    assert.equal(html.includes('The booking may have gone through'), false, 'must not show unconfirmed warning for retryable 503');
  });

  it('R4 P0-5: renders pending confirmation state on 201 delivery_pending=true and confirmed booked state on delivery_pending=false', async () => {
    const pendingRes = await fetch(`${portalBaseUrl}/book/tok_pending_confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        slot_start_at: '2026-12-23T15:00:00.000Z',
        guest_name: 'Maya Chen',
        guest_email: 'maya@northstar.example',
        timezone: 'America/New_York',
      }),
    });
    assert.equal(pendingRes.status, 200);
    const pendingHtml = await pendingRes.text();
    assert.ok(pendingHtml.includes('Your time is reserved'), pendingHtml);
    assert.ok(pendingHtml.includes('Your calendar invite and confirmation email are being finalized.'), pendingHtml);
    assert.ok(pendingHtml.includes('Confirmation pending'), pendingHtml);
    assert.ok(pendingHtml.includes('data-pending="true"'), pendingHtml);
    assert.equal(pendingHtml.includes('Your call is booked'), false, 'pending state must not claim call is fully booked');

    const confirmedRes = await fetch(`${portalBaseUrl}/book/tok_booked_confirmed`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        slot_start_at: '2026-12-23T15:00:00.000Z',
        guest_name: 'Maya Chen',
        guest_email: 'maya@northstar.example',
        timezone: 'America/New_York',
      }),
    });
    assert.equal(confirmedRes.status, 200);
    const confirmedHtml = await confirmedRes.text();
    assert.ok(confirmedHtml.includes('Your call is booked'), confirmedHtml);
    assert.ok(confirmedHtml.includes('https://meet.example/confirmed'), confirmedHtml);
    assert.equal(confirmedHtml.includes('Your time is reserved'), false);
  });

  it('R6 P0-3: renders read-only preview banner with zero signature form for draft, pending_approval, and expired quotes (only sent quotes render #signature)', async () => {
    const draftRes = await fetch(`${portalBaseUrl}/q/tok_draft_preview`);
    assert.equal(draftRes.status, 200);
    const draftHtml = await draftRes.text();
    assert.ok(draftHtml.includes('Draft preview — not yet issued for signature'), draftHtml);
    assert.equal(draftHtml.includes('id="signature"'), false, 'Draft quote must NOT render signature section');
    assert.equal(draftHtml.includes('name="accept_quote"'), false, 'Draft quote must NOT render accept_quote form');

    const pendingRes = await fetch(`${portalBaseUrl}/q/tok_pending_approval_preview`);
    assert.equal(pendingRes.status, 200);
    const pendingHtml = await pendingRes.text();
    assert.ok(pendingHtml.includes('Pending internal approval — not yet issued for signature'), pendingHtml);
    assert.equal(pendingHtml.includes('id="signature"'), false, 'Pending approval quote must NOT render signature section');
    assert.equal(pendingHtml.includes('name="accept_quote"'), false, 'Pending approval quote must NOT render accept_quote form');

    const expiredRes = await fetch(`${portalBaseUrl}/q/tok_expired_sent`);
    assert.equal(expiredRes.status, 200);
    const expiredHtml = await expiredRes.text();
    assert.ok(expiredHtml.includes('This quote has expired'), expiredHtml);
    assert.equal(expiredHtml.includes('id="signature"'), false, 'Expired quote must NOT render signature section');

    const sentRes = await fetch(`${portalBaseUrl}/q/tok_bad_gateway`);
    assert.equal(sentRes.status, 200);
    const sentHtml = await sentRes.text();
    assert.ok(sentHtml.includes('id="signature"'), 'Issued sent quote MUST render signature section');
    assert.ok(sentHtml.includes('name="accept_quote"'), 'Issued sent quote MUST render accept_quote form');
  });

  it('derives self-hosted discovery links in /llms.txt fallback without hardcoded archwayai.com URLs', async () => {
    const res = await fetch(`${portalBaseUrl}/llms.txt`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes(`- Buyer Portals: ${portalBaseUrl}`), body);
    assert.ok(body.includes('- Workspace UI: http://127.0.0.1:3020'), body);
    assert.equal(body.includes('archwayai.com'), false, body);
  });
});
