import { test } from 'node:test';
import assert from 'node:assert/strict';
import { savedTask, saveReply } from '../src/lib/save-reply.ts';
import { getDemoRecordContext, DEMO_COMPANIES } from '../src/lib/demo-data.ts';

test('a missing sample record cannot open a different company', () => {
  assert.equal(getDemoRecordContext('company', 'missing'), null);
  const id = DEMO_COMPANIES[0].id;
  assert.equal(getDemoRecordContext('company', id).record.id, id);
});

test('only a successful reply can confirm a change', async () => {
  for (const reply of [null, Response.json({ ok: true }, { status: 403 }), Response.json({ ok: false }), new Response('offline')]) {
    assert.equal(await saveReply(reply), null);
  }
});

test('task confirmation requires the requested task and uses its returned state', async () => {
  const task = {id: 'a', status: 'open'};
  assert.equal(await savedTask(Response.json({ok:true})), null);
  assert.equal(await savedTask(Response.json({ok:true, task}), 'b'), null);
  assert.deepEqual(await savedTask(Response.json({ok:true, task}), 'a'), task);
});
