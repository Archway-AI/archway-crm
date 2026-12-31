export function getCurrentQuarter(now: Date = new Date()): string {
  const year = now.getUTCFullYear();
  const quarter = Math.floor(now.getUTCMonth() / 3) + 1;
  return `${year}-Q${quarter}`;
}

export function parseQuarter(quarter: string): { year: number; quarter: number } | null {
  const match = /^(\d{4})-Q([1-4])$/.exec(quarter.trim());
  if (!match) return null;
  return { year: Number(match[1]), quarter: Number(match[2]) };
}

export function shiftQuarter(quarter: string, deltaQuarters: number): string {
  const parsed = parseQuarter(quarter) ?? parseQuarter(getCurrentQuarter())!;
  const zeroBased = parsed.year * 4 + (parsed.quarter - 1) + deltaQuarters;
  const year = Math.floor(zeroBased / 4);
  const q = ((zeroBased % 4) + 4) % 4 + 1;
  return `${year}-Q${q}`;
}

export function getSurroundingQuarters(
  centerQuarter: string = getCurrentQuarter(),
  before = 4,
  after = 4,
): string[] {
  const quarters: string[] = [];
  for (let offset = -before; offset <= after; offset += 1) {
    quarters.push(shiftQuarter(centerQuarter, offset));
  }
  return quarters;
}

export function ensureQuarterInOptions(quarters: readonly string[], selected?: string | null): string[] {
  const trimmed = selected?.trim();
  if (!trimmed || quarters.includes(trimmed)) return [...quarters];
  return [...quarters, trimmed].sort((a, b) => a.localeCompare(b));
}
