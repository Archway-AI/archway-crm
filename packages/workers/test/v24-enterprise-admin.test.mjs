import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyScimPatchOperations,
  CRM_CONNECTOR_CATALOG,
  evaluateTerritoryRules,
  formatScimGroupResource,
  formatScimListResponse,
  formatScimUserResource,
  validateSsoProviderUrls,
} from '../dist/enterprise-admin.js';

describe('v2.4 enterprise admin: territories, SCIM 2.0, SSO, and connector catalog', () => {
  it('matches territory rules by priority and advances round-robin cursor cleanly', () => {
    const rules = [
      {
        id: 'r-2',
        slug: 'fallback-midmarket',
        name: 'Fallback Mid-Market',
        priority: 200,
        enabled: true,
        object_slug: 'company',
        conditions: { min_arr_cents: 100_000 },
        assign_team_id: 'team-mm',
        assign_owner_id: null,
        round_robin_actors: ['rep_a', 'rep_b', 'rep_c'],
        round_robin_cursor: 1,
        updated_by: 'admin',
        updated_at: '2026-12-24T00:00:00Z',
      },
      {
        id: 'r-1',
        slug: 'emea-healthcare',
        name: 'EMEA Healthcare Enterprise',
        priority: 50,
        enabled: true,
        object_slug: 'company',
        conditions: {
          industries: ['Healthcare'],
          domains_suffix: ['.co.uk', '.de'],
          regions: ['EMEA'],
        },
        assign_team_id: 'team-emea',
        assign_owner_id: 'ae_claire',
        round_robin_actors: [],
        round_robin_cursor: 0,
        updated_by: 'admin',
        updated_at: '2026-12-24T00:00:00Z',
      },
      {
        id: 'r-0',
        slug: 'disabled-top',
        name: 'Disabled',
        priority: 1,
        enabled: false,
        object_slug: 'company',
        conditions: {},
        assign_team_id: 'team-disabled',
        assign_owner_id: 'ae_nobody',
        round_robin_actors: [],
        round_robin_cursor: 0,
        updated_by: 'admin',
        updated_at: '2026-12-24T00:00:00Z',
      },
    ];

    const emeaHit = evaluateTerritoryRules(rules, {
      industry: 'Healthcare & Life Sciences',
      domain_norm: 'nordicclinic.co.uk',
      custom_fields: { region: 'EMEA' },
      arr_cents: 5_000_000,
    });
    assert.equal(emeaHit.matched_rule?.slug, 'emea-healthcare');
    assert.equal(emeaHit.assign_team_id, 'team-emea');
    assert.equal(emeaHit.assign_owner_id, 'ae_claire');
    assert.equal(emeaHit.next_round_robin_cursor, null);

    const rrHit = evaluateTerritoryRules(rules, {
      industry: 'Food & Beverage',
      domain_norm: 'northstar.com',
      arr_cents: 250_000,
    });
    assert.equal(rrHit.matched_rule?.slug, 'fallback-midmarket');
    assert.equal(rrHit.assign_owner_id, 'rep_b');
    assert.equal(rrHit.next_round_robin_cursor, 2);

    const miss = evaluateTerritoryRules(rules, {
      industry: 'Retail',
      arr_cents: 50_000,
    });
    assert.equal(miss.matched_rule, null);
    assert.equal(miss.assign_owner_id, null);
  });

  it('formats SCIM 2.0 User, Group, and ListResponse resources and applies PATCH operations', () => {
    const userRes = formatScimUserResource(
      {
        id: 'u-1',
        external_id: 'okta-123',
        user_name: 'sara@northstar.example',
        email: 'sara@northstar.example',
        display_name: 'Sara Lin',
        active: true,
        role: 'manager',
        team_ids: ['t-1'],
        raw_scim: {},
        created_at: '2026-12-24T00:00:00Z',
        updated_at: '2026-12-24T00:00:00Z',
      },
      'https://api.crm.archwayai.com/',
    );
    assert.deepEqual(userRes.schemas, ['urn:ietf:params:scim:schemas:core:2.0:User']);
    assert.equal(userRes.meta.location, 'https://api.crm.archwayai.com/v1/scim/v2/Users/u-1');

    const groupRes = formatScimGroupResource(
      {
        id: 't-1',
        slug: 'enterprise_west',
        name: 'Enterprise West',
        description: 'West Coast AE pod',
        parent_team_id: null,
        manager_actor_id: 'sara',
        members: [{ user_id: 'rep_1', member_role: 'member' }],
        created_at: '2026-12-24T00:00:00Z',
      },
      'https://api.crm.archwayai.com',
    );
    assert.deepEqual(groupRes.schemas, ['urn:ietf:params:scim:schemas:core:2.0:Group']);
    assert.equal(groupRes.members.length, 1);

    const list = formatScimListResponse([userRes], 1);
    assert.equal(list.totalResults, 1);
    assert.equal(list.itemsPerPage, 1);

    const patched = applyScimPatchOperations(
      { active: true, display_name: 'Sara Lin', email: 'sara@northstar.example', role: 'rep' },
      [
        { op: 'replace', path: 'active', value: false },
        { op: 'replace', path: 'displayName', value: 'Sara Chen' },
        { op: 'replace', path: 'roles', value: [{ value: 'admin' }] },
      ],
    );
    assert.equal(patched.active, false);
    assert.equal(patched.display_name, 'Sara Chen');
    assert.equal(patched.role, 'admin');
  });

  it('rejects non-HTTPS and SSRF private hosts on SSO provider URLs', () => {
    assert.equal(
      validateSsoProviderUrls({
        issuer_url: 'https://login.okta.example/oauth2/default',
        sso_url: 'https://login.okta.example/app/archway/sso/saml',
      }).valid,
      true,
    );
    assert.equal(
      validateSsoProviderUrls({
        issuer_url: 'http://login.okta.example/oauth2/default',
        sso_url: 'https://login.okta.example/sso',
      }).valid,
      false,
    );
    assert.equal(
      validateSsoProviderUrls({
        issuer_url: 'https://169.254.169.254/latest/meta-data',
        sso_url: 'https://login.okta.example/sso',
      }).valid,
      false,
    );
    assert.equal(
      validateSsoProviderUrls({
        issuer_url: 'https://localhost:8443/issuer',
        sso_url: 'https://login.okta.example/sso',
      }).valid,
      false,
    );
  });

  it('exposes all 6 native/MCP/webhook connector catalog templates with honest integration modes', () => {
    const slugs = CRM_CONNECTOR_CATALOG.map((c) => c.slug);
    assert.deepEqual(slugs, ['stripe', 'linear', 'slack', 'segment', 'intercom', 'snowflake']);
    const modes = Object.fromEntries(CRM_CONNECTOR_CATALOG.map((c) => [c.slug, c.integration_mode]));
    assert.deepEqual(modes, {
      stripe: 'native',
      linear: 'mcp',
      slack: 'native',
      segment: 'webhook_recipe',
      intercom: 'webhook_recipe',
      snowflake: 'export_recipe',
    });
    for (const item of CRM_CONNECTOR_CATALOG) {
      assert.ok(item.setup_steps.length >= 2);
      assert.ok(item.sample_events.length >= 2);
    }
  });
});
