#!/usr/bin/env node
/**
 * End-to-end headless Chromium verification suite for Archway CRM.
 * Verifies:
 *  1. Desktop Wave E power-user ergonomics (?, J/K/E Quick Edit drawer, Columns popover, G P chord, Pipeline focus, Reports widgets).
 *  2. Wave G Website Forms & Agency Embeds Studio (/catalog?tab=forms preset selection + snippet generation).
 *  3. Responsive mobile (390x844) and tablet (768x1024) layout audit across 16 routes/tabs asserting 0px overflow and 0 console errors.
 *
 * Set CRM_E2E_SCREENSHOTS=/path/to/dir to save visual QA screenshots.
 * Set CRM_REQUIRE_BROWSER=1 to fail instead of skipping when no headless browse binary is installed.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_DIR = path.join(ROOT, 'apps/app');
const OUT_DIR = process.env.CRM_E2E_SCREENSHOTS ? path.resolve(process.env.CRM_E2E_SCREENSHOTS) : '';

function locateBrowseBinary() {
  const candidates = [
    process.env.CRM_BROWSE_BIN,
    path.join(os.homedir(), '.gemini/antigravity-cli/skills/gstack/browse/dist/browse'),
    path.join(os.homedir(), '.claude/skills/gstack/browse/dist/browse'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const BROWSE = locateBrowseBinary();
if (!BROWSE) {
  const msg = 'Skipping browser E2E suite (no browse binary found; set CRM_BROWSE_BIN or install gstack browse).';
  if (process.env.CRM_REQUIRE_BROWSER === '1') {
    console.error(msg);
    process.exit(1);
  }
  console.log(msg);
  process.exit(0);
}

if (OUT_DIR) {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 3080));
    });
    srv.on('error', reject);
  });
}

async function waitForHttp(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function runB(...args) {
  const { stdout } = await execFileAsync(BROWSE, args, { maxBuffer: 10 * 1024 * 1024 });
  return stdout.trim();
}

async function snap(filename) {
  if (!OUT_DIR) return;
  await runB('screenshot', path.join(OUT_DIR, filename));
}

const RESPONSIVE_ROUTES = [
  { name: 'today', path: '/today' },
  { name: 'ask', path: '/ask' },
  { name: 'inbox', path: '/inbox' },
  { name: 'pipeline', path: '/pipeline' },
  { name: 'directory-company', path: '/directory/company' },
  { name: 'record-360', path: '/records/company/01944444-0000-7000-8000-000000000001' },
  { name: 'reports', path: '/reports' },
  { name: 'catalog', path: '/catalog' },
  { name: 'catalog-forms', path: '/catalog?tab=forms' },
  { name: 'catalog-knowledge', path: '/catalog?tab=knowledge' },
  { name: 'catalog-studio', path: '/catalog?tab=studio' },
  { name: 'catalog-playbooks', path: '/catalog?tab=playbooks' },
  { name: 'catalog-calendars', path: '/catalog?tab=calendars' },
  { name: 'governance', path: '/governance' },
  { name: 'governance-runtime', path: '/governance?section=runtime' },
  { name: 'governance-mailboxes', path: '/governance?section=mailboxes' },
];

const port = await findFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const child = spawn(path.join(APP_DIR, 'node_modules/.bin/next'), ['start', '-H', '127.0.0.1', '-p', String(port)], {
  cwd: APP_DIR,
  env: { ...process.env, NODE_ENV: 'production', CRM_API_URL: '', ARCHWAY_CRM_API_URL: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});

try {
  await waitForHttp(`${baseUrl}/api/health`);
  await runB('goto', 'about:blank');
  await runB('console', '--clear');

  // 1. Desktop (1440x900) Wave E + Wave G E2E Flows
  await runB('viewport', '1440x900');
  await runB('goto', `${baseUrl}/directory/company`);
  await runB('wait', '--load');
  await runB('js', `document.documentElement.removeAttribute('data-ds-mode')`);
  await new Promise((r) => setTimeout(r, 350));

  // Keyboard shortcuts modal (?)
  await runB('js', `window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true }))`);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(
    await runB('js', `Boolean(document.querySelector('[role="dialog"][aria-label="Keyboard shortcuts"]'))`),
    'true',
    'Expected ? to open Keyboard shortcuts modal',
  );
  await runB('js', `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await new Promise((r) => setTimeout(r, 200));

  // Directory J + E Quick Edit Drawer
  await runB('js', `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }))`);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await runB('js', `Boolean(document.querySelector('tr[data-kbd-active="true"]'))`), 'true');
  await runB('js', `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true }))`);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(
    await runB('js', `Boolean(document.querySelector('[aria-label^="Quick preview:"] form button[type="submit"]'))`),
    'true',
    'Expected E to open Quick Edit drawer',
  );
  await runB('js', `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await new Promise((r) => setTimeout(r, 120));
  await runB('js', `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await new Promise((r) => setTimeout(r, 150));

  // G P chord -> Pipeline + J deal focus
  await runB('js', `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', bubbles: true }))`);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await runB('js', `Boolean(document.querySelector('.crm-chord-toast'))`), 'true');
  await runB('js', `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true }))`);
  let reachedPipeline = false;
  for (let i = 0; i < 30; i += 1) {
    if ((await runB('js', `location.pathname`)) === '/pipeline') {
      reachedPipeline = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(reachedPipeline, true, 'Expected G P chord to navigate to /pipeline');
  await new Promise((r) => setTimeout(r, 350));
  await runB('js', `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }))`);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await runB('js', `Boolean(document.querySelector('.crm-deal-card[data-kbd-active="true"]'))`), 'true');

  // Wave G/H: Starter Packs + Web Forms & Booking Embeds Studio (/catalog?tab=forms)
  await runB('goto', `${baseUrl}/catalog?tab=forms`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 450));
  const hasStarterPacks = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('B2B SaaS GTM') && document.body.textContent?.includes('Digital Agency & Studio'))`,
  );
  assert.equal(hasStarterPacks, 'true', 'Expected Workspace Starter Packs on /catalog?tab=forms');
  await runB('js', `
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Agency Project Brief'));
    if (btn) btn.click();
  `);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await runB('js', `document.getElementById('wf-slug')?.value`), 'agency_project_brief');
  await runB('js', `
    const submit = [...document.querySelectorAll('button[type="submit"]')].find((b) => b.textContent?.includes('Mint Form'));
    if (submit) submit.click();
  `);
  await new Promise((r) => setTimeout(r, 450));
  const hasIframeSnippet = await runB('js', `Boolean(document.querySelector('pre code')?.textContent?.includes('<iframe'))`);
  assert.equal(hasIframeSnippet, 'true', 'Expected Web Forms Studio to generate iframe embed snippet');

  // Wave I: Website & Product Intent Tracker (archway.js) snippet generation
  await runB('js', `
    const estBtn = [...document.querySelectorAll('button[type="submit"]')].find((b) => b.textContent?.includes('Mint Pricing Estimator'));
    if (estBtn) estBtn.click();
    const trkBtn = [...document.querySelectorAll('button[type="submit"]')].find((b) => b.textContent?.includes('Mint Intent Tracker'));
    if (trkBtn) trkBtn.click();
  `);
  await new Promise((r) => setTimeout(r, 450));
  const hasTrackerSnippet = await runB(
    'js',
    `Boolean([...document.querySelectorAll('pre code')].some((el) => el.textContent?.includes('archway.js')) && [...document.querySelectorAll('pre code')].some((el) => el.textContent?.includes('/estimate/')))`,
  );
  assert.equal(hasTrackerSnippet, 'true', 'Expected Intent Tracker (archway.js) and Pricing Estimator (/estimate/) snippets on /catalog?tab=forms');
  const hasLiveBrandPreview = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Live Buyer Portal Preview') && document.body.textContent?.includes('Chromeless Embed') && document.body.textContent?.includes('GTM ICP Scoring, Viewed vs. Skipped Pages') && document.body.textContent?.includes('Git-Backed GTM Config-as-Code') && document.body.textContent?.includes('Live 15-Second Buyer Journey Simulator'))`,
  );
  assert.equal(hasLiveBrandPreview, 'true', 'Expected Live Buyer Portal Preview, GTM ICP Scoring, GitOps Config, and Live Buyer Journey Simulator on /catalog?tab=forms');
  await runB('js', `
    const simBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Run Live Journey Test'));
    if (simBtn) simBtn.click();
  `);
  await new Promise((r) => setTimeout(r, 450));
  const hasSimSteps = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Origin locked: linkedin_post_engager') && document.body.textContent?.includes('Today Draft Queued'))`,
  );
  assert.equal(hasSimSteps, 'true', 'Expected Live 15-Second Buyer Journey Simulator to pass all 3 smoke-test steps');
  await snap('01-web-forms-studio-desktop.png');
  await runB('js', `document.documentElement.setAttribute('data-ds-mode', 'dark')`);
  await new Promise((r) => setTimeout(r, 150));
  await snap('02-web-forms-studio-dark.png');
  await runB('js', `document.documentElement.removeAttribute('data-ds-mode')`);

  // Wave J: Website Capture, Intent & Booking Funnel on /reports
  await runB('goto', `${baseUrl}/reports`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 400));
  const hasFunnelCard = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Website Capture, Intent & Booking Funnel') && document.body.textContent?.includes('Self-Reported Attribution') && document.body.textContent?.includes('Recurring Revenue & Renewal Radar') && document.body.textContent?.includes('GTM Router, Motion Lanes & Origin-Bucket ROI') && document.body.textContent?.includes('Closed-Lost Return Stroke') && document.body.textContent?.includes('Closed-Lost Revival Radar') && document.body.textContent?.includes('Buying Committee Multi-Threading Gaps'))`,
  );
  assert.equal(hasFunnelCard, 'true', 'Expected Website Funnel, Self-Reported Attribution, Renewal Radar, GTM Origin-Bucket ROI, Closed-Lost Revival Radar, and Buying Committee Multi-Threading Gaps cards on /reports');
  await runB('js', `
    const evBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Evidence Drop'));
    if (evBtn) evBtn.click();
  `);
  await new Promise((r) => setTimeout(r, 450));
  const hasEvidenceDrop = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Zero-PII Verified') && document.body.textContent?.includes('LinkedIn / X Post'))`,
  );
  assert.equal(hasEvidenceDrop, 'true', 'Expected Zero-PII Evidence Drop card after clicking Evidence Drop');
  await runB('js', `
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Executive Brief'));
    if (btn) btn.click();
  `);
  await new Promise((r) => setTimeout(r, 450));
  const hasDigestCard = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Executive GTM Review') && document.body.textContent?.includes('Priority Actions This Week') && document.body.textContent?.includes('GTM Command Center'))`,
  );
  assert.equal(hasDigestCard, 'true', 'Expected Executive GTM Review & Weekly Digest with GTM Command Center signals after clicking Executive Brief');
  await snap('04-reports-funnel-desktop.png');
  await runB('js', `document.documentElement.setAttribute('data-ds-mode', 'dark')`);
  await new Promise((r) => setTimeout(r, 150));
  await snap('05-reports-funnel-dark.png');
  await runB('js', `document.documentElement.removeAttribute('data-ds-mode')`);

  // Wave K: Team Alerts Studio on /catalog?tab=playbooks + White-Label Branding on /catalog?tab=forms + Pipeline Deal Health
  await runB('goto', `${baseUrl}/catalog?tab=playbooks`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 400));
  const hasTeamAlerts = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Real-Time Team Alerts') && document.body.textContent?.includes('Grade A Web Leads'))`,
  );
  assert.equal(hasTeamAlerts, 'true', 'Expected Real-Time Team Alerts & Outbound Webhooks Studio on /catalog?tab=playbooks');
  await snap('06-playbooks-alerts-desktop.png');

  await runB('goto', `${baseUrl}/pipeline`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 400));
  await snap('07-pipeline-health-desktop.png');

  // Wave O + Wave R: Directory computed rollups + dynamic motion-lane views
  await runB('goto', `${baseUrl}/directory/company`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 350));
  const hasMotionViews = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('HIGH Manual (') && document.body.textContent?.includes('Promoted ('))`,
  );
  assert.equal(hasMotionViews, 'true', 'Expected Dynamic Motion-Lane view chips on /directory/company');
  await snap('10-directory-lanes-desktop.png');

  await runB('goto', `${baseUrl}/directory/deal`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 400));
  const hasDealRollups = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Weighted') && document.body.textContent?.includes('Health'))`,
  );
  assert.equal(hasDealRollups, 'true', 'Expected Weighted and Health computed rollup columns on /directory/deal');
  await snap('08-directory-rollups-desktop.png');

  // Wave P: Live Sync & GTM Setup card on /inbox
  await runB('goto', `${baseUrl}/inbox`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 400));
  const hasSyncCard = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Live Sync & GTM Setup'))`,
  );
  assert.equal(hasSyncCard, 'true', 'Expected Live Sync & GTM Setup onboarding card on /inbox');
  await snap('09-inbox-sync-desktop.png');

  // Wave S: Living Account GTM Journey & Signal Brief card on Record 360
  await runB('goto', `${baseUrl}/records/company/01944444-0000-7000-8000-000000000001`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 450));
  const hasJourneyBrief = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('GTM Journey & Signal Brief') && document.body.textContent?.includes('Promote to HIGH'))`,
  );
  assert.equal(hasJourneyBrief, 'true', 'Expected Living Account GTM Journey & Signal Brief card on Record 360');
  await snap('11-record360-journey-desktop.png');

  // Wave T: Nightly GTM Knowledge Dreaming Loop on /catalog?tab=knowledge
  await runB('goto', `${baseUrl}/catalog?tab=knowledge`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 450));
  const hasDreamCard = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('GTM Knowledge Dreaming Loop') && document.body.textContent?.includes('Preview Dreaming Diff'))`,
  );
  assert.equal(hasDreamCard, 'true', 'Expected GTM Knowledge Dreaming Loop card on /catalog?tab=knowledge');
  await runB('js', `
    const dreamBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Preview Dreaming Diff'));
    if (dreamBtn) dreamBtn.click();
  `);
  await new Promise((r) => setTimeout(r, 450));
  const hasDreamDiff = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('knowledge/workspace/gtm-learnings.md') && document.body.textContent?.includes('Approve & Write'))`,
  );
  assert.equal(hasDreamDiff, 'true', 'Expected GTM Knowledge Dreaming diff preview and Approve & Write button on /catalog?tab=knowledge');
  await snap('12-knowledge-dreaming-desktop.png');

  // Wave U: Morning GTM Command Sweep on /today & Active Multi-Inbox Sequence Console on /inbox?tab=sequences
  await runB('goto', `${baseUrl}/today`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 450));
  const hasCommandStrip = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Morning GTM Command') && document.body.textContent?.includes('Run Morning GTM Sweep'))`,
  );
  assert.equal(hasCommandStrip, 'true', 'Expected Morning GTM Command strip on /today');
  await runB('js', `
    const sweepBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Run Morning GTM Sweep'));
    if (sweepBtn) sweepBtn.click();
  `);
  await new Promise((r) => setTimeout(r, 500));
  const hasSweepMetrics = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Revivals Ready') && document.body.textContent?.includes('Multi-thread 2 high-value deals'))`,
  );
  assert.equal(hasSweepMetrics, 'true', 'Expected Morning GTM Command Sweep results and action links on /today');
  await snap('13-today-command-sweep-desktop.png');

  await runB('goto', `${baseUrl}/inbox?tab=sequences`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 450));
  const hasRotationConsole = await runB(
    'js',
    `Boolean(
      document.body.textContent?.includes('Active Sequence Runs & Multi-Inbox Rotation') &&
      document.body.textContent?.includes('Customer & Support Guard') &&
      document.body.textContent?.includes('Auto-Paused on Reply') &&
      !document.body.textContent?.includes('No active sequence runs yet. Enroll a contact above')
    )`,
  );
  assert.equal(
    hasRotationConsole,
    'true',
    'Expected Active Sequence Runs & Multi-Inbox Rotation console with Customer & Support Guard and no duplicate empty table on /inbox?tab=sequences',
  );
  await snap('14-inbox-sequences-rotation-desktop.png');

  // 2. Responsive Audit (390x844 mobile + 768x1024 tablet across 16 routes/tabs)
  const viewports = [
    { label: 'mobile', size: '390x844' },
    { label: 'tablet', size: '768x1024' },
  ];
  let checkedCount = 0;
  for (const vp of viewports) {
    await runB('viewport', vp.size);
    for (const r of RESPONSIVE_ROUTES) {
      await runB('goto', `${baseUrl}${r.path}`);
      await runB('wait', '--load');
      await new Promise((res) => setTimeout(res, 250));
      const metricsRaw = await runB(
        'js',
        `JSON.stringify((() => {
          const vw = window.innerWidth;
          const docOverflow = document.documentElement.scrollWidth - vw;
          const bodyOverflow = document.body.scrollWidth - vw;
          let worstOffender = null;
          for (const el of document.querySelectorAll('main *, header *, .crm-page *')) {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            let p = el.parentElement;
            let insideScroller = false;
            while (p && p !== document.body) {
              const ov = getComputedStyle(p).overflowX;
              if (ov === 'auto' || ov === 'scroll') { insideScroller = true; break; }
              p = p.parentElement;
            }
            if (insideScroller) continue;
            if (rect.right > vw + 4) {
              if (!worstOffender || rect.right > worstOffender.right) {
                worstOffender = {
                  tag: el.tagName.toLowerCase(),
                  cls: String(el.className || '').slice(0, 60),
                  right: Math.round(rect.right),
                  vw,
                };
              }
            }
          }
          return { docOverflow, bodyOverflow, worstOffender };
        })())`,
      );
      const metrics = JSON.parse(metricsRaw);
      assert.equal(
        metrics.docOverflow,
        0,
        `Responsive docOverflow=${metrics.docOverflow} on ${vp.label}:${r.name} (${JSON.stringify(metrics.worstOffender)})`,
      );
      assert.equal(
        metrics.bodyOverflow,
        0,
        `Responsive bodyOverflow=${metrics.bodyOverflow} on ${vp.label}:${r.name}`,
      );
      assert.equal(
        metrics.worstOffender,
        null,
        `Responsive overflow offender on ${vp.label}:${r.name}: ${JSON.stringify(metrics.worstOffender)}`,
      );
      if (r.name === 'catalog-forms') {
        await snap(`03-web-forms-${vp.label}.png`);
      }
      checkedCount += 1;
    }
  }

  const consoleErrors = await runB('console', '--errors');
  assert.ok(
    !consoleErrors || consoleErrors.includes('(no console errors)'),
    `Unexpected browser console errors:\n${consoleErrors}`,
  );
  console.log(`CRM UI E2E OK: Wave E chords + Wave G Web Forms Studio + ${checkedCount}/${checkedCount} responsive checks (0px overflow, 0 console errors).`);
} finally {
  await runB('goto', 'about:blank').catch(() => {});
  child.kill('SIGTERM');
}
