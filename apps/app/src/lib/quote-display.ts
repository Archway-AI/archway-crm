import { formatCurrencyCents } from './format';

const currencies = new Intl.DisplayNames('en', { type: 'currency', fallback: 'none' });

export function quoteCurrencyCode(value: unknown): string {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return /^[A-Z]{3}$/.test(code) && code !== 'XXX' && code !== 'XTS' && currencies.of(code) ? code : '';
}

// Saved quotes may lack a currency. Never label their amounts with the new-draft default.
export function formatQuoteCents(value: unknown, currency: unknown): string {
  const cents = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof cents === 'number' && Number.isSafeInteger(cents)
    ? formatCurrencyCents(cents, quoteCurrencyCode(currency))
    : 'Amount unavailable';
}
