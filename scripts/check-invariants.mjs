#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERIFIED_MIT_LICENSE_FILE_SHA256 = new Map([
  ['zod-to-ts@1.2.0', '901eb546213d344758178277346c83df776b3566895c507a82ee36447c6662ba'],
]);

const ALLOWED_SPDX_LICENSES = new Set([
  'mit',
  'mit-0',
  'apache-2.0',
  'bsd-1-clause',
  'bsd-2-clause',
  'bsd-2-clause-patent',
  'bsd-3-clause',
  'bsd-3-clause-clear',
  'isc',
  '0bsd',
  'unlicense',
  'zlib',
  'unicode-3.0',
  'unicode-dfs-2016',
  'mpl-2.0',
  'cdla-permissive-1.0',
  'cdla-permissive-2.0',
  'bsl-1.0',
  'cc0-1.0',
  'cc-by-4.0',
  'blueoak-1.0.0',
  'python-2.0',
  'wtfpl',
  'openssl',
  'postgresql',
]);

const ALLOWED_LGPL_LICENSES = new Set([
  'lgpl-2.1',
  'lgpl-2.1-only',
  'lgpl-2.1-or-later',
  'lgpl-3.0',
  'lgpl-3.0-only',
  'lgpl-3.0-or-later',
]);

const ALLOWED_SPDX_EXCEPTIONS = new Set([
  'llvm-exception',
  'swift-exception',
  'u-boot-exception-2.0',
]);

const MONEY_COL_RE =
  /(?:^|_)(?:amount|price|cost|fee|total|subtotal|discount|tax|revenue|arr|mrr|quota|budget|balance|cents)(?:$|_)/i;

const LOCAL_WORKSTATION_PATH_RE = new RegExp(
  '(?:file:///' + 'Users/|(?:^|[^A-Za-z0-9._/-])/' + 'Users/)',
);
const LOCAL_PATH_SKIP_DIRS = new Set(['node_modules', 'target', '.git', '.next', 'dist', '.astro']);

const REQUIRED_COMPOSE_MAIL_PROVIDER_ENVS = [
  'RESEND_API_KEY',
  'AWS_SES_REGION',
  'AWS_SES_ACCESS_KEY_ID',
  'AWS_SES_SECRET_ACCESS_KEY',
  'AWS_SES_SESSION_TOKEN',
];
const REQUIRED_COMPOSE_SLACK_ENVS = [
  'CRM_SLACK_BOT_TOKEN',
  'CRM_SLACK_SIGNING_SECRET',
  'CRM_SLACK_WEBHOOK_URL',
];
const COMPOSE_MAIL_SERVICES = ['crm-api', 'crm-worker'];

function tokenizeSpdx(expr, { allowCargoSlash = false } = {}) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'LPAREN', value: '(' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'RPAREN', value: ')' });
      i += 1;
      continue;
    }
    if (ch === '/') {
      if (!allowCargoSlash) return null;
      tokens.push({ type: 'OR', value: '/' });
      i += 1;
      continue;
    }
    if (/[A-Za-z0-9]/.test(ch)) {
      const start = i;
      while (i < expr.length && /[A-Za-z0-9.-]/.test(expr[i])) i += 1;
      const base = expr.slice(start, i);
      let hasPlus = false;
      if (expr[i] === '+') {
        hasPlus = true;
        i += 1;
        if (i < expr.length && /[A-Za-z0-9.+-]/.test(expr[i])) return null;
      }
      const upper = base.toUpperCase();
      if (!hasPlus && (upper === 'AND' || upper === 'OR' || upper === 'WITH')) {
        tokens.push({ type: upper, value: base });
      } else {
        tokens.push({ type: 'ID', value: base, hasPlus });
      }
      continue;
    }
    return null;
  }
  return tokens;
}

export function evaluateSpdxLicense(expression, { allowLgpl = false, allowCargoSlash = false } = {}) {
  if (typeof expression !== 'string' || !expression.trim()) {
    return { allowed: false, valid: false, reason: 'empty license expression' };
  }
  const normalized = expression.trim();
  if (/^public\s+domain$/i.test(normalized)) {
    return { allowed: true, valid: true };
  }
  const tokens = tokenizeSpdx(normalized, { allowCargoSlash });
  if (!tokens || tokens.length === 0) {
    return { allowed: false, valid: false, reason: 'invalid SPDX token syntax' };
  }
  let pos = 0;
  let syntaxError = null;
  const peek = () => tokens[pos];

  function parseOr() {
    let result = parseAnd();
    while (!syntaxError && peek()?.type === 'OR') {
      pos += 1;
      const right = parseAnd();
      result = result || right;
    }
    return result;
  }

  function parseAnd() {
    let result = parseAtom();
    while (!syntaxError && peek()?.type === 'AND') {
      pos += 1;
      const right = parseAtom();
      result = result && right;
    }
    return result;
  }

  function parseAtom() {
    const tok = peek();
    if (!tok) {
      syntaxError = 'unexpected end of SPDX expression';
      return false;
    }
    if (tok.type === 'LPAREN') {
      pos += 1;
      const inner = parseOr();
      if (syntaxError) return false;
      if (peek()?.type !== 'RPAREN') {
        syntaxError = 'unclosed parenthesis in SPDX expression';
        return false;
      }
      pos += 1;
      return inner;
    }
    if (tok.type !== 'ID') {
      syntaxError = `unexpected token "${tok.value}"`;
      return false;
    }
    pos += 1;
    const baseKey = tok.value.toLowerCase();
    const baseAllowed = ALLOWED_SPDX_LICENSES.has(baseKey) || (allowLgpl && ALLOWED_LGPL_LICENSES.has(baseKey));
    if (peek()?.type === 'WITH') {
      pos += 1;
      const exc = peek();
      if (!exc || exc.type !== 'ID' || exc.hasPlus) {
        syntaxError = 'expected SPDX exception identifier after WITH';
        return false;
      }
      pos += 1;
      return baseAllowed && ALLOWED_SPDX_EXCEPTIONS.has(exc.value.toLowerCase());
    }
    return baseAllowed;
  }

  const allowed = parseOr();
  if (syntaxError) return { allowed: false, valid: false, reason: syntaxError };
  if (pos !== tokens.length) return { allowed: false, valid: false, reason: `unexpected trailing token "${tokens[pos].value}"` };
  return { allowed, valid: true };
}

function stripSqlComments(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, '');
}

export function checkNoEnterpriseDirs(root = ROOT) {
  const errors = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === '.git' || entry.name === '.next') continue;
      const full = path.join(dir, entry.name);
      if (!entry.isDirectory()) continue;
      if (entry.name === 'ee' || entry.name === 'enterprise') {
        errors.push(`[oss-only] Forbidden enterprise directory ${path.relative(root, full)}. Keep all code Apache-2.0 open source.`);
      } else {
        stack.push(full);
      }
    }
  }
  return errors;
}

function collectLocalPathCandidateFiles(root) {
  if (existsSync(path.join(root, '.git'))) {
    const raw = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    return raw.split('\0').filter(Boolean);
  }
  const files = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (LOCAL_PATH_SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  }
  return files.sort();
}

export function checkNoLocalWorkstationPaths(root = ROOT) {
  const errors = [];
  for (const relPath of collectLocalPathCandidateFiles(root)) {
    const full = path.join(root, relPath);
    const stat = statSync(full, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    const buf = readFileSync(full);
    if (buf.includes(0)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (LOCAL_WORKSTATION_PATH_RE.test(lines[i])) {
        errors.push(
          `[no-local-paths] ${relPath}:${i + 1} contains a local workstation path. Use a relative repository link or neutral reference instead.`,
        );
      }
    }
  }
  return errors;
}

export function checkSqlMultiTenancyAndCredentials(sqlDir = path.join(ROOT, 'sql')) {
  const errors = [];
  if (!existsSync(sqlDir)) {
    return ['[sql-rls] Missing sql/ directory.'];
  }
  const files = readdirSync(sqlDir).filter(f => f.endsWith('.sql')).sort();
  const seenPrefixes = new Map();
  let prevSeq = 0;
  for (const file of files) {
    if (!/^\d/.test(file)) continue;
    const match = /^(\d{4})_.+\.sql$/.exec(file);
    if (!match) {
      errors.push(`[sql-migrations] Invalid migration filename sql/${file}: expected 4-digit prefix NNNN_<name>.sql.`);
      continue;
    }
    const prefix = match[1];
    const existing = seenPrefixes.get(prefix);
    if (existing) {
      errors.push(`[sql-migrations] Duplicate migration prefix ${prefix}: sql/${existing} and sql/${file}.`);
      continue;
    }
    const seq = Number(prefix);
    if (seq <= prevSeq) {
      errors.push(`[sql-migrations] Migration sql/${file} is not strictly ascending after ${String(prevSeq).padStart(4, '0')}.`);
    } else if (prevSeq > 0 && seq !== prevSeq + 1) {
      errors.push(`[sql-migrations] Non-contiguous migration sql/${file}: expected ${String(prevSeq + 1).padStart(4, '0')}_<name>.sql after ${String(prevSeq).padStart(4, '0')}.`);
    }
    seenPrefixes.set(prefix, file);
    prevSeq = seq;
  }

  // Frozen historical migration SHA-256 verification (prevents ledger checksum drift such as private 0026 edits).
  const frozenPath = path.join(sqlDir, 'frozen-migrations.json');
  if (existsSync(frozenPath)) {
    let frozen;
    try {
      frozen = JSON.parse(readFileSync(frozenPath, 'utf8'));
    } catch (err) {
      errors.push(`[sql-frozen] Invalid sql/frozen-migrations.json: ${err instanceof Error ? err.message : String(err)}`);
      frozen = null;
    }
    if (frozen && typeof frozen === 'object' && !Array.isArray(frozen)) {
      for (const [filename, expectedDigest] of Object.entries(frozen)) {
        const target = path.join(sqlDir, filename);
        if (!existsSync(target)) {
          errors.push(`[sql-frozen] Frozen historical migration sql/${filename} is missing. Restore it and add a new forward-only migration instead.`);
          continue;
        }
        const actualDigest = createHash('sha256').update(readFileSync(target, 'utf8')).digest('hex');
        if (actualDigest !== expectedDigest) {
          errors.push(`[sql-frozen] Historical migration sql/${filename} was modified (expected ${expectedDigest}, got ${actualDigest}). Never edit frozen migrations listed in sql/frozen-migrations.json; add a new forward-only migration instead.`);
        }
      }
    }
  }

  const migrationAndRoleFiles = files.filter((f) => f !== 'schema.sql');
  const combined = migrationAndRoleFiles.map(f => readFileSync(path.join(sqlDir, f), 'utf8')).join('\n');
  const tables = new Set();
  for (const match of combined.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-z0-9_]+)/gi)) {
    tables.add(match[1]);
  }
  if (tables.size === 0) errors.push('[sql-rls] No SQL tables found in sql/*.sql.');

  const rlsLoopTables = new Set();
  for (const match of combined.matchAll(/ARRAY\[([^\]]+)\]/g)) {
    const blockStart = Math.max(0, match.index - 200);
    const blockEnd = Math.min(combined.length, match.index + 2400);
    const around = combined.slice(blockStart, blockEnd);
    if (
      /FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(around) &&
      /ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(around) &&
      /(?:current_setting\(''app\.org_id'',\s*true\)|current_setting\('app\.org_id',\s*true\)|(?:public\.)?archway_org_id\(\))/i.test(around)
    ) {
      for (const name of match[1].matchAll(/'([a-z0-9_]+)'/g)) rlsLoopTables.add(name[1]);
    }
  }

  for (const table of tables) {
    if (rlsLoopTables.has(table)) continue;
    const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hasEnable = new RegExp(`ALTER\\s+TABLE\\s+(?:public\\.)?${escaped}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(combined);
    const hasForce = new RegExp(`ALTER\\s+TABLE\\s+(?:public\\.)?${escaped}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(combined);
    const hasPolicy = new RegExp(`CREATE\\s+POLICY\\s+\\S+\\s+ON\\s+(?:public\\.)?${escaped}[\\s\\S]{0,300}(?:current_setting\\('app\\.org_id',\\s*true\\)|(?:public\\.)?archway_org_id\\(\\))`, 'i').test(combined);
    if (!hasEnable || !hasForce || !hasPolicy) {
      errors.push(`[sql-rls] Table public.${table} lacks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY, or tenant_isolation policy scoped to public.archway_org_id() / current_setting('app.org_id', true).`);
    }
  }

  const setupPath = path.join(sqlDir, 'setup-app-role.sql');
  if (!existsSync(setupPath)) {
    errors.push('[sql-role] Missing sql/setup-app-role.sql enforcing NOSUPERUSER NOBYPASSRLS.');
  } else {
    const setupSql = readFileSync(setupPath, 'utf8');
    if (!/NOSUPERUSER\s+NOBYPASSRLS/i.test(setupSql) || !/rolsuper|rolbypassrls/i.test(setupSql)) {
      errors.push('[sql-role] sql/setup-app-role.sql must enforce NOSUPERUSER NOBYPASSRLS and reject privileged attributes.');
    }
  }

  const forbiddenColumn = /\b(api_key|access_token|refresh_token|private_key|client_secret|oauth_token|bearer_token|password)\b/i;
  for (const file of migrationAndRoleFiles) {
    if (file === 'setup-app-role.sql' || file === 'setup-backup-role.sql') continue;
    const text = readFileSync(path.join(sqlDir, file), 'utf8');
    const sqlNoComments = stripSqlComments(text);
    const seqMatch = /^(\d{4})_/.exec(file);
    const seqNum = seqMatch ? Number(seqMatch[1]) : 0;

    for (const match of sqlNoComments.matchAll(/(?:CREATE\s+TABLE[\s\S]*?\([\s\S]*?\);|ALTER\s+TABLE[^;]*ADD\s+COLUMN[^;]*;)/gi)) {
      const ddl = match[0];
      if (/^CREATE\s+TABLE/i.test(ddl) && !/org_id\s+text\s+(?:NOT\s+NULL|PRIMARY\s+KEY)\s+CHECK\s*\(\s*org_id\s*~/i.test(ddl)) {
        errors.push(`[sql-org-check] sql/${file} defines a table without org_id regex CHECK constraint.`);
      }
      const bad = ddl.match(forbiddenColumn);
      if (bad && !new RegExp(`\\b${bad[1]}_(?:ref|hash|sha256)\\b`, 'i').test(ddl)) {
        errors.push(`[no-provider-creds] sql/${file} defines potential raw credential column "${bad[1]}". Store third-party credentials behind *_ref or *_hash columns only.`);
      }
      // Reject naive timestamp without time zone columns.
      if (/\btimestamp(?:\s*\(\s*\d+\s*\))?\s+without\s+time\s+zone\b/i.test(ddl) || /\btimestamp\b(?!\s*(?:\(\s*\d+\s*\)\s*)?with\s+time\s+zone\b)(?!tz\b)/i.test(ddl)) {
        errors.push(`[sql-timestamp] sql/${file} defines a naive timestamp column without time zone. Use timestamptz instead.`);
      }
      // Reject floating-point types on monetary columns.
      for (const colDef of ddl.matchAll(/\b([a-z][a-z0-9_]*)\s+(real|double\s+precision|float4|float8)\b/gi)) {
        if (MONEY_COL_RE.test(colDef[1])) {
          errors.push(`[sql-money] sql/${file} defines monetary column "${colDef[1]}" with floating-point type "${colDef[2]}". Store integer minor units (bigint/integer) instead.`);
        }
      }
    }

    // Migrations >= 0020 must pin search_path and revoke PUBLIC on every SECURITY DEFINER function.
    if (seqNum >= 20) {
      for (const fnMatch of sqlNoComments.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?([a-z0-9_]+)\s*\(([^)]*)\)([\s\S]*?)\bAS\s+\$/gi)) {
        const fnName = fnMatch[1];
        const header = fnMatch[3];
        if (!/\bSECURITY\s+DEFINER\b/i.test(header)) continue;
        if (!/\bSET\s+search_path\s*=\s*pg_catalog\s*,\s*pg_temp\b/i.test(header)) {
          errors.push(`[sql-definer] sql/${file} defines SECURITY DEFINER function public.${fnName} without SET search_path = pg_catalog, pg_temp.`);
        }
        const escapedFn = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const revokeRe = new RegExp(`REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+(?:public\\.)?${escapedFn}\\s*\\([^)]*\\)\\s+FROM\\s+PUBLIC`, 'i');
        if (!revokeRe.test(sqlNoComments)) {
          errors.push(`[sql-definer] sql/${file} defines SECURITY DEFINER function public.${fnName} without REVOKE ALL ON FUNCTION public.${fnName}(...) FROM PUBLIC.`);
        }
      }
    }

    // Forward migrations >= 0025 must use (SELECT public.archway_org_id()) and document every new crm_* table.
    if (seqNum >= 25) {
      if (/(?:CREATE|ALTER)\s+POLICY[\s\S]{0,400}current_setting\s*\(\s*'app\.org_id'/i.test(sqlNoComments)) {
        errors.push(`[sql-rls-helper] sql/${file} uses raw current_setting('app.org_id', ...) in a policy. Use (SELECT public.archway_org_id()) for PG18 InitPlan optimization.`);
      }
      for (const tblMatch of sqlNoComments.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?(crm_[a-z0-9_]+)/gi)) {
        const tbl = tblMatch[1];
        const escapedTbl = tbl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (!new RegExp(`COMMENT\\s+ON\\s+TABLE\\s+(?:public\\.)?${escapedTbl}\\s+IS\\s+'`, 'i').test(sqlNoComments)) {
          errors.push(`[sql-comments] sql/${file} creates public.${tbl} without a COMMENT ON TABLE description.`);
        }
      }
    }
  }
  return errors;
}

export function computeMigrationManifestDigest(sqlDir = path.join(ROOT, 'sql')) {
  if (!existsSync(sqlDir)) {
    return { count: 0, digest: null, files: [] };
  }
  const files = readdirSync(sqlDir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (files.length === 0) {
    return { count: 0, digest: null, files: [] };
  }
  const manifestLines = files.map((file) => {
    const fileSha = createHash('sha256').update(readFileSync(path.join(sqlDir, file))).digest('hex');
    return `${fileSha}  sql/${file}`;
  });
  const digest = createHash('sha256').update(`${manifestLines.join('\n')}\n`, 'utf8').digest('hex');
  return { count: files.length, digest, files };
}

export function checkDeployMigrationDigestParity(root = ROOT, sqlDir = path.join(root, 'sql')) {
  const errors = [];
  const deployDir = path.join(root, 'deploy');
  if (!existsSync(deployDir)) return errors;

  const deployDocPath = path.join(deployDir, 'DEPLOY.md');
  if (!existsSync(deployDocPath)) {
    return ['[deploy-migrations] Missing deploy/DEPLOY.md.'];
  }

  const { count, digest } = computeMigrationManifestDigest(sqlDir);
  if (count === 0 || !digest) {
    return ['[deploy-migrations] No numbered sql/NNNN_*.sql migrations found.'];
  }

  const deployMd = readFileSync(deployDocPath, 'utf8');
  const countPattern = new RegExp(`\\b${count}(?:-file|\\s+(?:sql\\s+)?migrations?)\\b`, 'i');
  if (!countPattern.test(deployMd)) {
    errors.push(
      `[deploy-migrations] deploy/DEPLOY.md does not document the current migration count (${count}-file digest). Update deploy/DEPLOY.md to match sql/[0-9][0-9][0-9][0-9]_*.sql.`,
    );
  }
  if (!deployMd.includes(digest)) {
    errors.push(
      `[deploy-migrations] deploy/DEPLOY.md does not contain the computed ${count}-file migration manifest SHA-256 digest ${digest}. Update deploy/DEPLOY.md to match sql/[0-9][0-9][0-9][0-9]_*.sql.`,
    );
  }
  return errors;
}

function parseComposeServiceEnvMaps(composeYaml) {
  const lines = composeYaml.split(/\r?\n/);
  const serviceEnvs = new Map();
  let servicesIndent = null;
  let currentService = null;
  let currentServiceIndent = null;
  let inEnvironment = false;
  let environmentIndent = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (servicesIndent === null) {
      if (/^services\s*:\s*(?:#.*)?$/.test(trimmed)) {
        servicesIndent = indent;
      }
      continue;
    }

    if (indent <= servicesIndent) {
      servicesIndent = null;
      currentService = null;
      currentServiceIndent = null;
      inEnvironment = false;
      environmentIndent = null;
      if (/^services\s*:\s*(?:#.*)?$/.test(trimmed)) {
        servicesIndent = indent;
      }
      continue;
    }

    if (currentServiceIndent === null || indent === currentServiceIndent) {
      const svcMatch = /^([A-Za-z0-9_.-]+)\s*:\s*(?:#.*)?$/.exec(trimmed);
      if (svcMatch) {
        currentService = svcMatch[1];
        currentServiceIndent = indent;
        if (!serviceEnvs.has(currentService)) serviceEnvs.set(currentService, new Map());
        inEnvironment = false;
        environmentIndent = null;
        continue;
      }
    }

    if (!currentService) continue;

    if (inEnvironment) {
      if (indent < environmentIndent || (indent === environmentIndent && !trimmed.startsWith('-'))) {
        inEnvironment = false;
        environmentIndent = null;
      } else {
        const envMap = serviceEnvs.get(currentService);
        if (trimmed.startsWith('-')) {
          const item = trimmed.slice(1).trim().replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
          const listMatch = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s*=\s*(.*))?$/.exec(item);
          if (listMatch) {
            const key = listMatch[1];
            const val = listMatch[2] === undefined ? `\${${key}}` : listMatch[2].trim();
            envMap.set(key, val);
            continue;
          }
        }
        const mapMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(trimmed);
        if (mapMatch) {
          const key = mapMatch[1];
          const val = mapMatch[2].replace(/\s+#.*$/, '').trim();
          envMap.set(key, val);
          continue;
        }
      }
    }

    if (!inEnvironment && /^environment\s*:\s*(?:#.*)?$/.test(trimmed)) {
      inEnvironment = true;
      environmentIndent = indent;
    }
  }

  return serviceEnvs;
}

export function checkComposeMailProviderEnvParity(root = ROOT) {
  const errors = [];
  const deployDir = path.join(root, 'deploy');
  if (!existsSync(deployDir)) return errors;

  const composePath = path.join(deployDir, 'docker-compose.prod.yml');
  if (!existsSync(composePath)) {
    return ['[compose-env] Missing deploy/docker-compose.prod.yml.'];
  }

  const requiredVars = new Set(REQUIRED_COMPOSE_MAIL_PROVIDER_ENVS);
  const shadowPath = path.join(root, 'packages', 'mail', 'src', 'shadow.ts');
  if (existsSync(shadowPath)) {
    const shadowSrc = readFileSync(shadowPath, 'utf8');
    for (const match of shadowSrc.matchAll(/\benv\.((?:RESEND|AWS_SES)_[A-Z0-9_]+)\b/g)) {
      requiredVars.add(match[1]);
    }
  }
  const slackConnectorPath = path.join(root, 'packages', 'workers', 'src', 'slack-connector.ts');
  if (existsSync(slackConnectorPath)) {
    for (const envVar of REQUIRED_COMPOSE_SLACK_ENVS) {
      requiredVars.add(envVar);
    }
  }

  const serviceEnvs = parseComposeServiceEnvMaps(readFileSync(composePath, 'utf8'));
  for (const serviceName of COMPOSE_MAIL_SERVICES) {
    const envMap = serviceEnvs.get(serviceName);
    if (!envMap) {
      errors.push(`[compose-env] deploy/docker-compose.prod.yml is missing service "${serviceName}".`);
      continue;
    }
    for (const envVar of requiredVars) {
      const forwarded = envMap.get(envVar);
      if (forwarded === undefined) {
        errors.push(
          `[compose-env] deploy/docker-compose.prod.yml service "${serviceName}" does not forward ${envVar}. Add "${envVar}: \${${envVar}:-}" under services.${serviceName}.environment.`,
        );
        continue;
      }
      const unquoted = forwarded.replace(/^["']|["']$/g, '');
      const forwardsSameVar =
        unquoted === `$${envVar}` ||
        unquoted.includes(`\${${envVar}}`) ||
        unquoted.includes(`\${${envVar}:`) ||
        unquoted.includes(`\${${envVar}-`) ||
        unquoted.includes(`\${${envVar}?`) ||
        unquoted.includes(`\${${envVar}+`);
      if (!forwardsSameVar) {
        errors.push(
          `[compose-env] deploy/docker-compose.prod.yml service "${serviceName}" sets ${envVar} to "${forwarded}" instead of forwarding \${${envVar}:-}.`,
        );
      }
    }
  }

  return errors;
}

export function checkAgentPackIntegrity(root = ROOT) {
  const errors = [];
  const packDir = path.join(root, 'agent-pack');
  const manifestPath = path.join(packDir, 'archway.manifest.json');
  if (!existsSync(manifestPath)) return errors;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  for (const [name, meta] of Object.entries(manifest.files ?? {})) {
    const filePath = path.join(packDir, name);
    if (!existsSync(filePath)) {
      errors.push(`[agent-pack] Missing manifest file agent-pack/${name}.`);
      continue;
    }
    const buf = readFileSync(filePath);
    const actualSha = `sha256:${createHash('sha256').update(buf).digest('hex')}`;
    if (actualSha !== meta.sha256 || buf.length !== meta.bytes) {
      errors.push(`[agent-pack] Hash or byte mismatch for agent-pack/${name}. Update agent-pack/archway.manifest.json.`);
    }
  }
  return errors;
}

export function checkReleaseEvidenceParity(
  root = ROOT,
  { requireDist = process.env.CRM_REQUIRE_EVIDENCE_DIST === '1' } = {},
) {
  const evidencePath = path.join(root, 'docs', 'RELEASE-EVIDENCE.json');
  const generatorPath = path.join(root, 'scripts', 'generate-release-evidence.mjs');
  if (!existsSync(evidencePath) || !existsSync(generatorPath)) return [];
  const args = [generatorPath, '--check', '--root', root];
  if (!requireDist) args.push('--allow-missing-dist');
  const res = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
  if (res.status === 0) return [];
  const msg = (res.stderr || res.stdout || 'Release evidence drift detected.').trim();
  return msg
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => (line.startsWith('[release-evidence]') ? line : `[release-evidence] ${line}`));
}

const DOC_EVIDENCE_PARITY_FILES = [
  'README.md',
  'CONTRIBUTING.md',
  'docs/KNOWN-LIMITATIONS.md',
  'docs/database.md',
  'docs/ARCHITECTURE.md',
  'docs/OSS-RELEASE-CHECKLIST.md',
  'docs/COMPATIBILITY.md',
  'docs/LAUNCH-KIT.md',
];

export function checkDocEvidenceParity(root = ROOT) {
  const evidencePath = path.join(root, 'docs', 'RELEASE-EVIDENCE.json');
  if (!existsSync(evidencePath)) return [];

  let evidence;
  try {
    evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
  } catch (err) {
    return [`[doc-evidence-parity] Invalid docs/RELEASE-EVIDENCE.json: ${err instanceof Error ? err.message : String(err)}`];
  }

  const errors = [];
  const migrationsCount = Number(evidence.migrations_count);
  const migrationsSha = typeof evidence.migrations_sha256 === 'string' ? evidence.migrations_sha256 : '';
  const rlsTables = Number(evidence.rls_tenant_tables);
  const mcpTotal = Number(evidence.mcp?.total_tools);
  const founderJourneys = Number(evidence.suites?.founder_journeys);
  const browserFlows = Number(evidence.suites?.browser_e2e_flows);
  const openapiSchemas = Number(evidence.openapi?.schemas);
  const runtimeConformanceOps = Number(evidence.openapi?.openapi_runtime_conformance_operations_verified);
  const rawReceiptCommit =
    typeof evidence.docker_verification?.commit === 'string' &&
    /^[0-9a-f]{7,40}$/i.test(evidence.docker_verification.commit.trim())
      ? evidence.docker_verification.commit.trim()
      : '7cf01de';
  const shortReceiptCommit = rawReceiptCommit.slice(0, 7);
  const receiptCommitSuffix = rawReceiptCommit.slice(7);
  const historicalReceiptCommitRe = receiptCommitSuffix
    ? new RegExp(`\\b${shortReceiptCommit}(?:${receiptCommitSuffix})?\\b`, 'i')
    : new RegExp(`\\b${shortReceiptCommit}\\b`, 'i');
  const legacyDigest =
    typeof evidence.docker_verification?.migrations_sha256 === 'string' &&
    evidence.docker_verification.migrations_sha256 !== migrationsSha
      ? evidence.docker_verification.migrations_sha256
      : '9e16af7a4d8767a685488ec0b24419442a23d5ddbddc79b8e1c8cacc96902a2b';

  const stalePatterns = [];
  if (Number.isInteger(migrationsCount) && migrationsCount > 38) {
    for (let n = 38; n < migrationsCount; n += 1) {
      const padded = String(n).padStart(4, '0');
      stalePatterns.push({
        label: `stale migration count (${n})`,
        re: new RegExp(
          `(?:\\b${n}\`?(?:-file\\b|\\s+(?:forward-only\\s+|numbered\\s+)?(?:SQL\\s+)?migrations?\\b)|\\bmigrations?\\s+\\(?\`?0001\`?(?:\\s+(?:through|to)\\s+|\\s*\\.\\.\\s*)\`?${padded}\\b\`?)`,
          'i',
        ),
      });
    }
  }
  if (Number.isInteger(rlsTables) && rlsTables > 103) {
    for (const staleRls of [103, 111]) {
      if (staleRls >= rlsTables) continue;
      stalePatterns.push({
        label: `stale FORCE RLS table count (${staleRls})`,
        re: new RegExp(
          `\\b${staleRls}\`?\\s+(?:\`?(?:FORCE\\s+ROW\\s+LEVEL\\s+SECURITY|FORCE\\s+RLS|forced-RLS)\`?\\s+)?(?:tenant\\s+)?(?:crm_\\*\\s+)?tables?\\b`,
          'i',
        ),
      });
    }
  }
  if (Number.isInteger(mcpTotal) && mcpTotal > 94) {
    stalePatterns.push({
      label: 'stale MCP tool count (94)',
      re: /\b94(?:\/94)?`?(?:-tool\b|\s+(?:Zod-derived\s+)?(?:MCP\s+)?tools?\b|\s+tool\s+schemas?\b|\s+Zod-derived\b)/i,
    });
  }
  if (Number.isInteger(founderJourneys) && founderJourneys > 60) {
    for (let n = 60; n < founderJourneys; n += 1) {
      stalePatterns.push({
        label: `stale founder journey count (${n})`,
        re: new RegExp(
          `\\b${n}\`?(?:-journey\\b|\\s+(?:live\\s+)?(?:PostgreSQL\\s+18(?:\\.\\d+)?\\s+)?(?:founder\\s+)?journeys?\\b)`,
          'i',
        ),
      });
    }
  }
  if (Number.isInteger(browserFlows) && browserFlows > 14) {
    for (let n = 14; n < browserFlows; n += 1) {
      stalePatterns.push({
        label: `stale browser E2E flow count (${n})`,
        re: new RegExp(
          `\\b${n}\`?(?:-flow\\b|(?:\\s+(?:production-backed|headless|Playwright|Chromium|browser|E2E|end-to-end|operator|and|buyer))*\\s+flows?\\b)`,
          'i',
        ),
      });
    }
  }
  if (Number.isInteger(openapiSchemas) && openapiSchemas > 680) {
    for (let n = 680; n < openapiSchemas; n += 1) {
      stalePatterns.push({
        label: `stale OpenAPI schema count (${n})`,
        re: new RegExp(`\\b${n}\`?\\s+(?:component\\s+|OpenAPI\\s+)?schemas?\\b`, 'i'),
      });
    }
  }
  if (Number.isInteger(runtimeConformanceOps) && runtimeConformanceOps > 50) {
    for (let n = 50; n < runtimeConformanceOps; n += 1) {
      stalePatterns.push({
        label: `stale OpenAPI runtime conformance operation count (${n})`,
        re: new RegExp(
          `\\b${n}\`?(?:-operation\\s+(?:live[- ]PG|live\\s+PostgreSQL)|\\s+(?:live[- ]PG|live\\s+PostgreSQL\\s+18(?:\\.\\d+)?)\\s+(?:runtime[- ]conformance|validated)|\\s+operations?\\s+validated\\s+against\\s+live\\s+PostgreSQL)`,
          'i',
        ),
      });
    }
  }
  if (legacyDigest && legacyDigest !== migrationsSha) {
    stalePatterns.push({
      label: `stale legacy migration digest (${legacyDigest.slice(0, 12)}...)`,
      re: new RegExp(legacyDigest, 'i'),
    });
  }

  const scanFiles = [...DOC_EVIDENCE_PARITY_FILES, ...(existsSync(path.join(root, 'SECURITY.md')) ? ['SECURITY.md'] : [])];
  for (const relPath of scanFiles) {
    const fullPath = path.join(root, relPath);
    if (!existsSync(fullPath)) continue;
    const content = readFileSync(fullPath, 'utf8');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (historicalReceiptCommitRe.test(line)) continue;
      for (const pat of stalePatterns) {
        if (pat.re.test(line)) {
          errors.push(
            `[doc-evidence-parity] ${relPath}:${i + 1} contains ${pat.label} outside a commit-pinned historical receipt. Update it to match docs/RELEASE-EVIDENCE.json (${migrationsCount} migrations, ${rlsTables} FORCE RLS tables, ${mcpTotal} MCP tools, ${founderJourneys} journeys, ${browserFlows} flows${Number.isInteger(openapiSchemas) ? `, ${openapiSchemas} schemas` : ''}${Number.isInteger(runtimeConformanceOps) ? `, ${runtimeConformanceOps} conformance ops` : ''}, digest ${migrationsSha}).`,
          );
        }
      }
    }
  }

  const readmePath = path.join(root, 'README.md');
  if (existsSync(readmePath)) {
    const readme = readFileSync(readmePath, 'utf8');
    if (Number.isInteger(migrationsCount) && !new RegExp(`\`?${migrationsCount}\`?\\s+(?:forward-only\\s+|numbered\\s+)?(?:SQL\\s+)?migrations?\\b`, 'i').test(readme)) {
      errors.push(`[doc-evidence-parity] README.md must reference current migration count (${migrationsCount} migrations).`);
    }
    if (Number.isInteger(rlsTables) && !new RegExp(`\`?${rlsTables}\`?\\s+(?:\`?(?:FORCE\\s+ROW\\s+LEVEL\\s+SECURITY|FORCE\\s+RLS)\`?\\s+)?(?:tenant\\s+)?tables?\\b`, 'i').test(readme)) {
      errors.push(`[doc-evidence-parity] README.md must reference current FORCE RLS table count (${rlsTables} tables).`);
    }
    if (Number.isInteger(mcpTotal) && !new RegExp(`\`?${mcpTotal}(?:\\/${mcpTotal})?\`?\\s+(?:Zod-derived\\s+)?(?:MCP\\s+)?tools?\\b|\\(\`?${mcpTotal}\`?\\s+tools?\\)`, 'i').test(readme)) {
      errors.push(`[doc-evidence-parity] README.md must reference current MCP tool count (${mcpTotal} tools).`);
    }
    if (Number.isInteger(founderJourneys) && !new RegExp(`\`?${founderJourneys}\`?(?:-journey|\\s+(?:live\\s+)?(?:PostgreSQL\\s+18(?:\\.\\d+)?\\s+)?(?:founder\\s+)?journeys?)\\b`, 'i').test(readme)) {
      errors.push(`[doc-evidence-parity] README.md must reference current founder journey count (${founderJourneys} journeys).`);
    }
    if (Number.isInteger(browserFlows) && !new RegExp(`\`?${browserFlows}\`?(?:-flow|\\s+(?:Playwright\\s+)?(?:Chromium\\s+)?flows?)\\b`, 'i').test(readme)) {
      errors.push(`[doc-evidence-parity] README.md must reference current Chromium E2E flow count (${browserFlows} flows).`);
    }
    if (Number.isInteger(openapiSchemas) && !new RegExp(`\`?${openapiSchemas}\`?\\s+(?:component\\s+|OpenAPI\\s+)?schemas?\\b`, 'i').test(readme)) {
      errors.push(`[doc-evidence-parity] README.md must reference current OpenAPI schema count (${openapiSchemas} schemas).`);
    }
    if (
      Number.isInteger(runtimeConformanceOps) &&
      !new RegExp(
        `\`?${runtimeConformanceOps}\`?(?:-operation|\\s+(?:live[- ]PG|live\\s+PostgreSQL\\s+18(?:\\.\\d+)?|operations?))`,
        'i',
      ).test(readme)
    ) {
      errors.push(
        `[doc-evidence-parity] README.md must reference current OpenAPI runtime conformance count (${runtimeConformanceOps} operations).`,
      );
    }
  }

  for (const relPath of ['docs/KNOWN-LIMITATIONS.md', 'docs/OSS-RELEASE-CHECKLIST.md', 'docs/ARCHITECTURE.md']) {
    const fullPath = path.join(root, relPath);
    if (!existsSync(fullPath)) continue;
    const text = readFileSync(fullPath, 'utf8');
    if (Number.isInteger(openapiSchemas) && !new RegExp(`\`?${openapiSchemas}\`?\\s+(?:component\\s+|OpenAPI\\s+)?schemas?\\b`, 'i').test(text)) {
      errors.push(`[doc-evidence-parity] ${relPath} must reference current OpenAPI schema count (${openapiSchemas} schemas).`);
    }
    if (
      Number.isInteger(runtimeConformanceOps) &&
      !new RegExp(
        `\`?${runtimeConformanceOps}\`?(?:-operation|\\s+(?:live[- ]PG|live\\s+PostgreSQL\\s+18(?:\\.\\d+)?|operations?|distinct\\s+operations?))`,
        'i',
      ).test(text)
    ) {
      errors.push(
        `[doc-evidence-parity] ${relPath} must reference current OpenAPI runtime conformance count (${runtimeConformanceOps} operations).`,
      );
    }
  }

  for (const relPath of ['docs/KNOWN-LIMITATIONS.md', 'docs/database.md']) {
    const fullPath = path.join(root, relPath);
    if (!existsSync(fullPath)) continue;
    const text = readFileSync(fullPath, 'utf8');
    if (migrationsSha && !text.includes(migrationsSha)) {
      errors.push(
        `[doc-evidence-parity] ${relPath} must reference the current ${migrationsCount}-file migration manifest SHA-256 digest ${migrationsSha}.`,
      );
    }
  }

  return errors;
}

export function checkNpmLicenses(root = ROOT) {
  const errors = [];
  const pnpmRoot = path.join(root, 'node_modules/.pnpm');
  if (!existsSync(pnpmRoot)) {
    return { count: 0, errors: ['[npm-licenses] node_modules/.pnpm is missing; run pnpm install first.'] };
  }
  const seen = new Map();
  for (const entry of readdirSync(pnpmRoot)) {
    const nm = path.join(pnpmRoot, entry, 'node_modules');
    if (!existsSync(nm)) continue;
    for (const pkgEntry of readdirSync(nm)) {
      const dirs = pkgEntry.startsWith('@')
        ? readdirSync(path.join(nm, pkgEntry)).map(sub => path.join(nm, pkgEntry, sub))
        : [path.join(nm, pkgEntry)];
      for (const dir of dirs) {
        const pj = path.join(dir, 'package.json');
        if (!existsSync(pj) || !statSync(pj).isFile()) continue;
        let data;
        try { data = JSON.parse(readFileSync(pj, 'utf8')); } catch { continue; }
        if (!data.name || !data.version) continue;
        const key = `${data.name}@${data.version}`;
        if (seen.has(key)) continue;
        let rawLic = typeof data.license === 'string'
          ? data.license
          : (data.license && data.license.type) || (Array.isArray(data.licenses) ? data.licenses.map(l => l.type || l).join(' OR ') : '');
        if (!rawLic && VERIFIED_MIT_LICENSE_FILE_SHA256.has(key)) {
          const licPath = path.join(dir, 'LICENSE');
          if (existsSync(licPath)) {
            const sha = createHash('sha256').update(readFileSync(licPath)).digest('hex');
            if (sha === VERIFIED_MIT_LICENSE_FILE_SHA256.get(key)) rawLic = 'MIT';
          }
        }
        seen.set(key, rawLic);
      }
    }
  }
  for (const [pkg, lic] of seen) {
    if (!lic) { errors.push(`[npm-licenses] ${pkg} has no declared license.`); continue; }
    const allowLgpl = pkg.startsWith('@img/sharp-libvips-');
    const evalResult = evaluateSpdxLicense(lic, { allowLgpl });
    if (evalResult.allowed) continue;
    errors.push(`[npm-licenses] ${pkg} uses disallowed license "${lic}". Replace with a permissive OSS dependency.`);
  }
  return { count: seen.size, errors };
}

export function checkRustLicenses(root = ROOT) {
  const errors = [];
  let raw;
  try {
    raw = execFileSync('cargo', ['metadata', '--format-version', '1'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    if (err && err.code === 'ENOENT' && process.env.CRM_REQUIRE_CARGO !== '1') {
      return { count: null, errors };
    }
    errors.push(`[rust-licenses] cargo metadata failed: ${err instanceof Error ? err.message : String(err)}`);
    return { count: 0, errors };
  }
  const meta = JSON.parse(raw);
  for (const pkg of meta.packages) {
    const lic = pkg.license || '';
    if (!lic) {
      errors.push(`[rust-licenses] ${pkg.name}@${pkg.version} has no SPDX license expression.`);
      continue;
    }
    const evalResult = evaluateSpdxLicense(lic, { allowCargoSlash: true });
    if (!evalResult.allowed) {
      errors.push(`[rust-licenses] ${pkg.name}@${pkg.version} uses disallowed license "${lic}".`);
    }
  }
  return { count: meta.packages.length, errors };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const argVal = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? path.resolve(args[idx + 1]) : undefined;
  };
  const rootArg = argVal('--root') ?? ROOT;
  const sqlDirArg = argVal('--sql-dir') ?? path.join(rootArg, 'sql');
  const skipCargo = args.includes('--skip-cargo');
  const skipNpm = args.includes('--skip-npm');
  const npm = skipNpm ? { count: 0, errors: [] } : checkNpmLicenses(rootArg);
  const rust = skipCargo ? { count: null, errors: [] } : checkRustLicenses(rootArg);
  const allErrors = [
    ...checkNoEnterpriseDirs(rootArg),
    ...checkNoLocalWorkstationPaths(rootArg),
    ...checkSqlMultiTenancyAndCredentials(sqlDirArg),
    ...checkDeployMigrationDigestParity(rootArg, sqlDirArg),
    ...checkComposeMailProviderEnvParity(rootArg),
    ...checkAgentPackIntegrity(rootArg),
    ...checkReleaseEvidenceParity(rootArg),
    ...checkDocEvidenceParity(rootArg),
    ...npm.errors,
    ...rust.errors,
  ];
  if (allErrors.length > 0) {
    for (const msg of allErrors) console.error(msg);
    process.exit(1);
  }
  const rustSummary = rust.count === null ? 'Rust license audit skipped (cargo not on PATH; set CRM_REQUIRE_CARGO=1 to require)' : `${rust.count} Rust crates`;
  console.log(`Invariants OK: SQL FORCE RLS + frozen migrations + deploy digest + compose mail env + release evidence + doc evidence parity + role checks, 0 enterprise dirs, 0 local paths, ${npm.count} npm packages, ${rustSummary}.`);
}
