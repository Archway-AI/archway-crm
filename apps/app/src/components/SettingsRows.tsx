import { DataTable } from '@archwayai/ui/ui';

export function SettingsName({ name }: { name: string }) {
  return <span className="crm-settings-name" title={name} tabIndex={0}>{name}</span>;
}

export function SettingsLoading({ label }: { label: string }) {
  return <DataTable<string> label={label.toLowerCase()} state="loading" loadingRows={5}
    rows={[]} rowId={row => row} columns={[
      { id: 'name', label, phone: 'primary', cell: row => row },
      { id: 'details', label: '', phone: 'secondary', cell: row => row },
      { id: 'state', label: '', phone: 'value', cell: row => row },
    ]} />;
}
