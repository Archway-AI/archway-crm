export function formatCurrencyCents(cents: number, currency = 'USD'): string {
  const safe = Number.isFinite(cents) ? cents : 0;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: /^[A-Z]{3}$/.test(currency) ? currency : 'USD',
    maximumFractionDigits: safe % 100 === 0 ? 0 : 2,
  }).format(safe / 100);
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

export function formatBookingSlot(iso: string | null | undefined): { time: string; day: string } {
  if (!iso) return { time: '—', day: '' };
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { time: String(iso), day: '' };
  return {
    time: d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' }),
    day: d.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', timeZone: 'UTC' }),
  };
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const diffMin = Math.round((Date.now() - d.getTime()) / 60_000);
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
  stage_change: 'Flow receipt',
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

export function formatHumanLabel(raw: string | null | undefined, fallback = '—'): string {
  if (!raw) return fallback;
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
