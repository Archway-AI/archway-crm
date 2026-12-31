import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { DEMO_METADATA, getDemoPipelineBoard } from '../src/lib/demo-data.ts';
import { evaluateRecordAgainstAst } from '../src/lib/directory-filter-ast.ts';
import { directoryRefreshCases } from './directory-controls.browser.mjs';

const host = '127.0.0.1';

function records() {
  const id = n => '01944444-1000-7000-8000-' + String(n).padStart(12, '0');
  return {
    company: ['Amber Mill', 'Amber Cafe', 'Blue Finch', 'Blue Door'].map((name, i) => ({
      id: id(i + 1), name, owner_id: 'alice',
    })),
    person: ['Maya', 'Ada', 'Lee'].map((first_name, i) => ({
      id: id(i + 5), first_name, last_name: 'Example', owner_id: 'alice',
      primary_email_norm: first_name.toLowerCase() + '@example.test',
      consent_state: 'granted', relationship_score: 80 - 15 * i, title: 'Buyer',
    })),
    deal: [],
    rbac: 200,
    query: 200,
    policy: { base_role: 'admin', policy_slugs: [], rules: {} },
    patches: [],
    log: [],
  };
}

// A fresh, synthetic board keeps the open deals used by the demo unchanged.
export function closedDealBoard() {
  const board = getDemoPipelineBoard();
  const sample = board.columns.flatMap(column => column.deals)[0];
  const deal = {
    ...sample, id: '01944444-3000-7000-8000-000000000088', title: 'Lost example',
    stage_slug: 'closed_lost', status: 'lost', forecast_category: 'omitted', weighted_cents: 0,
  };
  board.columns.push({
    stage: { ...board.columns[0].stage, slug: 'closed_lost', name: 'Closed Lost', stage_category: 'lost',
      position: board.columns.length, probability_bps: 0 },
    deals: [deal], dealCount: 1, rawCents: deal.amount_cents, weightedCents: 0,
  });
  board.totals.dealCount++;
  board.totals.rawCents += deal.amount_cents;
  return board;
}

async function checkClosedDeal(page, origin, width) {
  await page.goto(origin + '/pipeline');
  await page.getByRole('tab', { name: 'List', exact: true }).click();
  await page.getByRole('button', { name: 'Preview Lost example', exact: true }).click();
  await page.getByRole('button', { name: 'Won or lost', exact: true }).click();
  const reason = page.getByRole('textbox', { name: /Why did we lose/ });
  await reason.waitFor();
  assert.equal(await reason.getAttribute('minlength'), '4');
  assert.equal(await reason.evaluate(el => el.required), true);
  const row = page.locator('table[aria-label="Pipeline deals"] tbody tr').first();
  assert.equal(await row.evaluate(el => getComputedStyle(el).display), width === 390 ? 'grid' : 'table-row');
  const deals = page.locator('table[aria-label="Pipeline deals"]');
  assert.equal(await deals.locator('thead th').filter({ hasText: /^Stage$/ }).count(), 1);
  assert.match(await row.innerText(), /Qualification/);
}

// Next reads the list and permissions on the server, then proxies edits from the browser.
async function directoryApi(state, req, res) {
  const path = new URL(req.url, 'http://' + host).pathname;
  const request = req.method + ' ' + path;
  state.log.push(request);
  const send = (body, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: status === 200, ...body }));
  };
  const fail = status => send({ error: { message: 'Fixture returned ' + status } }, status);
  if (request === 'GET /v1/shell') {
    return send({ pendingDecisionsCount: 0, customObjects: [], notifications: [], unreadNotificationsCount: 0 });
  }
  if (request === 'GET /v1/pipelines/board') return send(closedDealBoard());
  if (request === 'GET /v1/objects/deal/records/01944444-3000-7000-8000-000000000088/context') {
    return send({ related: { people: [] } });
  }
  if (request === 'GET /v1/metadata') return send(DEMO_METADATA);
  if (request === 'GET /v1/rbac/effective') {
    return state.rbac === 200 ? send({ policy: state.policy }) : fail(state.rbac);
  }
  const match = /^\/v1\/objects\/(company|person|deal)\/(query|records\/([^/]+))$/.exec(path);
  if (!match) return fail(404);
  const rows = state[match[1]];
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : null;
  if (req.method === 'POST' && match[2] === 'query') {
    if (state.query !== 200) return fail(state.query);
    return send({ rows: rows.filter(row => evaluateRecordAgainstAst(row, body.filter)), nextCursor: null });
  }
  const record = rows.find(row => row.id === match[3]);
  if (!record) return fail(404);
  if (req.method === 'PATCH') {
    state.patches.push(body);
    Object.assign(record, body);
    return send({ record });
  }
  // Archive checks inspect the submitted IDs against the pre-archive list.
  if (req.method === 'DELETE' && match[1] === 'company') return send({});
  return fail(405);
}

async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

export async function checkDirectoryRefresh(browser) {
  const state = records();
  const reset = () => Object.assign(state, records());
  const api = createServer((req, res) => directoryApi(state, req, res).catch(error => res.destroy(error)));
  const port = await listen(api);
  try {
    const reservation = createServer();
    const appPort = await listen(reservation);
    await reservation[Symbol.asyncDispose]();
    const origin = 'http://' + host + ':' + appPort;
    const app = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', host, '-p', String(appPort)], {
      cwd: new URL('../', import.meta.url),
      env: {
        PATH: process.env.PATH, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1',
        // Keep local Next environment files from redirecting this synthetic app to Console.
        ARCHWAY_CONSOLE_URL: '',
        CRM_API_URL: 'http://' + host + ':' + port,
        ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL: '1',
        ARCHWAY_CRM_TOKEN: 'directory-fixture', ARCHWAY_CRM_ORG_ID: 'org_directory_fixture',
        ARCHWAY_CRM_ACTOR_ID: 'alice',
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    try {
      const ready = await fetchReady(app, origin);
      assert.equal(ready.apiConfigured, true);
      for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        const page = await browser.newPage({ viewport });
        try {
          page.setDefaultTimeout(8000);
          await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
          await checkClosedDeal(page, origin, viewport.width);
          await directoryRefreshCases(page, origin, state, reset, async (label, run) => {
            console.log('Directory refresh', viewport.width, label);
            await run();
          });
        } finally {
          await page.close();
        }
      }
    } finally {
      if (app.exitCode === null && app.signalCode === null) {
        const exited = once(app, 'exit');
        app.kill();
        await exited;
      }
    }
  } finally {
    await api[Symbol.asyncDispose]();
  }
}

async function fetchReady(app, origin) {
  for (let i = 0; i < 80 && app.exitCode === null; i++) {
    const response = await fetch(origin + '/api/health').catch(() => null);
    if (response?.ok) return response.json();
    await delay(250);
  }
  throw new Error('Directory fixture did not start');
}
