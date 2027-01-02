import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmPhase2Repository,
  CrmRepository,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import {
  CRM_BUILTIN_PLAYBOOKS,
  evaluateAndRunPlaybooks,
  listPlaybookRuns,
} from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const ORG_ID = 'org_wave11_playbooks';

describe('Wave 11 evaluateAndRunPlaybooks O(1) claim/finalize & fault isolation (Live Postgres 18)', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  const scratch = `crm_w11_pb_${process.pid}_${Date.now().toString(36)}`;
  const appPassword = 'crm_app_wave11_pb_password_2027';
  let serverPool;
  let adminPool;
  let appPool;
  let repo;
  let phase2;

  const actor = {
    orgId: ORG_ID,
    actorId: 'admin_w11_pb',
    actorKind: 'person',
    sourceKind: 'api',
    role: 'admin',
  };

  before(async () => {
    serverPool = createCrmPool(ADMIN_URL);
    serverPool.on('error', () => {});
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    adminPool.on('error', () => {});
    try {
      await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    } finally {
      await adminPool.end().catch(() => {});
      adminPool = null;
    }

    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    appPool.on('error', () => {});

    repo = new CrmRepository(appPool);
    phase2 = new CrmPhase2Repository(appPool);
  });

  after(async () => {
    await appPool?.end().catch(() => {});
    await adminPool?.end().catch(() => {});
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end().catch(() => {});
  });

  it('claims, runs, and finalizes multiple playbooks in batch even when one playbook throws, and retries only failed runs', async () => {
    const deal = await repo.createRecord(actor, 'deal', {
      title: 'High Value Enterprise Deal',
      pipeline_slug: 'sales',
      stage_slug: 'qualification',
      amount_cents: 5_000_000,
    });

    // Temporarily wire a second built-in playbook onto the same event so 2 playbooks match together.
    const rottingPb = CRM_BUILTIN_PLAYBOOKS.find((p) => p.slug === 'rotting_high_value_deal');
    assert.ok(rottingPb);
    const origEventNames = [...rottingPb.event_names];
    rottingPb.event_names = [...origEventNames, 'crm_deal_won'];

    try {
      // Inject a failure in repo.createTask (used by deal_won_provision) while rotting_high_value_deal succeeds.
      const failingRepo = Object.create(repo);
      failingRepo.createTask = async () => {
        throw new Error('simulated_task_store_failure');
      };

      const event = {
        event_id: 'evt_w11_multi_pb_1',
        org_id: ORG_ID,
        event_name: 'crm_deal_won',
        occurred_at: '2027-01-01T12:00:00.000Z',
        properties: {
          deal_id: String(deal.id),
          amount_cents: 5_000_000,
          currency: 'USD',
          days_in_stage: 21,
          stage_slug: 'proposal',
        },
      };

      const firstPass = await evaluateAndRunPlaybooks(
        { pool: appPool, repo: failingRepo, phase2, mail: new SandboxMailTransport() },
        event,
      );

      assert.equal(firstPass.length, 2);
      const wonOutcome = firstPass.find((o) => o.playbook_slug === 'deal_won_provision');
      const rotOutcome = firstPass.find((o) => o.playbook_slug === 'rotting_high_value_deal');
      assert.equal(wonOutcome?.status, 'failed');
      assert.match(wonOutcome?.error_message ?? '', /simulated_task_store_failure/);
      assert.equal(rotOutcome?.status, 'completed');
      assert.deepEqual(rotOutcome?.actions_executed, ['recorded_rotting_risk_memory']);

      // Verify both rows finalized in crm_playbook_runs (none left stuck in 'running')
      const runsAfterFirst = await listPlaybookRuns(appPool, ORG_ID, 20);
      assert.equal(runsAfterFirst.length, 2);
      for (const r of runsAfterFirst) {
        assert.notEqual(r.status, 'running');
        assert.ok(r.finished_at, `expected finished_at for ${r.playbook_slug}`);
      }

      // Second pass with healthy repo: retries ONLY the failed deal_won_provision and skips completed rotting_high_value_deal
      const secondPass = await evaluateAndRunPlaybooks(
        { pool: appPool, repo, phase2, mail: new SandboxMailTransport() },
        event,
      );
      const wonRetry = secondPass.find((o) => o.playbook_slug === 'deal_won_provision');
      const rotRetry = secondPass.find((o) => o.playbook_slug === 'rotting_high_value_deal');
      assert.equal(wonRetry?.status, 'completed');
      assert.deepEqual(wonRetry?.actions_executed, ['created_onboarding_task', 'recorded_commitment_memory']);
      assert.equal(rotRetry?.status, 'skipped');
      assert.deepEqual(rotRetry?.actions_executed, ['already_executed']);

      // Third pass: both already completed -> both skipped cleanly
      const thirdPass = await evaluateAndRunPlaybooks(
        { pool: appPool, repo, phase2, mail: new SandboxMailTransport() },
        event,
      );
      assert.deepEqual(
        thirdPass.map((o) => ({ slug: o.playbook_slug, status: o.status, actions: o.actions_executed })),
        [
          { slug: 'deal_won_provision', status: 'skipped', actions: ['already_executed'] },
          { slug: 'rotting_high_value_deal', status: 'skipped', actions: ['already_executed'] },
        ],
      );
    } finally {
      rottingPb.event_names = origEventNames;
    }
  });
});
