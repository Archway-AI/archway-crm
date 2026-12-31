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

type SourceAmount = { currency: string; amount_cents: number };
const supportedCurrencies = new Set(Intl.supportedValuesOf?.('currency'));

export function sourceAmount(cents: number, currency?: string | null, divisor = 1) {
  if (!currency || !supportedCurrencies.has(currency) || !Number.isSafeInteger(cents) || cents <= 0 ||
      !Number.isSafeInteger(divisor) || divisor <= 0) return '—';
  // Round once to the nearest CRM hundredth, including at the safe integer limit.
  const rounded = (BigInt(cents) + BigInt(Math.floor(divisor / 2))) / BigInt(divisor);
  return currency + ' ' + (rounded / 100n).toLocaleString('en-US') + '.' + String(rounded % 100n).padStart(2, '0');
}

export function sourceAmounts(row: {
  won_deals_count: number;
  won_amounts_by_currency?: SourceAmount[] | null;
}, divisor = 1): string[] {
  if (!Number.isSafeInteger(divisor) || divisor <= 0) return ['—'];
  const { won_deals_count: wins, won_amounts_by_currency: amounts } = row;
  if (wins === 0 && !amounts?.length) return ['0'];
  if (!Number.isSafeInteger(wins) || !Array.isArray(amounts) || !amounts.length || amounts.length > wins ||
      new Set(amounts.map(item => item?.currency)).size !== amounts.length) return ['—'];
  const labels = amounts.map(item => sourceAmount(item?.amount_cents, item?.currency, divisor));
  return labels.includes('—') ? ['—'] : labels;
}
