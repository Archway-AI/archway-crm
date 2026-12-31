// Workers have no approval warrant. Leave held steps untouched without consuming a batch slot.
// Omitted flags are automatic, and exhausted runs must still reach the completion check.
export const DUE_CADENCE_RUNS_SQL = `SELECT id FROM public.crm_cadence_runs
  WHERE status = 'active' AND (next_run_at IS NULL OR next_run_at <= now())
    AND COALESCE(steps_json -> current_step -> 'requires_approval', 'false') = 'false'
  ORDER BY next_run_at ASC NULLS FIRST, id
  LIMIT 20`;
