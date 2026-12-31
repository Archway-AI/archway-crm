export interface DueCadence {
  id: string;
  current_step: number;
  approval_check: boolean;
}

/** Each queue gets its own limit. The extra row fetched from each queue signals whether to rotate stalls. */
export function selectCadenceBatch(due: readonly DueCadence[], limit: number) {
  const ordinary = due.filter(row => !row.approval_check);
  const pending = due.filter(row => row.approval_check);
  return {
    batch: [...ordinary.slice(0, limit), ...pending.slice(0, limit)],
    hasBacklog: (row: DueCadence) => (row.approval_check ? pending : ordinary).length > limit,
  };
}
