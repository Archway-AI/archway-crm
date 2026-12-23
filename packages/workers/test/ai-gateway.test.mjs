import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractJsonObject,
  HttpCrmAiClient,
  resolveCrmAiClientFromEnv,
} from '../dist/ai-gateway.js';

describe('@archwayai/crm-workers AI Gateway Client & Failover', () => {
  it('extracts clean JSON objects from raw text and markdown code fences', () => {
    assert.deepEqual(extractJsonObject('{"intent":"ready_to_sign"}'), { intent: 'ready_to_sign' });
    assert.deepEqual(
      extractJsonObject('Here is the result:\n```json\n{"summary":"Negotiated Net-45"}\n```'),
      { summary: 'Negotiated Net-45' },
    );
    assert.throws(() => extractJsonObject('not json at all'));
  });

  it('routes Neon AI Gateway requests to /v1/chat/completions with Bearer auth', async () => {
    let seenUrl = '';
    let seenAuth = '';
    const client = resolveCrmAiClientFromEnv(
      {
        NEON_AI_GATEWAY_BASE_URL: 'https://br-123-api.ai.us-east-1.aws.neon.tech',
        NEON_AI_GATEWAY_TOKEN: 'nt_live_test_token',
        CRM_AI_MODEL: 'claude-haiku-4-5',
      },
      {
        fetch: async (url, init) => {
          seenUrl = String(url);
          seenAuth = String(init?.headers?.authorization ?? '');
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: '{"intent":"pricing_objection","confidenceBps":9300}' } }],
              usage: { prompt_tokens: 40, completion_tokens: 20 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    );

    assert.equal(client.provider, 'neon_ai_gateway');
    const out = await client.completeJson({ systemPrompt: 'sys', userPrompt: 'usr' });
    assert.equal(seenUrl, 'https://br-123-api.ai.us-east-1.aws.neon.tech/v1/chat/completions');
    assert.equal(seenAuth, 'Bearer nt_live_test_token');
    assert.equal(out.json.intent, 'pricing_objection');
    assert.equal(out.usage?.inputTokens, 40);
  });

  it('fails over cleanly from Gemini to Anthropic when primary returns HTTP 503', async () => {
    const calls = [];
    const client = resolveCrmAiClientFromEnv(
      {
        GEMINI_API_KEY: 'gem_test_key',
        ANTHROPIC_API_KEY: 'ant_test_key',
      },
      {
        fetch: async (url) => {
          calls.push(String(url));
          if (String(url).includes('generativelanguage')) {
            return new Response('overloaded', { status: 503 });
          }
          return new Response(
            JSON.stringify({
              content: [{ type: 'text', text: '{"talkingPoints":["Walk through Quote v1"]}' }],
              usage: { input_tokens: 55, output_tokens: 18 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    );

    assert.equal(client.provider, 'gemini');
    const out = await client.completeJson({ systemPrompt: 'sys', userPrompt: 'usr' });
    assert.equal(calls.length, 2);
    assert.equal(out.provider, 'anthropic');
    assert.deepEqual(out.json.talkingPoints, ['Walk through Quote v1']);
  });

  it('respects CRM_AI_PROVIDER=deterministic and returns undefined', () => {
    const client = resolveCrmAiClientFromEnv({
      CRM_AI_PROVIDER: 'deterministic',
      GEMINI_API_KEY: 'gem_test_key',
    });
    assert.equal(client, undefined);
  });

  it('sends Gemini key in x-goog-api-key header rather than query string', async () => {
    let seenUrl = '';
    let seenHeader = '';
    const client = new HttpCrmAiClient({
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'secret_gem_key',
      model: 'gemini-3.5-flash-lite',
      fetch: async (url, init) => {
        seenUrl = String(url);
        seenHeader = String(init?.headers?.['x-goog-api-key'] ?? '');
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const out = await client.completeJson({ systemPrompt: 'sys', userPrompt: 'usr' });
    assert.ok(!seenUrl.includes('secret_gem_key'));
    assert.equal(seenHeader, 'secret_gem_key');
    assert.equal(out.json.ok, true);
  });
});
