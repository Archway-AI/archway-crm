import { CrmWave6Repository, type ActorContext } from '@archwayai/crm-db';
import type { CrmWorkerDeps } from './index.js';

export type BuyerReplyIntent =
  | 'unsubscribe_optout'
  | 'ready_to_sign'
  | 'pricing_objection'
  | 'procurement_handoff'
  | 'timeline_delay'
  | 'general_question';

export interface ReplyIntentClassification {
  intent: BuyerReplyIntent;
  confidenceBps: number;
  urgency: 'low' | 'normal' | 'high' | 'urgent';
  risk: 'low' | 'standard' | 'high';
  proposalKind:
    | 'opt_out_compliance'
    | 'portal_link_send'
    | 'quote_revision'
    | 'buying_committee_add'
    | 'reply_response';
  headline: string;
  rationale: string;
  extractedSignals: {
    mentionedDiscountPct?: number;
    netTermsDays?: number;
    poNumber?: string;
    procurementEmails: string[];
    mentionsSecurityReview: boolean;
    optOutPhrase?: string;
  };
  draftReplySubject: string;
  draftReplyText: string;
}

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

/**
 * Deterministic, zero-external-dependency Buyer Reply-Intent Classifier
 * (with optional LLM override hook in `processInboundReplyIntent`).
 * Compliance opt-out ALWAYS takes highest precedence so consent withdrawal
 * executes with zero human lag.
 */
export function classifyBuyerReplyIntent(input: {
  fromEmail: string;
  subject: string;
  bodyText: string;
  dealTitle?: string | null;
  companyName?: string | null;
}): ReplyIntentClassification {
  const combined = `${input.subject}\n${input.bodyText}`;
  const lower = combined.toLowerCase();
  const baseSubject = input.subject.trim()
    ? /^re:/i.test(input.subject.trim())
      ? input.subject.trim()
      : `Re: ${input.subject.trim()}`
    : `Re: ${input.dealTitle ?? 'Your Archway inquiry'}`;
  const dealLabel = input.dealTitle || input.companyName || 'this opportunity';

  // Extract structured cues
  const discountMatch = combined.match(/(\d{1,2})\s*%\s*(?:off|discount|reduction|price\s*break)/i);
  const netTermsMatch = combined.match(/\bnet[\s-]?(30|45|60|90)\b/i);
  const poMatch = combined.match(/\b(?:po|p\.o\.|purchase\s*order)\s*(?:#|num(?:ber)?|:)?\s*([A-Z0-9-]{3,24})\b/i);
  const allEmails = Array.from(new Set((combined.match(EMAIL_RE) ?? []).map((e) => e.toLowerCase()))).filter(
    (e) => e !== input.fromEmail.trim().toLowerCase(),
  );
  const mentionsSecurityReview = /\b(soc\s*2|security\s+questionnaire|infosec|w-?9|vendor\s+onboarding|dpa|msa)\b/i.test(
    combined,
  );

  // 1. COMPLIANCE FIRST: Unsubscribe / Opt-out
  const optOutMatch = combined.match(
    /\b(unsubscribe|opt[\s-]?out|remove\s+me|take\s+me\s+off|stop\s+(?:emailing|contacting)|do\s+not\s+contact)\b/i,
  );
  if (optOutMatch) {
    return {
      intent: 'unsubscribe_optout',
      confidenceBps: 9800,
      urgency: 'urgent',
      risk: 'low',
      proposalKind: 'opt_out_compliance',
      headline: `Auto-enforced opt-out for ${input.fromEmail}`,
      rationale: `Detected explicit opt-out phrase ("${optOutMatch[0]}"). Contact consent flipped to 'withdrawn' and active cadences halted automatically.`,
      extractedSignals: {
        procurementEmails: [],
        mentionsSecurityReview: false,
        optOutPhrase: optOutMatch[0],
      },
      draftReplySubject: baseSubject,
      draftReplyText: '',
    };
  }

  // 2. READY TO SIGN / PURCHASE ORDER
  if (
    /\b(ready\s+to\s+sign|send\s+(?:over\s+)?(?:the\s+)?(?:final\s+)?(?:quote|contract|agreement|order\s+form)|approved\s+on\s+our\s+end|good\s+to\s+go|let'?s\s+move\s+forward|countersign|e-?sign|here\s+is\s+(?:our\s+)?po)\b/i.test(
      combined,
    ) ||
    Boolean(poMatch)
  ) {
    return {
      intent: 'ready_to_sign',
      confidenceBps: 9400,
      urgency: 'urgent',
      risk: 'high',
      proposalKind: 'portal_link_send',
      headline: `Buyer ready to sign · Send Quote Room for ${dealLabel}`,
      rationale: poMatch
        ? `Buyer referenced purchase order ${poMatch[1]} and signaled commitment to sign.`
        : `Buyer signaled immediate readiness to sign / move forward on ${dealLabel}.`,
      extractedSignals: {
        poNumber: poMatch?.[1],
        netTermsDays: netTermsMatch ? Number(netTermsMatch[1]) : undefined,
        procurementEmails: allEmails,
        mentionsSecurityReview,
      },
      draftReplySubject: baseSubject,
      draftReplyText: `Great news — excited to get ${dealLabel} kicked off.\n\nI've prepared your Buyer Quote Room link where you can review the final line items, download the PDF, and e-sign${poMatch ? ` with PO #${poMatch[1]}` : ''} in under a minute. Let me know if you need anything else from our side.`,
    };
  }

  // 3. PRICING OBJECTION / DISCOUNT / PAYMENT TERMS
  if (
    /\b(discount|too\s+(?:high|expensive)|over\s+budget|price\s+break|lower\s+(?:the\s+)?price|competitor\s+(?:quote|pricing)|revised\s+quote|net[\s-]?(?:45|60|90)|sharpen\s+(?:your\s+)?pencil|cheaper)\b/i.test(
      combined,
    ) ||
    Boolean(discountMatch)
  ) {
    const pct = discountMatch ? Number(discountMatch[1]) : undefined;
    const netDays = netTermsMatch ? Number(netTermsMatch[1]) : undefined;
    const detail = [
      pct ? `${pct}% discount request` : null,
      netDays ? `Net-${netDays} terms` : null,
    ]
      .filter(Boolean)
      .join(' & ');

    return {
      intent: 'pricing_objection',
      confidenceBps: 9100,
      urgency: 'high',
      risk: 'high',
      proposalKind: 'quote_revision',
      headline: `Pricing / terms objection on ${dealLabel}${detail ? ` (${detail})` : ''}`,
      rationale: `Buyer raised commercial pricing/terms feedback${detail ? ` (${detail})` : ''}. Drafted a structured quote revision proposal gated by Action Ledger.`,
      extractedSignals: {
        mentionedDiscountPct: pct,
        netTermsDays: netDays,
        procurementEmails: allEmails,
        mentionsSecurityReview,
      },
      draftReplySubject: baseSubject,
      draftReplyText: `Thanks for sharing candid feedback on the commercial structure for ${dealLabel}.\n\nI'm reviewing options with our team${netDays ? ` around Net-${netDays} payment terms` : ''}${pct ? ` and volume tiering toward your ${pct}% target` : ''} so we can keep the full rollout scope intact. Would a revised Quote v2 with an annual volume commitment work on your side?`,
    };
  }

  // 4. PROCUREMENT / LEGAL / SECURITY HANDOFF
  if (
    mentionsSecurityReview ||
    /\b(procurement|legal\s+(?:team|review)|redlines|looping\s+in|cc'?ing|vendor\s+setup|buying\s+committee|cfo\s+approval)\b/i.test(
      combined,
    )
  ) {
    const extraStakeholders = allEmails.length > 0 ? ` (${allEmails.join(', ')})` : '';
    return {
      intent: 'procurement_handoff',
      confidenceBps: 8900,
      urgency: 'high',
      risk: 'standard',
      proposalKind: 'buying_committee_add',
      headline: `Procurement / legal handoff on ${dealLabel}${extraStakeholders}`,
      rationale: `Buyer looped in procurement/legal or requested vendor onboarding artifacts${extraStakeholders}.`,
      extractedSignals: {
        netTermsDays: netTermsMatch ? Number(netTermsMatch[1]) : undefined,
        procurementEmails: allEmails,
        mentionsSecurityReview,
      },
      draftReplySubject: baseSubject,
      draftReplyText: `Thanks for making the introduction — happy to work directly with your procurement and legal team on ${dealLabel}.\n\nI've attached our quote PDF and can share our W-9, standard MSA, and security summary right away so vendor onboarding stays on schedule.`,
    };
  }

  // 5. TIMELINE DELAY / BUDGET FREEZE
  if (
    /\b(next\s+quarter|push\s+(?:this\s+)?back|revisit\s+in|circle\s+back|budget\s+freeze|hold\s+off|not\s+until\s+q[1-4]|delay(?:ed|ing)?)\b/i.test(
      lower,
    )
  ) {
    return {
      intent: 'timeline_delay',
      confidenceBps: 8500,
      urgency: 'normal',
      risk: 'standard',
      proposalKind: 'reply_response',
      headline: `Timeline pushback detected on ${dealLabel}`,
      rationale: `Buyer indicated a schedule shift or budget hold. Suggested confirming a revised target date and scheduling a low-friction check-in.`,
      extractedSignals: {
        procurementEmails: allEmails,
        mentionsSecurityReview,
      },
      draftReplySubject: baseSubject,
      draftReplyText: `Completely understand — timing is everything.\n\nI'll keep our current quote configuration on file for ${dealLabel} and set a reminder to check back in ahead of your next planning window. Is there a specific date next quarter that works best to reconnect?`,
    };
  }

  // 6. GENERAL QUESTION / FOLLOW-UP
  return {
    intent: 'general_question',
    confidenceBps: 7600,
    urgency: 'normal',
    risk: 'standard',
    proposalKind: 'reply_response',
    headline: `Buyer reply on ${dealLabel} needs response`,
    rationale: `Inbound reply from ${input.fromEmail} on "${input.subject || 'deal thread'}". Drafted a concise follow-up response for review.`,
    extractedSignals: {
      procurementEmails: allEmails,
      mentionsSecurityReview,
    },
    draftReplySubject: baseSubject,
    draftReplyText: `Thanks for the quick note regarding ${dealLabel}. Happy to clarify any open details — let me know if a quick 15-minute call or updated spec sheet would be most helpful.`,
  };
}

/**
 * Autonomous Deal-Room & Reply-Intent Agent Runner:
 * - Resolves contact + open deal under Postgres 18 FORCE RLS
 * - Classifies buyer intent (deterministic or injected LLM classifier)
 * - Auto-executes opt-out compliance immediately (consent_state='withdrawn' + halts cadences)
 * - Persists governed `crm_agent_proposals` card onto `/today` + logs activity + emits SSE event
 */
export async function processInboundReplyIntent(
  deps: CrmWorkerDeps,
  ctx: ActorContext,
  input: {
    fromEmail: string;
    subject: string;
    bodyText: string;
    dealId?: string;
    personId?: string;
    threadId?: string;
    externalMessageId?: string;
  },
  opts: {
    classifier?: (arg: {
      fromEmail: string;
      subject: string;
      bodyText: string;
      dealTitle?: string | null;
      companyName?: string | null;
    }) => Promise<ReplyIntentClassification>;
  } = {},
): Promise<{
  classification: ReplyIntentClassification;
  resolvedPersonId: string | null;
  resolvedDealId: string | null;
  proposal: Record<string, unknown> | null;
  complianceEnforcement?: { personUpdated: boolean; stoppedCadenceIds: string[] };
  createdTaskId: string | null;
}> {
  const wave6 = new CrmWave6Repository(deps.pool);
  const agentCtx: ActorContext = {
    ...ctx,
    actorId: 'archway-reply-agent',
    actorKind: 'agent',
    sourceKind: 'agent',
  };

  // Resolve contact & deal context under FORCE RLS
  let person: Record<string, unknown> | null = null;
  let deal: Record<string, unknown> | null = null;

  if (input.dealId) {
    try {
      deal = (await deps.repo.getRecord(ctx, 'deal', input.dealId)).record;
    } catch {
      deal = null;
    }
  }
  if (input.personId) {
    try {
      person = (await deps.repo.getRecord(ctx, 'person', input.personId)).record;
    } catch {
      person = null;
    }
  }
  if (!person || !deal) {
    const resolved = await wave6.resolveContactAndOpenDealByEmail(ctx, input.fromEmail);
    if (!person) person = resolved.person;
    if (!deal) deal = resolved.deal;
  }

  const resolvedPersonId = person ? String(person.id) : null;
  const resolvedDealId = deal ? String(deal.id) : null;
  const dealTitle = deal?.title ? String(deal.title) : null;

  const classification = opts.classifier
    ? await opts.classifier({
        fromEmail: input.fromEmail,
        subject: input.subject,
        bodyText: input.bodyText,
        dealTitle,
      })
    : classifyBuyerReplyIntent({
        fromEmail: input.fromEmail,
        subject: input.subject,
        bodyText: input.bodyText,
        dealTitle,
      });

  const targetObjectSlug = resolvedDealId ? 'deal' : resolvedPersonId ? 'person' : null;
  const targetRecordId = resolvedDealId ?? resolvedPersonId;

  // Immediate zero-lag compliance enforcement on opt-out
  if (classification.intent === 'unsubscribe_optout') {
    let complianceEnforcement: { personUpdated: boolean; stoppedCadenceIds: string[] } | undefined;
    if (resolvedPersonId) {
      complianceEnforcement = await wave6.enforceOptOutCompliance(agentCtx, resolvedPersonId, {
        reason: `Inbound opt-out reply ("${classification.extractedSignals.optOutPhrase ?? 'unsubscribe'}")`,
        dealId: resolvedDealId,
      });
    }

    let proposal: Record<string, unknown> | null = null;
    if (targetObjectSlug && targetRecordId) {
      proposal = await wave6.createAgentProposal(agentCtx, {
        kind: 'opt_out_compliance',
        intent: classification.intent,
        confidenceBps: classification.confidenceBps,
        risk: 'low',
        status: 'executed',
        objectSlug: targetObjectSlug,
        recordId: targetRecordId,
        dealId: resolvedDealId,
        personId: resolvedPersonId,
        headline: classification.headline,
        rationale: classification.rationale,
        payload: {
          from_email: input.fromEmail,
          subject: input.subject,
          extracted_signals: classification.extractedSignals,
          stopped_cadence_ids: complianceEnforcement?.stoppedCadenceIds ?? [],
        },
      });
    }

    if (deps.onEvent) {
      await deps.onEvent(ctx.orgId, 'crm_consent_optout_enforced', {
        from_email: input.fromEmail,
        person_id: resolvedPersonId,
        deal_id: resolvedDealId,
        stopped_cadences: complianceEnforcement?.stoppedCadenceIds.length ?? 0,
        occurred_at: new Date().toISOString(),
      });
    }

    return {
      classification,
      resolvedPersonId,
      resolvedDealId,
      proposal,
      complianceEnforcement,
      createdTaskId: null,
    };
  }

  // Persist governed proposal onto /today & log activity
  let proposal: Record<string, unknown> | null = null;
  let createdTaskId: string | null = null;

  if (targetObjectSlug && targetRecordId) {
    proposal = await wave6.createAgentProposal(agentCtx, {
      kind: classification.proposalKind,
      intent: classification.intent,
      confidenceBps: classification.confidenceBps,
      risk: classification.risk,
      status: 'pending',
      objectSlug: targetObjectSlug,
      recordId: targetRecordId,
      dealId: resolvedDealId,
      personId: resolvedPersonId,
      headline: classification.headline,
      rationale: classification.rationale,
      draftReplySubject: classification.draftReplySubject,
      draftReplyText: classification.draftReplyText,
      payload: {
        from_email: input.fromEmail,
        subject: input.subject,
        thread_id: input.threadId ?? null,
        external_message_id: input.externalMessageId ?? null,
        extracted_signals: classification.extractedSignals,
      },
    });

    await deps.repo.createActivity(agentCtx, {
      object_slug: targetObjectSlug,
      record_id: targetRecordId,
      kind: 'note',
      summary: `[Reply Agent · ${classification.intent}] ${classification.headline}`,
      body_text: `${classification.rationale}\n\nInbound message (${input.fromEmail}): ${input.bodyText.slice(0, 600)}`,
    });

    if (
      classification.intent === 'ready_to_sign' ||
      classification.intent === 'pricing_objection' ||
      classification.intent === 'procurement_handoff'
    ) {
      const task = await deps.repo.createTask(agentCtx, {
        object_slug: targetObjectSlug,
        record_id: targetRecordId,
        title: `[Reply Agent] ${classification.headline}`,
        priority: classification.urgency === 'urgent' ? 'urgent' : 'high',
        assignee_id: deal?.owner_id ? String(deal.owner_id) : ctx.actorId,
        due_at: new Date(Date.now() + 8 * 3_600_000).toISOString(),
      });
      createdTaskId = String(task.id);
    }
  }

  if (deps.onEvent) {
    await deps.onEvent(ctx.orgId, 'crm_reply_intent_classified', {
      intent: classification.intent,
      confidence_bps: classification.confidenceBps,
      risk: classification.risk,
      from_email: input.fromEmail,
      deal_id: resolvedDealId,
      person_id: resolvedPersonId,
      proposal_id: proposal ? String(proposal.id) : null,
      headline: classification.headline,
      occurred_at: new Date().toISOString(),
    });
  }

  return {
    classification,
    resolvedPersonId,
    resolvedDealId,
    proposal,
    createdTaskId,
  };
}
