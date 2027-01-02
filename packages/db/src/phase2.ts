import type { Pool } from 'pg';
import type { ActorContext, CrmRepository } from './repository.js';
import * as estateMesh from './domains/estate-mesh.js';
import * as mailboxes from './domains/mailboxes.js';
import * as portalsBookings from './domains/portals-bookings.js';
import * as publicQuotes from './domains/public-quotes.js';
import * as revenueAnalytics from './domains/revenue-analytics.js';
import * as workspaceSettings from './domains/workspace-settings.js';

export type { IngestedInbound, RedactedSyncMessageInput } from './domains/mailboxes.js';
export {
  acceptPublicQuoteOnClient,
  type AcceptPublicQuoteInput,
  type AcceptPublicQuoteOptions,
  type AcceptPublicQuoteResult,
} from './domains/public-quotes.js';
export type { OriginBucketSourceData } from './domains/revenue-analytics.js';

export class CrmPhase2Repository {
  constructor(
    private readonly pool: Pool,
    private readonly core: CrmRepository,
  ) {}

  // =========================================================================
  // LANE 1: REP MAILBOXES, PRIVACY-TIER SYNC & DAILY-CAP OUTBOUND
  // =========================================================================

  listMailboxes(ctx: ActorContext) {
    return mailboxes.listMailboxes(this.pool, ctx);
  }

  getMailbox(ctx: ActorContext, mailboxId: string) {
    return mailboxes.getMailbox(this.pool, ctx, mailboxId);
  }

  createMailbox(ctx: ActorContext, input: Parameters<typeof mailboxes.createMailbox>[2]) {
    return mailboxes.createMailbox(this.pool, ctx, input);
  }

  ingestMailboxMessages(
    ctx: ActorContext,
    mailboxId: string,
    messages: mailboxes.RedactedSyncMessageInput[],
    nextCursor?: Record<string, unknown>,
  ) {
    return mailboxes.ingestMailboxMessages(this.pool, ctx, mailboxId, messages, nextCursor);
  }

  getRecipientConsentAndDailyCount(ctx: ActorContext, mailboxId: string, toEmail: string) {
    return mailboxes.getRecipientConsentAndDailyCount(this.pool, ctx, mailboxId, toEmail);
  }

  recordOutboundMailboxSendEvent(
    ctx: ActorContext,
    input: Parameters<typeof mailboxes.recordOutboundMailboxSendEvent>[2],
  ) {
    return mailboxes.recordOutboundMailboxSendEvent(this.pool, ctx, input);
  }

  beginOutboundMailboxSend(
    ctx: ActorContext,
    input: Parameters<typeof mailboxes.beginOutboundMailboxSend>[2],
  ) {
    return mailboxes.beginOutboundMailboxSend(this.pool, ctx, input);
  }

  cancelPendingOutboundMailboxSend(
    ctx: ActorContext,
    input: Parameters<typeof mailboxes.cancelPendingOutboundMailboxSend>[2],
  ) {
    return mailboxes.cancelPendingOutboundMailboxSend(this.pool, ctx, input);
  }

  finalizeOutboundMailboxSend(
    ctx: ActorContext,
    input: Parameters<typeof mailboxes.finalizeOutboundMailboxSend>[2],
  ) {
    return mailboxes.finalizeOutboundMailboxSend(this.pool, ctx, input);
  }

  recordUncertainOutboundMailboxSend(
    ctx: ActorContext,
    input: Parameters<typeof mailboxes.recordUncertainOutboundMailboxSend>[2],
  ) {
    return mailboxes.recordUncertainOutboundMailboxSend(this.pool, ctx, input);
  }

  // =========================================================================
  // PUBLIC ASTRO PORTALS (SIGNED TOKENS, QUOTE ROOM, LEAD FORM, BOOKING)
  // =========================================================================

  createPortalToken(ctx: ActorContext, input: Parameters<typeof portalsBookings.createPortalToken>[2]) {
    return portalsBookings.createPortalToken(this.pool, ctx, input);
  }

  findActiveQuoteRoomToken(ctx: ActorContext, quoteId: string, tokenSha256: string) {
    return portalsBookings.findActiveQuoteRoomToken(this.pool, ctx, quoteId, tokenSha256);
  }

  resolvePortalToken(
    orgId: string,
    tokenSha256: string,
    expectedKind: 'quote_room' | 'lead_form' | 'booking_link',
  ) {
    return portalsBookings.resolvePortalToken(this.pool, orgId, tokenSha256, expectedKind);
  }

  listPortalTokens(ctx: ActorContext, kind?: 'quote_room' | 'lead_form' | 'booking_link') {
    return portalsBookings.listPortalTokens(this.pool, ctx, kind);
  }

  revokePortalToken(ctx: ActorContext, id: string) {
    return portalsBookings.revokePortalToken(this.pool, ctx, id);
  }

  getPublicLeadForm(orgId: string, tokenSha256: string) {
    return portalsBookings.getPublicLeadForm(this.pool, orgId, tokenSha256);
  }

  getPublicQuoteRoom(orgId: string, tokenSha256: string) {
    return publicQuotes.getPublicQuoteRoom(this.pool, orgId, tokenSha256);
  }

  acceptPublicQuote(
    orgId: string,
    tokenSha256: string,
    input: publicQuotes.AcceptPublicQuoteInput,
    opts?: publicQuotes.AcceptPublicQuoteOptions,
  ) {
    return publicQuotes.acceptPublicQuote(this.pool, orgId, tokenSha256, input, opts);
  }

  reconcileFullySignedQuote(
    orgId: string,
    quoteId: string,
    opts?: Parameters<typeof publicQuotes.reconcileFullySignedQuote>[3],
  ) {
    return publicQuotes.reconcileFullySignedQuote(this.pool, orgId, quoteId, opts);
  }

  createPublicBooking(
    orgId: string,
    tokenSha256: string,
    input: Parameters<typeof portalsBookings.createPublicBooking>[4],
    opts?: Parameters<typeof portalsBookings.createPublicBooking>[5],
  ) {
    return portalsBookings.createPublicBooking(this.pool, this.core, orgId, tokenSha256, input, opts);
  }

  pauseActiveCadencesForPerson(orgId: string, personId: string, reason?: string) {
    return portalsBookings.pauseActiveCadencesForPerson(this.pool, orgId, personId, reason);
  }

  findTrackerTarget(orgId: string, input: { email?: string; domain?: string }) {
    return portalsBookings.findTrackerTarget(this.pool, orgId, input);
  }

  // =========================================================================
  // WORKSPACE SETTINGS & FUNNEL / REVENUE ANALYTICS
  // =========================================================================

  getWebsiteFunnelAnalytics(ctx: ActorContext) {
    return revenueAnalytics.getWebsiteFunnelAnalytics(this.pool, ctx);
  }

  getPortalBranding(orgId: string) {
    return workspaceSettings.getPortalBranding(this.pool, orgId);
  }

  upsertPortalBranding(
    ctx: ActorContext,
    branding: Parameters<typeof workspaceSettings.upsertPortalBranding>[2],
  ) {
    return workspaceSettings.upsertPortalBranding(this.pool, ctx, branding);
  }

  getGtmScoringPolicy(orgId: string) {
    return workspaceSettings.getGtmScoringPolicy(this.pool, orgId);
  }

  upsertGtmScoringPolicy(
    ctx: ActorContext,
    policy: Parameters<typeof workspaceSettings.upsertGtmScoringPolicy>[2],
  ) {
    return workspaceSettings.upsertGtmScoringPolicy(this.pool, ctx, policy);
  }

  getRenewalRadarSourceData(ctx: ActorContext) {
    return revenueAnalytics.getRenewalRadarSourceData(this.pool, ctx);
  }

  getGtmOriginBucketSourceData(ctx: ActorContext) {
    return revenueAnalytics.getGtmOriginBucketSourceData(this.pool, ctx);
  }

  getDealThreadingSourceData(ctx: ActorContext) {
    return revenueAnalytics.getDealThreadingSourceData(this.pool, ctx);
  }

  getCommercialEligibilityFlags(ctx: ActorContext, personIds: readonly string[]) {
    return revenueAnalytics.getCommercialEligibilityFlags(this.pool, ctx, personIds);
  }

  // =========================================================================
  // DEEP ARCHWAY ESTATE MESH (COMMERCE B2B, SUBSCRIPTIONS, HELPDESK)
  // =========================================================================

  syncCommerceOrder(ctx: ActorContext, input: Parameters<typeof estateMesh.syncCommerceOrder>[2]) {
    return estateMesh.syncCommerceOrder(this.pool, ctx, input);
  }

  syncSubscriptionRenewal(
    ctx: ActorContext,
    input: Parameters<typeof estateMesh.syncSubscriptionRenewal>[2],
  ) {
    return estateMesh.syncSubscriptionRenewal(this.pool, ctx, input);
  }

  syncHelpdeskTicket(ctx: ActorContext, input: Parameters<typeof estateMesh.syncHelpdeskTicket>[2]) {
    return estateMesh.syncHelpdeskTicket(this.pool, ctx, input);
  }

  // =========================================================================
  // SEMANTIC LAYER V3 LIVE REVENUE ANALYTICS ROLLUP (POSTGRES 18 / DUCKDB)
  // =========================================================================

  getRevenueAnalytics(ctx: ActorContext, opts?: { quarter?: string }) {
    return revenueAnalytics.getRevenueAnalytics(this.pool, ctx, opts);
  }
}
