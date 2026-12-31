export function percent(value: number | null): string {
  return value == null ? 'Unavailable' : value + '%';
}

export function rateBps(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function roundedPercent(bps: number | null): number | null {
  return bps == null ? null : Math.round(bps / 100);
}
