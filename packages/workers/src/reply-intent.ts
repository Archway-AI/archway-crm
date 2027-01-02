import {
  applyPrivacyTier,
  extractAuthoredReplyText,
  mailboxReplyContent,
  normalizeInboundText,
  type MailboxPrivacyTier,
  type MailContentStatus,
  type SyncedEmailMessage,
} from '@archwayai/crm-mail';
import { CrmWave6Repository, type ActorContext } from '@archwayai/crm-db';
import type { CrmAiClient, CrmAiExecutionMeta } from './ai-gateway.js';
import type { CrmWorkerDeps } from './index.js';

const STANDALONE_OPT_OUT =
  /^(?:please\s+)?(?:stop|unsubscribe|opt[\s-]?out|remove(?:\s+(?:me|us))?|no\s+more)(?:\s+please)?$/i;
const REJECTION_CONTEXT =
  /\b(?:not\s+interested|no\s+longer\s+interested|no\s+thanks?|no\s+thank\s+you)\b/i;
const POLITE_OR_GREETING_CLAUSE =
  /^(?:hi|hello|hey|dear\s+\S+|thanks?(?:\s+so\s+much)?|thank\s+you(?:\s+very\s+much)?|please|regards|best|cheers)$/i;
const POLITE_STOP_CLAUSE = /^(?:please\s+stop|stop\s+please)(?:\s+now)?$/i;
const BARE_STOP_CLAUSE = /^(?:please\s+)?stop(?:\s+(?:please|now))?$/i;
const OPT_OUT_POSITIVE =
  /\b(unsubscribe(?:\s+(?:me|us))?|opt(?:\s+(?:me|us))?[\s-]+out|opt[\s-]?out|remove\s+(?:me|us|my\s+(?:email(?:\s+address)?|address|team|company|org(?:anization)?)|our\s+(?:email(?:\s+address(?:es)?)?|address(?:es)?|team|company|org(?:anization)?)|this\s+(?:email(?:\s+address)?|address))(?:\s+from\s+(?:this|your|the)\s+(?:mailing\s+|email\s+|contact\s+|outreach\s+)?list)?|delete\s+(?:my|our|this)\s+(?:email(?:\s+address)?|address)|take\s+(?:me|us|my\s+(?:email(?:\s+address)?|address)|our\s+(?:email(?:\s+address(?:es)?)?|address(?:es)?)|this\s+(?:email(?:\s+address)?|address))\s+off(?:\s+(?:this|your|the)\s+(?:mailing\s+|email\s+|contact\s+|outreach\s+)?list)?|stop\s+(?:emailing|messaging|contacting|reaching\s+out(?:\s+to)?|sending(?:\s+(?:me|us))?(?:\s+(?:any(?:\s*more)?|more|further|future|these|your))?\s+(?:emails?|e-?mails?|messages?|mail|outreach)))\b/i;
const OPT_OUT_DIRECTIVE =
  /\b((?:do\s+not|don't|never)\s+(?:contact|email|message|reach\s+out(?:\s+to)?|send(?:\s+(?:me|us))?(?:\s+(?:any(?:\s*more)?|more|further|future|these|your))?\s+(?:emails?|e-?mails?|messages?|mail|outreach))|(?:do\s+not|don't|no\s+longer)\s+want(?:\s+to\s+(?:receive|get))?(?:\s+(?:any(?:\s*more)?|more|further|future|additional|these|your))?\s+(?:emails?|e-?mails?|messages?|mail|outreach|correspondence|communications?)|(?:do\s+not|don't)\s+want\s+to\s+be\s+(?:emailed|contacted|messaged|on\s+(?:this|your|the)\s+(?:mailing\s+|email\s+)?list)|no\s+more\s+(?:emails?|e-?mails?|messages?|mail|outreach))\b/i;
const AMBIGUOUS_OPT_OUT_CANDIDATE =
  /\b((?:not\s+sure|don't\s+know|confused)\s+why\s+(?:i(?:'m|\s+am)|we(?:'re|\s+are)|this\s+(?:email|address)\s+is)\s+on\s+(?:this|your|the)\s+(?:mailing\s+|email\s+)?list|why\s+(?:am\s+i|are\s+we)\s+(?:on\s+(?:this|your|the)\s+(?:mailing\s+|email\s+)?list|getting\s+(?:these|your)\s+(?:emails?|messages?)|receiving\s+(?:these|your)\s+(?:emails?|messages?))|how\s+did\s+you\s+get\s+(?:my|our|this)\s+(?:email(?:\s+address)?|address|contact)|wrong\s+(?:person|email|address|recipient)[^.!?\n]{0,80}\b(?:stop|sending|emails?|mail|list|outreach|remove|address)\b|(?:stop|pause|hold\s+off(?:\s+on)?)\s+(?:sending|outreach|these\s+emails?)(?:\s+to\s+(?:this|my|our)\s+(?:email(?:\s+address)?|address))?|how\s+(?:do|can|would|should|to)\s+(?:i|we)\s+(?:opt[\s-]?out|unsubscribe)|where\s+(?:do|can)\s+(?:i|we)\s+(?:opt[\s-]?out|unsubscribe)|(?:opt[\s-]?out|unsubscribe)\s+from\s+(?:your\s+)?(?:product\s+)?(?:notifications?|alerts?|digests?)|is\s+there\s+a\s+way\s+to\s+(?:opt[\s-]?out|unsubscribe)|should\s+(?:i|we)\s+(?:opt[\s-]?out|unsubscribe)|too\s+many\s+(?:emails?|messages?))\b/i;

const CONTEXTUAL_UNSUB_QUESTION_BEFORE_RE =
  /\b(?:how\s+(?:do|can|would|should|to)\s+(?:i|we|you|users?|someone)?|where\s+(?:do|can)\s+(?:i|we)|can\s+you\s+(?:show|tell)\s+(?:me|us)\s+how\s+to|is\s+there\s+a\s+way\s+to|should\s+(?:i|we)|would\s+(?:i|we)\s+need\s+to)\s*$/i;
const PRODUCT_NOTIFICATION_UNSUB_AFTER_RE =
  /^from\s+(?:your\s+|these\s+|the\s+)?(?:product\s+)?(?:notifications?|alerts?|digests?)\b/i;

function extractAuthorReplyLines(body: string): string[] {
  return extractAuthoredReplyText(body).authoredLines;
}

function explicitOptOut(
  subject: string,
  body: string,
  opts?: { bodyAvailable?: boolean },
): string | undefined {
  // Reply and forward subjects may describe the previous message. Check the sender's own lines.
  const lines = extractAuthorReplyLines(body);
  const normalizedSubject = normalizeInboundText(subject).trim();
  if (normalizedSubject && !/^\s*(?:re|fw|fwd):/i.test(normalizedSubject)) {
    lines.unshift(normalizedSubject);
  } else if (normalizedSubject && opts?.bodyAvailable === false && lines.length === 0) {
    const strippedSubject = normalizedSubject.replace(/^(?:\s*(?:re|fw|fwd):\s*)+/i, '').trim();
    if (strippedSubject) lines.unshift(strippedSubject);
  }

  for (const line of lines) {
    const compactLine = line.replace(/^[\s"'`(*\-•]+|[\s"'`)*.,!?;:]+$/g, '').trim();
    const standalone = STANDALONE_OPT_OUT.exec(compactLine);
    if (standalone) return standalone[0];

    const hasRejectionContext = REJECTION_CONTEXT.test(line);
    const clauses = line
      .split(/[.!?;,]+/)
      .map((rawClause) => rawClause.trim())
      .filter(Boolean);
    const otherClausesOnlyPolite = (skipIdx: number): boolean =>
      clauses.every((c, idx) => idx === skipIdx || POLITE_OR_GREETING_CLAUSE.test(c));

    for (let idx = 0; idx < clauses.length; idx += 1) {
      const clause = clauses[idx]!;

      if (POLITE_STOP_CLAUSE.test(clause)) {
        return clause;
      }

      if (BARE_STOP_CLAUSE.test(clause) && (hasRejectionContext || otherClausesOnlyPolite(idx))) {
        return clause;
      }

      const directiveMatch = OPT_OUT_DIRECTIVE.exec(clause);
      if (directiveMatch) {
        const beforeDirective = clause.slice(0, directiveMatch.index).trim();
        if (!/\bif\s+(?:you|they|we)\s*$/i.test(beforeDirective)) {
          return directiveMatch[0];
        }
      }

      const match = OPT_OUT_POSITIVE.exec(clause);
      if (!match) continue;
      const before = clause.slice(0, match.index).trim();
      const after = clause.slice(match.index + match[0].length).trim();
      if (/\b(?:not|never|no\s+longer|don't|didn't|cannot|can't|won't|wouldn't|shouldn't)\b/i.test(before)) continue;
      if (CONTEXTUAL_UNSUB_QUESTION_BEFORE_RE.test(before)) continue;
      if (PRODUCT_NOTIFICATION_UNSUB_AFTER_RE.test(after)) continue;
      if (/\b(?:to|or|click|reply|type|select|link|the)$/i.test(before) && !/\b(?:(?:want|like|need|wish)(?: you)?|writing|asking|requesting|trying) to$/i.test(before)) continue;
      if (/^(?:link|button|page|option|here|click|by|at|https?:|instructions)/i.test(after)) continue;
      return match[0];
    }
  }
}

function ambiguousOptOutCandidate(
  subject: string,
  body: string,
  opts?: { bodyAvailable?: boolean },
): string | undefined {
  const lines = extractAuthorReplyLines(body);
  const normalizedSubject = normalizeInboundText(subject).trim();
  if (normalizedSubject && !/^\s*(?:re|fw|fwd):/i.test(normalizedSubject)) {
    lines.unshift(normalizedSubject);
  } else if (normalizedSubject && opts?.bodyAvailable === false && lines.length === 0) {
    const strippedSubject = normalizedSubject.replace(/^(?:\s*(?:re|fw|fwd):\s*)+/i, '').trim();
    if (strippedSubject) lines.unshift(strippedSubject);
  }

  for (const line of lines) {
    const match = AMBIGUOUS_OPT_OUT_CANDIDATE.exec(line);
    if (!match) continue;
    const before = line.slice(0, match.index).trim();
    if (/\b(?:don't|do\s+not|never|didn't|won't|not)\s*$/i.test(before)) continue;
    return match[0];
  }
  return undefined;
}

export function prepareMailboxMessage(message: SyncedEmailMessage, tier: MailboxPrivacyTier) {
  const redacted = applyPrivacyTier(message, tier);
  if (message.direction !== 'inbound') return redacted;
  if (explicitOptOut(message.subject, message.bodyText ?? '', { bodyAvailable: redacted.bodyAvailable })) {
    return { ...redacted, explicitOptOut: true };
  }
  const reviewPhrase = ambiguousOptOutCandidate(message.subject, message.bodyText ?? '', {
    bodyAvailable: redacted.bodyAvailable,
  });
  if (reviewPhrase) {
    return { ...redacted, complianceReviewRequired: true, complianceReviewPhrase: reviewPhrase };
  }
  return redacted;
}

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
  requiresComplianceReview?: boolean;
  headline: string;
  rationale: string;
  extractedSignals: {
    mentionedDiscountPct?: number;
    netTermsDays?: number;
    poNumber?: string;
    procurementEmails: string[];
    mentionsSecurityReview: boolean;
    optOutPhrase?: string;
    complianceReviewPhrase?: string;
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
  withdrawalRecorded?: boolean;
}): ReplyIntentClassification {
  const authored = extractAuthoredReplyText(input.bodyText);
  const authoredBody = authored.authoredText;
  const isQuotedOnlyReply = authored.authoredLines.length === 0 && authored.hasQuotedHistory;
  const normalizedSubject = normalizeInboundText(input.subject).trim();
  const cueSubject = isQuotedOnlyReply && /^\s*(?:re|fw|fwd):/i.test(normalizedSubject) ? '' : normalizedSubject;
  const combined = `${cueSubject}\n${authoredBody}`;
  const lower = combined.toLowerCase();
  const baseSubject = input.subject.trim()
    ? /^re:/i.test(input.subject.trim())
      ? input.subject.trim()
      : `Re: ${input.subject.trim()}`
    : `Re: ${input.dealTitle ?? 'Your Archway inquiry'}`;
  const dealLabel = input.dealTitle || input.companyName || 'this opportunity';

  // Extract structured cues strictly from newly authored content (never quoted thread history)
  const discountMatch = combined.match(/(\d{1,2})\s*%\s*(?:off|discount|reduction|price\s*break)/i);
  const netTermsMatch = combined.match(/\bnet[\s-]?(30|45|60|90)\b/i);
  const poMatch = combined.match(
    /\b(?:po|p\.o\.|purchase\s*order)(?:\s*(?:#|num(?:ber)?|:)\s*|\s+)(?=[A-Z0-9-]*\d)([A-Z0-9-]{3,24})\b/i,
  );
  const allEmails = Array.from(new Set((combined.match(EMAIL_RE) ?? []).map((e) => e.toLowerCase()))).filter(
    (e) => e !== input.fromEmail.trim().toLowerCase(),
  );
  const mentionsSecurityReview = /\b(soc\s*2|security\s+questionnaire|infosec|w-?9|vendor\s+onboarding|dpa|msa)\b/i.test(
    combined,
  );

  // 1. COMPLIANCE FIRST: Unsubscribe / Opt-out
  const optOutPhrase = explicitOptOut(input.subject, input.bodyText);
  if (optOutPhrase || input.withdrawalRecorded) {
    return {
      intent: 'unsubscribe_optout',
      confidenceBps: 9800,
      urgency: 'urgent',
      risk: 'low',
      proposalKind: 'opt_out_compliance',
      headline: `Auto-enforced opt-out for ${input.fromEmail}`,
      rationale: optOutPhrase
        ? `Detected explicit opt-out phrase ("${optOutPhrase}"). Contact consent withdrawn and active cadences halted.`
        : 'Mailbox ingestion recorded a withdrawal and halted active cadences.',
      extractedSignals: {
        procurementEmails: [],
        mentionsSecurityReview: false,
        optOutPhrase,
      },
      draftReplySubject: baseSubject,
      draftReplyText: '',
    };
  }

  // 1b. AMBIGUOUS OPT-OUT CANDIDATE: Hold automated outreach for human compliance review
  const reviewPhrase = ambiguousOptOutCandidate(input.subject, input.bodyText);
  if (reviewPhrase) {
    return {
      intent: 'general_question',
      confidenceBps: 8200,
      urgency: 'high',
      risk: 'high',
      proposalKind: 'opt_out_compliance',
      requiresComplianceReview: true,
      headline: `Review potential opt-out from ${input.fromEmail}`,
      rationale: `Detected ambiguous withdrawal signal ("${reviewPhrase}"). Automated outreach is held pending human compliance review.`,
      extractedSignals: {
        procurementEmails: allEmails,
        mentionsSecurityReview,
        complianceReviewPhrase: reviewPhrase,
      },
      draftReplySubject: baseSubject,
      draftReplyText: '',
    };
  }

  // 1c. QUOTED-HISTORY-ONLY REPLY: insufficient newly authored text (NEVER suppress from quoted footer)
  if (isQuotedOnlyReply) {
    return {
      intent: 'general_question',
      confidenceBps: 5000,
      urgency: 'low',
      risk: 'standard',
      proposalKind: 'reply_response',
      headline: `Quoted-only reply from ${input.fromEmail} on ${dealLabel}`,
      rationale:
        'Inbound reply contained only quoted historical content with insufficient newly authored text; ignored quoted footers without suppressing consent.',
      extractedSignals: {
        procurementEmails: [],
        mentionsSecurityReview: false,
      },
      draftReplySubject: baseSubject,
      draftReplyText: `Thanks for replying regarding ${dealLabel} — it looks like your message came through without new text above the quoted thread. Let me know how I can help.`,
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
    /\b(discount|too\s+(?:high|expensive)|over\s+budget|price\s+break|lower\s+(?:the\s+)?price|competitor\s+(?:quote|pricing)|higher\s+than\s+(?:a\s+)?competitor|sharper\s+(?:[\w-]+\s+)?pric(?:e|ing)|revised\s+quote|net[\s-]?(?:45|60|90)|sharpen\s+(?:your\s+)?pencil|cheaper)\b/i.test(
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

const VALID_REPLY_INTENTS = new Set<BuyerReplyIntent>([
  'unsubscribe_optout',
  'ready_to_sign',
  'pricing_objection',
  'procurement_handoff',
  'timeline_delay',
  'general_question',
]);

function riskPolicyForIntent(intent: BuyerReplyIntent): {
  urgency: ReplyIntentClassification['urgency'];
  risk: ReplyIntentClassification['risk'];
  proposalKind: ReplyIntentClassification['proposalKind'];
} {
  switch (intent) {
    case 'unsubscribe_optout':
      return { urgency: 'urgent', risk: 'low', proposalKind: 'opt_out_compliance' };
    case 'ready_to_sign':
      return { urgency: 'urgent', risk: 'high', proposalKind: 'portal_link_send' };
    case 'pricing_objection':
      return { urgency: 'high', risk: 'high', proposalKind: 'quote_revision' };
    case 'procurement_handoff':
      return { urgency: 'high', risk: 'standard', proposalKind: 'buying_committee_add' };
    case 'timeline_delay':
      return { urgency: 'normal', risk: 'standard', proposalKind: 'reply_response' };
    default:
      return { urgency: 'normal', risk: 'standard', proposalKind: 'reply_response' };
  }
}

/**
 * Classifies buyer reply intent via the configured AI Gateway / frontier LLM,
 * enforcing two hard invariants:
 *   1. Deterministic opt-out compliance ALWAYS runs first (an LLM can never suppress opt-out).
 *   2. Risk tier & Action Ledger gating are derived deterministically from the classified intent.
 * Transparently falls back to `classifyBuyerReplyIntent` on any provider error or malformed JSON.
 */
export async function classifyBuyerReplyWithAi(
  ai: CrmAiClient | undefined,
  input: {
    fromEmail: string;
    subject: string;
    bodyText: string;
    dealTitle?: string | null;
    companyName?: string | null;
  },
): Promise<{ classification: ReplyIntentClassification; aiMeta: CrmAiExecutionMeta }> {
  const deterministic = classifyBuyerReplyIntent(input);

  // HARD COMPLIANCE GUARD: never let an LLM override explicit opt-out phrases or ambiguous compliance review holds
  if (deterministic.intent === 'unsubscribe_optout') {
    return {
      classification: deterministic,
      aiMeta: { provider: 'deterministic', model: 'compliance-guard-v1', usedLlm: false },
    };
  }
  if (deterministic.requiresComplianceReview) {
    return {
      classification: deterministic,
      aiMeta: { provider: 'deterministic', model: 'compliance-review-guard-v1', usedLlm: false },
    };
  }

  if (!ai) {
    return {
      classification: deterministic,
      aiMeta: { provider: 'deterministic', model: 'rule-engine-v1', usedLlm: false },
    };
  }

  try {
    const res = await ai.completeJson({
      systemPrompt:
        'You are a B2B revenue operations classifier for Archway CRM. Classify the inbound buyer email into exactly one intent: unsubscribe_optout, ready_to_sign, pricing_objection, procurement_handoff, timeline_delay, or general_question. Return ONLY strict JSON with keys: intent (string), confidenceBps (integer 5000..9900), headline (string <= 140 chars), rationale (string <= 300 chars), draftReplySubject (string <= 180 chars), draftReplyText (string <= 1200 chars; empty if unsubscribe_optout). Never fabricate prices or promises not present in the email.',
      userPrompt: JSON.stringify({
        from_email: input.fromEmail,
        subject: input.subject,
        deal_title: input.dealTitle ?? null,
        company_name: input.companyName ?? null,
        body_text: input.bodyText.slice(0, 4000),
      }),
      temperature: 0.1,
      maxOutputTokens: 600,
    });

    const rawIntent = String(res.json.intent ?? '').trim() as BuyerReplyIntent;
    // Only an explicit sender instruction can trigger automatic withdrawal.
    if (rawIntent === 'unsubscribe_optout') {
      return { classification: deterministic, aiMeta: { provider: 'deterministic', model: 'compliance-guard-v1', usedLlm: false } };
    }
    if (!VALID_REPLY_INTENTS.has(rawIntent)) {
      throw new Error(`Invalid LLM intent '${rawIntent}'`);
    }
    const policy = riskPolicyForIntent(rawIntent);
    const confNum = Number(res.json.confidenceBps);
    const confidenceBps = Number.isFinite(confNum)
      ? Math.max(5000, Math.min(9900, Math.round(confNum)))
      : deterministic.confidenceBps;

    const classification: ReplyIntentClassification = {
      intent: rawIntent,
      confidenceBps,
      urgency: policy.urgency,
      risk: policy.risk,
      proposalKind: policy.proposalKind,
      headline:
        typeof res.json.headline === 'string' && res.json.headline.trim().length > 0
          ? res.json.headline.trim().slice(0, 180)
          : deterministic.headline,
      rationale:
        typeof res.json.rationale === 'string' && res.json.rationale.trim().length > 0
          ? res.json.rationale.trim().slice(0, 400)
          : deterministic.rationale,
      extractedSignals: deterministic.extractedSignals,
      draftReplySubject:
        typeof res.json.draftReplySubject === 'string' && res.json.draftReplySubject.trim().length > 0
          ? res.json.draftReplySubject.trim().slice(0, 200)
          : deterministic.draftReplySubject,
      draftReplyText:
        typeof res.json.draftReplyText === 'string' && res.json.draftReplyText.trim().length > 0
            ? res.json.draftReplyText.trim().slice(0, 2000)
            : deterministic.draftReplyText,
    };

    return {
      classification,
      aiMeta: {
        provider: res.provider,
        model: res.model,
        usedLlm: true,
        latencyMs: res.latencyMs,
      },
    };
  } catch (err) {
    return {
      classification: deterministic,
      aiMeta: {
        provider: 'deterministic',
        model: 'rule-engine-v1',
        usedLlm: false,
        fallbackReason: err instanceof Error ? err.message.slice(0, 200) : 'LLM call failed',
      },
    };
  }
}

/**
 * Autonomous Deal-Room & Reply-Intent Agent Runner:
 * - Resolves contact + open deal under Postgres 18 FORCE RLS
 * - Classifies buyer intent (frontier AI Gateway / LLM with deterministic compliance floor & fallback)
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
    deterministicOnly?: boolean;
    mailboxEvent?: {
      tier: MailboxPrivacyTier;
      personId: string | null;
      identityResolution?: 'resolved' | 'ambiguous' | 'unresolved';
      ambiguousPersonIds?: string[];
      addressSuppressed?: boolean;
      ambiguousProposalId?: string | null;
      withdrawal?: { personUpdated: boolean; stoppedCadenceIds: string[] };
      bodyAvailable?: boolean;
      bodyOmittedByPrivacyTier?: boolean;
      contentStatus?: MailContentStatus;
      metadataReviewRequired?: boolean;
      metadataReviewProposalId?: string | null;
      complianceReviewRequired?: boolean;
      complianceReviewProposalId?: string | null;
      pausedCadenceIds?: string[];
    };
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
  aiMeta: CrmAiExecutionMeta;
  resolvedPersonId: string | null;
  resolvedDealId: string | null;
  identityResolution?: 'resolved' | 'ambiguous' | 'unresolved';
  ambiguousPersonIds?: string[];
  addressSuppressed?: boolean;
  proposal: Record<string, unknown> | null;
  complianceEnforcement?: { personUpdated: boolean; stoppedCadenceIds: string[] };
  createdTaskId: string | null;
}> {
  if (opts.mailboxEvent) {
    input = { ...input, ...mailboxReplyContent(input, opts.mailboxEvent.tier) };
  }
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
  let identityResolution: 'resolved' | 'ambiguous' | 'unresolved' =
    opts.mailboxEvent?.identityResolution ?? (input.personId ? 'resolved' : 'unresolved');
  let ambiguousPersonIds: string[] = opts.mailboxEvent?.ambiguousPersonIds ?? [];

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
      if (person) identityResolution = 'resolved';
    } catch {
      person = null;
    }
  }
  if (!person || !deal) {
    const resolved = await wave6.resolveContactAndOpenDealByEmail(ctx, input.fromEmail);
    if (!person) {
      person = resolved.person;
      identityResolution = resolved.identityResolution ?? (resolved.person ? 'resolved' : 'unresolved');
      ambiguousPersonIds = resolved.ambiguousPersonIds ?? [];
    }
    if (!deal) deal = resolved.deal;
  }

  const resolvedPersonId = person ? String(person.id) : null;
  if (resolvedPersonId) {
    identityResolution = 'resolved';
  }
  if (opts?.mailboxEvent && opts.mailboxEvent.personId !== resolvedPersonId) {
    throw new Error('Mailbox contact changed before reply classification');
  }
  const resolvedDealId = deal ? String(deal.id) : null;
  const dealTitle = deal?.title ? String(deal.title) : null;
  const targetObjectSlug = resolvedDealId ? 'deal' : resolvedPersonId ? 'person' : null;
  const targetRecordId = resolvedDealId ?? resolvedPersonId;

  // Fail-safe privacy review path: when mailbox privacy mode hid the reply body and subject alone
  // did not trigger explicit opt-out, surface a human-review opt_out_compliance proposal instead of
  // classifying an unreadable reply as an ordinary general question.
  if (
    opts.mailboxEvent?.metadataReviewRequired &&
    !opts.mailboxEvent.withdrawal &&
    !opts.mailboxEvent.addressSuppressed &&
    !explicitOptOut(input.subject, input.bodyText, { bodyAvailable: opts.mailboxEvent.bodyAvailable })
  ) {
    const baseSubject = input.subject.trim()
      ? /^re:/i.test(input.subject.trim())
        ? input.subject.trim()
        : `Re: ${input.subject.trim()}`
      : `Re: ${dealTitle ?? 'Your Archway inquiry'}`;
    const omittedByPrivacy =
      opts.mailboxEvent.bodyOmittedByPrivacyTier === true ||
      opts.mailboxEvent.tier === 'metadata_only' ||
      opts.mailboxEvent.tier === 'subject_and_metadata';
    const contentStatus =
      opts.mailboxEvent.contentStatus ?? (omittedByPrivacy ? 'privacy_redacted' : 'snippet_only');
    const classification: ReplyIntentClassification = {
      intent: 'general_question',
      confidenceBps: 7500,
      urgency: 'high',
      risk: 'high',
      proposalKind: 'opt_out_compliance',
      headline: omittedByPrivacy
        ? `Review inbound reply from ${input.fromEmail} (body hidden by ${opts.mailboxEvent.tier})`
        : `Review inbound reply from ${input.fromEmail} (full body unavailable: ${contentStatus})`,
      rationale: omittedByPrivacy
        ? `Inbound reply from ${input.fromEmail} arrived while mailbox privacy mode (${opts.mailboxEvent.tier}) omitted the full reply body. Automated cadence sends are halted fail-safe on stop-on-reply; review the reply before resuming outreach.`
        : `Inbound reply from ${input.fromEmail} arrived without a full decoded body (content_status: ${contentStatus}). Automated cadence sends are halted fail-safe so opt-out requests beyond a snippet cannot be missed; review the reply before resuming outreach.`,
      extractedSignals: {
        procurementEmails: [],
        mentionsSecurityReview: false,
      },
      draftReplySubject: baseSubject,
      draftReplyText: '',
    };
    const aiMeta: CrmAiExecutionMeta = {
      provider: 'deterministic',
      model: 'privacy-review-guard-v1',
      usedLlm: false,
    };

    let proposal: Record<string, unknown> | null = opts.mailboxEvent.metadataReviewProposalId
      ? {
          id: opts.mailboxEvent.metadataReviewProposalId,
          status: 'pending',
          kind: 'opt_out_compliance',
          intent: 'metadata_only_reply_requires_review',
        }
      : null;

    const reviewPersonId = resolvedPersonId ?? ambiguousPersonIds[0] ?? null;
    const reviewObjectSlug = resolvedDealId ? 'deal' : reviewPersonId ? 'person' : null;
    const reviewRecordId = resolvedDealId ?? reviewPersonId;

    if (!proposal && reviewObjectSlug && reviewRecordId) {
      proposal = await wave6.createAgentProposal(agentCtx, {
        kind: 'opt_out_compliance',
        intent: 'metadata_only_reply_requires_review',
        confidenceBps: classification.confidenceBps,
        risk: 'high',
        status: 'pending',
        objectSlug: reviewObjectSlug,
        recordId: reviewRecordId,
        dealId: resolvedDealId,
        personId: reviewPersonId,
        headline: classification.headline,
        rationale: classification.rationale,
        payload: {
          reason: 'metadata_only_reply_requires_review',
          from_email: input.fromEmail,
          subject: input.subject,
          external_message_id: input.externalMessageId ?? null,
          privacy_tier: opts.mailboxEvent.tier,
          content_status: contentStatus,
          body_available: false,
          body_omitted_by_privacy_tier: omittedByPrivacy,
          paused_cadence_ids: opts.mailboxEvent.pausedCadenceIds ?? [],
          ...(ambiguousPersonIds.length > 0 ? { ambiguous_person_ids: ambiguousPersonIds } : {}),
        },
      });
    }

    if (deps.onEvent) {
      await deps.onEvent(ctx.orgId, 'crm_inbound_reply_metadata_review_required', {
        from_email: input.fromEmail,
        person_id: resolvedPersonId,
        deal_id: resolvedDealId,
        proposal_id: proposal ? String(proposal.id) : null,
        privacy_tier: opts.mailboxEvent.tier,
        content_status: contentStatus,
        reason: 'metadata_only_reply_requires_review',
        body_available: false,
        body_omitted_by_privacy_tier: omittedByPrivacy,
        paused_cadences: opts.mailboxEvent.pausedCadenceIds?.length ?? 0,
        paused_cadence_ids: opts.mailboxEvent.pausedCadenceIds ?? [],
        occurred_at: new Date().toISOString(),
      });
    }

    return {
      classification,
      aiMeta,
      resolvedPersonId,
      resolvedDealId,
      identityResolution,
      ambiguousPersonIds,
      addressSuppressed: false,
      proposal,
      createdTaskId: null,
    };
  }

  let classification: ReplyIntentClassification;
  let aiMeta: CrmAiExecutionMeta;

  if (
    opts.mailboxEvent?.withdrawal ||
    opts.mailboxEvent?.addressSuppressed ||
    opts.mailboxEvent?.tier === 'metadata_only' ||
    opts.deterministicOnly
  ) {
    classification = classifyBuyerReplyIntent({
      ...input,
      dealTitle,
      withdrawalRecorded: Boolean(opts.mailboxEvent?.withdrawal || opts.mailboxEvent?.addressSuppressed),
    });
    aiMeta = { provider: 'deterministic', model: 'rule-engine-v1', usedLlm: false };
  } else if (opts.classifier) {
    classification = await opts.classifier({
      fromEmail: input.fromEmail,
      subject: input.subject,
      bodyText: input.bodyText,
      dealTitle,
    });
    aiMeta = { provider: 'deterministic', model: 'injected-classifier', usedLlm: false };
  } else {
    const out = await classifyBuyerReplyWithAi(deps.ai, {
      fromEmail: input.fromEmail,
      subject: input.subject,
      bodyText: input.bodyText,
      dealTitle,
    });
    classification = out.classification;
    aiMeta = out.aiMeta;
  }

  // Immediate zero-lag compliance enforcement on opt-out
  if (classification.intent === 'unsubscribe_optout') {
    let addressSuppressed = Boolean(opts.mailboxEvent?.addressSuppressed);
    let complianceEnforcement = opts?.mailboxEvent?.withdrawal;

    if (resolvedPersonId && !complianceEnforcement) {
      complianceEnforcement = await wave6.enforceOptOutCompliance(agentCtx, resolvedPersonId, {
        reason: `Inbound unsubscribe / opt-out reply ("${classification.extractedSignals.optOutPhrase ?? 'unsubscribe'}")`,
        dealId: resolvedDealId,
        extraEmails: [input.fromEmail],
      });
      if (complianceEnforcement.personUpdated) {
        addressSuppressed = true;
      }
    }

    const personEnforced = Boolean(resolvedPersonId && complianceEnforcement?.personUpdated);

    if (!addressSuppressed) {
      const supRes = await wave6.suppressInboundUnsubscribeAddress(agentCtx, input.fromEmail, {
        sourcePersonId: resolvedPersonId,
        provenance: 'inbound_unsubscribe',
      });
      addressSuppressed = supRes.suppressed;
    }

    let proposal: Record<string, unknown> | null = null;
    if (personEnforced && targetObjectSlug && targetRecordId) {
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
          ai_provider: aiMeta.provider,
          ai_model: aiMeta.model,
          extracted_signals: classification.extractedSignals,
          stopped_cadence_ids: complianceEnforcement?.stoppedCadenceIds ?? [],
          address_suppressed: addressSuppressed,
        },
      });
    } else if (identityResolution === 'ambiguous' && ambiguousPersonIds.length > 1) {
      if (opts.mailboxEvent?.ambiguousProposalId) {
        proposal = { id: opts.mailboxEvent.ambiguousProposalId, status: 'pending', kind: 'opt_out_compliance' };
      } else {
        proposal = await wave6.createAgentProposal(agentCtx, {
          kind: 'opt_out_compliance',
          intent: 'unsubscribe_optout_ambiguous',
          confidenceBps: classification.confidenceBps,
          risk: 'high',
          status: 'pending',
          objectSlug: 'person',
          recordId: ambiguousPersonIds[0]!,
          personId: ambiguousPersonIds[0]!,
          headline: `Review ambiguous opt-out sender ${input.fromEmail}`,
          rationale: `Inbound unsubscribe from ${input.fromEmail} matched ${ambiguousPersonIds.length} active contacts. The email address was suppressed immediately; review matching contacts to withdraw consent and stop cadences.`,
          payload: {
            from_email: input.fromEmail,
            subject: input.subject,
            ai_provider: aiMeta.provider,
            ai_model: aiMeta.model,
            ambiguous_person_ids: ambiguousPersonIds,
            address_suppressed: addressSuppressed,
          },
        });
      }
    }

    if (deps.onEvent) {
      if (personEnforced) {
        await deps.onEvent(ctx.orgId, 'crm_consent_optout_enforced', {
          from_email: input.fromEmail,
          person_id: resolvedPersonId,
          deal_id: resolvedDealId,
          address_suppressed: addressSuppressed,
          stopped_cadences: complianceEnforcement?.stoppedCadenceIds.length ?? 0,
          occurred_at: new Date().toISOString(),
        });
      } else if (identityResolution === 'ambiguous') {
        await deps.onEvent(ctx.orgId, 'crm_consent_optout_ambiguous', {
          from_email: input.fromEmail,
          person_id: null,
          ambiguous_person_ids: ambiguousPersonIds,
          proposal_id: proposal ? String(proposal.id) : null,
          address_suppressed: addressSuppressed,
          stopped_cadences: 0,
          occurred_at: new Date().toISOString(),
        });
      } else {
        await deps.onEvent(ctx.orgId, 'crm_consent_address_suppressed_only', {
          from_email: input.fromEmail,
          person_id: null,
          deal_id: resolvedDealId,
          address_suppressed: addressSuppressed,
          stopped_cadences: 0,
          occurred_at: new Date().toISOString(),
        });
      }
    }

    return {
      classification,
      aiMeta,
      resolvedPersonId,
      resolvedDealId,
      identityResolution,
      ambiguousPersonIds,
      addressSuppressed,
      proposal,
      complianceEnforcement,
      createdTaskId: null,
    };
  }

  // Persist governed proposal onto /today & log activity
  let proposal: Record<string, unknown> | null = null;
  let createdTaskId: string | null = null;

  const proposalPersonId =
    resolvedPersonId ??
    (classification.requiresComplianceReview && ambiguousPersonIds.length > 0
      ? ambiguousPersonIds[0]!
      : null);
  const proposalObjectSlug = targetObjectSlug ?? (proposalPersonId ? 'person' : null);
  const proposalRecordId = targetRecordId ?? proposalPersonId;

  if (proposalObjectSlug && proposalRecordId) {
    const proposalIntent = classification.requiresComplianceReview ? 'opt_out_review' : classification.intent;
    if (classification.requiresComplianceReview && opts.mailboxEvent?.complianceReviewProposalId) {
      proposal = {
        id: opts.mailboxEvent.complianceReviewProposalId,
        kind: 'opt_out_compliance',
        intent: 'opt_out_review',
        status: 'pending',
      };
    } else {
      proposal = await wave6.createAgentProposal(agentCtx, {
        kind: classification.proposalKind,
        intent: proposalIntent,
        confidenceBps: classification.confidenceBps,
        risk: classification.risk,
        status: 'pending',
        objectSlug: proposalObjectSlug,
        recordId: proposalRecordId,
        dealId: resolvedDealId,
        personId: proposalPersonId,
        headline: classification.headline,
        rationale: classification.rationale,
        draftReplySubject: classification.draftReplySubject,
        draftReplyText: classification.draftReplyText,
        payload: {
          from_email: input.fromEmail,
          subject: input.subject,
          thread_id: input.threadId ?? null,
          external_message_id: input.externalMessageId ?? null,
          ai_provider: aiMeta.provider,
          ai_model: aiMeta.model,
          ...(classification.requiresComplianceReview ? { requires_compliance_review: true } : {}),
          ...(classification.requiresComplianceReview && ambiguousPersonIds.length > 0
            ? { ambiguous_person_ids: ambiguousPersonIds }
            : {}),
          extracted_signals: classification.extractedSignals,
        },
      });
    }

    if (targetObjectSlug && targetRecordId) {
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
  }

  if (deps.onEvent) {
    await deps.onEvent(ctx.orgId, 'crm_reply_intent_classified', {
      intent: classification.intent,
      confidence_bps: classification.confidenceBps,
      risk: classification.risk,
      ai_provider: aiMeta.provider,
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
    aiMeta,
    resolvedPersonId,
    resolvedDealId,
    proposal,
    createdTaskId,
  };
}
