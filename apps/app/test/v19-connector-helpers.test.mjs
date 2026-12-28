import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  IMAP_PROVIDER_PRESETS,
  SAMPLE_B2B_CALL,
  TRANSCRIPT_PROVIDER_PRESETS,
  buildImapConnectRequest,
  buildSampleTranscriptPayload,
  computeOnboardingSteps,
  validateImapConnectorDraft,
} from '../src/lib/connector-presets.ts';

const NOW = new Date('2026-12-23T15:00:00.000Z');
const ISO = NOW.toISOString();

const draftFor = (presetId, overrides = {}) => {
  const { imapHost, imapPort, smtpHost, smtpPort, caldavUrl } = IMAP_PROVIDER_PRESETS.find((p) => p.id === presetId);
  return {
    emailAddress: 'rep@example.com',
    username: '',
    password: 'app-password',
    imapHost,
    imapPort,
    smtpHost,
    smtpPort,
    caldavUrl,
    privacyTier: 'metadata_only',
    dailySendCap: 100,
    ...overrides,
  };
};
const errorFields = (draft) => Object.keys(validateImapConnectorDraft(draft).errors);

describe('transcript provider presets', () => {
  it('covers the five providers the API accepts, with paths, headers and short steps', () => {
    assert.deepEqual(
      TRANSCRIPT_PROVIDER_PRESETS.map((p) => [p.id, p.label]),
      [
        ['granola', 'Granola'],
        ['fireflies', 'Fireflies'],
        ['zoom', 'Zoom'],
        ['google_meet', 'Google Meet'],
        ['recall_ai', 'Recall.ai'],
      ],
    );
    for (const preset of TRANSCRIPT_PROVIDER_PRESETS) {
      assert.equal(preset.webhookPath, `/v1/webhooks/transcripts/${preset.id}`);
      assert.deepEqual([...preset.signatureHeaders], ['x-archway-signature', 'x-hub-signature-256']);
      assert.ok(preset.setupSteps.length >= 2 && preset.setupSteps.length <= 3);
      assert.match(preset.setupSteps.at(-1), /bearer token.*deal_id/);
    }
  });

  // Each location is one that the provider's reader in packages/workers looks at.
  const idAndTime = {
    granola: (p) => [p.note.id, p.note.created_at],
    fireflies: (p) => [p.meetingId, new Date(p.date).toISOString()],
    zoom: (p) => [p.payload.object.uuid, p.payload.object.start_time],
    google_meet: (p) => [p.conferenceRecord.name, p.conferenceRecord.startTime],
    recall_ai: (p) => [p.data.bot.id, p.data.recording.started_at],
  };
  for (const [provider, read] of Object.entries(idAndTime)) {
    it(`builds a ${provider} payload with the pasted text, an id and a time`, () => {
      const payload = buildSampleTranscriptPayload(provider, `\n${SAMPLE_B2B_CALL}\n`, NOW);
      const [id, time] = read(payload);
      assert.ok(id.endsWith(`sample-${provider}-${NOW.getTime()}`));
      assert.equal(time, ISO);
      assert.equal(payload.transcript, SAMPLE_B2B_CALL);
      assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload);
    });
  }
});

describe('IMAP provider presets', () => {
  it('has the published hosts and ports', () => {
    const rows = IMAP_PROVIDER_PRESETS.map((p) => [p.id, p.imapHost, p.imapPort, p.smtpHost, p.smtpPort, p.caldavUrl]);
    assert.deepEqual(rows, [
      ['fastmail', 'imap.fastmail.com', 993, 'smtp.fastmail.com', 465, 'https://caldav.fastmail.com'],
      ['zoho', 'imappro.zoho.com', 993, 'smtppro.zoho.com', 465, 'https://calendar.zoho.com/caldav/'],
      ['icloud', 'imap.mail.me.com', 993, 'smtp.mail.me.com', 587, 'https://caldav.icloud.com'],
      ['custom', '', 993, '', 465, ''],
    ]);
  });
});

describe('validateImapConnectorDraft', () => {
  it('accepts every hosted preset once credentials are filled in', () => {
    for (const id of ['fastmail', 'zoho', 'icloud']) {
      assert.deepEqual(validateImapConnectorDraft(draftFor(id)), { valid: true, errors: {} });
    }
  });

  it('requires hosts for a custom server and treats CalDAV as optional', () => {
    assert.deepEqual(errorFields(draftFor('custom')), ['imapHost', 'smtpHost']);
    assert.deepEqual(errorFields(draftFor('custom', { imapHost: 'mail.example.com', smtpHost: 'mail.example.com' })), []);
  });

  it('rejects malformed email addresses and a missing password', () => {
    for (const emailAddress of ['', 'rep', 'rep@company', 'rep @example.com', 'rep@@example.com', 'rep@company..com']) {
      assert.deepEqual(errorFields(draftFor('fastmail', { emailAddress })), ['emailAddress'], emailAddress);
    }
    assert.deepEqual(errorFields(draftFor('fastmail', { password: '' })), ['password']);
  });

  it('rejects local names, private addresses and malformed hosts in every host field', () => {
    const blocked = [
      'localhost', 'LOCALHOST', 'localhost.', 'mail.local', 'db.internal',
      '127.0.0.1', '10.0.0.5', '192.168.1.10', '169.254.169.254', '172.16.0.1', '172.31.255.1', '100.64.0.1', '0.0.0.0',
      '127.1', '2130706433', '[::1]', 'mailserver', 'https://imap.example.com', 'imap.example.com:993',
    ];
    for (const host of blocked) {
      assert.deepEqual(errorFields(draftFor('fastmail', { imapHost: host })), ['imapHost'], host);
      assert.deepEqual(errorFields(draftFor('fastmail', { smtpHost: host })), ['smtpHost'], host);
    }
  });

  it('allows public hosts that only look like private ranges', () => {
    for (const host of ['10.example.com', '172.32.0.1', '8.8.8.8', 'localhost.example.com', 'imap.example.com.']) {
      assert.deepEqual(errorFields(draftFor('fastmail', { imapHost: host })), [], host);
    }
  });

  it('allows only TLS ports, given as numbers or input text', () => {
    for (const port of [993, 465, 587, 443, 8443, '993']) {
      assert.deepEqual(errorFields(draftFor('fastmail', { imapPort: port, smtpPort: port })), []);
    }
    for (const port of [143, 25, 110, 80, 0, '', 'abc', 993.5]) {
      assert.deepEqual(errorFields(draftFor('fastmail', { imapPort: port, smtpPort: port })), ['imapPort', 'smtpPort']);
    }
  });

  it('requires a public HTTPS CalDAV URL without credentials', () => {
    const blocked = [
      'http://caldav.fastmail.com', 'caldav.fastmail.com', 'ftp://caldav.fastmail.com', 'https://localhost/dav',
      'https://127.1/dav', 'https://10.0.0.1/', 'https://[::1]/', 'https://user:pw@caldav.fastmail.com',
      'https://caldav.fastmail.com:8080',
    ];
    for (const caldavUrl of blocked) {
      assert.deepEqual(errorFields(draftFor('fastmail', { caldavUrl })), ['caldavUrl'], caldavUrl);
    }
    assert.deepEqual(errorFields(draftFor('fastmail', { caldavUrl: 'https://dav.example.com:8443/cal/' })), []);
  });

  it('keeps the daily send cap within the API range', () => {
    for (const dailySendCap of [0, 501, 1.5, '', 'many']) {
      assert.deepEqual(errorFields(draftFor('fastmail', { dailySendCap })), ['dailySendCap']);
    }
  });
});

describe('buildImapConnectRequest', () => {
  it('defaults the username to the email, converts numbers and omits a blank CalDAV URL', () => {
    const draft = draftFor('fastmail', { emailAddress: ' rep@example.com ', imapPort: '993', dailySendCap: '50', caldavUrl: ' ' });
    assert.deepEqual(buildImapConnectRequest(draft), {
      email_address: 'rep@example.com',
      username: 'rep@example.com',
      password: 'app-password',
      imap_host: 'imap.fastmail.com',
      imap_port: 993,
      smtp_host: 'smtp.fastmail.com',
      smtp_port: 465,
      privacy_tier: 'metadata_only',
      daily_send_cap: 50,
    });
  });

  it('keeps an explicit username and CalDAV URL', () => {
    const request = buildImapConnectRequest(draftFor('icloud', { username: 'rep' }));
    assert.equal(request.username, 'rep');
    assert.equal(request.caldav_url, 'https://caldav.icloud.com');
  });
});

describe('computeOnboardingSteps', () => {
  const none = { mailboxCount: 0, recordCount: 0, agentCount: 0, evalRunCount: 0 };
  const doneIds = (input) => computeOnboardingSteps({ ...none, ...input }).steps.filter((s) => s.done).map((s) => s.id);

  it('starts with three open steps', () => {
    const { steps, ...counts } = computeOnboardingSteps(none);
    assert.deepEqual(steps.map((s) => [s.id, s.href, s.done]), [
      ['mailbox', '/governance?section=mailboxes', false],
      ['records', '/directory/deal', false],
      ['agent_eval', '/governance', false],
    ]);
    assert.deepEqual(counts, { completedCount: 0, totalCount: 3, allDone: false });
  });

  it('completes each step on its own evidence, and the agent step needs both an agent and an eval', () => {
    assert.deepEqual(doneIds({ mailboxCount: 1 }), ['mailbox']);
    assert.deepEqual(doneIds({ recordCount: 4 }), ['records']);
    assert.deepEqual(doneIds({ agentCount: 1 }), []);
    assert.deepEqual(doneIds({ evalRunCount: 1 }), []);
    assert.deepEqual(doneIds({ agentCount: 1, evalRunCount: 1 }), ['agent_eval']);
  });

  it('reports allDone when every step is complete', () => {
    const { completedCount, allDone } = computeOnboardingSteps({ mailboxCount: 1, recordCount: 1, agentCount: 1, evalRunCount: 1 });
    assert.deepEqual([completedCount, allDone], [3, true]);
  });
});
