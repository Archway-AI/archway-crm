import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkNoEnterpriseDirs,
  checkNpmLicenses,
  evaluateSpdxLicense,
} from './check-invariants.mjs';

const CHECK_SCRIPT = fileURLToPath(new URL('./check-invariants.mjs', import.meta.url));

test('repository passes all CRM invariant checks cleanly via CLI', () => {
  const out = execFileSync(process.execPath, [CHECK_SCRIPT], { encoding: 'utf8' });
  assert.match(out, /Invariants OK:/);
});

test('SQL check enforces frozen migration digests, contiguous numbering, SECURITY DEFINER hardening, and 0025+ contracts', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crm-invariants-sql-'));
  try {
    const sqlDir = path.join(dir, 'sql');
    mkdirSync(sqlDir, { recursive: true });
    writeFileSync(
      path.join(sqlDir, 'setup-app-role.sql'),
      'SELECT rolsuper, rolbypassrls FROM pg_roles; CREATE ROLE crm_app LOGIN NOSUPERUSER NOBYPASSRLS;',
    );
    writeFileSync(
      path.join(sqlDir, '0001_init.sql'),
      [
        "CREATE TABLE public.crm_items (org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), id uuid PRIMARY KEY);",
        'ALTER TABLE public.crm_items ENABLE ROW LEVEL SECURITY;',
        'ALTER TABLE public.crm_items FORCE ROW LEVEL SECURITY;',
        'CREATE POLICY tenant_isolation ON public.crm_items USING (org_id = (SELECT public.archway_org_id()));',
      ].join('\n'),
    );
    writeFileSync(
      path.join(sqlDir, '0026_gap_and_regressions.sql'),
      [
        "CREATE TABLE public.crm_bad (org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), id uuid PRIMARY KEY, arr_cents double precision, created_at timestamp, access_token text);",
        'ALTER TABLE public.crm_bad ENABLE ROW LEVEL SECURITY;',
        'ALTER TABLE public.crm_bad FORCE ROW LEVEL SECURITY;',
        "CREATE POLICY tenant_isolation ON public.crm_bad USING (org_id = current_setting('app.org_id', true));",
        'CREATE OR REPLACE FUNCTION public.crm_bad_definer() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;',
      ].join('\n'),
    );
    writeFileSync(
      path.join(sqlDir, 'frozen-migrations.json'),
      JSON.stringify({ '0001_init.sql': '0'.repeat(64) }),
    );

    const res = spawnSync(process.execPath, [CHECK_SCRIPT, '--root', dir, '--sql-dir', sqlDir, '--skip-npm', '--skip-cargo'], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 1, `expected CLI failure, got status=${res.status}`);
    const stderr = res.stderr;
    assert.match(stderr, /\[sql-frozen\].*0001_init\.sql/);
    assert.match(stderr, /\[sql-migrations\].*0026_gap_and_regressions\.sql/);
    assert.match(stderr, /\[no-provider-creds\].*access_token/);
    assert.match(stderr, /\[sql-timestamp\].*0026_gap_and_regressions\.sql/);
    assert.match(stderr, /\[sql-money\].*arr_cents/);
    assert.match(stderr, /\[sql-definer\].*SET search_path = pg_catalog, pg_temp/);
    assert.match(stderr, /\[sql-definer\].*REVOKE ALL ON FUNCTION public\.crm_bad_definer/);
    assert.match(stderr, /\[sql-rls-helper\].*archway_org_id\(\)/);
    assert.match(stderr, /\[sql-comments\].*public\.crm_bad/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SPDX evaluator enforces boolean AND/OR precedence and closes the (MIT OR Apache-2.0) AND GPL-3.0 bypass', () => {
  for (const bad of ['(MIT OR Apache-2.0) AND GPL-3.0', '(MIT OR Apache-2.0) AND AGPL-3.0', 'MIT AND UNLICENSED', 'LGPL-3.0-or-later', '']) {
    assert.equal(evaluateSpdxLicense(bad).allowed, false, `expected reject for "${bad}"`);
  }
  for (const good of ['MIT', 'Apache-2.0', '(MIT OR Apache-2.0) AND ISC', 'Apache-2.0 WITH LLVM-exception']) {
    assert.equal(evaluateSpdxLicense(good).allowed, true, `expected allow for "${good}"`);
  }
  assert.equal(evaluateSpdxLicense('MIT/Apache-2.0', { allowCargoSlash: true }).allowed, true);
  assert.equal(evaluateSpdxLicense('LGPL-3.0-or-later', { allowLgpl: true }).allowed, true);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'crm-invariants-npm-'));
  try {
    const bypassDir = path.join(dir, 'node_modules/.pnpm/sneaky@1.0.0/node_modules/sneaky');
    const okDir = path.join(dir, 'node_modules/.pnpm/clean@1.0.0/node_modules/clean');
    mkdirSync(bypassDir, { recursive: true });
    mkdirSync(okDir, { recursive: true });
    writeFileSync(path.join(bypassDir, 'package.json'), JSON.stringify({ name: 'sneaky', version: '1.0.0', license: '(MIT OR Apache-2.0) AND GPL-3.0' }));
    writeFileSync(path.join(okDir, 'package.json'), JSON.stringify({ name: 'clean', version: '1.0.0', license: 'MIT' }));
    const res = checkNpmLicenses(dir);
    assert.equal(res.count, 2);
    assert.equal(res.errors.length, 1);
    assert.ok(res.errors[0].includes('sneaky@1.0.0'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('enterprise directory check blocks ee/ and enterprise/', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crm-invariants-ee-'));
  try {
    mkdirSync(path.join(dir, 'packages/ee'), { recursive: true });
    const errors = checkNoEnterpriseDirs(dir);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes('packages/ee'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('local workstation path guard blocks macOS home paths and file URIs while allowing SCIM routes', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crm-invariants-local-paths-'));
  const macPath = '/' + 'Users/' + 'alice/Projects/archway-crm';
  const fileUri = 'file://' + macPath + '/README.md';
  const sqlDir = path.join(dir, 'sql');
  const runCli = () =>
    spawnSync(process.execPath, [CHECK_SCRIPT, '--root', dir, '--sql-dir', sqlDir, '--skip-npm', '--skip-cargo'], {
      encoding: 'utf8',
    });
  try {
    mkdirSync(path.join(dir, 'docs'), { recursive: true });
    mkdirSync(sqlDir, { recursive: true });
    writeFileSync(
      path.join(sqlDir, 'setup-app-role.sql'),
      'SELECT rolsuper, rolbypassrls FROM pg_roles; CREATE ROLE crm_app LOGIN NOSUPERUSER NOBYPASSRLS;',
    );
    writeFileSync(
      path.join(sqlDir, '0001_init.sql'),
      [
        "CREATE TABLE public.crm_items (org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), id uuid PRIMARY KEY);",
        'ALTER TABLE public.crm_items ENABLE ROW LEVEL SECURITY;',
        'ALTER TABLE public.crm_items FORCE ROW LEVEL SECURITY;',
        'CREATE POLICY tenant_isolation ON public.crm_items USING (org_id = (SELECT public.archway_org_id()));',
      ].join('\n'),
    );
    writeFileSync(
      path.join(dir, 'docs/leaked.md'),
      [
        'Clean line referencing /v1/scim/v2/' + 'Users/:id and https://api.crm.archwayai.com/v1/scim/v2/' + 'Users/u-1',
        `Repository: \`${macPath}\``,
        `[spec](${fileUri})`,
      ].join('\n'),
    );

    const cliRes = runCli();
    assert.equal(cliRes.status, 1, `expected CLI failure, got status=${cliRes.status}`);
    const localPathLines = cliRes.stderr.trim().split('\n').filter((line) => line.startsWith('[no-local-paths]'));
    assert.equal(localPathLines.length, 2, `expected 2 violations, got: ${cliRes.stderr}`);
    assert.match(localPathLines[0], /\[no-local-paths\] docs\/leaked\.md:2/);
    assert.match(localPathLines[1], /\[no-local-paths\] docs\/leaked\.md:3/);

    execFileSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(path.join(dir, 'docs/untracked-scratch.md'), `Scratch: ${macPath}\n`);
    writeFileSync(path.join(dir, 'docs/clean-scim.md'), 'Route: /v1/scim/v2/' + 'Users/:id\n');
    execFileSync('git', ['add', 'docs/clean-scim.md'], { cwd: dir });
    const cleanTrackedRes = runCli();
    assert.equal(cleanTrackedRes.status, 0, `expected clean git-tracked pass, got stderr=${cleanTrackedRes.stderr}`);
    assert.match(cleanTrackedRes.stdout, /Invariants OK:/);

    execFileSync('git', ['add', 'docs/leaked.md'], { cwd: dir });
    const leakedTrackedRes = runCli();
    assert.equal(leakedTrackedRes.status, 1, `expected tracked leak failure, got status=${leakedTrackedRes.status}`);
    const trackedLines = leakedTrackedRes.stderr.trim().split('\n').filter((line) => line.startsWith('[no-local-paths]'));
    assert.equal(trackedLines.length, 2, `expected 2 tracked violations, got: ${leakedTrackedRes.stderr}`);
    assert.ok(trackedLines.every((line) => line.includes('docs/leaked.md')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deploy migration digest parity and Compose mail provider env parity fail on drift and pass when aligned', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crm-invariants-release-'));
  const runCli = (sqlDir) =>
    spawnSync(process.execPath, [CHECK_SCRIPT, '--root', dir, '--sql-dir', sqlDir, '--skip-npm', '--skip-cargo'], {
      encoding: 'utf8',
    });
  try {
    const sqlDir = path.join(dir, 'sql');
    const deployDir = path.join(dir, 'deploy');
    const mailDir = path.join(dir, 'packages/mail/src');
    mkdirSync(sqlDir, { recursive: true });
    mkdirSync(deployDir, { recursive: true });
    mkdirSync(mailDir, { recursive: true });

    const sql0001 = [
      "CREATE TABLE public.crm_items (org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), id uuid PRIMARY KEY);",
      'ALTER TABLE public.crm_items ENABLE ROW LEVEL SECURITY;',
      'ALTER TABLE public.crm_items FORCE ROW LEVEL SECURITY;',
      'CREATE POLICY tenant_isolation ON public.crm_items USING (org_id = (SELECT public.archway_org_id()));',
    ].join('\n');
    const sql0002 = '-- no-op follow-up migration\nSELECT 1;\n';

    writeFileSync(
      path.join(sqlDir, 'setup-app-role.sql'),
      'SELECT rolsuper, rolbypassrls FROM pg_roles; CREATE ROLE crm_app LOGIN NOSUPERUSER NOBYPASSRLS;',
    );
    writeFileSync(path.join(sqlDir, '0001_init.sql'), sql0001);
    writeFileSync(path.join(sqlDir, '0002_second.sql'), sql0002);
    writeFileSync(
      path.join(mailDir, 'shadow.ts'),
      [
        'export function resolve(env) {',
        '  return [env.RESEND_API_KEY, env.AWS_SES_REGION, env.AWS_SES_ACCESS_KEY_ID, env.AWS_SES_SECRET_ACCESS_KEY, env.AWS_SES_SESSION_TOKEN];',
        '}',
      ].join('\n'),
    );

    // Independently compute expected manifest digest matching deploy/DEPLOY.md sha256sum formula
    const sha1 = createHash('sha256').update(sql0001, 'utf8').digest('hex');
    const sha2 = createHash('sha256').update(sql0002, 'utf8').digest('hex');
    const expectedDigest = createHash('sha256')
      .update(`${sha1}  sql/0001_init.sql\n${sha2}  sql/0002_second.sql\n`, 'utf8')
      .digest('hex');

    // 1. Mismatched digest and stale count in DEPLOY.md + missing SES/Resend env vars in Compose
    writeFileSync(
      path.join(deployDir, 'DEPLOY.md'),
      `Require exit code zero, no diff and the 1-file digest \`${'a'.repeat(64)}\`.\n`,
    );
    writeFileSync(
      path.join(deployDir, 'docker-compose.prod.yml'),
      [
        'services:',
        '  crm-api:',
        '    environment:',
        '      RESEND_API_KEY: ${RESEND_API_KEY:-}',
        '      AWS_SES_REGION: ${AWS_SES_REGION:-}',
        '      AWS_SES_ACCESS_KEY_ID: ${AWS_SES_ACCESS_KEY_ID:-}',
        '      AWS_SES_SESSION_TOKEN: ${AWS_SES_SESSION_TOKEN:-}',
        '  crm-worker:',
        '    environment:',
        '      AWS_SES_REGION: hardcoded-region',
        '      AWS_SES_ACCESS_KEY_ID: ${AWS_SES_ACCESS_KEY_ID:-}',
        '      AWS_SES_SECRET_ACCESS_KEY: ${AWS_SES_SECRET_ACCESS_KEY:-}',
        '      AWS_SES_SESSION_TOKEN: ${AWS_SES_SESSION_TOKEN:-}',
      ].join('\n'),
    );

    const failRes = runCli(sqlDir);
    assert.equal(failRes.status, 1, `expected CLI failure, got status=${failRes.status}`);
    assert.match(failRes.stderr, /\[deploy-migrations\].*2-file digest/);
    assert.match(failRes.stderr, new RegExp(`\\[deploy-migrations\\].*${expectedDigest}`));
    assert.match(failRes.stderr, /\[compose-env\].*crm-api.*AWS_SES_SECRET_ACCESS_KEY/);
    assert.match(failRes.stderr, /\[compose-env\].*crm-worker.*RESEND_API_KEY/);
    assert.match(failRes.stderr, /\[compose-env\].*crm-worker.*AWS_SES_REGION.*hardcoded-region/);

    // 2. Fix both DEPLOY.md and docker-compose.prod.yml -> CLI passes cleanly
    writeFileSync(
      path.join(deployDir, 'DEPLOY.md'),
      `Require exit code zero, no diff and the 2-file digest \`${expectedDigest}\`.\n`,
    );
    writeFileSync(
      path.join(deployDir, 'docker-compose.prod.yml'),
      [
        'services:',
        '  crm-api:',
        '    environment:',
        '      RESEND_API_KEY: ${RESEND_API_KEY:-}',
        '      AWS_SES_REGION: ${AWS_SES_REGION:-}',
        '      AWS_SES_ACCESS_KEY_ID: ${AWS_SES_ACCESS_KEY_ID:-}',
        '      AWS_SES_SECRET_ACCESS_KEY: ${AWS_SES_SECRET_ACCESS_KEY:-}',
        '      AWS_SES_SESSION_TOKEN: ${AWS_SES_SESSION_TOKEN:-}',
        '  crm-worker:',
        '    environment:',
        '      RESEND_API_KEY: ${RESEND_API_KEY:-}',
        '      AWS_SES_REGION: ${AWS_SES_REGION:-}',
        '      AWS_SES_ACCESS_KEY_ID: ${AWS_SES_ACCESS_KEY_ID:-}',
        '      AWS_SES_SECRET_ACCESS_KEY: ${AWS_SES_SECRET_ACCESS_KEY:-}',
        '      AWS_SES_SESSION_TOKEN: ${AWS_SES_SESSION_TOKEN:-}',
      ].join('\n'),
    );

    const passRes = runCli(sqlDir);
    assert.equal(passRes.status, 0, `expected CLI pass, got stderr=${passRes.stderr}`);
    assert.match(passRes.stdout, /Invariants OK:/);

    // 3. When Slack connector exists, CRM_SLACK_* env vars must be forwarded to crm-api and crm-worker.
    const workersDir = path.join(dir, 'packages/workers/src');
    mkdirSync(workersDir, { recursive: true });
    writeFileSync(path.join(workersDir, 'slack-connector.ts'), 'export const ALLOWED_SLACK_ENV_PREFIX = "CRM_SLACK_";\n');

    const slackFailRes = runCli(sqlDir);
    assert.equal(slackFailRes.status, 1, `expected Slack Compose parity failure, got status=${slackFailRes.status}`);
    assert.match(slackFailRes.stderr, /\[compose-env\].*crm-api.*CRM_SLACK_BOT_TOKEN/);
    assert.match(slackFailRes.stderr, /\[compose-env\].*crm-api.*CRM_SLACK_SIGNING_SECRET/);
    assert.match(slackFailRes.stderr, /\[compose-env\].*crm-worker.*CRM_SLACK_WEBHOOK_URL/);

    writeFileSync(
      path.join(deployDir, 'docker-compose.prod.yml'),
      [
        'services:',
        '  crm-api:',
        '    environment:',
        '      RESEND_API_KEY: ${RESEND_API_KEY:-}',
        '      AWS_SES_REGION: ${AWS_SES_REGION:-}',
        '      AWS_SES_ACCESS_KEY_ID: ${AWS_SES_ACCESS_KEY_ID:-}',
        '      AWS_SES_SECRET_ACCESS_KEY: ${AWS_SES_SECRET_ACCESS_KEY:-}',
        '      AWS_SES_SESSION_TOKEN: ${AWS_SES_SESSION_TOKEN:-}',
        '      CRM_SLACK_BOT_TOKEN: ${CRM_SLACK_BOT_TOKEN:-}',
        '      CRM_SLACK_SIGNING_SECRET: ${CRM_SLACK_SIGNING_SECRET:-}',
        '      CRM_SLACK_WEBHOOK_URL: ${CRM_SLACK_WEBHOOK_URL:-}',
        '  crm-worker:',
        '    environment:',
        '      RESEND_API_KEY: ${RESEND_API_KEY:-}',
        '      AWS_SES_REGION: ${AWS_SES_REGION:-}',
        '      AWS_SES_ACCESS_KEY_ID: ${AWS_SES_ACCESS_KEY_ID:-}',
        '      AWS_SES_SECRET_ACCESS_KEY: ${AWS_SES_SECRET_ACCESS_KEY:-}',
        '      AWS_SES_SESSION_TOKEN: ${AWS_SES_SESSION_TOKEN:-}',
        '      CRM_SLACK_BOT_TOKEN: ${CRM_SLACK_BOT_TOKEN:-}',
        '      CRM_SLACK_SIGNING_SECRET: ${CRM_SLACK_SIGNING_SECRET:-}',
        '      CRM_SLACK_WEBHOOK_URL: ${CRM_SLACK_WEBHOOK_URL:-}',
      ].join('\n'),
    );

    const slackPassRes = runCli(sqlDir);
    assert.equal(slackPassRes.status, 0, `expected Slack Compose parity pass, got stderr=${slackPassRes.stderr}`);
    assert.match(slackPassRes.stdout, /Invariants OK:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doc evidence parity guard blocks stale migration/RLS counts and digests while allowing commit-pinned historical receipts', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crm-invariants-doc-parity-'));
  const currentSha = '7dae3d61a97909afb1f1bd768a4b94c6df862cdcb59c290392edbc4e3730847d';
  const legacySha = '9e16af7a4d8767a685488ec0b24419442a23d5ddbddc79b8e1c8cacc96902a2b';
  const sqlDir = path.join(dir, 'sql');
  const runCli = () =>
    spawnSync(process.execPath, [CHECK_SCRIPT, '--root', dir, '--sql-dir', sqlDir, '--skip-npm', '--skip-cargo'], {
      encoding: 'utf8',
    });
  try {
    mkdirSync(path.join(dir, 'docs'), { recursive: true });
    mkdirSync(sqlDir, { recursive: true });
    writeFileSync(
      path.join(sqlDir, 'setup-app-role.sql'),
      'SELECT rolsuper, rolbypassrls FROM pg_roles; CREATE ROLE crm_app LOGIN NOSUPERUSER NOBYPASSRLS;',
    );
    writeFileSync(
      path.join(sqlDir, '0001_init.sql'),
      [
        "CREATE TABLE public.crm_items (org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), id uuid PRIMARY KEY);",
        'ALTER TABLE public.crm_items ENABLE ROW LEVEL SECURITY;',
        'ALTER TABLE public.crm_items FORCE ROW LEVEL SECURITY;',
        'CREATE POLICY tenant_isolation ON public.crm_items USING (org_id = (SELECT public.archway_org_id()));',
      ].join('\n'),
    );
    writeFileSync(
      path.join(dir, 'docs/RELEASE-EVIDENCE.json'),
      JSON.stringify({
        migrations_count: 41,
        migrations_sha256: currentSha,
        rls_tenant_tables: 111,
        mcp: { total_tools: 104 },
        suites: { founder_journeys: 64, browser_e2e_flows: 15 },
        docker_verification: {
          commit: '7cf01de9c7a4882ce3daebdebafa3b3ec8176e83',
          migrations_count: 38,
          migrations_sha256: legacySha,
          rls_tenant_tables: 103,
        },
      }),
    );

    // 1. Stale legacy counts and missing current digest fail via CLI
    writeFileSync(
      path.join(dir, 'README.md'),
      'Core CRM runs 103 FORCE RLS tables across 38 migrations with 94 tools, 60 journeys, and 14 flows.\n',
    );
    writeFileSync(
      path.join(dir, 'docs/KNOWN-LIMITATIONS.md'),
      `Current schema has 38 migrations and digest ${legacySha}.\n`,
    );
    writeFileSync(
      path.join(dir, 'docs/database.md'),
      `All 103 tenant tables across 38 migrations use digest ${legacySha}.\n`,
    );
    writeFileSync(path.join(dir, 'docs/ARCHITECTURE.md'), 'Topology: 103 FORCE RLS tables across 38 migrations.\n');
    writeFileSync(
      path.join(dir, 'docs/OSS-RELEASE-CHECKLIST.md'),
      `Current status: 103 tenant tables across 38 migrations (${legacySha}).\n`,
    );

    const failRes = runCli();
    assert.equal(failRes.status, 1, `expected CLI failure on stale docs, got status=${failRes.status}`);
    const stderr = failRes.stderr;
    assert.match(stderr, /\[doc-evidence-parity\] README\.md:1.*stale migration count/);
    assert.match(stderr, /\[doc-evidence-parity\] README\.md:1.*stale FORCE RLS table count/);
    assert.match(stderr, /\[doc-evidence-parity\] README\.md must reference current migration count \(41/);
    assert.match(stderr, /\[doc-evidence-parity\] README\.md must reference current FORCE RLS table count \(111/);
    assert.match(stderr, /\[doc-evidence-parity\] README\.md must reference current MCP tool count \(104/);
    assert.match(stderr, /\[doc-evidence-parity\] README\.md must reference current founder journey count \(64/);
    assert.match(stderr, /\[doc-evidence-parity\] README\.md must reference current Chromium E2E flow count \(15/);
    assert.match(stderr, new RegExp(`\\[doc-evidence-parity\\] docs/KNOWN-LIMITATIONS\\.md.*${currentSha}`));
    assert.match(stderr, new RegExp(`\\[doc-evidence-parity\\] docs/database\\.md.*${currentSha}`));
    assert.match(stderr, /\[doc-evidence-parity\] docs\/ARCHITECTURE\.md:1/);
    assert.match(stderr, /\[doc-evidence-parity\] docs\/OSS-RELEASE-CHECKLIST\.md:1/);

    // 2. Synced docs + commit-pinned historical receipt citing 7cf01de pass CLI cleanly
    writeFileSync(
      path.join(dir, 'README.md'),
      'Core CRM runs `111` FORCE RLS tables across `41` migrations with `104` tools, `64` live PostgreSQL 18 journeys, and `15` Chromium flows.\n',
    );
    writeFileSync(
      path.join(dir, 'docs/KNOWN-LIMITATIONS.md'),
      [
        `Current schema: 41 migrations, 111 FORCE RLS tables, digest ${currentSha}.`,
        `Historical Docker receipt at commit 7cf01de verified 38 migrations, 103 FORCE RLS tables, and digest ${legacySha}.`,
      ].join('\n'),
    );
    writeFileSync(
      path.join(dir, 'docs/database.md'),
      `Current schema has 111 tenant tables across 41 migrations (digest ${currentSha}).\n`,
    );
    writeFileSync(path.join(dir, 'docs/ARCHITECTURE.md'), 'Topology: 111 FORCE RLS tables across 41 migrations.\n');
    writeFileSync(
      path.join(dir, 'docs/OSS-RELEASE-CHECKLIST.md'),
      [
        `Current release candidate: 111 tenant tables across 41 migrations (${currentSha}).`,
        'Benchmark ran interleaved `0001..0038` vs `0001..0041` trials.',
        `Docker verification at commit 7cf01de passed on 38 migrations, 103 FORCE RLS tables (${legacySha}).`,
      ].join('\n'),
    );

    const passRes = runCli();
    assert.equal(passRes.status, 0, `expected CLI pass on synced docs, got stderr=${passRes.stderr}`);
    assert.match(passRes.stdout, /Invariants OK:/);

    // 3. Stale 40-migration counts, compact `..` ranges, and legacy 94/60/14 suite counts fail CLI
    writeFileSync(
      path.join(dir, 'docs/ARCHITECTURE.md'),
      [
        'Schema runs `40` SQL migrations (40 migrations, 40-file digest).',
        'Compact ranges: migrations 0001..0038 and migrations `0001..0040` and migrations 0001 through 0040.',
        'Catalog exposes 94 MCP tools verified by 60 journeys and 14 Chromium flows.',
      ].join('\n'),
    );

    const staleExpandedRes = runCli();
    assert.equal(staleExpandedRes.status, 1, `expected CLI failure on expanded stale counts, got status=${staleExpandedRes.status}`);
    const expandedErr = staleExpandedRes.stderr;
    assert.match(expandedErr, /\[doc-evidence-parity\] docs\/ARCHITECTURE\.md:1.*stale migration count \(40\)/);
    assert.match(expandedErr, /\[doc-evidence-parity\] docs\/ARCHITECTURE\.md:2.*stale migration count \(38\)/);
    assert.match(expandedErr, /\[doc-evidence-parity\] docs\/ARCHITECTURE\.md:2.*stale migration count \(40\)/);
    assert.match(expandedErr, /\[doc-evidence-parity\] docs\/ARCHITECTURE\.md:3.*stale MCP tool count \(94\)/);
    assert.match(expandedErr, /\[doc-evidence-parity\] docs\/ARCHITECTURE\.md:3.*stale founder journey count \(60\)/);
    assert.match(expandedErr, /\[doc-evidence-parity\] docs\/ARCHITECTURE\.md:3.*stale browser E2E flow count \(14\)/);

    // 4. Individual negative assertions for compact `0001..0038`, `0001..0040`, and `40 migrations`
    for (const [label, line, expectedPattern] of [
      ['40 migrations', 'Schema runs 40 migrations.\n', /stale migration count \(40\)/],
      ['backticked 40 SQL migrations', 'Schema runs `40` SQL migrations.\n', /stale migration count \(40\)/],
      ['compact 0001..0038 range', 'Applied migrations 0001..0038 cleanly.\n', /stale migration count \(38\)/],
      ['compact 0001..0040 range', 'Applied migrations 0001..0040 cleanly.\n', /stale migration count \(40\)/],
      ['94 MCP tools', 'Server registers 94 MCP tools.\n', /stale MCP tool count \(94\)/],
      ['60 journeys', 'Suite executes 60 journeys.\n', /stale founder journey count \(60\)/],
      ['14 Chromium flows', 'Browser E2E executes 14 Chromium flows.\n', /stale browser E2E flow count \(14\)/],
    ]) {
      writeFileSync(path.join(dir, 'docs/ARCHITECTURE.md'), line);
      const caseRes = runCli();
      assert.equal(caseRes.status, 1, `expected CLI failure for "${label}", got status=${caseRes.status}`);
      assert.match(caseRes.stderr, /\[doc-evidence-parity\] docs\/ARCHITECTURE\.md:1/);
      assert.match(caseRes.stderr, expectedPattern);
    }

    // 5. Historical receipt commit exemption reads dynamically from docker_verification.commit
    writeFileSync(path.join(dir, 'docs/ARCHITECTURE.md'), 'Topology: 111 FORCE RLS tables across 41 migrations.\n');
    writeFileSync(
      path.join(dir, 'docs/RELEASE-EVIDENCE.json'),
      JSON.stringify({
        migrations_count: 41,
        migrations_sha256: currentSha,
        rls_tenant_tables: 111,
        mcp: { total_tools: 104 },
        suites: { founder_journeys: 64, browser_e2e_flows: 15 },
        docker_verification: {
          commit: 'abcdef1234567890abcdef1234567890abcdef12',
          migrations_count: 38,
          migrations_sha256: legacySha,
          rls_tenant_tables: 103,
        },
      }),
    );

    const wrongCommitRes = runCli();
    assert.equal(wrongCommitRes.status, 1, `expected CLI failure when historical line cites old 7cf01de instead of docker_verification.commit, got status=${wrongCommitRes.status}`);
    assert.match(wrongCommitRes.stderr, /\[doc-evidence-parity\] docs\/KNOWN-LIMITATIONS\.md:2/);
    assert.match(wrongCommitRes.stderr, /\[doc-evidence-parity\] docs\/OSS-RELEASE-CHECKLIST\.md:3/);

    writeFileSync(
      path.join(dir, 'docs/KNOWN-LIMITATIONS.md'),
      [
        `Current schema: 41 migrations, 111 FORCE RLS tables, digest ${currentSha}.`,
        `Historical Docker receipt at commit abcdef1 verified 38 migrations, 103 FORCE RLS tables, and digest ${legacySha}.`,
      ].join('\n'),
    );
    writeFileSync(
      path.join(dir, 'docs/OSS-RELEASE-CHECKLIST.md'),
      [
        `Current release candidate: 111 tenant tables across 41 migrations (${currentSha}).`,
        'Benchmark ran interleaved `0001..0038` vs `0001..0041` trials.',
        `Docker verification at commit abcdef1 passed on 38 migrations, 103 FORCE RLS tables (${legacySha}).`,
      ].join('\n'),
    );
    const dynamicCommitPassRes = runCli();
    assert.equal(dynamicCommitPassRes.status, 0, `expected CLI pass with dynamic docker_verification.commit, got stderr=${dynamicCommitPassRes.stderr}`);
    assert.match(dynamicCommitPassRes.stdout, /Invariants OK:/);

    // 6. Wave 14C counts (42 migrations, 68 journeys, 16 flows) catch stale 41 migrations, 64 journeys, and 15 flows
    writeFileSync(
      path.join(dir, 'docs/RELEASE-EVIDENCE.json'),
      JSON.stringify({
        migrations_count: 42,
        migrations_sha256: currentSha,
        rls_tenant_tables: 111,
        mcp: { total_tools: 104 },
        suites: { founder_journeys: 68, browser_e2e_flows: 16 },
        docker_verification: {
          commit: 'abcdef1234567890abcdef1234567890abcdef12',
          migrations_count: 38,
          migrations_sha256: legacySha,
          rls_tenant_tables: 103,
        },
      }),
    );
    writeFileSync(
      path.join(dir, 'README.md'),
      'Core CRM runs `111` FORCE RLS tables across `42` migrations with `104` tools, `68` live PostgreSQL 18 journeys, and `16` Chromium flows.\n',
    );
    writeFileSync(path.join(dir, 'docs/KNOWN-LIMITATIONS.md'), `Current schema: 42 migrations, 111 FORCE RLS tables, digest ${currentSha}.\n`);
    writeFileSync(path.join(dir, 'docs/database.md'), `Current schema: 42 migrations, 111 FORCE RLS tables, digest ${currentSha}.\n`);
    writeFileSync(path.join(dir, 'docs/OSS-RELEASE-CHECKLIST.md'), `Current release candidate: 111 tenant tables across 42 migrations (${currentSha}).\n`);
    writeFileSync(
      path.join(dir, 'docs/ARCHITECTURE.md'),
      'Stale counts: 41 migrations, 64 journeys, and 15 Chromium flows.\n',
    );
    const wave14StaleRes = runCli();
    assert.equal(wave14StaleRes.status, 1, `expected CLI failure on stale 41/64/15 counts, got status=${wave14StaleRes.status}`);
    assert.match(wave14StaleRes.stderr, /stale migration count \(41\)/);
    assert.match(wave14StaleRes.stderr, /stale founder journey count \(64\)/);
    assert.match(wave14StaleRes.stderr, /stale browser E2E flow count \(15\)/);

    // 7. Wave 15C counts (43 migrations, 112 FORCE RLS tables, 74 journeys, 16 flows) catch stale 42/111/68 counts across docs and CONTRIBUTING.md
    writeFileSync(
      path.join(dir, 'docs/RELEASE-EVIDENCE.json'),
      JSON.stringify({
        migrations_count: 43,
        migrations_sha256: currentSha,
        rls_tenant_tables: 112,
        mcp: { total_tools: 104 },
        suites: { founder_journeys: 74, browser_e2e_flows: 16 },
        docker_verification: {
          commit: 'abcdef1234567890abcdef1234567890abcdef12',
          migrations_count: 38,
          migrations_sha256: legacySha,
          rls_tenant_tables: 103,
        },
      }),
    );
    writeFileSync(
      path.join(dir, 'README.md'),
      'Core CRM runs `112` FORCE RLS tables across `43` migrations with `104` tools, `74` live PostgreSQL 18 journeys, and `16` Chromium flows.\n',
    );
    writeFileSync(path.join(dir, 'docs/KNOWN-LIMITATIONS.md'), `Current schema: 43 migrations, 112 FORCE RLS tables, digest ${currentSha}.\n`);
    writeFileSync(path.join(dir, 'docs/database.md'), `Current schema: 43 migrations, 112 FORCE RLS tables, digest ${currentSha}.\n`);
    writeFileSync(path.join(dir, 'docs/OSS-RELEASE-CHECKLIST.md'), `Current release candidate: 112 tenant tables across 43 migrations (${currentSha}).\n`);
    writeFileSync(path.join(dir, 'docs/ARCHITECTURE.md'), 'Topology: 112 FORCE RLS tables across 43 migrations.\n');
    writeFileSync(
      path.join(dir, 'CONTRIBUTING.md'),
      'Stale contributor note: 42 migrations, 111 FORCE RLS tables, and 68 journeys.\n',
    );
    const wave15StaleRes = runCli();
    assert.equal(wave15StaleRes.status, 1, `expected CLI failure on stale 42/111/68 counts, got status=${wave15StaleRes.status}`);
    assert.match(wave15StaleRes.stderr, /CONTRIBUTING\.md:1.*stale migration count \(42\)/);
    assert.match(wave15StaleRes.stderr, /CONTRIBUTING\.md:1.*stale FORCE RLS table count \(111\)/);
    assert.match(wave15StaleRes.stderr, /CONTRIBUTING\.md:1.*stale founder journey count \(68\)/);

    writeFileSync(
      path.join(dir, 'CONTRIBUTING.md'),
      'Current contributor note: 43 migrations, 112 FORCE RLS tables, 74 journeys, and 16 flows.\n',
    );
    const wave15PassRes = runCli();
    assert.equal(wave15PassRes.status, 0, `expected CLI pass on synced Wave 15C docs, got stderr=${wave15PassRes.stderr}`);

    // 8. Wave 16C counts (43 migrations, 112 FORCE RLS tables, 78 journeys, 705 schemas, 85 conformance ops) catch stale 74 journeys, 702 schemas, and 70 conformance ops
    writeFileSync(
      path.join(dir, 'docs/RELEASE-EVIDENCE.json'),
      JSON.stringify({
        migrations_count: 43,
        migrations_sha256: currentSha,
        rls_tenant_tables: 112,
        openapi: {
          schemas: 705,
          openapi_runtime_conformance_operations_verified: 85,
        },
        mcp: { total_tools: 104 },
        suites: { founder_journeys: 78, browser_e2e_flows: 16 },
        docker_verification: {
          commit: 'abcdef1234567890abcdef1234567890abcdef12',
          migrations_count: 38,
          migrations_sha256: legacySha,
          rls_tenant_tables: 103,
        },
      }),
    );
    writeFileSync(
      path.join(dir, 'README.md'),
      'Core CRM runs `112` FORCE RLS tables across `43` migrations with `104` tools, `78` live PostgreSQL 18 journeys, `16` Chromium flows, `702` schemas, and `70` live-PG runtime-conformance operations.\n',
    );
    writeFileSync(
      path.join(dir, 'docs/KNOWN-LIMITATIONS.md'),
      `Current schema: 43 migrations, 112 FORCE RLS tables, 702 component schemas, 70 operations validated against live PostgreSQL, digest ${currentSha}.\n`,
    );
    writeFileSync(
      path.join(dir, 'docs/OSS-RELEASE-CHECKLIST.md'),
      `Current release candidate: 112 tenant tables across 43 migrations, 74 journeys, 702 schemas, 85 live-PG operations (${currentSha}).\n`,
    );
    writeFileSync(
      path.join(dir, 'docs/ARCHITECTURE.md'),
      'Topology: 112 FORCE RLS tables across 43 migrations, 705 component schemas, 85 live-PG runtime conformance operations.\n',
    );
    writeFileSync(
      path.join(dir, 'CONTRIBUTING.md'),
      'Current contributor note: 43 migrations, 112 FORCE RLS tables, 78 journeys, and 16 flows.\n',
    );
    const wave16StaleRes = runCli();
    assert.equal(wave16StaleRes.status, 1, `expected CLI failure on stale Wave 16C counts, got status=${wave16StaleRes.status}`);
    assert.match(wave16StaleRes.stderr, /README\.md:1.*stale OpenAPI schema count \(702\)/);
    assert.match(wave16StaleRes.stderr, /README\.md:1.*stale OpenAPI runtime conformance operation count \(70\)/);
    assert.match(wave16StaleRes.stderr, /README\.md must reference current OpenAPI schema count \(705/);
    assert.match(wave16StaleRes.stderr, /README\.md must reference current OpenAPI runtime conformance count \(85/);
    assert.match(wave16StaleRes.stderr, /docs\/OSS-RELEASE-CHECKLIST\.md:1.*stale founder journey count \(74\)/);
    assert.match(wave16StaleRes.stderr, /docs\/KNOWN-LIMITATIONS\.md:1.*stale OpenAPI schema count \(702\)/);

    writeFileSync(
      path.join(dir, 'README.md'),
      'Core CRM runs `112` FORCE RLS tables across `43` migrations with `104` tools, `78` live PostgreSQL 18 journeys, `16` Chromium flows, `705` schemas, and an `85`-operation live PostgreSQL 18.7 runtime conformance suite.\n',
    );
    writeFileSync(
      path.join(dir, 'docs/KNOWN-LIMITATIONS.md'),
      `Current schema: 43 migrations, 112 FORCE RLS tables, 705 component schemas, 85 distinct operations validated against live PostgreSQL 18.7, digest ${currentSha}.\n`,
    );
    writeFileSync(
      path.join(dir, 'docs/OSS-RELEASE-CHECKLIST.md'),
      `Current release candidate: 112 tenant tables across 43 migrations, 78 journeys, 705 component schemas, 85 live-PG operations (${currentSha}).\n`,
    );
    const wave16PassRes = runCli();
    assert.equal(wave16PassRes.status, 0, `expected CLI pass on synced Wave 16C docs, got stderr=${wave16PassRes.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
