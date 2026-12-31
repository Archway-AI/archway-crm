import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectCadenceBatch } from '../src/cadence-selection.ts';

const held = Array.from({ length: 20 }, (_, i) => ({ id: String(i + 1), current_step: 0, approval_check: true }));
const automatic = { id: '21', current_step: 1, approval_check: false };

test('20 earlier approval holds cannot crowd a later automatic step out of a worker tick', () => {
  const { batch, hasBacklog } = selectCadenceBatch([...held, automatic], 20);
  assert.deepEqual(batch, [automatic, ...held]);
  assert.deepEqual(batch.filter(row => !row.approval_check), [automatic]);
  assert.equal(hasBacklog(automatic), false);
  assert.equal(hasBacklog(held[0]), false);
});

test('only stalls in a saturated queue rotate, preserving the order within each queue', () => {
  const more = { ...automatic, id: '22' };
  for (const [rows, backlogAutomatic] of [
    [[held[0], automatic, more], true],
    [[held[0], automatic, held[1]], false],
  ]) {
    const { batch, hasBacklog } = selectCadenceBatch(rows, 1);
    assert.deepEqual(batch, [automatic, held[0]]);
    assert.equal(hasBacklog(automatic), backlogAutomatic);
    assert.equal(hasBacklog(held[0]), !backlogAutomatic);
  }
  assert.deepEqual(selectCadenceBatch([], 20).batch, []);
});
