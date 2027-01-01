import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { PostgresLocalActionLedger, runWithLocalLedgerActor } from '../dist/index.js';

function createInMemoryWarrantPool() {
  const rows = new Map();

  const handleQuery = async (sql, params = []) => {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    if (
      normalized.startsWith('BEGIN') ||
      normalized === 'COMMIT' ||
      normalized === 'ROLLBACK' ||
      normalized.startsWith('SELECT set_config(')
    ) {
      return { rows: [] };
    }

    if (normalized.startsWith('SELECT * FROM public.crm_local_warrants WHERE org_id = $1 AND action_id = $2')) {
      const [orgId, actionId] = params;
      const found = rows.get(`${orgId}:${actionId}`);
      return { rows: found ? [{ ...found }] : [] };
    }

    if (normalized.startsWith('INSERT INTO public.crm_local_warrants')) {
      const [
        org_id,
        action_id,
        action,
        target,
        subject,
        input_digest_sha256,
        status,
        warrant_sha256,
        requested_by,
        requested_actor_kind,
        approved_by,
        summary,
        reason,
        expires_at,
      ] = params;
      const key = `${org_id}:${action_id}`;
      if (rows.has(key)) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        throw err;
      }
      const now = new Date().toISOString();
      const row = {
        id: randomUUID(),
        org_id,
        action_id,
        action,
        target,
        subject,
        input_digest_sha256,
        status,
        warrant_sha256,
        requested_by,
        requested_actor_kind,
        approved_by,
        summary,
        reason,
        expires_at,
        consumed_at: null,
        created_at: now,
        updated_at: now,
      };
      rows.set(key, row);
      return { rows: [{ ...row }] };
    }

    if (normalized.startsWith('UPDATE public.crm_local_warrants SET status = \'approved\'')) {
      const [id, orgId, approvedBy, warrantSha256, nextExpiresAt] = params;
      for (const row of rows.values()) {
        if (row.id === id && row.org_id === orgId && row.status === 'pending') {
          row.status = 'approved';
          row.approved_by = approvedBy;
          row.warrant_sha256 = warrantSha256;
          row.expires_at = nextExpiresAt;
          row.updated_at = new Date().toISOString();
          return { rows: [{ ...row }] };
        }
      }
      return { rows: [] };
    }

    if (normalized.startsWith('UPDATE public.crm_local_warrants SET status = \'expired\'')) {
      const [id, orgId] = params;
      for (const row of rows.values()) {
        if (row.id === id && row.org_id === orgId) {
          row.status = 'expired';
          row.updated_at = new Date().toISOString();
          return { rows: [{ ...row }] };
        }
      }
      return { rows: [] };
    }

    if (normalized.startsWith('UPDATE public.crm_local_warrants SET status = \'consumed\'')) {
      const [id, orgId] = params;
      for (const row of rows.values()) {
        if (row.id === id && row.org_id === orgId && row.status === 'approved' && Date.parse(row.expires_at) > Date.now()) {
          row.status = 'consumed';
          row.consumed_at = new Date().toISOString();
          row.updated_at = row.consumed_at;
          return { rows: [{ ...row }] };
        }
      }
      return { rows: [] };
    }

    throw new Error(`Unexpected SQL in test stub: ${normalized}`);
  };

  return {
    rows,
    pool: {
      connect: async () => ({
        query: handleQuery,
        release: () => {},
      }),
    },
  };
}

describe('PostgresLocalActionLedger expired pending retries and AsyncLocalStorage actor precedence', () => {
  const secret = 'local_ledger_unit_test_secret_32_bytes_minimum';

  it('allocates a fresh actionId when retrying an expired pending warrant for both rep/agent and admin', async () => {
    const { pool, rows } = createInMemoryWarrantPool();
    const ledger = new PostgresLocalActionLedger({
      pool,
      signingSecret: secret,
      defaultOrgId: 'org_local',
    });

    const repActor = {
      orgId: 'org_local',
      actorId: 'user:rep-1',
      actorKind: 'person',
      sourceKind: 'ui',
      role: 'rep',
      teamIds: [],
    };
    const adminActor = {
      orgId: 'org_local',
      actorId: 'user:admin-1',
      actorKind: 'person',
      sourceKind: 'ui',
      role: 'admin',
      teamIds: [],
    };

    const repReq = {
      action: 'crm.update.deal',
      target: 'deal:d_1',
      subject: 'org:org_local',
      input: { stage_slug: 'closed_won' },
      risk: 'high',
      idempotencyKey: 'idem_expired_rep_retry',
    };

    const firstRep = await runWithLocalLedgerActor(repActor, () => ledger.propose(repReq));
    assert.equal(firstRep.status, 'pending_approval');

    // Expire the pending warrant while keeping status === 'pending'
    rows.get(`org_local:${firstRep.actionId}`).expires_at = new Date(Date.now() - 60_000).toISOString();

    const retryRep = await runWithLocalLedgerActor(repActor, () => ledger.propose(repReq));
    assert.equal(retryRep.status, 'pending_approval');
    assert.notEqual(retryRep.actionId, firstRep.actionId);

    const approvedRepRetry = await ledger.approvePendingWarrant(adminActor, retryRep.actionId);
    assert.equal(approvedRepRetry.warrant.status, 'approved');
    assert.match(approvedRepRetry.warrantToken, /^war_local_v1\./);

    // Now verify an admin retrying an expired pending warrant auto-approves with a fresh actionId instead of 409 WARRANT_EXPIRED
    const adminRetryReq = {
      ...repReq,
      target: 'deal:d_2',
      idempotencyKey: 'idem_expired_admin_retry',
    };
    const firstPending = await runWithLocalLedgerActor(repActor, () => ledger.propose(adminRetryReq));
    assert.equal(firstPending.status, 'pending_approval');
    rows.get(`org_local:${firstPending.actionId}`).expires_at = new Date(Date.now() - 60_000).toISOString();

    const adminRetry = await runWithLocalLedgerActor(adminActor, () => ledger.propose(adminRetryReq));
    assert.equal(adminRetry.status, 'approved');
    assert.notEqual(adminRetry.actionId, firstPending.actionId);

    const verified = await runWithLocalLedgerActor(adminActor, () =>
      ledger.verifyWarrant(adminRetry.warrantToken, adminRetryReq.action, {
        target: adminRetryReq.target,
        subject: adminRetryReq.subject,
      }),
    );
    assert.equal(verified.valid, true);
  });

  it('prefers AsyncLocalStorage actor identity over caller-supplied req.metadata so metadata cannot spoof admin or human', async () => {
    const { pool, rows } = createInMemoryWarrantPool();
    const ledger = new PostgresLocalActionLedger({
      pool,
      signingSecret: secret,
      defaultOrgId: 'org_local',
    });

    const repActor = {
      orgId: 'org_local',
      actorId: 'user:rep-real',
      actorKind: 'person',
      sourceKind: 'ui',
      role: 'rep',
      teamIds: [],
    };
    const agentActor = {
      orgId: 'org_local',
      actorId: 'agent:closer',
      actorKind: 'agent',
      sourceKind: 'agent',
      role: 'admin',
      teamIds: [],
      agentPrincipal: {
        id: '00000000-0000-4000-8000-000000000099',
        slug: 'closer',
        autonomyRung: 'bounded_autonomous',
        allowedTools: ['crm_advance_deal_stage'],
        maxMutationsPerHour: 100,
        maxAutoDealCents: 0,
      },
    };

    const spoofedMetadata = {
      org_id: 'org_spoofed',
      actor_id: 'user:spoofed-admin',
      actor_role: 'admin',
      actor_kind: 'human',
    };

    const repDryRun = await runWithLocalLedgerActor(repActor, () =>
      ledger.dryRun({
        action: 'crm.update.deal',
        target: 'deal:d_spoof_rep',
        subject: 'org:org_local',
        input: { stage_slug: 'closed_won' },
        risk: 'high',
        idempotencyKey: 'idem_spoof_rep',
        metadata: spoofedMetadata,
      }),
    );
    assert.equal(repDryRun.verdict, 'require_approval');

    const repPropose = await runWithLocalLedgerActor(repActor, () =>
      ledger.propose({
        action: 'crm.update.deal',
        target: 'deal:d_spoof_rep',
        subject: 'org:org_local',
        input: { stage_slug: 'closed_won' },
        risk: 'high',
        idempotencyKey: 'idem_spoof_rep',
        metadata: spoofedMetadata,
      }),
    );
    assert.equal(repPropose.status, 'pending_approval');
    const repRow = rows.get(`org_local:${repPropose.actionId}`);
    assert.ok(repRow, 'Warrant must be persisted under AsyncLocalStorage org_id, not spoofed metadata.org_id');
    assert.equal(repRow.requested_by, 'user:rep-real');
    assert.equal(repRow.requested_actor_kind, 'human');

    const agentPropose = await runWithLocalLedgerActor(agentActor, () =>
      ledger.propose({
        action: 'crm.update.deal',
        target: 'deal:d_spoof_agent',
        subject: 'org:org_local',
        input: { stage_slug: 'closed_won' },
        risk: 'high',
        idempotencyKey: 'idem_spoof_agent',
        metadata: spoofedMetadata,
      }),
    );
    assert.equal(agentPropose.status, 'pending_approval');
    const agentRow = rows.get(`org_local:${agentPropose.actionId}`);
    assert.ok(agentRow);
    assert.equal(agentRow.requested_by, 'agent:closer');
    assert.equal(agentRow.requested_actor_kind, 'agent');
  });
});
