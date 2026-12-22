import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = fileURLToPath(new URL('../', import.meta.url));
const rootDir = fileURLToPath(new URL('../../', new URL('../', import.meta.url)));
const distDir = resolve(pkgDir, 'dist');
const wasmOut = resolve(distDir, 'crm_kernel.wasm');
const target = 'wasm32-unknown-unknown';

mkdirSync(distDir, { recursive: true });

const hasCargo = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

if (hasCargo) {
  execFileSync('cargo', ['build', '-p', 'crm-kernel', '--target', target, '--release'], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  copyFileSync(
    resolve(rootDir, process.env.CARGO_TARGET_DIR ?? 'target', target, 'release/crm_kernel.wasm'),
    wasmOut,
  );
} else {
  const image = process.env.CRM_RUST_DOCKER_IMAGE ?? 'rust:1.100.1-slim';
  const container = `crm-kernel-wasm-build-${Date.now()}`;
  console.log(`[crm-kernel-wasm] cargo not on PATH; building via Docker image ${image}...`);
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
        'rustup target add wasm32-unknown-unknown && cargo test -p crm-kernel -- --nocapture && cargo build -p crm-kernel --target wasm32-unknown-unknown --release',
      ],
      { stdio: 'inherit' },
    );
    execFileSync('docker', ['cp', resolve(rootDir, 'Cargo.toml'), `${container}:/work/Cargo.toml`], {
      stdio: 'inherit',
    });
    execFileSync('docker', ['cp', resolve(rootDir, 'crates'), `${container}:/work/crates`], {
      stdio: 'inherit',
    });
    execFileSync('docker', ['start', '-a', container], { stdio: 'inherit' });
    execFileSync(
      'docker',
      ['cp', `${container}:/work/target/${target}/release/crm_kernel.wasm`, wasmOut],
      { stdio: 'inherit' },
    );
    execFileSync('docker', ['cp', `${container}:/work/Cargo.lock`, resolve(rootDir, 'Cargo.lock')], {
      stdio: 'inherit',
    });
  } finally {
    spawnSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
  }
}

console.log(`[crm-kernel-wasm] wrote ${wasmOut}`);
