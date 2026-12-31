import assert from 'node:assert/strict';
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
