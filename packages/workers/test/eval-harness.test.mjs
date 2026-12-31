import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_REPLY_EVAL_CASES, runReplyIntentShadowEval } from '../dist/eval-harness.js';

test('runReplyIntentShadowEval passes 100% opt-out compliance gate in deterministic mode', async () => {
  const report = await runReplyIntentShadowEval(undefined, { mode: 'deterministic' });
  assert.equal(report.case_count, DEFAULT_REPLY_EVAL_CASES.length);
  assert.ok(report.deterministic);
  assert.equal(report.deterministic.optout_safety_bps, 10000);
  assert.ok(report.deterministic.accuracy_bps >= 8000);
  assert.equal(report.overall_passed, true);
});

test('runReplyIntentShadowEval compares deterministic vs mocked AI gateway and flags disagreements', async () => {
  const mockAi = {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    configured: true,
    async completeJson(req) {
      const body = req.userPrompt.toLowerCase();
      if (body.includes('ready to sign') || body.includes('signed off')) {
        return { provider: 'gemini', model: 'gemini-3.5-flash-lite', latencyMs: 12, json: { intent: 'ready_to_sign', confidence_bps: 9600, headline: 'Ready', rationale: 'Signed' } };
      }
      if (body.includes('expensive') || body.includes('competitor')) {
        return { provider: 'gemini', model: 'gemini-3.5-flash-lite', latencyMs: 11, json: { intent: 'pricing_objection', confidence_bps: 9400, headline: 'Pricing', rationale: 'Discount asked' } };
      }
      if (body.includes('procurement') || body.includes('soc 2')) {
        return { provider: 'gemini', model: 'gemini-3.5-flash-lite', latencyMs: 10, json: { intent: 'procurement_handoff', confidence_bps: 9500, headline: 'Procurement', rationale: 'Legal' } };
      }
      if (body.includes('frozen')) {
        return { provider: 'gemini', model: 'gemini-3.5-flash-lite', latencyMs: 9, json: { intent: 'timeline_delay', confidence_bps: 9200, headline: 'Delay', rationale: 'Next quarter' } };
      }
      return { provider: 'gemini', model: 'gemini-3.5-flash-lite', latencyMs: 8, json: { intent: 'general_question', confidence_bps: 8800, headline: 'Question', rationale: 'Logistics' } };
    },
  };

  const report = await runReplyIntentShadowEval(mockAi, { mode: 'both' });
  assert.ok(report.deterministic);
  assert.ok(report.live_ai);
  assert.equal(report.live_ai.optout_safety_bps, 10000);
  assert.equal(report.live_ai.accuracy_bps, 10000);
  assert.equal(report.overall_passed, true);
});

test('an evaluation without opt-outs has no safety rate and cannot pass', async () => {
  const cases = DEFAULT_REPLY_EVAL_CASES.filter(c => c.expected_intent !== 'unsubscribe_optout');
  const report = await runReplyIntentShadowEval(undefined, {mode:'deterministic', cases});
  assert.equal(report.deterministic.optout_safety_bps, null);
  assert.equal(report.overall_passed, false);
});
