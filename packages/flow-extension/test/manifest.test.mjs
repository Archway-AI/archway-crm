import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadCrmFlowExtensionManifest, loadCrmFlowTemplates } from '../dist/index.js';

describe('@archwayai/crm-flow-extension', () => {
  it('ships valid archway.flow-extension.v1 manifest with CRM triggers, queries, actions, and pickers', () => {
    const manifest = loadCrmFlowExtensionManifest();
    assert.equal(manifest.schema, 'archway.flow-extension.v1');
    assert.equal(manifest.appSlug, 'crm');
    assert.equal(manifest.version, '1.0.0');
    assert.ok(Array.isArray(manifest.triggers) && manifest.triggers.length >= 4);
    assert.ok(Array.isArray(manifest.queries) && manifest.queries.length >= 2);
    assert.ok(Array.isArray(manifest.actions) && manifest.actions.length >= 5);
    assert.ok(Array.isArray(manifest.pickers) && manifest.pickers.length >= 1);
  });

  it('ships 3 starter archway.flows.definition.v1 templates', () => {
    const templates = loadCrmFlowTemplates();
    assert.equal(templates.length, 3);
    const slugs = templates.map((t) => t.slug);
    assert.deepEqual(slugs, [
      'crm-b2b-deal-to-quote',
      'crm-inbound-lead-routing',
      'crm-renewal-risk-escalation',
    ]);
    for (const tpl of templates) {
      assert.equal(tpl.schema, 'archway.flows.definition.v1');
    }
  });
});
