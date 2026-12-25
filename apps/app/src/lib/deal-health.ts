export type DealHealthBand = 'healthy' | 'watch' | 'at_risk';

export interface DealHealthDimension {
  key: 'velocity' | 'threading' | 'hygiene' | 'momentum';
  label: string;
  status: 'good' | 'warn' | 'risk';
  detail: string;
}

export interface DealHealthAssessment {
  score: number;
  band: DealHealthBand;
  label: string;
  topCue: string;
  dimensions: DealHealthDimension[];
  recommendations: string[];
  agentPrompt: string;
}

export interface DealHealthInput {
  title?: string;
  stageSlug?: string;
  status?: string;
  amountCents?: number;
  closeDate?: string | null;
  daysInStage?: number;
  rottingDays?: number;
  isRotting?: boolean;
  committeeCount?: number;
  recentActivityCount?: number;
  latestActivityAt?: string | null;
  quotesCount?: number;
  acceptedQuoteCount?: number;
  intentMemoryCount?: number;
  openTasksCount?: number;
  nowIso?: string;
}

function daysBetweenIso(earlierIso: string, laterIso: string): number | null {
  const a = Date.parse(earlierIso);
  const b = Date.parse(laterIso);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.floor((b - a) / 86_400_000);
}

/**
 * Computes a deterministic 0-100 Deal Health & Coaching assessment across four
 * revenue operations dimensions: Velocity SLA, Multi-Threading, Close Hygiene, and Buyer Momentum.
 */
export function computeDealHealthScore(input: DealHealthInput): DealHealthAssessment {
  const status = String(input.status ?? 'open').toLowerCase();
  const stageSlug = String(input.stageSlug ?? '').toLowerCase();
  const title = input.title?.trim() || 'this deal';

  if (status === 'won' || stageSlug === 'closed_won') {
    return {
      score: 100,
      band: 'healthy',
      label: 'Closed Won',
      topCue: 'Deal won. Verify onboarding kickoff and handoff tasks.',
      dimensions: [
        { key: 'velocity', label: 'Velocity SLA', status: 'good', detail: 'Closed won' },
        { key: 'threading', label: 'Multi-Threading', status: 'good', detail: `${input.committeeCount ?? 1} stakeholders` },
        { key: 'hygiene', label: 'Close Hygiene', status: 'good', detail: 'Contract closed' },
        { key: 'momentum', label: 'Buyer Momentum', status: 'good', detail: 'Ready for onboarding' },
      ],
      recommendations: ['Confirm onboarding kickoff milestone and handoff notes with customer success.'],
      agentPrompt: `Draft a crisp onboarding handoff brief and kickoff email for ${title}.`,
    };
  }

  if (status === 'lost' || stageSlug === 'closed_lost') {
    return {
      score: 10,
      band: 'at_risk',
      label: 'Closed Lost',
      topCue: 'Closed lost. Capture loss reason for institutional memory.',
      dimensions: [
        { key: 'velocity', label: 'Velocity SLA', status: 'risk', detail: 'Closed lost' },
        { key: 'threading', label: 'Multi-Threading', status: 'warn', detail: `${input.committeeCount ?? 0} stakeholders` },
        { key: 'hygiene', label: 'Close Hygiene', status: 'warn', detail: 'Record archived' },
        { key: 'momentum', label: 'Buyer Momentum', status: 'risk', detail: 'Re-engage later' },
      ],
      recommendations: ['Log primary loss reason and competitor notes so agents can time a future revival.'],
      agentPrompt: `Summarize why ${title} was lost and suggest a 90-day re-engagement angle.`,
    };
  }

  const nowIso = input.nowIso ?? new Date().toISOString();
  let score = 68;
  const recommendations: string[] = [];

  // 1. Stage Velocity & Rotting SLA
  const daysInStage = Math.max(0, Number(input.daysInStage ?? 0));
  const rottingDays = Math.max(1, Number(input.rottingDays ?? 14));
  const isRotting = Boolean(input.isRotting || daysInStage >= rottingDays);
  let velocityDim: DealHealthDimension;
  if (isRotting) {
    score -= 22;
    velocityDim = {
      key: 'velocity',
      label: 'Velocity SLA',
      status: 'risk',
      detail: `${daysInStage}d in stage (SLA ${rottingDays}d)`,
    };
    recommendations.push(`Stalled ${daysInStage} days in stage. Send a concise value-first nudge or propose a 15-minute alignment call.`);
  } else if (daysInStage >= Math.round(rottingDays * 0.7)) {
    score -= 8;
    velocityDim = {
      key: 'velocity',
      label: 'Velocity SLA',
      status: 'warn',
      detail: `${daysInStage}d / ${rottingDays}d SLA`,
    };
    recommendations.push(`Approaching stage SLA (${daysInStage} of ${rottingDays} days). Confirm next buyer milestone.`);
  } else {
    score += 10;
    velocityDim = {
      key: 'velocity',
      label: 'Velocity SLA',
      status: 'good',
      detail: `${daysInStage}d in stage (inside ${rottingDays}d SLA)`,
    };
  }

  // 2. Multi-Threading / Buying Committee
  const committee = Math.max(0, Number(input.committeeCount ?? 0));
  let threadingDim: DealHealthDimension;
  if (committee >= 2) {
    score += 12;
    threadingDim = {
      key: 'threading',
      label: 'Multi-Threading',
      status: 'good',
      detail: `${committee} stakeholders linked`,
    };
  } else if (committee === 1) {
    score -= 8;
    threadingDim = {
      key: 'threading',
      label: 'Multi-Threading',
      status: 'warn',
      detail: 'Single-threaded (1 contact)',
    };
    recommendations.push('Deal is single-threaded. Ask your champion to loop in an economic buyer or technical evaluator.');
  } else {
    score -= 16;
    threadingDim = {
      key: 'threading',
      label: 'Multi-Threading',
      status: 'risk',
      detail: 'No stakeholders linked',
    };
    recommendations.push('Link at least two buying committee contacts (Champion + Economic Buyer) to reduce slip risk.');
  }

  // 3. Deal Hygiene (Amount + Close Date)
  const hasAmount = Number(input.amountCents ?? 0) > 0;
  const closeDateStr = input.closeDate ? String(input.closeDate).slice(0, 10) : '';
  const todayStr = nowIso.slice(0, 10);
  const closePastDue = Boolean(closeDateStr && closeDateStr < todayStr);
  let hygieneDim: DealHealthDimension;
  if (!hasAmount || !closeDateStr) {
    score -= 12;
    const missing = [!hasAmount ? 'amount' : null, !closeDateStr ? 'close date' : null].filter(Boolean).join(' & ');
    hygieneDim = {
      key: 'hygiene',
      label: 'Close Hygiene',
      status: 'warn',
      detail: `Missing ${missing}`,
    };
    recommendations.push(`Confirm target ${missing} with the buyer so forecast weighting stays accurate.`);
  } else if (closePastDue) {
    score -= 14;
    hygieneDim = {
      key: 'hygiene',
      label: 'Close Hygiene',
      status: 'risk',
      detail: `Close date passed (${closeDateStr})`,
    };
    recommendations.push(`Target close date (${closeDateStr}) has passed. Re-verify timeline and update close date.`);
  } else {
    score += 8;
    hygieneDim = {
      key: 'hygiene',
      label: 'Close Hygiene',
      status: 'good',
      detail: `Target close ${closeDateStr}`,
    };
  }

  // 4. Buyer Engagement & Intent Momentum
  const latestDaysAgo = input.latestActivityAt ? daysBetweenIso(input.latestActivityAt, nowIso) : null;
  const intentCount = Math.max(0, Number(input.intentMemoryCount ?? 0));
  const quotesCount = Math.max(0, Number(input.quotesCount ?? 0));
  const activityCount = Math.max(0, Number(input.recentActivityCount ?? 0));
  let momentumDim: DealHealthDimension;

  if (intentCount > 0 || (latestDaysAgo !== null && latestDaysAgo <= 5) || quotesCount > 0) {
    score += 10;
    const detailBits = [
      intentCount > 0 ? `${intentCount} intent ${intentCount === 1 ? 'signal' : 'signals'}` : null,
      quotesCount > 0 ? `${quotesCount} ${quotesCount === 1 ? 'quote' : 'quotes'}` : null,
      latestDaysAgo !== null ? `active ${latestDaysAgo}d ago` : null,
    ].filter(Boolean);
    momentumDim = {
      key: 'momentum',
      label: 'Buyer Momentum',
      status: 'good',
      detail: detailBits.join(' · ') || 'Active engagement',
    };
  } else if (activityCount === 0 || (latestDaysAgo !== null && latestDaysAgo >= 14)) {
    score -= 12;
    momentumDim = {
      key: 'momentum',
      label: 'Buyer Momentum',
      status: 'risk',
      detail: latestDaysAgo !== null ? `Quiet ${latestDaysAgo}d` : 'No logged touchpoints',
    };
    recommendations.push('No recent buyer touchpoints logged. Share a tailored Mutual Action Plan or Deal Room quote to re-engage.');
  } else {
    momentumDim = {
      key: 'momentum',
      label: 'Buyer Momentum',
      status: 'warn',
      detail: latestDaysAgo !== null ? `Last touch ${latestDaysAgo}d ago` : `${activityCount} activities`,
    };
  }

  score = Math.max(5, Math.min(99, score));
  const band: DealHealthBand = score >= 75 ? 'healthy' : score >= 50 ? 'watch' : 'at_risk';
  const label = band === 'healthy' ? 'Healthy' : band === 'watch' ? 'Needs Attention' : 'At Risk';

  if (recommendations.length === 0) {
    recommendations.push('Deal momentum looks strong. Prepare Mutual Action Plan next steps and lock in executive sign-off.');
  }

  const topCue = recommendations[0]!;
  const agentPrompt = `Review deal health for "${title}" (score ${score}/100, ${label}). Top risk: ${topCue} Draft the highest-leverage next buyer message and concrete Mutual Action Plan step.`;

  return {
    score,
    band,
    label,
    topCue,
    dimensions: [velocityDim, threadingDim, hygieneDim, momentumDim],
    recommendations: recommendations.slice(0, 3),
    agentPrompt,
  };
}
