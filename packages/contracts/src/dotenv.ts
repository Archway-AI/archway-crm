import { existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface LoadRootEnvOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fileName?: string;
  maxDepth?: number;
}

export interface LoadRootEnvResult {
  loaded: boolean;
  skipped: boolean;
  envPath: string | null;
  loadedKeys: string[];
}

const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function unescapeDoubleQuoted(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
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

function parseQuotedValue(raw: string, quote: '"' | "'"): string {
  let i = 1;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (quote === '"' && ch === '\\' && i + 1 < raw.length) {
      i += 2;
      continue;
    }
    if (ch === quote) {
      const inner = raw.slice(1, i);
      return quote === '"' ? unescapeDoubleQuoted(inner) : inner;
    }
    i += 1;
  }
  const inner = raw.slice(1);
  return quote === '"' ? unescapeDoubleQuoted(inner) : inner;
}

export function parseDotEnvContent(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const normalized = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  for (const rawLine of normalized.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const withoutExport = trimmed.startsWith('export ') || trimmed.startsWith('export\t')
      ? trimmed.slice(6).trimStart()
      : trimmed;
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = withoutExport.slice(0, eqIdx).trim();
    if (!VALID_ENV_KEY_RE.test(key)) continue;
    const rawValue = withoutExport.slice(eqIdx + 1).trim();
    if (!rawValue) {
      out[key] = '';
      continue;
    }
    if (rawValue[0] === '"' || rawValue[0] === "'") {
      out[key] = parseQuotedValue(rawValue, rawValue[0]);
      continue;
    }
    // Strip inline comments only when '#' is preceded by whitespace so URL fragments/passwords stay intact.
    const commentMatch = /\s+#/.exec(rawValue);
    out[key] = (commentMatch ? rawValue.slice(0, commentMatch.index) : rawValue).trim();
  }
  return out;
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isWorkspaceRoot(dir: string): boolean {
  return (
    existsSync(path.join(dir, 'pnpm-workspace.yaml')) ||
    existsSync(path.join(dir, '.git'))
  );
}

function findRootEnvPath(startDir: string, fileName: string, maxDepth: number): string | null {
  const resolvedStart = path.resolve(startDir);
  const resolvedTmp = path.resolve(tmpdir());
  const startedInsideTmp =
    resolvedStart === resolvedTmp || resolvedStart.startsWith(`${resolvedTmp}${path.sep}`);

  let current = resolvedStart;
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    const candidate = path.join(current, fileName);
    if (isFile(candidate)) {
      return candidate;
    }
    if (isWorkspaceRoot(current)) {
      break;
    }
    if (startedInsideTmp && current === resolvedTmp) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    if (startedInsideTmp && parent === resolvedTmp) {
      break;
    }
    current = parent;
  }
  return null;
}

/**
 * Loads variables from the nearest workspace root `.env` file into `env` (default `process.env`)
 * without ever overwriting keys already present in `env` (including explicit empty-string overrides).
 * Set `CRM_SKIP_DOTENV=1` to disable loading.
 */
export function loadRootEnvIfPresent(opts: LoadRootEnvOptions = {}): LoadRootEnvResult {
  const env = opts.env ?? process.env;
  const skipFlag = (env.CRM_SKIP_DOTENV ?? '').trim().toLowerCase();
  if (skipFlag === '1' || skipFlag === 'true') {
    return { loaded: false, skipped: true, envPath: null, loadedKeys: [] };
  }

  const startDir = opts.cwd ?? process.cwd();
  const fileName = opts.fileName ?? '.env';
  const maxDepth = Math.max(0, Math.trunc(opts.maxDepth ?? 8));
  const envPath = findRootEnvPath(startDir, fileName, maxDepth);
  if (!envPath) {
    return { loaded: false, skipped: false, envPath: null, loadedKeys: [] };
  }

  const parsed = parseDotEnvContent(readFileSync(envPath, 'utf8'));
  const loadedKeys: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      continue;
    }
    env[key] = value;
    loadedKeys.push(key);
  }

  return {
    loaded: true,
    skipped: false,
    envPath,
    loadedKeys,
  };
}
