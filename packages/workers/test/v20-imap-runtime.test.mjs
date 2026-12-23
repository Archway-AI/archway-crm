import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';
import { CrmOAuthVaultRepository } from '@archwayai/crm-db';
import {
  ImapSmtpMailboxAdapter,
  MailPolicyError,
  runSmtpDialog,
  sealImapSmtpCredentials,
  sealJsonEnvelope,
} from '@archwayai/crm-mail';
import {
  createSealedImapMailboxAdapter,
  querySealedCalDavFreeBusy,
  resolveSealedImapSmtpCredentials,
  sendViaSealedImapSmtp,
  syncSealedImapMailbox,
} from '../dist/imap-runtime.js';

const MASTER_KEY = 'test-vault-master-key-0123456789';
const ORG = 'org_a';
const REF = 'vault:imap_smtp/alice_archway.io';
const PASSWORD = 'pa"ss\\word-SENTINEL';
const CONFIG = {
  imapHost: 'imap.fastmail.com',
  imapPort: 993,
  smtpHost: 'smtp.fastmail.com',
  smtpPort: 587,
  caldavUrl: 'https://caldav.fastmail.com/dav/calendars/user/alice@archway.io/Default/',
  username: 'alice@archway.io',
  password: PASSWORD,
  tls: true,
};
const NOW = new Date('2026-12-23T12:00:00Z');

/** Seals exactly as `POST /v1/mailboxes/imap` does. */
function sealedRow(overrides = {}, { config = CONFIG, org = ORG, envelope } = {}) {
  const sealed = envelope ?? sealImapSmtpCredentials(config, `${org}:${REF}`, MASTER_KEY);
  return {
    id: 'b1',
    org_id: org,
    owner_id: 'rep_me',
    binding_ref: REF,
    provider: 'imap_smtp',
    account_email: 'alice@archway.io',
    scopes_json: ['imap', 'smtp', 'caldav'],
    key_version: sealed.keyVersion,
    sealed_iv: sealed.iv,
    sealed_tag: sealed.tag,
    sealed_ciphertext: sealed.ciphertext,
    token_expires_at: null,
    status: 'active',
    last_refreshed_at: null,
    last_error: null,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    ...overrides,
  };
}

function vaultOf(row) {
  const lookups = [];
  return {
    lookups,
    async getSealedBindingByRef(orgId, bindingRef) {
      lookups.push([orgId, bindingRef]);
      return row && row.binding_ref === bindingRef ? row : null;
    },
  };
}

const depsFor = (row = sealedRow(), extra = {}) => ({
  vault: vaultOf(row),
  vaultMasterKey: MASTER_KEY,
  now: () => NOW,
  ...extra,
});
const INPUT = { orgId: ORG, bindingRef: REF };

const base64 = (value) => Buffer.from(value, 'utf8').toString('base64');
const SECRET_FORMS = [
  PASSWORD,
  PASSWORD.replace(/[\\"]/g, '\\$&'),
  'SENTINEL',
  base64(PASSWORD),
  base64(`\0${CONFIG.username}\0${PASSWORD}`),
  base64(`${CONFIG.username}:${PASSWORD}`),
];

/** Expects a MailPolicyError whose printed form (message, stack, cause) carries no credential. */
const policyError = (code) => (err) => {
  assert.ok(err instanceof MailPolicyError, inspect(err));
  assert.equal(err.code, code);
  const printed = `${err.message}\n${err.stack}\n${inspect(err, { depth: 6 })}`;
  for (const secret of SECRET_FORMS) assert.ok(!printed.includes(secret), `leaked ${secret}`);
  return true;
};

function fakeImap({ searchUids = [48], onLogin, onExamine } = {}) {
  const commands = [];
  const seenCreds = [];
  const ok = (untagged = []) => ({ tag: 'A', status: 'OK', text: 'done', untagged });
  const executor = {
    greeting: 'OK ready',
    async execute(command) {
      commands.push(command);
      if (command.startsWith('LOGIN ')) return onLogin ? onLogin(command) : ok();
      if (command.startsWith('EXAMINE ')) return onExamine ? onExamine() : ok(['OK [UIDVALIDITY 1700] UIDs valid']);
      if (command.startsWith('UID SEARCH ')) return ok([`SEARCH ${searchUids.join(' ')}`]);
      if (command.startsWith('UID FETCH ')) {
        const headers = 'Subject: Pricing\r\nContent-Type: text/plain\r\n\r\n';
        const body = 'Secret body';
        const text = command.includes('BODY.PEEK[TEXT]') ? ` BODY[TEXT]<0> {${body.length}}\r\n${body}` : '';
        return ok(
          searchUids.map(
            (uid, index) =>
              `${index + 1} FETCH (UID ${uid} FLAGS () ENVELOPE ("Wed, 23 Dec 2026 09:15:00 +0000" "Pricing" ((NIL NIL "maya" "northstar.io")) ` +
              `((NIL NIL "maya" "northstar.io")) NIL ((NIL NIL "alice" "archway.io")) NIL NIL NIL "<m${uid}@northstar.io>") ` +
              `BODY[HEADER.FIELDS (SUBJECT CONTENT-TYPE)] {${headers.length}}\r\n${headers}${text})`,
          ),
        );
      }
      return ok();
    },
    async close() {},
  };
  return {
    commands,
    seenCreds,
    factory: async (creds) => {
      seenCreds.push(creds);
      return executor;
    },
  };
}

// =========================================================================

describe('resolveSealedImapSmtpCredentials', () => {
  const resolve = (row, { key = MASTER_KEY, org = ORG, ref = REF, policy } = {}) =>
    resolveSealedImapSmtpCredentials(vaultOf(row), key, org, ref, policy);

  it('opens credentials sealed by the connect route', async () => {
    const vault = vaultOf(sealedRow());
    const creds = await resolveSealedImapSmtpCredentials(vault, MASTER_KEY, ORG, REF);
    assert.deepEqual(creds, { ...CONFIG, smtpSecurity: 'starttls', mailboxFolder: 'INBOX' });
    assert.deepEqual(vault.lookups, [[ORG, REF]]);
  });

  it('accepts the production vault repository', async () => {
    const queries = [];
    const client = {
      async query(sql, params) {
        const text = typeof sql === 'string' ? sql : sql.text;
        queries.push(text);
        return { rows: /crm_oauth_sealed_bindings/.test(text) && params?.[0] === REF ? [sealedRow()] : [], rowCount: 0 };
      },
      release() {},
      on() {},
      off() {},
      removeListener() {},
    };
    const repo = new CrmOAuthVaultRepository({ connect: async () => client, query: client.query });
    assert.equal((await resolveSealedImapSmtpCredentials(repo, MASTER_KEY, ORG, REF)).password, PASSWORD);
    assert.ok(queries.some((q) => /crm_oauth_sealed_bindings/.test(q)));
  });

  it('returns null without reading the vault when no master key is configured', async () => {
    for (const key of [undefined, '']) {
      const vault = vaultOf(sealedRow());
      assert.equal(await resolveSealedImapSmtpCredentials(vault, key, ORG, REF), null);
      assert.deepEqual(vault.lookups, []);
    }
  });

  it('returns null for missing, revoked, errored, wiped and non-IMAP bindings', async () => {
    assert.equal(await resolve(null), null);
    assert.equal(await resolve(sealedRow(), { ref: 'vault:imap_smtp/other' }), null);
    for (const overrides of [
      { status: 'revoked' },
      { status: 'error' },
      { sealed_ciphertext: '' },
      { provider: 'google' },
      { provider: 'microsoft' },
    ]) {
      assert.equal(await resolve(sealedRow(overrides)), null, JSON.stringify(overrides));
    }
  });

  it('refuses an AAD mismatch: another org, or a row moved to another binding', async () => {
    await assert.rejects(resolve(sealedRow(), { org: 'org_b' }), policyError('IMAP_CREDENTIALS_UNSEAL_FAILED'));
    const moved = sealedRow({ binding_ref: 'vault:imap_smtp/mallory' });
    await assert.rejects(
      resolve(moved, { ref: 'vault:imap_smtp/mallory' }),
      policyError('IMAP_CREDENTIALS_UNSEAL_FAILED'),
    );
  });

  it('refuses a wrong master key and a tampered envelope', async () => {
    await assert.rejects(
      resolve(sealedRow(), { key: 'another-vault-master-key-000000' }),
      policyError('IMAP_CREDENTIALS_UNSEAL_FAILED'),
    );
    const { sealed_ciphertext: c } = sealedRow();
    const tampered = sealedRow({ sealed_ciphertext: `${c[0] === 'A' ? 'B' : 'A'}${c.slice(1)}` });
    await assert.rejects(resolve(tampered), policyError('IMAP_CREDENTIALS_UNSEAL_FAILED'));
    await assert.rejects(resolve(sealedRow(), { key: 'short' }), policyError('VAULT_MASTER_KEY_WEAK'));
  });

  it('re-validates the payload against the host policy without printing the password', async () => {
    const seal = (config) =>
      sealedRow({}, { envelope: sealJsonEnvelope(config, `archway-crm:imap_smtp_caldav:v1:${ORG}:${REF}`, MASTER_KEY) });
    await assert.rejects(resolve(seal({ ...CONFIG, imapHost: '127.0.0.1' })), policyError('INVALID_IMAP_SMTP_CONFIG'));
    await assert.rejects(resolve(seal({ ...CONFIG, password: `${PASSWORD}\r\n` })), policyError('CRLF_INJECTION'));

    const customPort = sealedRow({}, { config: { ...CONFIG, imapPort: 1993 } });
    await assert.rejects(resolve(customPort), policyError('INVALID_IMAP_SMTP_CONFIG'));
    assert.equal((await resolve(customPort, { policy: { allowCustomPort: true } })).imapPort, 1993);
  });
});

// =========================================================================

describe('syncSealedImapMailbox', () => {
  it('logs in with the unsealed password, resumes from the cursor and defaults to metadata_only', async () => {
    const imap = fakeImap();
    const res = await syncSealedImapMailbox(depsFor(undefined, { imapExecutorFactory: imap.factory }), {
      ...INPUT,
      cursor: { cursor: 'uid:47', uidValidity: '1700', folder: 'INBOX' },
    });
    assert.equal(imap.commands[0], 'LOGIN "alice@archway.io" "pa\\"ss\\\\word-SENTINEL"');
    assert.ok(imap.commands.includes('UID SEARCH UID 48:*'));
    assert.ok(!imap.commands.some((c) => c.includes('BODY.PEEK[TEXT]')));
    assert.equal(res.messages.length, 1);
    assert.equal(res.messages[0].fromEmail, 'maya@northstar.io');
    assert.equal(res.messages[0].subject, '');
    assert.equal(res.messages[0].bodyText, null);
    assert.equal(res.nextCursor.cursor, 'uid:48');
    assert.ok(!JSON.stringify(res).includes('SENTINEL'));
  });

  it('passes the privacy tier, message limit and own addresses to the adapter', async () => {
    const imap = fakeImap({ searchUids: [48, 49] });
    const res = await syncSealedImapMailbox(depsFor(undefined, { imapExecutorFactory: imap.factory }), {
      ...INPUT,
      cursor: null,
      privacyTier: 'full_content',
      maxMessages: 1,
      selfAddresses: ['maya@northstar.io'],
    });
    assert.ok(imap.commands.some((c) => c.startsWith('UID FETCH 48 ') && c.includes('BODY.PEEK[TEXT]')));
    assert.equal(res.messages[0].subject, 'Pricing');
    assert.equal(res.messages[0].bodyText, 'Secret body');
    assert.equal(res.messages[0].direction, 'outbound');
    assert.equal(res.nextCursor.hasMore, true);
  });

  it('applies the host policy to both the vault read and the adapter', async () => {
    const row = sealedRow({}, { config: { ...CONFIG, imapPort: 1993 } });
    const imap = fakeImap();
    await syncSealedImapMailbox(
      depsFor(row, { imapExecutorFactory: imap.factory, hostPolicy: { allowCustomPort: true } }),
      INPUT,
    );
    assert.equal(imap.seenCreds[0].imapPort, 1993);
  });

  it('uses an injected adapter factory', async () => {
    const calls = [];
    const createAdapter = (creds, opts) => ({
      sync: async (cursor, syncOpts) => {
        calls.push([creds.username, opts.privacyTier, cursor, syncOpts.maxMessages]);
        return { messages: [], nextCursor: { cursor: 'uid:9' } };
      },
      send: async () => assert.fail('send not expected'),
    });
    const res = await syncSealedImapMailbox(depsFor(undefined, { createAdapter }), {
      ...INPUT,
      cursor: { cursor: 'uid:8' },
      privacyTier: 'subject_and_metadata',
      maxMessages: 5,
    });
    assert.deepEqual(calls, [['alice@archway.io', 'subject_and_metadata', { cursor: 'uid:8' }, 5]]);
    assert.deepEqual(res, { messages: [], nextCursor: { cursor: 'uid:9' } });
  });

  it('never connects for a revoked binding or a missing master key', async () => {
    const imap = fakeImap();
    const revoked = depsFor(sealedRow({ status: 'revoked' }), { imapExecutorFactory: imap.factory });
    const keyless = depsFor(undefined, { imapExecutorFactory: imap.factory, vaultMasterKey: undefined });
    for (const deps of [revoked, keyless]) {
      await assert.rejects(syncSealedImapMailbox(deps, INPUT), policyError('IMAP_CREDENTIALS_UNAVAILABLE'));
    }
    assert.deepEqual(imap.seenCreds, []);
  });

  it('removes the password from server and socket errors that echo it', async () => {
    const echoing = fakeImap({
      onExamine: () => ({ tag: 'A', status: 'NO', text: `bad session for ${PASSWORD}`, untagged: [] }),
    });
    await assert.rejects(
      syncSealedImapMailbox(depsFor(undefined, { imapExecutorFactory: echoing.factory }), INPUT),
      policyError('IMAP_FOLDER_UNAVAILABLE'),
    );
    const crashing = fakeImap({
      onLogin: (command) => {
        throw new Error('socket closed', { cause: new Error(`while sending ${command}`) });
      },
    });
    await assert.rejects(
      syncSealedImapMailbox(depsFor(undefined, { imapExecutorFactory: crashing.factory }), INPUT),
      policyError('IMAP_RUNTIME_FAILED'),
    );
  });

  it('passes through errors that carry no secret, unchanged', async () => {
    const original = new Error('ECONNRESET');
    const imapExecutorFactory = async () => {
      throw original;
    };
    await assert.rejects(syncSealedImapMailbox(depsFor(undefined, { imapExecutorFactory }), INPUT), (err) => err === original);
  });
});

// =========================================================================

describe('sendViaSealedImapSmtp', () => {
  const message = {
    fromEmail: 'alice@archway.io',
    toEmail: 'maya@northstar.io',
    subject: 'Order form',
    text: 'Attached.',
    idempotencyKey: 'cadence_1_step_0',
  };

  it('delivers through SMTP with the unsealed credentials and a repeatable Message-ID', async () => {
    const deliveries = [];
    const smtpRunner = {
      async deliver(req) {
        deliveries.push(req);
        return { accepted: req.recipients, rejected: [], response: '250 queued' };
      },
    };
    const deps = depsFor(undefined, { smtpRunner });
    const first = await sendViaSealedImapSmtp(deps, { ...INPUT, message: { ...message, inReplyTo: '<root@northstar.io>' } });
    const second = await sendViaSealedImapSmtp(deps, { ...INPUT, message });

    const [req] = deliveries;
    assert.deepEqual(
      [req.host, req.port, req.security, req.username, req.password],
      ['smtp.fastmail.com', 587, 'starttls', 'alice@archway.io', PASSWORD],
    );
    assert.deepEqual(req.recipients, ['maya@northstar.io']);
    assert.match(req.data, /^Subject: Order form\r$/m);
    assert.equal(first.provider, 'imap_smtp');
    assert.equal(first.threadId, 'root@northstar.io');
    assert.equal(second.externalMessageId, first.externalMessageId);
    assert.ok(!JSON.stringify([first, second]).includes('SENTINEL'));
  });

  it('throws instead of reporting a send when the binding is unusable', async () => {
    const createAdapter = () => assert.fail('no adapter should be created');
    for (const row of [null, sealedRow({ status: 'revoked' })]) {
      await assert.rejects(
        sendViaSealedImapSmtp(depsFor(row, { createAdapter }), { ...INPUT, message }),
        policyError('IMAP_CREDENTIALS_UNAVAILABLE'),
      );
    }
    await assert.rejects(
      sendViaSealedImapSmtp(depsFor(undefined, { createAdapter }), { ...INPUT, orgId: 'org_b', message }),
      policyError('IMAP_CREDENTIALS_UNSEAL_FAILED'),
    );
  });

  it('removes the AUTH token when the server echoes it in a rejection', async () => {
    const smtpRunner = {
      deliver(req) {
        const replies = [
          { code: 220, lines: ['ready'] },
          { code: 250, lines: ['smtp', 'AUTH PLAIN'] },
        ];
        let last = '';
        const io = {
          readReply: async () => replies.shift() ?? { code: 535, lines: [`rejected: ${last.trim()}`] },
          write: async (line) => {
            last = line;
          },
          upgradeToTls: async () => {},
          close() {},
        };
        return runSmtpDialog(io, { ...req, security: 'implicit' });
      },
    };
    await assert.rejects(
      sendViaSealedImapSmtp(depsFor(undefined, { smtpRunner }), { ...INPUT, message }),
      policyError('SMTP_PERMANENT_FAILURE'),
    );
  });
});

// =========================================================================

describe('querySealedCalDavFreeBusy', () => {
  const RANGE = { timeMin: '2026-12-28T00:00:00Z', timeMax: '2027-01-01T00:00:00Z' };
  const ICS = 'BEGIN:VEVENT\nDTSTART:20261229T150000Z\nDTEND:20261229T160000Z\nEND:VEVENT';
  const MULTISTATUS =
    '<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:propstat><d:prop>' +
    `<c:calendar-data>${ICS}</c:calendar-data></d:prop></d:propstat></d:response></d:multistatus>`;
  const resolveHost = async () => ['104.18.10.20'];

  it('queries the sealed calendar URL and returns busy intervals', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push([url, init.method, init.headers.authorization]);
      return new Response(MULTISTATUS, { status: 207 });
    };
    const busy = await querySealedCalDavFreeBusy(depsFor(undefined, { fetchImpl, resolveHost }), { ...INPUT, ...RANGE });
    assert.deepEqual(busy, [{ start: '2026-12-29T15:00:00.000Z', end: '2026-12-29T16:00:00.000Z' }]);
    assert.deepEqual(calls, [[CONFIG.caldavUrl, 'REPORT', `Basic ${base64(`alice@archway.io:${PASSWORD}`)}`]]);
  });

  it('passes the range and timezone to an injected adapter', async () => {
    const queries = [];
    const createAdapter = (creds) => ({
      fetchFreeBusy: async (query) => {
        queries.push([creds.caldavUrl, query]);
        return [];
      },
    });
    const input = { ...INPUT, ...RANGE, timezone: 'America/New_York' };
    assert.deepEqual(await querySealedCalDavFreeBusy(depsFor(undefined, { createAdapter }), input), []);
    assert.deepEqual(queries, [[CONFIG.caldavUrl, { ...RANGE, timezone: 'America/New_York' }]]);
  });

  it('throws, rather than reporting no conflicts, when free-busy is unknown', async () => {
    const fetchImpl = () => assert.fail('no request should be made');
    const { caldavUrl: _url, ...mailOnly } = CONFIG;
    await assert.rejects(
      querySealedCalDavFreeBusy(depsFor(sealedRow({}, { config: mailOnly }), { createAdapter: fetchImpl }), { ...INPUT, ...RANGE }),
      policyError('MISSING_CALDAV_URL'),
    );
    await assert.rejects(
      querySealedCalDavFreeBusy(depsFor(sealedRow({ status: 'revoked' }), { fetchImpl }), { ...INPUT, ...RANGE }),
      policyError('IMAP_CREDENTIALS_UNAVAILABLE'),
    );
    const rebound = depsFor(undefined, { fetchImpl, resolveHost: async () => ['10.0.0.8'] });
    await assert.rejects(querySealedCalDavFreeBusy(rebound, { ...INPUT, ...RANGE }), MailPolicyError);
  });

  it('removes the Authorization header when a server error page echoes it', async () => {
    const fetchImpl = async (_url, init) => new Response(`debug ${init.headers.authorization}`, { status: 500 });
    await assert.rejects(
      querySealedCalDavFreeBusy(depsFor(undefined, { fetchImpl, resolveHost }), { ...INPUT, ...RANGE }),
      policyError('CALDAV_REPORT_FAILED'),
    );
  });
});

describe('createSealedImapMailboxAdapter', () => {
  it('builds the real adapter and re-validates hosts', async () => {
    const creds = await resolveSealedImapSmtpCredentials(vaultOf(sealedRow()), MASTER_KEY, ORG, REF);
    assert.ok(createSealedImapMailboxAdapter(creds) instanceof ImapSmtpMailboxAdapter);
    assert.throws(
      () => createSealedImapMailboxAdapter({ ...creds, smtpHost: '169.254.169.254' }),
      policyError('INVALID_IMAP_SMTP_CONFIG'),
    );
  });
});
