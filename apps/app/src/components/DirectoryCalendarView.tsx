'use client';

import { summariesByCurrency } from '@/lib/directory-rollups';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { Button, Popover, PopoverContent, PopoverTrigger } from '@archwayai/ui/ui';
import { readRecordField } from '@/lib/directory-filter-ast';
import { formatCurrencyCents, formatHumanLabel, recordDisplayTitle } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

type Tone = 'neutral' | 'info' | 'brand' | 'ok' | 'warn' | 'danger';

export interface CalendarDateField {
  key: string;
  label: string;
}

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const DAY_MS = 86_400_000;
const MAX_CHIPS_PER_DAY = 3;

const STATE_FIELDS: Record<string, string[]> = {
  deal: ['status', 'stage_slug'],
  company: ['lifecycle_stage'],
  person: ['consent_state'],
};

const TONE_BY_STATE: Record<string, Tone> = {
  won: 'ok',
  closed_won: 'ok',
  customer: 'ok',
  granted: 'ok',
  lost: 'danger',
  closed_lost: 'danger',
  churned: 'danger',
  withdrawn: 'danger',
  negotiation: 'warn',
  proposal: 'brand',
  discovery: 'info',
  sample_review: 'info',
  partner: 'info',
};

function toDayKey(value: unknown): string | null {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
}

function localToday(): { year: number; month: number; key: string } {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  return { year, month, key: new Date(Date.UTC(year, month, now.getDate())).toISOString().slice(0, 10) };
}

/** Whole Monday-first weeks covering the month, as YYYY-MM-DD keys. */
function buildMonthGrid(year: number, month: number): string[] {
  const first = Date.UTC(year, month, 1);
  const leading = (new Date(first).getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Array.from({ length: Math.ceil((leading + daysInMonth) / 7) * 7 }, (_, i) =>
    new Date(first + (i - leading) * DAY_MS).toISOString().slice(0, 10),
  );
}

function formatDay(key: string): string {
  return new Date(key).toLocaleDateString('en-GB', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function recordStates(objectSlug: string, row: Record<string, unknown>): string[] {
  return (STATE_FIELDS[objectSlug] ?? []).map((key) => String(row[key] ?? '')).filter(Boolean);
}

function dealAmount(row: Record<string, unknown>) {
  return row.amount_cents == null ? 'No amount' : formatCurrencyCents(Number(row.amount_cents), String(row.currency ?? ''));
}

function RecordChip({ objectSlug, row }: { objectSlug: string; row: Record<string, unknown> }) {
  const title = recordDisplayTitle(objectSlug, row);
  const states = recordStates(objectSlug, row);
  const tone = states.map((s) => TONE_BY_STATE[s]).find(Boolean) ?? 'neutral';
  const amount = objectSlug === 'deal' ? dealAmount(row) : null;
  const stateLabel = states.length > 0 ? formatHumanLabel(states.at(-1)) : null;
  return (
    <Link
      href={`/records/${objectSlug}/${String(row.id)}`}
      className="crm-cal-chip"
      data-tone={tone}
      title={[title, amount, ...states.map((s) => formatHumanLabel(s))].filter(Boolean).join(' · ')}
    >
      <span className="crm-cal-chip-title">{amount && row.company_name ? String(row.company_name) : title}</span>
      {(amount || stateLabel) && (
        <span className="crm-cal-chip-meta">
          {amount && <span className="crm-num">{amount}</span>}
          {objectSlug !== 'deal' && stateLabel && <span>{stateLabel}</span>}
        </span>
      )}
    </Link>
  );
}

export function DirectoryCalendarView({
  expandedDay,
  setExpandedDay,
  objectSlug,
  rows,
  dateFields,
  loading,
  truncated,
}: {
  expandedDay: string | null;
  setExpandedDay: (day: string | null) => void;
  objectSlug: string;
  rows: Array<Record<string, unknown>>;
  dateFields: CalendarDateField[];
  loading: boolean;
  truncated: boolean;
}) {
  const today = localToday();
  const [cursor, setCursor] = useState({ year: today.year, month: today.month });
  const [chosenField, setChosenField] = useState<string | null>(null);

  const preferred = dateFields[0]!;
  const dateFieldOptions = useMemo<CrmSelectOption[]>(
    () => dateFields.map((f) => ({ value: f.key, label: (f.key === "close_date" ? "Expected close" : f.label) })),
    [dateFields],
  );
  const firstPopulated = useMemo(
    () => dateFields.find((f) => rows.some((row) => toDayKey(readRecordField(row, f.key)))),
    [dateFields, rows],
  );
  const activeField = dateFields.find((f) => f.key === chosenField) ?? firstPopulated ?? preferred;

  const rowsByDay = useMemo(() => {
    const byDay = new Map<string, Array<Record<string, unknown>>>();
    for (const row of rows) {
      const day = toDayKey(readRecordField(row, activeField.key));
      if (day) byDay.set(day, [...(byDay.get(day) ?? []), row]);
    }
    return byDay;
  }, [activeField.key, rows]);

  const days = useMemo(() => buildMonthGrid(cursor.year, cursor.month), [cursor]);
  const monthKey = new Date(Date.UTC(cursor.year, cursor.month, 1)).toISOString().slice(0, 7);
  const monthLabel = new Date(Date.UTC(cursor.year, cursor.month, 1)).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

  let inMonth = 0;
  const closing = objectSlug === 'deal' && activeField.key === 'close_date';
  const monthly = closing ? summariesByCurrency('deal', rows.filter(row => toDayKey(row.close_date)?.startsWith(monthKey))) : [];
  let dated = 0;
  for (const [day, dayRows] of rowsByDay) {
    dated += dayRows.length;
    if (day.startsWith(monthKey)) inMonth += dayRows.length;
  }
  const adjacent = days.filter(day => !day.startsWith(monthKey) && rowsByDay.has(day));
  const undated = rows.length - dated;

  const shiftMonth = (delta: number) => {
    const next = new Date(Date.UTC(cursor.year, cursor.month + delta, 1));
    setCursor({ year: next.getUTCFullYear(), month: next.getUTCMonth() });
    setExpandedDay(null);
  };

  return (
    <section className="crm-cal" aria-label={`${monthLabel} calendar`} aria-busy={loading}>
      <div className="crm-cal-toolbar">
        <div className="crm-cal-nav">
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => shiftMonth(-1)}>
            Previous
          </button>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            onClick={() => {
              setCursor({ year: today.year, month: today.month });
              setExpandedDay(null);
            }}
          >
            Today
          </button>
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => shiftMonth(1)}>
            Next
          </button>
          <h2 className="crm-cal-month" aria-live="polite">
            {monthLabel}
          </h2>
        </div>
        <div className="crm-cal-field">
          <CrmSelect
            ariaLabel="Calendar date field" prefix="Date"
            size="sm"
            align="right"
            value={activeField.key}
            options={dateFieldOptions}
            style={{ minWidth: '8.5rem' }}
            onChange={setChosenField}
          />
        </div>
      </div>

      {!chosenField && activeField !== preferred && (
        <p className="crm-cal-note">
          No &ldquo;{preferred.label}&rdquo; values here, so records are placed by &ldquo;{activeField.label}&rdquo;.
        </p>
      )}

      <div className="crm-cal-grid" data-loading={loading}>
        {WEEKDAYS.map((name) => (
          <div key={name} className="crm-cal-weekday" aria-hidden="true">
            {name}
          </div>
        ))}
        {days.map((day) => {
          const dayRows = rowsByDay.get(day) ?? [];
          const shown = dayRows.slice(0, MAX_CHIPS_PER_DAY);
          const hiddenCount = dayRows.length - shown.length;
          const date = <time dateTime={day} className="crm-cal-date" aria-label={formatDay(day)}>
            <span className="crm-cal-date-short">{Number(day.slice(8))}</span>
            <span className="crm-cal-date-long">{formatDay(day)}</span>
          </time>;
          const chips = shown.map(row => <RecordChip key={String(row.id)} objectSlug={objectSlug} row={row}/>);
          const companies = dayRows.map(row => row.company_name);
          const uniqueCompanies = new Set(companies).size === companies.length;
          return (
            <div
              key={day}
              className="crm-cal-day"
              data-outside={!day.startsWith(monthKey)}
              data-empty={dayRows.length === 0}
              data-today={day === today.key}
            >
              {!dayRows.length ? date : <Popover open={expandedDay === day}
                onOpenChange={open => setExpandedDay(open ? day : null)}>
                {hiddenCount > 0 ? <>{date}{chips}
                  <PopoverTrigger asChild>
                    <button type="button" className="crm-cal-more">{hiddenCount} more</button>
                  </PopoverTrigger>
                </> : <>
                  <PopoverTrigger asChild>
                    <button type="button" className="crm-cal-open" aria-label={`Records for ${formatDay(day)}`}>{date}</button>
                  </PopoverTrigger>
                  {chips}
                </>}
                <PopoverContent side="bottom" align="center" collisionPadding={16} className="crm-calendar-day-popover" aria-label={`Records for ${formatDay(day)}`}>
                  <h3>{formatDay(day)}</h3>
                  <div className="crm-calendar-day-rows crm-work-table">
                    <table className="crm-table">
                      <thead><tr><th>{formatHumanLabel(objectSlug)}</th><th>{objectSlug === 'deal' ? 'Amount' : 'Status'}</th></tr></thead>
                      <tbody>{dayRows.map(row => <tr key={String(row.id)}>
                        <td><Link href={`/records/${objectSlug}/${String(row.id)}`}>{recordDisplayTitle(objectSlug,row)}</Link></td>
                        <td>{objectSlug === 'deal' ? dealAmount(row)
                          : recordStates(objectSlug,row).map(state => formatHumanLabel(state)).join(', ') || '—'}</td>
                      </tr>)}</tbody>
                    </table>
                  </div>
                  <div className="crm-panel-buttons">
                    {dayRows.map(row => <Link key={String(row.id)} className="crm-btn crm-btn-sm"
                      href={`/records/${objectSlug}/${String(row.id)}`}>Open {objectSlug === 'deal' && row.company_name && uniqueCompanies
                        ? String(row.company_name) : recordDisplayTitle(objectSlug, row)}</Link>)}
                    <Button variant="secondary" size="sm" onClick={() => setExpandedDay(null)}>Close</Button>
                  </div>
                </PopoverContent>
              </Popover>}
            </div>
          );
        })}
      </div>

      <div className="crm-calendar-summary">
        <span>
          {loading
            ? 'Loading dates…'
            : closing ? `${monthLabel.split(' ')[0]} closes ${inMonth} ${inMonth === 1 ? 'deal' : 'deals'}` +
              (inMonth ? ', ' + (monthly.reduce((sum, group) => sum + group.count, 0) === inMonth
                ? monthly.map(group => formatCurrencyCents(group.totalAmountCents, group.currency)).join(', ') : 'amount not known') : '') + '.'
              : `${monthLabel} has ${inMonth} dated records. ${dated - inMonth} fall in other months.`}
          {!loading && closing && adjacent.map(day => {
            const others = rowsByDay.get(day)!;
            const date = new Date(day).toLocaleDateString('en-GB', {day:'numeric', month:'short', timeZone:'UTC'});
            return others.length === 1
              ? ' ' + (others[0]!.company_name || recordDisplayTitle('deal', others[0]!)) + ' closes on ' + date + '.'
              : ' ' + others.length + ' deals close on ' + date + '.';
          })}
          {!loading && undated > 0 && ` · ${undated} without a date`}
        </span>
        {truncated && (
          <span>
            Covers the first {rows.length} matching records. Add a filter to narrow the list.
          </span>
        )}
      </div>
    </section>
  );
}
