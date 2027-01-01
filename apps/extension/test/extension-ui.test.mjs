import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as extractors from '../src/extractors.js';
import * as domSnapshot from '../src/dom-snapshot.js';
import * as apiClient from '../src/api-client.js';
import { runExtensionScriptInContext } from './_mv3-vm-loader.mjs';

const PAGE_HTML = {
  popup: readFileSync(new URL('../popup.html', import.meta.url), 'utf8'),
  sidepanel: readFileSync(new URL('../sidepanel.html', import.meta.url), 'utf8'),
};
const PAGE_SCRIPT_URL = {
  popup: new URL('../popup.js', import.meta.url),
  sidepanel: new URL('../sidepanel.js', import.meta.url),
};

function element(tag = '') {
  const listeners = {};
  const classes = new Set(tag.match(/\sclass="([^"]*)"/)?.[1].split(/\s+/));
  let text = '';
  return {
    value: '',
    checked: false,
    disabled: false,
    children: [],
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle(name, on = !classes.has(name)) {
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
    },
    get textContent() {
      return [text, ...this.children.map((child) => child.textContent)].filter(Boolean).join(' ');
    },
    set textContent(value) {
      text = String(value);
      this.children.length = 0;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    setAttribute() {},
    getAttribute: () => null,
    focus() {},
    addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
    dispatch: (type) => Promise.all((listeners[type] ?? []).map((fn) => fn({ preventDefault() {} }))),
  };
}

/** Lets the page finish the requests and zero-delay timers it started. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function reply(value, status = 200) {
  return {
    ok: status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => value,
  };
}

/**
 * A CRM that stores what it is sent. `hits` answers a search by its query. `hold`
 * may delay a reply: it gets the search query, the record id or 'save'.
 */
function crm(hits, calls, hold, saveReply) {
  return async (url, init) => {
    const rpc = init.body ? JSON.parse(init.body) : null;
    if (!rpc) {
      const id = url.match(/records\/([^/]+)\/360/)?.[1];
      if (id) await hold(id);
      return id ? reply({ record: { name: `Record ${id}` }, activities: [], tasks: [] }) : reply({}, 404);
    }
    const { name, arguments: args } = rpc.params;
    calls.push({ name, args });
    await hold(name === 'crm_clip_upsert' ? 'save' : args.query);
    if (name === 'crm_clip_upsert' && saveReply) return saveReply;
    const custom_fields = { source_url: args.source_url, source_kind: args.source_kind };
    const value = name === 'crm_hybrid_search'
      ? { hits: hits(args.query) }
      : {
          company: args.company && {
            id: 'saved-company',
            name: args.company.name,
            domain_norm: args.company.domain ?? null,
            industry: args.company.industry,
            custom_fields,
          },
          person: args.person && { id: 'saved-person', ...args.person, custom_fields },
          note: args.note ? { id: 'saved-note' } : null,
        };
    return reply({ jsonrpc: '2.0', id: 1, result: { structuredContent: value } });
  };
}

/** Runs one extension page script against its own markup and a stubbed `chrome`. */
async function open(
  page,
  { url, title = '', hits = () => [], hold = () => {}, saveReply, baseUrl = 'https://crm.example.com', executeScript = undefined },
) {
  const elements = new Map(
    [...PAGE_HTML[page].matchAll(/<[a-z][a-z0-9]*\b[^>]*\sid="([^"]+)"[^>]*>/g)].map(([tag, id]) => [id, element(tag)]),
  );
  const $ = (id) => elements.get(id) ?? null;
  const doc = { getElementById: $, querySelectorAll: () => [], createElement: () => element(), body: element() };
  doc.activeElement = doc.body;
  for (const el of elements.values()) {
    el.focus = () => { doc.activeElement = el; };
  }
  const calls = [];
  const scriptCalls = [];
  const browser = { tab: url ? { id: 101, url, title, windowId: 1 } : undefined, onMessage: () => {} };
  const fetch = crm(hits, calls, hold, saveReply);
  class Client extends apiClient.ArchwayCrmExtensionClient {
    constructor(options) {
      super({ ...options, fetch });
    }
  }
  const config = { baseUrl, bearerToken: 'fake_test_key' };
  const scripting = executeScript
    ? {
        executeScript: async (details) => {
          scriptCalls.push(details);
          return executeScript(details);
        },
      }
    : undefined;
  runExtensionScriptInContext(
    PAGE_SCRIPT_URL[page],
    {
      ...extractors,
      ...domSnapshot,
      ...apiClient,
      ArchwayCrmExtensionClient: Client,
      URL,
      setTimeout,
      clearTimeout,
      document: doc,
      chrome: {
        storage: { local: { get: async () => ({ archwayCrmConfig: config }), set: async () => {} } },
        tabs: { query: async () => (browser.tab ? [browser.tab] : []) },
        ...(scripting ? { scripting } : {}),
        runtime: {
          onMessage: { addListener: (fn) => (browser.onMessage = fn) },
          sendMessage: async () => {},
        },
      },
    },
    { stripImports: true },
  );
  await settle();
  const saves = () => calls.filter((call) => call.name === 'crm_clip_upsert').map((call) => call.args);
  const click = async (id, type = 'click') => {
    await $(id).dispatch(type);
    await settle();
  };
  const goTo = async (next, nextTitle = '') => {
    browser.tab = { id: 101, url: next, title: nextTitle, windowId: 1 };
    browser.onMessage({ type: 'ARCHWAY_TAB_CHANGED' });
    await settle();
  };
  return { $, calls, scriptCalls, saves, click, goTo, browser, doc, shown: (id) => !$(id).classList.contains('hidden') };
}

/** Delays the reply for `key` until the test lets it go or fails it. */
function gate(key) {
  const held = {};
  const reply = new Promise((resolve, reject) => Object.assign(held, { release: resolve, fail: reject }));
  held.hold = (asked) => (asked === key ? reply : undefined);
  return held;
}

const ALPHA = { url: 'https://directory.example/organization/alpha', title: 'Alpha Foods - Directory' };

describe('popup company domain on a plain web page', () => {
  const save = (popup) => popup.click('clipper-form', 'submit');

  it('names only the records the form would submit, including an accepted host', async () => {
    const popup = await open('popup', ALPHA);
    const button = popup.$('save-clip-btn');
    assert.equal(button.textContent, 'Save record');
    popup.$('person-email').value = 'customer@example.test';
    await popup.click('person-email', 'input');
    assert.equal(button.textContent, 'Save contact');
    await popup.click('use-host-btn');
    assert.equal(button.textContent, 'Save contact and company');
    popup.$('person-email').value = '';
    await popup.click('person-email', 'input');
    assert.equal(button.textContent, 'Save company');
    assert.equal(popup.saves().length, 0);
    await popup.click('refresh-detect-btn');
    assert.equal(button.textContent, 'Save record');
  });

  it('reports the returned records and missing fields without taking focus from a new edit', async () => {
    const pending = gate('save');
    const popup = await open('popup', { ...ALPHA, hold: pending.hold });
    popup.$('company-name').value = 'Example';
    popup.$('company-linkedin').value = 'https://www.linkedin.com/company/example';
    popup.$('person-first-name').value = 'Maya';
    popup.$('save-clip-btn').focus();
    const saving = popup.$('clipper-form').dispatch('submit');
    popup.$('person-first-name').focus();
    popup.$('person-first-name').value = '';
    await popup.click('person-first-name', 'input');
    assert.equal(popup.$('save-clip-btn').textContent, 'Saving…');
    pending.release();
    await saving;
    assert.equal(popup.doc.activeElement, popup.$('person-first-name'));
    assert.equal(popup.$('save-clip-btn').textContent, 'Save company');
    assert.match(popup.$('submit-status').textContent, /^Saved contact and company\. Some details were not stored\./);
    assert.match(popup.$('submit-status').textContent, /Not stored: company LinkedIn URL/);
    assert.equal(popup.saves().length, 1);
  });

  it('warns on a lost reply without a second request or a stale saved link', async () => {
    const pending = gate('save');
    const popup = await open('popup', { ...ALPHA, baseUrl: apiClient.DEFAULT_BASE_URL, hold: pending.hold });
    popup.$('company-name').value = 'Example';
    popup.$('save-clip-btn').focus();
    const saving = popup.$('clipper-form').dispatch('submit');
    popup.doc.activeElement = popup.doc.body;
    pending.fail(new Error('Reply lost'));
    await saving;
    assert.equal(popup.doc.activeElement, popup.$('submit-status'));
    assert.match(popup.$('submit-status').textContent, /^Save is unconfirmed\. .*Check in the CRM before saving again\./);
    assert.equal(popup.shown('saved-record'), false);
    assert.equal(popup.saves().length, 1);
    assert.equal(popup.$('save-clip-btn').disabled, false);
    assert.equal(popup.$('save-clip-btn').textContent, 'Save company');
  });

  it('keeps the captured contact and restores the save action after submission', async () => {
    const popup = await open('popup', ALPHA);
    popup.$('person-email').value = 'elena@example.test';
    popup.$('person-first-name').value = 'Elena';
    await save(popup);
    assert.equal(popup.saves().length, 1);
    assert.equal(popup.$('person-email').value, 'elena@example.test');
    assert.equal(popup.$('person-first-name').value, 'Elena');
    assert.equal(popup.$('save-clip-btn').textContent, 'Save contact');
    assert.match(popup.$('submit-status').textContent, /^Saved contact /);
  });

  it('links the returned company on the hosted CRM without redirecting custom installations', async () => {
    const hosted = await open('popup', { ...ALPHA, baseUrl: apiClient.DEFAULT_BASE_URL });
    hosted.$('company-name').value = 'Example';
    hosted.$('save-clip-btn').focus();
    await save(hosted);
    assert.equal(hosted.doc.activeElement, hosted.$('submit-status'));
    assert.equal(hosted.$('save-clip-btn').textContent, 'Save company');
    assert.match(hosted.$('submit-status').textContent, /^Saved company /);
    assert.equal(hosted.$('saved-record').href, 'https://app.crm.archwayai.com/records/company/saved-company');
    const custom = await open('popup', ALPHA);
    custom.$('company-name').value = 'Example';
    await save(custom);
    assert.equal(custom.shown('saved-record'), false);
  });

  it('offers the page host and stores no domain unless the person takes it', async () => {
    const popup = await open('popup', ALPHA);

    assert.equal(popup.$('company-domain').value, '');
    assert.equal(popup.shown('company-host-offer'), true);
    assert.equal(popup.$('use-host-btn').textContent, 'Use directory.example');
    popup.$('company-name').value = 'Alpha Foods';
    await save(popup);
    assert.equal(popup.saves()[0].company.domain, undefined);
    assert.match(popup.$('submit-status').textContent, /No domain was stored\./);
  });

  it('sends the host as the domain once the person takes it', async () => {
    const popup = await open('popup', { url: 'https://www.acme.com/about', title: 'Acme' });

    await popup.click('use-host-btn');
    assert.equal(popup.$('company-domain').value, 'acme.com');
    await save(popup);
    assert.equal(popup.saves()[0].company.domain, 'acme.com');
    assert.doesNotMatch(popup.$('submit-status').textContent, /No domain was stored/);
  });

  const COMPANY_FIELDS = ['company-name', 'company-domain', 'company-industry', 'company-linkedin'];
  const filled = (popup) => COMPANY_FIELDS.map((id) => popup.$(id).value);
  it('selects a source tab without losing the saved source address', async () => {
    const popup = await open('popup', ALPHA);
    await popup.click('source-gmail');
    assert.equal(popup.$('origin-bucket-group').value, 'gmail_thread');
    await popup.click('source-web');
    assert.equal(popup.$('origin-bucket-group').value, 'website_intent');
  });

  it('keeps edited names and the selected source together', async () => {
    const popup = await open('popup', ALPHA);
    popup.$('person-first-name').value = 'Maya';
    popup.$('person-last-name').value = 'Patel Lee';
    popup.$('origin-bucket-group').value = 'linkedin_dm';
    await popup.$('origin-bucket-group').dispatch('change');
    await save(popup);
    const saved = popup.saves()[0];
    assert.equal(saved.person.full_name, 'Maya Patel Lee');
    assert.equal(saved.person.last_name, 'Patel Lee');
    assert.equal(saved.origin_bucket, 'linkedin_dm');
  });

  it('uses the corrected source address and refuses non-web links', async () => {
    const popup = await open('popup', ALPHA);
    popup.$('person-first-name').value = 'Maya';
    popup.$('source-address').value = 'file:///private';
    await save(popup);
    assert.equal(popup.saves().length, 0);
    popup.$('source-address').value = 'https://acme.example/team';
    await save(popup);
    assert.equal(popup.saves()[0].source_url, 'https://acme.example/team');
  });

  const PERSON = { 'person-first-name': 'Maya', 'person-last-name': 'Patel', 'person-email': 'maya@acme.example' };

  it('fills no company field from the page and keeps the page title in the note', async () => {
    const popup = await open('popup', { url: 'https://www.acme.example/team', title: 'Team - Acme Robotics' });

    assert.deepEqual(filled(popup), ['', '', '', '']);
    Object.entries(PERSON).forEach(([id, value]) => (popup.$(id).value = value));
    await save(popup);
    assert.equal(popup.saves()[0].company, undefined);
    assert.equal(popup.saves()[0].note, 'Team - Acme Robotics');
    assert.doesNotMatch(popup.$('submit-status').textContent, /domain/);
  });

  it('saves nothing when the person neither took the offer nor typed', async () => {
    const popup = await open('popup', ALPHA);

    await save(popup);
    assert.deepEqual(popup.saves(), []);
    assert.match(popup.$('submit-status').textContent, /Nothing to clip yet/);
  });

  it('names the company from the host when the person takes it, unless a name is typed', async () => {
    const tab = { url: 'https://www.acme.com/about', title: 'About us' };
    const empty = await open('popup', tab);
    await empty.click('use-host-btn');
    assert.equal(empty.$('company-name').value, 'Acme');

    const typed = await open('popup', tab);
    typed.$('company-name').value = 'Acme Robotics';
    await typed.click('use-host-btn');
    assert.equal(typed.$('company-name').value, 'Acme Robotics');
  });

  for (const field of ['company-industry', 'company-linkedin']) {
    it(`does not drop a typed ${field} that has no company to go with`, async () => {
      const popup = await open('popup', ALPHA);

      Object.entries(PERSON).forEach(([id, value]) => (popup.$(id).value = value));
      popup.$(field).value = field === 'company-industry' ? 'Food' : 'https://www.linkedin.com/company/alpha';
      await save(popup);
      assert.deepEqual(popup.saves(), []);
      assert.match(popup.$('submit-status').textContent, /^Nothing was saved Enter the company name or domain/);
    });
  }

  it('fills no company field on a shared host', async () => {
    const popup = await open('popup', { url: 'https://www.youtube.com/@delta', title: 'Delta Dairy - YouTube' });

    assert.deepEqual(filled(popup), ['', '', '', '']);
  });

  it('empties the company fields when a re-scan finds a plain web page', async () => {
    const popup = await open('popup', { url: 'https://www.linkedin.com/company/acme', title: 'Acme | LinkedIn' });
    assert.equal(popup.$('company-name').value, 'Acme');

    popup.browser.tab = { ...ALPHA, windowId: 1 };
    await popup.click('refresh-detect-btn');
    assert.deepEqual(filled(popup), ['', '', '', '']);
  });

  it('offers the host of the page in front after a re-scan', async () => {
    const popup = await open('popup', ALPHA);

    popup.browser.tab = { url: 'https://acme.com/', title: 'Acme', windowId: 1 };
    await popup.click('refresh-detect-btn');
    await popup.click('use-host-btn');
    assert.equal(popup.$('company-domain').value, 'acme.com');
  });

  for (const [name, tab] of [
    ['a LinkedIn page', { url: 'https://uk.linkedin.com/company/acme', title: 'Acme | LinkedIn' }],
    ['a shared host', { url: 'https://github.com/acme', title: 'Acme' }],
    ['no web page', {}],
  ]) {
    it(`offers no host on ${name}`, async () => {
      const popup = await open('popup', tab);
      assert.equal(popup.shown('company-host-offer'), false);
    });
  }

  it('calls a match on the host only possible until the person takes the host', async () => {
    const hits = () => [{ object_slug: 'company', record_id: 'other', title: 'Beta Banking' }];
    const popup = await open('popup', { ...ALPHA, hits });

    assert.equal(popup.calls[0].args.query, 'directory.example');
    assert.match(popup.$('duplicate-banner').textContent, /Possible match for directory\.example\. It may be another company\./);
    await popup.click('use-host-btn');
    assert.match(popup.$('duplicate-banner').textContent, /A matching email or domain is updated\./);
  });

  it('searches the host when the form holds nothing to search', async () => {
    const popup = await open('popup', ALPHA);

    assert.deepEqual(popup.calls.map((call) => call.args.query), ['directory.example']);
  });

  it('searches a name the person typed instead of the host', async () => {
    const popup = await open('popup', ALPHA);

    popup.$('company-name').value = 'Alpha Foods';
    await popup.$('company-name').dispatch('input');
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(popup.calls.at(-1).args.query, 'Alpha Foods');
  });

  for (const [name, end] of [['finds a record', 'release'], ['fails', 'fail']]) {
    it(`ignores a lookup that ${name} after a newer one answered`, async () => {
      const late = gate('directory.example');
      const hits = (query) => (query === 'directory.example' ? [{ object_slug: 'company', title: 'Beta Banking' }] : []);
      const popup = await open('popup', { ...ALPHA, hits, hold: late.hold });

      popup.$('company-name').value = 'Alpha Foods';
      await popup.$('company-name').dispatch('input');
      await new Promise((resolve) => setTimeout(resolve, 450));
      late[end](new Error('offline'));
      await settle();
      assert.match(popup.$('duplicate-banner').textContent, /^No duplicate found/);
    });
  }

  it('does not put a match by a typed email down to the host', async () => {
    const hits = () => [{ object_slug: 'person', record_id: 'other', title: 'Sam' }];
    const popup = await open('popup', { ...ALPHA, hits });

    popup.$('person-email').value = 'sam@beta.example';
    await popup.$('person-email').dispatch('input');
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(popup.calls.at(-1).args.query, 'sam@beta.example');
    assert.match(popup.$('duplicate-banner').textContent, /A matching email or domain is updated\./);
  });
});

describe('popup typed domain and email', () => {
  for (const [field, value, message] of [
    ['company-domain', 'acme', 'Domain "acme" is not accepted'],
    ['company-domain', 'gmail.com', 'Domain "gmail.com" is not accepted'],
    ['person-email', 'maya@acme', 'Email "maya@acme" is not valid'],
  ]) {
    it(`says so and saves nothing for ${value}`, async () => {
      const popup = await open('popup', ALPHA);

      popup.$(field).value = value;
      await popup.click('clipper-form', 'submit');
      assert.deepEqual(popup.saves(), []);
      assert.ok(popup.$('submit-status').textContent.startsWith(`Nothing was saved ${message}`));
    });
  }
});

describe('sidebar save of a plain web page', () => {
  const host = () => [{ object_slug: 'company', record_id: 'other' }];

  async function take(sidebar) {
    sidebar.$('sp-use-host').checked = true;
    await sidebar.click('sp-quick-clip-btn');
  }

  it('warns after a lost quick clip reply without retrying or opening a record', async () => {
    const sidebar = await open('sidepanel', {
      ...ALPHA,
      hold: (key) => {
        if (key === 'save') throw new Error('Reply lost');
      },
    });

    await sidebar.click('sp-quick-clip-btn');
    const status = sidebar.$('sp-clip-status');
    assert.equal(sidebar.shown('sp-clip-status'), true);
    assert.match(status.textContent, /^Save is unconfirmed\. This may have been saved\. Check in the CRM before saving again\. Reply lost$/);
    assert.ok(status.classList.contains('is-warn'));
    assert.ok(!status.classList.contains('is-error'));
    assert.equal(sidebar.saves().length, 1);
    assert.equal(sidebar.shown('sp-record-body'), false);
    assert.equal(sidebar.$('sp-quick-clip-btn').disabled, false);
  });

  it('keeps a definite quick clip refusal separate from an unconfirmed save', async () => {
    const sidebar = await open('sidepanel', {
      ...ALPHA,
      saveReply: reply({ result: { isError: true, content: [{ text: JSON.stringify({ code: 'SHADOW_MODE_ONLY' }) }] } }),
    });

    await sidebar.click('sp-quick-clip-btn');
    const status = sidebar.$('sp-clip-status');
    assert.match(status.textContent, /^Quick clip failed .*shadow mode.*Nothing was saved\.$/);
    assert.ok(status.classList.contains('is-error'));
    assert.ok(!status.classList.contains('is-warn'));
    assert.equal(sidebar.saves().length, 1);
    assert.equal(sidebar.$('sp-quick-clip-btn').disabled, false);
  });

  it('offers the page host unchecked and stores no domain unless it is checked', async () => {
    const sidebar = await open('sidepanel', ALPHA);

    assert.equal(sidebar.shown('sp-host-offer'), true);
    assert.equal(sidebar.$('sp-use-host-label').textContent, 'Use directory.example');
    assert.equal(sidebar.$('sp-use-host').checked, false);
    await sidebar.click('sp-quick-clip-btn');
    assert.equal(sidebar.saves()[0].company.domain, undefined);
    assert.match(sidebar.$('sp-clip-status').textContent, /No domain was stored\./);
  });

  it('takes the domain and the company name from the host when it is checked', async () => {
    const sidebar = await open('sidepanel', { url: 'https://www.acme.com/team', title: 'Team - Acme Robotics' });

    await take(sidebar);
    assert.equal(sidebar.saves()[0].company.domain, 'acme.com');
    assert.equal(sidebar.saves()[0].company.name, 'Acme');
  });

  it('forgets the choice when the tab changes', async () => {
    const sidebar = await open('sidepanel', ALPHA);

    sidebar.$('sp-use-host').checked = true;
    await sidebar.goTo('https://acme.com/', 'Acme');
    assert.equal(sidebar.$('sp-use-host').checked, false);
    assert.equal(sidebar.$('sp-use-host-label').textContent, 'Use acme.com');
  });

  it('names the company from the page title, so two pages of one site differ', async () => {
    const names = [];
    for (const title of ['Directory | Alpha Foods', 'Directory | Beta Banking']) {
      const sidebar = await open('sidepanel', { ...ALPHA, title });
      await sidebar.click('sp-quick-clip-btn');
      names.push(sidebar.saves()[0].company.name);
    }
    assert.deepEqual(names, ['Directory | Alpha Foods', 'Directory | Beta Banking']);
  });

  it('names the company from the host when the page has no title', async () => {
    const sidebar = await open('sidepanel', { url: 'https://www.acme.com/about' });

    await sidebar.click('sp-quick-clip-btn');
    assert.equal(sidebar.saves()[0].company.name, 'Acme');
  });

  it('sends a company only, never a person, whether or not the host is taken', async () => {
    const tab = { url: 'https://www.acme.com/people/maya?email=maya@acme.com', title: 'Maya Patel <maya@acme.com>' };
    for (const checked of [false, true]) {
      const sidebar = await open('sidepanel', tab);
      sidebar.$('sp-use-host').checked = checked;
      await sidebar.click('sp-quick-clip-btn');
      assert.equal(sidebar.saves()[0].person, undefined);
      assert.equal(sidebar.saves()[0].company.domain, checked ? 'acme.com' : undefined);
    }
  });

  it('offers no host on a LinkedIn page', async () => {
    const sidebar = await open('sidepanel', { url: 'https://uk.linkedin.com/company/acme', title: 'Acme | LinkedIn' });

    assert.equal(sidebar.shown('sp-host-offer'), false);
  });

  it('switches mailbox panels without hiding uncertainty or discarding the unsent note', async () => {
    const sidebar = await open('sidepanel', { ...ALPHA, hits: host });
    sidebar.$('sp-note-summary').value = 'Call next week';
    assert.equal(sidebar.shown('sp-ask-card'), false);
    assert.equal(sidebar.$('sp-record-counts').textContent, 'Related deals · Not known · 0 open tasks');
    await sidebar.click('sp-open-assistant');
    assert.equal(sidebar.shown('sp-ask-card'), true);
    assert.equal(sidebar.shown('sp-contact-panel'), false);
    assert.equal(sidebar.$('sp-ask-target').textContent, 'Looking at ' + sidebar.$('sp-note-target').textContent);
    assert.match(sidebar.$('sp-ask-target').textContent, /possible match/);
    assert.equal(sidebar.$('sp-ask-company').textContent, 'Record other');
    await sidebar.click('sp-back-contact');
    assert.equal(sidebar.shown('sp-contact-panel'), true);
    assert.equal(sidebar.$('sp-note-summary').value, 'Call next week');
  });

  it('labels a record found by the host as a possible match and still offers the save', async () => {
    const sidebar = await open('sidepanel', { ...ALPHA, hits: host });

    assert.equal(sidebar.shown('sp-record-body'), true);
    assert.match(sidebar.$('sp-record-status').textContent, /Possible match for directory\.example.*another company/);
    assert.equal(sidebar.shown('sp-record-status'), true);
    assert.equal(sidebar.shown('sp-unmatched-actions'), true);
    assert.match(sidebar.$('sp-note-target').textContent, /\(possible match\)$/);
  });

  it('does not search by the title of a page on a shared host', async () => {
    for (const tab of [
      { url: 'https://www.youtube.com/@delta', title: 'Delta Dairy - YouTube' },
      { url: 'https://www.linkedin.com/feed/', title: 'Feed | LinkedIn' },
    ]) {
      const sidebar = await open('sidepanel', { ...ALPHA, hits: host });
      await sidebar.goTo(tab.url, tab.title);

      assert.deepEqual(sidebar.calls.map((call) => call.args.query), ['directory.example']);
      assert.equal(sidebar.shown('sp-record-body'), false);
      assert.equal(sidebar.$('sp-lookup-input').value, '');
      assert.match(sidebar.$('sp-record-status').textContent, /^No automatic lookup here/);
      assert.equal(sidebar.shown('sp-unmatched-actions'), true);
      assert.equal(sidebar.$('sp-note-target').textContent, 'No record selected');
    }
  });

  it('does not label a record found by a name the person looked up', async () => {
    const sidebar = await open('sidepanel', { ...ALPHA, hits: host });

    sidebar.$('sp-lookup-input').value = 'Beta Banking';
    await sidebar.click('sp-lookup-form', 'submit');
    assert.equal(sidebar.shown('sp-record-status'), false);
    assert.equal(sidebar.shown('sp-unmatched-actions'), false);
    assert.doesNotMatch(sidebar.$('sp-note-target').textContent, /possible/);
  });

  it('keeps showing the page in front when the tab changes during a save', async () => {
    const save = gate('save');
    const sidebar = await open('sidepanel', { ...ALPHA, hold: save.hold });

    await sidebar.click('sp-quick-clip-btn');
    await sidebar.goTo('https://acme.com/', 'Acme');
    save.release();
    await settle();
    assert.equal(sidebar.shown('sp-record-body'), false);
    assert.match(sidebar.$('sp-clip-status').textContent, /Saved to Archway CRM/);
  });

  const ACME = 'https://acme.com/';
  const acmeRecord = (query) => (query === 'acme.com' ? [{ object_slug: 'company', record_id: 'acme' }] : []);

  for (const [name, end] of [['finds nothing', 'release'], ['fails', 'fail']]) {
    it(`ignores a late lookup for the page before that ${name}`, async () => {
      const late = gate('directory.example');
      const sidebar = await open('sidepanel', { ...ALPHA, hits: acmeRecord, hold: late.hold });

      await sidebar.goTo(ACME, 'Acme');
      late[end](new Error('offline'));
      await settle();
      assert.equal(sidebar.shown('sp-record-body'), true);
      assert.equal(sidebar.$('sp-record-name').textContent, 'Record acme');
    });
  }

  it('keeps the saved record when a lookup started before the save answers after it', async () => {
    const late = gate('directory.example');
    const sidebar = await open('sidepanel', { ...ALPHA, hits: host, hold: late.hold });

    await sidebar.click('sp-quick-clip-btn');
    late.release();
    await settle();
    assert.equal(sidebar.$('sp-record-name').textContent, 'Record saved-company');
    assert.doesNotMatch(sidebar.$('sp-note-target').textContent, /possible/);
  });

  it('ignores a record that arrives after the tab changed', async () => {
    const late = gate('other');
    const sidebar = await open('sidepanel', { ...ALPHA, hits: (query) => (query === 'acme.com' ? [] : host()), hold: late.hold });

    await sidebar.goTo(ACME, 'Acme');
    late.release();
    await settle();
    assert.equal(sidebar.shown('sp-record-body'), false);
    assert.equal(sidebar.$('sp-note-target').textContent, 'No record selected');
  });

  it('ignores the saved record when it arrives after the tab changed', async () => {
    const late = gate('saved-company');
    const sidebar = await open('sidepanel', { ...ALPHA, hold: late.hold });

    await sidebar.click('sp-quick-clip-btn');
    await sidebar.goTo(ACME, 'Acme');
    late.release();
    await settle();
    assert.equal(sidebar.shown('sp-record-body'), false);
    assert.equal(sidebar.$('sp-note-target').textContent, 'No record selected');
  });

  it('shows the record it saved, not another one found by the host', async () => {
    const sidebar = await open('sidepanel', { ...ALPHA, hits: host });

    await sidebar.click('sp-quick-clip-btn');
    assert.equal(sidebar.$('sp-record-name').textContent, 'Record saved-company');
    assert.doesNotMatch(sidebar.$('sp-note-target').textContent, /possible/);
  });
});

describe('MV3 scripting DOM extraction in popup, sidepanel, and background', () => {
  it('popup executes chrome.scripting.executeScript and populates LinkedIn DOM fields', async () => {
    const url = 'https://www.linkedin.com/in/maya-patel/';
    const popup = await open('popup', {
      url,
      title: 'LinkedIn',
      executeScript: async () => [
        {
          result: {
            title: 'Maya Patel | LinkedIn',
            url,
            selectors: {
              'h1.text-heading-xlarge': { text: 'Maya Patel', attrs: {} },
              '.text-body-medium.break-words': { text: 'VP Engineering at Acme Robotics', attrs: {} },
              'button[aria-label^="Current company:"]': {
                text: '',
                attrs: { 'aria-label': 'Current company: Acme Robotics' },
              },
              'a[href*="/company/"]': {
                text: 'Acme Robotics',
                attrs: { href: '/company/acme-robotics/' },
              },
              '.pv-about-section': { text: 'Building warehouse robots.', attrs: {} },
            },
            multiSelectors: {
              'a[href^="mailto:"]': [{ text: 'maya@acmerobotics.io', attrs: { href: 'mailto:maya@acmerobotics.io' } }],
            },
          },
        },
      ],
    });

    assert.equal(popup.scriptCalls.length, 1);
    assert.equal(popup.scriptCalls[0].target.tabId, 101);
    assert.equal(popup.$('person-first-name').value, 'Maya');
    assert.equal(popup.$('person-last-name').value, 'Patel');
    assert.equal(popup.$('person-email').value, 'maya@acmerobotics.io');
    assert.equal(popup.$('person-title').value, 'VP Engineering at Acme Robotics');
    assert.equal(popup.$('company-name').value, 'Acme Robotics');
    assert.equal(popup.$('company-domain').value, 'acmerobotics.io');
    assert.match(popup.$('clip-note').value, /warehouse robots/);
  });

  it('popup leaves source address empty on chrome:// tabs and disables save while in-flight', async () => {
    const restricted = await open('popup', { url: 'chrome://extensions/', title: 'Extensions' });
    assert.equal(restricted.$('source-address').value, '');

    const inFlight = gate('save');
    const popup = await open('popup', { ...ALPHA, hold: inFlight.hold });
    popup.$('person-first-name').value = 'Maya';
    const saving = popup.$('clipper-form').dispatch('submit');
    assert.equal(popup.$('save-clip-btn').disabled, true);
    inFlight.release();
    await saving;
    assert.equal(popup.$('save-clip-btn').disabled, false);
  });

  it('sidepanel extracts Gmail sender email via chrome.scripting.executeScript for lookup', async () => {
    const url = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzThread1';
    const sidebar = await open('sidepanel', {
      url,
      title: 'Renewal - Gmail',
      executeScript: async () => [
        {
          result: {
            title: 'Renewal - Gmail',
            url,
            selectors: {
              'h2.hP': { text: 'Q4 Contract Terms', attrs: {} },
              '.a3s.aiL': { text: 'Please send updated quote.', attrs: {} },
            },
            multiSelectors: {
              'span.gD[email]': [
                { text: 'Elena Vasquez', attrs: { email: 'elena@helix-bio.com', name: 'Elena Vasquez' } },
              ],
            },
          },
        },
      ],
    });

    assert.equal(sidebar.scriptCalls.length, 1);
    assert.equal(sidebar.$('sp-lookup-input').value, 'elena@helix-bio.com');
    assert.equal(sidebar.calls[0].args.query, 'elena@helix-bio.com');
  });

  it('background service worker handles ARCHWAY_GET_ACTIVE_CONTEXT with scripting snapshot', async () => {
    let listener;
    const bgScriptCalls = [];
    const url = 'https://www.linkedin.com/company/northstar-ai/';
    runExtensionScriptInContext(
      new URL('../background.js', import.meta.url),
      {
        ...extractors,
        ...domSnapshot,
        ...apiClient,
        URL,
        chrome: {
          storage: { local: { get: async () => ({}), set: async () => {} } },
          tabs: {
            query: async () => [{ id: 55, windowId: 2, title: 'Northstar AI | LinkedIn', url }],
          },
          scripting: {
            executeScript: async (details) => {
              bgScriptCalls.push(details);
              return [
                {
                  result: {
                    title: 'Northstar AI | LinkedIn',
                    url,
                    selectors: {
                      'h1.org-top-card-summary__title': { text: 'Northstar AI', attrs: {} },
                      '[data-test-id="about-us__industry"]': { text: 'Logistics', attrs: {} },
                    },
                    multiSelectors: {
                      'a[data-test-id="about-us__website"]': [
                        { text: 'northstar.ai', attrs: { href: 'https://www.northstar.ai' } },
                      ],
                    },
                  },
                },
              ];
            },
          },
          runtime: {
            onMessage: { addListener: (fn) => (listener = fn) },
          },
        },
      },
      { stripImports: true },
    );

    const response = await new Promise((resolve) => {
      listener({ type: 'ARCHWAY_GET_ACTIVE_CONTEXT' }, {}, resolve);
    });
    assert.equal(bgScriptCalls.length, 1);
    assert.equal(response.ok, true);
    assert.equal(response.context.source_kind, 'linkedin_company');
    assert.equal(response.context.company.domain, 'northstar.ai');
    assert.equal(response.context.company.industry, 'Logistics');
  });
});
