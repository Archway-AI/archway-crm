export function formatCurrencyCents(cents: number, currency = 'USD', showCents = false): string {
  if (!Number.isFinite(cents)) return 'No amount';
  const safe = cents;
  currency = (currency ?? '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return (safe / 100).toLocaleString('en-US', {maximumFractionDigits:2}) + ' (currency not set)';
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: showCents ? 2 : undefined,
    maximumFractionDigits: !showCents && safe % 100 === 0 ? 0 : 2,
  }).format(safe / 100);
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: d.getUTCFullYear() === new Date().getUTCFullYear() ? undefined : 'numeric', timeZone: 'UTC' });
}

export function formatBookingSlot(iso: string | null | undefined): { time: string; day: string } {
  if (!iso) return { time: '-', day: '' };
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { time: String(iso), day: '' };
  return {
    time: d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' }),
    day: d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }) + ' ' + formatShortDate(iso),
  };
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const diffMin = Math.round((Date.now() - d.getTime()) / 60_000);
  if (d.getUTCFullYear() !== new Date().getUTCFullYear()) return formatShortDate(iso);
  if (Math.abs(diffMin) < 1) return 'just now';
  if (diffMin > 0 && diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr > 0 && diffHr < 48) return `${diffHr}h ago`;
  const diffDays = Math.round(diffHr / 24);
  if (diffDays > 0 && diffDays < 30) return `${diffDays}d ago`;
  return formatShortDate(iso);
}

const KNOWN_LABELS: Record<string, string> = {
  qualification: 'Qualification',
  sample_review: 'Sample Review',
  proposal: 'Proposal',
  negotiation: 'Negotiation',
  closed_won: 'Closed Won',
  closed_lost: 'Closed Lost',
  pending_approval: 'Pending approval',
  superseded: 'Superseded',
  draft: 'Draft',
  sent: 'Issued',
  accepted: 'Accepted',
  declined: 'Declined',
  stage_change: 'Stage changed',
  quote_sent: 'Quote sent',
  commerce_order: 'Commerce order',
  helpdesk_ticket: 'Helpdesk ticket',
  email: 'Email',
  call: 'Call',
  meeting: 'Meeting',
  note: 'Note',
  champion: 'Champion',
  economic_buyer: 'Economic buyer',
  technical_evaluator: 'Technical evaluator',
  legal_reviewer: 'Legal reviewer',
  blocker: 'Blocker',
  granted: 'Consent granted',
  revoked: 'Consent revoked',
  unknown: 'Unknown',
};

export function formatHumanLabel(raw: string | null | undefined, fallback = '-'): string {
  if (!raw) return fallback;
  if (raw.includes('@')) return raw;
  const key = raw.trim().toLowerCase();
  if (KNOWN_LABELS[key]) return KNOWN_LABELS[key]!;
  return key
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function recordDisplayTitle(slug: string, row: Record<string, unknown>): string {
  if (slug === 'deal') return String(row.title ?? 'Untitled Deal');
  if (slug === 'company') return String(row.name ?? 'Untitled Company');
  if (slug === 'person') {
    const full = `${String(row.first_name ?? '')} ${String(row.last_name ?? '')}`.trim();
    return full || String(row.primary_email_norm ?? 'Unnamed Person');
  }
  return String(row.display_name ?? row.name ?? row.title ?? `${slug} record`);
}

export function recordOwnerLabel(id: unknown, name: unknown): string {
  if (typeof name === 'string' && name.trim()) return name;
  if (typeof id !== 'string' || !id.trim()) return 'Unassigned';
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return 'Name unavailable';
  return formatHumanLabel(id);
}

export function formatWorkDate(value: unknown): string {
  if (typeof value !== 'string' || !value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Date unavailable';
  const today = new Date().toISOString().slice(0, 10);
  const day = date.toISOString().slice(0, 10);
  if (day === today) return 'Today';
  const yesterday = new Date(today + 'T00:00Z');
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  if (day === yesterday.toISOString().slice(0, 10)) return 'Yesterday';
  return formatShortDate(value);
}

export function quarterLabel(value: string) {
  const match = /^(\d{4})-Q([1-4])$/.exec(value);
  if (!match) return value;
  const ranges = ['January to March', 'April to June', 'July to September', 'October to December'];
  return ranges[Number(match[2]) - 1] + ' ' + match[1];
}

export function stageAge(deal: Record<string, unknown>, stage: string, limit: unknown, display: 'excess' | 'limit' = 'excess') {
  if (deal.days_in_stage == null) return '-';
  const days = Math.floor(Number(deal.days_in_stage));
  const age = `${days} ${days === 1 ? 'day' : 'days'}` + (stage ? ` in ${stage}` : '');
  const over = days - Number(limit);
  const reached = deal.is_rotting ?? (deal.status !== 'won' && deal.status !== 'lost' && Number(limit) > 0 && over >= 0);
  if (!reached) return age;
  if (!limit || over < 0) return age + ', overdue';
  if (display === 'limit') return age + ', limit ' + limit;
  return age + (over === 0 ? ', at the limit' : `, ${over} ${over === 1 ? 'day' : 'days'} over the limit`);
}

function roundedShare(percent: number) {
  return (percent < 100 ? Math.min(percent, 99.9) : percent).toFixed(1);
}

export function percentFromBps(bps: number) {
  return Number(roundedShare(bps / 100));
}

export function targetShare(row: { closed_won_cents: number; commit_cents: number; quota_cents: number }) {
  return row.quota_cents > 0
    ? roundedShare((Number(row.closed_won_cents) + Number(row.commit_cents)) * 100 / row.quota_cents) + '%'
    : 'No target set';
}

export function pipelineSum(deals: Record<string, unknown>[], field: 'amount_cents' | 'weighted_cents') {
  return pipelineAmounts(deals, field).join(' · ') || '-';
}

export function pipelineAmounts(deals: Record<string, unknown>[], field: 'amount_cents' | 'weighted_cents', showCode = false) {
  const totals = new Map<string, number>();
  let excluded = 0;
  for (const deal of deals) {
    const currency = String(deal.currency ?? '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency) || !knownCents(deal.amount_cents) || !knownCents(deal[field])) {
      excluded++;
      continue;
    }
    totals.set(currency, (totals.get(currency) ?? 0) + Number(deal[field]));
  }
  const parts = Array.from(totals, ([currency, amount]) =>
    formatCurrencyCents(amount, currency) + (showCode ? ' ' + currency : ''));
  if (excluded) parts.push(excluded + ' excluded');
  return parts;
}

export function knownCents(value: unknown) {
  return (typeof value === 'number' || (typeof value === 'string' && !!value.trim())) &&
    Number.isSafeInteger(Number(value));
}

export function stageRule(text: string) {
  return text.replace(/^.+ stage requires deal amount >= /i, 'Deal amount must be at least ')
    .replaceAll('>=', 'at least').replaceAll('<=', 'at most');
}
