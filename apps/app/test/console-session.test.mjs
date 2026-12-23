import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CONSOLE_FRAME_SCHEMA,
  fetchConsoleFrame,
  normalizeConsoleFrame,
} from '../src/lib/console-session.ts';

function sampleFramePayload(overrides = {}) {
  return {
    schema: CONSOLE_FRAME_SCHEMA,
    org: { id: 'org_acme', name: 'Acme Corp', role: 'admin' },
    otherOrgs: [],
    apps: [
      {
        slug: 'flows',
        name: 'Flows',
        url: 'https://flows.archwayai.com',
        group: 'run',
        storeIds: [],
      },
    ],
    stores: [],
    attention: { total: 2, byApp: { crm: 2 }, incomplete: [] },
    links: {
      home: '/',
      stores: '/stores',
      people: '/people',
      attention: '/attention',
      orgSettings: '/settings',
      mySettings: '/settings/profile',
    },
    ...overrides,
  };
}

const sampleCfg = {
  consoleUrl: 'https://console.archwayai.com/',
  clientId: 'crm-studio',
  resourceUri: 'https://api.crm.archwayai.com',
  redirectUri: 'https://crm.archwayai.com/api/auth/callback',
  jwksUri: 'https://console.archwayai.com/api/auth/jwks',
  cookieKeys: [Buffer.alloc(32, 7).toString('base64')],
  allowLoopbackHttp: false,
};

describe('console-session frame link resolution and org binding', () => {
  it('prefixes canonical consoleUrl onto relative frame.links without trailing double slashes', () => {
    const normalized = normalizeConsoleFrame(sampleFramePayload(), 'https://console.archwayai.com///', {
      expectedOrgId: 'org_acme',
    });

    assert.ok(normalized);
    assert.equal(normalized.links.home, 'https://console.archwayai.com/');
    assert.equal(normalized.links.stores, 'https://console.archwayai.com/stores');
    assert.equal(normalized.links.people, 'https://console.archwayai.com/people');
    assert.equal(normalized.links.attention, 'https://console.archwayai.com/attention');
    assert.equal(normalized.links.orgSettings, 'https://console.archwayai.com/settings');
    assert.equal(normalized.links.mySettings, 'https://console.archwayai.com/settings/profile');
    assert.equal(normalized.links.stores.startsWith('/'), false);
  });

  it('preserves null nullable links (people, orgSettings) and already-absolute same-origin links', () => {
    const normalized = normalizeConsoleFrame(
      sampleFramePayload({
        links: {
          home: 'https://console.archwayai.com/',
          stores: 'https://console.archwayai.com/stores?tab=active',
          people: null,
          attention: '/attention',
          orgSettings: null,
          mySettings: 'https://console.archwayai.com/settings/profile',
        },
      }),
      'https://console.archwayai.com',
      { expectedOrgId: 'org_acme' },
    );

    assert.ok(normalized);
    assert.equal(normalized.links.home, 'https://console.archwayai.com/');
    assert.equal(normalized.links.stores, 'https://console.archwayai.com/stores?tab=active');
    assert.equal(normalized.links.people, null);
    assert.equal(normalized.links.attention, 'https://console.archwayai.com/attention');
    assert.equal(normalized.links.orgSettings, null);
    assert.equal(normalized.links.mySettings, 'https://console.archwayai.com/settings/profile');
  });

  it('refuses external origins, protocol-relative URLs, javascript URLs, and scheme downgrades fail-closed', () => {
    for (const badLink of [
      'https://evil.example/stores',
      '//evil.example/stores',
      'javascript:alert(1)',
      'http://console.archwayai.com/stores',
      '/\\evil.example/stores',
      'stores',
    ]) {
      const out = normalizeConsoleFrame(
        sampleFramePayload({
          links: {
            home: '/',
            stores: badLink,
            people: null,
            attention: '/attention',
            orgSettings: null,
            mySettings: '/settings/profile',
          },
        }),
        'https://console.archwayai.com',
        { expectedOrgId: 'org_acme' },
      );
      assert.equal(out, null, `expected bad link "${badLink}" to fail closed`);
    }
  });

  it('fails closed when frame.org.id does not match expectedOrgId', async () => {
    const mismatch = normalizeConsoleFrame(sampleFramePayload(), 'https://console.archwayai.com', {
      expectedOrgId: 'org_different',
    });
    assert.equal(mismatch, null);

    let calledUrl = '';
    const fetchedMismatch = await fetchConsoleFrame(sampleCfg, 'tok_abc', 'org_different', {
      fetch: async (url) => {
        calledUrl = String(url);
        return new Response(JSON.stringify(sampleFramePayload()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.equal(calledUrl, 'https://console.archwayai.com/api/apps/v1/frame');
    assert.equal(fetchedMismatch, null);

    const fetchedMatch = await fetchConsoleFrame(sampleCfg, 'tok_abc', 'org_acme', {
      fetch: async () =>
        new Response(JSON.stringify(sampleFramePayload()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    assert.ok(fetchedMatch);
    assert.equal(fetchedMatch.org.id, 'org_acme');
    assert.equal(fetchedMatch.links.stores, 'https://console.archwayai.com/stores');
  });
});
