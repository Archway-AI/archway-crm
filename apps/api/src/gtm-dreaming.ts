import { formatCanonicalMoney } from '@archwayai/crm-contracts';
import { convertCurrencyCents } from '@archwayai/crm-db';
import { percent, roundedPercent } from './report-rates.js';
/**
 * Nightly GTM Knowledge Dreaming Loop & Buying Committee Multi-Threading Gaps (Wave T).
 *
 * Pure zero-dependency TypeScript operating over existing FORCE RLS tables
 * (`crm_deals`, `crm_record_links`, `crm_people`, `crm_companies`, `crm_workspace_vfs`).
 */

import type { OriginBucketAnalyticsReport } from './gtm-router.js';
import type { RevivalRadarSummary } from './revival-and-evidence.js';

export interface DealThreadingSourceRow {
  id: string;
  title: string;
  stage_slug: string;
  amount_cents: number;
  currency?: string | null;
  close_date: string | null;
  company_id: string | null;
  company_name: string | null;
  owner_id: string | null;
  primary_person_id: string | null;
  linked_people: Array<{
    person_id: string;
    role: string | null;
  }>;
}

export interface FxRateInput {
  from_currency: string;
  to_currency: string;
  rate_micros: number;
}

export interface ThreadingGapItem {
  deal_id: string;
  deal_title: string;
  company_id: string | null;
  company_name: string;
  stage_slug: string;
  owner_id: string | null;
  primary_person_id: string | null;
  amount_cents: number;
  currency: string;
  close_date: string | null;
  stakeholder_count: number;
  roles_present: string[];
  missing_roles: string[];
  severity: 'high' | 'medium';
  gap_codes: string[];
  summary: string;
}

export interface ThreadingGapsReport {
  generated_at: string;
  currency: string | null;
  min_amount_cents: number;
  open_deals_evaluated: number;
  avg_stakeholders_per_deal: number;
  single_threaded_count: number;
  missing_champion_count: number;
  at_risk_pipeline_cents: number | null;
  totals_by_currency: Record<string, number>;
  missing_fx_pairs: string[];
  gaps: ThreadingGapItem[];
}

const LATE_STAGE_RE = /proposal|negotiat|security|legal|quote|sow|contract|procurement|commit/i;
const CHAMPION_RE = /champion|sponsor|lead/i;
const EXEC_BUYER_RE = /economic|decision|exec|signer|cfo|cto|ceo|vp|buyer/i;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

function normalizeCurrencyCode(raw: string | null | undefined, fallback = 'USD'): string {
  if (typeof raw === 'string') {
    const clean = raw.trim().toUpperCase();
    if (ISO_CURRENCY_RE.test(clean)) return clean;
  }
  return fallback;
}

function buildFxRateMap(fxRates?: readonly FxRateInput[] | null): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of fxRates ?? []) {
    const from = typeof row.from_currency === 'string' ? row.from_currency.trim().toUpperCase() : '';
    const to = typeof row.to_currency === 'string' ? row.to_currency.trim().toUpperCase() : '';
    const micros = Number(row.rate_micros);
    if (ISO_CURRENCY_RE.test(from) && ISO_CURRENCY_RE.test(to) && Number.isFinite(micros) && micros > 0) {
      map.set(`${from}->${to}`, micros);
    }
  }
  return map;
}

function formatMoney(amountMinor: number, currency: string): string {
  return formatCanonicalMoney(amountMinor, normalizeCurrencyCode(currency), {
    trimTrailingZeroDecimals: true,
  });
}

export function formatMultiCurrencyTotals(
  totalsByCurrency: Readonly<Record<string, number>> | null | undefined,
  opts: {
    consolidatedCents?: number | null;
    currency?: string | null;
    missingFxPairs?: readonly string[] | null;
  } = {},
): string {
  if (
    typeof opts.consolidatedCents === 'number' &&
    Number.isFinite(opts.consolidatedCents) &&
    opts.currency &&
    ISO_CURRENCY_RE.test(opts.currency.trim().toUpperCase())
  ) {
    return formatMoney(opts.consolidatedCents, opts.currency);
  }
  const entries = Object.entries(totalsByCurrency ?? {})
    .filter(([cur, amt]) => ISO_CURRENCY_RE.test(cur.trim().toUpperCase()) && Number.isFinite(amt) && amt > 0)
    .sort(([a], [b]) => {
      if (a === 'USD' && b !== 'USD') return -1;
      if (b === 'USD' && a !== 'USD') return 1;
      return a.localeCompare(b);
    });
  if (entries.length > 0) {
    return entries.map(([cur, amt]) => formatMoney(amt, cur)).join(' + ');
  }
  if (opts.consolidatedCents === 0 && opts.currency) {
    return formatMoney(0, opts.currency);
  }
  return 'Unavailable';
}

export function formatThreadingRiskAmount(
  report: Pick<ThreadingGapsReport, 'at_risk_pipeline_cents' | 'currency' | 'totals_by_currency' | 'missing_fx_pairs'>,
): string {
  return formatMultiCurrencyTotals(report.totals_by_currency, {
    consolidatedCents: report.at_risk_pipeline_cents,
    currency: report.currency,
    missingFxPairs: report.missing_fx_pairs,
  });
}

export function computeBuyingCommitteeThreadingGaps(
  rows: readonly DealThreadingSourceRow[],
  opts: {
    minAmountCents?: number;
    targetCurrency?: string | null;
    fxRates?: readonly FxRateInput[] | null;
    displayLimit?: number;
    nowIso?: string;
  } = {},
): ThreadingGapsReport {
  const minAmountCents = Math.max(0, opts.minAmountCents ?? 2_500_000);
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const explicitTargetCurrency =
    typeof opts.targetCurrency === 'string' && ISO_CURRENCY_RE.test(opts.targetCurrency.trim().toUpperCase())
      ? opts.targetCurrency.trim().toUpperCase()
      : null;
  const fxMap = buildFxRateMap(opts.fxRates);
  const comparisonCurrency = explicitTargetCurrency ?? 'USD';

  let totalStakeholders = 0;
  let singleThreadedCount = 0;
  let missingChampionCount = 0;
  const totalsByCurrencyMap = new Map<string, number>();
  const rowCurrencies = new Set<string>();
  const normalizedByGap = new Map<string, number | null>();
  const gaps: ThreadingGapItem[] = [];

  for (const row of rows) {
    const dealCurrency = normalizeCurrencyCode(row.currency, 'USD');
    rowCurrencies.add(dealCurrency);

    const uniquePeople = new Set<string>();
    const rolesSet = new Set<string>();
    if (row.primary_person_id) uniquePeople.add(row.primary_person_id);
    for (const lp of row.linked_people ?? []) {
      if (lp.person_id) uniquePeople.add(lp.person_id);
      if (lp.role && lp.role.trim()) rolesSet.add(lp.role.trim().toLowerCase());
    }
    const stakeholderCount = uniquePeople.size;
    totalStakeholders += stakeholderCount;

    const amountCents = Math.max(0, Math.trunc(Number(row.amount_cents ?? 0) || 0));
    const convertedForThreshold = convertCurrencyCents(amountCents, dealCurrency, comparisonCurrency, fxMap);
    const comparableAmount = convertedForThreshold.ok ? convertedForThreshold.convertedCents : amountCents;
    if (comparableAmount < minAmountCents) continue;

    const roles = Array.from(rolesSet);
    const isLateStage = LATE_STAGE_RE.test(row.stage_slug);
    const hasChampion = roles.some((r) => CHAMPION_RE.test(r));
    const hasExecBuyer = roles.some((r) => EXEC_BUYER_RE.test(r));

    const gapCodes: string[] = [];
    const missingRoles: string[] = [];

    if (stakeholderCount <= 1) {
      gapCodes.push(stakeholderCount === 0 ? 'NO_CONTACTS_LINKED' : 'SINGLE_THREADED');
      singleThreadedCount += 1;
    }
    if (!hasChampion) {
      missingRoles.push('champion');
      missingChampionCount += 1;
      gapCodes.push('MISSING_CHAMPION');
    }
    if (isLateStage && !hasExecBuyer) {
      missingRoles.push('economic_buyer');
      gapCodes.push('MISSING_ECONOMIC_BUYER');
    }

    if (gapCodes.length === 0) continue;

    const severity: 'high' | 'medium' =
      stakeholderCount <= 1 && (isLateStage || comparableAmount >= 5_000_000) ? 'high' : 'medium';

    const reasons: string[] = [];
    if (stakeholderCount === 0) reasons.push('0 contacts linked');
    else if (stakeholderCount === 1) reasons.push('single-threaded (1 contact)');
    if (missingRoles.length > 0) reasons.push(`missing ${missingRoles.join(' + ')}`);

    totalsByCurrencyMap.set(dealCurrency, (totalsByCurrencyMap.get(dealCurrency) ?? 0) + amountCents);
    normalizedByGap.set(row.id, convertedForThreshold.ok ? convertedForThreshold.convertedCents : null);

    gaps.push({
      deal_id: row.id,
      deal_title: row.title,
      company_id: row.company_id,
      company_name: row.company_name ?? row.title,
      stage_slug: row.stage_slug,
      owner_id: row.owner_id,
      primary_person_id: row.primary_person_id,
      amount_cents: amountCents,
      currency: dealCurrency,
      close_date: row.close_date,
      stakeholder_count: stakeholderCount,
      roles_present: roles,
      missing_roles: missingRoles,
      severity,
      gap_codes: gapCodes,
      summary: `${row.title}: ${reasons.join(' · ')}`,
    });
  }

  const gapCurrencies = Array.from(totalsByCurrencyMap.keys()).sort();
  const totalsByCurrency: Record<string, number> = {};
  for (const cur of gapCurrencies) {
    totalsByCurrency[cur] = totalsByCurrencyMap.get(cur)!;
  }

  const missingFxPairsSet = new Set<string>();
  let consolidatedCurrency: string | null;
  let atRiskPipelineCents: number | null;

  if (gapCurrencies.length === 0) {
    consolidatedCurrency =
      explicitTargetCurrency ?? (rowCurrencies.size === 1 ? Array.from(rowCurrencies)[0]! : 'USD');
    atRiskPipelineCents = 0;
  } else if (gapCurrencies.length === 1 && (!explicitTargetCurrency || explicitTargetCurrency === gapCurrencies[0])) {
    consolidatedCurrency = gapCurrencies[0]!;
    atRiskPipelineCents = totalsByCurrency[consolidatedCurrency]!;
  } else {
    const target = explicitTargetCurrency ?? 'USD';
    let convertedSum = 0;
    for (const cur of gapCurrencies) {
      const fx = convertCurrencyCents(totalsByCurrency[cur]!, cur, target, fxMap);
      if (fx.ok) {
        convertedSum += fx.convertedCents;
      } else {
        missingFxPairsSet.add(fx.missingPair);
      }
    }
    if (missingFxPairsSet.size === 0) {
      consolidatedCurrency = target;
      atRiskPipelineCents = convertedSum;
    } else {
      consolidatedCurrency = null;
      atRiskPipelineCents = null;
    }
  }

  const missingFxPairs = Array.from(missingFxPairsSet).sort();
  const allNormalized = missingFxPairs.length === 0;

  // Sort deterministically: never compare raw unconverted minor units across different currencies.
  gaps.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'high' ? -1 : 1;
    if (allNormalized) {
      const aNorm = normalizedByGap.get(a.deal_id) ?? a.amount_cents;
      const bNorm = normalizedByGap.get(b.deal_id) ?? b.amount_cents;
      if (aNorm !== bNorm) return bNorm - aNorm;
    } else {
      if (a.currency !== b.currency) return a.currency.localeCompare(b.currency);
      if (a.amount_cents !== b.amount_cents) return b.amount_cents - a.amount_cents;
    }
    return a.deal_id.localeCompare(b.deal_id);
  });

  const displayLimit =
    typeof opts.displayLimit === 'number' && Number.isFinite(opts.displayLimit) && opts.displayLimit >= 0
      ? Math.trunc(opts.displayLimit)
      : null;
  const visibleGaps = displayLimit !== null ? gaps.slice(0, displayLimit) : gaps;

  const avgStakeholders =
    rows.length > 0 ? Math.round((totalStakeholders / rows.length) * 10) / 10 : 0;

  return {
    generated_at: nowIso,
    currency: consolidatedCurrency,
    min_amount_cents: minAmountCents,
    open_deals_evaluated: rows.length,
    avg_stakeholders_per_deal: avgStakeholders,
    single_threaded_count: singleThreadedCount,
    missing_champion_count: missingChampionCount,
    at_risk_pipeline_cents: atRiskPipelineCents,
    totals_by_currency: totalsByCurrency,
    missing_fx_pairs: missingFxPairs,
    gaps: visibleGaps,
  };
}

export function buildMultiThreadProposal(gap: ThreadingGapItem): {
  headline: string;
  rationale: string;
  draftSubject: string;
  draftReplyText: string;
} {
  const roleLabel = gap.missing_roles.length > 0 ? gap.missing_roles.join(' and ') : 'second stakeholder';
  const headline = `Multi-thread ${gap.company_name} (${gap.stakeholder_count} linked · add ${roleLabel})`;
  const formattedDealValue = formatMoney(gap.amount_cents, gap.currency ?? 'USD');
  const rationale = `${gap.summary} (${formattedDealValue}). High-value deals with only 1 contact stall during procurement and security review.`;
  const draftSubject = `Quick alignment before next steps — ${gap.company_name}`;
  const draftReplyText = `Hi there,\n\nAhead of our next milestone on ${gap.deal_title}, it usually saves everyone a week if we loop in your technical or finance partner early so security and order-form questions get answered in one pass.\n\nWho else on the ${gap.company_name} side should we include on our shared Buyer Room link?\n\nBest,\nYour Archway Team`;

  return { headline, rationale, draftSubject, draftReplyText };
}

// =========================================================================
// NIGHTLY GTM KNOWLEDGE DREAMING SYNTHESIS (VFS DIFF PROPOSAL)
// =========================================================================

export interface GtmDreamingProposal {
  generated_at: string;
  target_path: string;
  title: string;
  tldr: string;
  changed: boolean;
  lines_added: number;
  lines_removed: number;
  diff_preview: string;
  content_markdown: string;
  highlights: string[];
}

function buildLineDiffPreview(before: string, after: string): {
  changed: boolean;
  linesAdded: number;
  linesRemoved: number;
  preview: string;
} {
  const oldLines = before ? before.trim().split('\n') : [];
  const newLines = after.trim().split('\n');
  const oldSet = new Set(oldLines);
  const newSet = new Set(newLines);
  const removed = oldLines.filter((l) => !newSet.has(l));
  const added = newLines.filter((l) => !oldSet.has(l));
  const changed = before.trim() !== after.trim();
  const previewLines = [
    ...removed.slice(0, 8).map((l) => `- ${l}`),
    ...added.slice(0, 14).map((l) => `+ ${l}`),
  ];
  return {
    changed,
    linesAdded: added.length,
    linesRemoved: removed.length,
    preview: previewLines.length > 0 ? previewLines.join('\n') : 'No changes from existing knowledge file.',
  };
}

export function synthesizeGtmDreamingProposal(input: {
  originBuckets: OriginBucketAnalyticsReport;
  revivalRadar?: RevivalRadarSummary | null;
  threadingGaps?: ThreadingGapsReport | null;
  existingMarkdown?: string | null;
  nowIso?: string;
}): GtmDreamingProposal {
  const generatedAt = input.nowIso ?? new Date().toISOString();
  const ob = input.originBuckets;
  const obCurrency = normalizeCurrencyCode(ob.currency, 'USD');
  const topBuckets = ob.buckets.filter((b) => b.leads_count > 0 || b.won_deals_count > 0).slice(0, 4);
  const topWinner = topBuckets.find((b) => b.won_deals_count > 0) ?? topBuckets[0] ?? null;

  const highlights: string[] = [];
  if (ob.missing_fx_pairs?.length) {
    highlights.push(`Revenue comparisons withheld pending exchange rates for ${ob.missing_fx_pairs.join(', ')}.`);
  } else if (topWinner) {
    highlights.push(
      `Top origin bucket: ${topWinner.label} (${topWinner.leads_count} leads, ${topWinner.won_deals_count} won, ${formatMoney(topWinner.revenue_per_lead_cents, obCurrency)}/lead).`,
    );
  }
  highlights.push(
    `Motion lane calibration: HIGH lane holds ${percent(ob.motion_lanes.high_share_pct)} of routed leads against the ${ob.motion_lanes.target_high_share_pct}% manual focus target.`,
  );
  if (input.revivalRadar && input.revivalRadar.total_revivable_deals > 0) {
    const revivalMissingFx = input.revivalRadar.missing_fx_pairs ?? [];
    const revivalAmountText =
      revivalMissingFx.length > 0
        ? `consolidated total withheld pending FX for ${revivalMissingFx.join(', ')}`
        : formatMoney(input.revivalRadar.total_revivable_pipeline_cents, input.revivalRadar.currency ?? 'USD');
    highlights.push(
      `Closed-lost revival queue: ${input.revivalRadar.total_revivable_deals} timed opportunities (${revivalAmountText}) with ${input.revivalRadar.counts.ready_now} ready now.`,
    );
  }
  if (input.threadingGaps && input.threadingGaps.single_threaded_count > 0) {
    const riskText = formatThreadingRiskAmount(input.threadingGaps);
    const fxNote = input.threadingGaps.missing_fx_pairs?.length
      ? `; FX missing for ${input.threadingGaps.missing_fx_pairs.join(', ')}`
      : '';
    highlights.push(
      `Multi-threading risk: ${input.threadingGaps.single_threaded_count} high-value open deals are single-threaded (${riskText} at risk${fxNote}).`,
    );
  }

  const bucketBullets =
    ob.missing_fx_pairs?.length
      ? ['- Resolve missing exchange rates before ranking origin buckets.']
      : topBuckets.length > 0
      ? topBuckets.map(
          (b) =>
            `- **${b.label}** (\`${b.bucket}\`): ${b.leads_count} leads, ${b.won_deals_count}W/${b.lost_deals_count}L (${percent(roundedPercent(b.win_rate_bps))} win rate), ${formatMoney(b.revenue_per_lead_cents, obCurrency)}/lead${b.avg_won_days_in_motion !== null ? `, ${b.avg_won_days_in_motion}d avg win cycle` : ''}.`,
        )
      : ['- No routed origin buckets recorded yet.'];

  const lossCounterBullets =
    ob.recent_loss_reasons.length > 0
      ? ob.recent_loss_reasons.slice(0, 5).map(
          (l) =>
            `- **${l.origin_label}${l.competitor ? ` (vs. ${l.competitor})` : ''}**: "${l.reason_for_loss.slice(0, 180)}" (${l.time_in_motion_days}d in motion).`,
        )
      : ['- Capture verbatim buyer reasons on closed-lost deals to populate counter-positioning guidance.'];

  const calibrationBullets =
    ob.calibration_alerts.length > 0
      ? ob.calibration_alerts.map((a) => `- **${a.title}**: ${a.detail}`)
      : ['- Lane thresholds are calibrated within target manual focus bounds.'];

  const threadingRules =
    input.threadingGaps && input.threadingGaps.gaps.length > 0
      ? [
          `- Require at least 2 linked contacts (Champion + Economic Buyer) on deals >= ${formatMoney(input.threadingGaps.min_amount_cents, input.threadingGaps.currency ?? 'USD')} before Proposal.`,
          `- Current average stakeholders per open deal: ${input.threadingGaps.avg_stakeholders_per_deal}.`,
          `- At-risk pipeline by currency: ${formatThreadingRiskAmount(input.threadingGaps)}${input.threadingGaps.missing_fx_pairs?.length ? ` (consolidated total withheld pending FX for ${input.threadingGaps.missing_fx_pairs.join(', ')})` : ''}.`,
          ...input.threadingGaps.gaps
            .slice(0, 3)
            .map((g) => `- Coaching watch: ${g.summary} (${formatMoney(g.amount_cents, g.currency ?? 'USD')}).`),
        ]
      : ['- Maintain multi-threaded buying committees (Champion + Technical + Economic Buyer) on every enterprise opportunity.'];

  const contentMarkdown = [
    '# Workspace GTM Learnings (Dreaming Loop)',
    '',
    `Updated ${generatedAt.slice(0, 10)} from live CRM origin-bucket telemetry, closed-deal return strokes, and multi-threading diagnostics.`,
    '',
    '## 1. Highest-Efficiency Origin Buckets',
    '',
    ...bucketBullets,
    '',
    '## 2. Motion-Lane Calibration Rules',
    '',
    ...calibrationBullets,
    '',
    '## 3. Verbatim Closed-Lost Objections & Positioning',
    '',
    ...lossCounterBullets,
    '',
    '## 4. Buying Committee Multi-Threading Standards',
    '',
    ...threadingRules,
    '',
  ].join('\n');

  const diff = buildLineDiffPreview(input.existingMarkdown ?? '', contentMarkdown);
  return {
    generated_at: generatedAt,
    target_path: 'knowledge/workspace/gtm-learnings.md',
    title: 'Workspace GTM Learnings (Auto-Synthesized)',
    tldr: highlights[0] ?? 'Synthesized GTM origin-bucket efficiency, loss patterns, and multi-threading standards.',
    changed: diff.changed,
    lines_added: diff.linesAdded,
    lines_removed: diff.linesRemoved,
    diff_preview: diff.preview,
    content_markdown: contentMarkdown,
    highlights,
  };
}
