export type RollupTone = 'emerald' | 'amber' | 'rose' | 'slate';

export interface RenewalWindowBadge {
  label: string;
  tone: RollupTone;
  daysUntil: number;
}

export interface DirectorySummaryRollup {
  count: number;
  openCount: number;
  customerCount: number;
  totalAmountCents: number;
  avgAmountCents: number;
  weightedPipelineCents: number;
  totalArrCents: number;
  totalImpliedMrrCents: number;
}

const INLINE_TAB_ORDER: Readonly<Record<string, readonly string[]>> = {
  deal: ['amount_cents', 'close_date', 'stage_slug', 'owner_id'],
  company: ['domain_norm', 'industry', 'arr_cents', 'lifecycle_stage', 'owner_id'],
  person: ['title', 'owner_id'],
};

export function computeDealWeightedCents(row: Record<string, unknown>): number {
  const status = String(row.status ?? 'open').toLowerCase();
  const amount = Math.max(0, Number(row.amount_cents ?? 0) || 0);
  if (status === 'won') return amount;
  if (status === 'lost') return 0;
  const prob = Number(row.probability_bps ?? 2500);
  const clampedProb = Number.isFinite(prob) ? Math.max(0, Math.min(10000, prob)) : 2500;
  return Math.round((amount * clampedProb) / 10000);
}

export function computeCompanyImpliedMrrCents(row: Record<string, unknown>): number {
  const arr = Math.max(0, Number(row.arr_cents ?? 0) || 0);
  return Math.round(arr / 12);
}

export function computeCompanyRenewalBadge(
  row: Record<string, unknown>,
  nowIso?: string,
): RenewalWindowBadge | null {
  const cf = (row.custom_fields ?? row.values_json ?? {}) as Record<string, unknown>;
  const raw = cf.renewal_date ?? cf.contract_renewal_date ?? cf.next_renewal_date;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const datePart = /^\d{4}-\d{2}-\d{2}/.test(raw.trim()) ? raw.trim().slice(0, 10) : raw.trim();
  const target = new Date(datePart.length === 10 ? `${datePart}T00:00:00Z` : datePart);
  if (Number.isNaN(target.getTime())) return null;
  const now = nowIso ? new Date(nowIso) : new Date();
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const daysUntil = Math.round((target.getTime() - todayUtc.getTime()) / 86_400_000);
  if (daysUntil < 0) {
    return { label: `Overdue ${Math.abs(daysUntil)}d`, tone: 'rose', daysUntil };
  }
  if (daysUntil <= 30) {
    return { label: `In ${daysUntil}d`, tone: 'amber', daysUntil };
  }
  if (daysUntil <= 90) {
    return { label: `In ${daysUntil}d`, tone: 'emerald', daysUntil };
  }
  return { label: datePart, tone: 'slate', daysUntil };
}

export function computeDirectorySummary(
  slug: string,
  rows: ReadonlyArray<Record<string, unknown>>,
): DirectorySummaryRollup {
  let openCount = 0;
  let customerCount = 0;
  let totalAmountCents = 0;
  let weightedPipelineCents = 0;
  let totalArrCents = 0;

  for (const row of rows) {
    if (slug === 'deal') {
      const amount = Math.max(0, Number(row.amount_cents ?? 0) || 0);
      totalAmountCents += amount;
      weightedPipelineCents += computeDealWeightedCents(row);
      if (String(row.status ?? 'open').toLowerCase() === 'open') {
        openCount += 1;
      }
    } else if (slug === 'company') {
      const arr = Math.max(0, Number(row.arr_cents ?? 0) || 0);
      totalArrCents += arr;
      if (String(row.lifecycle_stage ?? '').toLowerCase() === 'customer') {
        customerCount += 1;
      }
    }
  }

  return {
    count: rows.length,
    openCount,
    customerCount,
    totalAmountCents,
    avgAmountCents: rows.length > 0 ? Math.round(totalAmountCents / rows.length) : 0,
    weightedPipelineCents,
    totalArrCents,
    totalImpliedMrrCents: Math.round(totalArrCents / 12),
  };
}

export function nextInlineEditableField(
  slug: string,
  currentField: string,
  direction: 1 | -1,
): string | null {
  if (!Object.hasOwn(INLINE_TAB_ORDER, slug)) return null;
  const fields = INLINE_TAB_ORDER[slug]!;
  const idx = fields.indexOf(currentField);
  if (idx < 0) return null;
  const nextIdx = idx + direction;
  if (nextIdx < 0 || nextIdx >= fields.length) return null;
  return fields[nextIdx] ?? null;
}

export function summariesByCurrency(slug: string, rows: readonly Record<string, unknown>[]) {
  const groups = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const currency = String(row.currency ?? '').trim().toUpperCase();
    if (slug === 'deal' && (!/^[A-Z]{3}$/.test(currency) || !String(row.amount_cents ?? '').trim() ||
      !Number.isSafeInteger(Number(row.amount_cents)))) continue;
    const group = groups.get(currency) ?? [];
    group.push(row);
    groups.set(currency, group);
  }
  return Array.from(groups, ([currency, group]) => ({currency, ...computeDirectorySummary(slug, group)}));
}
