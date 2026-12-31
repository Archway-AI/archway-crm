import assert from 'node:assert/strict';
import test from 'node:test';
import { CrmOAuthVaultRepository } from '@archwayai/crm-db';
import { ImapSmtpMailboxAdapter, sealImapSmtpCredentials } from '@archwayai/crm-mail';
import { advanceRepCadenceStep } from '../dist/index.js';

const ctx = { orgId: 'org_test', actorId: 'worker', actorKind: 'flow', sourceKind: 'flow', role: 'admin' };
const now = new Date('2026-01-02T12:00:00Z');

// Model a committed change while the already-read policy result is in flight.
// Return copies so a later commit cannot alter the worker's earlier snapshot.
function fixture(event, timing) {
  const step = { delay_hours: 24, subject: 'Follow-up', body_text: 'Checking in' };
  const run = {
    id: 'run_1', person_id: 'person_1', mailbox_id: 'mb_1', status: 'active',
    started_at: '2026-01-01T12:00:00Z', next_run_at: now.toISOString(),
    current_step: 0, steps_json: [step, step],
  };
  const person = { id: run.person_id, primary_email_norm: 'buyer@example.invalid', consent_state: 'granted' };
  const effects = [];
  let replied = false;
  let eligibility = { is_existing_customer: false, has_open_critical_support: false };
  function receive() {
    if (event === 'critical escalation') {
      eligibility.has_open_critical_support = true;
      return;
    }
    if (event === 'customer conversion') {
      eligibility.is_existing_customer = true;
      return;
    }
    if (event === 'recipient archived') {
      eligibility = null;
      return;
    }
    if (event === 'no change') return;
    if (event === 'withdrawal') {
      person.consent_state = 'withdrawn';
      return;
    }
    replied = true;
    if (event === 'opt-out') {
      person.consent_state = 'withdrawn';
      run.status = 'stopped_consent'; // enforceOptOutCompliance commits both changes.
    }
  }
  if (timing === 'before the step starts') receive();

  const client = {
    release() {},
    async query(sql, params) {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(text)) return { rows: [] };
      if (text.includes('public.crm_cadence_dispatch_claims')) {
        if (text.startsWith('INSERT')) effects.push('claim');
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('AS has_inbound_reply')) {
        return { rows: [{ status: run.status, current_step: run.current_step,
          consent_state: person.consent_state, has_inbound_reply: replied }] };
      }
      if (text.includes('FROM public.crm_cadence_runs')) return { rows: [{ ...run }] };
      if (text.includes('FROM public.crm_people')) return { rows: [{ ...person }] };
      if (text.includes('FROM public.crm_mailbox_sync_events')) {
        assert.deepEqual(params, [person.id, run.started_at]);
        return { rows: replied ? [{ id: 'reply_1' }] : [] };
      }
      if (text.startsWith('UPDATE public.crm_cadence_runs')) {
        assert.equal(params[0], run.id);
        const assignment = text.split(' WHERE ')[0];
        if (/current_step\s*=|next_run_at\s*=/.test(assignment)) effects.push('advance or reschedule');
        if (text.includes('SET status = $2')) run.status = params[1];
        if (text.includes("SET status = 'paused'")) run.status = 'paused';
        return { rows: [], rowCount: 1 };
      }
      assert.fail(`Unexpected query: ${text}`);
    },
  };
  const deps = {
    pool: { connect: async () => client },
    repo: {},
    phase2: {
      async getCommercialEligibilityFlags() {
        return eligibility ? { [person.id]: { ...eligibility } } : {};
      },
      async getRecipientConsentAndDailyCount() {
        const result = {
          personId: person.id, recipientConsentState: person.consent_state, dailySentCount: 0,
          mailbox: { id: run.mailbox_id, provider: 'imap_smtp', status: 'active',
            connect_binding_ref: 'connect:fixture/test',
            daily_send_cap: 10, email_address: 'rep@example.invalid', privacy_tier: 'metadata_only' },
        };
        if (timing === 'after the policy read') receive();
        return result;
      },
      async ingestMailboxMessages() { effects.push('outbound recorded'); },
    },
    async resolveConnectToken() {
      if (timing === 'during adapter setup') receive();
      return undefined;
    },
    adapters: {
      imap_smtp: {
        async send() {
          effects.push('dispatch');
          return { externalMessageId: 'synthetic_1' };
        },
      },
    },
  };
  return { run, deps, receive, effects, advance: () => advanceRepCadenceStep(deps, ctx, run.id, { now, env: {} }) };
}

for (const event of ['reply', 'opt-out', 'withdrawal']) {
  for (const timing of ['before the step starts', 'after the policy read', 'during adapter setup']) {
    test(`${event} ${timing} suppresses the due step and its follow-up`, async () => {
      const { run, effects, advance } = fixture(event, timing);
      const { outcome } = await advance();
      assert.deepEqual(effects, []);
      assert.equal(run.status, event === 'reply' ? 'stopped_reply' : 'stopped_consent');
      assert.ok(outcome === run.status || (event === 'opt-out' && outcome === 'noop'));
    });
  }
}

for (const [event, expected] of [
  ['critical escalation', 'paused_support_escalation'],
  ['customer conversion', 'paused_existing_customer'],
  ['recipient archived', 'noop'],
  ['no change', 'sent'],
]) {
  test(`${event} during adapter setup is reflected in the dispatch claim`, async () => {
    const { run, effects, advance } = fixture(event, 'during adapter setup');
    const { outcome } = await advance();
    assert.equal(outcome, expected);
    assert.equal(run.status, expected.startsWith('paused_') ? 'paused' : 'active');
    assert.deepEqual(effects, expected === 'sent' ? ['claim', 'dispatch', 'outbound recorded', 'advance or reschedule'] : []);
  });
}

for (const event of ['reply', 'withdrawal', 'no change']) {
  test(`recheck after sealed mailbox lookup with ${event}`, async t => {
    const { run, deps, receive, effects, advance } = fixture(event, 'during mailbox lookup');
    deps.adapters = undefined;
    deps.vaultMasterKey = 'synthetic-vault-master-key-0123456789';
    const ref = 'connect:fixture/test';
    const sealed = sealImapSmtpCredentials({
      imapHost: 'imap.fixture.example', imapPort: 993,
      smtpHost: 'smtp.fixture.example', smtpPort: 587,
      username: 'rep@fixture.example', password: 'fixture-only', tls: true,
    }, `${ctx.orgId}:${ref}`, deps.vaultMasterKey);
    t.mock.method(CrmOAuthVaultRepository.prototype, 'getSealedBindingByRef', async () => {
      if (event !== 'no change') receive();
      return {
        provider: 'imap_smtp', status: 'active', binding_ref: ref, key_version: sealed.keyVersion,
        sealed_iv: sealed.iv, sealed_tag: sealed.tag, sealed_ciphertext: sealed.ciphertext,
      };
    });
    t.mock.method(ImapSmtpMailboxAdapter.prototype, 'send', async () => {
      effects.push('sealed dispatch');
      return { externalMessageId: 'synthetic_2' };
    });
    const { outcome } = await advance();
    if (event === 'no change') {
      assert.equal(outcome, 'sent');
      assert.deepEqual(effects, ['claim', 'sealed dispatch', 'outbound recorded', 'advance or reschedule']);
      return;
    }
    assert.deepEqual(effects, []);
    assert.equal(run.status, event === 'reply' ? 'stopped_reply' : 'stopped_consent');
    assert.equal(outcome, run.status);
  });
}
