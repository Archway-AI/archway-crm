import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const render = (component, props) => renderToStaticMarkup(createElement(component, props));

test('proposal targets agree and only effective fields appear', () => {
  const { reviewProposal } = require('../src/components/ProposalChanges.tsx');
  const review = (kind, payload) =>
    reviewProposal(
      { id: 'one', kind, record_id: 'a', object_slug: 'deal', payload },
      { id: 'session', citations: [{ href: '/records/deal/a', label: 'North' }] },
    );
  for (const result of [
    review('assign_thread', { thread_key: 'deal:b' }),
    review('stage_move', { deal_id: 'b', stage_slug: 'won' }),
  ]) {
    assert.equal(result.allowed, false);
    assert.match(result.heading, /different record/);
  }
  const edit = review('update_record', { patch: { title: 'Change' }, fields: { amount: 42 }, stage: 'won' });
  assert.deepEqual(edit.next, ['Title · Change']);
  assert.deepEqual(edit.request.body, { title: 'Change' });
  assert.match(
    review('update_record', { patch: { records: [{ id: 'unknown', name: 'Untrusted' }] } }).next.join(),
    /name unavailable/,
  );
  assert.match(review('pause_cadence', { cadence_run_id: 'run7' }).heading, /Selected sequence run/);
  assert.doesNotMatch(review('pause_cadence', { cadence_run_id: 'run7' }).heading, /run7/);
  assert.equal(reviewProposal({ kind: 'pause_cadence', payload: {} }).allowed, false);
});

test('each approval sends the displayed request, including queue references', async () => {
  const { reviewProposal, ProposalChanges, sendProposal } = require('../src/components/ProposalChanges.tsx');
  for (const [kind, payload] of Object.entries({
    create_task: { title: 'Call' },
    log_note: { summary: 'Called' },
    pause_cadence: { cadence_run_id: 'run3' },
    assign_thread: { thread_key: 'deal:a' },
    stage_move: { deal_id: 'a', stage_slug: 'proposal' },
    queue_autopilot_proposal: { body: 'Reply' },
    create_record: { fields: { title: 'New' } },
    update_record: { patch: { title: 'After' }, fields: { ignored: 1 } },
    enrich_record: { apply_fields: false },
    propose_schema_field: { field_slug: 'color' },
    start_field_backfill: { field_slug: 'color', prompt: 'Find color' },
  })) {
    const action = {
      id: 'act',
      kind,
      payload,
      object_slug: 'deal',
      record_id: kind === 'pause_cadence' ? 'run3' : 'a',
    };
    const review = reviewProposal(action, { id: 'turn', citations: [{href:'/records/deal/a', label:'North'}] });
    assert.equal(review.allowed, true, kind);
    assert.equal(review.queueAllowed, true, kind);
    assert.deepEqual(review.queue.body, { session_id: 'turn', action_id: 'act', mode: 'queue_autopilot' });
    const html = render(ProposalChanges, { ...action, review }).replaceAll('&quot;', '"');
    for (const request of new Set([review.request, review.queue])) {
      assert.ok(request, kind);
      assert.ok(html.includes(JSON.stringify(request, null, 2)), kind);
      await sendProposal(request, async (path, method, body) => {
        assert.deepEqual({ path, method, body }, request);
        assert.equal(body, request.body);
        return {};
      });
    }
  }
});

test('governance page keeps the prefix and withholds transcript signing material', async () => {
  const api = require('../src/lib/crm-api.ts');
  const original = api.fetchGovernanceBootstrap;
  const marker = crypto.randomUUID();
  try {
    api.fetchGovernanceBootstrap = async () => ({
      ok: true,
      principals: [],
      transcript_config: {
        ok: true,
        providers: [{ provider: 'granola', signing_secret: marker, signing_secret_prefix: 'prefix...' }],
      },
    });
    const page = await require('../src/app/governance/page.tsx').default({
      searchParams: Promise.resolve({ section: 'mailboxes', view: 'Call transcripts' }),
    });
    assert.equal(JSON.stringify(page.props).includes(marker), false);
    const html = renderToStaticMarkup(page);
    assert.equal(html.includes(marker), false);
    assert.match(html, /prefix.*Show key/s);
    assert.equal(page.props.initialData.transcript_config.providers[0].signing_secret_prefix, 'prefix...');
    assert.equal(page.props.initialData.transcript_config.providers[0].canReveal, true);
  } finally {
    api.fetchGovernanceBootstrap = original;
  }
});

test('revoked agent restoration names access and limits', () => {
  const { restoreQuestion } = require('../src/components/agent-access.ts');
  assert.match(
    restoreQuestion('Helper', 'human_approved', ['crm_query_records'], 5),
    /Helper.*Acts after a yes.*Reads records.*5/i,
  );
});

test('price list names cannot overwrite existing lists', () => {
  const { priceListTaken } = require('../src/components/CatalogSettingsView.tsx');
  assert.equal(priceListTaken([{ slug: 'Partner' }], 'partner'), true);
  assert.equal(priceListTaken([{ slug: 'Partner' }], 'retail'), false);
});

test('zero survives numeric defaults and rate bounds are checked', () => {
  const { numberOrDefault } = require('../src/components/WebFormsStudioPanel.tsx');
  const { validRate } = require('../src/components/CatalogSettingsView.tsx');
  for (const fallback of [14, 15, 16, 50000]) {
    assert.equal(numberOrDefault('0', fallback), 0);
    assert.equal(numberOrDefault('', fallback), fallback);
  }
  assert.equal(validRate(0.00009), false);
  assert.equal(validRate(0.0001), true);
  assert.equal(validRate(Infinity), false);
});

test('role save reads again and refuses a changed assignment without writing', async () => {
  const { saveCurrentRole, assignmentChanges } = require('../src/components/RolesAndRulesPanel.tsx');
  const role = { slug: 'sales', name: 'Sales', rules_json: {}, assigned_actor_ids_json: ['123'] };
  const changed = { ...role, assigned_actor_ids_json: ['456'] };
  const calls = [];
  const request = async (_, opts) => {
    calls.push(opts?.method || 'GET');
    return Response.json({ ok: true, policies: [changed] });
  };
  await assert.rejects(
    saveCurrentRole(role, role, request, new Map([['456', 'Alex']])),
    /People · Alex\. Your edits are still here/,
  );
  assert.deepEqual(calls, ['GET']);
  await saveCurrentRole(changed, changed, request);
  assert.deepEqual(calls, ['GET', 'GET', 'POST']);
  const words = assignmentChanges(['123'], ['456'], new Map([['123', 'Sam']]));
  assert.match(words, /1 person loses.*Sam/);
  assert.match(words, /1 person gains.*456/);
});

test('delivery errors retain the reason without disclosing credentials', () => {
  const { deliveryReason } = require('../src/components/GovernanceView.tsx');
  const text = deliveryReason('Blocked destination https://example.test/private token=private');
  assert.match(text, /Blocked destination/);
  assert.doesNotMatch(text, /private/);
  assert.equal(deliveryReason('Invalid signature from receiver'), 'Invalid signature from receiver');
  assert.equal(deliveryReason('Invalid signature from receiver. signature: private'),
    'Invalid signature from receiver. [credential hidden]');
  assert.equal(deliveryReason('[{"path":["target_url"],"code":"invalid_string"}]', 'Check the HTTPS address.'),
    'Check the HTTPS address.');
});

test('run-only, uncited and queued targets appear on the approval surface', () => {
  const { AskWorkspace } = require('../src/components/AskWorkspace.tsx');
  const show = (kind, payload, extra = {}) =>
    render(AskWorkspace, {
      initialBootstrap: {
        active_thread: {
          thread: { id: 'thread', title: 'Review' },
          turns: [
            {
              id: 'session',
              record_id: 'session-record',
              question: 'Review',
              proposed_actions: [{ kind, payload, id: 'act', title: 'Suggestion', ...extra }],
            },
          ],
        },
      },
    });
  assert.match(show('create_task', { title:'Call' }), /New task[.] No due date/);
  const pause = show('pause_cadence', { cadence_run_id: 'run-42' });
  assert.match(pause, /Target · Selected sequence run/);
  assert.doesNotMatch(pause.split('For developers')[0], /run-42/);
  assert.match(pause, /<button(?![^>]*disabled)[^>]*>\s*Approve and run/);
  assert.match(show('pause_cadence', {}), /Missing or unreadable sequence run ID.*disabled[^>]*>\s*Approve and run/s);
  const edit = show(
    'update_record',
    { record_name: 'Unverified', patch: { title: 'Title' }, fields: { amount: 999 } },
    { object_slug: 'deal', record_id: 'unknown' },
  );
  assert.match(edit, /Target · Record name unavailable · Deal/);
  assert.doesNotMatch(edit, /Unverified|amount/);
  for (const [kind, payload] of [
    ['update_record', { patch: { title: 'Title', record_id: 'hidden-target' } }],
    ['create_record', { fields: { title: 'Title', id: 'hidden-target' } }],
  ]) {
    const blocked = show(kind, payload, { object_slug: 'deal', record_id: 'unknown' });
    assert.match(blocked, /hidden record information.*disabled[^>]*>\s*Approve and run.*disabled[^>]*>\s*Queue for later/s);
    assert.doesNotMatch(blocked, /hidden-target/);
  }
  assert.match(show('stage_move', { stage_slug: 'proposal' }), /Record name unavailable/);
  const unnamed = show('stage_move', { deal_id: 'deal-7', stage_slug: 'proposal' });
  assert.match(unnamed, /The record could not be read.*disabled[^>]*>\s*Queue for later/s);
  assert.match(unnamed, /Request details.*\(deal-7\)/s);
  assert.match(
    show('assign_thread', { thread_key: 'deal:b' }, { record_id: 'a', object_slug: 'deal' }),
    /The target changed\..*Expected.*Proposed target.*different record.*disabled[^>]*>\s*Approve and run.*disabled[^>]*>\s*Approve change/s,
  );
});

test('role save also rejects removal, recreation and a name taken after opening', async () => {
  const { saveCurrentRole } = require('../src/components/RolesAndRulesPanel.tsx');
  const role = { slug: 'sales', id: 'one', rules_json: {}, assigned_actor_ids_json: [] };
  for (const [opened, policies] of [
    [role, []],
    [role, [{ ...role, id: 'two' }]],
    [null, [role]],
  ]) {
    const methods = [];
    await assert.rejects(
      saveCurrentRole(opened, role, async (_, options) => {
        methods.push(options.method || 'GET');
        return Response.json({ ok: true, policies });
      }),
      /deleted|changed|already exists/,
    );
    assert.deepEqual(methods, ['GET']);
  }
});

test('test history includes other and removed agents, gate reason and time', () => {
  const { AgentEvalBenchPanel } = require('../src/components/AgentEvalBenchPanel.tsx');
  const html = render(AgentEvalBenchPanel, {
    agents: [],
    initialAgent: 'missing',
    initialRuns: [
      {
        id: 'r',
        agent_slug: 'former',
        model_label: 'Rules',
        case_count: 8,
        created_at: '2030-01-12T10:25:00Z',
        passed_promotion_gate: false,
        results_json: { gate_reasons: ['One skipped check'] },
      },
    ],
  });
  assert.match(html, /former.*\d{1,2}:25.*One skipped check.*Failed/s);
  assert.doesNotMatch(html, /No tests yet|Create agent and run tests/);
});

test('a record proposal requires the returned record and rejects a different target', () => {
  const { confirmedRecord } = require('../src/components/ProposalChanges.tsx');
  assert.equal(confirmedRecord({}, 'a'), null);
  assert.equal(confirmedRecord({record:{id:'b'}}, 'a'), null);
  assert.equal(confirmedRecord({ok:false, record:{id:'a'}}, 'a'), null);
  assert.equal(confirmedRecord({ok:true, record:{id:'a'}}, 'a'), 'a');
  assert.equal(confirmedRecord({ok:true, record:{id:'new'}}), 'new');
});

test('mail, calendar and authorization share one account without losing failures', () => {
  const { GovernanceView } = require('../src/components/GovernanceView.tsx');
  const email = 'sales@example.test';
  const html = render(GovernanceView, { section:'mailboxes', initialData:{ ok:true, principals:[], integrations:{
    oauth:{providers:{}},
    bindings:[{id:'auth',binding_ref:'internal',account_email:email,provider:'google',status:'active',last_error:'failed'}],
    mailboxes:[{id:'inbox',email_address:email,provider:'google',status:'active',privacy_tier:'metadata_only'}],
    calendars:[{id:'cal',calendar_email:email,provider:'google',timezone:'Europe/London',status:'paused',connect_binding_ref:'internal'}],
  }}});
  const table = html.match(/<table[^>]*>[\s\S]*?<\/table>/)?.[0];
  assert.equal(table?.match(/<tr\b[^>]*>.*?<\/tr>/gs)?.filter(row=>row.includes(email)).length, 1);
  assert.doesNotMatch(table, />Service<|>State<|>Manage</);
  assert.match(html, /Send and save mail, read busy times, make meeting links/);
  for (const label of ['Check failed', 'Paused', 'Manage']) assert.ok(html.includes(label),label);
});

test('journey review uses the actual routing and draft outcomes', () => {
  const { journeyOutcome } = require('../src/components/GtmGitOpsPanel.tsx');
  const result = {company_name:'Juniper Table',motion_lane:'LOW',score:12,promoted:false,proposal_queued:false};
  assert.match(journeyOutcome(result), /Juniper Table.*12\/100.*No draft was queued/);
  assert.doesNotMatch(journeyOutcome(result), /Promoted|Draft queued in Today/);
  assert.match(journeyOutcome({...result,previewMode:true,proposal_queued:true}), /No records or drafts were created/);
  assert.match(journeyOutcome({...result,promoted:true,proposal_queued:true}), /Promoted.*Draft queued in Today/);
});

test('Slack delivery distinguishes sent, unconfirmed and failed alerts', () => {
  const { SlackConnectorPanel } = require('../src/components/SlackConnectorPanel.tsx');
  const html = render(SlackConnectorPanel, { initialData: {
    connection: { workspace_name: 'Sales' },
    deliveries: [
      { id: 'a', event_kind: 'test', status: 'sent' },
      { id: 'b', event_kind: 'test' },
      { id: 'c', event_kind: 'test', status: 'failed', error_message: 'Channel unavailable' },
    ],
  }});
  assert.match(html, />Test · Sent</);
  assert.match(html, />Test · Unconfirmed</);
  assert.match(html, /Channel unavailable/);
  assert.doesNotMatch(html, />Issued<|>Queued</);
});

test('access totals distinguish an unread directory from an empty one', () => {
  const { GovernanceView } = require('../src/components/GovernanceView.tsx');
  for (const initialData of [null, { ok: false }, { ok: true }]) {
    assert.doesNotMatch(render(GovernanceView, { section: 'agents', initialData }), /No agents yet/);
  }
  assert.match(render(GovernanceView, { section: 'agents', initialData: { ok: true, principals: [] } }), /No agents yet/);
});

test('unlisted people remain distinguishable in team and role reviews', () => {
  const { accountLabel } = require('../src/components/EnterpriseAdminPanel.tsx');
  const { NamedChoices } = require('../src/components/RolesAndRulesPanel.tsx');
  const html = render(NamedChoices, { people:true, choices:new Map(), value:'one,two' });
  for (const id of ['one','two']) {
    assert.ok(accountLabel(id, []).includes(id));
    assert.ok(html.includes(id));
  }
  assert.equal(accountLabel('one', [{ id:'one', display_name:'Alice' }]), 'Alice');
});

test('team write rereads membership and refuses a stale removal', async () => {
  const { saveCurrentTeam } = require('../src/components/EnterpriseAdminPanel.tsx');
  const team = { id:'a', slug:'sales', name:'Sales', description:'', manager_actor_id:'', parent_team_id:null, members:[], created_at:'' };
  const calls = [];
  const save = latest => saveCurrentTeam(team, team, async (path, method = 'GET') => {
    calls.push([path, method]);
    return { teams: [latest] };
  });
  await assert.rejects(save({ ...team, members:[{ user_id:'new' }] }), /Team changed/);
  assert.deepEqual(calls, [['admin/teams','GET']]);
  await save(team);
  assert.deepEqual(calls.slice(1), [['admin/teams','GET'],['admin/teams','POST']]);
});

test('scoring rejects cutoffs closer than five points', () => {
  const { cutoffError } = require('../src/components/WebFormsStudioPanel.tsx');
  for (const medium of [61,64,65,70]) assert.match(cutoffError(65, medium), /at least five points/);
  assert.equal(cutoffError(65, 60), null);
});

test('company sign-in reviews provider, domains and rights before sending anything', async () => {
  const { saveSignIn } = require('../src/components/EnterpriseAdminPanel.tsx');
  const payload = { slug:'sales', display_name:'Sales', protocol:'saml', domains:['example.test'], default_role:'rep',
    issuer_url:'https://issuer.test', sso_url:'https://login.test', enabled:true, jit_provisioning:true };
  const calls = [];
  for (const approve of [false,true]) {
    const result = await saveSignIn(payload, async question => {
      assert.match(question, /Sales.*SAML.*Default role · Rep.*example.test.*issuer.test.*login.test.*Add people.*Enabled/s);
      assert.equal(calls.length, 0);
      return approve;
    }, async (...args) => calls.push(args));
    assert.equal(result, approve);
    assert.deepEqual(calls, approve ? [['admin/sso','POST',payload]] : []);
  }
});

test('agents show kept decisions without mistaking a rate limit for results', () => {
  const { GovernanceView } = require('../src/components/GovernanceView.tsx');
  const row = { id:'a', display_name:'Helper', status:'active', allowed_tools_json:['crm_query_records','crm_create_task'], max_mutations_per_hour:12 };
  const html = counts => render(GovernanceView, { section:'agents', initialData:{ ok:true, principals:[{ ...row, ...counts }] } });
  const measured = html({ accepted_decisions_count:46, declined_decisions_count:3 });
  assert.match(measured, /Changes you kept/);
  assert.match(measured, /46 of 49/);
  assert.match(measured, /Reads records, creates tasks/);
  assert.match(html({accepted_decisions_count:0, declined_decisions_count:0}), /Not tested/);
  assert.match(html({}), /Unavailable/);
});

test('Slack distinguishes names from opaque channel references', () => {
  const { SlackConnectorPanel } = require('../src/components/SlackConnectorPanel.tsx');
  const html = render(SlackConnectorPanel, { initialData:{ connection:{
    workspace_name:'Sales', enabled:true, default_channel_id:'sales', meeting_prep_channel_id:'C0123PREP'
  }}});
  assert.match(html, /#sales/);
  assert.match(html, /<details>.*C0123PREP.*<\/details>/s);
  assert.doesNotMatch(html.replace(/<details>.*?<\/details>/gs,''), /C0123PREP/);
  assert.match(html, /Connected to Sales/);
  const form = html.split('id="service-settings"')[1];
  assert.match(form, /Channel for meeting notes.*Minutes before a meeting.*Channel for approvals.*Channel for deals.*Channel for everything else.*<details>/s);
});

test('routing conditions and local mail services use readable labels', () => {
  const { routingFilters } = require('../src/components/EnterpriseAdminPanel.tsx');
  assert.equal(routingFilters({conditions:{ regions:['emea'], lifecycle_stages:['closed_won'] }}), 'EMEA · Closed Won');
  const { GovernanceView } = require('../src/components/GovernanceView.tsx');
  const html = render(GovernanceView, { section:'mailboxes', initialData:{ ok:true, principals:[], integrations:{
    oauth:{providers:{}}, bindings:[], mailboxes:[], calendars:[{
      id:'local', calendar_email:'mail@example.test', provider:'local', status:'active'
    }]
  }}});
  assert.match(html, /CRM calendar/);
});

test('unread delivery, directory, sign-in and connector lists have no invented totals', () => {
  const { EnterpriseAdminPanel } = require('../src/components/EnterpriseAdminPanel.tsx');
  const { SlackConnectorPanel } = require('../src/components/SlackConnectorPanel.tsx');
  assert.doesNotMatch(render(SlackConnectorPanel, { deferLoad:true }), /0 logged|No Slack deliveries/);
  assert.doesNotMatch(render(EnterpriseAdminPanel, { page:'sso_scim' }), /0 configured|0 users|None made|No people synced/);
  assert.doesNotMatch(render(EnterpriseAdminPanel, { page:'catalog' }), /0 connectors/);
  assert.match(render(SlackConnectorPanel, { initialData:{deliveries:[]} }), /0 logged/);
});

test('directory names are preserved even when they resemble a placeholder', async t => {
  const { accountNames } = require('../src/components/EnterpriseAdminPanel.tsx');
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    Resources: [{id: 'one', displayName: 'Unnamed User'}, {id: 'two'}],
  }));
  const names = await accountNames();
  assert.equal(names.get('one'), 'Unnamed User');
  assert.equal(names.get('two'), 'Unknown account (two)');
});

test('missing prices, currency, dates and inbox reads stay unknown', () => {
  const { customUnitCents } = require('../src/components/CpqQuoteBuilder.tsx');
  for (const price of ['', ' ', '-1', 'invalid']) assert.equal(customUnitCents(price), null);
  assert.equal(customUnitCents('0'), 0);
  assert.equal(customUnitCents('3.12'), 312);
  const { amount } = require('../src/components/ReportsDashboardView.tsx');
  assert.match(amount(123), /currency unavailable/i);
  assert.match(amount(123, 'USD'), /1.23/);
});

test('unknown dates and inbox counts are not strings or zeros', () => {
  const { RecordHistory } = require('../src/components/RecordEvents.tsx');
  assert.doesNotMatch(render(RecordHistory, {activities:[{id:'one', occurred_at:null}]}), />null</);
  const { InboxWorkspace } = require('../src/components/InboxWorkspace.tsx');
  const html = render(InboxWorkspace, {initialData:{ok:false}});
  assert.doesNotMatch(html, />0<|No email threads match/);
});

test('preview reads a dedicated endpoint and requires explicit preview confirmation', async t => {
  const { readDigestPreview } = require('../src/components/CustomWidgetsSection.tsx');
  const preview = {headline:'Weekly summary', body:'Example'};
  let confirmed = false;
  const calls = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ok:true, preview, previewOnly:confirmed}));
  await assert.rejects(readDigestPreview('sales'), /did not confirm/);
  confirmed = true;
  assert.deepEqual(await readDigestPreview('sales'), preview);
  for (const {arguments:[url, options]} of calls.mock.calls) {
    assert.equal(url, '/api/crm/reports/dashboards/sales/preview-digest');
    assert.equal(options?.method ?? 'GET', 'GET');
  }
});

test('composer consent follows the exact address as the recipient changes', () => {
  const { emailConsent } = require('../src/components/Record360View.tsx');
  const people = [{primary_email_norm:'one@example.test', consent_state:'granted'},
    {primary_email_norm:'two@example.test', consent_state:'withdrawn'}];
  assert.equal(emailConsent(people,'ONE@example.test'), 'Allows email');
  assert.equal(emailConsent(people,'two@example.test'), 'Opted out');
  assert.match(emailConsent(people,'other@example.test'), /unknown/);
});

test('unknown stage counts cannot authorize removal and duplicate ids cannot merge', () => {
  const { parseStageDto } = require('../src/components/PipelineBuilderDrawer.tsx');
  for (const count of [undefined, null, '', 'bad', -1]) {
    assert.equal(parseStageDto({slug:'review', deal_count:count}, 0).deal_count, null);
  }
  assert.equal(parseStageDto({slug:'review', deal_count:0}, 0).deal_count, 0);
  const { distinctRecords } = require('../src/components/DuplicateMergeDialog.tsx');
  assert.equal(distinctRecords('one','one'), false);
  assert.equal(distinctRecords(undefined,'two'), false);
  assert.equal(distinctRecords('one','two'), true);
});

test('an unnamed record blocks the write and its queue action', () => {
  const { reviewProposal } = require('../src/components/ProposalChanges.tsx');
  for (const [kind,payload] of Object.entries({
    update_record:{patch:{title:'New title'}}, create_task:{title:'Follow up'},
    assign_thread:{thread_key:'deal:unknown'}, enrich_record:{apply_fields:true},
  })) {
    const review = reviewProposal({id:'act', kind, object_slug:'deal', record_id:'unknown', payload});
    assert.equal(review.allowed, false, kind);
    assert.equal(review.queueAllowed, false, kind);
    assert.equal(review.unreadableId, 'unknown');
  }
});

test('approving a queued suggestion does not claim the record changed', () => {
  const {
    approvalResult,
    classifyQuoteDecisionResponse,
    isSimulatedDeliveryProvider,
  } = require('../src/components/TodayWorkspace.tsx');
  assert.match(approvalResult(false, null), /Approval recorded.*check the record/i);
  assert.match(approvalResult(true, null), /Sample/);
  assert.match(approvalResult(false, 'sandbox'), /No email sent/);
  assert.match(approvalResult(false, 'shadow_sink'), /No email sent/);

  assert.equal(isSimulatedDeliveryProvider('sandbox'), true);
  assert.equal(isSimulatedDeliveryProvider('shadow_sink'), true);
  assert.equal(isSimulatedDeliveryProvider('shadow'), true);
  assert.equal(isSimulatedDeliveryProvider('resend'), false);
  assert.equal(isSimulatedDeliveryProvider(null), false);

  assert.deepEqual(classifyQuoteDecisionResponse({ simulated: true }), {
    kind: 'simulated',
    bannerText: 'Sample quote reviewed. No email sent.',
  });
  assert.deepEqual(
    classifyQuoteDecisionResponse({ simulated: true, provider: 'shadow_sink', status: 'draft' }),
    {
      kind: 'simulated',
      bannerText: 'Quote delivery simulated via shadow sink. No external email sent.',
    },
  );
  assert.deepEqual(
    classifyQuoteDecisionResponse({ provider: 'shadow', delivery_status: 'simulated' }),
    {
      kind: 'simulated',
      bannerText: 'Quote delivery simulated via shadow sink. No external email sent.',
    },
  );
  assert.deepEqual(
    classifyQuoteDecisionResponse({ provider: 'shadow_sink', simulated: true }, true),
    {
      kind: 'simulated',
      bannerText: 'Sample quote reviewed. No email sent.',
    },
  );
  assert.deepEqual(
    classifyQuoteDecisionResponse({ provider: 'sandbox', status: 'draft', delivery_status: 'simulated' }),
    {
      kind: 'simulated',
      bannerText: 'Sample quote reviewed. No email sent.',
    },
  );
  assert.deepEqual(
    classifyQuoteDecisionResponse({ status: 'pending_approval' }),
    { kind: 'pending_approval' },
  );
  assert.deepEqual(
    classifyQuoteDecisionResponse({ status: 'sent', provider: 'resend', simulated: false }),
    {
      kind: 'sent',
      bannerText: 'Quote sent.',
    },
  );
  assert.deepEqual(
    classifyQuoteDecisionResponse({ status: 'sent', provider: 'resend' }, true),
    {
      kind: 'sent',
      bannerText: 'Sample quote reviewed. No email sent.',
    },
  );
  assert.deepEqual(
    classifyQuoteDecisionResponse({ status: 'draft', provider: 'resend', simulated: false }),
    { kind: 'uncertain' },
  );
});

test('unavailable question keeps its title beside the warning and in history', () => {
  const { AskWorkspace } = require('../src/components/AskWorkspace.tsx');
  const html = render(AskWorkspace, { missingThreadId: 'missing',
    initialBootstrap: { threads: [{ id: 'missing', title: 'Which deals may slip?' }] } });
  assert.match(html, /crm-question"[^>]*>Which deals may slip\?/);
  assert.match(html, /aria-current="true"[^>]*>[\s\S]*Which deals may slip/);
  assert.doesNotMatch(html, /Follow-up question/);
  assert.match(html, /Try again/);
});

test('a conflicting edit shows the effective field and both cited targets', () => {
  const { reviewProposal, ProposalChanges } = require('../src/components/ProposalChanges.tsx');
  const action = {kind:'update_record', object_slug:'deal', record_id:'a',
    payload:{ record_id:'b', before:{close_date:'2026-12-30'}, patch:{close_date:'2027-01-08'} }};
  const review = reviewProposal(action, {citations:[{href:'/records/deal/a',label:'North'}, {href:'/records/deal/b',label:'South'}]});
  assert.equal(review.queueAllowed, false);
  assert.equal(review.allowed, false);
  const html = render(ProposalChanges, {...action,review});
  assert.match(html,/Expected.*North.*Proposed target.*South.*Field.*Expected close.*Before.*30 Dec.*After.*8 Jan/s);
});

test('stage duration shows the supplied limit and leaves missing time unknown', () => {
  const { AskArtifactTableCard } = require('../src/components/AskRichArtifacts.tsx');
  const html = render(AskArtifactTableCard,{artifact:{title:'Stale',object_slug:'deal',columns:[{key:'days',label:'Days',format:'number'}],rows:[{days:19,rotting_days:10},{days:null}]}});
  assert.match(html,/In this stage.*19 days, limit 10.*—/s);
});

test('accepted requests do not claim execution in record history', () => {
  const { parseAskSession } = require('../src/components/RevenueAgentDrawer.tsx');
  const session = parseAskSession({ proposed_actions:[{id:'one',kind:'create_task'}],
    executed_actions:[{action_id:'one', status:'accepted',summary:'Call'}] });
  assert.match(session.actions[0].receipt,/Accepted/);
  assert.doesNotMatch(session.actions[0].receipt,/Executed/);
});

test('a refused or queued write cannot be treated as an applied record', () => {
  const { confirmedRecord } = require('../src/components/ProposalChanges.tsx');
  for (const status of ['refused','pending_approval','queued','accepted']) {
    assert.equal(confirmedRecord({ok:true,status,record:{id:'x'}}),null);
  }
});
test('missing activity dates stay unknown in Governance', async () => {
  const api = require('../src/lib/crm-api.ts');
  const {fetchGovernanceBootstrap, fetchTodayBriefing} = api;
  try {
    api.fetchGovernanceBootstrap = async () => ({ok:true, principals:[]});
    api.fetchTodayBriefing = async () => ({recentActivities:[{id:'one', occurred_at:null}]});
    const page = await require('../src/app/governance/page.tsx').default({searchParams:Promise.resolve({})});
    assert.equal(page.props.children[1].props.children.props.rows[0].timeLabel, '—');
  } finally {
    Object.assign(api, {fetchGovernanceBootstrap, fetchTodayBriefing});
  }
});

test('settings preview keeps unchanged entries and identifies the incoming bundle', () => {
  const { previewSettings } = require('../src/components/GtmGitOpsPanel.tsx');
  const preview = previewSettings({
    portal_branding:{brand_name:'Harbor'}, pipelines:[{slug:'sales',name:'Sales'}]
  }, [{section:'portal_branding',key:'portal_branding',action:'update',summary:'Brand changed'}]);
  assert.equal(preview.name, 'Harbor settings');
  assert.deepEqual(preview.rows.map(row=>[row.label,row.action]), [['Buyer page design','update'],['Sales','keep']]);
});

test('test results show a count only when the rounded rate identifies it', () => {
  const { passingCases } = require('../src/components/AgentEvalBenchPanel.tsx');
  assert.equal(passingCases(49,9388), '46 of 49');
  assert.equal(passingCases(8,9500), '95%');
  assert.equal(passingCases(0,10000), '—');
  assert.equal(passingCases(undefined,10000), '100%');
  assert.equal(passingCases(6,null), '—');
});

test('Remember distinguishes a failed read from an empty result', () => {
  const { MemoryStatus } = require('../src/components/Record360View.tsx');
  const failed = render(MemoryStatus, {status:'failed', retry: () => {}});
  assert.match(failed, /Unavailable/);
  assert.match(failed, /Try again/);
  assert.doesNotMatch(failed, /No notes saved/);
  assert.match(render(MemoryStatus, {status:'ready'}), /No notes saved/);
});

test('the sales preview counts the open board and keeps its mixed currencies visible to Reports', () => {
  const { getPreviewReportsBootstrap } = require('../src/lib/preview-bootstraps.ts');
  const { getDemoPipelineBoard } = require('../src/lib/demo-data.ts');
  const { mixedCurrencies } = require('../src/lib/report-totals.ts');
  const { measures, board } = getPreviewReportsBootstrap();
  const pipeline = getDemoPipelineBoard();
  const open = (board.stages ?? board.columns).flatMap(stage => stage.deals ?? []).filter(deal => deal.status === 'open');
  assert.equal(open.length, pipeline.totals.dealCount);
  assert.equal(mixedCurrencies(open), true);
  assert.equal(measures.deals_created - measures.deals_won - measures.deals_lost, open.length);
  assert.equal(measures.open_pipeline_cents, pipeline.totals.rawCents);
  assert.equal(measures.weighted_pipeline_cents, pipeline.totals.weightedCents);
});

test('the sales notice identifies refused delivery even when figures are readable', () => {
  const { DeliveryRefusal } = require('../src/components/ReportsDashboardView.tsx');
  const html = render(DeliveryRefusal, {pipelineReadable:true});
  assert.match(html, /Report delivery refused/);
  assert.match(html, /Your role can read the pipeline/);
  assert.doesNotMatch(html, /sales figures are unavailable/);
  assert.doesNotMatch(render(DeliveryRefusal, {pipelineReadable:false}), /can read the pipeline/);
});

test('sample renewals omit retention for unlabelled amounts', () => {
  const { getPreviewReportsBootstrap } = require('../src/lib/preview-bootstraps.ts');
  const { renewals } = getPreviewReportsBootstrap();
  assert.equal(renewals.net_dollar_retention_bps, null);
  assert.match(renewals.retention_unavailable_reason, /currency/i);
});

test('changed restrictions lock role editing until reload', async () => {
  const { saveCurrentRole } = require('../src/components/RolesAndRulesPanel.tsx');
  const opened = {slug:'sales', name:'Sales', rules_json:{}, assigned_actor_ids_json:[]};
  const changed = {...opened, rules_json:{deal:{hidden_fields:['cost']}}};
  await assert.rejects(saveCurrentRole(opened, opened, async (_, options) => {
    assert.equal(options.method, undefined);
    return Response.json({ok:true, policies:[changed]});
  }), {name:'RoleConflict', message:/Sales changed while you were editing.*record restrictions/});
});

test('blocked upsell stays visible even without an event list', () => {
  const { EstateSignalsCard } = require('../src/components/EstateSignalsCard.tsx');
  const html = render(EstateSignalsCard, {objectSlug:'company',recordId:'one', initialSignals:{
    signals:[], subscription_risk_band:'watch', upsell_blocked:true, upsell_blocked_reason:'Open critical ticket',
    currency:'USD', excluded_currencies:['EUR'],
  }});
  assert.match(html, /<strong>Offer blocked[.]<\/strong> Open critical ticket/);
  assert.match(html, /Open critical ticket/);
  assert.match(html, /exclude EUR/);
  assert.doesNotMatch(html, /0 orders/);
});

test('buying groups show only the linked primary contact with a matching record', async () => {
  const { reportContact } = require('../src/components/ReportsDashboardView.tsx');
  const { getPreviewReportsBootstrap } = require('../src/lib/preview-bootstraps.ts');
  const { DEMO_PEOPLE } = require('../src/lib/demo-data.ts');
  const gap = getPreviewReportsBootstrap().threading_gaps.gaps[0];
  const contact = DEMO_PEOPLE.find(person => person.id === gap.primary_person_id);
  assert.equal(contact?.company_id, gap.company_id);
  assert.equal(reportContact(gap, contact), 'Devon Patel');
  assert.equal(reportContact(gap, DEMO_PEOPLE[0]), null);
  assert.equal(reportContact({...gap, stakeholder_count:2}, contact), null);
  assert.equal(reportContact(gap, null), null);
});

test('charts never infer an off schedule from an unread dashboard', () => {
  const { CustomWidgetsSection } = require('../src/components/CustomWidgetsSection.tsx');
  const html = render(CustomWidgetsSection, {initialWidgets:[]});
  assert.match(html, /Edit dashboard[^]*?Not known/);
  assert.doesNotMatch(html, /Send[^<]*Off/);
});

test('missing forecast and refused delivery share one refresh notice', () => {
  const { DeliveryRefusal } = require('../src/components/ReportsDashboardView.tsx');
  const html = render(DeliveryRefusal, {pipelineReadable:true, missingForecast:true});
  assert.match(html, /Report delivery refused/);
  assert.match(html, /<strong>Report delivery refused[.]<\/strong> <div>Your role can read the pipeline[.] Report delivery needs more access[.]/);
  assert.match(html, /Report delivery needs more access/);
  assert.match(html, /Forecast unavailable/);
});

test('new company layouts put signals under history and warmth above meeting prep', () => {
  const { getDefaultRecordLayout } = require('../src/components/RecordLayoutEditorDrawer.tsx');
  const { sections } = getDefaultRecordLayout('company');
  const column = name => sections.filter(item => item.column === name).sort((a,b) => a.order - b.order).map(item => item.id);
  assert.deepEqual(column('left'), ['properties','people','deals']);
  assert.deepEqual(column('center'), ['timeline','estate_signals']);
  assert.equal(column('right')[0], 'relationship_health');
});

test('quote totals show cents without changing compact currency elsewhere', () => {
  const { formatCurrencyCents } = require('../src/lib/format.ts');
  assert.equal(formatCurrencyCents(12500, 'USD', true), '$125.00');
  assert.equal(formatCurrencyCents(12500, 'USD'), '$125');
  assert.equal(formatCurrencyCents(NaN, 'USD', true), 'No amount');
});

test('category counts show every value, including zero, without inventing a total for empty metrics', () => {
  const { CustomWidgetsSection } = require('../src/components/CustomWidgetsSection.tsx');
  const html = render(CustomWidgetsSection, {
    initialWidgets: [
      {slug:'categories', title:'Deals by industry', object_slug:'deal', widget_type:'bar', metric:'count', group_by:'industry'},
      {slug:'average', title:'Average deal', object_slug:'deal', widget_type:'kpi', metric:'avg_amount_cents'},
    ],
    initialResults: {categories:[{group_key:'Hotels',value:0,record_count:0,currencies:[]}]},
  });
  assert.match(html, /Number of deals/);
  assert.match(html, /Hotels<[^]*?>0</);
  assert.match(html, /No results returned/);
  assert.doesNotMatch(html, /NaN/);
});

test('tool discovery lists names without exposing configuration or treating an unknown count as zero', () => {
  const { toolSummary } = require('../src/components/GovernancePoliciesPanel.tsx');
  assert.equal(toolSummary({}), 'Not known');
  assert.equal(toolSummary({tools:[]}), '0');
  assert.equal(toolSummary({discovered_tools_json:['Track parcel', {name:'Check delivery', description:'internal'}]}), '2 · Track parcel, Check delivery');
  assert.equal(toolSummary({tool_count:7}), '7');
});

test('recipient names require one matching address', () => {
  const { recipientName } = require('../src/components/Record360View.tsx');
  const person = {primary_email_norm:'one@example.test',first_name:'Tara',last_name:'Flores'};
  assert.equal(recipientName([person], ' ONE@example.test '), 'Tara Flores');
  assert.equal(recipientName([person,person], 'one@example.test'), 'one@example.test');
  assert.equal(recipientName([person], 'new@example.test'), 'new@example.test');
});

test('dashboard captions describe the measured cohort and closed deals', () => {
  const { CustomWidgetsSection } = require('../src/components/CustomWidgetsSection.tsx');
  const html = render(CustomWidgetsSection, {
    initialWidgets: [
      {slug:'rate', title:'Win rate', object_slug:'deal', widget_type:'kpi', metric:'win_rate'},
      {slug:'companies', title:'Companies', object_slug:'company', widget_type:'kpi', metric:'count',
        filter_json:{op:'eq',field:'lifecycle_stage',value:'prospect'}},
      {slug:'average', title:'Average deal', object_slug:'deal', widget_type:'kpi', metric:'avg_amount_cents'},
    ],
    initialResults: {
      rate:[{value:14 / 19 * 100,record_count:19}],
      companies:[{value:21,record_count:21}],
      average:[{value:100,record_count:1,currencies:['EUR']}],
    },
  });
  assert.match(html, /14 of 19 closed/);
  assert.match(html, /Prospects now/);
  assert.match(html, /All time/);
  assert.match(html, /EUR/);
  assert.doesNotMatch(html, /Won, last 12 months/);
});

test('compact meeting briefs show when the preparation was generated', () => {
  const { MeetingPrepBrief } = require('../src/components/MeetingPrepPanel.tsx');
  const prep = { title: 'Call', attendees: [], risks: [], talkingPoints: [], sources: [], corrections: [] };
  assert.doesNotMatch(render(MeetingPrepBrief, { compact: true, prep }), /Prepared /);
  const html = render(MeetingPrepBrief, { compact: true, prep: { ...prep, generatedAt: new Date().toISOString() } });
  assert.match(html, /Prepared [^<]+/);
});

function renderLeadSources(data) {
  const { SearchParamsContext } = require('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const { ReportsDashboardView } = require('../src/components/ReportsDashboardView.tsx');
  return renderToStaticMarkup(createElement(SearchParamsContext.Provider,
    { value: new URLSearchParams('tab=attribution') },
    createElement(ReportsDashboardView, { initialData: { ok: true, ...data } })));
}

function websiteActivity(overrides = {}) {
  return {
    recent_signals: [], top_forms: [], active_forms: 1, active_trackers: 1, active_booking_links: 1,
    form_and_portal_views: 10, bookings_confirmed: 1, hot_intent_signals: 0,
    qualified_web_leads: 1, grade_a_leads: 0, ...overrides,
  };
}

test('lead source rows distinguish won and lost averages, same-day results and missing outcomes', () => {
  function source(wonDays, lostDays) {
    const row = {
      bucket: 'search', label: 'Search', leads_count: 64,
      won_deals_count: wonDays == null ? 0 : 5, lost_deals_count: lostDays == null ? 0 : 2,
      avg_won_days_in_motion: wonDays, avg_lost_days_in_motion: lostDays,
      won_revenue_cents: wonDays == null ? 0 : 9640000, revenue_per_lead_cents: wonDays == null ? 0 : 150625,
    };
    return renderLeadSources({ origin_buckets: {
      buckets: [row], currency: 'USD', motion_lanes: { high_count: 8, mid_count: 7, low_count: 49, promoted_count: 0 },
      totals: {}, calibration_alerts: [], recent_loss_reasons: [],
    } });
  }
  const both = source(37, 11);
  assert.match(both, /<th>Avg\. days to close<\/th>/);
  assert.match(both, /data-label="Avg\. days to close"[^>]*>.*?>Won 37<.*?>Lost 11</s);
  assert.match(both, /All dates, excluding archived deals.*recorded days.*first contact or record creation.*last update.*Invalid dates can count as zero days/s);
  assert.match(both, /Which leads go to a person.*>8<.*Website activity and form responses unavailable.*More source details/s);
  assert.match(source(null, 0), />Lost 0</);
  assert.match(source(0, null), />Won 0</);
  assert.match(source(null, null), /data-label="Avg\. days to close"[^>]*>—</);
});

test('lead source responses remain independent of unavailable origin data', () => {
  const funnel = websiteActivity({ self_reported_sources: [{ bucket: 'referral', count: 12, tier_1_count: 3 }] });
  const html = renderLeadSources({ funnel });
  assert.match(html, /Sources unavailable.*How people say they heard of you.*Up to 8 sources by response count.*Referral.*>12</s);
  assert.doesNotMatch(html, /Which leads go to a person|Change limits|Avg\. days to close/);
  assert.match(renderLeadSources({ funnel: websiteActivity({ self_reported_sources: [] }) }), /No responses recorded/);
  const missing = renderLeadSources({ funnel: websiteActivity() });
  assert.match(missing, /Responses unavailable/);
  assert.doesNotMatch(missing, /No responses recorded|undefined top priority/);
  const noWebsite = renderLeadSources({});
  assert.match(noWebsite, /Website activity and form responses unavailable.*Try again.*More source details/s);
  assert.doesNotMatch(noWebsite, /No responses recorded|How people say they heard of you/);
});

test('lead source link counts preserve zero and explain the limit and excluded links', () => {
  const funnel = websiteActivity({ top_forms: ['lead_form', 'booking_link', 'site_tracker'].map((mode, id) => ({
    id: String(id), slug: 'example-' + id, title: 'Example ' + id, mode, access_count: id, last_accessed_at: null,
  })) });
  const html = renderLeadSources({ funnel });
  const activity = html.split('aria-label="Page and link access"')[1].split('</table>')[0];
  const rows = [...activity.matchAll(/<tr>(.*?)<\/tr>/gs)].slice(1);
  assert.deepEqual(rows.map(([, row]) => [...row.matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map(cell => cell[1])), [
    ['Example 0', 'Form', '0', '—'],
    ['Example 1', 'Booking', '1', '—'],
    ['Example 2', 'Tracker', '2', '—'],
  ]);
  assert.match(html, /Up to 8 links by access count across all dates, excluding revoked links.*repeat visits/s);
  assert.match(renderLeadSources({ funnel: websiteActivity() }), /No links to show/);
  assert.doesNotMatch(renderLeadSources({}), /No links to show/);
});

function channel(name, won, open) {
  return {
    channel: name, deal_count: 1, touch_count: 2,
    closed_won_credit_cents: won, open_pipeline_credit_cents: open,
  };
}

test('channel credit uses the returned currency, preserves zero and does not invent a total', () => {
  function credit(currency, won, open) {
    return renderLeadSources({ attribution: { currency, by_channel: [channel('email', won, open)] } });
  }
  assert.match(credit(' gbp ', 105, 202), /Won GBP 1\.05 · Open GBP 2\.02 · Total GBP 3\.07/);
  assert.match(credit('CAD', 0, 0), /Won CAD 0\.00 · Open CAD 0\.00 · Total CAD 0\.00/);
  assert.match(credit('USD', null, null), /Won — · Open — · Total —/);
  for (const missing of [undefined, null, '100', -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.match(credit('EUR', missing, 300), /Won — · Open EUR 3\.00 · Total —/);
  }
  assert.match(credit('USD', Number.MAX_SAFE_INTEGER, 1), /Won USD 90,071,992,547,409\.91 · Open USD 0\.01 · Total —/);
  for (const unsupported of [undefined, null, 123, 'ZZZ', 'JPY', 'KWD']) {
    assert.match(credit(unsupported, 202, 101), /1 deal · 2 touches.*Won — · Open — · Total —/s);
  }
});

test('channel credit hides the server ranking when any amount is unavailable', () => {
  const known = channel('email', 10, 20);
  function channels(currency, first) {
    const by_channel = Object.freeze([first, known]);
    return renderLeadSources({ attribution: { currency, by_channel } });
  }
  const complete = channels('USD', channel('referral', 99, 100));
  assert.match(complete, /Referral · 1 deal.*Email · 1 deal/s);
  for (const html of [
    channels('USD', channel('referral', null, 100)),
    channels('USD', channel('referral', 99, '100')),
    channels('USD', channel('referral', Number.MAX_SAFE_INTEGER, 1)),
    channels(null, channel('referral', 99, 100)),
  ]) {
    assert.match(html, /Email · 1 deal.*Referral · 1 deal/s);
  }
});

test('channel credit labels preview and separates an empty result from an unavailable one', () => {
  const empty = renderLeadSources({ attribution: { currency: 'USD', by_channel: [] } });
  assert.match(empty, /Channel credit · All dates.*Lost deals.*exchange rate.*Missing prices count as zero.*default to USD.*No channel credit to show/s);
  assert.doesNotMatch(empty, /No recorded touches|Sample data/);
  const row = channel('email', 202, 101);
  const sample = renderLeadSources({ previewMode: true, attribution: { currency: 'USD', by_channel: [row] } });
  assert.match(sample, /Channel credit · All dates · Sample data.*Total USD 3\.03/s);
  const counts = renderLeadSources({ attribution: {
    currency: 'EUR', by_channel: [{ ...row, deal_count: null, touch_count: 0 }],
  } });
  assert.match(counts, /Email · — deals · 0 touches.*Total EUR 3\.03/s);
  assert.doesNotMatch(counts, /Sample data|Total USD/);
  for (const by_channel of [null, [null], [row, row], [{ ...row, channel: ' ' }]]) {
    const html = renderLeadSources({ attribution: { currency: 'USD', by_channel } });
    assert.match(html, /Channel attribution unavailable/);
    assert.doesNotMatch(html, /No channel credit to show|Total USD/);
  }
});
