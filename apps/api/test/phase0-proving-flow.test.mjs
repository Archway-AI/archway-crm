import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it, before, after } from 'node:test';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmRepository,
  withOrgTx,
} from '@archwayai/crm-db';
import { ResendMailTransport, verifySignedReplyTo } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

/** In-memory Action Ledger v2 test harness honoring the 4-endpoint single-use warrant contract */
class MockActionLedger {
  constructor() {
    this.actions = new Map();
    this.seq = 0;
  }

  async propose(input) {
    const id = `act_${++this.seq}`;
    this.actions.set(id, { ...input, status: 'pending_approval', warrant: null, consumed: false });
    return { status: 'pending_approval', actionId: id, approvalUrl: `https://cockpit.archway.local/requests/${id}` };
  }

  approveAsHuman(actionId) {
    const act = this.actions.get(actionId);
    if (!act) throw new Error('unknown action');
    const token = `war_v1_${actionId}_signed_human`;
    act.status = 'approved';
    act.warrant = token;
    return token;
  }

  async verifyWarrant(warrantToken, expectedAction) {
    for (const [id, act] of this.actions) {
      if (act.warrant === warrantToken) {
        if (act.consumed) return { valid: false, actionId: id, warrantToken, reason: 'warrant_already_consumed' };
        if (act.action !== expectedAction) return { valid: false, actionId: id, warrantToken, reason: 'action_mismatch' };
        return { valid: true, actionId: id, warrantToken };
      }
    }
    return { valid: false, actionId: '', warrantToken, reason: 'unknown_warrant' };
  }

  async complete(actionId, warrantToken, outcome, providerRef) {
    const act = this.actions.get(actionId);
    if (!act || act.warrant !== warrantToken || act.consumed) throw new Error('Invalid warrant on complete');
    act.consumed = true;
    act.outcome = outcome;
    act.providerRef = providerRef;
    const receiptId = `rcpt_${actionId}_${outcome}`;
    act.receiptId = receiptId;
    return { receiptId, status: outcome };
  }
}

describe('Phase 0 Proving Flow: Postgres 18 FORCE RLS + Enterprise API Primitives + Flows/Ledger/Resend', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const APP_PW = 'crm_phase0_e2e_app_secret_2026';
  let adminPool;
  let appPool;
  let api;
  let events;
  let ledger;
  let resendPayloads = [];

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, { appRole: 'crm_app', appPassword: APP_PW });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = APP_PW;
    appPool = createCrmPool(parsed.toString());

    // Refuse privileged admin role; accept least-privilege crm_app
    await assert.rejects(() => assertNonPrivilegedRuntimeRole(adminPool), /privileged PostgreSQL role/);
    const roleCheck = await assertNonPrivilegedRuntimeRole(appPool);
    assert.equal(roleCheck.role, 'crm_app');

    ledger = new MockActionLedger();
    resendPayloads = [];
    const resend = new ResendMailTransport('re_mock_sandbox_key', {
      fetch: async (_url, init) => {
        resendPayloads.push({
          headers: init?.headers,
          body: JSON.parse(String(init?.body ?? '{}')),
        });
        return new Response(JSON.stringify({ id: `re_msg_${resendPayloads.length}` }), { status: 200 });
      },
    });

    const built = createCrmApp({
      repo: new CrmRepository(appPool),
      mail: resend,
      mailFrom: 'wholesale@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'reply_hmac_secret_2026',
      ledger,
      auth: { standaloneToken: 'dev_tok_phase0', defaultOrgId: 'org_phase0' },
    });
    api = built.app;
    events = built.events;
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  function req(path, opts = {}) {
    const headers = {
      authorization: 'Bearer dev_tok_phase0',
      'x-archway-org-id': opts.orgId ?? 'org_phase0',
      'x-archway-role': opts.role ?? 'admin',
      'x-archway-actor-id': opts.actorId ?? 'rep_alice',
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
      ...(opts.headers ?? {}),
    };
    return api.request(path, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  }

  it('executes full crm.b2b_deal_to_provision proving flow with RLS, Composite, Upsert, Stage Gates, Quotes, Merge, History & Bulk Jobs', async () => {
    // 1. GitOps Config Apply (dry_run -> plan_hash -> apply -> CAS conflict)
    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    const planRes = await (await req('/v1/config', { method: 'PUT', body: { pack, dryRun: true } })).json();
    assert.equal(planRes.ok, true);
    assert.equal(planRes.applied, false);

    const applyRes = await (
      await req('/v1/config', {
        method: 'PUT',
        body: { pack, dryRun: false, expectedPlanHash: planRes.plan.plan_hash },
      })
    ).json();
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.applied, true);
    assert.equal(applyRes.revision, planRes.plan.to_revision);

    // Stale expectedRevision returns 409 Conflict
    const conflictRes = await req('/v1/config', {
      method: 'PUT',
      body: { pack, dryRun: false, expectedRevision: 'cfg_0000000000000000' },
    });
    assert.equal(conflictRes.status, 409);

    // 2. Atomic Composite Multi-Object Write (Company + Person + Deal + Custom Contract + Buying Committee Champion)
    const compRes = await (
      await req('/v1/composite', {
        method: 'POST',
        body: {
          rollbackOnFail: true,
          operations: [
            {
              refId: 'co',
              op: 'upsert',
              object: 'company',
              uniqueField: 'domain_norm',
              data: { name: 'Acme Retail', domain_norm: 'https://www.AcmeRetail.com', industry: 'retail' },
            },
            {
              refId: 'vp',
              op: 'upsert',
              object: 'person',
              uniqueField: 'primary_email_norm',
              data: {
                first_name: 'Jane',
                last_name: 'Buyer',
                primary_email_norm: 'Jane@AcmeRetail.com',
                title: 'VP Buying',
                company_id: '@co.id',
              },
            },
            {
              refId: 'deal',
              op: 'create',
              object: 'deal',
              data: {
                title: 'Acme Q1 Wholesale Rollout',
                pipeline_slug: 'wholesale',
                stage_slug: 'sample_review',
                amount_cents: 50000, // intentionally below $1,000 gate first!
                currency: 'USD',
                company_id: '@co.id',
                primary_person_id: '@vp.id',
              },
            },
            {
              refId: 'wc',
              op: 'upsert',
              object: 'wholesale_contract',
              uniqueField: 'contract_code',
              data: {
                display_name: 'Acme Wholesale Agreement',
                contract_code: 'WC-2026-001',
                tier: 'enterprise',
                annual_contract_value: 48000,
                net_terms_days: 45,
                is_active: true,
                tax_exempt_cert: 'TX-99881',
              },
            },
            {
              refId: 'link',
              op: 'link',
              data: {
                relation_slug: 'deal_buying_committee',
                source_object_slug: 'deal',
                source_record_id: '@deal.id',
                target_object_slug: 'person',
                target_record_id: '@vp.id',
                role: 'champion',
              },
            },
          ],
        },
      })
    ).json();
    assert.equal(compRes.ok, true);
    const companyId = compRes.results.co.id;
    const dealId = compRes.results.deal.id;
    const wcId = compRes.results.wc.id;

    // 2b. Verify Composite Rollback leaves ZERO orphan rows when an op violates validation rule (net_terms_days > 90)
    const badComp = await req('/v1/composite', {
      method: 'POST',
      body: {
        rollbackOnFail: true,
        operations: [
          { refId: 'orphan', op: 'create', object: 'company', data: { name: 'Should Rollback', domain_norm: 'rollback-test.example' } },
          { refId: 'bad_wc', op: 'create', object: 'wholesale_contract', data: { contract_code: 'WC-BAD', net_terms_days: 120 } },
        ],
      },
    });
    assert.equal(badComp.status, 422);
    const checkOrphan = await (
      await req('/v1/objects/company/query', {
        method: 'POST',
        body: { filter: { op: 'eq', field: 'domain_norm', value: 'rollback-test.example' }, limit: 5 },
      })
    ).json();
    assert.equal(checkOrphan.rows.length, 0);

    // 3. Cross-tenant FORCE RLS check: org_other sees 0 rows of org_phase0
    const crossTenant = await (
      await req('/v1/objects/wholesale_contract/query', {
        method: 'POST',
        orgId: 'org_other',
        body: { limit: 10 },
      })
    );
    assert.equal(crossTenant.status, 404); // org_other doesn't even see org_phase0's object definition!
    const crossDeal = await req(`/v1/objects/deal/records/${dealId}`, { orgId: 'org_other' });
    assert.equal(crossDeal.status, 404);

    // 4. Duplicate-Safe Batch Upsert (coalesces duplicate normalized domains in one TX without 400!)
    const batchRes = await (
      await req('/v1/objects/company/batch/upsert', {
        method: 'POST',
        body: {
          uniqueField: 'domain_norm',
          records: [
            { name: 'Beta Co v1', domain_norm: 'https://www.BetaCo.io' },
            { name: 'Beta Co Final', domain_norm: 'BETACO.IO', industry: 'cpg' },
            { name: 'Gamma Co', domain_norm: 'gammaco.io' },
          ],
        },
      })
    ).json();
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.coalescedInputCount, 1);
    assert.equal(batchRes.results.length, 2);

    // 5. Team / Owner-Only Visibility Scoping inside crm-kernel WASM
    const privDeal = await (
      await req('/v1/objects/deal/records', {
        method: 'POST',
        actorId: 'rep_alice',
        body: { title: 'Alice Private Deal', visibility_scope: 'owner_only', owner_id: 'rep_alice', amount_cents: 100000 },
      })
    ).json();
    assert.equal(privDeal.ok, true);
    const bobQuery = await (
      await req('/v1/objects/deal/query', {
        method: 'POST',
        role: 'rep',
        actorId: 'rep_bob',
        body: { filter: { op: 'eq', field: 'title', value: 'Alice Private Deal' }, limit: 10 },
      })
    ).json();
    assert.equal(bobQuery.rows.length, 0);
    const aliceQuery = await (
      await req('/v1/objects/deal/query', {
        method: 'POST',
        role: 'rep',
        actorId: 'rep_alice',
        body: { filter: { op: 'eq', field: 'title', value: 'Alice Private Deal' }, limit: 10 },
      })
    ).json();
    assert.equal(aliceQuery.rows.length, 1);

    // 6. Stage-Gate Blueprint Enforcement: moving to 'proposal' fails while amount < $1,000 & missing close_date
    const blockedStage = await req(`/v1/objects/deal/records/${dealId}`, {
      method: 'PATCH',
      body: { stage_slug: 'proposal' },
    });
    assert.equal(blockedStage.status, 422);
    const blockedBody = await blockedStage.json();
    assert.equal(blockedBody.error.code, 'VALIDATION_OR_STAGE_GATE_FAILED');

    // 7. Create Versioned Quote v1 ($48,000, synced to Deal) + set close_date -> Stage Gate passes & emits signed event!
    const quoteRes = await (
      await req(`/v1/deals/${dealId}/quotes`, {
        method: 'POST',
        body: {
          title: 'Q1 Wholesale Opening Order',
          currency: 'USD',
          recipient_email: 'jane@acmeretail.com',
          sync_to_deal: true,
          line_items: [
            { name: 'Master Case — Core SKU', sku: 'SKU-CORE-24', quantity: 100, unit_price_cents: 48000 },
          ],
        },
      })
    ).json();
    assert.equal(quoteRes.ok, true);
    assert.equal(Number(quoteRes.quote.total_cents), 4800000);
    assert.equal(quoteRes.quote.version_num, 1);
    const quoteId = quoteRes.quote.id;

    const movedStage = await (
      await req(`/v1/objects/deal/records/${dealId}`, {
        method: 'PATCH',
        body: { stage_slug: 'proposal', close_date: '2027-02-15' },
      })
    ).json();
    assert.equal(movedStage.ok, true);
    assert.equal(movedStage.record.stage_slug, 'proposal');
    assert.ok(events.emitted.some((e) => e.event.event_name === 'crm_deal_stage_changed'));

    // Moving directly to closed_won without Action Ledger warrant fails closed (403 APPROVAL_REQUIRED)
    const blockedWon = await req(`/v1/objects/deal/records/${dealId}`, {
      method: 'PATCH',
      body: { stage_slug: 'closed_won', status: 'won' },
    });
    assert.equal(blockedWon.status, 403);

    // 8. MCP Agent Quote Issuance -> Action Ledger Pending Approval -> Human Approves -> Warrant Verified -> Resend Sent!
    const mcpPending = await (
      await req('/v1/mcp', {
        method: 'POST',
        body: {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'crm_issue_quote',
            arguments: { quote_id: quoteId, recipient_email: 'jane@acmeretail.com' },
          },
        },
      })
    ).json();
    assert.equal(mcpPending.result.structuredContent.governed, 'pending_approval');
    assert.equal(resendPayloads.length, 0); // ZERO emails sent before human approval!

    const actionId = mcpPending.result.structuredContent.actionId;
    const warrantToken = ledger.approveAsHuman(actionId);

    const mcpIssued = await (
      await req('/v1/mcp', {
        method: 'POST',
        body: {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'crm_issue_quote',
            arguments: { quote_id: quoteId, recipient_email: 'jane@acmeretail.com', warrant_token: warrantToken },
          },
        },
      })
    ).json();
    assert.equal(mcpIssued.result.structuredContent.status, 'sent');
    assert.equal(resendPayloads.length, 1);
    assert.equal(resendPayloads[0].headers['idempotency-key'], actionId);
    assert.equal(verifySignedReplyTo(resendPayloads[0].body.reply_to, 'reply_hmac_secret_2026').ok, true);

    // Replaying the consumed single-use warrant MUST fail closed!
    const replayAttempt = await (
      await req('/v1/mcp', {
        method: 'POST',
        body: {
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'crm_issue_quote',
            arguments: { quote_id: quoteId, recipient_email: 'jane@acmeretail.com', warrant_token: warrantToken },
          },
        },
      })
    ).json();
    assert.equal(replayAttempt.result.isError, true);
    assert.equal(resendPayloads.length, 1);

    // 9. Record Merge + Transparent Redirect Tombstone + Auto Property History
    const dupCo = await (
      await req('/v1/objects/company/records', {
        method: 'POST',
        body: { name: 'Acme Retail Duplicate', domain_norm: 'acmeretail-dup.com' },
      })
    ).json();
    const mergeRes = await (
      await req('/v1/objects/company/merge', {
        method: 'POST',
        body: { winner_id: companyId, loser_id: dupCo.record.id, reason: 'duplicate_subsidiary' },
      })
    ).json();
    assert.equal(mergeRes.ok, true);

    const resolvedLoser = await req(`/v1/objects/company/records/${dupCo.record.id}`);
    assert.equal(resolvedLoser.status, 200);
    assert.equal(resolvedLoser.headers.get('X-Merged-Into'), companyId);
    const resolvedBody = await resolvedLoser.json();
    assert.equal(resolvedBody.record.id, companyId);

    const historyRes = await (
      await req(`/v1/objects/deal/records/${dealId}/history?field=stage_slug`)
    ).json();
    assert.ok(historyRes.history.length >= 1);

    // 10. Custom object Filter AST query via WASM + Async Bulk Job
    const customQ = await (
      await req('/v1/objects/wholesale_contract/query', {
        method: 'POST',
        body: {
          filter: {
            op: 'and',
            children: [
              { op: 'eq', field: 'tier', value: 'enterprise' },
              { op: 'gte', field: 'annual_contract_value', value: 40000 },
              { op: 'eq', field: 'tax_exempt_cert', value: 'TX-99881' },
            ],
          },
          sort: { field: 'annual_contract_value', dir: 'desc' },
          limit: 10,
        },
      })
    ).json();
    assert.equal(customQ.rows.length, 1);
    assert.equal(customQ.rows[0].id, wcId);

    const bulkRes = await (
      await req('/v1/bulk/jobs', {
        method: 'POST',
        body: {
          kind: 'ingest',
          object_slug: 'company',
          unique_field: 'domain_norm',
          rows: [
            { name: 'Bulk Co 1', domain_norm: 'bulk1.example' },
            { name: 'Bad Domain Co', domain_norm: 'not-a-domain' },
            { name: 'Bulk Co 2', domain_norm: 'bulk2.example' },
          ],
        },
      })
    ).json();
    assert.equal(bulkRes.job.processed_rows, 2);
    assert.equal(bulkRes.job.failed_rows, 1);

    // 11. Immutability check on crm_audit_events (UPDATE blocked!)
    await assert.rejects(
      () =>
        withOrgTx(appPool, 'org_phase0', (c) =>
          c.query(`UPDATE public.crm_audit_events SET action = 'tampered'`),
        ),
    );
  });
});
