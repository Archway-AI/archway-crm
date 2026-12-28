// Polling metadata is internal to the scheduler, including on RETURNING * rows.
export function publicCadenceRun(row: Record<string, unknown>): Record<string, unknown> {
  const { scheduler_polled_at: _polledAt, ...run } = row;
  return run;
}
