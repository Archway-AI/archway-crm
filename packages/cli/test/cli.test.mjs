import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

const CLI = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const PACK = fileURLToPath(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url));

describe('@archwayai/crm-cli', () => {
  it('validates and plans b2b-wholesale-commerce pack cleanly', () => {
    const vOut = JSON.parse(execFileSync(process.execPath, [CLI, 'validate', PACK], { encoding: 'utf8' }));
    assert.equal(vOut.ok, true);
    assert.match(vOut.revision, /^cfg_[0-9a-f]{16}$/);

    const pOut = JSON.parse(execFileSync(process.execPath, [CLI, 'plan', PACK], { encoding: 'utf8' }));
    assert.equal(pOut.ok, true);
    assert.equal(pOut.plan.dry_run, true);
    assert.ok(pOut.plan.changes.some((c) => c.resourceType === 'objects' && c.slug === 'wholesale_contract'));
  });
});

describe('archway-crm ask and fs credentials', () => {
  const AGENT_KEY = 'acrm_ag.org_test.fake';
  const PERSON = 'fake_person_token';
  const writes = [
    ['ask', 'who is due today?'],
    ['fs', 'put', 'knowledge/org/note.md', PACK],
    ['fs', 'rm', 'knowledge/org/note.md'],
  ];
  const seen = [];
  let server;
  let apiUrl;

  before(async () => {
    server = createServer((req, res) => {
      seen.push(`${req.method} ${req.headers.authorization}`);
      res.setHeader('content-type', 'application/json').end('{"ok":true}');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    apiUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());

  const run = (args, env) => {
    seen.length = 0;
    const inherited = Object.entries(process.env).filter(([k]) => !/^(ARCHWAY_CRM_|CRM_API_URL$)/.test(k));
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        [CLI, ...args, '--api-url', apiUrl],
        { env: { ...Object.fromEntries(inherited), ...env } },
        (err, _stdout, stderr) => resolve({ code: err?.code ?? 0, stderr }),
      );
    });
  };

  it("writes with the person's token when an agent key is also set", async () => {
    for (const args of writes) {
      const out = await run(args, { ARCHWAY_CRM_AGENT_KEY: AGENT_KEY, ARCHWAY_CRM_TOKEN: PERSON });
      assert.equal(out.code, 0, out.stderr);
      assert.match(seen.join(), new RegExp(`^(POST|PUT|DELETE) Bearer ${PERSON}$`), args.join(' '));
    }
  });

  it('sends nothing and says what to set when it only has an agent key', async () => {
    const only = [
      [[], { ARCHWAY_CRM_AGENT_KEY: AGENT_KEY }],
      [[], { ARCHWAY_CRM_TOKEN: AGENT_KEY }],
      [['--token', AGENT_KEY], {}],
      [[], {}],
    ];
    for (const args of writes) {
      for (const [extra, env] of only) {
        const out = await run([...args, ...extra], env);
        assert.equal(out.code, 2, args.join(' '));
        assert.match(out.stderr, /person's token.*Set ARCHWAY_CRM_TOKEN or pass --token/);
        assert.deepEqual(seen, []);
      }
    }
  });

  it('still reads with the agent key first', async () => {
    for (const args of [['fs', 'ls'], ['fs', 'get', 'knowledge/org/note.md']]) {
      const out = await run(args, { ARCHWAY_CRM_AGENT_KEY: AGENT_KEY, ARCHWAY_CRM_TOKEN: PERSON });
      assert.equal(out.code, 0, out.stderr);
      assert.deepEqual(seen, [`GET Bearer ${AGENT_KEY}`], args.join(' '));
    }
  });
});
