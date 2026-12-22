import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadCrmFlowExtensionManifest } from '../dist/index.js';

describe('@archwayai/crm-flow-extension', () => {
  it('ships valid archway.flow-extension.v1 manifest with CRM triggers, queries, actions, and pickers', () => {
    const manifest = loadCrmFlowExtensionManifest();
    assert.equal(manifest.schema, 'archway.flow-extension.v1');
    assert.equal(manifest.appSlug, 'crm');
    assert.equal(manifest.version, '1.0.0');
    assert.ok(Array.isArray(manifest.triggers) && manifest.triggers.length >= 3);
    assert.ok(Array.isArray(manifest.queries) && manifest.queries.length >= 2);
    assert.ok(Array.isArray(manifest.actions) && manifest.actions.length >= 3);
    assert.ok(Array.isArray(manifest.pickers) && manifest.pickers.length >= 1);
  });
});
