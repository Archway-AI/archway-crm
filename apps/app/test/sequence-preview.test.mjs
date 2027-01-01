import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const LIB_URL = new URL('../src/lib/', import.meta.url).href;

const require = createRequire(import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(LIB_URL) && /^\.\/[\w-]+$/.test(specifier)) {
      return next('@/lib/' + specifier.slice(2), context);
    }
    return next(specifier, context);
  },
});
const { GET, POST } = require('../src/app/api/crm/[...path]/route.ts');
const { DEMO_DEALS } = require('../src/lib/demo-data.ts');
const { SequenceOutboundNotice, sequenceActionNotice } = require('../src/components/SequenceTemplatesPanel.tsx');
hooks.deregister();

async function preview(path, body) {
  const previous = process.env.CRM_API_URL;
  process.env.CRM_API_URL = '';
  try {
    const request = new Request('http://local/api/crm/' + path, {
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    });
    const response = await (body ? POST : GET)(request, { params: Promise.resolve({ path: path.split('/') }) });
    const json = await response.json();
    assert.equal(json.previewMode, true);
    return { status: response.status, json };
  } finally {
    if (previous === undefined) delete process.env.CRM_API_URL;
    else process.env.CRM_API_URL = previous;
  }
}

test('preview capture uses the same canonical origins and validation as the API', async () => {
  const feeds = {
    li_page_follower: 'linkedin_company_page', li_connection: 'linkedin_connection',
    li_profile_viewer: 'linkedin_profile_viewer', li_post_engager: 'linkedin_post_engager',
    li_dm: 'linkedin_dm', web_visitor: 'website_intent',
    newsletter_sub: 'newsletter_sub', demo_or_early_access: 'demo_or_early_access',
  };
  for (const [origin_bucket, canonical] of Object.entries(feeds)) {
    const result = await preview('gtm/capture', { origin_bucket, company: { name: 'Example' } });
    assert.equal(result.status, 201);
    assert.equal(result.json.origin_bucket, canonical);
    assert.equal(result.json.outbound_simulated, true);
    assert.equal(result.json.proposal_queued, false);
  }
  assert.equal((await preview('gtm/capture', { origin_bucket: 'unknown' })).status, 422);
  assert.equal((await preview('gtm/capture', { origin_bucket: 'li_dm' })).json.error.code, 'INVALID_CAPTURE');
});

test('preview outcome requires the stored close state and preserves first touch', async t => {
  const open = DEMO_DEALS.find(d => d.status === 'open');
  const outcome = (id, deal_outcome) => preview('deals/' + id + '/outcome', { deal_outcome, origin_bucket: 'referral' });
  assert.equal((await outcome('missing', 'lost')).status, 404);
  assert.equal((await outcome(open.id, 'other')).status, 422);
  assert.equal((await outcome(open.id, 'won')).status, 409);
  const fixtures = [
    { ...open, id: 'test-lost', status: 'lost', forecast_category: 'closed' },
    { ...open, id: 'test-won', status: 'won' },
    { ...open, id: 'test-closed', forecast_category: 'closed' },
  ];
  const previousLength = DEMO_DEALS.length;
  t.after(() => { DEMO_DEALS.length = previousLength; });
  DEMO_DEALS.push(...fixtures);
  for (const fixture of fixtures) {
    const expected = fixture.status === 'lost' ? 'lost' : 'won';
    const mismatch = await outcome(fixture.id, expected === 'won' ? 'lost' : 'won');
    assert.equal(mismatch.json.error.code, 'DEAL_OUTCOME_MISMATCH');
    const result = await outcome(fixture.id, expected);
    assert.equal(result.status, 200);
    assert.equal(result.json.return_stroke.deal_outcome, expected);
    assert.equal(result.json.return_stroke.origin_locked, true);
    assert.equal(result.json.return_stroke.origin_bucket, 'linkedin_post_engager');
  }
});

test('the directory preview identifies the selected sequence revision', async () => {
  const [template] = (await preview('sequence-templates')).json.templates;
  const batch = await preview('cadences/preview-batch', { sequence_slug: template.slug, person_ids: ['contact'] });
  assert.equal(batch.status, 200);
  assert.equal(batch.json.template_id, template.id);
  assert.ok(batch.json.template_revision);
  assert.equal(batch.json.template_revision, template.template_revision);
  assert.equal(batch.json.template_name, template.name);
  assert.deepEqual(batch.json.assigned, ['contact']);
});

test('sequence notices distinguish simulated outbound, paused sending and normal operation', async () => {
  const templates = await preview('sequence-templates');
  assert.equal(templates.json.outbound_simulated, true);
  for (const path of ['cadences/enroll', 'cadences/enroll-batch', 'cadences/example/advance']) {
    assert.equal((await preview(path, {})).json.outbound_simulated, true);
  }
  const simulated = await preview('cadences/example/advance', {});
  assert.match(sequenceActionNotice('advance', simulated.json), /simulated/i);
  assert.match(sequenceActionNotice('advance', { outcome: 'paused_outbound_interlock' }), /no email was sent/i);
  assert.match(
    sequenceActionNotice('advance', {
      outcome: 'awaiting_approval',
      proposal_id: 'prop_cad_1',
      governance_url: '/governance?proposal=prop_cad_1',
    }),
    /governance/i,
  );
  const banner = props => renderToStaticMarkup(createElement(SequenceOutboundNotice, props));
  assert.match(banner(templates.json), /simulated/i);
  assert.match(banner({ automated_outbound_interlocked: true }), /paused/i);
  assert.equal(banner({ automated_outbound_interlocked: false }), '');
});
