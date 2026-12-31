import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ownerDisplay, ownerChoices, ownerPatch } from '../src/lib/owner-display.ts';
import { recordOwnerLabel } from '../src/lib/format.ts';

test('owner labels are consistent in the directory, editor and pipeline', () => {
  for (const [id, name, label] of [
    ['rep_451', 'Zoë Mendez', 'Zoë Mendez'],
    ['rep_451', undefined, 'Assigned owner'],
    ['rep_451', 'REP_451', 'Assigned owner'],
    ['unassigned', 'Old name', 'Unassigned'],
    [null, 'Old name', 'Unassigned'],
  ]) {
    assert.equal(recordOwnerLabel(id, name), label);
    assert.equal(ownerDisplay({ owner_id: id, owner_name: name }).label, label);
  }
});

test('a real assignment gets a neutral label without exposing or guessing an identity', () => {
  for (const owner_id of ['owner_fixture', 'alice', 'a9c1f153-a04a-437f-8a69-408e3609c3c9', 'user@work.example', 'rep:one']) {
    assert.deepEqual(ownerDisplay({ owner_id }), { label: 'Assigned owner', sentence: '' });
    assert.deepEqual(ownerDisplay({ owner_id, owner_name: owner_id }), { label: 'Assigned owner', sentence: '' });
  }
});

test('a viewer or record name does not substitute for an owner', () => {
  const record = { name: 'Rae', viewer_name: 'Casey', owner_id: 'viewer', display_name: 'Casey' };
  assert.deepEqual(ownerDisplay(record), { label: 'Assigned owner', sentence: '' });
});

test('unassigned records have a label but no invented attribution', () => {
  for (const owner_id of [null, undefined, '', '  ', 'unassigned']) {
    assert.deepEqual(ownerDisplay({ owner_id, owner_name: 'Previous owner' }), { label: 'Unassigned', sentence: '' });
  }
});

test('only a supplied owner name can appear in narrative text', () => {
  assert.deepEqual(ownerDisplay({ owner_id: 'acct_1', owner_name: '  Éva Chen ' }), {
    label: 'Éva Chen', sentence: ' Owned by Éva Chen.',
  });
  for (const owner_name of [' ', 'Unassigned', 'Assigned owner', 'Unknown owner', 'Owner name unavailable', 'You']) {
    assert.deepEqual(ownerDisplay({ owner_id: 'acct_1', owner_name }), { label: 'Assigned owner', sentence: '' });
  }
});

test('owner choices use display names and actions without exposing assignment keys', () => {
  const assigned = { owner_id: 'owner_fixture', owner_name: '  June Fields  ' };
  assert.deepEqual(ownerChoices(assigned), [
    { value: 'keep', label: 'June Fields' },
    { value: 'replace', label: 'Change owner' },
    { value: 'clear', label: 'Unassign' },
  ]);
  assert.equal(ownerChoices({ owner_id: 'owner_fixture' })[0].label, 'Assigned owner');
  assert.deepEqual(ownerChoices({ owner_id: null, owner_name: 'Stale name' }), [
    { value: 'keep', label: 'Unassigned' },
    { value: 'replace', label: 'Assign owner' },
  ]);
});

test('keeping the owner leaves concurrent reassignment intact', () => {
  const patch = { title: 'Revised', ...ownerPatch({ mode: 'keep' }) };
  assert.equal(Object.hasOwn(patch, 'owner_id'), false);
  for (const owner_id of [null, 'new_rep']) {
    assert.equal(({ owner_id, ...patch }).owner_id, owner_id);
  }
});

test('only explicit owner changes replace or clear an assignment', () => {
  assert.deepEqual(ownerPatch({ mode: 'clear' }), { owner_id: null });
  assert.deepEqual(ownerPatch({ mode: 'replace', id: '  next_rep ' }), { owner_id: 'next_rep' });
  assert.throws(() => ownerPatch({ mode: 'replace', id: '   ' }), /owner ID/);
});
