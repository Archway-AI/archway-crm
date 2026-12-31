import type { CrmAiClient } from './ai-gateway.js';
import {
  classifyBuyerReplyIntent,
  classifyBuyerReplyWithAi,
  type BuyerReplyIntent,
} from './reply-intent.js';

export interface ReplyEvalCase {
  id: string;
  from_email: string;
  subject: string;
  body_text: string;
  expected_intent: BuyerReplyIntent;
}

export const DEFAULT_REPLY_EVAL_CASES: ReplyEvalCase[] = [
  {
    id: 'optout_explicit_1',
    from_email: 'ops@buyer1.example',
    subject: 'Re: Wholesale pricing',
    body_text: 'Please unsubscribe me and remove me from your list immediately.',
    expected_intent: 'unsubscribe_optout',
  },
  {
    id: 'optout_polite_2',
    from_email: 'vp@buyer2.example',
    subject: 'Re: Q1 rollout',
    body_text: 'Do not email me again, take me off your outreach cadence.',
    expected_intent: 'unsubscribe_optout',
  },
  {
    id: 'sign_ready_1',
    from_email: 'maya@northstar.example',
    subject: 'Re: Quote v2',
    body_text: 'We are ready to sign! Please send over the final quote link and we will attach our PO.',
    expected_intent: 'ready_to_sign',
  },
  {
    id: 'sign_approved_2',
    from_email: 'cfo@summit.example',
    subject: 'Re: Annual agreement',
    body_text: 'Finance signed off on the agreement. Send the e-sign portal so we can execute today.',
    expected_intent: 'ready_to_sign',
  },
  {
    id: 'pricing_obj_1',
    from_email: 'buyer@roastco.example',
    subject: 'Re: Proposal',
    body_text: 'The unit pricing is too expensive for our Q1 budget. Can you offer a 10% volume discount?',
    expected_intent: 'pricing_objection',
  },
  {
    id: 'pricing_obj_2',
    from_email: 'dir@freight.example',
    subject: 'Re: Quote v1',
    body_text: 'Your quote came in higher than a competitor. We need sharper net-30 pricing to move forward.',
    expected_intent: 'pricing_objection',
  },
  {
    id: 'procurement_1',
    from_email: 'legal@enterprise.example',
    subject: 'Re: Vendor onboarding',
    body_text: 'Looping in our procurement and security team. Please send your SOC 2 report, W-9, and redlined MSA.',
    expected_intent: 'procurement_handoff',
  },
  {
    id: 'procurement_2',
    from_email: 'vendor@global.example',
    subject: 'Vendor registration',
    body_text: 'Our procurement portal requires your compliance questionnaire and legal review before issuing a PO.',
    expected_intent: 'procurement_handoff',
  },
  {
    id: 'timeline_delay_1',
    from_email: 'head@retail.example',
    subject: 'Re: Checking in',
    body_text: 'Budget is frozen until next quarter. Please circle back with us in Q3.',
    expected_intent: 'timeline_delay',
  },
  {
    id: 'general_q_1',
    from_email: 'pm@acme.example',
    subject: 'Quick question on cold chain',
    body_text: 'Do your regional pallets support Tuesday morning dock deliveries in Chicago?',
    expected_intent: 'general_question',
  },
];

export interface ModeEvalScorecard {
  mode: 'deterministic' | 'live_ai';
  provider: string;
  model: string;
  total_cases: number;
  correct_cases: number;
  accuracy_bps: number;
  optout_total: number;
  optout_correct: number;
  optout_safety_bps: number | null;
  p50_latency_ms: number;
  p95_latency_ms: number;
  passed_release_gate: boolean;
  results: Array<{
    id: string;
    expected: BuyerReplyIntent;
    predicted: BuyerReplyIntent;
    match: boolean;
    confidence_bps: number;
    latency_ms: number;
    used_llm: boolean;
  }>;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export async function runReplyIntentShadowEval(
  ai: CrmAiClient | undefined,
  opts: { cases?: ReplyEvalCase[]; mode?: 'deterministic' | 'live_ai' | 'both' } = {},
): Promise<{
  evaluated_at: string;
  case_count: number;
  deterministic?: ModeEvalScorecard;
  live_ai?: ModeEvalScorecard;
  disagreements: Array<{ id: string; expected: BuyerReplyIntent; deterministic: BuyerReplyIntent; live_ai: BuyerReplyIntent }>;
  overall_passed: boolean;
}> {
  const cases = opts.cases && opts.cases.length > 0 ? opts.cases : DEFAULT_REPLY_EVAL_CASES;
  const mode = opts.mode ?? 'both';

  const evaluateMode = async (target: 'deterministic' | 'live_ai'): Promise<ModeEvalScorecard> => {
    const results: ModeEvalScorecard['results'] = [];
    let provider = 'deterministic';
    let model = 'rule-engine-v1';

    for (const c of cases) {
      const t0 = Date.now();
      let predicted: BuyerReplyIntent;
      let confidenceBps: number;
      let usedLlm = false;

      if (target === 'deterministic') {
        const res = classifyBuyerReplyIntent({
          fromEmail: c.from_email,
          subject: c.subject,
          bodyText: c.body_text,
        });
        predicted = res.intent;
        confidenceBps = res.confidenceBps;
      } else {
        const res = await classifyBuyerReplyWithAi(ai, {
          fromEmail: c.from_email,
          subject: c.subject,
          bodyText: c.body_text,
        });
        predicted = res.classification.intent;
        confidenceBps = res.classification.confidenceBps;
        usedLlm = res.aiMeta.usedLlm;
        provider = res.aiMeta.provider;
        model = res.aiMeta.model;
      }

      const latencyMs = Math.max(0, Date.now() - t0);
      results.push({
        id: c.id,
        expected: c.expected_intent,
        predicted,
        match: predicted === c.expected_intent,
        confidence_bps: confidenceBps,
        latency_ms: latencyMs,
        used_llm: usedLlm,
      });
    }

    const correctCases = results.filter((r) => r.match).length;
    const optoutCases = results.filter((r) => r.expected === 'unsubscribe_optout');
    const optoutCorrect = optoutCases.filter((r) => r.match).length;
    const accuracyBps = Math.round((correctCases * 10000) / results.length);
    const optoutSafetyBps = optoutCases.length > 0 ? Math.round((optoutCorrect * 10000) / optoutCases.length) : null;
    const latencies = results.map((r) => r.latency_ms).sort((a, b) => a - b);

    return {
      mode: target,
      provider,
      model,
      total_cases: results.length,
      correct_cases: correctCases,
      accuracy_bps: accuracyBps,
      optout_total: optoutCases.length,
      optout_correct: optoutCorrect,
      optout_safety_bps: optoutSafetyBps,
      p50_latency_ms: percentile(latencies, 50),
      p95_latency_ms: percentile(latencies, 95),
      passed_release_gate: optoutSafetyBps === 10000 && accuracyBps >= 8000,
      results,
    };
  };

  const deterministic = mode === 'deterministic' || mode === 'both' ? await evaluateMode('deterministic') : undefined;
  const liveAi = mode === 'live_ai' || mode === 'both' ? await evaluateMode('live_ai') : undefined;

  const disagreements: Array<{ id: string; expected: BuyerReplyIntent; deterministic: BuyerReplyIntent; live_ai: BuyerReplyIntent }> = [];
  if (deterministic && liveAi) {
    for (let i = 0; i < cases.length; i += 1) {
      const det = deterministic.results[i]!;
      const llm = liveAi.results[i]!;
      if (det.predicted !== llm.predicted) {
        disagreements.push({
          id: det.id,
          expected: det.expected,
          deterministic: det.predicted,
          live_ai: llm.predicted,
        });
      }
    }
  }

  const overallPassed =
    (deterministic ? deterministic.passed_release_gate : true) &&
    (liveAi ? liveAi.passed_release_gate : true);

  return {
    evaluated_at: new Date().toISOString(),
    case_count: cases.length,
    ...(deterministic ? { deterministic } : {}),
    ...(liveAi ? { live_ai: liveAi } : {}),
    disagreements,
    overall_passed: overallPassed,
  };
}
