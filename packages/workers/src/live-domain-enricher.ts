import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { assertHostResolvesPublic, assertSafeMailHost, createSafeLookup } from '@archwayai/crm-mail';

export type LiveEmailProvider =
  | 'Google Workspace'
  | 'Microsoft 365'
  | 'Fastmail'
  | 'Proton Mail'
  | 'Zoho Mail'
  | 'Custom MX';

export interface LiveDomainSignals {
  domain: string;
  /** Final URL whose HTML was parsed. Null when no page was read. */
  fetched_url: string | null;
  title: string | null;
  description: string | null;
  icon_url: string | null;
  organization_name: string | null;
  employee_count_hint: string | null;
  social_urls: string[];
  email_provider: LiveEmailProvider | null;
  tech_stack: string[];
  /** Machine-readable `code` or `code:detail` strings. Never contain resolved IP addresses. */
  warnings: string[];
}

export type HtmlDomainMetadata = Pick<
  LiveDomainSignals,
  'title' | 'description' | 'icon_url' | 'organization_name' | 'employee_count_hint' | 'social_urls' | 'tech_stack'
>;

export interface MxRecordLike {
  exchange: string;
  priority: number;
}

export interface InspectLiveDomainOptions {
  /** Replaces the default transport, which also validates the DNS answer each socket connects to. */
  fetchImpl?: typeof fetch;
  resolveMx?: (domain: string) => Promise<MxRecordLike[]>;
  resolveTxt?: (domain: string) => Promise<string[][]>;
  assertPublicHost?: (host: string) => Promise<void>;
  /** One deadline shared by host checks, DNS, every redirect hop and the body read. */
  timeoutMs?: number;
  maxBytes?: number;
}

const MAX_TEXT = 300;
const MAX_TAG = 8_192;
const MAX_SOCIAL_URLS = 12;
const MAX_REDIRECTS = 2;
const DEFAULT_TIMEOUT_MS = 4_000;
const DEFAULT_MAX_BYTES = 131_072;

// ---------------------------------------------------------------------------
// Text and URL helpers
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  eacute: 'é',
};

/** Decodes in one pass, so `&amp;lt;` becomes `&lt;` and not `<`. */
function decodeEntities(value: string): string {
  return value.replace(/&(?:#x([0-9a-f]{1,8})|#(\d{1,8})|([a-z]{2,8}));/gi, (whole, hex, dec, name) => {
    if (name) return NAMED_ENTITIES[String(name).toLowerCase()] ?? whole;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
    return valid ? String.fromCodePoint(code) : '';
  });
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = decodeEntities(value)
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  if (text.length <= MAX_TEXT) return text || null;
  // Drop a surrogate pair cut in half by the cap.
  return text.slice(0, MAX_TEXT).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

const hostMatches = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

function parseHttpsUrl(raw: unknown, baseUrl?: string): URL | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(decodeEntities(raw).trim(), baseUrl);
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

/** A truncated URL is a broken URL, so an over-long one is dropped. */
function publicAssetUrl(raw: unknown, baseUrl: string): string | null {
  const url = parseHttpsUrl(raw, baseUrl);
  if (!url || url.href.length > MAX_TEXT) return null;
  try {
    assertSafeMailHost(url.hostname, Number(url.port || 443));
    return url.href;
  } catch {
    return null;
  }
}

/** Profile paths only: share buttons, tweet intents and embedded videos do not identify the company. */
const SOCIAL_PROFILES: Array<{ domain: string; path: RegExp }> = [
  { domain: 'linkedin.com', path: /^\/(?:company|in|school|showcase)\/[^/]+/i },
  { domain: 'x.com', path: /^\/(?!(?:intent|share|home|search|hashtag|i)(?:\/|$))\w+/i },
  { domain: 'twitter.com', path: /^\/(?!(?:intent|share|home|search|hashtag|i)(?:\/|$))\w+/i },
  { domain: 'github.com', path: /^\/[\w-]+/ },
  { domain: 'youtube.com', path: /^\/(?:@[^/]+|(?:channel|c|user)\/[^/]+)/i },
];

function socialProfileUrl(raw: unknown): string | null {
  const url = parseHttpsUrl(raw);
  if (!url || url.port) return null;
  const known = SOCIAL_PROFILES.some((s) => hostMatches(url.hostname, s.domain) && s.path.test(url.pathname));
  const href = `https://${url.hostname}${url.pathname.replace(/\/+$/, '')}`;
  return known && href.length <= MAX_TEXT ? href : null;
}

function dedupeSocialUrls(candidates: unknown[]): string[] {
  const byProfile = new Map<string, string>();
  for (const candidate of candidates) {
    const href = socialProfileUrl(candidate);
    if (!href) continue;
    const key = href
      .toLowerCase()
      .replace(/^https:\/\/(?:www|m|mobile)\./, 'https://')
      .replace('https://twitter.com/', 'https://x.com/');
    if (!byProfile.has(key)) byProfile.set(key, href);
  }
  return [...byProfile.values()].slice(0, MAX_SOCIAL_URLS);
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

interface HtmlTag {
  name: string;
  attrs: Record<string, string>;
  /** Raw content of `title`, `script` and `style`; empty for every other tag. */
  text: string;
}

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of source.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    attrs[m[1]!.toLowerCase()] ??= m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

/** Index of the `>` that closes a tag, ignoring quoted ones; -1 when the tag is unclosed or absurdly long. */
function findTagEnd(html: string, from: number): number {
  let quote = '';
  const limit = Math.min(html.length, from + MAX_TAG);
  for (let i = from; i < limit; i += 1) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return i;
  }
  return -1;
}

/** Forward-only scan: hostile markup costs linear time, and truncated markup ends the scan. */
function* scanTags(html: string): Generator<HtmlTag> {
  // ASCII-only lowering keeps every index aligned with `html`.
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  const nameRe = /[a-z][a-z0-9]*/y;
  let pos = 0;
  while ((pos = lower.indexOf('<', pos)) !== -1) {
    if (lower.startsWith('<!--', pos)) {
      const end = lower.indexOf('-->', pos + 4);
      if (end === -1) return;
      pos = end + 3;
      continue;
    }
    nameRe.lastIndex = pos + 1;
    const name = nameRe.exec(lower)?.[0];
    if (!name) {
      pos += 1;
      continue;
    }
    const attrStart = pos + 1 + name.length;
    const end = findTagEnd(html, attrStart);
    if (end === -1) {
      pos = attrStart + MAX_TAG;
      continue;
    }
    pos = end + 1;
    let text = '';
    if (name === 'title' || name === 'script' || name === 'style') {
      const close = lower.indexOf(`</${name}`, pos);
      if (close === -1) return;
      text = html.slice(pos, close);
      pos = close + name.length + 2;
    }
    yield { name, attrs: parseAttributes(html.slice(attrStart, end)), text };
  }
}

type Json = Record<string, unknown>;

const ORGANIZATION_TYPE = /^(?:https?:\/\/schema\.org\/)?(?:Organization|Corporation|LocalBusiness)$/;

function findOrganizations(node: unknown, depth = 0): Json[] {
  if (depth > 4 || node === null || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap((item) => findOrganizations(item, depth + 1));
  const item = node as Json;
  const types = Array.isArray(item['@type']) ? item['@type'] : [item['@type']];
  const self = types.some((t) => typeof t === 'string' && ORGANIZATION_TYPE.test(t)) ? [item] : [];
  return [...self, ...findOrganizations(item['@graph'], depth + 1)];
}

function employeeCountHint(value: unknown): string | null {
  const scalar = (v: unknown): string | null =>
    typeof v === 'number' && Number.isFinite(v) ? String(v) : cleanText(v);
  if (value === null || typeof value !== 'object') return scalar(value);
  const { value: exact, minValue, maxValue } = value as Json;
  const [min, max] = [scalar(minValue), scalar(maxValue)];
  return scalar(exact) ?? (min && max ? `${min}-${max}` : min ? `${min}+` : max ? `up to ${max}` : null);
}

function parseOrganizations(jsonLdBlocks: string[]): Json[] {
  return jsonLdBlocks.flatMap((block) => {
    try {
      return findOrganizations(JSON.parse(block));
    } catch {
      return [];
    }
  });
}

/** Asset hosts and generated markup only, so copy that merely mentions a vendor does not count. */
const HTML_TECH_MARKERS: Array<[string, RegExp]> = [
  ['Shopify', /cdn\.shopify\.com|\/cdn\/shop\/|shopify\.theme\b/i],
  ['Cloudflare', /\/cdn-cgi\/|static\.cloudflareinsights\.com/i],
  ['Stripe', /js\.stripe\.com/i],
  ['HubSpot', /js(?:-[a-z0-9]+)?\.(?:hs-scripts\.com|hs-analytics\.net|hsforms\.net)/i],
  ['Intercom', /widget\.intercom\.io|js\.intercomcdn\.com/i],
  ['Next.js', /\/_next\/static\/|id=["']?__NEXT_DATA__/i],
  ['Webflow', /\bdata-wf-(?:site|page)=|assets\.website-files\.com/i],
];

export function parseHtmlDomainMetadata(html: string, baseUrl: string): HtmlDomainMetadata {
  const meta: Record<string, string> = {};
  const links: string[] = [];
  const jsonLd: string[] = [];
  let title: string | null = null;
  let icon: string | null = null;
  let touchIcon: string | null = null;
  let inBody = false;

  for (const { name, attrs, text } of scanTags(html)) {
    // An inline SVG `<title>` labels an icon, not the page.
    if (name === 'body' || name === 'svg') inBody = true;
    else if (name === 'title' && !inBody) title ??= cleanText(text);
    else if (name === 'meta') {
      const key = (attrs.name || attrs.property || '').toLowerCase();
      if (key && attrs.content) meta[key] ??= attrs.content;
    } else if (name === 'link') {
      const rel = (attrs.rel ?? '').toLowerCase().split(/\s+/);
      if (rel.includes('icon')) icon ??= publicAssetUrl(attrs.href, baseUrl);
      else if (rel.includes('apple-touch-icon')) touchIcon ??= publicAssetUrl(attrs.href, baseUrl);
    } else if (name === 'a' && attrs.href) links.push(attrs.href);
    else if (name === 'script' && (attrs.type ?? '').trim().toLowerCase() === 'application/ld+json') jsonLd.push(text);
  }

  const orgs = parseOrganizations(jsonLd);
  const firstOrgValue = (read: (org: Json) => string | null): string | null => {
    for (const org of orgs) {
      const value = read(org);
      if (value) return value;
    }
    return null;
  };

  return {
    title: title ?? cleanText(meta['og:title']),
    description:
      cleanText(meta.description) ??
      cleanText(meta['og:description']) ??
      firstOrgValue((org) => cleanText(org.description)),
    icon_url: icon ?? touchIcon ?? publicAssetUrl(meta['og:image'], baseUrl),
    organization_name: firstOrgValue((org) => cleanText(org.name)) ?? cleanText(meta['og:site_name']),
    employee_count_hint: firstOrgValue((org) => employeeCountHint(org.numberOfEmployees)),
    social_urls: dedupeSocialUrls([...orgs.flatMap((org) => org.sameAs), ...links]),
    tech_stack: HTML_TECH_MARKERS.filter(([, marker]) => marker.test(html)).map(([tech]) => tech),
  };
}

// ---------------------------------------------------------------------------
// DNS
// ---------------------------------------------------------------------------

const MX_PROVIDERS: Array<[LiveEmailProvider, string[]]> = [
  ['Google Workspace', ['google.com', 'googlemail.com']],
  ['Microsoft 365', ['mail.protection.outlook.com', 'mx.microsoft']],
  ['Fastmail', ['messagingengine.com']],
  ['Proton Mail', ['protonmail.ch']],
  ['Zoho Mail', ['zoho.com', 'zoho.eu', 'zoho.in', 'zoho.com.au', 'zoho.jp', 'zohocloud.ca', 'zohomail.com']],
];

const TXT_MARKERS: Array<[string, RegExp]> = [
  ['SPF', /^v=spf1(?:\s|$)/i],
  ['DMARC', /^v=DMARC1\s*(?:;|$)/i],
  ['Shopify', /^shopify-verification-code=|^v=spf1\s.*\binclude:shops\.shopify\.com\b/i],
  ['Stripe', /^stripe-verification=/i],
  ['HubSpot', /^hubspot-(?:developer|domain)-verification=|^v=spf1\s.*\binclude:[\w.-]{0,60}hubspotemail\.net\b/i],
  ['Google Site Verification', /^google-site-verification=/i],
  ['Microsoft 365 Verification', /^MS=/i],
];

export function fingerprintDnsStack(
  mxRecords: MxRecordLike[],
  txtRecords: string[][],
): Pick<LiveDomainSignals, 'email_provider' | 'tech_stack'> {
  // An empty exchange is a null MX (RFC 7505): the domain accepts no mail.
  const exchanges = [...mxRecords]
    .sort((a, b) => a.priority - b.priority)
    .map((mx) => mx.exchange.toLowerCase().replace(/\.$/, ''))
    .filter(Boolean);
  let provider: LiveEmailProvider | null = exchanges.length > 0 ? 'Custom MX' : null;
  for (const exchange of exchanges) {
    const known = MX_PROVIDERS.find(([, domains]) => domains.some((d) => hostMatches(exchange, d)));
    if (known) {
      provider = known[0];
      break;
    }
  }
  // Resolvers split long TXT values into chunks that join without a separator.
  const txt = txtRecords.map((chunks) => chunks.join('').trim());
  const stack = TXT_MARKERS.filter(([, marker]) => txt.some((t) => marker.test(t))).map(([tech]) => tech);
  if (exchanges.some((e) => hostMatches(e, 'mx.cloudflare.net'))) stack.push('Cloudflare');
  return { email_provider: provider, tech_stack: stack };
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

/**
 * `fetch` resolves DNS again after the host check, which a rebinding name can exploit. This
 * transport validates the answer the socket uses, and `agent: false` avoids pooled sockets.
 */
const guardedHttpsFetch: typeof fetch = (input, init) =>
  new Promise<Response>((resolve, reject) => {
    const req = https.get(
      String(input),
      {
        agent: false,
        lookup: createSafeLookup(),
        signal: init?.signal ?? undefined,
        headers: init?.headers as Record<string, string>,
      },
      (res) => {
        try {
          const encoding = res.headers['content-encoding'] ?? 'identity';
          if (encoding !== 'identity') throw new Error(`Unrequested content-encoding '${encoding}'`);
          const headers = new Headers();
          for (const name of ['location', 'content-type', 'server'] as const) {
            const value = res.headers[name];
            if (typeof value === 'string') headers.set(name, value);
          }
          const status = res.statusCode ?? 0;
          const bodiless = status === 204 || status === 205 || status === 304;
          if (bodiless) res.resume();
          const body = bodiless ? null : (Readable.toWeb(res) as NodeReadableStream as unknown as BodyInit);
          resolve(new Response(body, { status, headers }));
        } catch (err) {
          res.destroy();
          reject(err);
        }
      },
    );
    req.on('error', reject);
  });

class InspectionWarning extends Error {}

const errorCode = (err: unknown): string => String((err as { code?: unknown } | null)?.code ?? '');

/** Settles with the deadline even when the underlying call ignores the signal. */
function beforeDeadline<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new InspectionWarning('timeout'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(run)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function assertSafeDomainName(host: string): string {
  const safe = assertSafeMailHost(host, 443);
  if (net.isIP(safe)) throw new Error('IP literals are not business domains');
  return safe;
}

async function readCapped(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ html: string; warning: string | null }> {
  const reader = res.body?.getReader();
  if (!reader) return { html: '', warning: null };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let warning: string | null = null;
  try {
    while (size < maxBytes) {
      const { done, value } = await beforeDeadline(signal, () => reader.read());
      if (done) break;
      const chunk = value.subarray(0, maxBytes - size);
      chunks.push(chunk);
      size += chunk.byteLength;
    }
    if (size >= maxBytes) warning = 'body_truncated';
  } catch {
    // The head usually arrives first, so what was read is still worth parsing.
    warning = 'body_incomplete';
  }
  reader.cancel().catch(() => {});

  const charset = /charset=["']?([\w-]+)/i.exec(res.headers.get('content-type') ?? '')?.[1];
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset);
  } catch {
    decoder = new TextDecoder();
  }
  // `stream: true` drops a multi-byte character cut in half by the cap.
  return { html: decoder.decode(Buffer.concat(chunks), { stream: true }), warning };
}

function redirectTarget(location: string | null, current: string): URL {
  let url: URL;
  try {
    url = new URL(location ?? '', current);
  } catch {
    throw new InspectionWarning('blocked_redirect:invalid_location');
  }
  if (!location) throw new InspectionWarning('blocked_redirect:invalid_location');
  if (url.protocol !== 'https:') throw new InspectionWarning('blocked_redirect:not_https');
  if (url.username || url.password) throw new InspectionWarning('blocked_redirect:credentials');
  if (url.port) throw new InspectionWarning('blocked_redirect:port');
  return url;
}

interface FetchContext {
  signal: AbortSignal;
  maxBytes: number;
  fetchImpl: typeof fetch;
  assertPublicHost: (host: string) => Promise<void>;
  warnings: string[];
}

async function checkHost(ctx: FetchContext, hostname: string, blockedCode: string): Promise<void> {
  let host: string;
  try {
    host = assertSafeDomainName(hostname);
  } catch {
    throw new InspectionWarning(`${blockedCode}:unsafe_host`);
  }
  try {
    await beforeDeadline(ctx.signal, () => ctx.assertPublicHost(host));
  } catch (err) {
    if (err instanceof InspectionWarning) throw err;
    const unresolved = /^(?:ENOTFOUND|ENODATA|EAI_AGAIN|ESERVFAIL|ETIMEOUT)$/.test(errorCode(err));
    throw new InspectionWarning(unresolved ? 'host_unresolved' : `${blockedCode}:non_public_address`);
  }
}

async function fetchHomepage(
  ctx: FetchContext,
  host: string,
): Promise<{ url: string; metadata: HtmlDomainMetadata } | null> {
  let url = new URL(`https://${host}/`);
  await checkHost(ctx, url.hostname, 'blocked_host');

  for (let redirects = 0; ; redirects += 1) {
    const res = await beforeDeadline(ctx.signal, () =>
      ctx.fetchImpl(url.href, {
        redirect: 'manual',
        signal: ctx.signal,
        headers: {
          accept: 'text/html,application/xhtml+xml',
          'accept-encoding': 'identity',
          'user-agent': 'archway-crm-domain-enricher/2.0',
        },
      }),
    );

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      res.body?.cancel().catch(() => {});
      if (redirects >= MAX_REDIRECTS) throw new InspectionWarning('too_many_redirects');
      url = redirectTarget(res.headers.get('location'), url.href);
      await checkHost(ctx, url.hostname, 'blocked_redirect');
      continue;
    }

    // An error page's title ("Access denied") is not a fact about the company.
    const contentType = res.headers.get('content-type');
    if (!res.ok || (contentType && !/^\s*(?:text\/html|application\/xhtml\+xml)/i.test(contentType))) {
      res.body?.cancel().catch(() => {});
      throw new InspectionWarning(res.ok ? 'not_html' : `http_status:${res.status}`);
    }

    const { html, warning } = await readCapped(res, ctx.maxBytes, ctx.signal);
    if (warning) ctx.warnings.push(warning);
    if (!html) return null;
    if (!hostMatches(url.hostname, host) && !hostMatches(host, url.hostname)) {
      ctx.warnings.push(`redirected_to:${url.hostname}`);
    }
    const metadata = parseHtmlDomainMetadata(html, url.href);
    if (/^cloudflare$/i.test(res.headers.get('server') ?? '')) metadata.tech_stack.push('Cloudflare');
    // Query strings can carry session tokens.
    return { url: `${url.origin}${url.pathname}`, metadata };
  }
}

/** Never throws. Anything that could not be read is absent from the result and explained in `warnings`. */
export async function inspectLiveBusinessDomain(
  domain: string,
  opts: InspectLiveDomainOptions = {},
): Promise<LiveDomainSignals> {
  const warnings: string[] = [];
  const signals: LiveDomainSignals = {
    domain,
    fetched_url: null,
    title: null,
    description: null,
    icon_url: null,
    organization_name: null,
    employee_count_hint: null,
    social_urls: [],
    email_provider: null,
    tech_stack: [],
    warnings,
  };

  let host: string;
  try {
    host = assertSafeDomainName(domain);
  } catch {
    warnings.push('blocked_host:unsafe_host');
    return signals;
  }

  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  const lookup = <T>(label: string, run: () => Promise<T[]>): Promise<T[]> =>
    beforeDeadline(signal, run).catch((err) => {
      if (!/^(?:ENODATA|ENOTFOUND)$/.test(errorCode(err))) warnings.push(`dns_lookup_failed:${label}`);
      return [];
    });
  const resolveMx = opts.resolveMx ?? ((name: string) => dns.promises.resolveMx(name));
  const resolveTxt = opts.resolveTxt ?? ((name: string) => dns.promises.resolveTxt(name));

  try {
    const [page, mx, txt, dmarc] = await Promise.all([
      fetchHomepage(
        {
          signal,
          maxBytes: opts.maxBytes ?? DEFAULT_MAX_BYTES,
          fetchImpl: opts.fetchImpl ?? guardedHttpsFetch,
          assertPublicHost: opts.assertPublicHost ?? ((name) => assertHostResolvesPublic(name)),
          warnings,
        },
        host,
      ).catch((err) => {
        warnings.push(err instanceof InspectionWarning ? err.message : 'fetch_failed');
        return null;
      }),
      lookup('mx', () => resolveMx(host)),
      lookup('txt', () => resolveTxt(host)),
      lookup('dmarc', () => resolveTxt(`_dmarc.${host}`)),
    ]);
    const dnsStack = fingerprintDnsStack(mx, [...txt, ...dmarc]);
    return {
      ...signals,
      ...page?.metadata,
      fetched_url: page?.url ?? null,
      email_provider: dnsStack.email_provider,
      tech_stack: [...new Set([...(page?.metadata.tech_stack ?? []), ...dnsStack.tech_stack])],
    };
  } catch {
    warnings.push('inspection_failed');
    return signals;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
