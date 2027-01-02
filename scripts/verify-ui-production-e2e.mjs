#!/usr/bin/env node
/**
 * Production-backed 16-Flow Headless Chromium E2E Release Gate for Archway CRM.
 *
 * Boots a real isolated PostgreSQL 18 database (all 42 migrations + least-privilege
 * NOSUPERUSER NOBYPASSRLS role with FORCE ROW LEVEL SECURITY), a real loopback HTTP
 * crm-api server, a local loopback Apollo stub server, a real production Next.js
 * `apps/app` server with `CRM_API_URL` configured (ZERO preview/sample mode fallback),
 * AND a real compiled Astro `apps/portals` server (`dist/server/entry.mjs`). Drives
 * 16 real operator + buyer end-to-end flows (including Flow 12 continuous golden-path
 * founder lineage from empty org through CSV import, deal, quote, warrant approval,
 * Astro buyer signature, won deal, forecast, and logical pg_dump/psql restore
 * reconciliation, Flow 13 JPY buyer-room deal protection, mixed SaaS annual+setup
 * Astro portal billing labels, and Ask stage_move approval in /today, Flow 14
 * multi-page Ask pipeline accuracy, mixed JPY/USD artifact rendering, and canonical
 * SaaS ARR / one-time deal separation in live UI, Flow 15 Wave 12-13 UI:
 * canonical Subscriptions & Cohort NDR on /reports, global ? Radix keyboard
 * shortcuts modal, Migration Studio v2 & Merge History drawer on /directory/company,
 * and historical mailbox backfill + reply-routing self-test on /governance?section=mailboxes,
 * and Flow 16 Wave 14A-14B complete browser Migration Studio lifecycle from CSV file
 * upload through dry-run plan, commit staying open on Reconciliation panel, staged CSV
 * purge, and 1-click consent-preserving rollback plus dedicated /subscriptions route
 * status filter reset and multi-page cursor pagination) through headless
 * Chromium via portable Apache-2.0 `playwright-core` (default) with optional
 * `gstack/browse` fallback.
 *
 * Usage:
 *   CRM_TEST_DATABASE_URL="postgres://user@127.0.0.1:5432/postgres" \
 *     CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod
 *
 * Optional env vars:
 *   FOUNDER_E2E_ADMIN_URL  Admin PostgreSQL connection URL (overrides CRM_TEST_DATABASE_URL)
 *   CRM_UI_DRIVER          Force browser driver: 'playwright' (default) or 'gstack'
 *   CRM_CHROMIUM_BIN       Optional explicit Chromium binary path for playwright-core
 *   CRM_BROWSE_BIN         Optional path to gstack browse binary (selects gstack fallback)
 *   CRM_REQUIRE_BROWSER    Set to 1 to fail instead of skipping when headless Chromium is absent
 *   CRM_E2E_SCREENSHOTS    Optional directory for saving QA screenshots
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  bootstrapWorkspace,
  createCrmPool,
  CrmBuyerEffectOutboxRepository,
  CrmRepository,
  CrmRevenueRepository,
  CrmV22Repository,
  withOrgReadQuery,
  withOrgTx,
} from '../packages/db/dist/index.js';
import { initKernel } from '../packages/kernel-wasm/dist/index.js';
import { ConnectionsEventEmitter, createCrmApp } from '../apps/api/dist/index.js';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_DIR = path.join(ROOT, 'apps/app');
const PORTALS_DIR = path.join(ROOT, 'apps/portals');
const PORTALS_ENTRY = path.join(PORTALS_DIR, 'dist/server/entry.mjs');
const OUT_DIR = process.env.CRM_E2E_SCREENSHOTS ? path.resolve(process.env.CRM_E2E_SCREENSHOTS) : '';
const requireFromApi = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { getRequestListener } = requireFromApi('@hono/node-server');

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

function hasPlaywrightChromium(chromium, explicitChromiumBin) {
  if (explicitChromiumBin) {
    return fs.existsSync(explicitChromiumBin);
  }
  try {
    const execPath = chromium.executablePath();
    if (execPath && fs.existsSync(execPath)) return true;
    const revMatch = /(.*)[/\\]chromium-(\d+)[/\\]/.exec(execPath || '');
    if (revMatch) {
      const headlessShellDir = path.join(revMatch[1], `chromium_headless_shell-${revMatch[2]}`);
      if (fs.existsSync(headlessShellDir)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function resolveBrowserDriver() {
  const requestedDriver = (process.env.CRM_UI_DRIVER ?? '').trim().toLowerCase();
  const explicitBrowseBin = process.env.CRM_BROWSE_BIN?.trim() || '';
  const explicitChromiumBin = process.env.CRM_CHROMIUM_BIN?.trim() || '';

  if (requestedDriver === 'gstack' || (explicitBrowseBin && requestedDriver !== 'playwright')) {
    const browseBin = locateBrowseBinary();
    if (browseBin) return { kind: 'gstack', browseBin, label: `gstack(${path.basename(browseBin)})` };
    return null;
  }

  try {
    const pw = await import('playwright-core');
    if (pw?.chromium && hasPlaywrightChromium(pw.chromium, explicitChromiumBin)) {
      return {
        kind: 'playwright',
        chromium: pw.chromium,
        executablePath: explicitChromiumBin || undefined,
        label: explicitChromiumBin ? `playwright-core(${path.basename(explicitChromiumBin)})` : 'playwright-core(chromium)',
      };
    }
  } catch {
    // playwright-core unavailable; try optional gstack fallback below unless playwright was forced
  }

  if (requestedDriver !== 'playwright') {
    const browseBin = locateBrowseBinary();
    if (browseBin) return { kind: 'gstack', browseBin, label: `gstack(${path.basename(browseBin)})` };
  }
  return null;
}

const DRIVER = await resolveBrowserDriver();
if (!DRIVER) {
  const msg =
    'Skipping production UI E2E suite (no headless Chromium driver found; run `pnpm exec playwright-core install chromium`, set CRM_CHROMIUM_BIN, or set CRM_BROWSE_BIN).';
  if (process.env.CRM_REQUIRE_BROWSER === '1') {
    console.error(msg);
    process.exit(1);
  }
  console.log(msg);
  process.exit(0);
}

const ADMIN_URL = process.env.FOUNDER_E2E_ADMIN_URL || process.env.CRM_TEST_DATABASE_URL;
if (!ADMIN_URL) {
  console.error(
    'Set FOUNDER_E2E_ADMIN_URL or CRM_TEST_DATABASE_URL (PostgreSQL 18 admin URL) to run scripts/verify-ui-production-e2e.mjs.',
  );
  process.exit(1);
}

if (!fs.existsSync(path.join(APP_DIR, '.next', 'BUILD_ID'))) {
  console.error('apps/app production build is missing (.next/BUILD_ID not found). Run `pnpm -r build` first.');
  process.exit(1);
}

if (!fs.existsSync(PORTALS_ENTRY)) {
  console.error('apps/portals production build is missing (dist/server/entry.mjs not found). Run `pnpm -r build` first.');
  process.exit(1);
}

if (OUT_DIR) {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
}

const SUFFIX = `${process.pid}_${Date.now().toString(36)}`;
const DB_NAME = `archway_test_ui_prod_${SUFFIX}`;
const APP_ROLE = `crm_app_uiprod_${SUFFIX}`;
const BACKUP_ROLE = `crm_backup_uiprod_${SUFFIX}`;
const APP_PASSWORD = `ui_prod_e2e_${randomBytes(16).toString('hex')}`;
const BACKUP_PASSWORD = `ui_prod_bkp_${randomBytes(16).toString('hex')}`;
const ORG_ID = `org_uiprod_${SUFFIX}`;
const GOLDEN_ORG_ID = `org_uiprod_golden_${SUFFIX}`;
const R8_ORG_ID = `org_uiprod_r8_${SUFFIX}`;
const R9_ORG_ID = `org_uiprod_r9_${SUFFIX}`;
const W13_ORG_ID = `org_uiprod_w13_${SUFFIX}`;
const W14_ORG_ID = `org_uiprod_w14_${SUFFIX}`;
const STATIC_TOKEN = `uiprod_static_${randomBytes(24).toString('hex')}`;
const STANDALONE_AUTH_SECRET = `uiprod_auth_${randomBytes(24).toString('hex')}`;
const SESSION_SECRET = `uiprod_sess_${randomBytes(24).toString('hex')}`;
const ADMIN_EMAIL = 'founder@prod-e2e.example';
const ADMIN_PASSWORD = 'ProdE2eAdmin2027!Strong';
const BROWSE_SESSION = `crm_uiprod_${SUFFIX}`;

const IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;
if (!IDENT_RE.test(DB_NAME)) throw new Error(`Invalid temporary DB identifier: ${DB_NAME}`);
if (!IDENT_RE.test(APP_ROLE)) throw new Error(`Invalid application role identifier: ${APP_ROLE}`);
if (!IDENT_RE.test(BACKUP_ROLE)) throw new Error(`Invalid backup role identifier: ${BACKUP_ROLE}`);

function parsePgMajorVersion(versionOutput) {
  const match = /\b(\d+)(?:\.\d+)?\b/.exec(versionOutput);
  return match ? Number(match[1]) : 0;
}

function resolvePgClientTools(requiredMajor = 18) {
  const envPgDump = process.env.CRM_PG_DUMP_BIN?.trim();
  const envPsql = process.env.CRM_PSQL_BIN?.trim();
  if (envPgDump) {
    return {
      mode: 'native',
      pgDumpBin: envPgDump,
      psqlBin: envPsql || 'psql',
      label: `env:${path.basename(envPgDump)}`,
    };
  }

  const candidateDirs = [
    '/usr/lib/postgresql/18/bin',
    '/opt/homebrew/opt/postgresql@18/bin',
    '/usr/local/opt/postgresql@18/bin',
    '',
  ];
  for (const dir of candidateDirs) {
    const dumpCandidate = dir ? path.join(dir, 'pg_dump') : 'pg_dump';
    const psqlCandidate = dir ? path.join(dir, 'psql') : 'psql';
    if (dir && !fs.existsSync(dumpCandidate)) continue;
    try {
      const dumpVer = execFileSync(dumpCandidate, ['--version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (parsePgMajorVersion(dumpVer) >= requiredMajor) {
        const resolvedPsql = envPsql || (dir && fs.existsSync(psqlCandidate) ? psqlCandidate : 'psql');
        return {
          mode: 'native',
          pgDumpBin: dumpCandidate,
          psqlBin: resolvedPsql,
          label: dumpVer,
        };
      }
    } catch {
      // try next candidate
    }
  }

  const dockerImage = process.env.CRM_PG_CLIENT_DOCKER_IMAGE?.trim() || 'postgres:18-alpine';
  try {
    const dumpVer = execFileSync('docker', ['run', '--rm', dockerImage, 'pg_dump', '--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (parsePgMajorVersion(dumpVer) >= requiredMajor) {
      return {
        mode: 'docker',
        dockerImage,
        label: `docker(${dockerImage}): ${dumpVer}`,
      };
    }
  } catch {
    // fall through
  }

  throw new Error(
    `PostgreSQL ${requiredMajor}+ pg_dump/psql client not found. Install postgresql-client-${requiredMajor}, set CRM_PG_DUMP_BIN/CRM_PSQL_BIN, or ensure Docker can run ${dockerImage}.`,
  );
}

async function runPgTool(tools, toolName, connUrl, args, { inputFile, inputString, outputFile, pgOptions } = {}) {
  const parsed = connUrl instanceof URL ? connUrl : new URL(connUrl);
  const rawHost = parsed.hostname || '127.0.0.1';
  const dockerHost =
    tools.mode === 'docker' &&
    process.platform !== 'linux' &&
    (rawHost === '127.0.0.1' || rawHost === 'localhost' || rawHost === '::1')
      ? 'host.docker.internal'
      : rawHost;

  const pgEnv = {
    PGHOST: tools.mode === 'docker' ? dockerHost : rawHost,
    PGPORT: parsed.port || '5432',
    PGDATABASE: decodeURIComponent(parsed.pathname.replace(/^\/+/, '') || 'postgres'),
  };
  if (parsed.username) pgEnv.PGUSER = decodeURIComponent(parsed.username);
  if (parsed.password) pgEnv.PGPASSWORD = decodeURIComponent(parsed.password);
  const sslmode = parsed.searchParams.get('sslmode');
  if (sslmode) pgEnv.PGSSLMODE = sslmode;
  if (pgOptions) pgEnv.PGOPTIONS = pgOptions;

  let cmd;
  let cmdArgs;
  if (tools.mode === 'docker') {
    cmd = 'docker';
    cmdArgs = ['run', '--rm', '-i'];
    if (process.platform === 'linux') cmdArgs.push('--network', 'host');
    for (const key of Object.keys(pgEnv)) cmdArgs.push('-e', key);
    cmdArgs.push(tools.dockerImage, toolName, ...args);
  } else {
    cmd = toolName === 'pg_dump' ? tools.pgDumpBin : tools.psqlBin;
    cmdArgs = args;
  }

  return await new Promise((resolve, reject) => {
    const child = spawn(cmd, cmdArgs, {
      env: { ...process.env, ...pgEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stderrChunks = [];
    const stdoutChunks = [];
    let outStream = null;
    let outFinished = Promise.resolve();
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (outStream) {
        try {
          outStream.destroy();
        } catch {
          // ignore
        }
      }
      reject(err);
    };

    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', fail);

    if (outputFile) {
      outStream = fs.createWriteStream(outputFile, { mode: 0o600 });
      outFinished = new Promise((res, rej) => {
        outStream.once('finish', res);
        outStream.once('error', rej);
      });
      child.stdout.pipe(outStream);
    } else {
      child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    }

    child.stdin.on('error', () => {});
    if (inputFile) {
      const inStream = fs.createReadStream(inputFile);
      inStream.on('error', fail);
      inStream.pipe(child.stdin);
    } else if (inputString !== undefined) {
      child.stdin.end(inputString);
    } else {
      child.stdin.end();
    }

    child.on('close', async (code, signal) => {
      if (settled) return;
      try {
        await outFinished;
      } catch (err) {
        fail(err);
        return;
      }
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        fail(new Error(`${toolName} exited with code=${code} signal=${signal ?? 'none'}: ${stderr}`));
        return;
      }
      settled = true;
      resolve({
        stdout: outputFile ? '' : Buffer.concat(stdoutChunks).toString('utf8'),
        stderr,
      });
    });
  });
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 3090));
    });
    srv.on('error', reject);
  });
}

async function waitForHttp(url, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function stripUntrustedEnvelope(raw) {
  return raw
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('--- BEGIN UNTRUSTED EXTERNAL CONTENT') && !line.startsWith('--- END UNTRUSTED EXTERNAL CONTENT'))
    .join('\n')
    .trim();
}

let pwBrowser = null;
let pwContext = null;
let pwPage = null;
let browserSessionStarted = false;
const pwConsoleErrors = [];
const pwNetworkEntries = [];

async function ensurePlaywrightPage() {
  if (pwPage) return pwPage;
  pwBrowser = await DRIVER.chromium.launch({
    headless: true,
    ...(DRIVER.executablePath ? { executablePath: DRIVER.executablePath } : {}),
  });
  pwContext = await pwBrowser.newContext({ viewport: { width: 1440, height: 900 } });
  pwPage = await pwContext.newPage();
  pwPage.on('console', (msg) => {
    if (msg.type() === 'error') {
      pwConsoleErrors.push(msg.text());
    }
  });
  pwPage.on('pageerror', (err) => {
    pwConsoleErrors.push(`pageerror: ${err instanceof Error ? err.message : String(err)}`);
  });
  pwPage.on('response', (res) => {
    const req = res.request();
    pwNetworkEntries.push(`${req.method()} ${res.url()} -> ${res.status()}`);
  });
  return pwPage;
}

async function closePlaywrightDriver() {
  const page = pwPage;
  const ctx = pwContext;
  const browser = pwBrowser;
  pwPage = null;
  pwContext = null;
  pwBrowser = null;
  await page?.close().catch(() => {});
  await ctx?.close().catch(() => {});
  await browser?.close().catch(() => {});
}

async function runB(...args) {
  if (DRIVER.kind === 'gstack') {
    if (args[0] !== 'closetab') browserSessionStarted = true;
    const { stdout } = await execFileAsync(DRIVER.browseBin, args, {
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, BROWSE_SESSION },
    });
    return stdout.trim();
  }

  const [cmd, ...rest] = args;
  if (cmd === 'closetab') {
    await closePlaywrightDriver();
    return '';
  }
  const page = await ensurePlaywrightPage();
  switch (cmd) {
    case 'viewport': {
      const [wStr, hStr] = String(rest[0] ?? '1440x900').split('x');
      await page.setViewportSize({ width: Number(wStr) || 1440, height: Number(hStr) || 900 });
      return '';
    }
    case 'goto': {
      await page.goto(String(rest[0]), { waitUntil: 'load', timeout: 25000 });
      return '';
    }
    case 'wait': {
      if (rest[0] === '--load') {
        await page.waitForLoadState('load', { timeout: 25000 });
      }
      return '';
    }
    case 'fill': {
      await page.locator(String(rest[0])).first().fill(String(rest[1] ?? ''), { timeout: 15000 });
      return '';
    }
    case 'click': {
      await page.locator(String(rest[0])).first().click({ timeout: 15000 });
      return '';
    }
    case 'upload': {
      await page.locator(String(rest[0])).first().setInputFiles(String(rest[1] ?? ''), { timeout: 15000 });
      return '';
    }
    case 'press': {
      await page.keyboard.press(String(rest[0] ?? ''));
      return '';
    }
    case 'js': {
      const val = await page.evaluate(String(rest[0] ?? ''));
      return val === undefined || val === null ? '' : String(val).trim();
    }
    case 'screenshot': {
      await page.screenshot({ path: String(rest[0]), fullPage: true });
      return '';
    }
    case 'console': {
      if (rest[0] === '--clear') {
        pwConsoleErrors.length = 0;
        return '';
      }
      return pwConsoleErrors.length === 0 ? '(no console errors)' : pwConsoleErrors.join('\n');
    }
    case 'network': {
      if (rest[0] === '--clear') {
        pwNetworkEntries.length = 0;
        return '';
      }
      return pwNetworkEntries.join('\n');
    }
    default:
      throw new Error(`Unsupported playwright-core browser command: ${cmd}`);
  }
}

async function snap(filename) {
  if (!OUT_DIR) return;
  await runB('screenshot', path.join(OUT_DIR, filename));
}

async function waitForJs(expr, description, timeoutMs = 15000, pollMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let lastVal = '';
  while (Date.now() < deadline) {
    try {
      lastVal = await runB('js', expr);
      if (lastVal === 'true') return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/Execution context was destroyed|Cannot find context|Frame was detached|Target closed/i.test(msg)) {
        throw err;
      }
      lastVal = `nav:${msg.slice(0, 60)}`;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  const pageText = await runB('js', `(document.body?.innerText ?? '').slice(0, 600)`).catch(() => '');
  throw new Error(`Timed out waiting for ${description} (last=${lastVal}). Page snippet:\n${pageText}`);
}

function createStubMailTransport() {
  let seq = 0;
  const sent = [];
  return {
    provider: 'resend',
    sent,
    async send(msg) {
      sent.push(msg);
      return {
        provider: 'resend',
        messageId: `resend_uiprod_${++seq}`,
        replyTo: msg.replyTo ?? null,
      };
    },
  };
}

function formatSummaryTable(rows) {
  const header = ['Step', 'Production UI Flow', 'Status', 'Duration', 'Detail'];
  const matrix = [
    header,
    ...rows.map((r) => [
      String(r.id).padStart(2, '0'),
      r.name,
      r.ok ? 'PASS' : 'FAIL',
      `${r.durationMs.toFixed(1)} ms`,
      r.detail,
    ]),
  ];
  const widths = header.map((_, col) => Math.max(...matrix.map((row) => row[col].length)));
  const fmt = (row) => `| ${row.map((cell, i) => cell.padEnd(widths[i])).join(' | ')} |`;
  const sep = `|-${widths.map((w) => '-'.repeat(w)).join('-|-')}-|`;
  return [fmt(matrix[0]), sep, ...matrix.slice(1).map(fmt)].join('\n');
}

async function killChildCleanly(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 4000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

function startApolloLoopbackStub(expectedApiKey) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        body = {};
      }
      const url = req.url ?? '/';
      requests.push({ method: req.method ?? 'GET', url, body });

      if (req.headers['x-api-key'] !== expectedApiKey) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid api key' }));
        return;
      }

      if (url.includes('/mixed_people/api_search')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            people: [
              {
                id: 'ap_uiprod_maya',
                first_name: 'Maya',
                last_name_obfuscated: 'Ch***',
                title: 'VP Operations',
                has_email: true,
                has_direct_phone: 'No',
                city: 'Seattle',
                country: 'US',
                organization: {
                  name: 'Fjord Analytics',
                  primary_domain: 'fjordanalytics.example',
                  industry: 'Data Infrastructure',
                  estimated_num_employees: 85,
                },
              },
            ],
            pagination: { page: 1, per_page: 20, total_entries: 1, total_pages: 1 },
          }),
        );
        return;
      }

      const enrichedPerson = {
        id: 'ap_uiprod_maya',
        first_name: 'Maya',
        last_name: 'Chen',
        name: 'Maya Chen',
        title: 'VP Operations',
        email: 'maya.chen@fjordanalytics.example',
        email_status: 'verified',
        linkedin_url: 'https://www.linkedin.com/in/maya-chen-fjord',
        phone_numbers: [],
      };

      if (url.includes('/people/match')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ credits_consumed: 1, person: enrichedPerson }));
        return;
      }

      if (url.includes('/people/bulk_match')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ credits_consumed: 1, matches: [enrichedPerson] }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `unexpected apollo stub path: ${url}` }));
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind Apollo loopback stub port'));
        return;
      }
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function main() {
  const prevApolloKey = process.env.CRM_ENRICH_APOLLO_KEY;
  const APOLLO_STUB_KEY = `apollo_uiprod_${randomBytes(12).toString('hex')}`;
  process.env.CRM_ENRICH_APOLLO_KEY = APOLLO_STUB_KEY;

  let serverPool;
  let adminPool;
  let appPool;
  let apiServer;
  let goldenApiServer;
  let r8ApiServer;
  let r9ApiServer;
  let w13ApiServer;
  let apolloStub;
  let nextChild;
  let portalsChild;
  let goldenNextChild;
  let goldenPortalsChild;
  let r8NextChild;
  let r8PortalsChild;
  let r9NextChild;
  let w13NextChild;
  let activeRestoreDbName = null;
  let activeRestoreDumpFile = null;
  let cleanupPromise = null;

  const nextStderrLines = [];
  const portalsStderrLines = [];
  const apiStatusLog = [];
  const results = [];

  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (prevApolloKey === undefined) delete process.env.CRM_ENRICH_APOLLO_KEY;
      else process.env.CRM_ENRICH_APOLLO_KEY = prevApolloKey;

      if (DRIVER.kind === 'playwright') {
        if (pwPage) {
          await runB('goto', 'about:blank').catch(() => {});
        }
        if (pwBrowser || pwContext || pwPage) {
          await runB('closetab').catch(() => {});
        }
      } else if (browserSessionStarted) {
        await runB('goto', 'about:blank').catch(() => {});
        await runB('closetab').catch(() => {});
      }
      await killChildCleanly(w13NextChild);
      w13NextChild = undefined;
      if (w13ApiServer) {
        await new Promise((resolve) => w13ApiServer.close(() => resolve()));
        w13ApiServer = undefined;
      }
      await killChildCleanly(r9NextChild);
      r9NextChild = undefined;
      if (r9ApiServer) {
        await new Promise((resolve) => r9ApiServer.close(() => resolve()));
        r9ApiServer = undefined;
      }
      await killChildCleanly(r8PortalsChild);
      r8PortalsChild = undefined;
      await killChildCleanly(r8NextChild);
      r8NextChild = undefined;
      if (r8ApiServer) {
        await new Promise((resolve) => r8ApiServer.close(() => resolve()));
        r8ApiServer = undefined;
      }
      await killChildCleanly(goldenPortalsChild);
      goldenPortalsChild = undefined;
      await killChildCleanly(goldenNextChild);
      goldenNextChild = undefined;
      if (goldenApiServer) {
        await new Promise((resolve) => goldenApiServer.close(() => resolve()));
        goldenApiServer = undefined;
      }
      await killChildCleanly(portalsChild);
      portalsChild = undefined;
      await killChildCleanly(nextChild);
      nextChild = undefined;
      if (apolloStub) {
        await apolloStub.close().catch(() => {});
        apolloStub = undefined;
      }
      if (apiServer) {
        await new Promise((resolve) => apiServer.close(() => resolve()));
        apiServer = undefined;
      }
      if (activeRestoreDumpFile) {
        fs.rmSync(activeRestoreDumpFile, { force: true });
        activeRestoreDumpFile = null;
      }
      await appPool?.end().catch(() => {});
      await adminPool?.end().catch(() => {});
      if (serverPool) {
        if (activeRestoreDbName) {
          await serverPool.query(`DROP DATABASE IF EXISTS ${activeRestoreDbName} WITH (FORCE)`).catch(() => {});
          activeRestoreDbName = null;
        }
        await serverPool.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`).catch(() => {});
        await serverPool.query(`DROP ROLE IF EXISTS ${APP_ROLE}`).catch(() => {});
        await serverPool.query(`DROP ROLE IF EXISTS ${BACKUP_ROLE}`).catch(() => {});
        await serverPool.end().catch(() => {});
        serverPool = undefined;
      }
    })();
    return cleanupPromise;
  };

  const handleSignal = (signal, code) => {
    console.error(`\nReceived ${signal}; cleaning up temporary database ${DB_NAME} and child servers...`);
    void cleanup().finally(() => process.exit(code));
  };
  const onSigint = () => handleSignal('SIGINT', 130);
  const onSigterm = () => handleSignal('SIGTERM', 143);
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  try {
    await initKernel();

    // 1. Provision isolated PostgreSQL 18 database + least-privilege roles + all 38 migrations
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await serverPool.query(`DROP ROLE IF EXISTS ${APP_ROLE}`);
    await serverPool.query(`DROP ROLE IF EXISTS ${BACKUP_ROLE}`);
    await serverPool.query(`CREATE DATABASE ${DB_NAME}`);

    const dbAdminUrl = new URL(ADMIN_URL);
    dbAdminUrl.pathname = `/${DB_NAME}`;
    adminPool = createCrmPool(dbAdminUrl.toString());
    adminPool.on('error', () => {});
    await applyCrmMigrations(adminPool, { appRole: APP_ROLE, appPassword: APP_PASSWORD });

    const setupAppSql = fs.readFileSync(path.join(ROOT, 'sql/setup-app-role.sql'), 'utf8');
    const setupBackupSql = fs.readFileSync(path.join(ROOT, 'sql/setup-backup-role.sql'), 'utf8');
    const bkpClient = await adminPool.connect();
    try {
      await bkpClient.query('BEGIN');
      await bkpClient.query(`SELECT set_config('crm.backup_role', $1, true)`, [BACKUP_ROLE]);
      await bkpClient.query(`SELECT set_config('crm.backup_password', $1, true)`, [BACKUP_PASSWORD]);
      await bkpClient.query(setupBackupSql);
      await bkpClient.query('COMMIT');
    } catch (err) {
      await bkpClient.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      bkpClient.release();
    }

    const pgMeta = await adminPool.query(`
      SELECT
        current_setting('server_version') AS server_version,
        (SELECT COUNT(*)::int FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r'
           AND c.relname LIKE 'crm_%' AND c.relname <> 'crm_schema_migrations'
           AND c.relrowsecurity = true AND c.relforcerowsecurity = true) AS rls_tables
    `);

    const dbAppUrl = new URL(dbAdminUrl.toString());
    dbAppUrl.username = APP_ROLE;
    dbAppUrl.password = APP_PASSWORD;
    appPool = createCrmPool(dbAppUrl.toString(), { max: 20 });
    appPool.on('error', () => {});
    const roleCheck = await assertNonPrivilegedRuntimeRole(appPool);

    const boot = await bootstrapWorkspace(appPool, {
      orgId: ORG_ID,
      env: { CRM_SEED_DEMO_RECORDS: '0' },
    });
    assert.equal(boot.ok, true);
    assert.equal(boot.seededDemoRecords, false);

    // 2. Boot local loopback Apollo stub server + real loopback HTTP crm-api (with response status recorder)
    apolloStub = await startApolloLoopbackStub(APOLLO_STUB_KEY);
    const apolloLoopbackFetch = (targetUrl, init) => {
      const rewritten = String(targetUrl).replace(/^https:\/\/api\.apollo\.io/i, apolloStub.baseUrl);
      return fetch(rewritten, init);
    };

    const appPort = await findFreePort();
    const appBaseUrl = `http://127.0.0.1:${appPort}`;
    const portalsPort = await findFreePort();
    const portalsBaseUrl = `http://127.0.0.1:${portalsPort}`;

    let apiFetch = null;
    apiServer = http.createServer(
      getRequestListener(async (request, env) => {
        if (!apiFetch) return new Response('Initializing', { status: 503 });
        const res = await apiFetch(request, env);
        const u = new URL(request.url);
        apiStatusLog.push({ method: request.method, path: u.pathname, status: res.status });
        return res;
      }),
    );
    await new Promise((resolve, reject) => {
      apiServer.once('error', reject);
      apiServer.listen(0, '127.0.0.1', resolve);
    });
    const apiAddr = apiServer.address();
    if (!apiAddr || typeof apiAddr === 'string') throw new Error('Failed to bind crm-api loopback port');
    const apiBaseUrl = `http://127.0.0.1:${apiAddr.port}`;

    const mail = createStubMailTransport();
    const sentMailboxEmails = [];
    const inboundMailboxQueue = [];
    const connectedSmtpAdapter = {
      provider: 'imap_smtp',
      async send(msg) {
        sentMailboxEmails.push(msg);
        const seq = sentMailboxEmails.length;
        return {
          externalMessageId: `smtp_uiprod_sent_${seq}`,
          threadId: msg.threadId || `thr_uiprod_sent_${seq}`,
          rfcMessageId: `<smtp-uiprod-sent-${seq}@prod-e2e.example>`,
        };
      },
      async sync(cursor) {
        const messages = inboundMailboxQueue.splice(0);
        return {
          messages,
          nextCursor: {
            ...(cursor ?? {}),
            syncHealth: 'healthy',
            lastSyncedAt: new Date().toISOString(),
            lastHealthySyncAt: new Date().toISOString(),
          },
        };
      },
    };
    const events = new ConnectionsEventEmitter();
    const { app } = createCrmApp({
      repo: new CrmRepository(appPool),
      mail,
      events,
      enrichmentFetch: apolloLoopbackFetch,
      mailboxAdapters: { imap_smtp: connectedSmtpAdapter },
      mailFrom: 'quotes@prod-e2e.example',
      replyToDomain: 'inbound.prod-e2e.example',
      replySigningSecret: 'uiprod_reply_secret_32_bytes_min_ok',
      portalSigningSecret: 'uiprod_portal_secret_32_bytes_min_ok',
      standaloneAuthSecret: STANDALONE_AUTH_SECRET,
      publicBaseUrl: apiBaseUrl,
      portalsBaseUrl,
      appBaseUrl,
      auth: {
        standaloneToken: STATIC_TOKEN,
        defaultOrgId: ORG_ID,
      },
    });
    apiFetch = app.fetch;

    const apiCall = async (method, apiPath, { body, bearer = STATIC_TOKEN, unauth = false } = {}) => {
      const headers = {};
      if (!unauth) {
        if (bearer) headers.authorization = `Bearer ${bearer}`;
        headers['x-archway-org-id'] = ORG_ID;
        if (bearer === STATIC_TOKEN) {
          headers['x-archway-actor-id'] = 'prod_e2e_seed';
          headers['x-archway-role'] = 'admin';
        }
      } else {
        headers['x-archway-org-id'] = ORG_ID;
      }
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(`${apiBaseUrl}${apiPath}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await res.json().catch(() => null);
      return { status: res.status, json };
    };

    // 3. Seed realistic production state in PG18 via real HTTP crm-api:
    //    - Deterministic standalone admin user
    //    - 1 disconnected Gmail mailbox (credentials unavailable)
    //    - 1 pending local Action Ledger warrant created by a real scoped agent over /v1/mcp
    //    - 1 retrying buyer-effect outbox item
    const setupRes = await apiCall('POST', '/v1/auth/standalone/setup', {
      unauth: true,
      body: {
        email: ADMIN_EMAIL,
        display_name: 'Founder Operator',
        password: ADMIN_PASSWORD,
      },
    });
    assert.equal(setupRes.status, 201, JSON.stringify(setupRes.json));
    const adminUserId = setupRes.json.user.id;

    // Configure org Enrichment Policy pointing Apollo at env:CRM_ENRICH_APOLLO_KEY (backed by loopback Apollo stub)
    const apolloPolicyRes = await apiCall('PUT', '/v1/enrichment/policy', {
      body: {
        provider_order: ['apollo', 'deterministic'],
        providers_config: {
          apollo: { enabled: true, credential_ref: 'env:CRM_ENRICH_APOLLO_KEY' },
          live_domain: { enabled: false },
        },
      },
    });
    assert.equal(apolloPolicyRes.status, 200, JSON.stringify(apolloPolicyRes.json));

    const mbRes = await apiCall('POST', '/v1/mailboxes', {
      body: {
        email_address: 'disconnected-founder@prod-e2e.example',
        provider: 'gmail',
        connect_binding_ref: 'connect:google-workspace/disconnected-prod-e2e',
        privacy_tier: 'full_content',
        daily_send_cap: 50,
      },
    });
    assert.equal(mbRes.status, 201, JSON.stringify(mbRes.json));
    const disconnectedMailboxId = mbRes.json.mailbox.id;

    // Trigger one sync attempt so cursor_json records syncHealth='degraded' for Delivery Health too
    const seedSyncRes = await apiCall('POST', `/v1/mailboxes/${disconnectedMailboxId}/sync`, { body: {} });
    assert.equal(seedSyncRes.status, 503, JSON.stringify(seedSyncRes.json));
    // Clear seed setup API logs so the browser run audit tracks only live browser traffic
    apiStatusLog.length = 0;

    // Mint an agent principal and propose a real gated quote send via /v1/mcp to produce a genuine pending warrant
    const agentMint = await apiCall('POST', '/v1/agents/principals', {
      body: {
        slug: `uiprod_quote_agent_${SUFFIX}`,
        display_name: 'Browser Approval Agent',
        role: 'admin',
        autonomy_rung: 'bounded_autonomous',
        allowed_tools: ['crm_issue_quote'],
      },
    });
    assert.equal(agentMint.status, 201, JSON.stringify(agentMint.json));

    const seedDeal = await apiCall('POST', '/v1/objects/deal/records', {
      body: {
        title: 'Browser Warrant Approval Deal',
        pipeline_slug: 'sales',
        stage_slug: 'proposal',
        amount_cents: 1_500_000,
        currency: 'USD',
      },
    });
    assert.equal(seedDeal.status, 201, JSON.stringify(seedDeal.json));
    const seedDealId = seedDeal.json.record.id;

    const seedQuote = await apiCall('POST', `/v1/deals/${seedDealId}/quotes`, {
      body: {
        title: 'Browser Approval Order Form',
        recipient_email: 'buyer@prod-e2e.example',
        currency: 'USD',
        line_items: [{ name: 'Annual Platform', quantity: 1, unit_price_cents: 1_500_000 }],
      },
    });
    assert.equal(seedQuote.status, 201, JSON.stringify(seedQuote.json));
    const seedQuoteId = seedQuote.json.quote.id;

    const mcpPropose = await apiCall('POST', '/v1/mcp', {
      bearer: agentMint.json.api_key,
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'crm_issue_quote',
          arguments: { quote_id: seedQuoteId, recipient_email: 'buyer@prod-e2e.example' },
        },
      },
    });
    assert.equal(mcpPropose.status, 200, JSON.stringify(mcpPropose.json));
    const pendingActionId = mcpPropose.json.result.structuredContent.actionId;
    assert.match(pendingActionId, /^act_local_/);

    // Clean up seed deal so /pipeline starts as an empty sales pipeline (while quote warrant still exists in crm_local_warrants)
    await apiCall('DELETE', `/v1/objects/deal/records/${seedDealId}`);

    // Seed 1 retrying buyer-effect outbox item so Delivery & Operations Health shows live outbox recovery state
    const outboxRepo = new CrmBuyerEffectOutboxRepository(appPool);
    const retryingEffectKey = `quote_accept:${randomUUID()}`;
    await withOrgTx(appPool, ORG_ID, async (client) => {
      await outboxRepo.enqueueTx(client, {
        orgId: ORG_ID,
        effectKey: retryingEffectKey,
        kind: 'quote_accepted',
        payload: {
          quote: {
            id: seedQuoteId,
            version_num: 1,
            title: 'Browser Approval Order Form',
            total_cents: 1_500_000,
            currency: 'USD',
            signed_at: new Date().toISOString(),
          },
          dealId: seedDealId,
          deal: { id: seedDealId, title: 'Browser Warrant Approval Deal', owner_id: adminUserId },
          company: null,
          line_items: [],
          signers: [],
          signer: { signer_name: 'Maya Buyer', signer_email: 'buyer@prod-e2e.example' },
          dealTransitionedToWon: false,
          wonStageSlug: null,
        },
      });
      await client.query(
        `UPDATE public.crm_buyer_effect_outbox
         SET status = 'retrying',
             attempts = 2,
             lease_id = NULL,
             next_attempt_at = now() + interval '15 minutes',
             last_error = 'mail_sent: Resend 503 transient outage'
         WHERE org_id = $1 AND effect_key = $2`,
        [ORG_ID, retryingEffectKey],
      );
    });

    // Clear seed traffic logs right before booting Next.js and running browser flows
    apiStatusLog.length = 0;

    // 4. Boot real production Next.js apps/app server pointing at live loopback crm-api (ZERO preview fallback!)
    const nextEnv = {
      ...process.env,
      NODE_ENV: 'production',
      CRM_API_URL: apiBaseUrl,
      ARCHWAY_CRM_API_URL: apiBaseUrl,
      CRM_PUBLIC_API_URL: apiBaseUrl,
      CRM_APP_URL: appBaseUrl,
      ARCHWAY_CRM_ORG_ID: ORG_ID,
      ARCHWAY_CRM_SESSION_SECRET: SESSION_SECRET,
      ARCHWAY_PREVIEW_MODE: '0',
      ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL: '0',
      ARCHWAY_CONSOLE_URL: '',
      ARCHWAY_CONSOLE_ISSUER: '',
      ARCHWAY_CONSOLE_COOKIE_KEYS: '',
    };
    nextChild = spawn(
      path.join(APP_DIR, 'node_modules/.bin/next'),
      ['start', '-H', '127.0.0.1', '-p', String(appPort)],
      {
        cwd: APP_DIR,
        env: nextEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    nextChild.stderr?.on('data', (chunk) => {
      nextStderrLines.push(chunk.toString('utf8'));
    });

    await waitForHttp(`${appBaseUrl}/api/health`, 25000);

    // 4b. Boot real compiled Astro apps/portals server wired to live crm-api + PG18
    portalsChild = spawn(process.execPath, [PORTALS_ENTRY], {
      cwd: PORTALS_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: String(portalsPort),
        CRM_API_URL: apiBaseUrl,
        CRM_PORTALS_URL: portalsBaseUrl,
        CRM_ALLOW_LOOPBACK_PUBLIC_URLS: '1',
      },
    });
    portalsChild.stderr?.on('data', (chunk) => {
      portalsStderrLines.push(chunk.toString('utf8'));
    });
    await waitForHttp(`${portalsBaseUrl}/api/health`, 20000);

    // Prepare isolated browser tab
    await runB('viewport', '1440x900');
    await runB('goto', 'about:blank');
    await runB('console', '--clear');
    await runB('network', '--clear');

    const runStep = async (id, name, fn) => {
      const t0 = performance.now();
      try {
        const detail = await fn();
        results.push({ id, name, ok: true, durationMs: performance.now() - t0, detail: detail ?? 'ok' });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        results.push({
          id,
          name,
          ok: false,
          durationMs: performance.now() - t0,
          detail: msg.replace(/\s+/g, ' ').slice(0, 140),
        });
        console.error(`[FAIL] Step ${id} (${name}):`, err);
        throw err;
      }
    };

    const assertNoPreviewMode = async (routeLabel) => {
      const hasSampleBadge = await runB(
        'js',
        `(() => {
          const text = document.body?.innerText ?? '';
          return text.includes('Sample data') || text.includes('preview mode');
        })()`,
      );
      assert.equal(hasSampleBadge, 'false', `Preview/sample mode banner unexpectedly rendered on ${routeLabel}`);
    };

    // -------------------------------------------------------------------------
    // Step 1: Real standalone /sign-in -> authenticated workspace, ZERO preview mode
    // -------------------------------------------------------------------------
    await runStep(1, 'Standalone /sign-in -> authenticated workspace (zero preview fallback)', async () => {
      await runB('goto', `${appBaseUrl}/sign-in`);
      await waitForJs(
        `Boolean(document.querySelector('input[name="email"]:not([disabled])') && document.body.innerText.includes('Sign in to CRM'))`,
        'Sign in to CRM form ready',
      );
      await runB('fill', 'input[name="email"]', ADMIN_EMAIL);
      await runB('fill', 'input[name="password"]', ADMIN_PASSWORD);
      await runB('click', 'button[type="submit"]');
      await waitForJs(
        `location.pathname !== '/sign-in' && location.pathname.startsWith('/')`,
        'redirect away from /sign-in after login',
      );
      await runB('wait', '--load');
      const landedPath = await runB('js', `location.pathname`);
      await assertNoPreviewMode(landedPath);

      // Confirm live /api/crm/metadata returns previewMode !== true under real session cookie
      const metaRaw = await runB(
        'js',
        `(async () => {
          const r = await fetch('/api/crm/metadata', { cache: 'no-store' });
          const j = await r.json();
          return JSON.stringify({ status: r.status, ok: j.ok, previewMode: Boolean(j.previewMode) });
        })()`,
      );
      const meta = JSON.parse(metaRaw);
      assert.equal(meta.status, 200);
      assert.equal(meta.ok, true);
      assert.equal(meta.previewMode, false, 'Live authenticated metadata must NOT return previewMode=true');
      await snap('01-prod-signed-in.png');
      return `signed in -> ${landedPath}, previewMode=false`;
    });

    // -------------------------------------------------------------------------
    // Step 2: /pipeline loads empty `sales` pipeline cleanly from real crm-api
    // -------------------------------------------------------------------------
    await runStep(2, '/pipeline empty sales pipeline loads cleanly from real crm-api', async () => {
      await runB('goto', `${appBaseUrl}/pipeline`);
      await waitForJs(
        `(() => {
          const t = document.body?.innerText ?? '';
          return t.includes('Discovery') || t.includes('Proposal') || t.includes('Qualified') || t.includes('Sales');
        })()`,
        'sales pipeline stages rendered',
      );
      await assertNoPreviewMode('/pipeline');
      const dealCards = Number(await runB('js', `document.querySelectorAll('.crm-deal-card').length`));
      assert.equal(dealCards, 0, `Expected empty sales pipeline (0 deal cards), got ${dealCards}`);
      await snap('02-prod-pipeline-empty.png');
      return 'sales pipeline rendered with 0 deals (live API)';
    });

    // -------------------------------------------------------------------------
    // Step 3: /directory/company -> CSV Import Wizard dry-run preview -> apply to PG18 -> visible in table
    // -------------------------------------------------------------------------
    await runStep(3, '/directory/company CSV import dry-run preview -> live PG18 apply -> table verify', async () => {
      await runB('goto', `${appBaseUrl}/directory/company`);
      await waitForJs(`Boolean(document.getElementById('import-records'))`, 'Import button on /directory/company');
      await assertNoPreviewMode('/directory/company');

      await runB('click', '#import-records');
      await waitForJs(`Boolean(document.getElementById('csv-source'))`, 'CSV Import wizard Step 1');

      // Choose HubSpot Export CSV preset so live POST /api/crm/import/migrate dry_run=true runs
      await runB('click', '#csv-source');
      await waitForJs(
        `Boolean([...document.querySelectorAll('[role="option"]')].find((el) => el.textContent?.includes('HubSpot Export CSV')))`,
        'HubSpot Export CSV select option',
      );
      await runB(
        'js',
        `[...document.querySelectorAll('[role="option"]')].find((el) => el.textContent?.includes('HubSpot Export CSV')).click()`,
      );
      await waitForJs(
        `Boolean([...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Use a sample file'))`,
        'Use a sample file button',
      );
      await runB(
        'js',
        `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Use a sample file').click()`,
      );
      await waitForJs(
        `Boolean(document.getElementById('csv-paste')?.value.includes('Velocity Cloud'))`,
        'HubSpot Companies sample loaded into textarea',
      );

      // Step 1 -> Step 2 (Columns)
      await runB(
        'js',
        `[...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.trim() === 'Next').click()`,
      );
      await waitForJs(
        `Boolean(document.querySelector('table[aria-label="Recognized preset columns"]'))`,
        'Step 2 recognized preset columns table',
      );

      // Step 2 -> Step 3 (Check -> triggers live POST /api/crm/import/migrate dry_run:true)
      await runB(
        'js',
        `[...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.trim() === 'Next').click()`,
      );
      await waitForJs(
        `Boolean(document.querySelector('[aria-label="Server migration dry-run plan"]')?.innerText.includes('2'))`,
        'live server dry-run plan counts rendered',
      );

      const dryRunText = await runB(
        'js',
        `document.querySelector('[aria-label="Server migration dry-run plan"]')?.innerText ?? ''`,
      );
      assert.match(dryRunText, /Will create[\s\S]*2/);
      await snap('03-prod-csv-dryrun.png');

      // Check confirmation box and apply live migration to PostgreSQL 18
      await runB(
        'js',
        `(() => {
          const cb = [...document.querySelectorAll('input[type="checkbox"]')].find((el) =>
            el.closest('label')?.textContent?.includes('I reviewed this server dry-run plan')
          );
          if (!cb) throw new Error('Dry-run confirmation checkbox not found');
          cb.click();
        })()`,
      );
      await waitForJs(
        `Boolean([...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.includes('Confirm & apply migration')))`,
        'Confirm & apply migration button enabled',
      );
      await runB(
        'js',
        `[...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.includes('Confirm & apply migration')).click()`,
      );
      await waitForJs(
        `Boolean(document.body.innerText.includes('Imported 2 companies'))`,
        'live migration completion summary',
      );

      // Return to companies directory and verify Velocity Cloud + Northstar Studio render in real table
      await runB(
        'js',
        `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Back to companies').click()`,
      );
      await waitForJs(
        `(() => {
          const t = document.body?.innerText ?? '';
          return t.includes('Velocity Cloud') && t.includes('Northstar Studio');
        })()`,
        'imported companies rendered in /directory/company table',
      );

      // Verify persisted directly in PostgreSQL 18
      const dbCos = (
        await withOrgReadQuery(
          appPool,
          ORG_ID,
          `SELECT domain_norm, arr_cents, custom_fields FROM public.crm_companies ORDER BY domain_norm`,
        )
      ).rows;
      assert.deepEqual(
        dbCos.map((r) => r.domain_norm),
        ['northstarstudio.co', 'velocitycloud.io'],
      );
      assert.equal(dbCos[1].arr_cents, null, 'Annual Revenue must stay out of arr_cents');
      assert.equal(Number(dbCos[1].custom_fields.annual_revenue_cents), 1_200_000_000);
      await snap('04-prod-directory-imported.png');
      return 'dry-run=2 -> applied to PG18 -> Velocity Cloud & Northstar Studio visible in table';
    });

    // -------------------------------------------------------------------------
    // Step 4: /directory/person -> Live two-step Apollo Prospecting (search -> select -> save -> credit-confirmed enrich -> PG18)
    // -------------------------------------------------------------------------
    await runStep(4, '/directory/person live two-step Apollo search -> save -> credit-confirmed enrich -> PG18', async () => {
      await runB('goto', `${appBaseUrl}/directory/person`);
      await waitForJs(`Boolean(document.getElementById('apollo-prospect-search'))`, 'Apollo button on /directory/person');
      await assertNoPreviewMode('/directory/person');

      await runB('click', '#apollo-prospect-search');
      await waitForJs(
        `Boolean(document.querySelector('[role="dialog"][aria-label="Find prospects (Apollo)"]'))`,
        'ApolloProspectModal dialog visible',
      );

      // Step 1: Enter filters and click Search Apollo (0 credits)
      await runB(
        'js',
        `(() => {
          const dlg = document.querySelector('[role="dialog"][aria-label="Find prospects (Apollo)"]');
          const setVal = (el, val) => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, val);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          };
          const titles = dlg.querySelector('input[placeholder*="VP of Operations"]');
          const domains = dlg.querySelector('input[placeholder*="northstarroasters"]');
          if (!titles || !domains) throw new Error('Apollo search filter inputs not found');
          setVal(titles, 'VP Operations');
          setVal(domains, 'fjordanalytics.example');
        })()`,
      );
      await runB(
        'js',
        `(() => {
          const dlg = document.querySelector('[role="dialog"][aria-label="Find prospects (Apollo)"]');
          const btn = [...dlg.querySelectorAll('button[type="submit"]')].find((b) => /Search Apollo/i.test(b.textContent ?? ''));
          if (!btn) throw new Error('Search Apollo submit button not found');
          btn.click();
        })()`,
      );
      await waitForJs(
        `(() => {
          const sec = document.querySelector('[aria-label="Apollo search results"]');
          const text = sec?.innerText ?? '';
          return Boolean(sec && text.includes('Maya Ch***') && text.includes('Fjord Analytics'));
        })()`,
        '0-credit redacted Apollo search results rendered',
      );
      assert.ok(
        apolloStub.requests.some((r) => r.url.includes('/mixed_people/api_search')),
        'Expected loopback Apollo stub to receive /mixed_people/api_search',
      );
      assert.equal(
        apolloStub.requests.filter((r) => r.url.includes('/people/match') || r.url.includes('/people/bulk_match')).length,
        0,
        'Zero credit-bearing enrich calls allowed during Step 1 search',
      );

      // Step 2a: Select redacted prospect and click Review & estimate credits (saves to CRM with 0 credits)
      await runB(
        'js',
        `(() => {
          const sec = document.querySelector('[aria-label="Apollo search results"]');
          const cb = sec.querySelector('[aria-label^="Select Maya"]');
          if (!cb) throw new Error('Select Maya checkbox not found');
          cb.click();
        })()`,
      );
      await waitForJs(
        `Boolean([...document.querySelectorAll('[role="dialog"] button')].find((b) => !b.disabled && /Review & estimate credits \\(1 selected\\)/i.test(b.textContent ?? '')))`,
        'Review & estimate credits button enabled',
      );
      await runB(
        'js',
        `[...document.querySelectorAll('[role="dialog"] button')].find((b) => !b.disabled && /Review & estimate credits/i.test(b.textContent ?? '')).click()`,
      );
      await waitForJs(
        `(() => {
          const sec = document.querySelector('[aria-label="Apollo credit confirmation"]');
          const text = sec?.innerText ?? '';
          return Boolean(sec && text.includes('Saved selection to CRM') && text.includes('Confirm & Enrich'));
        })()`,
        'Apollo credit confirmation step rendered after 0-credit save',
      );
      assert.equal(
        apolloStub.requests.filter((r) => r.url.includes('/people/match') || r.url.includes('/people/bulk_match')).length,
        0,
        'Zero credit-bearing enrich calls allowed before clicking Confirm & Enrich',
      );
      await snap('05-prod-apollo-confirm.png');

      // Step 2b: Confirm credit spend and run real credit-confirmed enrichment
      await runB(
        'js',
        `[...document.querySelectorAll('[aria-label="Apollo credit confirmation"] button')].find((b) => !b.disabled && /Confirm & Enrich/i.test(b.textContent ?? '')).click()`,
      );
      await waitForJs(
        `(() => {
          const sec = document.querySelector('[aria-label="Apollo enrichment summary"]');
          const text = sec?.innerText ?? '';
          return Boolean(sec && text.includes('maya.chen@fjordanalytics.example') && text.includes('1 enriched'));
        })()`,
        'Apollo enrichment summary showing enriched email',
      );
      assert.equal(
        apolloStub.requests.filter((r) => r.url.includes('/people/match') || r.url.includes('/people/bulk_match')).length,
        1,
        'Expected exactly 1 credit-confirmed Apollo enrich request',
      );
      await snap('05b-prod-apollo-enriched.png');

      // Close modal cleanly via Done button
      await runB(
        'js',
        `[...document.querySelectorAll('[aria-label="Apollo enrichment summary"] button')].find((b) => b.textContent?.trim() === 'Done').click()`,
      );
      await waitForJs(
        `!document.querySelector('[role="dialog"][aria-label="Find prospects (Apollo)"]')`,
        'ApolloProspectModal closed cleanly',
      );

      // Verify enriched email persisted directly in PostgreSQL 18 public.crm_people
      const enrichedPerson = (
        await withOrgReadQuery(
          appPool,
          ORG_ID,
          `SELECT first_name, last_name, title, primary_email_norm
           FROM public.crm_people
           WHERE primary_email_norm = 'maya.chen@fjordanalytics.example'`,
        )
      ).rows[0];
      assert.ok(enrichedPerson, 'Expected Apollo-enriched person persisted in PostgreSQL 18');
      assert.equal(enrichedPerson.first_name, 'Maya');
      assert.equal(enrichedPerson.last_name, 'Chen');
      assert.equal(enrichedPerson.title, 'VP Operations');
      return '0-credit search (Maya Ch***) -> save -> credit preview -> Confirm & Enrich -> maya.chen@fjordanalytics.example in PG18';
    });

    // Verify 0 console errors across Flows 1-4 before triggering the intentional 503 disconnected-mailbox send in Flow 5
    const preInboxConsole = stripUntrustedEnvelope(await runB('console', '--errors'));
    assert.ok(
      !preInboxConsole || preInboxConsole.includes('(no console errors)'),
      `Unexpected console errors before /inbox:\n${preInboxConsole}`,
    );

    // -------------------------------------------------------------------------
    // Step 5: /inbox disconnected mailbox fail-closed reconnect banner against real crm-api
    // -------------------------------------------------------------------------
    await runStep(5, '/inbox disconnected mailbox 503 reconnect banner against real crm-api', async () => {
      await runB('goto', `${appBaseUrl}/inbox`);
      await waitForJs(
        `Boolean([...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.trim() === 'Compose email'))`,
        'Compose email button enabled on /inbox',
      );
      await assertNoPreviewMode('/inbox');

      await runB(
        'js',
        `[...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.trim() === 'Compose email').click()`,
      );
      await waitForJs(`Boolean(document.querySelector('input[type="email"][placeholder="founder@company.com"]'))`, 'Compose email panel');

      await runB('fill', 'input[type="email"][placeholder="founder@company.com"]', 'buyer@velocitycloud.io');
      await runB(
        'js',
        `(() => {
          const panel = document.querySelector('.aui-side-panel');
          const inputs = [...panel.querySelectorAll('input[type="text"], input:not([type])')];
          const subj = inputs.find((i) => !i.readOnly && !i.closest('[role="combobox"]') && i.placeholder !== 'Search contacts...');
          const area = panel.querySelector('textarea');
          if (!subj || !area) throw new Error('Missing subject or body input in Compose email panel');
          const setVal = (el, val) => {
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          };
          setVal(subj, 'Checking disconnected mailbox');
          setVal(area, 'Must fail closed with 503 and show reconnect CTA.');
        })()`,
      );
      await waitForJs(
        `Boolean([...document.querySelectorAll('.aui-side-panel button[type="submit"]')].find((b) => !b.disabled))`,
        'Send email submit button enabled',
      );
      await runB('click', '.aui-side-panel button[type="submit"]');

      await waitForJs(
        `(() => {
          const alert = document.querySelector('.aui-side-panel [role="alert"]');
          const link = alert?.querySelector('a[href="/governance?section=mailboxes"]');
          return Boolean(alert && link && /reconnect|unavailable|disconnected/i.test(alert.textContent ?? ''));
        })()`,
        'disconnected mailbox reconnect alert banner',
      );
      await snap('06-prod-inbox-disconnected.png');

      // Confirm only the expected 503 browser network resource log appeared (zero JS/React/uncaught errors)
      const inboxConsole = stripUntrustedEnvelope(await runB('console', '--errors'));
      if (inboxConsole && !inboxConsole.includes('(no console errors)')) {
        const unexpectedLines = inboxConsole
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0 && !/status of 503/i.test(l));
        assert.deepEqual(unexpectedLines, [], `Unexpected console errors on /inbox:\n${inboxConsole}`);
      }
      await runB('console', '--clear');

      const seen503 = apiStatusLog.some(
        (e) => e.method === 'POST' && e.path === `/v1/mailboxes/${disconnectedMailboxId}/send` && e.status === 503,
      );
      assert.equal(seen503, true, 'Expected live crm-api to return 503 on disconnected mailbox send');
      return '503 MAILBOX_CREDENTIALS_UNAVAILABLE rendered alert + Reconnect mailbox CTA';
    });

    // -------------------------------------------------------------------------
    // Step 6: /governance Delivery & Operations Health + /governance?warrant=<id> real browser approval -> PG18
    // -------------------------------------------------------------------------
    await runStep(6, '/governance Delivery Health panel + browser warrant approval verified in PG18', async () => {
      await runB('goto', `${appBaseUrl}/governance`);
      await waitForJs(
        `(() => {
          const sec = document.querySelector('section[aria-label="Delivery and operations health"]');
          if (!sec) return false;
          const t = sec.innerText ?? '';
          return t.includes('Delivery & Operations Health') &&
            !t.includes('Checking delivery health') &&
            t.includes('Buyer Effects Outbox') &&
            t.includes('Unhealthy Mailboxes') &&
            t.includes('Pending Approvals');
        })()`,
        'Delivery & Operations Health panel loaded from real GET /v1/ops/delivery-health',
      );
      await assertNoPreviewMode('/governance');
      const healthPanelText = await runB(
        'js',
        `document.querySelector('section[aria-label="Delivery and operations health"]').innerText`,
      );
      assert.match(healthPanelText, /disconnected-founder@prod-e2e\.example/);
      assert.match(healthPanelText, /quote_accept:/);
      await snap('07-prod-governance-delivery-health.png');

      // Navigate to focused warrant URL and approve in the browser
      await runB('goto', `${appBaseUrl}/governance?warrant=${encodeURIComponent(pendingActionId)}`);
      await waitForJs(
        `Boolean(document.querySelector('section[aria-label="Standalone warrant approvals"][data-hydrated="true"] article[data-warrant-id="${pendingActionId}"][data-warrant-status="pending"]'))`,
        'focused pending warrant card rendered',
      );
      await runB(
        'js',
        `(() => {
          const card = document.querySelector('article[data-warrant-id="${pendingActionId}"][data-warrant-status="pending"]');
          const btn = [...card.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Approve');
          if (!btn) throw new Error('Approve button not found on warrant card');
          btn.click();
        })()`,
      );
      await waitForJs(
        `Boolean(
          document.querySelector('article[data-warrant-id="${pendingActionId}"][data-warrant-status="approved"]') &&
          document.querySelector('input[aria-label="Issued warrant token"]')?.value.startsWith('war_local_v1.')
        )`,
        'warrant approved and war_local_v1 token rendered in browser',
      );
      await snap('08-prod-governance-warrant-approved.png');

      // Verify directly in PostgreSQL 18 (public.crm_local_warrants)
      const dbWarrant = (
        await withOrgReadQuery(
          appPool,
          ORG_ID,
          `SELECT status, approved_by, warrant_sha256 FROM public.crm_local_warrants WHERE action_id = $1`,
          [pendingActionId],
        )
      ).rows[0];
      assert.ok(dbWarrant, 'Expected warrant row in PostgreSQL 18');
      assert.equal(dbWarrant.status, 'approved');
      assert.ok(dbWarrant.approved_by, 'Expected approved_by recorded in PG18');
      assert.match(String(dbWarrant.warrant_sha256 ?? ''), /^[0-9a-f]{64}$/, 'Expected SHA-256 warrant digest in PG18');
      return `Delivery Health live + ${pendingActionId.slice(0, 18)}... approved in browser & PG18`;
    });

    // -------------------------------------------------------------------------
    // Seed live buyer-portal quote + booking portal token in PG18 for Astro buyer flows (Steps 7 & 8)
    // -------------------------------------------------------------------------
    const buyerCompany = (
      await apiCall('POST', '/v1/objects/company/records', {
        body: {
          name: 'Harbor Buyer Corp',
          domain_norm: 'harborbuyer.example',
          industry: 'Logistics',
          arr_cents: 2_400_000,
          currency: 'USD',
        },
      })
    ).json.record;
    const buyerPerson = (
      await apiCall('POST', '/v1/objects/person/records', {
        body: {
          first_name: 'Elena',
          last_name: 'Buyer',
          primary_email_norm: 'elena@harborbuyer.example',
          company_id: buyerCompany.id,
          consent_state: 'granted',
        },
      })
    ).json.record;
    const buyerDeal = (
      await apiCall('POST', '/v1/objects/deal/records', {
        body: {
          title: 'Harbor Enterprise Annual Order',
          pipeline_slug: 'sales',
          stage_slug: 'proposal',
          amount_cents: 2_400_000,
          currency: 'USD',
          company_id: buyerCompany.id,
          primary_person_id: buyerPerson.id,
        },
      })
    ).json.record;
    const buyerQuote = (
      await apiCall('POST', `/v1/deals/${buyerDeal.id}/quotes`, {
        body: {
          title: 'Harbor Annual Order Form',
          recipient_email: 'elena@harborbuyer.example',
          currency: 'USD',
          line_items: [
            { name: 'Enterprise Core License', sku: 'CORE-ENT-1Y', quantity: 1, unit_price_cents: 2_000_000 },
            { name: 'Dedicated Onboarding', sku: 'ONB-PRO', quantity: 1, unit_price_cents: 400_000 },
          ],
        },
      })
    ).json.quote;
    const buyerQuoteIssue = await apiCall('POST', `/v1/quotes/${buyerQuote.id}/decide`, {
      body: { decision: 'approve', recipient_email: 'elena@harborbuyer.example' },
    });
    assert.equal(buyerQuoteIssue.status, 200, JSON.stringify(buyerQuoteIssue.json));
    const buyerRoomUrl = String(buyerQuoteIssue.json.buyer_room_url ?? '');
    assert.ok(
      buyerRoomUrl.startsWith(`${portalsBaseUrl}/q/`),
      `Expected buyer_room_url to start with ${portalsBaseUrl}/q/, got ${buyerRoomUrl}`,
    );
    const buyerQuoteToken = decodeURIComponent(buyerRoomUrl.slice(`${portalsBaseUrl}/q/`.length));
    assert.ok(buyerQuoteToken.length > 10);

    const bookingTokRes = await apiCall('POST', '/v1/portals/tokens', {
      body: {
        kind: 'booking_link',
        slug: `buyer_e2e_call_${SUFFIX}`,
        config: { host_owner_id: adminUserId, duration_minutes: 30 },
      },
    });
    assert.equal(bookingTokRes.status, 201, JSON.stringify(bookingTokRes.json));
    const buyerBookingToken = bookingTokRes.json.token;

    // -------------------------------------------------------------------------
    // Step 7: Real Astro Buyer Quote Room (/q/<token>): render, PDF download (%PDF), accept -> PG18 closed_won
    // -------------------------------------------------------------------------
    await runStep(7, 'Astro Buyer Quote Room /q/<token> view, PDF (%PDF) & accept -> PG18 closed_won', async () => {
      await runB('goto', `${portalsBaseUrl}/q/${encodeURIComponent(buyerQuoteToken)}`);
      await waitForJs(
        `(() => {
          const t = document.body?.innerText ?? '';
          return t.includes('Harbor Annual Order Form') &&
            t.includes('Enterprise Core License') &&
            t.includes('Dedicated Onboarding') &&
            t.includes('$24,000.00');
        })()`,
        'live Astro quote room with line items and $24,000.00 total',
      );
      const hasPreviewBanner = await runB('js', `Boolean((document.body?.innerText ?? '').includes('Sample quote'))`);
      assert.equal(hasPreviewBanner, 'false', 'Live Astro quote room must NOT render sample quote banner');
      await snap('09-prod-portal-quote-view.png');

      // Verify PDF download link served by Astro /api/quote-pdf/:token returns HTTP 200 starting with %PDF
      const pdfCheckRaw = await runB(
        'js',
        `(async () => {
          const link = document.querySelector('a[href^="/api/quote-pdf/"]');
          if (!link) throw new Error('Download PDF link not found');
          const res = await fetch(link.getAttribute('href'), { cache: 'no-store' });
          const buf = new Uint8Array(await res.arrayBuffer());
          const head = String.fromCharCode(...buf.slice(0, 8));
          return JSON.stringify({
            status: res.status,
            contentType: res.headers.get('content-type') ?? '',
            head,
            bytes: buf.byteLength,
          });
        })()`,
      );
      const pdfCheck = JSON.parse(pdfCheckRaw);
      assert.equal(pdfCheck.status, 200, JSON.stringify(pdfCheck));
      assert.ok(pdfCheck.contentType.includes('application/pdf'), JSON.stringify(pdfCheck));
      assert.ok(pdfCheck.head.startsWith('%PDF'), `Expected %PDF header, got ${JSON.stringify(pdfCheck)}`);
      assert.ok(pdfCheck.bytes > 200);

      // Navigate to the signature section, fill signer form, check acceptance, and submit in the browser
      await runB('js', `location.hash = '#signature'`);
      await waitForJs(`Boolean(document.querySelector('#signature input[name="signer_name"]'))`, 'Quote signature form visible');
      await runB('fill', '#signature input[name="signer_name"]', 'Elena Buyer');
      await runB('fill', '#signature input[name="signer_email"]', 'elena@harborbuyer.example');
      await runB('fill', '#signature input[name="po_number"]', 'PO-E2E-2027');
      await runB(
        'js',
        `(() => {
          const cb = document.querySelector('#signature input[name="accept_quote"]');
          if (!cb) throw new Error('accept_quote checkbox not found');
          if (!cb.checked) cb.click();
        })()`,
      );
      await runB('click', '#signature button[type="submit"]');
      await runB('wait', '--load');
      await waitForJs(
        `(() => {
          const t = document.body?.innerText ?? '';
          return t.includes('Quote Accepted') && t.includes('Elena Buyer') && !t.includes('sample signature');
        })()`,
        'live Quote Accepted confirmation banner in Astro portal',
      );
      await snap('10-prod-portal-quote-accepted.png');

      // Assert directly in PostgreSQL 18 that quote is accepted AND deal transitioned to closed_won
      const dbQuote = (
        await withOrgReadQuery(
          appPool,
          ORG_ID,
          `SELECT status, signed_at FROM public.crm_quotes WHERE id = $1`,
          [buyerQuote.id],
        )
      ).rows[0];
      assert.equal(dbQuote.status, 'accepted');
      assert.ok(dbQuote.signed_at, 'Expected signed_at timestamp in PG18');

      const dbDeal = (
        await withOrgReadQuery(
          appPool,
          ORG_ID,
          `SELECT stage_slug, status FROM public.crm_deals WHERE id = $1`,
          [buyerDeal.id],
        )
      ).rows[0];
      assert.equal(dbDeal.stage_slug, 'closed_won');
      assert.equal(dbDeal.status, 'won');
      return `quote rendered ($24,000.00) + PDF ${pdfCheck.bytes}B (%PDF) + accepted -> PG18 stage_slug=closed_won`;
    });

    // -------------------------------------------------------------------------
    // Step 8: Real Astro Public Booking Portal (/book/<token>): slot select + book -> PG18 crm_bookings
    // -------------------------------------------------------------------------
    await runStep(8, 'Astro Public Booking Portal /book/<token> slot booking verified in PG18', async () => {
      await runB('goto', `${portalsBaseUrl}/book/${encodeURIComponent(buyerBookingToken)}`);
      await waitForJs(
        `(() => {
          const radios = document.querySelectorAll('.booking-times input[type="radio"][name="slot_start_at"]');
          const nextBtn = document.querySelector('.booking-next');
          return radios.length > 0 && Boolean(nextBtn);
        })()`,
        'live Astro booking slots and Continue button rendered',
      );
      const hasSampleBooking = await runB('js', `Boolean((document.body?.innerText ?? '').includes('Sample booking'))`);
      assert.equal(hasSampleBooking, 'false', 'Live Astro booking portal must NOT render Sample booking badge');

      // Choose an available slot, advance to guest details step, fill details, and submit
      const chosenSlotStartAt = await runB(
        'js',
        `(() => {
          const radios = [...document.querySelectorAll('.booking-times input[type="radio"][name="slot_start_at"]')];
          const target = radios[1] ?? radios[0];
          target.click();
          document.querySelector('.booking-next').click();
          return target.value;
        })()`,
      );
      assert.ok(chosenSlotStartAt.length > 10, `Expected ISO slot_start_at, got ${chosenSlotStartAt}`);
      await waitForJs(
        `document.querySelector('.booking-form')?.dataset.step === 'details'`,
        'booking details form step active',
      );
      await runB('fill', '.booking-form input[name="guest_name"]', 'Jordan Buyer');
      await runB('fill', '.booking-form input[name="guest_email"]', 'jordan-book@harborbuyer.example');
      await runB('fill', '.booking-form input[name="company_name"]', 'Harbor Buyer Corp');
      await snap('11-prod-portal-booking-form.png');

      await runB('click', '.booking-form button[type="submit"]');
      await runB('wait', '--load');
      await waitForJs(
        `(() => {
          const sec = document.querySelector('.booking-confirmation');
          const t = sec?.innerText ?? '';
          return Boolean(sec && t.includes('Your call is booked') && t.includes('jordan-book@harborbuyer.example') && !t.includes('sample confirmation'));
        })()`,
        'live Astro booking confirmation rendered',
      );
      await snap('12-prod-portal-booking-confirmed.png');

      // Assert persisted directly in PostgreSQL 18 public.crm_bookings
      const dbBooking = (
        await withOrgReadQuery(
          appPool,
          ORG_ID,
          `SELECT guest_name, guest_email_norm, status, slot_start_at
           FROM public.crm_bookings
           WHERE guest_email_norm = 'jordan-book@harborbuyer.example'`,
        )
      ).rows[0];
      assert.ok(dbBooking, 'Expected persisted booking row in PostgreSQL 18 crm_bookings');
      assert.equal(dbBooking.guest_name, 'Jordan Buyer');
      assert.equal(dbBooking.guest_email_norm, 'jordan-book@harborbuyer.example');
      assert.equal(dbBooking.status, 'confirmed');
      assert.equal(new Date(dbBooking.slot_start_at).toISOString(), new Date(chosenSlotStartAt).toISOString());
      return `booked ${chosenSlotStartAt} for jordan-book@harborbuyer.example -> confirmed in PG18 crm_bookings`;
    });

    // -------------------------------------------------------------------------
    // Step 9: Global zero console errors, zero uncaught page errors, zero unexpected HTTP 5xx (apps/app + apps/portals)
    // -------------------------------------------------------------------------
    await runStep(9, 'Global audit: 0 console errors, 0 uncaught page errors, 0 unexpected 5xx (app + portals)', async () => {
      const postConsole = stripUntrustedEnvelope(await runB('console', '--errors'));
      assert.ok(
        !postConsole || postConsole.includes('(no console errors)'),
        `Unexpected browser console errors:\n${postConsole}`,
      );

      const unexpectedApi5xx = apiStatusLog.filter(
        (e) =>
          e.status >= 500 &&
          !(e.method === 'POST' && e.path === `/v1/mailboxes/${disconnectedMailboxId}/send` && e.status === 503),
      );
      assert.deepEqual(
        unexpectedApi5xx,
        [],
        `Unexpected crm-api HTTP 5xx responses: ${JSON.stringify(unexpectedApi5xx)}`,
      );

      const networkRaw = stripUntrustedEnvelope(await runB('network'));
      const unexpectedBrowser5xx = networkRaw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(
          (line) =>
            /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+\s+(?:→|->)\s+5\d{2}\b/.test(line) &&
            !line.includes(`/api/crm/mailboxes/${disconnectedMailboxId}/send`),
        );
      assert.deepEqual(
        unexpectedBrowser5xx,
        [],
        `Unexpected browser HTTP 5xx responses:\n${unexpectedBrowser5xx.join('\n')}`,
      );

      return `${apiStatusLog.length} live API calls audited; 0 console errors, 0 unexpected 5xx`;
    });

    // -------------------------------------------------------------------------
    // Step 10: Connected subject_and_metadata mailbox -> /inbox threaded reply (Re: Annual renewal pricing)
    // -------------------------------------------------------------------------
    let connectedMailboxId = '';
    let chrisPersonId = '';
    await runStep(
      10,
      '/inbox connected subject_and_metadata mailbox threaded reply (Re: Annual renewal pricing)',
      async () => {
        const chrisRes = await apiCall('POST', '/v1/objects/person/records', {
          body: {
            first_name: 'Chris',
            last_name: 'Park',
            primary_email_norm: 'chris.park@renewal-buyer.example',
            consent_state: 'granted',
          },
        });
        assert.equal(chrisRes.status, 201, JSON.stringify(chrisRes.json));
        chrisPersonId = chrisRes.json.record.id;

        const connMbRes = await apiCall('POST', '/v1/mailboxes', {
          body: {
            email_address: 'rep-connected@prod-e2e.example',
            provider: 'imap_smtp',
            connect_binding_ref: 'connect:smtp/connected-uiprod',
            privacy_tier: 'subject_and_metadata',
            daily_send_cap: 50,
          },
        });
        assert.equal(connMbRes.status, 201, JSON.stringify(connMbRes.json));
        connectedMailboxId = connMbRes.json.mailbox.id;

        inboundMailboxQueue.push({
          externalMessageId: `uiprod_in_renewal_${SUFFIX}`,
          threadId: 'thr_uiprod_renewal_1',
          rfcMessageId: '<renewal-in-1@renewal-buyer.example>',
          direction: 'inbound',
          fromEmail: 'chris.park@renewal-buyer.example',
          toEmails: ['rep-connected@prod-e2e.example'],
          subject: 'Annual renewal pricing',
          bodyText: 'Hi team, can we review our annual renewal pricing options this week?',
          occurredAt: new Date().toISOString(),
        });

        const syncRes = await apiCall('POST', `/v1/mailboxes/${connectedMailboxId}/sync`, { body: {} });
        assert.equal(syncRes.status, 200, JSON.stringify(syncRes.json));
        assert.equal(syncRes.json.syncedCount, 1, JSON.stringify(syncRes.json));
        assert.equal(syncRes.json.privacy_tier, 'subject_and_metadata', JSON.stringify(syncRes.json));

        await runB('goto', `${appBaseUrl}/inbox`);
        await waitForJs(
          `(() => {
            const t = document.body?.innerText ?? '';
            return t.includes('Annual renewal pricing') && Boolean(document.getElementById('inbox-reply-subject'));
          })()`,
          'inbound renewal thread and reply composer rendered on /inbox',
        );
        await assertNoPreviewMode('/inbox');

        // Ensure Chris Park's Annual renewal pricing thread is selected
        await runB(
          'js',
          `(() => {
            const btn = [...document.querySelectorAll('button, [role="option"], [role="listitem"]')]
              .find((el) => (el.textContent ?? '').includes('Annual renewal pricing'));
            if (btn && typeof btn.click === 'function') btn.click();
          })()`,
        );
        await waitForJs(
          `document.getElementById('inbox-reply-subject')?.value === 'Re: Annual renewal pricing'`,
          'reply subject pre-populated with Re: Annual renewal pricing',
        );

        const prefilledSubject = await runB('js', `document.getElementById('inbox-reply-subject')?.value ?? ''`);
        assert.equal(prefilledSubject, 'Re: Annual renewal pricing');
        assert.notEqual(prefilledSubject, 'Re: Chris Park');

        const replyText = 'Sharing our updated two-year annual renewal pricing schedule today.';
        await runB('fill', '#inbox-reply-body', replyText);
        await waitForJs(
          `Boolean(document.querySelector('button.crm-reply-submit:not([disabled])'))`,
          'Send reply button enabled on /inbox',
        );
        await runB('click', 'button.crm-reply-submit');

        await waitForJs(
          `(() => {
            const t = document.body?.innerText ?? '';
            return t.includes(${JSON.stringify(replyText)}) && !document.querySelector('[role="alert"]');
          })()`,
          'sent threaded reply rendered in /inbox conversation UI',
        );
        await snap('13-prod-inbox-threaded-reply.png');

        const seen201 = apiStatusLog.some(
          (e) =>
            e.method === 'POST' &&
            e.path === `/v1/objects/person/records/${chrisPersonId}/compose-email` &&
            e.status === 201,
        );
        assert.equal(seen201, true, 'Expected live crm-api to return 201 on compose-email threaded reply');
        assert.equal(sentMailboxEmails.length, 1, 'Expected exactly 1 reply delivered via connected mailbox stub');
        assert.equal(sentMailboxEmails[0].toEmail, 'chris.park@renewal-buyer.example');
        assert.equal(sentMailboxEmails[0].subject, 'Re: Annual renewal pricing');
        assert.equal(sentMailboxEmails[0].threadId, 'thr_uiprod_renewal_1');
        assert.equal(sentMailboxEmails[0].inReplyTo, '<renewal-in-1@renewal-buyer.example>');
        return 'subject_and_metadata -> Re: Annual renewal pricing -> 201 threaded reply rendered & delivered';
      },
    );

    // -------------------------------------------------------------------------
    // Step 11: Agent cadence approval -> /governance?proposal=<id> -> Approve & Send -> war_v1 & PG18 verify
    // -------------------------------------------------------------------------
    await runStep(
      11,
      '/governance?proposal=<id> agent cadence Approve & Send -> war_v1 warrant, dispatch & zero console/5xx',
      async () => {
        const cadenceAgentMint = await apiCall('POST', '/v1/agents/principals', {
          body: {
            slug: `uiprod_cadence_agent_${SUFFIX}`,
            display_name: 'Browser Cadence Agent',
            role: 'rep',
            autonomy_rung: 'bounded_autonomous',
            allowed_tools: ['crm_enroll_cadence'],
          },
        });
        assert.equal(cadenceAgentMint.status, 201, JSON.stringify(cadenceAgentMint.json));

        const mcpEnroll = await apiCall('POST', '/v1/mcp', {
          bearer: cadenceAgentMint.json.api_key,
          body: {
            jsonrpc: '2.0',
            id: 11,
            method: 'tools/call',
            params: {
              name: 'crm_enroll_cadence',
              arguments: {
                cadence_slug: 'uiprod_renewal_cadence',
                mailbox_id: connectedMailboxId,
                person_id: chrisPersonId,
                steps: [
                  {
                    delay_hours: 0,
                    subject: 'Renewal follow-up for {{first_name}}',
                    body_text: 'Hi {{first_name}}, sharing our updated renewal pricing schedule.',
                    requires_approval: false,
                  },
                  {
                    delay_hours: 48,
                    subject: 'Checking back, {{first_name}}',
                    body_text: 'Let us know if you have any questions.',
                    requires_approval: false,
                  },
                ],
              },
            },
          },
        });
        assert.equal(mcpEnroll.status, 200, JSON.stringify(mcpEnroll.json));
        const cadenceRun = mcpEnroll.json.result.structuredContent.run;
        assert.equal(cadenceRun.origin_actor_type, 'agent');
        assert.equal(cadenceRun.steps_json[0].requires_approval, true);

        const advRes = await apiCall('POST', `/v1/cadences/${cadenceRun.id}/advance`, { body: {} });
        assert.equal(advRes.status, 200, JSON.stringify(advRes.json));
        assert.equal(advRes.json.outcome, 'awaiting_approval');
        const proposalId = advRes.json.proposal_id;
        assert.ok(proposalId, 'Expected cadence_send proposal_id');
        assert.equal(advRes.json.governance_url, `/governance?proposal=${encodeURIComponent(proposalId)}`);

        await runB('goto', `${appBaseUrl}/governance?proposal=${encodeURIComponent(proposalId)}`);
        await waitForJs(
          `Boolean(document.querySelector('[data-testid="cadence-approval-panel"][data-hydrated="true"] [data-proposal-id="${proposalId}"]'))`,
          'CadenceApprovalPanel focused proposal card rendered',
        );
        await assertNoPreviewMode('/governance?proposal=');

        const cardTextBefore = await runB(
          'js',
          `document.querySelector('[data-testid="cadence-approval-panel"] [data-proposal-id="${proposalId}"]')?.innerText ?? ''`,
        );
        assert.match(cardTextBefore, /chris\.park@renewal-buyer\.example/);
        assert.match(cardTextBefore, /rep-connected@prod-e2e\.example/);
        assert.match(cardTextBefore, /Renewal follow-up for Chris/);
        assert.match(cardTextBefore, /Hi Chris, sharing our updated renewal pricing schedule\./);
        assert.match(cardTextBefore, /Agent-enrolled/);
        await snap('14-prod-governance-cadence-pending.png');

        await runB(
          'js',
          `(() => {
            const card = document.querySelector('[data-testid="cadence-approval-panel"] [data-proposal-id="${proposalId}"]');
            const btn = [...card.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Approve & Send');
            if (!btn) throw new Error('Approve & Send button not found on CadenceApprovalPanel');
            btn.click();
          })()`,
        );

        await waitForJs(
          `(() => {
            const card = document.querySelector('[data-testid="cadence-approval-panel"] [data-proposal-id="${proposalId}"]');
            if (!card) return false;
            const text = card.innerText ?? '';
            const hasApproveBtn = [...card.querySelectorAll('button')].some((b) => /Approve & Send/i.test(b.textContent ?? ''));
            return text.includes('Executed') && text.includes('act_local_') && text.includes('rcpt_local_') && !hasApproveBtn;
          })()`,
          'CadenceApprovalPanel updated to Executed with warrant action & receipt',
        );
        await snap('15-prod-governance-cadence-executed.png');

        // Verify live PG18 state: proposal executed, single-use war_v1 warrant consumed, cadence advanced, 1 email dispatched
        const dbProposal = (
          await withOrgReadQuery(
            appPool,
            ORG_ID,
            `SELECT status, ledger_action_id, ledger_receipt_id FROM public.crm_agent_proposals WHERE id = $1`,
            [proposalId],
          )
        ).rows[0];
        assert.equal(dbProposal?.status, 'executed');
        assert.match(String(dbProposal?.ledger_action_id ?? ''), /^act_local_/);
        assert.match(String(dbProposal?.ledger_receipt_id ?? ''), /^rcpt_local_/);

        const dbWarrant = (
          await withOrgReadQuery(
            appPool,
            ORG_ID,
            `SELECT action, target, status, consumed_at FROM public.crm_local_warrants WHERE action_id = $1`,
            [dbProposal.ledger_action_id],
          )
        ).rows[0];
        assert.equal(dbWarrant?.action, 'crm.cadence.send');
        assert.equal(dbWarrant?.target, `cadence:${cadenceRun.id}`);
        assert.equal(dbWarrant?.status, 'consumed');
        assert.ok(dbWarrant?.consumed_at, 'Expected consumed_at on single-use war_v1 cadence warrant');

        const dbRun = (
          await withOrgReadQuery(
            appPool,
            ORG_ID,
            `SELECT current_step, status FROM public.crm_cadence_runs WHERE id = $1`,
            [cadenceRun.id],
          )
        ).rows[0];
        assert.equal(dbRun?.current_step, 1);
        assert.equal(dbRun?.status, 'active');

        assert.equal(sentMailboxEmails.length, 2, 'Expected cadence dispatch email delivered via connected mailbox');
        assert.equal(sentMailboxEmails[1].toEmail, 'chris.park@renewal-buyer.example');
        assert.equal(sentMailboxEmails[1].subject, 'Renewal follow-up for Chris');

        // Final global audit across Flows 10 & 11 too: 0 console errors, 0 unexpected 5xx
        const finalConsole = stripUntrustedEnvelope(await runB('console', '--errors'));
        assert.ok(
          !finalConsole || finalConsole.includes('(no console errors)'),
          `Unexpected browser console errors in Flows 10-11:\n${finalConsole}`,
        );
        const finalUnexpectedApi5xx = apiStatusLog.filter(
          (e) =>
            e.status >= 500 &&
            !(e.method === 'POST' && e.path === `/v1/mailboxes/${disconnectedMailboxId}/send` && e.status === 503),
        );
        assert.deepEqual(
          finalUnexpectedApi5xx,
          [],
          `Unexpected crm-api HTTP 5xx responses across Flows 1-11: ${JSON.stringify(finalUnexpectedApi5xx)}`,
        );
        const finalNetworkRaw = stripUntrustedEnvelope(await runB('network'));
        const finalUnexpectedBrowser5xx = finalNetworkRaw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(
            (line) =>
              /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+\s+(?:→|->)\s+5\d{2}\b/.test(line) &&
              !line.includes(`/api/crm/mailboxes/${disconnectedMailboxId}/send`),
          );
        assert.deepEqual(
          finalUnexpectedBrowser5xx,
          [],
          `Unexpected browser HTTP 5xx responses across Flows 1-11:\n${finalUnexpectedBrowser5xx.join('\n')}`,
        );

        return `CadenceApprovalPanel Approve & Send -> war_v1 consumed (${dbProposal.ledger_action_id.slice(0, 18)}..), step=1, 0 console/5xx`;
      },
    );

    // -------------------------------------------------------------------------
    // Step 12: Continuous Golden-Path Founder Lineage (Empty Org -> CSV Import -> Deal -> Quote -> Warrant -> Astro Buyer Sign -> Won -> Forecast -> pg_dump/psql Restore)
    // -------------------------------------------------------------------------
    await runStep(
      12,
      'Continuous golden-path founder lineage (empty org -> import -> deal -> quote -> warrant -> sign -> won -> forecast -> restore)',
      async () => {
        const goldenBoot = await bootstrapWorkspace(appPool, {
          orgId: GOLDEN_ORG_ID,
          env: { CRM_SEED_DEMO_RECORDS: '0' },
        });
        assert.equal(goldenBoot.ok, true);
        assert.equal(goldenBoot.seededDemoRecords, false);

        // Confirm brand-new org starts strictly empty (zero seeded demo records)
        const emptyCounts = (
          await withOrgReadQuery(
            appPool,
            GOLDEN_ORG_ID,
            `SELECT
               (SELECT count(*)::int FROM public.crm_companies) AS companies,
               (SELECT count(*)::int FROM public.crm_people) AS people,
               (SELECT count(*)::int FROM public.crm_deals) AS deals,
               (SELECT count(*)::int FROM public.crm_quotes) AS quotes`,
          )
        ).rows[0];
        assert.deepEqual(emptyCounts, { companies: 0, people: 0, deals: 0, quotes: 0 });

        const goldenStaticToken = `uiprod_golden_static_${randomBytes(24).toString('hex')}`;
        const goldenAuthSecret = `uiprod_golden_auth_${randomBytes(24).toString('hex')}`;
        const goldenSessionSecret = `uiprod_golden_sess_${randomBytes(24).toString('hex')}`;
        const goldenAdminEmail = 'founder@golden-lineage.test';
        const goldenAdminPassword = 'GoldenLineage2027!Strong';
        const goldenAppPort = await findFreePort();
        const goldenAppBaseUrl = `http://127.0.0.1:${goldenAppPort}`;
        const goldenPortalsPort = await findFreePort();
        const goldenPortalsBaseUrl = `http://127.0.0.1:${goldenPortalsPort}`;
        const goldenApiStatusLog = [];

        let goldenApiFetch = null;
        goldenApiServer = http.createServer(
          getRequestListener(async (request, env) => {
            if (!goldenApiFetch) return new Response('Initializing', { status: 503 });
            const res = await goldenApiFetch(request, env);
            const u = new URL(request.url);
            goldenApiStatusLog.push({ method: request.method, path: u.pathname, status: res.status });
            return res;
          }),
        );
        await new Promise((resolve, reject) => {
          goldenApiServer.once('error', reject);
          goldenApiServer.listen(0, '127.0.0.1', resolve);
        });
        const goldenApiAddr = goldenApiServer.address();
        if (!goldenApiAddr || typeof goldenApiAddr === 'string') {
          throw new Error('Failed to bind golden crm-api loopback port');
        }
        const goldenApiBaseUrl = `http://127.0.0.1:${goldenApiAddr.port}`;

        const goldenMail = createStubMailTransport();
        const { app: goldenApp } = createCrmApp({
          repo: new CrmRepository(appPool),
          mail: goldenMail,
          events: new ConnectionsEventEmitter(),
          mailFrom: 'quotes@golden-lineage.test',
          replyToDomain: 'inbound.golden-lineage.test',
          replySigningSecret: 'golden_reply_secret_32_bytes_min_ok',
          portalSigningSecret: 'golden_portal_secret_32_bytes_min_ok',
          standaloneAuthSecret: goldenAuthSecret,
          publicBaseUrl: goldenApiBaseUrl,
          portalsBaseUrl: goldenPortalsBaseUrl,
          appBaseUrl: goldenAppBaseUrl,
          auth: {
            standaloneToken: goldenStaticToken,
            defaultOrgId: GOLDEN_ORG_ID,
          },
        });
        goldenApiFetch = goldenApp.fetch;

        const goldenApiCall = async (method, apiPath, { body, bearer = goldenStaticToken, unauth = false } = {}) => {
          const headers = { 'x-archway-org-id': GOLDEN_ORG_ID };
          if (!unauth) {
            if (bearer) headers.authorization = `Bearer ${bearer}`;
            if (bearer === goldenStaticToken) {
              headers['x-archway-actor-id'] = 'golden_e2e_admin';
              headers['x-archway-role'] = 'admin';
            }
          }
          if (body !== undefined) headers['content-type'] = 'application/json';
          const res = await fetch(`${goldenApiBaseUrl}${apiPath}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          const json = await res.json().catch(() => null);
          return { status: res.status, json };
        };

        const goldenSetup = await goldenApiCall('POST', '/v1/auth/standalone/setup', {
          unauth: true,
          body: {
            email: goldenAdminEmail,
            display_name: 'Golden Founder',
            password: goldenAdminPassword,
          },
        });
        assert.equal(goldenSetup.status, 201, JSON.stringify(goldenSetup.json));
        goldenApiStatusLog.length = 0;

        goldenNextChild = spawn(
          path.join(APP_DIR, 'node_modules/.bin/next'),
          ['start', '-H', '127.0.0.1', '-p', String(goldenAppPort)],
          {
            cwd: APP_DIR,
            env: {
              ...process.env,
              NODE_ENV: 'production',
              CRM_API_URL: goldenApiBaseUrl,
              ARCHWAY_CRM_API_URL: goldenApiBaseUrl,
              CRM_PUBLIC_API_URL: goldenApiBaseUrl,
              CRM_APP_URL: goldenAppBaseUrl,
              ARCHWAY_CRM_ORG_ID: GOLDEN_ORG_ID,
              ARCHWAY_CRM_SESSION_SECRET: goldenSessionSecret,
              ARCHWAY_PREVIEW_MODE: '0',
              ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL: '0',
              ARCHWAY_CONSOLE_URL: '',
              ARCHWAY_CONSOLE_ISSUER: '',
              ARCHWAY_CONSOLE_COOKIE_KEYS: '',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        goldenNextChild.stderr?.on('data', (chunk) => {
          nextStderrLines.push(`[golden-next] ${chunk.toString('utf8')}`);
        });
        await waitForHttp(`${goldenAppBaseUrl}/api/health`, 25000);

        goldenPortalsChild = spawn(process.execPath, [PORTALS_ENTRY], {
          cwd: PORTALS_DIR,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            NODE_ENV: 'production',
            HOST: '127.0.0.1',
            PORT: String(goldenPortalsPort),
            CRM_API_URL: goldenApiBaseUrl,
            CRM_PORTALS_URL: goldenPortalsBaseUrl,
            CRM_ALLOW_LOOPBACK_PUBLIC_URLS: '1',
          },
        });
        goldenPortalsChild.stderr?.on('data', (chunk) => {
          portalsStderrLines.push(`[golden-portals] ${chunk.toString('utf8')}`);
        });
        await waitForHttp(`${goldenPortalsBaseUrl}/api/health`, 20000);

        await runB('console', '--clear');
        await runB('network', '--clear');

        // 1. Sign into the brand-new empty workspace in Chromium (zero preview mode)
        await runB('goto', `${goldenAppBaseUrl}/sign-in`);
        await waitForJs(
          `Boolean(document.querySelector('input[name="email"]:not([disabled])') && document.body.innerText.includes('Sign in to CRM'))`,
          'golden org /sign-in ready',
        );
        await runB('fill', 'input[name="email"]', goldenAdminEmail);
        await runB('fill', 'input[name="password"]', goldenAdminPassword);
        await runB('click', 'button[type="submit"]');
        await waitForJs(`location.pathname !== '/sign-in' && location.pathname.startsWith('/')`, 'golden org login redirect');
        await runB('wait', '--load');
        await assertNoPreviewMode('golden-org');

        const fillReactInput = async (selector, value) => {
          await runB(
            'js',
            `(() => {
              const el = document.querySelector(${JSON.stringify(selector)});
              if (!el) throw new Error('Input not found: ' + ${JSON.stringify(selector)});
              const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            })()`,
          );
        };

        // 2a. Import Golden Lineage Corp via live generic browser CSV import wizard
        await runB('goto', `${goldenAppBaseUrl}/directory/company`);
        await waitForJs(`Boolean(document.getElementById('import-records'))`, 'golden /directory/company Import button');
        await runB('click', '#import-records');
        await waitForJs(`Boolean(document.getElementById('csv-paste'))`, 'golden company CSV wizard Step 1');
        await fillReactInput(
          '#csv-paste',
          ['Company Name,Website,Industry', 'Golden Lineage Corp,golden-lineage.test,Enterprise Software'].join('\n'),
        );
        await runB('js', `[...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.trim() === 'Next').click()`);
        await waitForJs(`Boolean(document.querySelector('table.crm-csv-map'))`, 'golden company CSV wizard Step 2');
        await runB('js', `[...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.trim() === 'Next').click()`);
        await waitForJs(
          `Boolean([...document.querySelectorAll('button')].find((b) => !b.disabled && /Import 1 row/i.test(b.textContent ?? '')))`,
          'golden company CSV wizard Step 3 Import button',
        );
        await runB('js', `[...document.querySelectorAll('button')].find((b) => !b.disabled && /Import 1 row/i.test(b.textContent ?? '')).click()`);
        await waitForJs(`Boolean(document.body.innerText.includes('1 company imported.'))`, 'golden company CSV import complete');
        await runB('js', `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Back to companies').click()`);
        await waitForJs(`Boolean(document.body.innerText.includes('Golden Lineage Corp'))`, 'Golden Lineage Corp visible in table');

        const goldenCoRow = (
          await withOrgReadQuery(appPool, GOLDEN_ORG_ID, `SELECT id, name, domain_norm FROM public.crm_companies`)
        ).rows[0];
        assert.ok(goldenCoRow, 'Expected Golden Lineage Corp in PG 18');
        assert.equal(goldenCoRow.name, 'Golden Lineage Corp');
        assert.equal(goldenCoRow.domain_norm, 'golden-lineage.test');
        const goldenCompanyId = String(goldenCoRow.id);

        // 2b. Import multi-email contact via live generic browser CSV import wizard & verify Step 3 identity display + PG 18 persistence
        await runB('goto', `${goldenAppBaseUrl}/directory/person`);
        await waitForJs(`Boolean(document.getElementById('import-records'))`, 'golden /directory/person Import button');
        await runB('click', '#import-records');
        await waitForJs(`Boolean(document.getElementById('csv-paste'))`, 'golden person CSV wizard Step 1');
        await fillReactInput(
          '#csv-paste',
          [
            'First Name,Last Name,Email,Billing Email',
            'Ada,Lovelace,founder.buyer@golden-lineage.test,billing@golden-lineage.test',
          ].join('\n'),
        );
        await runB('js', `[...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.trim() === 'Next').click()`);
        await waitForJs(`Boolean(document.querySelector('table.crm-csv-map'))`, 'golden person CSV wizard Step 2');
        await runB('js', `[...document.querySelectorAll('button')].find((b) => !b.disabled && b.textContent?.trim() === 'Next').click()`);
        await waitForJs(
          `(() => {
            const box = document.querySelector('[aria-label="Detected email identities and suppressions"]');
            const t = box?.innerText ?? '';
            return Boolean(box && t.includes('2') && t.includes('1 primary, 1 additional'));
          })()`,
          'Step 3 detected email identities summary (1 primary, 1 additional)',
        );
        const step3Body = await runB('js', `document.body.innerText`);
        assert.ok(
          step3Body.includes('founder.buyer@golden-lineage.test (+1 additional)'),
          'Step 3 preview table must display additional email count',
        );
        await runB('js', `[...document.querySelectorAll('button')].find((b) => !b.disabled && /Import 1 row/i.test(b.textContent ?? '')).click()`);
        await waitForJs(`Boolean(document.body.innerText.includes('1 person imported.'))`, 'golden person CSV import complete');
        await runB('js', `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Back to people').click()`);
        await waitForJs(`Boolean(document.body.innerText.includes('Ada Lovelace'))`, 'Ada Lovelace visible in /directory/person');

        const goldenPersonRow = (
          await withOrgReadQuery(appPool, GOLDEN_ORG_ID, `SELECT id, first_name, last_name, primary_email_norm FROM public.crm_people`)
        ).rows[0];
        assert.ok(goldenPersonRow, 'Expected Ada Lovelace in PG 18');
        assert.equal(goldenPersonRow.primary_email_norm, 'founder.buyer@golden-lineage.test');
        const goldenPersonId = String(goldenPersonRow.id);

        const goldenIdentities = (
          await withOrgReadQuery(
            appPool,
            GOLDEN_ORG_ID,
            `SELECT email_norm, is_primary FROM public.crm_contact_email_identities WHERE person_id = $1::uuid ORDER BY email_norm`,
            [goldenPersonId],
          )
        ).rows;
        assert.deepEqual(goldenIdentities, [
          { email_norm: 'billing@golden-lineage.test', is_primary: false },
          { email_norm: 'founder.buyer@golden-lineage.test', is_primary: true },
        ]);

        // 3. Create opportunity (Golden Lineage Enterprise Annual, $18,000) linked to THAT SAME company and contact in Chromium
        await runB('goto', `${goldenAppBaseUrl}/directory/deal`);
        await waitForJs(
          `Boolean([...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'New deal'))`,
          'New deal button on golden /directory/deal',
        );
        await runB('js', `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'New deal').click()`);
        await waitForJs(`Boolean(document.querySelector('input[id$="-deal-title"]'))`, 'CreateRecordDialog deal form');
        await fillReactInput('input[id$="-deal-title"]', 'Golden Lineage Enterprise Annual');
        await fillReactInput('input[id$="-deal-amount"]', '18000');

        // Select Golden Lineage Corp in Company CrmSelect
        await runB('click', 'button[aria-label="Company"]');
        await waitForJs(
          `Boolean([...document.querySelectorAll('[role="listbox"] [role="option"]')].find((el) => (el.textContent ?? '').includes('Golden Lineage Corp')))`,
          'Golden Lineage Corp option in Company selector',
        );
        await runB(
          'js',
          `[...document.querySelectorAll('[role="listbox"] [role="option"]')].find((el) => (el.textContent ?? '').includes('Golden Lineage Corp')).click()`,
        );

        // Select Ada Lovelace in Contact CrmSelect
        await runB('click', 'button[aria-label="Contact"]');
        await waitForJs(
          `Boolean([...document.querySelectorAll('[role="listbox"] [role="option"]')].find((el) => (el.textContent ?? '').includes('Ada Lovelace')))`,
          'Ada Lovelace option in Contact selector',
        );
        await runB(
          'js',
          `[...document.querySelectorAll('[role="listbox"] [role="option"]')].find((el) => (el.textContent ?? '').includes('Ada Lovelace')).click()`,
        );

        await runB(
          'js',
          `[...document.querySelectorAll('button[type="submit"]')].find((b) => !b.disabled && /Create deal/i.test(b.textContent ?? '')).click()`,
        );
        await waitForJs(
          `Boolean(document.body.innerText.includes('Golden Lineage Enterprise Annual'))`,
          'Golden Lineage Enterprise Annual visible in /directory/deal',
        );

        const goldenDealRow = (
          await withOrgReadQuery(
            appPool,
            GOLDEN_ORG_ID,
            `SELECT id, title, amount_cents, currency, company_id, primary_person_id, status FROM public.crm_deals`,
          )
        ).rows[0];
        assert.ok(goldenDealRow, 'Expected Golden Lineage Enterprise Annual in PG 18');
        assert.equal(goldenDealRow.title, 'Golden Lineage Enterprise Annual');
        assert.equal(Number(goldenDealRow.amount_cents), 1_800_000);
        assert.equal(goldenDealRow.currency, 'USD');
        assert.equal(String(goldenDealRow.company_id), goldenCompanyId);
        assert.equal(String(goldenDealRow.primary_person_id), goldenPersonId);
        const goldenDealId = String(goldenDealRow.id);

        // 4. Open THAT SAME deal's Record360 view, create priced quote in CpqQuoteBuilder (sync_to_deal default unchecked, exact total matches preview),
        //    issue approval warrant for THAT EXACT quote, approve in /governance, and redeem -> status='sent' with real buyer-room link
        await runB('goto', `${goldenAppBaseUrl}/records/deal/${encodeURIComponent(goldenDealId)}?tab=quotes`);
        await waitForJs(
          `Boolean([...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'New quote'))`,
          'New quote button on deal Record360 quotes tab',
        );
        // Retry click until Next.js SSR hydration attaches the React onClick handler and mounts form.crm-quote-form
        {
          const openDeadline = Date.now() + 15000;
          let formMounted = false;
          while (Date.now() < openDeadline) {
            await runB(
              'js',
              `(() => {
                if (document.querySelector('form.crm-quote-form')) return true;
                const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'New quote');
                if (btn) btn.click();
                return false;
              })()`,
            );
            const ready = await runB('js', `Boolean(document.querySelector('form.crm-quote-form'))`);
            if (ready === 'true') {
              formMounted = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 250));
          }
          assert.equal(formMounted, true, 'CpqQuoteBuilder form did not mount after clicking New quote');
        }

        // Confirm sync_to_deal checkbox defaults unchecked
        const syncCheckedDefault = await runB(
          'js',
          `(() => {
            const label = [...document.querySelectorAll('label.crm-checkbox-label')].find((el) =>
              (el.textContent ?? '').includes('Update deal amount and currency when saving draft')
            );
            const ctrl = label?.querySelector('[role="checkbox"], input[type="checkbox"]');
            if (!ctrl) return 'missing';
            return ctrl.getAttribute('aria-checked') ?? String(Boolean(ctrl.checked));
          })()`,
        );
        assert.equal(syncCheckedDefault, 'false', 'CpqQuoteBuilder sync_to_deal must default unchecked');

        await fillReactInput('input[id$="-quote-title"]', 'Golden Lineage Annual Order Form');
        await fillReactInput('input[placeholder="Line item description"]', 'Enterprise Annual Platform');
        await fillReactInput('input[aria-label="Line 1 quantity"]', '1');
        await fillReactInput('input[aria-label="Line 1 unit price"]', '18000');
        await waitForJs(
          `document.querySelector('form.crm-quote-form strong[aria-live="polite"]')?.textContent?.trim() === '$18,000.00'`,
          'CpqQuoteBuilder live preview total equals $18,000.00',
        );

        await runB('click', 'button.crm-quote-save');
        await waitForJs(
          `(() => {
            const t = document.body?.innerText ?? '';
            return !document.querySelector('form.crm-quote-form') && t.includes('Quote 1') && t.includes('$18,000');
          })()`,
          'saved Quote 1 visible in deal Record360 quotes table',
        );

        const goldenQuoteRow = (
          await withOrgReadQuery(
            appPool,
            GOLDEN_ORG_ID,
            `SELECT id, deal_id, title, total_cents, currency, status, synced_to_deal FROM public.crm_quotes`,
          )
        ).rows[0];
        assert.ok(goldenQuoteRow, 'Expected Golden Lineage quote persisted in PG 18');
        assert.equal(String(goldenQuoteRow.deal_id), goldenDealId);
        assert.equal(Number(goldenQuoteRow.total_cents), 1_800_000, 'Persisted quote total must match preview $18,000.00');
        assert.equal(goldenQuoteRow.status, 'draft');
        assert.equal(goldenQuoteRow.synced_to_deal, false);
        const goldenQuoteId = String(goldenQuoteRow.id);

        // Mint scoped agent key & propose crm_issue_quote for THAT EXACT quote to produce approval warrant
        const goldenAgentMint = await goldenApiCall('POST', '/v1/agents/principals', {
          body: {
            slug: `golden_quote_agent_${SUFFIX}`,
            display_name: 'Golden Lineage Quote Agent',
            role: 'admin',
            autonomy_rung: 'bounded_autonomous',
            allowed_tools: ['crm_issue_quote'],
          },
        });
        assert.equal(goldenAgentMint.status, 201, JSON.stringify(goldenAgentMint.json));

        const goldenPropose = await goldenApiCall('POST', '/v1/mcp', {
          bearer: goldenAgentMint.json.api_key,
          body: {
            jsonrpc: '2.0',
            id: 1201,
            method: 'tools/call',
            params: {
              name: 'crm_issue_quote',
              arguments: { quote_id: goldenQuoteId, recipient_email: 'founder.buyer@golden-lineage.test' },
            },
          },
        });
        assert.equal(goldenPropose.status, 200, JSON.stringify(goldenPropose.json));
        const goldenActionId = goldenPropose.json.result.structuredContent.actionId;
        assert.match(goldenActionId, /^act_local_/);

        // Approve THAT EXACT warrant in Chromium at /governance?warrant=<actionId>
        await runB('goto', `${goldenAppBaseUrl}/governance?warrant=${encodeURIComponent(goldenActionId)}`);
        await waitForJs(
          `Boolean(document.querySelector('section[aria-label="Standalone warrant approvals"][data-hydrated="true"] article[data-warrant-id="${goldenActionId}"][data-warrant-status="pending"]'))`,
          'golden pending warrant card rendered in /governance',
        );
        await runB(
          'js',
          `(() => {
            const card = document.querySelector('article[data-warrant-id="${goldenActionId}"][data-warrant-status="pending"]');
            const btn = [...card.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Approve');
            if (!btn) throw new Error('Approve button missing on golden warrant card');
            btn.click();
          })()`,
        );
        await waitForJs(
          `Boolean(
            document.querySelector('article[data-warrant-id="${goldenActionId}"][data-warrant-status="approved"]') &&
            document.querySelector('input[aria-label="Issued warrant token"]')?.value.startsWith('war_local_v1.')
          )`,
          'golden warrant approved and war_local_v1 token issued in Chromium',
        );
        const goldenWarrantToken = await runB('js', `document.querySelector('input[aria-label="Issued warrant token"]').value`);
        assert.match(goldenWarrantToken, /^war_local_v1\./);

        // Redeem THAT EXACT warrant token -> quote transitions to 'sent' with real buyer-room link
        const goldenRedeem = await goldenApiCall('POST', '/v1/mcp', {
          bearer: goldenAgentMint.json.api_key,
          body: {
            jsonrpc: '2.0',
            id: 1202,
            method: 'tools/call',
            params: {
              name: 'crm_issue_quote',
              arguments: {
                quote_id: goldenQuoteId,
                recipient_email: 'founder.buyer@golden-lineage.test',
                warrant_token: goldenWarrantToken,
              },
            },
          },
        });
        assert.equal(goldenRedeem.status, 200, JSON.stringify(goldenRedeem.json));
        const redeemSc = goldenRedeem.json.result.structuredContent;
        assert.equal(redeemSc.status, 'sent', JSON.stringify(redeemSc));
        assert.equal(redeemSc.delivery_status, 'provider_accepted');
        const goldenBuyerRoomUrl = String(redeemSc.buyer_room_url ?? '');
        assert.ok(
          goldenBuyerRoomUrl.startsWith(`${goldenPortalsBaseUrl}/q/`),
          `Expected golden buyer_room_url under ${goldenPortalsBaseUrl}/q/, got ${goldenBuyerRoomUrl}`,
        );

        // 5. Open real Astro buyer-room portal for THAT EXACT SAME quote in Chromium & buyer e-signs
        await runB('goto', goldenBuyerRoomUrl);
        await waitForJs(
          `(() => {
            const t = document.body?.innerText ?? '';
            return t.includes('Golden Lineage Annual Order Form') &&
              t.includes('Enterprise Annual Platform') &&
              t.includes('$18,000.00');
          })()`,
          'live Astro golden buyer room with $18,000.00 and line items',
        );
        const goldenSampleBanner = await runB('js', `Boolean((document.body?.innerText ?? '').includes('Sample quote'))`);
        assert.equal(goldenSampleBanner, 'false');

        await runB('js', `location.hash = '#signature'`);
        await waitForJs(`Boolean(document.querySelector('#signature input[name="signer_name"]'))`, 'golden buyer signature form');
        await runB('fill', '#signature input[name="signer_name"]', 'Ada Lovelace');
        await runB('fill', '#signature input[name="signer_email"]', 'founder.buyer@golden-lineage.test');
        await runB('fill', '#signature input[name="po_number"]', 'PO-GOLDEN-12');
        await runB(
          'js',
          `(() => {
            const cb = document.querySelector('#signature input[name="accept_quote"]');
            if (!cb) throw new Error('accept_quote checkbox missing');
            if (!cb.checked) cb.click();
          })()`,
        );
        await runB('click', '#signature button[type="submit"]');
        await runB('wait', '--load');
        await waitForJs(
          `(() => {
            const t = document.body?.innerText ?? '';
            return t.includes('Quote Accepted') && t.includes('Ada Lovelace') && !t.includes('sample signature');
          })()`,
          'golden buyer signature confirmation rendered in Astro portal',
        );
        await snap('16-prod-golden-lineage-signed.png');

        // 6. Verify THAT SAME deal transitioned to status='won' with won_at populated and exact amount_cents
        const signedQuoteSource = (
          await withOrgReadQuery(
            appPool,
            GOLDEN_ORG_ID,
            `SELECT id, deal_id, status, total_cents, signed_at FROM public.crm_quotes WHERE id = $1::uuid`,
            [goldenQuoteId],
          )
        ).rows[0];
        assert.equal(signedQuoteSource.status, 'accepted');
        assert.equal(Number(signedQuoteSource.total_cents), 1_800_000);
        assert.ok(signedQuoteSource.signed_at, 'Expected signed_at on golden quote');

        const wonDealSource = (
          await withOrgReadQuery(
            appPool,
            GOLDEN_ORG_ID,
            `SELECT id, title, company_id, primary_person_id, status, stage_slug, amount_cents, won_at
             FROM public.crm_deals WHERE id = $1::uuid`,
            [goldenDealId],
          )
        ).rows[0];
        assert.equal(wonDealSource.status, 'won');
        assert.equal(wonDealSource.stage_slug, 'closed_won');
        assert.ok(wonDealSource.won_at, 'Expected won_at populated on golden won deal');
        assert.equal(Number(wonDealSource.amount_cents), 1_800_000);
        assert.equal(String(wonDealSource.company_id), goldenCompanyId);
        assert.equal(String(wonDealSource.primary_person_id), goldenPersonId);

        const sourceSignAudits = (
          await withOrgReadQuery(
            appPool,
            GOLDEN_ORG_ID,
            `SELECT id, action, record_id FROM public.crm_audit_events
             WHERE record_id = $1::uuid AND action IN ('quote.accepted', 'quote.signed', 'public_quote.accepted')
             ORDER BY occurred_at ASC`,
            [goldenQuoteId],
          )
        ).rows;
        assert.ok(sourceSignAudits.length >= 1, 'Expected buyer signature audit record for golden quote');
        const goldenAuditId = String(sourceSignAudits[0].id);

        // 7. Verify Forecast view & API for THAT SAME org reflects $18,000 won in current UTC quarter
        const nowUtc = new Date();
        const currentUtcQuarter = `${nowUtc.getUTCFullYear()}-Q${Math.floor(nowUtc.getUTCMonth() / 3) + 1}`;
        const fcApi = await goldenApiCall('GET', `/v1/forecast?quarter=${encodeURIComponent(currentUtcQuarter)}&currency=USD`);
        assert.equal(fcApi.status, 200, JSON.stringify(fcApi.json));
        assert.equal(fcApi.json.forecast.totals.closed_won_cents, 1_800_000);

        await runB('goto', `${goldenAppBaseUrl}/reports`);
        await waitForJs(
          `(() => {
            const t = document.body?.innerText ?? '';
            return t.includes('$18,000') && Boolean([...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'More'));
          })()`,
          'golden /reports displays $18,000 won total and More button',
        );
        await runB('js', `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'More').click()`);
        await waitForJs(
          `(() => {
            const t = document.body?.innerText ?? '';
            return t.includes('Forecast') && t.includes('$18,000');
          })()`,
          'golden /reports Forecast panel displays $18,000 won',
        );
        await snap('17-prod-golden-lineage-forecast.png');

        // Confirm zero console errors and zero unexpected 5xx across golden browser flow
        const goldenConsole = stripUntrustedEnvelope(await runB('console', '--errors'));
        assert.ok(
          !goldenConsole || goldenConsole.includes('(no console errors)'),
          `Unexpected browser console errors in Flow 12:\n${goldenConsole}`,
        );
        const goldenUnexpected5xx = goldenApiStatusLog.filter((e) => e.status >= 500);
        assert.deepEqual(goldenUnexpected5xx, [], `Unexpected golden crm-api 5xx: ${JSON.stringify(goldenUnexpected5xx)}`);

        // 8. Real pg_dump + psql restore into fresh temporary PG 18 DB -> verify-restore.sql -> CRM_RESTORE_READY -> reconcile ENTIRE continuous lineage!
        const pgTools = resolvePgClientTools(18);
        const restoreDbName = `archway_test_ui_restore_${SUFFIX}`;
        const dumpFile = path.join(os.tmpdir(), `archway-uiprod-golden-${SUFFIX}.sql`);
        activeRestoreDbName = restoreDbName;
        activeRestoreDumpFile = dumpFile;

        const dbBackupUrl = new URL(dbAdminUrl.toString());
        dbBackupUrl.username = BACKUP_ROLE;
        dbBackupUrl.password = BACKUP_PASSWORD;

        let restoreAdminPool;
        let restoreAppPool;
        try {
          await runPgTool(
            pgTools,
            'pg_dump',
            dbBackupUrl,
            ['--format=plain', '--no-owner', '--no-privileges', '--strict-names'],
            { outputFile: dumpFile },
          );
          const dumpBytes = fs.statSync(dumpFile).size;
          assert.ok(dumpBytes > 10_000, `Expected non-trivial pg_dump SQL file, got ${dumpBytes} bytes`);

          await serverPool.query(`DROP DATABASE IF EXISTS ${restoreDbName} WITH (FORCE)`);
          await serverPool.query(`CREATE DATABASE ${restoreDbName}`);

          const restoreAdminUrl = new URL(ADMIN_URL);
          restoreAdminUrl.pathname = `/${restoreDbName}`;
          await runPgTool(pgTools, 'psql', restoreAdminUrl, ['-X', '-q', '-v', 'ON_ERROR_STOP=1'], {
            inputFile: dumpFile,
          });

          restoreAdminPool = createCrmPool(restoreAdminUrl.toString(), { max: 4 });
          restoreAdminPool.on('error', () => {});
          const rClient = await restoreAdminPool.connect();
          try {
            await rClient.query('BEGIN');
            await rClient.query(`SELECT set_config('crm.app_role', $1, true)`, [APP_ROLE]);
            await rClient.query(`SELECT set_config('crm.app_password', $1, true)`, [APP_PASSWORD]);
            await rClient.query(setupAppSql);
            await rClient.query(`SELECT set_config('crm.backup_role', $1, true)`, [BACKUP_ROLE]);
            await rClient.query(`SELECT set_config('crm.backup_password', $1, true)`, [BACKUP_PASSWORD]);
            await rClient.query(setupBackupSql);
            await rClient.query('COMMIT');
          } catch (err) {
            await rClient.query('ROLLBACK').catch(() => {});
            throw err;
          } finally {
            rClient.release();
          }

          const verifyOut = await runPgTool(
            pgTools,
            'psql',
            restoreAdminUrl,
            ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1'],
            {
              inputFile: path.join(ROOT, 'deploy/single-host/verify-restore.sql'),
              pgOptions: `-c default_transaction_read_only=on -c row_security=on -c crm.app_role=${APP_ROLE} -c crm.backup_role=${BACKUP_ROLE}`,
            },
          );
          assert.equal(verifyOut.stdout.trim(), 'CRM_RESTORE_READY', `Unexpected verify-restore.sql output: ${verifyOut.stdout}`);

          const restoreAppUrl = new URL(restoreAdminUrl.toString());
          restoreAppUrl.username = APP_ROLE;
          restoreAppUrl.password = APP_PASSWORD;
          restoreAppPool = createCrmPool(restoreAppUrl.toString(), { max: 4 });
          restoreAppPool.on('error', () => {});
          await assertNonPrivilegedRuntimeRole(restoreAppPool);

          // Reconcile EVERY SINGLE record in the continuous lineage on the RESTORED database
          const rCompany = (
            await withOrgReadQuery(restoreAppPool, GOLDEN_ORG_ID, `SELECT id, name, domain_norm FROM public.crm_companies WHERE id = $1::uuid`, [goldenCompanyId])
          ).rows[0];
          assert.deepEqual(rCompany, { id: goldenCompanyId, name: 'Golden Lineage Corp', domain_norm: 'golden-lineage.test' });

          const rPerson = (
            await withOrgReadQuery(restoreAppPool, GOLDEN_ORG_ID, `SELECT id, first_name, last_name, primary_email_norm FROM public.crm_people WHERE id = $1::uuid`, [goldenPersonId])
          ).rows[0];
          assert.deepEqual(rPerson, {
            id: goldenPersonId,
            first_name: 'Ada',
            last_name: 'Lovelace',
            primary_email_norm: 'founder.buyer@golden-lineage.test',
          });

          const rIdentities = (
            await withOrgReadQuery(
              restoreAppPool,
              GOLDEN_ORG_ID,
              `SELECT email_norm, is_primary FROM public.crm_contact_email_identities WHERE person_id = $1::uuid ORDER BY email_norm`,
              [goldenPersonId],
            )
          ).rows;
          assert.deepEqual(rIdentities, [
            { email_norm: 'billing@golden-lineage.test', is_primary: false },
            { email_norm: 'founder.buyer@golden-lineage.test', is_primary: true },
          ]);

          const rDeal = (
            await withOrgReadQuery(
              restoreAppPool,
              GOLDEN_ORG_ID,
              `SELECT id, title, company_id, primary_person_id, status, stage_slug, amount_cents, won_at FROM public.crm_deals WHERE id = $1::uuid`,
              [goldenDealId],
            )
          ).rows[0];
          assert.equal(rDeal.id, goldenDealId);
          assert.equal(rDeal.company_id, goldenCompanyId);
          assert.equal(rDeal.primary_person_id, goldenPersonId);
          assert.equal(rDeal.status, 'won');
          assert.equal(rDeal.stage_slug, 'closed_won');
          assert.equal(Number(rDeal.amount_cents), 1_800_000);
          assert.equal(new Date(rDeal.won_at).toISOString(), new Date(wonDealSource.won_at).toISOString());

          const rQuote = (
            await withOrgReadQuery(
              restoreAppPool,
              GOLDEN_ORG_ID,
              `SELECT id, deal_id, status, total_cents, signed_at FROM public.crm_quotes WHERE id = $1::uuid`,
              [goldenQuoteId],
            )
          ).rows[0];
          assert.equal(rQuote.id, goldenQuoteId);
          assert.equal(rQuote.deal_id, goldenDealId);
          assert.equal(rQuote.status, 'accepted');
          assert.equal(Number(rQuote.total_cents), 1_800_000);
          assert.equal(new Date(rQuote.signed_at).toISOString(), new Date(signedQuoteSource.signed_at).toISOString());

          const rWarrant = (
            await withOrgReadQuery(
              restoreAppPool,
              GOLDEN_ORG_ID,
              `SELECT action_id, status FROM public.crm_local_warrants WHERE action_id = $1`,
              [goldenActionId],
            )
          ).rows[0];
          assert.deepEqual(rWarrant, { action_id: goldenActionId, status: 'consumed' });

          const rAudit = (
            await withOrgReadQuery(
              restoreAppPool,
              GOLDEN_ORG_ID,
              `SELECT id, record_id FROM public.crm_audit_events WHERE id = $1::uuid`,
              [goldenAuditId],
            )
          ).rows[0];
          assert.deepEqual(rAudit, { id: goldenAuditId, record_id: goldenQuoteId });

          const restoredRevenue = new CrmRevenueRepository(restoreAppPool);
          const restoredForecast = await restoredRevenue.getQuarterlyForecast(
            { orgId: GOLDEN_ORG_ID, actorId: 'golden_restore_check', actorKind: 'person', sourceKind: 'api', role: 'admin' },
            { quarter: currentUtcQuarter, currency: 'USD' },
          );
          assert.equal(restoredForecast.totals.closed_won_cents, 1_800_000);

          return `empty org -> CSV (2 ids) -> deal ($18k) -> quote -> warrant -> Astro sign -> won_at -> forecast=$18k -> CRM_RESTORE_READY (${Math.round(dumpBytes / 1024)}KB)`;
        } finally {
          await restoreAppPool?.end().catch(() => {});
          await restoreAdminPool?.end().catch(() => {});
          await serverPool.query(`DROP DATABASE IF EXISTS ${restoreDbName} WITH (FORCE)`).catch(() => {});
          activeRestoreDbName = null;
          fs.rmSync(dumpFile, { force: true });
          activeRestoreDumpFile = null;
        }
      },
    );

    // -------------------------------------------------------------------------
    // Step 13: Non-USD Buyer-Room Protection, Mixed SaaS Annual+Setup Portal & Ask stage_move Approval
    // -------------------------------------------------------------------------
    await runStep(
      13,
      'Non-USD buyer-room protection, mixed SaaS annual+setup portal & Ask stage_move approval',
      async () => {
        // Release Flow 12 isolated servers before booting Flow 13 isolated org stack
        await killChildCleanly(goldenPortalsChild);
        goldenPortalsChild = undefined;
        await killChildCleanly(goldenNextChild);
        goldenNextChild = undefined;
        if (goldenApiServer) {
          await new Promise((resolve) => goldenApiServer.close(() => resolve()));
          goldenApiServer = undefined;
        }

        const r8Boot = await bootstrapWorkspace(appPool, {
          orgId: R8_ORG_ID,
          env: { CRM_SEED_DEMO_RECORDS: '0' },
        });
        assert.equal(r8Boot.ok, true);
        assert.equal(r8Boot.seededDemoRecords, false);

        const r8StaticToken = `uiprod_r8_static_${randomBytes(24).toString('hex')}`;
        const r8AuthSecret = `uiprod_r8_auth_${randomBytes(24).toString('hex')}`;
        const r8SessionSecret = `uiprod_r8_sess_${randomBytes(24).toString('hex')}`;
        const r8AdminEmail = 'founder@r8-flow13.test';
        const r8AdminPassword = 'RoundEightFlow13!Strong';
        const r8AppPort = await findFreePort();
        const r8AppBaseUrl = `http://127.0.0.1:${r8AppPort}`;
        const r8PortalsPort = await findFreePort();
        const r8PortalsBaseUrl = `http://127.0.0.1:${r8PortalsPort}`;
        const r8ApiStatusLog = [];

        let r8ApiFetch = null;
        r8ApiServer = http.createServer(
          getRequestListener(async (request, env) => {
            if (!r8ApiFetch) return new Response('Initializing', { status: 503 });
            const res = await r8ApiFetch(request, env);
            const u = new URL(request.url);
            r8ApiStatusLog.push({ method: request.method, path: u.pathname, status: res.status });
            return res;
          }),
        );
        await new Promise((resolve, reject) => {
          r8ApiServer.once('error', reject);
          r8ApiServer.listen(0, '127.0.0.1', resolve);
        });
        const r8ApiAddr = r8ApiServer.address();
        if (!r8ApiAddr || typeof r8ApiAddr === 'string') {
          throw new Error('Failed to bind Flow 13 crm-api loopback port');
        }
        const r8ApiBaseUrl = `http://127.0.0.1:${r8ApiAddr.port}`;

        const r8Repo = new CrmRepository(appPool);
        const r8V22 = new CrmV22Repository(appPool);
        const r8Mail = createStubMailTransport();
        const { app: r8App } = createCrmApp({
          repo: r8Repo,
          mail: r8Mail,
          events: new ConnectionsEventEmitter(),
          mailFrom: 'quotes@r8-flow13.test',
          replyToDomain: 'inbound.r8-flow13.test',
          replySigningSecret: 'r8_flow13_reply_secret_32_bytes_min',
          portalSigningSecret: 'r8_flow13_portal_secret_32_bytes_min',
          standaloneAuthSecret: r8AuthSecret,
          publicBaseUrl: r8ApiBaseUrl,
          portalsBaseUrl: r8PortalsBaseUrl,
          appBaseUrl: r8AppBaseUrl,
          auth: {
            standaloneToken: r8StaticToken,
            defaultOrgId: R8_ORG_ID,
          },
        });
        r8ApiFetch = r8App.fetch;

        const r8ApiCall = async (method, apiPath, { body, bearer = r8StaticToken, unauth = false } = {}) => {
          const headers = { 'x-archway-org-id': R8_ORG_ID };
          if (!unauth) {
            if (bearer) headers.authorization = `Bearer ${bearer}`;
            if (bearer === r8StaticToken) {
              headers['x-archway-actor-id'] = 'r8_flow13_admin';
              headers['x-archway-role'] = 'admin';
            }
          }
          if (body !== undefined) headers['content-type'] = 'application/json';
          const res = await fetch(`${r8ApiBaseUrl}${apiPath}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          const json = await res.json().catch(() => null);
          return { status: res.status, json };
        };

        try {
          const r8Setup = await r8ApiCall('POST', '/v1/auth/standalone/setup', {
            unauth: true,
            body: {
              email: r8AdminEmail,
              display_name: 'Round 8 Founder',
              password: r8AdminPassword,
            },
          });
          assert.equal(r8Setup.status, 201, JSON.stringify(r8Setup.json));
          r8ApiStatusLog.length = 0;

          r8NextChild = spawn(
            path.join(APP_DIR, 'node_modules/.bin/next'),
            ['start', '-H', '127.0.0.1', '-p', String(r8AppPort)],
            {
              cwd: APP_DIR,
              env: {
                ...process.env,
                NODE_ENV: 'production',
                CRM_API_URL: r8ApiBaseUrl,
                ARCHWAY_CRM_API_URL: r8ApiBaseUrl,
                CRM_PUBLIC_API_URL: r8ApiBaseUrl,
                CRM_APP_URL: r8AppBaseUrl,
                ARCHWAY_CRM_ORG_ID: R8_ORG_ID,
                ARCHWAY_CRM_SESSION_SECRET: r8SessionSecret,
                ARCHWAY_PREVIEW_MODE: '0',
                ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL: '0',
                ARCHWAY_CONSOLE_URL: '',
                ARCHWAY_CONSOLE_ISSUER: '',
                ARCHWAY_CONSOLE_COOKIE_KEYS: '',
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          r8NextChild.stderr?.on('data', (chunk) => {
            nextStderrLines.push(`[r8-next] ${chunk.toString('utf8')}`);
          });
          await waitForHttp(`${r8AppBaseUrl}/api/health`, 25000);

          r8PortalsChild = spawn(process.execPath, [PORTALS_ENTRY], {
            cwd: PORTALS_DIR,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              NODE_ENV: 'production',
              HOST: '127.0.0.1',
              PORT: String(r8PortalsPort),
              CRM_API_URL: r8ApiBaseUrl,
              CRM_PORTALS_URL: r8PortalsBaseUrl,
              CRM_ALLOW_LOOPBACK_PUBLIC_URLS: '1',
            },
          });
          r8PortalsChild.stderr?.on('data', (chunk) => {
            portalsStderrLines.push(`[r8-portals] ${chunk.toString('utf8')}`);
          });
          await waitForHttp(`${r8PortalsBaseUrl}/api/health`, 20000);

          await runB('console', '--clear');
          await runB('network', '--clear');

          // Sign into Flow 13 isolated workspace in Chromium
          await runB('goto', `${r8AppBaseUrl}/sign-in`);
          await waitForJs(
            `Boolean(document.querySelector('input[name="email"]:not([disabled])') && document.body.innerText.includes('Sign in to CRM'))`,
            'Flow 13 /sign-in ready',
          );
          await runB('fill', 'input[name="email"]', r8AdminEmail);
          await runB('fill', 'input[name="password"]', r8AdminPassword);
          await runB('click', 'button[type="submit"]');
          await waitForJs(`location.pathname !== '/sign-in' && location.pathname.startsWith('/')`, 'Flow 13 login redirect');
          await runB('wait', '--load');
          await assertNoPreviewMode('r8-flow13');

          // 1. Seed JPY ¥25,000 open deal with zero quotes -> verify Record360 Share buyer room NEVER mutates it to USD $19,788
          const jpyCompany = (
            await r8ApiCall('POST', '/v1/objects/company/records', {
              body: { name: 'Tokyo Instruments KK', domain: 'tokyo-r8.test' },
            })
          ).json.record;
          const jpyDeal = (
            await r8ApiCall('POST', '/v1/objects/deal/records', {
              body: {
                title: 'Tokyo ¥25,000 Annual License',
                company_id: jpyCompany.id,
                pipeline_slug: 'sales',
                stage_slug: 'proposal',
                amount_cents: 25_000,
                currency: 'JPY',
              },
            })
          ).json.record;

          await runB('goto', `${r8AppBaseUrl}/records/deal/${jpyDeal.id}`);
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return t.includes('Tokyo ¥25,000 Annual License') && t.includes('¥25,000') && Boolean(document.querySelector('button[aria-label="More record actions"]'));
            })()`,
            'Flow 13 JPY Record360 loaded with ¥25,000',
          );
          await runB('click', 'button[aria-label="More record actions"]');
          await waitForJs(
            `Boolean([...document.querySelectorAll('button.crm-menu-item')].find((b) => /Share buyer room/i.test(b.textContent ?? '')))`,
            'Share buyer room menu item visible',
          );
          await runB(
            'js',
            `(() => {
              const btn = [...document.querySelectorAll('button.crm-menu-item')].find((b) => /Share buyer room/i.test(b.textContent ?? ''));
              if (!btn) throw new Error('Share buyer room button not found');
              btn.click();
            })()`,
          );
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return /Create a draft quote first/i.test(t) && !t.includes('$19,788');
            })()`,
            'Record360 routes to draft quote creation instead of mutating JPY deal',
          );
          await snap('18-prod-r8-jpy-buyer-room-guard.png');

          // Confirm PostgreSQL 18.7 JPY deal is 100% untouched and zero quotes were fabricated
          const jpyDbAfter = (
            await withOrgReadQuery(
              appPool,
              R8_ORG_ID,
              `SELECT currency, amount_cents, status FROM public.crm_deals WHERE id = $1::uuid`,
              [jpyDeal.id],
            )
          ).rows[0];
          assert.equal(jpyDbAfter.currency, 'JPY');
          assert.equal(Number(jpyDbAfter.amount_cents), 25_000);
          assert.equal(jpyDbAfter.status, 'open');
          const jpyQuoteCountAfter = (
            await withOrgReadQuery(
              appPool,
              R8_ORG_ID,
              `SELECT count(*)::int AS cnt FROM public.crm_quotes WHERE deal_id = $1::uuid`,
              [jpyDeal.id],
            )
          ).rows[0].cnt;
          assert.equal(jpyQuoteCountAfter, 0);

          // 2. Create mixed SaaS quote ($2,500 one-time setup + $1,200/yr annual platform), issue it, and assert Astro buyer portal /q/:token billing labels in Chromium
          const saasCompany = (
            await r8ApiCall('POST', '/v1/objects/company/records', {
              body: { name: 'Orbit Cloud Systems', domain: 'orbit-r8.test' },
            })
          ).json.record;
          const saasDeal = (
            await r8ApiCall('POST', '/v1/objects/deal/records', {
              body: {
                title: 'Orbit Mixed SaaS Platform',
                company_id: saasCompany.id,
                pipeline_slug: 'sales',
                stage_slug: 'proposal',
                amount_cents: 370_000,
                currency: 'USD',
              },
            })
          ).json.record;
          const mixedQuoteCreate = await r8ApiCall('POST', `/v1/deals/${saasDeal.id}/quotes`, {
            body: {
              title: 'Orbit Mixed SaaS Order Form',
              currency: 'USD',
              sync_to_deal: false,
              line_items: [
                { name: 'Implementation Setup Fee', quantity: 1, unit_price_cents: 250_000, billing_frequency: 'one_time' },
                { name: 'Core Platform License', quantity: 1, unit_price_cents: 120_000, billing_frequency: 'annual' },
              ],
            },
          });
          assert.equal(mixedQuoteCreate.status, 201, JSON.stringify(mixedQuoteCreate.json));
          const mixedQuoteId = mixedQuoteCreate.json.quote.id;

          const mixedQuoteIssue = await r8ApiCall('POST', `/v1/quotes/${mixedQuoteId}/decide`, {
            body: { decision: 'approve', recipient_email: 'cfo@orbit-r8.test' },
          });
          assert.equal(mixedQuoteIssue.status, 200, JSON.stringify(mixedQuoteIssue.json));
          const mixedPortalUrl = String(mixedQuoteIssue.json.buyer_room_url ?? '');
          assert.ok(
            mixedPortalUrl.startsWith(`${r8PortalsBaseUrl}/q/`),
            `Expected mixed portal URL under ${r8PortalsBaseUrl}/q/, got ${mixedPortalUrl}`,
          );

          await runB('goto', mixedPortalUrl);
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return t.includes('Orbit Mixed SaaS Order Form') &&
                t.includes('/yr') &&
                t.includes('Annual') &&
                /one-time/i.test(t) &&
                t.includes('Due initially') &&
                t.includes('Total contract value') &&
                t.includes('$2,500.00') &&
                t.includes('$1,200.00') &&
                t.includes('$3,700.00');
            })()`,
            'Astro buyer portal /q/:token displays unmistakable mixed SaaS billing labels',
          );
          await snap('19-prod-r8-mixed-saas-portal.png');

          // 3. Queue Ask stage_move proposal -> open Chromium /today -> approve -> assert crm_deals.stage_slug transitioned in PG 18.7 & reflects on reload
          const r8Ctx = {
            orgId: R8_ORG_ID,
            actorId: 'r8_flow13_admin',
            actorKind: 'person',
            sourceKind: 'api',
            role: 'admin',
          };
          const proposalHeadline = 'Move Orbit Mixed SaaS Platform to negotiation';
          const askSession = await r8V22.recordAskSession(r8Ctx, {
            question: 'Advance Orbit Mixed SaaS Platform to negotiation',
            route_context: `/records/deal/${saasDeal.id}`,
            record_object_slug: 'deal',
            record_id: saasDeal.id,
            answer_markdown: 'Buyer confirmed implementation and annual pricing; ready for negotiation.',
            citations: [],
            proposed_actions: [
              {
                id: `stage_move:r8:${saasDeal.id}`,
                kind: 'stage_move',
                title: proposalHeadline,
                rationale: 'Commercial terms approved in buyer room.',
                risk: 'standard',
                requires_approval: true,
                object_slug: 'deal',
                record_id: saasDeal.id,
                payload: { deal_id: saasDeal.id, target_stage: 'negotiation' },
              },
            ],
          });
          const queueStageMove = await r8ApiCall('POST', '/v1/agent/ask/execute', {
            body: {
              session_id: askSession.id,
              action_id: `stage_move:r8:${saasDeal.id}`,
              mode: 'queue_autopilot',
            },
          });
          assert.equal(queueStageMove.status, 200, JSON.stringify(queueStageMove.json));
          assert.equal(queueStageMove.json.status, 'queued_autopilot');
          const queuedProposalId = queueStageMove.json.result.proposal.id;

          await runB('goto', `${r8AppBaseUrl}/today`);
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return t.includes(${JSON.stringify(proposalHeadline)}) && Boolean(document.querySelector('button.crm-review-proposal'));
            })()`,
            'Flow 13 /today lists queued Ask stage_move proposal',
          );
          await runB(
            'js',
            `(() => {
              const item = [...document.querySelectorAll('article.crm-work-item')].find((el) =>
                (el.innerText ?? '').includes(${JSON.stringify(proposalHeadline)}),
              );
              const btn = item?.querySelector('button.crm-review-proposal') ?? document.querySelector('button.crm-review-proposal');
              if (!btn) throw new Error('Review proposal button not found');
              btn.click();
            })()`,
          );
          await waitForJs(
            `Boolean([...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Approve proposal' && !b.disabled))`,
            'Approve proposal button ready in /today review panel',
          );
          await runB(
            'js',
            `(() => {
              const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Approve proposal');
              if (!btn) throw new Error('Approve proposal button not found');
              btn.click();
            })()`,
          );
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return !t.includes(${JSON.stringify(proposalHeadline)}) && t.includes('Approval recorded');
            })()`,
            'Ask stage_move proposal executed from /today',
          );
          await snap('20-prod-r8-today-stage-move-approved.png');

          // Confirm SQL transition in PostgreSQL 18.7
          const dealAfterMove = (
            await withOrgReadQuery(
              appPool,
              R8_ORG_ID,
              `SELECT stage_slug, status FROM public.crm_deals WHERE id = $1::uuid`,
              [saasDeal.id],
            )
          ).rows[0];
          assert.equal(dealAfterMove.stage_slug, 'negotiation', `Expected crm_deals.stage_slug='negotiation', got ${JSON.stringify(dealAfterMove)}`);
          assert.equal(dealAfterMove.status, 'open');

          const propAfterMove = (
            await withOrgReadQuery(
              appPool,
              R8_ORG_ID,
              `SELECT status FROM public.crm_agent_proposals WHERE id = $1::uuid`,
              [queuedProposalId],
            )
          ).rows[0];
          assert.equal(propAfterMove.status, 'executed');

          // Confirm stage transition reflects on deal Record360 reload in Chromium
          await runB('goto', `${r8AppBaseUrl}/records/deal/${saasDeal.id}`);
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return t.includes('Orbit Mixed SaaS Platform') && /Negotiation/i.test(t);
            })()`,
            'Record360 reload displays Negotiation stage after Ask proposal approval',
          );

          const r8Console = stripUntrustedEnvelope(await runB('console', '--errors'));
          assert.ok(
            !r8Console || r8Console.includes('(no console errors)'),
            `Unexpected browser console errors in Flow 13:\n${r8Console}`,
          );
          const r8Unexpected5xx = r8ApiStatusLog.filter((e) => e.status >= 500);
          assert.deepEqual(r8Unexpected5xx, [], `Unexpected Flow 13 crm-api 5xx: ${JSON.stringify(r8Unexpected5xx)}`);

          return 'JPY ¥25,000 deal protected (0 quotes), Astro /q/:token mixed SaaS labels verified, /today Ask stage_move -> negotiation persisted (0 console/5xx)';
        } finally {
          await killChildCleanly(r8PortalsChild);
          r8PortalsChild = undefined;
          await killChildCleanly(r8NextChild);
          r8NextChild = undefined;
          if (r8ApiServer) {
            await new Promise((resolve) => r8ApiServer.close(() => resolve()));
            r8ApiServer = undefined;
          }
        }
      },
    );

    // -------------------------------------------------------------------------
    // Step 14: Multi-Page Ask Pipeline Accuracy, Mixed JPY/USD Artifacts & Canonical SaaS ARR in Live UI
    // -------------------------------------------------------------------------
    await runStep(
      14,
      'Multi-page Ask pipeline accuracy, mixed JPY/USD artifacts & canonical SaaS ARR / one-time separation in live UI',
      async () => {
        const r9Boot = await bootstrapWorkspace(appPool, {
          orgId: R9_ORG_ID,
          env: { CRM_SEED_DEMO_RECORDS: '0' },
        });
        assert.equal(r9Boot.ok, true);
        assert.equal(r9Boot.seededDemoRecords, false);

        const r9StaticToken = `uiprod_r9_static_${randomBytes(24).toString('hex')}`;
        const r9AuthSecret = `uiprod_r9_auth_${randomBytes(24).toString('hex')}`;
        const r9SessionSecret = `uiprod_r9_sess_${randomBytes(24).toString('hex')}`;
        const r9AdminEmail = 'founder@r9-flow14.test';
        const r9AdminPassword = 'RoundNineFlow14!Strong';
        const r9AppPort = await findFreePort();
        const r9AppBaseUrl = `http://127.0.0.1:${r9AppPort}`;
        const r9ApiStatusLog = [];

        let r9ApiFetch = null;
        r9ApiServer = http.createServer(
          getRequestListener(async (request, env) => {
            if (!r9ApiFetch) return new Response('Initializing', { status: 503 });
            const res = await r9ApiFetch(request, env);
            const u = new URL(request.url);
            r9ApiStatusLog.push({ method: request.method, path: u.pathname, status: res.status });
            return res;
          }),
        );
        await new Promise((resolve, reject) => {
          r9ApiServer.once('error', reject);
          r9ApiServer.listen(0, '127.0.0.1', resolve);
        });
        const r9ApiAddr = r9ApiServer.address();
        if (!r9ApiAddr || typeof r9ApiAddr === 'string') {
          throw new Error('Failed to bind Flow 14 crm-api loopback port');
        }
        const r9ApiBaseUrl = `http://127.0.0.1:${r9ApiAddr.port}`;

        const r9Repo = new CrmRepository(appPool);
        const r9Mail = createStubMailTransport();
        const { app: r9App } = createCrmApp({
          repo: r9Repo,
          mail: r9Mail,
          events: new ConnectionsEventEmitter(),
          mailFrom: 'quotes@r9-flow14.test',
          replyToDomain: null,
          replySigningSecret: 'r9_flow14_reply_secret_32_bytes_min',
          portalSigningSecret: 'r9_flow14_portal_secret_32_bytes_min',
          standaloneAuthSecret: r9AuthSecret,
          publicBaseUrl: r9ApiBaseUrl,
          portalsBaseUrl: r9AppBaseUrl,
          appBaseUrl: r9AppBaseUrl,
          auth: {
            standaloneToken: r9StaticToken,
            defaultOrgId: R9_ORG_ID,
          },
        });
        r9ApiFetch = r9App.fetch;

        const r9ApiCall = async (method, apiPath, { body, bearer = r9StaticToken, unauth = false } = {}) => {
          const headers = { 'x-archway-org-id': R9_ORG_ID };
          if (!unauth) {
            if (bearer) headers.authorization = `Bearer ${bearer}`;
            if (bearer === r9StaticToken) {
              headers['x-archway-actor-id'] = 'r9_flow14_admin';
              headers['x-archway-role'] = 'admin';
            }
          }
          if (body !== undefined) headers['content-type'] = 'application/json';
          const res = await fetch(`${r9ApiBaseUrl}${apiPath}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          const json = await res.json().catch(() => null);
          return { status: res.status, json };
        };

        try {
          const r9Setup = await r9ApiCall('POST', '/v1/auth/standalone/setup', {
            unauth: true,
            body: {
              email: r9AdminEmail,
              display_name: 'Round 9 Founder',
              password: r9AdminPassword,
            },
          });
          assert.equal(r9Setup.status, 201, JSON.stringify(r9Setup.json));
          r9ApiStatusLog.length = 0;

          // 1. Seed 43 open deals (>40):
          //    - 1 x $100,000 USD on page 2 (older updated_at, negotiation)
          //    - 40 x $100 USD in qualification ($4,000)
          //    - 1 x $100 USD + 1 x ¥25,000 JPY open renewal in proposal (same stage!)
          //    Total open pipeline = $104,100 USD + ¥25,000 JPY (NEVER truncated $4,000, NEVER $350!)
          // 2. Seed a won $10,000 one-time implementation deal (one_time line item -> $0 ARR)
          const jpyRenewalDate = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
          await withOrgTx(appPool, R9_ORG_ID, async (client) => {
            await client.query(
              `INSERT INTO public.crm_deals
                 (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, owner_id, created_at, updated_at)
               VALUES ($1, 'Page-2 Enterprise Mega Deal', 'sales', 'negotiation', 'open', 10000000, 'USD', 7000, 'r9_flow14_admin', now() - interval '10 days', now() - interval '10 days')`,
              [R9_ORG_ID],
            );

            await client.query(
              `INSERT INTO public.crm_deals
                 (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, owner_id, created_at, updated_at)
               SELECT $1, 'Small Qual Deal ' || i, 'sales', 'qualification', 'open', 10000, 'USD', 2500, 'r9_flow14_admin', now() - ((50 - i) || ' minutes')::interval, now() - ((50 - i) || ' minutes')::interval
               FROM generate_series(1, 40) AS i`,
              [R9_ORG_ID],
            );

            await client.query(
              `INSERT INTO public.crm_deals
                 (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, owner_id, close_date)
               VALUES
                 ($1, 'Austin Proposal USD', 'sales', 'proposal', 'open', 10000, 'USD', 5000, 'r9_flow14_admin', NULL),
                 ($1, 'Tokyo Cloud Renewal', 'sales', 'proposal', 'open', 25000, 'JPY', 5000, 'r9_flow14_admin', $2::date)`,
              [R9_ORG_ID, jpyRenewalDate],
            );

            const implComp = await client.query(
              `INSERT INTO public.crm_companies (org_id, name, currency, arr_cents, lifecycle_stage)
               VALUES ($1, 'One-Time Services Co', 'USD', 0, 'customer') RETURNING id`,
              [R9_ORG_ID],
            );
            const implDeal = await client.query(
              `INSERT INTO public.crm_deals
                 (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, company_id, close_date, won_at)
               VALUES ($1, 'One-Time Implementation Project', 'sales', 'closed_won', 'won', 1000000, 'USD', 10000, $2, '2026-08-15', '2026-08-15T12:00:00Z')
               RETURNING id`,
              [R9_ORG_ID, implComp.rows[0].id],
            );
            await client.query(
              `INSERT INTO public.crm_deal_line_items (org_id, deal_id, name, sku, quantity, unit_price_cents, discount_bps, billing_interval)
               VALUES ($1, $2, 'Implementation Setup', 'IMPL-F14', 1, 1000000, 0, 'one_time')`,
              [R9_ORG_ID, implDeal.rows[0].id],
            );
          });

          // 3. Create, issue, and accept a mixed SaaS quote ($2,500 one-time setup + $1,200/yr annual + $100/mo monthly = $2,400/yr ARR)
          const saasComp = (
            await r9ApiCall('POST', '/v1/objects/company/records', {
              body: { name: 'Cascade Cloud Flow14', currency: 'USD', arr_cents: 0 },
            })
          ).json.record;
          const saasDeal = (
            await r9ApiCall('POST', '/v1/objects/deal/records', {
              body: {
                title: 'Cascade Recurring SaaS Order',
                company_id: saasComp.id,
                pipeline_slug: 'sales',
                stage_slug: 'proposal',
                amount_cents: 380_000,
                currency: 'USD',
              },
            })
          ).json.record;
          const saasQuote = (
            await r9ApiCall('POST', `/v1/deals/${saasDeal.id}/quotes`, {
              body: {
                title: 'Cascade Mixed SaaS Quote',
                currency: 'USD',
                recipient_email: 'cfo@cascade-f14.test',
                line_items: [
                  { name: 'Onboarding Fee', sku: 'ONB-F14', quantity: 1, unit_price_cents: 250_000, billing_interval: 'one_time' },
                  { name: 'Core Platform Annual', sku: 'CORE-F14', quantity: 1, unit_price_cents: 120_000, billing_interval: 'annual' },
                  { name: 'Analytics Add-on Monthly', sku: 'ADD-F14', quantity: 1, unit_price_cents: 10_000, billing_interval: 'monthly' },
                ],
              },
            })
          ).json.quote;
          await withOrgTx(appPool, R9_ORG_ID, async (client) => {
            await client.query(`UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1::uuid`, [saasQuote.id]);
          });
          const tokRes = await r9ApiCall('POST', '/v1/portals/tokens', {
            body: { kind: 'quote_room', target_object_slug: 'quote', target_record_id: saasQuote.id },
          });
          assert.equal(tokRes.status, 201, JSON.stringify(tokRes.json));
          const acceptRes = await r9ApiCall('POST', `/v1/public/quotes/${encodeURIComponent(tokRes.json.token)}/accept`, {
            unauth: true,
            body: {
              signer_name: 'Elena Cho',
              signer_email: 'cfo@cascade-f14.test',
              signer_title: 'CFO',
              mark_deal_won: true,
            },
          });
          assert.equal(acceptRes.status, 200, JSON.stringify(acceptRes.json));
          assert.equal(acceptRes.json.quote.status, 'accepted');

          // Boot Flow 14 isolated production Next.js server
          r9NextChild = spawn(
            path.join(APP_DIR, 'node_modules/.bin/next'),
            ['start', '-H', '127.0.0.1', '-p', String(r9AppPort)],
            {
              cwd: APP_DIR,
              env: {
                ...process.env,
                NODE_ENV: 'production',
                CRM_API_URL: r9ApiBaseUrl,
                ARCHWAY_CRM_API_URL: r9ApiBaseUrl,
                CRM_PUBLIC_API_URL: r9ApiBaseUrl,
                CRM_APP_URL: r9AppBaseUrl,
                ARCHWAY_CRM_ORG_ID: R9_ORG_ID,
                ARCHWAY_CRM_SESSION_SECRET: r9SessionSecret,
                ARCHWAY_PREVIEW_MODE: '0',
                ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL: '0',
                ARCHWAY_CONSOLE_URL: '',
                ARCHWAY_CONSOLE_ISSUER: '',
                ARCHWAY_CONSOLE_COOKIE_KEYS: '',
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          r9NextChild.stderr?.on('data', (chunk) => {
            nextStderrLines.push(`[r9-next] ${chunk.toString('utf8')}`);
          });
          await waitForHttp(`${r9AppBaseUrl}/api/health`, 25000);

          await runB('console', '--clear');
          await runB('network', '--clear');

          // Sign into Flow 14 isolated workspace in Chromium
          await runB('goto', `${r9AppBaseUrl}/sign-in`);
          await waitForJs(
            `Boolean(document.querySelector('input[name="email"]:not([disabled])') && document.body.innerText.includes('Sign in to CRM'))`,
            'Flow 14 /sign-in ready',
          );
          await runB('fill', 'input[name="email"]', r9AdminEmail);
          await runB('fill', 'input[name="password"]', r9AdminPassword);
          await runB('click', 'button[type="submit"]');
          await waitForJs(`location.pathname !== '/sign-in' && location.pathname.startsWith('/')`, 'Flow 14 login redirect');
          await runB('wait', '--load');
          await assertNoPreviewMode('r9-flow14');

          // 4. Open /ask in real Chromium -> ask pipeline breakdown -> verify multi-page $104,100 + ¥25,000 prose & AskRichArtifacts
          await runB('goto', `${r9AppBaseUrl}/ask`);
          await waitForJs(
            `Boolean(document.querySelector('textarea[aria-label="Ask the Assistant"]:not([disabled])'))`,
            'Flow 14 /ask composer ready',
          );
          await runB('fill', 'textarea[aria-label="Ask the Assistant"]', 'Show open pipeline breakdown by stage and largest deal');
          await waitForJs(
            `Boolean(document.querySelector('form.crm-question-field button[type="submit"]:not([disabled])'))`,
            'Flow 14 Ask submit button enabled',
          );
          await runB('click', 'form.crm-question-field button[type="submit"]');
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              const bars = [...document.querySelectorAll('.crm-stage-bar')].map((el) => el.textContent ?? '');
              return t.includes('$104,100') &&
                t.includes('¥25,000') &&
                bars.some((b) => b.includes('Proposal (JPY)') && b.includes('¥25,000')) &&
                bars.some((b) => b.includes('Proposal (USD)') && b.includes('$100')) &&
                bars.some((b) => b.includes('Negotiation (USD)') && b.includes('$100,000'));
            })()`,
            'Flow 14 /ask renders full 43-deal $104,100 USD + ¥25,000 JPY prose and separated AskRichArtifacts bars',
            30000,
          );
          const askBodyText = stripUntrustedEnvelope(await runB('js', `document.body?.innerText ?? ''`));
          assert.ok(askBodyText.includes('$104,100'), 'Ask prose must include full $104,100 USD total (including page-2 $100k deal)');
          assert.ok(askBodyText.includes('¥25,000'), 'Ask prose/chart must include ¥25,000 JPY');
          assert.ok(askBodyText.includes('Page-2 Enterprise Mega Deal'), 'Ask prose must cite page-2 $100,000 mega deal');
          assert.ok(!askBodyText.includes('$350'), 'Ask must NEVER combine JPY and USD into $350');
          assert.ok(!/\b¥250\b/.test(askBodyText), 'Ask must NEVER divide JPY ¥25,000 by 100 into ¥250');
          await snap('21-prod-r9-ask-multipage-currency.png');

          // 5. Open /reports?tab=renewals in real Chromium -> verify ARR is ONLY $2,400 (NOT inflated by $10k one-time deal) & JPY renders ¥25,000
          await runB('goto', `${r9AppBaseUrl}/reports?tab=renewals`);
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return t.includes('Yearly supply, now') &&
                t.includes('$2,400') &&
                t.includes('$200') &&
                t.includes('¥25,000');
            })()`,
            'Flow 14 /reports?tab=renewals displays canonical $2,400 ARR, $200 MRR, and ¥25,000 JPY renewal',
            25000,
          );
          const renewalsBodyText = stripUntrustedEnvelope(await runB('js', `document.body?.innerText ?? ''`));
          assert.ok(renewalsBodyText.includes('$2,400'), 'Renewal Radar active ARR must equal exact $2,400 recurring component');
          assert.ok(!renewalsBodyText.includes('$12,400') && !renewalsBodyText.includes('$14,900') && !renewalsBodyText.includes('$10,000'), 'One-time implementation deal must NEVER inflate active ARR');
          assert.ok(renewalsBodyText.includes('¥25,000'), 'Upcoming JPY renewal must render ¥25,000');
          assert.ok(!/\b¥250\b/.test(renewalsBodyText), 'Upcoming JPY renewal must NEVER render ¥250');
          await snap('22-prod-r9-renewals-saas-arr-jpy.png');

          const r9Console = stripUntrustedEnvelope(await runB('console', '--errors'));
          assert.ok(
            !r9Console || r9Console.includes('(no console errors)'),
            `Unexpected browser console errors in Flow 14:\n${r9Console}`,
          );
          const r9Unexpected5xx = r9ApiStatusLog.filter((e) => e.status >= 500);
          assert.deepEqual(r9Unexpected5xx, [], `Unexpected Flow 14 crm-api 5xx: ${JSON.stringify(r9Unexpected5xx)}`);

          return 'Ask /ask rendered 43-deal $104,100 USD + ¥25,000 JPY (page-2 $100k + split Proposal bars), /reports?tab=renewals rendered $2,400 ARR ($10k one-time excluded) + ¥25,000 JPY (0 console/5xx)';
        } finally {
          await killChildCleanly(r9NextChild);
          r9NextChild = undefined;
          if (r9ApiServer) {
            await new Promise((resolve) => r9ApiServer.close(() => resolve()));
            r9ApiServer = undefined;
          }
        }
      },
    );

    // -------------------------------------------------------------------------
    // Step 15: Live Wave 12-13 UI: Subscriptions & Cohort NDR (/reports),
    // Keyboard Shortcuts Modal / Migration Studio v2 / Merge History (/directory/company),
    // and Mailbox Backfill + Reply-Routing Self-Test (/governance?section=mailboxes)
    // -------------------------------------------------------------------------
    await runStep(
      15,
      'Wave 12-13 live UI: Subscriptions & Cohort NDR, ? shortcuts modal, Migration Studio v2, Merge History & Mailbox Backfill/Routing',
      async () => {
        const w13Boot = await bootstrapWorkspace(appPool, {
          orgId: W13_ORG_ID,
          env: { CRM_SEED_DEMO_RECORDS: '0' },
        });
        assert.equal(w13Boot.ok, true);
        assert.equal(w13Boot.seededDemoRecords, false);

        const w13StaticToken = `uiprod_w13_static_${randomBytes(24).toString('hex')}`;
        const w13AuthSecret = `uiprod_w13_auth_${randomBytes(24).toString('hex')}`;
        const w13SessionSecret = `uiprod_w13_sess_${randomBytes(24).toString('hex')}`;
        const w13AdminEmail = 'founder@w13-flow15.test';
        const w13AdminPassword = 'WaveThirteenFlow15!Strong';
        const w13AppPort = await findFreePort();
        const w13AppBaseUrl = `http://127.0.0.1:${w13AppPort}`;
        const w13ApiStatusLog = [];

        let w13ApiFetch = null;
        w13ApiServer = http.createServer(
          getRequestListener(async (request, env) => {
            if (!w13ApiFetch) return new Response('Initializing', { status: 503 });
            const res = await w13ApiFetch(request, env);
            const u = new URL(request.url);
            w13ApiStatusLog.push({ method: request.method, path: u.pathname, status: res.status });
            return res;
          }),
        );
        await new Promise((resolve, reject) => {
          w13ApiServer.once('error', reject);
          w13ApiServer.listen(0, '127.0.0.1', resolve);
        });
        const w13ApiAddr = w13ApiServer.address();
        if (!w13ApiAddr || typeof w13ApiAddr === 'string') {
          throw new Error('Failed to bind Flow 15 crm-api loopback port');
        }
        const w13ApiBaseUrl = `http://127.0.0.1:${w13ApiAddr.port}`;

        const w13Repo = new CrmRepository(appPool);
        const w13Mail = createStubMailTransport();
        const { app: w13App } = createCrmApp({
          repo: w13Repo,
          mail: w13Mail,
          events: new ConnectionsEventEmitter(),
          mailFrom: 'quotes@w13-flow15.test',
          replyToDomain: 'inbound.w13-flow15.test',
          replySigningSecret: 'w13_flow15_reply_secret_32_bytes_min',
          portalSigningSecret: 'w13_flow15_portal_secret_32_bytes_min',
          standaloneAuthSecret: w13AuthSecret,
          publicBaseUrl: w13ApiBaseUrl,
          portalsBaseUrl: w13AppBaseUrl,
          appBaseUrl: w13AppBaseUrl,
          auth: {
            standaloneToken: w13StaticToken,
            defaultOrgId: W13_ORG_ID,
          },
        });
        w13ApiFetch = w13App.fetch;

        const w13ApiCall = async (method, apiPath, { body, bearer = w13StaticToken, unauth = false } = {}) => {
          const headers = { 'x-archway-org-id': W13_ORG_ID };
          if (!unauth) {
            if (bearer) headers.authorization = `Bearer ${bearer}`;
            if (bearer === w13StaticToken) {
              headers['x-archway-actor-id'] = 'w13_flow15_admin';
              headers['x-archway-role'] = 'admin';
            }
          }
          if (body !== undefined) headers['content-type'] = 'application/json';
          const res = await fetch(`${w13ApiBaseUrl}${apiPath}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          const json = await res.json().catch(() => null);
          return { status: res.status, json };
        };

        try {
          const w13Setup = await w13ApiCall('POST', '/v1/auth/standalone/setup', {
            unauth: true,
            body: {
              email: w13AdminEmail,
              display_name: 'Wave 13 Founder',
              password: w13AdminPassword,
            },
          });
          assert.equal(w13Setup.status, 201, JSON.stringify(w13Setup.json));
          w13ApiStatusLog.length = 0;

          // Seed live companies, canonical subscription + expansion revision (for /reports Subscriptions & Cohort NDR),
          // 1 reversible company merge (for Merge History drawer), and 1 active Gmail mailbox (for Backfill + Reply-Routing card).
          const alphaCo = (
            await w13ApiCall('POST', '/v1/objects/company/records', {
              body: { name: 'Alpha Flow15 Cloud', domain_norm: 'alpha-f15.test', currency: 'USD', arr_cents: 12_000_000 },
            })
          ).json.record;
          const betaWinner = (
            await w13ApiCall('POST', '/v1/objects/company/records', {
              body: { name: 'Beta Flow15 Primary', domain_norm: 'beta-f15.test', currency: 'USD' },
            })
          ).json.record;
          const betaLoser = (
            await w13ApiCall('POST', '/v1/objects/company/records', {
              body: { name: 'Beta Flow15 Duplicate', domain_norm: 'beta-dup-f15.test', currency: 'USD' },
            })
          ).json.record;

          const subCreate = await w13ApiCall('POST', '/v1/subscriptions', {
            body: {
              company_id: alphaCo.id,
              plan_name: 'Enterprise Annual Plan',
              currency: 'USD',
              billing_interval: 'annual',
              status: 'active',
              current_arr_cents: 12_000_000,
              current_mrr_cents: 1_000_000,
              started_on: '2026-01-01',
              current_term_start: '2026-01-01',
              current_term_end: '2027-01-01',
            },
          });
          assert.equal(subCreate.status, 201, JSON.stringify(subCreate.json));
          const subRev = await w13ApiCall('POST', `/v1/subscriptions/${subCreate.json.subscription.id}/revisions`, {
            body: {
              event_type: 'expansion',
              effective_from: '2026-02-15',
              currency: 'USD',
              new_arr_cents: 15_000_000,
              new_mrr_cents: 1_250_000,
            },
          });
          assert.equal(subRev.status, 201, JSON.stringify(subRev.json));

          const mergeSeed = await w13ApiCall('POST', '/v1/objects/company/merge', {
            body: { winner_id: betaWinner.id, loser_id: betaLoser.id, reason: 'Flow 15 merge history fixture' },
          });
          assert.equal(mergeSeed.status, 200, JSON.stringify(mergeSeed.json));

          const mbSeed = await w13ApiCall('POST', '/v1/mailboxes', {
            body: {
              email_address: 'founder@w13-flow15.test',
              provider: 'gmail',
              connect_binding_ref: 'env:W13_FLOW15_GMAIL',
              privacy_tier: 'subject_and_metadata',
              daily_send_cap: 50,
            },
          });
          assert.equal(mbSeed.status, 201, JSON.stringify(mbSeed.json));

          w13NextChild = spawn(
            path.join(APP_DIR, 'node_modules/.bin/next'),
            ['start', '-H', '127.0.0.1', '-p', String(w13AppPort)],
            {
              cwd: APP_DIR,
              env: {
                ...process.env,
                NODE_ENV: 'production',
                CRM_API_URL: w13ApiBaseUrl,
                ARCHWAY_CRM_API_URL: w13ApiBaseUrl,
                CRM_PUBLIC_API_URL: w13ApiBaseUrl,
                CRM_APP_URL: w13AppBaseUrl,
                ARCHWAY_CRM_ORG_ID: W13_ORG_ID,
                ARCHWAY_CRM_SESSION_SECRET: w13SessionSecret,
                ARCHWAY_PREVIEW_MODE: '0',
                ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL: '0',
                ARCHWAY_CONSOLE_URL: '',
                ARCHWAY_CONSOLE_ISSUER: '',
                ARCHWAY_CONSOLE_COOKIE_KEYS: '',
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          w13NextChild.stderr?.on('data', (chunk) => {
            nextStderrLines.push(`[w13-next] ${chunk.toString('utf8')}`);
          });
          await waitForHttp(`${w13AppBaseUrl}/api/health`, 25000);

          await runB('console', '--clear');
          await runB('network', '--clear');

          // Sign into Flow 15 isolated workspace
          await runB('goto', `${w13AppBaseUrl}/sign-in`);
          await waitForJs(
            `Boolean(document.querySelector('input[name="email"]:not([disabled])') && document.body.innerText.includes('Sign in to CRM'))`,
            'Flow 15 /sign-in ready',
          );
          await runB('fill', 'input[name="email"]', w13AdminEmail);
          await runB('fill', 'input[name="password"]', w13AdminPassword);
          await runB('click', 'button[type="submit"]');
          await waitForJs(`location.pathname !== '/sign-in' && location.pathname.startsWith('/')`, 'Flow 15 login redirect');
          await runB('wait', '--load');
          await assertNoPreviewMode('w13-flow15');

          // 1. /reports?tab=renewals -> canonical Subscriptions & Cohort NDR panel with live $150,000 ARR data
          await runB('goto', `${w13AppBaseUrl}/reports?tab=renewals`);
          await waitForJs(
            `(() => {
              const panel = document.querySelector('[data-testid="subscriptions-ndr-panel"]');
              const t = panel?.innerText ?? '';
              return Boolean(panel) &&
                t.includes('Canonical SaaS ARR, Waterfall & Cohort NDR') &&
                t.includes('$150,000') &&
                t.includes('Alpha Flow15 Cloud');
            })()`,
            'Flow 15 /reports?tab=renewals renders live canonical Subscriptions & Cohort NDR data',
            25000,
          );
          await snap('23-prod-w13-reports-subscriptions-ndr.png');

          // 2. /directory/company -> ? opens Radix Keyboard Shortcuts modal with Directory + List Entries Grid, Escape closes
          await runB('goto', `${w13AppBaseUrl}/directory/company`);
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return t.includes('Alpha Flow15 Cloud') && Boolean(document.querySelector('button[aria-label="More"]'));
            })()`,
            'Flow 15 /directory/company hydrated with seeded records',
            25000,
          );
          await runB('js', `(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); document.body.focus(); })()`);
          await runB('press', '?');
          await waitForJs(
            `(() => {
              const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
              const t = dlg?.textContent ?? '';
              return Boolean(dlg) &&
                t.includes('Keyboard shortcuts') &&
                t.includes('Directory') &&
                t.includes('List Entries Grid');
            })()`,
            'Flow 15 ? opens Radix Keyboard Shortcuts modal with Directory and List Entries Grid sections',
          );
          await snap('24-prod-w13-keyboard-shortcuts-modal.png');
          await runB('press', 'Escape');
          await waitForJs(
            `!document.querySelector('[role="dialog"][aria-modal="true"]')`,
            'Flow 15 Escape closes Radix Keyboard Shortcuts modal cleanly',
          );

          // 3. Merge History drawer on /directory/company shows live reversible merge entry
          await runB('click', 'button[aria-label="More"]');
          await waitForJs(
            `Boolean([...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Merge History / Undo')))`,
            'Flow 15 More menu exposes Merge History / Undo',
          );
          await runB(
            'js',
            `(() => {
              const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Merge History / Undo'));
              if (!btn) throw new Error('Merge History / Undo button not found');
              btn.click();
            })()`,
          );
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return t.includes('Merge history & undo') && t.includes('Beta Flow15 Primary');
            })()`,
            'Flow 15 Merge History drawer renders live applied company merge',
          );
          await snap('25-prod-w13-merge-history-drawer.png');

          // 4. /directory/company?task=import -> Import dialog + Migration Studio v2 dialog
          await runB('goto', `${w13AppBaseUrl}/directory/company?task=import`);
          await waitForJs(
            `Boolean([...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Open Migration Studio')))`,
            'Flow 15 ?task=import opens Import dialog with Open Migration Studio action',
            20000,
          );
          await runB(
            'js',
            `(() => {
              const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Open Migration Studio'));
              if (!btn) throw new Error('Open Migration Studio button not found');
              btn.click();
            })()`,
          );
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return t.includes('Migration Studio Multi-Entity Importer');
            })()`,
            'Flow 15 Migration Studio v2 dialog opens cleanly from ?task=import',
          );
          await snap('26-prod-w13-migration-studio-v2.png');

          // 5. /governance?section=mailboxes -> Historical backfill window & Test Reply Routing controls
          await runB('goto', `${w13AppBaseUrl}/governance?section=mailboxes`);
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return t.includes('Historical backfill & reply-routing check') &&
                t.includes('Historical backfill window') &&
                t.includes('Start 90d backfill') &&
                t.includes('Test Reply Routing');
            })()`,
            'Flow 15 /governance?section=mailboxes renders backfill and reply-routing self-test controls',
            25000,
          );
          await snap('27-prod-w13-governance-mailbox-backfill-routing.png');

          const w13Console = stripUntrustedEnvelope(await runB('console', '--errors'));
          assert.ok(
            !w13Console || w13Console.includes('(no console errors)'),
            `Unexpected browser console errors in Flow 15:\n${w13Console}`,
          );
          const w13Unexpected5xx = w13ApiStatusLog.filter((e) => e.status >= 500);
          assert.deepEqual(w13Unexpected5xx, [], `Unexpected Flow 15 crm-api 5xx: ${JSON.stringify(w13Unexpected5xx)}`);

          return '/reports Subscriptions & Cohort NDR ($150k), ? Radix shortcuts modal + Esc, Merge History drawer, Migration Studio v2, and /governance?section=mailboxes backfill & reply-routing controls verified (0 console/5xx)';
        } finally {
          await killChildCleanly(w13NextChild);
          w13NextChild = undefined;
          if (w13ApiServer) {
            await new Promise((resolve) => w13ApiServer.close(() => resolve()));
            w13ApiServer = undefined;
          }
        }
      },
    );

    // -------------------------------------------------------------------------
    // Step 16: Wave 14A-14B Browser Migration Studio Complete Lifecycle
    // (Upload -> Dry-Run -> Commit stays open -> Purge -> Rollback) & Dedicated
    // /subscriptions Route (Status Filter Reset + 52-Row Cursor Pagination)
    // -------------------------------------------------------------------------
    await runStep(
      16,
      'Wave 14A-14B Migration Studio full lifecycle (upload->plan->commit->purge->rollback) & /subscriptions filter reset + pagination',
      async () => {
        await bootstrapWorkspace(appPool, {
          orgId: W14_ORG_ID,
          env: { CRM_SEED_DEMO_RECORDS: '0' },
        });

        const w14ApiPort = await findFreePort();
        const w14AppPort = await findFreePort();
        const w14ApiBaseUrl = `http://127.0.0.1:${w14ApiPort}`;
        const w14AppBaseUrl = `http://127.0.0.1:${w14AppPort}`;
        const w14StaticToken = `w14_f16_static_${randomBytes(20).toString('hex')}`;
        const w14AuthSecret = `w14_f16_auth_${randomBytes(20).toString('hex')}`;
        const w14SessionSecret = `w14_f16_sess_${randomBytes(20).toString('hex')}`;
        const w14AdminEmail = 'founder.w14@prod-e2e.example';
        const w14AdminPassword = 'Wave14Flow16Admin2027!Strong';

        const w14ApiStatusLog = [];
        let w14ApiFetch = null;
        let w14ApiServer;
        let w14NextChild;
        const w14CsvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-flow16-csv-'));

        const w14Listener = getRequestListener(async (req) => {
          const res = await w14ApiFetch(req);
          w14ApiStatusLog.push({ method: req.method, path: new URL(req.url).pathname, status: res.status });
          return res;
        });
        w14ApiServer = http.createServer(w14Listener);
        await new Promise((resolve, reject) => {
          w14ApiServer.once('error', reject);
          w14ApiServer.listen(w14ApiPort, '127.0.0.1', resolve);
        });

        const w14Repo = new CrmRepository(appPool);
        const { app: w14App } = createCrmApp({
          repo: w14Repo,
          mail: createStubMailTransport(),
          events: new ConnectionsEventEmitter(),
          mailFrom: 'quotes@w14-flow16.test',
          replyToDomain: 'inbound.w14-flow16.test',
          replySigningSecret: 'w14_flow16_reply_secret_32_bytes_min',
          portalSigningSecret: 'w14_flow16_portal_secret_32_bytes_min',
          standaloneAuthSecret: w14AuthSecret,
          publicBaseUrl: w14ApiBaseUrl,
          portalsBaseUrl: w14AppBaseUrl,
          appBaseUrl: w14AppBaseUrl,
          auth: {
            standaloneToken: w14StaticToken,
            defaultOrgId: W14_ORG_ID,
          },
        });
        w14ApiFetch = w14App.fetch;

        const w14ApiCall = async (method, apiPath, { body, bearer = w14StaticToken, unauth = false } = {}) => {
          const headers = { 'x-archway-org-id': W14_ORG_ID };
          if (!unauth) {
            if (bearer) headers.authorization = `Bearer ${bearer}`;
            if (bearer === w14StaticToken) {
              headers['x-archway-actor-id'] = 'w14_flow16_admin';
              headers['x-archway-role'] = 'admin';
            }
          }
          if (body !== undefined) headers['content-type'] = 'application/json';
          const res = await fetch(`${w14ApiBaseUrl}${apiPath}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          const json = await res.json().catch(() => null);
          return { status: res.status, json };
        };

        try {
          const w14Setup = await w14ApiCall('POST', '/v1/auth/standalone/setup', {
            unauth: true,
            body: {
              email: w14AdminEmail,
              display_name: 'Wave 14 Founder',
              password: w14AdminPassword,
            },
          });
          assert.equal(w14Setup.status, 201, JSON.stringify(w14Setup.json));
          w14ApiStatusLog.length = 0;

          // Seed 52 canonical subscriptions (51 active + 1 paused) in PG 18.7 so /subscriptions exercises
          // both status filter reset (All -> Paused -> All) and 2-page cursor pagination (50 + 2 = 52).
          await withOrgTx(appPool, W14_ORG_ID, async (client) => {
            await client.query(
              `WITH comps AS (
                 INSERT INTO public.crm_companies (org_id, name, currency, arr_cents, lifecycle_stage)
                 SELECT $1,
                        CASE WHEN i = 52 THEN 'Paused Flow16 Account' ELSE 'Active Flow16 Co ' || lpad(i::text, 2, '0') END,
                        'USD',
                        CASE WHEN i = 52 THEN 0 ELSE 120000 END,
                        'customer'
                 FROM generate_series(1, 52) AS i
                 RETURNING id, name
               ),
               subs AS (
                 INSERT INTO public.crm_subscriptions (
                   org_id, company_id, plan_name, currency, billing_interval, status,
                   current_arr_cents, current_mrr_cents, started_on, current_term_start, current_term_end
                 )
                 SELECT $1, id,
                        CASE WHEN name = 'Paused Flow16 Account' THEN 'Paused Flow16 Plan' ELSE name || ' Plan' END,
                        'USD', 'annual',
                        CASE WHEN name = 'Paused Flow16 Account' THEN 'paused' ELSE 'active' END,
                        120000, 10000, '2026-01-01', '2026-01-01', '2027-06-01'
                 FROM comps
                 RETURNING id
               )
               INSERT INTO public.crm_subscription_revisions (
                 org_id, subscription_id, revision_num, event_type, effective_from, effective_to,
                 currency, previous_arr_cents, new_arr_cents, previous_mrr_cents, new_mrr_cents, created_by
               )
               SELECT $1, id, 1, 'new', '2026-01-01', NULL, 'USD', 0, 120000, 0, 10000, 'flow16_seed'
               FROM subs`,
              [W14_ORG_ID],
            );
          });

          // Write real HubSpot CSV files for browser file-input upload into Migration Studio
          const companiesCsvPath = path.join(w14CsvDir, 'companies.csv');
          const peopleCsvPath = path.join(w14CsvDir, 'people.csv');
          const dealsCsvPath = path.join(w14CsvDir, 'deals.csv');
          fs.writeFileSync(
            companiesCsvPath,
            [
              'Record ID,Name,Domain',
              'hs_f16_co1,Flow16 Alpha Corp,flow16-alpha.test',
              'hs_f16_co2,Flow16 Beta Corp,flow16-beta.test',
            ].join('\n') + '\n',
            'utf8',
          );
          fs.writeFileSync(
            peopleCsvPath,
            [
              'Record ID,First Name,Last Name,Email,Associated Company IDs,Opted Out of Email',
              'hs_f16_p1,Ada,OptOut,ada-optout@flow16-alpha.test,hs_f16_co1,true',
              'hs_f16_p2,Grace,Valid,grace@flow16-beta.test,hs_f16_co2,false',
              ',NoEmail,Skipped,,hs_f16_co1,false',
            ].join('\n') + '\n',
            'utf8',
          );
          fs.writeFileSync(
            dealsCsvPath,
            [
              'Record ID,Deal Name,Deal Stage,Amount,Currency,Associated Company IDs',
              'hs_f16_d1,Flow16 Annual Platform,Proposal,42000,USD,hs_f16_co1',
            ].join('\n') + '\n',
            'utf8',
          );

          w14NextChild = spawn(
            path.join(APP_DIR, 'node_modules/.bin/next'),
            ['start', '-H', '127.0.0.1', '-p', String(w14AppPort)],
            {
              cwd: APP_DIR,
              env: {
                ...process.env,
                NODE_ENV: 'production',
                CRM_API_URL: w14ApiBaseUrl,
                ARCHWAY_CRM_API_URL: w14ApiBaseUrl,
                CRM_PUBLIC_API_URL: w14ApiBaseUrl,
                CRM_APP_URL: w14AppBaseUrl,
                ARCHWAY_CRM_ORG_ID: W14_ORG_ID,
                ARCHWAY_CRM_SESSION_SECRET: w14SessionSecret,
                ARCHWAY_PREVIEW_MODE: '0',
                ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL: '0',
                ARCHWAY_CONSOLE_URL: '',
                ARCHWAY_CONSOLE_ISSUER: '',
                ARCHWAY_CONSOLE_COOKIE_KEYS: '',
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          w14NextChild.stderr?.on('data', (chunk) => {
            nextStderrLines.push(`[w14-next] ${chunk.toString('utf8')}`);
          });
          await waitForHttp(`${w14AppBaseUrl}/api/health`, 25000);

          await runB('console', '--clear');
          await runB('network', '--clear');

          // Sign into Flow 16 isolated workspace
          await runB('goto', `${w14AppBaseUrl}/sign-in`);
          await waitForJs(
            `Boolean(document.querySelector('input[name="email"]:not([disabled])') && document.body.innerText.includes('Sign in to CRM'))`,
            'Flow 16 /sign-in ready',
          );
          await runB('fill', 'input[name="email"]', w14AdminEmail);
          await runB('fill', 'input[name="password"]', w14AdminPassword);
          await runB('click', 'button[type="submit"]');
          await waitForJs(`location.pathname !== '/sign-in' && location.pathname.startsWith('/')`, 'Flow 16 login redirect');
          await runB('wait', '--load');
          await assertNoPreviewMode('w14-flow16');

          // 1. Open Migration Studio from /directory/company?task=import and upload real CSV files
          await runB('goto', `${w14AppBaseUrl}/directory/company?task=import`);
          await waitForJs(
            `Boolean([...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Open Migration Studio')))`,
            'Flow 16 ?task=import exposes Open Migration Studio',
            20000,
          );
          await runB(
            'js',
            `(() => {
              const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Open Migration Studio'));
              if (!btn) throw new Error('Open Migration Studio button not found');
              btn.click();
            })()`,
          );
          await waitForJs(
            `Boolean((document.body?.innerText ?? '').includes('Migration Studio Multi-Entity Importer') && document.querySelector('#studio-companies'))`,
            'Flow 16 Migration Studio opened on Step 1',
          );

          await runB('upload', '.crm-form-field:has(#studio-companies) input[type="file"]', companiesCsvPath);
          await runB('upload', '.crm-form-field:has(#studio-people) input[type="file"]', peopleCsvPath);
          await runB('upload', '.crm-form-field:has(#studio-deals) input[type="file"]', dealsCsvPath);
          await waitForJs(
            `(() => {
              const c = document.querySelector('#studio-companies')?.value ?? '';
              const p = document.querySelector('#studio-people')?.value ?? '';
              const d = document.querySelector('#studio-deals')?.value ?? '';
              return c.includes('Flow16 Alpha Corp') && p.includes('ada-optout@flow16-alpha.test') && d.includes('Flow16 Annual Platform');
            })()`,
            'Flow 16 uploaded CSV files populated Companies, People, and Deals textareas',
          );

          // 2. Run Dry-Run Plan and verify summary (creates, skipped email-less contact, suppression, deal total)
          await runB(
            'js',
            `(() => {
              const btn = [...document.querySelectorAll('button')].find((b) => !b.disabled && (b.textContent ?? '').includes('Upload Chunks & Run Dry-Run Plan'));
              if (!btn) throw new Error('Upload Chunks & Run Dry-Run Plan button not found');
              btn.click();
            })()`,
          );
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return t.includes('Dry-Run Plan Ready') &&
                t.includes('Suppressions detected: 1') &&
                t.includes('ada-optout@flow16-alpha.test') &&
                t.includes('USD 42,000.00');
            })()`,
            'Flow 16 dry-run summary renders creates, suppression, and USD 42,000.00 deal total',
            25000,
          );
          const dryRunSkippedCell = await runB(
            'js',
            `(() => {
              const rows = [...document.querySelectorAll('table[aria-label="Dry-run entity counts"] tbody tr')];
              const personRow = rows.find((r) => r.cells[0]?.textContent?.trim() === 'person');
              return personRow ? JSON.stringify({ create: personRow.cells[1]?.textContent?.trim(), skip: personRow.cells[4]?.textContent?.trim() }) : 'missing';
            })()`,
          );
          assert.equal(dryRunSkippedCell, JSON.stringify({ create: '2', skip: '1' }), `Unexpected dry-run person counts: ${dryRunSkippedCell}`);
          await snap('28-prod-w14-migration-studio-dry-run.png');

          // 3. Confirm dry-run review and Commit Migration -> verify dialog STAYS OPEN on Reconciliation panel!
          await runB(
            'js',
            `(() => {
              const lbl = [...document.querySelectorAll('label')].find((l) => (l.textContent ?? '').includes('I have reviewed the dry-run counts'));
              const cb = lbl?.querySelector('input[type="checkbox"]');
              if (!cb) throw new Error('Dry-run confirmation checkbox not found');
              cb.click();
            })()`,
          );
          await waitForJs(
            `Boolean([...document.querySelectorAll('button')].find((b) => !b.disabled && (b.textContent ?? '').includes('Commit Migration')))`,
            'Flow 16 Commit Migration button enabled',
          );
          await runB(
            'js',
            `(() => {
              const btn = [...document.querySelectorAll('button')].find((b) => !b.disabled && (b.textContent ?? '').includes('Commit Migration'));
              if (!btn) throw new Error('Commit Migration button not found');
              btn.click();
            })()`,
          );
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return t.includes('Migration Studio Multi-Entity Importer') &&
                t.includes('Accounting: Balanced') &&
                t.includes('Outcome: Needs Review') &&
                t.includes('Status: completed') &&
                t.includes('Download Row-Level Reconciliation CSV') &&
                Boolean([...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('1-Click Rollback'))) &&
                Boolean([...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Purge Staged CSVs')));
            })()`,
            'Flow 16 Migration Studio stays open on Reconciliation panel after Commit',
            25000,
          );
          await snap('29-prod-w14-migration-studio-reconciliation.png');

          // Confirm imported rows and email suppression landed in PG 18.7
          const committedCounts = (
            await withOrgReadQuery(
              appPool,
              W14_ORG_ID,
              `SELECT
                 (SELECT count(*)::int FROM public.crm_companies WHERE domain_norm IN ('flow16-alpha.test', 'flow16-beta.test')) AS cos,
                 (SELECT count(*)::int FROM public.crm_deals WHERE title = 'Flow16 Annual Platform') AS deals,
                 (SELECT count(*)::int FROM public.crm_email_suppressions WHERE email_norm = 'ada-optout@flow16-alpha.test' AND status = 'suppressed') AS sups`,
            )
          ).rows[0];
          assert.equal(Number(committedCounts.cos), 2);
          assert.equal(Number(committedCounts.deals), 1);
          assert.equal(Number(committedCounts.sups), 1);

          // 4. Purge Staged CSVs from UI and verify payload_csv cleared in PG 18.7
          await runB(
            'js',
            `(() => {
              const btn = [...document.querySelectorAll('button')].find((b) => !b.disabled && (b.textContent ?? '').includes('Purge Staged CSVs'));
              if (!btn) throw new Error('Purge Staged CSVs button not found');
              btn.click();
            })()`,
          );
          await waitForJs(
            `Boolean((document.body?.innerText ?? '').includes('Staged CSV payloads purged for job'))`,
            'Flow 16 staged CSV purge banner rendered',
            15000,
          );
          const unpurgedChunks = (
            await withOrgReadQuery(
              appPool,
              W14_ORG_ID,
              `SELECT count(*)::int AS c FROM public.crm_migration_job_chunks WHERE payload_purged_at IS NULL OR payload_csv <> ''`,
            )
          ).rows[0].c;
          assert.equal(Number(unpurgedChunks), 0, 'All staged migration chunks must be purged in PG 18.7');

          // 5. Execute 1-Click Rollback from UI and verify entities revert while email suppression remains intact
          await runB(
            'js',
            `(() => {
              const btn = [...document.querySelectorAll('button')].find((b) => !b.disabled && (b.textContent ?? '').includes('1-Click Rollback'));
              if (!btn) throw new Error('1-Click Rollback button not found');
              btn.click();
            })()`,
          );
          await waitForJs(
            `Boolean((document.body?.innerText ?? '').includes('Roll back this migration?') && [...document.querySelectorAll('button')].find((b) => !b.disabled && (b.textContent ?? '').includes('Confirm Rollback')))`,
            'Flow 16 Rollback confirmation modal opened',
          );
          await runB(
            'js',
            `(() => {
              const btn = [...document.querySelectorAll('button')].find((b) => !b.disabled && (b.textContent ?? '').includes('Confirm Rollback'));
              if (!btn) throw new Error('Confirm Rollback button not found');
              btn.click();
            })()`,
          );
          await waitForJs(
            `(() => {
              const t = document.body?.innerText ?? '';
              return t.includes('Rollback complete.') && t.includes('1 email suppression(s) preserved intact.');
            })()`,
            'Flow 16 rollback completed with 1 email suppression preserved',
            25000,
          );
          await snap('30-prod-w14-migration-studio-rolled-back.png');

          const postRollbackCounts = (
            await withOrgReadQuery(
              appPool,
              W14_ORG_ID,
              `SELECT
                 (SELECT count(*)::int FROM public.crm_companies WHERE domain_norm IN ('flow16-alpha.test', 'flow16-beta.test')) AS cos,
                 (SELECT count(*)::int FROM public.crm_deals WHERE title = 'Flow16 Annual Platform') AS deals,
                 (SELECT count(*)::int FROM public.crm_email_suppressions WHERE email_norm = 'ada-optout@flow16-alpha.test' AND status = 'suppressed') AS sups`,
            )
          ).rows[0];
          assert.equal(Number(postRollbackCounts.cos), 0, 'Rolled-back companies must be removed');
          assert.equal(Number(postRollbackCounts.deals), 0, 'Rolled-back deal must be removed');
          assert.equal(Number(postRollbackCounts.sups), 1, 'Email suppression must remain intact after UI rollback');

          // 6. Navigate to dedicated /subscriptions route -> verify canonical SaaS ARR, status filter reset (All -> Paused -> All), and 52-row pagination
          await runB('goto', `${w14AppBaseUrl}/subscriptions`);
          await waitForJs(
            `(() => {
              const panel = document.querySelector('[data-testid="subscriptions-ndr-panel"]');
              const summary = document.querySelector('[data-testid="subscriptions-count-summary"]')?.textContent ?? '';
              const moreBtn = document.querySelector('[data-testid="load-more-subscriptions"]')?.textContent ?? '';
              const t = panel?.innerText ?? '';
              return Boolean(panel) &&
                t.includes('Canonical SaaS ARR, Waterfall & Cohort NDR') &&
                t.includes('$61,200') &&
                summary.includes('Showing 50 of 52 subscriptions') &&
                moreBtn.includes('Load more subscriptions (2 remaining)');
            })()`,
            'Flow 16 /subscriptions renders canonical SaaS ARR ($61,200 for 51 active subs) and page 1 (50 of 52)',
            25000,
          );
          await snap('31-prod-w14-subscriptions-page1.png');

          // Switch status filter to Paused
          await runB('click', 'button[aria-label="Filter subscriptions by status"]');
          await waitForJs(
            `Boolean([...document.querySelectorAll('[role="listbox"] [role="option"]')].find((el) => (el.textContent ?? '').trim() === 'Paused'))`,
            'Flow 16 status filter listbox opened with Paused option',
          );
          await runB(
            'js',
            `[...document.querySelectorAll('[role="listbox"] [role="option"]')].find((el) => (el.textContent ?? '').trim() === 'Paused').click()`,
          );
          await waitForJs(
            `(() => {
              const summary = document.querySelector('[data-testid="subscriptions-count-summary"]')?.textContent ?? '';
              const t = document.querySelector('[data-testid="subscriptions-ndr-panel"]')?.innerText ?? '';
              return summary.includes('Showing 1 of 1 subscription') && t.includes('Paused Flow16 Plan') && !t.includes('Active Flow16 Co ');
            })()`,
            'Flow 16 status filter narrowed to Paused (1 of 1)',
            15000,
          );

          // Reset status filter back to All statuses -> active subscriptions MUST reappear!
          await runB('click', 'button[aria-label="Filter subscriptions by status"]');
          await waitForJs(
            `Boolean([...document.querySelectorAll('[role="listbox"] [role="option"]')].find((el) => (el.textContent ?? '').trim() === 'All statuses'))`,
            'Flow 16 status filter listbox opened with All statuses option',
          );
          await runB(
            'js',
            `[...document.querySelectorAll('[role="listbox"] [role="option"]')].find((el) => (el.textContent ?? '').trim() === 'All statuses').click()`,
          );
          await waitForJs(
            `(() => {
              const summary = document.querySelector('[data-testid="subscriptions-count-summary"]')?.textContent ?? '';
              const t = document.querySelector('[data-testid="subscriptions-ndr-panel"]')?.innerText ?? '';
              return summary.includes('Showing 50 of 52 subscriptions') && t.includes('Active Flow16 Co ');
            })()`,
            'Flow 16 resetting Paused -> All statuses restored active subscriptions (50 of 52)',
            15000,
          );

          // Paginate to page 2 via Load more subscriptions -> Showing 52 of 52 subscriptions!
          await runB('click', '[data-testid="load-more-subscriptions"]');
          await waitForJs(
            `(() => {
              const summary = document.querySelector('[data-testid="subscriptions-count-summary"]')?.textContent ?? '';
              const moreBtn = document.querySelector('[data-testid="load-more-subscriptions"]');
              return summary.includes('Showing 52 of 52 subscriptions') && !moreBtn;
            })()`,
            'Flow 16 Load more subscriptions loaded all 52 canonical subscriptions cleanly',
            15000,
          );
          await snap('32-prod-w14-subscriptions-paginated.png');

          const w14Console = stripUntrustedEnvelope(await runB('console', '--errors'));
          assert.ok(
            !w14Console || w14Console.includes('(no console errors)'),
            `Unexpected browser console errors in Flow 16:\n${w14Console}`,
          );
          const w14Unexpected5xx = w14ApiStatusLog.filter((e) => e.status >= 500);
          assert.deepEqual(w14Unexpected5xx, [], `Unexpected Flow 16 crm-api 5xx: ${JSON.stringify(w14Unexpected5xx)}`);

          return 'Migration Studio CSV file upload->dry-run(skip=1,supp=1)->commit stayed open->purge(0 unpurged)->rollback(supp preserved), /subscriptions ARR($61.2k)+filter reset(All->Paused->All)+52-row pagination verified (0 console/5xx)';
        } finally {
          fs.rmSync(w14CsvDir, { recursive: true, force: true });
          await killChildCleanly(w14NextChild);
          w14NextChild = undefined;
          if (w14ApiServer) {
            await new Promise((resolve) => w14ApiServer.close(() => resolve()));
            w14ApiServer = undefined;
          }
        }
      },
    );

    console.log('');
    console.log(
      `Production UI E2E Gate (PostgreSQL ${pgMeta.rows[0]?.server_version ?? 'unknown'}, role=${roleCheck.role}, rls_tables=${pgMeta.rows[0]?.rls_tables ?? 0}, driver=${DRIVER.label}, mode=live-api-zero-preview)`,
    );
    console.log(formatSummaryTable(results));
    console.log(`\nSummary: ${results.filter((r) => r.ok).length}/${results.length} PASS.`);
  } catch (err) {
    if (results.length > 0) {
      console.log('');
      console.log(formatSummaryTable(results));
    }
    if (nextStderrLines.length > 0) {
      console.error('Next.js stderr tail:\n' + nextStderrLines.slice(-10).join(''));
    }
    if (portalsStderrLines.length > 0) {
      console.error('Astro Portals stderr tail:\n' + portalsStderrLines.slice(-10).join(''));
    }
    throw err;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    await cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
