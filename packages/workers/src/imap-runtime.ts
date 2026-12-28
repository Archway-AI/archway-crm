/**
 * Runs IMAP sync, SMTP send and CalDAV free-busy from credentials sealed in the OAuth vault.
 *
 * Credentials are unsealed per call and never returned in results. Failures are `MailPolicyError`s
 * or the adapter's own error, with the password and its wire encodings removed.
 */
import { inspect } from 'node:util';
import type { SealedOAuthBindingRow } from '@archwayai/crm-db';
import {
  CalDavCalendarAdapter,
  ImapSmtpMailboxAdapter,
  MailPolicyError,
  unsealImapSmtpCredentials,
  type CalendarBusyInterval,
  type HostAddressResolver,
  type ImapExecutorFactory,
  type ImapPrivacyTier,
  type ImapSmtpCalDavCredentials,
  type ImapSmtpMailboxAdapterOptions,
  type MailboxSyncResult,
  type MailHostPolicy,
  type RepOutboundEmailInput,
  type RepOutboundResult,
  type SmtpSessionRunner,
} from '@archwayai/crm-mail';

/** Satisfied by `CrmOAuthVaultRepository`; tests pass an in-memory store. */
export interface ImapVaultStore {
  getSealedBindingByRef(orgId: string, bindingRef: string): Promise<SealedOAuthBindingRow | null>;
}

export type SealedImapMailboxAdapterOptions = Omit<ImapSmtpMailboxAdapterOptions, 'credentials'>;

export interface SealedCredentialDeps {
  vault: ImapVaultStore;
  vaultMasterKey: string | undefined;
  hostPolicy?: MailHostPolicy;
}

export interface SealedImapMailboxDeps extends SealedCredentialDeps {
  /** Replaces the whole adapter. Defaults to `createSealedImapMailboxAdapter`. */
  createAdapter?: (
    creds: ImapSmtpCalDavCredentials,
    opts: SealedImapMailboxAdapterOptions,
  ) => Pick<ImapSmtpMailboxAdapter, 'sync' | 'send'>;
  imapExecutorFactory?: ImapExecutorFactory;
  smtpRunner?: SmtpSessionRunner;
  now?: () => Date;
}

export interface SealedCalDavDeps extends SealedCredentialDeps {
  /** Replaces the whole adapter. Defaults to `CalDavCalendarAdapter`. */
  createAdapter?: (creds: ImapSmtpCalDavCredentials) => Pick<CalDavCalendarAdapter, 'fetchFreeBusy'>;
  fetchImpl?: typeof fetch;
  resolveHost?: HostAddressResolver;
}

export interface SealedBindingInput {
  orgId: string;
  bindingRef: string;
}

/**
 * Returns `null` when the vault has no usable IMAP binding (no master key, or the row is missing,
 * inactive, from another provider or wiped). Throws when a usable row cannot be opened, which
 * means the wrong key, org or binding, or a tampered envelope.
 */
export async function resolveSealedImapSmtpCredentials(
  vault: ImapVaultStore,
  vaultMasterKey: string | undefined,
  orgId: string,
  bindingRef: string,
  policy?: MailHostPolicy,
): Promise<ImapSmtpCalDavCredentials | null> {
  if (!vaultMasterKey) return null;
  const row = await vault.getSealedBindingByRef(orgId, bindingRef);
  if (!row || row.status !== 'active' || row.provider !== 'imap_smtp' || !row.sealed_ciphertext) return null;
  try {
    // The AAD must match `POST /v1/mailboxes/imap`, which seals with `${orgId}:${bindingRef}`.
    return unsealImapSmtpCredentials(
      { keyVersion: row.key_version, iv: row.sealed_iv, tag: row.sealed_tag, ciphertext: row.sealed_ciphertext },
      `${orgId}:${row.binding_ref}`,
      vaultMasterKey,
      policy,
    );
  } catch (err) {
    if (err instanceof MailPolicyError) throw err;
    // A JSON.parse failure quotes the decrypted text, so the original error is not chained.
    throw new MailPolicyError(
      'IMAP_CREDENTIALS_UNSEAL_FAILED',
      `Sealed IMAP/SMTP credentials for '${row.binding_ref}' could not be opened`,
    );
  }
}

async function requireCredentials(
  deps: SealedCredentialDeps,
  input: SealedBindingInput,
): Promise<ImapSmtpCalDavCredentials> {
  const creds = await resolveSealedImapSmtpCredentials(
    deps.vault,
    deps.vaultMasterKey,
    input.orgId,
    input.bindingRef,
    deps.hostPolicy,
  );
  if (!creds) {
    throw new MailPolicyError(
      'IMAP_CREDENTIALS_UNAVAILABLE',
      `No active sealed IMAP/SMTP credentials are available for '${input.bindingRef}'`,
    );
  }
  return creds;
}

/** The password in every form that IMAP LOGIN, SMTP AUTH and CalDAV Basic auth put on the wire. */
function secretForms({ username, password }: ImapSmtpCalDavCredentials): string[] {
  const base64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');
  return [
    base64(`\0${username}\0${password}`),
    base64(`${username}:${password}`),
    base64(password),
    password.replace(/[\\"]/g, '\\$&'),
    password,
  ];
}

/** Server replies are quoted in adapter errors, and a server can echo what it was sent. */
async function withoutSecretsInErrors<T>(creds: ImapSmtpCalDavCredentials, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const secrets = secretForms(creds);
    const message = err instanceof Error ? err.message : String(err);
    const printed = `${message}\n${inspect(err, { depth: 6 })}`;
    if (!secrets.some((secret) => printed.includes(secret))) throw err;
    throw new MailPolicyError(
      err instanceof MailPolicyError ? err.code : 'IMAP_RUNTIME_FAILED',
      secrets.reduce((text, secret) => text.replaceAll(secret, '[REDACTED]'), message),
    );
  }
}

export function createSealedImapMailboxAdapter(
  creds: ImapSmtpCalDavCredentials,
  opts: SealedImapMailboxAdapterOptions = {},
): ImapSmtpMailboxAdapter {
  return new ImapSmtpMailboxAdapter({ ...opts, credentials: creds });
}

function openMailbox(
  deps: SealedImapMailboxDeps,
  creds: ImapSmtpCalDavCredentials,
  opts: Pick<SealedImapMailboxAdapterOptions, 'privacyTier' | 'selfAddresses'> = {},
): Pick<ImapSmtpMailboxAdapter, 'sync' | 'send'> {
  return (deps.createAdapter ?? createSealedImapMailboxAdapter)(creds, {
    ...opts,
    hostPolicy: deps.hostPolicy,
    imapExecutorFactory: deps.imapExecutorFactory,
    smtpRunner: deps.smtpRunner,
    now: deps.now,
  });
}

/**
 * Syncs one mailbox from `cursor`. `privacyTier` limits what is fetched from the server and
 * defaults to `metadata_only`. Callers still run `applyPrivacyTier` before persisting.
 */
export async function syncSealedImapMailbox(
  deps: SealedImapMailboxDeps,
  input: SealedBindingInput & {
    cursor?: Record<string, unknown> | null;
    privacyTier?: ImapPrivacyTier;
    maxMessages?: number;
    /** Needed for direction detection when the IMAP username is not the mailbox address. */
    selfAddresses?: string[];
  },
): Promise<MailboxSyncResult> {
  const creds = await requireCredentials(deps, input);
  return withoutSecretsInErrors(creds, async () =>
    openMailbox(deps, creds, { privacyTier: input.privacyTier, selfAddresses: input.selfAddresses }).sync(
      input.cursor ?? {},
      { maxMessages: input.maxMessages },
    ),
  );
}

// Resolve the binding first so a cadence can check for new stops immediately before handoff.
export async function prepareSealedImapSmtpSend(deps: SealedImapMailboxDeps, input: SealedBindingInput) {
  const creds = await requireCredentials(deps, input);
  return (message: RepOutboundEmailInput) =>
    withoutSecretsInErrors(creds, async () => openMailbox(deps, creds).send(message));
}

/**
 * Transport only. The caller owns the Action Ledger warrant, recipient consent, daily send cap and
 * durable idempotency: the adapter's own duplicate-send guard lasts for this one call.
 */
export async function sendViaSealedImapSmtp(
  deps: SealedImapMailboxDeps,
  input: SealedBindingInput & { message: RepOutboundEmailInput },
): Promise<RepOutboundResult> {
  const send = await prepareSealedImapSmtpSend(deps, input);
  return send(input.message);
}

/** Throws instead of returning `[]` when free-busy is unknown, because `[]` means fully available. */
export async function querySealedCalDavFreeBusy(
  deps: SealedCalDavDeps,
  input: SealedBindingInput & { timeMin: string; timeMax: string; timezone?: string },
): Promise<CalendarBusyInterval[]> {
  const creds = await requireCredentials(deps, input);
  if (!creds.caldavUrl) {
    throw new MailPolicyError('MISSING_CALDAV_URL', `'${input.bindingRef}' has no CalDAV URL configured`);
  }
  return withoutSecretsInErrors(creds, async () => {
    const adapter =
      deps.createAdapter?.(creds) ??
      new CalDavCalendarAdapter(creds, {
        fetch: deps.fetchImpl,
        resolveHost: deps.resolveHost,
        hostPolicy: deps.hostPolicy,
      });
    return adapter.fetchFreeBusy({ timeMin: input.timeMin, timeMax: input.timeMax, timezone: input.timezone });
  });
}
