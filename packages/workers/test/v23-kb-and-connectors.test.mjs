import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { describe, it, mock } from 'node:test';
import { DEFAULT_EXCLUSION_CATEGORIES } from '../../db/dist/v23-agent-platform.js';
import {
  ArchwayKbBridge,
  assertPublicConnectorUrl,
  discoverExternalMcpTools,
  evaluateExclusionCategories,
  invokeExternalMcpTool,
} from '../dist/kb-and-connectors.js';

const MCP_URL = 'https://mcp.vendor.com/mcp';
const TOKEN = 'secret-token-123';
const ctx = { orgId: 'org_a', actorId: 'rep_1', actorKind: 'person', sourceKind: 'ui', role: 'rep' };

const domainError = (status, code) => (err) => {
  assert.equal(err.name, 'CrmDomainError', String(err));
  assert.deepEqual([err.status, err.code], [status, code], err.message);
  assert.ok(!JSON.stringify([err.message, err.details]).includes(TOKEN), 'the credential leaked');
  return true;
};

const json = (body, init = {}) =>
  new Response(JSON.stringify(body), { status: 200, ...init, headers: { 'content-type': 'application/json', ...init.headers } });

/** A fake MCP server. `respond` returns a result object, or a Response to send as is. */
function fakeMcp(respond) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const call = { url, headers: init.headers, init, body, method: body.method, params: body.params };
    calls.push(call);
    const answer = await respond(call);
    return answer instanceof Response ? answer : json({ jsonrpc: '2.0', id: body.id, result: answer });
  };
  return { calls, fetchImpl, methods: () => calls.map((c) => c.method) };
}

describe('assertPublicConnectorUrl', () => {
  it('accepts public https addresses, on any port', () => {
    assert.equal(assertPublicConnectorUrl('https://mcp.vendor.com:8443/mcp?v=2').port, '8443');
    assert.equal(assertPublicConnectorUrl('https://8.8.8.8/mcp').hostname, '8.8.8.8');
  });

  it('refuses everything else', () => {
    for (const url of [
      'http://mcp.vendor.com', 'ftp://mcp.vendor.com', 'file:///etc/passwd', 'https://user:pw@mcp.vendor.com', 'https://localhost', 'https://LOCALHOST.',
      'https://api.localhost', 'https://127.0.0.1', 'https://127.1', 'https://2130706433', 'https://0x7f000001', 'https://0.0.0.0', 'https://10.0.0.5',
      'https://172.16.0.1', 'https://192.168.0.1', 'https://169.254.169.254/latest/meta-data', 'https://100.64.0.1', 'https://[::1]', 'https://[::]',
      'https://[fd00::1]', 'https://[fe80::1]', 'https://[::ffff:127.0.0.1]', 'https://metadata.google.internal', 'https://nas.local', 'https://router.lan', 'nope', '',
    ]) {
      assert.throws(() => assertPublicConnectorUrl(url), domainError(422, 'UNSAFE_CONNECTOR_URL'), url);
    }
  });

  it('guards discovery and calls before any request', async () => {
    const { calls, fetchImpl } = fakeMcp(() => ({ tools: [] }));
    const unsafe = domainError(422, 'UNSAFE_CONNECTOR_URL');
    await assert.rejects(discoverExternalMcpTools('https://10.0.0.5/mcp', { fetchImpl }), unsafe);
    await assert.rejects(invokeExternalMcpTool('https://10.0.0.5/mcp', 'x', {}, { fetchImpl, readOnlyHint: true }), unsafe);
    assert.equal(calls.length, 0);
  });
});

describe('discoverExternalMcpTools', () => {
  it('sends a stateless request and normalizes the tools', async () => {
    const { calls, fetchImpl } = fakeMcp(() => ({
      tools: [
        { name: 'search', description: 'Find docs', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
        { name: 'search', description: 'A second one with the same name' },
        { name: 'erase', annotations: { readOnlyHint: true, destructiveHint: true } },
        { name: 'guess', annotations: { readOnlyHint: 'true' } },
        { name: 'bad name\n' }, { description: 'no name' }, null,
      ],
    }));
    const tools = await discoverExternalMcpTools(MCP_URL, { fetchImpl, bearerToken: TOKEN });
    assert.deepEqual(tools, [
      { name: 'search', description: 'Find docs', readOnlyHint: true, inputSchema: { type: 'object' } },
      { name: 'erase', description: '', readOnlyHint: false, inputSchema: {} },
      { name: 'guess', description: '', readOnlyHint: false, inputSchema: {} },
    ]);
    const [{ url, headers, init, body }] = calls;
    assert.deepEqual([calls.length, url, init.method, init.redirect, body.method], [1, MCP_URL, 'POST', 'manual', 'tools/list']);
    assert.equal(headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(headers['mcp-method'], 'tools/list');
    assert.equal(headers['mcp-protocol-version'], body.params._meta['io.modelcontextprotocol/protocolVersion']);
  });

  it('follows pages, and stops when a server repeats itself or never ends', async () => {
    const paged = fakeMcp(({ params }) => (params.cursor === 'p2' ? { tools: [{ name: 'b' }] } : { tools: [{ name: 'a' }], nextCursor: 'p2' }));
    assert.deepEqual((await discoverExternalMcpTools(MCP_URL, paged)).map((t) => t.name), ['a', 'b']);
    const stuck = fakeMcp(() => ({ tools: [{ name: 'a' }], nextCursor: 'same' }));
    assert.equal((await discoverExternalMcpTools(MCP_URL, stuck)).length, 1);
    assert.equal(stuck.calls.length, 2);
    let n = 0;
    const endless = fakeMcp(() => ({ tools: [{ name: `t${n}` }], nextCursor: `c${n++}` }));
    assert.equal((await discoverExternalMcpTools(MCP_URL, endless)).length, 20);
  });

  it('reads an event stream that carries other messages and stays open', async () => {
    let cancelled = false;
    const { fetchImpl } = fakeMcp(({ body }) => {
      const answer = JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'é' }, { name: 'search' }] } });
      const bytes = new TextEncoder().encode(
        `: hi\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\ndata: {"jsonrpc":"2.0","id":99,"result":{}}\n\nevent: message\ndata: ${answer}\n\n`,
      );
      return new Response(
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
      );
    });
    assert.deepEqual((await discoverExternalMcpTools(MCP_URL, { fetchImpl, timeoutMs: 2000 })).map((t) => t.name), ['search']);
    assert.equal(cancelled, true);
  });

  it('opens a session when an older server asks for one', async () => {
    for (const refusal of [
      () => json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Bad Request: Server not initialized' } }, { status: 400 }),
      () => new Response('missing session', { status: 400 }),
      ({ body }) => json({ jsonrpc: '2.0', id: body.id, error: { code: -32600, message: 'Session required' } }),
    ]) {
      const server = fakeMcp((call) => {
        if (call.method === 'initialize') {
          return json(
            { jsonrpc: '2.0', id: call.body.id, result: { protocolVersion: '2025-06-18', capabilities: {} } },
            { headers: { 'mcp-session-id': 'sess-1' } },
          );
        }
        if (call.method === 'notifications/initialized') return new Response(null, { status: 202 });
        return call.headers['mcp-session-id'] === 'sess-1' ? { tools: [{ name: 'old' }] } : refusal(call);
      });
      assert.deepEqual((await discoverExternalMcpTools(MCP_URL, server)).map((t) => t.name), ['old']);
      assert.deepEqual(server.methods(), ['tools/list', 'initialize', 'notifications/initialized', 'tools/list']);
      const [, , note, last] = server.calls;
      assert.ok(!('id' in note.body));
      assert.deepEqual([last.headers['mcp-protocol-version'], last.params], ['2025-06-18', {}]);
    }
  });

  it('reports the first refusal when the handshake fails too', async () => {
    const { calls, fetchImpl } = fakeMcp(({ method }) => new Response('x', { status: method === 'initialize' ? 500 : 404 }));
    await assert.rejects(discoverExternalMcpTools(MCP_URL, { fetchImpl }), (err) => /HTTP 404/.test(err.message) && domainError(502, 'CONNECTOR_FAILED')(err));
    assert.equal(calls.length, 2);
  });

  it('turns every failure into a clear error without the credential', async () => {
    const failed = domainError(502, 'CONNECTOR_FAILED');
    const discover = (respond, opts = {}) => discoverExternalMcpTools(MCP_URL, { fetchImpl: fakeMcp(respond).fetchImpl, bearerToken: TOKEN, ...opts });
    for (const status of [401, 403]) await assert.rejects(discover(() => new Response('no', { status })), domainError(502, 'CONNECTOR_AUTH_FAILED'));
    await assert.rejects(discover(() => new Response('oops', { status: 500 })), failed);
    await assert.rejects(discover(() => new Response(null, { status: 302, headers: { location: 'https://10.0.0.1/' } })), failed);
    await assert.rejects(discover(() => new Response('<html>')), failed);
    await assert.rejects(discover(() => ({ tools: 'none' })), failed);
    await assert.rejects(
      discover(({ body }) => json({ jsonrpc: '2.0', id: body.id, error: { code: 1, message: `Key ${TOKEN} is disabled` } })),
      (err) => /Key \[redacted\] is disabled/.test(err.message) && failed(err),
    );
    await assert.rejects(
      discover(() => { throw Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:443'), { code: 'ECONNREFUSED' }); }),
      (err) => !err.message.includes('10.1.2.3') && failed(err),
    );
    await assert.rejects(discover(() => ({ tools: [{ name: 'x', description: 'y'.repeat(5000) }] }), { maxBytes: 1000 }), (err) => {
      assert.equal(err.details.reason, 'too_large');
      return failed(err);
    });
  });

  it('gives up at the deadline, also when the body stalls', async () => {
    const timeout = domainError(504, 'CONNECTOR_TIMEOUT');
    let signal;
    const silent = (_url, init) => { signal = init.signal; return new Promise(() => {}); };
    await assert.rejects(discoverExternalMcpTools(MCP_URL, { fetchImpl: silent, timeoutMs: 30 }), timeout);
    assert.equal(signal.aborted, true);
    const stalled = async () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"jsonrpc"')) }));
    await assert.rejects(discoverExternalMcpTools(MCP_URL, { fetchImpl: stalled, timeoutMs: 30 }), timeout);
  });
});

describe('the default transport', () => {
  it('refuses a public name that resolves to a private address', async () => {
    const lookup = mock.method(dns, 'lookup', (_host, _options, callback) => callback(null, [{ address: '10.0.0.7', family: 4 }]));
    try {
      await assert.rejects(discoverExternalMcpTools(MCP_URL, { timeoutMs: 2000 }), (err) => {
        assert.ok(!err.message.includes('10.0.0.7'));
        return domainError(502, 'CONNECTOR_FAILED')(err);
      });
      assert.equal(lookup.mock.callCount(), 1);
    } finally {
      lookup.mock.restore();
    }
  });

  it('sends the request, reads the answer, and does not follow redirects', async () => {
    const seen = [];
    let redirect = false;
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      seen.push({ path: req.url, headers: req.headers, body: JSON.parse(body) });
      if (redirect) return res.writeHead(307, { location: '/elsewhere' }).end();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: seen.at(-1).body.id, result: { tools: [{ name: 'search' }] } }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    // Only the TLS socket is replaced. The guard would refuse the loopback address the test server needs.
    const request = mock.method(https, 'request', (url, { lookup, agent, ...options }, onResponse) => {
      assert.deepEqual([typeof lookup, agent], ['function', false]);
      return http.request({ ...options, host: '127.0.0.1', port: server.address().port, path: new URL(url).pathname }, onResponse);
    });
    try {
      assert.deepEqual((await discoverExternalMcpTools(MCP_URL, { bearerToken: TOKEN })).map((t) => t.name), ['search']);
      assert.deepEqual([seen[0].path, seen[0].headers.authorization, seen[0].body.method], ['/mcp', `Bearer ${TOKEN}`, 'tools/list']);
      redirect = true;
      await assert.rejects(discoverExternalMcpTools(MCP_URL), domainError(502, 'CONNECTOR_FAILED'));
      assert.deepEqual(seen.map((s) => s.path), ['/mcp', '/mcp']);
    } finally {
      request.mock.restore();
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('invokeExternalMcpTool', () => {
  const ok = () => ({ content: [{ type: 'text', text: 'done' }] });
  const approve = async () => ({ valid: true, actionId: 'act_1' });

  it('calls a read-only tool without a warrant', async () => {
    const { calls, fetchImpl } = fakeMcp(() => ({ content: [], structuredContent: { n: 1 }, isError: true }));
    const result = await invokeExternalMcpTool(MCP_URL, 'search', { q: 'x' }, { fetchImpl, readOnlyHint: true });
    assert.deepEqual(result, { content: [], structuredContent: { n: 1 }, isError: true, warrantActionId: null });
    assert.deepEqual([calls[0].params.name, calls[0].params.arguments, calls[0].headers['mcp-name']], ['search', { q: 'x' }, 'search']);
  });

  it('refuses a write, or an unknown tool, without permission and a verified warrant', async () => {
    const { calls, fetchImpl } = fakeMcp(ok);
    const refuse = (opts, code) => assert.rejects(invokeExternalMcpTool(MCP_URL, 'send', {}, { fetchImpl, ...opts }), domainError(403, code), code);
    const warrantToken = 'war_v1.abc';
    await refuse({}, 'CONNECTOR_WRITES_DISABLED');
    await refuse({ readOnlyHint: false, warrantToken, verifyWarrant: approve }, 'CONNECTOR_WRITES_DISABLED');
    await refuse({ readOnlyHint: 'true', allowWrites: 'true', warrantToken, verifyWarrant: approve }, 'CONNECTOR_WRITES_DISABLED');
    await refuse({ allowWrites: true, verifyWarrant: approve }, 'WARRANT_REQUIRED');
    await refuse({ allowWrites: true, warrantToken: '  ', verifyWarrant: approve }, 'WARRANT_REQUIRED');
    await refuse({ allowWrites: true, warrantToken }, 'WARRANT_UNVERIFIED');
    await refuse({ allowWrites: true, warrantToken, verifyWarrant: async () => ({ valid: false, actionId: 'act_1' }) }, 'WARRANT_INVALID');
    await refuse({ allowWrites: true, warrantToken, verifyWarrant: async () => ({ valid: true, actionId: '' }) }, 'WARRANT_INVALID');
    await assert.rejects(
      invokeExternalMcpTool(MCP_URL, 'send', {}, { fetchImpl, allowWrites: true, warrantToken, verifyWarrant: async () => { throw new Error('ledger down'); } }),
      /ledger down/,
    );
    assert.equal(calls.length, 0);
  });

  it('writes with a warrant for that tool, and keeps the warrant to itself', async () => {
    const { calls, fetchImpl } = fakeMcp(ok);
    const checks = [];
    const verifyWarrant = async (...args) => { checks.push(args); return { valid: true, actionId: 'act_1' }; };
    const result = await invokeExternalMcpTool(MCP_URL, 'send', {}, { fetchImpl, allowWrites: true, warrantToken: 'war_v1.abc', verifyWarrant });
    assert.equal(result.warrantActionId, 'act_1');
    assert.deepEqual(checks, [['war_v1.abc', 'crm.connector.send']]);
    assert.equal(calls.length, 1);
    assert.ok(!JSON.stringify([calls[0].headers, calls[0].body]).includes('war_v1'));
  });

  it('never repeats a write that may have run, and says so', async () => {
    for (const respond of [() => new Response('x', { status: 500 }), () => new Response('x', { status: 502 }), () => { throw new Error('socket hang up'); }, () => new Promise(() => {})]) {
      const { calls, fetchImpl } = fakeMcp(respond);
      await assert.rejects(
        invokeExternalMcpTool(MCP_URL, 'send', {}, { fetchImpl, timeoutMs: 30, allowWrites: true, warrantToken: 'war_v1.abc', verifyWarrant: approve }),
        /may still have run/,
      );
      assert.equal(calls.length, 1);
    }
  });

  it('does not mistake a tool error about a session for a refused request', async () => {
    const server = fakeMcp(({ method, body }) => {
      if (method === 'initialize') return { protocolVersion: '2025-06-18' };
      return json({ jsonrpc: '2.0', id: body.id, error: { code: -32603, message: 'upstream session expired' } });
    });
    await assert.rejects(
      invokeExternalMcpTool(MCP_URL, 'send', {}, { ...server, allowWrites: true, warrantToken: 'war_v1.abc', verifyWarrant: approve }),
      domainError(502, 'CONNECTOR_FAILED'),
    );
    assert.deepEqual(server.methods(), ['tools/call']);
  });

  it('opens a session for a write that the server turned away with HTTP 400', async () => {
    const server = fakeMcp(({ method, headers, body }) => {
      if (method === 'initialize') {
        return json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } }, { headers: { 'mcp-session-id': 's1' } });
      }
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      return headers['mcp-session-id'] ? ok() : new Response('no session', { status: 400 });
    });
    const result = await invokeExternalMcpTool(MCP_URL, 'send', {}, { ...server, allowWrites: true, warrantToken: 'war_v1.abc', verifyWarrant: approve });
    assert.equal(result.warrantActionId, 'act_1');
    assert.deepEqual(server.methods(), ['tools/call', 'initialize', 'notifications/initialized', 'tools/call']);
  });

  it('rejects unusable names and answers', async () => {
    for (const name of ['', 'a b', 'a\r\nx-evil: 1', 'x'.repeat(200), undefined]) {
      await assert.rejects(invokeExternalMcpTool(MCP_URL, name, {}, { readOnlyHint: true }), domainError(422, 'INVALID_CONNECTOR_TOOL'));
    }
    const { fetchImpl } = fakeMcp(() => ({}));
    await assert.rejects(invokeExternalMcpTool(MCP_URL, 'search', {}, { fetchImpl, readOnlyHint: true }), domainError(502, 'CONNECTOR_FAILED'));
  });
});

describe('ArchwayKbBridge', () => {
  const KB_URL = 'http://archway-kb:8080/mcp';
  const FILES = {
    'skills/user/tone.md': 'My tone',
    'skills/workspace/tone.md': 'Team tone',
    'skills/system/tone.md': 'Built-in tone',
    'skills/system/qualify.md': 'Ask about budget',
    'knowledge/workspace/pricing.md': 'Full pricing text',
    'knowledge/user/proposals/pricing-1.md': 'Draft pricing',
  };
  const standaloneRead = async (_ctx, path) => (FILES[path] ? { path, title: path.split('/').at(-1), content_markdown: FILES[path] } : null);
  const standaloneSearch = async (_ctx, query) =>
    Object.keys(FILES).filter((path) => (query.match(/\w+/g) ?? []).some((word) => path.includes(word))).map((path) => ({ path, title: path, tldr: 'Short', score: 2 }));
  const files = { standaloneRead, standaloneSearch };
  const down = async () => { throw new Error('ECONNREFUSED'); };
  const PRICING_HIT = { ref: 'knowledge/workspace/pricing.md', title: 'knowledge/workspace/pricing.md', snippet: 'Short', score: 2 };

  it('searches archway-kb when it is configured', async () => {
    const { calls, fetchImpl } = fakeMcp(() => ({
      structuredContent: { hits: [{ ref: 'kb://a', title: 'A', body_text: 'Text', score: 0.9 }, { title: 'no ref' }, { id: 'b' }] },
    }));
    const bridge = new ArchwayKbBridge({ kbUrl: KB_URL, kbToken: TOKEN, fetchImpl, ...files });
    assert.equal(bridge.mode, 'archway_kb');
    assert.deepEqual(await bridge.search(ctx, ' pricing ', { limit: 99, intent: 'law' }), {
      mode: 'archway_kb',
      availability: 'ok',
      hits: [{ ref: 'kb://a', title: 'A', snippet: 'Text', score: 0.9 }, { ref: 'b', title: 'b', snippet: '', score: null }],
    });
    const [{ url, headers, params }] = calls;
    assert.deepEqual([url, headers['x-archway-org-id'], headers.authorization], [KB_URL, 'org_a', `Bearer ${TOKEN}`]);
    assert.deepEqual([params.name, params.arguments], ['kb_search', { query: 'pricing', limit: 15, intent: 'law' }]);
  });

  it('also reads hits sent as JSON text', async () => {
    const { fetchImpl } = fakeMcp(() => ({ content: [{ type: 'text', text: '[{"ref":"kb://a","title":"A"}]' }] }));
    assert.deepEqual((await new ArchwayKbBridge({ kbUrl: KB_URL, fetchImpl }).search(ctx, 'x')).hits.map((h) => h.ref), ['kb://a']);
  });

  it('answers from the CRM files when archway-kb is absent, and marks them stale when it is down', async () => {
    const alone = new ArchwayKbBridge(files);
    assert.equal(alone.mode, 'standalone');
    assert.deepEqual(await alone.search(ctx, 'pricing'), { mode: 'standalone', hits: [PRICING_HIT], availability: 'ok' });
    for (const fetchImpl of [
      down,
      fakeMcp(() => new Response('x', { status: 503 })).fetchImpl,
      fakeMcp(() => ({ isError: true, content: [{ type: 'text', text: 'broken' }] })).fetchImpl,
      fakeMcp(() => ({ structuredContent: { nothing: true } })).fetchImpl,
      () => new Promise(() => {}),
    ]) {
      const bridge = new ArchwayKbBridge({ kbUrl: KB_URL, fetchImpl, timeoutMs: 30, ...files });
      assert.deepEqual(await bridge.search(ctx, 'pricing'), { mode: 'standalone', hits: [PRICING_HIT], availability: 'stale' });
    }
  });

  it('says so when nothing can answer', async () => {
    const nothing = { hits: [], availability: 'unavailable' };
    assert.deepEqual(await new ArchwayKbBridge().search(ctx, 'x'), { mode: 'standalone', ...nothing });
    assert.deepEqual(await new ArchwayKbBridge({ standaloneSearch: down }).search(ctx, 'x'), { mode: 'standalone', ...nothing });
    assert.deepEqual(await new ArchwayKbBridge({ kbUrl: KB_URL, fetchImpl: down }).search(ctx, 'x'), { mode: 'archway_kb', ...nothing });
    assert.throws(() => new ArchwayKbBridge({ kbUrl: 'file:///etc/passwd' }), /http/);
  });

  it('puts the most personal version of a named skill first in the packet', async () => {
    const packet = await new ArchwayKbBridge(files).getContextPacket(ctx, 'Use @skill:Tone and @skill:qualify, not @skill:lost, for pricing');
    assert.deepEqual(packet.sources.map((s) => s.ref), ['skills/user/tone.md', 'skills/system/qualify.md', 'knowledge/workspace/pricing.md']);
    assert.ok(packet.markdown.includes('My tone') && packet.markdown.includes('Full pricing text'));
    assert.ok(!packet.markdown.includes('Team tone') && !packet.markdown.includes('Draft pricing'));
    assert.deepEqual([packet.missing_skills, packet.truncated, packet.mode, packet.availability], [['lost'], false, 'standalone', 'ok']);
    assert.equal(packet.bytes, Buffer.byteLength(packet.markdown));
  });

  it('keeps the last complete character when shortening a meeting citation', async () => {
    for (const [body, excerpt] of [
      ['x'.repeat(398) + '🙂', 'x'.repeat(398) + '🙂'],
      ['x'.repeat(398) + '🙂y', 'x'.repeat(398) + '…'],
      ['x'.repeat(397) + '🙂yz', 'x'.repeat(397) + '🙂…'],
    ]) {
      const bridge = new ArchwayKbBridge({
        standaloneRead: async (_ctx, path) => ({ path, title: 'Notes', content_markdown: body }),
        standaloneSearch: async () => [{ path: 'knowledge/workspace/notes.md', title: 'Notes' }],
      });
      const packet = await bridge.getContextPacket(ctx, 'notes');
      assert.equal(packet.sources[0].excerpt, excerpt);
      assert.ok(packet.markdown.endsWith(body));
    }
  });

  it('keeps the packet under 32 KiB without splitting a character', async () => {
    const bridge = new ArchwayKbBridge({
      standaloneRead: async (_ctx, path) => ({ path, title: path, content_markdown: '€🙂'.repeat(20_000) }),
      standaloneSearch: async () => Array.from({ length: 8 }, (_, i) => ({ path: `knowledge/workspace/${i}.md`, title: `T${i}` })),
    });
    for (const maxBytes of [undefined, 1_000_000, 5000, 101, 1]) {
      const packet = await bridge.getContextPacket(ctx, 'q', { maxBytes });
      assert.ok(packet.bytes < 32 * 1024 && packet.bytes <= (maxBytes ?? Infinity), String(packet.bytes));
      assert.equal(packet.truncated, true);
      assert.ok(!packet.markdown.includes('\uFFFD'));
    }
    assert.ok((await bridge.getContextPacket(ctx, 'q')).bytes > 30_000);
  });

  it('asks archway-kb for the context of a record, and searches when that fails', async () => {
    const entity = { slug: 'deal', id: 'd1' };
    const good = fakeMcp(() => ({ structuredContent: { markdown: 'Acme history' } }));
    const packet = await new ArchwayKbBridge({ kbUrl: KB_URL, fetchImpl: good.fetchImpl }).getContextPacket(ctx, 'pricing', { entity, task_kind: 'prep' });
    assert.deepEqual([good.calls[0].params.name, good.calls[0].params.arguments], ['kb_context', { entity_slug: 'deal', entity_id: 'd1', task_kind: 'prep' }]);
    assert.match(packet.markdown, /Acme history/);
    const partial = fakeMcp(({ params }) => (params.name === 'kb_context' ? { isError: true, content: [] } : { structuredContent: { hits: [{ ref: 'kb://a', snippet: 'Found' }] } }));
    const fallback = await new ArchwayKbBridge({ kbUrl: KB_URL, fetchImpl: partial.fetchImpl }).getContextPacket(ctx, 'pricing', { entity });
    assert.match(fallback.markdown, /Found/);
    const offline = await new ArchwayKbBridge({ kbUrl: KB_URL, fetchImpl: down, ...files }).getContextPacket(ctx, 'pricing', { entity });
    assert.deepEqual([offline.mode, offline.availability, offline.sources.length], ['standalone', 'stale', 1]);
  });

  describe('proposeUpdate', () => {
    const proposal = { target_ref: 'knowledge/workspace/pricing.md', rationale: 'Prices rose', decline_code: 'bad_or_stale_data', proposed_markdown: 'New' };

    it('opens a proposal in archway-kb', async () => {
      const { calls, fetchImpl } = fakeMcp(() => ({ structuredContent: { proposal_id: 'p1', pr_url: 'https://x/1' } }));
      const result = await new ArchwayKbBridge({ kbUrl: KB_URL, fetchImpl }).proposeUpdate(ctx, proposal);
      assert.deepEqual(result, { mode: 'archway_kb', status: 'proposed', ref: 'p1', url: 'https://x/1' });
      assert.deepEqual([calls[0].params.name, calls[0].params.arguments], ['kb_propose_update', { ...proposal, confirm: true }]);
    });

    it('reports a failure instead of saving a draft nobody would see', async () => {
      const drafts = [];
      const bridge = new ArchwayKbBridge({ kbUrl: KB_URL, fetchImpl: down, standalonePropose: async (_ctx, draft) => drafts.push(draft) });
      await assert.rejects(bridge.proposeUpdate(ctx, proposal), domainError(502, 'KB_PROPOSAL_FAILED'));
      assert.deepEqual(drafts, []);
      await assert.rejects(new ArchwayKbBridge().proposeUpdate(ctx, proposal), domainError(503, 'KB_UNAVAILABLE'));
    });

    it('saves one draft per proposal in the actor\'s own files', async () => {
      const drafts = [];
      const bridge = new ArchwayKbBridge({ standalonePropose: async (_ctx, draft) => drafts.push(draft) });
      const first = await bridge.proposeUpdate(ctx, proposal);
      assert.match(first.ref, /^knowledge\/user\/proposals\/knowledge-workspace-pricing-[0-9a-f]{8}\.md$/);
      assert.deepEqual([first.mode, first.status, first.url], ['standalone', 'draft_saved', null]);
      assert.equal((await bridge.proposeUpdate(ctx, proposal)).ref, first.ref);
      assert.notEqual((await bridge.proposeUpdate(ctx, { ...proposal, rationale: 'Other' })).ref, first.ref);
      assert.match(drafts[0].content_markdown, /Prices rose[\s\S]*New/);
      assert.deepEqual(drafts[0].frontmatter, { status: 'draft', target_ref: proposal.target_ref, decline_code: 'bad_or_stale_data', proposed_by: 'rep_1' });
      const sneaky = await bridge.proposeUpdate(ctx, { target_ref: '../../../etc/passwd', rationale: 'x' });
      assert.match(sneaky.ref, /^knowledge\/user\/proposals\/etc-passwd-[0-9a-f]{8}\.md$/);
    });

    it('rejects incomplete proposals', async () => {
      const bridge = new ArchwayKbBridge({ standalonePropose: async () => {} });
      await assert.rejects(bridge.proposeUpdate(ctx, { ...proposal, rationale: ' ' }), domainError(422, 'INVALID_KB_PROPOSAL'));
      await assert.rejects(bridge.proposeUpdate(ctx, { ...proposal, decline_code: 'because' }), domainError(422, 'INVALID_DECLINE_CODE'));
    });
  });
});

describe('evaluateExclusionCategories', () => {
  const email = (subject, snippet = '', senderEmail = 'sam@acme.com', extra = {}) => ({ sourceKind: 'email', subject, snippet, senderEmail, ...extra });
  const classify = (item, rules = DEFAULT_EXCLUSION_CATEGORIES) => evaluateExclusionCategories(item, rules).category_slug;

  it('catches each built-in category', () => {
    const cases = [
      ['cold_sales_pitches', email('Quick question', 'We help SaaS companies double their pipeline. Open to a quick chat?')],
      ['cold_sales_pitches', email('Your website', 'I came across your website. Our SEO agency offers a free audit.')],
      ['mass_advertising', email('Black Friday sale: 40% off', 'Shop now')],
      ['mass_advertising', email('What is new', 'View in browser. Unsubscribe')],
      ['mass_advertising', email('Your weekly digest', '', 'news@vendor.com')],
      ['promotional_events', email('Join us: live webinar on AI', 'Save your seat')],
      ['promotional_events', email('SaaS Summit 2027', 'Early-bird tickets: register now')],
      ['personal', { sourceKind: 'calendar', subject: 'Dentist appointment' }],
      ['personal', { sourceKind: 'calendar', subject: 'Pick up the kids' }],
      ['automated_noise', email('Automatic reply: Contract')],
      ['automated_noise', email('Your verification code', 'Use 123456')],
      ['automated_noise', email('Receipt', 'Thanks', 'no-reply@bank.com')],
    ];
    for (const [slug, item] of cases) {
      const verdict = evaluateExclusionCategories(item, DEFAULT_EXCLUSION_CATEGORIES);
      assert.deepEqual([verdict.excluded, verdict.category_slug], [true, slug], item.subject);
      assert.ok(verdict.category_name && verdict.reason, item.subject);
    }
  });

  it('keeps real customer mail', () => {
    for (const item of [
      email('Quick question about the contract', 'Do you have 15 minutes tomorrow?'),
      email('Pricing', 'We noticed your website lists two plans. Would you be open to a call?'),
      email('Re: Proposal', 'Looks good, please send the order form.\n> 20% off. Unsubscribe'),
      email('Re: 40% off your first year', 'Yes please\n\nOn Mon, Dec 21, 2026 at 9:00 AM Rep <rep@us.com> wrote:\nShop now. Unsubscribe'),
      email('Budget', 'My wife is ill, so can we move the call to Friday?'),
      email('Meeting at the conference?', 'Will you be at the summit in Berlin?'),
      email('Out of scope items', 'See the attached list'),
      email('Updated terms', 'See attached', 'updates.team@acme.com'),
      email('Security review', 'Our team needs your SOC 2 report'),
      { sourceKind: 'calendar', subject: 'Family Dental Group: demo' },
      { sourceKind: 'calendar', subject: 'Acme renewal', senderEmail: 'no-reply@calendar.com' },
    ]) {
      assert.deepEqual(
        evaluateExclusionCategories(item, DEFAULT_EXCLUSION_CATEGORIES),
        { excluded: false, category_slug: null, category_name: null, reason: null },
        item.subject,
      );
    }
  });

  it('never hides what your own team sent as a pitch', () => {
    const pitch = email('Quick question', 'We help SaaS companies double their pipeline. Open to a quick chat?', 'rep@us.com');
    assert.equal(classify(pitch), 'cold_sales_pitches');
    assert.equal(classify({ ...pitch, direction: 'outbound' }), null);
  });

  it('respects the switch, the kinds, and the order of categories', () => {
    const noise = email('Automatic reply: hi');
    const only = (extra) => [{ slug: 'automated_noise', name: 'Noise', ...extra }];
    assert.equal(classify(noise, only()), 'automated_noise');
    assert.equal(classify(noise, only({ enabled: false })), null);
    assert.equal(classify(noise, only({ applies_to: ['calendar'] })), null);
    assert.equal(classify(noise, []), null);
    assert.equal(classify(noise, [{ slug: 'mine', name: 'Mine', keywords: ['automatic reply'] }, ...DEFAULT_EXCLUSION_CATEGORIES]), 'mine');
  });

  it('matches custom rules by keyword and by description', () => {
    const recruiting = [{ slug: 'recruiting', name: 'Recruiting', description: 'Emails from candidates or recruiters about job openings, except from Acme' }];
    assert.equal(classify(email('Candidate for your job opening'), recruiting), 'recruiting');
    assert.equal(classify(email('A job well done'), recruiting), null);
    assert.equal(classify(email('Acme renewal'), recruiting), null);
    const legal = [{ slug: 'legal', name: 'Legal', keywords: ['NDA', 'c++ (beta)', '@lawfirm.com'] }];
    assert.equal(classify(email('Signed NDA attached'), legal), 'legal');
    assert.equal(classify(email('Agenda for Monday'), legal), null);
    assert.equal(classify(email('The C++ (beta) build'), legal), 'legal');
    assert.equal(classify(email('Hello', '', 'jo@lawfirm.com'), legal), 'legal');
    assert.equal(classify(email('Hello', '', 'jo@lawfirm.community'), legal), null);
    assert.equal(classify(email('Hello'), [{ slug: 'constructor', name: 'Odd' }]), null);
  });

  it('stays fast on hostile input', () => {
    const started = performance.now();
    for (const chunk of ['help ', 'on ', 'on x\n', '>', 'helping a-b-c-d ', 're: ', ' \n', '\n', '-- ']) {
      evaluateExclusionCategories(email(chunk.repeat(20_000), chunk.repeat(20_000)), DEFAULT_EXCLUSION_CATEGORIES);
    }
    assert.ok(performance.now() - started < 500);
  });
});
