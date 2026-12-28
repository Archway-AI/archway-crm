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
