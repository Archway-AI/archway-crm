import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./check-db-loop-queries.mjs', import.meta.url));

test('repository passes the N+1 DB query loop ratchet cleanly', () => {
  const out = execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.match(out, /PASS db-loop ratchet:/);
});

test('detects new N+1 query loops, allows chunked UNNEST batch loops, and enforces exception expiry', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crm-db-loop-'));
  try {
    const dbSrc = path.join(dir, 'packages/db/src');
    mkdirSync(dbSrc, { recursive: true });
    const baseline = path.join(dir, 'baseline.json');
    writeFileSync(baseline, JSON.stringify({ schemaVersion: 1, maxTotalHits: 0, files: {} }));

    // 1. Chunked UNNEST batch loop (+= BATCH_SIZE) and valid non-expired exception must PASS.
    writeFileSync(
      path.join(dbSrc, 'batch.ts'),
      [
        'export async function ok(client: any, items: string[]) {',
        '  for (let off = 0; off < items.length; off += 500) {',
        '    await client.query("SELECT * FROM t WHERE id = ANY($1)", [items.slice(off, off + 500)]);',
        '  }',
        '  for (const id of items) {',
        '    // db-loop-ok: ordered migration replay requires sequential execution (expires 2099-01-01, approved-by team-lead)',
        '    await client.query("SELECT 1", [id]);',
        '  }',
        '}',
      ].join('\n'),
    );
    const okRes = spawnSync(process.execPath, [SCRIPT, '--root', dir, '--baseline', baseline, '--today', '2026-12-31'], { encoding: 'utf8' });
    assert.equal(okRes.status, 0, okRes.stderr);

    // 2. New unbatched N+1 loop must FAIL naming UNNEST / ANY.
    writeFileSync(
      path.join(dbSrc, 'nplus1.ts'),
      [
        'export async function bad(client: any, ids: string[]) {',
        '  for (const id of ids) {',
        '    await client.query("UPDATE crm_deals SET status = $1 WHERE id = $2", ["open", id]);',
        '  }',
        '}',
      ].join('\n'),
    );
    const badRes = spawnSync(process.execPath, [SCRIPT, '--root', dir, '--baseline', baseline, '--today', '2026-12-31'], { encoding: 'utf8' });
    assert.equal(badRes.status, 1);
    assert.match(badRes.stderr, /N\+1 query loop regression in packages\/db\/src\/nplus1\.ts/);
    assert.match(badRes.stderr, /UNNEST/);

    // 3. Expired db-loop-ok exception must FAIL even if total hits = 0.
    writeFileSync(
      path.join(dbSrc, 'nplus1.ts'),
      [
        'export async function expired(client: any, ids: string[]) {',
        '  for (const id of ids) {',
        '    // db-loop-ok: temporary workaround (expires 2025-01-01, approved-by team-lead)',
        '    await client.query("SELECT 1", [id]);',
        '  }',
        '}',
      ].join('\n'),
    );
    const expRes = spawnSync(process.execPath, [SCRIPT, '--root', dir, '--baseline', baseline, '--today', '2026-12-31'], { encoding: 'utf8' });
    assert.equal(expRes.status, 1);
    assert.match(expRes.stderr, /Expired db-loop-ok exception/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
