import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';

test('template listing exposes the current automated outbound interlock without blocking reads', async t => {
  const previous = process.env.CRM_DISABLE_AUTOMATED_OUTBOUND;
  t.after(() => {
    if (previous === undefined) delete process.env.CRM_DISABLE_AUTOMATED_OUTBOUND;
    else process.env.CRM_DISABLE_AUTOMATED_OUTBOUND = previous;
  });
  const { app } = createCrmApp({
    repo: { pool: { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) } },
    mail: new SandboxMailTransport(), auth: { standaloneToken: 'test' },
  });
  for (const [flag, expected] of [['0', false], ['1', true], [' Yes ', true], ['FALSE', false]]) {
    process.env.CRM_DISABLE_AUTOMATED_OUTBOUND = flag;
    const res = await app.request('/v1/sequence-templates', { headers: { authorization: 'Bearer test' } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.templates, []);
    assert.equal(body.automated_outbound_interlocked, expected);
  }
});
