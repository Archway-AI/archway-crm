#!/usr/bin/env node
/**
 * Workspace dev/start launcher that loads root `.env` (without overriding explicit shell
 * environment variables) before invoking pnpm across all CRM services so fresh-shell
 * `pnpm run setup && pnpm run dev` works with zero manual `source .env` step.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const TARGET_COMMANDS = Object.freeze({
  dev: [
    '--parallel',
    '--filter',
    '@archwayai/crm-api',
    '--filter',
    '@archwayai/crm-workers',
    '--filter',
    '@archwayai/crm-app',
    '--filter',
    '@archwayai/crm-portals',
    'dev',
  ],
  'dev:api': ['--filter', '@archwayai/crm-api', 'dev'],
  'dev:worker': ['--filter', '@archwayai/crm-workers', 'dev'],
  'dev:app': ['--filter', '@archwayai/crm-app', 'dev'],
  'dev:portals': ['--filter', '@archwayai/crm-portals', 'dev'],
  start: [
    '--parallel',
    '--filter',
    '@archwayai/crm-api',
    '--filter',
    '@archwayai/crm-workers',
    '--filter',
    '@archwayai/crm-app',
    '--filter',
    '@archwayai/crm-portals',
    'start',
  ],
  'start:api': ['--filter', '@archwayai/crm-api', 'start'],
  'start:worker': ['--filter', '@archwayai/crm-workers', 'start'],
  'start:app': ['--filter', '@archwayai/crm-app', 'start'],
  'start:portals': ['--filter', '@archwayai/crm-portals', 'start'],
});

function unescapeDoubleQuoted(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === 'n') {
        out += '\n';
        i += 1;
        continue;
      }
      if (next === 'r') {
        out += '\r';
        i += 1;
        continue;
      }
      if (next === 't') {
        out += '\t';
        i += 1;
        continue;
      }
      if (next === '"' || next === '\\' || next === '$') {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function parseDotEnv(content) {
  const out = {};
  const normalized = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  for (const rawLine of normalized.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const withoutExport =
      trimmed.startsWith('export ') || trimmed.startsWith('export\t')
        ? trimmed.slice(6).trimStart()
        : trimmed;
    const eq = withoutExport.indexOf('=');
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    if (!VALID_ENV_KEY_RE.test(key)) continue;
    const rawValue = withoutExport.slice(eq + 1).trim();
    if (!rawValue) {
      out[key] = '';
      continue;
    }
    if (rawValue[0] === '"' || rawValue[0] === "'") {
      const quote = rawValue[0];
      let i = 1;
      while (i < rawValue.length) {
        if (quote === '"' && rawValue[i] === '\\' && i + 1 < rawValue.length) {
          i += 2;
          continue;
        }
        if (rawValue[i] === quote) break;
        i += 1;
      }
      const inner = rawValue.slice(1, i);
      out[key] = quote === '"' ? unescapeDoubleQuoted(inner) : inner;
      continue;
    }
    const commentMatch = /\s+#/.exec(rawValue);
    out[key] = (commentMatch ? rawValue.slice(0, commentMatch.index) : rawValue).trim();
  }
  return out;
}

export function buildLauncherEnv(baseEnv = process.env, rootDir = ROOT_DIR) {
  const merged = { ...baseEnv };
  const skip = (merged.CRM_SKIP_DOTENV ?? '').trim().toLowerCase();
  if (skip === '1' || skip === 'true') {
    return merged;
  }
  const envPath = path.join(rootDir, '.env');
  if (existsSync(envPath) && statSync(envPath).isFile()) {
    const parsed = parseDotEnv(readFileSync(envPath, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (!Object.prototype.hasOwnProperty.call(merged, key)) {
        merged[key] = value;
      }
    }
  }
  return merged;
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const target = process.argv[2] ?? 'dev';
  const pnpmArgs = TARGET_COMMANDS[target];
  if (!pnpmArgs) {
    console.error(
      `[dev-launcher] Unknown target '${target}'. Expected one of: ${Object.keys(TARGET_COMMANDS).join(', ')}`,
    );
    process.exit(2);
  }
  const extraArgs = process.argv.slice(3);
  const child = spawn('pnpm', [...pnpmArgs, ...extraArgs], {
    cwd: ROOT_DIR,
    env: buildLauncherEnv(process.env, ROOT_DIR),
    stdio: 'inherit',
  });
  const forward = (signal) => {
    if (!child.killed) child.kill(signal);
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}
