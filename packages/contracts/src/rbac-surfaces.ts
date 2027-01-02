/**
 * Role policy enforcement for composite read surfaces: Pipeline board, Record 360 context,
 * hybrid search, the team inbox, Today and revenue reports.
 *
 * `rbac.ts` decides one record at a time. These payloads also carry totals, joined columns, quote
 * money, audit diffs and search text derived from records, any of which can reveal a hidden value.
 *
 * Every function is pure and never mutates its input. Denials throw `RbacDeniedError`.
 * `teamMemberIds` has the same meaning as in `matchesRowScope`; without it, `team` scope admits
 * only the actor's own records.
 */
import { summarizeDealMoney } from './deal-totals.js';
import {
  applyReadFieldMask,
  assertObjectAccess,
  getObjectRule,
  matchesRowScope,
  RbacDeniedError,
  type EffectiveRolePolicy,
} from './rbac.js';

type Row = Record<string, unknown>;

const CENTS_KEY = /(_cents|Cents)$/;
const ARR_KEY = /(^|_)(arr|mrr|arpa)(_|Cents$)/;
const WEIGHTED_KEY = /weighted|forecast/i;

/** Columns that a query copies from another object, and the field each one exposes. */
const JOINED_FIELDS: Readonly<Record<string, readonly [objectSlug: string, field: string]>> = {
  company_name: ['company', 'name'],
  company_domain: ['company', 'domain_norm'],
  deal_title: ['deal', 'title'],
  deal_stage_slug: ['deal', 'stage_slug'],
  deal_amount_cents: ['deal', 'amount_cents'],
  deal_currency: ['deal', 'currency'],
  deal_owner_id: ['deal', 'owner_id'],
  person_email: ['person', 'primary_email_norm'],
  person_name: ['person', 'last_name'],
  pending_quote_title: ['quote', 'title'],
  pending_quote_status: ['quote', 'status'],
  next_task_title: ['task', 'title'],
  next_task_due_at: ['task', 'due_at'],
};

/** Fields shown as a search hit's title. Any other object's title is free text. */
const TITLE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  deal: ['title'],
  company: ['name'],
  person: ['first_name', 'last_name'],
  quote: ['title'],
};

function isRow(value: unknown): value is Row {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function toRows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(isRow) : [];
}

function canRead(policy: EffectiveRolePolicy, objectSlug: string): boolean {
  return getObjectRule(policy, objectSlug).object_access.read;
}

function isRowScoped(policy: EffectiveRolePolicy, objectSlug: string): boolean {
  return getObjectRule(policy, objectSlug).row_scope !== 'all';
}

function isFieldConcealed(policy: EffectiveRolePolicy, objectSlug: string, field: string): boolean {
  return !canRead(policy, objectSlug) || getObjectRule(policy, objectSlug).hidden_fields.includes(field);
}

function objectLabel(objectSlug: string): string {
  return objectSlug.charAt(0).toUpperCase() + objectSlug.slice(1).replaceAll('_', ' ');
}

/**
 * Weighted value is amount x probability, so it reveals either factor to anyone who knows the
 * other. Hiding `amount_cents` or `probability_bps` therefore hides it too.
 */
function concealedDealMoney(policy: EffectiveRolePolicy): { amount: boolean; weighted: boolean } {
  const amount = isFieldConcealed(policy, 'deal', 'amount_cents');
  return {
    amount,
    weighted:
      amount ||
      isFieldConcealed(policy, 'deal', 'weighted_cents') ||
      isFieldConcealed(policy, 'deal', 'probability_bps'),
  };
}

function isJoinedFieldConcealed(key: string, value: unknown, policy: EffectiveRolePolicy): boolean {
  if (key === 'pending_quote') {
    return !canRead(policy, 'quote') || (typeof value === 'string' && isFieldConcealed(policy, 'quote', 'title'));
  }
  if (key === 'next_task_title') {
    return !canRead(policy, 'activity') || isFieldConcealed(policy, 'task', 'title');
  }
  if (key === 'next_task_due_at') {
    return !canRead(policy, 'activity') || isFieldConcealed(policy, 'task', 'due_at');
  }
  if (key === 'next_activity_summary') {
    return !canRead(policy, 'activity') || getObjectRule(policy, 'activity').hidden_fields.length > 0;
  }
  const source = Object.hasOwn(JOINED_FIELDS, key) ? JOINED_FIELDS[key] : undefined;
  return Boolean(source && isFieldConcealed(policy, ...source));
}

function maskJoinedFields(row: Row, policy: EffectiveRolePolicy): Row {
  return Object.fromEntries(
    Object.entries(row).filter(([key, value]) => !isJoinedFieldConcealed(key, value, policy)),
  );
}

function maskRecord(record: Row, policy: EffectiveRolePolicy, objectSlug: string): Row {
  const out = maskJoinedFields(applyReadFieldMask(record, policy, objectSlug), policy);
  if (objectSlug === 'deal') {
    if (concealedDealMoney(policy).weighted) delete out.weighted_cents;
    if (isRow(out.custom_fields)) {
      const entries = Object.entries(out.custom_fields);
      if (entries.some(([key, value]) => isJoinedFieldConcealed(key, value, policy))) {
        out.custom_fields = Object.fromEntries(
          entries.filter(([key, value]) => !isJoinedFieldConcealed(key, value, policy)),
        );
      }
    }
  }
  return out;
}

/** Nulls every matching `*_cents` key at any depth and records the names it nulled. */
function redactCents(value: unknown, conceals: (key: string) => boolean, redacted: Set<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => redactCents(item, conceals, redacted));
  if (!isRow(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => {
      if (!CENTS_KEY.test(key) || !conceals(key)) return [key, redactCents(nested, conceals, redacted)];
      redacted.add(key);
      return [key, null];
    }),
  );
}

function redactAllCents(row: Row): Row {
  return redactCents(row, () => true, new Set()) as Row;
}

/** Audit diffs nest values as `{ field: { before, after } }`, with custom fields one level deeper. */
function omitKeysDeep(value: unknown, keys: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => omitKeysDeep(item, keys));
  if (!isRow(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !keys.has(key))
      .map(([key, nested]) => [key, omitKeysDeep(nested, keys)]),
  );
}

/** A quote prices its deal, so hiding the deal amount hides all money on the quote. */
function maskQuote(quote: Row, policy: EffectiveRolePolicy): Row {
  const out = maskRecord(quote, policy, 'quote');
  if (Array.isArray(out.line_items)) {
    out.line_items = toRows(out.line_items).map((item) => applyReadFieldMask(item, policy, 'quote'));
  }
  if (isFieldConcealed(policy, 'deal', 'stage_slug')) delete out.stage_slug;
  return concealedDealMoney(policy).amount ? redactAllCents(out) : out;
}

function canReadQuotes(policy: EffectiveRolePolicy): boolean {
  return canRead(policy, 'deal') && canRead(policy, 'quote');
}

/** Resolves deal scope for rows that point at a deal instead of having their own owner. */
function isLinkedDealInScope(
  row: Row,
  dealId: unknown,
  visibleDealIds: ReadonlySet<unknown>,
  policy: EffectiveRolePolicy,
  actorId: string,
  teamMemberIds: readonly string[],
): boolean {
  if (visibleDealIds.has(dealId)) return true;
  return matchesRowScope({ owner_id: row.deal_owner_id ?? row.owner_id }, policy, 'deal', actorId, teamMemberIds);
}

function maskTotalsByCurrency(
  rawMap: unknown,
  concealed: { amount: boolean; weighted: boolean },
  currencyHidden: boolean,
): Record<string, { dealCount: number; rawCents: number; weightedCents: number; rottingCount?: number }> | undefined {
  if (!isRow(rawMap)) return undefined;
  if (currencyHidden) return {};
  const out: Record<string, { dealCount: number; rawCents: number; weightedCents: number; rottingCount?: number }> = {};
  for (const [ccy, rawEntry] of Object.entries(rawMap)) {
    if (!isRow(rawEntry)) continue;
    const entry: { dealCount: number; rawCents: number; weightedCents: number; rottingCount?: number } = {
      dealCount: Number(rawEntry.dealCount ?? 0),
      rawCents: concealed.amount ? 0 : Number(rawEntry.rawCents ?? 0),
      weightedCents: concealed.weighted ? 0 : Number(rawEntry.weightedCents ?? 0),
    };
    if (rawEntry.rottingCount !== undefined) {
      entry.rottingCount = Number(rawEntry.rottingCount ?? 0);
    }
    out[ccy] = entry;
  }
  return out;
}

// =========================================================================
// PIPELINE BOARD
// =========================================================================

/** Filters and masks a page of deals returned from per-stage pagination. */
export function filterAndMaskPipelineStageDeals(
  deals: readonly Record<string, unknown>[],
  policy: EffectiveRolePolicy,
  actorId: string,
  teamMemberIds: readonly string[] = [],
): Array<Record<string, unknown>> {
  assertObjectAccess(policy, 'deal', 'read');
  return toRows(deals)
    .filter((deal) => matchesRowScope(deal, policy, 'deal', actorId, teamMemberIds))
    .map((deal) => maskRecord(deal, policy, 'deal'));
}

function isAmountDescCursor(cursor: unknown): boolean {
  if (typeof cursor !== 'string' || !cursor) return false;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return isRow(parsed) && parsed.s === 'amount_desc';
  } catch {
    return false;
  }
}

function scrubConcealedCursor(
  column: Row,
  boardSort: unknown,
  concealAmount: boolean,
): { nextCursor?: null } {
  if (!concealAmount || !('nextCursor' in column) || column.nextCursor == null) return {};
  if (boardSort === 'amount_desc' || isAmountDescCursor(column.nextCursor)) {
    return { nextCursor: null };
  }
  return {};
}

/**
 * Recomputes column and pipeline totals from visible deals only, OR preserves authoritative
 * SQL-scoped aggregates when `board.sqlScopedAggregates === true` while masking deals and
 * zeroing concealed money fields.
 */
export function filterAndMaskPipelineBoard<T extends Record<string, unknown>>(
  board: T,
  policy: EffectiveRolePolicy,
  actorId: string,
  teamMemberIds: readonly string[] = [],
): T {
  assertObjectAccess(policy, 'deal', 'read');
  const concealed = concealedDealMoney(policy);
  const currencyHidden = isFieldConcealed(policy, 'deal', 'currency');
  const ownerHidden = isFieldConcealed(policy, 'deal', 'owner_id');

  if (board.sqlScopedAggregates === true) {
    const columns = toRows(board.columns).map((column) => {
      const deals = toRows(column.deals)
        .filter((deal) => matchesRowScope(deal, policy, 'deal', actorId, teamMemberIds))
        .map((deal) => maskRecord(deal, policy, 'deal'));
      const totalsByCurrency = maskTotalsByCurrency(column.totalsByCurrency, concealed, currencyHidden);
      return {
        ...column,
        ...scrubConcealedCursor(column, board.sort, concealed.amount),
        rawCents: concealed.amount ? 0 : (column.rawCents === undefined ? 0 : column.rawCents),
        weightedCents: concealed.weighted ? 0 : (column.weightedCents === undefined ? 0 : column.weightedCents),
        ...(totalsByCurrency !== undefined ? { totalsByCurrency } : {}),
        deals,
      };
    });

    const totals = isRow(board.totals) ? board.totals : {};
    const totalsByCurrency = maskTotalsByCurrency(totals.totalsByCurrency, concealed, currencyHidden);
    const openTotalsByCurrency = maskTotalsByCurrency(totals.openTotalsByCurrency, concealed, currencyHidden);
    return {
      ...board,
      ...(ownerHidden && Array.isArray(board.availableOwners) ? { availableOwners: [] } : {}),
      totals: {
        ...totals,
        rawCents: concealed.amount ? 0 : (totals.rawCents === undefined ? 0 : totals.rawCents),
        weightedCents: concealed.weighted ? 0 : (totals.weightedCents === undefined ? 0 : totals.weightedCents),
        ...('currency' in totals ? { currency: currencyHidden ? null : totals.currency } : {}),
        ...(totalsByCurrency !== undefined ? { totalsByCurrency } : {}),
        ...(openTotalsByCurrency !== undefined ? { openTotalsByCurrency } : {}),
      },
      columns,
    };
  }

  const visibleDeals: Row[] = [];
  const columns = toRows(board.columns).map((column) => {
    const deals = toRows(column.deals).filter((deal) =>
      matchesRowScope(deal, policy, 'deal', actorId, teamMemberIds),
    );
    for (const deal of deals) visibleDeals.push(deal);
    const money = summarizeDealMoney(deals);
    return {
      ...column,
      ...scrubConcealedCursor(column, board.sort, concealed.amount),
      dealCount: deals.length,
      rawCents: concealed.amount ? 0 : money.rawCents,
      weightedCents: concealed.weighted ? 0 : money.weightedCents,
      deals: deals.map((deal) => maskRecord(deal, policy, 'deal')),
    };
  });

  const totals = isRow(board.totals) ? board.totals : {};
  const money = summarizeDealMoney(visibleDeals);
  const currency = currencyHidden ? null : money.currency;
  return {
    ...board,
    ...(ownerHidden && Array.isArray(board.availableOwners) ? { availableOwners: [] } : {}),
    totals: {
      ...totals,
      // The unscoped count also covers deals whose stage no longer has a column.
      dealCount: isRowScoped(policy, 'deal') ? visibleDeals.length : (totals.dealCount ?? visibleDeals.length),
      rawCents: concealed.amount ? 0 : money.rawCents,
      weightedCents: concealed.weighted ? 0 : money.weightedCents,
      ...('currency' in totals ? { currency } : {}),
    },
    columns,
  };
}

// =========================================================================
// RECORD 360 CONTEXT
// =========================================================================

/**
 * Throws when the actor cannot read the primary record. Related rows without an `owner_id` count
 * as unowned, so a restricted `row_scope` drops them.
 */
export function filterAndMaskRecordContext<T extends Record<string, unknown>>(
  ctx: T,
  objectSlug: string,
  policy: EffectiveRolePolicy,
  actorId: string,
  teamMemberIds: readonly string[] = [],
): T {
  assertObjectAccess(policy, objectSlug, 'read');
  const record = isRow(ctx.record) ? ctx.record : {};
  if (!matchesRowScope(record, policy, objectSlug, actorId, teamMemberIds)) {
    throw new RbacDeniedError(
      'RBAC_OBJECT_FORBIDDEN',
      `Role policy restricts access to '${objectSlug}' record '${String(record.id)}'`,
    );
  }

  const out: Row = { ...ctx, record: maskRecord(record, policy, objectSlug) };

  if (isRow(ctx.related)) {
    const visible = (value: unknown, slug: string): Row[] =>
      canRead(policy, slug)
        ? toRows(value).filter((row) => matchesRowScope(row, policy, slug, actorId, teamMemberIds))
        : [];
    const masked = (value: unknown, slug: string): Row[] =>
      visible(value, slug).map((row) => maskRecord(row, policy, slug));

    const relatedDealIds = new Set(visible(ctx.related.deals, 'deal').map((deal) => deal.id));
    const quotes = canReadQuotes(policy) ? toRows(ctx.related.quotes) : [];
    out.related = {
      ...ctx.related,
      company: masked([ctx.related.company], 'company')[0] ?? null,
      people: masked(ctx.related.people, 'person'),
      deals: masked(ctx.related.deals, 'deal'),
      // Quotes in a deal's own context belong to the record authorized above.
      quotes: quotes
        .filter(
          (quote) =>
            objectSlug === 'deal' ||
            isLinkedDealInScope(quote, quote.deal_id, relatedDealIds, policy, actorId, teamMemberIds),
        )
        .map((quote) => maskQuote(quote, policy)),
    };
  }

  if (Array.isArray(ctx.links)) {
    out.links = toRows(ctx.links).filter((link) =>
      [link.source_object_slug, link.target_object_slug].every(
        (slug) => typeof slug !== 'string' || canRead(policy, slug),
      ),
    );
  }
  if (Array.isArray(ctx.activities) && !canRead(policy, 'activity')) out.activities = [];
  if (Array.isArray(ctx.history)) {
    const hidden = new Set(getObjectRule(policy, objectSlug).hidden_fields);
    out.history = toRows(ctx.history).map((event) => ({
      ...event,
      field_changes_json: omitKeysDeep(event.field_changes_json, hidden),
    }));
  }
  if (objectSlug === 'person' && isFieldConcealed(policy, 'person', 'relationship_score')) {
    out.relationshipBreakdown = null;
  }
  return out as T;
}

// =========================================================================
// HYBRID SEARCH
// =========================================================================

/** The hit's own object, plus the record it belongs to when it is not a record itself. */
function governingSlugs(objectSlug: string, metadata: Row): string[] {
  if (objectSlug === 'quote') return ['quote', 'deal'];
  const parent = metadata.parent_object_slug;
  return typeof parent === 'string' ? [objectSlug, parent] : [objectSlug];
}

/**
 * Search text is prebuilt from record fields, so it cannot be masked per field. Any hidden field on
 * a governing object replaces the whole snippet and subtitle.
 *
 * A hit with no `owner_id` property cannot be checked against a restricted row scope. It is kept,
 * but only as an opaque reference with no title, text or metadata.
 */
export function filterAndMaskHybridSearchHits<
  T extends {
    object_slug: string;
    record_id: string;
    owner_id?: string | null;
    snippet?: string;
    subtitle?: string;
  },
>(hits: T[], policy: EffectiveRolePolicy, actorId: string, teamMemberIds: readonly string[] = []): T[] {
  return hits.flatMap((hit) => {
    const source: Row = { ...hit };
    const slug = hit.object_slug;
    const metadata = isRow(source.metadata) ? source.metadata : {};
    const governing = governingSlugs(slug, metadata);
    if (!governing.every((s) => canRead(policy, s))) return [];

    const ownerKnown = hit.owner_id !== undefined;
    if (
      ownerKnown &&
      !governing.every((s) => matchesRowScope({ owner_id: hit.owner_id }, policy, s, actorId, teamMemberIds))
    ) {
      return [];
    }

    const unverified = !ownerKnown && governing.some((s) => isRowScoped(policy, s));
    const namesConcealedCompany =
      (slug === 'deal' || slug === 'person') && isFieldConcealed(policy, 'company', 'name');
    const redactText =
      unverified || namesConcealedCompany || governing.some((s) => getObjectRule(policy, s).hidden_fields.length > 0);
    const titleFields = Object.hasOwn(TITLE_FIELDS, slug) ? TITLE_FIELDS[slug] : undefined;
    const redactTitle =
      unverified ||
      (titleFields ? titleFields.some((field) => isFieldConcealed(policy, slug, field)) : redactText);

    const label = objectLabel(slug);
    if (redactTitle && 'title' in source) source.title = `Restricted ${label.toLowerCase()}`;
    if (redactText && 'subtitle' in source) source.subtitle = label;
    if (redactText && 'snippet' in source) source.snippet = `${label} details are restricted by your role policy`;
    if (isRow(source.metadata)) {
      if (unverified) source.metadata = {};
      else source.metadata = slug === 'quote' ? maskQuote(metadata, policy) : maskRecord(metadata, policy, slug);
    }
    return [source as T];
  });
}

// =========================================================================
// TEAM INBOX
// =========================================================================

/** Custom records are titled by `display_name`, which can be filled from their `name` field. */
const CUSTOM_TITLE_FIELDS: readonly string[] = ['display_name', 'name', 'title'];

const RESTRICTED_EMAIL_TEXT = 'Email details are restricted by your role policy';

/** A buyer's `actor_id` is their email address, or their name when they gave no address. */
function redactInboxMessage(message: Row): Row {
  const out: Row = { ...message };
  if ('summary' in out) out.summary = RESTRICTED_EMAIL_TEXT;
  if ('subject_metadata' in out) out.subject_metadata = null;
  if ('body_text' in out) out.body_text = null;
  if (out.actor_kind === 'buyer' || String(out.actor_id ?? '').includes('@')) out.actor_id = 'restricted';
  return out;
}

/**
 * Drops threads the actor cannot read. A thread with no known owner is dropped under a restricted
 * `row_scope`.
 *
 * Email text cannot be masked per field: summaries embed the contact's address, and bodies can
 * quote any value. Hiding the contact email, or any field on the parent object or on activities,
 * therefore replaces the subject and every message's text.
 */
export function filterAndMaskInboxThreads<
  T extends {
    object_slug: string;
    record_id: string;
    owner_id?: string | null;
    record_title?: string;
    contact_email?: string | null;
    latest_subject?: string;
    messages?: Array<Record<string, unknown>>;
  },
>(threads: T[], policy: EffectiveRolePolicy, actorId: string, teamMemberIds: readonly string[] = []): T[] {
  if (!canRead(policy, 'activity')) return [];
  const emailConcealed = isFieldConcealed(policy, 'person', 'primary_email_norm');

  return threads.flatMap((thread) => {
    const slug = thread.object_slug;
    if (!canRead(policy, slug)) return [];
    if (!matchesRowScope({ owner_id: thread.owner_id }, policy, slug, actorId, teamMemberIds)) return [];

    const titleFields = Object.hasOwn(TITLE_FIELDS, slug) ? TITLE_FIELDS[slug]! : CUSTOM_TITLE_FIELDS;
    const redactTitle =
      titleFields.some((field) => isFieldConcealed(policy, slug, field)) ||
      // A person without a name is titled by their email address.
      (emailConcealed && Boolean(thread.record_title?.includes('@')));
    const redactText =
      emailConcealed || ['activity', slug].some((s) => getObjectRule(policy, s).hidden_fields.length > 0);

    const out: Row = { ...thread };
    if (isFieldConcealed(policy, slug, 'owner_id')) delete out.owner_id;
    if (redactTitle && 'record_title' in out) out.record_title = `Restricted ${objectLabel(slug).toLowerCase()}`;
    if (emailConcealed && 'contact_email' in out) out.contact_email = null;
    if (redactText && 'latest_subject' in out) out.latest_subject = RESTRICTED_EMAIL_TEXT;
    if (redactText && Array.isArray(out.messages)) out.messages = toRows(out.messages).map(redactInboxMessage);
    return [out as T];
  });
}

// =========================================================================
// TODAY BRIEFING
// =========================================================================

/**
 * `summary` counts every open deal, but the briefing lists only the rotting ones. Under a
 * restricted `row_scope`, pass the full list as `briefing.openDeals` to get exact totals. Without
 * it, totals cover only the visible rotting deals and `summary.openTotalsPartial` is true.
 */
export function filterAndMaskTodayBriefing<T extends Record<string, unknown>>(
  briefing: T,
  policy: EffectiveRolePolicy,
  actorId: string,
  teamMemberIds: readonly string[] = [],
): T {
  const dealsReadable = canRead(policy, 'deal');
  const concealed = concealedDealMoney(policy);
  const visibleDeals = (value: unknown): Row[] =>
    dealsReadable
      ? toRows(value).filter((deal) => matchesRowScope(deal, policy, 'deal', actorId, teamMemberIds))
      : [];

  const rottingDeals = visibleDeals(briefing.rottingDeals);
  const openDeals = Array.isArray(briefing.openDeals) ? visibleDeals(briefing.openDeals) : null;
  const visibleDealIds = new Set([...rottingDeals, ...(openDeals ?? [])].map((deal) => deal.id));
  const isDealVisible = (row: Row, dealId: unknown): boolean =>
    dealsReadable && isLinkedDealInScope(row, dealId, visibleDealIds, policy, actorId, teamMemberIds);

  /** Tasks, activities, bookings and proposals follow the record they reference. */
  const isReferenceVisible = (row: Row): boolean => {
    const slug = row.object_slug;
    if (typeof slug === 'string' && !canRead(policy, slug)) return false;
    const dealId = row.deal_id ?? (slug === 'deal' ? row.record_id : null);
    if (dealId !== null && !dealsReadable) return false;
    if ([row.assignee_id, row.host_owner_id, row.actor_id].includes(actorId)) return true;
    if (dealId !== null && !isDealVisible(row, dealId)) return false;
    return typeof slug !== 'string' || slug === 'deal' || matchesRowScope(row, policy, slug, actorId, teamMemberIds);
  };

  const pendingQuotes = canReadQuotes(policy)
    ? toRows(briefing.pendingQuotes)
        .filter((quote) => isDealVisible(quote, quote.deal_id))
        .map((quote) => maskQuote(quote, policy))
    : [];

  const out: Row = {
    ...briefing,
    rottingDeals: rottingDeals.map((deal) => maskRecord(deal, policy, 'deal')),
    pendingQuotes,
  };
  if (openDeals) out.openDeals = openDeals.map((deal) => maskRecord(deal, policy, 'deal'));
  for (const key of ['agentProposals', 'openTasks', 'recentActivities', 'upcomingBookings']) {
    if (!Array.isArray(briefing[key])) continue;
    out[key] = toRows(briefing[key])
      .filter(isReferenceVisible)
      .map((row) => {
        const masked = maskJoinedFields(row, policy);
        return concealed.amount ? redactAllCents(masked) : masked;
      });
  }
  if (Array.isArray(briefing.recentActivities) && !canRead(policy, 'activity')) out.recentActivities = [];

  if (isRow(briefing.summary)) {
    const currencyHidden = isFieldConcealed(policy, 'deal', 'currency');
    if (briefing.sqlScopedSummary === true) {
      const openTotalsByCurrency = dealsReadable
        ? maskTotalsByCurrency(briefing.summary.openTotalsByCurrency, concealed, currencyHidden)
        : {};
      const rottingDealsCount = dealsReadable ? Number(briefing.summary.rottingDealsCount ?? rottingDeals.length) : 0;
      const summary: Row = {
        ...briefing.summary,
        openDealsCount: dealsReadable ? Number(briefing.summary.openDealsCount ?? 0) : 0,
        openPipelineCents: !dealsReadable || concealed.amount
          ? 0
          : (briefing.summary.openPipelineCents === undefined ? 0 : briefing.summary.openPipelineCents),
        weightedPipelineCents: !dealsReadable || concealed.weighted
          ? 0
          : (briefing.summary.weightedPipelineCents === undefined ? 0 : briefing.summary.weightedPipelineCents),
        rottingDealsCount,
        pendingDecisionsCount: pendingQuotes.length + toRows(out.agentProposals).length + rottingDealsCount,
        ...('currency' in briefing.summary
          ? { currency: !dealsReadable ? 'USD' : currencyHidden ? null : briefing.summary.currency }
          : {}),
        ...(openTotalsByCurrency !== undefined ? { openTotalsByCurrency } : {}),
      };
      if (Array.isArray(out.openTasks)) summary.openTasksCount = out.openTasks.length;
      out.summary = summary;
    } else {
      const summary: Row = {
        ...briefing.summary,
        rottingDealsCount: rottingDeals.length,
        pendingDecisionsCount: pendingQuotes.length + toRows(out.agentProposals).length + rottingDeals.length,
      };
      if (Array.isArray(out.openTasks)) summary.openTasksCount = out.openTasks.length;

      // Org-wide totals stay valid only when the actor can see every deal.
      if (openDeals || !dealsReadable || isRowScoped(policy, 'deal')) {
        const counted = openDeals ?? rottingDeals;
        const money = summarizeDealMoney(counted);
        summary.openDealsCount = counted.length;
        summary.openPipelineCents = money.rawCents;
        summary.weightedPipelineCents = money.weightedCents;
        if ('currency' in summary) summary.currency = money.currency;
        if (!openDeals && dealsReadable) summary.openTotalsPartial = true;
      }
      if (dealsReadable && 'currency' in summary && currencyHidden) {
        summary.currency = null;
      }
      if (concealed.amount) summary.openPipelineCents = 0;
      if (concealed.weighted) summary.weightedPipelineCents = 0;
      out.summary = summary;
    }
  }
  return out as T;
}

// =========================================================================
// REVENUE REPORT
// =========================================================================

/**
 * Nulls concealed `*_cents` metrics at any depth and lists their names in `redacted_fields`.
 * A report is an org-wide aggregate, so `row_scope` is not applied here.
 */
export function filterAndMaskRevenueReport<T extends Record<string, unknown>>(
  report: T,
  policy: EffectiveRolePolicy,
): T {
  assertObjectAccess(policy, 'deal', 'read');
  const { amount, weighted } = concealedDealMoney(policy);
  const arr = isFieldConcealed(policy, 'company', 'arr_cents');
  if (!weighted && !arr) return { ...report };

  const redacted = new Set<string>();
  const conceals = (key: string): boolean =>
    ARR_KEY.test(key) ? arr : amount || (weighted && WEIGHTED_KEY.test(key));
  const out = redactCents(report, conceals, redacted) as T;
  return { ...out, redacted_fields: [...redacted].sort() };
}
