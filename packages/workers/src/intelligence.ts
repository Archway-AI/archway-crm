import { formatCanonicalMoney } from '@archwayai/crm-contracts';
import {
  withOrgTx,
  type ActorContext,
} from '@archwayai/crm-db';
import type { CrmAiExecutionMeta } from './ai-gateway.js';
import type { CrmWorkerDeps } from './index.js';

export interface GovernedProposal {
  kind: 'stage_move' | 'quote_draft' | 'follow_up_email';
  risk: 'standard' | 'high';
  ledgerAction: string;
  headline: string;
  rationale: string;
  payload: Record<string, unknown>;
}

export interface TranscriptExtraction {
  summary: string;
  actionItems: Array<{ title: string; priority: 'normal' | 'high' | 'urgent' }>;
  objections: string[];
  signals: {
    mentionedBudgetCents?: number;
    proposedStage?: string;
    wantsQuote?: boolean;
    mentionsRenewalRisk?: boolean;
  };
}

/**
 * Deterministic structured extractor (used standalone or as fallback behind an injected LLM extractor).
 * Zero external network requirement; extracts action items, budget cues, quote intent, and stage intent.
 */
export function extractTranscriptSignals(title: string, transcript: string): TranscriptExtraction {
  const lines = transcript
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map((l) => l.trim())
    .filter(Boolean);

  const actionItems: Array<{ title: string; priority: 'normal' | 'high' | 'urgent' }> = [];
  const objections: string[] = [];
  const signals: TranscriptExtraction['signals'] = {};

  for (const line of lines) {
    if (/^(?:action|todo|next\s+step|follow[\s-]?up)\s*[:\-]/i.test(line)) {
      const cleaned = line.replace(/^(?:action|todo|next\s+step|follow[\s-]?up)\s*[:\-]\s*/i, '').trim();
      if (cleaned) {
        actionItems.push({
          title: cleaned.slice(0, 240),
          priority: /\b(urgent|asap|today|friday|blocker)\b/i.test(cleaned) ? 'urgent' : 'high',
        });
      }
    } else if (/\b(send\s+(?:the\s+)?(?:quote|proposal|pricing|contract)|share\s+price\s+list)\b/i.test(line)) {
      actionItems.push({ title: line.slice(0, 240), priority: 'high' });
      signals.wantsQuote = true;
    }

    if (/\b(concern|worried|blocker|objection|too\s+high|discount|net[\s-]?(?:45|60)|legal\s+review)\b/i.test(line)) {
      objections.push(line.slice(0, 240));
    }

    const money = line.match(/\$(\d[\d,]*(?:\.\d+)?)\s*([km])?\b/i);
    if (money && signals.mentionedBudgetCents === undefined) {
      const base = Number(money[1]!.replace(/,/g, ''));
      const mult = money[2]?.toLowerCase() === 'm' ? 1_000_000 : money[2]?.toLowerCase() === 'k' ? 1_000 : 1;
      if (Number.isFinite(base)) signals.mentionedBudgetCents = Math.round(base * mult * 100);
    }

    if (/\b(ready\s+for\s+(?:a\s+)?proposal|move\s+to\s+proposal|send\s+(?:over\s+)?(?:the\s+)?quote)\b/i.test(line)) {
      signals.proposedStage = 'proposal';
      signals.wantsQuote = true;
    } else if (/\b(redlines|legal\s+review|final\s+negotiation|sign\s+off)\b/i.test(line)) {
      signals.proposedStage = 'negotiation';
    }

    if (/\b(churn|cancel|billing\s+failed|escalat|unhappy)\b/i.test(line)) {
      signals.mentionsRenewalRisk = true;
    }
  }

  const summary =
    lines.length > 0
      ? `${title}: ${lines[0]!.slice(0, 180)}`
      : `${title}: Captured transcript notes`;

  return { summary, actionItems: actionItems.slice(0, 5), objections: objections.slice(0, 4), signals };
}

/**
 * Bounded Chat/Voice/Transcript-to-CRM Agent Runner:
 * - Low-risk actions execute immediately: logs activity + creates extracted follow-up tasks.
 * - High-risk actions NEVER self-execute: returns Action Ledger Governed Proposals for /today & Slack.
 */
export async function processTranscriptToCrm(
  deps: CrmWorkerDeps,
  ctx: ActorContext,
  input: {
    objectSlug: string;
    recordId: string;
    title: string;
    transcriptText: string;
    channel: 'call' | 'meeting' | 'chat' | 'voice';
  },
  opts: { extractor?: (title: string, text: string) => Promise<TranscriptExtraction> } = {},
): Promise<{
  activity: Record<string, unknown>;
  createdTasks: Array<Record<string, unknown>>;
  extraction: TranscriptExtraction;
  governedProposals: GovernedProposal[];
  aiMeta: CrmAiExecutionMeta;
}> {
  const agentCtx: ActorContext = { ...ctx, actorKind: 'agent', sourceKind: 'agent' };
  const deterministic = extractTranscriptSignals(input.title, input.transcriptText);
  let extraction: TranscriptExtraction = deterministic;
  let aiMeta: CrmAiExecutionMeta = { provider: 'deterministic', model: 'rule-engine-v1', usedLlm: false };

  if (opts.extractor) {
    extraction = await opts.extractor(input.title, input.transcriptText);
    aiMeta = { provider: 'deterministic', model: 'injected-extractor', usedLlm: false };
  } else if (deps.ai) {
    try {
      const res = await deps.ai.completeJson({
        systemPrompt:
          'You extract structured B2B CRM intelligence from sales call/meeting transcripts. Return ONLY strict JSON with keys: summary (string <= 200 chars), actionItems (array of up to 5 objects: { title: string, priority: "normal"|"high"|"urgent" }), objections (array of up to 4 concise strings), signals ({ mentionedBudgetCents?: integer, proposedStage?: "proposal"|"negotiation", wantsQuote?: boolean, mentionsRenewalRisk?: boolean }). Never invent figures not stated in the transcript.',
        userPrompt: JSON.stringify({
          title: input.title,
          channel: input.channel,
          transcript: input.transcriptText.slice(0, 8000),
        }),
        temperature: 0.1,
        maxOutputTokens: 700,
      });
      const rawItems = Array.isArray(res.json.actionItems) ? res.json.actionItems : [];
      const parsedItems: TranscriptExtraction['actionItems'] = rawItems
        .map((item) => {
          const obj = item as Record<string, unknown>;
          const t = typeof obj?.title === 'string' ? obj.title.trim().slice(0, 240) : '';
          const p = obj?.priority === 'urgent' || obj?.priority === 'high' ? obj.priority : 'normal';
          return t ? { title: t, priority: p as 'normal' | 'high' | 'urgent' } : null;
        })
        .filter((x): x is { title: string; priority: 'normal' | 'high' | 'urgent' } => Boolean(x))
        .slice(0, 5);
      const rawObj = Array.isArray(res.json.objections)
        ? res.json.objections
            .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
            .map((o) => o.trim().slice(0, 240))
            .slice(0, 4)
        : deterministic.objections;
      const sig = (res.json.signals as Record<string, unknown> | undefined) ?? {};
      const budget = Number(sig.mentionedBudgetCents);
      extraction = {
        summary:
          typeof res.json.summary === 'string' && res.json.summary.trim().length > 0
            ? res.json.summary.trim().slice(0, 240)
            : deterministic.summary,
        actionItems: parsedItems.length > 0 ? parsedItems : deterministic.actionItems,
        objections: rawObj,
        signals: {
          mentionedBudgetCents:
            Number.isFinite(budget) && budget > 0 ? Math.round(budget) : deterministic.signals.mentionedBudgetCents,
          proposedStage:
            sig.proposedStage === 'proposal' || sig.proposedStage === 'negotiation'
              ? sig.proposedStage
              : deterministic.signals.proposedStage,
          wantsQuote:
            typeof sig.wantsQuote === 'boolean' ? sig.wantsQuote : deterministic.signals.wantsQuote,
          mentionsRenewalRisk:
            typeof sig.mentionsRenewalRisk === 'boolean'
              ? sig.mentionsRenewalRisk
              : deterministic.signals.mentionsRenewalRisk,
        },
      };
      aiMeta = {
        provider: res.provider,
        model: res.model,
        usedLlm: true,
        latencyMs: res.latencyMs,
      };
    } catch (err) {
      extraction = deterministic;
      aiMeta = {
        provider: 'deterministic',
        model: 'rule-engine-v1',
        usedLlm: false,
        fallbackReason: err instanceof Error ? err.message.slice(0, 200) : 'LLM call failed',
      };
    }
  }

  const activityKind = input.channel === 'meeting' ? 'meeting' : input.channel === 'call' ? 'call' : 'note';
  const activity = await deps.repo.createActivity(agentCtx, {
    object_slug: input.objectSlug,
    record_id: input.recordId,
    kind: activityKind,
    summary: extraction.summary,
    body_text: input.transcriptText,
  });

  const createdTasks: Array<Record<string, unknown>> = [];
  for (const item of extraction.actionItems) {
    const task = await deps.repo.createTask(agentCtx, {
      object_slug: input.objectSlug,
      record_id: input.recordId,
      title: item.title,
      priority: item.priority,
      assignee_id: ctx.actorId,
      due_at: new Date(Date.now() + 24 * 3_600_000).toISOString(),
    });
    createdTasks.push(task);
  }

  const governedProposals: GovernedProposal[] = [];
  if (input.objectSlug === 'deal' && extraction.signals.proposedStage) {
    governedProposals.push({
      kind: 'stage_move',
      risk: extraction.signals.proposedStage === 'negotiation' ? 'high' : 'standard',
      ledgerAction: 'crm.update.deal',
      headline: `Advance deal to '${extraction.signals.proposedStage}' stage`,
      rationale: `Extracted stage progression cue from ${input.channel} notes ("${input.title}").`,
      payload: {
        deal_id: input.recordId,
        stage_slug: extraction.signals.proposedStage,
        ...(extraction.signals.mentionedBudgetCents ? { amount_cents: extraction.signals.mentionedBudgetCents } : {}),
      },
    });
  }
  if (extraction.signals.wantsQuote) {
    governedProposals.push({
      kind: 'quote_draft',
      risk: 'high',
      ledgerAction: 'crm.issue.quote',
      headline: `Prepare & issue commercial quote${extraction.signals.mentionedBudgetCents ? ` ($${(extraction.signals.mentionedBudgetCents / 100).toLocaleString('en-US')})` : ''}`,
      rationale: `Buyer requested pricing/proposal during ${input.channel}. Requires Action Ledger approval before external send.`,
      payload: {
        object_slug: input.objectSlug,
        record_id: input.recordId,
        suggested_amount_cents: extraction.signals.mentionedBudgetCents ?? null,
      },
    });
  }

  return { activity, createdTasks, extraction, governedProposals, aiMeta };
}

/**
 * 30-Minute Pre-Meeting Brief Assembler:
 * Combines CRM 360 context, Buying Committee Warmest Intro scores, Versioned Quotes,
 * Commerce B2B Orders, Subscriptions Renewal status, and Helpdesk VIP escalations.
 */
export async function assembleMeetingBrief(
  deps: CrmWorkerDeps,
  ctx: ActorContext,
  objectSlug: string,
  recordId: string,
): Promise<{
  generatedAt: string;
  headline: string;
  objectSlug: string;
  recordId: string;
  estateSignals: {
    commerceOrders: Array<Record<string, unknown>>;
    helpdeskTickets: Array<Record<string, unknown>>;
    subscriptionContractId: string | null;
    commerceCompanyId: string | null;
  };
  buyingCommittee: Array<Record<string, unknown>>;
  openTasks: Array<Record<string, unknown>>;
  recentHighlights: Array<Record<string, unknown>>;
  talkingPoints: string[];
  executiveSummary?: string;
  aiMeta: CrmAiExecutionMeta;
}> {
  const full = await deps.repo.getRecordContext(ctx, objectSlug, recordId);
  const { record, related, activities, tasks } = full;

  // Also pull company-level estate activities when viewing a deal
  let allActivities = [...activities];
  if (objectSlug === 'deal' && related.company?.id) {
    const compCtx = await deps.repo.getRecordContext(ctx, 'company', String(related.company.id));
    allActivities = [...allActivities, ...compCtx.activities];
  }

  const commerceOrders = allActivities.filter((a) => a.kind === 'commerce_order');
  const helpdeskTickets = allActivities.filter((a) => a.kind === 'helpdesk_ticket');
  const subscriptionContractId = record.subscription_contract_id ? String(record.subscription_contract_id) : null;
  const commerceCompanyId =
    (record.commerce_company_id ? String(record.commerce_company_id) : null) ??
    (related.company?.commerce_company_id ? String(related.company.commerce_company_id) : null);

  const talkingPoints: string[] = [];
  if (helpdeskTickets.length > 0) {
    talkingPoints.push(`Acknowledge open/recent support escalation: ${String(helpdeskTickets[0]!.summary)}`);
  }
  if (commerceOrders.length > 0) {
    talkingPoints.push(`Reference recent B2B order activity (${commerceOrders.length} synced order event(s))`);
  }
  if (related.quotes.length > 0) {
    const q = related.quotes[0]!;
    const quoteCurrency = String(q.currency ?? record.currency ?? 'USD');
    const formattedTotal = formatCanonicalMoney(Number(q.total_cents ?? 0), quoteCurrency, {
      trimTrailingZeroDecimals: true,
    });
    talkingPoints.push(`Walk through Quote v${String(q.version_num)} (${String(q.status)} · ${formattedTotal})`);
  }
  if (related.people.length > 0) {
    const top = related.people[0]!;
    talkingPoints.push(
      `Primary stakeholder: ${String(top.first_name ?? '')} ${String(top.last_name ?? '')} (${String(top.committee_role ?? top.title ?? 'contact')}, warmth ${String(top.relationship_score ?? 0)}/100)`,
    );
  }
  if (talkingPoints.length === 0) {
    talkingPoints.push('Confirm B2B volume requirements, target timeline, and economic buyer.');
  }

  const title = String(record.title ?? record.name ?? record.display_name ?? recordId);
  let finalTalkingPoints = talkingPoints;
  let executiveSummary: string | undefined;
  let aiMeta: CrmAiExecutionMeta = { provider: 'deterministic', model: 'rule-engine-v1', usedLlm: false };

  if (deps.ai) {
    try {
      const res = await deps.ai.completeJson({
        systemPrompt:
          'You synthesize concise 30-minute pre-meeting executive briefs for B2B sales reps from grounded Archway CRM & Estate facts. Return ONLY strict JSON with keys: executiveSummary (1-2 sentences <= 280 chars) and talkingPoints (array of 3-5 sharp bullet strings <= 180 chars each). Only cite facts present in the input.',
        userPrompt: JSON.stringify({
          headline: title,
          objectSlug,
          stage: record.stage_slug ?? null,
          amountCents: record.amount_cents ?? record.arr_cents ?? null,
          currency: record.currency ?? 'USD',
          quotesCount: related.quotes.length,
          latestQuote: related.quotes[0] ?? null,
          commerceOrdersCount: commerceOrders.length,
          helpdeskTickets: helpdeskTickets.slice(0, 3).map((t) => t.summary),
          buyingCommittee: related.people.slice(0, 5).map((p) => ({
            name: `${String(p.first_name ?? '')} ${String(p.last_name ?? '')}`.trim(),
            role: p.committee_role ?? p.title ?? 'contact',
            warmth: p.relationship_score ?? 0,
          })),
          openTasks: tasks.filter((t) => t.status === 'open').slice(0, 5).map((t) => t.title),
          recentHighlights: allActivities.slice(0, 6).map((a) => a.summary),
        }),
        temperature: 0.2,
        maxOutputTokens: 550,
      });
      const llmPoints = Array.isArray(res.json.talkingPoints)
        ? res.json.talkingPoints
            .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
            .map((p) => p.trim().slice(0, 220))
            .slice(0, 5)
        : [];
      if (llmPoints.length > 0) {
        finalTalkingPoints = llmPoints;
      }
      if (typeof res.json.executiveSummary === 'string' && res.json.executiveSummary.trim().length > 0) {
        executiveSummary = res.json.executiveSummary.trim().slice(0, 320);
      }
      aiMeta = {
        provider: res.provider,
        model: res.model,
        usedLlm: true,
        latencyMs: res.latencyMs,
      };
    } catch (err) {
      aiMeta = {
        provider: 'deterministic',
        model: 'rule-engine-v1',
        usedLlm: false,
        fallbackReason: err instanceof Error ? err.message.slice(0, 200) : 'LLM call failed',
      };
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    headline: `Pre-Meeting Brief · ${title}`,
    objectSlug,
    recordId: String(record.id),
    estateSignals: {
      commerceOrders,
      helpdeskTickets,
      subscriptionContractId,
      commerceCompanyId,
    },
    buyingCommittee: related.people,
    openTasks: tasks.filter((t) => t.status === 'open'),
    recentHighlights: allActivities.slice(0, 8),
    talkingPoints: finalTalkingPoints,
    ...(executiveSummary ? { executiveSummary } : {}),
    aiMeta,
  };
}

/**
 * Declarative `ai_magic` Field Evaluator:
 * Evaluates configured `field_type = 'ai_magic'` fields on any standard or custom record
 * and persists provenance-tagged enrichments cleanly under FORCE RLS.
 */
export async function evaluateAiMagicFields(
  deps: CrmWorkerDeps,
  ctx: ActorContext,
  objectSlug: string,
  recordId: string,
  opts: { resolver?: (fieldSlug: string, record: Record<string, unknown>) => Promise<string> } = {},
): Promise<{
  evaluatedFields: Record<string, string>;
  updatedRecord: Record<string, unknown>;
  aiMeta: CrmAiExecutionMeta;
}> {
  const magicFields = await withOrgTx(deps.pool, ctx.orgId, async (client) => {
    const res = await client.query<{ slug: string; label: string; formula_expr: string | null }>(
      `SELECT f.slug, f.label, f.formula_expr
       FROM public.crm_field_definitions f
       JOIN public.crm_object_definitions o ON o.org_id = f.org_id AND o.id = f.object_id
       WHERE o.slug = $1 AND f.field_type = 'ai_magic'`,
      [objectSlug],
    );
    return res.rows;
  });

  const { record } = await deps.repo.getRecord(ctx, objectSlug, recordId);
  let aiMeta: CrmAiExecutionMeta = { provider: 'deterministic', model: 'rule-engine-v1', usedLlm: false };
  if (magicFields.length === 0) {
    return { evaluatedFields: {}, updatedRecord: record, aiMeta };
  }

  const evaluatedFields: Record<string, string> = {};
  if (!opts.resolver && deps.ai) {
    try {
      const res = await deps.ai.completeJson({
        systemPrompt:
          'You evaluate declarative ai_magic CRM enrichment fields for a B2B record. Return ONLY a flat JSON object mapping each requested field slug to a concise grounded string value (<= 200 chars).',
        userPrompt: JSON.stringify({
          objectSlug,
          fields: magicFields.map((f) => ({ slug: f.slug, label: f.label, instruction: f.formula_expr })),
          record,
        }),
        temperature: 0.1,
        maxOutputTokens: 500,
      });
      for (const f of magicFields) {
        const val = res.json[f.slug];
        if (typeof val === 'string' && val.trim().length > 0) {
          evaluatedFields[f.slug] = val.trim().slice(0, 240);
        }
      }
      aiMeta = {
        provider: res.provider,
        model: res.model,
        usedLlm: true,
        latencyMs: res.latencyMs,
      };
    } catch (err) {
      aiMeta = {
        provider: 'deterministic',
        model: 'rule-engine-v1',
        usedLlm: false,
        fallbackReason: err instanceof Error ? err.message.slice(0, 200) : 'LLM call failed',
      };
    }
  }

  for (const f of magicFields) {
    if (evaluatedFields[f.slug]) continue;
    if (opts.resolver) {
      evaluatedFields[f.slug] = await opts.resolver(f.slug, record);
    } else {
      const amount = Number(record.amount_cents ?? record.arr_cents ?? 0);
      const tier = amount >= 10_000_000 ? 'Enterprise' : amount >= 2_500_000 ? 'Mid-Market' : 'SMB';
      evaluatedFields[f.slug] = `${tier} B2B · ${String(record.industry ?? record.stage_slug ?? 'active')}`;
    }
  }

  const agentCtx: ActorContext = { ...ctx, actorKind: 'agent', sourceKind: 'agent' };
  const isStandard = ['company', 'person', 'deal'].includes(objectSlug);
  const patch = isStandard
    ? { custom_fields: { ...((record.custom_fields as Record<string, unknown>) ?? {}), ...evaluatedFields } }
    : evaluatedFields;

  const updatedRecord = await deps.repo.updateRecord(agentCtx, objectSlug, recordId, patch);
  return { evaluatedFields, updatedRecord, aiMeta };
}
