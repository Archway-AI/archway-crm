import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadRootEnvIfPresent, parseDotEnvContent } from '../dist/index.js';
import { parseDotEnv as parseLauncherDotEnv } from '../../../scripts/dev-launcher.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const API_SERVER_JS = path.join(REPO_ROOT, 'apps', 'api', 'dist', 'server.js');
const WORKER_RUNNER_JS = path.join(REPO_ROOT, 'packages', 'workers', 'dist', 'runner.js');

describe('Wave 17B P1-4: Zero-dependency root .env bootstrap without clobbering shell overrides', () => {
  it('parses quoted values, comments, export prefix, and URL passwords with # cleanly', () => {
    const parsed = parseDotEnvContent([
      '# Comment line',
      'DATABASE_URL=postgresql://crm_app:pass#word@127.0.0.1:5441/archway_crm_dev # trailing comment',
      'export ARCHWAY_CRM_ORG_ID="org_quoted_#1" # inline comment',
      "SINGLE_QUOTED='literal\\nvalue'",
      'DOUBLE_QUOTED="line1\\nline2"',
      'EMPTY_VAL=',
    ].join('\n'));

    assert.equal(parsed.DATABASE_URL, 'postgresql://crm_app:pass#word@127.0.0.1:5441/archway_crm_dev');
    assert.equal(parsed.ARCHWAY_CRM_ORG_ID, 'org_quoted_#1');
    assert.equal(parsed.SINGLE_QUOTED, 'literal\\nvalue');
    assert.equal(parsed.DOUBLE_QUOTED, 'line1\nline2');
    assert.equal(parsed.EMPTY_VAL, '');
  });

  it('supports physical multiline double-quoted values in both parseDotEnvContent and dev-launcher', () => {
    const multilineEnv = [
      'BEFORE_KEY=before_val',
      'TLS_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw',
      '-----END PRIVATE KEY-----" # inline comment after closing quote',
      'ESCAPED_MULTI="first \\"quoted\\" line\r',
      'second line\\nwith escape"',
      'AFTER_KEY=after_val',
    ].join('\n');

    const parsed = parseDotEnvContent(multilineEnv);
    const launcherParsed = parseLauncherDotEnv(multilineEnv);
    for (const out of [parsed, launcherParsed]) {
      assert.equal(out.BEFORE_KEY, 'before_val');
      assert.equal(
        out.TLS_PRIVATE_KEY,
        '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----',
      );
      assert.equal(out.ESCAPED_MULTI, 'first "quoted" line\nsecond line\nwith escape');
      assert.equal(out.AFTER_KEY, 'after_val');
    }
  });

  it('walks up from nested workspace dir to root .env and preserves explicit shell overrides (including empty string)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crm-dotenv-unit-'));
    try {
      const nested = path.join(dir, 'apps', 'api');
      mkdirSync(nested, { recursive: true });
      writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
      writeFileSync(
        path.join(dir, '.env'),
        'DATABASE_URL=postgresql://from_file@127.0.0.1:5441/dev\nCRM_API_PORT=4201\n',
      );

      // 1. Clean env loads .env from workspace root
      const cleanEnv = {};
      const res1 = loadRootEnvIfPresent({ cwd: nested, env: cleanEnv });
      assert.equal(res1.loaded, true);
      assert.equal(cleanEnv.DATABASE_URL, 'postgresql://from_file@127.0.0.1:5441/dev');
      assert.equal(cleanEnv.CRM_API_PORT, '4201');

      // 2. Explicit shell override wins (never overwritten)
      const overrideEnv = { DATABASE_URL: 'postgresql://from_shell@127.0.0.1:9999/override' };
      loadRootEnvIfPresent({ cwd: nested, env: overrideEnv });
      assert.equal(overrideEnv.DATABASE_URL, 'postgresql://from_shell@127.0.0.1:9999/override');
      assert.equal(overrideEnv.CRM_API_PORT, '4201');

      // 3. Explicit empty override (e.g. fail-closed test setting DATABASE_URL='') is preserved
      const emptyOverrideEnv = { DATABASE_URL: '' };
      loadRootEnvIfPresent({ cwd: nested, env: emptyOverrideEnv });
      assert.equal(emptyOverrideEnv.DATABASE_URL, '');

      // 4. CRM_SKIP_DOTENV=1 disables loading
      const skippedEnv = { CRM_SKIP_DOTENV: '1' };
      const resSkip = loadRootEnvIfPresent({ cwd: nested, env: skippedEnv });
      assert.equal(resSkip.skipped, true);
      assert.equal(skippedEnv.DATABASE_URL, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('built apps/api/dist/server.js and packages/workers/dist/runner.js load .env in a fresh shell and honor shell overrides', () => {
    const cleanDir = mkdtempSync(path.join(tmpdir(), 'crm-dotenv-spawn-'));
    const emptyDir = mkdtempSync(path.join(tmpdir(), 'crm-dotenv-empty-'));
    try {
      // Point .env at unreachable loopback port 1 so process exits immediately after proving DATABASE_URL was loaded.
      writeFileSync(
        path.join(cleanDir, '.env'),
        [
          'DATABASE_URL=postgresql://crm_app:testpw@127.0.0.1:1/archway_crm_env_file',
          'CRM_API_PORT=4299',
        ].join('\n') + '\n',
      );

      const baseEnv = {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? tmpdir(),
        NODE_ENV: 'development',
      };

      for (const [label, scriptPath, extraArgs] of [
        ['api server', API_SERVER_JS, []],
        ['worker runner', WORKER_RUNNER_JS, ['--once']],
      ]) {
        // A. No .env and no DATABASE_URL -> fails closed with DATABASE_URL is required
        const noEnvRes = spawnSync(process.execPath, [scriptPath, ...extraArgs], {
          cwd: emptyDir,
          env: baseEnv,
          encoding: 'utf8',
          timeout: 10_000,
        });
        assert.notEqual(noEnvRes.status, 0, `${label} without .env must fail closed`);
        assert.match(
          `${noEnvRes.stdout}\n${noEnvRes.stderr}`,
          /DATABASE_URL is required/,
          `${label} without .env must report DATABASE_URL is required`,
        );

        // B. Clean dir with ONLY .env and ZERO inherited DATABASE_URL -> loads .env (does NOT fail with DATABASE_URL is required!)
        const withDotEnvRes = spawnSync(process.execPath, [scriptPath, ...extraArgs], {
          cwd: cleanDir,
          env: baseEnv,
          encoding: 'utf8',
          timeout: 10_000,
        });
        const withDotEnvOut = `${withDotEnvRes.stdout}\n${withDotEnvRes.stderr}`;
        assert.doesNotMatch(
          withDotEnvOut,
          /DATABASE_URL is required/,
          `${label} with .env must load DATABASE_URL cleanly (got: ${withDotEnvOut})`,
        );
        assert.match(
          withDotEnvOut,
          /ECONNREFUSED|127\.0\.0\.1:1|port.*1/i,
          `${label} should attempt connecting to .env DATABASE_URL on port 1 (got: ${withDotEnvOut})`,
        );

        // C. Explicit shell override beats .env
        const withOverrideRes = spawnSync(process.execPath, [scriptPath, ...extraArgs], {
          cwd: cleanDir,
          env: {
            ...baseEnv,
            DATABASE_URL: 'postgresql://crm_app:overridepw@127.0.0.1:2/archway_crm_shell_override',
          },
          encoding: 'utf8',
          timeout: 10_000,
        });
        const overrideOut = `${withOverrideRes.stdout}\n${withOverrideRes.stderr}`;
        assert.doesNotMatch(overrideOut, /DATABASE_URL is required/);
        assert.match(
          overrideOut,
          /127\.0\.0\.1:2|port.*2/i,
          `${label} must preserve explicit shell DATABASE_URL override (got: ${overrideOut})`,
        );

        // D. Explicit empty shell override DATABASE_URL='' fails closed without reading .env
        const withEmptyOverride = spawnSync(process.execPath, [scriptPath, ...extraArgs], {
          cwd: cleanDir,
          env: { ...baseEnv, DATABASE_URL: '' },
          encoding: 'utf8',
          timeout: 10_000,
        });
        assert.match(
          `${withEmptyOverride.stdout}\n${withEmptyOverride.stderr}`,
          /DATABASE_URL is required/,
          `${label} must respect explicit empty DATABASE_URL='' override`,
        );
      }
    } finally {
      rmSync(cleanDir, { recursive: true, force: true });
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
