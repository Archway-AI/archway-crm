#!/usr/bin/env node
/**
 * Single-source-of-truth Release Evidence Generator and Drift Gate for Archway CRM.
 *
 * Computes verified release metrics directly from the live repository tree and
 * built artifacts (`sql/`, `apps/api/dist/openapi.js`, `packages/mcp/dist/index.js`,
 * E2E suites, and core module line counts) and writes or verifies
 * `docs/RELEASE-EVIDENCE.json`.
 *
 * Usage:
 *   node scripts/generate-release-evidence.mjs          # regenerate docs/RELEASE-EVIDENCE.json
 *   node scripts/generate-release-evidence.mjs --check  # exit non-zero on any drift
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOSTED_OPENAPI_URL = 'https://api.crm.archwayai.com';
const LOCAL_OPENAPI_URL = 'http://127.0.0.1:4201';

const DOCKER_VERIFICATION = {
  receipt_kind: 'commit_pinned_execution_receipt',
  host_label: 'archwayai-mac-studio',
  measured_at_utc: '2027-01-01T21:41:40Z..22:12:12Z',
  commit: '7cf01de9c7a4882ce3daebdebafa3b3ec8176e83',
  docker_engine: '29.10.2',
  docker_compose: '5.8.1',
  postgres_version: '18.7',
  migrations_count: 38,
  migrations_sha256: '9e16af7a4d8767a685488ec0b24419442a23d5ddbddc79b8e1c8cacc96902a2b',
  rls_tenant_tables: 103,
  public_tables: 104,
  restore_verdict: 'CRM_RESTORE_READY',
  pg_dump_bytes: 321516,
  arm64_native: {
    status: 'verified',
    host_env: 'Apple Silicon macOS/LinuxKit aarch64',
    cold_build_seconds: 459.79,
    warm_build_seconds: 9.95,
    healthy_containers: 5,
    empty_workspace_rows: 0,
    pipeline_columns: 6,
    openapi_paths: 313,
    runtime_privilege_smoke: 'passed',
  },
  amd64_rosetta_oci: {
    status: 'verified',
    host_env: 'Docker Desktop Apple Rosetta 2 OCI (ELF 0x003e EM_X86_64 on all 5 containers)',
    cold_build_seconds: 158.81,
    wasm_cache_reused_via_buildplatform: true,
    healthy_containers: 5,
    empty_workspace_rows: 0,
    pipeline_columns: 6,
    openapi_paths: 313,
    runtime_privilege_smoke: 'passed',
  },
  amd64_native_linux_host: 'pending_operator_gate',
};

function buildEvidenceSeparation(suites) {
  return {
    source_inventory_fields: [
      'version',
      'migrations_count',
      'migrations_sha256',
      'migrations_range',
      'rls_tenant_tables',
      'public_tables',
      'openapi',
      'mcp',
      'suites',
      'module_lines',
    ],
    source_inventory_note:
      'Static source inventory computed directly from checked-in SQL, TypeScript, script, and compiled dist artifacts at current HEAD. Inventory counts describe checked-in surface area and do not substitute for runtime execution receipts.',
    execution_receipt_fields: ['docker_verification'],
    execution_receipt_note:
      'Commit-pinned execution receipts record historical verification runs with exact commit SHA, host label, platform, and UTC timestamp. Receipts remain pinned to their measured commit until re-run.',
    ci_and_local_verification_scope: {
      founder_suite: `pnpm run verify:founder runs ${suites.founder_journeys} journeys against live PostgreSQL 18 and loopback HTTP with deterministic local provider adapters`,
      browser_e2e_suite: `CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod runs ${suites.browser_e2e_flows} Playwright Chromium flows against live Next.js, Astro, crm-api, and PostgreSQL 18`,
      openapi_runtime_conformance:
        'apps/api/test/openapi-runtime-conformance-live-pg.test.mjs validates live PostgreSQL 18 HTTP JSON responses against OpenAPI 3.1 component schemas across core domains',
      release_gate:
        'pnpm run verify:release enforces all 7 fail-closed gates with CRM_REQUIRE_PG=1 and CRM_REQUIRE_BROWSER=1',
      live_third_party_provider_accounts: 'pending_operator_gate',
    },
  };
}

const PENDING_OPERATOR_GATES = [
  'Live third-party provider verification against real operator-held Gmail, Microsoft 365, Apollo, Slack, Resend, and AWS SES accounts',
  'Native non-Rosetta x86_64 Linux host Docker Compose cold install, backup, and logical restore verification through migration 0043 (native linux/arm64 and Rosetta 2 OCI linux/amd64 verified at commit 7cf01de through migration 0038)',
];

function countFileLines(filePath) {
  const text = readFileSync(filePath, 'utf8');
  if (text.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return text.endsWith('\n') ? count : count + 1;
}

function computeMigrationEvidence(sqlDir) {
  const files = readdirSync(sqlDir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (files.length === 0) {
    throw new Error(`No numbered SQL migrations found in ${sqlDir}`);
  }
  const lines = files.map((file) => {
    const sha = createHash('sha256').update(readFileSync(path.join(sqlDir, file))).digest('hex');
    return `${sha}  sql/${file}`;
  });
  const digest = createHash('sha256').update(`${lines.join('\n')}\n`, 'utf8').digest('hex');
  const firstPrefix = files[0].slice(0, 4);
  const lastPrefix = files[files.length - 1].slice(0, 4);
  return {
    migrations_count: files.length,
    migrations_sha256: digest,
    migrations_range: `${firstPrefix}..${lastPrefix}`,
  };
}

function computeSchemaEvidence(sqlDir) {
  const schemaPath = path.join(sqlDir, 'schema.sql');
  if (!existsSync(schemaPath)) {
    throw new Error(`Missing schema snapshot at ${schemaPath}`);
  }
  const schemaSql = readFileSync(schemaPath, 'utf8');
  const rlsMatches = schemaSql.match(/FORCE ROW LEVEL SECURITY/g) ?? [];
  const tableMatches = schemaSql.match(/^CREATE TABLE public\./gm) ?? [];
  return {
    rls_tenant_tables: rlsMatches.length,
    public_tables: tableMatches.length,
  };
}

function resolveRef(spec, ref) {
  let cur = spec;
  for (const part of ref.slice(2).split('/')) {
    cur = cur?.[part];
  }
  return cur;
}

function isStrictMultiKeySchema(spec, schema, visited = new Set()) {
  if (!schema || typeof schema !== 'object') return false;
  if (typeof schema.$ref === 'string') {
    if (visited.has(schema.$ref)) return false;
    visited.add(schema.$ref);
    const ok = isStrictMultiKeySchema(spec, resolveRef(spec, schema.$ref), visited);
    visited.delete(schema.$ref);
    return ok;
  }
  if (Array.isArray(schema.required) && schema.required.length >= 2) {
    return true;
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length >= 2) {
    return schema.anyOf.every((branch) => isStrictMultiKeySchema(spec, branch, visited));
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length >= 2) {
    return schema.oneOf.every((branch) => isStrictMultiKeySchema(spec, branch, visited));
  }
  return false;
}

function isUnconstrainedObjectSchema(spec, schema, depth = 0, visited = new Set()) {
  if (depth > 14 || !schema || typeof schema !== 'object') return false;
  if (typeof schema.$ref === 'string') {
    if (visited.has(schema.$ref)) return false;
    visited.add(schema.$ref);
    const out = isUnconstrainedObjectSchema(spec, resolveRef(spec, schema.$ref), depth + 1, visited);
    visited.delete(schema.$ref);
    return out;
  }
  if (Object.keys(schema).length === 0) return true;
  if (Array.isArray(schema.anyOf)) {
    const nonNull = schema.anyOf.filter((branch) => {
      const resolved = branch?.$ref ? resolveRef(spec, branch.$ref) : branch;
      return resolved?.type !== 'null';
    });
    return nonNull.length > 0 && nonNull.every((branch) => isUnconstrainedObjectSchema(spec, branch, depth + 1, visited));
  }
  if (Array.isArray(schema.oneOf)) {
    const nonNull = schema.oneOf.filter((branch) => {
      const resolved = branch?.$ref ? resolveRef(spec, branch.$ref) : branch;
      return resolved?.type !== 'null';
    });
    return nonNull.length > 0 && nonNull.every((branch) => isUnconstrainedObjectSchema(spec, branch, depth + 1, visited));
  }
  if (schema.type === 'object') {
    const hasProps = schema.properties && Object.keys(schema.properties).length > 0;
    if (hasProps) return false;
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      return isUnconstrainedObjectSchema(spec, schema.additionalProperties, depth + 1, visited);
    }
    return true;
  }
  if (schema.type === 'array' && schema.items) {
    return isUnconstrainedObjectSchema(spec, schema.items, depth + 1, visited);
  }
  return false;
}

function analyzeResponseSchemaPrecision(spec, rawSchema, visited = new Set()) {
  const schema = rawSchema?.$ref ? resolveRef(spec, rawSchema.$ref) : rawSchema;
  if (!schema || typeof schema !== 'object') {
    return { anyUnconstrained: true, allUnconstrained: true };
  }
  if (typeof rawSchema?.$ref === 'string') {
    if (visited.has(rawSchema.$ref)) return { anyUnconstrained: false, allUnconstrained: false };
    visited.add(rawSchema.$ref);
  }
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const branches = (schema.anyOf ?? schema.oneOf).map((b) => analyzeResponseSchemaPrecision(spec, b, visited));
    return {
      anyUnconstrained: branches.some((b) => b.anyUnconstrained),
      allUnconstrained: branches.every((b) => b.allUnconstrained),
    };
  }
  const nonOkProps = Object.entries(schema.properties ?? {}).filter(([k]) => k !== 'ok');
  if (nonOkProps.length === 0) {
    return { anyUnconstrained: true, allUnconstrained: true };
  }
  const unconCount = nonOkProps.filter(([, propSchema]) => isUnconstrainedObjectSchema(spec, propSchema)).length;
  return {
    anyUnconstrained: unconCount > 0,
    allUnconstrained: unconCount === nonOkProps.length,
  };
}

function analyzeOpenApiSpec(buildCrmOpenApiSpec, runtimeConformanceOperationsVerified = 0) {
  const hostedSpec = buildCrmOpenApiSpec(HOSTED_OPENAPI_URL);
  const localSpec = buildCrmOpenApiSpec(LOCAL_OPENAPI_URL);
  const hostedRaw = JSON.stringify(hostedSpec);
  const localRaw = JSON.stringify(localSpec);
  const hostedGzipBytes = gzipSync(Buffer.from(hostedRaw, 'utf8')).length;
  const localGzipBytes = gzipSync(Buffer.from(localRaw, 'utf8')).length;

  const paths = Object.keys(hostedSpec.paths ?? {}).length;
  const schemas = Object.keys(hostedSpec.components?.schemas ?? {}).length;
  let operations = 0;
  let v1Operations = 0;
  let v1Json2xx = 0;
  let strictMultiKey2xx = 0;
  let mcpRpc2xx = 0;
  let okOnly2xx = 0;
  let okEnvelope2xx = 0;
  let allUnconstrainedResponseOps = 0;
  let anyUnconstrainedResponseOps = 0;
  let requestBodyTypedOps = 0;

  for (const [routePath, methods] of Object.entries(hostedSpec.paths ?? {})) {
    for (const [method, op] of Object.entries(methods ?? {})) {
      if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
      operations += 1;
      if (!routePath.startsWith('/v1/')) continue;
      v1Operations += 1;

      const reqBodySchema = op?.requestBody?.content?.['application/json']?.schema;
      if (reqBodySchema && !isUnconstrainedObjectSchema(hostedSpec, reqBodySchema)) {
        requestBodyTypedOps += 1;
      }

      let hasJson2xx = false;
      let allJson2xxStrict = true;
      let isMcpRpc = false;
      let isOkEnvelope = false;
      let opAnyUnconstrained = false;
      let opAllUnconstrained = true;
      for (const [code, rawResp] of Object.entries(op?.responses ?? {})) {
        if (!code.startsWith('2')) continue;
        const resp = rawResp?.$ref ? resolveRef(hostedSpec, rawResp.$ref) : rawResp;
        const rawSchema = resp?.content?.['application/json']?.schema;
        if (!rawSchema) continue;
        hasJson2xx = true;
        if (rawSchema.$ref === '#/components/schemas/McpRpcResponse') isMcpRpc = true;
        if (rawSchema.$ref === '#/components/schemas/OkEnvelope') isOkEnvelope = true;
        if (!isStrictMultiKeySchema(hostedSpec, rawSchema)) {
          allJson2xxStrict = false;
        }
        const precision = analyzeResponseSchemaPrecision(hostedSpec, rawSchema);
        if (precision.anyUnconstrained) opAnyUnconstrained = true;
        if (!precision.allUnconstrained) opAllUnconstrained = false;
      }
      if (hasJson2xx) {
        v1Json2xx += 1;
        if (opAnyUnconstrained) anyUnconstrainedResponseOps += 1;
        if (opAllUnconstrained) allUnconstrainedResponseOps += 1;
        if (allJson2xxStrict) {
          strictMultiKey2xx += 1;
        } else if (isMcpRpc) {
          mcpRpc2xx += 1;
        } else {
          okOnly2xx += 1;
          if (isOkEnvelope) okEnvelope2xx += 1;
        }
      }
    }
  }

  return {
    paths,
    operations,
    v1_operations: v1Operations,
    schemas,
    v1_json_2xx_operations: v1Json2xx,
    strict_multi_key_2xx_operations: strictMultiKey2xx,
    mcp_rpc_2xx_operations: mcpRpc2xx,
    ok_only_2xx_operations: okOnly2xx,
    ok_envelope_2xx_operations: okEnvelope2xx,
    openapi_operations_documented: operations,
    openapi_v1_json_response_operations: v1Json2xx,
    openapi_typed_response_operations: v1Json2xx - allUnconstrainedResponseOps,
    openapi_fully_typed_response_operations: v1Json2xx - anyUnconstrainedResponseOps,
    openapi_all_unconstrained_response_operations: allUnconstrainedResponseOps,
    openapi_request_body_typed_operations: requestBodyTypedOps,
    openapi_runtime_conformance_operations_verified: runtimeConformanceOperationsVerified,
    hosted_raw_bytes: Buffer.byteLength(hostedRaw, 'utf8'),
    hosted_gzip_bytes: hostedGzipBytes,
    local_raw_bytes: Buffer.byteLength(localRaw, 'utf8'),
    local_gzip_bytes: localGzipBytes,
  };
}

function analyzeMcpCatalog(mcpMod) {
  const tools = mcpMod.CRM_MCP_TOOLS ?? [];
  const totalTools = tools.length;
  const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).length;
  const readWrite = totalTools - readOnly;
  const warrantAnnotated = tools.filter((t) => t.annotations?.requiresActionLedgerWarrant === true).length;
  const zodDerived = tools.filter((t) => mcpMod.isZodDerivedMcpInputSchema(t.inputSchema)).length;
  const structuredObjectEnforced =
    typeof mcpMod.toMcpStructuredObject === 'function' &&
    !Array.isArray(mcpMod.toMcpStructuredObject([1, 2])) &&
    typeof mcpMod.toMcpStructuredObject(null) === 'object' &&
    mcpMod.toMcpStructuredObject(null) !== null;

  return {
    total_tools: totalTools,
    read_only: readOnly,
    read_write: readWrite,
    warrant_annotated: warrantAnnotated,
    zod_derived: zodDerived,
    structured_object_enforced: structuredObjectEnforced,
  };
}

function computeSuiteEvidence(root) {
  const founderPath = path.join(root, 'scripts/verify-founder-journey.mjs');
  const browserPath = path.join(root, 'scripts/verify-ui-production-e2e.mjs');
  const founderSrc = readFileSync(founderPath, 'utf8');
  const browserSrc = readFileSync(browserPath, 'utf8');
  const founderJourneys = (founderSrc.match(/^\s*await runJourney\(\d+,/gm) ?? []).length;
  const browserFlows = (browserSrc.match(/^\s*await runStep\(/gm) ?? []).length;
  return {
    founder_journeys: founderJourneys,
    founder_suite_lines: countFileLines(founderPath),
    browser_e2e_flows: browserFlows,
    browser_e2e_lines: countFileLines(browserPath),
  };
}

function computeModuleLineEvidence(root) {
  return {
    'app.ts': countFileLines(path.join(root, 'apps/api/src/app.ts')),
    'repository.ts': countFileLines(path.join(root, 'packages/db/src/repository.ts')),
    'route.ts': countFileLines(path.join(root, 'apps/app/src/app/api/crm/[...path]/route.ts')),
    'phase4.ts': countFileLines(path.join(root, 'packages/db/src/phase4.ts')),
  };
}

export async function computeReleaseEvidence(root = DEFAULT_ROOT, { allowMissingDist = false } = {}) {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const sqlDir = path.join(root, 'sql');
  const migrations = computeMigrationEvidence(sqlDir);
  const schema = computeSchemaEvidence(sqlDir);
  const suites = computeSuiteEvidence(root);
  const moduleLines = computeModuleLineEvidence(root);

  const openapiDist = path.join(root, 'apps/api/dist/openapi.js');
  const mcpDist = path.join(root, 'packages/mcp/dist/index.js');
  const hasDist = existsSync(openapiDist) && existsSync(mcpDist);

  if (!hasDist && !allowMissingDist) {
    throw new Error(
      'Missing compiled dist artifacts (apps/api/dist/openapi.js or packages/mcp/dist/index.js). Run `pnpm run build` first.',
    );
  }

  let openapi = null;
  let mcp = null;
  if (hasDist) {
    const openapiMod = await import(pathToFileURL(openapiDist).href);
    const mcpMod = await import(pathToFileURL(mcpDist).href);
    let runtimeConformanceOps = 0;
    const manifestPath = path.join(root, 'apps/api/test/openapi-runtime-conformance-manifest.mjs');
    if (existsSync(manifestPath)) {
      const manifestMod = await import(pathToFileURL(manifestPath).href);
      if (Array.isArray(manifestMod.OPENAPI_RUNTIME_CONFORMANCE_OPERATIONS)) {
        runtimeConformanceOps = new Set(manifestMod.OPENAPI_RUNTIME_CONFORMANCE_OPERATIONS).size;
      }
    }
    openapi = analyzeOpenApiSpec(openapiMod.buildCrmOpenApiSpec, runtimeConformanceOps);
    mcp = analyzeMcpCatalog(mcpMod);
  }

  return {
    evidence: {
      version: String(pkg.version),
      evidence_separation: buildEvidenceSeparation(suites),
      migrations_count: migrations.migrations_count,
      migrations_sha256: migrations.migrations_sha256,
      migrations_range: migrations.migrations_range,
      rls_tenant_tables: schema.rls_tenant_tables,
      public_tables: schema.public_tables,
      ...(openapi ? { openapi } : {}),
      ...(mcp ? { mcp } : {}),
      suites,
      module_lines: moduleLines,
      docker_verification: DOCKER_VERIFICATION,
      pending_operator_gates: PENDING_OPERATOR_GATES,
    },
    checkedDist: hasDist,
  };
}

function diffObjects(expected, actual, prefix = '') {
  const diffs = [];
  const keys = new Set([...Object.keys(expected ?? {}), ...Object.keys(actual ?? {})]);
  for (const key of keys) {
    const p = prefix ? `${prefix}.${key}` : key;
    const eVal = expected?.[key];
    const aVal = actual?.[key];
    if (Array.isArray(eVal) || Array.isArray(aVal)) {
      if (JSON.stringify(eVal) !== JSON.stringify(aVal)) {
        diffs.push(`${p}: expected ${JSON.stringify(eVal)}, found ${JSON.stringify(aVal)}`);
      }
    } else if (eVal && aVal && typeof eVal === 'object' && typeof aVal === 'object') {
      diffs.push(...diffObjects(eVal, aVal, p));
    } else if (eVal !== aVal) {
      diffs.push(`${p}: expected ${JSON.stringify(eVal)}, found ${JSON.stringify(aVal)}`);
    }
  }
  return diffs;
}

async function main() {
  const args = process.argv.slice(2);
  const checkMode = args.includes('--check');
  const allowMissingDist = args.includes('--allow-missing-dist');
  const rootIdx = args.indexOf('--root');
  const root = rootIdx >= 0 && args[rootIdx + 1] ? path.resolve(args[rootIdx + 1]) : DEFAULT_ROOT;
  const outputPath = path.join(root, 'docs/RELEASE-EVIDENCE.json');

  const { evidence, checkedDist } = await computeReleaseEvidence(root, { allowMissingDist });

  if (!checkMode) {
    const serialized = `${JSON.stringify(evidence, null, 2)}\n`;
    writeFileSync(outputPath, serialized, 'utf8');
    console.log(
      `Generated docs/RELEASE-EVIDENCE.json (v${evidence.version}, ${evidence.migrations_count} migrations, ${evidence.rls_tenant_tables} RLS tables, ${evidence.openapi.paths} OpenAPI paths, ${evidence.mcp.total_tools} MCP tools, ${evidence.suites.founder_journeys} journeys, ${evidence.suites.browser_e2e_flows} E2E flows).`,
    );
    return;
  }

  if (!existsSync(outputPath)) {
    console.error('[release-evidence] Missing docs/RELEASE-EVIDENCE.json. Run `pnpm run evidence:generate`.');
    process.exit(1);
  }

  let committed;
  try {
    committed = JSON.parse(readFileSync(outputPath, 'utf8'));
  } catch (err) {
    console.error(`[release-evidence] Invalid JSON in docs/RELEASE-EVIDENCE.json: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const comparableCommitted = { ...committed };
  const comparableExpected = structuredClone(evidence);
  if (!checkedDist) {
    delete comparableCommitted.openapi;
    delete comparableCommitted.mcp;
  } else if (
    comparableExpected.openapi &&
    comparableCommitted.openapi &&
    comparableExpected.openapi.hosted_raw_bytes === comparableCommitted.openapi.hosted_raw_bytes &&
    comparableExpected.openapi.local_raw_bytes === comparableCommitted.openapi.local_raw_bytes
  ) {
    // Different Node builds link different zlib implementations (bundled Chromium zlib-motley vs OS libz 1.2.x),
    // which produce slightly different compressed byte lengths for byte-identical JSON input.
    // Enforce exact byte identity on raw JSON and allow bounded encoder variance on gzipped length (< 65,000 budget).
    for (const key of ['hosted_gzip_bytes', 'local_gzip_bytes']) {
      const liveBytes = comparableExpected.openapi[key];
      const committedBytes = comparableCommitted.openapi[key];
      if (
        typeof liveBytes === 'number' &&
        typeof committedBytes === 'number' &&
        liveBytes < 65_000 &&
        Math.abs(liveBytes - committedBytes) <= 2048
      ) {
        comparableExpected.openapi[key] = committedBytes;
      }
    }
  }

  const diffs = diffObjects(comparableExpected, comparableCommitted);
  if (diffs.length > 0) {
    console.error('[release-evidence] docs/RELEASE-EVIDENCE.json has drifted from the live repository:');
    for (const d of diffs) console.error(`  - ${d}`);
    console.error('Run `pnpm run evidence:generate` and update any affected documentation.');
    process.exit(1);
  }

  if (checkedDist) {
    const canonical = `${JSON.stringify(comparableExpected, null, 2)}\n`;
    const actualRaw = readFileSync(outputPath, 'utf8');
    if (actualRaw !== canonical) {
      console.error('[release-evidence] docs/RELEASE-EVIDENCE.json formatting drifted from canonical generator output. Run `pnpm run evidence:generate`.');
      process.exit(1);
    }
  }

  console.log(
    `Release evidence OK: docs/RELEASE-EVIDENCE.json matches live tree (v${evidence.version}, ${evidence.migrations_count} migrations, ${evidence.rls_tenant_tables} RLS tables, ${evidence.suites.founder_journeys} journeys, ${evidence.suites.browser_e2e_flows} E2E flows${checkedDist ? `, ${evidence.openapi.paths} OpenAPI paths, ${evidence.mcp.total_tools} MCP tools` : ', dist checks deferred'}).`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
