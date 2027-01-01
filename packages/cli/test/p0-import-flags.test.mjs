import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmRepository } from '@archwayai/crm-db';
import { parseBooleanFlag } from '../dist/index.js';

const CLI = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

function execCli(args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { env: { PATH: process.env.PATH } },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr }),
    );
  });
}

describe('archway-crm import --dry-run, --confirm-ambiguous-matches, and --number-format flags', () => {
  it('advertises --dry-run and --number-format in CLI help and usage and rejects invalid --number-format', async () => {
    const helpOut = JSON.parse(execFileSync(process.execPath, [CLI, 'help'], { encoding: 'utf8' }));
    const importCmd = helpOut.commands.find((c) => c.startsWith('import '));
    assert.ok(importCmd && importCmd.includes('--dry-run'), `Expected --dry-run in CLI help: ${importCmd}`);
    assert.ok(
      importCmd && importCmd.includes('--number-format auto|us|eu'),
      `Expected --number-format in CLI help: ${importCmd}`,
    );

    const usage = await execCli(['import', '--source', 'hubspot']);
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /--dry-run/);
    assert.match(usage.stderr, /--number-format auto\|us\|eu/);

    const badFmt = await execCli([
      'import',
      '--source',
      'hubspot',
      '--database-url',
      'postgresql://unused',
      '--number-format',
      'jp',
    ]);
    assert.equal(badFmt.code, 2);
    assert.match(badFmt.stderr, /Invalid --number-format/);
  });

  it('normalizes boolean flags case-insensitively (true/false/1/0) and exits 2 on invalid values', async () => {
    assert.deepEqual(parseBooleanFlag('dry-run', undefined), { ok: true, value: false });
    assert.deepEqual(parseBooleanFlag('dry-run', true), { ok: true, value: true });
    assert.deepEqual(parseBooleanFlag('dry-run', false), { ok: true, value: false });
    assert.deepEqual(parseBooleanFlag('dry-run', 'TRUE'), { ok: true, value: true });
    assert.deepEqual(parseBooleanFlag('dry-run', 'True'), { ok: true, value: true });
    assert.deepEqual(parseBooleanFlag('dry-run', '1'), { ok: true, value: true });
    assert.deepEqual(parseBooleanFlag('dry-run', 'FALSE'), { ok: true, value: false });
    assert.deepEqual(parseBooleanFlag('dry-run', '0'), { ok: true, value: false });
    assert.equal(parseBooleanFlag('dry-run', 'maybe').ok, false);
    assert.equal(parseBooleanFlag('dry-run', '').ok, false);

    const badDryRun = await execCli([
      'import',
      '--source',
      'hubspot',
      '--database-url',
      'postgresql://unused',
      '--dry-run=maybe',
    ]);
    assert.equal(badDryRun.code, 2);
    assert.match(badDryRun.stderr, /Invalid --dry-run/);

    const emptyDryRun = await execCli([
      'import',
      '--source',
      'hubspot',
      '--database-url',
      'postgresql://unused',
      '--dry-run=',
    ]);
    assert.equal(emptyDryRun.code, 2);
    assert.match(emptyDryRun.stderr, /Invalid --dry-run/);

    const badConfirm = await execCli([
      'import',
      '--source',
      'hubspot',
      '--database-url',
      'postgresql://unused',
      '--confirm-ambiguous-matches=nope',
    ]);
    assert.equal(badConfirm.code, 2);
    assert.match(badConfirm.stderr, /Invalid --confirm-ambiguous-matches/);
  });
});

describe(
  'archway-crm import --dry-run=TRUE live PG18 verification',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const scratch = `crm_cli_import_flags_${process.pid}_${Date.now()}`;
    const appPassword = 'crm_cli_import_flags_pw_2026';
    const orgId = 'org_cli_import_flags';
    let serverPool;
    let adminPool;
    let appPool;
    let appUrl;
    let repo;
    let dir;

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      serverPool = createCrmPool(ADMIN_URL);
      await serverPool.query(`CREATE DATABASE ${scratch}`);
      const url = new URL(ADMIN_URL);
      url.pathname = `/${scratch}`;
      adminPool = createCrmPool(url.toString());
      await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
      url.username = scratch;
      url.password = appPassword;
      appUrl = url.toString();
      appPool = createCrmPool(appUrl);
      repo = new CrmRepository(appPool);
      dir = mkdtempSync(join(tmpdir(), 'crm-cli-import-'));
    });

    after(async () => {
      if (dir) rmSync(dir, { recursive: true, force: true });
      await appPool?.end();
      await adminPool?.end();
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
      await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
      await serverPool?.end();
    });

    it('treats --dry-run=TRUE as a dry run without writing records', async () => {
      const companiesPath = join(dir, 'companies.csv');
      writeFileSync(companiesPath, 'Name,Domain\nDryRun Co,dryrun.example\n', 'utf8');

      const res = await execCli([
        'import',
        '--source',
        'hubspot',
        '--database-url',
        appUrl,
        '--org',
        orgId,
        '--dry-run=TRUE',
        '--companies',
        companiesPath,
      ]);
      assert.equal(res.code, 0, res.stderr);
      const out = JSON.parse(res.stdout);
      assert.equal(out.ok, true);
      assert.equal(out.dry_run, true);
      assert.equal(out.would_create.companies, 1);

      const rows = (
        await repo.queryRecords(
          { orgId, actorId: 'cli_test', actorKind: 'person', sourceKind: 'cli', role: 'admin' },
          'company',
          { limit: 10 },
        )
      ).rows;
      assert.equal(rows.length, 0, '--dry-run=TRUE must not write to the database');
    });
  },
);
