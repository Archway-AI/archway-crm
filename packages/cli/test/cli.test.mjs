import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const CLI = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const PACK = fileURLToPath(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url));

describe('@archwayai/crm-cli', () => {
  it('validates and plans b2b-wholesale-commerce pack cleanly', () => {
    const vOut = JSON.parse(execFileSync(process.execPath, [CLI, 'validate', PACK], { encoding: 'utf8' }));
    assert.equal(vOut.ok, true);
    assert.match(vOut.revision, /^cfg_[0-9a-f]{16}$/);

    const pOut = JSON.parse(execFileSync(process.execPath, [CLI, 'plan', PACK], { encoding: 'utf8' }));
    assert.equal(pOut.ok, true);
    assert.equal(pOut.plan.dry_run, true);
    assert.ok(pOut.plan.changes.some((c) => c.resourceType === 'objects' && c.slug === 'wholesale_contract'));
  });
});
