import { CsvMalformedError, parseCsvRecords } from './csv.js';
import {
  isValidIsoCurrency,
  normalizeIsoCurrency,
  parseCanonicalMoney,
  parseMoneyCents,
  parseMoneyCentsDetailed,
  type ParsedMoneyResult,
} from './money.js';
import { normalizeDomain, normalizeEmail, slugify } from './normalize.js';

export { isValidIsoCurrency, parseMoneyCents, parseMoneyCentsDetailed, type ParsedMoneyResult };

export type MigrationSource = 'salesforce' | 'hubspot' | 'folk' | 'attio' | 'apollo';

export type MigrationImportSource = MigrationSource | 'generic';

export type InferredCustomFieldType = 'text' | 'number' | 'date' | 'boolean' | 'select';

export interface InferredCustomFieldMetadata {
  object_slug: 'company' | 'person' | 'deal';
  slug: string;
  label: string;
  inferred_field_type: InferredCustomFieldType;
  sample_values: string[];
  non_null_count: number;
  options?: string[];
}

export const MAX_MIGRATION_ACTIVITY_BODY_CHARS = 1_048_576;
export const MAX_MIGRATION_ACTIVITY_SUMMARY_CHARS = 4_000;

export type ParsedIncumbentActivityKind = 'note' | 'call' | 'email' | 'meeting' | 'task' | 'task_done';

export interface ParsedIncumbentActivity {
  source_row_number: number;
  source_external_id: string | null;
  kind: ParsedIncumbentActivityKind;
  summary: string;
  body_text: string | null;
  occurred_at: string | null;
  due_at: string | null;
  task_status: 'open' | 'completed' | 'cancelled';
  task_priority: 'low' | 'normal' | 'high' | 'urgent';
  owner_raw: string | null;
  owner_id: string | null;
  contact_external_id: string | null;
  contact_external_ids: string[];
  contact_email: string | null;
  company_external_id: string | null;
  company_external_ids: string[];
  company_domain: string | null;
  deal_external_id: string | null;
  deal_external_ids: string[];
  original_body_length: number;
  stored_body_length: number;
  original_summary_length: number;
  stored_summary_length: number;
  content_preserved: boolean;
  warnings?: string[];
}

export interface MigrationContentFidelitySummary {
  total_rows_with_body: number;
  preserved_rows: number;
  unchanged_rows: number;
  normalized_rows: number;
  truncated_rows: number;
  rejected_over_limit_rows: number;
  original_body_length: number;
  stored_body_length: number;
  max_original_body_length: number;
  max_stored_body_length: number;
  content_preserved: boolean;
}

export interface SkippedMigrationRow {
  object: 'company' | 'person' | 'deal' | 'activity' | 'task';
  source_row_number: number;
  source_external_id: string | null;
  reason_code: 'missing_identity_key' | 'empty_row' | 'missing_title';
  message: string;
}

export interface ParsedIncumbentActivitiesResult<S extends MigrationImportSource = MigrationImportSource> {
  source: S;
  activities: ParsedIncumbentActivity[];
  unmappedOwners: string[];
  skippedRows: SkippedMigrationRow[];
  conflicts: MigrationParseConflict[];
  warnings: string[];
  contentFidelity: MigrationContentFidelitySummary;
}

export type MigrationNumberFormat = 'auto' | 'us' | 'eu';

export type MigrationDateFormat = 'auto' | 'iso' | 'mdy' | 'dmy';

export interface ParsedImportDateResult {
  ok: boolean;
  date?: string;
  code?: 'AMBIGUOUS_DATE_FORMAT' | 'INVALID_DATE';
  message?: string;
}

export type MigrationConsentState = 'unknown' | 'granted' | 'withdrawn';

export type StageMatchKind =
  | 'exact_configured'
  | 'operator_mapped'
  | 'vendor_default'
  | 'ambiguous_rejected'
  | 'unmapped';

export type MigrationCurrencyConflictCode =
  | 'CURRENCY_CONFLICT'
  | 'UNRECOGNIZED_CURRENCY_COLUMN'
  | 'INVALID_CURRENCY_CODE';

export type MigrationParseConflictCode =
  | MigrationCurrencyConflictCode
  | 'AMBIGUOUS_DATE_FORMAT';

export interface MigrationParseConflict {
  object: 'company' | 'person' | 'deal' | 'activity' | 'task';
  reason:
    | 'invalid_currency'
    | 'currency_conflict'
    | 'CURRENCY_CHANGE_REQUIRES_AMOUNT'
    | 'invalid_amount'
    | 'ambiguous_date'
    | 'invalid_timestamp'
    | 'content_exceeds_limit'
    | 'unmapped_stage'
    | 'ambiguous_stage'
    | 'malformed_csv_row';
  code?: MigrationParseConflictCode;
  currency_columns?: string[];
  incoming_title?: string;
  incoming_name?: string;
  incoming_email?: string;
  incoming_domain?: string;
  incoming_external_id?: string | null;
  incoming_currency?: string;
  incoming_amount?: string;
  incoming_amount_cents?: number;
  incoming_stage?: string;
  incoming_close_date?: string;
  source_row_number?: number;
  line?: number;
  message?: string;
  matched_ids: string[];
  existing_external_ids: string[];
  action: 'skipped';
}

export interface NormalizedMigrationBundle<S extends MigrationImportSource = MigrationSource> {
  source: S;
  companies: Array<Record<string, unknown>>;
  people: Array<Record<string, unknown>>;
  deals: Array<Record<string, unknown>>;
  listAssignments: Array<{ listSlug: string; listName: string; email: string }>;
  won_revenue_by_quarter: Record<string, Record<string, number>>;
  unattributed_won_cents: number;
  unmappedOwners: string[];
  inferredCustomFields: InferredCustomFieldMetadata[];
  skippedRows: SkippedMigrationRow[];
  conflicts: MigrationParseConflict[];
  warnings: string[];
}

export interface PipelineStageRef {
  slug: string;
  name?: string;
  stage_category?: 'open' | 'won' | 'lost';
  position?: number;
  probability_bps?: number | null;
}

export interface PipelineRef {
  slug: string;
  name?: string;
}

export interface ParseIncumbentOptions {
  defaultPipelineSlug?: string;
  validPipelines?: readonly PipelineRef[];
  validStages?: readonly PipelineStageRef[];
  validStagesByPipeline?: ReadonlyMap<string, readonly PipelineStageRef[]>;
  numberFormat?: MigrationNumberFormat;
  dateFormat?: MigrationDateFormat;
  /** Optional IANA timezone for naive historical timestamps lacking an explicit offset (defaults to UTC). */
  timezone?: string;
  stageMap?: Readonly<Record<string, string>>;
  ownerMap?: Readonly<Record<string, string>>;
  pipelineMap?: Readonly<Record<string, string>>;
  preserveCustomSchema?: boolean;
  columnMaps?: Readonly<
    Partial<Record<'company' | 'person' | 'deal' | 'activity' | 'list', Readonly<Record<string, string>>>>
  >;
  confirmAmbiguousMatches?: boolean;
  /**
   * When true (used by CrmPhase4Repository.executeIncumbentMigration), amounts without an explicit
   * currency that fail only precision/ambiguity under the default 2-decimal assumption (e.g.
   * `1.250` on an existing KWD deal) are deferred to the DB reconciliation stage so the persisted
   * record currency can be resolved before scaling or quarantining.
   */
  deferUnqualifiedMoneyPrecision?: boolean;
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function computeSlugCollisionHash(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1].map((n) => n.toString(16).padStart(8, '0')).join('');
}

export function normalizeBaseListSlug(listName: string): string {
  const base = slugify(listName, {
    prefix: 'l',
    maxLength: 62,
    fallback: 'imported_list',
    collapseUnderscores: true,
    trimTrailingAfterSlice: true,
  });
  return base.length < 2 ? `l_${base}` : base;
}

export function disambiguateListSlug(
  listName: string,
  takenSlugs: ReadonlySet<string>,
  baseSlugInput?: string,
): string {
  const base = baseSlugInput ?? normalizeBaseListSlug(listName);
  const fullHash = computeSlugCollisionHash(listName.trim().toLowerCase());
  for (const hexLen of [4, 6, 8]) {
    const suffix = fullHash.slice(0, hexLen);
    const maxPrefix = Math.max(1, 62 - 1 - suffix.length);
    const prefix = base.slice(0, maxPrefix).replace(/_+$/, '') || 'l';
    const candidate = `${prefix}_${suffix}`;
    if (!takenSlugs.has(candidate)) return candidate;
  }
  for (let n = 2; n < 10_000; n++) {
    const suffix = `${fullHash.slice(0, 4)}_${n}`;
    const maxPrefix = Math.max(1, 62 - 1 - suffix.length);
    const prefix = base.slice(0, maxPrefix).replace(/_+$/, '') || 'l';
    const candidate = `${prefix}_${suffix}`;
    if (!takenSlugs.has(candidate)) return candidate;
  }
  return `${base.slice(0, 50)}_${fullHash.slice(0, 8)}`;
}

const OPEN_STAGE_FALLBACKS: Record<string, readonly string[]> = {
  qualification: ['qualification', 'inbound_application', 'inbound_mql', 'warm_intro', 'new_brief', 'discovery'],
  discovery: ['discovery', 'sample_review', 'scoping', 'discovery_audit', 'technical_demo', 'qualification'],
  sample_review: ['sample_review', 'discovery', 'scoping', 'discovery_audit', 'technical_demo', 'qualification'],
  proposal: ['proposal', 'proposal_scope', 'negotiation', 'sow_deposit', 'security_legal'],
  negotiation: ['negotiation', 'sow_deposit', 'security_legal', 'proposal', 'proposal_scope'],
};

const OPT_OUT_FLAG_COLUMNS = [
  'opted_out_of_email',
  'hs_email_optout',
  'unsubscribed_from_all_email',
  'email_opt_out',
  'hasoptedoutofemail',
  'has_opted_out_of_email',
  'do_not_call',
  'donotcall',
  'do_not_contact',
  'unsubscribed',
  'suppressed',
  'bounced',
  'opt_out',
  'opted_out',
  'hs_email_quarantined',
  'hs_email_bad_address',
  'hs_email_bounce',
  'email_opt_out_status',
] as const;

const BOUNCE_INDICATOR_COLUMNS = [
  'emailbouncedreason',
  'email_bounced_reason',
  'emailbounceddate',
  'email_bounced_date',
  'email_hard_bounce_reason',
  'hs_email_hard_bounce_reason',
  'hard_bounce_reason',
] as const;

const CONSENT_STATUS_COLUMNS = [
  'consent_state',
  'email_status',
  'marketing_consent',
  'email_consent',
  'email_opt_in',
] as const;

const OPT_OUT_FLAG_COLUMN_SET = new Set<string>(OPT_OUT_FLAG_COLUMNS);
const BOUNCE_INDICATOR_COLUMN_SET = new Set<string>(BOUNCE_INDICATOR_COLUMNS);
const CONSENT_STATUS_COLUMN_SET = new Set<string>(CONSENT_STATUS_COLUMNS);

export const SUBSCRIPTION_OPT_OUT_COLUMN_RE =
  /^(?:opted_out_of_email|hs_email_optout|unsubscribed_from)(?:_|$)/i;

export function isOptOutFlagColumn(normalizedHeader: string): boolean {
  return OPT_OUT_FLAG_COLUMN_SET.has(normalizedHeader) || SUBSCRIPTION_OPT_OUT_COLUMN_RE.test(normalizedHeader);
}

export function isConsentImportColumn(normalizedHeader: string): boolean {
  return (
    isOptOutFlagColumn(normalizedHeader) ||
    BOUNCE_INDICATOR_COLUMN_SET.has(normalizedHeader) ||
    CONSENT_STATUS_COLUMN_SET.has(normalizedHeader)
  );
}

const WITHDRAWN_TOKENS = new Set([
  'opted_out',
  'opt_out',
  'unsubscribed',
  'unsubscribe',
  'withdrawn',
  'do_not_contact',
  'do_not_call',
  'dnc',
  'bounced',
  'hard_bounced',
  'soft_bounced',
  'suppressed',
  'complained',
  'spam',
  'blocked',
  'quarantined',
  'invalid',
  'revoked',
  'declined',
]);

const BOOLEAN_TRUE_TOKENS = new Set(['true', 'yes', '1', 'y']);
const BOOLEAN_FALSE_TOKENS = new Set(['false', 'no', '0', 'n']);
const TRUTHY_OPT_OUT_TOKENS = BOOLEAN_TRUE_TOKENS;
const FALSY_OPT_OUT_TOKENS = new Set([...BOOLEAN_FALSE_TOKENS, 'none', 'active']);
const GRANTED_TOKENS = new Set(['granted', 'subscribed', 'opted_in', 'opt_in', 'confirmed']);
const NEUTRAL_CONSENT_TOKENS = new Set([
  'unknown',
  'verified',
  'valid',
  'deliverable',
  'active',
  'ok',
  'unverified',
  'catch_all',
  'likely_to_engage',
  'unavailable',
]);

export function deriveImportedDealProbabilityBps(
  status: 'open' | 'won' | 'lost',
  stageProbabilityBps?: number | null,
): number {
  if (status === 'lost') return 0;
  if (status === 'won') return 10000;
  return typeof stageProbabilityBps === 'number' && Number.isFinite(stageProbabilityBps)
    ? Math.max(0, Math.min(10000, Math.round(stageProbabilityBps)))
    : 2500;
}

/**
 * Guardrail rejecting negated, pending, conditional, or non-qualifying stage labels so they are
 * NEVER silently inferred into terminal (closed_won / closed_lost) or qualification stages.
 */
const UNSAFE_AMBIGUOUS_STAGE_RE =
  /\b(?:not\s+won|not\s+closed|unwon|non[\s-]?won|unqualified|not\s+qualified|non[\s-]?qualified|pending|awaiting|countersign(?:ature)?|conditional|subject\s+to|tentative|on\s+hold|stalled)\b/i;

type CanonicalStageBucket = { stageSlug: string; status: 'open' | 'won' | 'lost' };

/**
 * Exact normalized vendor-default stage labels ONLY (zero broad substring regexes).
 * Keys are whitespace-collapsed lowercase exact strings.
 */
const COMMON_EXACT_STAGE_LABELS: Readonly<Record<string, CanonicalStageBucket>> = {
  // Qualification / Intake
  qualification: { stageSlug: 'qualification', status: 'open' },
  qualified: { stageSlug: 'qualification', status: 'open' },
  'qualified to buy': { stageSlug: 'qualification', status: 'open' },
  qualifiedtobuy: { stageSlug: 'qualification', status: 'open' },
  'appointment scheduled': { stageSlug: 'qualification', status: 'open' },
  appointmentscheduled: { stageSlug: 'qualification', status: 'open' },
  inbound: { stageSlug: 'qualification', status: 'open' },
  'inbound lead': { stageSlug: 'qualification', status: 'open' },
  'inbound application': { stageSlug: 'qualification', status: 'open' },
  lead: { stageSlug: 'qualification', status: 'open' },
  new: { stageSlug: 'qualification', status: 'open' },
  prospecting: { stageSlug: 'qualification', status: 'open' },
  'warm intro': { stageSlug: 'qualification', status: 'open' },
  // Discovery / Demo
  discovery: { stageSlug: 'discovery', status: 'open' },
  demo: { stageSlug: 'discovery', status: 'open' },
  'product demo': { stageSlug: 'discovery', status: 'open' },
  'technical demo': { stageSlug: 'discovery', status: 'open' },
  scoping: { stageSlug: 'discovery', status: 'open' },
  'needs analysis': { stageSlug: 'discovery', status: 'open' },
  'value proposition': { stageSlug: 'discovery', status: 'open' },
  'id. decision makers': { stageSlug: 'discovery', status: 'open' },
  'perception analysis': { stageSlug: 'discovery', status: 'open' },
  contacted: { stageSlug: 'discovery', status: 'open' },
  meeting: { stageSlug: 'discovery', status: 'open' },
  'sample review': { stageSlug: 'discovery', status: 'open' },
  sample_review: { stageSlug: 'discovery', status: 'open' },
  'sample sent': { stageSlug: 'discovery', status: 'open' },
  // Proposal / Quote
  proposal: { stageSlug: 'proposal', status: 'open' },
  'proposal/price quote': { stageSlug: 'proposal', status: 'open' },
  'proposal / price quote': { stageSlug: 'proposal', status: 'open' },
  'proposal scope': { stageSlug: 'proposal', status: 'open' },
  quote: { stageSlug: 'proposal', status: 'open' },
  'quote sent': { stageSlug: 'proposal', status: 'open' },
  'quote & terms': { stageSlug: 'proposal', status: 'open' },
  'presentation scheduled': { stageSlug: 'proposal', status: 'open' },
  presentationscheduled: { stageSlug: 'proposal', status: 'open' },
  // Negotiation / Review
  negotiation: { stageSlug: 'negotiation', status: 'open' },
  'negotiation/review': { stageSlug: 'negotiation', status: 'open' },
  'negotiation / review': { stageSlug: 'negotiation', status: 'open' },
  contract: { stageSlug: 'negotiation', status: 'open' },
  'contract sent': { stageSlug: 'negotiation', status: 'open' },
  contractsent: { stageSlug: 'negotiation', status: 'open' },
  'contract review': { stageSlug: 'negotiation', status: 'open' },
  'decision maker bought-in': { stageSlug: 'negotiation', status: 'open' },
  'decision maker bought in': { stageSlug: 'negotiation', status: 'open' },
  decisionmakerboughtin: { stageSlug: 'negotiation', status: 'open' },
  'sow & deposit': { stageSlug: 'negotiation', status: 'open' },
  'security & legal': { stageSlug: 'negotiation', status: 'open' },
  // Terminal Won (STRICT exact labels ONLY)
  'closed won': { stageSlug: 'closed_won', status: 'won' },
  closed_won: { stageSlug: 'closed_won', status: 'won' },
  'closed-won': { stageSlug: 'closed_won', status: 'won' },
  closedwon: { stageSlug: 'closed_won', status: 'won' },
  won: { stageSlug: 'closed_won', status: 'won' },
  'contract signed': { stageSlug: 'closed_won', status: 'won' },
  // Terminal Lost (STRICT exact labels ONLY)
  'closed lost': { stageSlug: 'closed_lost', status: 'lost' },
  closed_lost: { stageSlug: 'closed_lost', status: 'lost' },
  'closed-lost': { stageSlug: 'closed_lost', status: 'lost' },
  closedlost: { stageSlug: 'closed_lost', status: 'lost' },
  lost: { stageSlug: 'closed_lost', status: 'lost' },
  declined: { stageSlug: 'closed_lost', status: 'lost' },
  disqualified: { stageSlug: 'closed_lost', status: 'lost' },
};

const WHOLESALE_SAMPLE_LABELS = new Set([
  'discovery',
  'demo',
  'product demo',
  'technical demo',
  'sample review',
  'sample_review',
  'sample sent',
]);

export interface ClassifiedIncumbentStage {
  stageSlug: string;
  status: 'open' | 'won' | 'lost';
  matched: boolean;
  matchKind: StageMatchKind;
  reason?: 'ambiguous_stage' | 'unmapped_stage';
}

function lookupStageMap(
  raw: string,
  stageMap?: Readonly<Record<string, string>>,
): string | undefined {
  if (!stageMap) return undefined;
  const trimmed = raw.trim();
  if (Object.hasOwn(stageMap, trimmed)) return stageMap[trimmed];
  const lower = trimmed.toLowerCase();
  for (const [k, v] of Object.entries(stageMap)) {
    if (k.trim().toLowerCase() === lower) return v;
  }
  return undefined;
}

export function classifyIncumbentStage(
  raw: unknown,
  pipelineSlug = 'sales',
  validStages?: readonly PipelineStageRef[],
  stageMap?: Readonly<Record<string, string>>,
): ClassifiedIncumbentStage {
  const trimmed = String(raw ?? '').trim();
  const s = trimmed.toLowerCase().replace(/\s+/g, ' ');
  const isWholesale =
    pipelineSlug === 'wholesale' ||
    pipelineSlug.startsWith('wholesale_') ||
    Boolean(validStages?.some((st) => st.slug === 'sample_review'));

  // 1. Exact configured pipeline stage match (slug, normalized slug, or case-insensitive name)
  if (validStages?.length && s) {
    const rawSlug = s.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const exact = validStages.find(
      (st) => st.slug === s || st.slug === rawSlug || (st.name && st.name.trim().toLowerCase() === s),
    );
    if (exact) {
      const status = exact.stage_category === 'won' || exact.stage_category === 'lost' ? exact.stage_category : 'open';
      return { stageSlug: exact.slug, status, matched: true, matchKind: 'exact_configured' };
    }
  }

  // 2. Explicit operator-supplied stage_map override
  if (trimmed && stageMap) {
    const mappedTarget = lookupStageMap(trimmed, stageMap)?.trim();
    if (mappedTarget) {
      const mappedLower = mappedTarget.toLowerCase();
      const mappedSlug = mappedLower.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      if (validStages?.length) {
        const exactTarget = validStages.find(
          (st) =>
            st.slug === mappedLower ||
            st.slug === mappedSlug ||
            (st.name && st.name.trim().toLowerCase() === mappedLower),
        );
        if (exactTarget) {
          const status =
            exactTarget.stage_category === 'won' || exactTarget.stage_category === 'lost'
              ? exactTarget.stage_category
              : 'open';
          return { stageSlug: exactTarget.slug, status, matched: true, matchKind: 'operator_mapped' };
        }
      } else if (mappedSlug) {
        const status =
          mappedSlug === 'closed_won' ? 'won' : mappedSlug === 'closed_lost' ? 'lost' : 'open';
        return { stageSlug: mappedSlug, status, matched: true, matchKind: 'operator_mapped' };
      }
    }
  }

  // 3. Reject negated / pending / conditional / unqualified phrases BEFORE any vendor default mapping
  if (s && UNSAFE_AMBIGUOUS_STAGE_RE.test(s)) {
    return {
      stageSlug: '',
      status: 'open',
      matched: false,
      matchKind: 'ambiguous_rejected',
      reason: 'ambiguous_stage',
    };
  }

  // 4. Exact source/vendor default label lookup (ZERO substring regexes)
  if (s) {
    const vendorDefault = COMMON_EXACT_STAGE_LABELS[s];
    if (vendorDefault) {
      if (isWholesale && WHOLESALE_SAMPLE_LABELS.has(s)) {
        return { stageSlug: 'sample_review', status: 'open', matched: true, matchKind: 'vendor_default' };
      }
      return {
        stageSlug: vendorDefault.stageSlug,
        status: vendorDefault.status,
        matched: true,
        matchKind: 'vendor_default',
      };
    }
  }

  // 5. Unmapped stage — NEVER silently default to closed_won, closed_lost, or qualification
  return {
    stageSlug: '',
    status: 'open',
    matched: false,
    matchKind: 'unmapped',
    reason: 'unmapped_stage',
  };
}

function mapStageName(
  raw: unknown,
  pipelineSlug = 'sales',
  validStages?: readonly PipelineStageRef[],
  stageMap?: Readonly<Record<string, string>>,
): ClassifiedIncumbentStage {
  return classifyIncumbentStage(raw, pipelineSlug, validStages, stageMap);
}

export function resolveImportedPipelineSlug(
  rawPipeline: string,
  validPipelines?: readonly PipelineRef[],
  validStagesByPipeline?: ReadonlyMap<string, readonly PipelineStageRef[]>,
): { slug?: string; knownCatalog: boolean } {
  const rawTrim = rawPipeline.trim();
  if (!rawTrim) return { knownCatalog: false };

  const catalog: PipelineRef[] = [];
  const seen = new Set<string>();
  if (validPipelines) {
    for (const p of validPipelines) {
      if (!seen.has(p.slug)) {
        seen.add(p.slug);
        catalog.push(p);
      }
    }
  }
  if (validStagesByPipeline) {
    for (const slug of validStagesByPipeline.keys()) {
      if (!seen.has(slug)) {
        seen.add(slug);
        catalog.push({ slug });
      }
    }
  }

  const rawLower = rawTrim.toLowerCase();
  const candidateSlug = slugify(rawTrim, { maxLength: 62, fallback: '', collapseUnderscores: true });

  if (catalog.length === 0) {
    if (/^[a-z][a-z0-9_]{1,62}$/.test(candidateSlug)) {
      return { slug: candidateSlug, knownCatalog: false };
    }
    return { knownCatalog: false };
  }

  const exactSlug = catalog.find((p) => p.slug === rawTrim || p.slug.toLowerCase() === rawLower);
  if (exactSlug) return { slug: exactSlug.slug, knownCatalog: true };

  if (candidateSlug) {
    const slugMatch = catalog.find(
      (p) =>
        p.slug.toLowerCase() === candidateSlug ||
        slugify(p.slug, { maxLength: 62, fallback: '', collapseUnderscores: true }) === candidateSlug,
    );
    if (slugMatch) return { slug: slugMatch.slug, knownCatalog: true };
  }

  const nameMatch = catalog.find((p) => p.name && p.name.trim().toLowerCase() === rawLower);
  if (nameMatch) return { slug: nameMatch.slug, knownCatalog: true };

  if (candidateSlug) {
    const sluggedNameMatch = catalog.find(
      (p) => p.name && slugify(p.name, { maxLength: 62, fallback: '', collapseUnderscores: true }) === candidateSlug,
    );
    if (sluggedNameMatch) return { slug: sluggedNameMatch.slug, knownCatalog: true };
  }

  return { knownCatalog: true };
}

export function isImportedDealStageMatched(
  rawStage: string,
  pipelineSlug: string,
  validStages?: readonly PipelineStageRef[],
  stageMap?: Readonly<Record<string, string>>,
): boolean {
  return mapStageName(rawStage, pipelineSlug, validStages, stageMap).matched;
}

export function resolveImportedDealStage(
  mapped: {
    stageSlug: string;
    status: 'open' | 'won' | 'lost';
    rawStage?: string;
    pipelineSlug?: string;
    stageMap?: Readonly<Record<string, string>>;
  },
  pipelineStages: readonly PipelineStageRef[],
): { stageSlug: string; status: 'open' | 'won' | 'lost' } {
  if (pipelineStages.length === 0) {
    if (mapped.rawStage?.trim()) {
      const remapped = mapStageName(mapped.rawStage, mapped.pipelineSlug ?? 'sales', undefined, mapped.stageMap);
      if (remapped.matched) {
        return { stageSlug: remapped.stageSlug, status: remapped.status };
      }
    }
    return { stageSlug: mapped.stageSlug, status: mapped.status };
  }

  const ordered = [...pipelineStages].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const bySlug = new Map(ordered.map((st) => [st.slug, st]));
  const categoryOf = (st: PipelineStageRef): 'open' | 'won' | 'lost' =>
    st.stage_category === 'won' || st.stage_category === 'lost' ? st.stage_category : 'open';

  const raw = mapped.rawStage?.trim().toLowerCase() ?? '';
  let targetStageSlug = mapped.stageSlug;
  let targetStatus = mapped.status;

  if (raw) {
    const rawSlug = raw.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const exactRaw = ordered.find(
      (st) => st.slug === raw || st.slug === rawSlug || (st.name && st.name.trim().toLowerCase() === raw),
    );
    if (exactRaw) {
      return { stageSlug: exactRaw.slug, status: categoryOf(exactRaw) };
    }
    const reclassified = mapStageName(raw, mapped.pipelineSlug ?? '', ordered, mapped.stageMap);
    if (reclassified.matched) {
      targetStageSlug = reclassified.stageSlug;
      targetStatus = reclassified.status;
    }
  }

  const exactMapped = bySlug.get(targetStageSlug);
  if (exactMapped) {
    return { stageSlug: exactMapped.slug, status: categoryOf(exactMapped) };
  }

  const openStages = ordered.filter((st) => categoryOf(st) === 'open');
  const wonStages = ordered.filter((st) => categoryOf(st) === 'won');
  const lostStages = ordered.filter((st) => categoryOf(st) === 'lost');

  if (targetStatus === 'won') {
    const pick = wonStages[0] ?? ordered[ordered.length - 1]!;
    return { stageSlug: pick.slug, status: categoryOf(pick) };
  }
  if (targetStatus === 'lost') {
    const pick = lostStages[0] ?? ordered[ordered.length - 1]!;
    return { stageSlug: pick.slug, status: categoryOf(pick) };
  }

  const candidates = OPEN_STAGE_FALLBACKS[targetStageSlug] ?? [];
  for (const slug of candidates) {
    const found = bySlug.get(slug);
    if (found && categoryOf(found) === 'open') {
      return { stageSlug: found.slug, status: 'open' };
    }
  }

  if (openStages.length > 0) {
    if (targetStageSlug === 'negotiation') {
      return { stageSlug: openStages[openStages.length - 1]!.slug, status: 'open' };
    }
    if (targetStageSlug === 'proposal') {
      return { stageSlug: openStages[Math.min(2, openStages.length - 1)]!.slug, status: 'open' };
    }
    if (targetStageSlug === 'discovery' || targetStageSlug === 'sample_review') {
      return { stageSlug: openStages[Math.min(1, openStages.length - 1)]!.slug, status: 'open' };
    }
    return { stageSlug: openStages[0]!.slug, status: 'open' };
  }

  const fallback = ordered[0]!;
  return { stageSlug: fallback.slug, status: categoryOf(fallback) };
}

function buildValidIsoDate(year: number, month: number, day: number): string | undefined {
  if (year < 1900 || year > 2999 || month < 1 || month > 12 || day < 1 || day > 31) {
    return undefined;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return undefined;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseImportDate(
  raw: string,
  dateFormat: MigrationDateFormat = 'auto',
): ParsedImportDateResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(trimmed);
  if (isoMatch) {
    const date = buildValidIsoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
    if (date) return { ok: true, date };
    return {
      ok: false,
      code: 'INVALID_DATE',
      message: `Invalid ISO calendar date "${trimmed}"`,
    };
  }

  if (dateFormat === 'iso') {
    return {
      ok: false,
      code: 'INVALID_DATE',
      message: `Date "${trimmed}" must use ISO YYYY-MM-DD when date_format is "iso"`,
    };
  }

  const ymdSlashMatch = /^(\d{4})\/(\d{1,2})\/(\d{1,2})(?:$|[T\s])/.exec(trimmed);
  if (ymdSlashMatch) {
    const date = buildValidIsoDate(Number(ymdSlashMatch[1]), Number(ymdSlashMatch[2]), Number(ymdSlashMatch[3]));
    if (date) return { ok: true, date };
    return {
      ok: false,
      code: 'INVALID_DATE',
      message: `Invalid calendar date "${trimmed}"`,
    };
  }

  const delimitedMatch = /^(\d{1,2})([/-])(\d{1,2})\2(\d{4})(?:$|\s)/.exec(trimmed);
  if (delimitedMatch) {
    const first = Number(delimitedMatch[1]);
    const second = Number(delimitedMatch[3]);
    const year = Number(delimitedMatch[4]);

    if (dateFormat === 'mdy') {
      const date = buildValidIsoDate(year, first, second);
      if (date) return { ok: true, date };
      return { ok: false, code: 'INVALID_DATE', message: `Invalid MDY date "${trimmed}"` };
    }
    if (dateFormat === 'dmy') {
      const date = buildValidIsoDate(year, second, first);
      if (date) return { ok: true, date };
      return { ok: false, code: 'INVALID_DATE', message: `Invalid DMY date "${trimmed}"` };
    }

    const asMdy = buildValidIsoDate(year, first, second);
    const asDmy = buildValidIsoDate(year, second, first);
    if (first > 12 && second <= 12) {
      if (asDmy) return { ok: true, date: asDmy };
      return { ok: false, code: 'INVALID_DATE', message: `Invalid calendar date "${trimmed}"` };
    }
    if (second > 12 && first <= 12) {
      if (asMdy) return { ok: true, date: asMdy };
      return { ok: false, code: 'INVALID_DATE', message: `Invalid calendar date "${trimmed}"` };
    }
    if (first <= 12 && second <= 12) {
      if (first === second && asMdy) {
        return { ok: true, date: asMdy };
      }
      if (asMdy && asDmy) {
        return {
          ok: false,
          code: 'AMBIGUOUS_DATE_FORMAT',
          message: `Ambiguous date "${trimmed}" could be ${asMdy} (mdy) or ${asDmy} (dmy); select dateFormat "mdy" or "dmy" (or use ISO YYYY-MM-DD)`,
        };
      }
      if (asMdy) return { ok: true, date: asMdy };
      if (asDmy) return { ok: true, date: asDmy };
    }
    return { ok: false, code: 'INVALID_DATE', message: `Invalid calendar date "${trimmed}"` };
  }

  return {
    ok: false,
    code: 'INVALID_DATE',
    message: `Unrecognized date "${trimmed}" (use ISO YYYY-MM-DD or select dateFormat "mdy" or "dmy")`,
  };
}

export function toFiscalQuarter(isoDate: string): string | null {
  const m = /^(\d{4})-(\d{2})-\d{2}/.exec(isoDate.trim());
  if (!m) return null;
  const month = Number(m[2]);
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  const quarter = Math.floor((month - 1) / 3) + 1;
  return `${m[1]}-Q${quarter}`;
}

export function sortWonRevenueByQuarter(
  raw: Record<string, Record<string, number>>,
): Record<string, Record<string, number>> {
  const keys = Object.keys(raw).sort((a, b) => {
    if (a === 'unattributed') return 1;
    if (b === 'unattributed') return -1;
    return a.localeCompare(b);
  });
  const sorted: Record<string, Record<string, number>> = {};
  for (const q of keys) {
    const ccyEntries = Object.entries(raw[q] ?? {}).sort(([a], [b]) => a.localeCompare(b));
    sorted[q] = Object.fromEntries(ccyEntries);
  }
  return sorted;
}

function parseProbabilityBps(
  row: Record<string, unknown>,
  source: MigrationImportSource,
  dealTitle: string,
  warnings: string[],
): number | undefined {
  if (row.probability_bps !== undefined && row.probability_bps !== null && String(row.probability_bps).trim() !== '') {
    const num = Number(String(row.probability_bps).trim());
    if (Number.isFinite(num) && num >= 0 && num <= 10000) {
      return Math.round(num);
    }
    warnings.push(`${source}: invalid probability_bps "${String(row.probability_bps)}" for deal "${dealTitle}"`);
    return undefined;
  }
  const present = firstPresentValue(row, [
    'probability',
    'deal_probability',
    'win_probability',
    'close_probability',
    'hs_deal_stage_probability',
  ]);
  if (!present) return undefined;
  const raw = String(present.value).trim();
  const hasPercent = raw.endsWith('%');
  const cleaned = raw.replace(/%$/, '').trim().replace(',', '.');
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) {
    warnings.push(`${source}: invalid probability "${raw}" for deal "${dealTitle}"`);
    return undefined;
  }
  if (hasPercent) {
    if (num > 100) {
      warnings.push(`${source}: invalid probability "${raw}" for deal "${dealTitle}"`);
      return undefined;
    }
    return Math.round(num * 100);
  }
  const isDecimalOne = num === 1 && cleaned.includes('.');
  if ((present.key === 'hs_deal_stage_probability' && num <= 1) || (num > 0 && num < 1) || isDecimalOne) {
    return Math.round(num * 10000);
  }
  if (num <= 100) {
    return Math.round(num * 100);
  }
  warnings.push(`${source}: invalid probability "${raw}" for deal "${dealTitle}"`);
  return undefined;
}

function normalizeConsentToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s/-]+/g, '_');
}

export function resolveConsentEntries(
  entries: ReadonlyArray<readonly [string, unknown]>,
  source: string = 'csv',
  email: string = 'contact',
  warnings: string[] = [],
): MigrationConsentState | undefined {
  let sawWithdrawn = false;
  let sawGranted = false;

  for (const [col, raw] of entries) {
    if (raw === undefined || raw === null) continue;
    const rawStr = String(raw).trim();
    if (!rawStr) continue;

    if (BOUNCE_INDICATOR_COLUMN_SET.has(col)) {
      const tok = normalizeConsentToken(rawStr);
      if (!FALSY_OPT_OUT_TOKENS.has(tok) && tok !== 'null' && tok !== 'n_a' && tok !== 'na') {
        sawWithdrawn = true;
      }
      continue;
    }

    if (isOptOutFlagColumn(col)) {
      if (col === 'hs_email_bounce' && /^\d+$/.test(rawStr)) {
        if (Number(rawStr) > 0) sawWithdrawn = true;
        continue;
      }
      const tok = normalizeConsentToken(rawStr);
      if (TRUTHY_OPT_OUT_TOKENS.has(tok) || WITHDRAWN_TOKENS.has(tok)) {
        sawWithdrawn = true;
      } else if (GRANTED_TOKENS.has(tok)) {
        sawGranted = true;
      } else if (FALSY_OPT_OUT_TOKENS.has(tok) || NEUTRAL_CONSENT_TOKENS.has(tok)) {
        // Explicitly not opted out; does not synthesize opt-in consent.
      } else {
        warnings.push(`${source}: unrecognized consent value "${rawStr}" in column "${col}" for ${email}`);
      }
      continue;
    }

    if (CONSENT_STATUS_COLUMN_SET.has(col)) {
      const tok = normalizeConsentToken(rawStr);
      if (col === 'email_opt_in' || col === 'marketing_consent' || col === 'email_consent') {
        if (BOOLEAN_TRUE_TOKENS.has(tok) || GRANTED_TOKENS.has(tok)) {
          sawGranted = true;
        } else if (BOOLEAN_FALSE_TOKENS.has(tok) || WITHDRAWN_TOKENS.has(tok)) {
          sawWithdrawn = true;
        } else if (!NEUTRAL_CONSENT_TOKENS.has(tok)) {
          warnings.push(`${source}: unrecognized consent value "${rawStr}" in column "${col}" for ${email}`);
        }
        continue;
      }
      if (WITHDRAWN_TOKENS.has(tok)) {
        sawWithdrawn = true;
      } else if (GRANTED_TOKENS.has(tok)) {
        sawGranted = true;
      } else if (NEUTRAL_CONSENT_TOKENS.has(tok)) {
        // Neutral status (unknown/verified/deliverable); preserve existing state on updates.
      } else {
        warnings.push(`${source}: unrecognized consent value "${rawStr}" in column "${col}" for ${email}`);
      }
    }
  }

  if (sawWithdrawn) return 'withdrawn';
  if (sawGranted) return 'granted';
  return undefined;
}

export function hasExplicitNonWithdrawnConsentEntries(
  entries: ReadonlyArray<readonly [string, unknown]>,
): boolean {
  for (const [col, raw] of entries) {
    if (raw === undefined || raw === null) continue;
    const rawStr = String(raw).trim();
    if (!rawStr) continue;

    if (isOptOutFlagColumn(col)) {
      if (col === 'hs_email_bounce' && /^\d+$/.test(rawStr)) {
        if (Number(rawStr) === 0) return true;
        continue;
      }
      const tok = normalizeConsentToken(rawStr);
      if (FALSY_OPT_OUT_TOKENS.has(tok) || GRANTED_TOKENS.has(tok)) {
        return true;
      }
      continue;
    }

    if (CONSENT_STATUS_COLUMN_SET.has(col)) {
      const tok = normalizeConsentToken(rawStr);
      if (col === 'email_opt_in' || col === 'marketing_consent' || col === 'email_consent') {
        if (BOOLEAN_TRUE_TOKENS.has(tok) || GRANTED_TOKENS.has(tok)) return true;
      } else if (GRANTED_TOKENS.has(tok)) {
        return true;
      }
    }
  }
  return false;
}

export function resolveRowConsentState(
  row: Record<string, unknown>,
  source: string = 'csv',
  email: string = 'contact',
  warnings: string[] = [],
): MigrationConsentState | undefined {
  return resolveConsentEntries(Object.entries(row), source, email, warnings);
}

function parseAssociationIds(raw: string): string[] {
  if (!raw.trim()) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[;,|]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function collectAssociationIds(row: Record<string, unknown>, keys: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const val = row[key];
    if (val === undefined || val === null) continue;
    for (const id of parseAssociationIds(String(val))) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

function splitFullName(full: string): { first_name: string; last_name?: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { first_name: parts[0] ?? '' };
  return { first_name: parts[0]!, last_name: parts.slice(1).join(' ') };
}

function unwrapMultiValueRaw(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const items: string[] = [];
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) items.push(item.trim());
          else if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, unknown>;
            for (const key of ['domain', 'email_address', 'email', 'value']) {
              if (typeof rec[key] === 'string' && rec[key].trim()) {
                items.push(rec[key].trim());
                break;
              }
            }
          }
        }
        return items;
      }
    } catch {
      // Fall back to delimited parsing
    }
  }
  return [trimmed];
}

export function extractAllDomains(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const chunk of unwrapMultiValueRaw(raw)) {
    for (const token of chunk.split(/[;,|\s]+/)) {
      const cleaned = token.trim();
      if (!cleaned) continue;
      const norm = normalizeDomain(cleaned);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
  }
  return out;
}

function extractFirstDomain(raw: unknown): string | undefined {
  return extractAllDomains(raw)[0];
}

export const PRIMARY_EMAIL_COLUMN_KEYS = [
  'primary_email_norm',
  'email',
  'e_mail',
  'primary_email',
  'primary_email_address',
  'email_address',
  'contact_email',
  'contact_email_address',
  'person_email',
  'person_email_address',
  'work_email',
  'work_email_address',
  'email_work',
  'email_primary',
  'business_email',
  'business_email_address',
  'email_business',
  'email_1',
  'email1',
  'e_mail_1',
  'e_mail1',
] as const;

export const SECONDARY_EMAIL_COLUMN_KEYS = [
  'personal_email',
  'personal_email_address',
  'secondary_email',
  'secondary_email_address',
  'secondary_emails',
  'other_email',
  'other_email_address',
  'additional_email_addresses',
  'additional_email_address',
  'additional_emails',
  'additional_email',
  'hs_additional_emails',
  'alternate_email',
  'alternate_email_address',
  'alternate_emails',
  'email_addresses',
  'emails',
  'email_2',
  'email2',
  'email_3',
  'email3',
  'email_4',
  'email4',
] as const;

/**
 * Additional explicitly allowlisted customer email headers scanned in CSV column order
 * after core primary/secondary keys (so `Billing Email`, `Backup Email`, `Recovery Email`,
 * `Email (Personal)`, `Alt Email`, `E-mail 2`, `Finance Email`, etc. preserve source column
 * order without relaxing the strict allowlist or non-contact role exclusion blocklist).
 */
export const ADDITIONAL_CONTACT_EMAIL_COLUMN_KEYS = [
  'email_personal',
  'home_email',
  'home_email_address',
  'private_email',
  'email_secondary',
  'other_emails',
  'email_other',
  'alt_email',
  'alt_email_address',
  'alt_emails',
  'email_alt',
  'backup_email',
  'backup_email_address',
  'recovery_email',
  'recovery_email_address',
  'billing_email',
  'billing_email_address',
  'finance_email',
  'finance_email_address',
  'invoice_email',
  'invoicing_email',
  'all_emails',
  'contact_emails',
  'e_mail_2',
  'e_mail2',
  'e_mail_3',
  'e_mail3',
  'e_mail_4',
  'e_mail4',
] as const;

export const ALL_RECOGNIZED_EMAIL_COLUMN_KEYS = [
  ...PRIMARY_EMAIL_COLUMN_KEYS,
  ...SECONDARY_EMAIL_COLUMN_KEYS,
  ...ADDITIONAL_CONTACT_EMAIL_COLUMN_KEYS,
] as const;

export const OWNER_EMAIL_COLUMN_KEYS = [
  'owner_email',
  'contact_owner_email',
  'record_owner_email',
  'hubspot_owner_email',
  'account_owner_email',
  'company_owner_email',
  'deal_owner_email',
  'opportunity_owner_email',
  'sales_owner_email',
  'assigned_to_email',
  'assignee_email',
  'sales_rep_email',
  'salesperson_email',
  'ae_email',
  'rep_email',
] as const;

const STATIC_PRIORITY_EMAIL_COLUMN_SET = new Set<string>([
  ...PRIMARY_EMAIL_COLUMN_KEYS,
  ...SECONDARY_EMAIL_COLUMN_KEYS,
]);
const RECOGNIZED_EMAIL_COLUMN_SET = new Set<string>(ALL_RECOGNIZED_EMAIL_COLUMN_KEYS);
const OWNER_EMAIL_COLUMN_SET = new Set<string>(OWNER_EMAIL_COLUMN_KEYS);

export const NUMBERED_EMAIL_COLUMN_PATTERN =
  '^(?:e_?mail|work_e_?mail|business_e_?mail|personal_e_?mail|home_e_?mail|secondary_e_?mail|other_e_?mail|additional_e_?mail|alternate_e_?mail|alt_e_?mail|backup_e_?mail|recovery_e_?mail|billing_e_?mail|finance_e_?mail|contact_e_?mail|person_e_?mail)(?:_address(?:es)?)?_?\\d+$';

const NUMBERED_EMAIL_COLUMN_RE = new RegExp(NUMBERED_EMAIL_COLUMN_PATTERN);

export const ADDITIONAL_EMAIL_HEADER_TOKEN_PATTERN = '(?:^|_)(?:e_?mails?)(?:\\d+)?(?:$|_)';
export const NON_CONTACT_ROLE_EMAIL_HEADER_PATTERN =
  '(?:^|_)(?:owner|manager|assistant|rep|ae|csm|sdr|bdr|salesperson|sales_rep|assigned|assignee|created_by|updated_by|modified_by|sender|user|teammate|agent|referrer|introducer|partner|billing_contact)(?:$|_)';
export const NON_ADDRESS_EMAIL_HEADER_PATTERN =
  '(?:^|_)(?:status|state|count|counts|num|number|verified|verification|confidence|score|quality|bounce|bounced|bounces|domain|domains|provider|opt_?out|opt_?in|opted_out|unsubscribed|quarantined|bad_address|permission|permissions|preference|preferences|consent|date|dates|time|timestamp|at|last|recent|next|opened|opens|open|clicked|clicks|click|replied|replies|reply|sent|sends|send|delivered|deliverability|delivery|subject|body|template|campaign|sequence|cadence|subscription|subscriptions|confirmation|format|language|locale|source|reason|error|flag|valid|invalid|catch_?all|risk|disposable|type|activity|engagement|name|id|has_email|is_email|for_emails|marketing_emails|sales_emails|hs_email)(?:$|_)';

const EMAIL_HEADER_TOKEN_RE = new RegExp(ADDITIONAL_EMAIL_HEADER_TOKEN_PATTERN);
const NON_CONTACT_ROLE_EMAIL_HEADER_RE = new RegExp(NON_CONTACT_ROLE_EMAIL_HEADER_PATTERN);
const NON_ADDRESS_EMAIL_HEADER_RE = new RegExp(NON_ADDRESS_EMAIL_HEADER_PATTERN);

function normalizeEmailHeaderSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Explicit non-contact role email detector (e.g. `Owner Email`, `Contact owner email`,
 * `Manager Email`, `Assistant Email`, `Sales Rep Email`, `AE Email`, `Partner Email`,
 * `Referrer Email`, `Introducer Email`, `Created By Email`, `Billing Contact Email`).
 * These columns MUST NEVER be ingested as customer email identities or suppressions
 * unless explicitly mapped by the operator via `column_maps`.
 */
export function isNonContactRoleEmailColumn(normalizedHeader: string): boolean {
  const slug = normalizeEmailHeaderSlug(normalizedHeader);
  if (!slug || isConsentImportColumn(slug)) return false;
  if (NON_ADDRESS_EMAIL_HEADER_RE.test(slug)) return false;
  return EMAIL_HEADER_TOKEN_RE.test(slug) && NON_CONTACT_ROLE_EMAIL_HEADER_RE.test(slug);
}

/**
 * Detects email columns representing internal record ownership (`Owner Email`,
 * `Contact owner email`, `Account Owner Email`, `Assigned To Email`, `Sales Rep Email`, etc.)
 * so they map cleanly to owner attribution (`owner_ref`) instead of customer identities.
 */
export function isOwnerAttributionEmailColumn(normalizedHeader: string): boolean {
  const slug = normalizeEmailHeaderSlug(normalizedHeader);
  return Boolean(slug && OWNER_EMAIL_COLUMN_SET.has(slug));
}

/**
 * Detects any email-bearing column that is NOT on the contact-identity allowlist and NOT a
 * consent or email-metadata header (including role-excluded columns like `Owner Email` /
 * `Manager Email` and ambiguous custom `*_email` columns) so importers can emit an explicit
 * diagnostic warning rather than silently absorbing or silently dropping it.
 */
export function isExcludedOrAmbiguousEmailColumn(normalizedHeader: string): boolean {
  const slug = normalizeEmailHeaderSlug(normalizedHeader);
  if (!slug || isConsentImportColumn(slug)) return false;
  if (NON_ADDRESS_EMAIL_HEADER_RE.test(slug)) return false;
  if (!EMAIL_HEADER_TOKEN_RE.test(slug)) return false;
  return !isRecognizedEmailColumn(slug);
}

/**
 * Strict allowlist + role-exclusion detector for contact email identity columns.
 * Recognizes ONLY explicit customer email headers (`Email`, `Work Email`, `Personal Email`,
 * `Secondary Email`, `Additional email addresses`, `hs_additional_emails`, `Other Email`,
 * `Alternate Email`, `Billing Email`, `Backup Email`, `Recovery Email`, `Finance Email`,
 * `Email (Personal)`, `Alt Email`, `E-mail 2`, numbered allowlisted email columns) while
 * rejecting consent headers, email-metadata headers, and non-contact role columns
 * (`Owner Email`, `Manager Email`, `Assistant Email`, `Sales Rep Email`, `Partner Email`, etc.).
 */
export function isAdditionalEmailIdentityColumn(normalizedHeader: string): boolean {
  const slug = normalizeEmailHeaderSlug(normalizedHeader);
  if (!slug || isConsentImportColumn(slug)) return false;
  if (NON_ADDRESS_EMAIL_HEADER_RE.test(slug) || NON_CONTACT_ROLE_EMAIL_HEADER_RE.test(slug)) return false;
  return RECOGNIZED_EMAIL_COLUMN_SET.has(slug) || NUMBERED_EMAIL_COLUMN_RE.test(slug);
}

export function isRecognizedEmailColumn(normalizedHeader: string): boolean {
  const slug = normalizeEmailHeaderSlug(normalizedHeader);
  if (!slug || isConsentImportColumn(slug)) return false;
  if (NON_ADDRESS_EMAIL_HEADER_RE.test(slug) || NON_CONTACT_ROLE_EMAIL_HEADER_RE.test(slug)) return false;
  return RECOGNIZED_EMAIL_COLUMN_SET.has(slug) || NUMBERED_EMAIL_COLUMN_RE.test(slug);
}

/**
 * Extracts and normalizes all email addresses from a string, array, or structured email object.
 * Supports semicolon, comma, pipe, and newline delimited lists, JSON arrays, and angle-bracket display names.
 */
export function extractAllEmails(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: unknown) => {
    const norm = normalizeEmail(candidate);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  };
  const visitString = (str: string) => {
    for (const chunk of unwrapMultiValueRaw(str)) {
      for (const segment of chunk.split(/[;,|\r\n]+/)) {
        const trimmed = segment.trim();
        if (!trimmed) continue;
        const angle = trimmed.match(/<\s*([^>\s]+@[^>\s]+)\s*>/);
        const candidate = angle ? angle[1] : trimmed;
        const norm = normalizeEmail(candidate);
        if (norm) {
          if (!seen.has(norm)) {
            seen.add(norm);
            out.push(norm);
          }
          continue;
        }
        const inline = trimmed.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi);
        if (inline) {
          for (const match of inline) add(match);
        }
      }
    }
  };
  const visit = (val: unknown) => {
    if (typeof val === 'string') {
      visitString(val);
    } else if (Array.isArray(val)) {
      for (const item of val) visit(item);
    } else if (val && typeof val === 'object') {
      const rec = val as Record<string, unknown>;
      for (const key of ['email', 'email_norm', 'email_address', 'value']) {
        if (rec[key] !== undefined && rec[key] !== null) {
          visit(rec[key]);
          break;
        }
      }
    }
  };
  visit(raw);
  return out;
}

export interface ContactEmailIdentitySource {
  email: string;
  source_column: string;
  is_primary: boolean;
}

export interface ContactEmailIdentitiesResult {
  primaryEmail: string | null;
  secondaryEmails: string[];
  allEmails: string[];
  /** Map from normalized customer email address to the CSV column header that supplied it. */
  identitySourceColumns: Record<string, string>;
  /** Ordered proposed customer email identities with their provenance `source_column`. */
  identities: ContactEmailIdentitySource[];
}

/**
 * Canonical multi-column email identity extractor shared across incumbent CRM migrations,
 * generic CSV imports, and suppression identity lookups.
 *
 * Scans ONLY allowlisted primary and secondary customer email columns in deterministic precedence order
 * (or columns explicitly mapped by the operator to `primary_email_norm` / `emails_json`),
 * deduplicates and lowercases all addresses, records the originating `source_column` for each
 * email identity, and returns `{ primaryEmail, secondaryEmails, allEmails, identitySourceColumns, identities }`.
 */
export function extractContactEmailIdentitiesFromRow(
  row: Record<string, unknown>,
  rawEntries?: ReadonlyArray<{
    rawHeader?: string;
    normalizedHeader: string;
    targetField?: string;
    value: unknown;
    explicitPrimary?: boolean;
  }>,
): ContactEmailIdentitiesResult {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const identitySourceColumns: Record<string, string> = {};
  const pushFrom = (val: unknown, sourceColumn: string) => {
    for (const email of extractAllEmails(val)) {
      if (!seen.has(email)) {
        seen.add(email);
        ordered.push(email);
        if (sourceColumn) {
          identitySourceColumns[email] = sourceColumn;
        }
      }
    }
  };

  // Group rawEntries by normalizedHeader so duplicate headers (e.g. two Email columns) are both preserved.
  const rawByHeader = new Map<string, Array<{ value: unknown; sourceColumn: string }>>();
  const explicitPrimaryOverrideTargets: Array<{ value: unknown; sourceColumn: string }> = [];
  const explicitPrimaryTargets: Array<{ value: unknown; sourceColumn: string }> = [];
  const explicitSecondaryTargets: Array<{ value: unknown; sourceColumn: string }> = [];
  if (rawEntries) {
    for (const entry of rawEntries) {
      const sourceColumn = (entry.rawHeader?.trim() || entry.normalizedHeader || '').trim();
      if (entry.explicitPrimary) {
        explicitPrimaryOverrideTargets.push({ value: entry.value, sourceColumn });
        continue;
      }
      const list = rawByHeader.get(entry.normalizedHeader) ?? [];
      list.push({ value: entry.value, sourceColumn });
      rawByHeader.set(entry.normalizedHeader, list);
      if (entry.targetField === 'primary_email_norm' && !isRecognizedEmailColumn(entry.normalizedHeader)) {
        explicitPrimaryTargets.push({ value: entry.value, sourceColumn });
      } else if (entry.targetField === 'emails_json' && !isRecognizedEmailColumn(entry.normalizedHeader)) {
        explicitSecondaryTargets.push({ value: entry.value, sourceColumn });
      }
    }
  }

  for (const item of explicitPrimaryOverrideTargets) pushFrom(item.value, item.sourceColumn);
  for (const item of explicitPrimaryTargets) pushFrom(item.value, item.sourceColumn);

  for (const key of PRIMARY_EMAIL_COLUMN_KEYS) {
    const rawVals = rawByHeader.get(key);
    if (rawVals) {
      for (const item of rawVals) pushFrom(item.value, item.sourceColumn);
    }
    if (Object.hasOwn(row, key)) pushFrom(row[key], key);
  }

  for (const item of explicitSecondaryTargets) pushFrom(item.value, item.sourceColumn);
  for (const key of SECONDARY_EMAIL_COLUMN_KEYS) {
    const rawVals = rawByHeader.get(key);
    if (rawVals) {
      for (const item of rawVals) pushFrom(item.value, item.sourceColumn);
    }
    if (Object.hasOwn(row, key)) pushFrom(row[key], key);
  }

  // Catch allowlisted additional contact email columns & numbered allowlisted columns in exact source column order
  if (rawEntries) {
    for (const entry of rawEntries) {
      const normKey = normalizeEmailHeaderSlug(entry.normalizedHeader);
      if (
        normKey &&
        !STATIC_PRIORITY_EMAIL_COLUMN_SET.has(normKey) &&
        isRecognizedEmailColumn(normKey)
      ) {
        const sourceColumn = (entry.rawHeader?.trim() || entry.normalizedHeader || normKey).trim();
        pushFrom(entry.value, sourceColumn);
      }
    }
  }
  for (const [key, value] of Object.entries(row)) {
    const normKey = normalizeEmailHeaderSlug(key);
    if (normKey && !STATIC_PRIORITY_EMAIL_COLUMN_SET.has(normKey) && isRecognizedEmailColumn(normKey)) {
      pushFrom(value, key);
    }
  }

  const primaryEmail = ordered[0] ?? null;
  const secondaryEmails = ordered.slice(1);
  const identities: ContactEmailIdentitySource[] = ordered.map((email, idx) => ({
    email,
    source_column: identitySourceColumns[email] ?? 'email',
    is_primary: idx === 0,
  }));
  return {
    primaryEmail,
    secondaryEmails,
    allEmails: ordered,
    identitySourceColumns,
    identities,
  };
}

function extractFirstEmail(raw: unknown): string | undefined {
  return extractAllEmails(raw)[0];
}

const COMMON_RECOGNIZED_CURRENCY_COLUMNS = [
  'currency',
  'currency_code',
  'currency_iso_code',
  'iso_currency_code',
  'currencyisocode',
  'amount_currency',
  'amount_currency_code',
] as const;

export const DEAL_RECOGNIZED_CURRENCY_COLUMNS = [
  ...COMMON_RECOGNIZED_CURRENCY_COLUMNS,
  'deal_currency',
  'deal_currency_code',
  'hs_deal_currency_code',
  'deal_currency_iso',
  'deal_currency_iso_code',
  'opportunity_currency',
  'opportunity_currency_code',
] as const;

export const COMPANY_RECOGNIZED_CURRENCY_COLUMNS = [
  ...COMMON_RECOGNIZED_CURRENCY_COLUMNS,
  'company_currency',
  'company_currency_code',
  'hs_company_currency_code',
  'company_currency_iso',
  'company_currency_iso_code',
  'account_currency',
  'account_currency_code',
] as const;

const DEAL_RECOGNIZED_CURRENCY_SET = new Set<string>(DEAL_RECOGNIZED_CURRENCY_COLUMNS);
const COMPANY_RECOGNIZED_CURRENCY_SET = new Set<string>(COMPANY_RECOGNIZED_CURRENCY_COLUMNS);

const CURRENCY_BEARING_HEADER_RE =
  /(?:^|_)(?:currency|currencies|ccy)(?:$|_)|(?:currency_?iso_?code|iso_?currency|currency_?code|curr_?code|iso_?curr)(?:$|_)/i;
const NON_CURRENCY_VALUE_HEADER_RE =
  /(?:^|_)(?:rate|rates|fx_rate|exchange_rate|multiplier|date|timestamp|updated_at|created_at|count|currency_symbol(?:s)?)(?:$|_)|(?:^|_)in_(?:company|home|base|reporting|local|workspace|account|org)_currency(?:$|_)|(?:^|_)amount_in_[a-z0-9_]*currency(?:$|_)/i;

/**
 * Returns true when a normalized CSV header looks like a currency-bearing column
 * (e.g. `billing_ccy`, `custom_currency`, `iso_currency_field`) without matching
 * non-currency fields such as `currency_exchange_rate`, `amount_in_company_currency`,
 * `hs_amount_in_home_currency`, `currency_symbol`, `recurring_revenue`, or `current_stage`.
 */
export function isCurrencyBearingColumn(normalizedHeader: string): boolean {
  const norm = normalizedHeader.trim().toLowerCase();
  if (!norm) return false;
  if (NON_CURRENCY_VALUE_HEADER_RE.test(norm)) return false;
  return CURRENCY_BEARING_HEADER_RE.test(norm);
}

export interface MigrationCurrencyResolutionResult {
  ok: boolean;
  currency?: string;
  conflict?: {
    reason: 'invalid_currency' | 'currency_conflict';
    code: MigrationCurrencyConflictCode;
    incomingCurrency: string;
    currencyColumns: string[];
    message: string;
  };
  warnings: string[];
}

export function resolveMigrationRowCurrency(input: {
  rawEntries: ReadonlyArray<{ rawHeader: string; normalizedHeader: string; value: unknown }>;
  recognizedCurrencyColumns: ReadonlySet<string>;
  hasMonetaryAmount: boolean;
  source: string;
  objectLabel: 'company' | 'deal';
  recordLabel: string;
}): MigrationCurrencyResolutionResult {
  const warnings: string[] = [];
  const recognizedEntries: Array<{ header: string; normalizedHeader: string; rawValue: string }> = [];
  const unrecognizedEntries: Array<{ header: string; normalizedHeader: string; rawValue: string }> = [];

  for (const entry of input.rawEntries) {
    if (entry.value === undefined || entry.value === null) continue;
    const rawValue = String(entry.value).trim();
    if (!rawValue) continue;
    const norm = entry.normalizedHeader.trim().toLowerCase();
    if (!norm) continue;
    if (input.recognizedCurrencyColumns.has(norm)) {
      recognizedEntries.push({
        header: entry.rawHeader || norm,
        normalizedHeader: norm,
        rawValue,
      });
    } else if (isCurrencyBearingColumn(norm)) {
      unrecognizedEntries.push({
        header: entry.rawHeader || norm,
        normalizedHeader: norm,
        rawValue,
      });
    }
  }

  const validRecognized: Array<{ header: string; normalizedHeader: string; currency: string }> = [];
  for (const entry of recognizedEntries) {
    const check = normalizeIsoCurrency(entry.rawValue);
    if (!check.ok) {
      const upper = entry.rawValue.toUpperCase();
      const message = `${input.source}: quarantined ${input.objectLabel} "${input.recordLabel}" with invalid currency "${upper}" in column "${entry.header}" (skipped; not coerced to USD)`;
      return {
        ok: false,
        conflict: {
          reason: 'invalid_currency',
          code: 'INVALID_CURRENCY_CODE',
          incomingCurrency: upper,
          currencyColumns: [entry.header],
          message,
        },
        warnings,
      };
    }
    if (check.currency) {
      validRecognized.push({
        header: entry.header,
        normalizedHeader: entry.normalizedHeader,
        currency: check.currency,
      });
    }
  }

  const distinctRecognized = new Map<string, string[]>();
  for (const entry of validRecognized) {
    const cols = distinctRecognized.get(entry.currency) ?? [];
    cols.push(entry.header);
    distinctRecognized.set(entry.currency, cols);
  }

  if (distinctRecognized.size > 1) {
    const detail = validRecognized.map((e) => `${e.header}="${e.currency}"`).join(', ');
    const message = `${input.source}: quarantined ${input.objectLabel} "${input.recordLabel}" due to conflicting currency columns (${detail}) (skipped; resolve currency conflict before importing)`;
    return {
      ok: false,
      conflict: {
        reason: 'currency_conflict',
        code: 'CURRENCY_CONFLICT',
        incomingCurrency: [...distinctRecognized.keys()].join(' / '),
        currencyColumns: validRecognized.map((e) => e.header),
        message,
      },
      warnings,
    };
  }

  const resolvedCurrency = validRecognized[0]?.currency;

  if (unrecognizedEntries.length > 0) {
    if (!resolvedCurrency && input.hasMonetaryAmount) {
      const detail = unrecognizedEntries.map((e) => `${e.header}="${e.rawValue}"`).join(', ');
      const message = `${input.source}: quarantined ${input.objectLabel} "${input.recordLabel}" because unrecognized currency-bearing column(s) ${detail} appeared alongside a monetary amount (skipped; never silently defaulted to USD)`;
      return {
        ok: false,
        conflict: {
          reason: 'invalid_currency',
          code: 'UNRECOGNIZED_CURRENCY_COLUMN',
          incomingCurrency: unrecognizedEntries[0]!.rawValue.toUpperCase(),
          currencyColumns: unrecognizedEntries.map((e) => e.header),
          message,
        },
        warnings,
      };
    }

    if (resolvedCurrency) {
      const conflictingUnrecognized: Array<{ header: string; rawValue: string }> = [];
      for (const entry of unrecognizedEntries) {
        const checked = normalizeIsoCurrency(entry.rawValue);
        if (!checked.ok || checked.currency !== resolvedCurrency) {
          conflictingUnrecognized.push({ header: entry.header, rawValue: entry.rawValue });
        } else {
          warnings.push(
            `${input.source}: unrecognized currency-bearing column "${entry.header}" matched resolved currency ${resolvedCurrency} on ${input.objectLabel} "${input.recordLabel}"`,
          );
        }
      }
      if (conflictingUnrecognized.length > 0) {
        const detail = [
          `${validRecognized[0]!.header}="${resolvedCurrency}"`,
          ...conflictingUnrecognized.map((e) => `${e.header}="${e.rawValue}"`),
        ].join(', ');
        const message = `${input.source}: quarantined ${input.objectLabel} "${input.recordLabel}" because unrecognized currency-bearing column conflicts with recognized currency (${detail}) (skipped; never silently defaulted to USD)`;
        return {
          ok: false,
          conflict: {
            reason: 'currency_conflict',
            code: 'UNRECOGNIZED_CURRENCY_COLUMN',
            incomingCurrency: `${resolvedCurrency} / ${conflictingUnrecognized[0]!.rawValue.toUpperCase()}`,
            currencyColumns: [
              ...validRecognized.map((e) => e.header),
              ...conflictingUnrecognized.map((e) => e.header),
            ],
            message,
          },
          warnings,
        };
      }
    }
  }

  return {
    ok: true,
    currency: resolvedCurrency,
    warnings,
  };
}

function firstNonEmpty(row: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = row[key];
    if (val !== undefined && val !== null) {
      const s = String(val).trim();
      if (s) return s;
    }
  }
  return '';
}

function firstPresentValue(row: Record<string, unknown>, keys: readonly string[]): { key: string; value: unknown } | undefined {
  for (const key of keys) {
    const val = row[key];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return { key, value: val };
    }
  }
  return undefined;
}

function lookupCaseInsensitiveMap(
  raw: string | undefined,
  map?: Readonly<Record<string, string>>,
): string | undefined {
  if (!raw || !map) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (Object.hasOwn(map, trimmed)) {
    const exact = map[trimmed]?.trim();
    if (exact) return exact;
  }
  const lower = trimmed.toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (k.trim().toLowerCase() === lower) {
      const val = v.trim();
      if (val) return val;
    }
  }
  return undefined;
}

const SYNTHETIC_CUSTOM_FIELD_SLUGS = new Set([
  'secondary_domains',
  'secondary_emails',
  'annual_revenue_cents',
  'estimated_arr_cents',
  'external_refs',
  'source_owner_id',
  'employee_count',
  'city',
  'state',
  'country',
  'lifecycle_stage',
  'lead_status',
  'deal_type',
  'description',
]);

const INFER_BOOL_RE = /^(?:true|false|yes|no)$/i;
const INFER_NUM_RE = /^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;
const INFER_ISO_TS_RE = /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function humanizeFieldLabel(slug: string, rawHeader?: string): string {
  const cleanedRaw = rawHeader?.trim();
  if (cleanedRaw && cleanedRaw.length <= 128) return cleanedRaw;
  return slug
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
    .slice(0, 128) || slug;
}

function inferCustomFieldType(
  values: readonly string[],
  dateFormat: MigrationDateFormat,
): { fieldType: InferredCustomFieldType; options?: string[] } {
  if (values.length === 0) return { fieldType: 'text' };
  if (values.every((v) => INFER_BOOL_RE.test(v))) {
    return { fieldType: 'boolean' };
  }
  if (
    values.every((v) => {
      if (!INFER_NUM_RE.test(v)) return false;
      const n = Number(v.replaceAll(',', ''));
      return Number.isFinite(n);
    })
  ) {
    return { fieldType: 'number' };
  }
  if (
    values.every((v) => {
      if (INFER_ISO_TS_RE.test(v)) {
        return parseImportDate(v.slice(0, 10), 'iso').ok;
      }
      const parsed = parseImportDate(v, dateFormat);
      return parsed.ok && Boolean(parsed.date);
    })
  ) {
    return { fieldType: 'date' };
  }
  const distinct = [...new Set(values)];
  const maxLen = distinct.reduce((m, v) => Math.max(m, v.length), 0);
  if (
    values.length >= 2 &&
    distinct.length >= 2 &&
    distinct.length <= 15 &&
    maxLen <= 48 &&
    (values.length > distinct.length || distinct.length <= 3)
  ) {
    return { fieldType: 'select', options: distinct.sort((a, b) => a.localeCompare(b)) };
  }
  return { fieldType: 'text' };
}

function buildInferredCustomFields(
  acc: Map<string, { objectSlug: 'company' | 'person' | 'deal'; slug: string; rawHeader?: string; values: string[] }>,
  dateFormat: MigrationDateFormat,
): InferredCustomFieldMetadata[] {
  const out: InferredCustomFieldMetadata[] = [];
  const entries = [...acc.values()].sort((a, b) =>
    a.objectSlug !== b.objectSlug ? a.objectSlug.localeCompare(b.objectSlug) : a.slug.localeCompare(b.slug),
  );
  for (const entry of entries) {
    if (entry.values.length === 0) continue;
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(entry.slug)) continue;
    const { fieldType, options } = inferCustomFieldType(entry.values, dateFormat);
    const sampleValues: string[] = [];
    const seenSamples = new Set<string>();
    for (const v of entry.values) {
      if (seenSamples.has(v)) continue;
      seenSamples.add(v);
      sampleValues.push(v.slice(0, 120));
      if (sampleValues.length >= 5) break;
    }
    out.push({
      object_slug: entry.objectSlug,
      slug: entry.slug,
      label: humanizeFieldLabel(entry.slug, entry.rawHeader),
      inferred_field_type: fieldType,
      sample_values: sampleValues,
      non_null_count: entry.values.length,
      ...(options ? { options } : {}),
    });
  }
  return out;
}

/**
 * Deterministic one-click migration normalizer for Salesforce, HubSpot, Folk, Attio, Apollo, and Generic CRM exports.
 * Preserves field presence for non-destructive partial re-imports, maps operational consent states,
 * applies owner/pipeline/stage maps, infers custom field metadata, separates prospect annual revenue
 * from customer ARR, and preserves unknown columns in `custom_fields`.
 */
export function parseIncumbentCrmExport<S extends MigrationImportSource = MigrationSource>(
  source: S,
  files: {
    companiesCsv?: string;
    peopleCsv?: string;
    dealsCsv?: string;
  },
  opts: ParseIncumbentOptions = {},
): NormalizedMigrationBundle<S> {
  const defaultPipeline = opts.defaultPipelineSlug?.trim() || 'sales';
  const numberFormat: MigrationNumberFormat = opts.numberFormat ?? 'auto';
  const dateFormat: MigrationDateFormat = opts.dateFormat ?? 'auto';
  const companies: Array<Record<string, unknown>> = [];
  const people: Array<Record<string, unknown>> = [];
  const deals: Array<Record<string, unknown>> = [];
  const listAssignments: Array<{ listSlug: string; listName: string; email: string }> = [];
  const wonRevenueByQuarterRaw: Record<string, Record<string, number>> = {};
  let unattributedWonCents = 0;
  const unmappedOwnersSet = new Set<string>();
  const customFieldAcc = new Map<
    string,
    { objectSlug: 'company' | 'person' | 'deal'; slug: string; rawHeader?: string; values: string[] }
  >();
  const skippedRows: SkippedMigrationRow[] = [];
  const conflicts: MigrationParseConflict[] = [];
  const warnings: string[] = [];

  const recordCustomFieldSample = (
    objectSlug: 'company' | 'person' | 'deal',
    slug: string,
    rawVal: unknown,
    rawHeader?: string,
  ) => {
    if (SYNTHETIC_CUSTOM_FIELD_SLUGS.has(slug)) return;
    const strVal = rawVal === undefined || rawVal === null ? '' : String(rawVal).trim();
    if (!strVal) return;
    const key = `${objectSlug}:${slug}`;
    let entry = customFieldAcc.get(key);
    if (!entry) {
      entry = { objectSlug, slug, rawHeader, values: [] };
      customFieldAcc.set(key, entry);
    }
    entry.values.push(strVal);
  };

  const resolveMappedOwner = (
    explicitOwnerId: string | undefined,
    sourceOwnerId: string | undefined,
  ): { ownerId?: string; sourceOwnerId?: string } => {
    const rawCandidate = sourceOwnerId || explicitOwnerId;
    if (!rawCandidate) return {};
    const mapped = lookupCaseInsensitiveMap(rawCandidate, opts.ownerMap);
    if (mapped) {
      return { ownerId: mapped, sourceOwnerId: rawCandidate };
    }
    const hasOwnerMap = Boolean(opts.ownerMap && Object.keys(opts.ownerMap).length > 0);
    if (explicitOwnerId && !hasOwnerMap) {
      return { ownerId: explicitOwnerId, sourceOwnerId: rawCandidate };
    }
    unmappedOwnersSet.add(rawCandidate);
    return {
      ...(explicitOwnerId ? { ownerId: explicitOwnerId } : {}),
      sourceOwnerId: rawCandidate,
    };
  };

  const parseStrictMigrationCsv = (
    csvText: string,
    object: 'company' | 'person' | 'deal',
    fileField: 'companies_csv' | 'people_csv' | 'deals_csv',
  ) => {
    const colMap = opts.columnMaps?.[object]
      ? { ...opts.columnMaps[object] }
      : undefined;
    const parsed = parseCsvRecords(csvText, 'raw_import', colMap, { dateFormat });
    if (parsed.fatalError) {
      throw new CsvMalformedError(parsed.fatalError.message, parsed.fatalError.line, {
        ...(parsed.fatalError.details ?? {}),
        file: fileField,
        object,
        source,
      });
    }
    for (const w of parsed.warnings) warnings.push(`${source}: ${w}`);
    for (const err of parsed.errors) {
      if (err.code === 'INCONSISTENT_ROW_WIDTH') {
        conflicts.push({
          object,
          reason: 'malformed_csv_row',
          source_row_number: err.sourceRowNumber,
          line: err.line,
          message: err.message,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        });
      }
    }
    return parsed;
  };

  if (files.companiesCsv?.trim()) {
    const parsed = parseStrictMigrationCsv(files.companiesCsv, 'company', 'companies_csv');
    const companyExtIdKeys = [
      'id', 'hs_object_id', 'record_id', 'record_id_companies', 'record_id_company', 'account_id', 'company_id', 'attio_id', 'apollo_id', 'apollo_account_id',
      'hubspot_company_id', 'salesforce_account_id', 'company_record_id', 'object_record_id', 'external_id', 'external_id__c',
    ] as const;
    const companyNameKeys = [
      'name', 'account_name', 'accountname', 'company_name', 'companyname', 'company', 'record_name', 'recordname', 'organization_name',
    ] as const;
    const companyOwnerKeys = [
      'owner_id',
      'hubspot_owner_id',
      'ownerid',
      'company_owner',
      'account_owner',
      ...OWNER_EMAIL_COLUMN_KEYS,
    ] as const;
    const companyEmployeeKeys = ['numberofemployees', 'number_of_employees', 'employees', 'employee_count'] as const;
    const knownKeys = new Set([
      ...companyNameKeys,
      'domains', 'primary_domain', 'domain', 'domain_norm', 'website', 'company_domain_name',
      'urls', 'web_url', 'company_website', 'industry', 'categories', 'category', 'sector',
      'annualrevenue', 'annual_revenue', 'estimated_annual_revenue',
      'estimated_arr', 'estimated_arr_usd',
      'arr', 'customer_arr', 'contracted_arr', 'arr_cents',
      ...COMPANY_RECOGNIZED_CURRENCY_COLUMNS,
      ...companyExtIdKeys,
      ...companyOwnerKeys,
      ...companyEmployeeKeys,
      'city', 'state', 'country',
      'lifecycle_stage', 'lifecyclestage', 'type', 'status', 'customer_status',
    ]);
    for (let rowIdx = 0; rowIdx < parsed.rows.length; rowIdx++) {
      const r = parsed.rows[rowIdx]!;
      const sourceRowNumber = parsed.rowSourceNumbers[rowIdx] ?? rowIdx + 1;
      const lineNumber = parsed.rowLineNumbers[rowIdx];
      const name = firstNonEmpty(r, companyNameKeys);
      const domainRaw = firstNonEmpty(r, [
        'domains', 'primary_domain', 'domain', 'domain_norm', 'website', 'company_domain_name', 'urls', 'web_url', 'company_website',
      ]);
      const allDomains = extractAllDomains(domainRaw);
      const domain = allDomains[0];
      const secondaryDomains = allDomains.slice(1);
      const extId = firstNonEmpty(r, companyExtIdKeys);
      if (!name && !domain && !extId) {
        const msg = `${source}: skipped empty company row`;
        warnings.push(msg);
        skippedRows.push({
          object: 'company',
          source_row_number: sourceRowNumber,
          source_external_id: null,
          reason_code: 'empty_row',
          message: msg,
        });
        continue;
      }

      const companyLabel = name || domain || extId;
      const annualRevPresent = firstPresentValue(r, ['annualrevenue', 'annual_revenue', 'estimated_annual_revenue']);
      const estArrPresent = firstPresentValue(r, ['estimated_arr', 'estimated_arr_usd']);
      const arrPresent = firstPresentValue(r, ['arr_cents', 'customer_arr', 'contracted_arr', 'arr']);
      const companyRawEntries =
        parsed.rawRows[rowIdx] && parsed.rawRows[rowIdx]!.length > 0
          ? parsed.rawRows[rowIdx]!
          : Object.entries(r).map(([k, v]) => ({ rawHeader: k, normalizedHeader: k, value: v }));
      const companyCurrencyRes = resolveMigrationRowCurrency({
        rawEntries: companyRawEntries,
        recognizedCurrencyColumns: COMPANY_RECOGNIZED_CURRENCY_SET,
        hasMonetaryAmount: Boolean(annualRevPresent || estArrPresent || arrPresent),
        source,
        objectLabel: 'company',
        recordLabel: companyLabel,
      });
      for (const w of companyCurrencyRes.warnings) warnings.push(w);
      if (!companyCurrencyRes.ok && companyCurrencyRes.conflict) {
        const c = companyCurrencyRes.conflict;
        warnings.push(c.message);
        conflicts.push({
          object: 'company',
          reason: c.reason,
          code: c.code,
          currency_columns: c.currencyColumns,
          incoming_name: name || undefined,
          incoming_domain: domain,
          incoming_external_id: extId || null,
          incoming_currency: c.incomingCurrency,
          source_row_number: sourceRowNumber,
          line: lineNumber,
          message: c.message,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        });
        continue;
      }
      let currency = companyCurrencyRes.currency;

      const rawHeaderByNorm = new Map<string, string>();
      for (const entry of companyRawEntries) {
        if (!rawHeaderByNorm.has(entry.normalizedHeader)) {
          rawHeaderByNorm.set(entry.normalizedHeader, entry.rawHeader);
        }
      }
      const customFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        if (!knownKeys.has(k) && v !== undefined && v !== '') {
          customFields[k] = v;
          recordCustomFieldSample('company', k, v, rawHeaderByNorm.get(k));
        }
      }
      if (secondaryDomains.length > 0) {
        customFields.secondary_domains = secondaryDomains;
        warnings.push(
          `${source}: Preserved ${secondaryDomains.length} secondary domain(s) on custom_fields.secondary_domains for ${domain ?? companyLabel}`,
        );
      }

      let moneyRejected:
        | { reason: 'currency_conflict' | 'invalid_amount'; message: string; amount?: string; ccy?: string }
        | undefined;
      let inferredCompanyCurrency: string | undefined;
      let rawArrText: string | undefined;
      let arrIsMinorUnits = false;
      let rawAnnualRevenueText: string | undefined;
      let rawEstimatedArrText: string | undefined;
      let arrDeferredError: { reason: 'currency_conflict' | 'invalid_amount'; message: string; amount: string } | undefined;
      let annualRevDeferredError: { reason: 'currency_conflict' | 'invalid_amount'; message: string; amount: string } | undefined;
      let estArrDeferredError: { reason: 'currency_conflict' | 'invalid_amount'; message: string; amount: string } | undefined;

      const canDeferMoneyPrecision = (
        parsedMoney: ReturnType<typeof parseCanonicalMoney>,
        alreadyMinor: boolean,
      ): boolean =>
        Boolean(
          opts.deferUnqualifiedMoneyPrecision &&
            !currency &&
            !alreadyMinor &&
            (parsedMoney.errorCode === 'AMBIGUOUS_NUMBER_FORMAT' ||
              parsedMoney.errorCode === 'EXCESS_FRACTIONAL_DIGITS'),
        );

      const adoptCompanyCurrency = (inferred: string | undefined, rawText: string) => {
        if (currency || !inferred) return;
        if (inferredCompanyCurrency && inferredCompanyCurrency !== inferred) {
          moneyRejected = {
            reason: 'currency_conflict',
            message: `${source}: company "${companyLabel}" has conflicting currencies "${inferredCompanyCurrency}" and "${inferred}"`,
            amount: rawText,
            ccy: inferred,
          };
        } else {
          inferredCompanyCurrency = inferred;
        }
      };

      // Prospect annual revenue stays on company financial profile (custom_fields.annual_revenue_cents), never arr_cents
      if (annualRevPresent) {
        rawAnnualRevenueText = String(annualRevPresent.value).trim();
        const annualParsed = parseCanonicalMoney({
          rawAmount: annualRevPresent.value,
          rawCurrency: currency,
          numberFormat,
        });
        if (!annualParsed.ok) {
          const msg = `${source}: company "${companyLabel}" (${annualRevPresent.key}): ${annualParsed.error ?? annualParsed.warning ?? 'invalid monetary value'}`;
          if (canDeferMoneyPrecision(annualParsed, false)) {
            annualRevDeferredError = { reason: 'invalid_amount', message: msg, amount: rawAnnualRevenueText };
          } else {
            warnings.push(msg);
            moneyRejected = {
              reason: annualParsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
              message: msg,
              amount: String(annualRevPresent.value),
              ccy: currency ?? annualParsed.detectedCurrency,
            };
          }
        } else {
          if (annualParsed.warning) {
            warnings.push(`${source}: company "${companyLabel}" (${annualRevPresent.key}): ${annualParsed.warning}`);
          }
          if (annualParsed.minorUnits !== undefined) {
            customFields.annual_revenue_cents = annualParsed.minorUnits;
            adoptCompanyCurrency(annualParsed.currency, String(annualRevPresent.value));
          }
        }
      }

      if (!moneyRejected && estArrPresent) {
        rawEstimatedArrText = String(estArrPresent.value).trim();
        const estParsed = parseCanonicalMoney({
          rawAmount: estArrPresent.value,
          rawCurrency: currency,
          numberFormat,
        });
        if (!estParsed.ok) {
          const msg = `${source}: company "${companyLabel}" (${estArrPresent.key}): ${estParsed.error ?? estParsed.warning ?? 'invalid monetary value'}`;
          if (canDeferMoneyPrecision(estParsed, false)) {
            estArrDeferredError = { reason: 'invalid_amount', message: msg, amount: rawEstimatedArrText };
          } else {
            warnings.push(msg);
            moneyRejected = {
              reason: estParsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
              message: msg,
              amount: String(estArrPresent.value),
              ccy: currency ?? estParsed.detectedCurrency,
            };
          }
        } else {
          if (estParsed.warning) {
            warnings.push(`${source}: company "${companyLabel}" (${estArrPresent.key}): ${estParsed.warning}`);
          }
          if (estParsed.minorUnits !== undefined) {
            customFields.estimated_arr_cents = estParsed.minorUnits;
            adoptCompanyCurrency(estParsed.currency, String(estArrPresent.value));
          }
        }
      }

      // Only explicit customer ARR headers populate operational arr_cents
      let arrCents: number | undefined;
      if (!moneyRejected && arrPresent) {
        rawArrText = String(arrPresent.value).trim();
        arrIsMinorUnits = arrPresent.key === 'arr_cents';
        const arrParsed = parseCanonicalMoney({
          rawAmount: arrPresent.value,
          rawCurrency: currency,
          numberFormat,
          alreadyMinorUnits: arrIsMinorUnits,
        });
        if (!arrParsed.ok) {
          const msg = `${source}: company "${companyLabel}" (${arrPresent.key}): ${arrParsed.error ?? arrParsed.warning ?? 'invalid monetary value'}`;
          if (canDeferMoneyPrecision(arrParsed, arrIsMinorUnits)) {
            arrDeferredError = { reason: 'invalid_amount', message: msg, amount: rawArrText };
          } else {
            warnings.push(msg);
            moneyRejected = {
              reason: arrParsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
              message: msg,
              amount: String(arrPresent.value),
              ccy: currency ?? arrParsed.detectedCurrency,
            };
          }
        } else {
          if (arrParsed.warning) {
            warnings.push(`${source}: company "${companyLabel}" (${arrPresent.key}): ${arrParsed.warning}`);
          }
          if (arrParsed.minorUnits !== undefined) {
            arrCents = arrParsed.minorUnits;
            adoptCompanyCurrency(arrParsed.currency, String(arrPresent.value));
          }
        }
      }

      if (moneyRejected) {
        if (!warnings.includes(moneyRejected.message)) warnings.push(moneyRejected.message);
        conflicts.push({
          object: 'company',
          reason: moneyRejected.reason,
          ...(moneyRejected.reason === 'currency_conflict' ? { code: 'CURRENCY_CONFLICT' as const } : {}),
          incoming_name: name || undefined,
          incoming_domain: domain,
          incoming_external_id: extId || null,
          incoming_currency: moneyRejected.ccy,
          incoming_amount: moneyRejected.amount,
          source_row_number: sourceRowNumber,
          line: lineNumber,
          message: moneyRejected.message,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        });
        continue;
      }

      if (!currency) {
        currency = inferredCompanyCurrency;
      }
      const companyCurrencyExplicit = currency !== undefined;

      const industry = firstNonEmpty(r, ['industry', 'categories', 'category', 'sector']) || undefined;
      const stageRaw = firstNonEmpty(r, ['lifecycle_stage', 'lifecyclestage', 'type', 'status', 'customer_status']);
      const lifecycleStage = stageRaw ? (/customer|client/i.test(stageRaw) ? 'customer' : 'prospect') : undefined;
      const rawEmployees = firstNonEmpty(r, companyEmployeeKeys);
      let employeeCount: number | undefined;
      if (rawEmployees) {
        const cleanedEmp = rawEmployees.replace(/[,\s]/g, '');
        if (/^\d+$/.test(cleanedEmp)) {
          employeeCount = Number(cleanedEmp);
        }
      }
      const city = firstNonEmpty(r, ['city']) || undefined;
      const state = firstNonEmpty(r, ['state']) || undefined;
      const country = firstNonEmpty(r, ['country']) || undefined;
      const explicitOwnerId = firstNonEmpty(r, ['owner_id']) || undefined;
      const rawSourceOwnerId = firstNonEmpty(r, companyOwnerKeys) || undefined;
      const ownerResolved = resolveMappedOwner(explicitOwnerId, rawSourceOwnerId);
      const resolvedOwnerId = ownerResolved.ownerId;
      const sourceOwnerId = ownerResolved.sourceOwnerId;

      const presentFields: string[] = [];
      if (name) presentFields.push('name');
      if (domain) presentFields.push('domain_norm');
      if (industry) presentFields.push('industry');
      if (arrCents !== undefined || arrDeferredError) presentFields.push('arr_cents');
      if (currency) presentFields.push('currency');
      if (lifecycleStage) presentFields.push('lifecycle_stage');
      if (employeeCount !== undefined) presentFields.push('employee_count');
      if (city) presentFields.push('city');
      if (state) presentFields.push('state');
      if (country) presentFields.push('country');
      if (resolvedOwnerId) presentFields.push('owner_id');
      if (sourceOwnerId) presentFields.push('source_owner_id');

      companies.push({
        source_row_number: sourceRowNumber,
        name: name || undefined,
        ...(extId ? { external_id: extId } : {}),
        domain_norm: domain,
        industry,
        arr_cents: arrCents,
        currency,
        currency_explicit: companyCurrencyExplicit,
        ...(rawArrText !== undefined ? { raw_arr_text: rawArrText, arr_is_minor_units: arrIsMinorUnits } : {}),
        ...(rawAnnualRevenueText !== undefined ? { raw_annual_revenue_text: rawAnnualRevenueText } : {}),
        ...(rawEstimatedArrText !== undefined ? { raw_estimated_arr_text: rawEstimatedArrText } : {}),
        ...(arrDeferredError ? { arr_deferred_error: arrDeferredError } : {}),
        ...(annualRevDeferredError ? { annual_revenue_deferred_error: annualRevDeferredError } : {}),
        ...(estArrDeferredError ? { estimated_arr_deferred_error: estArrDeferredError } : {}),
        lifecycle_stage: lifecycleStage,
        ...(employeeCount !== undefined ? { employee_count: employeeCount } : {}),
        ...(city ? { city } : {}),
        ...(state ? { state } : {}),
        ...(country ? { country } : {}),
        ...(resolvedOwnerId ? { owner_id: resolvedOwnerId } : {}),
        ...(sourceOwnerId ? { source_owner_id: sourceOwnerId } : {}),
        present_fields: presentFields,
        external_refs: extId ? { [`${source}_id`]: extId } : {},
        custom_fields: customFields,
      });
    }
  }

  if (files.peopleCsv?.trim()) {
    const parsed = parseStrictMigrationCsv(files.peopleCsv, 'person', 'people_csv');
    const personAssocCompanyIdKeys = [
      'associated_company_ids', 'associated_company_id', 'associatedcompanyid', 'associated_account_ids', 'associated_account_id',
      'record_id_companies', 'record_id_company',
      'company_id', 'account_id', 'accountid', 'primary_company_id',
    ] as const;
    const personExtIdKeys = [
      'id', 'hs_object_id', 'record_id', 'record_id_contacts', 'record_id_contact',
      'contact_id', 'person_id', 'attio_id', 'apollo_id', 'apollo_contact_id',
      'hubspot_contact_id', 'salesforce_contact_id', 'contact_record_id', 'object_record_id', 'external_id', 'external_id__c',
    ] as const;
    const personPhoneKeys = [
      'phone', 'mobilephone', 'phone_number', 'mobile_phone', 'work_phone', 'direct_phone',
      'corporate_phone', 'work_direct_phone', 'first_phone',
    ] as const;
    const personOwnerKeys = [
      'owner_id',
      'hubspot_owner_id',
      'ownerid',
      'contact_owner',
      ...OWNER_EMAIL_COLUMN_KEYS,
    ] as const;
    const personExplicitColMap = opts.columnMaps?.person;
    const warnedExcludedEmailCols = new Set<string>();
    for (const rawHeaderOriginal of parsed.rawHeaders) {
      const normH = normalizeEmailHeaderSlug(rawHeaderOriginal);
      if (!normH || warnedExcludedEmailCols.has(normH)) continue;
      const mappedTarget = personExplicitColMap?.[rawHeaderOriginal] ?? personExplicitColMap?.[normH];
      if (mappedTarget === 'primary_email_norm' || mappedTarget === 'emails_json') continue;
      if (isExcludedOrAmbiguousEmailColumn(normH)) {
        warnedExcludedEmailCols.add(normH);
        warnings.push(
          isOwnerAttributionEmailColumn(normH)
            ? `${source}: column "${rawHeaderOriginal}" mapped to owner attribution (owner_ref) and excluded from customer email identities`
            : `${source}: column "${rawHeaderOriginal}" excluded from customer email identities (non-contact role or unsupported email column; map explicitly via column_maps to import as contact email)`,
        );
      }
    }
    const knownKeys = new Set<string>([
      ...ALL_RECOGNIZED_EMAIL_COLUMN_KEYS,
      'firstname', 'first_name', 'lastname', 'last_name', 'full_name', 'name', 'person_name',
      'title', 'job_title', 'jobtitle', 'role', 'headline',
      ...personPhoneKeys,
      'lifecyclestage', 'lifecycle_stage', 'hs_lead_status', 'lead_status', 'leadstatus',
      ...personOwnerKeys,
      'company_domain', 'company_domains', 'associated_company_domain', 'primary_company_domain', 'company_website', 'website',
      'account_name', 'associated_company', 'primary_company', 'company', 'company_name', 'organization',
      'groups', 'folk_groups', 'lists', 'list', 'list_name', 'attio_lists', 'collections',
      ...personAssocCompanyIdKeys,
      ...personExtIdKeys,
      ...OPT_OUT_FLAG_COLUMNS,
      ...BOUNCE_INDICATOR_COLUMNS,
      ...CONSENT_STATUS_COLUMNS,
    ]);
    const listSlugByCanonicalName = new Map<string, { slug: string; displayName: string }>();
    const listOwnerBySlug = new Map<string, { canonicalName: string; displayName: string }>();
    const takenListSlugs = new Set<string>();

    for (let rowIdx = 0; rowIdx < parsed.rows.length; rowIdx++) {
      const r = parsed.rows[rowIdx]!;
      const sourceRowNumber = parsed.rowSourceNumbers[rowIdx] ?? rowIdx + 1;
      const rawEntries = parsed.rawRows[rowIdx] ?? [];
      const identities = extractContactEmailIdentitiesFromRow(r, rawEntries);
      const email = identities.primaryEmail ?? undefined;
      const secondaryEmails = identities.secondaryEmails;
      const allEmails = identities.allEmails;
      const identitySourceColumns = identities.identitySourceColumns;
      const extId = firstNonEmpty(r, personExtIdKeys);
      if (!email && !extId) {
        const msg = `${source}: skipped contact row without email`;
        warnings.push(msg);
        skippedRows.push({
          object: 'person',
          source_row_number: sourceRowNumber,
          source_external_id: null,
          reason_code: 'missing_identity_key',
          message: msg,
        });
        continue;
      }
      let firstName = firstNonEmpty(r, ['firstname', 'first_name']);
      let lastName = firstNonEmpty(r, ['lastname', 'last_name']);
      const fullName = firstNonEmpty(r, ['full_name', 'name', 'person_name']);
      if (!firstName && fullName) {
        const split = splitFullName(fullName);
        firstName = split.first_name;
        lastName = split.last_name ?? '';
      }
      const title = firstNonEmpty(r, ['title', 'job_title', 'jobtitle', 'role', 'headline']) || undefined;
      const phones: string[] = [];
      const seenPhones = new Set<string>();
      for (const pk of personPhoneKeys) {
        const rawPhone = r[pk];
        if (rawPhone === undefined || rawPhone === null) continue;
        for (const piece of String(rawPhone).split(/[;,|]+/)) {
          const cleaned = piece.trim();
          if (cleaned && !seenPhones.has(cleaned)) {
            seenPhones.add(cleaned);
            phones.push(cleaned);
          }
        }
      }
      const lifecycleStage = firstNonEmpty(r, ['lifecyclestage', 'lifecycle_stage']) || undefined;
      const leadStatus = firstNonEmpty(r, ['hs_lead_status', 'lead_status', 'leadstatus']) || undefined;
      const explicitOwnerId = firstNonEmpty(r, ['owner_id']) || undefined;
      const rawSourceOwnerId = firstNonEmpty(r, personOwnerKeys) || undefined;
      const ownerResolved = resolveMappedOwner(explicitOwnerId, rawSourceOwnerId);
      const resolvedOwnerId = ownerResolved.ownerId;
      const sourceOwnerId = ownerResolved.sourceOwnerId;
      const companyDomain = extractFirstDomain(
        firstNonEmpty(r, [
          'company_domain', 'company_domains', 'associated_company_domain', 'primary_company_domain', 'company_website', 'website',
        ]),
      );
      const companyName =
        firstNonEmpty(r, ['account_name', 'associated_company', 'primary_company', 'company', 'company_name', 'organization']) ||
        undefined;
      const associatedCompanyIds = collectAssociationIds(r, personAssocCompanyIdKeys);
      const consentEntries: Array<readonly [string, unknown]> =
        rawEntries.length > 0
          ? rawEntries.map((entry) => [entry.normalizedHeader, entry.value] as const)
          : Object.entries(r);
      const consentState = resolveConsentEntries(consentEntries, source, email ?? extId, warnings);
      const consentNotOptedOut =
        consentState !== 'withdrawn' && hasExplicitNonWithdrawnConsentEntries(consentEntries);

      // Folk groups & Attio/HubSpot lists -> Archway CRM curated lists with collision-safe slugs
      const groupsRaw = firstNonEmpty(r, ['groups', 'folk_groups', 'lists', 'list', 'list_name', 'attio_lists', 'collections']);
      if (groupsRaw && email) {
        for (const g of groupsRaw.split(/[;,|]/).map((x) => x.trim()).filter(Boolean)) {
          const canonicalName = g.toLowerCase();
          let assigned = listSlugByCanonicalName.get(canonicalName);
          if (!assigned) {
            const baseSlug = normalizeBaseListSlug(g);
            const existingOwner = listOwnerBySlug.get(baseSlug);
            if (!existingOwner) {
              assigned = { slug: baseSlug, displayName: g };
              listSlugByCanonicalName.set(canonicalName, assigned);
              listOwnerBySlug.set(baseSlug, { canonicalName, displayName: g });
              takenListSlugs.add(baseSlug);
            } else {
              const disambiguated = disambiguateListSlug(g, takenListSlugs, baseSlug);
              assigned = { slug: disambiguated, displayName: g };
              listSlugByCanonicalName.set(canonicalName, assigned);
              listOwnerBySlug.set(disambiguated, { canonicalName, displayName: g });
              takenListSlugs.add(disambiguated);
              warnings.push(
                `${source}: List slug collision disambiguated: "${g}" -> "${disambiguated}" (collided with "${existingOwner.displayName}" on slug "${baseSlug}")`,
              );
            }
          }
          listAssignments.push({
            listSlug: assigned.slug,
            listName: assigned.displayName,
            email,
          });
        }
      }

      const personRawHeaderByNorm = new Map<string, string>();
      for (const entry of rawEntries) {
        if (!personRawHeaderByNorm.has(entry.normalizedHeader)) {
          personRawHeaderByNorm.set(entry.normalizedHeader, entry.rawHeader);
        }
      }
      const customFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        if (!knownKeys.has(k) && !isConsentImportColumn(k) && !isRecognizedEmailColumn(k) && v !== undefined && v !== '') {
          customFields[k] = v;
          recordCustomFieldSample('person', k, v, personRawHeaderByNorm.get(k));
        }
      }
      if (secondaryEmails.length > 0) {
        customFields.secondary_emails = secondaryEmails;
        warnings.push(
          `${source}: Preserved ${secondaryEmails.length} secondary email(s) on custom_fields.secondary_emails for ${email ?? extId}`,
        );
      }

      const presentFields: string[] = [];
      if (email) presentFields.push('primary_email_norm');
      if (allEmails.length > 0) presentFields.push('emails_json');
      if (phones.length > 0) presentFields.push('phones_json');
      if (firstName) presentFields.push('first_name');
      if (lastName) presentFields.push('last_name');
      if (title) presentFields.push('title');
      if (lifecycleStage) presentFields.push('lifecycle_stage');
      if (leadStatus) presentFields.push('lead_status');
      if (resolvedOwnerId) presentFields.push('owner_id');
      if (sourceOwnerId) presentFields.push('source_owner_id');
      if (companyDomain) presentFields.push('company_domain');
      if (companyName) presentFields.push('company_name');
      if (associatedCompanyIds.length > 0) presentFields.push('associated_company_ids');
      if (consentState) presentFields.push('consent_state');

      people.push({
        source_row_number: sourceRowNumber,
        first_name: firstName || undefined,
        last_name: lastName || undefined,
        ...(extId ? { external_id: extId } : {}),
        primary_email_norm: email ?? null,
        ...(allEmails.length > 0 ? { emails_json: allEmails } : {}),
        ...(Object.keys(identitySourceColumns).length > 0 ? { identity_source_columns: identitySourceColumns } : {}),
        ...(phones.length > 0 ? { phones_json: phones } : {}),
        title,
        ...(lifecycleStage ? { lifecycle_stage: lifecycleStage } : {}),
        ...(leadStatus ? { lead_status: leadStatus } : {}),
        ...(resolvedOwnerId ? { owner_id: resolvedOwnerId } : {}),
        ...(sourceOwnerId ? { source_owner_id: sourceOwnerId, owner_ref: sourceOwnerId } : rawSourceOwnerId ? { owner_ref: rawSourceOwnerId } : {}),
        company_domain: companyDomain,
        company_name: companyName,
        ...(associatedCompanyIds.length > 0 ? { associated_company_ids: associatedCompanyIds } : {}),
        consent_state: consentState,
        ...(consentNotOptedOut ? { consent_not_opted_out: true } : {}),
        present_fields: presentFields,
        external_refs: extId ? { [`${source}_id`]: extId } : {},
        custom_fields: customFields,
      });
    }
  }

  if (files.dealsCsv?.trim()) {
    const parsed = parseStrictMigrationCsv(files.dealsCsv, 'deal', 'deals_csv');
    const dealAssocCompanyIdKeys = [
      'associated_company_ids', 'associated_company_id', 'associatedcompanyid', 'associated_account_ids', 'associated_account_id',
      'record_id_companies', 'record_id_company',
      'company_id', 'account_id', 'accountid', 'primary_company_id',
    ] as const;
    const dealAssocContactIdKeys = [
      'associated_contact_ids', 'associated_contact_id', 'associatedcontactid', 'associatedvids', 'associated_person_ids', 'associated_person_id',
      'record_id_contacts', 'record_id_contact',
      'contact_id', 'contactid', 'primary_contact_id', 'primary_person_id',
    ] as const;
    const dealExtIdKeys = [
      'id', 'hs_object_id', 'record_id', 'record_id_deals', 'record_id_deal',
      'deal_id', 'opportunity_id', 'attio_id', 'apollo_id', 'apollo_deal_id',
      'hubspot_deal_id', 'salesforce_opportunity_id', 'deal_record_id', 'object_record_id', 'external_id', 'external_id__c',
    ] as const;
    const dealTitleKeys = [
      'name', 'opportunity_name', 'opportunityname', 'deal_name', 'dealname', 'title', 'record_name', 'recordname',
    ] as const;
    const dealStageKeys = [
      'stage_slug', 'stagename', 'deal_stage', 'dealstage', 'stage', 'status', 'pipeline_stage', 'opportunity_stage',
    ] as const;
    const dealOwnerKeys = [
      'owner_id',
      'hubspot_owner_id',
      'ownerid',
      'deal_owner',
      'opportunity_owner',
      ...OWNER_EMAIL_COLUMN_KEYS,
    ] as const;
    const knownKeys = new Set<string>([
      ...dealTitleKeys,
      'pipeline', 'pipeline_slug', 'deal_pipeline',
      ...dealStageKeys,
      'amount', 'deal_value', 'value', 'estimated_value', 'deal_amount', 'amount_cents',
      ...DEAL_RECOGNIZED_CURRENCY_COLUMNS,
      'probability', 'deal_probability', 'win_probability', 'close_probability', 'probability_bps', 'hs_deal_stage_probability',
      'closedate', 'close_date', 'expected_close_date', 'target_close_date',
      ...dealOwnerKeys,
      'dealtype', 'deal_type', 'description', 'deal_description',
      'company_domain', 'account_domain', 'associated_company_domain', 'associated_company_domains', 'domains',
      'account_name', 'associated_company', 'associated_company_name', 'company', 'company_name',
      'contact_email', 'primary_contact_email', 'associated_people', 'associated_person_email', 'associated_contacts', 'people_emails', 'email',
      ...dealAssocCompanyIdKeys,
      ...dealAssocContactIdKeys,
      ...dealExtIdKeys,
    ]);
    for (let rowIdx = 0; rowIdx < parsed.rows.length; rowIdx++) {
      const r = parsed.rows[rowIdx]!;
      const sourceRowNumber = parsed.rowSourceNumbers[rowIdx] ?? rowIdx + 1;
      const lineNumber = parsed.rowLineNumbers[rowIdx];
      const title = firstNonEmpty(r, dealTitleKeys);
      const extId = firstNonEmpty(r, dealExtIdKeys);
      if (!title) {
        const msg = `${source}: skipped deal row without title`;
        warnings.push(msg);
        skippedRows.push({
          object: 'deal',
          source_row_number: sourceRowNumber,
          source_external_id: extId || null,
          reason_code: 'missing_title',
          message: msg,
        });
        continue;
      }

      const rawPipelineInput = firstNonEmpty(r, ['pipeline', 'pipeline_slug', 'deal_pipeline']);
      const rawPipeline = lookupCaseInsensitiveMap(rawPipelineInput, opts.pipelineMap) ?? rawPipelineInput;
      let explicitCsvPipeline: string | undefined;
      let fallbackFromInvalidPipeline = false;
      if (rawPipeline) {
        const resolvedPipeline = resolveImportedPipelineSlug(
          rawPipeline,
          opts.validPipelines,
          opts.validStagesByPipeline,
        );
        if (resolvedPipeline.slug) {
          explicitCsvPipeline = resolvedPipeline.slug;
        } else {
          fallbackFromInvalidPipeline = true;
          const reason = resolvedPipeline.knownCatalog ? 'unknown' : 'invalid';
          warnings.push(
            `${source}: ${reason} pipeline "${rawPipeline}" for deal "${title}" (falling back to default pipeline "${defaultPipeline}")`,
          );
        }
      }

      const targetPipelineForStage = explicitCsvPipeline ?? defaultPipeline;
      const stagesForRow = opts.validStagesByPipeline?.get(targetPipelineForStage) ?? opts.validStages;
      const rawStage = firstNonEmpty(r, dealStageKeys);
      let stageSlug: string | undefined;
      let status: 'open' | 'won' | 'lost' | undefined;
      let stageMatchKind: StageMatchKind | undefined;
      let stageWarningDeferred = false;
      let unmappedStageConflict: { reason: 'unmapped_stage' | 'ambiguous_stage'; message: string } | undefined;

      if (rawStage) {
        const baseMapped = mapStageName(rawStage, targetPipelineForStage, stagesForRow, opts.stageMap);
        if (baseMapped.matched) {
          const mapped = stagesForRow?.length
            ? resolveImportedDealStage(
                { ...baseMapped, rawStage, pipelineSlug: targetPipelineForStage, stageMap: opts.stageMap },
                stagesForRow,
              )
            : { stageSlug: baseMapped.stageSlug, status: baseMapped.status };
          stageSlug = mapped.stageSlug;
          status = mapped.status;
          stageMatchKind = baseMapped.matchKind;
        } else {
          let matchedOtherPipeline = false;
          if (!explicitCsvPipeline && opts.validStagesByPipeline) {
            for (const [otherSlug, otherStages] of opts.validStagesByPipeline.entries()) {
              if (otherSlug === targetPipelineForStage) continue;
              if (mapStageName(rawStage, otherSlug, otherStages, opts.stageMap).matched) {
                matchedOtherPipeline = true;
                break;
              }
            }
          }
          if (matchedOtherPipeline) {
            stageWarningDeferred = true;
            stageMatchKind = 'unmapped';
          } else {
            const reason = baseMapped.reason ?? 'unmapped_stage';
            const label = reason === 'ambiguous_stage' ? 'ambiguous/negated' : 'unmapped';
            const msg = `${source}: quarantined deal "${title}" with ${label} stage "${rawStage}" (provide explicit stage_map; never inferred as closed_won or qualification)`;
            warnings.push(msg);
            unmappedStageConflict = { reason, message: msg };
          }
        }
      }

      const amountPresent = firstPresentValue(r, ['amount_cents', 'amount', 'deal_value', 'value', 'estimated_value', 'deal_amount']);
      const dealRawEntries =
        parsed.rawRows[rowIdx] && parsed.rawRows[rowIdx]!.length > 0
          ? parsed.rawRows[rowIdx]!
          : Object.entries(r).map(([k, v]) => ({ rawHeader: k, normalizedHeader: k, value: v }));
      const dealCurrencyRes = resolveMigrationRowCurrency({
        rawEntries: dealRawEntries,
        recognizedCurrencyColumns: DEAL_RECOGNIZED_CURRENCY_SET,
        hasMonetaryAmount: Boolean(amountPresent),
        source,
        objectLabel: 'deal',
        recordLabel: title,
      });
      for (const w of dealCurrencyRes.warnings) warnings.push(w);
      let currency: string | undefined = dealCurrencyRes.ok ? dealCurrencyRes.currency : undefined;
      const currencyConflict = !dealCurrencyRes.ok ? dealCurrencyRes.conflict : undefined;
      if (currencyConflict) {
        warnings.push(currencyConflict.message);
      }

      let amountCents: number | undefined;
      let rawAmountText: string | undefined;
      let amountIsMinorUnits = false;
      let amountDeferredError:
        | { reason: 'currency_conflict' | 'invalid_amount'; message: string; rawAmount: string }
        | undefined;
      let invalidAmountConflict:
        | { reason: 'currency_conflict' | 'invalid_amount'; message: string; rawAmount: string; detectedCcy?: string }
        | undefined;
      if (amountPresent) {
        rawAmountText = String(amountPresent.value).trim();
        amountIsMinorUnits = amountPresent.key === 'amount_cents';
        const amountParsed = parseCanonicalMoney({
          rawAmount: amountPresent.value,
          rawCurrency: currencyConflict ? undefined : currency,
          numberFormat,
          alreadyMinorUnits: amountIsMinorUnits,
        });
        if (!amountParsed.ok) {
          const msg = `${source}: deal "${title}" (${amountPresent.key}): ${amountParsed.error ?? amountParsed.warning ?? 'invalid monetary value'}`;
          if (
            opts.deferUnqualifiedMoneyPrecision &&
            !currency &&
            !currencyConflict &&
            !amountIsMinorUnits &&
            (amountParsed.errorCode === 'AMBIGUOUS_NUMBER_FORMAT' ||
              amountParsed.errorCode === 'EXCESS_FRACTIONAL_DIGITS')
          ) {
            amountDeferredError = {
              reason: 'invalid_amount',
              message: msg,
              rawAmount: rawAmountText,
            };
          } else {
            warnings.push(msg);
            invalidAmountConflict = {
              reason: amountParsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
              message: msg,
              rawAmount: String(amountPresent.value),
              detectedCcy: amountParsed.detectedCurrency,
            };
          }
        } else {
          if (amountParsed.warning) {
            warnings.push(`${source}: deal "${title}" (${amountPresent.key}): ${amountParsed.warning}`);
          }
          if (amountParsed.minorUnits !== undefined) {
            amountCents = amountParsed.minorUnits;
            if (!currency && !currencyConflict && amountParsed.currency) {
              currency = amountParsed.currency;
            }
          }
        }
      }
      const dealCurrencyExplicit = currency !== undefined;

      const probabilityBps = parseProbabilityBps(r, source, title, warnings);

      const closeRaw = firstNonEmpty(r, ['closedate', 'close_date', 'expected_close_date', 'target_close_date']);
      let closeDate: string | undefined;
      let ambiguousDateConflict: { message: string } | undefined;
      if (closeRaw) {
        const parsedDate = parseImportDate(closeRaw, dateFormat);
        if (parsedDate.ok) {
          closeDate = parsedDate.date;
        } else if (parsedDate.code === 'AMBIGUOUS_DATE_FORMAT') {
          const msg = `${source}: ambiguous close date "${closeRaw}" for deal "${title}" (AMBIGUOUS_DATE_FORMAT: ${parsedDate.message ?? 'select mdy or dmy'})`;
          warnings.push(msg);
          ambiguousDateConflict = { message: msg };
        } else {
          warnings.push(`${source}: invalid close date "${closeRaw}" for deal "${title}"`);
        }
      }
      const dealType = firstNonEmpty(r, ['dealtype', 'deal_type']) || undefined;
      const description = firstNonEmpty(r, ['description', 'deal_description']) || undefined;
      const explicitOwnerId = firstNonEmpty(r, ['owner_id']) || undefined;
      const rawSourceOwnerId = firstNonEmpty(r, dealOwnerKeys) || undefined;
      const ownerResolved = resolveMappedOwner(explicitOwnerId, rawSourceOwnerId);
      const resolvedOwnerId = ownerResolved.ownerId;
      const sourceOwnerId = ownerResolved.sourceOwnerId;

      const companyDomain = extractFirstDomain(
        firstNonEmpty(r, ['company_domain', 'account_domain', 'associated_company_domain', 'associated_company_domains', 'domains']),
      );
      const companyName =
        firstNonEmpty(r, ['account_name', 'associated_company', 'associated_company_name', 'company', 'company_name']) ||
        undefined;
      const contactEmail = extractFirstEmail(
        firstNonEmpty(r, [
          'contact_email', 'primary_contact_email', 'associated_people', 'associated_person_email',
          'associated_contacts', 'people_emails', 'email',
        ]),
      );
      const associatedCompanyIds = collectAssociationIds(r, dealAssocCompanyIdKeys);
      const associatedContactIds = collectAssociationIds(r, dealAssocContactIdKeys);

      if (currencyConflict) {
        conflicts.push({
          object: 'deal',
          reason: currencyConflict.reason,
          code: currencyConflict.code,
          currency_columns: currencyConflict.currencyColumns,
          incoming_title: title,
          incoming_external_id: extId || null,
          incoming_currency: currencyConflict.incomingCurrency,
          ...(rawAmountText ? { incoming_amount: rawAmountText } : {}),
          source_row_number: sourceRowNumber,
          line: lineNumber,
          message: currencyConflict.message,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        });
        continue;
      }

      if (invalidAmountConflict) {
        conflicts.push({
          object: 'deal',
          reason: invalidAmountConflict.reason,
          ...(invalidAmountConflict.reason === 'currency_conflict' ? { code: 'CURRENCY_CONFLICT' as const } : {}),
          incoming_title: title,
          incoming_external_id: extId || null,
          incoming_currency: currency ?? invalidAmountConflict.detectedCcy,
          incoming_amount: invalidAmountConflict.rawAmount,
          source_row_number: sourceRowNumber,
          line: lineNumber,
          message: invalidAmountConflict.message,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        });
        continue;
      }

      if (unmappedStageConflict) {
        conflicts.push({
          object: 'deal',
          reason: unmappedStageConflict.reason,
          incoming_title: title,
          incoming_external_id: extId || null,
          incoming_stage: rawStage,
          ...(currency ? { incoming_currency: currency } : {}),
          ...(amountCents !== undefined ? { incoming_amount_cents: amountCents } : {}),
          source_row_number: sourceRowNumber,
          line: lineNumber,
          message: unmappedStageConflict.message,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        });
        continue;
      }

      if (ambiguousDateConflict) {
        conflicts.push({
          object: 'deal',
          reason: 'ambiguous_date',
          code: 'AMBIGUOUS_DATE_FORMAT',
          incoming_title: title,
          incoming_external_id: extId || null,
          incoming_close_date: closeRaw,
          ...(currency ? { incoming_currency: currency } : {}),
          ...(amountCents !== undefined ? { incoming_amount_cents: amountCents } : {}),
          source_row_number: sourceRowNumber,
          line: lineNumber,
          message: ambiguousDateConflict.message,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        });
        continue;
      }

      const dealRawHeaderByNorm = new Map<string, string>();
      for (const entry of dealRawEntries) {
        if (!dealRawHeaderByNorm.has(entry.normalizedHeader)) {
          dealRawHeaderByNorm.set(entry.normalizedHeader, entry.rawHeader);
        }
      }
      const customFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        if (!knownKeys.has(k) && v !== undefined && v !== '') {
          customFields[k] = v;
          recordCustomFieldSample('deal', k, v, dealRawHeaderByNorm.get(k));
        }
      }

      const pipelineSlug =
        explicitCsvPipeline ??
        (fallbackFromInvalidPipeline
          ? defaultPipeline
          : opts.defaultPipelineSlug?.trim() || (rawStage ? defaultPipeline : undefined));

      const presentFields: string[] = ['title'];
      if (explicitCsvPipeline) presentFields.push('pipeline_slug');
      if (stageSlug !== undefined || stageWarningDeferred) presentFields.push('stage_slug', 'status');
      if (amountCents !== undefined || amountDeferredError) presentFields.push('amount_cents');
      if (currency !== undefined) presentFields.push('currency');
      if (probabilityBps !== undefined) presentFields.push('probability_bps');
      if (closeDate !== undefined) presentFields.push('close_date');
      if (dealType !== undefined) presentFields.push('deal_type');
      if (description !== undefined) presentFields.push('description');
      if (resolvedOwnerId !== undefined) presentFields.push('owner_id');
      if (sourceOwnerId !== undefined) presentFields.push('source_owner_id');
      if (companyDomain !== undefined) presentFields.push('company_domain');
      if (companyName !== undefined) presentFields.push('company_name');
      if (contactEmail !== undefined) presentFields.push('contact_email');
      if (associatedCompanyIds.length > 0) presentFields.push('associated_company_ids');
      if (associatedContactIds.length > 0) presentFields.push('associated_contact_ids');

      if (status === 'won') {
        const wonCcy = currency ?? 'USD';
        const wonAmt = amountCents ?? 0;
        const quarter = closeDate ? toFiscalQuarter(closeDate) : null;
        if (quarter) {
          wonRevenueByQuarterRaw[quarter] ??= {};
          wonRevenueByQuarterRaw[quarter]![wonCcy] = (wonRevenueByQuarterRaw[quarter]![wonCcy] ?? 0) + wonAmt;
        } else {
          wonRevenueByQuarterRaw.unattributed ??= {};
          wonRevenueByQuarterRaw.unattributed[wonCcy] = (wonRevenueByQuarterRaw.unattributed[wonCcy] ?? 0) + wonAmt;
          unattributedWonCents += wonAmt;
        }
      }

      deals.push({
        source_row_number: sourceRowNumber,
        title,
        ...(extId ? { external_id: extId } : {}),
        pipeline_slug: pipelineSlug,
        stage_slug: stageSlug,
        status,
        ...(rawStage ? { source_stage: rawStage } : {}),
        ...(stageMatchKind ? { stage_match_kind: stageMatchKind } : {}),
        ...(stageWarningDeferred ? { stage_warning_deferred: true } : {}),
        amount_cents: amountCents,
        currency,
        currency_explicit: dealCurrencyExplicit,
        ...(rawAmountText !== undefined ? { raw_amount_text: rawAmountText, amount_is_minor_units: amountIsMinorUnits } : {}),
        ...(amountDeferredError ? { amount_deferred_error: amountDeferredError } : {}),
        probability_bps: probabilityBps,
        close_date: closeDate,
        ...(dealType !== undefined ? { deal_type: dealType } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(resolvedOwnerId !== undefined ? { owner_id: resolvedOwnerId } : {}),
        ...(sourceOwnerId !== undefined ? { source_owner_id: sourceOwnerId } : {}),
        company_domain: companyDomain,
        company_name: companyName,
        contact_email: contactEmail,
        ...(associatedCompanyIds.length > 0 ? { associated_company_ids: associatedCompanyIds } : {}),
        ...(associatedContactIds.length > 0 ? { associated_contact_ids: associatedContactIds } : {}),
        present_fields: presentFields,
        external_refs: extId ? { [`${source}_id`]: extId } : {},
        custom_fields: customFields,
      });
    }
  }

  const inferredCustomFields = buildInferredCustomFields(customFieldAcc, dateFormat);

  return {
    source,
    companies,
    people,
    deals,
    listAssignments,
    won_revenue_by_quarter: sortWonRevenueByQuarter(wonRevenueByQuarterRaw),
    unattributed_won_cents: unattributedWonCents,
    unmappedOwners: [...unmappedOwnersSet].sort((a, b) => a.localeCompare(b)),
    inferredCustomFields,
    skippedRows,
    conflicts,
    warnings,
  };
}

export interface ParsedImportTimestampResult {
  ok: boolean;
  iso?: string;
  assumedUtc?: boolean;
  warning?: string;
  code?: 'AMBIGUOUS_DATE_FORMAT' | 'INVALID_DATE';
  message?: string;
}

export function isValidIanaTimeZone(tz: string): boolean {
  const trimmed = tz.trim();
  if (!trimmed || trimmed.length > 100) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

function getWallClockUtcMsInZone(utcMs: number, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = dtf.formatToParts(new Date(utcMs));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
  }
  const ms = ((utcMs % 1000) + 1000) % 1000;
  return Date.UTC(year, month - 1, day, hour, minute, second, ms);
}

function zonedWallClockToUtcIso(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
  timeZone: string,
): string | null {
  const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  if (!Number.isFinite(targetWallMs)) return null;
  const upperTz = timeZone.toUpperCase();
  if (upperTz === 'UTC' || upperTz === 'ETC/UTC' || upperTz === 'GMT') {
    return new Date(targetWallMs).toISOString();
  }
  // Two-pass fixed-point offset resolution accurately handles DST transitions without external deps.
  let utcCandidate = targetWallMs;
  for (let i = 0; i < 2; i += 1) {
    const offsetMs = getWallClockUtcMsInZone(utcCandidate, timeZone) - utcCandidate;
    utcCandidate = targetWallMs - offsetMs;
  }
  const dt = new Date(utcCandidate);
  return Number.isFinite(dt.getTime()) ? dt.toISOString() : null;
}

/**
 * Parses historical CRM timestamps while strictly preserving time-of-day across ISO-8601,
 * epoch milliseconds/seconds, and slash/dash date-time strings (`06/16/2026 15:45`,
 * `06/17/2026 10:30 AM`, etc.). Respects `dateFormat` ambiguity rules and optional IANA
 * `timezone` (defaulting to `UTC` with an explicit warning when a naive time-of-day omits an offset).
 */
export function parseImportTimestamp(
  raw: string,
  dateFormat: MigrationDateFormat = 'auto',
  opts?: string | { timezone?: string },
): ParsedImportTimestampResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };

  const explicitTimezone =
    typeof opts === 'string'
      ? opts.trim() || undefined
      : opts?.timezone?.trim() || undefined;
  const effectiveTimezone = explicitTimezone ?? 'UTC';
  if (!isValidIanaTimeZone(effectiveTimezone)) {
    return {
      ok: false,
      code: 'INVALID_DATE',
      message: `Invalid timezone "${effectiveTimezone}" for timestamp "${trimmed}"`,
    };
  }

  // HubSpot hs_timestamp / epoch milliseconds (12-14 digits) or epoch seconds (10 digits)
  if (/^\d{12,14}$/.test(trimmed)) {
    const ms = Number(trimmed);
    const dt = new Date(ms);
    if (Number.isFinite(dt.getTime())) return { ok: true, iso: dt.toISOString() };
  }
  if (/^\d{10}$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    const dt = new Date(ms);
    if (Number.isFinite(dt.getTime())) return { ok: true, iso: dt.toISOString() };
  }

  // Split into date part + optional time/offset part across ISO and slash/dash calendar dates.
  let datePart: string | null = null;
  let timePart: string | null = null;
  const isoSplit = /^(\d{4}-\d{2}-\d{2})(?:[T\s]+(.+))?$/.exec(trimmed);
  if (isoSplit) {
    datePart = isoSplit[1]!;
    timePart = isoSplit[2]?.trim() || null;
  } else {
    const ymdSlashSplit = /^(\d{4}\/\d{1,2}\/\d{1,2})(?:[T\s]+(.+))?$/.exec(trimmed);
    if (ymdSlashSplit) {
      datePart = ymdSlashSplit[1]!;
      timePart = ymdSlashSplit[2]?.trim() || null;
    } else {
      const delimitedSplit = /^(\d{1,2}([/-])\d{1,2}\2\d{4})(?:[T\s]+(.+))?$/.exec(trimmed);
      if (delimitedSplit) {
        datePart = delimitedSplit[1]!;
        timePart = delimitedSplit[3]?.trim() || null;
      }
    }
  }

  if (!datePart) {
    return {
      ok: false,
      code: 'INVALID_DATE',
      message: `Unrecognized timestamp "${trimmed}"`,
    };
  }

  const parsedDate = parseImportDate(datePart, dateFormat);
  if (!parsedDate.ok || !parsedDate.date) {
    return {
      ok: false,
      code: parsedDate.code ?? 'INVALID_DATE',
      message: parsedDate.message ?? `Unrecognized timestamp "${trimmed}"`,
    };
  }

  // Pure calendar date (no time component) -> midnight UTC.
  if (!timePart) {
    return { ok: true, iso: `${parsedDate.date}T00:00:00.000Z` };
  }

  const timeMatch =
    /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(?:\s*(AM|PM))?(?:\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2}))?$/i.exec(
      timePart,
    );
  if (!timeMatch) {
    return {
      ok: false,
      code: 'INVALID_DATE',
      message: `Invalid time component "${timePart}" in timestamp "${trimmed}"`,
    };
  }

  let hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = timeMatch[3] !== undefined ? Number(timeMatch[3]) : 0;
  const fracRaw = timeMatch[4] ?? '';
  const millisecond = fracRaw ? Number(fracRaw.slice(0, 3).padEnd(3, '0')) : 0;
  const meridiem = timeMatch[5]?.toUpperCase();
  const tzToken = timeMatch[6]?.toUpperCase();

  if (meridiem) {
    if (hour < 1 || hour > 12) {
      return {
        ok: false,
        code: 'INVALID_DATE',
        message: `Invalid 12-hour clock value in timestamp "${trimmed}"`,
      };
    }
    if (meridiem === 'AM') {
      hour = hour === 12 ? 0 : hour;
    } else {
      hour = hour === 12 ? 12 : hour + 12;
    }
  } else if (hour < 0 || hour > 23) {
    return {
      ok: false,
      code: 'INVALID_DATE',
      message: `Invalid hour in timestamp "${trimmed}"`,
    };
  }

  if (minute < 0 || minute > 59 || second < 0 || second > 59) {
    return {
      ok: false,
      code: 'INVALID_DATE',
      message: `Invalid minute or second in timestamp "${trimmed}"`,
    };
  }

  const [yStr, mStr, dStr] = parsedDate.date.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const ss = String(second).padStart(2, '0');
  const ms = String(millisecond).padStart(3, '0');

  if (tzToken) {
    let normOffset: string;
    if (tzToken === 'Z' || tzToken === 'UTC' || tzToken === 'GMT') {
      normOffset = 'Z';
    } else {
      const offMatch = /^([+-])(\d{2}):?(\d{2})$/.exec(tzToken);
      if (!offMatch) {
        return { ok: false, code: 'INVALID_DATE', message: `Invalid timezone offset in timestamp "${trimmed}"` };
      }
      const offH = Number(offMatch[2]);
      const offM = Number(offMatch[3]);
      if (offH > 23 || offM > 59) {
        return { ok: false, code: 'INVALID_DATE', message: `Invalid timezone offset in timestamp "${trimmed}"` };
      }
      normOffset = `${offMatch[1]}${offMatch[2]}:${offMatch[3]}`;
    }
    const dt = new Date(`${parsedDate.date}T${hh}:${mm}:${ss}.${ms}${normOffset}`);
    if (Number.isFinite(dt.getTime())) {
      return { ok: true, iso: dt.toISOString() };
    }
    return { ok: false, code: 'INVALID_DATE', message: `Invalid timestamp "${trimmed}"` };
  }

  const iso = zonedWallClockToUtcIso(year, month, day, hour, minute, second, millisecond, effectiveTimezone);
  if (!iso) {
    return { ok: false, code: 'INVALID_DATE', message: `Invalid timestamp "${trimmed}"` };
  }
  if (!explicitTimezone) {
    return {
      ok: true,
      iso,
      assumedUtc: true,
      warning: `Timestamp "${trimmed}" has no timezone offset; interpreted as UTC (pass options.timezone to override)`,
    };
  }
  return { ok: true, iso };
}

const GENERIC_ACTIVITY_CONTAINER_TYPES = new Set([
  'engagement',
  'engagements',
  'activity',
  'activities',
  'timeline',
  'timeline_event',
  'record',
  'item',
]);

function matchActivityKindToken(raw: string): ParsedIncumbentActivityKind | null {
  const norm = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!norm) return null;
  if (/^(?:task done|completed task)$/.test(norm) || /\b(?:task done|completed task)\b/.test(norm)) {
    return 'task_done';
  }
  if (
    /^(?:meeting|meetings|event|calendar event|demo|appointment|video call|zoom|conference)$/.test(norm) ||
    /\b(?:meeting|meetings|calendar event|demo|appointment|video call|zoom)\b/.test(norm) ||
    /\bevent\b/.test(norm)
  ) {
    return 'meeting';
  }
  if (
    /^(?:call|calls|phone call|logged call|voicemail|dial|cold call|sales call|inbound call|outbound call)$/.test(
      norm,
    ) ||
    /\b(?:call|calls|phone call|logged call|voicemail|dial)\b/.test(norm)
  ) {
    return 'call';
  }
  if (
    /^(?:email|emails|incoming email|outgoing email|forwarded email|mail|email message|sent email|received email|message)$/.test(
      norm,
    ) ||
    /\b(?:email|emails|incoming email|outgoing email|forwarded email|mail|message)\b/.test(norm)
  ) {
    return 'email';
  }
  if (
    /^(?:task|tasks|to do|todo|follow up|followup|reminder|action item)$/.test(norm) ||
    /\b(?:task|tasks|to do|todo|follow up|followup|reminder|action item)\b/.test(norm)
  ) {
    return 'task';
  }
  if (/^(?:note|notes|comment|memo|interaction)$/.test(norm) || /\b(?:note|notes|comment|memo|interaction)\b/.test(norm)) {
    return 'note';
  }
  return null;
}

const VENDOR_TASK_SIGNAL_KEYS = [
  'hs_task_body',
  'hs_task_subject',
  'hs_task_status',
  'hs_task_id',
  'hs_task_due_date',
  'hs_task_type',
] as const;
const VENDOR_EMAIL_SIGNAL_KEYS = [
  'hs_email_text',
  'hs_email_html',
  'hs_email_subject',
  'hs_email_id',
  'hs_email_direction',
  'hs_email_status',
  'hs_email_from_email',
  'hs_email_to_email',
] as const;
const VENDOR_CALL_SIGNAL_KEYS = [
  'hs_call_body',
  'hs_call_duration',
  'hs_call_title',
  'hs_call_id',
  'hs_call_disposition',
  'hs_call_direction',
  'hs_call_status',
  'hs_call_recording_url',
] as const;
const VENDOR_MEETING_SIGNAL_KEYS = [
  'hs_meeting_body',
  'hs_meeting_title',
  'hs_meeting_id',
  'hs_meeting_outcome',
  'hs_meeting_start_time',
  'hs_meeting_end_time',
  'hs_meeting_location',
] as const;
const VENDOR_NOTE_SIGNAL_KEYS = ['hs_note_body', 'hs_note_id'] as const;

/**
 * Priority-based historical activity & task classifier:
 *   1. Explicit source object / engagement type (`hs_object_type`, `object_type`, `entity_type`, `record_type`, `hs_engagement_type`, `engagement_type`)
 *   2. Vendor-specific presence fields (`hs_email_text`/`hs_email_subject`, `hs_call_body`/`hs_call_duration`, `hs_meeting_body`/`hs_meeting_title`, `hs_task_body`/`hs_task_subject`/`hs_task_status`, `hs_note_body`)
 *   3. Normalized explicit `type` / `kind` column evaluated INDEPENDENTLY of `channel` / `subtype`
 *   4. Recognized `subtype` / `channel` (or generic task due/id signals) only when Priorities 1-3 did not resolve
 *   5. Default to `'note'` ONLY when truly untyped or unknown, emitting an explicit `unknown_activity_type` warning when an unrecognized explicit type was supplied.
 *
 * Task completion (`COMPLETED`/`DONE`/`CLOSED`) NEVER overrides task classification into `'note'`.
 */
function classifyActivityRow(input: {
  row: Record<string, unknown>;
  rawObjectType: string;
  rawKind: string;
  rawSubType: string;
  hasGenericTaskSignals: boolean;
}): { kind: ParsedIncumbentActivityKind; unknownTypeValue?: string } {
  const { row, rawObjectType, rawKind, rawSubType, hasGenericTaskSignals } = input;

  // Priority 1: Explicit source object / engagement type
  if (rawObjectType) {
    const matched = matchActivityKindToken(rawObjectType);
    if (matched) return { kind: matched };
  }

  // Priority 2: Vendor-specific presence fields
  if (firstNonEmpty(row, VENDOR_TASK_SIGNAL_KEYS)) return { kind: 'task' };
  if (firstNonEmpty(row, VENDOR_EMAIL_SIGNAL_KEYS)) return { kind: 'email' };
  if (firstNonEmpty(row, VENDOR_CALL_SIGNAL_KEYS)) return { kind: 'call' };
  if (firstNonEmpty(row, VENDOR_MEETING_SIGNAL_KEYS)) return { kind: 'meeting' };
  if (firstNonEmpty(row, VENDOR_NOTE_SIGNAL_KEYS)) return { kind: 'note' };

  // Priority 3: Normalized explicit `type` / `kind` column (evaluated independently of channel/subtype!)
  if (rawKind) {
    const matched = matchActivityKindToken(rawKind);
    if (matched) return { kind: matched };
  }

  // Priority 4: Recognized `subtype` / `channel` (and generic task signals) when Priorities 1-3 did not classify
  if (rawSubType) {
    const matched = matchActivityKindToken(rawSubType);
    if (matched) return { kind: matched };
  }
  if (hasGenericTaskSignals) {
    return { kind: 'task' };
  }

  // Priority 5: Default to 'note'; emit explicit unknown_activity_type warning if an unrecognized explicit type was supplied
  const explicitUnrecognized = [rawObjectType, rawKind]
    .map((v) => v.trim())
    .find((v) => {
      if (!v) return false;
      const norm = v.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      return !GENERIC_ACTIVITY_CONTAINER_TYPES.has(norm);
    });
  return {
    kind: 'note',
    ...(explicitUnrecognized ? { unknownTypeValue: explicitUnrecognized } : {}),
  };
}

function firstNonEmptyVerbatim(row: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = row[key];
    if (val !== undefined && val !== null) {
      const s = String(val);
      if (s.trim().length > 0) return s;
    }
  }
  return '';
}

function normalizeTaskStatus(raw: string): 'open' | 'completed' | 'cancelled' {
  const tok = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!tok) return 'open';
  if (['completed', 'complete', 'done', 'closed', 'finished'].includes(tok)) return 'completed';
  if (['cancelled', 'canceled', 'deferred', 'dismissed', 'deleted'].includes(tok)) return 'cancelled';
  return 'open';
}

function normalizeTaskPriority(raw: string): 'low' | 'normal' | 'high' | 'urgent' {
  const tok = raw.trim().toLowerCase();
  if (!tok) return 'normal';
  if (tok === 'low') return 'low';
  if (tok === 'urgent' || tok === 'critical') return 'urgent';
  if (tok === 'high') return 'high';
  return 'normal';
}

/**
 * Parses historical CRM activities, engagements, interactions, notes, calls, emails, meetings,
 * and tasks exported from HubSpot, Salesforce, Folk, Attio, Apollo, or Generic CSVs.
 * Preserves full untruncated bodies (up to 1 MiB) and explicit subjects (up to 4,000 chars),
 * quarantines oversized content or invalid timestamps explicitly, classifies types via strict
 * priority rules, and preserves original timestamps, owner mappings, external IDs, and associations.
 */
export function parseIncumbentActivitiesCsv<S extends MigrationImportSource = MigrationImportSource>(
  source: S,
  csvText: string,
  opts: ParseIncumbentOptions = {},
): ParsedIncumbentActivitiesResult<S> {
  const dateFormat: MigrationDateFormat = opts.dateFormat ?? 'auto';
  const activities: ParsedIncumbentActivity[] = [];
  const unmappedOwnersSet = new Set<string>();
  const skippedRows: SkippedMigrationRow[] = [];
  const conflicts: MigrationParseConflict[] = [];
  const warnings: string[] = [];

  const emptyFidelity = (): MigrationContentFidelitySummary => ({
    total_rows_with_body: 0,
    preserved_rows: 0,
    unchanged_rows: 0,
    normalized_rows: 0,
    truncated_rows: 0,
    rejected_over_limit_rows: 0,
    original_body_length: 0,
    stored_body_length: 0,
    max_original_body_length: 0,
    max_stored_body_length: 0,
    content_preserved: true,
  });

  if (!csvText.trim()) {
    return {
      source,
      activities,
      unmappedOwners: [],
      skippedRows,
      conflicts,
      warnings,
      contentFidelity: emptyFidelity(),
    };
  }

  const colMap = opts.columnMaps?.activity ? { ...opts.columnMaps.activity } : undefined;
  const parsed = parseCsvRecords(csvText, 'raw_import', colMap, { dateFormat });
  if (parsed.fatalError) {
    throw new CsvMalformedError(parsed.fatalError.message, parsed.fatalError.line, {
      ...(parsed.fatalError.details ?? {}),
      file: 'activities_csv',
      object: 'activity',
      source,
    });
  }
  for (const w of parsed.warnings) warnings.push(`${source}: ${w}`);
  for (const err of parsed.errors) {
    if (err.code === 'INCONSISTENT_ROW_WIDTH') {
      conflicts.push({
        object: 'activity',
        reason: 'malformed_csv_row',
        source_row_number: err.sourceRowNumber,
        line: err.line,
        message: err.message,
        matched_ids: [],
        existing_external_ids: [],
        action: 'skipped',
      });
    }
  }

  const extIdKeys = [
    'source_external_id', 'external_id', 'external_id__c', 'hs_object_id', 'hs_task_id',
    'hs_engagement_id', 'hs_note_id', 'hs_call_id', 'hs_meeting_id', 'hs_email_id',
    'engagement_id', 'activity_id', 'note_id', 'task_id', 'event_id', 'interaction_id', 'record_id', 'id',
  ] as const;
  const objectTypeKeys = [
    'hs_object_type', 'object_type', 'entity_type', 'record_type', 'hs_engagement_type', 'engagement_type',
  ] as const;
  const kindKeys = ['kind', 'activity_type', 'type', 'interaction_type'] as const;
  const subTypeKeys = ['tasksubtype', 'task_subtype', 'subtype', 'channel'] as const;
  const summaryKeys = [
    'summary', 'subject', 'title', 'hs_email_subject', 'hs_meeting_title', 'hs_task_subject',
    'hs_call_title', 'note_title', 'name',
  ] as const;
  const bodyKeys = [
    'body_text', 'body', 'description', 'content', 'notes', 'note', 'note_body', 'hs_note_body',
    'hs_call_body', 'hs_email_text', 'hs_email_html', 'hs_meeting_body', 'hs_task_body', 'comments', 'text',
  ] as const;
  const occurredAtKeys = [
    'occurred_at', 'hs_timestamp', 'hs_createdate', 'activity_date', 'activitydate', 'startdatetime', 'start_date_time',
    'timestamp', 'created_at', 'createddate', 'created_date', 'date', 'logged_at',
  ] as const;
  const hubspotTaskOccurredAtKeys = [
    'occurred_at', 'hs_createdate', 'created_at', 'createddate', 'created_date', 'logged_at',
    'timestamp', 'startdatetime', 'start_date_time',
  ] as const;
  const dueAtKeys = [
    'due_at', 'due_date', 'duedate', 'hs_task_due_date', 'task_due_date', 'reminder_at',
  ] as const;
  const statusKeys = ['task_status', 'hs_task_status', 'status', 'state'] as const;
  const priorityKeys = ['task_priority', 'hs_task_priority', 'priority'] as const;
  const ownerKeys = [
    'owner_id', 'hubspot_owner_id', 'ownerid', 'owner_raw', 'owner', 'activity_owner',
    'assignee_id', 'assignee', 'assigned_to', 'author', 'created_by',
    ...OWNER_EMAIL_COLUMN_KEYS,
  ] as const;
  const contactExtIdKeys = [
    'contact_external_id', 'associated_contact_ids', 'associated_contact_id', 'associatedcontactid',
    'associatedvids', 'whoid', 'who_id', 'contact_id', 'person_external_id', 'person_id',
    'record_id_contacts', 'record_id_contact',
  ] as const;
  const contactEmailKeys = [
    'contact_email', 'person_email', 'associated_contact_email', 'associated_person_email', 'email',
  ] as const;
  const companyExtIdKeys = [
    'company_external_id', 'associated_company_ids', 'associated_company_id', 'associatedcompanyid',
    'accountid', 'account_id', 'company_id', 'record_id_companies', 'record_id_company',
  ] as const;
  const companyDomainKeys = [
    'company_domain', 'account_domain', 'associated_company_domain', 'domain', 'website',
  ] as const;
  const dealExtIdKeys = [
    'deal_external_id', 'associated_deal_ids', 'associated_deal_id', 'associateddealid',
    'opportunityid', 'opportunity_id', 'deal_id',
    'record_id_deals', 'record_id_deal',
  ] as const;

  const hasOwnerMap = Boolean(opts.ownerMap && Object.keys(opts.ownerMap).length > 0);
  const tsOpts = opts.timezone ? { timezone: opts.timezone } : undefined;
  const recognizedKeys = new Set<string>([
    ...extIdKeys,
    ...objectTypeKeys,
    ...kindKeys,
    ...subTypeKeys,
    ...summaryKeys,
    ...bodyKeys,
    ...occurredAtKeys,
    ...dueAtKeys,
    ...statusKeys,
    ...priorityKeys,
    ...ownerKeys,
    ...contactExtIdKeys,
    ...contactEmailKeys,
    ...companyExtIdKeys,
    ...companyDomainKeys,
    ...dealExtIdKeys,
    ...VENDOR_TASK_SIGNAL_KEYS,
    ...VENDOR_EMAIL_SIGNAL_KEYS,
    ...VENDOR_CALL_SIGNAL_KEYS,
    ...VENDOR_MEETING_SIGNAL_KEYS,
    ...VENDOR_NOTE_SIGNAL_KEYS,
    'whatid',
    'what_id',
  ]);
  const unmappedActivityColumns = new Set<string>();
  const fidelity = emptyFidelity();

  for (let rowIdx = 0; rowIdx < parsed.rows.length; rowIdx++) {
    const r = parsed.rows[rowIdx]!;
    const sourceRowNumber = parsed.rowSourceNumbers[rowIdx] ?? rowIdx + 1;
    const lineNumber = parsed.rowLineNumbers[rowIdx];
    const rowWarnings: string[] = [];

    for (const [colKey, colVal] of Object.entries(r)) {
      if (recognizedKeys.has(colKey)) continue;
      if (colVal !== undefined && colVal !== null && String(colVal).trim() !== '') {
        unmappedActivityColumns.add(colKey);
      }
    }

    const extId = firstNonEmpty(r, extIdKeys) || null;
    const rawObjectType = firstNonEmpty(r, objectTypeKeys);
    const rawKind = firstNonEmpty(r, kindKeys);
    const rawSubType = firstNonEmpty(r, subTypeKeys);
    const rawStatus = firstNonEmpty(r, statusKeys);
    const rawPriority = firstNonEmpty(r, priorityKeys);
    const taskStatus = normalizeTaskStatus(rawStatus);
    const taskPriority = normalizeTaskPriority(rawPriority);
    const dueRaw = firstNonEmpty(r, dueAtKeys);
    const hasGenericTaskSignals = Boolean(
      dueRaw || firstNonEmpty(r, ['task_id', 'task_status', 'task_due_date']),
    );
    const classified = classifyActivityRow({
      row: r,
      rawObjectType,
      rawKind,
      rawSubType,
      hasGenericTaskSignals,
    });
    const kind = classified.kind;
    if (classified.unknownTypeValue) {
      const warnMsg = `${source}: unknown_activity_type "${classified.unknownTypeValue}" at row ${sourceRowNumber}; defaulted to note`;
      warnings.push(warnMsg);
      rowWarnings.push(warnMsg);
    }

    const bodyTextRaw = firstNonEmptyVerbatim(r, bodyKeys);
    const summaryVerbatim = firstNonEmptyVerbatim(r, summaryKeys);
    const summaryRaw = summaryVerbatim.trim();

    if (!summaryRaw && !bodyTextRaw && !extId) {
      const msg = `${source}: skipped empty activity row ${sourceRowNumber}`;
      warnings.push(msg);
      skippedRows.push({
        object: kind === 'task' ? 'task' : 'activity',
        source_row_number: sourceRowNumber,
        source_external_id: null,
        reason_code: 'empty_row',
        message: msg,
      });
      continue;
    }

    if (bodyTextRaw.length > MAX_MIGRATION_ACTIVITY_BODY_CHARS) {
      fidelity.total_rows_with_body += 1;
      fidelity.rejected_over_limit_rows += 1;
      fidelity.original_body_length += bodyTextRaw.length;
      fidelity.max_original_body_length = Math.max(fidelity.max_original_body_length, bodyTextRaw.length);
      fidelity.content_preserved = false;
      const msg = `${source}: activity body at row ${sourceRowNumber} is ${bodyTextRaw.length} chars, exceeding maximum ${MAX_MIGRATION_ACTIVITY_BODY_CHARS} chars (quarantined to prevent silent truncation)`;
      warnings.push(msg);
      conflicts.push({
        object: kind === 'task' ? 'task' : 'activity',
        reason: 'content_exceeds_limit',
        incoming_title: (summaryRaw || bodyTextRaw.slice(0, 120)).slice(0, 200),
        incoming_external_id: extId,
        source_row_number: sourceRowNumber,
        line: lineNumber,
        message: msg,
        matched_ids: [],
        existing_external_ids: [],
        action: 'skipped',
      });
      continue;
    }

    if (summaryVerbatim.length > MAX_MIGRATION_ACTIVITY_SUMMARY_CHARS) {
      if (bodyTextRaw.length > 0) {
        fidelity.total_rows_with_body += 1;
        fidelity.original_body_length += bodyTextRaw.length;
        fidelity.max_original_body_length = Math.max(fidelity.max_original_body_length, bodyTextRaw.length);
      }
      fidelity.rejected_over_limit_rows += 1;
      fidelity.content_preserved = false;
      const msg = `${source}: activity subject/summary at row ${sourceRowNumber} is ${summaryVerbatim.length} chars, exceeding maximum ${MAX_MIGRATION_ACTIVITY_SUMMARY_CHARS} chars (quarantined to prevent silent truncation)`;
      warnings.push(msg);
      conflicts.push({
        object: kind === 'task' ? 'task' : 'activity',
        reason: 'content_exceeds_limit',
        incoming_title: summaryRaw.slice(0, 200),
        incoming_external_id: extId,
        source_row_number: sourceRowNumber,
        line: lineNumber,
        message: msg,
        matched_ids: [],
        existing_external_ids: [],
        action: 'skipped',
      });
      continue;
    }

    const bodyText = bodyTextRaw || null;
    const summary =
      summaryRaw ||
      (bodyText ? bodyText.split(/\r?\n/)[0]!.trim().slice(0, 120) : '') ||
      `Imported ${kind.replace('_', ' ')}`;

    // HubSpot Tasks API documents `hs_timestamp` as the task due date and `hs_createdate` as creation time.
    // When no explicit `due_at` / `hs_task_due_date` column is provided on a HubSpot task, route
    // `hs_timestamp` -> `due_at` and `hs_createdate` (or explicit `occurred_at`) -> `occurred_at`.
    const isHubSpotTaskWithoutExplicitDue = source === 'hubspot' && kind === 'task' && !dueRaw;
    const occurredRaw = isHubSpotTaskWithoutExplicitDue
      ? firstNonEmpty(r, hubspotTaskOccurredAtKeys)
      : firstNonEmpty(r, occurredAtKeys);
    let occurredAt: string | null = null;
    if (occurredRaw) {
      const parsedTs = parseImportTimestamp(occurredRaw, dateFormat, tsOpts);
      if (parsedTs.ok) {
        occurredAt = parsedTs.iso ?? null;
        if (parsedTs.warning) {
          const warnMsg = `${source}: row ${sourceRowNumber}: ${parsedTs.warning}`;
          warnings.push(warnMsg);
          rowWarnings.push(warnMsg);
        }
      } else if (parsedTs.code === 'AMBIGUOUS_DATE_FORMAT') {
        const msg = `${source}: ambiguous activity date "${occurredRaw}" at row ${sourceRowNumber} (${parsedTs.message ?? 'select mdy or dmy'})`;
        warnings.push(msg);
        conflicts.push({
          object: kind === 'task' ? 'task' : 'activity',
          reason: 'ambiguous_date',
          code: 'AMBIGUOUS_DATE_FORMAT',
          incoming_title: summary.slice(0, 200),
          incoming_external_id: extId,
          incoming_close_date: occurredRaw,
          source_row_number: sourceRowNumber,
          line: lineNumber,
          message: msg,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        });
        continue;
      } else {
        const msg = `${source}: invalid activity timestamp "${occurredRaw}" at row ${sourceRowNumber} (${parsedTs.message ?? 'unparseable timestamp'}; quarantined rather than defaulting to now())`;
        warnings.push(msg);
        conflicts.push({
          object: kind === 'task' ? 'task' : 'activity',
          reason: 'invalid_timestamp',
          incoming_title: summary.slice(0, 200),
          incoming_external_id: extId,
          incoming_close_date: occurredRaw,
          source_row_number: sourceRowNumber,
          line: lineNumber,
          message: msg,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        });
        continue;
      }
    }

    let dueAt: string | null = null;
    const effectiveDueRaw =
      dueRaw ||
      (isHubSpotTaskWithoutExplicitDue
        ? firstNonEmpty(r, ['hs_timestamp', 'activitydate', 'activity_date'])
        : kind === 'task'
          ? firstNonEmpty(r, ['activitydate', 'activity_date'])
          : '');
    if (effectiveDueRaw) {
      const parsedDue = parseImportTimestamp(effectiveDueRaw, dateFormat, tsOpts);
      if (parsedDue.ok) {
        dueAt = parsedDue.iso ?? null;
        if (parsedDue.warning) {
          const warnMsg = `${source}: row ${sourceRowNumber}: ${parsedDue.warning}`;
          warnings.push(warnMsg);
          rowWarnings.push(warnMsg);
        }
      } else if (parsedDue.code === 'AMBIGUOUS_DATE_FORMAT') {
        const msg = `${source}: ambiguous task due date "${effectiveDueRaw}" at row ${sourceRowNumber} (${parsedDue.message ?? 'select mdy or dmy'})`;
        warnings.push(msg);
        conflicts.push({
          object: 'task',
          reason: 'ambiguous_date',
          code: 'AMBIGUOUS_DATE_FORMAT',
          incoming_title: summary.slice(0, 200),
          incoming_external_id: extId,
          incoming_close_date: effectiveDueRaw,
          source_row_number: sourceRowNumber,
          line: lineNumber,
          message: msg,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        });
        continue;
      } else {
        const msg = `${source}: invalid due_at timestamp "${effectiveDueRaw}" at row ${sourceRowNumber} (${parsedDue.message ?? 'unparseable timestamp'}; quarantined)`;
        warnings.push(msg);
        conflicts.push({
          object: kind === 'task' ? 'task' : 'activity',
          reason: 'invalid_timestamp',
          incoming_title: summary.slice(0, 200),
          incoming_external_id: extId,
          incoming_close_date: effectiveDueRaw,
          source_row_number: sourceRowNumber,
          line: lineNumber,
          message: msg,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        });
        continue;
      }
    }

    const explicitOwner = firstNonEmpty(r, ['owner_id', 'assignee_id']) || undefined;
    const ownerRaw = firstNonEmpty(r, ownerKeys) || null;
    let ownerId: string | null = null;
    if (ownerRaw) {
      const mapped = lookupCaseInsensitiveMap(ownerRaw, opts.ownerMap);
      if (mapped) {
        ownerId = mapped;
      } else if (explicitOwner && !hasOwnerMap) {
        ownerId = explicitOwner;
      } else {
        unmappedOwnersSet.add(ownerRaw);
      }
    }

    const contactExtIds = collectAssociationIds(r, contactExtIdKeys);
    const companyExtIds = collectAssociationIds(r, companyExtIdKeys);
    const dealExtIds = collectAssociationIds(r, dealExtIdKeys);
    const contactEmail = extractFirstEmail(firstNonEmpty(r, contactEmailKeys)) ?? null;
    const companyDomain = extractFirstDomain(firstNonEmpty(r, companyDomainKeys)) ?? null;

    // Salesforce WhatId is polymorphic: 001* -> Account (company), 006* -> Opportunity (deal),
    // otherwise keep as candidate for both deal and company resolution.
    const rawWhatId = firstNonEmpty(r, ['whatid', 'what_id']);
    if (rawWhatId) {
      if (/^001[A-Za-z0-9]+$/.test(rawWhatId)) {
        if (!companyExtIds.includes(rawWhatId)) companyExtIds.push(rawWhatId);
      } else if (/^006[A-Za-z0-9]+$/.test(rawWhatId)) {
        if (!dealExtIds.includes(rawWhatId)) dealExtIds.push(rawWhatId);
      } else {
        if (!dealExtIds.includes(rawWhatId)) dealExtIds.push(rawWhatId);
        if (!companyExtIds.includes(rawWhatId)) companyExtIds.push(rawWhatId);
      }
    }

    const originalBodyLength = bodyTextRaw.length;
    const storedBodyLength = bodyText ? bodyText.length : 0;
    const originalSummaryLength = summaryVerbatim ? summaryVerbatim.length : summary.length;
    const storedSummaryLength = summary.length;
    const bodyExactMatch = bodyTextRaw === (bodyText ?? '');
    const summaryExactMatch = !summaryVerbatim || summary === summaryVerbatim;
    const contentPreserved = bodyExactMatch && summaryExactMatch;

    if (originalBodyLength > 0) {
      fidelity.total_rows_with_body += 1;
      if (contentPreserved) {
        fidelity.preserved_rows += 1;
        fidelity.unchanged_rows += 1;
      } else {
        fidelity.normalized_rows += 1;
        fidelity.content_preserved = false;
      }
      fidelity.original_body_length += originalBodyLength;
      fidelity.stored_body_length += storedBodyLength;
      fidelity.max_original_body_length = Math.max(fidelity.max_original_body_length, originalBodyLength);
      fidelity.max_stored_body_length = Math.max(fidelity.max_stored_body_length, storedBodyLength);
    } else if (summaryVerbatim.length > 0 && !summaryExactMatch) {
      fidelity.normalized_rows += 1;
      fidelity.content_preserved = false;
    }

    activities.push({
      source_row_number: sourceRowNumber,
      source_external_id: extId,
      kind,
      summary,
      body_text: bodyText,
      occurred_at: occurredAt,
      due_at: dueAt,
      task_status: taskStatus,
      task_priority: taskPriority,
      owner_raw: ownerRaw,
      owner_id: ownerId,
      contact_external_id: contactExtIds[0] ?? null,
      contact_external_ids: contactExtIds,
      contact_email: contactEmail,
      company_external_id: companyExtIds[0] ?? null,
      company_external_ids: companyExtIds,
      company_domain: companyDomain,
      deal_external_id: dealExtIds[0] ?? null,
      deal_external_ids: dealExtIds,
      original_body_length: originalBodyLength,
      stored_body_length: storedBodyLength,
      original_summary_length: originalSummaryLength,
      stored_summary_length: storedSummaryLength,
      content_preserved: contentPreserved,
      ...(rowWarnings.length > 0 ? { warnings: rowWarnings } : {}),
    });
  }

  if (unmappedActivityColumns.size > 0) {
    const sortedUnmapped = [...unmappedActivityColumns].sort((a, b) => a.localeCompare(b));
    warnings.push(
      `${source}: unmapped activity/task column(s) ignored (not stored on native fields): ${sortedUnmapped.join(', ')}`,
    );
  }

  return {
    source,
    activities,
    unmappedOwners: [...unmappedOwnersSet].sort((a, b) => a.localeCompare(b)),
    skippedRows,
    conflicts,
    warnings,
    contentFidelity: fidelity,
  };
}
