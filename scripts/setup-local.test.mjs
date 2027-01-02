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
  redactCommandForError,
  runCommand,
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

  it('percent-encodes special characters in DATABASE_URL and preserves exact CRM_APP_PASSWORD without $ replacement corruption', () => {
    const trickyPassword = 'p@ss:/#?%$&word_1234';
    let calls = 0;
    const generated = generateLocalEnvContent(SAMPLE_ENV_EXAMPLE, () => {
      calls += 1;
      if (calls === 1) return trickyPassword;
      return `sec_${calls}_$&`;
    });

    const parsed = parseDotEnv(generated);
    assert.equal(parsed.CRM_APP_PASSWORD, trickyPassword);
    assert.equal(
      parsed.DATABASE_URL,
      `postgresql://crm_app:${encodeURIComponent(trickyPassword)}@127.0.0.1:5441/archway_crm_dev`,
    );
    const parsedUrl = new URL(parsed.DATABASE_URL);
    assert.equal(parsedUrl.username, 'crm_app');
    assert.equal(decodeURIComponent(parsedUrl.password), trickyPassword);
    assert.equal(parsedUrl.hostname, '127.0.0.1');
    assert.equal(parsedUrl.port, '5441');
    assert.equal(parsedUrl.pathname, '/archway_crm_dev');
  });

  it('redacts database URLs, passwords, portal secrets, and tokens in runCommand errors and passes credentials via env', async (t) => {
    const rawDbSecret = 'SuperSecretAdminPass99';
    const rawAppPass = 'AppSecretPass!@#88';
    const rawPortalSecret = 'PortalSignSecret77';
    const rawToken = 'acrm_tok_secret_66';

    const redacted = redactCommandForError('node', [
      'cli.js',
      'migrate',
      '--database-url',
      `postgresql://crm_admin:${rawDbSecret}@127.0.0.1:5441/archway_crm_dev`,
      '--app-password',
      rawAppPass,
      '--portal-secret=PortalInline55',
      `--token=${rawToken}`,
      `https://user:${rawDbSecret}@example.com/hook`,
    ]);
    for (const secret of [rawDbSecret, rawAppPass, 'PortalInline55', rawToken]) {
      assert.equal(redacted.includes(secret), false, `Redacted string must not contain ${secret}`);
    }
    assert.match(redacted, /--database-url \[REDACTED\]/);
    assert.match(redacted, /--app-password \[REDACTED\]/);
    assert.match(redacted, /--portal-secret=\[REDACTED\]/);
    assert.match(redacted, /--token=\[REDACTED\]/);
    assert.match(redacted, /https:\/\/\[REDACTED\]@example\.com\/hook/);

    // runCommand non-zero exit must redact secrets
    assert.throws(
      () =>
        runCommand(
          'node',
          [
            'cli.js',
            'seed',
            '--database-url',
            `postgresql://crm_app:${rawAppPass}@127.0.0.1:5441/archway_crm_dev`,
            '--portal-secret',
            rawPortalSecret,
          ],
          {
            cwd: process.cwd(),
            env: {},
            spawnSyncImpl: () => ({ status: 1 }),
          },
        ),
      (err) => {
        assert.match(err.message, /Command exited with code 1/);
        assert.equal(err.message.includes(rawAppPass), false);
        assert.equal(err.message.includes(rawPortalSecret), false);
        return true;
      },
    );

    // runCommand spawn error must also redact URL userinfo
    assert.throws(
      () =>
        runCommand('node', [`postgresql://crm_app:${rawAppPass}@127.0.0.1:5441/archway_crm_dev`], {
          cwd: process.cwd(),
          env: {},
          spawnSyncImpl: () => ({
            status: null,
            error: new Error(`connect failed postgresql://crm_app:${rawAppPass}@127.0.0.1:5441/archway_crm_dev`),
          }),
        }),
      (err) => {
        assert.equal(err.message.includes(rawAppPass), false);
        assert.match(err.message, /postgresql:\/\/\[REDACTED\]@127\.0\.0\.1:5441/);
        return true;
      },
    );

    // End-to-end CLI run must pass credentials via child env rather than CLI argv
    const dir = mkdtempSync(path.join(tmpdir(), 'crm-setup-env-pass-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const captureLog = path.join(dir, 'captured-cli-calls.jsonl');
    const cliDir = path.join(dir, 'packages', 'cli', 'dist');
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n', 'utf8');
    writeFileSync(
      path.join(cliDir, 'index.js'),
      [
        "import { appendFileSync } from 'node:fs';",
        'const record = {',
        '  argv: process.argv.slice(2),',
        '  env: {',
        '    DATABASE_URL: process.env.DATABASE_URL ?? null,',
        '    CRM_APP_PASSWORD: process.env.CRM_APP_PASSWORD ?? null,',
        '    CRM_PORTAL_SIGNING_SECRET: process.env.CRM_PORTAL_SIGNING_SECRET ?? null,',
        '  },',
        '};',
        "appendFileSync(process.env.CAPTURE_LOG, JSON.stringify(record) + '\\n', 'utf8');",
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(dir, '.env'),
      [
        `POSTGRES_ADMIN_URL=postgresql://crm_admin:${rawDbSecret}@127.0.0.1:5441/archway_crm_dev`,
        `DATABASE_URL=postgresql://crm_app:${encodeURIComponent(rawAppPass)}@127.0.0.1:5441/archway_crm_dev`,
        `CRM_APP_PASSWORD=${rawAppPass}`,
        `CRM_PORTAL_SIGNING_SECRET=${rawPortalSecret}`,
        'ARCHWAY_CRM_ORG_ID=org_test',
      ].join('\n'),
      'utf8',
    );

    execFileSync(process.execPath, [SETUP_SCRIPT, '--skip-docker', '--skip-build', '--seed'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CRM_SETUP_ROOT_DIR: dir,
        CAPTURE_LOG: captureLog,
      },
    });
    const spawned = readFileSync(captureLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(spawned.length, 2);
    for (const call of spawned) {
      const joinedArgs = call.argv.join(' ');
      assert.equal(joinedArgs.includes(rawDbSecret), false, 'Admin secret must not appear in argv');
      assert.equal(joinedArgs.includes(rawAppPass), false, 'App password must not appear in argv');
      assert.equal(
        joinedArgs.includes(encodeURIComponent(rawAppPass)),
        false,
        'Encoded app password must not appear in argv',
      );
      assert.equal(joinedArgs.includes(rawPortalSecret), false, 'Portal secret must not appear in argv');
    }
    assert.equal(spawned[0].argv[0], 'migrate');
    assert.equal(spawned[0].env.DATABASE_URL, `postgresql://crm_admin:${rawDbSecret}@127.0.0.1:5441/archway_crm_dev`);
    assert.equal(spawned[0].env.CRM_APP_PASSWORD, rawAppPass);
    assert.equal(spawned[1].argv[0], 'seed');
    assert.equal(
      spawned[1].env.DATABASE_URL,
      `postgresql://crm_app:${encodeURIComponent(rawAppPass)}@127.0.0.1:5441/archway_crm_dev`,
    );
    assert.equal(spawned[1].env.CRM_PORTAL_SIGNING_SECRET, rawPortalSecret);
  });

  it('uses Codespaces forwarded HTTPS URLs while preserving explicit overrides and internal CRM_API_URL', () => {
    const template = [
      'CRM_API_URL=http://127.0.0.1:4201',
      'CRM_PUBLIC_BASE_URL=http://127.0.0.1:4201',
      'CRM_APP_URL=http://127.0.0.1:3020',
      'CRM_PORTALS_URL=http://127.0.0.1:4321',
      'CRM_APP_PASSWORD=replace_with_16plus_char_hex',
    ].join('\n');

    const parsed = parseDotEnv(
      generateLocalEnvContent(template, () => 'a'.repeat(48), {
        CODESPACE_NAME: 'demo-space',
        GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: 'app.github.dev',
        CRM_PORTALS_URL: 'https://custom-portals.example.test',
      }),
    );

    assert.equal(parsed.CRM_API_URL, 'http://127.0.0.1:4201');
    assert.equal(parsed.CRM_PUBLIC_BASE_URL, 'https://demo-space-4201.app.github.dev');
    assert.equal(parsed.CRM_APP_URL, 'https://demo-space-3020.app.github.dev');
    assert.equal(parsed.CRM_PORTALS_URL, 'https://custom-portals.example.test');

    const withLegacyAliases = parseDotEnv(
      generateLocalEnvContent(template, () => 'b'.repeat(48), {
        CODESPACE_NAME: 'demo-space',
        GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: 'app.github.dev',
        CRM_PUBLIC_API_URL: 'https://legacy-api.example.test',
        CRM_APP_PUBLIC_URL: 'https://legacy-app.example.test',
        PORTALS_URL: 'https://legacy-portals.example.test',
      }),
    );

    assert.equal(withLegacyAliases.CRM_API_URL, 'http://127.0.0.1:4201');
    assert.equal(withLegacyAliases.CRM_PUBLIC_BASE_URL, 'https://legacy-api.example.test');
    assert.equal(withLegacyAliases.CRM_APP_URL, 'https://legacy-app.example.test');
    assert.equal(withLegacyAliases.CRM_PORTALS_URL, 'https://legacy-portals.example.test');
  });
});
