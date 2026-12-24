'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { readRecordField } from '@/lib/directory-filter-ast';
import { formatCurrencyCents, formatHumanLabel, recordDisplayTitle } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

type Tone = 'neutral' | 'info' | 'brand' | 'ok' | 'warn' | 'danger';

export interface CalendarDateField {
  key: string;
  label: string;
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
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
  return new Date(key).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function recordStates(objectSlug: string, row: Record<string, unknown>): string[] {
  return (STATE_FIELDS[objectSlug] ?? []).map((key) => String(row[key] ?? '')).filter(Boolean);
}

function RecordChip({ objectSlug, row }: { objectSlug: string; row: Record<string, unknown> }) {
  const title = recordDisplayTitle(objectSlug, row);
  const states = recordStates(objectSlug, row);
  const tone = states.map((s) => TONE_BY_STATE[s]).find(Boolean) ?? 'neutral';
  const amount =
    objectSlug === 'deal' && row.amount_cents !== null && row.amount_cents !== undefined
      ? formatCurrencyCents(Number(row.amount_cents), String(row.currency ?? 'USD'))
      : null;
  const stateLabel = states.length > 0 ? formatHumanLabel(states.at(-1)) : null;
  return (
    <Link
      href={`/records/${objectSlug}/${String(row.id)}`}
      className="crm-cal-chip"
      data-tone={tone}
      title={[title, amount, ...states.map((s) => formatHumanLabel(s))].filter(Boolean).join(' · ')}
    >
      <span className="crm-cal-chip-title">{title}</span>
      {(amount || stateLabel) && (
        <span className="crm-cal-chip-meta">
          {amount && <span className="crm-num">{amount}</span>}
          {stateLabel && <span>{stateLabel}</span>}
        </span>
      )}
    </Link>
  );
}

export function DirectoryCalendarView({
  objectSlug,
  rows,
  dateFields,
  loading,
  truncated,
}: {
  objectSlug: string;
  rows: Array<Record<string, unknown>>;
  dateFields: CalendarDateField[];
  loading: boolean;
  truncated: boolean;
}) {
  const today = localToday();
  const [cursor, setCursor] = useState({ year: today.year, month: today.month });
  const [chosenField, setChosenField] = useState<string | null>(null);
  const [expandedDays, setExpandedDays] = useState<string[]>([]);

  const preferred = dateFields[0]!;
  const dateFieldOptions = useMemo<CrmSelectOption[]>(
    () => dateFields.map((f) => ({ value: f.key, label: f.label })),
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
  let dated = 0;
  for (const [day, dayRows] of rowsByDay) {
    dated += dayRows.length;
    if (day.startsWith(monthKey)) inMonth += dayRows.length;
  }
  const undated = rows.length - dated;

  const shiftMonth = (delta: number) => {
    const next = new Date(Date.UTC(cursor.year, cursor.month + delta, 1));
    setCursor({ year: next.getUTCFullYear(), month: next.getUTCMonth() });
    setExpandedDays([]);
  };

  return (
    <section className="crm-cal" aria-label={`${monthLabel} calendar`} aria-busy={loading}>
      <div className="crm-cal-toolbar">
        <div className="crm-cal-nav">
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => shiftMonth(-1)}>
            <ChevronLeft size={13} /> Prev
          </button>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            onClick={() => {
              setCursor({ year: today.year, month: today.month });
              setExpandedDays([]);
            }}
          >
            Today
          </button>
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => shiftMonth(1)}>
            Next <ChevronRight size={13} />
          </button>
          <h2 className="crm-cal-month" aria-live="polite">
            {monthLabel}
          </h2>
        </div>
        <div className="crm-cal-field">
          <span className="crm-form-label">Date</span>
          <CrmSelect
            ariaLabel="Calendar date field"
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
          const expanded = expandedDays.includes(day);
          const shown = expanded ? dayRows : dayRows.slice(0, MAX_CHIPS_PER_DAY);
          const hiddenCount = dayRows.length - MAX_CHIPS_PER_DAY;
          return (
            <div
              key={day}
              className="crm-cal-day"
              data-outside={!day.startsWith(monthKey)}
              data-empty={dayRows.length === 0}
              data-today={day === today.key}
            >
              <time dateTime={day} className="crm-cal-date crm-num" aria-label={formatDay(day)}>
                <span className="crm-cal-date-short">{Number(day.slice(8))}</span>
                <span className="crm-cal-date-long">{formatDay(day)}</span>
              </time>
              {shown.map((row) => (
                <RecordChip key={String(row.id)} objectSlug={objectSlug} row={row} />
              ))}
              {hiddenCount > 0 && (
                <button
                  type="button"
                  className="crm-cal-more"
                  aria-expanded={expanded}
                  onClick={() =>
                    setExpandedDays((prev) => (expanded ? prev.filter((d) => d !== day) : [...prev, day]))
                  }
                >
                  {expanded ? 'Show less' : `${hiddenCount} more`}
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="crm-table-footer">
        <span className="crm-mono">
          {loading
            ? 'Running crm-kernel keyset scan...'
            : `${inMonth} in ${monthLabel} · ${dated - inMonth} in other months`}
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
