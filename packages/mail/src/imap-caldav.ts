/**
 * Generic IMAP / SMTP / CalDAV adapter for self-hosted and non-Google/Microsoft mailboxes
 * (Fastmail, Proton Bridge, Zoho Mail, Dovecot/Postfix, Nextcloud, Radicale, Baïkal).
 *
 * Zero third-party dependencies: `node:tls`, `node:net`, `node:dns`, `node:crypto` and `fetch`.
 * Every wire protocol sits behind an injectable seam (`ImapCommandExecutor`, `SmtpSessionRunner`,
 * `SmtpLineIo`, `fetchImpl`) so the parsing and policy code is tested offline.
 *
 * Every user-supplied host passes `assertSafeMailHost` (literal SSRF guard). The real socket
 * clients also validate each DNS answer through `createSafeLookup`, and CalDAV checks the resolved
 * addresses before `fetch`, so a public name that resolves to a private address is refused.
 */
import { createHash, randomBytes } from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import type { CalendarBusyInterval } from './calendar.js';
import { MailPolicyError } from './index.js';
import {
  sanitizeOutboundHeaders,
  type MailboxPrivacyTier,
  type MailboxSyncResult,
  type RepMailboxAdapter,
  type RepOutboundEmailInput,
  type RepOutboundResult,
  type SyncedEmailMessage,
} from './lane1.js';
import { sealJsonEnvelope, unsealJsonEnvelope, type SealedEnvelope } from './oauth.js';

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------

/** Implicit-TLS IMAP, SMTPS, SMTP submission (STARTTLS), HTTPS and alternate HTTPS. */
export const DEFAULT_MAIL_PORTS: readonly number[] = Object.freeze([993, 465, 587, 443, 8443]);

export interface MailHostPolicy {
  /** Replaces `DEFAULT_MAIL_PORTS` as the port allowlist. */
  allowPorts?: readonly number[];
  /** Allows any port from 1 to 65535. Host checks still apply. */
  allowCustomPort?: boolean;
}

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa', '.lan'];
const BLOCKED_HOSTS = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);

/** Throws `CRLF_INJECTION` when a value could break out of a protocol line or header. */
export function assertNoCrlf(value: string, field: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new MailPolicyError('CRLF_INJECTION', `${field} must not contain CR, LF or NUL characters`);
  }
}

function parseStrictIpv4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const octets: number[] = [];
  for (const part of m.slice(1)) {
    // Leading zeros are octal to inet_aton(); refuse them instead of guessing.
    if (part.length > 1 && part.startsWith('0')) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isBlockedIpv4(o: number[]): boolean {
  const [a = 0, b = 0, c = 0] = o;
  return (
    a === 0 || // "this" network
    a === 10 || // RFC 1918
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // CGNAT RFC 6598
    (a === 169 && b === 254) || // link-local / cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // RFC 1918
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
    (a === 192 && b === 0 && c === 2) || // TEST-NET-1
    (a === 192 && b === 168) || // RFC 1918
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast, reserved, broadcast
  );
}

function parseIpv6(input: string): number[] | null {
  if (!net.isIPv6(input)) return null;
  let h = input.toLowerCase().replace(/%.*$/, '');
  const lastColon = h.lastIndexOf(':');
  const tail = h.slice(lastColon + 1);
  if (tail.includes('.')) {
    const o = parseStrictIpv4(tail);
    if (!o) return null;
    h = `${h.slice(0, lastColon + 1)}${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0) return null;
  const words = [...head, ...new Array<string>(fill).fill('0'), ...rest].map((x) => parseInt(x, 16));
  if (words.length !== 8 || words.some((w) => !Number.isInteger(w) || w < 0 || w > 0xffff)) return null;
  return words;
}

function embeddedIpv4(w: number[], hi: number, lo: number): number[] {
  return [w[hi]! >> 8, w[hi]! & 0xff, w[lo]! >> 8, w[lo]! & 0xff];
}

function isBlockedIpv6(w: number[]): boolean {
  const [w0 = 0, w1 = 0, w2 = 0, w3 = 0, w4 = 0, w5 = 0] = w;
  const firstSixZero = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0;
  if (firstSixZero && w5 === 0) return true; // ::, ::1 and deprecated IPv4-compatible ::/96
  if (firstSixZero && w5 === 0xffff) return isBlockedIpv4(embeddedIpv4(w, 6, 7)); // IPv4-mapped
  if (w0 === 0x64 && w1 === 0xff9b) {
    if (w2 === 1) return true; // 64:ff9b:1::/48 local-use NAT64
    if (w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) return isBlockedIpv4(embeddedIpv4(w, 6, 7));
  }
  if (w0 === 0x2002) return isBlockedIpv4(embeddedIpv4(w, 1, 2)); // 6to4
  if (w0 === 0x2001 && w1 === 0) return true; // Teredo (obfuscated embedded IPv4)
  if (w0 === 0x2001 && w1 === 0xdb8) return true; // documentation
  if (w0 === 0x100 && w1 === 0 && w2 === 0 && w3 === 0) return true; // discard-only
  if ((w0 & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((w0 & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((w0 & 0xffc0) === 0xfec0) return true; // site-local fec0::/10
  if ((w0 & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/** True when an IP literal is loopback, private, link-local, metadata, reserved or otherwise non-public. */
export function isBlockedIpAddress(address: string): boolean {
  const v4 = parseStrictIpv4(address);
  if (v4) return isBlockedIpv4(v4);
  const v6 = parseIpv6(address);
  if (v6) return isBlockedIpv6(v6);
  return true; // not a parseable public IP literal
}

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Rejects mail/calendar hosts that could reach loopback, private, link-local, metadata or
 * reserved networks, and ports outside the TLS allowlist. Returns the normalized host
 * (lowercase, brackets and one trailing dot removed).
 */
export function assertSafeMailHost(host: string, port: number, policy: MailHostPolicy = {}): string {
  if (typeof host !== 'string' || !host.trim()) {
    throw new MailPolicyError('UNSAFE_MAIL_HOST', 'Mail host must be a non-empty hostname');
  }
  assertNoCrlf(host, 'Mail host');
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (!/^[\x21-\x7e]+$/.test(h) || h.includes('%') || h.includes('/') || h.includes('@')) {
    throw new MailPolicyError('UNSAFE_MAIL_HOST', `Mail host '${host}' contains forbidden characters (use punycode for IDNs)`);
  }

  if (h.includes(':')) {
    const words = parseIpv6(h);
    if (!words) throw new MailPolicyError('UNSAFE_MAIL_HOST', `Mail host '${host}' is not a valid IPv6 address`);
    if (isBlockedIpv6(words)) {
      throw new MailPolicyError('UNSAFE_MAIL_HOST', `Mail host '${host}' is a loopback, private or reserved IPv6 address`);
    }
  } else if (/^[0-9.]+$/.test(h)) {
    const octets = parseStrictIpv4(h);
    if (!octets) {
      throw new MailPolicyError('UNSAFE_MAIL_HOST', `Mail host '${host}' is not a canonical dotted-quad IPv4 address`);
    }
    if (isBlockedIpv4(octets)) {
      throw new MailPolicyError('UNSAFE_MAIL_HOST', `Mail host '${host}' is a loopback, private, link-local or reserved IPv4 address`);
    }
  } else {
    if (BLOCKED_HOSTS.has(h) || BLOCKED_HOST_SUFFIXES.some((s) => h.endsWith(s))) {
      throw new MailPolicyError('UNSAFE_MAIL_HOST', `Mail host '${host}' is a local or internal name`);
    }
    const labels = h.split('.');
    const tld = labels[labels.length - 1] ?? '';
    if (
      h.length > 253 ||
      labels.length < 2 ||
      !labels.every((l) => HOST_LABEL_RE.test(l)) ||
      /^\d+$/.test(tld) ||
      /^0x[0-9a-f]*$/.test(tld)
    ) {
      throw new MailPolicyError('UNSAFE_MAIL_HOST', `Mail host '${host}' must be a fully qualified public DNS name`);
    }
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new MailPolicyError('UNSAFE_MAIL_PORT', `Mail port '${String(port)}' is not a valid TCP port`);
  }
  if (!policy.allowCustomPort) {
    const allowed = policy.allowPorts ?? DEFAULT_MAIL_PORTS;
    if (!allowed.includes(port)) {
      throw new MailPolicyError(
        'UNSAFE_MAIL_PORT',
        `Mail port ${port} is not allowed (allowed: ${allowed.join(', ')}; pass allowCustomPort to override)`,
      );
    }
  }
  return h;
}

function ssrfLookupError(hostname: string, address: string): NodeJS.ErrnoException {
  const err = new MailPolicyError(
    'UNSAFE_MAIL_HOST',
    `Mail host '${hostname}' resolved to blocked address ${address}`,
  ) as MailPolicyError & NodeJS.ErrnoException;
  err.errno = -1;
  err.syscall = 'lookup';
  return err;
}

type DnsLookupAll = (
  hostname: string,
  options: dns.LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void;

/**
 * `lookup` hook for `net.connect` / `tls.connect` that refuses DNS answers pointing at
 * blocked networks (DNS rebinding defence). Works with and without `autoSelectFamily`.
 */
export function createSafeLookup(baseLookup: DnsLookupAll = dns.lookup as unknown as DnsLookupAll): net.LookupFunction {
  const lookup = (
    hostname: string,
    options: dns.LookupOptions,
    callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void,
  ): void => {
    baseLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, '', 0);
      const list = addresses ?? [];
      if (!list.length) return callback(ssrfLookupError(hostname, '(none)'), '', 0);
      const bad = list.find((a) => isBlockedIpAddress(a.address));
      if (bad) return callback(ssrfLookupError(hostname, bad.address), '', 0);
      if (options.all) return callback(null, list);
      const first = list[0]!;
      return callback(null, first.address, first.family);
    });
  };
  return lookup as net.LookupFunction;
}

export type HostAddressResolver = (hostname: string) => Promise<string[]>;

const defaultResolver: HostAddressResolver = async (hostname) =>
  (await dns.promises.lookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

/** Resolves a hostname and throws `UNSAFE_MAIL_HOST` if any answer is a blocked address. */
export async function assertHostResolvesPublic(
  hostname: string,
  resolve: HostAddressResolver = defaultResolver,
): Promise<void> {
  if (net.isIP(hostname)) {
    if (isBlockedIpAddress(hostname)) throw ssrfLookupError(hostname, hostname);
    return;
  }
  const addresses = await resolve(hostname);
  if (!addresses.length) throw ssrfLookupError(hostname, '(none)');
  const bad = addresses.find((a) => isBlockedIpAddress(a));
  if (bad) throw ssrfLookupError(hostname, bad);
}

// ---------------------------------------------------------------------------
// Credential payload codec
// ---------------------------------------------------------------------------

export type SmtpSecurity = 'implicit' | 'starttls';

export interface ImapSmtpCalDavCredentials {
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  /** Implicit TLS (SMTPS) or STARTTLS. Defaults to `starttls` on 587 and `implicit` otherwise. */
  smtpSecurity: SmtpSecurity;
  caldavUrl?: string;
  username: string;
  password: string;
  tls: true;
  mailboxFolder: string;
}

function hasCrlf(v: string): boolean {
  return /[\r\n\0]/.test(v);
}

/**
 * Validates an IMAP/SMTP/CalDAV credential payload without zod. Every problem is collected into
 * one `INVALID_IMAP_SMTP_CONFIG` error (`CRLF_INJECTION` if any field carries CR/LF). Unknown keys
 * are dropped. The password value never appears in error text.
 */
export function parseImapSmtpConfig(input: unknown, policy: MailHostPolicy = {}): ImapSmtpCalDavCredentials {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new MailPolicyError('INVALID_IMAP_SMTP_CONFIG', 'IMAP/SMTP config must be an object');
  }
  const raw = input as Record<string, unknown>;
  const issues: string[] = [];
  let crlf = false;

  const str = (key: string, max: number, required: boolean): string | undefined => {
    const v = raw[key];
    if (v === undefined || v === null || v === '') {
      if (required) issues.push(`${key} is required`);
      return undefined;
    }
    if (typeof v !== 'string') {
      issues.push(`${key} must be a string`);
      return undefined;
    }
    if (hasCrlf(v)) {
      crlf = true;
      issues.push(`${key} must not contain CR, LF or NUL characters`);
      return undefined;
    }
    if (v.length > max) {
      issues.push(`${key} exceeds ${max} characters`);
      return undefined;
    }
    return v;
  };
  const port = (key: string): number | undefined => {
    const v = raw[key];
    if (typeof v !== 'number' || !Number.isInteger(v)) {
      issues.push(`${key} must be an integer port`);
      return undefined;
    }
    return v;
  };
  const host = (key: string, p: number | undefined): string | undefined => {
    const v = str(key, 253, true);
    if (v === undefined || p === undefined) return undefined;
    try {
      return assertSafeMailHost(v, p, policy);
    } catch (err) {
      issues.push(`${key}: ${(err as Error).message}`);
      return undefined;
    }
  };

  const imapPort = port('imapPort');
  const smtpPort = port('smtpPort');
  const imapHost = host('imapHost', imapPort);
  const smtpHost = host('smtpHost', smtpPort);
  const username = str('username', 320, true)?.trim();
  if (raw.username !== undefined && username === '') issues.push('username is required');
  const password = str('password', 1024, true);
  const mailboxFolder = str('mailboxFolder', 255, false)?.trim() || 'INBOX';
  if (/[*%]/.test(mailboxFolder)) issues.push('mailboxFolder must not contain IMAP wildcards');

  if (raw.tls !== true) issues.push('tls must be true (plaintext IMAP/SMTP is not supported)');

  let smtpSecurity: SmtpSecurity | undefined;
  if (raw.smtpSecurity === undefined) {
    smtpSecurity = smtpPort === 587 ? 'starttls' : 'implicit';
  } else if (raw.smtpSecurity === 'implicit' || raw.smtpSecurity === 'starttls') {
    smtpSecurity = raw.smtpSecurity;
  } else {
    issues.push("smtpSecurity must be 'implicit' or 'starttls'");
  }

  let caldavUrl: string | undefined;
  const caldavRaw = str('caldavUrl', 2048, false);
  if (caldavRaw !== undefined) {
    try {
      caldavUrl = assertSafeCalDavUrl(caldavRaw, policy).toString();
    } catch (err) {
      issues.push(`caldavUrl: ${(err as Error).message}`);
    }
  }

  if (issues.length) {
    throw new MailPolicyError(crlf ? 'CRLF_INJECTION' : 'INVALID_IMAP_SMTP_CONFIG', `Invalid IMAP/SMTP config: ${issues.join('; ')}`);
  }
  return {
    imapHost: imapHost!,
    imapPort: imapPort!,
    smtpHost: smtpHost!,
    smtpPort: smtpPort!,
    smtpSecurity: smtpSecurity!,
    ...(caldavUrl ? { caldavUrl } : {}),
    username: username!,
    password: password!,
    tls: true,
    mailboxFolder,
  };
}

function credentialAad(aad: string): string {
  return `archway-crm:imap_smtp_caldav:v1:${aad}`;
}

/** Seals validated credentials with the vault's AES-256-GCM envelope. Bind `aad` to org + mailbox id. */
export function sealImapSmtpCredentials(
  input: unknown,
  aad: string,
  masterSecret: string,
  keyVersion = 'v1',
): SealedEnvelope {
  const creds = parseImapSmtpConfig(input, { allowCustomPort: true });
  return sealJsonEnvelope(creds, credentialAad(aad), masterSecret, keyVersion);
}

/** Opens a sealed credential envelope and re-validates it against the host policy. */
export function unsealImapSmtpCredentials(
  envelope: SealedEnvelope,
  aad: string,
  masterSecret: string,
  policy: MailHostPolicy = {},
): ImapSmtpCalDavCredentials {
  const payload = unsealJsonEnvelope<unknown>(envelope, credentialAad(aad), masterSecret);
  return parseImapSmtpConfig(payload, policy);
}

// ---------------------------------------------------------------------------
// IMAP wire layer
// ---------------------------------------------------------------------------

export interface ImapTaggedResponse {
  tag: string;
  status: 'OK' | 'NO' | 'BAD';
  /** Text after the status, e.g. `[READ-ONLY] EXAMINE completed`. */
  text: string;
  /**
   * Untagged responses (without the leading `* `). Literal bytes are inlined after their
   * `{n}\r\n` marker and decoded as latin1, so one character is one octet.
   */
  untagged: string[];
}

/** Minimal IMAP command runner. The real client is `connectImapOverTls`; tests inject a fake. */
export interface ImapCommandExecutor {
  /** Server greeting without the leading `* `, when known. */
  readonly greeting?: string;
  /** Sends `<tag> <command>\r\n` and resolves when the tagged completion arrives. */
  execute(command: string): Promise<ImapTaggedResponse>;
  close(): Promise<void>;
}

export type ImapExecutorFactory = (creds: ImapSmtpCalDavCredentials) => Promise<ImapCommandExecutor>;

const MAX_IMAP_RESPONSE_BYTES = 64 * 1024 * 1024;

/**
 * Splits an IMAP byte stream into complete responses, honouring `{n}` literals across chunk
 * boundaries. Output strings are latin1 (one char per octet).
 */
export class ImapResponseReader {
  private buf: Buffer = Buffer.alloc(0);
  private current = '';
  private currentBytes = 0;
  private literalRemaining = 0;

  push(chunk: Buffer): string[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: string[] = [];
    for (;;) {
      if (this.literalRemaining > 0) {
        if (this.buf.length < this.literalRemaining) break;
        this.append(this.buf.subarray(0, this.literalRemaining).toString('latin1'));
        this.buf = this.buf.subarray(this.literalRemaining);
        this.literalRemaining = 0;
        continue;
      }
      const idx = this.buf.indexOf('\r\n');
      if (idx < 0) {
        if (this.buf.length + this.currentBytes > MAX_IMAP_RESPONSE_BYTES) {
          throw new MailPolicyError('IMAP_RESPONSE_TOO_LARGE', 'IMAP response exceeded the size limit');
        }
        break;
      }
      const line = this.buf.subarray(0, idx).toString('latin1');
      this.buf = this.buf.subarray(idx + 2);
      const lit = /\{(\d{1,10})\+?\}$/.exec(line);
      if (lit) {
        this.literalRemaining = Number(lit[1]);
        if (this.literalRemaining + this.currentBytes > MAX_IMAP_RESPONSE_BYTES) {
          throw new MailPolicyError('IMAP_RESPONSE_TOO_LARGE', 'IMAP literal exceeded the size limit');
        }
        this.append(`${line}\r\n`);
        continue;
      }
      this.append(line);
      out.push(this.current);
      this.current = '';
      this.currentBytes = 0;
    }
    return out;
  }

  private append(s: string): void {
    this.current += s;
    this.currentBytes += s.length;
  }
}

/** IMAP quoted string. Rejects CR/LF/NUL, which a quoted string cannot carry. */
export function imapQuote(value: string, field = 'IMAP argument'): string {
  assertNoCrlf(value, field);
  const utf8AsLatin1 = Buffer.from(value, 'utf8').toString('latin1');
  return `"${utf8AsLatin1.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/** RFC 3501 §5.1.3 modified UTF-7 mailbox-name encoding. */
export function encodeImapMailboxName(name: string): string {
  let out = '';
  let pending = '';
  const flush = () => {
    if (!pending) return;
    const buf = Buffer.alloc(pending.length * 2);
    for (let i = 0; i < pending.length; i += 1) buf.writeUInt16BE(pending.charCodeAt(i), i * 2);
    out += `&${buf.toString('base64').replace(/=+$/, '').replace(/\//g, ',')}-`;
    pending = '';
  };
  for (const ch of name) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) {
      flush();
      out += ch === '&' ? '&-' : ch;
    } else {
      pending += ch;
    }
  }
  flush();
  return out;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** IMAP `date` (RFC 3501 SEARCH SINCE), e.g. `23-Nov-2026`. */
export function formatImapDate(d: Date): string {
  return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

/** Compresses UIDs into an IMAP sequence set, e.g. `[1,2,3,7]` → `1:3,7`. */
export function toImapUidSet(uids: number[]): string {
  const sorted = [...new Set(uids)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const start = sorted[i]!;
    let end = start;
    while (sorted[i + 1] === end + 1) {
      end += 1;
      i += 1;
    }
    parts.push(start === end ? String(start) : `${start}:${end}`);
  }
  return parts.join(',');
}

type ImapValue = string | null | ImapValue[];

/** Parses IMAP data items into nested arrays. Atoms keep `[...]` sections and `<n>` origins. */
export function parseImapData(input: string): ImapValue[] {
  let i = 0;
  const parseList = (closing: string | null): ImapValue[] => {
    const items: ImapValue[] = [];
    while (i < input.length) {
      const ch = input[i]!;
      if (ch === ' ' || ch === '\r' || ch === '\n') {
        i += 1;
      } else if (closing && ch === closing) {
        i += 1;
        return items;
      } else if (ch === '(') {
        i += 1;
        items.push(parseList(')'));
      } else if (ch === '"') {
        i += 1;
        let s = '';
        while (i < input.length && input[i] !== '"') {
          if (input[i] === '\\' && i + 1 < input.length) i += 1;
          s += input[i];
          i += 1;
        }
        i += 1;
        items.push(s);
      } else if (ch === '{') {
        const m = /^\{(\d+)\+?\}\r\n/.exec(input.slice(i, i + 24));
        if (!m) throw new MailPolicyError('IMAP_PARSE_ERROR', 'Malformed IMAP literal');
        i += m[0].length;
        const n = Number(m[1]);
        items.push(input.slice(i, i + n));
        i += n;
      } else {
        let s = '';
        while (i < input.length) {
          const c = input[i]!;
          if (c === '[') {
            const close = input.indexOf(']', i);
            if (close < 0) throw new MailPolicyError('IMAP_PARSE_ERROR', 'Unterminated IMAP section');
            s += input.slice(i, close + 1);
            i = close + 1;
            continue;
          }
          if (c === '<' && s.endsWith(']')) {
            const close = input.indexOf('>', i);
            if (close < 0) break;
            s += input.slice(i, close + 1);
            i = close + 1;
            continue;
          }
          if (c === ' ' || c === '(' || c === ')' || c === '"' || c === '{' || c === '\r' || c === '\n') break;
          s += c;
          i += 1;
        }
        if (!s) {
          i += 1; // stray delimiter; skip
          continue;
        }
        items.push(s.toUpperCase() === 'NIL' ? null : s);
      }
    }
    return items;
  };
  return parseList(null);
}

function latin1ToUtf8(s: string): string {
  return Buffer.from(s, 'latin1').toString('utf8');
}

function decodeCharset(bytes: Buffer, charset: string | undefined): string {
  const cs = (charset ?? 'utf-8').trim().toLowerCase();
  try {
    return new TextDecoder(cs === 'us-ascii' || cs === 'ascii' ? 'utf-8' : cs).decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}

function decodeQuotedPrintable(s: string, header = false): Buffer {
  const src = header ? s.replace(/_/g, ' ') : s.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i]!;
    if (c === '=' && /^[0-9a-f]{2}$/i.test(src.slice(i + 1, i + 3))) {
      bytes.push(parseInt(src.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(c.charCodeAt(0) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

/** Decodes RFC 2047 encoded words (`=?utf-8?B?...?=` / `?Q?`) in a header value. */
export function decodeMimeWords(value: string): string {
  return value
    .replace(/(=\?[^?]+\?[bBqQ]\?[^?]*\?=)\s+(?==\?[^?]+\?[bBqQ]\?[^?]*\?=)/g, '$1')
    .replace(/=\?([^?*]+)(?:\*[^?]*)?\?([bBqQ])\?([^?]*)\?=/g, (_m, charset: string, enc: string, text: string) => {
      const bytes = enc.toUpperCase() === 'B' ? Buffer.from(text, 'base64') : decodeQuotedPrintable(text, true);
      return decodeCharset(bytes, charset);
    });
}

function parseHeaderBlock(block: string): Map<string, string> {
  const headers = new Map<string, string>();
  const unfolded = block.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    if (!headers.has(name)) headers.set(name, line.slice(idx + 1).trim());
  }
  return headers;
}

function parseContentType(value: string | undefined): { type: string; params: Record<string, string> } {
  const [typeRaw = 'text/plain', ...rest] = (value ?? 'text/plain').split(';');
  const params: Record<string, string> = {};
  for (const p of rest) {
    const eq = p.indexOf('=');
    if (eq < 0) continue;
    const k = p.slice(0, eq).trim().toLowerCase();
    params[k] = p.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1');
  }
  return { type: typeRaw.trim().toLowerCase() || 'text/plain', params };
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => safeCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function safeCodePoint(n: number): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6])\s*>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  );
}

/**
 * Extracts readable plain text from a raw (latin1) RFC 5322 body using its Content-Type and
 * Content-Transfer-Encoding headers. Prefers `text/plain`, falls back to stripped `text/html`.
 */
export function extractPlainTextBody(
  rawBody: string,
  headers: { contentType?: string; contentTransferEncoding?: string },
  depth = 0,
): string | null {
  const { type, params } = parseContentType(headers.contentType);
  if (type.startsWith('multipart/') && params.boundary && depth < 6) {
    const delimiter = `--${params.boundary}`;
    const parts = rawBody.split(delimiter).slice(1);
    let htmlFallback: string | null = null;
    for (const part of parts) {
      if (part.startsWith('--')) break;
      const sep = part.search(/\r?\n\r?\n/);
      const headerBlock = sep >= 0 ? part.slice(0, sep) : part;
      const body = sep >= 0 ? part.slice(sep).replace(/^\r?\n\r?\n/, '').replace(/\r?\n$/, '') : '';
      const ph = parseHeaderBlock(headerBlock);
      const disposition = ph.get('content-disposition') ?? '';
      if (/^\s*attachment/i.test(disposition)) continue;
      const pType = parseContentType(ph.get('content-type')).type;
      const text = extractPlainTextBody(
        body,
        { contentType: ph.get('content-type') ?? 'text/plain', contentTransferEncoding: ph.get('content-transfer-encoding') },
        depth + 1,
      );
      if (text === null) continue;
      if (pType === 'text/html') {
        htmlFallback ??= text;
        continue;
      }
      return text;
    }
    return htmlFallback;
  }
  if (!type.startsWith('text/')) return null;
  const cte = (headers.contentTransferEncoding ?? '7bit').trim().toLowerCase();
  let bytes: Buffer;
  if (cte === 'base64') bytes = Buffer.from(rawBody.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  else if (cte === 'quoted-printable') bytes = decodeQuotedPrintable(rawBody);
  else bytes = Buffer.from(rawBody, 'latin1');
  const decoded = decodeCharset(bytes, params.charset);
  const text = type === 'text/html' ? htmlToText(decoded) : decoded;
  return text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function asString(v: ImapValue | undefined): string | null {
  return typeof v === 'string' ? v : null;
}

function envelopeAddresses(v: ImapValue | undefined): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const addr of v) {
    if (!Array.isArray(addr)) continue;
    const mailbox = asString(addr[2]);
    const hostPart = asString(addr[3]);
    if (!mailbox || !hostPart) continue; // group start/end markers
    out.push(`${latin1ToUtf8(mailbox)}@${latin1ToUtf8(hostPart)}`.toLowerCase());
  }
  return out;
}

function headerAddresses(value: string | undefined): string[] {
  if (!value) return [];
  return [...value.matchAll(/[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+/g)].map((m) => m[0].toLowerCase());
}

function messageIds(value: string | null | undefined): string[] {
  if (!value) return [];
  return [...value.matchAll(/<([^<>\s]+)>/g)].map((m) => m[1]!);
}

export interface ImapFetchedMessage {
  seq: number;
  uid: number;
  flags: string[];
  date: string | null;
  subject: string;
  from: string | null;
  to: string[];
  cc: string[];
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  /** Decoded plain text when BODY[TEXT] was fetched, otherwise null. */
  bodyText: string | null;
}

/** Parses untagged `* n FETCH (...)` responses, merging split responses for one message. */
export function parseImapFetchResponses(untagged: string[]): ImapFetchedMessage[] {
  const bySeq = new Map<number, Map<string, ImapValue>>();
  for (const line of untagged) {
    const m = /^(\d+) FETCH /i.exec(line);
    if (!m) continue;
    const seq = Number(m[1]);
    const data = parseImapData(line.slice(m[0].length))[0];
    if (!Array.isArray(data)) continue;
    const fields = bySeq.get(seq) ?? new Map<string, ImapValue>();
    for (let i = 0; i + 1 < data.length; i += 2) {
      const key = data[i];
      if (typeof key === 'string') fields.set(key.toUpperCase(), data[i + 1] ?? null);
    }
    bySeq.set(seq, fields);
  }

  const out: ImapFetchedMessage[] = [];
  for (const [seq, f] of bySeq) {
    const uid = Number(asString(f.get('UID') ?? null));
    if (!Number.isInteger(uid) || uid <= 0) continue;
    let headerRaw = '';
    let textRaw: string | null = null;
    for (const [k, v] of f) {
      if (k.startsWith('BODY[HEADER')) headerRaw = asString(v) ?? '';
      else if (k.startsWith('BODY[TEXT]')) textRaw = asString(v);
    }
    const headers = parseHeaderBlock(headerRaw);
    const env = f.get('ENVELOPE');
    const envList = Array.isArray(env) ? env : [];
    const rawSubject = asString(envList[1]) ?? headers.get('subject') ?? '';
    const subject = decodeMimeWords(latin1ToUtf8(rawSubject)).replace(/[\r\n]+/g, ' ').trim();
    const fromList = envelopeAddresses(envList[2]);
    const toList = envelopeAddresses(envList[5]);
    const ccList = envelopeAddresses(envList[6]);
    const messageId = messageIds(asString(envList[9]) ?? headers.get('message-id'))[0] ?? null;
    const inReplyTo = messageIds(asString(envList[8]) ?? headers.get('in-reply-to'))[0] ?? null;
    const flagsVal = f.get('FLAGS');
    out.push({
      seq,
      uid,
      flags: Array.isArray(flagsVal) ? flagsVal.filter((x): x is string => typeof x === 'string') : [],
      date: asString(envList[0]) ?? headers.get('date') ?? null,
      subject,
      from: fromList[0] ?? headerAddresses(headers.get('from'))[0] ?? null,
      to: toList.length ? toList : headerAddresses(headers.get('to')),
      cc: ccList.length ? ccList : headerAddresses(headers.get('cc')),
      messageId,
      inReplyTo,
      references: messageIds(headers.get('references')),
      bodyText:
        textRaw === null
          ? null
          : extractPlainTextBody(textRaw, {
              contentType: headers.get('content-type'),
              contentTransferEncoding: headers.get('content-transfer-encoding'),
            }),
    });
  }
  return out.sort((a, b) => a.uid - b.uid);
}

/** Opens an implicit-TLS IMAP connection (port 993) with DNS-answer SSRF checks. */
export async function connectImapOverTls(
  creds: ImapSmtpCalDavCredentials,
  opts: {
    timeoutMs?: number;
    hostPolicy?: MailHostPolicy;
    lookup?: net.LookupFunction;
    /** Extra trusted CA (PEM) for self-hosted servers with a private CA. Verification stays on. */
    ca?: string | Buffer;
  } = {},
): Promise<ImapCommandExecutor> {
  const host = assertSafeMailHost(creds.imapHost, creds.imapPort, opts.hostPolicy);
  const socket = tls.connect({
    host,
    port: creds.imapPort,
    ...(net.isIP(host) ? {} : { servername: host }),
    minVersion: 'TLSv1.2',
    rejectUnauthorized: true,
    lookup: opts.lookup ?? createSafeLookup(),
    ...(opts.ca ? { ca: opts.ca } : {}),
  });
  return SocketImapExecutor.open(socket, opts.timeoutMs ?? 30_000);
}

class SocketImapExecutor implements ImapCommandExecutor {
  greeting?: string;
  private readonly reader = new ImapResponseReader();
  private tagCounter = 0;
  private untagged: string[] = [];
  private pending: { tag: string; resolve: (r: ImapTaggedResponse) => void; reject: (e: Error) => void } | null = null;
  private greetingWaiter: { resolve: () => void; reject: (e: Error) => void } | null = null;
  private failure: Error | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(private readonly socket: tls.TLSSocket) {}

  static async open(socket: tls.TLSSocket, timeoutMs: number): Promise<SocketImapExecutor> {
    const ex = new SocketImapExecutor(socket);
    socket.setTimeout(timeoutMs, () => socket.destroy(new MailPolicyError('IMAP_TIMEOUT', 'IMAP connection timed out')));
    socket.on('data', (chunk: Buffer) => ex.onData(chunk));
    socket.on('error', (err) => ex.fail(err));
    socket.on('close', () => ex.fail(new MailPolicyError('IMAP_CONNECTION_CLOSED', 'IMAP connection closed')));
    await new Promise<void>((resolve, reject) => {
      ex.greetingWaiter = { resolve, reject };
      if (ex.failure) reject(ex.failure);
    });
    return ex;
  }

  private onData(chunk: Buffer): void {
    let responses: string[];
    try {
      responses = this.reader.push(chunk);
    } catch (err) {
      this.socket.destroy(err as Error);
      return;
    }
    for (const r of responses) {
      if (this.greetingWaiter) {
        const waiter = this.greetingWaiter;
        this.greetingWaiter = null;
        if (/^\* (OK|PREAUTH)\b/i.test(r)) {
          this.greeting = r.slice(2);
          waiter.resolve();
        } else {
          waiter.reject(new MailPolicyError('IMAP_GREETING_REJECTED', `IMAP server refused the connection: ${r.slice(0, 200)}`));
          this.socket.destroy();
        }
        continue;
      }
      if (r.startsWith('* ')) {
        this.untagged.push(r.slice(2));
        continue;
      }
      const p = this.pending;
      if (p && r.startsWith(`${p.tag} `)) {
        const m = /^\S+ (OK|NO|BAD)\b ?(.*)$/i.exec(r);
        this.pending = null;
        const untagged = this.untagged;
        this.untagged = [];
        p.resolve({
          tag: p.tag,
          status: (m?.[1]?.toUpperCase() ?? 'BAD') as ImapTaggedResponse['status'],
          text: m?.[2] ?? r,
          untagged,
        });
      }
      // Continuation requests (`+`) are never solicited: commands carry no literals.
    }
  }

  private fail(err: Error): void {
    if (!this.failure) this.failure = err;
    this.greetingWaiter?.reject(err);
    this.greetingWaiter = null;
    this.pending?.reject(err);
    this.pending = null;
  }

  execute(command: string): Promise<ImapTaggedResponse> {
    assertNoCrlf(command, 'IMAP command');
    const run = () =>
      new Promise<ImapTaggedResponse>((resolve, reject) => {
        if (this.failure) return reject(this.failure);
        this.tagCounter += 1;
        const tag = `A${String(this.tagCounter).padStart(4, '0')}`;
        this.pending = { tag, resolve, reject };
        this.untagged = [];
        // latin1 keeps the UTF-8 bytes produced by imapQuote intact.
        this.socket.write(Buffer.from(`${tag} ${command}\r\n`, 'latin1'));
      });
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async close(): Promise<void> {
    this.socket.end();
    this.socket.destroy();
  }
}

// ---------------------------------------------------------------------------
// IMAP mailbox adapter
// ---------------------------------------------------------------------------

/**
 * `metadata_only`: participants and timestamps only (no subject, no body, BODY[TEXT] never fetched).
 * `subject_and_metadata`: adds the subject. `snippet`: adds the first 240 characters of plain text.
 * `full_body` / `full_content`: full plain text (capped at `MAX_FULL_BODY_CHARS`).
 */
export type ImapPrivacyTier = MailboxPrivacyTier | 'snippet' | 'full_body';

export const SNIPPET_MAX_CHARS = 240;
export const MAX_FULL_BODY_CHARS = 100_000;
const SNIPPET_FETCH_BYTES = 16 * 1024;
const FULL_FETCH_BYTES = 2 * 1024 * 1024;

type NormalizedTier = 'metadata_only' | 'subject_and_metadata' | 'snippet' | 'full_body';

function normalizeTier(tier: ImapPrivacyTier | undefined): NormalizedTier {
  switch (tier) {
    case undefined:
    case 'metadata_only':
      return 'metadata_only';
    case 'subject_and_metadata':
      return 'subject_and_metadata';
    case 'snippet':
      return 'snippet';
    case 'full_body':
    case 'full_content':
      return 'full_body';
    default:
      throw new MailPolicyError('INVALID_PRIVACY_TIER', `Unknown mailbox privacy tier '${String(tier)}'`);
  }
}

/** Header fields requested alongside ENVELOPE. Content-* fields let the body be decoded. */
export const IMAP_HEADER_FIELDS = [
  'MESSAGE-ID',
  'IN-REPLY-TO',
  'REFERENCES',
  'FROM',
  'TO',
  'CC',
  'SUBJECT',
  'DATE',
  'CONTENT-TYPE',
  'CONTENT-TRANSFER-ENCODING',
] as const;

/** Builds the `UID FETCH` item list. The body is never requested for `metadata_only` / `subject_and_metadata`. */
export function buildImapFetchItems(tier: ImapPrivacyTier = 'metadata_only'): string {
  const t = normalizeTier(tier);
  const items = ['UID', 'FLAGS', 'ENVELOPE', `BODY.PEEK[HEADER.FIELDS (${IMAP_HEADER_FIELDS.join(' ')})]`];
  if (t === 'snippet') items.push(`BODY.PEEK[TEXT]<0.${SNIPPET_FETCH_BYTES}>`);
  if (t === 'full_body') items.push(`BODY.PEEK[TEXT]<0.${FULL_FETCH_BYTES}>`);
  return `(${items.join(' ')})`;
}

function truncateChars(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max).join('');
}

/** Accepts `uid:<n>` strings or positive integers. */
export function parseUidCursor(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string') {
    const m = /^uid:(\d{1,10})$/.exec(value.trim());
    if (m) return Number(m[1]);
  }
  return null;
}

export interface ImapSyncedEmailMessage extends SyncedEmailMessage {
  uid: number;
  flags: string[];
  ccEmails: string[];
  inReplyTo: string | null;
  references: string[];
  visibilityLevel: NormalizedTier;
}

export interface ImapSmtpMailboxAdapterOptions {
  /** Parsed or raw credentials; always re-validated against `hostPolicy`. */
  credentials: ImapSmtpCalDavCredentials | Record<string, unknown>;
  privacyTier?: ImapPrivacyTier;
  hostPolicy?: MailHostPolicy;
  imapExecutorFactory?: ImapExecutorFactory;
  smtpRunner?: SmtpSessionRunner;
  /** Lookback window for the first sync (no cursor). Default 30 days. */
  initialLookbackDays?: number;
  /** Addresses treated as the mailbox owner for direction detection. Defaults to the username if it is an address. */
  selfAddresses?: string[];
  heloName?: string;
  now?: () => Date;
}

/**
 * Lane 1 `RepMailboxAdapter` for any IMAP4rev1 + SMTP submission provider.
 * Sync is read-only (`EXAMINE`, `BODY.PEEK`) and incremental by UID (`uid:<n>` cursor,
 * reset on UIDVALIDITY change).
 */
export class ImapSmtpMailboxAdapter implements RepMailboxAdapter {
  readonly provider = 'imap_smtp' as const;
  private readonly creds: ImapSmtpCalDavCredentials;
  private readonly tier: ImapPrivacyTier;
  private readonly factory: ImapExecutorFactory;
  private readonly smtp: SmtpMailTransport;
  private readonly lookbackDays: number;
  private readonly selfAddresses: Set<string>;
  private readonly now: () => Date;

  constructor(opts: ImapSmtpMailboxAdapterOptions) {
    this.creds = parseImapSmtpConfig(opts.credentials, opts.hostPolicy);
    this.tier = opts.privacyTier ?? 'metadata_only';
    normalizeTier(this.tier);
    const hostPolicy = opts.hostPolicy;
    this.factory = opts.imapExecutorFactory ?? ((c) => connectImapOverTls(c, hostPolicy ? { hostPolicy } : {}));
    this.now = opts.now ?? (() => new Date());
    this.smtp = new SmtpMailTransport(this.creds, {
      ...(opts.smtpRunner ? { runner: opts.smtpRunner } : {}),
      ...(opts.heloName ? { heloName: opts.heloName } : {}),
      ...(hostPolicy ? { hostPolicy } : {}),
      now: this.now,
    });
    this.lookbackDays = Math.min(Math.max(opts.initialLookbackDays ?? 30, 1), 3650);
    const selves = opts.selfAddresses ?? (this.creds.username.includes('@') ? [this.creds.username] : []);
    this.selfAddresses = new Set(selves.map((s) => s.trim().toLowerCase()));
  }

  async sync(
    cursor: Record<string, unknown>,
    opts: { accessToken?: string; maxMessages?: number; privacyTier?: ImapPrivacyTier } = {},
  ): Promise<MailboxSyncResult> {
    const tier = normalizeTier(opts.privacyTier ?? this.tier);
    const max = Math.min(Math.max(Math.trunc(opts.maxMessages ?? 50), 1), 500);
    const folder = this.creds.mailboxFolder;
    const sameFolder = cursor.folder === undefined || cursor.folder === folder;
    let lastUid = sameFolder ? (parseUidCursor(cursor.cursor) ?? parseUidCursor(cursor.lastUid) ?? 0) : 0;

    const ex = await this.factory(this.creds);
    try {
      if (!/^PREAUTH\b/i.test(ex.greeting ?? '')) {
        if (/\bLOGINDISABLED\b/i.test(ex.greeting ?? '')) {
          throw new MailPolicyError('IMAP_LOGIN_DISABLED', 'IMAP server advertises LOGINDISABLED');
        }
        const login = await ex.execute(
          `LOGIN ${imapQuote(this.creds.username, 'IMAP username')} ${imapQuote(this.creds.password, 'IMAP password')}`,
        );
        if (login.status !== 'OK') {
          throw new MailPolicyError('IMAP_AUTH_FAILED', `IMAP LOGIN rejected (${login.status})`);
        }
      }

      const examine = await ex.execute(`EXAMINE ${imapQuote(encodeImapMailboxName(folder), 'IMAP folder')}`);
      if (examine.status !== 'OK') {
        throw new MailPolicyError('IMAP_FOLDER_UNAVAILABLE', `IMAP EXAMINE ${folder} failed (${examine.status}): ${examine.text.slice(0, 200)}`);
      }
      const uidValidity =
        examine.untagged.map((l) => /\[UIDVALIDITY (\d+)\]/i.exec(l)?.[1]).find(Boolean) ?? null;
      const resetByValidity =
        uidValidity !== null && cursor.uidValidity !== undefined && String(cursor.uidValidity) !== uidValidity;
      if (resetByValidity) lastUid = 0;

      const searchCmd =
        lastUid > 0
          ? `UID SEARCH UID ${lastUid + 1}:*`
          : `UID SEARCH SINCE ${formatImapDate(new Date(this.now().getTime() - this.lookbackDays * 86_400_000))}`;
      const search = await ex.execute(searchCmd);
      if (search.status !== 'OK') {
        throw new MailPolicyError('IMAP_SEARCH_FAILED', `IMAP UID SEARCH failed (${search.status})`);
      }
      const found = search.untagged
        .filter((l) => /^SEARCH\b/i.test(l))
        .flatMap((l) => l.slice(6).trim().split(/\s+/))
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > lastUid)
        .sort((a, b) => a - b);
      const uniqueFound = [...new Set(found)];
      const batch = uniqueFound.slice(0, max);

      let fetched: ImapFetchedMessage[] = [];
      if (batch.length) {
        const fetchRes = await ex.execute(`UID FETCH ${toImapUidSet(batch)} ${buildImapFetchItems(tier)}`);
        if (fetchRes.status !== 'OK') {
          throw new MailPolicyError('IMAP_FETCH_FAILED', `IMAP UID FETCH failed (${fetchRes.status})`);
        }
        const wanted = new Set(batch);
        fetched = parseImapFetchResponses(fetchRes.untagged).filter((m) => wanted.has(m.uid));
      }

      await ex.execute('LOGOUT').catch(() => undefined);

      const messages = fetched.map((m) => this.toSynced(m, tier, uidValidity));
      const newLastUid = batch.length ? batch[batch.length - 1]! : lastUid;
      const hasMore = uniqueFound.length > batch.length;
      const nowIso = this.now().toISOString();
      const nextCursor: Record<string, unknown> = {
        ...cursor,
        cursor: `uid:${newLastUid}`,
        lastUid: newLastUid,
        uidValidity,
        folder,
        hasMore,
        lastSyncAttemptAt: nowIso,
      };
      if (hasMore) {
        nextCursor.syncHealth = 'degraded';
        nextCursor.hasPendingPages = true;
        nextCursor.lastSyncError = `IMAP sync has ${uniqueFound.length - batch.length} remaining message(s) pending`;
      } else {
        nextCursor.syncHealth = 'healthy';
        nextCursor.lastSyncedAt = nowIso;
        nextCursor.lastHealthySyncAt = nowIso;
        delete nextCursor.lastSyncError;
        delete nextCursor.reconsentRequired;
        delete nextCursor.missingScopes;
        delete nextCursor.imapPendingUids;
        delete nextCursor.hasPendingPages;
      }
      return {
        messages,
        nextCursor,
      };
    } finally {
      await ex.close().catch(() => undefined);
    }
  }

  private toSynced(m: ImapFetchedMessage, tier: NormalizedTier, uidValidity: string | null): ImapSyncedEmailMessage {
    const fromEmail = m.from ?? 'unknown@invalid';
    const parsedDate = m.date ? Date.parse(m.date.replace(/\s*\([^)]*\)\s*$/, '')) : NaN;
    let bodyText: string | null = null;
    if (tier === 'snippet' && m.bodyText) {
      bodyText = truncateChars(m.bodyText.replace(/\s+/g, ' ').trim(), SNIPPET_MAX_CHARS);
    } else if (tier === 'full_body' && m.bodyText) {
      bodyText = truncateChars(m.bodyText, MAX_FULL_BODY_CHARS);
    }
    const isFullBody = tier === 'full_body';
    const bodyAvailable = isFullBody && Boolean(bodyText && bodyText.trim().length > 0);
    const bodyOmittedByPrivacyTier = !isFullBody;
    return {
      externalMessageId: m.messageId ?? `imap:${uidValidity ?? '0'}:${m.uid}`,
      threadId: m.references[0] ?? m.inReplyTo ?? m.messageId ?? null,
      rfcMessageId: m.messageId,
      direction: this.selfAddresses.has(fromEmail) ? 'outbound' : 'inbound',
      fromEmail,
      toEmails: m.to,
      subject: tier === 'metadata_only' ? '' : m.subject || '(no subject)',
      bodyText,
      bodyAvailable,
      bodyOmittedByPrivacyTier,
      occurredAt: Number.isFinite(parsedDate) ? new Date(parsedDate).toISOString() : this.now().toISOString(),
      uid: m.uid,
      flags: m.flags,
      ccEmails: m.cc,
      inReplyTo: m.inReplyTo,
      references: m.references,
      visibilityLevel: tier,
    };
  }

  async send(input: RepOutboundEmailInput): Promise<RepOutboundResult> {
    const references = input.references?.length
      ? input.references
      : input.inReplyTo
        ? [input.inReplyTo]
        : undefined;
    const out = await this.smtp.send({
      from: input.fromEmail,
      to: [input.toEmail],
      subject: input.subject,
      text: input.text,
      ...(input.html ? { html: input.html } : {}),
      ...(input.headers ? { headers: input.headers } : {}),
      idempotencyKey: input.idempotencyKey,
      ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
      ...(references ? { references } : {}),
    });
    return {
      provider: 'imap_smtp',
      externalMessageId: out.messageId.replace(/^<|>$/g, ''),
      threadId: input.threadId?.trim() || (input.inReplyTo ? input.inReplyTo.replace(/^<|>$/g, '') : null),
      rfcMessageId: out.messageId,
    };
  }
}

// ---------------------------------------------------------------------------
// SMTP: RFC 5322 builder, dialog and transport
// ---------------------------------------------------------------------------

const ADDR_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** Validates a bare `local@domain` address. Rejects CRLF, display names and header specials. */
export function assertMailAddress(address: string, field = 'Email address'): string {
  if (typeof address !== 'string') throw new MailPolicyError('INVALID_EMAIL_ADDRESS', `${field} must be a string`);
  assertNoCrlf(address, field);
  const a = address.trim();
  if (a.length > 320 || !ADDR_RE.test(a)) {
    throw new MailPolicyError('INVALID_EMAIL_ADDRESS', `${field} '${a.slice(0, 80)}' is not a valid address`);
  }
  return a;
}

function normalizeMessageId(value: string, field: string): string {
  assertNoCrlf(value, field);
  const inner = value.trim().replace(/^<|>$/g, '');
  if (!/^[\x21-\x3b\x3d\x3f-\x7e]+@[\x21-\x3b\x3d\x3f-\x7e]+$/.test(inner)) {
    throw new MailPolicyError('INVALID_MESSAGE_ID', `${field} '${value.slice(0, 80)}' is not a valid Message-ID`);
  }
  return `<${inner}>`;
}

function isPrintableAscii(s: string): boolean {
  return /^[\x20-\x7e]*$/.test(s);
}

/** RFC 2047 B-encoding split on character boundaries so each encoded word stays ≤ 75 octets. */
function encodeMimeWords(value: string): string {
  const words: string[] = [];
  let chunk = '';
  for (const ch of value) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

function encodeHeaderText(value: string): string {
  return isPrintableAscii(value) && value.length <= 900 ? value : encodeMimeWords(value);
}

function encodeDisplayName(name: string, field: string): string {
  assertNoCrlf(name, field);
  const n = name.trim();
  if (!n) return '';
  if (!isPrintableAscii(n)) return encodeMimeWords(n);
  return `"${n.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/** Quoted-printable (RFC 2045) with CRLF hard breaks and ≤ 76-char soft-wrapped lines. */
export function encodeQuotedPrintable(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  return lines
    .map((line) => {
      const bytes = Buffer.from(line, 'utf8');
      const tokens: string[] = [];
      bytes.forEach((b, idx) => {
        const last = idx === bytes.length - 1;
        if ((b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && !last)) tokens.push(String.fromCharCode(b));
        else tokens.push(`=${b.toString(16).toUpperCase().padStart(2, '0')}`);
      });
      const out: string[] = [];
      let cur = '';
      for (const t of tokens) {
        if (cur.length + t.length > 75) {
          out.push(`${cur}=`);
          cur = '';
        }
        cur += t;
      }
      out.push(cur);
      return out.join('\r\n');
    })
    .join('\r\n');
}

function formatRfc5322Date(d: Date): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const p = (n: number) => String(n).padStart(2, '0');
  return `${days[d.getUTCDay()]}, ${p(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

function foldAddressList(name: string, addresses: string[]): string {
  return `${name}: ${addresses.join(',\r\n ')}`;
}

export interface SmtpOutboundMessage {
  from: string;
  fromName?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  /** e.g. a signed `buildSignedRecordReplyTo` address so replies route back to the CRM record. */
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  headers?: Record<string, string>;
  inReplyTo?: string;
  references?: string[];
  /** Explicit Message-ID; defaults to a value derived from `idempotencyKey`. */
  messageId?: string;
  idempotencyKey: string;
}

export interface BuiltMimeMessage {
  messageId: string;
  envelopeFrom: string;
  /** To + Cc + Bcc, de-duplicated. Bcc never appears in `data`. */
  recipients: string[];
  /** Full message with CRLF line endings, not yet dot-stuffed. */
  data: string;
}

export const MAX_SMTP_RECIPIENTS = 50;

/**
 * Builds an RFC 5322 / MIME message. Addresses, subject, names and Message-IDs that contain
 * CR/LF are rejected (`CRLF_INJECTION`) instead of being silently rewritten; body line endings
 * are normalized to CRLF and encoded as quoted-printable, so no body line can forge headers.
 */
export function buildRfc5322Message(
  msg: SmtpOutboundMessage,
  opts: { now?: Date; boundary?: string } = {},
): BuiltMimeMessage {
  if (!msg.idempotencyKey?.trim()) {
    throw new MailPolicyError('MISSING_IDEMPOTENCY_KEY', 'SMTP send requires an idempotencyKey');
  }
  const from = assertMailAddress(msg.from, 'From');
  const to = (msg.to ?? []).map((a) => assertMailAddress(a, 'To'));
  const cc = (msg.cc ?? []).map((a) => assertMailAddress(a, 'Cc'));
  const bcc = (msg.bcc ?? []).map((a) => assertMailAddress(a, 'Bcc'));
  const recipients = [...new Map([...to, ...cc, ...bcc].map((a) => [a.toLowerCase(), a])).values()];
  if (!to.length || recipients.length > MAX_SMTP_RECIPIENTS) {
    throw new MailPolicyError(
      'INVALID_RECIPIENT_COUNT',
      `SMTP sends need at least one To recipient and at most ${MAX_SMTP_RECIPIENTS} total (use Archway Campaigns for bulk)`,
    );
  }
  const replyTo = msg.replyTo ? assertMailAddress(msg.replyTo, 'Reply-To') : null;
  assertNoCrlf(msg.subject ?? '', 'Subject');
  const fromDomain = from.slice(from.lastIndexOf('@') + 1).toLowerCase();
  const messageId = msg.messageId
    ? normalizeMessageId(msg.messageId, 'Message-ID')
    : `<acrm.${createHash('sha256').update(`${from.toLowerCase()}\n${msg.idempotencyKey}`).digest('hex').slice(0, 32)}@${fromDomain}>`;
  const inReplyTo = msg.inReplyTo ? normalizeMessageId(msg.inReplyTo, 'In-Reply-To') : null;
  const references = (msg.references ?? []).map((r) => normalizeMessageId(r, 'References'));
  if (inReplyTo && !references.includes(inReplyTo)) references.push(inReplyTo);

  const extraHeaders = sanitizeOutboundHeaders(msg.headers);
  const displayName = msg.fromName ? encodeDisplayName(msg.fromName, 'From name') : '';
  const headers: string[] = [
    `Date: ${formatRfc5322Date(opts.now ?? new Date())}`,
    `From: ${displayName ? `${displayName} <${from}>` : from}`,
    foldAddressList('To', to),
    ...(cc.length ? [foldAddressList('Cc', cc)] : []),
    ...(replyTo ? [`Reply-To: ${replyTo}`] : []),
    `Subject: ${encodeHeaderText(msg.subject ?? '')}`,
    `Message-ID: ${messageId}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []),
    ...(references.length ? [`References: ${references.join('\r\n ')}`] : []),
    'MIME-Version: 1.0',
    'X-Mailer: Archway CRM',
    ...extraHeaders.map(([name, value]) => `${name}: ${value}`),
  ];

  const textPart = encodeQuotedPrintable(msg.text ?? '');
  let body: string;
  if (msg.html) {
    const boundary =
      opts.boundary ?? `=_acrm_${createHash('sha256').update(`${messageId}:${randomBytes(8).toString('hex')}`).digest('hex').slice(0, 24)}`;
    if (!/^[0-9A-Za-z'()+_,./:=?-]{1,70}$/.test(boundary)) {
      throw new MailPolicyError('INVALID_MIME_BOUNDARY', 'MIME boundary contains forbidden characters');
    }
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    body = [
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      textPart,
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      encodeQuotedPrintable(msg.html),
      `--${boundary}--`,
      '',
    ].join('\r\n');
  } else {
    headers.push('Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable');
    body = `${textPart}\r\n`;
  }
  return { messageId, envelopeFrom: from, recipients, data: `${headers.join('\r\n')}\r\n\r\n${body}` };
}

/** SMTP transparency (RFC 5321 §4.5.2): prefix lines starting with `.` and terminate with `CRLF.CRLF`. */
export function dotStuff(data: string): string {
  const normalized = data.replace(/\r\n|\r|\n/g, '\r\n');
  const stuffed = normalized.replace(/(^|\r\n)\./g, '$1..');
  return `${stuffed.endsWith('\r\n') ? stuffed : `${stuffed}\r\n`}.\r\n`;
}

export interface SmtpReply {
  code: number;
  lines: string[];
}

/** Line-level SMTP I/O. `TlsSmtpSessionRunner` backs it with sockets; tests script it. */
export interface SmtpLineIo {
  readReply(): Promise<SmtpReply>;
  write(data: string): Promise<void>;
  /** Upgrades the plaintext socket in place after `220` to STARTTLS. */
  upgradeToTls(): Promise<void>;
  close(): void;
}

export interface SmtpDeliveryRequest {
  host: string;
  port: number;
  security: SmtpSecurity;
  username: string;
  password: string;
  heloName: string;
  envelopeFrom: string;
  recipients: string[];
  /** RFC 5322 message, CRLF line endings, not dot-stuffed. */
  data: string;
}

export interface SmtpDeliveryResult {
  accepted: string[];
  /** Recipients the server refused with a 5xx reply. */
  rejected: string[];
  /** Final `250` reply text after DATA (usually carries the queue id). */
  response: string;
}

export interface SmtpSessionRunner {
  deliver(req: SmtpDeliveryRequest): Promise<SmtpDeliveryResult>;
}

function smtpFail(stage: string, reply: SmtpReply): never {
  throw new MailPolicyError(
    reply.code >= 500 ? 'SMTP_PERMANENT_FAILURE' : 'SMTP_TRANSIENT_FAILURE',
    `SMTP ${stage} failed (${reply.code}): ${reply.lines.join(' ').slice(0, 300)}`,
  );
}

async function expectReply(io: SmtpLineIo, stage: string, ok: (code: number) => boolean): Promise<SmtpReply> {
  const reply = await io.readReply();
  if (!ok(reply.code)) smtpFail(stage, reply);
  return reply;
}

/**
 * Runs an authenticated SMTP submission. STARTTLS is mandatory on `starttls` sessions:
 * if the server does not advertise it, the session aborts before credentials are sent.
 */
export async function runSmtpDialog(
  io: SmtpLineIo,
  req: Omit<SmtpDeliveryRequest, 'host' | 'port'>,
): Promise<SmtpDeliveryResult> {
  for (const [v, f] of [
    [req.heloName, 'EHLO name'],
    [req.username, 'SMTP username'],
    [req.password, 'SMTP password'],
  ] as const) {
    assertNoCrlf(v, f);
  }
  const envelopeFrom = assertMailAddress(req.envelopeFrom, 'MAIL FROM');
  const recipients = req.recipients.map((r) => assertMailAddress(r, 'RCPT TO'));

  await expectReply(io, 'greeting', (c) => c === 220);
  await io.write(`EHLO ${req.heloName}\r\n`);
  let ehlo = await expectReply(io, 'EHLO', (c) => c === 250);
  if (req.security === 'starttls') {
    if (!ehlo.lines.some((l) => /^STARTTLS\b/i.test(l))) {
      throw new MailPolicyError('SMTP_STARTTLS_UNAVAILABLE', 'SMTP server did not offer STARTTLS; refusing to authenticate in plaintext');
    }
    await io.write('STARTTLS\r\n');
    await expectReply(io, 'STARTTLS', (c) => c === 220);
    await io.upgradeToTls();
    await io.write(`EHLO ${req.heloName}\r\n`);
    ehlo = await expectReply(io, 'EHLO after STARTTLS', (c) => c === 250);
  }

  const authLine = ehlo.lines.find((l) => /^AUTH[ =]/i.test(l)) ?? '';
  const mechs = new Set(authLine.replace(/^AUTH[ =]/i, '').toUpperCase().split(/\s+/).filter(Boolean));
  if (mechs.has('PLAIN') || !mechs.has('LOGIN')) {
    const token = Buffer.from(`\0${req.username}\0${req.password}`, 'utf8').toString('base64');
    await io.write(`AUTH PLAIN ${token}\r\n`);
    await expectReply(io, 'AUTH PLAIN', (c) => c === 235);
  } else {
    await io.write('AUTH LOGIN\r\n');
    await expectReply(io, 'AUTH LOGIN', (c) => c === 334);
    await io.write(`${Buffer.from(req.username, 'utf8').toString('base64')}\r\n`);
    await expectReply(io, 'AUTH LOGIN username', (c) => c === 334);
    await io.write(`${Buffer.from(req.password, 'utf8').toString('base64')}\r\n`);
    await expectReply(io, 'AUTH LOGIN password', (c) => c === 235);
  }

  await io.write(`MAIL FROM:<${envelopeFrom}>\r\n`);
  await expectReply(io, 'MAIL FROM', (c) => c === 250);
  const accepted: string[] = [];
  const rejected: string[] = [];
  for (const rcpt of recipients) {
    await io.write(`RCPT TO:<${rcpt}>\r\n`);
    const r = await io.readReply();
    if (r.code === 250 || r.code === 251) accepted.push(rcpt);
    else if (r.code >= 500) rejected.push(rcpt); // others may still be delivered
    else smtpFail(`RCPT TO <${rcpt}>`, r);
  }
  if (!accepted.length) {
    throw new MailPolicyError('SMTP_ALL_RECIPIENTS_REJECTED', 'SMTP server rejected every recipient');
  }
  await io.write('DATA\r\n');
  await expectReply(io, 'DATA', (c) => c === 354);
  await io.write(dotStuff(req.data));
  const done = await expectReply(io, 'message body', (c) => c === 250);
  await io.write('QUIT\r\n');
  await io.readReply().catch(() => undefined);
  return { accepted, rejected, response: done.lines.join(' ') };
}

class SocketSmtpLineIo implements SmtpLineIo {
  private buf = '';
  private waiters: Array<() => void> = [];
  private failure: Error | null = null;

  constructor(
    private socket: net.Socket,
    private readonly host: string,
    private readonly timeoutMs: number,
    private readonly ca?: string | Buffer,
  ) {
    this.attach(socket);
  }

  private attach(socket: net.Socket): void {
    socket.setTimeout(this.timeoutMs, () => socket.destroy(new MailPolicyError('SMTP_TIMEOUT', 'SMTP connection timed out')));
    socket.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('latin1');
      if (this.buf.length > 1_000_000) socket.destroy(new MailPolicyError('SMTP_REPLY_TOO_LARGE', 'SMTP reply too large'));
      this.wake();
    });
    socket.on('error', (err) => {
      this.failure ??= err;
      this.wake();
    });
    socket.on('close', () => {
      this.failure ??= new MailPolicyError('SMTP_CONNECTION_CLOSED', 'SMTP connection closed');
      this.wake();
    });
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const fn of w) fn();
  }

  async readReply(): Promise<SmtpReply> {
    for (;;) {
      const lines: string[] = [];
      let offset = 0;
      let complete: SmtpReply | null = null;
      for (;;) {
        const idx = this.buf.indexOf('\r\n', offset);
        if (idx < 0) break;
        const line = this.buf.slice(offset, idx);
        offset = idx + 2;
        const m = /^(\d{3})([ -])(.*)$/.exec(line);
        if (!m) throw new MailPolicyError('SMTP_PROTOCOL_ERROR', `Malformed SMTP reply line: ${line.slice(0, 120)}`);
        lines.push(m[3]!);
        if (m[2] === ' ') {
          complete = { code: Number(m[1]), lines };
          break;
        }
      }
      if (complete) {
        this.buf = this.buf.slice(offset);
        return complete;
      }
      if (this.failure) throw this.failure;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  write(data: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.write(Buffer.from(data, 'utf8'), (err) => (err ? reject(err) : resolve()));
    });
  }

  async upgradeToTls(): Promise<void> {
    if (this.buf.length) {
      throw new MailPolicyError('SMTP_STARTTLS_INJECTION', 'SMTP server sent data before the TLS handshake');
    }
    const plain = this.socket;
    plain.removeAllListeners('data');
    plain.removeAllListeners('error');
    plain.removeAllListeners('close');
    plain.setTimeout(0);
    const secure = tls.connect({
      socket: plain,
      ...(net.isIP(this.host) ? {} : { servername: this.host }),
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
      ...(this.ca ? { ca: this.ca } : {}),
    });
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', () => resolve());
      secure.once('error', reject);
    });
    this.socket = secure;
    this.failure = null;
    this.attach(secure);
  }

  close(): void {
    this.socket.destroy();
  }
}

/** Real SMTP runner: SMTPS (465) via `tls.connect`, submission (587) via `net.connect` + STARTTLS. */
export class TlsSmtpSessionRunner implements SmtpSessionRunner {
  constructor(
    private readonly opts: {
      timeoutMs?: number;
      hostPolicy?: MailHostPolicy;
      lookup?: net.LookupFunction;
      /** Extra trusted CA (PEM) for self-hosted servers with a private CA. Verification stays on. */
      ca?: string | Buffer;
    } = {},
  ) {}

  async deliver(req: SmtpDeliveryRequest): Promise<SmtpDeliveryResult> {
    const host = assertSafeMailHost(req.host, req.port, this.opts.hostPolicy);
    const lookup = this.opts.lookup ?? createSafeLookup();
    const timeoutMs = this.opts.timeoutMs ?? 30_000;
    const socket: net.Socket =
      req.security === 'implicit'
        ? tls.connect({
            host,
            port: req.port,
            ...(net.isIP(host) ? {} : { servername: host }),
            minVersion: 'TLSv1.2',
            rejectUnauthorized: true,
            lookup,
            ...(this.opts.ca ? { ca: this.opts.ca } : {}),
          })
        : net.connect({ host, port: req.port, lookup });
    const io = new SocketSmtpLineIo(socket, host, timeoutMs, this.opts.ca);
    try {
      return await runSmtpDialog(io, req);
    } finally {
      io.close();
    }
  }
}

export interface SmtpSendResult {
  provider: 'imap_smtp';
  messageId: string;
  replyTo: string | null;
  accepted: string[];
  rejected: string[];
  response: string;
}

/** Lane 1 SMTP submission transport for a connected IMAP/SMTP mailbox. */
export class SmtpMailTransport {
  readonly provider = 'imap_smtp' as const;
  private readonly runner: SmtpSessionRunner;
  private readonly heloName: string;
  private readonly now: () => Date;
  private readonly sentByKey = new Map<string, SmtpSendResult>();

  constructor(
    private readonly creds: ImapSmtpCalDavCredentials,
    opts: { runner?: SmtpSessionRunner; heloName?: string; hostPolicy?: MailHostPolicy; now?: () => Date } = {},
  ) {
    assertSafeMailHost(creds.smtpHost, creds.smtpPort, opts.hostPolicy);
    this.runner = opts.runner ?? new TlsSmtpSessionRunner(opts.hostPolicy ? { hostPolicy: opts.hostPolicy } : {});
    const userDomain = creds.username.includes('@') ? creds.username.slice(creds.username.lastIndexOf('@') + 1) : '';
    const helo = (opts.heloName ?? userDomain) || 'archway-crm.invalid';
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(helo)) {
      throw new MailPolicyError('INVALID_HELO_NAME', `EHLO name '${helo.slice(0, 80)}' is not a valid hostname`);
    }
    this.heloName = helo;
    this.now = opts.now ?? (() => new Date());
  }

  async send(msg: SmtpOutboundMessage): Promise<SmtpSendResult> {
    const prior = this.sentByKey.get(msg.idempotencyKey);
    if (prior) return prior;
    const built = buildRfc5322Message(msg, { now: this.now() });
    const delivered = await this.runner.deliver({
      host: this.creds.smtpHost,
      port: this.creds.smtpPort,
      security: this.creds.smtpSecurity,
      username: this.creds.username,
      password: this.creds.password,
      heloName: this.heloName,
      envelopeFrom: built.envelopeFrom,
      recipients: built.recipients,
      data: built.data,
    });
    const result: SmtpSendResult = {
      provider: 'imap_smtp',
      messageId: built.messageId,
      replyTo: msg.replyTo?.trim() ?? null,
      accepted: delivered.accepted,
      rejected: delivered.rejected,
      response: delivered.response,
    };
    if (this.sentByKey.size >= 1000) this.sentByKey.delete(this.sentByKey.keys().next().value!);
    this.sentByKey.set(msg.idempotencyKey, result);
    return result;
  }
}

// ---------------------------------------------------------------------------
// CalDAV free-busy
// ---------------------------------------------------------------------------

/** Validates an `https://` CalDAV collection URL against the SSRF guard (default port 443). */
export function assertSafeCalDavUrl(raw: string, policy: MailHostPolicy = {}): URL {
  assertNoCrlf(raw, 'CalDAV URL');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new MailPolicyError('UNSAFE_CALDAV_URL', 'CalDAV URL is not a valid absolute URL');
  }
  if (url.protocol !== 'https:') throw new MailPolicyError('UNSAFE_CALDAV_URL', 'CalDAV URL must use https://');
  if (url.username || url.password) {
    throw new MailPolicyError('UNSAFE_CALDAV_URL', 'CalDAV URL must not embed credentials');
  }
  assertSafeMailHost(url.hostname, url.port ? Number(url.port) : 443, policy);
  url.hash = '';
  return url;
}

function toCalDavUtc(iso: string, field: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new MailPolicyError('INVALID_TIME_RANGE', `${field} '${iso}' is not a valid ISO timestamp`);
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/** RFC 4791 §7.8 `calendar-query` REPORT body for VEVENTs overlapping the range, expanded server-side. */
export function buildCalDavCalendarQuery(timeMinIso: string, timeMaxIso: string): string {
  const start = toCalDavUtc(timeMinIso, 'timeMinIso');
  const end = toCalDavUtc(timeMaxIso, 'timeMaxIso');
  return [
    '<?xml version="1.0" encoding="utf-8" ?>',
    '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">',
    '  <D:prop>',
    '    <D:getetag/>',
    '    <C:calendar-data>',
    `      <C:expand start="${start}" end="${end}"/>`,
    '    </C:calendar-data>',
    '  </D:prop>',
    '  <C:filter>',
    '    <C:comp-filter name="VCALENDAR">',
    '      <C:comp-filter name="VEVENT">',
    `        <C:time-range start="${start}" end="${end}"/>`,
    '      </C:comp-filter>',
    '    </C:comp-filter>',
    '  </C:filter>',
    '</C:calendar-query>',
  ].join('\n');
}

/** Pulls every `calendar-data` payload out of a WebDAV multistatus body (any namespace prefix). */
export function extractCalendarData(multistatusXml: string): string[] {
  const out: string[] = [];
  const re = /<(?:[A-Za-z0-9_.-]+:)?calendar-data\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?calendar-data\s*>)/g;
  for (const m of multistatusXml.matchAll(re)) {
    const inner = m[1];
    if (!inner) continue;
    const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(inner);
    out.push(cdata ? cdata[1]! : decodeEntities(inner));
  }
  return out;
}

const WINDOWS_TZ: Record<string, string> = {
  'eastern standard time': 'America/New_York',
  'central standard time': 'America/Chicago',
  'mountain standard time': 'America/Denver',
  'us mountain standard time': 'America/Phoenix',
  'pacific standard time': 'America/Los_Angeles',
  'alaskan standard time': 'America/Anchorage',
  'hawaiian standard time': 'Pacific/Honolulu',
  'gmt standard time': 'Europe/London',
  'greenwich standard time': 'Atlantic/Reykjavik',
  'w. europe standard time': 'Europe/Berlin',
  'romance standard time': 'Europe/Paris',
  'central europe standard time': 'Europe/Budapest',
  'central european standard time': 'Europe/Warsaw',
  'e. europe standard time': 'Europe/Chisinau',
  'india standard time': 'Asia/Kolkata',
  'china standard time': 'Asia/Shanghai',
  'tokyo standard time': 'Asia/Tokyo',
  'aus eastern standard time': 'Australia/Sydney',
  'utc': 'UTC',
};

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timeZone: string): Intl.DateTimeFormat | null {
  const cached = dtfCache.get(timeZone);
  if (cached) return cached;
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    dtfCache.set(timeZone, dtf);
    return dtf;
  } catch {
    return null;
  }
}

function resolveTimeZone(tzid: string | undefined, fallback: string): string {
  if (!tzid) return fallback;
  const id = tzid.replace(/^"|"$/g, '').trim();
  if (zoneFormatter(id)) return id;
  const segments = id.split('/').filter(Boolean);
  for (const n of [3, 2]) {
    const candidate = segments.slice(-n).join('/');
    if (segments.length >= n && zoneFormatter(candidate)) return candidate;
  }
  const win = WINDOWS_TZ[id.toLowerCase()];
  return win ?? fallback;
}

function zoneOffsetMs(timeZone: string, utcMs: number): number {
  const dtf = zoneFormatter(timeZone);
  if (!dtf) return 0;
  const parts: Record<string, number> = {};
  for (const p of dtf.formatToParts(new Date(utcMs))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  const asUtc = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

function zonedToUtcMs(y: number, mo: number, d: number, h: number, mi: number, s: number, timeZone: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  if (timeZone === 'UTC') return guess;
  const off1 = zoneOffsetMs(timeZone, guess);
  let utc = guess - off1;
  const off2 = zoneOffsetMs(timeZone, utc);
  if (off2 !== off1) utc = guess - off2;
  return utc;
}

interface IcsProp {
  name: string;
  params: Record<string, string>;
  value: string;
}

function parseIcsLine(line: string): IcsProp | null {
  let inQuote = false;
  let colon = -1;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ':' && !inQuote) {
      colon = i;
      break;
    }
  }
  if (colon < 0) return null;
  const [nameRaw = '', ...paramParts] = line.slice(0, colon).split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  const params: Record<string, string> = {};
  for (const p of paramParts) {
    const eq = p.indexOf('=');
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: nameRaw.toUpperCase(), params, value: line.slice(colon + 1).trim() };
}

interface IcsTime {
  ms: number;
  dateOnly: boolean;
  zone: string;
  parts: [number, number, number];
}

function parseIcsTime(value: string, params: Record<string, string>, defaultZone: string): IcsTime | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dateOnly = params.VALUE === 'DATE' || m[4] === undefined;
  const zone = m[7] ? 'UTC' : resolveTimeZone(params.TZID, defaultZone);
  if (dateOnly) return { ms: zonedToUtcMs(y, mo, d, 0, 0, 0, zone), dateOnly: true, zone, parts: [y, mo, d] };
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const s = Number(m[6]);
  const ms = m[7] ? Date.UTC(y, mo - 1, d, h, mi, s) : zonedToUtcMs(y, mo, d, h, mi, s, zone);
  return { ms, dateOnly: false, zone, parts: [y, mo, d] };
}

function parseIcsDurationMs(value: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim());
  if (!m || value.trim() === 'P' || value.trim().endsWith('T')) return null;
  const [, sign, w, d, h, mi, s] = m;
  const ms =
    (Number(w ?? 0) * 7 * 86_400 + Number(d ?? 0) * 86_400 + Number(h ?? 0) * 3600 + Number(mi ?? 0) * 60 + Number(s ?? 0)) * 1000;
  return sign === '-' ? -ms : ms;
}

function addDaysInZone(t: IcsTime, days: number): number {
  const [y, mo, d] = t.parts;
  return zonedToUtcMs(y, mo, d + days, 0, 0, 0, t.zone);
}

/** Sorts and merges overlapping or touching windows. */
export function mergeBusyWindows(windows: CalendarBusyInterval[]): CalendarBusyInterval[] {
  const spans = windows
    .map((w) => [Date.parse(w.start), Date.parse(w.end)] as const)
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of spans) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged.map(([s, e]) => ({ start: new Date(s).toISOString(), end: new Date(e).toISOString() }));
}

/**
 * Parses busy windows from iCalendar data: VEVENT `DTSTART`/`DTEND`/`DURATION` (UTC `Z`,
 * `TZID=`, floating and `VALUE=DATE`), plus VFREEBUSY `FREEBUSY` periods. Skips
 * `TRANSP:TRANSPARENT` and `STATUS:CANCELLED`, ignores nested VALARM/VTIMEZONE components,
 * clips to the query range and merges overlaps.
 */
export function parseIcsBusyWindows(
  ics: string | string[],
  range: { timeMinIso: string; timeMaxIso: string; defaultTimeZone?: string },
): CalendarBusyInterval[] {
  const minMs = Date.parse(range.timeMinIso);
  const maxMs = Date.parse(range.timeMaxIso);
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs) || maxMs <= minMs) {
    throw new MailPolicyError('INVALID_TIME_RANGE', 'timeMinIso must be before timeMaxIso');
  }
  const defaultZone = resolveTimeZone(range.defaultTimeZone, 'UTC');
  const raw: Array<[number, number]> = [];
  const push = (s: number, e: number) => {
    const cs = Math.max(s, minMs);
    const ce = Math.min(e, maxMs);
    if (ce > cs) raw.push([cs, ce]);
  };

  for (const doc of Array.isArray(ics) ? ics : [ics]) {
    const lines = doc.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
    const stack: string[] = [];
    let event: IcsProp[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      const prop = parseIcsLine(line);
      if (!prop) continue;
      if (prop.name === 'BEGIN') {
        stack.push(prop.value.toUpperCase());
        if (prop.value.toUpperCase() === 'VEVENT') event = [];
        continue;
      }
      if (prop.name === 'END') {
        const closed = stack.pop();
        if (closed === 'VEVENT' && !stack.includes('VEVENT')) {
          const window = eventWindow(event, defaultZone);
          if (window) push(window[0], window[1]);
        }
        continue;
      }
      const top = stack[stack.length - 1];
      if (top === 'VEVENT') event.push(prop);
      else if (top === 'VFREEBUSY' && prop.name === 'FREEBUSY') {
        const fbType = (prop.params.FBTYPE ?? 'BUSY').toUpperCase();
        if (fbType === 'FREE') continue;
        for (const period of prop.value.split(',')) {
          const [a = '', b = ''] = period.split('/');
          const start = parseIcsTime(a, {}, defaultZone);
          if (!start) continue;
          const dur = b.startsWith('P') || b.startsWith('+P') ? parseIcsDurationMs(b) : null;
          const end = dur !== null ? start.ms + dur : parseIcsTime(b, {}, defaultZone)?.ms;
          if (end !== undefined) push(start.ms, end);
        }
      }
    }
  }
  return mergeBusyWindows(raw.map(([s, e]) => ({ start: new Date(s).toISOString(), end: new Date(e).toISOString() })));
}

function eventWindow(props: IcsProp[], defaultZone: string): [number, number] | null {
  const get = (n: string) => props.find((p) => p.name === n);
  if ((get('TRANSP')?.value ?? '').toUpperCase() === 'TRANSPARENT') return null;
  if ((get('STATUS')?.value ?? '').toUpperCase() === 'CANCELLED') return null;
  const dtstart = get('DTSTART');
  if (!dtstart) return null;
  const start = parseIcsTime(dtstart.value, dtstart.params, defaultZone);
  if (!start) return null;
  const dtend = get('DTEND');
  const duration = get('DURATION');
  let endMs: number | null = null;
  if (dtend) endMs = parseIcsTime(dtend.value, dtend.params, defaultZone)?.ms ?? null;
  else if (duration) {
    const d = parseIcsDurationMs(duration.value);
    if (d !== null) {
      const whole = d % 86_400_000 === 0 && start.dateOnly;
      endMs = whole ? addDaysInZone(start, d / 86_400_000) : start.ms + d;
    }
  } else if (start.dateOnly) endMs = addDaysInZone(start, 1);
  if (endMs === null || endMs <= start.ms) return null;
  return [start.ms, endMs];
}

export interface CalDavFreeBusyQuery {
  /** Calendar collection URL (e.g. `https://caldav.fastmail.com/dav/calendars/user/me@fastmail.com/Default/`). */
  caldavUrl: string;
  username: string;
  password: string;
  timeMinIso: string;
  timeMaxIso: string;
  /** Zone for floating times and all-day dates. Default `UTC`. */
  defaultTimeZone?: string;
  fetchImpl?: typeof fetch;
  hostPolicy?: MailHostPolicy;
  /** DNS resolver used for the rebinding check. Inject for offline tests. */
  resolveHost?: HostAddressResolver;
  timeoutMs?: number;
}

const MAX_CALDAV_RANGE_MS = 370 * 86_400_000;
const MAX_CALDAV_RESPONSE_CHARS = 10 * 1024 * 1024;

/** Sends a CalDAV `REPORT calendar-query` and returns merged busy windows. */
export async function queryFreeBusy(q: CalDavFreeBusyQuery): Promise<CalendarBusyInterval[]> {
  const url = assertSafeCalDavUrl(q.caldavUrl, q.hostPolicy);
  assertNoCrlf(q.username ?? '', 'CalDAV username');
  assertNoCrlf(q.password ?? '', 'CalDAV password');
  if (!q.username || !q.password) throw new MailPolicyError('MISSING_CALDAV_CREDENTIALS', 'CalDAV username and password are required');
  if (q.username.includes(':')) throw new MailPolicyError('INVALID_CALDAV_USERNAME', 'CalDAV username must not contain ":"');
  const minMs = Date.parse(q.timeMinIso);
  const maxMs = Date.parse(q.timeMaxIso);
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs) || maxMs <= minMs || maxMs - minMs > MAX_CALDAV_RANGE_MS) {
    throw new MailPolicyError('INVALID_TIME_RANGE', 'CalDAV free-busy range must be valid, ascending and at most 370 days');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  await assertHostResolvesPublic(host, q.resolveHost);

  const fetchImpl = q.fetchImpl ?? fetch;
  const res = await fetchImpl(url.toString(), {
    method: 'REPORT',
    headers: {
      authorization: `Basic ${Buffer.from(`${q.username}:${q.password}`, 'utf8').toString('base64')}`,
      depth: '1',
      'content-type': 'application/xml; charset=utf-8',
      accept: 'application/xml, text/xml',
    },
    body: buildCalDavCalendarQuery(q.timeMinIso, q.timeMaxIso),
    redirect: 'error',
    signal: AbortSignal.timeout(q.timeoutMs ?? 20_000),
  });
  if (res.status === 401 || res.status === 403) {
    throw new MailPolicyError('CALDAV_AUTH_FAILED', `CalDAV server refused credentials (${res.status})`);
  }
  if (res.status !== 207 && res.status !== 200) {
    throw new MailPolicyError('CALDAV_REPORT_FAILED', `CalDAV REPORT failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
  const body = await res.text();
  if (body.length > MAX_CALDAV_RESPONSE_CHARS) {
    throw new MailPolicyError('CALDAV_RESPONSE_TOO_LARGE', 'CalDAV REPORT response exceeded the size limit');
  }
  return parseIcsBusyWindows(extractCalendarData(body), {
    timeMinIso: q.timeMinIso,
    timeMaxIso: q.timeMaxIso,
    ...(q.defaultTimeZone ? { defaultTimeZone: q.defaultTimeZone } : {}),
  });
}

/** CalDAV free-busy source for booking availability. Mirrors `ExternalCalendarAdapter.fetchFreeBusy`. */
export class CalDavCalendarAdapter {
  readonly provider = 'caldav' as const;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly resolveHost: HostAddressResolver | undefined;
  private readonly hostPolicy: MailHostPolicy | undefined;

  constructor(
    private readonly creds?: Pick<ImapSmtpCalDavCredentials, 'caldavUrl' | 'username' | 'password'>,
    opts: { fetch?: typeof fetch; resolveHost?: HostAddressResolver; hostPolicy?: MailHostPolicy } = {},
  ) {
    this.fetchImpl = opts.fetch;
    this.resolveHost = opts.resolveHost;
    this.hostPolicy = opts.hostPolicy;
  }

  queryFreeBusy(q: CalDavFreeBusyQuery): Promise<CalendarBusyInterval[]> {
    return queryFreeBusy({
      ...q,
      fetchImpl: q.fetchImpl ?? this.fetchImpl,
      resolveHost: q.resolveHost ?? this.resolveHost,
      hostPolicy: q.hostPolicy ?? this.hostPolicy,
    });
  }

  fetchFreeBusy(opts: { timeMin: string; timeMax: string; timezone?: string }): Promise<CalendarBusyInterval[]> {
    if (!this.creds?.caldavUrl) {
      throw new MailPolicyError('MISSING_CALDAV_URL', 'CalDAV free-busy requires a caldavUrl in the mailbox credentials');
    }
    return this.queryFreeBusy({
      caldavUrl: this.creds.caldavUrl,
      username: this.creds.username,
      password: this.creds.password,
      timeMinIso: opts.timeMin,
      timeMaxIso: opts.timeMax,
      ...(opts.timezone ? { defaultTimeZone: opts.timezone } : {}),
    });
  }
}
