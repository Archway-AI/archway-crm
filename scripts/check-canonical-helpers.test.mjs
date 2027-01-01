import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./check-canonical-helpers.mjs', import.meta.url));

test('repository passes the canonical-helpers ratchet cleanly', () => {
  const out = execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.match(out, /PASS canonical-helpers ratchet:/);
});

test('allows thin delegating wrappers, rejects new local copies, and enforces exception expiry', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crm-canonical-helpers-'));
  try {
    const dbSrc = path.join(dir, 'packages/db/src');
    mkdirSync(dbSrc, { recursive: true });
    const baseline = path.join(dir, 'baseline.json');
    writeFileSync(baseline, JSON.stringify({ schemaVersion: 1, maxTotalHits: 0, files: {} }));

    // 1. Thin delegating wrappers + non-expired exception must PASS.
    writeFileSync(
      path.join(dbSrc, 'wrapper.ts'),
      [
        "import { slugify } from '@archwayai/crm-contracts';",
        "import { sha256Hex as rawSha256Hex } from '@archwayai/crm-contracts/server';",
        'export function slugifySequenceName(name: string): string {',
        "  return slugify(name, { prefix: 's', maxLength: 63 });",
        '}',
        'export function sha256Hex(input: string): string {',
        '  return `sha256:${rawSha256Hex(input)}`;',
        '}',
        '// canonical-helper-ok: standalone browser extension bundle without workspace imports (expires 2099-01-01, approved-by team-lead)',
        'export function normalizeEmail(raw: string): string {',
        '  return raw.trim().toLowerCase();',
        '}',
      ].join('\n'),
    );
    const okRes = spawnSync(process.execPath, [SCRIPT, '--root', dir, '--baseline', baseline, '--today', '2026-12-31'], { encoding: 'utf8' });
    assert.equal(okRes.status, 0, okRes.stderr);

    // 2. Local re-implementation must FAIL naming @archwayai/crm-contracts.
    writeFileSync(
      path.join(dbSrc, 'dup.ts'),
      [
        'export function normalizeDomain(raw: string): string | null {',
        '  return raw.trim().toLowerCase();',
        '}',
        'export const slugifyViewName = (input: string) => input.toLowerCase();',
      ].join('\n'),
    );
    const badRes = spawnSync(process.execPath, [SCRIPT, '--root', dir, '--baseline', baseline, '--today', '2026-12-31'], { encoding: 'utf8' });
    assert.equal(badRes.status, 1);
    assert.match(badRes.stderr, /Duplicate normalizer\/hash helper in packages\/db\/src\/dup\.ts/);
    assert.match(badRes.stderr, /@archwayai\/crm-contracts/);

    // 3. Expired canonical-helper-ok exception must FAIL.
    writeFileSync(
      path.join(dbSrc, 'dup.ts'),
      [
        '// canonical-helper-ok: temporary legacy helper (expires 2025-01-01, approved-by team-lead)',
        'export function sha256Hex(input: string): string {',
        '  return input;',
        '}',
      ].join('\n'),
    );
    const expRes = spawnSync(process.execPath, [SCRIPT, '--root', dir, '--baseline', baseline, '--today', '2026-12-31'], { encoding: 'utf8' });
    assert.equal(expRes.status, 1);
    assert.match(expRes.stderr, /Expired canonical-helper-ok exception/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
