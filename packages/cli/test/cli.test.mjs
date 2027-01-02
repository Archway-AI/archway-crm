import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { mintSignedPortalToken, verifySignedPortalToken } from '@archwayai/crm-contracts/server';
import { resolveApiUrl, resolveSeedPortalSecret, runCli } from '../dist/index.js';

const CLI = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const CORE_PACK = fileURLToPath(new URL('../../../packs/b2b-core.crm.json', import.meta.url));
const PACK = fileURLToPath(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url));

describe('@archwayai/crm-cli', () => {
  it('validates and plans b2b-core default SaaS pack with workspace_deployment object and active_deployments view (no duplicate custom subscription object)', () => {
    const vOut = JSON.parse(execFileSync(process.execPath, [CLI, 'validate', CORE_PACK], { encoding: 'utf8' }));
    assert.equal(vOut.ok, true);
    assert.match(vOut.revision, /^cfg_[0-9a-f]{16}$/);

    const pOut = JSON.parse(execFileSync(process.execPath, [CLI, 'plan', CORE_PACK], { encoding: 'utf8' }));
    assert.equal(pOut.ok, true);
    assert.equal(pOut.plan.dry_run, true);
    assert.ok(pOut.plan.changes.some((c) => c.resourceType === 'objects' && c.slug === 'workspace_deployment'));
    assert.equal(pOut.plan.changes.some((c) => c.resourceType === 'objects' && c.slug === 'subscription'), false);
    assert.ok(pOut.plan.changes.some((c) => c.resourceType === 'views' && c.slug === 'active_deployments'));
  });

  it('validates and plans b2b-wholesale-commerce pack cleanly', () => {
    const vOut = JSON.parse(execFileSync(process.execPath, [CLI, 'validate', PACK], { encoding: 'utf8' }));
    assert.equal(vOut.ok, true);
    assert.match(vOut.revision, /^cfg_[0-9a-f]{16}$/);

    const pOut = JSON.parse(execFileSync(process.execPath, [CLI, 'plan', PACK], { encoding: 'utf8' }));
    assert.equal(pOut.ok, true);
    assert.equal(pOut.plan.dry_run, true);
    assert.ok(pOut.plan.changes.some((c) => c.resourceType === 'objects' && c.slug === 'wholesale_contract'));
  });

  it('runs gtm export, gtm diff --exit-code, and gtm apply against HTTP API (Wave P)', async () => {
    let applied = false;
    const evidenceBodies = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/v1/gtm/config/export' && req.method === 'GET') {
          res.end(
            JSON.stringify({
              ok: true,
              content_sha256: 'abc123',
              bundle: { schema: 'archway.gtm.bundle.v1', portal_branding: { brand_name: 'Archway', accent_color: '#0f766e' } },
            }),
          );
          return;
        }
        if (req.url === '/v1/gtm/config/diff' && req.method === 'POST') {
          res.end(
            JSON.stringify({
              ok: true,
              diff: { has_changes: !applied, summary: { added: 0, updated: applied ? 0 : 1, unchanged: 1 }, changes: [] },
            }),
          );
          return;
        }
        if (req.url === '/v1/gtm/config/apply' && req.method === 'POST') {
          applied = Boolean(JSON.parse(body || '{}').bundle);
          res.end(JSON.stringify({ ok: true, applied: { portal_branding: true } }));
          return;
        }
        if (req.url === '/v1/gtm/capture' && req.method === 'POST') {
          const payload = JSON.parse(body || '{}');
          res.statusCode = 201;
          res.end(
            JSON.stringify({
              ok: true,
              origin_bucket: payload.origin_bucket,
              router: { motion_lane: 'HIGH', total_score: 88, promoted: false },
            }),
          );
          return;
        }
        if (req.url === '/v1/analytics/origin-buckets' && req.method === 'GET') {
          res.end(
            JSON.stringify({
              ok: true,
              origin_buckets: { motion_lanes: { high_count: 1, mid_count: 2, low_count: 10, total_routed: 13 }, buckets: [] },
            }),
          );
          return;
        }
        if (req.url === '/v1/analytics/revival-radar' && req.method === 'GET') {
          res.end(JSON.stringify({ ok: true, revival_radar: { total_revivable_deals: 2, items: [] } }));
          return;
        }
        if (req.url === '/v1/reports/evidence-drop' && req.method === 'POST') {
          evidenceBodies.push(JSON.parse(body || '{}'));
          res.end(JSON.stringify({ ok: true, evidence_drop: { zero_pii_verified: true, headline: 'Benchmark', markdown: '# Benchmark' } }));
          return;
        }
        if (req.url === '/v1/gtm/dream' && req.method === 'POST') {
          const payload = JSON.parse(body || '{}');
          res.end(JSON.stringify({ ok: true, applied: Boolean(payload.apply), proposal: { target_path: 'knowledge/workspace/gtm-learnings.md', changed: true } }));
          return;
        }
        if (req.url?.startsWith('/v1/analytics/threading-gaps') && req.method === 'GET') {
          res.end(JSON.stringify({ ok: true, threading_gaps: { single_threaded_count: 1, gaps: [] } }));
          return;
        }
        if (req.url === '/v1/gtm/simulate-journey' && req.method === 'POST') {
          res.statusCode = 201;
          res.end(JSON.stringify({ ok: true, origin_bucket: 'linkedin_post_engager', motion_lane: 'HIGH', promoted: true }));
          return;
        }
        if (req.url === '/v1/gtm/command-sweep' && req.method === 'POST') {
          res.end(JSON.stringify({ ok: true, sweep: { dry_run: true, counts: { revivals_ready_now: 1, single_threaded_deals: 2 }, queued: { total_queued: 0 } } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false }));
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const apiUrl = `http://127.0.0.1:${addr.port}`;
    const dir = mkdtempSync(join(tmpdir(), 'crm-cli-gtm-'));
    const outFile = join(dir, 'gtm-config.json');

    try {
      const expCode = await runCli(['gtm', 'export', '--out', outFile, '--api-url', apiUrl, '--token', 'test_tok']);
      assert.equal(expCode, 0);
      const written = JSON.parse(readFileSync(outFile, 'utf8'));
      assert.equal(written.schema, 'archway.gtm.bundle.v1');

      const driftCode = await runCli(['gtm', 'diff', outFile, '--exit-code', '--api-url', apiUrl, '--token', 'test_tok']);
      assert.equal(driftCode, 1, 'Expected exit code 1 when --exit-code sees drift');

      const appCode = await runCli(['gtm', 'apply', outFile, '--api-url', apiUrl, '--token', 'test_tok']);
      assert.equal(appCode, 0);

      const cleanCode = await runCli(['gtm', 'diff', outFile, '--exit-code', '--api-url', apiUrl, '--token', 'test_tok']);
      assert.equal(cleanCode, 0, 'Expected exit code 0 once zero drift');

      const capCode = await runCli([
        'gtm',
        'capture',
        '--bucket',
        'linkedin_dm',
        '--email',
        'maya@northstar.io',
        '--company',
        'Northstar',
        '--api-url',
        apiUrl,
        '--token',
        'test_tok',
      ]);
      assert.equal(capCode, 0, 'Expected exit code 0 for gtm capture');

      const bucketsCode = await runCli(['gtm', 'buckets', '--api-url', apiUrl, '--token', 'test_tok']);
      assert.equal(bucketsCode, 0, 'Expected exit code 0 for gtm buckets');

      const revivalsCode = await runCli(['gtm', 'revivals', '--api-url', apiUrl, '--token', 'test_tok']);
      assert.equal(revivalsCode, 0, 'Expected exit code 0 for gtm revivals');

      const evidenceCode = await runCli(['gtm', 'evidence', '--quarter', '2026-Q4', '--api-url', apiUrl, '--token', 'test_tok']);
      assert.equal(evidenceCode, 0, 'Expected exit code 0 for gtm evidence');

      const evidenceDefaultCode = await runCli(['gtm', 'evidence', '--api-url', apiUrl, '--token', 'test_tok']);
      assert.equal(evidenceDefaultCode, 0, 'Expected exit code 0 for gtm evidence without --quarter');
      assert.deepEqual(evidenceBodies, [{ quarter: '2026-Q4' }, {}]);

      const dreamCode = await runCli(['gtm', 'dream', '--apply', '--api-url', apiUrl, '--token', 'test_tok']);
      assert.equal(dreamCode, 0, 'Expected exit code 0 for gtm dream');

      const threadingCode = await runCli(['gtm', 'threading', '--api-url', apiUrl, '--token', 'test_tok']);
      assert.equal(threadingCode, 0, 'Expected exit code 0 for gtm threading');

      const simCode = await runCli(['gtm', 'simulate', '--api-url', apiUrl, '--token', 'test_tok']);
      assert.equal(simCode, 0, 'Expected exit code 0 for gtm simulate');

      const sweepCode = await runCli(['gtm', 'sweep', '--dry-run', '--api-url', apiUrl, '--token', 'test_tok']);
      assert.equal(sweepCode, 0, 'Expected exit code 0 for gtm sweep');
    } finally {
      server.closeAllConnections?.();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('archway-crm ask and fs credentials', () => {
  const AGENT_KEY = 'acrm_ag.org_test.fake';
  const PERSON = 'fake_person_token';
  const writes = [
    ['ask', 'who is due today?'],
    ['fs', 'put', 'knowledge/org/note.md', PACK],
    ['fs', 'rm', 'knowledge/org/note.md'],
  ];
  const seen = [];
  let server;
  let apiUrl;

  before(async () => {
    server = createServer((req, res) => {
      seen.push(`${req.method} ${req.headers.authorization}`);
      res.setHeader('content-type', 'application/json').end('{"ok":true}');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    apiUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());

  const run = (args, env) => {
    seen.length = 0;
    const inherited = Object.entries(process.env).filter(([k]) => !/^(ARCHWAY_CRM_|CRM_API_URL$)/.test(k));
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        [CLI, ...args, '--api-url', apiUrl],
        { env: { ...Object.fromEntries(inherited), ...env } },
        (err, _stdout, stderr) => resolve({ code: err?.code ?? 0, stderr }),
      );
    });
  };

  it("writes with the person's token when an agent key is also set", async () => {
    for (const args of writes) {
      const out = await run(args, { ARCHWAY_CRM_AGENT_KEY: AGENT_KEY, ARCHWAY_CRM_TOKEN: PERSON });
      assert.equal(out.code, 0, out.stderr);
      assert.match(seen.join(), new RegExp(`^(POST|PUT|DELETE) Bearer ${PERSON}$`), args.join(' '));
    }
  });

  it('sends nothing and says what to set when it only has an agent key', async () => {
    const only = [
      [[], { ARCHWAY_CRM_AGENT_KEY: AGENT_KEY }],
      [[], { ARCHWAY_CRM_TOKEN: AGENT_KEY }],
      [['--token', AGENT_KEY], {}],
      [[], {}],
    ];
    for (const args of writes) {
      for (const [extra, env] of only) {
        const out = await run([...args, ...extra], env);
        assert.equal(out.code, 2, args.join(' '));
        assert.match(out.stderr, /person's token.*Set ARCHWAY_CRM_TOKEN or pass --token/);
        assert.deepEqual(seen, []);
      }
    }
  });

  it('still reads with the agent key first', async () => {
    for (const args of [['fs', 'ls'], ['fs', 'get', 'knowledge/org/note.md']]) {
      const out = await run(args, { ARCHWAY_CRM_AGENT_KEY: AGENT_KEY, ARCHWAY_CRM_TOKEN: PERSON });
      assert.equal(out.code, 0, out.stderr);
      assert.deepEqual(seen, [`GET Bearer ${AGENT_KEY}`], args.join(' '));
    }
  });
});

describe('CLI portal secret and default local API URL safety', () => {
  it('signs seeded portal tokens with CRM_PORTAL_SIGNING_SECRET ahead of CRM_REPLY_SIGNING_SECRET and honors --portal-secret', () => {
    const portalSecret = 'portal_secret_distinct_from_reply_0123456789abcdef';
    const replySecret = 'reply_secret_different_value_0123456789abcdef0123';
    const flagSecret = 'explicit_cli_flag_secret_value_0123456789abcdef01';

    const fromEnv = resolveSeedPortalSecret({}, {
      CRM_PORTAL_SIGNING_SECRET: portalSecret,
      CRM_REPLY_SIGNING_SECRET: replySecret,
    });
    assert.equal(fromEnv, portalSecret);

    const minted = mintSignedPortalToken('org_demo', fromEnv);
    const verifiedWithPortal = verifySignedPortalToken(minted.rawToken, portalSecret);
    assert.equal(verifiedWithPortal.ok, true);
    if (verifiedWithPortal.ok) {
      assert.equal(verifiedWithPortal.orgId, 'org_demo');
      assert.equal(verifiedWithPortal.tokenSha256, minted.tokenSha256);
    }
    const verifiedWithReply = verifySignedPortalToken(minted.rawToken, replySecret);
    assert.equal(verifiedWithReply.ok, false);

    assert.equal(
      resolveSeedPortalSecret({}, { CRM_REPLY_SIGNING_SECRET: replySecret }),
      replySecret,
    );
    assert.equal(
      resolveSeedPortalSecret({ 'portal-secret': flagSecret }, { CRM_PORTAL_SIGNING_SECRET: portalSecret }),
      flagSecret,
    );
    assert.equal(resolveSeedPortalSecret({}, {}), 'dev_reply_signing_secret_only');
  });

  it('defaults API URL to http://127.0.0.1:4201 across all subcommands and honors ARCHWAY_CRM_API_URL', async () => {
    assert.equal(resolveApiUrl({}, {}), 'http://127.0.0.1:4201');
    assert.equal(
      resolveApiUrl({}, { ARCHWAY_CRM_API_URL: 'http://127.0.0.1:4999/' }),
      'http://127.0.0.1:4999',
    );
    assert.equal(
      resolveApiUrl({}, { CRM_API_URL: 'http://127.0.0.1:4888/' }),
      'http://127.0.0.1:4888',
    );
    assert.equal(
      resolveApiUrl(
        { 'api-url': 'http://127.0.0.1:4777/' },
        { ARCHWAY_CRM_API_URL: 'http://127.0.0.1:4999', CRM_API_URL: 'http://127.0.0.1:4888' },
      ),
      'http://127.0.0.1:4777',
    );

    const hitPaths = [];
    const server = createServer((req, res) => {
      hitPaths.push(`${req.method} ${req.url}`);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/mcp') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }));
        return;
      }
      if (req.url === '/v1/agents/eval') {
        res.end(JSON.stringify({ ok: true, report: { overall_passed: true } }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const apiUrl = `http://127.0.0.1:${server.address().port}`;
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(ARCHWAY_CRM_|CRM_API_URL$)/.test(k)),
    );

    try {
      const subcommands = [
        ['ask', 'open deals'],
        ['fs', 'ls'],
        ['pipelines', 'list'],
        ['gtm', 'buckets'],
        ['eval'],
      ];
      for (const cmdArgs of subcommands) {
        const res = await new Promise((resolve) => {
          execFile(
            process.execPath,
            [CLI, ...cmdArgs],
            { env: { ...baseEnv, ARCHWAY_CRM_API_URL: apiUrl, ARCHWAY_CRM_TOKEN: 'local_tok' } },
            (err, _stdout, stderr) => resolve({ code: err?.code ?? 0, stderr }),
          );
        });
        assert.equal(res.code, 0, `${cmdArgs.join(' ')} failed: ${res.stderr}`);
      }

      const mcpOut = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [CLI, 'mcp-stdio'], {
          env: { ...baseEnv, ARCHWAY_CRM_API_URL: apiUrl, ARCHWAY_CRM_TOKEN: 'local_tok' },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d.toString(); });
        child.stderr.on('data', (d) => { stderr += d.toString(); });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
        child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
      });
      assert.equal(mcpOut.code, 0, mcpOut.stderr);
      assert.match(mcpOut.stdout, /"tools":\[\]/);

      assert.deepEqual(hitPaths, [
        'POST /v1/agent/ask',
        'GET /v1/filesystem',
        'GET /v1/pipelines',
        'GET /v1/analytics/origin-buckets',
        'POST /v1/agents/eval',
        'POST /v1/mcp',
      ]);
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });

  it('advertises and accepts apollo as an import source and validates --pipeline in CLI help and args', async () => {
    const helpOut = JSON.parse(execFileSync(process.execPath, [CLI, 'help'], { encoding: 'utf8' }));
    const importCmd = helpOut.commands.find((c) => c.startsWith('import '));
    assert.ok(importCmd && importCmd.includes('apollo'), `Expected apollo in CLI help: ${importCmd}`);
    assert.ok(importCmd && importCmd.includes('--pipeline <slug>'), `Expected --pipeline in CLI help: ${importCmd}`);

    const res = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [CLI, 'import', '--source', 'apollo'],
        { env: { PATH: process.env.PATH } },
        (err, _stdout, stderr) => resolve({ code: err?.code ?? 0, stderr }),
      );
    });
    assert.equal(res.code, 2);
    assert.match(res.stderr, /salesforce\|hubspot\|folk\|attio\|apollo/);
    assert.match(res.stderr, /--pipeline <slug>/);

    const badPip = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [CLI, 'import', '--source', 'hubspot', '--database-url', 'postgresql://unused', '--pipeline', 'Bad-Slug!'],
        { env: { PATH: process.env.PATH } },
        (err, _stdout, stderr) => resolve({ code: err?.code ?? 0, stderr }),
      );
    });
    assert.equal(badPip.code, 2);
    assert.match(badPip.stderr, /Invalid --pipeline slug/);

    const emptyPip = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [CLI, 'import', '--source', 'hubspot', '--database-url', 'postgresql://unused', '--pipeline'],
        { env: { PATH: process.env.PATH } },
        (err, _stdout, stderr) => resolve({ code: err?.code ?? 0, stderr }),
      );
    });
    assert.equal(emptyPip.code, 2);
    assert.match(emptyPip.stderr, /Invalid --pipeline slug/);
  });

  it('mcp-stdio forwards notifications without emitting stdout bytes and returns ping/tools responses cleanly', async () => {
    const receivedMethods = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const rpc = JSON.parse(body);
        if (rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
          res.statusCode = 400;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }));
          return;
        }
        receivedMethods.push(rpc.method);
        if (!Object.prototype.hasOwnProperty.call(rpc, 'id') || rpc.id === undefined) {
          res.statusCode = 202;
          res.end();
          return;
        }
        res.setHeader('content-type', 'application/json');
        if (rpc.method === 'ping') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} }));
          return;
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { ok: true } }));
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const apiUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      // 1. Notification-only session MUST emit 0 bytes on stdout.
      const notifOnly = await new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [CLI, 'mcp-stdio', '--api-url', apiUrl, '--token', 'test_tok'],
          { env: { PATH: process.env.PATH } },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
          stdout += d.toString();
        });
        child.stderr.on('data', (d) => {
          stderr += d.toString();
        });
        child.on('close', (code) => resolve({ code, stdout, stderr }));
        child.stdin.end(
          `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n` +
            `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })}\n`,
        );
      });
      assert.equal(notifOnly.code, 0, notifOnly.stderr);
      assert.equal(notifOnly.stdout, '', 'notifications MUST emit 0 stdout bytes');

      // 2. Mixed notification + ping session emits ONLY the ping JSON-RPC response line.
      const mixed = await new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [CLI, 'mcp-stdio', '--api-url', apiUrl, '--token', 'test_tok'],
          { env: { PATH: process.env.PATH } },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
          stdout += d.toString();
        });
        child.stderr.on('data', (d) => {
          stderr += d.toString();
        });
        child.on('close', (code) => resolve({ code, stdout, stderr }));
        child.stdin.end(
          `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n` +
            `${JSON.stringify({ jsonrpc: '2.0', id: 'p-1', method: 'ping' })}\n`,
        );
      });
      assert.equal(mixed.code, 0, mixed.stderr);
      const lines = mixed.stdout.trim().split('\n');
      assert.equal(lines.length, 1);
      assert.deepEqual(JSON.parse(lines[0]), { jsonrpc: '2.0', id: 'p-1', result: {} });

      // 3. Malformed empty JSON object {} MUST NOT be swallowed as a notification.
      const invalidReq = await new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [CLI, 'mcp-stdio', '--api-url', apiUrl, '--token', 'test_tok'],
          { env: { PATH: process.env.PATH } },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
          stdout += d.toString();
        });
        child.stderr.on('data', (d) => {
          stderr += d.toString();
        });
        child.on('close', (code) => resolve({ code, stdout, stderr }));
        child.stdin.end('{}\n');
      });
      assert.equal(invalidReq.code, 0, invalidReq.stderr);
      assert.equal(JSON.parse(invalidReq.stdout.trim()).error.code, -32600);

      assert.deepEqual(receivedMethods, [
        'notifications/initialized',
        'notifications/cancelled',
        'notifications/initialized',
        'ping',
      ]);
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });
});
