import { formatCurrencyCents } from './format.ts';

// Reports may return a sample of the rows counted in a time window.
export function windowTotal(values: (number | null)[], count: number): number | null {
  if (values.length !== count) return null;
  let total = 0;
  for (const value of values) {
    if (value === null || !Number.isSafeInteger(value)) return null;
    total += value;
  }
  return Number.isSafeInteger(total) ? total : null;
}

export function mixedCurrencies(rows: {currency?: string | null}[]) {
  const codes = rows.map(row => row.currency?.trim().toUpperCase()).filter(Boolean);
  return new Set(codes).size > 1;
}

export function windowAmount(values: (number | null)[], count: number, mixed: boolean) {
  if (!Number.isSafeInteger(count) || count < 0) return '— · Count unavailable';
  if (values.length !== count) return values.length < count ? `— · First ${values.length} loaded` : '— · Incomplete list';
  if (count && mixed) return 'Multiple currencies';
  const total = windowTotal(values, count);
  if (total === null) return '— · Amount unavailable';
  if (total === 0) return '0';
  return (total / 100).toLocaleString('en-US', {maximumFractionDigits: 2}) + ' · Currency unavailable';
}

export function renewalWindowAmount(rows: { arr_cents: number | null; currency?: string | null }[], count: number) {
  const values = rows.map(row => row.arr_cents);
  if (!rows.length || count !== rows.length) return windowAmount(values, count, false);
  const codes = rows.map(row => row.currency?.trim().toUpperCase() ?? '');
  if (codes.some(code => !/^[A-Z]{3}$/.test(code))) return '— · Currency unavailable';
  if (new Set(codes).size > 1) return 'Multiple currencies';
  const total = windowTotal(values, count);
  return total === null ? '— · Amount unavailable' : formatCurrencyCents(total, codes[0]);
}

/** A preview request and an unconfirmed response must never look like saved figures. */
export function snapshotNotice(result: unknown): string {
  const unconfirmed = 'Could not confirm that the figures were saved. Check the saved figures before trying again.';
  if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true) return unconfirmed;
  if ('previewMode' in result && result.previewMode === true) return 'Preview only. No figures were saved.';
  if (!('snapshotDate' in result) || !('capturedDeals' in result)) return unconfirmed;
  const { snapshotDate, capturedDeals } = result;
  if (typeof snapshotDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(snapshotDate)) return unconfirmed;
  if (typeof capturedDeals !== 'number' || !Number.isSafeInteger(capturedDeals) || capturedDeals < 0) return unconfirmed;
  return `Saved figures for ${snapshotDate} (${capturedDeals} ${capturedDeals === 1 ? 'deal' : 'deals'}).`;
}
