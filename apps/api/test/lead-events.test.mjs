import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mintSignedPortalToken } from '@archwayai/crm-contracts/server';
import { CrmPhase2Repository } from '@archwayai/crm-db';
import { loadCrmFlowExtensionManifest } from '@archwayai/crm-flow-extension';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';
import { ConnectionsEventEmitter } from '../dist/events.js';

const routeSchema = loadCrmFlowExtensionManifest().triggers.find(t => t.eventName === 'crm_lead_routed').propertiesSchema;

// Check the wire payload against every constraint used by the published routing trigger.
function assertRoute(event) {
  assert.equal(event.event_name, 'crm_lead_routed');
  const props = event.properties;
  assert.equal(routeSchema.additionalProperties, false);
  for (const key of routeSchema.required) assert.ok(Object.hasOwn(props, key), key);
  for (const [key, value] of Object.entries(props)) {
    const field = routeSchema.properties[key];
    assert.ok(field, key);
    assert.equal(typeof value, field.type);
    if (field.maxLength) assert.ok([...value].length <= field.maxLength, key);
    if (field.format === 'date-time') assert.equal(new Date(value).toISOString(), value);
  }
  assert.equal(props.person_id, 'person_1');
  assert.equal(props.company_id, 'company_1');
  assert.equal(props.assigned_owner_id, 'alice');
  assert.equal(props.routing_reason, 'existing_account_owner');
}

const portalSecret = 'lead_event_test_portal_secret';
function fixture(status = 204, personId = 'person_1') {
  const posted = [];
  const local = [];
  const routes = [];
  const transport = new ConnectionsEventEmitter({
    url: 'https://connections.invalid/events',
    fetch: async (_, init) => {
      posted.push(JSON.parse(init.body));
      return new Response(null, { status });
    },
  });
  transport.subscribe('org_test', event => local.push(event));
  const { app } = createCrmApp({
    repo: {
      pool: { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) },
      async routeInboundLead(_actor, input) {
        routes.push(input);
        return {
          assignedOwnerId: 'alice', routingReason: 'existing_account_owner',
          person: { id: personId }, company: { id: 'company_1' },
          deal: input.create_deal ? { id: 'deal_1' } : null,
        };
      },
      async upsertByUniqueField(_actor, slug, _key, _value, fields) {
        return { record: { ...fields, id: slug + '_1' } };
      },
      async updateRecord() {},
      async updateRecordWithLock() {},
      async createActivity() {},
    },
    mail: new SandboxMailTransport(),
    portalSigningSecret: portalSecret,
    events: transport,
    auth: { standaloneToken: 'test', defaultOrgId: 'org_test' },
  });
  async function post(path, body, headers = {}) {
    const response = await app.request(path, {
      method: 'POST',
      headers: { ...headers, authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, 201, JSON.stringify(result));
    return result;
  }
  return { post, posted, local, routes };
}

test('inbound assignments conform with and without a deal, including after HTTP 503', async () => {
  for (const create_deal of [true, false]) {
    const { post, posted, local, routes } = fixture(create_deal ? 204 : 503);
    const route = () => post('/v1/routing/inbound', { email: 'test@example.org', create_deal }, { 'idempotency-key': 'route-1' });
    const response = await route();
    assert.deepEqual(await route(), response);
    assert.equal(routes.length, 1);
    assert.equal(posted.length, 1);
    assertRoute(posted[0]);
    assert.deepEqual(local, posted);
    assert.equal(posted[0].properties.deal_id, create_deal ? 'deal_1' : undefined);
    assert.equal(response.notification_status, create_deal ? 'dispatched' : 'failed');
  }
});

test('incomplete assignment never emits a synthetic identifier', async () => {
  const { post, posted } = fixture(204, null);
  const response = await post('/v1/routing/inbound', { email: 'test@example.org' });
  assert.equal(response.notification_status, 'failed');
  assert.deepEqual(posted, []);
});

test('a qualified form keeps attribution separate and routing survives a failed speed alert', async t => {
  const send = t.mock.method(SandboxMailTransport.prototype, 'send', async () => { throw new Error('mail unavailable'); });
  t.mock.method(CrmPhase2Repository.prototype, 'resolvePortalToken', async () => ({
    slug: 'a'.repeat(90), created_by: 'alice',
    config_json: { auto_enrich: false },
  }));
  const { rawToken } = mintSignedPortalToken('org_test', portalSecret);
  const { post, posted, routes } = fixture(503);
  await post('/v1/public/forms/' + rawToken + '/submit', {
    email: 'elena@velocitycloud.example', first_name: 'Elena', company_name: 'Velocity Cloud',
    title: 'VP of Revenue Operations', estimated_annual_cents: 7_200_000,
    notes: 'Evaluating CRM demo for 60 seats in Q1 with SOC 2 review',
    utm_source: 'linkedin'.repeat(6), utm_medium: 'paid_social', utm_campaign: 'q1_revops',
  });
  assert.equal(routes.length, 1);
  assert.equal(send.mock.callCount(), 1);
  assert.ok(posted.some(e => e.event_name === 'crm_speed_to_lead_alert'));
  const [route] = posted.filter(e => e.event_name === 'crm_lead_routed');
  assertRoute(route);
  const context = posted.find(e => e.event_name === 'crm_lead_form_context_v1').properties;
  assert.equal(context.utm_campaign, 'q1_revops');
  assert.equal(context.qualification_tier, 'tier_1');
  assert.equal(context.person_id, route.properties.person_id);
  assert.equal(context.occurred_at, route.properties.occurred_at);
});

test('GTM capture and demo report real or simulated scores without a fake assignment', async () => {
  const { post, posted } = fixture(503);
  const capture = await post('/v1/gtm/capture', {
    origin_bucket: 'pricing_estimator', event_type: 'completed_pricing_calculator',
    person: { email: 'vp@velocitycloud.example', title: 'VP of Revenue Operations' },
    estimated_budget_cents: 6_500_000, auto_enrich: false,
  });
  assert.equal(capture.router.motion_lane, 'HIGH');
  assert.equal(capture.notification_status, 'failed');
  const simulation = await post('/v1/gtm/simulate-journey', {});
  assert.equal(simulation.webhook_emitted, false);
  assert.equal(simulation.steps[2].status, 'failed');
  assert.deepEqual(posted.map(e => e.event_name), ['crm_lead_scored_v1', 'crm_lead_scored_v1']);
  assert.equal(posted[0].properties.company_id, null);
  assert.equal(posted[0].properties.score, capture.router.total_score);
  assert.equal(posted[0].properties.simulated, false);
  assert.equal(posted[1].properties.simulated, true);
  assert.equal(posted[1].properties.promoted, simulation.promoted);
  assert.equal(posted[1].properties.score, simulation.score);
});
