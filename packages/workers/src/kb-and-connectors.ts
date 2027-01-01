import { createHash } from 'node:crypto';
import https from 'node:https';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { CrmDomainError, type ActorContext } from '@archwayai/crm-db';
import { assertSafeMailHost, createSafeLookup } from '@archwayai/crm-mail';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const shorten = (value: unknown, max: number): string => {
  const s = typeof value === 'string' ? value.trim() : '';
  return s.length > max ? `${s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : s;
};

const byteLength = (value: string): number => Buffer.byteLength(value);

/** Cuts at a byte limit without splitting a character. */
function truncateUtf8(value: string, maxBytes: number): string {
  if (byteLength(value) <= maxBytes) return value;
  // `stream: true` drops a multi-byte character cut in half by the limit.
  return new TextDecoder().decode(Buffer.from(value).subarray(0, Math.max(0, maxBytes)), { stream: true });
}

// ---------------------------------------------------------------------------
// Outbound MCP client
// ---------------------------------------------------------------------------

export interface ExternalMcpTool {
  name: string;
  description: string;
  /** True only when the server says so. Anything else is treated as a write. */
  readOnlyHint: boolean;
  inputSchema: Record<string, unknown>;
}

export interface ExternalMcpOptions {
  /** Replaces the default transport, which also validates the DNS answer each socket connects to. */
  fetchImpl?: typeof fetch;
  /** The resolved credential, sent as a bearer token. Never stored and never repeated in errors. */
  bearerToken?: string;
  /** One deadline for the whole call, including the handshake and the body read. */
  timeoutMs?: number;
  maxBytes?: number;
}

/** Matches `ActionLedgerPort.verifyWarrant` in crm-mcp. */
export type WarrantVerifier = (
  warrantToken: string,
  expectedAction: string,
) => Promise<{ valid: boolean; actionId: string; reason?: string }>;

export interface InvokeExternalMcpToolOptions extends ExternalMcpOptions {
  /** From the stored discovery. Leave it out for an unknown tool, which then counts as a write. */
  readOnlyHint?: boolean;
  /** The connector's `allow_writes`. */
  allowWrites?: boolean;
  warrantToken?: string;
  /** Required for writes. A token that nobody verified proves nothing. */
  verifyWarrant?: WarrantVerifier;
}

export interface ExternalMcpToolResult {
  content: unknown[];
  structuredContent: unknown;
  /** The tool ran and reported a failure. */
  isError: boolean;
  /** For a write, the Action Ledger action the caller must now complete. */
  warrantActionId: string | null;
}

const MCP_VERSION = '2026-07-28';
/** The last revision that opens with a handshake and may use a session. */
const MCP_HANDSHAKE_VERSION = '2025-11-25';
const MCP_CLIENT = { name: 'archway-crm', version: '2.7.0' };
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 1_048_576;
const MAX_TOOL_PAGES = 20;
const MAX_TOOLS = 500;

/** Allows only `https:` addresses on the public internet. The transport checks what the name resolves to. */
export function assertPublicConnectorUrl(rawUrl: string): URL {
  const unsafe = (message: string) => new CrmDomainError(422, 'UNSAFE_CONNECTOR_URL', message);
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw unsafe('Connector address is not a valid URL');
  }
  if (url.protocol !== 'https:') throw unsafe('Connector address must use https');
  if (url.username || url.password) throw unsafe('Connector address must not contain credentials');
  try {
    assertSafeMailHost(url.hostname, url.port ? Number(url.port) : 443, { allowCustomPort: true });
  } catch {
    throw unsafe(`Connector host '${url.hostname}' is not a public address`);
  }
  return url;
}

/**
 * `fetch` resolves DNS again after a host check, which a rebinding name can exploit. This transport validates
 * the answer the socket uses, never follows redirects, and never reuses a socket.
 */
const guardedHttpsFetch: typeof fetch = (input, init) =>
  new Promise<Response>((resolve, reject) => {
    const req = https.request(
      String(input),
      {
        method: init?.method ?? 'GET',
        agent: false,
        lookup: createSafeLookup(),
        signal: init?.signal ?? undefined,
        headers: { ...(init?.headers as Record<string, string>), 'accept-encoding': 'identity' },
      },
      (res) => {
        try {
          const headers = new Headers();
          for (const name of ['content-type', 'mcp-session-id']) {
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
    req.end(typeof init?.body === 'string' ? init.body : undefined);
  });

/** Why a server did not answer. `refused` means it did not run the request, so asking again is safe. */
class McpFailure extends Error {
  constructor(
    readonly code: 'timeout' | 'network' | 'http' | 'rpc' | 'bad_response' | 'too_large',
    message: string,
    readonly refused = false,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Settles with the deadline even when the transport ignores the signal, then drops the connection. */
async function withDeadline<T>(timeoutMs: number | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = Math.min(MAX_TIMEOUT_MS, Math.max(1, timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new McpFailure('timeout', `No answer within ${limit} ms`)), limit);
  });
  try {
    return await Promise.race([run(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

type RpcMessage = { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };

/** A stream can carry other messages, so `id` picks the answer. A JSON body is the answer, and errors may lack an id. */
function parseRpc(text: string, id?: number): RpcMessage | null {
  try {
    const message: unknown = JSON.parse(text);
    if (!isObject(message) || (id !== undefined && message.id !== id)) return null;
    return 'result' in message || 'error' in message ? message : null;
  } catch {
    return null;
  }
}

/** Reads a JSON body, or an event stream up to the answer. A server may keep the stream open after it. */
async function readRpc(res: Response, id: number, maxBytes: number): Promise<RpcMessage | null> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const isStream = /^\s*text\/event-stream/i.test(res.headers.get('content-type') ?? '');
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  const fromEvent = (event: string) => {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5));
    return parseRpc(data.join('\n'), id);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new McpFailure('too_large', `The answer is larger than ${maxBytes} bytes`);
      text += decoder.decode(value, { stream: true });
      if (!isStream) continue;
      const events = text.split(/\r?\n\r?\n/);
      text = events.pop() ?? '';
      for (const event of events) {
        const message = fromEvent(event);
        if (message) return message;
      }
    }
    return isStream ? fromEvent(text) : parseRpc(text);
  } finally {
    reader.cancel().catch(() => {});
  }
}

interface McpEndpoint {
  url: string;
  fetchImpl: typeof fetch;
  bearerToken?: string;
  headers?: Record<string, string>;
  maxBytes: number;
}

type McpRequest = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;

/**
 * Speaks the current stateless revision first. Older servers refuse a request that arrives before
 * `initialize`, and then this opens a session and asks again.
 */
function connectMcp(endpoint: McpEndpoint, signal: AbortSignal): McpRequest {
  let nextId = 1;
  let session: { version: string; id: string | null } | null = null;
  const redact = (text: string) => (endpoint.bearerToken ? text.replaceAll(endpoint.bearerToken, '[redacted]') : text);

  const post = async (method: string, params: Record<string, unknown>, notification = false) => {
    const id = nextId++;
    const version = session?.version ?? (method === 'initialize' ? MCP_HANDSHAKE_VERSION : MCP_VERSION);
    const stateless = version === MCP_VERSION;
    const toolName = typeof params.name === 'string' ? params.name : null;
    const body = {
      jsonrpc: '2.0',
      ...(notification ? {} : { id }),
      method,
      params: stateless
        ? {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': version,
              'io.modelcontextprotocol/clientInfo': MCP_CLIENT,
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          }
        : params,
    };
    const res = await endpoint
      .fetchImpl(endpoint.url, {
        method: 'POST',
        redirect: 'manual',
        signal,
        headers: {
          ...endpoint.headers,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'user-agent': `${MCP_CLIENT.name}/${MCP_CLIENT.version}`,
          'mcp-protocol-version': version,
          ...(stateless ? { 'mcp-method': method } : {}),
          ...(stateless && toolName ? { 'mcp-name': toolName } : {}),
          ...(session?.id ? { 'mcp-session-id': session.id } : {}),
          ...(endpoint.bearerToken ? { authorization: `Bearer ${endpoint.bearerToken}` } : {}),
        },
        body: JSON.stringify(body),
      })
      .catch((err: unknown) => {
        // The system error names the address that was tried, which may be internal.
        throw new McpFailure('network', `Could not connect (${String((err as { code?: unknown } | null)?.code ?? 'network error')})`);
      });
    if (notification) {
      res.body?.cancel().catch(() => {});
      return { res, message: null };
    }
    const message = await readRpc(res, id, endpoint.maxBytes);
    if (message?.error) {
      const reason = redact(shorten(message.error.message, 300)) || 'no reason given';
      // Wording proves nothing for a tool call: "session expired" can come from a tool that already ran.
      const refused =
        res.status === 400 || (method !== 'tools/call' && /initiali[sz]|session|protocol.?version/i.test(reason));
      throw new McpFailure('rpc', `The server answered with an error: ${reason}`, refused, res.status);
    }
    if (!res.ok) {
      throw new McpFailure('http', `The server answered with HTTP ${res.status}`, [400, 404].includes(res.status), res.status);
    }
    if (!isObject(message?.result)) throw new McpFailure('bad_response', 'The server did not send a valid MCP answer');
    return { res, message: message.result };
  };

  const request: McpRequest = async (method, params) => (await post(method, params)).message ?? {};
  return async (method, params) => {
    try {
      return await request(method, params);
    } catch (refusal) {
      if (session || !(refusal instanceof McpFailure) || !refusal.refused) throw refusal;
      try {
        const hello = await post('initialize', {
          protocolVersion: MCP_HANDSHAKE_VERSION,
          capabilities: {},
          clientInfo: MCP_CLIENT,
        });
        const agreed = hello.message?.protocolVersion;
        if (typeof agreed !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(agreed)) throw refusal;
        const sessionId = hello.res.headers.get('mcp-session-id');
        session = { version: agreed, id: sessionId && /^[\x21-\x7e]{1,512}$/.test(sessionId) ? sessionId : null };
        await post('notifications/initialized', {}, true);
      } catch {
        // The handshake was a guess, so the first answer explains the problem better.
        throw refusal;
      }
      return request(method, params);
    }
  };
}

function toConnectorError(err: unknown, hint = ''): unknown {
  if (!(err instanceof McpFailure)) return err;
  if (err.code === 'timeout') return new CrmDomainError(504, 'CONNECTOR_TIMEOUT', `Connector: ${err.message}.${hint}`);
  if (err.status === 401 || err.status === 403) {
    return new CrmDomainError(502, 'CONNECTOR_AUTH_FAILED', 'Connector: the server refused the credential.');
  }
  return new CrmDomainError(502, 'CONNECTOR_FAILED', `Connector: ${err.message}.${err.code === 'rpc' ? '' : hint}`, {
    reason: err.code,
  });
}

function externalEndpoint(url: URL, opts: ExternalMcpOptions): McpEndpoint {
  return {
    url: url.toString(),
    fetchImpl: opts.fetchImpl ?? guardedHttpsFetch,
    bearerToken: opts.bearerToken || undefined,
    maxBytes: opts.maxBytes ?? DEFAULT_MAX_BYTES,
  };
}

function normalizeTool(raw: unknown): ExternalMcpTool | null {
  if (!isObject(raw) || typeof raw.name !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(raw.name)) return null;
  const hints = isObject(raw.annotations) ? raw.annotations : {};
  return {
    name: raw.name,
    description: shorten(raw.description, 2000),
    readOnlyHint: hints.readOnlyHint === true && hints.destructiveHint !== true,
    inputSchema: isObject(raw.inputSchema) ? raw.inputSchema : {},
  };
}

/** Asks a public MCP server for its tools. Tools without a usable name are left out. */
export async function discoverExternalMcpTools(endpointUrl: string, opts: ExternalMcpOptions = {}): Promise<ExternalMcpTool[]> {
  const url = assertPublicConnectorUrl(endpointUrl);
  try {
    return await withDeadline(opts.timeoutMs, async (signal) => {
      const request = connectMcp(externalEndpoint(url, opts), signal);
      const tools = new Map<string, ExternalMcpTool>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
        const result = await request('tools/list', cursor ? { cursor } : {});
        if (!Array.isArray(result.tools)) throw new McpFailure('bad_response', 'The server did not send a list of tools');
        for (const raw of result.tools) {
          const tool = normalizeTool(raw);
          if (tool && !tools.has(tool.name) && tools.size < MAX_TOOLS) tools.set(tool.name, tool);
        }
        const next = result.nextCursor;
        if (typeof next !== 'string' || !next || next === cursor) break;
        cursor = next;
      }
      return [...tools.values()];
    });
  } catch (err) {
    throw toConnectorError(err);
  }
}

async function requireWarrant(toolName: string, opts: InvokeExternalMcpToolOptions): Promise<string> {
  if (opts.allowWrites !== true) {
    throw new CrmDomainError(403, 'CONNECTOR_WRITES_DISABLED', `This connector does not allow writes, and '${toolName}' can write`);
  }
  const token = opts.warrantToken?.trim();
  if (!token) throw new CrmDomainError(403, 'WARRANT_REQUIRED', `'${toolName}' can write, so it needs an approved warrant`);
  if (!opts.verifyWarrant) {
    throw new CrmDomainError(403, 'WARRANT_UNVERIFIED', `The warrant for '${toolName}' cannot be verified without an Action Ledger`);
  }
  const verdict = await opts.verifyWarrant(token, `crm.connector.${toolName}`);
  if (!verdict.valid || !verdict.actionId) {
    throw new CrmDomainError(403, 'WARRANT_INVALID', `The warrant for '${toolName}' is not valid`);
  }
  return verdict.actionId;
}

/** Calls one tool. A tool that is not known to be read-only needs `allowWrites` and a verified warrant. */
export async function invokeExternalMcpTool(
  endpointUrl: string,
  toolName: string,
  args: Record<string, unknown>,
  opts: InvokeExternalMcpToolOptions = {},
): Promise<ExternalMcpToolResult> {
  const url = assertPublicConnectorUrl(endpointUrl);
  if (typeof toolName !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(toolName)) {
    throw new CrmDomainError(422, 'INVALID_CONNECTOR_TOOL', 'Tool name is not valid');
  }
  const isWrite = opts.readOnlyHint !== true;
  const warrantActionId = isWrite ? await requireWarrant(toolName, opts) : null;
  try {
    return await withDeadline(opts.timeoutMs, async (signal) => {
      const result = await connectMcp(externalEndpoint(url, opts), signal)('tools/call', { name: toolName, arguments: args ?? {} });
      if (!Array.isArray(result.content) && result.structuredContent === undefined) {
        throw new McpFailure('bad_response', 'The tool did not return a result');
      }
      return {
        content: Array.isArray(result.content) ? result.content : [],
        structuredContent: result.structuredContent ?? null,
        isError: result.isError === true,
        warrantActionId,
      };
    });
  } catch (err) {
    throw toConnectorError(err, isWrite ? ' The tool may still have run, so check before trying again.' : '');
  }
}

// ---------------------------------------------------------------------------
// Knowledge bridge
// ---------------------------------------------------------------------------

export type KbMode = 'archway_kb' | 'standalone';
/** `stale` means archway-kb could not be reached and the answer came from the CRM's own files. */
export type KbAvailability = 'ok' | 'stale' | 'unavailable';

/** The Action Ledger's reasons for declining an action. */
export const KB_DECLINE_CODES = [
  'missing_business_rule',
  'wrong_judgment',
  'wrong_tone_or_creative',
  'bad_or_stale_data',
  'timing_only',
] as const;
export type KbDeclineCode = (typeof KB_DECLINE_CODES)[number];

export interface KbHit {
  ref: string;
  title: string;
  snippet: string;
  score: number | null;
}

export interface KbSearchOptions {
  /** 1 to 15. Defaults to 8. */
  limit?: number;
  /** Active policy (`law`), raw captures (`evidence`), or both. Only archway-kb tells them apart. */
  intent?: 'law' | 'evidence' | 'both';
  as_of?: string;
  domain?: string;
}

export interface KbSearchResult {
  /** Where the hits came from. */
  mode: KbMode;
  hits: KbHit[];
  availability: KbAvailability;
}

export interface KbContextOptions extends KbSearchOptions {
  /** archway-kb builds its packet around one record. Without it, the packet comes from a search. */
  entity?: { slug: string; id: string };
  subject_ref?: string;
  task_kind?: string;
  /** Always less than 32 KiB. */
  maxBytes?: number;
}

export interface KbContextPacket {
  mode: KbMode;
  availability: KbAvailability;
  markdown: string;
  bytes: number;
  truncated: boolean;
  sources: Array<{ ref: string; title: string; excerpt: string }>;
  /** `@skill:` names in the query that matched no file. */
  missing_skills: string[];
}

export interface KbProposalInput {
  /** What should change: an archway-kb ref or a virtual path. */
  target_ref: string;
  rationale: string;
  decline_code?: KbDeclineCode;
  proposed_markdown?: string;
}

export interface KbProposalResult {
  mode: KbMode;
  status: 'proposed' | 'draft_saved';
  ref: string | null;
  url: string | null;
}

/** `CrmV23Repository.searchFilesystem`, `readFilesystemFile`, and `putFilesystemFile` fit these three. */
export type StandaloneSearch = (
  ctx: ActorContext,
  query: string,
  opts: { limit: number },
) => Promise<Array<{ path: string; title: string; snippet?: string | null; tldr?: string | null; score?: number | null }>>;
export type StandaloneRead = (
  ctx: ActorContext,
  path: string,
) => Promise<{ path: string; title: string; content_markdown: string } | null>;
export type StandalonePropose = (
  ctx: ActorContext,
  draft: { path: string; title: string; tldr: string; content_markdown: string; frontmatter: Record<string, unknown> },
) => Promise<unknown>;

export interface ArchwayKbBridgeConfig {
  /** The archway-kb MCP endpoint. An operator sets it, so it may be on a private network. */
  kbUrl?: string;
  kbToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  standaloneSearch?: StandaloneSearch;
  standaloneRead?: StandaloneRead;
  standalonePropose?: StandalonePropose;
}

const MAX_PACKET_BYTES = 32 * 1024 - 1;
const MAX_SECTION_BYTES = 12 * 1024;
const MAX_KB_HITS = 15;
const DEFAULT_KB_HITS = 8;
const MAX_QUERY = 1000;
const MAX_INVOKED_SKILLS = 4;
const DEFAULT_KB_TIMEOUT_MS = 5_000;
const SKILL_RE = /@skill:([a-z0-9][a-z0-9_-]{0,63})/gi;
/** Drafts are somebody's suggestion, not knowledge. */
const DRAFT_PATH_RE = /^knowledge\/user\/proposals\//;

const firstText = (source: Record<string, unknown>, keys: string[]): string => {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
};

function parseKbHit(raw: unknown): KbHit | null {
  if (!isObject(raw)) return null;
  const ref = firstText(raw, ['ref', 'uri', 'path', 'id']);
  if (!ref) return null;
  return {
    ref,
    title: firstText(raw, ['title', 'breadcrumb', 'name']) || ref,
    snippet: shorten(firstText(raw, ['snippet', 'body_text', 'text', 'excerpt', 'tldr', 'summary']), 2000),
    score: typeof raw.score === 'number' && Number.isFinite(raw.score) ? raw.score : null,
  };
}

/** Collects sections until the byte limit, and says when it had to leave something out. */
class PacketBuilder {
  markdown = '';
  truncated = false;
  readonly sources: KbContextPacket['sources'] = [];

  constructor(private readonly maxBytes: number) {}

  add(ref: string, title: string, body: string): void {
    if (this.sources.some((source) => source.ref === ref)) return;
    const head = `${this.markdown ? '\n\n' : ''}## ${title.replace(/\s+/g, ' ')}\nSource: ${ref}\n\n`;
    const room = Math.min(MAX_SECTION_BYTES, this.maxBytes - byteLength(this.markdown) - byteLength(head));
    const text = truncateUtf8(body.trim(), room);
    if (text !== body.trim()) this.truncated = true;
    if (!text) return;
    this.markdown += head + text;
    this.sources.push({ ref, title, excerpt: shorten(text, 400) });
  }
}

/** Reads and proposes knowledge through archway-kb when it is configured, and the CRM's own files when it is not. */
export class ArchwayKbBridge {
  readonly mode: KbMode;

  constructor(private readonly config: ArchwayKbBridgeConfig = {}) {
    this.mode = config.kbUrl?.trim() ? 'archway_kb' : 'standalone';
    if (this.mode === 'archway_kb' && !/^https?:$/.test(new URL(config.kbUrl!.trim()).protocol)) {
      throw new Error('kbUrl must be an http or https URL');
    }
  }

  /** Never throws. When archway-kb does not answer, the CRM's own files do, marked `stale`. */
  async search(ctx: ActorContext, query: string, opts: KbSearchOptions = {}): Promise<KbSearchResult> {
    const text = shorten(query, MAX_QUERY);
    if (!text) return { mode: this.mode, hits: [], availability: 'ok' };
    const limit = Math.min(MAX_KB_HITS, Math.max(1, Math.trunc(opts.limit ?? DEFAULT_KB_HITS) || DEFAULT_KB_HITS));

    if (this.mode === 'archway_kb') {
      try {
        const payload = await this.callKb(ctx, 'kb_search', {
          query: text,
          limit,
          ...(opts.intent ? { intent: opts.intent } : {}),
          ...(opts.as_of ? { as_of: opts.as_of } : {}),
          ...(opts.domain ? { domain: opts.domain } : {}),
        });
        const list = payload.hits ?? payload.results ?? payload.items;
        if (!Array.isArray(list)) throw new McpFailure('bad_response', 'kb_search did not return hits');
        const hits = list.map(parseKbHit).filter((hit) => hit !== null).slice(0, limit);
        return { mode: 'archway_kb', hits, availability: payload.availability === 'stale' ? 'stale' : 'ok' };
      } catch {
        // The CRM's own files answer below.
      }
    }

    const hits = await this.searchFiles(ctx, text, limit);
    if (!hits) return { mode: this.mode, hits: [], availability: 'unavailable' };
    return { mode: 'standalone', hits, availability: this.mode === 'standalone' ? 'ok' : 'stale' };
  }

  /**
   * Builds the background for a prompt, always under 32 KiB. Skills named with `@skill:<slug>` come first and
   * are read from the CRM in both modes. Never throws.
   */
  async getContextPacket(ctx: ActorContext, query: string, opts: KbContextOptions = {}): Promise<KbContextPacket> {
    const packet = new PacketBuilder(Math.min(MAX_PACKET_BYTES, Math.max(1, Math.trunc(opts.maxBytes ?? MAX_PACKET_BYTES))));
    const slugs = [...new Set([...query.matchAll(SKILL_RE)].map((match) => match[1]!.toLowerCase()))].slice(0, MAX_INVOKED_SKILLS);
    const missing: string[] = [];
    for (const slug of slugs) {
      const skill = await this.readSkill(ctx, slug);
      if (skill) packet.add(skill.path, skill.title, skill.content_markdown);
      else missing.push(slug);
    }

    const background = await this.addBackground(ctx, query.replace(SKILL_RE, ' ').trim(), opts, packet);
    return {
      ...background,
      markdown: packet.markdown,
      bytes: byteLength(packet.markdown),
      truncated: packet.truncated,
      sources: packet.sources,
      missing_skills: missing,
    };
  }

  /**
   * Suggests a change and never applies one. With archway-kb it opens a draft there, and a failure is thrown
   * rather than saved somewhere no reviewer would look. Without it, the draft goes to the actor's own files.
   */
  async proposeUpdate(ctx: ActorContext, input: KbProposalInput): Promise<KbProposalResult> {
    const target = shorten(input.target_ref, 500);
    const rationale = shorten(input.rationale, 4000);
    if (!target || !rationale) throw new CrmDomainError(422, 'INVALID_KB_PROPOSAL', 'target_ref and rationale are required');
    if (input.decline_code !== undefined && !KB_DECLINE_CODES.includes(input.decline_code)) {
      throw new CrmDomainError(422, 'INVALID_DECLINE_CODE', `decline_code must be one of ${KB_DECLINE_CODES.join(', ')}`);
    }
    const proposed = input.proposed_markdown?.trim();

    if (this.mode === 'archway_kb') {
      const payload = await this.callKb(ctx, 'kb_propose_update', {
        target_ref: target,
        rationale,
        ...(input.decline_code ? { decline_code: input.decline_code } : {}),
        ...(proposed ? { proposed_markdown: proposed } : {}),
        confirm: true,
      }).catch((err: unknown) => {
        const reason = err instanceof McpFailure ? err.message : 'unexpected error';
        throw new CrmDomainError(502, 'KB_PROPOSAL_FAILED', `archway-kb did not accept the proposal: ${reason}`);
      });
      return {
        mode: 'archway_kb',
        status: 'proposed',
        ref: firstText(payload, ['proposal_id', 'ref', 'id']) || null,
        url: firstText(payload, ['pr_url', 'url', 'approval_url']) || null,
      };
    }

    if (!this.config.standalonePropose) {
      throw new CrmDomainError(503, 'KB_UNAVAILABLE', 'No knowledge base is configured to receive proposals');
    }
    const slug = target.toLowerCase().replace(/\.[a-z]+$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(-60) || 'update';
    // The same proposal always gets the same name, so a retry does not leave a second draft.
    const digest = createHash('sha256').update(JSON.stringify([target, rationale, input.decline_code, proposed])).digest('hex');
    const path = `knowledge/user/proposals/${slug}-${digest.slice(0, 8)}.md`;
    const title = shorten(`Proposed update to ${target}`, 200);
    await this.config.standalonePropose(ctx, {
      path,
      title,
      tldr: shorten(rationale, 300),
      content_markdown: `# ${title}\n\n## Why\n\n${rationale}\n${proposed ? `\n## Proposed text\n\n${proposed}\n` : ''}`,
      frontmatter: { status: 'draft', target_ref: target, decline_code: input.decline_code ?? null, proposed_by: ctx.actorId },
    });
    return { mode: 'standalone', status: 'draft_saved', ref: path, url: null };
  }

  private async addBackground(
    ctx: ActorContext,
    query: string,
    opts: KbContextOptions,
    packet: PacketBuilder,
  ): Promise<Pick<KbContextPacket, 'mode' | 'availability'>> {
    if (this.mode === 'archway_kb' && opts.entity) {
      try {
        const payload = await this.callKb(ctx, 'kb_context', {
          entity_slug: opts.entity.slug,
          entity_id: opts.entity.id,
          ...(opts.subject_ref ? { subject_ref: opts.subject_ref } : {}),
          ...(opts.task_kind ? { task_kind: opts.task_kind } : {}),
        });
        const body = firstText(payload, ['markdown', 'context', 'text']) || JSON.stringify(payload, null, 2);
        packet.add(`kb_context:${opts.entity.slug}/${opts.entity.id}`, 'Knowledge base context', body);
        return { mode: 'archway_kb', availability: payload.availability === 'stale' ? 'stale' : 'ok' };
      } catch {
        // A search can still find something useful.
      }
    }
    const found = await this.search(ctx, query, opts);
    for (const hit of found.hits) {
      const file = found.mode === 'standalone' ? await this.readFile(ctx, hit.ref) : null;
      packet.add(hit.ref, hit.title, file?.content_markdown ?? hit.snippet);
    }
    return { mode: found.mode, availability: found.availability };
  }

  /** A person's own version of a skill wins over the team's, and the team's over the built-in one. */
  private async readSkill(ctx: ActorContext, slug: string) {
    for (const scope of ['user', 'workspace', 'system']) {
      const file = await this.readFile(ctx, `skills/${scope}/${slug}.md`);
      if (file) return file;
    }
    return null;
  }

  private async readFile(ctx: ActorContext, path: string) {
    try {
      return (await this.config.standaloneRead?.(ctx, path)) ?? null;
    } catch {
      return null;
    }
  }

  /** Null when there is no file store or it failed. */
  private async searchFiles(ctx: ActorContext, query: string, limit: number): Promise<KbHit[] | null> {
    if (!this.config.standaloneSearch) return null;
    try {
      const rows = await this.config.standaloneSearch(ctx, query, { limit });
      return rows
        .filter((row) => !DRAFT_PATH_RE.test(row.path))
        .slice(0, limit)
        .map((row) => ({ ref: row.path, title: row.title, snippet: row.snippet || row.tldr || '', score: row.score ?? null }));
    } catch {
      return null;
    }
  }

  /** Returns the tool's structured result, or the JSON or text it sent as content. */
  private async callKb(ctx: ActorContext, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    return withDeadline(this.config.timeoutMs ?? DEFAULT_KB_TIMEOUT_MS, async (signal) => {
      const request = connectMcp(
        {
          url: this.config.kbUrl!.trim(),
          fetchImpl: this.config.fetchImpl ?? fetch,
          bearerToken: this.config.kbToken,
          headers: { 'x-archway-org-id': ctx.orgId },
          maxBytes: DEFAULT_MAX_BYTES,
        },
        signal,
      );
      const result = await request('tools/call', { name: tool, arguments: args });
      const text = Array.isArray(result.content)
        ? result.content.map((part) => (isObject(part) && typeof part.text === 'string' ? part.text : '')).join('\n')
        : '';
      if (result.isError === true) throw new McpFailure('rpc', shorten(text, 300) || `${tool} failed`);
      if (isObject(result.structuredContent)) return result.structuredContent;
      try {
        const parsed: unknown = JSON.parse(text);
        if (isObject(parsed)) return parsed;
        if (Array.isArray(parsed)) return { hits: parsed };
      } catch {
        // Plain text.
      }
      return text ? { text } : result;
    });
  }
}

// ---------------------------------------------------------------------------
// Exclusion classifier
// ---------------------------------------------------------------------------

export interface ExclusionItem {
  sourceKind: string;
  subject: string;
  senderEmail?: string | null;
  snippet?: string | null;
  /** Mail your own team sent is never a cold pitch, an advert, or noise. */
  direction?: 'inbound' | 'outbound';
}

/** The shape stored in `crm_capture_policies.exclusion_categories_json`. */
export interface ExclusionRule {
  slug: string;
  name: string;
  description?: string | null;
  applies_to?: string[];
  enabled?: boolean;
  keywords?: string[];
}

export interface ExclusionVerdict {
  excluded: boolean;
  category_slug: string | null;
  category_name: string | null;
  /** What matched, in words a user can check. */
  reason: string | null;
}

interface MessageText {
  subject: string;
  /** Subject and snippet, without quoted replies. */
  text: string;
  sender: string;
  isEmail: boolean;
  isReply: boolean;
}

const found = (text: string, pattern: RegExp): string | null => pattern.exec(text)?.[0].trim() ?? null;
const allFound = (text: string, patterns: RegExp[]): string[] => patterns.flatMap((pattern) => found(text, pattern) ?? []);

/** Things only a seller says. */
const PITCH_RES = [
  /\bhelp(?:s|ed|ing)?\s+(?:\w+[\s-]){0,3}(?:companies|businesses|teams|brands|agencies|founders|clients|stores|startups|leaders)\b/,
  /\b(?:companies|businesses|teams|brands|stores) like yours\b/,
  /\b(?:increase|boost|double|triple|10x|skyrocket|grow|scale|supercharge)\s+(?:your|their)\s+(?:\w+\s)?(?:revenue|sales|leads?|pipeline|traffic|roi|conversions?|rankings?|business)\b/,
  /\b(?:our|an?|top) (?:seo|marketing|design|development|lead[ -]gen\w*|staffing|recruiting|outsourcing) (?:agency|services?|team|experts?|company)\b/,
  /\b(?:seo|link[ -]building|lead generation|guest post\w*|backlinks?) (?:services?|packages?|opportunit\w+|audit)\b/,
  /\bfree (?:audit|consultation|proposal|strategy (?:call|session))\b/,
  /\b(?:guaranteed|proven) (?:results|leads|roi|meetings)\b/,
];
/** Common in pitches, and in honest mail from buyers. They never count alone. */
const OPENER_RES = [
  /\b(?:quick|brief) (?:question|call|chat|intro)\b/,
  /\b(?:10|15|20|30)[ -]?min(?:ute)?s?\b/,
  /\b(?:came across|stumbled up?on|noticed|checked out) your (?:\w+ )?(?:website|site|company|profile|linkedin|store)\b/,
  /\b(?:following up on|bumping|circling back|floating) (?:my|this)\b/,
  /\bright person\b/,
  /\b(?:worth a|open to a|up for a) (?:quick |brief )?(?:chat|call|look|conversation)\b/,
  /\bwould you be (?:open|interested)\b/,
];
const BULK_FOOTER_RE =
  /\bunsubscribe\b|\bmanage (?:your )?(?:email )?preferences\b|\bview (?:this email )?in (?:your )?browser\b|\breceiving this (?:e-?mail|message) because\b/;
const PROMO_RES = [
  /\b\d{1,2}% off\b/,
  /\b(?:flash|clearance|black friday|cyber monday|holiday|summer|winter|spring|fall) sale\b/,
  /\blimited[ -]time (?:offer|deal|only)\b/,
  /\b(?:promo|coupon|discount) code\b/,
  /\b(?:shop now|buy now|sale ends|ends (?:tonight|soon)|free shipping)\b/,
  /\b(?:newsletter|weekly digest|monthly roundup)\b/,
];
const BULK_SENDER_RE = /^(?:news(?:letters?)?|marketing|promo(?:tion)?s?|offers?|deals|campaigns?|digest|updates?)[@.+_-]/;
const ONLINE_EVENT_RE = /\b(?:webinar|masterclass|virtual (?:summit|event|conference|workshop)|online (?:event|workshop|summit))\b/;
const VENUE_EVENT_RE = /\b(?:conference|summit|expo|trade ?show|workshop|meetup)\b/;
const EVENT_SIGNUP_RE =
  /\b(?:register (?:now|today|here|free|for)|registration is open|save (?:your|a) (?:seat|spot)|reserve your (?:seat|spot)|early[ -]bird|secure your (?:seat|spot|ticket)|get your (?:free )?(?:ticket|pass))\b/;
const EVENT_INVITE_RE = /\b(?:join us|you(?:'re| are) invited|last chance|sign up|rsvp|free|live|on[ -]demand|upcoming)\b/;
const PERSONAL_RES = [
  /^(?:personal|private)\b(?=\s*(?:[:|–—-]|$|appointment|errand|time|matter))/,
  /\b(?:doctor|dr|dentist|dental|medical|paediatrician|pediatrician|therapist|therapy|physio\w*|optometrist|vet)(?:'s)? (?:appointment|appt|visit|check-?up)\b/,
  /\b(?:school|daycare|nursery) (?:pick-?up|drop-?off|run|play|recital)\b|\bparent[ -]teacher\b/,
  /\bpick(?:ing)? up (?:the |my )?(?:kids|children|son|daughter)\b/,
  /\b(?:mom|mum|dad|wife|husband|son|daughter|kid|family)(?:'s)? (?:birthday|dinner|recital|vacation|holiday|wedding|graduation|time)\b/,
  /\b(?:birthday (?:party|dinner)|baby shower|date night|haircut|funeral)\b/,
];
const AUTO_SUBJECT_RE =
  /^(?:automatic reply|auto(?:matic)?[ -]?(?:reply|response)|out of (?:the )?office|undeliver(?:able|ed)|delivery (?:status notification|has failed)|mail delivery|returned mail|failure notice)\b/;
const AUTO_NOTICE_RE =
  /\b(?:reset your password|password reset|(?:verification|security|sign-?in|login|one-time) (?:code|passcode)|new (?:sign-?in|login)|(?:confirm|verify) your (?:email|account)|(?:build|pipeline|deploy(?:ment)?|workflow run) (?:failed|passed|succeeded))\b/;
const MACHINE_SENDER_RE = /(?:^|[._+-])(?:no[._-]?reply|do[._-]?not[._-]?reply|mailer-daemon|postmaster|bounces?)(?=$|[._+=@-])/;

const BUILT_IN_DETECTORS: Record<string, (message: MessageText) => string | null> = {
  cold_sales_pitches({ text, isReply }) {
    const pitches = allFound(text, PITCH_RES);
    const signals = [...pitches, ...allFound(text, OPENER_RES)];
    // Some pitches fake a "Re:", but most replies are real.
    return pitches.length > 0 && signals.length >= (isReply ? 3 : 2) ? signals.slice(0, 3).join(', ') : null;
  },
  mass_advertising({ text, sender, isReply }) {
    // A customer's reply can quote the unsubscribe footer of your own campaign.
    if (isReply) return null;
    const promos = allFound(text, PROMO_RES);
    if (promos.length >= (BULK_SENDER_RE.test(sender) ? 1 : 2)) return promos.join(', ');
    return found(text, BULK_FOOTER_RE);
  },
  promotional_events({ text, isReply }) {
    if (isReply) return null;
    const online = found(text, ONLINE_EVENT_RE);
    const signup = found(text, EVENT_SIGNUP_RE);
    if (online && (signup ?? found(text, EVENT_INVITE_RE))) return online;
    return signup && found(text, VENUE_EVENT_RE);
  },
  /** The subject only. People mention family in the body of ordinary business mail. */
  personal: ({ subject }) => allFound(subject, PERSONAL_RES)[0] ?? null,
  automated_noise({ subject, text, sender, isEmail }) {
    // A calendar invitation from a no-reply address is still a meeting.
    const machine = isEmail ? found(sender.split('@')[0] ?? '', MACHINE_SENDER_RE) : null;
    return found(subject, AUTO_SUBJECT_RE) ?? found(text, AUTO_NOTICE_RE) ?? (machine && `sent by ${sender}`);
  },
};
const INBOUND_ONLY = new Set(['cold_sales_pitches', 'mass_advertising', 'promotional_events', 'automated_noise']);

const DESCRIPTION_STOP_WORDS = new Set(
  ('a about all also an and any anything are as at be being by can do e-mail email emails exclude excluded for from has ' +
    'have hide i ignore in including into is it items its kind like mail me meeting meetings message messages my not of on ' +
    'or other our people related regarding send sending sent should skip some someone something such that the their them ' +
    'they things this to type us was we were what when where which who with you your').split(' '),
);

/** Rough on purpose: "candidate", "candidates", "recruiter", and "recruiting" only have to meet their own kind. */
const stem = (word: string): string =>
  word.length > 4 ? word.replace(/(?:ings?|ments?|ers?|ies|es|ed|e|s|y)$/, '') : word.replace(/(?<=^(?!new).{3})s$/, '');
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Matches keywords as whole phrases, then the description by how many of its meaningful words appear. */
function matchCustomRule(rule: ExclusionRule, { text, sender }: MessageText): string | null {
  const haystack = `${text}\n${sender}`;
  for (const raw of rule.keywords ?? []) {
    const keyword = raw.trim().toLowerCase();
    if (!keyword) continue;
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Only a letter or digit at the edge needs a word boundary: "@acme.com" must match "jo@acme.com".
    const before = /^[\p{L}\p{N}]/u.test(keyword) ? '(?<![\\p{L}\\p{N}])' : '';
    const after = /[\p{L}\p{N}]$/u.test(keyword) ? '(?![\\p{L}\\p{N}])' : '';
    if (new RegExp(`${before}${escaped}${after}`, 'u').test(haystack)) return keyword;
  }
  if (Object.hasOwn(BUILT_IN_DETECTORS, rule.slug)) return null;
  // "Invoices, except from Acme": what follows the exception must not count as a match.
  const wanted = (rule.description ?? '').split(/\b(?:except|unless|but not|excluding|other than)\b/i)[0] ?? '';
  const terms = [...new Set(wordsOf(`${rule.name} ${wanted}`).filter((word) => word.length > 2 && !DESCRIPTION_STOP_WORDS.has(word)).map(stem))];
  const present = new Set(wordsOf(text).map(stem));
  const hits = terms.filter((term) => present.has(term));
  return hits.length > 0 && hits.length >= Math.min(2, terms.length) ? hits.slice(0, 3).join(', ') : null;
}

/**
 * Decides whether an activity stays out of the CRM. The first matching category wins. A wrongly hidden customer
 * costs more than a stray advert, so weak signals never exclude anything alone.
 */
export function evaluateExclusionCategories(item: ExclusionItem, categories: readonly ExclusionRule[]): ExclusionVerdict {
  const plain = (value: string | null | undefined) => (value ?? '').toLowerCase().replace(/[‘’]/g, "'").slice(0, 20_000);
  const rawSubject = plain(item.subject).trim();
  const subject = rawSubject.replace(/^(?:(?:re|fwd?|aw|sv|antw)\s*:\s*)+/, '');
  const body = plain(item.snippet)
    .split(/^[ \t]*on .{4,200} wrote:|^-{2,}[ \t]*original message/m)[0]!
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n');
  const message: MessageText = {
    subject,
    text: `${subject}\n${body}`,
    sender: plain(item.senderEmail).trim(),
    isEmail: item.sourceKind === 'email',
    isReply: /^(?:re|aw|sv|antw)\s*:/.test(rawSubject),
  };
  for (const rule of categories) {
    if (rule.enabled === false || (rule.applies_to && !rule.applies_to.includes(item.sourceKind))) continue;
    if (item.direction === 'outbound' && INBOUND_ONLY.has(rule.slug)) continue;
    const detect = Object.hasOwn(BUILT_IN_DETECTORS, rule.slug) ? BUILT_IN_DETECTORS[rule.slug] : undefined;
    const reason = detect?.(message) ?? matchCustomRule(rule, message);
    if (reason) return { excluded: true, category_slug: rule.slug, category_name: rule.name, reason };
  }
  return { excluded: false, category_slug: null, category_name: null, reason: null };
}
