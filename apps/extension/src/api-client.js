/**
 * Pure ES module API client for Archway CRM Browser Extension.
 * Zero external dependencies; uses standard Fetch API.
 */

import { buildClipperPayload, defaultOriginBucketForSourceKind } from './extractors.js';

export const DEFAULT_BASE_URL = 'https://api.crm.archwayai.com';

export class ArchwayApiError extends Error {
  constructor(message, { status = 0, code = 'API_ERROR', details = undefined, url = undefined } = {}) {
    super(message);
    this.name = 'ArchwayApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.url = url;
  }
}

function normalizeBaseUrl(baseUrl) {
  const raw = typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : DEFAULT_BASE_URL;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ArchwayApiError(`Invalid API baseUrl: ${raw}`, { status: 0, code: 'INVALID_CONFIG' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ArchwayApiError(`Unsupported protocol for API baseUrl: ${parsed.protocol}`, {
      status: 0,
      code: 'INVALID_CONFIG',
    });
  }
  return parsed.toString().replace(/\/+$/, '');
}

const SAVE_TOOL = 'crm_clip_upsert';
const NOTE_TOOL = 'crm_log_activity';

function refusalMessage(code, tool) {
  if (code === 'TOOL_NOT_ALLOWED') return `This key does not name ${tool}.`;
  if (code === 'SHADOW_MODE_ONLY') return 'This key is in shadow mode, which cannot save.';
  return null;
}

function badResponse() {
  return new ArchwayApiError('The reply was not the expected MCP result. Check the API base URL.', {
    code: 'BAD_RESPONSE',
  });
}

/** True when a request may have reached the server and changed something. */
function outcomeUnknown(err) {
  return err.status >= 500 || ['TIMEOUT', 'NETWORK_ERROR', 'BAD_RESPONSE'].includes(err.code);
}

// The server checks the whole clip before it writes, and reports what it does
// not accept as a JSON list.
function refusedFields(message) {
  try {
    return JSON.parse(message)
      .map((issue) => `${issue.path.join(' ').replaceAll('_', ' ')} (${issue.message})`)
      .join(', ');
  } catch {
    return '';
  }
}

function explainSaveFailure(err, clip) {
  const refused = err.code === 'TOOL_ERROR' && refusedFields(err.message);
  if (refused) {
    err.code = 'INVALID_REQUEST';
    err.message = `Nothing was saved. The CRM did not accept ${refused}.`;
  } else if (outcomeUnknown(err)) {
    err.saveUnconfirmed = true;
    err.message = `This may have been saved. Check in the CRM before saving again. ${err.message}`;
  } else if (refusalMessage(err.code, SAVE_TOOL)) {
    err.message = `${err.message} Nothing was saved.`;
  } else if (err.code !== 'MCP_ERROR' && err.status === 200 && ((clip.company && clip.person) || clip.note)) {
    err.saveUnconfirmed = true;
    err.message = `Part of this may have been saved. Check before saving again. ${err.message}`;
  }
  return err;
}

/** Sent fields that the returned records do not hold. */
function fieldsNotStored(clip, saved) {
  const { company, person, source_url, source_kind, note } = clip;
  const records = [saved.company, saved.person];
  const held = (key, value) => records.some((r) => r?.custom_fields?.[key] === value);
  const missing = [];
  if (company?.domain && !saved.company.domain_norm) missing.push('company domain');
  if (company?.industry && saved.company.industry !== company.industry) missing.push('company industry');
  if (company?.linkedin_url && saved.company.custom_fields?.linkedin_url !== company.linkedin_url) {
    missing.push('company LinkedIn URL');
  }
  if (person?.linkedin_url && saved.person.custom_fields?.linkedin_url !== person.linkedin_url) {
    missing.push('contact LinkedIn URL');
  }
  if (!held('source_url', source_url)) missing.push('page address');
  if (!held('source_kind', source_kind)) missing.push('source type');
  if (note && !saved.note?.id) missing.push('note');
  return missing;
}

/** Stored names that differ from the clipped ones. A clip never renames a record. */
function namesKept({ company, person }, saved) {
  const kept = [];
  if (company && saved.company.name !== company.name) kept.push(saved.company.name);
  if (person) {
    const differs = ['first_name', 'last_name'].some(
      (part) => person[part] && saved.person[part]?.toLowerCase() !== person[part].toLowerCase(),
    );
    if (differs) kept.push([saved.person.first_name, saved.person.last_name].filter(Boolean).join(' '));
  }
  return kept.filter(Boolean);
}

/** Turns an `upsertClip` result into the banner text shown after a save. */
export function describeClipResult({ person, company, notStored, keptNames, noDomain, origin_bucket, origin_locked, router }) {
  const lanePart = router?.motion_lane
    ? `Lane ${String(router.motion_lane).replaceAll('_', ' ')} (${router.total_score == null ? 'score unknown' : router.total_score + '/100'}${router.promoted ? ', PROMOTED' : ''})`
    : '';
  const originPart = origin_bucket
    ? `Source · ${String(origin_bucket).replaceAll('_', ' ')}${origin_locked ? ' (locked)' : ''}`
    : '';
  const summaryBits = [person && ([person.first_name, person.last_name].filter(Boolean).join(' ') || person.email || 'Contact'), company && (company.name || 'Company'), lanePart, originPart].filter(Boolean);
  const lines = [`${summaryBits.join(' • ')}.`];
  if (noDomain) lines.push('No domain was stored.');
  if (keptNames.length > 0) lines.push(`The CRM kept the name it had: ${keptNames.join(', ')}.`);
  if (notStored.length > 0) lines.push(`Not stored: ${notStored.join(', ')}.`);
  return {
    complete: notStored.length === 0,
    title: 'Saved to Archway CRM',
    detail: lines.join(' '),
  };
}

export class ArchwayCrmExtensionClient {
  constructor(options = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.bearerToken = typeof options.bearerToken === 'string' ? options.bearerToken.trim() : '';
    this.orgId = typeof options.orgId === 'string' ? options.orgId.trim() : '';
    this.timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : 15000;
    this._fetch = typeof options.fetch === 'function' ? options.fetch : (...args) => globalThis.fetch(...args);
  }

  buildHeaders({ hasBody = false, idempotencyKey = undefined } = {}) {
    const headers = {
      Accept: 'application/json',
      'x-archway-channel': 'browser_extension',
    };
    if (hasBody) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.bearerToken) {
      headers.Authorization = `Bearer ${this.bearerToken}`;
    }
    if (this.orgId) {
      headers['x-archway-org-id'] = this.orgId;
    }
    if (typeof idempotencyKey === 'string' && idempotencyKey.trim()) {
      headers['Idempotency-Key'] = idempotencyKey.trim();
    }
    return headers;
  }

  async request(method, path, { body = undefined, idempotencyKey = undefined } = {}) {
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const hasBody = body !== undefined;
    const headers = this.buildHeaders({ hasBody, idempotencyKey });

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;

    let response;
    try {
      response = await this._fetch(url, {
        method,
        headers,
        ...(hasBody ? { body: JSON.stringify(body) } : {}),
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch (err) {
      const isAbort = err && err.name === 'AbortError';
      throw new ArchwayApiError(
        isAbort ? `Request timed out after ${this.timeoutMs}ms` : (err?.message || 'Network request failed'),
        {
          status: 0,
          code: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
          url,
        },
      );
    } finally {
      if (timer) clearTimeout(timer);
    }

    const contentType = typeof response.headers?.get === 'function'
      ? (response.headers.get('content-type') || '')
      : '';

    let data = null;
    try {
      if (typeof response.json === 'function' && (contentType.includes('application/json') || !contentType)) {
        data = await response.json();
      } else if (typeof response.text === 'function') {
        const text = await response.text();
        data = text ? JSON.parse(text) : null;
      }
    } catch {
      data = null;
    }

    if (!response.ok) {
      const errObj = data && typeof data === 'object' ? (data.error ?? data) : null;
      const code = (typeof errObj?.code === 'string' && errObj.code) || `HTTP_${response.status}`;
      const message =
        (typeof errObj?.message === 'string' && errObj.message) ||
        response.statusText ||
        `Archway CRM API error (HTTP ${response.status})`;
      throw new ArchwayApiError(message, {
        status: response.status,
        code,
        details: errObj?.details ?? data,
        url,
      });
    }

    return data ?? { ok: true };
  }

  /**
   * Calls one MCP tool and returns its structured result. Writes go through MCP
   * because a key that names its tools cannot write over REST.
   */
  async callTool(name, args) {
    const reply = await this.request('POST', '/v1/mcp', {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    if (reply.error) {
      throw new ArchwayApiError(reply.error.message || 'MCP request failed', { status: 200, code: 'MCP_ERROR' });
    }
    const result = reply.result;
    if (result?.isError) {
      let failure = {};
      try {
        failure = JSON.parse(result.content[0].text);
      } catch {
        failure = { message: result.content?.[0]?.text };
      }
      const code = failure.code || 'TOOL_ERROR';
      throw new ArchwayApiError(refusalMessage(code, name) ?? (failure.message || `${name} failed`), {
        status: 200,
        code,
        details: failure.details,
      });
    }
    if (!result?.structuredContent) throw badResponse();
    return result.structuredContent;
  }

  /**
   * Finds existing person and company records by email, domain, or free text.
   */
  async lookupDuplicate({ email = '', domain = '', query = '' } = {}) {
    const clean = (value) => (typeof value === 'string' ? value.trim() : '');
    const term = clean(email).toLowerCase() || clean(domain).toLowerCase() || clean(query);
    const found = term
      ? await this.callTool('crm_hybrid_search', {
          query: term.slice(0, 500),
          object_slugs: ['person', 'company'],
          limit: 10,
        })
      : { hits: [] };
    const matches = Array.isArray(found.hits) ? found.hits : [];
    return {
      ok: true,
      found: matches.length > 0,
      person: matches.find((m) => m.object_slug === 'person') ?? null,
      company: matches.find((m) => m.object_slug === 'company') ?? null,
      matches,
      relationship_score: null,
    };
  }

  /**
   * Saves a clipped person, company and note in one call. Throws when the
   * records were not confirmed saved. A save is never retried.
   */
  async upsertClip(payload) {
    const originFallback = `${new URL(this.baseUrl).origin}/`;
    const clip = buildClipperPayload(payload, { fallbackSourceUrl: originFallback });
    if (!clip.person && !clip.company) {
      throw new ArchwayApiError('Nothing to save. Add a person name or email, or a company name.', {
        code: 'INVALID_REQUEST',
      });
    }

    let saved;
    try {
      saved = await this.callTool(SAVE_TOOL, clip);
      if ((clip.person && !saved.person?.id) || (clip.company && !saved.company?.id)) throw badResponse();
    } catch (err) {
      throw explainSaveFailure(err, clip);
    }

    return {
      person: saved.person ?? null,
      company: saved.company ?? null,
      notStored: fieldsNotStored(clip, saved),
      keptNames: namesKept(clip, saved),
      noDomain: Boolean(clip.company) && !clip.company.domain,
      ...(saved.origin_bucket !== undefined ? { origin_bucket: saved.origin_bucket } : {}),
      ...(saved.origin_locked !== undefined ? { origin_locked: saved.origin_locked } : {}),
      ...(saved.router !== undefined ? { router: saved.router } : {}),
    };
  }

  /**
   * Routes a captured contact/company through the middle-out GTM Router (`POST /v1/gtm/capture`),
   * locking immutable `origin_bucket` and evaluating dynamic HIGH / MID / LOW motion lanes.
   */
  async captureToRouter(payload, { idempotencyKey = undefined } = {}) {
    const originFallback = `${new URL(this.baseUrl).origin}/`;
    const strict = buildClipperPayload(payload, { fallbackSourceUrl: originFallback });
    const originBucket = strict.origin_bucket ?? defaultOriginBucketForSourceKind(strict.source_kind);
    const body = {
      origin_bucket: originBucket,
      event_type: `extension_${strict.source_kind}`,
      source_url: strict.source_url,
      ...(strict.person ? { person: strict.person } : {}),
      ...(strict.company ? { company: strict.company } : {}),
      ...(strict.note ? { note: strict.note } : {}),
      auto_enrich: strict.auto_enrich,
    };
    return this.request('POST', '/v1/gtm/capture', {
      body,
      idempotencyKey,
    });
  }

  /**
   * Queries the grounded Ask & Act revenue assistant.
   */
  async askQuick(question, context = {}) {
    const trimmed = typeof question === 'string' ? question.trim() : '';
    if (!trimmed) {
      throw new ArchwayApiError('Question must be a non-empty string', {
        status: 422,
        code: 'INVALID_REQUEST',
      });
    }

    const routeContext = context.route_context ?? context.routeContext ?? 'browser_extension_sidepanel';
    const recordObjectSlug = context.record_object_slug ?? context.recordObjectSlug;
    const recordId = context.record_id ?? context.recordId;

    const args = {
      question: trimmed.slice(0, 4000),
      route_context: String(routeContext).slice(0, 200),
    };
    if (recordObjectSlug) args.record_object_slug = recordObjectSlug;
    if (recordId) args.record_id = recordId;

    return this.callTool('crm_ask_revenue_agent', args);
  }

  /**
   * Logs a CRM note activity against a specific record (`createActivityRequestSchema`).
   */
  async logNote(objectSlug, recordId, summary, bodyText = '') {
    const slug = typeof objectSlug === 'string' ? objectSlug.trim() : '';
    const id = typeof recordId === 'string' ? recordId.trim() : '';
    const cleanSummary = typeof summary === 'string' ? summary.trim() : '';
    const cleanBody = typeof bodyText === 'string' ? bodyText.trim() : '';

    if (!slug || !id || !cleanSummary) {
      throw new ArchwayApiError('objectSlug, recordId, and summary are required to log a note', {
        status: 422,
        code: 'INVALID_REQUEST',
      });
    }

    const body = {
      object_slug: slug,
      record_id: id,
      kind: 'note',
      summary: cleanSummary.slice(0, 300),
      visibility_level: 'workspace',
    };
    if (cleanBody) {
      body.body_text = cleanBody.slice(0, 16000);
    }

    const logged = await this.callTool(NOTE_TOOL, body);
    if (!logged.activity?.id) throw badResponse();
    return logged;
  }

  /**
   * Fetches compact Record 360 context for the sidepanel mini-card.
   */
  async getRecord360(objectSlug, recordId, { compact = true } = {}) {
    const slug = encodeURIComponent(String(objectSlug ?? '').trim());
    const id = encodeURIComponent(String(recordId ?? '').trim());
    if (!slug || !id) {
      throw new ArchwayApiError('objectSlug and recordId are required', {
        status: 422,
        code: 'INVALID_REQUEST',
      });
    }
    return this.request('GET', `/v1/objects/${slug}/records/${id}/360?compact=${compact ? '1' : '0'}`);
  }

  /**
   * Fetches relationship intelligence score for a person or company record.
   * Returns null if not yet computed (404).
   */
  async getRelationshipScore(objectSlug, recordId) {
    const slug = encodeURIComponent(String(objectSlug ?? '').trim());
    const id = encodeURIComponent(String(recordId ?? '').trim());
    if (!slug || !id) return null;
    try {
      const res = await this.request('GET', `/v1/objects/${slug}/records/${id}/relationship`);
      return res?.relationship ?? res?.score_row ?? res ?? null;
    } catch (err) {
      if (err instanceof ArchwayApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }
}
