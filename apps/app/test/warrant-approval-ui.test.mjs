import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();

const STUB_NEXT_NAV = 'stub:warrant-next-navigation';
registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier === 'next/navigation') {
      return { url: STUB_NEXT_NAV, format: 'commonjs', shortCircuit: true };
    }
    return next(specifier, context);
  },
  load: (url, context, next) => {
    if (url === STUB_NEXT_NAV) {
      return {
        format: 'commonjs',
        source: `
          exports.useRouter = () => ({ push() {}, refresh() {}, replace() {}, back() {} });
          exports.usePathname = () => '/governance';
          exports.useSearchParams = () => new URLSearchParams(globalThis.__warrantTestSearch ?? '');
        `,
        shortCircuit: true,
      };
    }
    return next(url, context);
  },
});

const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { NextRequest } = require('next/server');

const {
  WarrantApprovalPanel,
  describeWarrantAction,
  formatDigestPreview,
  formatWarrantActor,
  parseWarrantReceipt,
  parseWarrantTargetLink,
  resolveEffectiveWarrantStatus,
  resolveFocusedWarrantRefreshId,
} = require('../src/components/WarrantApprovalPanel.tsx');
const { GovernanceView } = require('../src/components/GovernanceView.tsx');
const {
  CadenceApprovalPanel,
  resolveCadenceDecisionOutcome,
  submitCadenceProposalDecision,
} = require('../src/components/CadenceApprovalPanel.tsx');
const { standalonePostSignInPath } = require('../src/lib/sign-in.ts');
const {
  fetchPendingWarrants,
  fetchWarrantByActionId,
  getPreviewWarrants,
} = require('../src/lib/crm-api.ts');
const { sealStandaloneSessionCookie } = require('../src/lib/standalone-session.ts');
const crmProxy = require('../src/app/api/crm/[...path]/route.ts');

const TEST_SECRET = 'standalone_warrant_ui_test_secret_at_least_32_bytes_ok';

function sampleWarrant(overrides = {}) {
  return {
    id: '01890000-0000-7000-8000-000000009901',
    org_id: 'org_acme',
    action_id: 'act_local_6f72675f61636d65_deadbeef0123456789abcdef',
    action: 'crm.update.deal',
    target: 'deal:01944444-3000-7000-8000-000000000001',
    subject: 'org:org_acme',
    input_digest_sha256: 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0',
    status: 'pending',
    requested_by: 'agent:deal_closer_bot',
    requested_actor_kind: 'agent',
    approved_by: null,
    summary: 'Move Bluebird Coffee Q4 Rollout to closed_won',
    reason: null,
    expires_at: '2099-01-01T12:00:00.000Z',
    consumed_at: null,
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  };
}

function withSearch(search, fn) {
  const prev = globalThis.__warrantTestSearch;
  globalThis.__warrantTestSearch = search;
  try {
    return fn();
  } finally {
    globalThis.__warrantTestSearch = prev;
  }
}

describe('warrant domain helpers', () => {
  it('maps governed action keys to human-readable labels and business consequences', () => {
    assert.match(describeWarrantAction('crm.quote.send').consequence, /Send quote externally to buyer/);
    assert.match(describeWarrantAction('crm.issue_quote').consequence, /Send quote externally to buyer/);
    assert.match(describeWarrantAction('crm.deal.close_won').label, /Move deal to Closed Won/);
    assert.match(describeWarrantAction('crm.update.deal', 'Move deal to closed_won').label, /Move deal to Closed Won/);
    assert.match(describeWarrantAction('crm.bulk.mutate').label, /Bulk record mutation/);
    assert.match(describeWarrantAction('crm.record.merge').label, /Merge CRM records/);
    assert.match(describeWarrantAction('crm.merge_records').label, /Merge CRM records/);
    assert.match(describeWarrantAction('crm.email.send').label, /Send external email/);
    assert.equal(describeWarrantAction('crm.send.cadence_email').label, 'Send cadence email');
    assert.equal(describeWarrantAction('crm.send.cadence_email').riskLabel, 'External send');
    assert.equal(describeWarrantAction('crm.cadence.send').label, 'Send cadence email');
    assert.equal(describeWarrantAction('crm.cadence.send').riskLabel, 'External send');
  });

  it('links deal, company, and person UUID targets directly and routes quote targets to their parent deal or plain text', () => {
    const deal = parseWarrantTargetLink('deal:01944444-3000-7000-8000-000000000001');
    assert.equal(deal.href, '/records/deal/01944444-3000-7000-8000-000000000001');

    const quoteWithoutDeal = parseWarrantTargetLink('quote:01944444-5000-7000-8000-000000000001');
    assert.equal(quoteWithoutDeal.href, null);
    assert.equal(quoteWithoutDeal.objectSlug, null);

    const quoteWithOrgSubject = parseWarrantTargetLink(
      'quote:01944444-5000-7000-8000-000000000001',
      'org:org_demo',
    );
    assert.equal(quoteWithOrgSubject.href, null);

    const quoteWithDealSubject = parseWarrantTargetLink(
      'quote:01944444-5000-7000-8000-000000000001',
      'deal:01944444-3000-7000-8000-000000000001',
    );
    assert.equal(quoteWithDealSubject.href, '/records/deal/01944444-3000-7000-8000-000000000001');
    assert.equal(quoteWithDealSubject.objectSlug, 'deal');
    assert.match(quoteWithDealSubject.label, /deal/i);

    const company = parseWarrantTargetLink('company:01944444-1000-7000-8000-000000000001');
    assert.equal(company.href, '/records/company/01944444-1000-7000-8000-000000000001');

    const person = parseWarrantTargetLink('person:01944444-2000-7000-8000-000000000001');
    assert.equal(person.href, '/records/person/01944444-2000-7000-8000-000000000001');

    const nonRecord = parseWarrantTargetLink('field:deal.margin_pct');
    assert.equal(nonRecord.href, null);
  });

  it('tracks promoted queue warrants on inbox refresh and preserves warrant deep links across standalone sign-in', () => {
    assert.equal(
      resolveFocusedWarrantRefreshId({ action_id: 'act_local_promoted' }, undefined),
      'act_local_promoted',
    );
    assert.equal(
      resolveFocusedWarrantRefreshId({ action_id: 'act_local_promoted' }, 'act_local_url'),
      'act_local_promoted',
    );
    assert.equal(resolveFocusedWarrantRefreshId(null, 'act_local_url'), 'act_local_url');
    assert.equal(resolveFocusedWarrantRefreshId(null, undefined), null);

    // In-place standalone sign-in gate on /governance?warrant=... preserves full path + query
    assert.equal(
      standalonePostSignInPath('/governance', '?warrant=act_local_123'),
      '/governance?warrant=act_local_123',
    );
    assert.equal(
      standalonePostSignInPath('/governance', '?warrant=act_local_123&_rsc=transient'),
      '/governance?warrant=act_local_123',
    );

    // /sign-in honors safe relative ?next= targets and rejects unsafe or loop targets
    assert.equal(standalonePostSignInPath('/sign-in', ''), '/today');
    assert.equal(
      standalonePostSignInPath('/sign-in', '?next=%2Fgovernance%3Fwarrant%3Dact_local_123'),
      '/governance?warrant=act_local_123',
    );
    for (const unsafe of [
      '//evil.example/phish',
      'https://evil.example/phish',
      '/%2f/evil.example',
      '/api/crm/warrants/pending',
      '/sign-in',
      '/sign-in?next=/today',
    ]) {
      assert.equal(
        standalonePostSignInPath('/sign-in', `?next=${encodeURIComponent(unsafe)}`),
        '/today',
        `expected unsafe next=${unsafe} to fall back to /today`,
      );
    }
  });

  it('detects expired pending and approved warrants and parses execution receipts', () => {
    const now = Date.parse('2027-01-01T12:00:00.000Z');
    assert.equal(
      resolveEffectiveWarrantStatus({ status: 'pending', expires_at: '2027-01-01T11:59:00.000Z' }, now),
      'expired',
    );
    assert.equal(
      resolveEffectiveWarrantStatus({ status: 'pending', expires_at: '2027-01-01T12:15:00.000Z' }, now),
      'pending',
    );
    assert.equal(
      resolveEffectiveWarrantStatus({ status: 'consumed', expires_at: '2027-01-01T11:00:00.000Z' }, now),
      'consumed',
    );
    assert.deepEqual(parseWarrantReceipt('receipt:succeeded:deal_123'), {
      outcome: 'succeeded',
      providerRef: 'deal_123',
    });
    assert.equal(parseWarrantReceipt('Missing signed PO'), null);
    assert.equal(formatWarrantActor('agent:deal_closer_bot', 'agent').isAgent, true);
    assert.match(formatDigestPreview('a1b2c3d4e5f60718293a4b5c6d7e8f90'), /^sha256:a1b2c3d4e5f6…/);
  });
});

describe('WarrantApprovalPanel and GovernanceView deep-link rendering', () => {
  it('renders deep-linked pending warrant with action consequence, actor, target link, digest, and active Approve/Reject buttons', () => {
    const w = sampleWarrant();
    const html = withSearch(`warrant=${encodeURIComponent(w.action_id)}`, () =>
      renderToStaticMarkup(
        createElement(GovernanceView, {
          section: 'agents',
          initialData: { ok: true, principals: [] },
          initialWarrants: [w],
          focusedWarrantId: w.action_id,
          focusedWarrant: w,
          warrantMode: 'local',
          initialNowMs: Date.parse('2027-01-01T10:05:00.000Z'),
        }),
      ),
    );

    assert.match(html, /Approvals inbox/);
    assert.match(html, /Move deal to Closed Won/);
    assert.match(html, new RegExp(w.action_id));
    assert.match(html, /deal_closer_bot/);
    assert.match(html, /href="\/records\/deal\/01944444-3000-7000-8000-000000000001"/);
    assert.match(html, /org:org_acme/);
    assert.match(html, /sha256:a1b2c3d4e5f6/);
    assert.match(html, /<button[^>]*>Approve<\/button>/);
    assert.match(html, /<button[^>]*>Reject<\/button>/);
    assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>Approve<\/button>/);
  });

  it('disables Approve/Reject and displays clear state for approved, consumed, rejected, expired, and missing warrants', () => {
    const nowMs = Date.parse('2027-01-01T12:00:00.000Z');

    const consumedHtml = renderToStaticMarkup(
      createElement(WarrantApprovalPanel, {
        warrantMode: 'local',
        focusedWarrantId: 'act_local_consumed',
        focusedWarrant: sampleWarrant({
          action_id: 'act_local_consumed',
          status: 'consumed',
          approved_by: 'user:admin-1',
          consumed_at: '2027-01-01T11:30:00.000Z',
          reason: 'receipt:succeeded:deal_abc',
        }),
        initialWarrants: [],
        initialNowMs: nowMs,
      }),
    );
    assert.match(consumedHtml, /Consumed/);
    assert.match(consumedHtml, /Executed and consumed/);
    assert.match(consumedHtml, /deal_abc/);
    assert.match(consumedHtml, /<button[^>]*disabled=""[^>]*>Approve<\/button>/);
    assert.match(consumedHtml, /<button[^>]*disabled=""[^>]*>Reject<\/button>/);

    const rejectedHtml = renderToStaticMarkup(
      createElement(WarrantApprovalPanel, {
        warrantMode: 'local',
        focusedWarrantId: 'act_local_rejected',
        focusedWarrant: sampleWarrant({
          action_id: 'act_local_rejected',
          status: 'rejected',
          approved_by: 'user:admin-1',
          reason: 'Missing signed PO',
        }),
        initialWarrants: [],
        initialNowMs: nowMs,
      }),
    );
    assert.match(rejectedHtml, /Rejected/);
    assert.match(rejectedHtml, /Missing signed PO/);
    assert.match(rejectedHtml, /<button[^>]*disabled=""[^>]*>Approve<\/button>/);

    const expiredHtml = renderToStaticMarkup(
      createElement(WarrantApprovalPanel, {
        warrantMode: 'local',
        focusedWarrantId: 'act_local_expired',
        focusedWarrant: sampleWarrant({
          action_id: 'act_local_expired',
          status: 'pending',
          expires_at: '2027-01-01T11:00:00.000Z',
        }),
        initialWarrants: [],
        initialNowMs: nowMs,
      }),
    );
    assert.match(expiredHtml, /Expired/);
    assert.match(expiredHtml, /<button[^>]*disabled=""[^>]*>Approve<\/button>/);

    const missingHtml = renderToStaticMarkup(
      createElement(WarrantApprovalPanel, {
        warrantMode: 'local',
        focusedWarrantId: 'act_local_missing_999',
        focusedWarrant: null,
        focusedWarrantNotFound: true,
        initialWarrants: [],
        initialNowMs: nowMs,
      }),
    );
    assert.match(missingHtml, /Approval request not found/);
    assert.match(missingHtml, /act_local_missing_999/);
    assert.doesNotMatch(missingHtml, />Approve<\/button>/);

    const unauthHtml = renderToStaticMarkup(
      createElement(WarrantApprovalPanel, {
        warrantMode: 'unauthorized',
        focusedWarrantId: 'act_local_secret',
        initialWarrants: [],
      }),
    );
    assert.match(unauthHtml, /Administrator sign-in required/);
    assert.match(unauthHtml, /data-hydrated="false"/);
    assert.doesNotMatch(unauthHtml, />Approve<\/button>/);
  });

  it('keeps WarrantApprovalPanel in one stable GovernanceView tree slot when initialWarrants transitions from 1 to 0', () => {
    const w = sampleWarrant();
    const renderGovernance = (initialWarrants, warrantMode) =>
      withSearch('', () =>
        renderToStaticMarkup(
          createElement(GovernanceView, {
            section: 'agents',
            initialData: { ok: true, principals: [] },
            initialWarrants,
            warrantMode,
            initialNowMs: Date.parse('2027-01-01T10:05:00.000Z'),
          }),
        ),
      );

    for (const warrantMode of ['local', undefined]) {
      const withOne = renderGovernance([w], warrantMode);
      const withZero = renderGovernance([], warrantMode);

      for (const [label, html] of [
        ['1 pending warrant', withOne],
        ['0 pending warrants', withZero],
      ]) {
        const inboxMatches = html.match(/aria-label="Standalone warrant approvals"/g) ?? [];
        assert.equal(inboxMatches.length, 1, `${label} (mode=${String(warrantMode)}) should render inbox once`);
        const newAgentIdx = html.indexOf('New agent');
        const inboxIdx = html.indexOf('aria-label="Standalone warrant approvals"');
        const agentsCopyIdx = html.indexOf('Open an agent to pause it in CRM.');
        const autonomyIdx = html.indexOf('How far each may go');
        assert.ok(newAgentIdx !== -1 && inboxIdx !== -1 && agentsCopyIdx !== -1 && autonomyIdx !== -1);
        assert.ok(
          newAgentIdx < inboxIdx && inboxIdx < agentsCopyIdx && agentsCopyIdx < autonomyIdx,
          `${label} (mode=${String(warrantMode)}) must keep WarrantApprovalPanel in the same JSX position`,
        );
      }
    }
  });

  it('never renders broken /records/quote/... links for preview or unlinked quote warrants', () => {
    const previewHtml = renderToStaticMarkup(
      createElement(WarrantApprovalPanel, {
        warrantMode: 'preview',
        initialWarrants: getPreviewWarrants(Date.parse('2027-01-01T10:05:00.000Z')),
        initialNowMs: Date.parse('2027-01-01T10:05:00.000Z'),
      }),
    );
    assert.doesNotMatch(previewHtml, /\/records\/quote\//);
    assert.match(previewHtml, /href="\/records\/deal\/01944444-3000-7000-8000-000000000001"/);
    assert.match(previewHtml, /Quote on deal/);

    const orphanQuoteHtml = renderToStaticMarkup(
      createElement(WarrantApprovalPanel, {
        warrantMode: 'local',
        initialWarrants: [
          sampleWarrant({
            action: 'crm.issue_quote',
            target: 'quote:01944444-5000-7000-8000-000000000001',
            subject: 'org:org_acme',
          }),
        ],
        initialNowMs: Date.parse('2027-01-01T10:05:00.000Z'),
      }),
    );
    assert.doesNotMatch(orphanQuoteHtml, /\/records\/quote\//);
    assert.doesNotMatch(orphanQuoteHtml, /\/records\/deal\//);
    assert.match(orphanQuoteHtml, /quote:01944444-5000-7000-8000-000000000001/);
  });
});

describe('warrant BFF proxy and server fetch helpers', () => {
  it('supports interactive preview-mode warrant list, detail, approve, and reject when CRM_API_URL is unset', async (t) => {
    const prevBase = process.env.CRM_API_URL;
    const prevPreview = process.env.ARCHWAY_PREVIEW_MODE;
    t.after(() => {
      if (prevBase === undefined) delete process.env.CRM_API_URL;
      else process.env.CRM_API_URL = prevBase;
      if (prevPreview === undefined) delete process.env.ARCHWAY_PREVIEW_MODE;
      else process.env.ARCHWAY_PREVIEW_MODE = prevPreview;
    });
    delete process.env.CRM_API_URL;
    delete process.env.ARCHWAY_PREVIEW_MODE;

    const sample = getPreviewWarrants();
    const pendingId = sample[0].action_id;
    const consumedId = sample[1].action_id;

    // SSR helpers return preview mode safely
    const ssrList = await fetchPendingWarrants({ status: 'pending' });
    assert.equal(ssrList.mode, 'preview');
    assert.equal(ssrList.warrants.length, 1);
    assert.equal(ssrList.warrants[0].action_id, pendingId);

    const ssrDetail = await fetchWarrantByActionId(pendingId);
    assert.equal(ssrDetail.mode, 'preview');
    assert.equal(ssrDetail.warrant?.action_id, pendingId);

    const ssrMissing = await fetchWarrantByActionId('act_local_does_not_exist');
    assert.equal(ssrMissing.notFound, true);
    assert.equal(ssrMissing.warrant, null);

    // BFF preview routes work without 404 errors
    const listRes = await crmProxy.GET(new NextRequest('http://127.0.0.1:3020/api/crm/warrants/pending?status=pending'), {
      params: Promise.resolve({ path: ['warrants', 'pending'] }),
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.ok, true);
    assert.equal(listJson.previewMode, true);
    assert.equal(listJson.warrants.length, 1);

    const detailRes = await crmProxy.GET(new NextRequest(`http://127.0.0.1:3020/api/crm/warrants/${pendingId}`), {
      params: Promise.resolve({ path: ['warrants', pendingId] }),
    });
    assert.equal(detailRes.status, 200);
    assert.equal((await detailRes.json()).warrant.action_id, pendingId);

    const approveRes = await crmProxy.POST(
      new NextRequest(`http://127.0.0.1:3020/api/crm/warrants/${pendingId}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ path: ['warrants', pendingId, 'approve'] }) },
    );
    assert.equal(approveRes.status, 200);
    const approveJson = await approveRes.json();
    assert.equal(approveJson.status, 'approved');
    assert.match(approveJson.warrant_token, /^war_local_v1\./);
    assert.equal(approveRes.headers.get('cache-control'), 'no-store');

    const rejectRes = await crmProxy.POST(
      new NextRequest(`http://127.0.0.1:3020/api/crm/warrants/${pendingId}/reject`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'Waiting on finance' }),
      }),
      { params: Promise.resolve({ path: ['warrants', pendingId, 'reject'] }) },
    );
    assert.equal(rejectRes.status, 200);
    const rejectJson = await rejectRes.json();
    assert.equal(rejectJson.status, 'rejected');
    assert.equal(rejectJson.warrant.reason, 'Waiting on finance');

    const approveConsumed = await crmProxy.POST(
      new NextRequest(`http://127.0.0.1:3020/api/crm/warrants/${consumedId}/approve`, {
        method: 'POST',
      }),
      { params: Promise.resolve({ path: ['warrants', consumedId, 'approve'] }) },
    );
    assert.equal(approveConsumed.status, 409);

    const missingDetail = await crmProxy.GET(new NextRequest('http://127.0.0.1:3020/api/crm/warrants/act_missing'), {
      params: Promise.resolve({ path: ['warrants', 'act_missing'] }),
    });
    assert.equal(missingDetail.status, 404);
  });

  it('forwards live /api/crm/warrants/* with standalone session cookies and returns unauthorized mode on 403 without throwing', async (t) => {
    const prevEnv = {
      CRM_API_URL: process.env.CRM_API_URL,
      ARCHWAY_CRM_SESSION_SECRET: process.env.ARCHWAY_CRM_SESSION_SECRET,
      ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL: process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL,
      ARCHWAY_CONSOLE_URL: process.env.ARCHWAY_CONSOLE_URL,
      ARCHWAY_PREVIEW_MODE: process.env.ARCHWAY_PREVIEW_MODE,
    };
    t.after(() => {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    delete process.env.ARCHWAY_CONSOLE_URL;
    delete process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL;
    delete process.env.ARCHWAY_PREVIEW_MODE;
    process.env.CRM_API_URL = 'http://127.0.0.1:4299';
    process.env.ARCHWAY_CRM_SESSION_SECRET = TEST_SECRET;

    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET', headers: init?.headers ?? {} });
      if (String(url).endsWith('/approve')) {
        return new Response(
          JSON.stringify({
            ok: true,
            actionId: 'act_local_123',
            status: 'approved',
            warrant_token: 'war_local_v1.act_local_123.sig',
            expires_at: '2099-01-01T00:00:00.000Z',
            warrant: sampleWarrant({ action_id: 'act_local_123', status: 'approved' }),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, mode: 'local', warrant: sampleWarrant({ action_id: 'act_local_123' }) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const sealed = sealStandaloneSessionCookie(
      {
        token: 'acrm_usr.admin_payload.admin_sig',
        user: {
          id: '00000000-0000-4000-8000-000000000042',
          orgId: 'org_acme',
          email: 'admin@acme.example',
          name: 'Alice Admin',
          role: 'admin',
        },
        expiresAtMs: Date.now() + 3600_000,
      },
      { secure: false },
    );

    const detailRes = await crmProxy.GET(
      new NextRequest('http://127.0.0.1:3020/api/crm/warrants/act_local_123', {
        headers: { cookie: `${sealed.name}=${sealed.value}` },
      }),
      { params: Promise.resolve({ path: ['warrants', 'act_local_123'] }) },
    );
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.headers.get('cache-control'), 'no-store');
    assert.equal(calls[0].url, 'http://127.0.0.1:4299/v1/warrants/act_local_123');
    assert.equal(calls[0].headers.authorization, 'Bearer acrm_usr.admin_payload.admin_sig');

    const approveRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/warrants/act_local_123/approve', {
        method: 'POST',
        headers: { cookie: `${sealed.name}=${sealed.value}`, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ path: ['warrants', 'act_local_123', 'approve'] }) },
    );
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.headers.get('cache-control'), 'no-store');
    assert.equal(calls[1].url, 'http://127.0.0.1:4299/v1/warrants/act_local_123/approve');
    assert.equal(calls[1].method, 'POST');
    assert.equal(calls[1].headers.authorization, 'Bearer acrm_usr.admin_payload.admin_sig');

    // Without auth cookie in SSR context, fetchPendingWarrants / fetchWarrantByActionId return unauthorized instead of throwing
    const unauthList = await fetchPendingWarrants();
    assert.equal(unauthList.mode, 'unauthorized');
    assert.deepEqual(unauthList.warrants, []);

    const unauthDetail = await fetchWarrantByActionId('act_local_123');
    assert.equal(unauthDetail.mode, 'unauthorized');
    assert.equal(unauthDetail.warrant, null);
  });
});

describe('CadenceApprovalPanel and GovernanceView cadence_send rendering (P0-8)', () => {
  it('renders cadence_send proposal with recipient email, sender mailbox, cadence slug, step, subject, body, and Approve & Send / Decline buttons', () => {
    const cadenceProposal = {
      id: '01890000-0000-7000-8000-00000000c001',
      kind: 'cadence_send',
      intent: 'cadence_step_send',
      risk: 'high',
      status: 'pending',
      object_slug: 'person',
      record_id: '01944444-2000-7000-8000-000000000001',
      person_id: '01944444-2000-7000-8000-000000000001',
      headline: 'Approve cadence step 1 email to alice@buyer.example',
      rationale: 'Agent-originated cadence step requires approval.',
      draft_reply_subject: 'Quick intro, Alice',
      draft_reply_text: 'Hi Alice, sharing our follow-up note.',
      payload_json: {
        cadence_run_id: '01944444-9000-7000-8000-000000000001',
        cadence_slug: 'outbound_intro',
        step_index: 0,
        step_number: 1,
        total_steps: 2,
        mailbox_id: '01944444-8000-7000-8000-000000000001',
        mailbox_email: 'founder@acme.example',
        recipient_email: 'alice@buyer.example',
        subject: 'Quick intro, Alice',
        body_text: 'Hi Alice, sharing our follow-up note.',
        origin_actor_type: 'agent',
      },
    };
    const html = withSearch('proposal=01890000-0000-7000-8000-00000000c001', () =>
      renderToStaticMarkup(
        createElement(CadenceApprovalPanel, {
          initialProposals: [cadenceProposal],
          focusedProposalId: cadenceProposal.id,
        }),
      ),
    );
    assert.match(html, /Cadence Send Approvals/);
    assert.match(html, /alice@buyer\.example/);
    assert.match(html, /founder@acme\.example/);
    assert.match(html, /outbound_intro/);
    assert.match(html, /Step 1 of 2/);
    assert.match(html, /Quick intro, Alice/);
    assert.match(html, /Hi Alice, sharing our follow-up note\./);
    assert.match(html, /Agent-enrolled/);
    assert.match(html, /Approve &amp; Send/);
    assert.match(html, /Decline/);
  });

  it('handles HTTP 202 pending_approval on Approve by rendering approvalUrl notice instead of falsely claiming email was sent', async () => {
    const cadenceProposal = {
      id: '01890000-0000-7000-8000-00000000c202',
      kind: 'cadence_send',
      intent: 'cadence_step_send',
      risk: 'high',
      status: 'pending',
      object_slug: 'person',
      record_id: '01944444-2000-7000-8000-000000000001',
      person_id: '01944444-2000-7000-8000-000000000001',
      headline: 'Approve cadence step 2 email to rep-lead@buyer.example',
      rationale: 'Requires admin Action Ledger warrant.',
      draft_reply_subject: 'Follow up on rollout',
      draft_reply_text: 'Checking in on the rollout timeline.',
      payload_json: {
        cadence_run_id: '01944444-9000-7000-8000-000000000202',
        cadence_slug: 'enterprise_follow_up',
        step_index: 1,
        step_number: 2,
        total_steps: 3,
        mailbox_id: '01944444-8000-7000-8000-000000000001',
        mailbox_email: 'rep@acme.example',
        recipient_email: 'rep-lead@buyer.example',
        subject: 'Follow up on rollout',
        body_text: 'Checking in on the rollout timeline.',
        origin_actor_type: 'agent',
      },
    };

    const approvalUrl = '/governance?warrant=act_local_rep_cadence_202';
    const submitted = await submitCadenceProposalDecision(cadenceProposal, 'approve', async () =>
      new Response(
        JSON.stringify({
          ok: true,
          status: 'pending_approval',
          actionId: 'act_local_rep_cadence_202',
          approvalUrl,
        }),
        { status: 202, headers: { 'content-type': 'application/json' } },
      ),
    );

    assert.equal(submitted.outcome.kind, 'pending_approval');
    assert.equal(submitted.outcome.notice.tone, 'warn');
    assert.equal(submitted.outcome.notice.actionUrl, approvalUrl);
    assert.match(submitted.outcome.notice.text, /Action Ledger approval required/);
    assert.match(submitted.outcome.notice.text, /No email has been sent yet/);
    assert.doesNotMatch(submitted.outcome.notice.text, /Approved and sent/i);

    const html = withSearch(`proposal=${cadenceProposal.id}`, () =>
      renderToStaticMarkup(
        createElement(CadenceApprovalPanel, {
          initialProposals: [cadenceProposal],
          focusedProposalId: cadenceProposal.id,
          initialNotice: submitted.outcome.notice,
        }),
      ),
    );
    assert.match(html, /href="\/governance\?warrant=act_local_rep_cadence_202"/);
    assert.match(html, /Approve in Action Ledger/);
    assert.match(html, /No email has been sent yet/);
    assert.doesNotMatch(html, /Approved and sent/i);

    // Unsafe approvalUrl protocols are stripped and non-executed 200 never claims sent
    const unsafeOutcome = resolveCadenceDecisionOutcome(
      'approve',
      { stepNumber: 2, recipientEmail: 'rep-lead@buyer.example' },
      true,
      202,
      {
        ok: true,
        status: 'pending_approval',
        actionId: 'act_local_unsafe',
        approvalUrl: 'javascript:alert(1)',
      },
    );
    assert.equal(unsafeOutcome.kind, 'pending_approval');
    assert.equal(unsafeOutcome.notice.actionUrl, undefined);

    const nonExecOutcome = resolveCadenceDecisionOutcome(
      'approve',
      { stepNumber: 2, recipientEmail: 'rep-lead@buyer.example' },
      true,
      200,
      { ok: true, status: 'approved' },
    );
    assert.equal(nonExecOutcome.kind, 'error');
    assert.doesNotMatch(nonExecOutcome.notice.text, /Approved and sent/i);
  });
});
