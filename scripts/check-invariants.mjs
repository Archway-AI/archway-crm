#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HARD_DISALLOWED_LICENSE = /\b(AGPL|GPL-[23]|SSPL|SUL|BSL-1\.1|ELv2|Commons-Clause)\b/i;
const LGPL_LICENSE = /\bLGPL-[23]\b/i;
const PERMISSIVE_LICENSE = /\b(MIT|Apache-2\.0|BSD-|ISC|0BSD|Unlicense|Zlib|Unicode-3\.0|MPL-2\.0|CDLA-Permissive|BSL-1\.0|CC0-1\.0|CC-BY-4\.0|BlueOak-1\.0\.0|Python-2\.0|WTFPL|Public Domain|OpenSSL|PostgreSQL|LLVM-exception)\b/i;
const VERIFIED_MIT_LICENSE_FILE_SHA256 = new Map([
  ['zod-to-ts@1.2.0', '901eb546213d344758178277346c83df776b3566895c507a82ee36447c6662ba'],
]);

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
    }
    seenPrefixes.set(prefix, file);
    prevSeq = seq;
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
    for (const match of text.matchAll(/(?:CREATE\s+TABLE[\s\S]*?\([\s\S]*?\);|ALTER\s+TABLE[^;]*ADD\s+COLUMN[^;]*;)/gi)) {
      const ddl = match[0];
      if (/^CREATE\s+TABLE/i.test(ddl) && !/org_id\s+text\s+(?:NOT\s+NULL|PRIMARY\s+KEY)\s+CHECK\s*\(\s*org_id\s*~/i.test(ddl)) {
        errors.push(`[sql-org-check] sql/${file} defines a table without org_id regex CHECK constraint.`);
      }
      const bad = ddl.match(forbiddenColumn);
      if (bad && !new RegExp(`\\b${bad[1]}_(?:ref|hash|sha256)\\b`, 'i').test(ddl)) {
        errors.push(`[no-provider-creds] sql/${file} defines potential raw credential column "${bad[1]}". Store third-party credentials behind *_ref or *_hash columns only.`);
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
    const clauses = lic.split(/\s+OR\s+/i).map(c => c.replace(/[()]/g, '').trim());
    const hasPermissive = clauses.some(c => !HARD_DISALLOWED_LICENSE.test(c) && !LGPL_LICENSE.test(c) && PERMISSIVE_LICENSE.test(c));
    if (hasPermissive) continue;
    if (pkg.startsWith('@img/sharp-libvips-') && LGPL_LICENSE.test(lic) && !HARD_DISALLOWED_LICENSE.test(lic)) continue;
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
    const clauses = lic.split(/\s+OR\s+/i).map(c => c.replace(/[()]/g, '').trim());
    const hasPermissive = clauses.some(c => !HARD_DISALLOWED_LICENSE.test(c) && !LGPL_LICENSE.test(c) && PERMISSIVE_LICENSE.test(c));
    if (!hasPermissive) {
      errors.push(`[rust-licenses] ${pkg.name}@${pkg.version} uses disallowed license "${lic}".`);
    }
  }
  return { count: meta.packages.length, errors };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const npm = checkNpmLicenses();
  const rust = checkRustLicenses();
  const allErrors = [
    ...checkNoEnterpriseDirs(),
    ...checkSqlMultiTenancyAndCredentials(),
    ...checkAgentPackIntegrity(),
    ...npm.errors,
    ...rust.errors,
  ];
  if (allErrors.length > 0) {
    for (const msg of allErrors) console.error(msg);
    process.exit(1);
  }
  const rustSummary = rust.count === null ? 'Rust license audit skipped (cargo not on PATH; set CRM_REQUIRE_CARGO=1 to require)' : `${rust.count} Rust crates`;
  console.log(`Invariants OK: SQL FORCE RLS + role checks, 0 enterprise dirs, ${npm.count} npm packages, ${rustSummary}.`);
}
