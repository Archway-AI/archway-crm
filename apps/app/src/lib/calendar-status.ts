export function calendarStatus(row: {
  provider: string;
  status?: string;
  connect_binding_ref?: string | null;
}) {
  if (row.status === 'revoked') return 'Disconnected';
  if (row.status === 'paused') return 'Paused';
  if (row.status !== 'active') return 'Connection not verified';
  if (row.provider === 'local') return row.connect_binding_ref ? 'Check calendar connection' : 'Local availability';
  if (row.connect_binding_ref === null) return 'Not connected';
  return row.connect_binding_ref ? 'Account configured' : 'Connection not verified';
}
