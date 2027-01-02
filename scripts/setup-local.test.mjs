import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkToolVersions,
  generateLocalEnvContent,
  LOCAL_URLS,
  parseDotEnv,
  parseSetupArgs,
} from './setup-local.mjs';

const SETUP_SCRIPT = fileURLToPath(new URL('./setup-local.mjs', import.meta.url));

const SAMPLE_ENV_EXAMPLE = [
  '# Example env',
  'POSTGRES_ADMIN_PASSWORD=replace_with_24_byte_hex',
  'POSTGRES_ADMIN_URL=postgresql://crm_admin:crm_dev_password@127.0.0.1:5441/archway_crm_dev',
  'DATABASE_URL=postgresql://crm_app:replace_with_16plus_char_hex@127.0.0.1:5441/archway_crm_dev',
  'CRM_APP_PASSWORD=replace_with_16plus_char_hex',
  'CRM_REPLY_SIGNING_SECRET=replace_with_24_byte_hex',
  'CRM_PORTAL_SIGNING_SECRET=replace_with_24_byte_hex',
  'CRM_VAULT_MASTER_KEY=replace_with_32_byte_hex',
  'ARCHWAY_CRM_TOKEN=replace_with_dev_bearer_token',
  'ARCHWAY_CRM_SESSION_SECRET=replace_with_32_byte_hex',
  'EXTRA_PLACEHOLDER=crm_app_dev_password',
  '',
].join('\n');

describe('scripts/setup-local.mjs', () => {
  it('replaces all placeholder tokens with distinct random secrets and syncs CRM_APP_PASSWORD with DATABASE_URL', () => {
    let seq = 0;
    const generated = generateLocalEnvContent(SAMPLE_ENV_EXAMPLE, () => {
      seq += 1;
      return String(seq).padStart(64, 'a');
    });

    assert.doesNotMatch(
      generated,
      /replace_with_|crm_app_dev_password/,
      'No placeholder secrets may survive generation',
    );
    const parsed = parseDotEnv(generated);
    assert.equal(parsed.CRM_APP_PASSWORD.length, 64);
    assert.equal(
      parsed.DATABASE_URL,
      `postgresql://crm_app:${parsed.CRM_APP_PASSWORD}@127.0.0.1:5441/archway_crm_dev`,
    );

    const uniqueSecrets = new Set([
      parsed.POSTGRES_ADMIN_PASSWORD,
      parsed.CRM_APP_PASSWORD,
      parsed.CRM_REPLY_SIGNING_SECRET,
      parsed.CRM_PORTAL_SIGNING_SECRET,
      parsed.CRM_VAULT_MASTER_KEY,
      parsed.ARCHWAY_CRM_TOKEN,
      parsed.ARCHWAY_CRM_SESSION_SECRET,
      parsed.EXTRA_PLACEHOLDER,
    ]);
    assert.equal(uniqueSecrets.size, 8, 'Every secret key must receive its own unique random value');
  });

  it('creates .env once with mode 0600 and preserves existing .env byte-for-byte on subsequent runs', (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crm-setup-env-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(path.join(dir, '.env.example'), SAMPLE_ENV_EXAMPLE, 'utf8');

    const firstOut = execFileSync(process.execPath, [SETUP_SCRIPT, '--env-only'], {
      encoding: 'utf8',
      env: { ...process.env, CRM_SETUP_ROOT_DIR: dir },
    });
    assert.match(firstOut, /Created .*\.env \(mode 0600\)/);
    const envPath = path.join(dir, '.env');
    const createdText = readFileSync(envPath, 'utf8');
    assert.doesNotMatch(createdText, /replace_with_|crm_app_dev_password/);
    const mode = statSync(envPath).mode & 0o777;
    assert.equal(mode, 0o600);

    // Mutate .env with operator custom setting; re-running setup must not overwrite it.
    const customEnv = `${createdText}\nCUSTOM_OPERATOR_FLAG=keep_me\n`;
    writeFileSync(envPath, customEnv, 'utf8');

    const secondOut = execFileSync(process.execPath, [SETUP_SCRIPT, '--env-only'], {
      encoding: 'utf8',
      env: { ...process.env, CRM_SETUP_ROOT_DIR: dir },
    });
    assert.match(secondOut, /Preserved existing .*\.env/);
    assert.equal(readFileSync(envPath, 'utf8'), customEnv);
    assert.equal(parseDotEnv(readFileSync(envPath, 'utf8')).CUSTOM_OPERATOR_FLAG, 'keep_me');
  });

  it('runs --dry-run via CLI without modifying files and prints clickable local URLs', (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crm-setup-dry-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(path.join(dir, '.env.example'), SAMPLE_ENV_EXAMPLE, 'utf8');

    const stdout = execFileSync(process.execPath, [SETUP_SCRIPT, '--', '--dry-run', '--seed'], {
      encoding: 'utf8',
      env: { ...process.env, CRM_SETUP_ROOT_DIR: dir },
    });

    assert.equal(existsSync(path.join(dir, '.env')), false, '--dry-run must not write .env');
    assert.match(stdout, /Would generate .*\.env/);
    assert.match(stdout, /Would run: docker compose up -d postgres/);
    assert.match(stdout, /Would run: pnpm run build/);
    assert.match(stdout, /Would seed realistic B2B SaaS dataset/);
    for (const url of Object.values(LOCAL_URLS)) {
      assert.ok(stdout.includes(url), `Output must include ${url}`);
    }
  });

  it('supports --empty, --skip-docker, --skip-build, ignores pnpm -- separator, and rejects invalid CLI flags or outdated runtimes', (t) => {
    assert.equal(parseSetupArgs(['--', '--dry-run']).ok, true);
    assert.equal(parseSetupArgs(['--seed', '--empty']).ok, false);
    assert.equal(parseSetupArgs(['--bogus']).ok, false);

    const badNode = checkToolVersions({ nodeVersion: '22.5.0', pnpmVersion: '10.1.0' });
    assert.equal(badNode.ok, false);
    assert.match(badNode.errors[0], /Node\.js >= 24/);

    const badPnpm = checkToolVersions({ nodeVersion: '24.0.0', pnpmVersion: '9.15.0' });
    assert.equal(badPnpm.ok, false);
    assert.match(badPnpm.errors[0], /pnpm >= 10/);

    const dir = mkdtempSync(path.join(tmpdir(), 'crm-setup-empty-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(path.join(dir, '.env.example'), SAMPLE_ENV_EXAMPLE, 'utf8');
    mkdirSync(path.join(dir, 'packages', 'kernel-wasm', 'dist'), { recursive: true });
    mkdirSync(path.join(dir, 'packages', 'cli', 'dist'), { recursive: true });
    mkdirSync(path.join(dir, 'apps', 'api', 'dist'), { recursive: true });
    writeFileSync(path.join(dir, 'packages', 'kernel-wasm', 'dist', 'crm_kernel.wasm'), Buffer.from([0, 97, 115, 109]));
    writeFileSync(path.join(dir, 'packages', 'cli', 'dist', 'index.js'), '');
    writeFileSync(path.join(dir, 'apps', 'api', 'dist', 'index.js'), '');

    const stdout = execFileSync(process.execPath, [SETUP_SCRIPT, '--dry-run', '--skip-docker', '--empty'], {
      encoding: 'utf8',
      env: { ...process.env, CRM_SETUP_ROOT_DIR: dir },
    });
    assert.match(stdout, /Workspace dist and crm_kernel\.wasm already present; skipping build/);
    assert.match(stdout, /Would bootstrap empty schema and pipeline/);
  });
});
