import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  utimesSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PKG_DIR = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_ROOT_DIR = fileURLToPath(new URL('../../', new URL('../', import.meta.url)));
export const DEFAULT_DIST_DIR = resolve(DEFAULT_PKG_DIR, 'dist');
export const DEFAULT_WASM_OUT = resolve(DEFAULT_DIST_DIR, 'crm_kernel.wasm');
export const WASM_TARGET = 'wasm32-unknown-unknown';
export const DEFAULT_RUST_DOCKER_IMAGE = 'rust:1.100.1-slim';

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
    '  3. For TypeScript-only checks where crm_kernel.wasm is not executed, explicitly set CRM_ALLOW_MISSING_WASM=1',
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

const isCliEntry =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCliEntry) {
  const ifMissing = process.argv.includes('--if-missing');
  try {
    ensureKernelWasm({ ifMissing });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
