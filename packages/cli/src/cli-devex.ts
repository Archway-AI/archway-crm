import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCrmPool } from '@archwayai/crm-db';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckResult {
  id: string;
  label: string;
  status: DoctorCheckStatus;
  detail: string;
  remediation?: string;
}

export interface DoctorReport {
  ok: boolean;
  status: DoctorCheckStatus;
  summary: { pass: number; warn: number; fail: number };
  checks: DoctorCheckResult[];
}

export interface WasmInspectionResult {
  status: 'fresh' | 'stale' | 'missing';
  wasmOut: string;
  wasmMtimeMs: number | null;
  latestInputMtimeMs: number;
}

export interface DoctorQueryPool {
  query: (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }>;
  end: () => Promise<void>;
}

export interface DoctorDependencies {
  nodeVersion?: string;
  rootDir?: string;
  fetchImpl?: typeof fetch;
  inspectWasmImpl?: (opts: { rootDir?: string }) => Promise<WasmInspectionResult>;
  createPoolImpl?: (connectionString: string) => DoctorQueryPool;
  env?: NodeJS.ProcessEnv;
  resolveApiUrl: (flags: Record<string, string | boolean>, env?: NodeJS.ProcessEnv) => string;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

export type McpConfigClient = 'claude' | 'cursor' | 'codex' | 'http';
export type McpConfigTransport = 'stdio' | 'http';

export interface McpConfigDependencies {
  resolveApiUrl: (flags: Record<string, string | boolean>, env?: NodeJS.ProcessEnv) => string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MIN_NODE_MAJOR = 24;
const VALID_CLIENTS = new Set<McpConfigClient>(['claude', 'cursor', 'codex', 'http']);

async function defaultInspectWasm(opts: { rootDir?: string } = {}): Promise<WasmInspectionResult> {
  const rootDir = opts.rootDir ?? DEFAULT_REPO_ROOT;
  const wasmOut = path.resolve(rootDir, 'packages', 'kernel-wasm', 'dist', 'crm_kernel.wasm');
  const buildScript = path.resolve(rootDir, 'packages', 'kernel-wasm', 'scripts', 'build.mjs');
  if (existsSync(buildScript)) {
    const mod = (await import(pathToFileURL(buildScript).href)) as {
      inspectWasmArtifact?: (arg: { rootDir: string; wasmOut: string }) => WasmInspectionResult;
    };
    if (typeof mod.inspectWasmArtifact === 'function') {
      return mod.inspectWasmArtifact({ rootDir, wasmOut });
    }
  }
  if (!existsSync(wasmOut)) {
    return { status: 'missing', wasmOut, wasmMtimeMs: null, latestInputMtimeMs: 0 };
  }
  const st = statSync(wasmOut);
  if (!st.isFile() || st.size === 0) {
    return { status: 'missing', wasmOut, wasmMtimeMs: null, latestInputMtimeMs: 0 };
  }
  return { status: 'fresh', wasmOut, wasmMtimeMs: st.mtimeMs, latestInputMtimeMs: 0 };
}

function parseNodeMajor(raw: string): number {
  const match = /^v?(\d+)/.exec(raw.trim());
  return match ? Number(match[1]) : 0;
}

export async function runDoctorChecks(
  flags: Record<string, string | boolean>,
  deps: DoctorDependencies,
): Promise<DoctorReport> {
  const env = deps.env ?? process.env;
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const rootDir = deps.rootDir ?? DEFAULT_REPO_ROOT;
  const fetchFn = deps.fetchImpl ?? fetch;
  const inspectWasm = deps.inspectWasmImpl ?? defaultInspectWasm;
  const createPool =
    deps.createPoolImpl ?? ((url: string) => createCrmPool(url) as unknown as DoctorQueryPool);

  const checks: DoctorCheckResult[] = [];

  // 1. Node.js runtime version (>= 24)
  const nodeMajor = parseNodeMajor(nodeVersion);
  if (nodeMajor >= MIN_NODE_MAJOR) {
    checks.push({
      id: 'node_version',
      label: 'Node.js runtime',
      status: 'pass',
      detail: `v${nodeVersion.replace(/^v/, '')} (>= ${MIN_NODE_MAJOR})`,
    });
  } else {
    checks.push({
      id: 'node_version',
      label: 'Node.js runtime',
      status: 'fail',
      detail: `v${nodeVersion.replace(/^v/, '')} (requires >= ${MIN_NODE_MAJOR})`,
      remediation: 'Install Node.js 24+ (for example: nvm install 24 && nvm use 24).',
    });
  }

  // 2. Rust/WASM crm_kernel.wasm presence & freshness
  try {
    const wasm = await inspectWasm({ rootDir });
    if (wasm.status === 'fresh') {
      checks.push({
        id: 'kernel_wasm',
        label: 'Rust/WASM kernel',
        status: 'pass',
        detail: `fresh (${path.basename(wasm.wasmOut)})`,
      });
    } else if (wasm.status === 'stale') {
      checks.push({
        id: 'kernel_wasm',
        label: 'Rust/WASM kernel',
        status: 'warn',
        detail: `stale compared to crates/crm-kernel sources (${wasm.wasmOut})`,
        remediation: 'Rebuild with: pnpm run wasm:build (or CRM_WASM_PREBUILT=1 pnpm run wasm:build).',
      });
    } else {
      checks.push({
        id: 'kernel_wasm',
        label: 'Rust/WASM kernel',
        status: 'fail',
        detail: `missing (${wasm.wasmOut})`,
        remediation: 'Build with: pnpm run wasm:build (requires cargo or Docker, or set CRM_WASM_PREBUILT=1 with CRM_WASM_SHA256).',
      });
    }
  } catch (err) {
    checks.push({
      id: 'kernel_wasm',
      label: 'Rust/WASM kernel',
      status: 'fail',
      detail: err instanceof Error ? err.message : String(err),
      remediation: 'Build with: pnpm run wasm:build',
    });
  }

  // 3. Control plane API reachability (/healthz + /v1/openapi.json)
  const apiUrl = deps.resolveApiUrl(flags, env);
  try {
    const healthRes = await fetchFn(`${apiUrl}/healthz`, { method: 'GET' });
    if (!healthRes.ok) {
      checks.push({
        id: 'api_health',
        label: 'API reachability',
        status: 'fail',
        detail: `${apiUrl}/healthz returned HTTP ${healthRes.status}`,
        remediation: 'Inspect API logs and start with: pnpm run dev:api (or ./deploy/single-host/up.sh).',
      });
    } else {
      const oaRes = await fetchFn(`${apiUrl}/v1/openapi.json`, { method: 'GET' });
      if (!oaRes.ok) {
        checks.push({
          id: 'api_health',
          label: 'API reachability',
          status: 'warn',
          detail: `${apiUrl}/healthz OK, but /v1/openapi.json returned HTTP ${oaRes.status}`,
          remediation: 'Verify the API server version and OpenAPI route configuration.',
        });
      } else {
        const spec = (await oaRes.json()) as { paths?: Record<string, unknown> };
        const pathCount = spec?.paths && typeof spec.paths === 'object' ? Object.keys(spec.paths).length : 0;
        checks.push({
          id: 'api_health',
          label: 'API reachability',
          status: 'pass',
          detail: `${apiUrl} healthy (${pathCount} OpenAPI paths)`,
        });
      }
    }
  } catch (err) {
    checks.push({
      id: 'api_health',
      label: 'API reachability',
      status: 'fail',
      detail: `Cannot reach ${apiUrl}/healthz (${err instanceof Error ? err.message : String(err)})`,
      remediation: 'Start local services with: pnpm run setup && pnpm run dev (or pass --api-url <url>).',
    });
  }

  // 4. PostgreSQL 18 connectivity, NOSUPERUSER NOBYPASSRLS role safety, and migrations count
  const dbUrl =
    (typeof flags['database-url'] === 'string' && flags['database-url'].trim()) ||
    env.DATABASE_URL?.trim() ||
    '';

  if (!dbUrl) {
    checks.push({
      id: 'postgres',
      label: 'PostgreSQL 18',
      status: 'warn',
      detail: 'Skipped (DATABASE_URL / --database-url not set)',
      remediation: 'Pass --database-url <url> or export DATABASE_URL (generated by pnpm run setup).',
    });
  } else {
    const pool = createPool(dbUrl);
    try {
      const verRes = await pool.query('SHOW server_version_num');
      const verNum = Number(verRes.rows[0]?.server_version_num ?? 0);
      const pgMajor = Math.floor(verNum / 10000);
      if (pgMajor >= 18) {
        checks.push({
          id: 'postgres_version',
          label: 'PostgreSQL 18',
          status: 'pass',
          detail: `Connected (PostgreSQL ${pgMajor}, server_version_num=${verNum})`,
        });
      } else {
        checks.push({
          id: 'postgres_version',
          label: 'PostgreSQL 18',
          status: 'fail',
          detail: `Connected to PostgreSQL ${pgMajor || 'unknown'} (requires PostgreSQL 18+)`,
          remediation: 'Run PostgreSQL 18 via: docker compose up -d postgres',
        });
      }

      const roleRes = await pool.query(
        'SELECT current_user AS role_name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
      );
      const roleRow = roleRes.rows[0];
      const roleName = String(roleRow?.role_name ?? 'unknown');
      const isSuper = Boolean(roleRow?.rolsuper);
      const bypassesRls = Boolean(roleRow?.rolbypassrls);
      if (!isSuper && !bypassesRls) {
        checks.push({
          id: 'postgres_rls_role',
          label: 'RLS role safety',
          status: 'pass',
          detail: `Role '${roleName}' is NOSUPERUSER NOBYPASSRLS`,
        });
      } else {
        checks.push({
          id: 'postgres_rls_role',
          label: 'RLS role safety',
          status: 'fail',
          detail: `Role '${roleName}' has privileged flags (rolsuper=${isSuper}, rolbypassrls=${bypassesRls})`,
          remediation:
            'Connect runtime DATABASE_URL as least-privilege crm_app (NOSUPERUSER NOBYPASSRLS). Run: archway-crm migrate --database-url <adminUrl> --app-password <secret>',
        });
      }

      try {
        const migRes = await pool.query(
          'SELECT count(*)::int AS count FROM public.crm_schema_migrations',
        );
        const count = Number(migRes.rows[0]?.count ?? 0);
        if (count > 0) {
          checks.push({
            id: 'postgres_migrations',
            label: 'Schema migrations',
            status: 'pass',
            detail: `${count} applied migrations in public.crm_schema_migrations`,
          });
        } else {
          checks.push({
            id: 'postgres_migrations',
            label: 'Schema migrations',
            status: 'fail',
            detail: '0 applied migrations in public.crm_schema_migrations',
            remediation:
              'Run: archway-crm migrate --database-url "$POSTGRES_ADMIN_URL" --app-password "$CRM_APP_PASSWORD"',
          });
        }
      } catch (migErr) {
        checks.push({
          id: 'postgres_migrations',
          label: 'Schema migrations',
          status: 'fail',
          detail: `public.crm_schema_migrations unavailable (${migErr instanceof Error ? migErr.message : String(migErr)})`,
          remediation:
            'Run: archway-crm migrate --database-url "$POSTGRES_ADMIN_URL" --app-password "$CRM_APP_PASSWORD"',
        });
      }
    } catch (pgErr) {
      checks.push({
        id: 'postgres_version',
        label: 'PostgreSQL 18',
        status: 'fail',
        detail: `Database connection failed (${pgErr instanceof Error ? pgErr.message : String(pgErr)})`,
        remediation: 'Start PostgreSQL 18 with: docker compose up -d postgres (and verify DATABASE_URL).',
      });
    } finally {
      await pool.end().catch(() => {});
    }
  }

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };
  const status: DoctorCheckStatus =
    summary.fail > 0 ? 'fail' : summary.warn > 0 ? 'warn' : 'pass';

  return {
    ok: summary.fail === 0,
    status,
    summary,
    checks,
  };
}

export function formatDoctorPretty(report: DoctorReport): string {
  const lines: string[] = [
    'Archway CRM Doctor',
    '==================',
  ];
  const labelWidth = Math.max(...report.checks.map((c) => c.label.length), 16);
  for (const check of report.checks) {
    const tag = check.status.toUpperCase().padEnd(4, ' ');
    lines.push(`[${tag}] ${check.label.padEnd(labelWidth, ' ')}  ${check.detail}`);
    if (check.remediation && check.status !== 'pass') {
      lines.push(`       Fix: ${check.remediation}`);
    }
  }
  lines.push('');
  lines.push(
    `Summary: ${report.summary.pass} pass, ${report.summary.warn} warn, ${report.summary.fail} fail`,
  );
  return lines.join('\n');
}

export async function runCliDoctorCommand(
  flags: Record<string, string | boolean>,
  deps: DoctorDependencies,
): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const error = deps.error ?? ((line: string) => console.error(line));
  const rawFormat = typeof flags.format === 'string' ? flags.format.trim().toLowerCase() : 'pretty';
  if (rawFormat !== 'pretty' && rawFormat !== 'json') {
    error(`Invalid --format "${rawFormat}" for doctor (expected pretty or json)`);
    return 2;
  }

  const report = await runDoctorChecks(flags, deps);
  if (rawFormat === 'json') {
    log(JSON.stringify(report, null, 2));
  } else {
    log(formatDoctorPretty(report));
  }
  return report.ok ? 0 : 1;
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function generateMcpClientConfig(opts: {
  client: McpConfigClient;
  apiUrl: string;
  token: string;
  transport?: McpConfigTransport;
  orgId?: string;
}): string {
  const apiUrl = opts.apiUrl.replace(/\/+$/, '');
  const endpoint = `${apiUrl}/v1/mcp`;
  const token = opts.token;
  const transport: McpConfigTransport = opts.client === 'http' ? 'http' : (opts.transport ?? 'stdio');
  const orgId = opts.orgId?.trim() || undefined;

  if (opts.client === 'http') {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(orgId ? { 'X-Archway-Org-Id': orgId } : {}),
    };
    return JSON.stringify(
      {
        endpoint,
        transport: 'streamable-http',
        protocolVersion: '2025-06-18',
        headers,
      },
      null,
      2,
    );
  }

  const stdioArgs = ['mcp-stdio', '--api-url', apiUrl, ...(orgId ? ['--org', orgId] : [])];

  if (opts.client === 'codex') {
    if (transport === 'http') {
      const lines = [
        '[mcp_servers.archway_crm]',
        `url = "${escapeTomlString(endpoint)}"`,
        '',
        '[mcp_servers.archway_crm.http_headers]',
        `Authorization = "Bearer ${escapeTomlString(token)}"`,
      ];
      if (orgId) {
        lines.push(`X-Archway-Org-Id = "${escapeTomlString(orgId)}"`);
      }
      return lines.join('\n');
    }
    const quotedArgs = stdioArgs.map((a) => `"${escapeTomlString(a)}"`).join(', ');
    return [
      '[mcp_servers.archway_crm]',
      'command = "archway-crm"',
      `args = [${quotedArgs}]`,
      '',
      '[mcp_servers.archway_crm.env]',
      `ARCHWAY_CRM_TOKEN = "${escapeTomlString(token)}"`,
    ].join('\n');
  }

  // claude or cursor
  if (transport === 'http') {
    return JSON.stringify(
      {
        mcpServers: {
          'archway-crm': {
            type: 'http',
            url: endpoint,
            headers: {
              Authorization: `Bearer ${token}`,
              ...(orgId ? { 'X-Archway-Org-Id': orgId } : {}),
            },
          },
        },
      },
      null,
      2,
    );
  }

  return JSON.stringify(
    {
      mcpServers: {
        'archway-crm': {
          command: 'archway-crm',
          args: stdioArgs,
          env: {
            ARCHWAY_CRM_TOKEN: token,
          },
        },
      },
    },
    null,
    2,
  );
}

export function runCliMcpConfigCommand(
  flags: Record<string, string | boolean>,
  deps: McpConfigDependencies,
): number {
  const log = deps.log ?? ((line: string) => console.log(line));
  const error = deps.error ?? ((line: string) => console.error(line));
  const rawClient = typeof flags.client === 'string' ? flags.client.trim().toLowerCase() : '';
  if (!VALID_CLIENTS.has(rawClient as McpConfigClient)) {
    error(
      'Usage: archway-crm mcp-config --client claude|cursor|codex|http [--api-url <url>] [--token <token>] [--transport stdio|http] [--org <orgId>]',
    );
    return 2;
  }

  const rawTransport =
    typeof flags.transport === 'string' ? flags.transport.trim().toLowerCase() : undefined;
  if (rawTransport !== undefined && rawTransport !== 'stdio' && rawTransport !== 'http') {
    error(`Invalid --transport "${rawTransport}" (expected stdio or http)`);
    return 2;
  }

  const apiUrl = deps.resolveApiUrl(flags, deps.env);
  const token =
    typeof flags.token === 'string' && flags.token.trim()
      ? flags.token.trim()
      : '${ARCHWAY_CRM_TOKEN}';
  const orgId = typeof flags.org === 'string' && flags.org.trim() ? flags.org.trim() : undefined;

  const output = generateMcpClientConfig({
    client: rawClient as McpConfigClient,
    apiUrl,
    token,
    transport: rawTransport as McpConfigTransport | undefined,
    orgId,
  });
  log(output);
  return 0;
}
