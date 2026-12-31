import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runExtensionScriptInContext } from './_mv3-vm-loader.mjs';

const POPUP_JS_URL = new URL('../../../extensions/chrome-clipper/popup.js', import.meta.url);

const POPUP_HTML = readFileSync(new URL('../../../extensions/chrome-clipper/popup.html', import.meta.url), 'utf8');

// The popup only finds the elements its markup declares, with their starting attributes.
const MARKUP = new Map(
  [...POPUP_HTML.matchAll(/<[a-z]+\b[^>]*\sid="([^"]+)"[^>]*>/g)].map(([tag, id]) => [
    id,
    {
      hidden: /\shidden[\s/>]/.test(tag),
      maxLength: Number(tag.match(/\smaxlength="(\d+)"/)?.[1] ?? -1),
      // A button without a type submits its form.
      type: tag.match(/\stype="([^"]+)"/)?.[1] ?? (tag.startsWith('<button') ? 'submit' : 'text'),
    },
  ]),
);

function element(attributes) {
  const listeners = {};
  return {
    ...attributes,
    value: '',
    textContent: '',
    disabled: false,
    open: false,
    style: {},
    addEventListener: (type, fn) => { listeners[type] = fn; },
    dispatch: (type) => listeners[type]?.({ preventDefault() {} }),
  };
}

function openPopup({ url, title = '', reply }) {
  const elements = new Map();
  const $ = (id) => {
    if (!MARKUP.has(id)) return null;
    if (!elements.has(id)) elements.set(id, element(MARKUP.get(id)));
    return elements.get(id);
  };
  const calls = [];
  $('apiUrl').value = 'https://crm.example.com/';
  $('apiToken').value = 'fake_test_key';
  $('kind').value = 'person';
  runExtensionScriptInContext(POPUP_JS_URL, {
    URL,
    AbortSignal,
    document: { getElementById: $ },
    chrome: {
      storage: { local: { get: (_keys, done) => done({}), set: () => {} } },
      tabs: { query: (_query, done) => done([{ url, title }]) },
    },
    fetch: async (target, init) => {
      const rpc = JSON.parse(init.body);
      calls.push({ url: target, headers: init.headers, rpc, args: rpc.params?.arguments });
      return reply(rpc.params?.arguments);
    },
  });
  return {
    $,
    calls,
    async save() {
      await $('clipForm').dispatch('submit');
      return $('status').textContent;
    },
  };
}

const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
const toolValue = (value) =>
  json({ jsonrpc: '2.0', id: 1, result: { content: [], structuredContent: value } });
const toolRefusal = (code, message = 'refused') =>
  json({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message }) }] } });

const ID = '00000000-0000-4000-8000-000000000033';

describe('chrome-clipper popup', () => {
  it('saves a contact with crm_clip_upsert and sends only filled fields', async () => {
    const popup = openPopup({
      url: 'https://www.linkedin.com/in/maya-chen',
      title: 'Maya Chen - VP of Buying | LinkedIn',
      reply: (args) =>
        toolValue({
          company: null,
          person: {
            id: ID,
            first_name: 'Maya',
            last_name: 'Chen',
            custom_fields: { source_url: args.source_url, source_kind: args.source_kind },
          },
        }),
    });
    popup.$('email').value = 'Maya@Northstar.example';

    const status = await popup.save();

    assert.equal(popup.calls.length, 1);
    assert.equal(popup.calls[0].url, 'https://crm.example.com/v1/mcp');
    assert.equal(popup.calls[0].rpc.method, 'tools/call');
    assert.equal(popup.calls[0].rpc.params.name, 'crm_clip_upsert');
    assert.equal('Idempotency-Key' in popup.calls[0].headers, false);
    assert.deepEqual(JSON.parse(JSON.stringify(popup.calls[0].args)), {
      source_url: 'https://www.linkedin.com/in/maya-chen',
      source_kind: 'linkedin_person',
      person: { first_name: 'Maya', last_name: 'Chen', email: 'maya@northstar.example', title: 'VP of Buying' },
      auto_enrich: false,
    });
    assert.equal(status, `Saved contact (${ID.slice(0, 8)}).`);
  });

  const companyReply = (overrides = {}) => (args) =>
    toolValue({
      company: {
        id: ID,
        name: args.company.name,
        domain_norm: args.company.domain,
        industry: args.company.industry,
        custom_fields: { source_url: args.source_url, source_kind: args.source_kind },
        ...overrides,
      },
      person: null,
      note: args.note ? { id: 'act_1' } : null,
    });

  const companyPopup = (reply) => {
    const popup = openPopup({ url: 'https://northstar.example/about', title: 'Northstar Roasters', reply });
    popup.$('kind').value = 'company';
    popup.$('useHost').checked = true;
    popup.$('useHost').dispatch('change');
    popup.$('industry').value = 'Specialty Beverage';
    popup.$('note').value = '  Met at the roastery.  ';
    return popup;
  };

  it('sends the note inside the clip and reports a full save', async () => {
    const popup = companyPopup(companyReply());

    const status = await popup.save();

    assert.equal(popup.calls.length, 1);
    assert.equal(popup.calls[0].args.note, 'Met at the roastery.');
    assert.equal(status, `Saved company (${ID.slice(0, 8)}).`);
  });

  it('names what an older server did not store, the note included', async () => {
    const popup = companyPopup((args) =>
      toolValue({ company: { id: ID, name: args.company.name, domain_norm: args.company.domain, industry: null }, person: null }),
    );

    const status = await popup.save();

    assert.deepEqual(JSON.parse(JSON.stringify(popup.calls[0].args.company)), {
      name: 'Northstar Roasters',
      domain: 'northstar.example',
      industry: 'Specialty Beverage',
    });
    assert.equal(
      status,
      `Saved company (${ID.slice(0, 8)}). Not stored: industry, page address, source type, note.`,
    );
    assert.equal(popup.calls.length, 1);
  });

  it('warns of a partial save when a clip with a note fails', async () => {
    const popup = companyPopup(() => toolRefusal('TOOL_ERROR'));

    assert.equal(await popup.save(), 'Part of this may have been saved. Check before saving again. refused');
    assert.equal(popup.calls.length, 1);
  });

  it('says which name the CRM kept', async () => {
    const popup = companyPopup(companyReply({ name: 'Northstar Coffee Co' }));

    assert.match(await popup.save(), /^Saved company .*The CRM kept the name it had: Northstar Coffee Co\./);
  });

  it('leaves the domain empty and offers the page host', () => {
    const popup = openPopup({ url: 'https://www.directory.example/organization/alpha', reply: () => assert.fail('no request') });

    assert.equal(popup.$('domain').value, '');
    assert.equal(popup.$('hostOffer').hidden, false);
    assert.equal(popup.$('hostLabel').textContent, 'Use directory.example');
    assert.equal(popup.$('useHost').type, 'checkbox', 'choosing the host must not save the clip');

    popup.$('useHost').checked = true;
    popup.$('useHost').dispatch('change');
    assert.equal(popup.$('domain').value, 'directory.example');
    popup.$('useHost').checked = false;
    popup.$('useHost').dispatch('change');
    assert.equal(popup.$('domain').value, '');
  });

  const LONG_HOST = `https://${`${'a'.repeat(60)}.`.repeat(4)}example/`;

  for (const url of ['chrome://extensions/', 'ftp://files.example/notes', 'http://localhost:5173/', LONG_HOST]) {
    it(`offers no host on ${url.slice(0, 40)}`, () => {
      const popup = openPopup({ url, title: 'Northstar', reply: () => assert.fail('no request') });

      assert.equal(popup.$('domain').value, '');
      assert.equal(popup.$('hostOffer').hidden, true);
    });
  }

  it('sends no domain for companies clipped from one directory site, and says none was stored', async () => {
    for (const slug of ['alpha-foods', 'beta-banking']) {
      const popup = openPopup({
        url: `https://directory.example/organization/${slug}`,
        title: slug,
        reply: (args) =>
          toolValue({
            company: { id: ID, name: args.company.name, custom_fields: { source_url: args.source_url, source_kind: args.source_kind } },
            person: null,
          }),
      });
      popup.$('kind').value = 'company';

      assert.equal(await popup.save(), `Saved company (${ID.slice(0, 8)}). No domain was stored.`);
      assert.deepEqual(JSON.parse(JSON.stringify(popup.calls[0].args.company)), { name: slug });
    }
  });

  const storedPerson = (first_name, last_name) => (args) =>
    toolValue({
      company: null,
      person: {
        id: ID,
        first_name,
        last_name,
        custom_fields: { source_url: args.source_url, source_kind: args.source_kind },
      },
    });

  for (const [first, last, message] of [
    ['Maya', 'Chen', ''],
    ['Contact', 'Chen', ' The CRM kept the name it had: Contact Chen.'],
    ['Maya', '', ' The CRM kept the name it had: Maya.'],
  ]) {
    it(`says a name was kept only when "${`${first} ${last}`.trim()}" is not the name typed`, async () => {
      const popup = openPopup({ url: 'https://northstar.example/', reply: storedPerson(first, last) });
      popup.$('firstName').value = 'maya';
      popup.$('lastName').value = 'chen';

      assert.equal(await popup.save(), `Saved contact (${ID.slice(0, 8)}).${message}`);
    });
  }

  // What `clipperUpsertRequestSchema` accepts.
  const LIMITS = { firstName: 120, lastName: 120, email: 240, title: 200, companyName: 200, domain: 200, industry: 120, note: 4000 };

  it('limits every field to what the contract allows', () => {
    assert.deepEqual(Object.fromEntries(Object.keys(LIMITS).map((id) => [id, MARKUP.get(id).maxLength])), LIMITS);
  });

  it('cuts a long page title to the limit, without splitting a character', () => {
    const unused = () => assert.fail('no request');
    const company = openPopup({ url: 'https://northstar.example/', title: `${'a'.repeat(199)}\u{1F600} tail`, reply: unused });
    assert.equal(company.$('companyName').value, 'a'.repeat(199));

    const person = openPopup({
      url: 'https://www.linkedin.com/in/maya-chen',
      title: `${'F'.repeat(130)} ${'L'.repeat(130)} - ${'T'.repeat(230)} | LinkedIn`,
      reply: unused,
    });
    assert.deepEqual(
      ['firstName', 'lastName', 'title'].map((id) => person.$(id).value.length),
      [120, 120, 200],
    );
  });

  it('says in plain words that a clip the server does not accept saved nothing', async () => {
    const issues = [{ code: 'invalid_string', message: 'Invalid email', path: ['person', 'email'] }];
    const popup = openPopup({
      url: 'https://northstar.example/',
      reply: () => toolRefusal('TOOL_ERROR', JSON.stringify(issues, null, 2)),
    });
    popup.$('email').value = 'maya@northstar';
    popup.$('note').value = 'Met at the roastery.';

    assert.equal(await popup.save(), 'Nothing was saved. The CRM did not accept person email (Invalid email).');
  });

  it('keeps the button disabled while a save is running', async () => {
    let answer;
    const popup = openPopup({ url: 'https://northstar.example/', reply: () => new Promise((done) => { answer = done; }) });
    popup.$('firstName').value = 'Maya';

    const saving = popup.save();
    assert.equal(popup.$('submitBtn').disabled, true);

    answer(toolRefusal('TOOL_NOT_ALLOWED'));
    await saving;
    assert.equal(popup.$('submitBtn').disabled, false);
  });

  for (const url of ['chrome://extensions/', 'file:///tmp/notes.html', `https://northstar.example/${'a'.repeat(1000)}`]) {
    it(`sends the CRM address for a page address it cannot store: ${url.slice(0, 40)}`, async () => {
      const popup = openPopup({ url, reply: () => toolRefusal('TOOL_NOT_ALLOWED') });
      popup.$('firstName').value = 'Maya';

      await popup.save();

      assert.equal(popup.calls[0].args.source_url, 'https://app.crm.archwayai.com/');
    });
  }

  it('asks for a first name or an email before saving a contact', async () => {
    const popup = openPopup({ url: 'https://northstar.example/', reply: () => assert.fail('no request') });
    popup.$('lastName').value = 'Chen';

    assert.match(await popup.save(), /first name or an email/i);
    assert.equal(popup.calls.length, 0);
  });

  it('saves a contact known only by email', async () => {
    const popup = openPopup({
      url: 'https://northstar.example/',
      reply: (args) =>
        toolValue({
          company: null,
          person: {
            id: ID,
            first_name: 'Maya',
            last_name: 'Chen',
            custom_fields: { source_url: args.source_url, source_kind: args.source_kind },
          },
        }),
    });
    popup.$('email').value = 'maya@northstar.example';

    assert.equal(await popup.save(), `Saved contact (${ID.slice(0, 8)}).`);
    assert.equal(popup.calls[0].args.person.email, 'maya@northstar.example');
  });

  for (const [name, reply, expected] of [
    ['a key that does not name the tool', () => toolRefusal('TOOL_NOT_ALLOWED'), /does not name crm_clip_upsert.*Nothing was saved/s],
    ['a key in shadow mode', () => toolRefusal('SHADOW_MODE_ONLY'), /shadow mode.*Nothing was saved/s],
    ['a JSON-RPC error', () => json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'boom' } }), /boom/],
    ['a tool error', () => toolRefusal('TOOL_ERROR'), /refused/],
    ['a reply with no record', () => toolValue({ company: null, person: null }), /may have been saved/],
    ['a paused key', () => json({ ok: false, error: { code: 'AGENT_PAUSED', message: 'Agent is paused' } }, 403), /Agent is paused/],
    ['a lost connection', () => { throw new TypeError('fetch failed'); }, /may have been saved/],
    ['a server error', () => json({ ok: false, error: { message: 'Internal error' } }, 500), /may have been saved.*Internal error/s],
  ]) {
    it(`never reports a save on ${name}`, async () => {
      const popup = openPopup({ url: 'https://northstar.example/', reply });
      popup.$('firstName').value = 'Maya';

      const status = await popup.save();

      assert.match(status, expected);
      assert.doesNotMatch(status, /^Saved/);
      assert.equal(popup.calls.length, 1);
      assert.equal(popup.$('submitBtn').disabled, false);
    });
  }
});

it('shows the uncertain clip and requires a deliberate return before another save', async () => {
  const popup = openPopup({ url: 'https://example.test/', reply: () => json({}, 503) });
  popup.$('firstName').value = 'Alex';
  await popup.save();
  assert.equal(popup.$('clipForm').hidden, true);
  assert.match(popup.$('clipSummary').textContent, /Alex/);
  assert.match(popup.$("status").textContent, /Find the contact in CRM before saving again/);
  await popup.save();
  assert.equal(popup.calls.length, 1);
  popup.$('reviewClip').dispatch('click');
  assert.equal(popup.$('clipForm').hidden, false);
  assert.equal(popup.$('firstName').value, 'Alex');
});

it('splits a contact name without creating a company from the current site', async () => {
  const popup = openPopup({ url: 'https://directory.example', reply: () => toolValue({}) });
  popup.$('fullName').value = 'Elena de Silva';
  popup.$('fullName').dispatch('input');
  await popup.save();
  assert.equal(popup.calls[0].args.person.first_name, 'Elena');
  assert.equal(popup.calls[0].args.person.last_name, 'de Silva');
  assert.equal(popup.calls[0].args.company, undefined);
});

it('shows company-only inputs only when saving a company and summarizes only submitted fields', async () => {
  const popup = openPopup({ url:'https://example.test', title:'Company from tab', reply:() => { throw new Error('network'); } });
  assert.equal(popup.$('companyDetails').hidden, true);
  popup.$('kind').value = 'company';
  popup.$('kind').dispatch('change');
  assert.equal(popup.$('companyDetails').hidden, false);
  popup.$('companyName').value = 'Unsaved company';
  popup.$('kind').value = 'person';
  popup.$('kind').dispatch('change');
  assert.equal(popup.$('companyDetails').hidden, true);
  popup.$('email').value = 'buyer@example.test';
  await popup.save();
  assert.match(popup.$('clipSummary').textContent, /buyer@example.test/);
  assert.doesNotMatch(popup.$('clipSummary').textContent, /Unsaved company/);
  assert.equal(popup.$('currentSite').textContent, 'example.test');
  assert.equal(popup.$('clipCompany').textContent, 'Not known');
  assert.equal(popup.$('cfg').open, false);
  assert.equal(popup.calls[0].args.company, undefined);
});
