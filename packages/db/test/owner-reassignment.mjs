import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runDetachedFromOrgScope } from '../dist/index.js';

export function testOwnerReassignment(getRepo, editor) {
  const manager = { ...editor, actorId: 'manager' };
  for (const match of ['domain', 'name']) {
    it(`routes a ${match} match to the owner who committed while intake waited`, async () => {
      const repo = getRepo();
      const name = match === 'domain' ? 'Beacon Coffee' : 'Harbor Stationery';
      const domain = `${match}.example`;
      const { id } = await repo.createRecord(manager, 'company', {
        name, domain_norm: domain, owner_id: 'alice', industry: 'Before',
      });
      let routing;
      await repo.updateRecord(manager, 'company', id, { owner_id: 'bob', industry: 'After' }, {
        beforeCommit: async client => {
          // A separate inbound request must wait for this transfer on another connection.
          routing = runDetachedFromOrgScope(() => repo.routeInboundLead(editor, {
            email: `buyer@${match === 'domain' ? domain : 'alternate.example'}`,
            company_name: name, source: 'website', create_deal: true,
          }));
          const deadline = Date.now() + 5000;
          for (;;) {
            const wait = await client.query(
              'SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1',
            );
            if (wait.rowCount) break;
            assert.ok(Date.now() < deadline, 'intake never waited for the transfer');
            await Promise.race([delay(10), routing.then(() => assert.fail('intake skipped the locked company'))]);
          }
        },
      });
      const result = await routing;
      assert.equal(result.company.id, id);
      assert.equal(result.assignedOwnerId, 'bob');
      assert.equal(result.routingReason, 'existing_account_owner');
      assert.equal(result.company.owner_id, 'bob');
      assert.equal(result.person.owner_id, 'bob');
      assert.equal(result.deal.owner_id, 'bob');
      assert.equal(result.task.assignee_id, 'bob');
      const { record } = await repo.getRecord(editor, 'company', id);
      assert.equal(record.owner_id, 'bob');
      assert.equal(record.industry, 'After');
    });
  }

  for (const [slug, seed, field] of [
    ['company', { name: 'Example', arr_cents: 4242 }, 'industry'],
    ['person', { first_name: 'Jay' }, 'title'],
    ['deal', { title: 'Initial', amount_cents: 3210, pipeline_slug: 'sales', stage_slug: 'qualification' }, 'title'],
  ]) {
    for (const [prior, latest, assignment] of [
      ['alice', 'bob', {}],
      ['alice', null, {}],
      [null, 'bob', {}],
      [null, 'bob', { owner_id: null }],
      ['alice', 'bob', { owner_id: 'carol' }],
    ]) {
      const change = Object.hasOwn(assignment, 'owner_id');
      const expected = change ? assignment.owner_id : latest;
      const action = change ? `assigns ${expected}` : 'keeps the new owner';
      it(`${slug} ${action} after a concurrent transfer from ${prior} to ${latest}`, async () => {
        const repo = getRepo();
        const { id } = await repo.createRecord(manager, slug, seed);
        await repo.updateRecord(manager, slug, id, { owner_id: prior });
        const { record: preloadedExisting } = await repo.getRecord(editor, slug, id);
        assert.equal(preloadedExisting.owner_id, prior);

        // The manager commits after the editor's read but before the editor's write.
        const transferred = await repo.updateRecord(manager, slug, id, { owner_id: latest });
        assert.equal(transferred.owner_id, latest);
        const patch = { [field]: 'Revised', ...assignment };
        const saved = await repo.updateRecord(editor, slug, id, patch, { preloadedExisting });
        assert.equal(saved.owner_id, expected);
        const { record } = await repo.getRecord(editor, slug, id);
        assert.equal(record.owner_id, expected);
        assert.equal(record[field], 'Revised');

        const history = await repo.getRecordHistory(editor, slug, id);
        const edits = history.filter(e => e.actor_id === editor.actorId && e.action === 'record.updated');
        assert.equal(edits.length, 1);
        const changes = edits[0].field_changes_json;
        assert.deepEqual(changes, {
          [field]: { before: preloadedExisting[field], after: 'Revised' },
          ...(change ? { owner_id: { before: latest, after: expected } } : {}),
        });
      });
    }
  }
}

export function testExactOwnerAmounts(getRepo, editor) {
  const manager = { ...editor, actorId: 'amount_manager' };
  const current = '9007199254740992';
  const next = '9007199254740993';
  for (const [slug, seed, key] of [
    ['company', { name: 'Example' }, 'arr_cents'],
    ['deal', { title: 'Quote', pipeline_slug: 'sales', stage_slug: 'qualification' }, 'amount_cents'],
  ]) {
    for (const amount of [Number.MAX_SAFE_INTEGER, next, '9223372036854775807', ...(slug === 'company' ? [null] : [])]) {
      it(`${slug} preserves ${key}=${amount} when context preloads an owner change`, async () => {
        const repo = getRepo();
        const { id } = await repo.createRecord(manager, slug, { ...seed, [key]: amount });
        const { record: preloadedExisting } = await repo.getRecordContext(editor, slug, id);
        assert.equal(preloadedExisting[key], amount);
        await repo.updateRecord(editor, slug, id, { owner_id: 'new_owner' }, { preloadedExisting });
        const { record } = await repo.getRecord(editor, slug, id);
        assert.equal(record[key], amount);
        assert.equal(record.owner_id, 'new_owner');
        const [edit] = await repo.getRecordHistory(editor, slug, id);
        assert.equal(edit.field_changes_json[key], undefined);
        assert.deepEqual(edit.field_changes_json.owner_id, { before: manager.actorId, after: 'new_owner' });
      });
    }

    for (const transfer of [false, true]) {
      it(`${slug} audits the exact extra cent ${transfer ? 'after transfer' : 'on ordinary edits'}`, async () => {
        const repo = getRepo();
        const { id } = await repo.createRecord(manager, slug, { ...seed, [key]: current });
        const { record: preloadedExisting } = await repo.getRecord(editor, slug, id);
        if (transfer) await repo.updateRecord(manager, slug, id, { owner_id: 'new_owner' });
        const saved = await repo.updateRecord(editor, slug, id, { [key]: next }, { preloadedExisting });
        assert.equal(String(saved[key]), next);
        const { record } = await repo.getRecord(editor, slug, id);
        assert.equal(record[key], next);
        assert.equal(record.owner_id, transfer ? 'new_owner' : manager.actorId);
        const [change] = await repo.getRecordHistory(editor, slug, id);
        assert.deepEqual(change.field_changes_json, { [key]: { before: current, after: next } });
        const later = await repo.updateRecord(manager, slug, id, { owner_id: null });
        assert.equal(String(later[key]), next);
        const [clear] = await repo.getRecordHistory(editor, slug, id);
        assert.deepEqual(clear.field_changes_json, { owner_id: { before: record.owner_id, after: null } });
      });
    }

    it(`${slug} treats an equivalent decimal string as unchanged at the safe boundary`, async () => {
      const repo = getRepo();
      const { id } = await repo.createRecord(manager, slug, { ...seed, [key]: Number.MAX_SAFE_INTEGER });
      const { record: preloadedExisting } = await repo.getRecord(editor, slug, id);
      assert.equal(preloadedExisting[key], Number.MAX_SAFE_INTEGER);
      await repo.updateRecord(editor, slug, id, { [key]: String(Number.MAX_SAFE_INTEGER), owner_id: null }, { preloadedExisting });
      const [change] = await repo.getRecordHistory(editor, slug, id);
      assert.deepEqual(change.field_changes_json, { owner_id: { before: manager.actorId, after: null } });
    });

    it(`${slug} creates the exact cent amount in both the row and audit`, async () => {
      const repo = getRepo();
      const { id } = await repo.createRecord(manager, slug, { ...seed, [key]: next });
      const { record } = await repo.getRecord(editor, slug, id);
      assert.equal(record[key], next);
      const [created] = await repo.getRecordHistory(editor, slug, id);
      assert.equal(created.field_changes_json[key].after, next);
    });
  }
}
