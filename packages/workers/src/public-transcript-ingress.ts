import { createHmac } from 'node:crypto';
import { normalizeEmail } from '@archwayai/crm-contracts';
import { CrmDomainError } from '@archwayai/crm-db';
import { extractBusinessDomain } from './enrichment.js';
import {
  TRANSCRIPT_PROVIDERS,
  verifyTranscriptWebhookSignature,
  type NormalizedCallTranscript,
  type TranscriptProvider,
} from './transcript-connectors.js';

/**
 * Gives each org and provider its own secret without storing one. Refuses an empty master secret,
 * because anyone could derive the result and sign webhooks for any org.
 */
export function deriveOrgTranscriptWebhookSecret(
  masterSecret: string,
  orgId: string,
  provider: TranscriptProvider,
): string {
  if (!masterSecret?.trim()) {
    throw new CrmDomainError(500, 'TRANSCRIPT_WEBHOOK_SECRET_MISSING', 'Transcript webhook master secret is not configured');
  }
  if (!orgId) {
    throw new CrmDomainError(422, 'TRANSCRIPT_WEBHOOK_ORG_MISSING', 'Transcript webhook secret needs an org id');
  }
  if (!TRANSCRIPT_PROVIDERS.includes(provider)) {
    throw new CrmDomainError(422, 'UNKNOWN_TRANSCRIPT_PROVIDER', `Unknown transcript provider '${String(provider)}'`);
  }
  return createHmac('sha256', masterSecret)
    .update(`archway-crm:transcript-webhook:v1:${orgId}:${provider}`)
    .digest('hex');
}

/** False, never an exception, for unknown providers and missing configuration, since callers are unauthenticated. */
export function verifyPublicTranscriptWebhook(input: {
  masterSecret: string;
  orgId: string;
  provider: TranscriptProvider;
  rawBody: string;
  signatureHeader: string | undefined;
}): boolean {
  let secret: string;
  try {
    secret = deriveOrgTranscriptWebhookSecret(input.masterSecret, input.orgId, input.provider);
  } catch {
    return false;
  }
  return verifyTranscriptWebhookSignature({
    provider: input.provider,
    rawBody: input.rawBody,
    signatureHeader: input.signatureHeader,
    secret,
  });
}

export interface OpenDealMatchCandidate {
  deal_id: string;
  deal_title: string;
  stage_slug: string;
  company_domain?: string | null;
  participant_emails: string[];
}

export type TranscriptMatchKind = 'attendee_email' | 'company_domain';

export interface TranscriptReviewCard {
  headline: string;
  rationale: string;
  payload: {
    provider: TranscriptProvider;
    external_call_id: string;
    call_title: string;
    occurred_at: string | null;
    external_participant_emails: string[];
    matched_by: TranscriptMatchKind | null;
    candidate_deals: Array<{ deal_id: string; deal_title: string; stage_slug: string; matched_value: string }>;
  };
}

export type TranscriptDealResolution =
  | {
      status: 'matched';
      deal_id: string;
      deal_title: string;
      matched_by: TranscriptMatchKind;
      matched_value: string;
      confidence_bps: number;
    }
  | {
      status: 'needs_review';
      reason: 'no_matching_deal' | 'ambiguous_multiple_deals';
      candidate_deal_ids: string[];
      review_card: TranscriptReviewCard;
    };

const CONFIDENCE_BPS: Record<TranscriptMatchKind, number> = { attendee_email: 9600, company_domain: 8800 };

interface DealMatch {
  deal: OpenDealMatchCandidate;
  value: string;
}

/** One match per distinct deal, since callers may list a deal once per contact. */
function matchDeals(
  candidates: OpenDealMatchCandidate[],
  findValue: (deal: OpenDealMatchCandidate) => string | undefined,
): DealMatch[] {
  const matches = new Map<string, DealMatch>();
  for (const deal of candidates) {
    const value = findValue(deal);
    if (value && !matches.has(deal.deal_id)) matches.set(deal.deal_id, { deal, value });
  }
  return [...matches.values()];
}

/**
 * Attaches a call to a deal only when exactly one deal fits. Two deals tied on attendee email stay
 * ambiguous: a weaker domain match must not break the tie.
 */
export function resolveTranscriptTargetDeal(
  normalized: NormalizedCallTranscript,
  candidates: OpenDealMatchCandidate[],
  opts: { internalDomains?: string[] } = {},
): TranscriptDealResolution {
  const internal = (opts.internalDomains ?? []).map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  const external = new Map<string, string>();
  for (const participant of normalized.participants) {
    const email = normalizeEmail(participant.email);
    if (!email) continue;
    const domain = extractBusinessDomain(null, email);
    if (domain && !internal.some((d) => domain === d || domain.endsWith(`.${d}`))) external.set(email, domain);
  }
  const domains = new Set(external.values());

  let matchedBy: TranscriptMatchKind = 'attendee_email';
  let matches = matchDeals(candidates, (deal) =>
    deal.participant_emails
      .map((raw) => normalizeEmail(raw))
      .find((email): email is string => Boolean(email && external.has(email))),
  );
  if (matches.length === 0) {
    matchedBy = 'company_domain';
    matches = matchDeals(candidates, (deal) => {
      const domain = extractBusinessDomain(deal.company_domain);
      return domain && domains.has(domain) ? domain : undefined;
    });
  }

  const [only] = matches;
  if (only && matches.length === 1) {
    return {
      status: 'matched',
      deal_id: only.deal.deal_id,
      deal_title: only.deal.deal_title,
      matched_by: matchedBy,
      matched_value: only.value,
      confidence_bps: CONFIDENCE_BPS[matchedBy],
    };
  }

  const ambiguous = matches.length > 1;
  const callTitle = normalized.title.slice(0, 120);
  const attendees = [...external.keys()];
  return {
    status: 'needs_review',
    reason: ambiguous ? 'ambiguous_multiple_deals' : 'no_matching_deal',
    candidate_deal_ids: matches.map((m) => m.deal.deal_id),
    review_card: {
      headline: ambiguous ? `Choose a deal for "${callTitle}"` : `No open deal found for "${callTitle}"`,
      rationale: ambiguous
        ? `${matches.length} open deals match this call by ${matchedBy === 'attendee_email' ? 'attendee email' : 'company domain'}: ${matches.map((m) => m.deal.deal_title).join(', ')}.`
        : attendees.length > 0
          ? `No open deal matches the external attendees: ${attendees.join(', ')}.`
          : 'The call lists no external attendee with a business email address.',
      payload: {
        provider: normalized.provider,
        external_call_id: normalized.externalCallId,
        call_title: normalized.title,
        occurred_at: normalized.occurredAt,
        external_participant_emails: attendees,
        matched_by: ambiguous ? matchedBy : null,
        candidate_deals: matches.map(({ deal, value }) => ({
          deal_id: deal.deal_id,
          deal_title: deal.deal_title,
          stage_slug: deal.stage_slug,
          matched_value: value,
        })),
      },
    },
  };
}
