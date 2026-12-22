import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CrmDomainError } from '../dist/index.js';

describe('@archwayai/crm-db unit checks', () => {
  it('constructs structured CrmDomainError with HTTP status and code', () => {
    const err = new CrmDomainError(422, 'STAGE_GATE_FAILED', 'Missing champion', { violations: 1 });
    assert.equal(err.status, 422);
    assert.equal(err.code, 'STAGE_GATE_FAILED');
    assert.deepEqual(err.details, { violations: 1 });
  });
});
