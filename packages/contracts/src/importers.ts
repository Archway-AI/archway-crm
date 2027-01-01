import { parseCsvRecords } from './csv.js';
import { normalizeDomain, normalizeEmail, slugify } from './normalize.js';

export type MigrationSource = 'salesforce' | 'hubspot' | 'folk' | 'attio' | 'apollo';

export type MigrationNumberFormat = 'auto' | 'us' | 'eu';

export type MigrationConsentState = 'unknown' | 'granted' | 'withdrawn';

export interface NormalizedMigrationBundle {
  source: MigrationSource;
  companies: Array<Record<string, unknown>>;
  people: Array<Record<string, unknown>>;
  deals: Array<Record<string, unknown>>;
  listAssignments: Array<{ listSlug: string; listName: string; email: string }>;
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
}

export interface ParsedMoneyResult {
  cents: number | undefined;
  detectedCurrency?: string;
  ambiguous?: boolean;
  invalid?: boolean;
  warning?: string;
}

const KNOWN_ISO_CURRENCIES = new Set([
  'AED', 'AFN', 'ALL', 'AMD', 'ANG', 'AOA', 'ARS', 'AUD', 'AWG', 'AZN',
  'BAM', 'BBD', 'BDT', 'BGN', 'BHD', 'BIF', 'BMD', 'BND', 'BOB', 'BRL',
  'BSD', 'BTN', 'BWP', 'BYN', 'BZD', 'CAD', 'CDF', 'CHF', 'CLP', 'CNY',
  'COP', 'CRC', 'CUP', 'CVE', 'CZK', 'DJF', 'DKK', 'DOP', 'DZD', 'EGP',
  'ERN', 'ETB', 'EUR', 'FJD', 'FKP', 'GBP', 'GEL', 'GHS', 'GIP', 'GMD',
  'GNF', 'GTQ', 'GYD', 'HKD', 'HNL', 'HTG', 'HUF', 'IDR', 'ILS', 'INR',
  'IQD', 'IRR', 'ISK', 'JMD', 'JOD', 'JPY', 'KES', 'KGS', 'KHR', 'KMF',
  'KPW', 'KRW', 'KWD', 'KYD', 'KZT', 'LAK', 'LBP', 'LKR', 'LRD', 'LSL',
  'LYD', 'MAD', 'MDL', 'MGA', 'MKD', 'MMK', 'MNT', 'MOP', 'MRU', 'MUR',
  'MVR', 'MWK', 'MXN', 'MYR', 'MZN', 'NAD', 'NGN', 'NIO', 'NOK', 'NPR',
  'NZD', 'OMR', 'PAB', 'PEN', 'PGK', 'PHP', 'PKR', 'PLN', 'PYG', 'QAR',
  'RON', 'RSD', 'RUB', 'RWF', 'SAR', 'SBD', 'SCR', 'SDG', 'SEK', 'SGD',
  'SHP', 'SLE', 'SOS', 'SRD', 'SSP', 'STN', 'SVC', 'SYP', 'SZL', 'THB',
  'TJS', 'TMT', 'TND', 'TOP', 'TRY', 'TTD', 'TWD', 'TZS', 'UAH', 'UGX',
  'USD', 'UYU', 'UZS', 'VES', 'VND', 'VUV', 'WST', 'XAF', 'XCD', 'XOF',
  'XPF', 'YER', 'ZAR', 'ZMW', 'ZWL',
]);

const EU_DEFAULT_CURRENCIES = new Set([
  'EUR', 'DKK', 'NOK', 'SEK', 'PLN', 'CZK', 'HUF', 'RON', 'BGN', 'ISK', 'TRY', 'BRL', 'ARS', 'CLP', 'COP', 'UYU',
]);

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

function mapStageName(
  raw: unknown,
  pipelineSlug = 'sales',
  validStages?: readonly PipelineStageRef[],
): { stageSlug: string; status: 'open' | 'won' | 'lost'; matched: boolean } {
  const s = String(raw ?? '').trim().toLowerCase();
  const isWholesale =
    pipelineSlug === 'wholesale' ||
    pipelineSlug.startsWith('wholesale_') ||
    Boolean(validStages?.some((st) => st.slug === 'sample_review'));

  if (validStages?.length && s) {
    const rawSlug = s.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const exact = validStages.find(
      (st) => st.slug === s || st.slug === rawSlug || (st.name && st.name.trim().toLowerCase() === s),
    );
    if (exact) {
      const status = exact.stage_category === 'won' || exact.stage_category === 'lost' ? exact.stage_category : 'open';
      return { stageSlug: exact.slug, status, matched: true };
    }
  }

  if (/closed\s*won|\bwon\b|contract\s*signed/.test(s)) return { stageSlug: 'closed_won', status: 'won', matched: true };
  if (/closed\s*lost|\blost\b|disqualif|declin/.test(s)) return { stageSlug: 'closed_lost', status: 'lost', matched: true };
  if (isWholesale && /sample|demo|discover/.test(s)) return { stageSlug: 'sample_review', status: 'open', matched: true };
  if (/sample/.test(s)) return { stageSlug: 'discovery', status: 'open', matched: true };
  if (/negotiat|decision|contract|review/.test(s)) return { stageSlug: 'negotiation', status: 'open', matched: true };
  if (/propos|quote|presentation/.test(s)) return { stageSlug: 'proposal', status: 'open', matched: true };
  if (/discover|demo|scop/.test(s)) return { stageSlug: 'discovery', status: 'open', matched: true };
  if (/qualif|lead|inbound|new|prospect/.test(s)) return { stageSlug: 'qualification', status: 'open', matched: true };
  return { stageSlug: 'qualification', status: 'open', matched: false };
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
): boolean {
  return mapStageName(rawStage, pipelineSlug, validStages).matched;
}

export function resolveImportedDealStage(
  mapped: { stageSlug: string; status: 'open' | 'won' | 'lost'; rawStage?: string; pipelineSlug?: string },
  pipelineStages: readonly PipelineStageRef[],
): { stageSlug: string; status: 'open' | 'won' | 'lost' } {
  if (pipelineStages.length === 0) {
    if (mapped.rawStage?.trim()) {
      const remapped = mapStageName(mapped.rawStage, mapped.pipelineSlug ?? 'sales');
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
    const reclassified = mapStageName(raw, mapped.pipelineSlug ?? '', ordered);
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

export function parseMoneyCentsDetailed(
  raw: unknown,
  opts: { numberFormat?: MigrationNumberFormat; currency?: string; alreadyCents?: boolean } = {},
): ParsedMoneyResult {
  const numberFormat: MigrationNumberFormat = opts.numberFormat ?? 'auto';
  const rejectFractionalCents = (valueText: string): ParsedMoneyResult => ({
    cents: undefined,
    invalid: true,
    warning: `Fractional value "${valueText}" is invalid for integer *_cents column; use integer cents or rename column to "amount"`,
  });
  if (raw === undefined || raw === null) return { cents: undefined };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) {
      return { cents: undefined, invalid: true, warning: `invalid monetary value "${String(raw)}"` };
    }
    if (opts.alreadyCents && !Number.isInteger(raw)) {
      return rejectFractionalCents(String(raw));
    }
    const cents = opts.alreadyCents ? Math.trunc(raw) : Math.round(raw * 100);
    if (!Number.isSafeInteger(cents)) {
      return { cents: undefined, invalid: true, warning: `out-of-range monetary value "${String(raw)}"` };
    }
    return { cents };
  }

  const rawStr = String(raw).trim();
  if (!rawStr) return { cents: undefined };
  if (rawStr.startsWith('-') || /^\(.*\)$/.test(rawStr)) {
    return { cents: undefined, invalid: true, warning: `invalid negative monetary value "${rawStr}"` };
  }

  let symbolHint: string | undefined;
  if (rawStr.includes('€')) symbolHint = 'EUR';
  else if (rawStr.includes('£')) symbolHint = 'GBP';
  else if (rawStr.includes('₹')) symbolHint = 'INR';
  else if (rawStr.includes('$')) symbolHint = 'USD';

  let s = rawStr.replace(/^[$€£¥₹\s]+|[$€£¥₹\s]+$/g, '');
  let isoHint: string | undefined;
  const leadIso = /^([A-Za-z]{3})[\s$€£¥₹]+(.+)$/.exec(s);
  if (leadIso && KNOWN_ISO_CURRENCIES.has(leadIso[1]!.toUpperCase())) {
    isoHint = leadIso[1]!.toUpperCase();
    s = leadIso[2]!.trim();
  }
  const trailIso = /^(.+?)[\s$€£¥₹]+([A-Za-z]{3})$/.exec(s);
  if (trailIso && KNOWN_ISO_CURRENCIES.has(trailIso[2]!.toUpperCase())) {
    isoHint = isoHint ?? trailIso[2]!.toUpperCase();
    s = trailIso[1]!.trim();
  }
  s = s.replace(/^[$€£¥₹\s]+|[$€£¥₹\s]+$/g, '');

  let hadSpaceThousands = false;
  if (/[\s\u00A0\u202F']/.test(s)) {
    if (!/^\d{1,3}(?:[\s\u00A0\u202F']\d{3})+(?:[.,]\d+)?$/.test(s)) {
      return { cents: undefined, invalid: true, warning: `invalid monetary value "${rawStr}"` };
    }
    hadSpaceThousands = true;
    s = s.replace(/[\s\u00A0\u202F']/g, '');
  }

  if (!/^(?:\d|\d[\d.,]*\d)$/.test(s) || /[.,]{2}/.test(s)) {
    return { cents: undefined, invalid: true, warning: `invalid monetary value "${rawStr}"` };
  }

  const dotCount = (s.match(/\./g) ?? []).length;
  const commaCount = (s.match(/,/g) ?? []).length;
  const detectedCurrency = isoHint ?? symbolHint;
  const effectiveCurrency = opts.currency?.trim().toUpperCase() || detectedCurrency;

  const toCents = (majorValue: number): ParsedMoneyResult => {
    const cents = opts.alreadyCents ? Math.round(majorValue) : Math.round(majorValue * 100);
    if (!Number.isFinite(cents) || !Number.isSafeInteger(cents) || cents < 0) {
      return { cents: undefined, invalid: true, warning: `invalid monetary value "${rawStr}"` };
    }
    return detectedCurrency ? { cents, detectedCurrency } : { cents };
  };

  if (dotCount === 0 && commaCount === 0) {
    return toCents(Number(s));
  }

  if (dotCount > 0 && commaCount > 0) {
    const lastDot = s.lastIndexOf('.');
    const lastComma = s.lastIndexOf(',');
    if (lastComma > lastDot) {
      if (commaCount !== 1 || !/^\d{1,3}(?:\.\d{3})+,\d+$/.test(s)) {
        return { cents: undefined, invalid: true, warning: `invalid monetary value "${rawStr}"` };
      }
      if (numberFormat === 'us') {
        return {
          cents: undefined,
          invalid: true,
          warning: `EU-formatted monetary value "${rawStr}" conflicts with number_format="us"`,
        };
      }
      if (opts.alreadyCents) return rejectFractionalCents(rawStr);
      return toCents(Number(s.replace(/\./g, '').replace(',', '.')));
    }
    if (dotCount !== 1 || !/^\d{1,3}(?:,\d{3})+\.\d+$/.test(s)) {
      return { cents: undefined, invalid: true, warning: `invalid monetary value "${rawStr}"` };
    }
    if (numberFormat === 'eu') {
      return {
        cents: undefined,
        invalid: true,
        warning: `US-formatted monetary value "${rawStr}" conflicts with number_format="eu"`,
      };
    }
    if (opts.alreadyCents) return rejectFractionalCents(rawStr);
    return toCents(Number(s.replace(/,/g, '')));
  }

  if (commaCount > 1) {
    if (!/^\d{1,3}(?:,\d{3})+$/.test(s)) {
      return { cents: undefined, invalid: true, warning: `invalid monetary value "${rawStr}"` };
    }
    if (numberFormat === 'eu') {
      return {
        cents: undefined,
        invalid: true,
        warning: `US-grouped monetary value "${rawStr}" conflicts with number_format="eu"`,
      };
    }
    return toCents(Number(s.replace(/,/g, '')));
  }

  if (dotCount > 1) {
    if (!/^\d{1,3}(?:\.\d{3})+$/.test(s)) {
      return { cents: undefined, invalid: true, warning: `invalid monetary value "${rawStr}"` };
    }
    if (numberFormat === 'us') {
      return {
        cents: undefined,
        invalid: true,
        warning: `EU-grouped monetary value "${rawStr}" conflicts with number_format="us"`,
      };
    }
    return toCents(Number(s.replace(/\./g, '')));
  }

  if (commaCount === 1) {
    const [intPart, fracPart] = s.split(',') as [string, string];
    if (hadSpaceThousands) {
      if (numberFormat === 'us') {
        return {
          cents: undefined,
          invalid: true,
          warning: `EU decimal comma "${rawStr}" conflicts with number_format="us"`,
        };
      }
      if (opts.alreadyCents) return rejectFractionalCents(rawStr);
      return toCents(Number(`${intPart}.${fracPart}`));
    }
    if (fracPart.length === 1 || fracPart.length === 2) {
      if (numberFormat === 'us') {
        return {
          cents: undefined,
          invalid: true,
          warning: `EU decimal comma "${rawStr}" conflicts with number_format="us"`,
        };
      }
      if (opts.alreadyCents) return rejectFractionalCents(rawStr);
      return toCents(Number(`${intPart}.${fracPart}`));
    }
    if (fracPart.length === 3 && intPart.length >= 1 && intPart.length <= 3 && intPart !== '0') {
      if (numberFormat === 'us') return toCents(Number(`${intPart}${fracPart}`));
      if (numberFormat === 'eu') {
        if (opts.alreadyCents) return rejectFractionalCents(rawStr);
        return toCents(Number(`${intPart}.${fracPart}`));
      }
      if (opts.alreadyCents) {
        return {
          cents: undefined,
          invalid: true,
          ambiguous: true,
          warning: `ambiguous monetary format "${rawStr}" (3 digits after comma); pass integer cents or number_format="us"`,
        };
      }
      const parsed = toCents(Number(`${intPart}${fracPart}`));
      return {
        ...parsed,
        ambiguous: true,
        warning: `ambiguous monetary format "${rawStr}" (3 digits after comma); pass number_format="us" or "eu"`,
      };
    }
    if (numberFormat === 'us') {
      return {
        cents: undefined,
        invalid: true,
        warning: `EU decimal comma "${rawStr}" conflicts with number_format="us"`,
      };
    }
    if (opts.alreadyCents) return rejectFractionalCents(rawStr);
    return toCents(Number(`${intPart}.${fracPart}`));
  }

  // Single dot, 0 commas
  const [intPart, fracPart] = s.split('.') as [string, string];
  if (hadSpaceThousands) {
    if (numberFormat === 'eu') {
      return {
        cents: undefined,
        invalid: true,
        warning: `US decimal dot "${rawStr}" conflicts with number_format="eu"`,
      };
    }
    if (opts.alreadyCents) return rejectFractionalCents(rawStr);
    return toCents(Number(s));
  }
  if (fracPart.length === 1 || fracPart.length === 2) {
    if (numberFormat === 'eu') {
      return {
        cents: undefined,
        invalid: true,
        warning: `US decimal dot "${rawStr}" conflicts with number_format="eu"`,
      };
    }
    if (opts.alreadyCents) return rejectFractionalCents(rawStr);
    return toCents(Number(s));
  }
  if (fracPart.length === 3 && intPart.length >= 1 && intPart.length <= 3 && intPart !== '0') {
    if (numberFormat === 'eu') return toCents(Number(`${intPart}${fracPart}`));
    if (numberFormat === 'us') {
      if (opts.alreadyCents) return rejectFractionalCents(rawStr);
      return toCents(Number(s));
    }
    if (opts.alreadyCents) {
      return {
        cents: undefined,
        invalid: true,
        ambiguous: true,
        warning: `ambiguous monetary format "${rawStr}" (3 digits after dot); pass integer cents or number_format="eu"`,
      };
    }
    const preferThousands = Boolean(effectiveCurrency && EU_DEFAULT_CURRENCIES.has(effectiveCurrency));
    const parsed = preferThousands ? toCents(Number(`${intPart}${fracPart}`)) : toCents(Number(s));
    return {
      ...parsed,
      ambiguous: true,
      warning: `ambiguous monetary format "${rawStr}" (3 digits after dot); pass number_format="us" or "eu"`,
    };
  }
  if (numberFormat === 'eu') {
    return {
      cents: undefined,
      invalid: true,
      warning: `US decimal dot "${rawStr}" conflicts with number_format="eu"`,
    };
  }
  if (opts.alreadyCents) return rejectFractionalCents(rawStr);
  return toCents(Number(s));
}

export function parseMoneyCents(
  raw: unknown,
  opts: { numberFormat?: MigrationNumberFormat; currency?: string; alreadyCents?: boolean } = {},
): number | undefined {
  return parseMoneyCentsDetailed(raw, opts).cents;
}

function parseIsoDate(raw: string): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(raw.trim());
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return undefined;
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function parseProbabilityBps(
  row: Record<string, unknown>,
  source: MigrationSource,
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
  return raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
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
      sawWithdrawn = true;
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

function extractFirstDomain(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  for (const token of raw.split(/[;,|\s]+/)) {
    const cleaned = token.trim();
    if (!cleaned) continue;
    const norm = normalizeDomain(cleaned);
    if (norm) return norm;
  }
  return undefined;
}

function extractFirstEmail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  for (const segment of raw.split(/[;,|]+/)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const angle = trimmed.match(/<\s*([^>\s]+@[^>\s]+)\s*>/);
    const candidate = angle ? angle[1] : trimmed;
    const norm = normalizeEmail(candidate);
    if (norm) return norm;
    const inline = trimmed.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    if (inline) {
      const inlineNorm = normalizeEmail(inline[0]);
      if (inlineNorm) return inlineNorm;
    }
  }
  return undefined;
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

function inferUnambiguousCurrency(rawValue: unknown, parsed: ParsedMoneyResult): string | undefined {
  if (parsed.cents === undefined || !parsed.detectedCurrency) return undefined;
  if (parsed.detectedCurrency !== 'USD') return parsed.detectedCurrency;
  if (typeof rawValue === 'string' && /(?:^|[\s$€£¥₹])USD(?:$|[\s$€£¥₹])/i.test(rawValue.trim())) {
    return 'USD';
  }
  return undefined;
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

/**
 * Deterministic one-click migration normalizer for Salesforce, HubSpot, Folk, Attio, and Apollo CRM exports.
 * Preserves field presence for non-destructive partial re-imports, maps operational consent states,
 * separates prospect annual revenue from customer ARR, and preserves unknown columns in `custom_fields`.
 */
export function parseIncumbentCrmExport(
  source: MigrationSource,
  files: {
    companiesCsv?: string;
    peopleCsv?: string;
    dealsCsv?: string;
  },
  opts: ParseIncumbentOptions = {},
): NormalizedMigrationBundle {
  const defaultPipeline = opts.defaultPipelineSlug?.trim() || 'sales';
  const numberFormat: MigrationNumberFormat = opts.numberFormat ?? 'auto';
  const companies: Array<Record<string, unknown>> = [];
  const people: Array<Record<string, unknown>> = [];
  const deals: Array<Record<string, unknown>> = [];
  const listAssignments: Array<{ listSlug: string; listName: string; email: string }> = [];
  const warnings: string[] = [];

  if (files.companiesCsv?.trim()) {
    const parsed = parseCsvRecords(files.companiesCsv, 'raw_import');
    for (const w of parsed.warnings) warnings.push(`${source}: ${w}`);
    const knownKeys = new Set([
      'name', 'account_name', 'company_name', 'company', 'record_name', 'organization_name',
      'domains', 'primary_domain', 'domain', 'domain_norm', 'website', 'company_domain_name',
      'urls', 'web_url', 'company_website', 'industry', 'categories', 'category', 'sector',
      'annualrevenue', 'annual_revenue', 'estimated_annual_revenue',
      'estimated_arr', 'estimated_arr_usd',
      'arr', 'customer_arr', 'contracted_arr', 'arr_cents',
      'currency', 'company_currency',
      'id', 'account_id', 'company_id', 'record_id', 'attio_id', 'apollo_id', 'apollo_account_id',
      'hubspot_company_id', 'salesforce_account_id', 'company_record_id', 'object_record_id', 'external_id', 'external_id__c',
      'lifecycle_stage', 'type', 'status', 'customer_status',
    ]);
    for (const r of parsed.rows) {
      const name = firstNonEmpty(r, ['name', 'account_name', 'company_name', 'company', 'record_name', 'organization_name']);
      const domainRaw = firstNonEmpty(r, [
        'domains', 'primary_domain', 'domain', 'domain_norm', 'website', 'company_domain_name', 'urls', 'web_url', 'company_website',
      ]);
      const domain = extractFirstDomain(domainRaw);
      const extId = firstNonEmpty(r, [
        'id', 'record_id', 'account_id', 'company_id', 'attio_id', 'apollo_id', 'apollo_account_id',
        'hubspot_company_id', 'salesforce_account_id', 'company_record_id', 'object_record_id', 'external_id', 'external_id__c',
      ]);
      if (!name && !domain && !extId) {
        warnings.push(`${source}: skipped empty company row`);
        continue;
      }

      const companyLabel = name || domain || extId;
      const currencyRaw = firstNonEmpty(r, ['currency', 'company_currency']).toUpperCase();
      let currency: string | undefined;
      if (currencyRaw) {
        if (KNOWN_ISO_CURRENCIES.has(currencyRaw)) {
          currency = currencyRaw;
        } else {
          warnings.push(`${source}: unknown currency "${currencyRaw}" for company "${companyLabel}"`);
        }
      }

      const customFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        if (!knownKeys.has(k) && v !== undefined && v !== '') customFields[k] = v;
      }

      // Prospect annual revenue stays on company financial profile (custom_fields.annual_revenue_cents), never arr_cents
      let inferredAnnualCurrency: string | undefined;
      const annualRevPresent = firstPresentValue(r, ['annualrevenue', 'annual_revenue', 'estimated_annual_revenue']);
      if (annualRevPresent) {
        const annualParsed = parseMoneyCentsDetailed(annualRevPresent.value, { numberFormat, currency });
        if (annualParsed.warning) {
          warnings.push(`${source}: company "${companyLabel}" (${annualRevPresent.key}): ${annualParsed.warning}`);
        }
        if (annualParsed.cents !== undefined) {
          customFields.annual_revenue_cents = annualParsed.cents;
          inferredAnnualCurrency = inferUnambiguousCurrency(annualRevPresent.value, annualParsed);
        }
      }

      let inferredEstArrCurrency: string | undefined;
      const estArrPresent = firstPresentValue(r, ['estimated_arr', 'estimated_arr_usd']);
      if (estArrPresent) {
        const estParsed = parseMoneyCentsDetailed(estArrPresent.value, { numberFormat, currency });
        if (estParsed.warning) {
          warnings.push(`${source}: company "${companyLabel}" (${estArrPresent.key}): ${estParsed.warning}`);
        }
        if (estParsed.cents !== undefined) {
          customFields.estimated_arr_cents = estParsed.cents;
          inferredEstArrCurrency = inferUnambiguousCurrency(estArrPresent.value, estParsed);
        }
      }

      // Only explicit customer ARR headers populate operational arr_cents
      let arrCents: number | undefined;
      let inferredArrCurrency: string | undefined;
      const arrPresent = firstPresentValue(r, ['arr_cents', 'customer_arr', 'contracted_arr', 'arr']);
      if (arrPresent) {
        const arrParsed = parseMoneyCentsDetailed(arrPresent.value, {
          numberFormat,
          currency,
          alreadyCents: arrPresent.key === 'arr_cents',
        });
        if (arrParsed.warning) {
          warnings.push(`${source}: company "${companyLabel}" (${arrPresent.key}): ${arrParsed.warning}`);
        }
        if (arrParsed.cents !== undefined) {
          arrCents = arrParsed.cents;
          inferredArrCurrency = inferUnambiguousCurrency(arrPresent.value, arrParsed);
        }
      }

      if (!currency) {
        currency = inferredArrCurrency ?? inferredEstArrCurrency ?? inferredAnnualCurrency;
      }

      const industry = firstNonEmpty(r, ['industry', 'categories', 'category', 'sector']) || undefined;
      const stageRaw = firstNonEmpty(r, ['lifecycle_stage', 'type', 'status', 'customer_status']);
      const lifecycleStage = stageRaw ? (/customer|client/i.test(stageRaw) ? 'customer' : 'prospect') : undefined;

      const presentFields: string[] = [];
      if (name) presentFields.push('name');
      if (domain) presentFields.push('domain_norm');
      if (industry) presentFields.push('industry');
      if (arrCents !== undefined) presentFields.push('arr_cents');
      if (currency) presentFields.push('currency');
      if (lifecycleStage) presentFields.push('lifecycle_stage');

      companies.push({
        name: name || undefined,
        domain_norm: domain,
        industry,
        arr_cents: arrCents,
        currency,
        lifecycle_stage: lifecycleStage,
        present_fields: presentFields,
        external_refs: extId ? { [`${source}_id`]: extId } : {},
        custom_fields: customFields,
      });
    }
  }

  if (files.peopleCsv?.trim()) {
    const parsed = parseCsvRecords(files.peopleCsv, 'raw_import');
    for (const w of parsed.warnings) warnings.push(`${source}: ${w}`);
    const personAssocCompanyIdKeys = [
      'associated_company_ids', 'associated_company_id', 'associated_account_ids', 'associated_account_id',
      'company_id', 'account_id', 'accountid', 'primary_company_id',
    ] as const;
    const personExtIdKeys = [
      'id', 'record_id', 'contact_id', 'person_id', 'attio_id', 'apollo_id', 'apollo_contact_id',
      'hubspot_contact_id', 'salesforce_contact_id', 'contact_record_id', 'object_record_id', 'external_id', 'external_id__c',
    ] as const;
    const knownKeys = new Set<string>([
      'email', 'work_email', 'work_email_address', 'primary_email', 'primary_email_address', 'email_address', 'email_addresses', 'emails',
      'firstname', 'first_name', 'lastname', 'last_name', 'full_name', 'name', 'person_name',
      'title', 'job_title', 'role', 'headline',
      'company_domain', 'company_domains', 'associated_company_domain', 'primary_company_domain', 'company_website', 'website',
      'account_name', 'associated_company', 'primary_company', 'company', 'company_name', 'organization',
      'groups', 'folk_groups', 'lists', 'list', 'list_name', 'attio_lists', 'collections',
      ...personAssocCompanyIdKeys,
      ...personExtIdKeys,
      ...OPT_OUT_FLAG_COLUMNS,
      ...BOUNCE_INDICATOR_COLUMNS,
      ...CONSENT_STATUS_COLUMNS,
    ]);
    for (let rowIdx = 0; rowIdx < parsed.rows.length; rowIdx++) {
      const r = parsed.rows[rowIdx]!;
      const rawEntries = parsed.rawRows[rowIdx] ?? [];
      const email = extractFirstEmail(
        firstNonEmpty(r, [
          'email', 'work_email', 'work_email_address', 'primary_email', 'primary_email_address', 'email_address', 'email_addresses', 'emails',
        ]),
      );
      const extId = firstNonEmpty(r, personExtIdKeys);
      if (!email && !extId) {
        warnings.push(`${source}: skipped contact row without email`);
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
      const title = firstNonEmpty(r, ['title', 'job_title', 'role', 'headline']) || undefined;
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

      // Folk groups & Attio/HubSpot lists -> Archway CRM curated lists
      const groupsRaw = firstNonEmpty(r, ['groups', 'folk_groups', 'lists', 'list', 'list_name', 'attio_lists', 'collections']);
      if (groupsRaw && email) {
        for (const g of groupsRaw.split(/[;,|]/).map((x) => x.trim()).filter(Boolean)) {
          listAssignments.push({
            listSlug: slugify(g, { prefix: 'l', maxLength: 62, fallback: 'imported_list', collapseUnderscores: true }),
            listName: g,
            email,
          });
        }
      }

      const customFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        if (!knownKeys.has(k) && !isConsentImportColumn(k) && v !== undefined && v !== '') customFields[k] = v;
      }

      const presentFields: string[] = [];
      if (email) presentFields.push('primary_email_norm');
      if (firstName) presentFields.push('first_name');
      if (lastName) presentFields.push('last_name');
      if (title) presentFields.push('title');
      if (companyDomain) presentFields.push('company_domain');
      if (companyName) presentFields.push('company_name');
      if (associatedCompanyIds.length > 0) presentFields.push('associated_company_ids');
      if (consentState) presentFields.push('consent_state');

      people.push({
        first_name: firstName || undefined,
        last_name: lastName || undefined,
        primary_email_norm: email,
        title,
        company_domain: companyDomain,
        company_name: companyName,
        ...(associatedCompanyIds.length > 0 ? { associated_company_ids: associatedCompanyIds } : {}),
        consent_state: consentState,
        present_fields: presentFields,
        external_refs: extId ? { [`${source}_id`]: extId } : {},
        custom_fields: customFields,
      });
    }
  }

  if (files.dealsCsv?.trim()) {
    const parsed = parseCsvRecords(files.dealsCsv, 'raw_import');
    for (const w of parsed.warnings) warnings.push(`${source}: ${w}`);
    const dealAssocCompanyIdKeys = [
      'associated_company_ids', 'associated_company_id', 'associated_account_ids', 'associated_account_id',
      'company_id', 'account_id', 'accountid', 'primary_company_id',
    ] as const;
    const dealAssocContactIdKeys = [
      'associated_contact_ids', 'associated_contact_id', 'associated_person_ids', 'associated_person_id',
      'contact_id', 'contactid', 'primary_contact_id', 'primary_person_id',
    ] as const;
    const dealExtIdKeys = [
      'id', 'record_id', 'deal_id', 'opportunity_id', 'attio_id', 'apollo_id', 'apollo_deal_id',
      'hubspot_deal_id', 'salesforce_opportunity_id', 'deal_record_id', 'object_record_id', 'external_id', 'external_id__c',
    ] as const;
    const knownKeys = new Set<string>([
      'name', 'opportunity_name', 'deal_name', 'title', 'record_name',
      'pipeline', 'pipeline_slug', 'deal_pipeline',
      'stage_slug', 'stagename', 'deal_stage', 'stage', 'status', 'pipeline_stage',
      'amount', 'deal_value', 'value', 'estimated_value', 'deal_amount', 'amount_cents',
      'currency', 'deal_currency',
      'probability', 'deal_probability', 'win_probability', 'close_probability', 'probability_bps', 'hs_deal_stage_probability',
      'closedate', 'close_date', 'expected_close_date', 'target_close_date',
      'company_domain', 'account_domain', 'associated_company_domain', 'associated_company_domains', 'domains',
      'account_name', 'associated_company', 'associated_company_name', 'company', 'company_name',
      'contact_email', 'primary_contact_email', 'associated_people', 'associated_person_email', 'associated_contacts', 'people_emails', 'email',
      ...dealAssocCompanyIdKeys,
      ...dealAssocContactIdKeys,
      ...dealExtIdKeys,
    ]);
    for (const r of parsed.rows) {
      const title = firstNonEmpty(r, ['name', 'opportunity_name', 'deal_name', 'title', 'record_name']);
      if (!title) {
        warnings.push(`${source}: skipped deal row without title`);
        continue;
      }

      const rawPipeline = firstNonEmpty(r, ['pipeline', 'pipeline_slug', 'deal_pipeline']);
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
      const rawStage = firstNonEmpty(r, ['stage_slug', 'stagename', 'deal_stage', 'stage', 'status', 'pipeline_stage']);
      let stageSlug: string | undefined;
      let status: 'open' | 'won' | 'lost' | undefined;
      let stageWarningDeferred = false;
      if (rawStage) {
        const baseMapped = mapStageName(rawStage, targetPipelineForStage, stagesForRow);
        const mapped = stagesForRow?.length
          ? resolveImportedDealStage({ ...baseMapped, rawStage, pipelineSlug: targetPipelineForStage }, stagesForRow)
          : { stageSlug: baseMapped.stageSlug, status: baseMapped.status };
        stageSlug = mapped.stageSlug;
        status = mapped.status;
        if (!baseMapped.matched) {
          let matchedOtherPipeline = false;
          if (!explicitCsvPipeline && opts.validStagesByPipeline) {
            for (const [otherSlug, otherStages] of opts.validStagesByPipeline.entries()) {
              if (otherSlug === targetPipelineForStage) continue;
              if (mapStageName(rawStage, otherSlug, otherStages).matched) {
                matchedOtherPipeline = true;
                break;
              }
            }
          }
          if (matchedOtherPipeline) {
            stageWarningDeferred = true;
          } else {
            warnings.push(
              `${source}: unmapped deal stage "${rawStage}" for deal "${title}" (defaulted to "${mapped.stageSlug}")`,
            );
          }
        }
      }

      const currencyRaw = firstNonEmpty(r, ['currency', 'deal_currency']).toUpperCase();
      let currency: string | undefined;
      if (currencyRaw) {
        if (KNOWN_ISO_CURRENCIES.has(currencyRaw)) {
          currency = currencyRaw;
        } else {
          warnings.push(`${source}: unknown currency "${currencyRaw}" for deal "${title}"`);
        }
      }

      let amountCents: number | undefined;
      const amountPresent = firstPresentValue(r, ['amount_cents', 'amount', 'deal_value', 'value', 'estimated_value', 'deal_amount']);
      if (amountPresent) {
        const amountParsed = parseMoneyCentsDetailed(amountPresent.value, {
          numberFormat,
          currency,
          alreadyCents: amountPresent.key === 'amount_cents',
        });
        if (amountParsed.warning) {
          warnings.push(`${source}: deal "${title}" (${amountPresent.key}): ${amountParsed.warning}`);
        }
        if (amountParsed.cents !== undefined) {
          amountCents = amountParsed.cents;
          if (!currency) {
            currency = inferUnambiguousCurrency(amountPresent.value, amountParsed);
          }
        }
      }

      const probabilityBps = parseProbabilityBps(r, source, title, warnings);

      const closeRaw = firstNonEmpty(r, ['closedate', 'close_date', 'expected_close_date', 'target_close_date']);
      let closeDate: string | undefined;
      if (closeRaw) {
        closeDate = parseIsoDate(closeRaw);
        if (!closeDate) {
          warnings.push(`${source}: invalid close date "${closeRaw}" for deal "${title}"`);
        }
      }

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
      const extId = firstNonEmpty(r, dealExtIdKeys);

      const customFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        if (!knownKeys.has(k) && v !== undefined && v !== '') customFields[k] = v;
      }

      const pipelineSlug =
        explicitCsvPipeline ??
        (fallbackFromInvalidPipeline
          ? defaultPipeline
          : opts.defaultPipelineSlug?.trim() || (rawStage ? defaultPipeline : undefined));

      const presentFields: string[] = ['title'];
      if (explicitCsvPipeline) presentFields.push('pipeline_slug');
      if (stageSlug !== undefined) presentFields.push('stage_slug', 'status');
      if (amountCents !== undefined) presentFields.push('amount_cents');
      if (currency !== undefined) presentFields.push('currency');
      if (probabilityBps !== undefined) presentFields.push('probability_bps');
      if (closeDate !== undefined) presentFields.push('close_date');
      if (companyDomain !== undefined) presentFields.push('company_domain');
      if (companyName !== undefined) presentFields.push('company_name');
      if (contactEmail !== undefined) presentFields.push('contact_email');
      if (associatedCompanyIds.length > 0) presentFields.push('associated_company_ids');
      if (associatedContactIds.length > 0) presentFields.push('associated_contact_ids');

      deals.push({
        title,
        pipeline_slug: pipelineSlug,
        stage_slug: stageSlug,
        status,
        ...(rawStage ? { source_stage: rawStage } : {}),
        ...(stageWarningDeferred ? { stage_warning_deferred: true } : {}),
        amount_cents: amountCents,
        currency,
        probability_bps: probabilityBps,
        close_date: closeDate,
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

  return { source, companies, people, deals, listAssignments, warnings };
}
