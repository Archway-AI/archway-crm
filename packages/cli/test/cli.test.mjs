import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { runCli } from '../dist/index.js';

const CLI = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const PACK = fileURLToPath(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url));

describe('@archwayai/crm-cli', () => {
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
