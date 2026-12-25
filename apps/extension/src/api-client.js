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
   * Checks Archway CRM for existing person/company matches by email, domain, or free-text query.
   * Calls GET /v1/clipper/lookup and falls back to POST /v1/search/hybrid when /v1/clipper/lookup returns 404.
   */
  async lookupDuplicate({ email = '', domain = '', query = '' } = {}) {
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const cleanDomain = typeof domain === 'string' ? domain.trim().toLowerCase() : '';
    const cleanQuery = typeof query === 'string' ? query.trim() : '';

    if (!cleanEmail && !cleanDomain && !cleanQuery) {
      return {
        ok: true,
        found: false,
        person: null,
        company: null,
        matches: [],
        relationship_score: null,
      };
    }

    const params = new URLSearchParams();
    if (cleanEmail) params.set('email', cleanEmail);
    if (cleanDomain) params.set('domain', cleanDomain);
    if (cleanQuery) params.set('q', cleanQuery);

    try {
      const res = await this.request('GET', `/v1/clipper/lookup?${params.toString()}`);
      const matches = Array.isArray(res?.matches) ? res.matches : [];
      const person = res?.person ?? matches.find((m) => m.object_slug === 'person') ?? null;
      const company = res?.company ?? matches.find((m) => m.object_slug === 'company') ?? null;
      const found = typeof res?.found === 'boolean'
        ? res.found
        : Boolean(person || company || matches.length > 0);
      return {
        ok: true,
        found,
        person,
        company,
        matches,
        relationship_score: res?.relationship_score ?? null,
      };
    } catch (err) {
      if (!(err instanceof ArchwayApiError) || err.status !== 404) {
        throw err;
      }
      const fallbackQuery = cleanEmail || cleanDomain || cleanQuery;
      const searchRes = await this.request('POST', '/v1/search/hybrid', {
        body: {
          query: fallbackQuery,
          object_slugs: ['person', 'company'],
          limit: 10,
        },
      });
      const hits = Array.isArray(searchRes?.hits) ? searchRes.hits : [];
      const matches = hits.map((hit) => ({
        object_slug: hit.object_slug ?? hit.objectSlug ?? 'person',
        record_id: hit.record_id ?? hit.id,
        title: hit.title ?? hit.name ?? hit.primary_email_norm ?? hit.domain_norm ?? hit.id,
        subtitle: hit.subtitle ?? hit.primary_email_norm ?? hit.domain_norm ?? '',
        score: hit.score ?? null,
      }));
      const person = matches.find((m) => m.object_slug === 'person') ?? null;
      const company = matches.find((m) => m.object_slug === 'company') ?? null;
      return {
        ok: true,
        found: matches.length > 0,
        person,
        company,
        matches,
        relationship_score: null,
      };
    }
  }

  /**
   * Upserts a clipped person/company/note into Archway CRM using `clipperUpsertRequestSchema`.
   */
  async upsertClip(payload, { idempotencyKey = undefined } = {}) {
    const strictPayload = buildClipperPayload(payload);
    return this.request('POST', '/v1/clipper/upsert', {
      body: strictPayload,
      idempotencyKey,
    });
  }

  /**
   * Routes a captured contact/company through the middle-out GTM Router (`POST /v1/gtm/capture`),
   * locking immutable `origin_bucket` and evaluating dynamic HIGH / MID / LOW motion lanes.
   */
  async captureToRouter(payload, { idempotencyKey = undefined } = {}) {
    const strict = buildClipperPayload(payload);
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
   * Queries the grounded Ask & Act revenue assistant (`askRequestV24Schema`).
   */
  async askQuick(question, context = {}) {
    const trimmed = typeof question === 'string' ? question.trim() : '';
    if (!trimmed) {
      throw new ArchwayApiError('Question must be a non-empty string', {
        status: 422,
        code: 'INVALID_REQUEST',
      });
    }

    const threadId = context.thread_id ?? context.threadId;
    const routeContext = context.route_context ?? context.routeContext ?? 'browser_extension_sidepanel';
    const recordObjectSlug = context.record_object_slug ?? context.recordObjectSlug;
    const recordId = context.record_id ?? context.recordId;

    const body = {
      question: trimmed.slice(0, 4000),
      route_context: String(routeContext).slice(0, 200),
      enable_tools: context.enable_tools ?? context.enableTools ?? true,
      stream: false,
    };
    if (threadId) body.thread_id = threadId;
    if (recordObjectSlug) body.record_object_slug = recordObjectSlug;
    if (recordId) body.record_id = recordId;

    return this.request('POST', '/v1/agent/ask', { body });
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

    return this.request('POST', '/v1/activities', { body });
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
      const res = await this.request('GET', `/v1/relationships/${slug}/${id}`);
      return res?.relationship ?? res?.score_row ?? res ?? null;
    } catch (err) {
      if (err instanceof ArchwayApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }
}
