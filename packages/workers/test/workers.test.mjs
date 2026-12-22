import assert from 'node:assert/strict';
import test from 'node:test';
import { CRM_TEMPORAL_TASK_QUEUE, CRM_WORKFLOW_SPECS } from '../dist/index.js';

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
