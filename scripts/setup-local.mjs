#!/usr/bin/env node
/**
 * Idempotent 1-command local development setup for Archway CRM.
 *
 * Usage:
 *   pnpm run setup [options]
 *   node scripts/setup-local.mjs [--dry-run] [--skip-docker] [--skip-build] [--seed | --empty] [--help]
 */
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIN_NODE_MAJOR = 24;
const MIN_PNPM_MAJOR = 10;

export const LOCAL_URLS = Object.freeze({
  app: 'http://127.0.0.1:3020/today',
  docs: 'http://127.0.0.1:4201/v1/docs',
  mcp: 'http://127.0.0.1:4201/v1/mcp',
  portals: 'http://127.0.0.1:4321',
});

const KNOWN_FLAGS = new Set([
  '--dry-run',
  '--env-only',
  '--skip-docker',
  '--skip-build',
  '--seed',
  '--empty',
  '--help',
  '-h',
]);

export function parseSetupArgs(argv) {
  const unknown = [];
  let dryRun = false;
  let envOnly = false;
  let skipDocker = false;
  let skipBuild = false;
  let hasSeed = false;
  let hasEmpty = false;
  let help = false;

  for (const arg of argv) {
    if (arg === '--') continue;
    if (!KNOWN_FLAGS.has(arg)) {
      unknown.push(arg);
      continue;
    }
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--env-only') envOnly = true;
    else if (arg === '--skip-docker') skipDocker = true;
    else if (arg === '--skip-build') skipBuild = true;
    else if (arg === '--seed') hasSeed = true;
    else if (arg === '--empty') hasEmpty = true;
    else if (arg === '--help' || arg === '-h') help = true;
  }

  if (unknown.length > 0) {
    return { ok: false, error: `Unknown option(s): ${unknown.join(', ')}. Run with --help for usage.` };
  }
  if (hasSeed && hasEmpty) {
    return { ok: false, error: 'Cannot combine --seed and --empty. Choose one mode.' };
  }

  return {
    ok: true,
    options: {
      dryRun,
      envOnly,
      skipDocker,
      skipBuild,
      mode: hasEmpty ? 'empty' : 'seed',
      help,
    },
  };
}

export function formatSetupHelp() {
  return [
    'Archway CRM local development setup',
    '',
    'Usage:',
    '  pnpm run setup [options]',
    '',
    'Options:',
    '  --dry-run       Print planned setup steps without writing files or running commands',
    '  --env-only      Generate .env from .env.example if missing, then exit without running Docker/build/migrate',
    '  --skip-docker   Skip starting Postgres 18 via Docker Compose',
    '  --skip-build    Skip building workspace packages even if dist/wasm artifacts are missing',
    '  --seed          Bootstrap schema and seed the realistic b2b-core SaaS dataset (default)',
    '  --empty         Bootstrap schema and default 6-stage pipeline with zero demo records',
    '  --help, -h      Show this help text',
  ].join('\n');
}

export function parseMajorVersion(raw) {
  const match = /(\d+)(?:\.\d+)?/.exec(String(raw ?? '').trim());
  return match ? Number(match[1]) : null;
}

export function checkToolVersions({
  nodeVersion = process.versions.node,
  pnpmVersion,
  spawnSyncImpl = spawnSync,
} = {}) {
  const errors = [];
  const nodeMajor = parseMajorVersion(nodeVersion);
  if (nodeMajor === null || nodeMajor < MIN_NODE_MAJOR) {
    errors.push(`Node.js >= ${MIN_NODE_MAJOR} is required (found ${nodeVersion}).`);
  }

  let detectedPnpm = pnpmVersion;
  if (detectedPnpm === undefined) {
    const res = spawnSyncImpl('pnpm', ['--version'], { encoding: 'utf8' });
    if (res.status !== 0) {
      errors.push(`pnpm >= ${MIN_PNPM_MAJOR} is required, but 'pnpm --version' failed.`);
    } else {
      detectedPnpm = (res.stdout || '').trim();
    }
  }
  if (detectedPnpm !== undefined) {
    const pnpmMajor = parseMajorVersion(detectedPnpm);
    if (pnpmMajor === null || pnpmMajor < MIN_PNPM_MAJOR) {
      errors.push(`pnpm >= ${MIN_PNPM_MAJOR} is required (found ${detectedPnpm}).`);
    }
  }

  return {
    ok: errors.length === 0,
    nodeVersion,
    pnpmVersion: detectedPnpm ?? null,
    errors,
  };
}

export function resolveCodespacesPublicUrls(env = process.env) {
  const name = env.CODESPACE_NAME?.trim();
  const domain = env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN?.trim();
  if (!name || !domain) return null;
  return {
    CRM_PUBLIC_BASE_URL:
      env.CRM_PUBLIC_BASE_URL?.trim() ||
      env.CRM_PUBLIC_API_URL?.trim() ||
      `https://${name}-4201.${domain}`,
    CRM_APP_URL:
      env.CRM_APP_URL?.trim() ||
      env.CRM_APP_PUBLIC_URL?.trim() ||
      `https://${name}-3020.${domain}`,
    CRM_PORTALS_URL:
      env.CRM_PORTALS_URL?.trim() ||
      env.PORTALS_URL?.trim() ||
      `https://${name}-4321.${domain}`,
  };
}

/**
 * Populates placeholder secrets in `.env.example` using cryptographically random 32-byte hex
 * tokens while keeping `CRM_APP_PASSWORD` and the `crm_app` password inside `DATABASE_URL` in sync.
 */
export function generateLocalEnvContent(
  templateContent,
  randomHex = () => randomBytes(32).toString('hex'),
  env = process.env,
) {
  const crmAppPassword = randomHex();
  const codespacesUrls = resolveCodespacesPublicUrls(env);
  const placeholderPattern =
    /replace_with_(?:dev_bearer_token|32_byte_hex|24_byte_hex|16plus_char_hex)|crm_app_dev_password/g;

  return templateContent
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return line;
      const eq = line.indexOf('=');
      if (eq === -1) return line;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1);
      if (codespacesUrls && Object.prototype.hasOwnProperty.call(codespacesUrls, key)) {
        return `${line.slice(0, eq + 1)}${codespacesUrls[key]}`;
      }
      if (key === 'DATABASE_URL') {
        const replaced = val.replace(placeholderPattern, () => encodeURIComponent(crmAppPassword));
        return `${line.slice(0, eq + 1)}${replaced}`;
      }
      if (key === 'CRM_APP_PASSWORD') {
        const replaced = val.replace(placeholderPattern, () => crmAppPassword);
        return `${line.slice(0, eq + 1)}${replaced}`;
      }
      const replaced = val.replace(placeholderPattern, () => randomHex());
      return `${line.slice(0, eq + 1)}${replaced}`;
    })
    .join('\n');
}

export function parseDotEnv(content) {
  const out = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function ensureLocalEnvFile(
  rootDir = DEFAULT_ROOT,
  {
    dryRun = false,
    randomHex = () => randomBytes(32).toString('hex'),
    env = process.env,
  } = {},
) {
  const envPath = path.join(rootDir, '.env');
  const examplePath = path.join(rootDir, '.env.example');

  if (existsSync(envPath)) {
    return {
      action: 'preserved',
      envPath,
      values: parseDotEnv(readFileSync(envPath, 'utf8')),
    };
  }

  if (!existsSync(examplePath)) {
    throw new Error(`Missing template ${examplePath}; cannot generate .env.`);
  }

  const template = readFileSync(examplePath, 'utf8');
  const generated = generateLocalEnvContent(template, randomHex, env);
  const values = parseDotEnv(generated);

  if (dryRun) {
    return { action: 'would_create', envPath, values };
  }

  const tmpPath = `${envPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmpPath, generated, { encoding: 'utf8', mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, envPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }

  return { action: 'created', envPath, values };
}

export function needsWorkspaceBuild(rootDir = DEFAULT_ROOT) {
  const requiredArtifacts = [
    path.join(rootDir, 'packages', 'kernel-wasm', 'dist', 'crm_kernel.wasm'),
    path.join(rootDir, 'packages', 'cli', 'dist', 'index.js'),
    path.join(rootDir, 'apps', 'api', 'dist', 'index.js'),
  ];
  return requiredArtifacts.some((p) => !existsSync(p));
}

const SENSITIVE_FLAGS = new Set([
  '--database-url',
  '--app-password',
  '--portal-secret',
  '--token',
  '--password',
  '--secret',
  '--api-key',
]);

const URL_USERINFO_RE =
  /([a-z][a-z0-9+.-]*:\/\/)([^\s]+?)@((?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d+)?)(?=[/?#\s]|$)/gi;

function redactUrlUserinfo(text) {
  return String(text ?? '').replace(URL_USERINFO_RE, (full, scheme, userinfo, host) => {
    if (/^[^:]*[/?#]/.test(userinfo)) return full;
    return `${scheme}[REDACTED]@${host}`;
  });
}

export function redactCommandForError(cmd, args = []) {
  const redactedArgs = [];
  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i]);
    const eq = raw.indexOf('=');
    if (eq !== -1) {
      const flag = raw.slice(0, eq);
      if (SENSITIVE_FLAGS.has(flag)) {
        redactedArgs.push(`${flag}=[REDACTED]`);
        continue;
      }
    }
    if (SENSITIVE_FLAGS.has(raw)) {
      redactedArgs.push(raw);
      if (i + 1 < args.length) {
        redactedArgs.push('[REDACTED]');
        i += 1;
      }
      continue;
    }
    redactedArgs.push(redactUrlUserinfo(raw));
  }
  return [redactUrlUserinfo(cmd), ...redactedArgs].join(' ');
}

export function runCommand(cmd, args, { cwd, env, spawnSyncImpl = spawnSync }) {
  const res = spawnSyncImpl(cmd, args, {
    cwd,
    env,
    stdio: 'inherit',
  });
  if (res.error) {
    throw new Error(
      `Failed to execute ${redactCommandForError(cmd, args)}: ${redactUrlUserinfo(res.error.message)}`,
    );
  }
  if (res.status !== 0) {
    throw new Error(`Command exited with code ${res.status}: ${redactCommandForError(cmd, args)}`);
  }
}

async function waitForPostgresReady({
  rootDir,
  env,
  spawnSyncImpl = spawnSync,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  maxAttempts = 30,
}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = spawnSyncImpl(
      'docker',
      [
        'compose',
        'exec',
        '-T',
        'postgres',
        'pg_isready',
        '-h',
        '127.0.0.1',
        '-p',
        '5432',
        '-U',
        'crm_admin',
        '-d',
        'archway_crm_dev',
      ],
      { cwd: rootDir, env, stdio: 'ignore' },
    );
    if (res.status === 0) return;
    if (attempt < maxAttempts) {
      await sleepImpl(1000);
    }
  }
  throw new Error(
    'Timed out waiting for PostgreSQL 18 container to pass pg_isready. Inspect logs with: docker compose logs postgres',
  );
}

export async function runLocalSetup(
  argv = [],
  {
    rootDir = DEFAULT_ROOT,
    env = process.env,
    nodeVersion = process.versions.node,
    pnpmVersion,
    spawnSyncImpl = spawnSync,
    sleepImpl,
    log = (line) => console.log(line),
    error = (line) => console.error(line),
  } = {},
) {
  const parsed = parseSetupArgs(argv);
  if (!parsed.ok) {
    error(parsed.error);
    return { exitCode: 2, steps: [] };
  }
  const opts = parsed.options;
  if (opts.help) {
    log(formatSetupHelp());
    return { exitCode: 0, steps: ['help'] };
  }

  const versions = checkToolVersions({ nodeVersion, pnpmVersion, spawnSyncImpl });
  if (!versions.ok) {
    for (const msg of versions.errors) error(`[setup] ${msg}`);
    return { exitCode: 1, steps: ['version_check_failed'] };
  }

  const steps = [];
  const envOutcome = ensureLocalEnvFile(rootDir, { dryRun: opts.dryRun, env });
  steps.push(`env:${envOutcome.action}`);
  log(
    envOutcome.action === 'preserved'
      ? `[setup] Preserved existing ${envOutcome.envPath}`
      : envOutcome.action === 'would_create'
        ? `[setup] [dry-run] Would generate ${envOutcome.envPath} from .env.example with random 32-byte secrets`
        : `[setup] Created ${envOutcome.envPath} (mode 0600) from .env.example with random 32-byte secrets`,
  );

  if (opts.envOnly) {
    return { exitCode: 0, steps };
  }

  const mergedEnv = { ...envOutcome.values, ...env };
  const adminUrl =
    mergedEnv.POSTGRES_ADMIN_URL ||
    'postgresql://crm_admin:crm_dev_password@127.0.0.1:5441/archway_crm_dev';
  const appPassword = mergedEnv.CRM_APP_PASSWORD || '';
  const appUrl = mergedEnv.DATABASE_URL || '';
  const orgId = mergedEnv.ARCHWAY_CRM_ORG_ID || 'org_demo';
  const portalSecret =
    mergedEnv.CRM_PORTAL_SIGNING_SECRET || mergedEnv.CRM_REPLY_SIGNING_SECRET || '';

  if (!opts.skipDocker) {
    if (opts.dryRun) {
      steps.push('docker:would_start_postgres');
      log('[setup] [dry-run] Would run: docker compose up -d postgres (and wait for pg_isready)');
    } else {
      log('[setup] Starting PostgreSQL 18 via Docker Compose...');
      runCommand('docker', ['compose', 'up', '-d', 'postgres'], {
        cwd: rootDir,
        env: mergedEnv,
        spawnSyncImpl,
      });
      await waitForPostgresReady({ rootDir, env: mergedEnv, spawnSyncImpl, sleepImpl });
      steps.push('docker:postgres_ready');
    }
  } else {
    steps.push('docker:skipped');
  }

  if (!opts.skipBuild) {
    const buildNeeded = needsWorkspaceBuild(rootDir);
    if (!buildNeeded) {
      steps.push('build:fresh');
      log('[setup] Workspace dist and crm_kernel.wasm already present; skipping build.');
    } else if (opts.dryRun) {
      steps.push('build:would_run');
      log('[setup] [dry-run] Would run: pnpm run build');
    } else {
      log('[setup] Building workspace packages...');
      runCommand('pnpm', ['run', 'build'], { cwd: rootDir, env: mergedEnv, spawnSyncImpl });
      steps.push('build:completed');
    }
  } else {
    steps.push('build:skipped');
  }

  const cliEntry = path.join(rootDir, 'packages', 'cli', 'dist', 'index.js');
  const migrateArgs = [cliEntry, 'migrate'];
  const migrateEnv = {
    ...mergedEnv,
    DATABASE_URL: adminUrl,
    ...(appPassword ? { CRM_APP_PASSWORD: appPassword } : {}),
  };

  if (opts.dryRun) {
    steps.push('migrate:would_run');
    log('[setup] [dry-run] Would run PostgreSQL 18 migrations and crm_app role provisioning');
  } else {
    log('[setup] Running PostgreSQL 18 migrations and provisioning crm_app...');
    runCommand(process.execPath, migrateArgs, { cwd: rootDir, env: migrateEnv, spawnSyncImpl });
    steps.push('migrate:completed');
  }

  const packFile = path.join(rootDir, 'packs', 'b2b-core.crm.json');
  if (opts.mode === 'seed') {
    const seedArgs = [cliEntry, 'seed', '--org', orgId, '--pack', 'b2b-core'];
    const seedEnv = {
      ...mergedEnv,
      DATABASE_URL: appUrl,
      ...(portalSecret ? { CRM_PORTAL_SIGNING_SECRET: portalSecret } : {}),
    };
    if (opts.dryRun) {
      steps.push('seed:would_run');
      log(`[setup] [dry-run] Would seed realistic B2B SaaS dataset (org=${orgId}, pack=b2b-core)`);
    } else {
      log(`[setup] Seeding realistic B2B SaaS dataset (org=${orgId})...`);
      runCommand(process.execPath, seedArgs, { cwd: rootDir, env: seedEnv, spawnSyncImpl });
      steps.push('seed:completed');
    }
  } else {
    const applyArgs = [cliEntry, 'apply', packFile, '--org', orgId, '--dry-run=false'];
    const applyEnv = {
      ...mergedEnv,
      DATABASE_URL: appUrl,
    };
    if (opts.dryRun) {
      steps.push('empty_bootstrap:would_run');
      log(`[setup] [dry-run] Would bootstrap empty schema and pipeline (org=${orgId}, zero demo records)`);
    } else {
      log(`[setup] Bootstrapping empty schema and default pipeline (org=${orgId})...`);
      runCommand(process.execPath, applyArgs, { cwd: rootDir, env: applyEnv, spawnSyncImpl });
      steps.push('empty_bootstrap:completed');
    }
  }

  log('');
  log(opts.dryRun ? '[setup] Dry run complete.' : '[setup] Archway CRM local setup complete.');
  log('Start all services with: pnpm run dev');
  log(`  Web App:      ${LOCAL_URLS.app}`);
  log(`  API Explorer: ${LOCAL_URLS.docs}`);
  log(`  MCP Endpoint: ${LOCAL_URLS.mcp}`);
  log(`  Portals:      ${LOCAL_URLS.portals}`);

  return { exitCode: 0, steps };
}

const isCliEntry =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCliEntry) {
  const rootDir = process.env.CRM_SETUP_ROOT_DIR?.trim() || DEFAULT_ROOT;
  runLocalSetup(process.argv.slice(2), { rootDir })
    .then((res) => process.exit(res.exitCode))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
