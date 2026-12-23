export type CrmAiProviderKind =
  | 'neon_ai_gateway'
  | 'openai_compatible'
  | 'gemini'
  | 'anthropic'
  | 'deterministic';

export interface CrmAiJsonRequest {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface CrmAiJsonResponse {
  provider: Exclude<CrmAiProviderKind, 'deterministic'>;
  model: string;
  json: Record<string, unknown>;
  latencyMs: number;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
}

export interface CrmAiExecutionMeta {
  provider: CrmAiProviderKind;
  model: string;
  usedLlm: boolean;
  latencyMs?: number;
  fallbackReason?: string;
}

export interface CrmAiClient {
  readonly provider: CrmAiProviderKind;
  readonly model: string;
  readonly configured: boolean;
  completeJson(req: CrmAiJsonRequest): Promise<CrmAiJsonResponse>;
}

export interface HttpCrmAiClientConfig {
  provider: Exclude<CrmAiProviderKind, 'deterministic'>;
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/**
 * Extracts a JSON object from raw LLM text, tolerating optional markdown code fences
 * or brief leading/trailing text while rejecting malformed payloads.
 */
export function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1]! : trimmed).trim();

  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to balanced-brace slice
  }

  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const sliced = candidate.slice(start, end + 1);
    const parsed = JSON.parse(sliced) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  }
  throw new Error('LLM response did not contain a valid JSON object');
}

/**
 * Zero-dependency universal LLM / AI Gateway client supporting:
 *   - Neon AI Gateway (`NEON_AI_GATEWAY_BASE_URL` + `NEON_AI_GATEWAY_TOKEN` -> `/v1/chat/completions`)
 *   - Any OpenAI-compatible AI Gateway / OpenAI / LiteLLM / OpenRouter (`/chat/completions`)
 *   - Google Gemini native REST (`x-goog-api-key` + `responseMimeType: application/json`)
 *   - Anthropic native Messages API (`x-api-key` + `anthropic-version: 2023-06-01`)
 */
export class HttpCrmAiClient implements CrmAiClient {
  readonly provider: Exclude<CrmAiProviderKind, 'deterministic'>;
  readonly model: string;
  readonly configured = true;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(cfg: HttpCrmAiClientConfig) {
    this.provider = cfg.provider;
    this.apiKey = cfg.apiKey;
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    this.model = cfg.model;
    this.timeoutMs = cfg.timeoutMs ?? 12_000;
    this.fetchImpl = cfg.fetch ?? fetch;
  }

  async completeJson(req: CrmAiJsonRequest): Promise<CrmAiJsonResponse> {
    const started = Date.now();
    const temperature = req.temperature ?? 0.1;
    const maxTokens = req.maxOutputTokens ?? 1024;
    const signal = AbortSignal.timeout(this.timeoutMs);

    if (this.provider === 'gemini') {
      const url = `${this.baseUrl}/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;
      const res = await this.fetchImpl(url, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: req.systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: req.userPrompt }] }],
          generationConfig: {
            temperature,
            maxOutputTokens: maxTokens,
            responseMimeType: 'application/json',
          },
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Gemini AI request failed (${res.status}): ${body.slice(0, 200)}`);
      }
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      };
      const text = (data.candidates?.[0]?.content?.parts ?? [])
        .map((p) => p.text ?? '')
        .join('\n')
        .trim();
      return {
        provider: 'gemini',
        model: this.model,
        json: extractJsonObject(text),
        latencyMs: Date.now() - started,
        usage: {
          inputTokens: data.usageMetadata?.promptTokenCount,
          outputTokens: data.usageMetadata?.candidatesTokenCount,
        },
      };
    }

    if (this.provider === 'anthropic') {
      const url = `${this.baseUrl}/v1/messages`;
      const res = await this.fetchImpl(url, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: maxTokens,
          temperature,
          system: req.systemPrompt,
          messages: [{ role: 'user', content: req.userPrompt }],
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Anthropic AI request failed (${res.status}): ${body.slice(0, 200)}`);
      }
      const data = (await res.json()) as {
        content?: Array<{ type?: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const text = (data.content ?? [])
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text!)
        .join('\n')
        .trim();
      return {
        provider: 'anthropic',
        model: this.model,
        json: extractJsonObject(text),
        latencyMs: Date.now() - started,
        usage: {
          inputTokens: data.usage?.input_tokens,
          outputTokens: data.usage?.output_tokens,
        },
      };
    }

    // neon_ai_gateway (baseUrl is bare host -> append /v1/chat/completions) or openai_compatible (/chat/completions)
    const endpoint =
      this.provider === 'neon_ai_gateway'
        ? `${this.baseUrl}/v1/chat/completions`
        : this.baseUrl.endsWith('/chat/completions')
          ? this.baseUrl
          : `${this.baseUrl}/chat/completions`;

    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        temperature,
        max_tokens: maxTokens,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: req.systemPrompt },
          { role: 'user', content: req.userPrompt },
        ],
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`${this.provider} request failed (${res.status}): ${body.slice(0, 200)}`);
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = String(data.choices?.[0]?.message?.content ?? '').trim();
    return {
      provider: this.provider,
      model: this.model,
      json: extractJsonObject(text),
      latencyMs: Date.now() - started,
      usage: {
        inputTokens: data.usage?.prompt_tokens,
        outputTokens: data.usage?.completion_tokens,
      },
    };
  }
}

/**
 * Automatic multi-provider failover chain: tries configured frontier providers in order
 * before surfacing an error to trigger the deterministic agent fallback.
 */
export class FailoverCrmAiClient implements CrmAiClient {
  readonly configured = true;

  constructor(private readonly clients: HttpCrmAiClient[]) {
    if (clients.length === 0) {
      throw new Error('FailoverCrmAiClient requires at least one underlying client');
    }
  }

  get provider(): CrmAiProviderKind {
    return this.clients[0]!.provider;
  }

  get model(): string {
    return this.clients[0]!.model;
  }

  async completeJson(req: CrmAiJsonRequest): Promise<CrmAiJsonResponse> {
    let lastError: unknown;
    for (const client of this.clients) {
      try {
        return await client.completeJson(req);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'All AI providers failed'));
  }
}

/**
 * Resolves the configured AI Gateway / frontier LLM client from environment variables.
 * Returns `undefined` when unconfigured or when `CRM_AI_PROVIDER=deterministic|off`.
 *
 * Priority in `auto` mode:
 *   1. Neon AI Gateway (`NEON_AI_GATEWAY_BASE_URL` + `NEON_AI_GATEWAY_TOKEN`)
 *   2. Custom OpenAI-compatible AI Gateway (`CRM_AI_GATEWAY_URL` + `CRM_AI_GATEWAY_API_KEY`) or OpenAI (`OPENAI_API_KEY`)
 *   3. Google Gemini (`GEMINI_API_KEY`)
 *   4. Anthropic (`ANTHROPIC_API_KEY`)
 */
export function resolveCrmAiClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  opts: { fetch?: typeof fetch } = {},
): CrmAiClient | undefined {
  const mode = (env.CRM_AI_PROVIDER ?? 'auto').trim().toLowerCase();
  if (mode === 'deterministic' || mode === 'off' || mode === 'none') {
    return undefined;
  }

  const timeoutMs = env.CRM_AI_TIMEOUT_MS ? Math.max(1000, Number(env.CRM_AI_TIMEOUT_MS)) : 12_000;
  const clients: HttpCrmAiClient[] = [];

  const allow = (name: Exclude<CrmAiProviderKind, 'deterministic'>) =>
    mode === 'auto' || mode === name;

  if (allow('neon_ai_gateway') && env.NEON_AI_GATEWAY_BASE_URL && env.NEON_AI_GATEWAY_TOKEN) {
    clients.push(
      new HttpCrmAiClient({
        provider: 'neon_ai_gateway',
        baseUrl: env.NEON_AI_GATEWAY_BASE_URL,
        apiKey: env.NEON_AI_GATEWAY_TOKEN,
        model: env.CRM_AI_MODEL ?? env.NEON_AI_GATEWAY_MODEL ?? 'gpt-4o-mini',
        timeoutMs,
        fetch: opts.fetch,
      }),
    );
  }

  if (allow('openai_compatible')) {
    if (env.CRM_AI_GATEWAY_URL && env.CRM_AI_GATEWAY_API_KEY) {
      clients.push(
        new HttpCrmAiClient({
          provider: 'openai_compatible',
          baseUrl: env.CRM_AI_GATEWAY_URL,
          apiKey: env.CRM_AI_GATEWAY_API_KEY,
          model: env.CRM_AI_MODEL ?? 'gpt-4o-mini',
          timeoutMs,
          fetch: opts.fetch,
        }),
      );
    } else if (env.OPENAI_API_KEY) {
      clients.push(
        new HttpCrmAiClient({
          provider: 'openai_compatible',
          baseUrl: env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
          apiKey: env.OPENAI_API_KEY,
          model: env.CRM_AI_MODEL ?? 'gpt-4o-mini',
          timeoutMs,
          fetch: opts.fetch,
        }),
      );
    }
  }

  if (allow('gemini') && env.GEMINI_API_KEY) {
    clients.push(
      new HttpCrmAiClient({
        provider: 'gemini',
        baseUrl: env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com',
        apiKey: env.GEMINI_API_KEY,
        model: env.CRM_AI_GEMINI_MODEL ?? (mode === 'gemini' ? env.CRM_AI_MODEL : undefined) ?? 'gemini-3.5-flash-lite',
        timeoutMs,
        fetch: opts.fetch,
      }),
    );
  }

  if (allow('anthropic') && env.ANTHROPIC_API_KEY) {
    clients.push(
      new HttpCrmAiClient({
        provider: 'anthropic',
        baseUrl: env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com',
        apiKey: env.ANTHROPIC_API_KEY,
        model: env.CRM_AI_ANTHROPIC_MODEL ?? (mode === 'anthropic' ? env.CRM_AI_MODEL : undefined) ?? 'claude-haiku-4-5',
        timeoutMs,
        fetch: opts.fetch,
      }),
    );
  }

  if (clients.length === 0) return undefined;
  return clients.length === 1 ? clients[0] : new FailoverCrmAiClient(clients);
}
