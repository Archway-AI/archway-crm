#!/usr/bin/env node
/**
 * Mandatory Release Verification Gate for Archway CRM.
 *
 * Enforces CRM_REQUIRE_PG=1 and CRM_REQUIRE_BROWSER=1 and fails loudly up front
 * when PostgreSQL 18 connection configuration, headless Chromium browse binary,
 * or compiled workspace/app/portal artifacts are missing.
 *
 * Usage:
 *   CRM_TEST_DATABASE_URL="postgres://user@127.0.0.1:5432/postgres" pnpm run verify:release
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function locateBrowseBinary() {
  const candidates = [
    process.env.CRM_BROWSE_BIN,
    path.join(os.homedir(), '.gemini/antigravity-cli/skills/gstack/browse/dist/browse'),
    path.join(os.homedir(), '.claude/skills/gstack/browse/dist/browse'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function detectBrowserDriver() {
  const requestedDriver = (process.env.CRM_UI_DRIVER ?? '').trim().toLowerCase();
  const explicitBrowseBin = process.env.CRM_BROWSE_BIN?.trim() || '';
  const explicitChromiumBin = process.env.CRM_CHROMIUM_BIN?.trim() || '';

  if (requestedDriver === 'gstack' || (explicitBrowseBin && requestedDriver !== 'playwright')) {
    const browseBin = locateBrowseBinary();
    return browseBin ? { kind: 'gstack', browseBin } : null;
  }

  try {
    const pw = await import('playwright-core');
    if (pw?.chromium) {
      if (explicitChromiumBin) {
        if (fs.existsSync(explicitChromiumBin)) {
          return { kind: 'playwright', executablePath: explicitChromiumBin };
        }
      } else {
        const execPath = pw.chromium.executablePath();
        if (execPath && fs.existsSync(execPath)) {
          return { kind: 'playwright', executablePath: execPath };
        }
        const revMatch = /(.*)[/\\]chromium-(\d+)[/\\]/.exec(execPath || '');
        if (revMatch && fs.existsSync(path.join(revMatch[1], `chromium_headless_shell-${revMatch[2]}`))) {
          return { kind: 'playwright', executablePath: undefined };
        }
      }
    }
  } catch {
    // fall through to optional gstack fallback
  }

  if (requestedDriver !== 'playwright') {
    const browseBin = locateBrowseBinary();
    if (browseBin) return { kind: 'gstack', browseBin };
  }
  return null;
}

async function assertReleasePrerequisites() {
  const missing = [];
  if (!process.env.FOUNDER_E2E_ADMIN_URL && !process.env.CRM_TEST_DATABASE_URL) {
    missing.push('CRM_TEST_DATABASE_URL (or FOUNDER_E2E_ADMIN_URL) is unset; PostgreSQL 18 is mandatory for verify:release.');
  }
  const driver = await detectBrowserDriver();
  if (!driver) {
    missing.push(
      'Headless Chromium driver not found (run `pnpm exec playwright-core install chromium`, set CRM_CHROMIUM_BIN, or set CRM_BROWSE_BIN).',
    );
  }
  const requiredArtifacts = [
    ['packages/kernel-wasm/dist/crm_kernel.wasm', 'WASM kernel artifact'],
    ['apps/app/.next/BUILD_ID', 'Next.js apps/app production build'],
    ['apps/portals/dist/server/entry.mjs', 'Astro apps/portals production build'],
  ];
  for (const [relPath, label] of requiredArtifacts) {
    if (!fs.existsSync(path.join(ROOT, relPath))) {
      missing.push(`Missing ${label} (${relPath}). Run \`pnpm -r build\` first.`);
    }
  }
  if (missing.length > 0) {
    console.error('Release verification preflight FAILED:');
    for (const item of missing) console.error(`  - ${item}`);
    process.exit(1);
  }
  return { driver };
}

function runStep(cmd, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: ROOT,
      env,
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Command failed (${cmd} ${args.join(' ')}): code=${code} signal=${signal ?? 'none'}`));
    });
  });
}

function formatTable(rows) {
  const header = ['Step', 'Release Gate', 'Status', 'Duration'];
  const matrix = [
    header,
    ...rows.map((r, idx) => [String(idx + 1).padStart(2, '0'), r.name, r.ok ? 'PASS' : 'FAIL', `${(r.durationMs / 1000).toFixed(2)} s`]),
  ];
  const widths = header.map((_, i) => Math.max(...matrix.map((row) => row[i].length)));
  const fmt = (row) => `| ${row.map((cell, i) => cell.padEnd(widths[i])).join(' | ')} |`;
  const sep = `|-${widths.map((w) => '-'.repeat(w)).join('-|-')}-|`;
  return [fmt(matrix[0]), sep, ...matrix.slice(1).map(fmt)].join('\n');
}

async function main() {
  const { driver } = await assertReleasePrerequisites();
  const childEnv = {
    ...process.env,
    CRM_REQUIRE_PG: '1',
    CRM_REQUIRE_BROWSER: '1',
    CRM_REQUIRE_EVIDENCE_DIST: '1',
    ...(driver.kind === 'gstack' && driver.browseBin ? { CRM_BROWSE_BIN: driver.browseBin } : {}),
  };

  const gates = [
    { name: 'Repository invariants & release evidence (pnpm run check)', args: ['run', 'check'] },
    { name: 'Invariants unit tests (pnpm run check:test)', args: ['run', 'check:test'] },
    { name: 'N+1 DB loop ratchet (pnpm run test:db-loop-ratchet)', args: ['run', 'test:db-loop-ratchet'] },
    { name: 'Source-grep test ratchet (pnpm run test:source-grep-ratchet)', args: ['run', 'test:source-grep-ratchet'] },
    { name: 'Canonical contracts helpers ratchet (pnpm run test:canonical-helpers-ratchet)', args: ['run', 'test:canonical-helpers-ratchet'] },
    { name: '74-journey PG18 + loopback HTTP suite (pnpm run verify:founder)', args: ['run', 'verify:founder'] },
    { name: 'Production Next.js + Astro 16-flow Chromium E2E (pnpm run verify:ui:prod)', args: ['run', 'verify:ui:prod'] },
  ];

  const results = [];
  const totalStart = performance.now();
  try {
    for (const gate of gates) {
      console.log(`\n=== [verify:release] ${gate.name} ===`);
      const t0 = performance.now();
      try {
        await runStep('pnpm', gate.args, childEnv);
        results.push({ name: gate.name, ok: true, durationMs: performance.now() - t0 });
      } catch (err) {
        results.push({ name: gate.name, ok: false, durationMs: performance.now() - t0 });
        throw err;
      }
    }
    console.log('\nRelease Verification Summary (CRM_REQUIRE_PG=1, CRM_REQUIRE_BROWSER=1):');
    console.log(formatTable(results));
    console.log(`\nAll ${results.length}/${results.length} release gates PASSED in ${((performance.now() - totalStart) / 1000).toFixed(2)}s.`);
  } catch (err) {
    if (results.length > 0) {
      console.log('\nRelease Verification Summary (FAILED):');
      console.log(formatTable(results));
    }
    throw err;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
