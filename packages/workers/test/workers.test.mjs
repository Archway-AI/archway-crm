import assert from 'node:assert/strict';
import test from 'node:test';
import { CRM_TEMPORAL_TASK_QUEUE, CRM_WORKFLOW_SPECS, shouldDiscoverWorkerOrgs } from '../dist/index.js';

test('CRM_WORKFLOW_SPECS registers all 4 durable Temporal workflows on archway-crm-workers queue', () => {
  assert.equal(CRM_TEMPORAL_TASK_QUEUE, 'archway-crm-workers');
  const keys = Object.keys(CRM_WORKFLOW_SPECS).sort();
  assert.deepEqual(keys, [
    'bulkCsvIngestWorkflow',
    'mailboxSyncWorkflow',
    'repCadenceWorkflow',
    'rottingDealSweepWorkflow',
  ]);
  for (const spec of Object.values(CRM_WORKFLOW_SPECS)) {
    assert.equal(spec.taskQueue, 'archway-crm-workers');
    assert.ok(spec.retryPolicy.maximumAttempts >= 3);
  }
});

test('shouldDiscoverWorkerOrgs defaults true and honors ARCHWAY_CRM_WORKER_DISCOVER_ORGS=false and --no-discover', () => {
  assert.equal(shouldDiscoverWorkerOrgs({}, ['node', 'runner.js']), true);
  assert.equal(shouldDiscoverWorkerOrgs({ ARCHWAY_CRM_WORKER_DISCOVER_ORGS: 'true' }, ['node', 'runner.js']), true);
  assert.equal(shouldDiscoverWorkerOrgs({ ARCHWAY_CRM_WORKER_DISCOVER_ORGS: 'false' }, ['node', 'runner.js']), false);
  assert.equal(shouldDiscoverWorkerOrgs({ ARCHWAY_CRM_WORKER_DISCOVER_ORGS: '0' }, ['node', 'runner.js']), false);
  assert.equal(shouldDiscoverWorkerOrgs({ ARCHWAY_CRM_WORKER_DISCOVER_ORGS: 'NO' }, ['node', 'runner.js']), false);
  assert.equal(shouldDiscoverWorkerOrgs({}, ['node', 'runner.js', '--once', '--no-discover']), false);
});
