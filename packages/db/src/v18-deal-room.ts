import type { Pool, PoolClient } from 'pg';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';

export type MilestoneOwnerSide = 'buyer' | 'seller' | 'joint';
export type MilestoneStatus = 'pending' | 'in_progress' | 'completed' | 'blocked';
export type DealRoomAuthorSide = 'buyer' | 'seller';
export type QuoteSignerRole = 'business' | 'legal' | 'finance' | 'executive';
export type QuoteSignerStatus = 'pending' | 'signed' | 'declined';

export interface DealRoomMilestoneRow {
  id: string;
  org_id: string;
  deal_id: string;
  title: string;
  owner_side: MilestoneOwnerSide;
  owner_name: string | null;
  /** Calendar date as YYYY-MM-DD. */
  due_date: string | null;
  status: MilestoneStatus;
  position: number;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface UpsertDealRoomMilestoneInput {
  /** Updates this milestone when set. Omitted fields keep their stored value. */
  id?: string;
  title?: string;
  owner_side?: MilestoneOwnerSide;
  owner_name?: string | null;
  due_date?: string | null;
  status?: MilestoneStatus;
  position?: number;
}

export interface DealRoomCommentRow {
  id: string;
  org_id: string;
  deal_id: string;
  quote_id: string | null;
  author_side: DealRoomAuthorSide;
  author_name: string;
  author_email: string | null;
  body_text: string;
  activity_id: string | null;
  created_at: Date;
}

export interface AddDealRoomCommentInput {
  author_side: DealRoomAuthorSide;
  author_name: string;
  author_email?: string | null;
  body_text: string;
  quote_id?: string | null;
}

export interface QuoteSignerRow {
  id: string;
  org_id: string;
  quote_id: string;
  signer_role: QuoteSignerRole;
  signer_name: string;
  signer_email: string;
  signing_order: number;
  status: QuoteSignerStatus;
  po_number: string | null;
  signed_at: Date | null;
  created_at: Date;
}

export interface QuoteSignerInput {
  signer_role?: QuoteSignerRole;
  signer_name: string;
  signer_email: string;
  /** Defaults to the signer's place in the list. Signers sharing an order may sign in parallel. */
  signing_order?: number;
}

export interface RecordSignerActionInput {
  signer_email: string;
  action?: 'signed' | 'declined';
  po_number?: string | null;
}

export interface SignerActionResult {
  signer: QuoteSignerRow;
  signers: QuoteSignerRow[];
  allSigned: boolean;
  /** Null once everyone has signed, and when a decline has stopped the chain. */
  nextPendingSigner: QuoteSignerRow | null;
  /** True when the signer chain was already fully signed and converged idempotently instead of throwing SIGNER_ALREADY_RECORDED. */
  convergedAlreadySigned?: boolean;
}

const OWNER_SIDES: readonly MilestoneOwnerSide[] = ['buyer', 'seller', 'joint'];
const MILESTONE_STATUSES: readonly MilestoneStatus[] = ['pending', 'in_progress', 'completed', 'blocked'];
const AUTHOR_SIDES: readonly DealRoomAuthorSide[] = ['buyer', 'seller'];
const SIGNER_ROLES: readonly QuoteSignerRole[] = ['business', 'legal', 'finance', 'executive'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_SIGNERS = 20;

const MILESTONE_COLUMNS =
  'id, org_id, deal_id, title, owner_side, owner_name, due_date::text AS due_date, status, position, completed_at, created_at, updated_at';

function invalid(message: string): CrmDomainError {
  return new CrmDomainError(422, 'INVALID_DEAL_ROOM_INPUT', message);
}

function requireText(value: unknown, field: string, max: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw invalid(`${field} is required`);
  if (text.length > max) throw invalid(`${field} must be at most ${max} characters`);
  return text;
}

/** Names land in one-line inbox summaries, so line breaks collapse to spaces. */
function requireName(value: unknown, field: string): string {
  return requireText(typeof value === 'string' ? value.replace(/\s+/g, ' ') : value, field, 160);
}

function optionalText(value: string | null | undefined, field: string, max: number): string | null {
  return value == null || value.trim() === '' ? null : requireText(value, field, max);
}

function requireEmail(value: unknown, field: string): string {
  const email = requireText(value, field, 320).toLowerCase();
  if (!EMAIL_RE.test(email)) throw invalid(`${field} must be a valid email address`);
  return email;
}

function requireOneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (!allowed.includes(value as T)) throw invalid(`${field} must be one of ${allowed.join(', ')}`);
  return value as T;
}

function optionalDate(value: string | null | undefined): string | null {
  if (value == null || value === '') return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw invalid('due_date must be a calendar date (YYYY-MM-DD)');
  }
  return value;
}

function requireInteger(value: number, field: string, min: number): number {
  if (!Number.isInteger(value) || value < min || value > 2_147_483_647) {
    throw invalid(`${field} must be an integer of at least ${min}`);
  }
  return value;
}

function assertCanEdit(ctx: ActorContext): void {
  if (ctx.role === 'read_only') {
    throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot edit deal rooms');
  }
}

function dealNotFound(dealId: string): CrmDomainError {
  return new CrmDomainError(404, 'DEAL_NOT_FOUND', `Deal '${dealId}' not found`);
}

function quoteNotFound(quoteId: string): CrmDomainError {
  return new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${quoteId}' not found`);
}

function milestoneNotFound(milestoneId: string): CrmDomainError {
  return new CrmDomainError(404, 'MILESTONE_NOT_FOUND', `Milestone '${milestoneId}' not found`);
}

/**
 * Foreign key checks bypass RLS, so a deal id from another tenant would satisfy the constraint.
 * Reading the parent under RLS first is what keeps child rows inside the tenant.
 */
async function assertDealInOrg(client: PoolClient, dealId: string): Promise<void> {
  if (!UUID_RE.test(dealId)) throw dealNotFound(dealId);
  const res = await client.query(`SELECT 1 FROM public.crm_deals WHERE id = $1`, [dealId]);
  if (res.rows.length === 0) throw dealNotFound(dealId);
}

/** Locks the quote so concurrent signatures and chain edits run one at a time. */
async function lockQuote(client: PoolClient, quoteId: string): Promise<{ status: string }> {
  if (!UUID_RE.test(quoteId)) throw quoteNotFound(quoteId);
  const res = await client.query<{ status: string }>(
    `SELECT status FROM public.crm_quotes WHERE id = $1 FOR UPDATE`,
    [quoteId],
  );
  const quote = res.rows[0];
  if (!quote) throw quoteNotFound(quoteId);
  return quote;
}

async function selectSigners(client: PoolClient, quoteId: string): Promise<QuoteSignerRow[]> {
  const res = await client.query<QuoteSignerRow>(
    `SELECT * FROM public.crm_quote_signers WHERE quote_id = $1 ORDER BY signing_order, id`,
    [quoteId],
  );
  return res.rows;
}

async function appendQuoteAudit(
  client: PoolClient,
  orgId: string,
  quoteId: string,
  action: string,
  actor: Pick<ActorContext, 'actorId' | 'actorKind' | 'sourceKind'>,
  changes: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO public.crm_audit_events
      (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
     VALUES ($1, 'quote', $2, $3, $4, $5, $6, $7::jsonb)`,
    [orgId, quoteId, action, actor.sourceKind, actor.actorKind, actor.actorId, JSON.stringify(changes)],
  );
}

type SignerChainEntry = Pick<QuoteSignerRow, 'signer_email' | 'signing_order' | 'status'>;

export function summarizeSignerChain<T extends SignerChainEntry>(
  signers: readonly T[],
): { allSigned: boolean; nextPendingSigner: T | null } {
  const declined = signers.some((s) => s.status === 'declined');
  const pending = signers
    .filter((s) => s.status === 'pending')
    .sort((a, b) => a.signing_order - b.signing_order);
  return {
    allSigned: signers.length > 0 && signers.every((s) => s.status === 'signed'),
    nextPendingSigner: declined ? null : pending[0] ?? null,
  };
}

/** Returns the signer if it is their turn, and throws a CrmDomainError otherwise. */
export function assertSignerTurn<T extends SignerChainEntry>(signers: readonly T[], signerEmail: string): T {
  const email = signerEmail.trim().toLowerCase();
  const signer = signers.find((s) => s.signer_email.toLowerCase() === email);
  if (!signer) {
    throw new CrmDomainError(404, 'SIGNER_NOT_FOUND', 'This email is not on the approval chain for this quote');
  }
  if (signer.status !== 'pending') {
    throw new CrmDomainError(409, 'SIGNER_ALREADY_RECORDED', `This signer has already ${signer.status}`);
  }
  if (signers.some((s) => s.status === 'declined')) {
    throw new CrmDomainError(409, 'SIGNER_CHAIN_DECLINED', 'A signer declined, so this quote cannot be signed');
  }
  if (signers.some((s) => s.status === 'pending' && s.signing_order < signer.signing_order)) {
    throw new CrmDomainError(409, 'SIGNER_OUT_OF_ORDER', 'An earlier signer must sign before this one');
  }
  return signer;
}

export async function recordSignerActionOnClient(
  client: PoolClient,
  orgId: string,
  quoteId: string,
  input: RecordSignerActionInput,
  opts: {
    skipQuoteLock?: boolean;
    quoteStatus?: string;
    allowConvergeFullySigned?: boolean;
  } = {},
): Promise<SignerActionResult> {
  const email = requireEmail(input.signer_email, 'signer_email');
  const action = requireOneOf(input.action ?? 'signed', ['signed', 'declined'] as const, 'action');
  const poNumber = optionalText(input.po_number, 'po_number', 128);

  const status = opts.skipQuoteLock && opts.quoteStatus !== undefined
    ? opts.quoteStatus
    : (await lockQuote(client, quoteId)).status;

  if (status === 'draft' || status === 'pending_approval') {
    throw new CrmDomainError(
      409,
      'QUOTE_NOT_ISSUED',
      `Quote must be issued ('sent') before it can be signed (current status: '${status}')`,
    );
  }
  if (status === 'expired' || status === 'superseded' || status === 'declined') {
    throw new CrmDomainError(409, 'QUOTE_NOT_SIGNABLE', `This quote is ${status} and cannot be signed`);
  }

  const currentSigners = await selectSigners(client, quoteId);
  const currentSummary = summarizeSignerChain(currentSigners);
  if (action === 'signed' && currentSummary.allSigned) {
    const existingSigner = currentSigners.find((s) => s.signer_email.toLowerCase() === email);
    if (
      existingSigner &&
      (opts.allowConvergeFullySigned === true || status === 'sent' || status === 'accepted')
    ) {
      return {
        signer: existingSigner,
        signers: currentSigners,
        allSigned: true,
        nextPendingSigner: null,
        convergedAlreadySigned: true,
      };
    }
  }

  const turn = assertSignerTurn(currentSigners, email);
  await client.query(
    `UPDATE public.crm_quote_signers SET
       status = $2,
       po_number = $3,
       signed_at = CASE WHEN $2 = 'signed' THEN now() END
     WHERE id = $1`,
    [turn.id, action, poNumber],
  );
  await appendQuoteAudit(
    client,
    orgId,
    quoteId,
    `quote.signer_${action}`,
    { actorId: email, actorKind: 'person', sourceKind: 'ui' },
    { signer_role: turn.signer_role, signing_order: turn.signing_order, po_number: poNumber },
  );
  const signers = await selectSigners(client, quoteId);
  return {
    signer: signers.find((s) => s.id === turn.id)!,
    signers,
    ...summarizeSignerChain(signers),
    convergedAlreadySigned: false,
  };
}

export class CrmDealRoomRepository {
  constructor(private readonly pool: Pool) {}

  // =========================================================================
  // MUTUAL ACTION PLAN
  // =========================================================================

  async listMilestones(orgId: string, dealId: string): Promise<DealRoomMilestoneRow[]> {
    const res = await withOrgReadQuery<DealRoomMilestoneRow>(
      this.pool,
      orgId,
      `SELECT ${MILESTONE_COLUMNS} FROM public.crm_deal_room_milestones WHERE deal_id = $1 ORDER BY position, id`,
      [dealId],
    );
    return res.rows;
  }

  async upsertMilestone(
    ctx: ActorContext,
    dealId: string,
    input: UpsertDealRoomMilestoneInput,
  ): Promise<DealRoomMilestoneRow> {
    assertCanEdit(ctx);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      await assertDealInOrg(client, dealId);

      let existing: DealRoomMilestoneRow | undefined;
      if (input.id !== undefined) {
        if (!UUID_RE.test(input.id)) throw milestoneNotFound(input.id);
        const found = await client.query<DealRoomMilestoneRow>(
          `SELECT ${MILESTONE_COLUMNS} FROM public.crm_deal_room_milestones WHERE id = $1 AND deal_id = $2 FOR UPDATE`,
          [input.id, dealId],
        );
        existing = found.rows[0];
        if (!existing) throw milestoneNotFound(input.id);
      }

      const title = requireText(input.title ?? existing?.title, 'title', 240);
      const ownerSide = requireOneOf(input.owner_side ?? existing?.owner_side ?? 'joint', OWNER_SIDES, 'owner_side');
      const ownerName = optionalText(
        input.owner_name === undefined ? existing?.owner_name : input.owner_name,
        'owner_name',
        160,
      );
      const dueDate = optionalDate(input.due_date === undefined ? existing?.due_date : input.due_date);
      const status = requireOneOf(input.status ?? existing?.status ?? 'pending', MILESTONE_STATUSES, 'status');
      const requestedPosition = input.position ?? existing?.position;
      const position = requestedPosition === undefined ? null : requireInteger(requestedPosition, 'position', 0);

      const values = [dealId, title, ownerSide, ownerName, dueDate, status, position];
      const res = existing
        ? await client.query<DealRoomMilestoneRow>(
            `UPDATE public.crm_deal_room_milestones SET
               title = $2, owner_side = $3, owner_name = $4, due_date = $5::date, status = $6, position = $7,
               completed_at = CASE WHEN $6 = 'completed' THEN COALESCE(completed_at, now()) END,
               updated_at = now()
             WHERE deal_id = $1 AND id = $8
             RETURNING ${MILESTONE_COLUMNS}`,
            [...values, existing.id],
          )
        : await client.query<DealRoomMilestoneRow>(
            `INSERT INTO public.crm_deal_room_milestones
               (deal_id, title, owner_side, owner_name, due_date, status, position, completed_at, org_id)
             VALUES ($1, $2, $3, $4, $5::date, $6,
               COALESCE($7::integer, (SELECT COALESCE(MAX(position) + 1, 0) FROM public.crm_deal_room_milestones WHERE deal_id = $1)),
               CASE WHEN $6 = 'completed' THEN now() END, $8)
             RETURNING ${MILESTONE_COLUMNS}`,
            [...values, ctx.orgId],
          );
      return res.rows[0]!;
    });
  }

  /**
   * Pass `actingSide: 'buyer'` for requests from the public portal. Buyers may only move
   * buyer and joint milestones, and hiding the button in the page does not enforce that.
   */
  async updateMilestoneStatus(
    orgId: string,
    dealId: string,
    milestoneId: string,
    status: MilestoneStatus,
    opts: { actingSide?: DealRoomAuthorSide } = {},
  ): Promise<DealRoomMilestoneRow> {
    requireOneOf(status, MILESTONE_STATUSES, 'status');
    if (!UUID_RE.test(milestoneId)) throw milestoneNotFound(milestoneId);
    return withOrgTx(this.pool, orgId, async (client) => {
      const found = await client.query<{ owner_side: MilestoneOwnerSide }>(
        `SELECT owner_side FROM public.crm_deal_room_milestones WHERE id = $1 AND deal_id = $2 FOR UPDATE`,
        [milestoneId, dealId],
      );
      if (!found.rows[0]) throw milestoneNotFound(milestoneId);
      if (opts.actingSide === 'buyer' && found.rows[0].owner_side === 'seller') {
        throw new CrmDomainError(403, 'MILESTONE_SELLER_OWNED', 'Only the deal team can update this milestone');
      }
      const res = await client.query<DealRoomMilestoneRow>(
        `UPDATE public.crm_deal_room_milestones SET
           status = $2,
           completed_at = CASE WHEN $2 = 'completed' THEN COALESCE(completed_at, now()) END,
           updated_at = now()
         WHERE id = $1
         RETURNING ${MILESTONE_COLUMNS}`,
        [milestoneId, status],
      );
      return res.rows[0]!;
    });
  }

  // =========================================================================
  // DEAL ROOM Q&A
  // =========================================================================

  async listComments(orgId: string, dealId: string): Promise<DealRoomCommentRow[]> {
    const res = await withOrgReadQuery<DealRoomCommentRow>(
      this.pool,
      orgId,
      `SELECT * FROM public.crm_deal_room_comments WHERE deal_id = $1 ORDER BY created_at, id`,
      [dealId],
    );
    return res.rows;
  }

  /** Writes the comment and its /inbox activity together, so neither can exist without the other. */
  async addComment(orgId: string, dealId: string, input: AddDealRoomCommentInput): Promise<DealRoomCommentRow> {
    const side = requireOneOf(input.author_side, AUTHOR_SIDES, 'author_side');
    const name = requireName(input.author_name, 'author_name');
    const email = input.author_email ? requireEmail(input.author_email, 'author_email') : null;
    const body = requireText(input.body_text, 'body_text', 5000);
    const quoteId = input.quote_id ?? null;
    const author = email ? `${name} (${email})` : name;

    return withOrgTx(this.pool, orgId, async (client) => {
      await assertDealInOrg(client, dealId);
      if (quoteId !== null) {
        if (!UUID_RE.test(quoteId)) throw quoteNotFound(quoteId);
        const quote = await client.query(`SELECT 1 FROM public.crm_quotes WHERE id = $1 AND deal_id = $2`, [
          quoteId,
          dealId,
        ]);
        if (quote.rows.length === 0) throw quoteNotFound(quoteId);
      }

      const activity = await client.query<{ id: string }>(
        `INSERT INTO public.crm_activities
          (org_id, object_slug, record_id, kind, summary, body_text, actor_kind, actor_id)
         VALUES ($1, 'deal', $2, 'email', $3, $4, $5, $6)
         RETURNING id`,
        [
          orgId,
          dealId,
          side === 'buyer' ? `Inbound deal room Q&A from ${author}` : `Deal room reply from ${author}`,
          body,
          side === 'buyer' ? 'buyer' : 'person',
          email ?? name,
        ],
      );
      const res = await client.query<DealRoomCommentRow>(
        `INSERT INTO public.crm_deal_room_comments
          (org_id, deal_id, quote_id, author_side, author_name, author_email, body_text, activity_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [orgId, dealId, quoteId, side, name, email, body, activity.rows[0]!.id],
      );
      return res.rows[0]!;
    });
  }

  // =========================================================================
  // MULTI-SIGNER E-SIGN
  // =========================================================================

  async listQuoteSigners(orgId: string, quoteId: string): Promise<QuoteSignerRow[]> {
    const res = await withOrgReadQuery<QuoteSignerRow>(
      this.pool,
      orgId,
      `SELECT * FROM public.crm_quote_signers WHERE quote_id = $1 ORDER BY signing_order, id`,
      [quoteId],
    );
    return res.rows;
  }

  /** Replaces the whole chain. Refused once anyone has signed or declined, so no signature is ever lost. */
  async setQuoteSigners(ctx: ActorContext, quoteId: string, signers: QuoteSignerInput[]): Promise<QuoteSignerRow[]> {
    assertCanEdit(ctx);
    if (signers.length > MAX_SIGNERS) throw invalid(`A quote can have at most ${MAX_SIGNERS} signers`);
    const chain = signers.map((s, index) => ({
      role: requireOneOf(s.signer_role ?? 'business', SIGNER_ROLES, 'signer_role'),
      name: requireName(s.signer_name, 'signer_name'),
      email: requireEmail(s.signer_email, 'signer_email'),
      order: requireInteger(s.signing_order ?? index + 1, 'signing_order', 1),
    }));
    if (new Set(chain.map((s) => s.email)).size !== chain.length) {
      throw invalid('Each signer needs a different signer_email');
    }

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const quote = await lockQuote(client, quoteId);
      if (['accepted', 'expired', 'superseded'].includes(quote.status)) {
        throw new CrmDomainError(409, 'QUOTE_NOT_SIGNABLE', `Signers cannot change on a quote that is ${quote.status}`);
      }
      const current = await selectSigners(client, quoteId);
      if (current.some((s) => s.status !== 'pending')) {
        throw new CrmDomainError(409, 'SIGNING_IN_PROGRESS', 'Signers cannot change after someone has signed or declined');
      }
      await client.query(`DELETE FROM public.crm_quote_signers WHERE quote_id = $1`, [quoteId]);
      if (chain.length > 0) {
        await client.query(
          `INSERT INTO public.crm_quote_signers
            (org_id, quote_id, signer_role, signer_name, signer_email, signing_order)
           SELECT $1, $2::uuid, u.role, u.name, u.email, u.ord
           FROM unnest($3::text[], $4::text[], $5::text[], $6::int[])
             AS u(role, name, email, ord)`,
          [
            ctx.orgId,
            quoteId,
            chain.map((s) => s.role),
            chain.map((s) => s.name),
            chain.map((s) => s.email),
            chain.map((s) => s.order),
          ],
        );
      }
      await appendQuoteAudit(client, ctx.orgId, quoteId, 'quote.signers_set', ctx, { signers: chain });
      return selectSigners(client, quoteId);
    });
  }

  /**
   * Records one signature or decline. For public buyer acceptance with atomic final-signer
   * quote acceptance, prefer `CrmPhase2Repository.acceptPublicQuote` which runs both steps
   * inside one PostgreSQL transaction.
   */
  async recordSignerAction(
    orgId: string,
    quoteId: string,
    input: RecordSignerActionInput,
  ): Promise<SignerActionResult> {
    return withOrgTx(this.pool, orgId, (client) =>
      recordSignerActionOnClient(client, orgId, quoteId, input),
    );
  }
}

// ===========================================================================
// POST-SIGN ESTATE HANDOFF
// ===========================================================================

/** `pg` returns bigint columns as strings, so cents are accepted either way. */
type Cents = number | string;

export interface EstateHandoffInput {
  orgId: string;
  quote: {
    id: string;
    version_num: number;
    title: string;
    currency: string;
    recipient_email?: string | null;
    signed_at?: Date | string | null;
  };
  deal: { id: string; title: string; owner_id?: string | null };
  company: {
    id?: string;
    name: string;
    domain_norm?: string | null;
    commerce_company_id?: string | null;
  } | null;
  /** Empty for a quote accepted by a single signer outside an approval chain. */
  signers: ReadonlyArray<
    Pick<QuoteSignerRow, 'signer_role' | 'signer_name' | 'signer_email' | 'signing_order' | 'status' | 'po_number'> & {
      signed_at: Date | string | null;
    }
  >;
  lineItems: ReadonlyArray<{
    id: string;
    name: string;
    sku?: string | null;
    quantity: number;
    unit_price_cents: Cents;
    discount_bps: number;
    line_total_cents: Cents;
    billing_interval: string;
    commerce_variant_id?: string | null;
    selling_plan_id?: string | null;
  }>;
}

export interface EstateHandoffLine {
  quote_line_item_id: string;
  name: string;
  sku: string | null;
  quantity: number;
  unit_price_cents: number;
  discount_bps: number;
  line_total_cents: number;
  commerce_variant_id: string | null;
}

export interface EstateSubscriptionLine extends EstateHandoffLine {
  billing_interval: 'monthly' | 'annual';
  selling_plan_id: string | null;
}

export interface EstateHandoffEnvelope<Target extends string, Kind extends string, Payload> {
  target: Target;
  kind: Kind;
  org_id: string;
  /** Stable per quote and target, so a retried handoff cannot provision twice. */
  idempotency_key: string;
  source: { quote_id: string; quote_version: number; deal_id: string; signed_at: string | null };
  payload: Payload;
}

interface EstateCustomer {
  crm_company_id: string | null;
  commerce_company_id: string | null;
  company_name: string;
  company_domain: string | null;
  contact_name: string | null;
  contact_email: string | null;
}

export interface PostSignEstateHandoff {
  /** Null when the quote has no recurring lines. */
  subscriptions: EstateHandoffEnvelope<
    'archway-subscriptions',
    'subscription_contract.create',
    {
      customer: EstateCustomer;
      currency: string;
      po_number: string | null;
      line_items: EstateSubscriptionLine[];
      monthly_total_cents: number;
      annual_total_cents: number;
      annualized_value_cents: number;
    }
  > | null;
  /** Null when the quote has no one-time lines. */
  commerce: EstateHandoffEnvelope<
    'archway-commerce',
    'wholesale_order.create',
    {
      customer: EstateCustomer;
      currency: string;
      po_number: string | null;
      line_items: EstateHandoffLine[];
      total_cents: number;
    }
  > | null;
  helpdesk: EstateHandoffEnvelope<
    'archway-helpdesk',
    'onboarding_ticket.create',
    {
      customer: EstateCustomer;
      contact_email: string | null;
      subject: string;
      body_text: string;
      priority: 'normal';
      assignee_id: string | null;
    }
  >;
}

function sumLineTotals(lines: readonly EstateHandoffLine[]): number {
  return lines.reduce((sum, line) => sum + line.line_total_cents, 0);
}

/** Splits a signed quote into one envelope per owning estate app. Pure: it sends nothing. */
export function buildPostSignEstateHandoff(input: EstateHandoffInput): PostSignEstateHandoff {
  const { orgId, quote, deal, company, lineItems } = input;
  const signers = [...input.signers].sort((a, b) => a.signing_order - b.signing_order);
  if (signers.some((s) => s.status !== 'signed')) {
    throw new CrmDomainError(409, 'QUOTE_NOT_FULLY_SIGNED', 'Every signer must sign before the estate handoff');
  }

  const recurring: EstateSubscriptionLine[] = [];
  const oneTime: EstateHandoffLine[] = [];
  for (const item of lineItems) {
    const line: EstateHandoffLine = {
      quote_line_item_id: item.id,
      name: item.name,
      sku: item.sku ?? null,
      quantity: item.quantity,
      unit_price_cents: Number(item.unit_price_cents),
      discount_bps: item.discount_bps,
      line_total_cents: Number(item.line_total_cents),
      commerce_variant_id: item.commerce_variant_id ?? null,
    };
    if (item.billing_interval === 'monthly' || item.billing_interval === 'annual') {
      recurring.push({
        ...line,
        billing_interval: item.billing_interval,
        selling_plan_id: item.selling_plan_id ?? null,
      });
    } else if (item.billing_interval === 'one_time') {
      oneTime.push(line);
    } else {
      throw invalid(`Line item '${item.name}' has unknown billing_interval '${item.billing_interval}'`);
    }
  }

  const contact = signers.find((s) => s.signer_role === 'business') ?? signers[0];
  const customer: EstateCustomer = {
    crm_company_id: company?.id ?? null,
    commerce_company_id: company?.commerce_company_id ?? null,
    company_name: company?.name ?? deal.title,
    company_domain: company?.domain_norm ?? null,
    contact_name: contact?.signer_name ?? null,
    contact_email: contact?.signer_email ?? quote.recipient_email ?? null,
  };
  const poNumber = signers.findLast((s) => s.po_number)?.po_number ?? null;

  const signedTimes = [quote.signed_at, ...signers.map((s) => s.signed_at)]
    .filter((at) => at != null)
    .map((at) => new Date(at).getTime());
  const envelope = <Target extends string, Kind extends string, Payload>(
    target: Target,
    kind: Kind,
    payload: Payload,
  ): EstateHandoffEnvelope<Target, Kind, Payload> => ({
    target,
    kind,
    org_id: orgId,
    idempotency_key: `crm:${orgId}:quote:${quote.id}:${target}`,
    source: {
      quote_id: quote.id,
      quote_version: quote.version_num,
      deal_id: deal.id,
      signed_at: signedTimes.length > 0 ? new Date(Math.max(...signedTimes)).toISOString() : null,
    },
    payload,
  });

  const monthlyTotal = sumLineTotals(recurring.filter((l) => l.billing_interval === 'monthly'));
  const annualTotal = sumLineTotals(recurring.filter((l) => l.billing_interval === 'annual'));
  const lineSummary = [
    ...recurring.map((l) => `- ${l.quantity} x ${l.name} (${l.billing_interval})`),
    ...oneTime.map((l) => `- ${l.quantity} x ${l.name} (one-time)`),
  ];

  return {
    subscriptions:
      recurring.length === 0
        ? null
        : envelope('archway-subscriptions', 'subscription_contract.create', {
            customer,
            currency: quote.currency,
            po_number: poNumber,
            line_items: recurring,
            monthly_total_cents: monthlyTotal,
            annual_total_cents: annualTotal,
            annualized_value_cents: monthlyTotal * 12 + annualTotal,
          }),
    commerce:
      oneTime.length === 0
        ? null
        : envelope('archway-commerce', 'wholesale_order.create', {
            customer,
            currency: quote.currency,
            po_number: poNumber,
            line_items: oneTime,
            total_cents: sumLineTotals(oneTime),
          }),
    helpdesk: envelope('archway-helpdesk', 'onboarding_ticket.create', {
      customer,
      contact_email: customer.contact_email,
      subject: `Onboarding kickoff: ${customer.company_name}`,
      body_text: [
        `${quote.title} (Quote v${quote.version_num}) is fully signed.`,
        ...(poNumber ? [`PO number: ${poNumber}`] : []),
        'Purchased:',
        ...lineSummary,
      ].join('\n'),
      priority: 'normal',
      assignee_id: deal.owner_id ?? null,
    }),
  };
}
