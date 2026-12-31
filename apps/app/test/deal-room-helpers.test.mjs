import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_SIGNER_CHAIN_PRESET,
  ENTERPRISE_MAP_TEMPLATE,
  buildDefaultSignerChain,
  buildEnterpriseMap,
  computeMapProgress,
  isDealRoomActivity,
  isDealRoomThread,
  normalizeSignerSequence,
} from '../src/lib/deal-room-helpers.ts';

const signer = (signer_role, signer_name, signer_email, signing_order) => ({
  signer_role,
  signer_name,
  signer_email,
  ...(signing_order === undefined ? {} : { signing_order }),
});

describe('ENTERPRISE_MAP_TEMPLATE', () => {
  it('has five titled milestones that cover every owner side in date order', () => {
    assert.equal(ENTERPRISE_MAP_TEMPLATE.length, 5);
    assert.equal(new Set(ENTERPRISE_MAP_TEMPLATE.map((m) => m.title)).size, 5);
    assert.deepEqual(new Set(ENTERPRISE_MAP_TEMPLATE.map((m) => m.owner_side)), new Set(['buyer', 'seller', 'joint']));
    const offsets = ENTERPRISE_MAP_TEMPLATE.map((m) => m.due_in_days);
    assert.deepEqual(offsets, [...offsets].sort((a, b) => a - b));
  });
});

describe('buildEnterpriseMap', () => {
  it('counts target dates from the base date across a year end', () => {
    assert.deepEqual(
      buildEnterpriseMap('2026-12-23').map((m) => m.due_date),
      ['2026-12-30', '2027-01-06', '2027-01-13', '2027-01-20', '2027-01-27'],
    );
  });

  it('uses the calendar date of a full timestamp', () => {
    assert.deepEqual(buildEnterpriseMap('2026-12-23T23:59:59.000Z'), buildEnterpriseMap('2026-12-23'));
  });

  it('returns only fields the milestone API stores', () => {
    for (const milestone of buildEnterpriseMap('2026-12-23')) {
      assert.deepEqual(Object.keys(milestone).sort(), ['due_date', 'owner_name', 'owner_side', 'title']);
    }
  });

  it('rejects a base that is not a date', () => {
    assert.throws(() => buildEnterpriseMap('next week'), /Expected an ISO date/);
  });
});

describe('buildDefaultSignerChain', () => {
  it('runs Legal, then Finance, then Business', () => {
    assert.deepEqual(DEFAULT_SIGNER_CHAIN_PRESET, ['legal', 'finance', 'business']);
    assert.deepEqual(
      buildDefaultSignerChain().map((s) => [s.signing_order, s.signer_role, s.signer_name, s.signer_email]),
      [
        [1, 'legal', '', ''],
        [2, 'finance', '', ''],
        [3, 'business', '', ''],
      ],
    );
  });

  it('suggests the primary contact for Business only', () => {
    const chain = buildDefaultSignerChain([], { name: 'Maya Chen', email: 'maya@northstar.com' });
    assert.deepEqual(chain.map((s) => s.signer_email), ['', '', 'maya@northstar.com']);
    assert.equal(chain[2].signer_name, 'Maya Chen');
  });

  it('keeps people already entered for a preset role', () => {
    const chain = buildDefaultSignerChain(
      [signer('business', 'Ana Ruiz', 'ana@northstar.com'), signer('legal', 'Priya Raman', 'priya@northstar.com')],
      { name: 'Maya Chen', email: 'maya@northstar.com' },
    );
    assert.deepEqual(chain.map((s) => s.signer_name), ['Priya Raman', '', 'Ana Ruiz']);
  });
});

describe('normalizeSignerSequence', () => {
  it('sorts by signing order and closes gaps to 1..N', () => {
    const result = normalizeSignerSequence([
      signer('business', 'Maya Chen', 'maya@northstar.com', 9),
      signer('legal', 'Priya Raman', 'priya@northstar.com', 2),
      signer('finance', 'Daniel Ortiz', 'daniel@northstar.com', 5),
    ]);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(
      result.signers.map((s) => [s.signing_order, s.signer_role]),
      [
        [1, 'legal'],
        [2, 'finance'],
        [3, 'business'],
      ],
    );
  });

  it('uses list position when no order is given', () => {
    const { signers } = normalizeSignerSequence([
      signer('finance', 'Daniel Ortiz', 'daniel@northstar.com'),
      signer('legal', 'Priya Raman', 'priya@northstar.com'),
    ]);
    assert.deepEqual(signers.map((s) => [s.signing_order, s.signer_role]), [[1, 'finance'], [2, 'legal']]);
  });

  it('trims names and emails, collapses line breaks, and does not change its input', () => {
    const input = [signer('legal', '  Priya \n Raman ', '  Priya@Northstar.com ')];
    const { valid, signers } = normalizeSignerSequence(input);
    assert.equal(valid, true);
    assert.equal(signers[0].signer_name, 'Priya Raman');
    assert.equal(signers[0].signer_email, 'priya@northstar.com');
    assert.equal(input[0].signer_name, '  Priya \n Raman ');
  });

  it('rejects the same email in a different case and names both steps', () => {
    const { valid, errors } = normalizeSignerSequence([
      signer('legal', 'Priya Raman', 'priya@northstar.com'),
      signer('finance', 'Priya R.', ' PRIYA@northstar.com '),
    ]);
    assert.equal(valid, false);
    assert.deepEqual(errors, ['Step 2: priya@northstar.com is already the signer for step 1.']);
  });

  for (const email of ['', 'priya', 'priya@northstar', 'priya raman@northstar.com', 'priya@@northstar.com']) {
    it(`rejects the email '${email}'`, () => {
      const { valid, errors } = normalizeSignerSequence([signer('legal', 'Priya Raman', email)]);
      assert.equal(valid, false);
      assert.deepEqual(errors, ['Step 1: enter a valid email address.']);
    });
  }

  it('does not report two blank emails as duplicates', () => {
    const { errors } = normalizeSignerSequence([signer('legal', 'A', ''), signer('finance', 'B', '')]);
    assert.deepEqual(errors, ['Step 1: enter a valid email address.', 'Step 2: enter a valid email address.']);
  });

  it('rejects missing names, unknown roles, and chains over the API limit', () => {
    assert.deepEqual(normalizeSignerSequence([signer('legal', '  ', 'a@b.co')]).errors, [
      "Step 1: enter the signer's name.",
    ]);
    assert.deepEqual(normalizeSignerSequence([signer('janitor', 'A', 'a@b.co')]).errors, ['Step 1: choose a role.']);
    const crowd = Array.from({ length: 21 }, (_, i) => signer('business', `Signer ${i}`, `s${i}@b.co`));
    assert.deepEqual(normalizeSignerSequence(crowd).errors, ['A quote can have at most 20 signers.']);
    assert.equal(normalizeSignerSequence(crowd.slice(0, 20)).valid, true);
  });

  it('accepts an empty chain', () => {
    assert.deepEqual(normalizeSignerSequence([]), { valid: true, signers: [], errors: [] });
  });
});

describe('computeMapProgress', () => {
  const withStatuses = (...statuses) => statuses.map((status) => ({ status }));

  it('returns counts without a percentage for an empty plan', () => {
    assert.deepEqual(computeMapProgress([]), { total: 0, done: 0, blocked: 0, pct: null });
  });

  it('counts completed and blocked milestones and rounds the percentage', () => {
    assert.deepEqual(computeMapProgress(withStatuses('completed', 'blocked', 'pending')), {
      total: 3,
      done: 1,
      blocked: 1,
      pct: 33,
    });
    assert.equal(computeMapProgress(withStatuses('completed', 'completed', 'in_progress')).pct, 67);
    assert.equal(computeMapProgress(withStatuses('completed', 'completed')).pct, 100);
  });
});

describe('isDealRoomThread', () => {
  const question = { summary: 'Inbound deal room Q&A from Maya Chen (maya@northstar.com)', actor_kind: 'buyer' };
  const reply = { summary: 'Deal room reply from Deal Team', actor_kind: 'person' };
  const email = { summary: 'Inbound reply from maya@northstar.com: Re: Quote v2 Net-30 terms', actor_kind: 'sync' };
  const thread = (messages, object_slug = 'deal') => ({
    object_slug,
    latest_subject: messages.at(-1)?.summary ?? '',
    messages,
  });

  it('matches buyer questions and deal team replies', () => {
    assert.equal(isDealRoomActivity(question), true);
    assert.equal(isDealRoomActivity(reply), true);
    assert.equal(isDealRoomThread(thread([question])), true);
    assert.equal(isDealRoomThread(thread([question, reply])), true);
  });

  it('still matches when an email arrived after the question', () => {
    assert.equal(isDealRoomThread(thread([question, email])), true);
  });

  it('matches on the latest subject when no messages are loaded', () => {
    assert.equal(isDealRoomThread({ object_slug: 'deal', latest_subject: question.summary, messages: [] }), true);
  });

  it('ignores ordinary email, including email that mentions a deal room', () => {
    const mention = { summary: 'Email to maya@northstar.com: Your deal room reply from Friday', actor_kind: 'person' };
    assert.equal(isDealRoomThread(thread([email])), false);
    assert.equal(isDealRoomThread(thread([mention])), false);
    assert.equal(isDealRoomThread(thread([])), false);
  });

  it('ignores records that are not deals, because the reply needs a deal id', () => {
    assert.equal(isDealRoomThread(thread([question], 'person')), false);
  });
});
