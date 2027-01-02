'use client';

import { useEffect, useRef, useState } from 'react';
import type { ListAttributeDefinition } from '@archwayai/crm-contracts';
import { formatCurrencyCents, formatHumanLabel, formatShortDate } from '@/lib/format';
import { hasOpenModalDialog } from '@/lib/power-user';
import { Plus, X } from 'lucide-react';
import { Button } from '@archwayai/ui/ui';
import { CrmSelect } from './CrmSelect';

export interface HydratedListGridEntry {
  entry_id?: string;
  record_id: string;
  label: string;
  sublabel?: string | null;
  type?: string | null;
  owner?: string | null;
  arr_cents?: number | null;
  values: Record<string, unknown>;
  score?: number | null;
  tier?: string | null;
  touch_count?: number;
  last_inbound_at?: string | null;
  last_outbound_at?: string | null;
  response_rate_bps?: number | null;
}

const INTERACTIVE_OR_TYPING_SELECTOR =
  'a, button, [role="button"], [role="combobox"], [role="menuitem"], input, textarea, select, [contenteditable], [contenteditable="true"]';
const STRICT_NUMERIC_DRAFT_RE = /^-?\d+(?:\.\d+)?$/;

export function isInteractiveOrTypingElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    closest?: (selector: string) => unknown;
  };
  const tag = (el.tagName ?? '').toUpperCase();
  if (
    tag === 'A' ||
    tag === 'BUTTON' ||
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    el.isContentEditable
  ) {
    return true;
  }
  if (typeof el.closest === 'function') {
    return Boolean(el.closest(INTERACTIVE_OR_TYPING_SELECTOR));
  }
  return false;
}

export function shouldIgnoreListGridKeydown(
  event: {
    key: string;
    defaultPrevented?: boolean;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    target: EventTarget | null;
  },
  opts: { modalOpen: boolean; isEditing: boolean },
): boolean {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return true;
  if (opts.modalOpen) return true;
  if (opts.isEditing) return event.key !== 'Escape';
  if (event.key === ' ') return true;
  if (isInteractiveOrTypingElement(event.target)) return true;
  return false;
}

export function initialListCellDraft(attr: ListAttributeDefinition, curVal: unknown): unknown {
  if (attr.type === 'multi_select') {
    return Array.isArray(curVal) ? [...curVal] : [];
  }
  if (attr.type === 'checkbox' || attr.type === 'boolean') {
    return Boolean(curVal);
  }
  if (
    (attr.type === 'currency' || attr.type === 'money') &&
    curVal &&
    typeof curVal === 'object' &&
    'amount_cents' in curVal
  ) {
    const cents = Number((curVal as { amount_cents: unknown }).amount_cents);
    return Number.isFinite(cents) ? String(cents / 100) : '';
  }
  return curVal == null ? '' : String(curVal);
}

export function parseListCellDraft(
  attr: ListAttributeDefinition,
  rawDraft: unknown,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (attr.type === 'number' || attr.type === 'currency' || attr.type === 'money') {
    const str = String(rawDraft ?? '').trim();
    if (str === '') return { ok: true, value: null };
    if (!STRICT_NUMERIC_DRAFT_RE.test(str)) {
      return { ok: false, error: `${attr.label} must be a valid number.` };
    }
    const num = Number(str);
    if (!Number.isFinite(num)) {
      return { ok: false, error: `${attr.label} must be a finite number.` };
    }
    return { ok: true, value: num };
  }
  if (attr.type === 'checkbox' || attr.type === 'boolean') {
    return { ok: true, value: Boolean(rawDraft) };
  }
  if (attr.type === 'multi_select') {
    return { ok: true, value: Array.isArray(rawDraft) ? rawDraft : [] };
  }
  const str = String(rawDraft ?? '').trim();
  return { ok: true, value: str === '' ? null : str };
}

export function formatRelationshipRecency(
  lastInboundAt?: string | null,
  lastOutboundAt?: string | null,
  nowMs: number = Date.now(),
): string | null {
  const candidates = [lastInboundAt, lastOutboundAt]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .map((v) => Date.parse(v))
    .filter((ms) => !Number.isNaN(ms));
  if (candidates.length === 0) return null;
  const latest = Math.max(...candidates);
  const diffDays = Math.max(0, Math.floor((nowMs - latest) / 86_400_000));
  if (diffDays === 0) return 'today';
  if (diffDays === 1) return '1d ago';
  if (diffDays < 30) return `${diffDays}d ago`;
  return formatShortDate(new Date(latest).toISOString());
}

export function formatAttributeCellValue(
  attr: ListAttributeDefinition,
  raw: unknown,
): string {
  if (raw === null || raw === undefined || raw === '') return '—';
  if (attr.type === 'checkbox' || attr.type === 'boolean') {
    return raw === true || raw === 'true' ? 'Yes' : 'No';
  }
  if (attr.type === 'currency' || attr.type === 'money') {
    if (typeof raw === 'object' && raw !== null && 'amount_cents' in raw) {
      const obj = raw as { amount_cents: number; currency?: string };
      return formatCurrencyCents(Number(obj.amount_cents), obj.currency ?? attr.currency ?? 'USD');
    }
    const num = Number(raw);
    if (Number.isFinite(num)) {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: attr.currency ?? 'USD',
        minimumFractionDigits: Number.isInteger(num) ? 0 : undefined,
        maximumFractionDigits: 2,
      }).format(num);
    }
  }
  if (attr.type === 'multi_select' && Array.isArray(raw)) {
    return raw.length > 0 ? raw.join(', ') : '—';
  }
  if (attr.type === 'date' && typeof raw === 'string') {
    return raw.slice(0, 10);
  }
  return String(raw);
}

export function relationshipTone(tier?: string | null): 'ok' | 'warn' | 'muted' {
  if (tier === 'very_strong' || tier === 'strong') return 'ok';
  if (tier === 'warm') return 'warn';
  return 'muted';
}

export async function patchListEntryCell(
  listSlug: string,
  recordId: string,
  attrSlug: string,
  value: unknown,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true; entry: Record<string, unknown> } | { ok: false; error: string; status?: number }> {
  try {
    const res = await fetchFn(
      `/api/crm/lists/${encodeURIComponent(listSlug)}/entries/${encodeURIComponent(recordId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ entry_values: { [attrSlug]: value }, mode: 'merge' }),
      },
    );
    const text = await res.text();
    let json: { ok?: boolean; entry?: Record<string, unknown>; error?: { message?: string } } = {};
    try {
      json = text ? (JSON.parse(text) as typeof json) : {};
    } catch {
      json = {};
    }
    if (!res.ok || !json.ok || !json.entry) {
      return {
        ok: false,
        status: res.status,
        error: json.error?.message ?? `Failed to update cell (HTTP ${res.status}).`,
      };
    }
    return { ok: true, entry: json.entry };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error updating list entry.',
    };
  }
}

export interface ListEntriesGridProps {
  listSlug: string;
  listName: string;
  targetObjectSlug: string;
  attributesSchema: readonly ListAttributeDefinition[];
  entries: readonly HydratedListGridEntry[];
  loading?: boolean;
  loadError?: string | null;
  disabled?: boolean;
  onAddColumn: () => void;
  onOpenRecord: (recordId: string) => void;
  onRemoveEntry?: (entry: HydratedListGridEntry) => void;
  onEntryUpdated: (recordId: string, nextValues: Record<string, unknown>) => void;
}

export function ListEntriesGrid({
  listSlug,
  listName,
  targetObjectSlug,
  attributesSchema,
  entries,
  loading = false,
  loadError = null,
  disabled = false,
  onAddColumn,
  onOpenRecord,
  onRemoveEntry,
  onEntryUpdated,
}: ListEntriesGridProps) {
  const [focusedRowIdx, setFocusedRowIdx] = useState(0);
  const [focusedColIdx, setFocusedColIdx] = useState(0);
  const [editing, setEditing] = useState<{
    recordId: string;
    attrSlug: string;
    draft: unknown;
  } | null>(null);
  const [savingCell, setSavingCell] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const stateRef = useRef({
    entries,
    attributesSchema,
    focusedRowIdx,
    focusedColIdx,
    editing,
    disabled,
  });
  stateRef.current = {
    entries,
    attributesSchema,
    focusedRowIdx,
    focusedColIdx,
    editing,
    disabled,
  };

  useEffect(() => {
    if (entries.length > 0 && focusedRowIdx >= entries.length) {
      setFocusedRowIdx(entries.length - 1);
    }
  }, [entries.length, focusedRowIdx]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const s = stateRef.current;
      if (
        shouldIgnoreListGridKeydown(event, {
          modalOpen: hasOpenModalDialog(),
          isEditing: Boolean(s.editing),
        })
      ) {
        return;
      }
      if (s.editing) {
        if (event.key === 'Escape') {
          event.preventDefault();
          setEditing(null);
          setSaveError(null);
        }
        return;
      }
      if (s.entries.length === 0) return;

      const key = event.key;
      if (key === 'j' || key === 'ArrowDown') {
        event.preventDefault();
        setFocusedRowIdx((i) => Math.min(s.entries.length - 1, i + 1));
        return;
      }
      if (key === 'k' || key === 'ArrowUp') {
        event.preventDefault();
        setFocusedRowIdx((i) => Math.max(0, i - 1));
        return;
      }
      if (key === 'ArrowRight' && s.attributesSchema.length > 0) {
        event.preventDefault();
        setFocusedColIdx((c) => Math.min(s.attributesSchema.length - 1, c + 1));
        return;
      }
      if (key === 'ArrowLeft' && s.attributesSchema.length > 0) {
        event.preventDefault();
        setFocusedColIdx((c) => Math.max(0, c - 1));
        return;
      }
      const focusedEntry = s.entries[s.focusedRowIdx];
      if (!focusedEntry) return;

      if (key === 'o' || key === 'O') {
        event.preventDefault();
        onOpenRecord(focusedEntry.record_id);
        return;
      }
      if (key === 'Enter') {
        if (s.disabled) return;
        const attr = s.attributesSchema[s.focusedColIdx] ?? s.attributesSchema[0];
        if (!attr) {
          event.preventDefault();
          onOpenRecord(focusedEntry.record_id);
          return;
        }
        event.preventDefault();
        const curVal = focusedEntry.values?.[attr.slug];
        setEditing({
          recordId: focusedEntry.record_id,
          attrSlug: attr.slug,
          draft: initialListCellDraft(attr, curVal),
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onOpenRecord]);

  const commitCell = async (
    entry: HydratedListGridEntry,
    attr: ListAttributeDefinition,
    rawDraft: unknown,
  ) => {
    if (savingCell || disabled) return;
    const parsedDraft = parseListCellDraft(attr, rawDraft);
    if (!parsedDraft.ok) {
      setSaveError(parsedDraft.error);
      return;
    }
    const payloadValue = parsedDraft.value;

    setSavingCell(true);
    setSaveError(null);
    const res = await patchListEntryCell(listSlug, entry.record_id, attr.slug, payloadValue);
    setSavingCell(false);
    if (!res.ok) {
      setSaveError(res.error);
      return;
    }
    const nextValues =
      res.entry.entry_values_json && typeof res.entry.entry_values_json === 'object'
        ? (res.entry.entry_values_json as Record<string, unknown>)
        : { ...entry.values, [attr.slug]: payloadValue };
    onEntryUpdated(entry.record_id, nextValues);
    setEditing(null);
  };

  const renderInlineEditor = (entry: HydratedListGridEntry, attr: ListAttributeDefinition) => {
    const draft = editing?.draft;
    if (attr.type === 'checkbox' || attr.type === 'boolean') {
      return (
        <input
          type="checkbox"
          autoFocus
          checked={Boolean(draft)}
          disabled={savingCell}
          aria-label={`Edit ${attr.label}`}
          onChange={(e) => {
            const next = e.target.checked;
            setEditing((prev) => (prev ? { ...prev, draft: next } : null));
            void commitCell(entry, attr, next);
          }}
        />
      );
    }
    if (attr.type === 'select') {
      return (
        <CrmSelect
          ariaLabel={`Edit ${attr.label}`}
          value={String(draft ?? '')}
          disabled={savingCell}
          options={[
            { value: '', label: '— Clear —' },
            ...(attr.options ?? []).map((opt) => ({ value: opt, label: opt })),
          ]}
          onChange={(next) => {
            setEditing((prev) => (prev ? { ...prev, draft: next } : null));
            void commitCell(entry, attr, next);
          }}
          style={{ width: '100%' }}
        />
      );
    }
    if (attr.type === 'multi_select') {
      const selected = Array.isArray(draft) ? (draft as string[]) : [];
      return (
        <div style={{ display: 'grid', gap: '0.25rem' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.25rem' }}>
            {(attr.options ?? []).map((opt) => {
              const active = selected.includes(opt);
              return (
                <button
                  key={opt}
                  type="button"
                  className="crm-chip-toggle"
                  data-active={active ? 'true' : undefined}
                  aria-pressed={active}
                  disabled={savingCell}
                  onClick={() => {
                    const next = active
                      ? selected.filter((x) => x !== opt)
                      : [...selected, opt];
                    setEditing((prev) => (prev ? { ...prev, draft: next } : null));
                  }}
                >
                  {opt}
                </button>
              );
            })}
          </div>
          <div style={{ display: 'flex', gap: '0.25rem' }}>
            <Button
              type="button"
              size="sm"
              variant="ink"
              disabled={savingCell}
              onClick={() => void commitCell(entry, attr, selected)}
            >
              Save
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={savingCell}
              onClick={() => setEditing(null)}
            >
              Cancel
            </Button>
          </div>
        </div>
      );
    }
    return (
      <input
        autoFocus
        className="crm-input"
        aria-label={`Edit ${attr.label}`}
        type={
          attr.type === 'date'
            ? 'date'
            : attr.type === 'number' || attr.type === 'currency' || attr.type === 'money'
              ? 'number'
              : attr.type === 'url'
                ? 'url'
                : attr.type === 'email'
                  ? 'email'
                  : 'text'
        }
        step={attr.type === 'number' || attr.type === 'currency' || attr.type === 'money' ? 'any' : undefined}
        value={String(draft ?? '')}
        disabled={savingCell}
        onChange={(e) => setEditing((prev) => (prev ? { ...prev, draft: e.target.value } : null))}
        onBlur={() => void commitCell(entry, attr, editing?.draft)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            void commitCell(entry, attr, editing?.draft);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setEditing(null);
            setSaveError(null);
          }
        }}
      />
    );
  };

  return (
    <div style={{ display: 'grid', gap: '0.75rem' }} data-list-grid={listSlug}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
        <span className="crm-dim" style={{ fontSize: '0.8125rem' }}>
          Keyboard: <kbd>j</kbd>/<kbd>k</kbd> or arrows to move · <kbd>Enter</kbd> to edit cell · <kbd>O</kbd> to open record
        </span>
        <Button type="button" variant="secondary" size="sm" disabled={disabled} onClick={onAddColumn}>
          <Plus size={13} /> Add column
        </Button>
      </div>

      {loadError && (
        <div className="crm-gate-callout" role="alert">
          {loadError}
        </div>
      )}

      {saveError && (
        <div className="crm-gate-callout" role="alert">
          {saveError}
        </div>
      )}

      {loading ? (
        <p className="crm-dim" role="status">
          Loading {listName}…
        </p>
      ) : loadError ? null : entries.length === 0 ? (
        <p role="status" className="crm-dim">
          No entries in this list yet. Add records from {formatHumanLabel(targetObjectSlug)} directory.
        </p>
      ) : (
        <div className="crm-work-table" style={{ overflowX: 'auto' }}>
          <table className="crm-table" aria-label={`${listName} entries`}>
            <thead>
              <tr>
                <th>{formatHumanLabel(targetObjectSlug)}</th>
                <th>Relationship</th>
                {attributesSchema.map((attr, colIdx) => (
                  <th
                    key={attr.slug}
                    data-focused-col={colIdx === focusedColIdx ? 'true' : undefined}
                  >
                    {attr.label}
                  </th>
                ))}
                <th>
                  <button
                    type="button"
                    className="crm-btn crm-btn-ghost crm-btn-sm"
                    disabled={disabled}
                    onClick={onAddColumn}
                  >
                    + Add column
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry, rowIdx) => {
                const isFocused = rowIdx === focusedRowIdx;
                const recency = formatRelationshipRecency(entry.last_inbound_at, entry.last_outbound_at);
                const touches = Number(entry.touch_count ?? 0);
                return (
                  <tr
                    key={entry.record_id}
                    data-record-id={entry.record_id}
                    data-focused-row={isFocused ? 'true' : undefined}
                    onClick={() => setFocusedRowIdx(rowIdx)}
                    style={
                      isFocused
                        ? { outline: '2px solid var(--ds-accent, #2563eb)', outlineOffset: '-2px' }
                        : undefined
                    }
                  >
                    <td>
                      <button
                        type="button"
                        className="crm-btn crm-btn-ghost crm-btn-sm"
                        style={{ fontWeight: 500, textAlign: 'left', paddingInline: 0 }}
                        onClick={() => onOpenRecord(entry.record_id)}
                      >
                        {entry.label}
                      </button>
                      {entry.sublabel && (
                        <div className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>
                          {entry.sublabel}
                        </div>
                      )}
                    </td>
                    <td>
                      {entry.score !== null && entry.score !== undefined ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', flexWrap: 'wrap' }}>
                          <span
                            className="crm-state"
                            data-tone={relationshipTone(entry.tier)}
                            title={`Score ${entry.score}/100 · ${touches} touches${recency ? ` · ${recency}` : ''}`}
                          >
                            {entry.score}
                            {entry.tier ? ` · ${formatHumanLabel(entry.tier)}` : ''}
                          </span>
                          <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                            {touches} {touches === 1 ? 'touch' : 'touches'}
                            {recency ? ` · ${recency}` : ''}
                          </span>
                        </div>
                      ) : (
                        <span className="crm-dim">—</span>
                      )}
                    </td>
                    {attributesSchema.map((attr, colIdx) => {
                      const isEditing =
                        editing?.recordId === entry.record_id && editing.attrSlug === attr.slug;
                      const rawVal = entry.values?.[attr.slug];
                      return (
                        <td
                          key={attr.slug}
                          data-attr-slug={attr.slug}
                          onClick={() => {
                            setFocusedRowIdx(rowIdx);
                            setFocusedColIdx(colIdx);
                          }}
                          onDoubleClick={() => {
                            if (disabled) return;
                            setEditing({
                              recordId: entry.record_id,
                              attrSlug: attr.slug,
                              draft: initialListCellDraft(attr, rawVal),
                            });
                          }}
                        >
                          {isEditing ? (
                            renderInlineEditor(entry, attr)
                          ) : (
                            <button
                              type="button"
                              className="crm-btn crm-btn-ghost crm-btn-sm"
                              disabled={disabled}
                              style={{ width: '100%', justifyContent: 'flex-start', paddingInline: '0.25rem' }}
                              onClick={() => {
                                if (disabled) return;
                                setFocusedRowIdx(rowIdx);
                                setFocusedColIdx(colIdx);
                                setEditing({
                                  recordId: entry.record_id,
                                  attrSlug: attr.slug,
                                  draft: initialListCellDraft(attr, rawVal),
                                });
                              }}
                            >
                              {formatAttributeCellValue(attr, rawVal)}
                            </button>
                          )}
                        </td>
                      );
                    })}
                    <td style={{ textAlign: 'right' }}>
                      {onRemoveEntry && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Remove ${entry.label} from list`}
                          disabled={disabled}
                          onClick={() => onRemoveEntry(entry)}
                        >
                          <X size={13} />
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
