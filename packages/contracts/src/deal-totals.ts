/** Deal amounts are comparable only within one currency. Older rows default to USD. */
export function summarizeDealMoney(rows: readonly Record<string, unknown>[]) {
  let currency: string | undefined;
  let rawCents = 0;
  let weightedCents = 0;
  for (const row of rows) {
    const code = typeof row.currency === 'string' ? row.currency : 'USD';
    if (currency !== undefined && currency !== code) {
      return { rawCents: null, weightedCents: null, currency: null };
    }
    currency = code;
    const amount = Number(row.amount_cents ?? 0);
    rawCents += amount;
    weightedCents += row.weighted_cents === undefined
      ? Math.round((amount * Number(row.probability_bps ?? 0)) / 10_000)
      : Number(row.weighted_cents ?? 0);
  }
  return { rawCents, weightedCents, currency: currency ?? 'USD' };
}
