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

export interface ThreadingGapItem {
  deal_id: string;
  deal_title: string;
  company_id: string | null;
  company_name: string;
  stage_slug: string;
  owner_id: string | null;
  primary_person_id: string | null;
  amount_cents: number;
  currency?: string | null;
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
  min_amount_cents: number;
  open_deals_evaluated: number;
  avg_stakeholders_per_deal: number;
  single_threaded_count: number;
  missing_champion_count: number;
  at_risk_pipeline_cents: number;
  gaps: ThreadingGapItem[];
}

const LATE_STAGE_RE = /proposal|negotiat|security|legal|quote|sow|contract|procurement|commit/i;
const CHAMPION_RE = /champion|sponsor|lead/i;
const EXEC_BUYER_RE = /economic|decision|exec|signer|cfo|cto|ceo|vp|buyer/i;

export function computeBuyingCommitteeThreadingGaps(
  rows: readonly DealThreadingSourceRow[],
  opts: { minAmountCents?: number; nowIso?: string } = {},
): ThreadingGapsReport {
  const minAmountCents = Math.max(0, opts.minAmountCents ?? 2_500_000);
  const nowIso = opts.nowIso ?? new Date().toISOString();

  let totalStakeholders = 0;
  let singleThreadedCount = 0;
  let missingChampionCount = 0;
  let atRiskPipelineCents = 0;
  const gaps: ThreadingGapItem[] = [];

  for (const row of rows) {
    const uniquePeople = new Set<string>();
    const rolesSet = new Set<string>();
    if (row.primary_person_id) uniquePeople.add(row.primary_person_id);
    for (const lp of row.linked_people ?? []) {
      if (lp.person_id) uniquePeople.add(lp.person_id);
      if (lp.role && lp.role.trim()) rolesSet.add(lp.role.trim().toLowerCase());
    }
    const stakeholderCount = uniquePeople.size;
    totalStakeholders += stakeholderCount;

    const amountCents = Math.max(0, Number(row.amount_cents ?? 0) || 0);
    if (amountCents < minAmountCents) continue;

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
      stakeholderCount <= 1 && (isLateStage || amountCents >= 5_000_000) ? 'high' : 'medium';

    const reasons: string[] = [];
    if (stakeholderCount === 0) reasons.push('0 contacts linked');
    else if (stakeholderCount === 1) reasons.push('single-threaded (1 contact)');
    if (missingRoles.length > 0) reasons.push(`missing ${missingRoles.join(' + ')}`);

    atRiskPipelineCents += amountCents;
    gaps.push({
      deal_id: row.id,
      deal_title: row.title,
      company_id: row.company_id,
      company_name: row.company_name ?? row.title,
      stage_slug: row.stage_slug,
      owner_id: row.owner_id,
      primary_person_id: row.primary_person_id,
      amount_cents: amountCents,
      currency: row.currency ?? null,
      close_date: row.close_date,
      stakeholder_count: stakeholderCount,
      roles_present: roles,
      missing_roles: missingRoles,
      severity,
      gap_codes: gapCodes,
      summary: `${row.title}: ${reasons.join(' · ')}`,
    });
  }

  gaps.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'high' ? -1 : 1;
    return b.amount_cents - a.amount_cents;
  });

  const avgStakeholders =
    rows.length > 0 ? Math.round((totalStakeholders / rows.length) * 10) / 10 : 0;

  return {
    generated_at: nowIso,
    min_amount_cents: minAmountCents,
    open_deals_evaluated: rows.length,
    avg_stakeholders_per_deal: avgStakeholders,
    single_threaded_count: singleThreadedCount,
    missing_champion_count: missingChampionCount,
    at_risk_pipeline_cents: atRiskPipelineCents,
    gaps,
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
  const rationale = `${gap.summary}. Deals above $25k with only 1 contact stall during procurement and security review.`;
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

function fmtUsd(cents: number): string {
  return `$${Math.round(cents / 100).toLocaleString('en-US')}`;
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
  const topBuckets = ob.buckets.filter((b) => b.leads_count > 0 || b.won_deals_count > 0).slice(0, 4);
  const topWinner = topBuckets.find((b) => b.won_deals_count > 0) ?? topBuckets[0] ?? null;

  const highlights: string[] = [];
  if (ob.missing_fx_pairs?.length) {
    highlights.push(`Revenue comparisons withheld pending exchange rates for ${ob.missing_fx_pairs.join(', ')}.`);
  } else if (topWinner) {
    highlights.push(
      `Top origin bucket: ${topWinner.label} (${topWinner.leads_count} leads, ${topWinner.won_deals_count} won, ${fmtUsd(topWinner.revenue_per_lead_cents)}/lead).`,
    );
  }
  highlights.push(
    `Motion lane calibration: HIGH lane holds ${percent(ob.motion_lanes.high_share_pct)} of routed leads against the ${ob.motion_lanes.target_high_share_pct}% manual focus target.`,
  );
  if (input.revivalRadar && input.revivalRadar.total_revivable_deals > 0) {
    highlights.push(
      `Closed-lost revival queue: ${input.revivalRadar.total_revivable_deals} timed opportunities (${fmtUsd(input.revivalRadar.total_revivable_pipeline_cents)}) with ${input.revivalRadar.counts.ready_now} ready now.`,
    );
  }
  if (input.threadingGaps && input.threadingGaps.single_threaded_count > 0) {
    highlights.push(
      `Multi-threading risk: ${input.threadingGaps.single_threaded_count} high-value open deals are single-threaded (${fmtUsd(input.threadingGaps.at_risk_pipeline_cents)} at risk).`,
    );
  }

  const bucketBullets =
    ob.missing_fx_pairs?.length
      ? ['- Resolve missing exchange rates before ranking origin buckets.']
      : topBuckets.length > 0
      ? topBuckets.map(
          (b) =>
            `- **${b.label}** (\`${b.bucket}\`): ${b.leads_count} leads, ${b.won_deals_count}W/${b.lost_deals_count}L (${percent(roundedPercent(b.win_rate_bps))} win rate), ${fmtUsd(b.revenue_per_lead_cents)}/lead${b.avg_won_days_in_motion !== null ? `, ${b.avg_won_days_in_motion}d avg win cycle` : ''}.`,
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
          `- Require at least 2 linked contacts (Champion + Economic Buyer) on deals >= ${fmtUsd(input.threadingGaps.min_amount_cents)} before Proposal.`,
          `- Current average stakeholders per open deal: ${input.threadingGaps.avg_stakeholders_per_deal}.`,
          ...input.threadingGaps.gaps.slice(0, 3).map((g) => `- Coaching watch: ${g.summary} (${fmtUsd(g.amount_cents)}).`),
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
