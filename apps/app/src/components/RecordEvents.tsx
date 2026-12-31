import { Disclosure } from '@archwayai/ui/ui';
import { DataTable } from '@archwayai/ui/ui';
import { ArrowRightLeft, Mail, Notebook, Phone, FileText } from 'lucide-react';
import { formatCurrencyCents, formatHumanLabel, formatRelativeTime, formatShortDate, stageRule } from '@/lib/format';

function eventTime(value: unknown) {
  return formatRelativeTime(typeof value === 'string' ? value : null);
}

type Entry = Record<string, unknown>;

export function actorLabel(entry: Entry) {
  const kind = String(entry.actor_kind ?? '');
  const id = String(entry.actor_id ?? '').trim();
  const display = typeof entry.actor_name === 'string' ? entry.actor_name.trim() : '';
  const name = display && display.toLowerCase() !== id.toLowerCase() ? display : '';
  if (kind === 'assistant' || (kind === 'agent' && !name)) return 'Assistant';
  if (kind === 'flow' && !name) return 'Automation';
  const role = kind === 'person' || kind === 'user' ? 'Person' : formatHumanLabel(kind, 'Unknown');
  return role + ' · ' + (name || 'Name unavailable');
}

function valueLabel(key: string, value: unknown, currency: string): string {
  if (value == null || value === '') return 'Not set';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (key.endsWith('_cents') && typeof value === 'number') return formatCurrencyCents(value, currency);
  if (key.endsWith('_bps') && typeof value === 'number') return value / 100 + '%';
  if (typeof value === 'object') return Object.entries(value).map(([k,v]) => formatHumanLabel(k) + ' · ' + valueLabel(k,v,currency)).join(', ') || 'Empty';
  if (/_(date|at)$/.test(key)) return formatShortDate(String(value));
  return key.endsWith('_slug') ? formatHumanLabel(String(value)) : String(value);
}

export function Changes({history, currency, activities}: {history: Entry[]; currency: string; activities?: Entry[]}) {
  const receipts = activities?.filter(row => row.ledger_receipt_id) ?? [];
  const rows = history.flatMap(event => {
    const fields = Object.entries((event.field_changes_json ?? {}) as Entry);
    return fields.length ? fields.map(([field, change]) => {
      const pair = change && typeof change === 'object' && 'after' in change ? change as Entry : null;
      return {
        event, field,
        label: formatHumanLabel(field.replace(/_(slug|cents|bps)$/, '')),
        before: pair && 'before' in pair ? valueLabel(field,pair.before,currency) : 'Not recorded',
        after: valueLabel(field,pair ? pair.after : change,currency),
      };
    }) : [{event, field:'', label:formatHumanLabel(String(event.action).replaceAll('.', ' ')), before:'Not recorded', after:'Not recorded'}];
  });
  return <section className="crm-list-controls" aria-label="Changes">
    <DataTable label="Changes" compactColumns={['change','before','after','when']} rows={rows} rowId={row => `${String(row.event.id)}:${row.field}`}
      rowLabel={row => `Details for ${row.label}`}
      columns={[
        {id:'change', width:'40%', label:'Change', phone:'primary', cell:row => row.label},
        {id:'before', label:'Before', phone:'extra', cell:row => row.before},
        {id:'after', label:'After', phone:'extra', cell:row => row.after},
        {id:'by', label:'By', phone:'extra', cell:row => actorLabel(row.event).replace(/^Person · /, '')},
        {id:'when', label:'When', phone:'state', align:'right', cell:row => eventTime(row.event.occurred_at)},
      ]}
    />
    {rows.length > 0 && <span className="crm-help">Every change is kept and cannot be edited.</span>}
    {(history.length > 0 || receipts.length > 0) && <Disclosure className="crm-receipt" summary="For developers">
      <pre>{JSON.stringify({history, receipts}, null, 2)}</pre>
    </Disclosure>}
  </section>;
}

export function recordActivitySummary(summary: unknown) {
  return stageRule(String(summary ?? ''))
    .replace(/ via Lane \d+ Resend$/, ' by email')
    .replace(/^Routed inbound lead \(wholesale_form\) to (.+) via existing_account_owner$/, (_, owner) =>
      'Wholesale inquiry assigned to ' + formatHumanLabel(owner) + ', the account owner')
    .replace('existing_account_owner', 'the existing account owner')
    .replace('wholesale_form', 'wholesale form')
    .replace(/Quote v(\d+)/, 'Quote $1')
    .replace(/^Stage requirements met \((.+)\) — moved to (.+)$/, 'Moved to $2 · $1')
    .replace(' — ', ' - ');
}

function ActivityIcon({kind}: {kind: unknown}) {
  const Icon = kind === 'email' ? Mail : kind === 'call' ? Phone :
    kind === 'stage_change' ? ArrowRightLeft : kind === 'quote_sent' ? FileText : Notebook;
  return <span className="crm-event-icon"><Icon size={15} aria-hidden="true" /></span>;
}

export function RecordHistory({activities, compact}: {activities: Entry[]; compact?:boolean}) {

  if (compact) return <DataTable label="History" rows={activities} rowId={row => String(row.id)}
    columns={[
      {id:'kind', label:'What happened', phone:'primary', cell:row => <>
        <div className="crm-history-item"><ActivityIcon kind={row.kind}/><div>{formatHumanLabel(String(row.kind ?? 'note'))}
        <div className="crm-muted">{[recordActivitySummary(row.summary), actorLabel(row).replace(/^Person · /, '')].filter(Boolean).join(' · ')}</div></div></div>
        {row.body_text ? <Disclosure summary="Read message">{String(row.body_text)}</Disclosure> : row.kind === 'email' ? 'Email body hidden' : null}
      </>},
      {id:'when', label:'When', width:'20%', phone:'value', align:'right', cell:row => eventTime(row.occurred_at)},
    ]}/>;
  return <DataTable label="History" compactColumns={['kind','summary','actor','when']} rows={activities} rowId={row => String(row.id)}
    columns={[
      {id:'kind', label:'What happened', phone:'primary', cell:row => {
        return <span className="crm-history-item"><ActivityIcon kind={row.kind}/>{formatHumanLabel(String(row.kind ?? 'note'))}</span>;
      }},
      {id:'summary', label:'Detail', width:'41%', phone:'secondary', cell:row => <>
        <span className="crm-muted">{recordActivitySummary(row.summary)}</span>
        {row.body_text ? <Disclosure summary="Read message">{String(row.body_text)}</Disclosure> : row.kind === 'email' ? ' · Email body hidden' : null}

      </>},
      {id:'actor', label:'Person', width:'16%', phone:'state', cell:row => actorLabel(row).replace(/^Person · /, '')},
      {id:'when', label:'When', width:'11%', phone:'value', align:'right', cell:row => eventTime(row.occurred_at)},
    ]}/>;
}
