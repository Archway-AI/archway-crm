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

function skipToNextLine(text: string, start: number): number {
  let i = start;
  while (i < text.length && text[i] !== '\n') {
    i += 1;
  }
  return i < text.length ? i + 1 : i;
}

export function parseDotEnvContent(content: string): Record<string, string> {
  const out: Record<string, string> = {};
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

    let eqIdx = -1;
    let lineEnd = i;
    while (lineEnd < len && normalized[lineEnd] !== '\n' && normalized[lineEnd] !== '\r') {
      if (eqIdx === -1 && normalized[lineEnd] === '=') {
        eqIdx = lineEnd;
      }
      lineEnd += 1;
    }
    if (eqIdx <= i) {
      i = skipToNextLine(normalized, lineEnd);
      continue;
    }

    const key = normalized.slice(i, eqIdx).trim();
    if (!VALID_ENV_KEY_RE.test(key)) {
      i = skipToNextLine(normalized, lineEnd);
      continue;
    }

    let valStart = eqIdx + 1;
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
        const ch = normalized[j]!;
        if (quote === '"' && ch === '\\' && j + 1 < len && normalized[j + 1] !== '\n' && normalized[j + 1] !== '\r') {
          j += 2;
          continue;
        }
        if (ch === quote) {
          break;
        }
        j += 1;
      }
      const inner = normalized.slice(valStart + 1, j).replace(/\r\n/g, '\n');
      out[key] = quote === '"' ? unescapeDoubleQuoted(inner) : inner;
      i = skipToNextLine(normalized, j < len ? j + 1 : j);
      continue;
    }

    const rawValue = normalized.slice(valStart, lineEnd).trim();
    // Strip inline comments only when '#' is preceded by whitespace so URL fragments/passwords stay intact.
    const commentMatch = /\s+#/.exec(rawValue);
    out[key] = (commentMatch ? rawValue.slice(0, commentMatch.index) : rawValue).trim();
    i = skipToNextLine(normalized, lineEnd);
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
