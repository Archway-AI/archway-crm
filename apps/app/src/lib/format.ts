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

export function recordDisplayTitle(slug: string, row: Record<string, unknown>): string {
  if (slug === 'deal') return String(row.title ?? 'Untitled Deal');
  if (slug === 'company') return String(row.name ?? 'Untitled Company');
  if (slug === 'person') {
    const full = `${String(row.first_name ?? '')} ${String(row.last_name ?? '')}`.trim();
    return full || String(row.primary_email_norm ?? 'Unnamed Person');
  }
  return String(row.display_name ?? row.name ?? row.title ?? `${slug} record`);
}
