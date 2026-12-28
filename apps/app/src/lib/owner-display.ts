type OwnerFields = { owner_id?: unknown; owner_name?: unknown };

function assignedOwnerId(record: OwnerFields) {
  const id = String(record.owner_id ?? '').trim();
  return id === 'unassigned' ? '' : id;
}

export function ownerDisplay(record: OwnerFields): { label: string; sentence: string } {
  const id = assignedOwnerId(record);
  if (!id) return { label: 'Unassigned', sentence: '' };

  // Owner IDs identify assignments. Only an explicit owner name can identify a person in prose.
  const name = typeof record.owner_name === 'string' ? record.owner_name.trim() : '';
  if (!name || name.toLowerCase() === id.toLowerCase()
    || /^(?:unassigned|assigned owner|unknown owner|owner (?:name )?unavailable|you)$/i.test(name)) {
    return { label: 'Assigned owner', sentence: '' };
  }
  return { label: name, sentence: ` Owned by ${name}.` };
}

export type OwnerEdit = { mode: 'keep' } | { mode: 'clear' } | { mode: 'replace'; id: string };

export function ownerChoices(record: OwnerFields) {
  const { label } = ownerDisplay(record);
  const assigned = Boolean(assignedOwnerId(record));
  return [
    { value: 'keep', label },
    { value: 'replace', label: assigned ? 'Change owner' : 'Assign owner' },
    ...(assigned ? [{ value: 'clear', label: 'Unassign' }] : []),
  ];
}

// An unrelated edit must not restore the assignment from when the dialog opened.
export function ownerPatch(edit: OwnerEdit): { owner_id?: string | null } {
  if (edit.mode === 'keep') return {};
  if (edit.mode === 'clear') return { owner_id: null };
  const id = edit.id.trim();
  if (!id) throw new Error('Enter a new owner ID.');
  return { owner_id: id };
}
