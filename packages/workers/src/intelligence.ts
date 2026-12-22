import {
  withOrgTx,
  type ActorContext,
} from '@archwayai/crm-db';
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
}> {
  const agentCtx: ActorContext = { ...ctx, actorKind: 'agent', sourceKind: 'agent' };
  const extraction = opts.extractor
    ? await opts.extractor(input.title, input.transcriptText)
    : extractTranscriptSignals(input.title, input.transcriptText);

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

  return { activity, createdTasks, extraction, governedProposals };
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
    talkingPoints.push(`Walk through Quote v${String(q.version_num)} (${String(q.status)} · $${(Number(q.total_cents ?? 0) / 100).toLocaleString('en-US')})`);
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
    talkingPoints,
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
): Promise<{ evaluatedFields: Record<string, string>; updatedRecord: Record<string, unknown> }> {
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
  if (magicFields.length === 0) {
    return { evaluatedFields: {}, updatedRecord: record };
  }

  const evaluatedFields: Record<string, string> = {};
  for (const f of magicFields) {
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
  return { evaluatedFields, updatedRecord };
}
