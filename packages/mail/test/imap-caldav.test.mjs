import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyPrivacyTier,
  assessMailboxSyncHealth,
  buildSignedRecordReplyTo,
  MailPolicyError,
  verifySignedRecordReplyTo,
} from '../dist/index.js';
import {
  assertHostResolvesPublic,
  assertSafeMailHost,
  buildCalDavCalendarQuery,
  buildImapFetchItems,
  buildRfc5322Message,
  CalDavCalendarAdapter,
  createSafeLookup,
  decodeMimeWords,
  dotStuff,
  encodeImapMailboxName,
  extractCalendarData,
  ImapResponseReader,
  ImapSmtpMailboxAdapter,
  imapQuote,
  isBlockedIpAddress,
  parseIcsBusyWindows,
  parseImapFetchResponses,
  parseImapSmtpConfig,
  queryFreeBusy,
  runSmtpDialog,
  sealImapSmtpCredentials,
  SmtpMailTransport,
  toImapUidSet,
  unsealImapSmtpCredentials,
} from '../dist/imap-caldav.js';

const CREDS = {
  imapHost: 'imap.fastmail.com',
  imapPort: 993,
  smtpHost: 'smtp.fastmail.com',
  smtpPort: 587,
  caldavUrl: 'https://caldav.fastmail.com/dav/calendars/user/alice@archway.io/Default/',
  username: 'alice@archway.io',
  password: 'p"ss\\word-🔐',
  tls: true,
};
const NOW = new Date('2026-12-23T12:00:00Z');
const PUBLIC_DNS = async () => ['104.18.10.20'];

function rejectsWith(fn, code) {
  assert.throws(fn, (err) => err instanceof MailPolicyError && err.code === code, `expected ${code}`);
}

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------

test('assertSafeMailHost rejects loopback, private, link-local, metadata, ULA and local names', () => {
  const blocked = [
    '127.0.0.1',
    '127.8.9.10',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '255.255.255.255',
    '::1',
    '[::1]',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::a9fe:a9fe',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'febf::1',
    'ff02::1',
    'localhost',
    'LOCALHOST.',
    'mail.localhost',
    'printer.local',
    'metadata.google.internal',
    'mx.corp.internal',
    '2130706433',
    '0x7f.0.0.1',
    '017.0.0.1',
    '127.1',
    'intranet',
    '',
    '   ',
  ];
  for (const host of blocked) {
    rejectsWith(() => assertSafeMailHost(host, 993), 'UNSAFE_MAIL_HOST');
  }
  assert.equal(assertSafeMailHost('IMAP.Fastmail.com.', 993), 'imap.fastmail.com');
  assert.equal(assertSafeMailHost('1.1.1.1', 465), '1.1.1.1');
  assert.equal(assertSafeMailHost('[2606:4700:4700::1111]', 443), '2606:4700:4700::1111');
});

test('assertSafeMailHost rejects CRLF injection and enforces the TLS port allowlist', () => {
  rejectsWith(() => assertSafeMailHost('imap.fastmail.com\r\nX-Evil: 1', 993), 'CRLF_INJECTION');
  rejectsWith(() => assertSafeMailHost('imap.fastmail.com\n', 993), 'CRLF_INJECTION');
  for (const port of [25, 143, 110, 80, 22, 6379, 0, 70000, 1.5]) {
    rejectsWith(() => assertSafeMailHost('imap.fastmail.com', port), 'UNSAFE_MAIL_PORT');
  }
  for (const port of [993, 465, 587, 443, 8443]) {
    assert.equal(assertSafeMailHost('mail.example.com', port), 'mail.example.com');
  }
  assert.equal(assertSafeMailHost('mail.example.com', 2525, { allowPorts: [2525] }), 'mail.example.com');
  rejectsWith(() => assertSafeMailHost('mail.example.com', 993, { allowPorts: [2525] }), 'UNSAFE_MAIL_PORT');
  assert.equal(assertSafeMailHost('mail.example.com', 1143, { allowCustomPort: true }), 'mail.example.com');
  rejectsWith(() => assertSafeMailHost('127.0.0.1', 1143, { allowCustomPort: true }), 'UNSAFE_MAIL_HOST');
});

test('DNS answers are checked: safe lookup and resolver refuse names that resolve to private space', async () => {
  assert.equal(isBlockedIpAddress('10.1.2.3'), true);
  assert.equal(isBlockedIpAddress('fd00::5'), true);
  assert.equal(isBlockedIpAddress('104.18.10.20'), false);

  const fakeBase = (answers) => (_host, _opts, cb) => cb(null, answers);
  const run = (answers, all) =>
    new Promise((resolve) => createSafeLookup(fakeBase(answers))('rebind.example.com', { all }, (err, addr, fam) => resolve({ err, addr, fam })));

  const bad = await run([{ address: '104.18.10.20', family: 4 }, { address: '169.254.169.254', family: 4 }], true);
  assert.equal(bad.err.code, 'UNSAFE_MAIL_HOST');
  const good = await run([{ address: '104.18.10.20', family: 4 }], false);
  assert.equal(good.err, null);
  assert.equal(good.addr, '104.18.10.20');
  assert.equal(good.fam, 4);
  const goodAll = await run([{ address: '2606:4700::1', family: 6 }], true);
  assert.deepEqual(goodAll.addr, [{ address: '2606:4700::1', family: 6 }]);

  await assert.rejects(assertHostResolvesPublic('rebind.example.com', async () => ['10.0.0.5']), { code: 'UNSAFE_MAIL_HOST' });
  await assertHostResolvesPublic('caldav.fastmail.com', PUBLIC_DNS);
});

// ---------------------------------------------------------------------------
// Credential codec
// ---------------------------------------------------------------------------

test('parseImapSmtpConfig validates, defaults and never echoes the password', () => {
  const parsed = parseImapSmtpConfig({ ...CREDS, extraneous: 'dropped' });
  assert.equal(parsed.mailboxFolder, 'INBOX');
  assert.equal(parsed.smtpSecurity, 'starttls');
  assert.equal(parsed.tls, true);
  assert.equal('extraneous' in parsed, false);
  assert.equal(parseImapSmtpConfig({ ...CREDS, smtpPort: 465 }).smtpSecurity, 'implicit');

  rejectsWith(() => parseImapSmtpConfig({ ...CREDS, tls: false }), 'INVALID_IMAP_SMTP_CONFIG');
  rejectsWith(() => parseImapSmtpConfig({ ...CREDS, imapPort: 143 }), 'INVALID_IMAP_SMTP_CONFIG');
  rejectsWith(() => parseImapSmtpConfig({ ...CREDS, imapHost: '169.254.169.254' }), 'INVALID_IMAP_SMTP_CONFIG');
  rejectsWith(() => parseImapSmtpConfig({ ...CREDS, caldavUrl: 'http://caldav.fastmail.com/' }), 'INVALID_IMAP_SMTP_CONFIG');
  rejectsWith(() => parseImapSmtpConfig({ ...CREDS, caldavUrl: 'https://[::1]/dav/' }), 'INVALID_IMAP_SMTP_CONFIG');
  rejectsWith(() => parseImapSmtpConfig({ ...CREDS, caldavUrl: 'https://u:p@caldav.fastmail.com/' }), 'INVALID_IMAP_SMTP_CONFIG');
  rejectsWith(() => parseImapSmtpConfig({ ...CREDS, username: 'alice\r\nA2 DELETE INBOX' }), 'CRLF_INJECTION');
  rejectsWith(() => parseImapSmtpConfig({ ...CREDS, mailboxFolder: 'INBOX\r\nA3 LOGOUT' }), 'CRLF_INJECTION');
  rejectsWith(() => parseImapSmtpConfig({ ...CREDS, mailboxFolder: '*' }), 'INVALID_IMAP_SMTP_CONFIG');
  rejectsWith(() => parseImapSmtpConfig(null), 'INVALID_IMAP_SMTP_CONFIG');

  try {
    parseImapSmtpConfig({ ...CREDS, password: 'hunter2-secret\n', imapHost: '10.0.0.1' });
    assert.fail('expected rejection');
  } catch (err) {
    assert.equal(err.code, 'CRLF_INJECTION');
    assert.ok(!err.message.includes('hunter2'));
    assert.ok(err.message.includes('imapHost'));
  }
});

test('sealed credential envelope roundtrips, re-validates and rejects a wrong AAD', () => {
  const key = 'test_vault_master_key_32_bytes_secret_value';
  const env = sealImapSmtpCredentials(CREDS, 'org_alpha:mbx_1', key);
  assert.ok(!JSON.stringify(env).includes('word'));
  const opened = unsealImapSmtpCredentials(env, 'org_alpha:mbx_1', key);
  assert.equal(opened.password, CREDS.password);
  assert.equal(opened.imapHost, 'imap.fastmail.com');
  assert.throws(() => unsealImapSmtpCredentials(env, 'org_beta:mbx_1', key));
});

// ---------------------------------------------------------------------------
// IMAP
// ---------------------------------------------------------------------------

/** IMAP literal for a UTF-8 string, as the latin1 octet string the executor surfaces. */
function lit(s) {
  const bytes = Buffer.from(s, 'utf8');
  return `{${bytes.length}}\r\n${bytes.toString('latin1')}`;
}

const LONG_PARAGRAPH =
  'Thanks for the call today. As promised, here is the pricing for 25 seats of the growth plan with annual billing. ' +
  'We can hold this quote through the end of January, and the onboarding package includes two live training sessions. ';

const MSG46_HEADERS =
  'Message-ID: <msg-46@northstar.io>\r\n' +
  'In-Reply-To: <root-1@northstar.io>\r\n' +
  'References: <root-1@northstar.io>\r\n' +
  'From: Maya Chen <maya@northstar.io>\r\n' +
  'To: Alice <alice@archway.io>\r\n' +
  'Cc: bob@archway.io\r\n' +
  'Subject: =?UTF-8?B?UHJpY2luZyDigJMgQ2Fmw6k=?=\r\n' +
  'Date: Wed, 23 Dec 2026 09:15:00 -0500\r\n' +
  'Content-Type: multipart/alternative; boundary="b1"\r\n\r\n';

const MSG46_TEXT =
  '--b1\r\n' +
  'Content-Type: text/plain; charset=utf-8\r\n' +
  'Content-Transfer-Encoding: quoted-printable\r\n\r\n' +
  'Hi Alice,\r\n\r\nCaf=C3=A9 pricing attached. ' +
  `${LONG_PARAGRAPH.repeat(3)}=\r\nSoft-wrapped line end.\r\n` +
  '--b1\r\n' +
  'Content-Type: text/html; charset=utf-8\r\n\r\n' +
  '<p>HTML version should be ignored</p>\r\n' +
  '--b1--\r\n';

const MSG47_HEADERS =
  'Message-ID: <msg-47@archway.io>\r\n' +
  'In-Reply-To: <msg-46@northstar.io>\r\n' +
  'References: <root-1@northstar.io> <msg-46@northstar.io>\r\n' +
  'From: alice@archway.io\r\n' +
  'To: maya@northstar.io\r\n' +
  'Subject: Re: Pricing\r\n' +
  'Date: Wed, 23 Dec 2026 10:00:00 +0000\r\n' +
  'Content-Type: text/plain; charset=utf-8\r\n' +
  'Content-Transfer-Encoding: base64\r\n\r\n';

const MSG47_TEXT = `${Buffer.from('Sounds great — sending the order form now.', 'utf8').toString('base64')}\r\n`;

const HEADER_KEY =
  'BODY[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES FROM TO CC SUBJECT DATE CONTENT-TYPE CONTENT-TRANSFER-ENCODING)]';

function fetchLine(seq, uid, envelope, headers, text, withText, partial) {
  const textItem = withText ? ` BODY[TEXT]${partial} ${lit(text)}` : '';
  return `${seq} FETCH (UID ${uid} FLAGS (\\Seen) ENVELOPE ${envelope} ${HEADER_KEY} ${lit(headers)}${textItem})`;
}

const ENV46 =
  '("Wed, 23 Dec 2026 09:15:00 -0500" "=?UTF-8?B?UHJpY2luZyDigJMgQ2Fmw6k=?=" (("Maya Chen" NIL "maya" "northstar.io")) ' +
  '(("Maya Chen" NIL "maya" "northstar.io")) NIL (("Alice" NIL "alice" "archway.io")) ((NIL NIL "bob" "archway.io")) NIL ' +
  '"<root-1@northstar.io>" "<msg-46@northstar.io>")';
const ENV47 =
  '("Wed, 23 Dec 2026 10:00:00 +0000" "Re: Pricing" ((NIL NIL "alice" "archway.io")) ((NIL NIL "alice" "archway.io")) NIL ' +
  '((NIL NIL "maya" "northstar.io")) NIL NIL "<msg-46@northstar.io>" "<msg-47@archway.io>")';

function fakeImap({ uidValidity = '1700', searchUids = [46, 47], loginOk = true } = {}) {
  const commands = [];
  let closed = false;
  const executor = {
    greeting: 'OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] Dovecot ready.',
    async execute(command) {
      commands.push(command);
      if (command.startsWith('LOGIN ')) {
        return loginOk
          ? { tag: 'A1', status: 'OK', text: 'Logged in', untagged: [] }
          : { tag: 'A1', status: 'NO', text: '[AUTHENTICATIONFAILED] Authentication failed.', untagged: [] };
      }
      if (command.startsWith('EXAMINE ')) {
        return {
          tag: 'A2',
          status: 'OK',
          text: '[READ-ONLY] Examine completed',
          untagged: ['2 EXISTS', `OK [UIDVALIDITY ${uidValidity}] UIDs valid`, 'OK [UIDNEXT 48] Predicted next UID'],
        };
      }
      if (command.startsWith('UID SEARCH ')) {
        return { tag: 'A3', status: 'OK', text: 'Search completed', untagged: [`SEARCH ${searchUids.join(' ')}`] };
      }
      if (command.startsWith('UID FETCH ')) {
        const withText = command.includes('BODY.PEEK[TEXT]');
        const partial = /BODY\.PEEK\[TEXT\]<0\.\d+>/.test(command) ? '<0>' : '';
        const lines = [];
        if (/\b46\b/.test(command.split(' ')[2])) lines.push(fetchLine(1, 46, ENV46, MSG46_HEADERS, MSG46_TEXT, withText, partial));
        if (/47/.test(command.split(' ')[2])) {
          lines.push(fetchLine(2, 47, ENV47, MSG47_HEADERS, MSG47_TEXT, withText, partial));
          lines.push('2 FETCH (FLAGS (\\Seen \\Answered))');
        }
        return { tag: 'A4', status: 'OK', text: 'Fetch completed', untagged: lines };
      }
      if (command === 'LOGOUT') return { tag: 'A5', status: 'OK', text: 'Logout completed', untagged: ['BYE'] };
      return { tag: 'AX', status: 'BAD', text: 'unexpected', untagged: [] };
    },
    async close() {
      closed = true;
    },
  };
  return { commands, factory: async () => executor, isClosed: () => closed };
}

test('IMAP initial sync: LOGIN quoting, read-only EXAMINE, SINCE search, envelope/body parsing, full_body tier', async () => {
  const imap = fakeImap();
  const adapter = new ImapSmtpMailboxAdapter({
    credentials: CREDS,
    privacyTier: 'full_body',
    imapExecutorFactory: imap.factory,
    now: () => NOW,
  });
  const res = await adapter.sync({});

  const [login, examine, search, fetch, logout] = imap.commands;
  assert.equal(login, `LOGIN "alice@archway.io" ${imapQuote(CREDS.password)}`);
  assert.ok(login.includes('p\\"ss\\\\word'));
  assert.equal(examine, 'EXAMINE "INBOX"');
  assert.equal(search, 'UID SEARCH SINCE 23-Nov-2026');
  assert.ok(fetch.startsWith('UID FETCH 46:47 (UID FLAGS ENVELOPE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES FROM TO CC SUBJECT DATE'));
  assert.ok(fetch.includes('BODY.PEEK[TEXT]<0.'));
  assert.equal(logout, 'LOGOUT');
  assert.ok(imap.isClosed());

  assert.equal(res.messages.length, 2);
  const [m46, m47] = res.messages;
  assert.equal(m46.externalMessageId, 'msg-46@northstar.io');
  assert.equal(m46.threadId, 'root-1@northstar.io');
  assert.equal(m46.direction, 'inbound');
  assert.equal(m46.fromEmail, 'maya@northstar.io');
  assert.deepEqual(m46.toEmails, ['alice@archway.io']);
  assert.deepEqual(m46.ccEmails, ['bob@archway.io']);
  assert.equal(m46.subject, 'Pricing – Café');
  assert.equal(m46.occurredAt, '2026-12-23T14:15:00.000Z');
  assert.equal(m46.inReplyTo, 'root-1@northstar.io');
  assert.deepEqual(m46.flags, ['\\Seen']);
  assert.ok(m46.bodyText.startsWith('Hi Alice,\n\nCafé pricing attached.'));
  assert.ok(m46.bodyText.includes('Soft-wrapped line end.'));
  assert.ok(!m46.bodyText.includes('HTML version'));
  assert.ok(m46.bodyText.length > 240);
  assert.equal(m46.visibilityLevel, 'full_body');

  assert.equal(m47.direction, 'outbound');
  assert.equal(m47.threadId, 'root-1@northstar.io');
  assert.deepEqual(m47.references, ['root-1@northstar.io', 'msg-46@northstar.io']);
  assert.deepEqual(m47.flags, ['\\Seen', '\\Answered']);
  assert.equal(m47.bodyText, 'Sounds great — sending the order form now.');

  assert.equal(res.nextCursor.cursor, 'uid:47');
  assert.equal(res.nextCursor.lastUid, 47);
  assert.equal(res.nextCursor.uidValidity, '1700');
  assert.equal(res.nextCursor.folder, 'INBOX');
  assert.equal(res.nextCursor.hasMore, false);

  // Output plugs straight into the Lane 1 privacy pipeline.
  const redacted = applyPrivacyTier(m46, 'full_content');
  assert.equal(redacted.fromEmail, 'maya@northstar.io');
});

test('IMAP privacy tiers: metadata_only never fetches the body, snippet caps at 240 chars', async () => {
  const meta = fakeImap();
  const metaRes = await new ImapSmtpMailboxAdapter({ credentials: CREDS, imapExecutorFactory: meta.factory, now: () => NOW }).sync({});
  const metaFetch = meta.commands.find((c) => c.startsWith('UID FETCH'));
  assert.ok(!metaFetch.includes('BODY.PEEK[TEXT]'), 'metadata_only must not download message text');
  for (const m of metaRes.messages) {
    assert.equal(m.bodyText, null);
    assert.equal(m.subject, '');
    assert.equal(m.visibilityLevel, 'metadata_only');
  }
  assert.equal(metaRes.messages[0].fromEmail, 'maya@northstar.io');

  const subj = fakeImap();
  const subjRes = await new ImapSmtpMailboxAdapter({
    credentials: CREDS,
    privacyTier: 'subject_and_metadata',
    imapExecutorFactory: subj.factory,
    now: () => NOW,
  }).sync({});
  assert.ok(!subj.commands.find((c) => c.startsWith('UID FETCH')).includes('BODY.PEEK[TEXT]'));
  assert.equal(subjRes.messages[0].subject, 'Pricing – Café');
  assert.equal(subjRes.messages[0].bodyText, null);

  const snip = fakeImap();
  const snipRes = await new ImapSmtpMailboxAdapter({
    credentials: CREDS,
    privacyTier: 'snippet',
    imapExecutorFactory: snip.factory,
    now: () => NOW,
  }).sync({});
  assert.ok(snip.commands.find((c) => c.startsWith('UID FETCH')).includes('BODY.PEEK[TEXT]<0.16384>'));
  const s46 = snipRes.messages[0];
  assert.equal(Array.from(s46.bodyText).length, 240);
  assert.ok(s46.bodyText.startsWith('Hi Alice, Café pricing attached.'));
  assert.ok(!s46.bodyText.includes('\n'));
  assert.equal(s46.visibilityLevel, 'snippet');

  assert.equal(buildImapFetchItems('full_content'), buildImapFetchItems('full_body'));
  assert.throws(() => buildImapFetchItems('everything'), { code: 'INVALID_PRIVACY_TIER' });
});

test('IMAP incremental sync: uid cursor, n:* quirk filtering, maxMessages paging, UIDVALIDITY reset', async () => {
  const inc = fakeImap({ searchUids: [46, 47] });
  const adapter = new ImapSmtpMailboxAdapter({ credentials: CREDS, imapExecutorFactory: inc.factory, now: () => NOW });
  const res = await adapter.sync({ cursor: 'uid:45', uidValidity: '1700', folder: 'INBOX' });
  assert.equal(inc.commands[2], 'UID SEARCH UID 46:*');
  assert.equal(res.messages.length, 2);
  assert.equal(res.nextCursor.cursor, 'uid:47');

  // RFC 3501: "48:*" still returns the highest UID (47) when nothing is newer.
  const none = fakeImap({ searchUids: [47] });
  const noneRes = await new ImapSmtpMailboxAdapter({ credentials: CREDS, imapExecutorFactory: none.factory, now: () => NOW }).sync(
    { cursor: 'uid:47', uidValidity: '1700' },
  );
  assert.equal(none.commands[2], 'UID SEARCH UID 48:*');
  assert.ok(!none.commands.some((c) => c.startsWith('UID FETCH')));
  assert.equal(noneRes.messages.length, 0);
  assert.equal(noneRes.nextCursor.cursor, 'uid:47');

  const paged = fakeImap({ searchUids: [46, 47] });
  const pagedRes = await new ImapSmtpMailboxAdapter({ credentials: CREDS, imapExecutorFactory: paged.factory, now: () => NOW }).sync(
    { lastUid: 45 },
    { maxMessages: 1 },
  );
  assert.ok(paged.commands.find((c) => c.startsWith('UID FETCH')).startsWith('UID FETCH 46 '));
  assert.equal(pagedRes.messages.length, 1);
  assert.equal(pagedRes.nextCursor.cursor, 'uid:46');
  assert.equal(pagedRes.nextCursor.hasMore, true);

  const reset = fakeImap({ uidValidity: '9999' });
  const resetRes = await new ImapSmtpMailboxAdapter({ credentials: CREDS, imapExecutorFactory: reset.factory, now: () => NOW }).sync(
    { cursor: 'uid:500', uidValidity: '1700' },
  );
  assert.equal(reset.commands[2], 'UID SEARCH SINCE 23-Nov-2026');
  assert.equal(resetRes.nextCursor.uidValidity, '9999');
  assert.equal(resetRes.nextCursor.cursor, 'uid:47');
});

test('ImapSmtpMailboxAdapter.sync updates syncHealth, pending page flags, and lastHealthySyncAt across paged and recovered syncs', async () => {
  const priorHealthyIso = '2026-12-20T00:00:00.000Z';
  const later = new Date('2026-12-23T12:05:00.000Z');
  const degradedSeedCursor = {
    cursor: 'uid:45',
    lastUid: 45,
    uidValidity: '1700',
    folder: 'INBOX',
    syncHealth: 'degraded',
    lastSyncError: 'Mailbox credentials unavailable or disconnected',
    imapPendingUids: [46],
    hasPendingPages: true,
    lastHealthySyncAt: priorHealthyIso,
    lastSyncedAt: priorHealthyIso,
  };

  // 1. Paged sync (hasMore: true) stays degraded with hasPendingPages=true and preserves prior lastHealthySyncAt.
  const pagedImap = fakeImap({ searchUids: [46, 47] });
  const pagedRes = await new ImapSmtpMailboxAdapter({
    credentials: CREDS,
    imapExecutorFactory: pagedImap.factory,
    now: () => NOW,
  }).sync(degradedSeedCursor, { maxMessages: 1 });
  assert.equal(pagedRes.nextCursor.hasMore, true);
  assert.equal(pagedRes.nextCursor.hasPendingPages, true);
  assert.equal(pagedRes.nextCursor.syncHealth, 'degraded');
  assert.equal(pagedRes.nextCursor.lastSyncAttemptAt, NOW.toISOString());
  assert.equal(pagedRes.nextCursor.lastHealthySyncAt, priorHealthyIso);
  assert.equal(pagedRes.nextCursor.lastSyncedAt, priorHealthyIso);
  const pagedHealth = assessMailboxSyncHealth(pagedRes.nextCursor, { now: NOW });
  assert.equal(pagedHealth.healthy, false);
  assert.equal(pagedHealth.hasPendingPages, true);

  // 2. Final page (hasMore: false) clears degraded state/error/pending markers and advances lastHealthySyncAt.
  const finalImap = fakeImap({ searchUids: [47] });
  const finalRes = await new ImapSmtpMailboxAdapter({
    credentials: CREDS,
    imapExecutorFactory: finalImap.factory,
    now: () => later,
  }).sync(pagedRes.nextCursor, { maxMessages: 50 });
  assert.equal(finalRes.nextCursor.hasMore, false);
  assert.equal(finalRes.nextCursor.syncHealth, 'healthy');
  assert.equal(finalRes.nextCursor.lastSyncAttemptAt, later.toISOString());
  assert.equal(finalRes.nextCursor.lastHealthySyncAt, later.toISOString());
  assert.equal(finalRes.nextCursor.lastSyncedAt, later.toISOString());
  assert.equal('lastSyncError' in finalRes.nextCursor, false);
  assert.equal('imapPendingUids' in finalRes.nextCursor, false);
  assert.equal('hasPendingPages' in finalRes.nextCursor, false);
  assert.equal(assessMailboxSyncHealth(finalRes.nextCursor, { now: later, maxStaleMs: 60_000 }).healthy, true);

  // 3. Direct recovery after reconnect (hasMore: false on previously degraded cursor) clears stale markers immediately.
  const recoveredImap = fakeImap({ searchUids: [46, 47] });
  const recoveredRes = await new ImapSmtpMailboxAdapter({
    credentials: CREDS,
    imapExecutorFactory: recoveredImap.factory,
    now: () => later,
  }).sync(degradedSeedCursor, { maxMessages: 50 });
  assert.equal(recoveredRes.nextCursor.syncHealth, 'healthy');
  assert.equal(recoveredRes.nextCursor.lastHealthySyncAt, later.toISOString());
  assert.equal('lastSyncError' in recoveredRes.nextCursor, false);
  assert.equal('imapPendingUids' in recoveredRes.nextCursor, false);
  assert.equal('hasPendingPages' in recoveredRes.nextCursor, false);
  assert.equal(assessMailboxSyncHealth(recoveredRes.nextCursor, { now: later, maxStaleMs: 60_000 }).healthy, true);
});

test('IMAP failures fail closed without leaking the password, and folders are encoded safely', async () => {
  const bad = fakeImap({ loginOk: false });
  const adapter = new ImapSmtpMailboxAdapter({ credentials: CREDS, imapExecutorFactory: bad.factory, now: () => NOW });
  await assert.rejects(adapter.sync({}), (err) => err.code === 'IMAP_AUTH_FAILED' && !err.message.includes('word'));
  assert.ok(bad.isClosed());

  assert.equal(encodeImapMailboxName('Entwürfe'), 'Entw&APw-rfe');
  assert.equal(encodeImapMailboxName('R&D'), 'R&-D');
  assert.equal(imapQuote('a"b\\c'), '"a\\"b\\\\c"');
  rejectsWith(() => imapQuote('INBOX\r\nA9 DELETE INBOX'), 'CRLF_INJECTION');
  assert.equal(toImapUidSet([7, 3, 1, 2, 9, 10]), '1:3,7,9:10');
  assert.equal(decodeMimeWords('=?iso-8859-1?Q?Caf=E9_au_lait?= =?UTF-8?B?4pyT?='), 'Café au lait✓');
});

test('ImapResponseReader reassembles literals split across TCP chunks, including mid-UTF-8', () => {
  const headers = 'Subject: Grüße\r\nFrom: jörg@example.de\r\n\r\n';
  const wire = Buffer.from(
    `* 3 FETCH (UID 9 ENVELOPE (NIL "x" NIL NIL NIL NIL NIL NIL NIL "<m9@example.de>") ${HEADER_KEY} {${Buffer.byteLength(headers)}}\r\n${headers})\r\n* OK still here\r\nA0001 OK done\r\n`,
    'utf8',
  );
  const reader = new ImapResponseReader();
  const out = [];
  for (let i = 0; i < wire.length; i += 7) out.push(...reader.push(wire.subarray(i, i + 7)));
  assert.equal(out.length, 3);
  assert.equal(out[2], 'A0001 OK done');
  const [msg] = parseImapFetchResponses([out[0].slice(2)]);
  assert.equal(msg.uid, 9);
  assert.equal(msg.messageId, 'm9@example.de');
  assert.equal(msg.subject, 'x');
});

// ---------------------------------------------------------------------------
// SMTP
// ---------------------------------------------------------------------------

const REPLY_SECRET = 'reply_signing_secret_for_tests_32b';

test('buildRfc5322Message emits signed Reply-To, threading headers and deterministic Message-ID', () => {
  const replyTo = buildSignedRecordReplyTo('org_alpha', 'deal', '0f8fad5b-d9cb-469f-a165-70867728950e', 'reply.archway.io', REPLY_SECRET);
  const msg = {
    from: 'alice@archway.io',
    fromName: 'Alice "Ace" Rep',
    to: ['maya@northstar.io'],
    cc: ['bob@archway.io'],
    bcc: ['audit@archway.io'],
    replyTo,
    subject: 'Re: Pricing – Café',
    text: 'Hi Maya,\nLine two\r\n.leading dot line\nTrailing space ',
    inReplyTo: 'msg-46@northstar.io',
    references: ['<root-1@northstar.io>'],
    idempotencyKey: 'seq_123:step_2',
  };
  const built = buildRfc5322Message(msg, { now: NOW });
  const [head, body] = built.data.split('\r\n\r\n');
  const headerLines = head.split('\r\n');

  assert.ok(headerLines.includes('Date: Wed, 23 Dec 2026 12:00:00 +0000'));
  assert.ok(headerLines.includes('From: "Alice \\"Ace\\" Rep" <alice@archway.io>'));
  assert.ok(headerLines.includes('To: maya@northstar.io'));
  assert.ok(headerLines.includes('Cc: bob@archway.io'));
  assert.ok(headerLines.includes(`Reply-To: ${replyTo}`));
  assert.ok(headerLines.includes('In-Reply-To: <msg-46@northstar.io>'));
  assert.ok(head.includes('References: <root-1@northstar.io>\r\n <msg-46@northstar.io>'));
  assert.ok(headerLines.includes('MIME-Version: 1.0'));
  assert.ok(headerLines.some((l) => /^Subject: =\?UTF-8\?B\?/.test(l)));
  assert.equal(decodeMimeWords(head.match(/Subject: ([^\r]+(?:\r\n [^\r]+)*)/)[1].replace(/\r\n /g, ' ')), 'Re: Pricing – Café');
  assert.ok(!head.toLowerCase().includes('bcc'), 'Bcc must never appear in headers');
  assert.deepEqual(built.recipients, ['maya@northstar.io', 'bob@archway.io', 'audit@archway.io']);
  assert.equal(built.envelopeFrom, 'alice@archway.io');

  const replyHeader = headerLines.find((l) => l.startsWith('Reply-To: ')).slice('Reply-To: '.length);
  const verified = verifySignedRecordReplyTo(replyHeader, REPLY_SECRET);
  assert.equal(verified.ok, true);
  assert.equal(verified.targetKind, 'deal');
  assert.equal(verified.recordId, '0f8fad5b-d9cb-469f-a165-70867728950e');

  assert.match(built.messageId, /^<acrm\.[0-9a-f]{32}@archway\.io>$/);
  assert.equal(buildRfc5322Message(msg, { now: NOW }).messageId, built.messageId, 'retries reuse the Message-ID');
  assert.notEqual(buildRfc5322Message({ ...msg, idempotencyKey: 'other' }).messageId, built.messageId);

  assert.ok(!/(^|[^\r])\n/.test(built.data), 'every line ending is CRLF');
  assert.ok(built.data.split('\r\n').every((l) => l.length <= 998));
  assert.ok(body.includes('Hi Maya,\r\nLine two\r\n.leading dot line\r\nTrailing space=20'));
});

test('buildRfc5322Message rejects CRLF header injection in every header input', () => {
  const base = { from: 'alice@archway.io', to: ['maya@northstar.io'], subject: 'Hi', text: 'x', idempotencyKey: 'k1' };
  rejectsWith(() => buildRfc5322Message({ ...base, subject: 'Hi\r\nBcc: victim@evil.test' }), 'CRLF_INJECTION');
  rejectsWith(() => buildRfc5322Message({ ...base, subject: 'Hi\nX-Injected: 1' }), 'CRLF_INJECTION');
  rejectsWith(() => buildRfc5322Message({ ...base, to: ['maya@northstar.io\r\nBcc: victim@evil.test'] }), 'CRLF_INJECTION');
  rejectsWith(() => buildRfc5322Message({ ...base, from: 'alice@archway.io\n' }), 'CRLF_INJECTION');
  rejectsWith(() => buildRfc5322Message({ ...base, replyTo: 'r@archway.io\r\nX: y' }), 'CRLF_INJECTION');
  rejectsWith(() => buildRfc5322Message({ ...base, fromName: 'Alice\r\nBcc: x@evil.test' }), 'CRLF_INJECTION');
  rejectsWith(() => buildRfc5322Message({ ...base, inReplyTo: '<a@b>\r\nBcc: x@evil.test' }), 'CRLF_INJECTION');
  rejectsWith(() => buildRfc5322Message({ ...base, to: ['Maya <maya@northstar.io>'] }), 'INVALID_EMAIL_ADDRESS');
  rejectsWith(() => buildRfc5322Message({ ...base, to: [] }), 'INVALID_RECIPIENT_COUNT');
  rejectsWith(
    () => buildRfc5322Message({ ...base, to: Array.from({ length: 51 }, (_, i) => `r${i}@northstar.io`) }),
    'INVALID_RECIPIENT_COUNT',
  );
  rejectsWith(() => buildRfc5322Message({ ...base, idempotencyKey: ' ' }), 'MISSING_IDEMPOTENCY_KEY');

  // Body CR/LF cannot create headers: bare LF and CR become CRLF inside the QP body.
  const built = buildRfc5322Message({ ...base, text: 'one\nBcc: victim@evil.test\rthree' });
  const [head] = built.data.split('\r\n\r\n');
  assert.ok(!head.includes('victim'));
  assert.equal(dotStuff('a\n.b\r\n..c'), 'a\r\n..b\r\n...c\r\n.\r\n');
});

function scriptedSmtp(replies, { tlsOk = true } = {}) {
  const writes = [];
  let upgraded = false;
  const queue = [...replies];
  return {
    writes,
    upgraded: () => upgraded,
    io: {
      async readReply() {
        const next = queue.shift();
        if (!next) throw new Error('script exhausted');
        return next;
      },
      async write(d) {
        writes.push(d);
      },
      async upgradeToTls() {
        if (!tlsOk) throw new Error('tls failed');
        upgraded = true;
      },
      close() {},
    },
  };
}

const r = (code, ...lines) => ({ code, lines: lines.length ? lines : ['ok'] });

test('runSmtpDialog performs STARTTLS before AUTH PLAIN, dot-stuffs DATA and tracks recipients', async () => {
  const s = scriptedSmtp([
    r(220, 'smtp.fastmail.com ESMTP'),
    r(250, 'smtp.fastmail.com', 'PIPELINING', 'STARTTLS', '8BITMIME'),
    r(220, 'Ready to start TLS'),
    r(250, 'smtp.fastmail.com', 'AUTH PLAIN LOGIN', 'SIZE 71000000'),
    r(235, 'Authentication successful'),
    r(250, 'Sender ok'),
    r(250, 'Recipient ok'),
    r(550, 'No such user'),
    r(354, 'End data with <CR><LF>.<CR><LF>'),
    r(250, 'Ok: queued as 4FxK2'),
    r(221, 'Bye'),
  ]);
  const out = await runSmtpDialog(s.io, {
    security: 'starttls',
    username: 'alice@archway.io',
    password: 'app-password',
    heloName: 'archway.io',
    envelopeFrom: 'alice@archway.io',
    recipients: ['maya@northstar.io', 'ghost@northstar.io'],
    data: 'Subject: x\r\n\r\n.hidden\r\nbody',
  });
  assert.equal(s.upgraded(), true);
  const authIdx = s.writes.findIndex((w) => w.startsWith('AUTH PLAIN '));
  assert.ok(s.writes.indexOf('STARTTLS\r\n') < authIdx, 'credentials only after TLS upgrade');
  assert.equal(
    Buffer.from(s.writes[authIdx].slice('AUTH PLAIN '.length).trim(), 'base64').toString('utf8'),
    '\0alice@archway.io\0app-password',
  );
  assert.ok(s.writes.includes('MAIL FROM:<alice@archway.io>\r\n'));
  assert.ok(s.writes.includes('RCPT TO:<maya@northstar.io>\r\n'));
  assert.ok(s.writes.includes('Subject: x\r\n\r\n..hidden\r\nbody\r\n.\r\n'));
  assert.deepEqual(out.accepted, ['maya@northstar.io']);
  assert.deepEqual(out.rejected, ['ghost@northstar.io']);
  assert.equal(out.response, 'Ok: queued as 4FxK2');
});

test('runSmtpDialog refuses plaintext AUTH when STARTTLS is missing and falls back to AUTH LOGIN', async () => {
  const noTls = scriptedSmtp([r(220), r(250, 'mx', 'AUTH PLAIN')]);
  await assert.rejects(
    runSmtpDialog(noTls.io, {
      security: 'starttls',
      username: 'u@example.com',
      password: 'pw',
      heloName: 'example.com',
      envelopeFrom: 'u@example.com',
      recipients: ['v@example.com'],
      data: 'x',
    }),
    { code: 'SMTP_STARTTLS_UNAVAILABLE' },
  );
  assert.ok(!noTls.writes.some((w) => w.startsWith('AUTH')));

  const login = scriptedSmtp([r(220), r(250, 'mx', 'AUTH LOGIN'), r(334), r(334), r(235), r(250), r(250), r(354), r(250, 'queued'), r(221)]);
  const out = await runSmtpDialog(login.io, {
    security: 'implicit',
    username: 'u@example.com',
    password: 'pw',
    heloName: 'example.com',
    envelopeFrom: 'u@example.com',
    recipients: ['v@example.com'],
    data: 'x',
  });
  assert.equal(login.upgraded(), false);
  assert.ok(login.writes.includes('AUTH LOGIN\r\n'));
  assert.ok(login.writes.includes(`${Buffer.from('pw').toString('base64')}\r\n`));
  assert.deepEqual(out.accepted, ['v@example.com']);

  const authFail = scriptedSmtp([r(220), r(250, 'mx', 'AUTH PLAIN'), r(535, 'Bad credentials')]);
  await assert.rejects(
    runSmtpDialog(authFail.io, {
      security: 'implicit',
      username: 'u@example.com',
      password: 'pw',
      heloName: 'example.com',
      envelopeFrom: 'u@example.com',
      recipients: ['v@example.com'],
      data: 'x',
    }),
    { code: 'SMTP_PERMANENT_FAILURE' },
  );
});

test('SmtpMailTransport and adapter.send deliver through an injected SmtpSessionRunner idempotently', async () => {
  const deliveries = [];
  const runner = {
    async deliver(req) {
      deliveries.push(req);
      return { accepted: req.recipients, rejected: [], response: '250 queued' };
    },
  };
  const replyTo = buildSignedRecordReplyTo('org_alpha', 'quote', 'Q-1042', 'reply.archway.io', REPLY_SECRET);
  const transport = new SmtpMailTransport(parseImapSmtpConfig(CREDS), { runner, now: () => NOW });
  const sent = await transport.send({
    from: 'alice@archway.io',
    to: ['maya@northstar.io'],
    replyTo,
    subject: 'Your quote',
    text: 'Attached.',
    html: '<p>Attached.</p>',
    idempotencyKey: 'quote_send:Q-1042',
  });
  assert.equal(sent.provider, 'imap_smtp');
  assert.equal(sent.replyTo, replyTo);
  assert.equal(deliveries.length, 1);
  const req = deliveries[0];
  assert.equal(req.host, 'smtp.fastmail.com');
  assert.equal(req.port, 587);
  assert.equal(req.security, 'starttls');
  assert.equal(req.heloName, 'archway.io');
  assert.ok(req.data.includes(`Reply-To: ${replyTo}`));
  assert.ok(/Content-Type: multipart\/alternative; boundary="=_acrm_[0-9a-f]{24}"/.test(req.data));
  assert.ok(req.data.includes('Content-Type: text/html; charset=utf-8'));

  const again = await transport.send({
    from: 'alice@archway.io',
    to: ['maya@northstar.io'],
    subject: 'Your quote',
    text: 'Attached.',
    idempotencyKey: 'quote_send:Q-1042',
  });
  assert.equal(again.messageId, sent.messageId);
  assert.equal(deliveries.length, 1, 'same idempotencyKey does not resend');

  const adapter = new ImapSmtpMailboxAdapter({ credentials: CREDS, smtpRunner: runner, now: () => NOW });
  const out = await adapter.send({
    fromEmail: 'alice@archway.io',
    toEmail: 'maya@northstar.io',
    subject: 'Re: Pricing',
    text: 'Following up.',
    inReplyTo: '<msg-46@northstar.io>',
    idempotencyKey: 'rep_send_1',
  });
  assert.equal(out.provider, 'imap_smtp');
  assert.match(out.externalMessageId, /^acrm\.[0-9a-f]{32}@archway\.io$/);
  assert.equal(out.threadId, 'msg-46@northstar.io');
  assert.ok(deliveries[1].data.includes('In-Reply-To: <msg-46@northstar.io>'));

  await assert.rejects(
    adapter.send({ fromEmail: 'alice@archway.io', toEmail: 'x@y.io\r\nRCPT TO:<z@evil.test>', subject: 's', text: 't', idempotencyKey: 'k' }),
    { code: 'CRLF_INJECTION' },
  );
});

// ---------------------------------------------------------------------------
// CalDAV
// ---------------------------------------------------------------------------

const RANGE = { timeMinIso: '2026-12-28T00:00:00Z', timeMaxIso: '2027-01-01T00:00:00Z' };

const ICS_MAIN = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Test//EN',
  'BEGIN:VTIMEZONE',
  'TZID:America/New_York',
  'BEGIN:STANDARD',
  'DTSTART:19701101T020000',
  'TZOFFSETFROM:-0400',
  'TZOFFSETTO:-0500',
  'END:STANDARD',
  'END:VTIMEZONE',
  'BEGIN:VEVENT',
  'UID:utc-event',
  'SUMMARY:Pricing &amp; terms review with a long folded summary line that keeps going past',
  '  seventy-five octets',
  'DTSTART:20261228T150000Z',
  'DTEND:20261228T160000Z',
  'BEGIN:VALARM',
  'TRIGGER:-PT15M',
  'DTSTART:20261231T000000Z',
  'DURATION:PT1H',
  'END:VALARM',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:tzid-event',
  'DTSTART;TZID="America/New_York":20261228T103000',
  'DTEND;TZID=America/New_York:20261228T113000',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:duration-event',
  'DTSTART:20261229T170000Z',
  'DURATION:PT45M',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:transparent',
  'DTSTART:20261229T080000Z',
  'DTEND:20261229T090000Z',
  'TRANSP:TRANSPARENT',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:cancelled',
  'DTSTART:20261229T100000Z',
  'DTEND:20261229T110000Z',
  'STATUS:CANCELLED',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:spans-range-start',
  'DTSTART:20261227T230000Z',
  'DTEND:20261228T010000Z',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:out-of-range',
  'DTSTART:20270105T100000Z',
  'DTEND:20270105T110000Z',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

const ICS_ALLDAY = [
  'BEGIN:VCALENDAR',
  'BEGIN:VEVENT',
  'UID:all-day',
  'DTSTART;VALUE=DATE:20261230',
  'DTEND;VALUE=DATE:20261231',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

const MULTISTATUS = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/dav/calendars/user/alice@archway.io/Default/a.ics</d:href>
    <d:propstat><d:prop><d:getetag>"1"</d:getetag><cal:calendar-data>${ICS_MAIN.replace(/&amp;/g, '&amp;amp;')}</cal:calendar-data></d:prop>
    <d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/calendars/user/alice@archway.io/Default/b.ics</d:href>
    <d:propstat><d:prop><cal:calendar-data><![CDATA[${ICS_ALLDAY}]]></cal:calendar-data></d:prop>
    <d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
</d:multistatus>`;

const EXPECTED_BUSY = [
  { start: '2026-12-28T00:00:00.000Z', end: '2026-12-28T01:00:00.000Z' },
  { start: '2026-12-28T15:00:00.000Z', end: '2026-12-28T16:30:00.000Z' },
  { start: '2026-12-29T17:00:00.000Z', end: '2026-12-29T17:45:00.000Z' },
  { start: '2026-12-30T00:00:00.000Z', end: '2026-12-31T00:00:00.000Z' },
];

test('buildCalDavCalendarQuery emits an RFC 4791 VEVENT time-range REPORT with server-side expansion', () => {
  const xml = buildCalDavCalendarQuery('2026-12-28T00:00:00.000Z', '2027-01-01T00:00:00Z');
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="utf-8" ?>'));
  assert.ok(xml.includes('<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">'));
  assert.ok(xml.includes('<C:comp-filter name="VCALENDAR">'));
  assert.ok(xml.includes('<C:comp-filter name="VEVENT">'));
  assert.ok(xml.includes('<C:time-range start="20261228T000000Z" end="20270101T000000Z"/>'));
  assert.ok(xml.includes('<C:expand start="20261228T000000Z" end="20270101T000000Z"/>'));
  assert.throws(() => buildCalDavCalendarQuery('not-a-date', '2027-01-01T00:00:00Z'), { code: 'INVALID_TIME_RANGE' });
});

test('parseIcsBusyWindows handles UTC, TZID, VALUE=DATE, DURATION, transparency, nesting, clipping and merging', () => {
  const docs = extractCalendarData(MULTISTATUS);
  assert.equal(docs.length, 2);
  assert.ok(docs[0].includes('SUMMARY:Pricing &amp; terms'), 'XML entities decoded once');
  assert.deepEqual(parseIcsBusyWindows(docs, RANGE), EXPECTED_BUSY);

  const floating = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20260701T090000\r\nDTEND:20260701T100000\r\nEND:VEVENT\r\nEND:VCALENDAR';
  assert.deepEqual(
    parseIcsBusyWindows(floating, { timeMinIso: '2026-07-01T00:00:00Z', timeMaxIso: '2026-07-02T00:00:00Z', defaultTimeZone: 'Europe/Berlin' }),
    [{ start: '2026-07-01T07:00:00.000Z', end: '2026-07-01T08:00:00.000Z' }],
  );
  const windowsTz =
    'BEGIN:VEVENT\nDTSTART;TZID=Pacific Standard Time:20261228T090000\nDTEND;TZID=/example.org/2025a/America/Los_Angeles:20261228T100000\nEND:VEVENT';
  assert.deepEqual(parseIcsBusyWindows(windowsTz, RANGE), [{ start: '2026-12-28T17:00:00.000Z', end: '2026-12-28T18:00:00.000Z' }]);
  const allDayNoEnd = 'BEGIN:VEVENT\nDTSTART;VALUE=DATE:20261231\nEND:VEVENT';
  assert.deepEqual(parseIcsBusyWindows(allDayNoEnd, RANGE), [{ start: '2026-12-31T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' }]);
  const freebusy =
    'BEGIN:VFREEBUSY\nFREEBUSY;FBTYPE=BUSY:20261229T120000Z/20261229T130000Z,20261229T140000Z/PT30M\nFREEBUSY;FBTYPE=FREE:20261229T150000Z/PT1H\nEND:VFREEBUSY';
  assert.deepEqual(parseIcsBusyWindows(freebusy, RANGE), [
    { start: '2026-12-29T12:00:00.000Z', end: '2026-12-29T13:00:00.000Z' },
    { start: '2026-12-29T14:00:00.000Z', end: '2026-12-29T14:30:00.000Z' },
  ]);
  assert.throws(() => parseIcsBusyWindows('', { timeMinIso: RANGE.timeMaxIso, timeMaxIso: RANGE.timeMinIso }), {
    code: 'INVALID_TIME_RANGE',
  });
});

test('queryFreeBusy sends an authenticated Depth:1 REPORT with redirects disabled and parses the 207', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(MULTISTATUS, { status: 207, headers: { 'content-type': 'application/xml' } });
  };
  const busy = await queryFreeBusy({
    caldavUrl: CREDS.caldavUrl,
    username: CREDS.username,
    password: 'app-pass',
    ...RANGE,
    fetchImpl,
    resolveHost: PUBLIC_DNS,
  });
  assert.deepEqual(busy, EXPECTED_BUSY);
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, CREDS.caldavUrl);
  assert.equal(init.method, 'REPORT');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.depth, '1');
  assert.equal(init.headers['content-type'], 'application/xml; charset=utf-8');
  assert.equal(init.headers.authorization, `Basic ${Buffer.from('alice@archway.io:app-pass').toString('base64')}`);
  assert.equal(init.body, buildCalDavCalendarQuery(RANGE.timeMinIso, RANGE.timeMaxIso));

  const adapter = new CalDavCalendarAdapter(parseImapSmtpConfig(CREDS), { fetch: fetchImpl, resolveHost: PUBLIC_DNS });
  assert.equal(adapter.provider, 'caldav');
  assert.deepEqual(await adapter.fetchFreeBusy({ timeMin: RANGE.timeMinIso, timeMax: RANGE.timeMaxIso }), EXPECTED_BUSY);
});

test('queryFreeBusy fails closed on SSRF targets, DNS rebinding, auth errors and bad ranges', async () => {
  let fetched = 0;
  const fetchImpl = async () => {
    fetched += 1;
    return new Response('', { status: 401 });
  };
  const base = { username: 'alice@archway.io', password: 'pw', ...RANGE, fetchImpl, resolveHost: PUBLIC_DNS };
  for (const caldavUrl of [
    'https://169.254.169.254/latest/meta-data/',
    'https://127.0.0.1/dav/',
    'https://localhost/dav/',
    'https://[::1]/dav/',
    'https://nextcloud.internal/remote.php/dav/',
    'http://caldav.fastmail.com/dav/',
    'https://caldav.fastmail.com:8080/dav/',
    'https://caldav.fastmail.com/dav/\r\nX: y',
  ]) {
    await assert.rejects(queryFreeBusy({ ...base, caldavUrl }), (err) => err instanceof MailPolicyError, caldavUrl);
  }
  await assert.rejects(
    queryFreeBusy({ ...base, caldavUrl: CREDS.caldavUrl, resolveHost: async () => ['10.0.0.8'] }),
    { code: 'UNSAFE_MAIL_HOST' },
  );
  assert.equal(fetched, 0, 'no request leaves for blocked targets');

  await assert.rejects(queryFreeBusy({ ...base, caldavUrl: CREDS.caldavUrl }), { code: 'CALDAV_AUTH_FAILED' });
  await assert.rejects(
    queryFreeBusy({ ...base, caldavUrl: CREDS.caldavUrl, fetchImpl: async () => new Response('nope', { status: 500 }) }),
    { code: 'CALDAV_REPORT_FAILED' },
  );
  await assert.rejects(
    queryFreeBusy({ ...base, caldavUrl: CREDS.caldavUrl, timeMinIso: '2026-01-01T00:00:00Z', timeMaxIso: '2027-06-01T00:00:00Z' }),
    { code: 'INVALID_TIME_RANGE' },
  );
  await assert.rejects(queryFreeBusy({ ...base, caldavUrl: CREDS.caldavUrl, username: 'a:b' }), { code: 'INVALID_CALDAV_USERNAME' });
});
