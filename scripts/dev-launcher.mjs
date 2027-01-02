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

function skipToNextLine(text, start) {
  let i = start;
  while (i < text.length && text[i] !== '\n') {
    i += 1;
  }
  return i < text.length ? i + 1 : i;
}

export function parseDotEnv(content) {
  const out = {};
  const normalized = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const len = normalized.length;
  let i = 0;

  while (i < len) {
    while (i < len && (normalized[i] === ' ' || normalized[i] === '\t' || normalized[i] === '\r' || normalized[i] === '\n')) {
      i += 1;
    }
    if (i >= len) break;
    if (normalized[i] === '#') {
      i = skipToNextLine(normalized, i);
      continue;
    }
    if (
      normalized.startsWith('export', i) &&
      i + 6 < len &&
      (normalized[i + 6] === ' ' || normalized[i + 6] === '\t')
    ) {
      i += 6;
      while (i < len && (normalized[i] === ' ' || normalized[i] === '\t')) {
        i += 1;
      }
    }

    let eq = -1;
    let lineEnd = i;
    while (lineEnd < len && normalized[lineEnd] !== '\n' && normalized[lineEnd] !== '\r') {
      if (eq === -1 && normalized[lineEnd] === '=') {
        eq = lineEnd;
      }
      lineEnd += 1;
    }
    if (eq <= i) {
      i = skipToNextLine(normalized, lineEnd);
      continue;
    }

    const key = normalized.slice(i, eq).trim();
    if (!VALID_ENV_KEY_RE.test(key)) {
      i = skipToNextLine(normalized, lineEnd);
      continue;
    }

    let valStart = eq + 1;
    while (valStart < lineEnd && (normalized[valStart] === ' ' || normalized[valStart] === '\t')) {
      valStart += 1;
    }
    if (valStart >= lineEnd) {
      out[key] = '';
      i = skipToNextLine(normalized, lineEnd);
      continue;
    }

    const quote = normalized[valStart];
    if (quote === '"' || quote === "'") {
      let j = valStart + 1;
      while (j < len) {
        const ch = normalized[j];
        if (quote === '"' && ch === '\\' && j + 1 < len && normalized[j + 1] !== '\n' && normalized[j + 1] !== '\r') {
          j += 2;
          continue;
        }
        if (ch === quote) break;
        j += 1;
      }
      const inner = normalized.slice(valStart + 1, j).replace(/\r\n/g, '\n');
      out[key] = quote === '"' ? unescapeDoubleQuoted(inner) : inner;
      i = skipToNextLine(normalized, j < len ? j + 1 : j);
      continue;
    }

    const rawValue = normalized.slice(valStart, lineEnd).trim();
    const commentMatch = /\s+#/.exec(rawValue);
    out[key] = (commentMatch ? rawValue.slice(0, commentMatch.index) : rawValue).trim();
    i = skipToNextLine(normalized, lineEnd);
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
