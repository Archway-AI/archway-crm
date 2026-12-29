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
import { createRequire } from 'node:module';
import { checkEstimatePeriod } from '../apps/portals/test/estimate.browser.mjs';
import { checkCommentSides, checkQuoteSync } from '../apps/portals/test/quote.browser.mjs';
import { checkQuoteShareRefusal, checkFormRedirect, checkRefusedRules, checkTeamMembers, checkSellerComments, checkRoutingCollision, checkSettingsDrafts, checkBuyerLinks, checkFormRevoke, checkRules, checkRoles, checkSlack, checkSequenceDrafts } from '../apps/app/test/settings.browser.mjs';
import { checkDeliveryScreens } from '../apps/app/test/record-panel.browser.mjs';
import { checkDirectoryRefresh } from '../apps/app/test/directory-refresh.browser.mjs';
import { checkDecisionContext, checkPipelineQuestions, checkDailyWorkspaces } from '../apps/app/test/daily-workspaces.browser.mjs';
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
  { name: 'record-360', path: '/records/company/01944444-1000-7000-8000-000000000001' },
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
  const { chromium } = createRequire(path.resolve(BROWSE))('playwright');
  const browser = await chromium.launch({ executablePath: process.env.GSTACK_CHROMIUM_PATH });
  try {
    const portalPort = await findFreePort();
    const origin = `http://127.0.0.1:${portalPort}`;
    const portal = spawn(process.execPath, ['dist/server/entry.mjs'], {
      cwd: path.join(ROOT, 'apps/portals'),
      env: { ...process.env, HOST:'127.0.0.1', PORT:String(portalPort), CRM_API_URL:'' },
    });
    try {
      await waitForHttp(origin + '/q/demo');
      const page = await browser.newPage();
      await checkEstimatePeriod(page, origin);
      await checkCommentSides(page, origin);
      const syncPage = await browser.newPage();
      await checkQuoteSync(syncPage, origin);
      await syncPage.close();
      await page.close();
    } finally {
      portal.kill();
    }
    const paths = {
      checkRecordPanel: '/records/company/01944444-1000-7000-8000-000000000001',
      checkToday: '/today',
      checkInbox: '/inbox',
    };
    await checkDeliveryScreens(async name => {
      const page = await browser.newPage();
      await page.route('**/*', route => route.request().url().startsWith(baseUrl + '/') ? route.continue() : route.abort());
      await page.goto(baseUrl + paths[name]);
      await page.waitForLoadState('networkidle');
      return page;
    });
    const alerts = await browser.newPage();
    await alerts.route('**/*', route => route.request().url().startsWith(baseUrl + '/') ? route.continue() : route.abort());
    await alerts.route('**/api/crm/webhooks', route => route.fulfill({json:{ok:true,subscriptions:[{
      id:'saved',name:'Saved lead alert',status:'active',target_url:'https://example.test/private',
      event_types_json:['crm_record_created'],
    }]}}));
    await alerts.goto(baseUrl+'/catalog?tab=playbooks');
    await alerts.getByText('Saved lead alert',{exact:true}).first().waitFor();
    await alerts.getByText('Your own service', {exact:true}).first().waitFor();
    await alerts.getByRole('button',{name:'Edit',exact:true}).first().click();
    const editor = alerts.getByRole('dialog');
    assert.match(await editor.innerText(), /example\.test/);
    assert.doesNotMatch(await editor.innerText(), /\/private/);
    await editor.getByRole('button',{name:'Cancel',exact:true}).click();
    await alerts.getByRole('button',{name:'New alert',exact:true}).click();
    const assignments = alerts.getByRole('checkbox', { name: 'New lead assignments', exact: true });
    assert.equal(await assignments.isChecked(), true);
    assert.match(await alerts.locator('#wh-events').inputValue(), /crm_lead_routed/);
    await assignments.click();
    assert.equal(await assignments.isChecked(), false);
    assert.doesNotMatch(await alerts.locator('#wh-events').inputValue(), /crm_lead_routed/);
    await alerts.goto(baseUrl+'/governance?section=mailboxes');
    await alerts.getByRole('button',{name:'Set up',exact:true}).click();
    await alerts.getByLabel('Incoming server',{exact:true}).waitFor();
    assert.equal(await alerts.getByLabel('App password',{exact:true}).getAttribute('type'),'password');
    await alerts.setViewportSize({width: 1440, height: 900});
    await checkSellerComments(alerts, baseUrl);
    await checkQuoteShareRefusal(alerts, baseUrl);
    await checkBuyerLinks(alerts, baseUrl);
    await checkBuyerLinks(alerts, baseUrl, true);
    await checkBuyerLinks(alerts, baseUrl, false, true);
    await checkFormRevoke(alerts, baseUrl);
    await alerts.goto(baseUrl + '/catalog?tab=capture_rules');
    await checkRules(alerts);
    await checkSlack(alerts, baseUrl);
    await checkRoutingCollision(alerts, baseUrl);
    await checkSettingsDrafts(alerts, baseUrl);
    await checkTeamMembers(alerts, baseUrl);
    await checkTeamMembers(alerts, baseUrl, true);
    await checkRefusedRules(alerts, baseUrl);
    await checkFormRedirect(alerts, baseUrl);
    await checkRoles(alerts, baseUrl);
    await checkSequenceDrafts(alerts, baseUrl);
    await checkDecisionContext(alerts, baseUrl);
    await checkPipelineQuestions(alerts, baseUrl);
    await alerts.close();
    console.log('Delivery and saved alert checks passed');
    await checkDailyWorkspaces(browser, baseUrl);
    await checkDirectoryRefresh(browser);
    console.log('Daily workspace interaction and panel checks passed');
  } finally {
    await browser.close();
  }
  await runB('goto', 'about:blank');
  await runB('console', '--clear');

  // 1. Desktop (1440x900) Wave E + Wave G E2E Flows
  await runB('viewport', '1440x900');
  await runB('goto', `${baseUrl}/directory/company`);
  await runB('wait', '--load');
  await runB('js', `document.documentElement.removeAttribute('data-ds-mode')`);
  // The shortcut handler hydrates before the lazily loaded dialog. Dispatch
  // only until the handler consumes the key, then wait for the title.
  const deadline = Date.now() + 5000;
  let handled = false;
  let visible = false;
  while (Date.now() < deadline && !visible) {
    if (!handled) {
      handled = await runB('js', `!window.dispatchEvent(new KeyboardEvent('keydown', {
        key: '?', shiftKey: true, bubbles: true, cancelable: true
      }))`) === 'true';
    }
    await new Promise((r) => setTimeout(r, 100));
    visible = await runB('js', `document.querySelector('[role="dialog"]')?.textContent.includes('Keyboard shortcuts') ?? false`) === 'true';
  }
  assert.ok(handled && visible, 'Expected ? to open Keyboard shortcuts modal');
  await runB('js', `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await new Promise((r) => setTimeout(r, 200));

  // Directory J + E Quick Edit Drawer
  await runB('js', `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }))`);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await runB('js', `Boolean(document.querySelector('tr[data-kbd-active="true"]'))`), 'true');
  await runB('js', `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true }))`);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(
    await runB('js', `Boolean(document.querySelector('.aui-side-panel [aria-label="Quick edit record properties"] form button[type="submit"]'))`),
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

  for (const width of [1440, 390, 320]) {
    await runB('viewport', width + 'x900');
    const fits = await runB('js', `(() => {
      const card = document.querySelector('.crm-deal-card');
      const name = card.querySelector('.crm-name-line');
      const saved = name.textContent;
      try {
        name.textContent = 'InternationalDistribution'.repeat(9);
        return card.scrollWidth <= card.clientWidth + 1;
      } finally { name.textContent = saved; }
    })()`);
    assert.equal(fits, 'true', 'Long deal names must fit at ' + width);
  }
  await runB('viewport', '1440x900');

  // Wave G/H: Starter Packs + Web Forms & Booking Embeds Studio (/catalog?tab=forms)
  await runB('goto', `${baseUrl}/catalog?tab=forms`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 450));
  async function choose(label) {
    await runB('js', `const el=[...document.querySelectorAll('button,[role=tab],summary')].find(b=>b.offsetWidth && (b.matches('[role=tab]') ? b.querySelector('span')?.innerText ?? b.innerText : b.innerText).trim()===${JSON.stringify(label)});if(el.getAttribute("role")==="tab") el.dispatchEvent(new MouseEvent("mousedown",{bubbles:true,button:0}));else el.click()`);
    await new Promise(resolve=>setTimeout(resolve,250));
  }
  await choose('More');
  await choose('Setup');
  const hasStarterPacks = await runB(
    'js',
    `['Software sales', 'Digital Agency & Studio', 'B2B Wholesale & Distribution'].every(name => document.body.innerText.includes(name))`,
  );
  assert.equal(hasStarterPacks, 'true', 'Expected Workspace Starter Packs on /catalog?tab=forms');
  await choose('Web forms');
  await choose('New form');
  await choose('Open the page');
  assert.equal(await runB('js', `document.body.innerText.includes('As a buyer sees it')`), 'true');
  await runB('press', 'Escape');
  await choose('More');
  await runB('js', `document.getElementById('form-preset').click()`);
  await new Promise(resolve=>setTimeout(resolve,150));
  await runB('js', `[...document.querySelectorAll('[role=option]')].find(b=>b.textContent.includes('Agency Project Brief')).click()`);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await runB('js', `document.getElementById('wf-slug')?.value`), 'agency-project-brief');
  for (const [next, action, content] of [['','','<iframe'],['Estimates','New estimate page','/estimate/'],['Visitor tracking','New tracker','archway.js']]) {
    if (next) { await choose(next); await choose(action); }
    await choose(next === 'Estimates' ? 'Publish' : 'Save');
    await new Promise(resolve=>setTimeout(resolve,450));
    if (!next) {
      await runB('js', `document.getElementById('form-embed').click()`);
      await runB('js', `[...document.querySelectorAll('[role=option]')].find(b=>b.textContent.includes('Iframe')).click()`);
    }
    assert.equal(await runB('js', `Boolean([...document.querySelectorAll('pre code,input[readonly]')].some(el=>(el.value || el.textContent).includes(${JSON.stringify(content)})))`),'true','Expected embed '+content);
    await choose(next === 'Visitor tracking' ? 'Close' : 'Done');
    if (next) { await choose('More'); await choose('Back'); }
  }
  for(const [tab,labels] of [
    ['Buyer pages look',['As a buyer sees it','Optional','Accent color']],
    ['Scoring',['Tier 1']],
    ['Setup',['Workspace setup','Test the buyer journey']],
  ]) {
    if (tab === 'Scoring') {
      await choose('More');
      await choose('Embedded');
      assert.equal(await runB('js', `document.querySelector('button[aria-pressed="true"]')?.innerText`), 'Embedded');
    }
    await choose(tab);
    for(const label of labels) assert.equal(await runB('js', `document.body.innerText.includes(${JSON.stringify(label)})`),'true',label);
  }
  await runB('js', `
    const simBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Run journey simulation'));
    if (simBtn) simBtn.click();
  `);
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(await runB('js', `document.body.innerText.includes('Create live records and run routing?')`),'true');
  assert.equal(await runB('js', "document.body.innerText.includes('can send alerts')"),'true');
  const metadata = await fetch(`${baseUrl}/api/crm/metadata`);
  assert.ok(metadata.ok && (await metadata.json()).previewMode === true, 'Journey simulation requires sample mode');
  await choose('Create live test records');
  await new Promise(resolve=>setTimeout(resolve,450));
  assert.equal(await runB('js', `document.body.innerText.includes('No records or drafts were created')`),'true');
  const journey = await runB('js', 'document.body.innerText');
  assert.match(journey, /Original source · Linkedin Post Engager/);
  assert.match(journey, /1\. Capture LinkedIn Post Engager/);
  assert.match(journey, /2\. Detect \/pricing \+ \/security intent burst/);
  assert.match(journey, /Low to High \(91\/100\)/);
  assert.match(journey, /3\. Queue Today draft and speed-to-lead alert/);
  assert.match(journey, /No draft was queued\./);
  assert.match(journey, /No alerts were sent\./);
  assert.doesNotMatch(journey, /Draft queued in Today/);
  await snap('01-web-forms-studio-desktop.png');
  await runB('js', `document.documentElement.setAttribute('data-ds-mode', 'dark')`);
  await new Promise((r) => setTimeout(r, 150));
  await snap('02-web-forms-studio-dark.png');
  await runB('js', `document.documentElement.removeAttribute('data-ds-mode')`);

  // Wave J: Website Capture, Intent & Booking Funnel on /reports
  await runB('goto', `${baseUrl}/reports`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 400));
  for (const [tab, headings] of [
    ['Where leads come from', ['Website visits, leads and bookings', 'How people say they heard of you', 'Why buyers said no', 'Which leads go to a person']],
    ['Renewals', ['Yearly supply, now', 'Draft renewal reminders in Today']],
    ['Buying groups', ['Buying groups', 'Open deals with at most one contact or a missing champion or budget owner. Minimum amount']],
    ['Lost deals', ['Time to ask again']],
    ['Sales', ['Deals by current stage']],
  ]) {
    await runB('js', `[...document.querySelectorAll('[role=tab]')].find(b => b.textContent.trim() === ${JSON.stringify(tab)}).focus()`);
    await new Promise((r) => setTimeout(r, 150));
    if (tab === 'Where leads come from') {
      await runB('js', `[...document.querySelectorAll('summary')].find(b => b.textContent.trim() === 'More source details').click()`);
    }
    const more = tab === 'Renewals' || tab === 'Buying groups';
    if (more) {
      await runB('js', `[...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'More').click()`);
    }
    const shown = await runB('js', `${JSON.stringify(headings)}.every(text => document.body.innerText.includes(text))`);
    if (more) await runB('press', 'Escape');
    assert.equal(shown, 'true', `Expected visible ${tab} reports: ${headings.join(', ')}`);
  }
  await runB('js', `
    document.querySelector(".crm-more summary")?.click();
    const evBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Draft social posts'));
    if (evBtn) evBtn.click();
  `);
  await new Promise((r) => setTimeout(r, 450));
  const hasEvidenceDrop = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Privacy check passed') && document.body.textContent?.includes('Social post'))`,
  );
  assert.equal(hasEvidenceDrop, 'true', 'Expected Zero-PII Draft social posts card after clicking Draft social posts');
  await runB('js', `
    document.querySelector(".crm-more summary")?.click();
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Sales summary'));
    if (btn) btn.click();
  `);
  await new Promise((r) => setTimeout(r, 450));
  const hasDigestCard = await runB(
    'js',
    `(() => {
      const panel = document.querySelector('.aui-side-panel');
      return Boolean(panel?.innerText.includes('Sales summary') && panel.innerText.includes('Priority')
        && panel.querySelector('a[download="sales-summary.json"]')
        && ![...panel.querySelectorAll('summary')].some(node => node.innerText.trim() === 'More'));
    })()`,
  );
  assert.equal(hasDigestCard, 'true', 'Expected sales priorities and a download without a second More fold');
  await snap('04-reports-funnel-desktop.png');
  await runB('js', `document.documentElement.setAttribute('data-ds-mode', 'dark')`);
  await new Promise((r) => setTimeout(r, 150));
  await snap('05-reports-funnel-dark.png');
  await runB('js', `document.documentElement.removeAttribute('data-ds-mode')`);

  await runB('press', 'Escape');
  await runB('js', `[...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'More').click()`);
  const hasSourceFacts = await runB(
    'js',
    `['Top source', 'Personal follow-up'].every(label =>
      [...document.querySelectorAll('.aui-side-panel dt')].some(term => term.innerText.trim() === label))`,
  );
  assert.equal(hasSourceFacts, 'true', 'Expected the summary source and follow-up in Sales More');

  // Wave K: Team Alerts Studio on /catalog?tab=playbooks + White-Label Branding on /catalog?tab=forms + Pipeline Deal Health
  await runB('goto', `${baseUrl}/catalog?tab=playbooks`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 400));
  await choose('New alert');
  const hasTeamAlerts = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Add alert') && document.body.textContent?.includes('New lead assignments'))`,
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
  await runB('js', `document.querySelector('button[aria-label="Views"]').click()`);
  await new Promise((r) => setTimeout(r, 250));
  await runB('js', `document.querySelector('button[aria-label="Lead score"]').click()`);
  const hasMotionViews = await runB(
    'js',
    `Boolean(document.body.innerText.includes('Manual (') && document.body.innerText.includes('Promoted ('))`,
  );
  assert.equal(hasMotionViews, 'true', 'Expected Dynamic Motion-Lane view chips on /directory/company');
  await snap('10-directory-lanes-desktop.png');

  await runB('goto', `${baseUrl}/directory/deal`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 400));
  const hasDealRollups = await runB(
    'js',
    `Boolean([...document.querySelectorAll('.crm-table-footer span[title]')].some(el => /\\d+ deals?, [^,]+(?:,\\d{3})*, expected [^0-9]*\\d/.test(el.innerText)) && document.body.textContent?.includes('Health'))`,
  );
  assert.equal(hasDealRollups, 'true', 'Expected weighted total and Health column on /directory/deal');
  await snap('08-directory-rollups-desktop.png');

  // Setup tools are available from the Today setup view.
  await runB('goto', `${baseUrl}/today`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 400));
  await runB('js', `[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'View setup').click()`);
  await runB('js', `document.querySelector('button[aria-label="More setup tools"]').click()`);
  await new Promise((r) => setTimeout(r, 300));
  const hasSyncCard = await runB(
    'js',
    `Boolean(document.querySelector('[aria-label="Connect your tools"]')?.offsetWidth)`,
  );
  assert.equal(hasSyncCard, 'true', 'Expected Connect your tools to open from Today setup');
  await snap('09-today-sync-desktop.png');

  // Wave S: Account signals card on Record 360
  await runB('goto', `${baseUrl}/records/company/01944444-1000-7000-8000-000000000001`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 450));
  await runB('js', `document.querySelector('button[aria-label="More record actions"]').click()`);
  await runB('js', `[...document.querySelectorAll('[role="menuitem"]')].find(b=>b.textContent.trim()==='Signals').click()`);
  await new Promise(resolve=>setTimeout(resolve,250));
  const hasJourneyBrief = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Signals for ') && [...document.querySelectorAll('button')].some(b=>b.offsetWidth && b.innerText.includes('Review manual outreach')))`,
  );
  assert.equal(hasJourneyBrief, 'true', 'Expected Account signals card on Record 360');
  await snap('11-record360-journey-desktop.png');

  // Wave T: Nightly Suggested knowledge changes on /catalog?tab=knowledge
  await runB('goto', `${baseUrl}/catalog?tab=knowledge`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 450));
  await choose('Knowledge settings');
  await choose('Knowledge');
  const hasDreamCard = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Suggested knowledge changes') && document.body.textContent?.includes('Review changes'))`,
  );
  assert.equal(hasDreamCard, 'true', 'Expected Suggested knowledge changes card on /catalog?tab=knowledge');
  await runB('js', `
    const dreamBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Review changes'));
    if (dreamBtn) dreamBtn.click();
  `);
  await new Promise((r) => setTimeout(r, 450));
  const hasDreamDiff = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('knowledge/workspace/gtm-learnings.md') && document.body.textContent?.includes('Approve & Write'))`,
  );
  assert.equal(hasDreamDiff, 'true', 'Expected GTM Knowledge Dreaming diff preview and Approve & Write button on /catalog?tab=knowledge');
  await snap('12-knowledge-dreaming-desktop.png');

  // Wave U: Morning review on /today & Active Multi-Inbox Sequence Console on /inbox?tab=sequences
  await runB('goto', `${baseUrl}/today`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 450));
  await runB('js', `document.querySelector('button[aria-label="More Today actions"]')?.click()`);
  await runB('wait', '[aria-label="Morning review"]');
  const hasCommandStrip = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Morning review') && document.body.textContent?.includes('Run review'))`,
  );
  assert.equal(hasCommandStrip, 'true', 'Expected Morning review strip on /today');
  await runB('js', `
    const sweepBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Run review'));
    if (sweepBtn) sweepBtn.click();
  `);
  await new Promise((r) => setTimeout(r, 500));
  const hasSweepMetrics = await runB(
    'js',
    `Boolean(document.body.textContent?.includes('Revivals Ready') && document.body.textContent?.includes('Multi-thread 2 high-value deals'))`,
  );
  assert.equal(hasSweepMetrics, 'true', 'Expected Morning review results and action links on /today');
  await snap('13-today-command-sweep-desktop.png');

  await runB('goto', `${baseUrl}/inbox?tab=sequences`);
  await runB('wait', '--load');
  await new Promise((r) => setTimeout(r, 450));
  await runB('js', `document.querySelector('.crm-sequence-options summary').click()`);
  await choose('Show all sequences');
  await new Promise((r) => setTimeout(r, 150));
  const hasRotationConsole = await runB(
    'js',
    `Boolean(
      document.querySelector('.crm-enrollment-cards') &&
      document.body.textContent?.includes('The run pauses until someone resumes it for an existing customer') &&
      [...document.querySelectorAll('.crm-enrollment-wrap')].some(row =>
        row.textContent.includes('Stopped') && /repl(y|ied)/i.test(row.textContent) &&
        row.textContent.includes('Start a new enrollment to send again.')) &&
      !document.body.textContent?.includes('No people in this selection.')
    )`,
  );
  assert.equal(
    hasRotationConsole,
    'true',
    'Expected enrollment cards with The run pauses until someone resumes it for an existing customer and no duplicate empty table on /inbox?tab=sequences',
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
