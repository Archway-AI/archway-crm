import { createHash, timingSafeEqual } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PKG_DIR = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_ROOT_DIR = fileURLToPath(new URL('../../', new URL('../', import.meta.url)));
export const DEFAULT_DIST_DIR = resolve(DEFAULT_PKG_DIR, 'dist');
export const DEFAULT_WASM_OUT = resolve(DEFAULT_DIST_DIR, 'crm_kernel.wasm');
export const WASM_TARGET = 'wasm32-unknown-unknown';
export const DEFAULT_RUST_DOCKER_IMAGE = 'rust:1.100.1-slim';
export const DEFAULT_STABLE_WASM_RELEASE_TAG = 'v2.6.1';
export const DEFAULT_GITHUB_RELEASE_BASE =
  'https://github.com/Archway-AI/archway-crm/releases/download';
const RELEASE_TAG_RE = /^v?[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function assertSafePrebuiltWasmUrl(rawUrl, envName = 'CRM_WASM_RELEASE_URL') {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(
      `[crm-kernel-wasm] Refusing to download prebuilt WASM: ${envName} is not a valid URL ("${rawUrl}").`,
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(
      `[crm-kernel-wasm] Refusing to download prebuilt WASM over insecure URL (${envName}="${rawUrl}"): only https:// URLs (or http:// loopback hosts for local testing) are allowed.`,
    );
  }
  return parsed;
}

function walkMaxMtimeMs(dirPath) {
  let maxMtime = 0;
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.name === 'target' || entry.name === 'node_modules' || entry.name === '.git') {
      continue;
    }
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const nested = walkMaxMtimeMs(full);
      if (nested > maxMtime) maxMtime = nested;
    } else if (entry.isFile()) {
      try {
        const mtime = statSync(full).mtimeMs;
        if (mtime > maxMtime) maxMtime = mtime;
      } catch {
        // ignore transient files
      }
    }
  }
  return maxMtime;
}

export function getLatestRustInputMtimeMs(rootDir = DEFAULT_ROOT_DIR) {
  let maxMtime = 0;
  for (const rel of ['Cargo.toml', 'Cargo.lock']) {
    const filePath = resolve(rootDir, rel);
    if (existsSync(filePath)) {
      try {
        const mtime = statSync(filePath).mtimeMs;
        if (mtime > maxMtime) maxMtime = mtime;
      } catch {
        // ignore unreadable root manifest
      }
    }
  }
  const crateDir = resolve(rootDir, 'crates', 'crm-kernel');
  if (existsSync(crateDir)) {
    const crateMtime = walkMaxMtimeMs(crateDir);
    if (crateMtime > maxMtime) maxMtime = crateMtime;
  }
  return maxMtime;
}

export function inspectWasmArtifact({
  rootDir = DEFAULT_ROOT_DIR,
  wasmOut = DEFAULT_WASM_OUT,
} = {}) {
  const latestInputMtimeMs = getLatestRustInputMtimeMs(rootDir);
  if (!existsSync(wasmOut)) {
    return { status: 'missing', wasmOut, wasmMtimeMs: null, latestInputMtimeMs };
  }
  let stat;
  try {
    stat = statSync(wasmOut);
  } catch {
    return { status: 'missing', wasmOut, wasmMtimeMs: null, latestInputMtimeMs };
  }
  if (!stat.isFile() || stat.size === 0) {
    return { status: 'missing', wasmOut, wasmMtimeMs: null, latestInputMtimeMs };
  }
  if (latestInputMtimeMs > 0 && stat.mtimeMs < latestInputMtimeMs) {
    return {
      status: 'stale',
      wasmOut,
      wasmMtimeMs: stat.mtimeMs,
      latestInputMtimeMs,
    };
  }
  return {
    status: 'fresh',
    wasmOut,
    wasmMtimeMs: stat.mtimeMs,
    latestInputMtimeMs,
  };
}

export function detectToolchains({ spawnSyncImpl = spawnSync } = {}) {
  const hasCargo = spawnSyncImpl('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
  const hasDocker =
    !hasCargo && spawnSyncImpl('docker', ['info'], { stdio: 'ignore' }).status === 0;
  return { hasCargo, hasDocker };
}

export function getCargoBuildArgs(rootDir = DEFAULT_ROOT_DIR) {
  const args = ['build', '-p', 'crm-kernel', '--target', WASM_TARGET, '--release'];
  if (existsSync(resolve(rootDir, 'Cargo.lock'))) {
    args.push('--locked');
  }
  return args;
}

function defaultBuildWithCargo({ rootDir, wasmOut, env }) {
  mkdirSync(resolve(wasmOut, '..'), { recursive: true });
  execFileSync('cargo', getCargoBuildArgs(rootDir), {
    cwd: rootDir,
    stdio: 'inherit',
    env,
  });
  const builtPath = resolve(
    rootDir,
    env.CARGO_TARGET_DIR ?? 'target',
    WASM_TARGET,
    'release/crm_kernel.wasm',
  );
  copyFileSync(builtPath, wasmOut);
  const now = new Date();
  utimesSync(wasmOut, now, now);
}

function defaultBuildWithDocker({ rootDir, wasmOut, env, log }) {
  mkdirSync(resolve(wasmOut, '..'), { recursive: true });
  const image = env.CRM_RUST_DOCKER_IMAGE ?? DEFAULT_RUST_DOCKER_IMAGE;
  const container = `crm-kernel-wasm-build-${Date.now()}-${process.pid}`;
  const cargoLockPath = resolve(rootDir, 'Cargo.lock');
  const hadCargoLock = existsSync(cargoLockPath);
  const cargoBuildArgs = hadCargoLock
    ? 'cargo test -p crm-kernel --locked -- --nocapture && cargo build -p crm-kernel --target wasm32-unknown-unknown --release --locked'
    : 'cargo test -p crm-kernel -- --nocapture && cargo build -p crm-kernel --target wasm32-unknown-unknown --release';

  log(`[crm-kernel-wasm] cargo not on PATH; building via Docker image ${image}...`);
  try {
    execFileSync(
      'docker',
      [
        'create',
        '--name',
        container,
        '-w',
        '/work',
        image,
        'sh',
        '-c',
        `rustup target add ${WASM_TARGET} && ${cargoBuildArgs}`,
      ],
      { stdio: 'inherit', env },
    );
    execFileSync('docker', ['cp', resolve(rootDir, 'Cargo.toml'), `${container}:/work/Cargo.toml`], {
      stdio: 'inherit',
      env,
    });
    if (hadCargoLock) {
      execFileSync('docker', ['cp', cargoLockPath, `${container}:/work/Cargo.lock`], {
        stdio: 'inherit',
        env,
      });
    }
    execFileSync('docker', ['cp', resolve(rootDir, 'crates'), `${container}:/work/crates`], {
      stdio: 'inherit',
      env,
    });
    execFileSync('docker', ['start', '-a', container], { stdio: 'inherit', env });
    if (!hadCargoLock) {
      execFileSync('docker', ['cp', `${container}:/work/Cargo.lock`, cargoLockPath], {
        stdio: 'inherit',
        env,
      });
    }
    execFileSync(
      'docker',
      ['cp', `${container}:/work/target/${WASM_TARGET}/release/crm_kernel.wasm`, wasmOut],
      { stdio: 'inherit', env },
    );
    const now = new Date();
    utimesSync(wasmOut, now, now);
  } finally {
    spawnSync('docker', ['rm', '-f', container], { stdio: 'ignore', env });
  }
}

export function readKernelPackageVersion(rootDir = DEFAULT_ROOT_DIR) {
  for (const rel of [join('packages', 'kernel-wasm', 'package.json'), 'package.json']) {
    const pkgPath = resolve(rootDir, rel);
    if (!existsSync(pkgPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // try fallback manifest
    }
  }
  return '0.0.0';
}

export function normalizePrebuiltWasmReleaseTag(rawTag, envName = 'CRM_WASM_RELEASE_TAG') {
  const trimmed = String(rawTag ?? '').trim();
  if (!trimmed || !RELEASE_TAG_RE.test(trimmed) || trimmed.includes('..')) {
    throw new Error(
      `[crm-kernel-wasm] Invalid ${envName} ("${rawTag}"): expected a Git release tag such as "${DEFAULT_STABLE_WASM_RELEASE_TAG}" or "v2.7.0".`,
    );
  }
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
}

export function resolvePrebuiltWasmUrls({ env = process.env } = {}) {
  const explicitTag = env.CRM_WASM_RELEASE_TAG?.trim() || env.ARCHWAY_RELEASE_TAG?.trim();
  const tagSource = env.CRM_WASM_RELEASE_TAG?.trim()
    ? 'CRM_WASM_RELEASE_TAG'
    : env.ARCHWAY_RELEASE_TAG?.trim()
      ? 'ARCHWAY_RELEASE_TAG'
      : 'DEFAULT_STABLE_WASM_RELEASE_TAG';
  const releaseTag = explicitTag
    ? normalizePrebuiltWasmReleaseTag(explicitTag, tagSource)
    : DEFAULT_STABLE_WASM_RELEASE_TAG;
  const wasmUrl =
    env.CRM_WASM_RELEASE_URL?.trim() ||
    `${DEFAULT_GITHUB_RELEASE_BASE}/${releaseTag}/crm_kernel.wasm`;
  const parsed = assertSafePrebuiltWasmUrl(wasmUrl, 'CRM_WASM_RELEASE_URL');
  const assetFilename = basename(parsed.pathname) || 'crm_kernel.wasm';
  const checksumsUrl =
    env.CRM_WASM_CHECKSUMS_URL?.trim() || new URL('./SHA256SUMS.txt', parsed).toString();
  const parsedChecksums = assertSafePrebuiltWasmUrl(checksumsUrl, 'CRM_WASM_CHECKSUMS_URL');
  return {
    wasmUrl: parsed.toString(),
    checksumsUrl: parsedChecksums.toString(),
    assetFilename,
    releaseTag,
  };
}

export function parseSha256Sums(content, targetFilename = 'crm_kernel.wasm') {
  const targetBase = basename(targetFilename);
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const filename = basename(match[2].trim());
    if (filename === targetBase) {
      return digest;
    }
  }
  return null;
}

export async function fetchVerifiedPrebuiltWasm({
  rootDir = DEFAULT_ROOT_DIR,
  wasmOut = DEFAULT_WASM_OUT,
  env = process.env,
  fetchImpl = fetch,
  log = (msg) => console.log(msg),
} = {}) {
  const { wasmUrl, checksumsUrl, assetFilename } = resolvePrebuiltWasmUrls({ rootDir, env });

  // 1. Resolve expected SHA-256 digest (fail closed if missing or malformed).
  let expectedSha256 = null;
  let checksumSource = 'CRM_WASM_SHA256';
  const explicitSha = env.CRM_WASM_SHA256?.trim();
  if (explicitSha) {
    if (!SHA256_HEX_RE.test(explicitSha)) {
      throw new Error(
        `[crm-kernel-wasm] Refusing to download prebuilt WASM: CRM_WASM_SHA256 must be a 64-character hex SHA-256 digest (got "${explicitSha}").`,
      );
    }
    expectedSha256 = explicitSha.toLowerCase();
  } else {
    checksumSource = checksumsUrl;
    let sumRes;
    try {
      sumRes = await fetchImpl(checksumsUrl);
    } catch (err) {
      throw new Error(
        `[crm-kernel-wasm] Refusing to install unverified prebuilt WASM: failed to fetch ${checksumsUrl} (${err instanceof Error ? err.message : String(err)}). Set CRM_WASM_SHA256 or ensure SHA256SUMS.txt is published.`,
      );
    }
    if (!sumRes.ok) {
      throw new Error(
        `[crm-kernel-wasm] Refusing to install unverified prebuilt WASM: ${checksumsUrl} returned HTTP ${sumRes.status}. Set CRM_WASM_SHA256 or ensure SHA256SUMS.txt is published.`,
      );
    }
    const sumsText = await sumRes.text();
    expectedSha256 = parseSha256Sums(sumsText, assetFilename);
    if (!expectedSha256) {
      throw new Error(
        `[crm-kernel-wasm] Refusing to install unverified prebuilt WASM: missing SHA-256 entry for ${assetFilename} in ${checksumsUrl}.`,
      );
    }
  }

  // 2. Download prebuilt WASM artifact.
  const wasmRes = await fetchImpl(wasmUrl);
  if (!wasmRes.ok) {
    throw new Error(
      `[crm-kernel-wasm] Failed to download prebuilt WASM from ${wasmUrl}: HTTP ${wasmRes.status}.`,
    );
  }
  const bytes = Buffer.from(await wasmRes.arrayBuffer());
  if (bytes.length < 4 || !bytes.subarray(0, 4).equals(WASM_MAGIC)) {
    throw new Error(
      `[crm-kernel-wasm] Downloaded artifact from ${wasmUrl} is not a valid WebAssembly binary (missing \\0asm magic header).`,
    );
  }

  // 3. Strictly verify SHA-256 before writing anything to wasmOut.
  const actualSha256 = createHash('sha256').update(bytes).digest('hex');
  const expectedBuf = Buffer.from(expectedSha256, 'hex');
  const actualBuf = Buffer.from(actualSha256, 'hex');
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    throw new Error(
      `[crm-kernel-wasm] SHA-256 checksum mismatch for ${wasmUrl} (source: ${checksumSource}): expected ${expectedSha256}, got ${actualSha256}. Refusing to install tampered or mismatched binary.`,
    );
  }

  // 4. Atomically write verified binary into place.
  mkdirSync(resolve(wasmOut, '..'), { recursive: true });
  const tmpPath = `${wasmOut}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmpPath, bytes);
    const now = new Date();
    utimesSync(tmpPath, now, now);
    renameSync(tmpPath, wasmOut);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  log(`[crm-kernel-wasm] verified SHA-256 (${actualSha256.slice(0, 12)}...) and wrote ${wasmOut}`);
  return {
    action: 'downloaded',
    toolchain: 'prebuilt',
    wasmOut,
    wasmUrl,
    sha256: actualSha256,
    checksumSource,
  };
}

export function formatMissingToolchainError({ status, wasmOut, rootDir }) {
  const reasonLine =
    status === 'stale'
      ? `Compiled WASM kernel at ${wasmOut} is older than Rust sources under ${resolve(rootDir, 'crates/crm-kernel')}, and neither cargo nor a running Docker daemon is available to rebuild it.`
      : `Compiled WASM kernel is missing at ${wasmOut}, and neither cargo nor a running Docker daemon is available to build it.`;

  return [
    `[crm-kernel-wasm] ${reasonLine}`,
    '',
    'Fix options:',
    `  1. Install Rust (https://rustup.rs) and run: rustup target add ${WASM_TARGET} && pnpm run wasm:build`,
    `  2. Start Docker Desktop / Docker Engine and re-run: pnpm run build (uses ${DEFAULT_RUST_DOCKER_IMAGE})`,
    `  3. Fetch a SHA-256 verified release binary (defaults to ${DEFAULT_STABLE_WASM_RELEASE_TAG}; override with CRM_WASM_RELEASE_TAG or ARCHWAY_RELEASE_TAG): CRM_WASM_PREBUILT=1 pnpm run wasm:build`,
    '  4. For TypeScript-only checks where crm_kernel.wasm is not executed, explicitly set CRM_ALLOW_MISSING_WASM=1',
  ].join('\n');
}

export function ensureKernelWasm({
  ifMissing = false,
  rootDir = DEFAULT_ROOT_DIR,
  wasmOut = DEFAULT_WASM_OUT,
  env = process.env,
  spawnSyncImpl = spawnSync,
  hasCargo: overrideHasCargo,
  hasDocker: overrideHasDocker,
  buildWithCargo = defaultBuildWithCargo,
  buildWithDocker = defaultBuildWithDocker,
  log = (msg) => console.log(msg),
  warn = (msg) => console.warn(msg),
} = {}) {
  const artifact = inspectWasmArtifact({ rootDir, wasmOut });
  if (ifMissing && artifact.status === 'fresh') {
    return { action: 'skipped', reason: 'fresh', wasmOut };
  }

  const detected =
    overrideHasCargo === undefined || overrideHasDocker === undefined
      ? detectToolchains({ spawnSyncImpl })
      : { hasCargo: false, hasDocker: false };
  const hasCargo = overrideHasCargo ?? detected.hasCargo;
  const hasDocker = overrideHasDocker ?? detected.hasDocker;

  if (hasCargo) {
    buildWithCargo({ rootDir, wasmOut, env, log });
    if (!existsSync(wasmOut) || statSync(wasmOut).size === 0) {
      throw new Error(`[crm-kernel-wasm] cargo build completed without producing ${wasmOut}`);
    }
    log(`[crm-kernel-wasm] wrote ${wasmOut}`);
    return { action: 'built', toolchain: 'cargo', reason: ifMissing ? artifact.status : 'forced', wasmOut };
  }

  if (hasDocker) {
    buildWithDocker({ rootDir, wasmOut, env, log });
    if (!existsSync(wasmOut) || statSync(wasmOut).size === 0) {
      throw new Error(`[crm-kernel-wasm] docker build completed without producing ${wasmOut}`);
    }
    log(`[crm-kernel-wasm] wrote ${wasmOut}`);
    return { action: 'built', toolchain: 'docker', reason: ifMissing ? artifact.status : 'forced', wasmOut };
  }

  if (env.CRM_ALLOW_MISSING_WASM === '1') {
    warn(
      `[crm-kernel-wasm] Warning: ${artifact.status === 'stale' ? 'stale' : 'missing'} ${wasmOut} skipped because CRM_ALLOW_MISSING_WASM=1 is set.`,
    );
    return { action: 'allowed_missing', reason: artifact.status, wasmOut };
  }

  throw new Error(formatMissingToolchainError({ status: artifact.status, wasmOut, rootDir }));
}

export async function ensureKernelWasmAsync({
  ifMissing = false,
  rootDir = DEFAULT_ROOT_DIR,
  wasmOut = DEFAULT_WASM_OUT,
  env = process.env,
  fetchImpl = fetch,
  spawnSyncImpl = spawnSync,
  hasCargo,
  hasDocker,
  buildWithCargo = defaultBuildWithCargo,
  buildWithDocker = defaultBuildWithDocker,
  log = (msg) => console.log(msg),
  warn = (msg) => console.warn(msg),
} = {}) {
  const artifact = inspectWasmArtifact({ rootDir, wasmOut });
  if (ifMissing && artifact.status === 'fresh') {
    return { action: 'skipped', reason: 'fresh', wasmOut };
  }

  if (env.CRM_WASM_PREBUILT === '1') {
    return fetchVerifiedPrebuiltWasm({ rootDir, wasmOut, env, fetchImpl, log });
  }

  return ensureKernelWasm({
    ifMissing,
    rootDir,
    wasmOut,
    env,
    spawnSyncImpl,
    hasCargo,
    hasDocker,
    buildWithCargo,
    buildWithDocker,
    log,
    warn,
  });
}

const isCliEntry =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCliEntry) {
  const ifMissing = process.argv.includes('--if-missing');
  const wasmOut = process.env.CRM_WASM_OUT?.trim() || DEFAULT_WASM_OUT;
  const rootDir = process.env.CRM_WASM_ROOT_DIR?.trim() || DEFAULT_ROOT_DIR;
  ensureKernelWasmAsync({ ifMissing, rootDir, wasmOut }).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
