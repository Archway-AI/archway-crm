export interface CalendarEvidence {
  owner_id: string;
  provider: string;
  unbound: boolean;
  status: string;
}

// Changing email adds a row. Saving hours preserves a binding and revocation
// retains the row, so every calendar for this host must be safe to ignore.
export function workingHoursOnly(
  hostOwnerId: string | null,
  history: CalendarEvidence[] | undefined,
  active: Pick<CalendarEvidence, 'owner_id' | 'provider'> | null,
  observedProvider: string | null | undefined,
): boolean {
  if (!hostOwnerId?.trim() || !Array.isArray(history)) return false;
  if (history.length === 0) return active === null && observedProvider === null;
  if (active?.owner_id !== hostOwnerId || active.provider !== observedProvider) return false;
  return history.some(row => row.provider === active.provider) && history.every(row =>
    row.owner_id === hostOwnerId && row.status === 'active' && row.unbound === true &&
    ['local', 'google_calendar', 'm365_calendar', 'caldav'].includes(row.provider)
  );
}
