import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { planConfigApply, validateConfigPack } from '../dist/index.js';

describe('@archwayai/crm-config', () => {
  it('validates all 3 starter packs and computes deterministic plan_hash', async () => {
    const packs = [
      '../../../packs/b2b-core.crm.json',
      '../../../packs/b2b-wholesale-commerce.crm.json',
      '../../../packs/agency-partnerships.crm.json',
    ];
    for (const rel of packs) {
      const raw = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
      const res = await validateConfigPack(raw);
      assert.equal(res.ok, true, `Pack ${rel} failed: ${JSON.stringify(res)}`);
      if (!res.ok) continue;
      assert.match(res.content_sha256, /^sha256:[0-9a-f]{64}$/);
      assert.match(res.revision, /^cfg_[0-9a-f]{16}$/);

      const p1 = await planConfigApply(null, raw, { dryRun: true });
      const p2 = await planConfigApply(null, raw, { dryRun: true });
      assert.equal(p1.ok, true);
      assert.equal(p2.ok, true);
      if (p1.ok && p2.ok) {
        assert.equal(p1.plan.plan_hash, p2.plan.plan_hash);
        assert.equal(p1.plan.dry_run, true);
      }
    }
  });

  it('rejects packs containing raw provider secrets fail-closed', async () => {
    const res = await validateConfigPack({
      schema: 'archway.crm.config.v1',
      schema_version: '1',
      resources: {
        objects: [],
        relations: [],
        pipelines: [],
        views: [],
        lists: [],
        teams: [
          { slug: 'leaked', name: 're_supersecretkey1234567890' },
        ],
        mail_transports: [],
      },
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.match(res.errors[0]?.message ?? '', /Raw secret detected/);
    }
  });
});
