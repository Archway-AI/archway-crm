#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORTALS_DIR = path.join(ROOT, 'apps/portals');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 4322));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health`);
}

const port = await findFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const entry = path.join(PORTALS_DIR, 'dist/server/entry.mjs');

const child = spawn(process.execPath, [entry], {
  cwd: PORTALS_DIR,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
});

let logs = '';
child.stdout.on('data', (d) => { logs += d.toString(); });
child.stderr.on('data', (d) => { logs += d.toString(); });

try {
  await waitForHealth(baseUrl);

  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  const hJson = await health.json();
  assert.equal(hJson.ok, true);
  assert.equal(hJson.service, 'archway-crm-portals');

  const getRoutes = [
    ['/', 'Pricing estimator'],
    ['/q/demo', 'Winter coffee selection'],
    ['/apply/demo', 'Apply for B2B Wholesale'],
    ['/book/demo', 'Book a B2B Discovery Call'],
    ['/estimate/demo', 'Price your order'],
  ];

  for (const [route, expected] of getRoutes) {
    const res = await fetch(`${baseUrl}${route}`);
    assert.equal(res.status, 200, `${route} returned ${res.status}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    const html = await res.text();
    assert.ok(html.includes(expected), `${route} missing "${expected}"`);
    if (route === "/q/demo") assert.match(html, /name="submitted_by_email"/);
  }

  // Test POST flows (Quote acceptance, Wholesale application, Discovery booking)
  const unchecked = await fetch(`${baseUrl}/q/demo`, {
    method: 'POST',
    body: new URLSearchParams({ signer_name: 'Maya Chen', signer_email: 'maya@example.test' }),
  });
  const refusal = await unchecked.text();
  assert.ok(refusal.includes('Job title (optional)'));
  assert.ok(refusal.includes('Purchase order number (optional)'));
  assert.doesNotMatch(refusal, /Quote Accepted/);
  assert.match(refusal, /Confirm that you accept this quote/);
  assert.match(refusal, /name="accept_quote"[^>]*required/);
  assert.match(refusal, /value="Maya Chen"/);

  const quotePost = await fetch(`${baseUrl}/q/demo`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      accept_quote: 'yes',
      signer_name: 'Maya Chen',
      signer_email: 'maya@example.com',
      po_number: 'PO-2026-991',
    }),
  });
  assert.equal(quotePost.status, 200);
  assert.ok((await quotePost.text()).includes('Quote Accepted'));

  const docSharePost = await fetch(`${baseUrl}/q/demo`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      intent: 'share_document',
      doc_title: 'Signed PO #2026-991',
      doc_kind: 'order_form',
      doc_url: 'https://drive.google.com/file/d/po-991',
      submitted_by_name: 'Maya Chen',
    }),
  });
  assert.equal(docSharePost.status, 200);
  const docShareHtml = await docSharePost.text();
  assert.ok(docShareHtml.includes('Document Link Shared'));
  assert.ok(docShareHtml.includes('Signed PO #2026-991'));

  const applyPost = await fetch(`${baseUrl}/apply/demo`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      first_name: 'Jordan',
      email: 'jordan@blueridge.co',
      company_name: 'Blue Ridge Goods',
    }),
  });
  assert.equal(applyPost.status, 200);
  const receipt = await applyPost.text();
  assert.ok(receipt.includes('We have your application'));
  assert.ok(receipt.includes('Sample only. Nothing was sent.'));
  assert.ok(receipt.includes('href="/book/demo"'));

  const bookPost = await fetch(`${baseUrl}/book/demo`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      guest_name: 'Maya Chen',
      guest_email: 'maya@example.com',
      slot_start_at: '2026-12-23T15:00:00.000Z',
    }),
  });
  assert.equal(bookPost.status, 200);
  const booked = await bookPost.text();
  assert.ok(booked.includes('Your call is booked'));
  assert.match(booked, /10:00 AM EST.*10:30 AM EST.*Booked for maya@example.com/s);
  assert.ok(booked.includes('This is a sample confirmation.'));
  assert.match(booked, /booking-confirmation-mark.*Your call is booked.*Booked for.*Book another time.*<dt>Host.*<dt>Length<\/dt>\s*<dd>30 minutes<\/dd>.*<dt>Where/s);
  assert.match(booked, /<dt>Host<\/dt>\s*<dd>Not known<\/dd>/);
  assert.doesNotMatch(booked, /Open calendar link/);

  const unavailable = await fetch(`${baseUrl}/book/unavailable`);
  const unavailableHtml = await unavailable.text();
  assert.ok(unavailableHtml.includes('We could not check the calendar.'));
  assert.doesNotMatch(unavailableHtml, /name="slot_start_at"/);

  for (const [route, resource] of [
    ['/apply/unavailable', 'the application'],
    ['/estimate/unavailable', 'the estimate'],
    ['/q/unavailable', 'the quote'],
  ]) {
    const html = await (await fetch(baseUrl + route)).text();
    assert.ok(html.includes('We could not load ' + resource));
    assert.ok(html.includes('Try again'));
    assert.doesNotMatch(html, /<form method="post"/);
  }

  const refreshed = await fetch(`${baseUrl}/book/unavailable`, {
    method: 'POST',
    body: new URLSearchParams({
      intent: 'check-times',
      guest_name: 'Example Buyer',
      guest_email: 'buyer@example.test',
      company_name: 'Example Company',
      notes: 'Discuss delivery windows.',
    }),
  });
  const refreshedHtml = await refreshed.text();
  assert.match(refreshedHtml, /We could not check the calendar\./);
  assert.match(refreshedHtml, /value="Example Buyer"/);
  assert.match(refreshedHtml, /value="buyer@example.test"/);
  assert.match(refreshedHtml, /value="Example Company"/);
  assert.match(refreshedHtml, /Discuss delivery windows\./);
  assert.doesNotMatch(refreshedHtml, /name="slot_start_at"|Your call is booked/);

  const pdfRes = await fetch(`${baseUrl}/api/quote-pdf/demo`);
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  const pdfHead = new TextDecoder().decode((await pdfRes.arrayBuffer()).slice(0, 8));
  assert.ok(pdfHead.startsWith('%PDF-1.4'), `Unexpected PDF header: ${pdfHead}`);

  // Verify chromeless iframe embed mode relaxes X-Frame-Options ONLY on /apply/:token?embed=1 and /book/:token?embed=1
  const embedRes = await fetch(`${baseUrl}/apply/demo?embed=1`);
  assert.equal(embedRes.status, 200);
  assert.equal(embedRes.headers.get('x-frame-options'), null);
  assert.ok(String(embedRes.headers.get('content-security-policy') ?? '').includes('frame-ancestors'));
  const embedHtml = await embedRes.text();
  assert.ok(embedHtml.includes('data-embed="true"'));

  const bookEmbedRes = await fetch(
    `${baseUrl}/book/demo?embed=1&name=Maya%20Chen&email=maya%40northstar.io&company=Northstar`,
  );
  assert.equal(bookEmbedRes.status, 200);
  assert.equal(bookEmbedRes.headers.get('x-frame-options'), null);
  assert.ok(String(bookEmbedRes.headers.get('content-security-policy') ?? '').includes('frame-ancestors'));
  const bookEmbedHtml = await bookEmbedRes.text();
  assert.match(bookEmbedHtml, /<select name="timezone".*value="America\/New_York" selected.*value="America\/Chicago".*value="America\/Los_Angeles".*value="UTC"/s);
  assert.ok(bookEmbedHtml.includes('data-embed="true"'));
  assert.ok(bookEmbedHtml.includes('value="Maya Chen"'));
  assert.ok(bookEmbedHtml.includes('value="maya@northstar.io"'));

  const quoteEmbedRes = await fetch(`${baseUrl}/q/demo?embed=1`);
  assert.equal(quoteEmbedRes.status, 200);
  assert.equal(quoteEmbedRes.headers.get('x-frame-options'), null);
  assert.ok(String(quoteEmbedRes.headers.get('content-security-policy') ?? '').includes('frame-ancestors'));
  const quoteEmbedHtml = await quoteEmbedRes.text();
  assert.ok(quoteEmbedHtml.includes('data-embed="true"'));
  assert.ok(quoteEmbedHtml.includes('Book a call'));
  assert.ok(quoteEmbedHtml.includes('Plan and questions'));
  assert.ok(quoteEmbedHtml.includes('Signing order'));
  assert.ok(quoteEmbedHtml.includes('Share a file or link with us'));
  assert.ok(quoteEmbedHtml.includes('Everyone with this link can read questions.'));
  const room = await (await fetch(`${baseUrl}/q/demo`)).text();
  assert.match(room, /<select[^>]+aria-label="Quote step"/);
  for (const target of ['quote-review', 'documents', 'signature']) {
    assert.ok(room.includes(`value="#${target}"`) && room.includes(`id="${target}"`));
  }
  assert.ok(!quoteEmbedHtml.includes('role="progressbar"'));
  const estimate = await (await fetch(`${baseUrl}/estimate/demo`)).text();
  assert.ok(estimate.includes('Pay yearly') && estimate.includes('Pay monthly'));

  const estimateEmbedRes = await fetch(`${baseUrl}/estimate/demo?embed=1`);
  assert.equal(estimateEmbedRes.status, 200);
  assert.equal(estimateEmbedRes.headers.get('x-frame-options'), null);
  assert.ok(String(estimateEmbedRes.headers.get('content-security-policy') ?? '').includes('frame-ancestors'));
  const estimateEmbedHtml = await estimateEmbedRes.text();
  assert.ok(estimateEmbedHtml.includes('data-embed="true"'));

  console.log(`Astro Portals Smoke OK: 5 GET pages + form/booking/quote/estimator embed modes + 3 POST buyer flows + Quote PDF + /api/health passed on ${baseUrl}.`);
} catch (err) {
  console.error('Astro Portals smoke failed:', err);
  if (logs) console.error('Astro server output:\n', logs);
  process.exitCode = 1;
} finally {
  child.kill('SIGTERM');
}
