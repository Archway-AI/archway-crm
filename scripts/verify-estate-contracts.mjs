#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 1. Validate archway.console-app.v1 manifest
const consoleManifest = JSON.parse(readFileSync(path.join(ROOT, 'console-app.manifest.json'), 'utf8'));
assert.equal(consoleManifest.schema, 'archway.console-app.v1');
assert.equal(consoleManifest.appSlug, 'crm');
assert.equal(consoleManifest.auth?.mode, 'oidc_jwt_v1');
assert.deepEqual(consoleManifest.auth?.allowedRoles, ['owner', 'admin', 'member', 'viewer']);
assert.ok(Array.isArray(consoleManifest.pairedApps));
assert.ok(consoleManifest.pairedApps.includes('action-ledger'));
assert.equal(consoleManifest.pairedApps.includes('connect'), false);
assert.equal(consoleManifest.surfaces?.healthPath, '/healthz');
assert.equal(consoleManifest.surfaces?.mcpPath, '/v1/mcp');
assert.equal(consoleManifest.config?.schema, 'archway.crm.config.v1');
assert.ok(consoleManifest.deepLinks?.today === '/today');
assert.ok(consoleManifest.deepLinks?.pipeline === '/pipeline');

// 2. Validate archway.flow-extension.v1 manifest + all 3 starter templates
const flowManifest = JSON.parse(readFileSync(path.join(ROOT, 'packages/flow-extension/crm.manifest.json'), 'utf8'));
assert.equal(flowManifest.schema, 'archway.flow-extension.v1');
assert.equal(flowManifest.appSlug, 'crm');
assert.ok(flowManifest.triggers.length >= 4);
assert.ok(flowManifest.actions.length >= 5);

const { loadCrmFlowTemplates } = await import(path.join(ROOT, 'packages/flow-extension/dist/index.js'));
const templates = loadCrmFlowTemplates();
assert.equal(templates.length, 3);
for (const tpl of templates) {
  assert.equal(tpl.schema, 'archway.flows.definition.v1');
  assert.ok(tpl.slug && tpl.trigger && Array.isArray(tpl.nodes) && Array.isArray(tpl.edges));
}

// 3. Validate Semantic Layer v3 CRM group
const { CRM_REVENUE_GROUP } = await import(path.join(ROOT, 'packages/semantic-layer/dist/index.js'));
assert.equal(CRM_REVENUE_GROUP.schema, 'archway.semantic-layer.group.v3');
assert.equal(CRM_REVENUE_GROUP.name, 'crm_revenue');
assert.equal(CRM_REVENUE_GROUP.holdsPlatformClaims, false);

// 4. Validate agent-pack manifest & files
const agentManifest = JSON.parse(readFileSync(path.join(ROOT, 'agent-pack/archway.manifest.json'), 'utf8'));
assert.ok(agentManifest.name || agentManifest.slug || agentManifest.schema);
for (const f of ['AGENTS.md', 'permissions.json', 'mcp.json', 'config.json']) {
  assert.ok(existsSync(path.join(ROOT, 'agent-pack', f)), `missing agent-pack/${f}`);
}

// 5. Optional live cross-repo verification when sibling archway-flows is built locally
const siblingFlowsExt = path.resolve(ROOT, '../archway-flows/packages/extensions/dist/index.js');
let siblingChecked = false;
if (existsSync(siblingFlowsExt)) {
  const { createEstateExtensionRegistry, validateFlowExtensionManifest } = await import(siblingFlowsExt);
  const { simulateFlowDryRun, validateFlowDefinition } = await import(
    path.resolve(ROOT, '../archway-flows/packages/config/dist/index.js')
  );
  const { validateFlowWithSchemas } = await import(
    path.resolve(ROOT, '../archway-flows/packages/kernel-wasm/dist/index.js')
  );
  const mv = validateFlowExtensionManifest(flowManifest);
  assert.equal(mv.ok, true, JSON.stringify(mv.findings));
  const reg = createEstateExtensionRegistry();
  reg.register(flowManifest);
  const schemas = reg.exportKernelToolSchemas();
  for (const tpl of templates) {
    assert.equal(validateFlowDefinition(tpl).ok, true, tpl.slug);
    assert.equal((await validateFlowWithSchemas(tpl, schemas)).valid, true, tpl.slug);
    const sim = await simulateFlowDryRun(tpl);
    assert.equal(sim.ok, true, tpl.slug);
    assert.equal(sim.executedExternalWrites, 0, tpl.slug);
  }
  siblingChecked = true;
}

const digest = createHash('sha256')
  .update(JSON.stringify({ consoleManifest, flowManifest, group: CRM_REVENUE_GROUP.name }))
  .digest('hex')
  .slice(0, 16);

console.log(
  `Estate Contracts OK: console-app.v1, flow-extension.v1 (${templates.length} templates), semantic-layer.v3, agent-pack (digest=${digest}, siblingFlowsVerified=${siblingChecked}).`,
);
