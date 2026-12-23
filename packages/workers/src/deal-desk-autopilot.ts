import type { QueueAgentProposalRequest } from '@archwayai/crm-contracts';
import { CrmDomainError, type ActorContext } from '@archwayai/crm-db';
import type { CrmWorkerDeps } from './index.js';

export const DEFAULT_MAX_AUTO_DISCOUNT_BPS = 1000;

/** The action `/v1/agent-proposals/:id/decide` needs a warrant for before it runs a high-risk proposal. */
const LEDGER_ACTION = 'crm.agent_proposal.execute';

/** `withdrawn` is what `crm_people.consent_state` stores; the others arrive from imports and mail providers. */
const OPTED_OUT_STATES = new Set(['withdrawn', 'unsubscribed', 'do_not_contact']);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface AutopilotMemory {
  category: string;
  summary: string;
}

export type QueueProposalFn = (proposal: Record<string, unknown>) => Promise<Record<string, unknown>>;

export interface AutopilotPricePreview {
  total_cents: number;
  currency: string;
  discount_savings_cents: number;
}

export interface AutopilotSimulation {
  would_pass: boolean;
  violations: string[];
}

export interface PricingObjectionAutopilotInput {
  dealId: string;
  personId?: string;
  buyerEmail: string;
  requestedDiscountBps: number;
  requestedNetTermsDays?: number;
  maxAutoDiscountBps?: number;
  objectionSummary: string;
  items?: Array<{ sku: string; quantity: number }>;
  targetCurrency?: string;
  memories?: AutopilotMemory[];
  pricePreview?: (
    items: Array<{ sku: string; quantity: number; extra_discount_bps?: number }>,
    currency?: string,
  ) => Promise<AutopilotPricePreview>;
  simulate?: (dealId: string, discountBps: number) => Promise<AutopilotSimulation>;
  queueProposal?: QueueProposalFn;
}

export interface PricingObjectionAutopilotResult {
  outcome: 'counter_offer' | 'escalated';
  requestedDiscountBps: number;
  offeredDiscountBps: number;
  maxAutoDiscountBps: number;
  requires_executive_approval: boolean;
  citedMemories: AutopilotMemory[];
  pricing: AutopilotPricePreview | null;
  simulation: AutopilotSimulation | null;
  proposal: QueueAgentProposalRequest;
  /** What `queueProposal` returned, or null when the caller queues `proposal` itself. */
  queued: Record<string, unknown> | null;
}

export interface StaleDealRescueInput {
  dealId: string;
  dealTitle: string;
  daysSinceActivity: number;
  stageSlug: string;
  amountCents: number;
  currency: string;
  primaryContact?: { id?: string; name?: string; email?: string; consentState?: string } | null;
  /** Newest first, as `listAccountMemories` returns them. */
  memories?: AutopilotMemory[];
  queueProposal?: QueueProposalFn;
}

export type StaleDealRescueResult =
  | {
      outcome: 'blocked_opt_out';
      reason: string;
      /** Ready for `CrmRepository.createTask`. */
      suggestedTask: { object_slug: 'deal'; record_id: string; title: string; priority: 'high' };
      proposal: null;
      queued: null;
    }
  | {
      outcome: 'proposed';
      draft: { subject: string; text: string };
      proposal: QueueAgentProposalRequest;
      queued: Record<string, unknown> | null;
    };

/** Generated copy never contains an em-dash, including one carried in from a deal title or memory. */
export function cleanGeneratedCopy(text: string, maxLength = 4000): string {
  return text.replace(/\s*\u2014\s*/g, ', ').trim().slice(0, maxLength).trimEnd();
}

const oneLine = (text: string, maxLength: number) => cleanGeneratedCopy(text.replace(/\s+/g, ' '), maxLength);

const formatPct = (bps: number) => `${bps / 100}%`;

const formatMoney = (cents: number, currency: string) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);

function assertDiscountBps(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 10_000) {
    throw new CrmDomainError(422, 'INVALID_DISCOUNT', `${name} must be between 0 and 10000 bps`);
  }
}

async function queueForToday(
  deps: CrmWorkerDeps,
  ctx: ActorContext,
  proposal: QueueAgentProposalRequest,
  queueProposal: QueueProposalFn | undefined,
): Promise<Record<string, unknown> | null> {
  if (!queueProposal) return null;
  const queued = await queueProposal(proposal);
  if (deps.onEvent) {
    await deps.onEvent(ctx.orgId, 'crm_autopilot_proposal_queued', {
      proposal_id: queued.id ? String(queued.id) : null,
      intent: proposal.intent,
      risk: proposal.risk,
      deal_id: proposal.record_id,
      headline: proposal.headline,
      occurred_at: new Date().toISOString(),
    });
  }
  return queued;
}

function draftPricingReply(input: {
  requestedBps: number;
  offeredBps: number;
  netTermsDays?: number;
  pricing: AutopilotPricePreview | null;
  simulationFailed: boolean;
}): string {
  const { requestedBps, offeredBps, netTermsDays, pricing, simulationFailed } = input;
  const paragraphs = ['Hi,', 'Thank you for the direct feedback on pricing.'];

  if (simulationFailed) {
    paragraphs.push('I am reviewing the options with our team and will come back to you with a revised proposal.');
    return paragraphs.join('\n\n');
  }

  if (offeredBps > 0) {
    const offer =
      offeredBps < requestedBps
        ? `We are not able to match ${formatPct(requestedBps)} on the current scope, but I can offer a discount of ${formatPct(offeredBps)}.`
        : `I can offer the ${formatPct(offeredBps)} discount you asked for on the current scope.`;
    const total = pricing
      ? ` That brings the total to ${formatMoney(pricing.total_cents, pricing.currency)}, a saving of ${formatMoney(pricing.discount_savings_cents, pricing.currency)} against list price.`
      : '';
    paragraphs.push(`${offer}${total}`);
  } else if (requestedBps > 0) {
    paragraphs.push(
      'We are not able to discount the current scope, but I would like to find a structure that works for you.',
    );
  }

  if (netTermsDays) {
    paragraphs.push(
      `Your request for Net-${netTermsDays} payment terms needs a separate finance review. I will confirm that with you as its own item.`,
    );
  }
  paragraphs.push(
    offeredBps > 0
      ? 'If this works for you, reply here and I will prepare the revised quote.'
      : 'Would a short call this week help us work through the options?',
  );
  return paragraphs.join('\n\n');
}

/**
 * Turns a pricing objection into a counter-offer card for `/today`. Always high risk, because the
 * decide route only asks the Action Ledger for a warrant on high-risk proposals.
 */
export async function runPricingObjectionAutopilot(
  deps: CrmWorkerDeps,
  ctx: ActorContext,
  input: PricingObjectionAutopilotInput,
): Promise<PricingObjectionAutopilotResult> {
  const buyerEmail = input.buyerEmail.trim().toLowerCase();
  if (!EMAIL_RE.test(buyerEmail)) {
    throw new CrmDomainError(422, 'INVALID_BUYER_EMAIL', 'buyerEmail must be a valid email address');
  }
  const ceiling = input.maxAutoDiscountBps ?? DEFAULT_MAX_AUTO_DISCOUNT_BPS;
  assertDiscountBps('requestedDiscountBps', input.requestedDiscountBps);
  assertDiscountBps('maxAutoDiscountBps', ceiling);

  // CPQ pricing rejects fractional bps, and rounding must never lift an offer over the ceiling.
  const maxAutoDiscountBps = Math.floor(ceiling);
  const requestedDiscountBps = Math.round(input.requestedDiscountBps);
  const offeredDiscountBps = Math.min(requestedDiscountBps, maxAutoDiscountBps);
  const aboveCeiling = requestedDiscountBps > maxAutoDiscountBps;

  const pricing =
    input.pricePreview && input.items?.length
      ? await input.pricePreview(
          input.items.map((item) => ({ ...item, extra_discount_bps: offeredDiscountBps })),
          input.targetCurrency,
        )
      : null;
  const simulation = input.simulate ? await input.simulate(input.dealId, offeredDiscountBps) : null;
  const simulationFailed = simulation !== null && !simulation.would_pass;
  const requiresExecutiveApproval = aboveCeiling || simulationFailed;
  const citedMemories = (input.memories ?? []).filter((m) => m.category === 'concession').slice(0, 3);

  const rationale = [
    `Buyer objection: "${input.objectionSummary}".`,
    aboveCeiling
      ? `The requested ${formatPct(requestedDiscountBps)} is above the ${formatPct(maxAutoDiscountBps)} policy ceiling, so the counter-offer is capped and needs executive approval.`
      : requestedDiscountBps === 0
        ? 'The buyer did not request a discount.'
        : `The requested ${formatPct(requestedDiscountBps)} is within the ${formatPct(maxAutoDiscountBps)} policy ceiling.`,
    ...citedMemories.map((m) => `Prior concession on file: "${m.summary}".`),
    pricing
      ? `Revised total: ${formatMoney(pricing.total_cents, pricing.currency)}.`
      : 'Revised pricing was not previewed.',
    simulation === null
      ? 'Zero-write simulation was not run.'
      : simulationFailed
        ? `Zero-write simulation failed (${simulation.violations.join('; ') || 'no violation details'}), so the draft makes no offer.`
        : 'Zero-write simulation passed.',
    input.requestedNetTermsDays
      ? `The buyer also asked for Net-${input.requestedNetTermsDays} terms, which the draft does not commit to.`
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  const headline = simulationFailed
    ? `Pricing objection needs review: ${formatPct(offeredDiscountBps)} counter-offer failed simulation`
    : aboveCeiling
      ? `Buyer asked for ${formatPct(requestedDiscountBps)} off: counter at ${formatPct(offeredDiscountBps)} with executive approval`
      : requestedDiscountBps === 0
        ? 'Buyer raised a pricing objection with no discount request: approve reply'
        : `Buyer asked for ${formatPct(requestedDiscountBps)} off: approve ${formatPct(offeredDiscountBps)} counter-offer`;

  const proposal: QueueAgentProposalRequest = {
    kind: 'quote_revision',
    intent: 'pricing_objection',
    risk: 'high',
    confidence_bps: 9000,
    object_slug: 'deal',
    record_id: input.dealId,
    deal_id: input.dealId,
    ...(input.personId ? { person_id: input.personId } : {}),
    headline: oneLine(headline, 200),
    rationale: oneLine(rationale, 4000),
    draft_reply_subject: 'Revised pricing for your review',
    draft_reply_text: cleanGeneratedCopy(
      draftPricingReply({
        requestedBps: requestedDiscountBps,
        offeredBps: offeredDiscountBps,
        netTermsDays: input.requestedNetTermsDays,
        pricing,
        simulationFailed,
      }),
    ),
    payload: {
      // The decide route sends the approved draft to `from_email`.
      from_email: buyerEmail,
      autopilot: 'pricing_objection',
      ledger_action: LEDGER_ACTION,
      requires_executive_approval: requiresExecutiveApproval,
      requested_discount_bps: requestedDiscountBps,
      offered_discount_bps: offeredDiscountBps,
      max_auto_discount_bps: maxAutoDiscountBps,
      requested_net_terms_days: input.requestedNetTermsDays ?? null,
      items: input.items ?? [],
      pricing,
      simulation,
      cited_memories: citedMemories,
    },
  };

  return {
    outcome: requiresExecutiveApproval ? 'escalated' : 'counter_offer',
    requestedDiscountBps,
    offeredDiscountBps,
    maxAutoDiscountBps,
    requires_executive_approval: requiresExecutiveApproval,
    citedMemories,
    pricing,
    simulation,
    proposal,
    queued: await queueForToday(deps, ctx, proposal, input.queueProposal),
  };
}

const MEMORY_TOPICS: Array<[RegExp, string]> = [
  [/\bnet[\s-]?\d{2,3}\b|\bpayment terms?\b/i, 'payment terms'],
  [/\b(?:pric(?:e|es|ing)|discount|budget|cost)\b/i, 'pricing'],
  [/\b(?:security|soc\s?2|infosec|compliance)\b/i, 'the security review'],
  [/\b(?:legal|redlines?|contract|msa|dpa)\b/i, 'the contract terms'],
  [/\bintegrat(?:e|es|ion|ions)\b/i, 'the integration plan'],
  [/\b(?:timeline|rollout|launch|go[\s-]?live|onboarding|implementation)\b/i, 'the rollout timeline'],
];

/**
 * Memories are internal notes, so the buyer sees only the topic, never the note's own words.
 * Competitor notes are skipped outright.
 */
function latestMemoryTopic(memories: AutopilotMemory[]): string | null {
  for (const memory of memories) {
    if (memory.category === 'competitor') continue;
    const topic = MEMORY_TOPICS.find(([pattern]) => pattern.test(memory.summary));
    if (topic) return topic[1];
  }
  return null;
}

/** Drafts a re-engagement note for a quiet deal, unless the contact has opted out of email. */
export async function runStaleDealRescueAutopilot(
  deps: CrmWorkerDeps,
  ctx: ActorContext,
  input: StaleDealRescueInput,
): Promise<StaleDealRescueResult> {
  const contact = input.primaryContact ?? null;
  const consentState = contact?.consentState?.trim().toLowerCase().replace(/[\s-]+/g, '_') || 'unknown';
  if (OPTED_OUT_STATES.has(consentState)) {
    return {
      outcome: 'blocked_opt_out',
      reason: `Primary contact consent state is '${consentState}', so no outbound email was drafted.`,
      suggestedTask: {
        object_slug: 'deal',
        record_id: input.dealId,
        title: oneLine(`Internal account review: ${input.dealTitle} (contact opted out, do not email)`, 240),
        priority: 'high',
      },
      proposal: null,
      queued: null,
    };
  }

  const memories = input.memories ?? [];
  const topic = latestMemoryTopic(memories);
  const stage = input.stageSlug.replace(/[_-]+/g, ' ').trim();
  const firstName = contact?.name?.trim().split(/\s+/)[0];
  const email = contact?.email?.trim().toLowerCase() ?? '';
  const recipient = EMAIL_RE.test(email) ? email : null;

  const draft = {
    subject: oneLine(`Checking in on ${input.dealTitle}`, 300),
    text: cleanGeneratedCopy(
      [
        firstName ? `Hi ${firstName},` : 'Hi,',
        `It has been a little while since we last spoke about ${input.dealTitle}. ${
          topic
            ? `The open item I have from our side is ${topic}, and I would like to get it resolved for you.`
            : `We had reached the ${stage} step, and I would like to help you move it forward.`
        }`,
        'Is this still a priority for your team? If the timing has changed, reply with a better date and I will plan around it.',
      ].join('\n\n'),
    ),
  };

  const rationale = [
    `No activity for ${input.daysSinceActivity} days in the ${stage} stage on a ${formatMoney(input.amountCents, input.currency)} deal.`,
    memories[0] ? `Latest deal memory (${memories[0].category}): "${memories[0].summary}".` : 'No deal memory on file.',
    consentState === 'unknown' ? 'Contact consent is unknown; check it before approving.' : '',
    recipient ? '' : 'No contact email on file, so approving this card will not send anything.',
  ]
    .filter(Boolean)
    .join(' ');

  const proposal: QueueAgentProposalRequest = {
    kind: 'reply_response',
    intent: 'stale_deal_rescue',
    risk: 'standard',
    confidence_bps: 8000,
    object_slug: 'deal',
    record_id: input.dealId,
    deal_id: input.dealId,
    ...(contact?.id ? { person_id: contact.id } : {}),
    headline: oneLine(
      recipient
        ? `Re-engage ${input.dealTitle}: quiet for ${input.daysSinceActivity} days`
        : `Add a contact email to re-engage ${input.dealTitle}: quiet for ${input.daysSinceActivity} days`,
      200,
    ),
    rationale: oneLine(rationale, 4000),
    // A top-level draft makes the card offer "Approve & send reply", which needs someone to send to.
    ...(recipient ? { draft_reply_subject: draft.subject, draft_reply_text: draft.text } : {}),
    payload: {
      ...(recipient ? { from_email: recipient } : { unsent_draft: draft }),
      autopilot: 'stale_deal_rescue',
      ledger_action: LEDGER_ACTION,
      consent_state: consentState,
      days_since_activity: input.daysSinceActivity,
      stage_slug: input.stageSlug,
      amount_cents: input.amountCents,
      currency: input.currency,
      cited_memories: memories.slice(0, 1),
    },
  };

  return {
    outcome: 'proposed',
    draft,
    proposal,
    queued: await queueForToday(deps, ctx, proposal, input.queueProposal),
  };
}
