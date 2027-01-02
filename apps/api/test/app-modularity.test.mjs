import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import * as appModule from '../dist/app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(API_DIR, '../..');
const SRC_ROOT = path.join(API_DIR, 'src');

const MAX_APP_TS_LINES = 1_500;
const EXPECTED_OPENAPI_PATHS = 339;
const EXPECTED_MCP_TOOLS = 104;
const EXPECTED_REGISTERED_ROUTES = 414;

function loadApiSourceProgram() {
  const tsconfigPath = path.join(API_DIR, 'tsconfig.json');
  const readRes = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  assert.equal(readRes.error, undefined, `Failed to read apps/api/tsconfig.json: ${readRes.error?.messageText}`);
  const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, API_DIR);
  assert.equal(parsed.errors.length, 0, `tsconfig parse errors: ${parsed.errors.map((e) => e.messageText).join('; ')}`);
  return ts.createProgram(parsed.fileNames, parsed.options);
}

function buildImportGraph(program) {
  const graph = new Map();
  let appTsLineCount = -1;
  const appFilePath = path.join(SRC_ROOT, 'app.ts');

  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    const absPath = path.resolve(sf.fileName);
    if (!absPath.startsWith(SRC_ROOT + path.sep)) continue;

    const relPath = path.relative(SRC_ROOT, absPath).split(path.sep).join('/');
    if (absPath === appFilePath) {
      const endPos = sf.getLineAndCharacterOfPosition(sf.end);
      appTsLineCount = sf.text.endsWith('\n') ? endPos.line : endPos.line + 1;
    }

    const deps = new Set();
    const recordRelativeSpec = (spec) => {
      if (!spec.startsWith('.')) return;
      const base = path.resolve(path.dirname(absPath), spec.replace(/\.[cm]?js$/, '.ts'));
      const candidates = [base, base.replace(/\.ts$/, '/index.ts')];
      for (const candidate of candidates) {
        if (program.getSourceFile(candidate)) {
          deps.add(path.relative(SRC_ROOT, candidate).split(path.sep).join('/'));
          break;
        }
      }
    };

    const visit = (node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        recordRelativeSpec(node.moduleSpecifier.text);
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        recordRelativeSpec(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    graph.set(relPath, [...deps].sort());
  }

  return { graph, appTsLineCount };
}

function findImportCycles(graph) {
  // 0 = unvisited, 1 = visiting (on active DFS stack), 2 = visited
  const state = new Map();
  const stack = [];
  const cycles = [];

  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const st = state.get(next) ?? 0;
      if (st === 1) {
        const cycleStart = stack.indexOf(next);
        cycles.push([...stack.slice(cycleStart), next]);
      } else if (st === 0) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const node of [...graph.keys()].sort()) {
    if ((state.get(node) ?? 0) === 0) dfs(node);
  }
  return cycles;
}

function createNoopTestApp(token) {
  const client = {
    query: async () => ({ rows: [], rowCount: 0 }),
    release: () => {},
  };
  const pool = {
    connect: async () => client,
    query: async () => ({ rows: [], rowCount: 0 }),
  };
  const repo = new Proxy(
    { pool },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        return async () => [];
      },
    },
  );
  return appModule.createCrmApp({
    repo,
    mail: new SandboxMailTransport(),
    mailFrom: 'quotes@archway.example',
    replySigningSecret: 'modularity_reply_signing_secret_32_bytes_min',
    portalSigningSecret: 'modularity_portal_signing_secret_32_bytes_min',
    auth: { standaloneToken: token, defaultOrgId: 'org_modularity' },
  });
}

describe('Wave 13B-2: apps/api/src/app.ts modular decomposition invariants', () => {
  it(`keeps apps/api/src/app.ts <= ${MAX_APP_TS_LINES} lines and synced with RELEASE-EVIDENCE.json`, () => {
    const program = loadApiSourceProgram();
    const { appTsLineCount } = buildImportGraph(program);
    assert.ok(appTsLineCount > 0, 'Expected apps/api/src/app.ts to be included in TypeScript program');
    assert.ok(
      appTsLineCount <= MAX_APP_TS_LINES,
      `Expected apps/api/src/app.ts <= ${MAX_APP_TS_LINES} lines, got ${appTsLineCount}`,
    );

    const evidence = JSON.parse(readFileSync(path.join(REPO_ROOT, 'docs/RELEASE-EVIDENCE.json'), 'utf8'));
    assert.equal(
      evidence?.module_lines?.['app.ts'],
      appTsLineCount,
      'docs/RELEASE-EVIDENCE.json module_lines["app.ts"] must match live apps/api/src/app.ts line count',
    );
  });

  it('has zero circular imports across all TypeScript files in apps/api/src/', () => {
    const program = loadApiSourceProgram();
    const { graph } = buildImportGraph(program);

    const expectedModules = [
      'app.ts',
      'app-context.ts',
      'middleware/auth-and-idempotency.ts',
      'services/workspace-helpers.ts',
      'services/mailbox-sync.ts',
      'services/grounded-ask.ts',
      'services/mcp-runtime.ts',
      'routes/records.ts',
      'routes/quotes-and-deal-room.ts',
      'routes/portals-and-workspace.ts',
      'routes/mailboxes-and-inbox.ts',
      'routes/gtm.ts',
      'routes/revenue-and-analytics.ts',
      'routes/agent-and-governance.ts',
    ];
    for (const rel of expectedModules) {
      assert.ok(graph.has(rel), `Expected modular file apps/api/src/${rel} in TypeScript program`);
    }

    const cycles = findImportCycles(graph);
    assert.deepEqual(
      cycles,
      [],
      `Expected 0 import cycles in apps/api/src/, found: ${cycles.map((c) => c.join(' -> ')).join('; ')}`,
    );
  });

  it('preserves exact public exports, route table precedence, 339 OpenAPI paths, and 104 MCP tools', async () => {
    assert.deepEqual(Object.keys(appModule).sort(), ['createCrmApp']);

    const token = 'tok_modularity_contract_secret_32_bytes_min';
    const created = createNoopTestApp(token);
    assert.deepEqual(Object.keys(created).sort(), ['app', 'drainBuyerEffectOutbox', 'events']);

    const routes = created.app.routes.map((r) => `${r.method} ${r.path}`);
    assert.equal(
      routes.length,
      EXPECTED_REGISTERED_ROUTES,
      `Expected ${EXPECTED_REGISTERED_ROUTES} registered Hono routes/middlewares, got ${routes.length}`,
    );

    // Every non-middleware (method !== ALL) route must be unique (no duplicate route shadowing)
    const nonMiddleware = routes.filter((r) => !r.startsWith('ALL '));
    const uniqueNonMiddleware = new Set(nonMiddleware);
    assert.equal(
      uniqueNonMiddleware.size,
      nonMiddleware.length,
      'Duplicate non-middleware routes detected on createCrmApp()',
    );

    // Verify critical middleware & overlapping path precedence
    const idxOf = (key) => {
      const idx = routes.indexOf(key);
      assert.ok(idx >= 0, `Missing expected route '${key}'`);
      return idx;
    };
    const v1AuthIdx = idxOf('ALL /v1/*');
    assert.ok(idxOf('GET /healthz') < v1AuthIdx, '/healthz must precede /v1/* auth middleware');
    assert.ok(idxOf('GET /readyz') < v1AuthIdx, '/readyz must precede /v1/* auth middleware');
    assert.ok(idxOf('GET /v1/openapi.json') < v1AuthIdx, '/v1/openapi.json must precede /v1/* auth middleware');
    assert.ok(idxOf('GET /v1/agent-card.json') < v1AuthIdx, '/v1/agent-card.json must precede /v1/* auth middleware');
    assert.ok(idxOf('GET /v1/docs') < v1AuthIdx, '/v1/docs must precede /v1/* auth middleware');
    assert.ok(
      idxOf('GET /v1/warrants/pending') < idxOf('GET /v1/warrants/:actionId'),
      '/v1/warrants/pending must precede /v1/warrants/:actionId',
    );
    assert.ok(
      idxOf('GET /v1/pipelines/board') < idxOf('GET /v1/pipelines/:slug'),
      '/v1/pipelines/board must precede /v1/pipelines/:slug',
    );
    assert.ok(
      idxOf('POST /v1/webhooks/:id/test') < idxOf('POST /v1/webhooks/transcripts/:provider'),
      'POST /v1/webhooks/:id/test must precede POST /v1/webhooks/transcripts/:provider',
    );
    assert.ok(
      idxOf('GET /v1/filesystem') < idxOf('GET /v1/filesystem/*'),
      '/v1/filesystem must precede /v1/filesystem/*',
    );
    assert.equal(routes[routes.length - 1], 'POST /v1/mcp', 'POST /v1/mcp must remain the final registered route');

    // Representative routes from each extracted domain module + Wave 12/v24/v25 registrars
    for (const expectedRoute of [
      'POST /v1/objects/:slug/query',
      'POST /v1/objects/:slug/merge',
      'POST /v1/deals/:dealId/quotes',
      'GET /v1/public/quotes/:token',
      'GET /v1/today',
      'POST /v1/public/bookings/:token',
      'POST /v1/mailboxes/:id/sync',
      'POST /v1/mailboxes/:id/send',
      'POST /v1/gtm/capture',
      'POST /v1/gtm/command-sweep',
      'GET /v1/analytics/revenue',
      'GET /v1/reports/bootstrap',
      'POST /v1/agent-proposals/:id/decide',
      'POST /v1/agent/ask',
      'GET /v1/ops/delivery-health',
      'GET /v1/subscriptions',
      'GET /v1/records/merges',
    ]) {
      idxOf(expectedRoute);
    }

    // OpenAPI contract: 337 paths
    const openapiRes = await created.app.request('http://local/v1/openapi.json');
    assert.equal(openapiRes.status, 200);
    const openapiJson = await openapiRes.json();
    assert.equal(
      Object.keys(openapiJson.paths ?? {}).length,
      EXPECTED_OPENAPI_PATHS,
      `Expected ${EXPECTED_OPENAPI_PATHS} OpenAPI paths`,
    );

    // MCP contract: 104 tools
    const mcpRes = await created.app.request('http://local/v1/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpJson = await mcpRes.json();
    assert.equal(
      mcpJson?.result?.tools?.length,
      EXPECTED_MCP_TOOLS,
      `Expected ${EXPECTED_MCP_TOOLS} MCP tools from tools/list`,
    );
  });
});
