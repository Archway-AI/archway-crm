import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  assertSafePrebuiltWasmUrl,
  DEFAULT_STABLE_WASM_RELEASE_TAG,
  ensureKernelWasm,
  getCargoBuildArgs,
  getLatestRustInputMtimeMs,
  inspectWasmArtifact,
  parseSha256Sums,
  resolvePrebuiltWasmUrls,
} from '../scripts/build.mjs';

const execFileAsync = promisify(execFile);

const BUILD_SCRIPT = fileURLToPath(new URL('../scripts/build.mjs', import.meta.url));

function makeFixtureRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'crm-kernel-wasm-build-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'crates', 'crm-kernel', 'src'), { recursive: true });
  mkdirSync(join(dir, 'packages', 'kernel-wasm', 'dist'), { recursive: true });

  const oldTime = new Date(Date.now() - 60_000);
  const cargoToml = join(dir, 'Cargo.toml');
  const crateToml = join(dir, 'crates', 'crm-kernel', 'Cargo.toml');
  const libRs = join(dir, 'crates', 'crm-kernel', 'src', 'lib.rs');

  writeFileSync(cargoToml, '[workspace]\nmembers = ["crates/crm-kernel"]\n');
  writeFileSync(crateToml, '[package]\nname = "crm-kernel"\nversion = "0.1.0"\n');
  writeFileSync(libRs, 'pub fn ok() -> i32 { 1 }\n');
  utimesSync(cargoToml, oldTime, oldTime);
  utimesSync(crateToml, oldTime, oldTime);
  utimesSync(libRs, oldTime, oldTime);

  return {
    rootDir: dir,
    libRs,
    wasmOut: join(dir, 'packages', 'kernel-wasm', 'dist', 'crm_kernel.wasm'),
  };
}

describe('packages/kernel-wasm/scripts/build.mjs', () => {
  it('skips recompiling in --if-missing mode when dist/crm_kernel.wasm exists and is newer than Rust sources', (t) => {
    const { rootDir, wasmOut } = makeFixtureRepo(t);
    writeFileSync(wasmOut, Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    const freshTime = new Date(Date.now() - 5_000);
    utimesSync(wasmOut, freshTime, freshTime);

    let buildCalls = 0;
    const outcome = ensureKernelWasm({
      ifMissing: true,
      rootDir,
      wasmOut,
      hasCargo: true,
      hasDocker: false,
      buildWithCargo: () => {
        buildCalls += 1;
      },
      log: () => {},
    });

    assert.equal(outcome.action, 'skipped');
    assert.equal(outcome.reason, 'fresh');
    assert.equal(buildCalls, 0);
  });

  it('skips recompiling when crates/ is absent (e.g. Docker node-builder stage) and dist/crm_kernel.wasm is prebuilt', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'crm-kernel-wasm-docker-stage-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const distDir = join(dir, 'packages', 'kernel-wasm', 'dist');
    mkdirSync(distDir, { recursive: true });
    const wasmOut = join(distDir, 'crm_kernel.wasm');
    writeFileSync(wasmOut, Buffer.from([0x00, 0x61, 0x73, 0x6d]));

    assert.equal(getLatestRustInputMtimeMs(dir), 0);
    assert.equal(inspectWasmArtifact({ rootDir: dir, wasmOut }).status, 'fresh');

    const outcome = ensureKernelWasm({
      ifMissing: true,
      rootDir: dir,
      wasmOut,
      hasCargo: false,
      hasDocker: false,
      log: () => {},
    });
    assert.equal(outcome.action, 'skipped');
    assert.equal(outcome.reason, 'fresh');
  });

  it('rebuilds automatically when dist/crm_kernel.wasm is missing or Rust sources are newer', (t) => {
    const { rootDir, libRs, wasmOut } = makeFixtureRepo(t);
    const invocations = [];

    // Case 1: missing artifact -> builds via cargo
    const missingOutcome = ensureKernelWasm({
      ifMissing: true,
      rootDir,
      wasmOut,
      hasCargo: true,
      hasDocker: false,
      buildWithCargo: ({ wasmOut: out }) => {
        invocations.push('cargo:missing');
        writeFileSync(out, Buffer.from([0x00, 0x61, 0x73, 0x6d]));
      },
      log: () => {},
    });
    assert.equal(missingOutcome.action, 'built');
    assert.equal(missingOutcome.toolchain, 'cargo');
    assert.equal(missingOutcome.reason, 'missing');

    // Case 2: source modified after wasm -> marks stale and rebuilds via docker when cargo absent
    const olderWasm = new Date(Date.now() - 20_000);
    utimesSync(wasmOut, olderWasm, olderWasm);
    const newerSrc = new Date(Date.now() - 1_000);
    utimesSync(libRs, newerSrc, newerSrc);

    assert.equal(inspectWasmArtifact({ rootDir, wasmOut }).status, 'stale');

    const staleOutcome = ensureKernelWasm({
      ifMissing: true,
      rootDir,
      wasmOut,
      hasCargo: false,
      hasDocker: true,
      buildWithDocker: ({ wasmOut: out }) => {
        invocations.push('docker:stale');
        writeFileSync(out, Buffer.from([0x00, 0x61, 0x73, 0x6d]));
      },
      log: () => {},
    });
    assert.equal(staleOutcome.action, 'built');
    assert.equal(staleOutcome.toolchain, 'docker');
    assert.equal(staleOutcome.reason, 'stale');
    assert.deepEqual(invocations, ['cargo:missing', 'docker:stale']);
  });

  it('fails loudly with actionable guidance when missing without cargo or docker, unless CRM_ALLOW_MISSING_WASM=1', (t) => {
    const { rootDir, wasmOut } = makeFixtureRepo(t);

    assert.throws(
      () =>
        ensureKernelWasm({
          ifMissing: true,
          rootDir,
          wasmOut,
          env: {},
          hasCargo: false,
          hasDocker: false,
          log: () => {},
        }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Compiled WASM kernel is missing/);
        assert.match(err.message, /wasm32-unknown-unknown/);
        assert.match(err.message, /CRM_ALLOW_MISSING_WASM=1/);
        return true;
      },
    );

    const warnings = [];
    const optOut = ensureKernelWasm({
      ifMissing: true,
      rootDir,
      wasmOut,
      env: { CRM_ALLOW_MISSING_WASM: '1' },
      hasCargo: false,
      hasDocker: false,
      log: () => {},
      warn: (msg) => warnings.push(msg),
    });
    assert.equal(optOut.action, 'allowed_missing');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /CRM_ALLOW_MISSING_WASM=1/);
  });

  it('passes --locked to cargo build when Cargo.lock exists and omits it otherwise', (t) => {
    const { rootDir, wasmOut } = makeFixtureRepo(t);
    const fakeBinDir = join(rootDir, 'fake-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeCargo = join(fakeBinDir, 'cargo');
    writeFileSync(
      fakeCargo,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const hasLocked = process.argv.includes('--locked');",
        "const expectLocked = process.env.EXPECT_LOCKED === '1';",
        'if (hasLocked !== expectLocked) {',
        '  console.error(`Expected --locked=${expectLocked}, got args=${JSON.stringify(process.argv.slice(2))}`);',
        '  process.exit(2);',
        '}',
        "const outDir = path.join(process.cwd(), 'target', 'wasm32-unknown-unknown', 'release');",
        'fs.mkdirSync(outDir, { recursive: true });',
        "fs.writeFileSync(path.join(outDir, 'crm_kernel.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));",
        '',
      ].join('\n'),
    );
    chmodSync(fakeCargo, 0o755);

    const pathEnv = `${fakeBinDir}:${process.env.PATH ?? ''}`;

    // Without Cargo.lock -> must omit --locked
    assert.equal(getCargoBuildArgs(rootDir).includes('--locked'), false);
    const unlockedOutcome = ensureKernelWasm({
      ifMissing: false,
      rootDir,
      wasmOut,
      hasCargo: true,
      hasDocker: false,
      env: { ...process.env, PATH: pathEnv, EXPECT_LOCKED: '0' },
      log: () => {},
    });
    assert.equal(unlockedOutcome.action, 'built');
    assert.equal(unlockedOutcome.toolchain, 'cargo');

    // With Cargo.lock -> must pass --locked
    writeFileSync(join(rootDir, 'Cargo.lock'), '# lockfile\n');
    assert.equal(getCargoBuildArgs(rootDir).includes('--locked'), true);
    const lockedOutcome = ensureKernelWasm({
      ifMissing: false,
      rootDir,
      wasmOut,
      hasCargo: true,
      hasDocker: false,
      env: { ...process.env, PATH: pathEnv, EXPECT_LOCKED: '1' },
      log: () => {},
    });
    assert.equal(lockedOutcome.action, 'built');
    assert.equal(lockedOutcome.toolchain, 'cargo');
  });

  it('exits 0 rapidly via CLI --if-missing when repository dist/crm_kernel.wasm is already fresh', () => {
    const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
    const wasmOut = resolve(repoRoot, 'packages/kernel-wasm/dist/crm_kernel.wasm');
    const state = inspectWasmArtifact({ rootDir: repoRoot, wasmOut });
    assert.equal(
      state.status,
      'fresh',
      `Expected ${wasmOut} to be fresh during package test run, got ${state.status}`,
    );
    const start = Date.now();
    execFileSync(process.execPath, [BUILD_SCRIPT, '--if-missing'], {
      cwd: resolve(repoRoot, 'packages/kernel-wasm'),
      stdio: 'pipe',
    });
    assert.ok(Date.now() - start < 5000, '--if-missing skip must complete immediately');
  });

  it('CRM_WASM_PREBUILT=1 accepts a binary matching CRM_WASM_SHA256 or SHA256SUMS.txt', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'crm-kernel-wasm-prebuilt-ok-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const wasmOut = join(dir, 'packages', 'kernel-wasm', 'dist', 'crm_kernel.wasm');
    const validWasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const validSha = createHash('sha256').update(validWasm).digest('hex');
    const sumsBody = `${validSha}  crm_kernel.wasm\n${'0'.repeat(64)}  archway-crm-extension.zip\n`;
    assert.equal(parseSha256Sums(sumsBody, 'crm_kernel.wasm'), validSha);

    const server = createServer((req, res) => {
      if (req.url === '/v2.7.0/crm_kernel.wasm') {
        res.writeHead(200, { 'content-type': 'application/wasm' });
        res.end(validWasm);
        return;
      }
      if (req.url === '/v2.7.0/SHA256SUMS.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(sumsBody);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const { port } = server.address();
    const releaseUrl = `http://127.0.0.1:${port}/v2.7.0/crm_kernel.wasm`;

    // Case 1: Explicit CRM_WASM_SHA256 via CLI
    const { stdout: directOut } = await execFileAsync(process.execPath, [BUILD_SCRIPT, '--if-missing'], {
      env: {
        ...process.env,
        CRM_WASM_PREBUILT: '1',
        CRM_WASM_RELEASE_URL: releaseUrl,
        CRM_WASM_SHA256: validSha,
        CRM_WASM_ROOT_DIR: dir,
        CRM_WASM_OUT: wasmOut,
      },
    });
    assert.match(directOut, /verified SHA-256/);
    assert.deepEqual(readFileSync(join(dir, 'packages', 'kernel-wasm', 'dist', 'crm_kernel.wasm')), validWasm);

    // Case 2: SHA256SUMS.txt alongside release URL via CLI
    rmSync(wasmOut);
    const { stdout: sumsOut } = await execFileAsync(process.execPath, [BUILD_SCRIPT, '--if-missing'], {
      env: {
        ...process.env,
        CRM_WASM_PREBUILT: '1',
        CRM_WASM_RELEASE_URL: releaseUrl,
        CRM_WASM_ROOT_DIR: dir,
        CRM_WASM_OUT: wasmOut,
      },
    });
    assert.match(sumsOut, /verified SHA-256/);
    assert.deepEqual(readFileSync(join(dir, 'packages', 'kernel-wasm', 'dist', 'crm_kernel.wasm')), validWasm);
  });

  it('CRM_WASM_PREBUILT=1 fails closed on SHA-256 mismatch or missing checksum without writing wasmOut', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'crm-kernel-wasm-prebuilt-fail-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const wasmOut = join(dir, 'packages', 'kernel-wasm', 'dist', 'crm_kernel.wasm');
    const validWasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const wrongSha = 'f'.repeat(64);
    let wasmRequestedWhenMissingSums = false;

    const server = createServer((req, res) => {
      if (req.url === '/mismatch/crm_kernel.wasm') {
        res.writeHead(200, { 'content-type': 'application/wasm' });
        res.end(validWasm);
        return;
      }
      if (req.url === '/missing-sums/SHA256SUMS.txt') {
        res.writeHead(404);
        res.end('missing');
        return;
      }
      if (req.url === '/missing-sums/crm_kernel.wasm') {
        wasmRequestedWhenMissingSums = true;
        res.writeHead(200, { 'content-type': 'application/wasm' });
        res.end(validWasm);
        return;
      }
      if (req.url === '/missing-entry/SHA256SUMS.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`${'a'.repeat(64)}  other-file.zip\n`);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const { port } = server.address();

    // 1. Hash mismatch -> exits non-zero and leaves wasmOut absent
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [BUILD_SCRIPT, '--if-missing'], {
          env: {
            ...process.env,
            CRM_WASM_PREBUILT: '1',
            CRM_WASM_RELEASE_URL: `http://127.0.0.1:${port}/mismatch/crm_kernel.wasm`,
            CRM_WASM_SHA256: wrongSha,
            CRM_WASM_ROOT_DIR: dir,
            CRM_WASM_OUT: wasmOut,
          },
        }),
      (err) => {
        assert.match(String(err.stderr ?? err.message), /SHA-256 checksum mismatch/);
        return true;
      },
    );
    assert.equal(existsSync(wasmOut), false, 'Mismatched binary must never be written to wasmOut');

    // 2. Missing SHA256SUMS.txt (404) -> fails closed without fetching or writing unverified binary
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [BUILD_SCRIPT, '--if-missing'], {
          env: {
            ...process.env,
            CRM_WASM_PREBUILT: '1',
            CRM_WASM_RELEASE_URL: `http://127.0.0.1:${port}/missing-sums/crm_kernel.wasm`,
            CRM_WASM_ROOT_DIR: dir,
            CRM_WASM_OUT: wasmOut,
          },
        }),
      (err) => {
        assert.match(String(err.stderr ?? err.message), /Refusing to install unverified prebuilt WASM/);
        return true;
      },
    );
    assert.equal(wasmRequestedWhenMissingSums, false);
    assert.equal(existsSync(wasmOut), false);

    // 3. SHA256SUMS.txt exists without crm_kernel.wasm entry -> fails closed
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [BUILD_SCRIPT, '--if-missing'], {
          env: {
            ...process.env,
            CRM_WASM_PREBUILT: '1',
            CRM_WASM_RELEASE_URL: `http://127.0.0.1:${port}/missing-entry/crm_kernel.wasm`,
            CRM_WASM_ROOT_DIR: dir,
            CRM_WASM_OUT: wasmOut,
          },
        }),
      (err) => {
        assert.match(String(err.stderr ?? err.message), /missing SHA-256 entry/);
        return true;
      },
    );
    assert.equal(existsSync(wasmOut), false);
  });

  it('CRM_WASM_PREBUILT=1 rejects remote non-HTTPS release and checksum URLs before issuing any network fetch', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'crm-kernel-wasm-insecure-url-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const wasmOut = join(dir, 'packages', 'kernel-wasm', 'dist', 'crm_kernel.wasm');

    const serverRequests = [];
    const server = createServer((req, res) => {
      serverRequests.push(req.url);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${'a'.repeat(64)}  crm_kernel.wasm\n`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const { port } = server.address();

    // 1. Remote plaintext HTTP release URL fails closed BEFORE fetching even a reachable loopback checksumsUrl
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [BUILD_SCRIPT, '--if-missing'], {
          env: {
            ...process.env,
            CRM_WASM_PREBUILT: '1',
            CRM_WASM_RELEASE_URL: 'http://attacker.example/crm_kernel.wasm',
            CRM_WASM_CHECKSUMS_URL: `http://127.0.0.1:${port}/SHA256SUMS.txt`,
            CRM_WASM_ROOT_DIR: dir,
            CRM_WASM_OUT: wasmOut,
          },
        }),
      (err) => {
        assert.match(String(err.stderr ?? err.message), /insecure URL/i);
        return true;
      },
    );
    assert.equal(serverRequests.length, 0, 'Must fail closed before issuing any network fetch');
    assert.equal(existsSync(wasmOut), false);

    // 2. Remote plaintext HTTP release URL with explicit CRM_WASM_SHA256 also fails closed
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [BUILD_SCRIPT, '--if-missing'], {
          env: {
            ...process.env,
            CRM_WASM_PREBUILT: '1',
            CRM_WASM_RELEASE_URL: 'http://attacker.example/crm_kernel.wasm',
            CRM_WASM_SHA256: 'a'.repeat(64),
            CRM_WASM_ROOT_DIR: dir,
            CRM_WASM_OUT: wasmOut,
          },
        }),
      (err) => {
        assert.match(String(err.stderr ?? err.message), /insecure URL/i);
        return true;
      },
    );
    assert.equal(existsSync(wasmOut), false);

    // 3. Remote plaintext HTTP checksums URL fails closed BEFORE fetching even a reachable loopback release URL
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [BUILD_SCRIPT, '--if-missing'], {
          env: {
            ...process.env,
            CRM_WASM_PREBUILT: '1',
            CRM_WASM_RELEASE_URL: `http://127.0.0.1:${port}/crm_kernel.wasm`,
            CRM_WASM_CHECKSUMS_URL: 'http://attacker.example/SHA256SUMS.txt',
            CRM_WASM_SHA256: 'a'.repeat(64),
            CRM_WASM_ROOT_DIR: dir,
            CRM_WASM_OUT: wasmOut,
          },
        }),
      (err) => {
        assert.match(String(err.stderr ?? err.message), /insecure URL/i);
        return true;
      },
    );
    assert.equal(serverRequests.length, 0, 'Must fail closed before issuing any network fetch');
    assert.equal(existsSync(wasmOut), false);

    // 4. Direct URL policy checks reject non-HTTP(S) schemes and spoofed loopback hosts, while allowing HTTPS and loopback
    for (const badUrl of [
      'http://attacker.example/crm_kernel.wasm',
      'http://127.0.0.1.attacker.example/crm_kernel.wasm',
      'file:///etc/passwd',
      'ftp://attacker.example/crm_kernel.wasm',
    ]) {
      assert.throws(() => assertSafePrebuiltWasmUrl(badUrl), /insecure URL/i);
    }
    assert.equal(
      assertSafePrebuiltWasmUrl('https://github.com/Archway-AI/archway-crm/releases/download/v2.7.0/crm_kernel.wasm')
        .protocol,
      'https:',
    );
    assert.equal(assertSafePrebuiltWasmUrl('http://127.0.0.1:8080/crm_kernel.wasm').hostname, '127.0.0.1');
    assert.equal(assertSafePrebuiltWasmUrl('http://localhost:8080/crm_kernel.wasm').hostname, 'localhost');
    assert.equal(assertSafePrebuiltWasmUrl('http://[::1]:8080/crm_kernel.wasm').hostname, '[::1]');
  });

  it('defaults prebuilt WASM release URL to latest published stable tag (v2.6.1) and honors CRM_WASM_RELEASE_TAG / ARCHWAY_RELEASE_TAG overrides', () => {
    // Default without env overrides must pin to the published stable release tag, not untagged candidate package.json version
    const def = resolvePrebuiltWasmUrls({ env: {} });
    assert.equal(def.releaseTag, DEFAULT_STABLE_WASM_RELEASE_TAG);
    assert.equal(def.releaseTag, 'v2.6.1');
    assert.equal(
      def.wasmUrl,
      'https://github.com/Archway-AI/archway-crm/releases/download/v2.6.1/crm_kernel.wasm',
    );
    assert.equal(
      def.checksumsUrl,
      'https://github.com/Archway-AI/archway-crm/releases/download/v2.6.1/SHA256SUMS.txt',
    );

    // ARCHWAY_RELEASE_TAG allows opting into release candidate v2.7.0 (with or without leading v)
    const viaArchwayTag = resolvePrebuiltWasmUrls({ env: { ARCHWAY_RELEASE_TAG: '2.7.0' } });
    assert.equal(viaArchwayTag.releaseTag, 'v2.7.0');
    assert.equal(
      viaArchwayTag.wasmUrl,
      'https://github.com/Archway-AI/archway-crm/releases/download/v2.7.0/crm_kernel.wasm',
    );

    // CRM_WASM_RELEASE_TAG takes precedence over ARCHWAY_RELEASE_TAG
    const viaWasmTag = resolvePrebuiltWasmUrls({
      env: { ARCHWAY_RELEASE_TAG: 'v2.7.0', CRM_WASM_RELEASE_TAG: 'v2.7.1-rc1' },
    });
    assert.equal(viaWasmTag.releaseTag, 'v2.7.1-rc1');
    assert.equal(
      viaWasmTag.wasmUrl,
      'https://github.com/Archway-AI/archway-crm/releases/download/v2.7.1-rc1/crm_kernel.wasm',
    );

    // Reject path traversal or invalid release tags
    for (const badTag of ['../evil', 'v2.7.0/extra', 'v2.7.0?x=1']) {
      assert.throws(
        () => resolvePrebuiltWasmUrls({ env: { CRM_WASM_RELEASE_TAG: badTag } }),
        /Invalid CRM_WASM_RELEASE_TAG/,
      );
    }
  });
});
