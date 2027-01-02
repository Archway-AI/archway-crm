import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  formatDoctorPretty,
  generateMcpClientConfig,
  resolveApiUrl,
  runCliDoctorCommand,
  runCliMcpConfigCommand,
  runDoctorChecks,
} from '../dist/index.js';

const CLI = fileURLToPath(new URL('../dist/index.js', import.meta.url));

function makeMockPool(responses) {
  let ended = false;
  return {
    get ended() {
      return ended;
    },
    query: async (sql) => {
      for (const [pattern, result] of responses) {
        if (sql.includes(pattern)) {
          if (result instanceof Error) throw result;
          return { rows: result };
        }
      }
      return { rows: [] };
    },
    end: async () => {
      ended = true;
    },
  };
}

describe('@archwayai/crm-cli doctor & mcp-config', () => {
  it('doctor passes all checks (Node, WASM, live HTTP API, PG18, NOSUPERUSER NOBYPASSRLS, migrations) and exits 0', async (t) => {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/healthz') {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/v1/openapi.json') {
        res.end(
          JSON.stringify({
            openapi: '3.1.0',
            paths: { '/v1/today': {}, '/v1/mcp': {}, '/v1/subscriptions': {} },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const { port } = server.address();
    const apiUrl = `http://127.0.0.1:${port}`;

    const pool = makeMockPool([
      ['server_version_num', [{ server_version_num: '180007' }]],
      ['pg_roles', [{ role_name: 'crm_app', rolsuper: false, rolbypassrls: false }]],
      ['crm_schema_migrations', [{ count: 40 }]],
    ]);

    const outLines = [];
    const exitCode = await runCliDoctorCommand(
      { 'api-url': apiUrl, 'database-url': 'postgres://crm_app:pw@127.0.0.1:5441/crm', format: 'json' },
      {
        nodeVersion: '24.3.0',
        inspectWasmImpl: async () => ({
          status: 'fresh',
          wasmOut: '/repo/packages/kernel-wasm/dist/crm_kernel.wasm',
          wasmMtimeMs: Date.now(),
          latestInputMtimeMs: Date.now() - 1000,
        }),
        createPoolImpl: () => pool,
        resolveApiUrl,
        log: (line) => outLines.push(line),
      },
    );

    assert.equal(exitCode, 0);
    assert.equal(pool.ended, true);
    const report = JSON.parse(outLines.join('\n'));
    assert.equal(report.ok, true);
    assert.equal(report.summary.fail, 0);
    assert.equal(report.summary.pass, 6);
    assert.ok(report.checks.some((c) => c.id === 'api_health' && c.detail.includes('3 OpenAPI paths')));
    assert.ok(report.checks.some((c) => c.id === 'postgres_rls_role' && c.detail.includes('NOSUPERUSER NOBYPASSRLS')));
    assert.ok(report.checks.some((c) => c.id === 'postgres_migrations' && c.detail.includes('40 applied migrations')));

    const pretty = formatDoctorPretty(report);
    assert.match(pretty, /\[PASS\]/);
    assert.match(pretty, /Summary: 6 pass, 0 warn, 0 fail/);
  });

  it('doctor fails with actionable remediation when Node < 24, WASM missing, API unreachable, or PG role has BYPASSRLS', async () => {
    const pool = makeMockPool([
      ['server_version_num', [{ server_version_num: '170002' }]],
      ['pg_roles', [{ role_name: 'postgres', rolsuper: true, rolbypassrls: true }]],
      ['crm_schema_migrations', new Error('relation "public.crm_schema_migrations" does not exist')],
    ]);

    const report = await runDoctorChecks(
      { 'api-url': 'http://127.0.0.1:1', 'database-url': 'postgres://postgres:pw@127.0.0.1:5441/crm' },
      {
        nodeVersion: '20.11.0',
        inspectWasmImpl: async () => ({
          status: 'missing',
          wasmOut: '/repo/packages/kernel-wasm/dist/crm_kernel.wasm',
          wasmMtimeMs: null,
          latestInputMtimeMs: 1000,
        }),
        fetchImpl: async () => {
          throw new Error('ECONNREFUSED');
        },
        createPoolImpl: () => pool,
        resolveApiUrl,
      },
    );

    assert.equal(report.ok, false);
    assert.equal(report.status, 'fail');
    assert.equal(report.summary.fail, 6);
    for (const check of report.checks) {
      assert.equal(check.status, 'fail', check.id);
      assert.ok(check.remediation && check.remediation.length > 10, `${check.id} needs remediation`);
    }

    const pretty = formatDoctorPretty(report);
    assert.match(pretty, /\[FAIL\]/);
    assert.match(pretty, /NOSUPERUSER NOBYPASSRLS/);
    assert.match(pretty, /pnpm run wasm:build/);
  });

  it('mcp-config renders valid paste-ready configs for claude, cursor, codex, and http with placeholder default token', () => {
    const claudeJson = JSON.parse(
      generateMcpClientConfig({
        client: 'claude',
        apiUrl: 'http://127.0.0.1:4201/',
        token: '${ARCHWAY_CRM_TOKEN}',
      }),
    );
    assert.equal(claudeJson.mcpServers['archway-crm'].command, 'archway-crm');
    assert.deepEqual(claudeJson.mcpServers['archway-crm'].args, ['mcp-stdio', '--api-url', 'http://127.0.0.1:4201']);
    assert.equal(claudeJson.mcpServers['archway-crm'].env.ARCHWAY_CRM_TOKEN, '${ARCHWAY_CRM_TOKEN}');

    const cursorHttp = JSON.parse(
      generateMcpClientConfig({
        client: 'cursor',
        apiUrl: 'https://crm.acme.test',
        token: 'acrm_ag.org_1.deadbeef',
        transport: 'http',
        orgId: 'org_1',
      }),
    );
    assert.equal(cursorHttp.mcpServers['archway-crm'].url, 'https://crm.acme.test/v1/mcp');
    assert.equal(
      cursorHttp.mcpServers['archway-crm'].headers.Authorization,
      'Bearer acrm_ag.org_1.deadbeef',
    );
    assert.equal(cursorHttp.mcpServers['archway-crm'].headers['X-Archway-Org-Id'], 'org_1');

    const codexToml = generateMcpClientConfig({
      client: 'codex',
      apiUrl: 'http://127.0.0.1:4201',
      token: '${ARCHWAY_CRM_TOKEN}',
      orgId: 'org_demo',
    });
    assert.match(codexToml, /\[mcp_servers\.archway_crm\]/);
    assert.match(codexToml, /command = "archway-crm"/);
    assert.match(codexToml, /"--org", "org_demo"/);
    assert.match(codexToml, /ARCHWAY_CRM_TOKEN = "\$\{ARCHWAY_CRM_TOKEN\}"/);

    const httpJson = JSON.parse(
      generateMcpClientConfig({
        client: 'http',
        apiUrl: 'http://127.0.0.1:4201',
        token: '${ARCHWAY_CRM_TOKEN}',
      }),
    );
    assert.equal(httpJson.endpoint, 'http://127.0.0.1:4201/v1/mcp');
    assert.equal(httpJson.protocolVersion, '2025-06-18');
    assert.equal(httpJson.headers.Authorization, 'Bearer ${ARCHWAY_CRM_TOKEN}');
  });

  it('mcp-config rejects invalid client via exit 2 and runs cleanly through the compiled CLI binary', () => {
    const errors = [];
    const badCode = runCliMcpConfigCommand(
      { client: 'unknown_ide' },
      { resolveApiUrl, error: (line) => errors.push(line), log: () => {} },
    );
    assert.equal(badCode, 2);
    assert.match(errors[0], /Usage: archway-crm mcp-config/);

    const stdout = execFileSync(
      process.execPath,
      [CLI, 'mcp-config', '--client', 'claude', '--api-url', 'http://127.0.0.1:4201'],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.mcpServers['archway-crm'].env.ARCHWAY_CRM_TOKEN, '${ARCHWAY_CRM_TOKEN}');

    const helpJson = JSON.parse(execFileSync(process.execPath, [CLI, 'help'], { encoding: 'utf8' }));
    assert.ok(helpJson.commands.some((c) => c.startsWith('doctor ')));
    assert.ok(helpJson.commands.some((c) => c.startsWith('mcp-config ')));
  });
});
