'use client';

import { Disclosure, Button, Card, CardHeader, CardTitle, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, SidePanel, Switch } from '@archwayai/ui/ui';
import { confirmDraftExit, useDraftNavigation } from '@/lib/draft-navigation';
import { useEffect, useId, useState } from 'react';
import { ArrowDown, ArrowUp, PinOff } from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

export type RecordLayoutColumn = 'left' | 'center' | 'right';

export interface RecordLayoutSection {
  id: string;
  label: string;
  column: RecordLayoutColumn;
  visible: boolean;
  pinned: boolean;
  order: number;
}

export interface RecordLayoutConfig {
  sections: RecordLayoutSection[];
  compact_header: boolean;
  default_tab?: string;
}

export interface RecordLayoutEditorDrawerProps {
  open: boolean;
  objectSlug: string;
  initialLayout?: RecordLayoutConfig | null;
  onClose: () => void;
  onSaved: (nextLayout: RecordLayoutConfig) => void;
}

const VALID_DEFAULT_TABS = new Set([
  'timeline',
  'quotes',
  'deal_room',
  'documents',
  'tasks',
  'history',
]);

const DEAL_TAB_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'timeline', label: 'History' },
  { value: 'quotes', label: 'Quotes' },
  { value: 'deal_room', label: 'Deal Room' },
  { value: 'documents', label: 'Documents' },
  { value: 'tasks', label: 'Tasks' },
  { value: 'history', label: 'Changes' },
];

const STANDARD_TAB_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'timeline', label: 'History' },
  { value: 'documents', label: 'Documents' },
  { value: 'tasks', label: 'Tasks' },
  { value: 'history', label: 'Changes' },
];

const COLUMNS: Array<{ key: RecordLayoutColumn; label: string }> = [
  { key: 'left', label: 'Left column' },
  { key: 'center', label: 'Middle' },
  { key: 'right', label: 'Right' },
];

export const DEFAULT_RECORD_LAYOUT_SECTIONS: Record<
  'company' | 'person' | 'deal',
  RecordLayoutSection[]
> = {
  company: [
    {
      id: 'relationship_health',
      label: 'Relationship Health & Warm Intro',
      column: 'right',
      visible: true,
      pinned: true,
      order: 0,
    },
    {
      id: 'properties',
      label: 'Company Properties',
      column: 'left',
      visible: true,
      pinned: true,
      order: 0,
    },
    {
      id: 'people',
      label: 'People',
      column: 'left',
      visible: true,
      pinned: false,
      order: 1,
    },
    {
      id: 'deals',
      label: 'Related Deals',
      column: 'left',
      visible: true,
      pinned: false,
      order: 2,
    },
    {
      id: 'timeline',
      label: 'Activity Timeline & Tabs',
      column: 'center',
      visible: true,
      pinned: true,
      order: 0,
    },
    {
      id: 'estate_signals',
      label: 'Account Signals',
      column: 'center',
      visible: true,
      pinned: true,
      order: 1,
    },
    {
      id: 'meeting_prep',
      label: 'Meeting Prep',
      column: 'right',
      visible: true,
      pinned: false,
      order: 1,
    },
    {
      id: 'institutional_memory',
      label: 'Institutional Memory',
      column: 'right',
      visible: true,
      pinned: false,
      order: 2,
    },
    {
      id: 'transcript_extract',
      label: 'Transcript to CRM',
      column: 'right',
      visible: true,
      pinned: false,
      order: 3,
    },
  ],
  person: [
    {
      id: 'relationship_health',
      label: 'Relationship Health & Warm Intro',
      column: 'left',
      visible: true,
      pinned: true,
      order: 0,
    },
    {
      id: 'properties',
      label: 'Contact Properties',
      column: 'left',
      visible: true,
      pinned: true,
      order: 1,
    },
    {
      id: 'company',
      label: 'Company',
      column: 'left',
      visible: true,
      pinned: false,
      order: 2,
    },
    {
      id: 'deals',
      label: 'Related Deals',
      column: 'left',
      visible: true,
      pinned: false,
      order: 3,
    },
    {
      id: 'timeline',
      label: 'Activity Timeline & Tabs',
      column: 'center',
      visible: true,
      pinned: true,
      order: 0,
    },
    {
      id: 'estate_signals',
      label: 'Account Signals',
      column: 'right',
      visible: true,
      pinned: false,
      order: 0,
    },
    {
      id: 'meeting_prep',
      label: 'Meeting Prep',
      column: 'right',
      visible: true,
      pinned: false,
      order: 1,
    },
    {
      id: 'institutional_memory',
      label: 'Institutional Memory',
      column: 'right',
      visible: true,
      pinned: false,
      order: 2,
    },
    {
      id: 'transcript_extract',
      label: 'Transcript to CRM',
      column: 'right',
      visible: true,
      pinned: false,
      order: 3,
    },
  ],
  deal: [
    {
      id: 'properties',
      label: 'Deal Properties',
      column: 'left',
      visible: true,
      pinned: true,
      order: 0,
    },
    {
      id: 'company',
      label: 'Company',
      column: 'left',
      visible: true,
      pinned: false,
      order: 1,
    },
    {
      id: 'buying_committee',
      label: 'Buying Committee',
      column: 'left',
      visible: true,
      pinned: true,
      order: 2,
    },
    {
      id: 'timeline',
      label: 'Timeline, Quotes & Deal Room',
      column: 'center',
      visible: true,
      pinned: true,
      order: 0,
    },
    {
      id: 'estate_signals',
      label: 'Account Signals',
      column: 'right',
      visible: true,
      pinned: true,
      order: 0,
    },
    {
      id: 'meeting_prep',
      label: 'Meeting Prep',
      column: 'right',
      visible: true,
      pinned: false,
      order: 1,
    },
    {
      id: 'institutional_memory',
      label: 'Institutional Memory',
      column: 'right',
      visible: true,
      pinned: false,
      order: 2,
    },
    {
      id: 'transcript_extract',
      label: 'Transcript to CRM',
      column: 'right',
      visible: true,
      pinned: false,
      order: 3,
    },
  ],
};

function defaultSectionsForObject(objectSlug: string): RecordLayoutSection[] {
  if (objectSlug === 'company' || objectSlug === 'person' || objectSlug === 'deal') {
    return DEFAULT_RECORD_LAYOUT_SECTIONS[objectSlug].map((s) => ({ ...s }));
  }
  return [
    { id: 'properties', label: 'Schema Fields', column: 'left', visible: true, pinned: true, order: 0 },
    { id: 'linked_records', label: 'Linked Records', column: 'left', visible: true, pinned: false, order: 1 },
    { id: 'timeline', label: 'Activity Timeline & Tabs', column: 'center', visible: true, pinned: true, order: 0 },
  ];
}

export function getDefaultRecordLayout(objectSlug: string): RecordLayoutConfig {
  return {
    sections: defaultSectionsForObject(objectSlug),
    compact_header: false,
    default_tab: 'timeline',
  };
}

function normalizeLayoutSections(
  objectSlug: string,
  incoming?: RecordLayoutSection[] | null,
): RecordLayoutSection[] {
  const defaults = defaultSectionsForObject(objectSlug);
  const source = Array.isArray(incoming) && incoming.length > 0 ? incoming : defaults;

  const byColumn = new Map<RecordLayoutColumn, RecordLayoutSection[]>([
    ['left', []],
    ['center', []],
    ['right', []],
  ]);

  const seenIds = new Set<string>();
  for (const raw of source) {
    if (
      !raw ||
      typeof raw.id !== 'string' ||
      !raw.id.trim() ||
      raw.id.trim() === 'pre_meeting_brief' ||
      seenIds.has(raw.id)
    ) {
      continue;
    }
    seenIds.add(raw.id);
    const col: RecordLayoutColumn =
      raw.column === 'center' || raw.column === 'right' ? raw.column : 'left';
    byColumn.get(col)!.push({
      id: raw.id.trim(),
      label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : formatHumanLabel(raw.id),
      column: col,
      visible: Boolean(raw.visible),
      pinned: Boolean(raw.pinned),
      order: Number.isFinite(raw.order) ? Math.max(0, Math.round(raw.order)) : 0,
    });
  }

  for (const def of defaults) {
    if (!seenIds.has(def.id)) {
      byColumn.get(def.column)!.push({ ...def, order: byColumn.get(def.column)!.length });
    }
  }

  const normalized: RecordLayoutSection[] = [];
  for (const col of COLUMNS) {
    const items = byColumn.get(col.key)!.sort((a, b) => a.order - b.order);
    items.forEach((item, idx) => {
      normalized.push({ ...item, order: idx });
    });
  }
  return normalized;
}

function sanitizePayload(
  sections: RecordLayoutSection[],
  compactHeader: boolean,
  defaultTab?: string,
): RecordLayoutConfig {
  const normalizedSections = COLUMNS.flatMap((col) =>
    sections
      .filter((s) => s.column === col.key)
      .sort((a, b) => a.order - b.order)
      .map((s, idx) => ({
        id: s.id,
        label: s.label,
        column: col.key,
        visible: Boolean(s.visible),
        pinned: Boolean(s.pinned),
        order: idx,
      })),
  );

  const payload: RecordLayoutConfig = {
    sections: normalizedSections,
    compact_header: Boolean(compactHeader),
  };
  if (defaultTab && VALID_DEFAULT_TABS.has(defaultTab)) {
    payload.default_tab = defaultTab;
  }
  return payload;
}

export function RecordLayoutEditorDrawer({
  open,
  objectSlug,
  initialLayout,
  onClose,
  onSaved,
}: RecordLayoutEditorDrawerProps) {
  const titleId = useId();
  const [sections, setSections] = useState<RecordLayoutSection[]>(() =>
    normalizeLayoutSections(objectSlug, initialLayout?.sections),
  );
  const [compactHeader, setCompactHeader] = useState<boolean>(
    Boolean(initialLayout?.compact_header),
  );
  const [defaultTab, setDefaultTab] = useState<string>(initialLayout?.default_tab ?? 'timeline');
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [reviewReset, setReviewReset] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSections(normalizeLayoutSections(objectSlug, initialLayout?.sections));
    setCompactHeader(Boolean(initialLayout?.compact_header));
    setDefaultTab(
      initialLayout?.default_tab && VALID_DEFAULT_TABS.has(initialLayout.default_tab)
        ? initialLayout.default_tab
        : 'timeline',
    );
    setError(null);
    setSaving(false);
    setResetting(false);
  }, [open, objectSlug, initialLayout]);

  const dirty = JSON.stringify(sanitizePayload(sections, compactHeader, defaultTab)) !==
    JSON.stringify(sanitizePayload(normalizeLayoutSections(objectSlug, initialLayout?.sections),
      !!initialLayout?.compact_header, initialLayout?.default_tab ?? 'timeline'));
  useDraftNavigation(open && dirty);

  if (!open) return null;

  const busy = saving || resetting;

  const toggleVisible = (sectionId: string) => {
    setSections((prev) =>
      prev.map((s) => (s.id === sectionId ? { ...s, visible: !s.visible } : s)),
    );
  };

  const togglePinned = (sectionId: string) => {
    setSections((prev) =>
      prev.map((s) => (s.id === sectionId ? { ...s, pinned: !s.pinned } : s)),
    );
  };

  const moveSection = (column: RecordLayoutColumn, sectionId: string, direction: number) => {
    setSections((prev) => {
      const colItems = prev
        .filter((s) => s.column === column)
        .sort((a, b) => a.order - b.order);
      const idx = colItems.findIndex((s) => s.id === sectionId);
      const targetIdx = idx + direction;
      if (idx < 0 || targetIdx < 0 || targetIdx >= colItems.length) return prev;

      const reordered = [...colItems];
      const [moved] = reordered.splice(idx, 1);
      reordered.splice(targetIdx, 0, moved!);
      const nextOrderMap = new Map(reordered.map((item, i) => [item.id, i]));

      return prev.map((s) =>
        s.column === column && nextOrderMap.has(s.id)
          ? { ...s, order: nextOrderMap.get(s.id)! }
          : s,
      );
    });
  };

  const persistLayout = async (payload: RecordLayoutConfig): Promise<RecordLayoutConfig | null> => {
    const res = await fetch(`/api/crm/layouts/${encodeURIComponent(objectSlug)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = (await res.json().catch(() => null)) as {
      ok?: boolean;
      layout?: RecordLayoutConfig;
      error?: { message?: string };
    } | null;
    if (!res.ok || !json?.ok) {
      throw new Error(json?.error?.message ?? `Failed to save layout (${res.status}).`);
    }
    if (!json.layout || !Array.isArray(json.layout.sections)) throw new Error('Save unconfirmed. Check the record layout before trying again.');
    return json.layout;
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const payload = sanitizePayload(sections, compactHeader, defaultTab);
      const saved = await persistLayout(payload);
      if (saved) {
        onSaved(saved);
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save Record 360 layout.');
    } finally {
      setSaving(false);
    }
  };

  const handleResetDefaults = async () => {
    const defaults = getDefaultRecordLayout(objectSlug);
    setResetting(true);
    setError(null);
    try {
      const payload = sanitizePayload(
        defaults.sections,
        defaults.compact_header,
        defaults.default_tab,
      );
      const saved = await persistLayout(payload);
      if (saved) {
        setSections(normalizeLayoutSections(objectSlug, saved.sections));
        setCompactHeader(Boolean(saved.compact_header));
        setDefaultTab(saved.default_tab ?? 'timeline');
        onSaved(saved);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reset Record 360 layout.');
    } finally {
      setResetting(false);
    }
  };

  const visibleCount = sections.filter((s) => s.visible).length;
  const tabOptions = objectSlug === 'deal' ? DEAL_TAB_OPTIONS : STANDARD_TAB_OPTIONS;

  const close = () => {
    if (busy) return;
    if (dirty) confirmDraftExit(onClose);
    else onClose();
  };
  return <SidePanel title="Arrange this page" onClose={close} footer={
    <div className="crm-panel-buttons" style={{width:"100%"}}>
      <Button variant="ink" disabled={!dirty || busy} onClick={handleSave}>{saving ? 'Saving…' : 'Save'}</Button>
      <Button variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
      <Button variant="ghost" style={{marginInlineStart:"auto"}} disabled={busy} onClick={() => setReviewReset(true)}>Use defaults</Button>
    </div>
  }>
    <div className="crm-record-form crm-layout-editor">
      <p className="crm-help">For everyone who opens a {formatHumanLabel(objectSlug).toLowerCase()}</p>
          {error && (
            <div className="crm-gate-callout" role="alert" style={{ fontSize: '0.8125rem' }}>
              {error}
            </div>
          )}

          {COLUMNS.map((col) => {
            const colSections = sections
              .filter((s) => s.column === col.key)
              .sort((a, b) => a.order - b.order);
            if (colSections.length === 0) return null;

            return (
              <Card key={col.key}>
                <CardHeader><CardTitle>{col.label}</CardTitle></CardHeader>
                <ul
                  style={{
                    margin: 0,
                    padding: 0,
                    listStyle: 'none',
                    display: 'grid',
                    gap: '0.375rem',
                  }}
                >
                  {colSections.map((section, idx) => {
                    const names: Record<string,string> = {relationship_health:'How warm',properties:'About the ' + formatHumanLabel(objectSlug).toLowerCase(),
                      timeline:'History and tabs',estate_signals:'Signals',meeting_prep:'Before a meeting',institutional_memory:'Remember',
                      transcript_extract:'Draft updates from a call',deals:'Related deals'};
                    const label = names[section.id] ?? section.label;
                    return (
                    <li
                      key={section.id} className="crm-layout-section" draggable={!busy}
                      onDragStart={event => event.dataTransfer.setData('application/x-crm-section',section.id)}
                      onDragOver={event => event.preventDefault()}
                      onDrop={event => {
                        event.preventDefault();
                        const id = event.dataTransfer.getData('application/x-crm-section');
                        const from = colSections.findIndex(item => item.id === id);
                        if (!busy && from >= 0 && idx !== from) moveSection(col.key, id, idx - from);
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '0.5rem',
                        padding: '0.375rem 1rem',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
                        <span aria-hidden="true" style={{cursor:'grab',color:'var(--ds-dim)'}}>⠿</span>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', minWidth: 0 }}>
                          <span
                            style={{
                              fontSize: '0.875rem',
                              fontWeight: 400,
                              color: 'var(--ds-foreground)',
                            }}
                          >
                            {label}
                          </span>
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.1875rem', flexShrink: 0 }}>
                        <button
                          type="button"
                          className="crm-btn crm-btn-ghost crm-btn-sm"
                          style={{ padding: '0.25rem', minHeight: 'auto' }}
                          disabled={idx === 0}
                          aria-label={`Move ${label} up`}
                          title="Move up"
                          onClick={() => moveSection(col.key, section.id, -1)}
                        >
                          <ArrowUp size={13} />
                        </button>
                        <button
                          type="button"
                          className="crm-btn crm-btn-ghost crm-btn-sm"
                          style={{ padding: '0.25rem', minHeight: 'auto' }}
                          disabled={idx === colSections.length - 1}
                          aria-label={`Move ${label} down`}
                          title="Move down"
                          onClick={() => moveSection(col.key, section.id, 1)}
                        >
                          <ArrowDown size={13} />
                        </button>
                        <button
                          type="button"
                          className="crm-btn crm-btn-ghost crm-btn-sm"
                          style={{ padding: '0.25rem', minHeight: 'auto' }}
                          aria-pressed={section.pinned}
                          aria-label={`${section.pinned ? 'Unpin' : 'Pin'} ${label}`}
                          title={section.pinned ? 'Unpin section' : 'Pin section'}
                          onClick={() => togglePinned(section.id)}
                        >
                          {section.pinned ? (
                            <span className="crm-pinned">Pinned</span>
                          ) : (
                            <PinOff size={13} style={{ color: 'var(--ds-dim)' }} />
                          )}
                        </button>
                        <Switch checked={section.visible} aria-label={label}
                          disabled={busy} onCheckedChange={() => toggleVisible(section.id)} />
                      </div>
                    </li>
                  ); })}
                </ul>
              </Card>
            );
          })}
            <div className="crm-form-field">
              <label
                htmlFor={`${titleId}-default-tab`}
                style={{ fontSize: '0.8125rem', fontWeight: 500, color: 'var(--ds-foreground)' }}
              >
                First tab
              </label>
              <CrmSelect
                id={`${titleId}-default-tab`}
                ariaLabel="First tab"
                align="right"
                value={defaultTab}
                options={tabOptions}
                onChange={setDefaultTab}
                style={{ width: '100%' }}
              />
            </div>
          <Disclosure summary="More"><label className="crm-checkbox-label">
            <input type="checkbox" checked={compactHeader} onChange={event => setCompactHeader(event.target.checked)} />
            Compact header
          </label></Disclosure>
        </div>

    <Dialog open={reviewReset} onOpenChange={setReviewReset}>
      <DialogContent>
        <DialogTitle>Use the default {formatHumanLabel(objectSlug).toLowerCase()} layout?</DialogTitle>
        <DialogDescription>The saved layout and current edits will be replaced for everyone who opens this record type.</DialogDescription>
        <dl className="crm-plain-facts"><dt>Record type</dt><dd>{formatHumanLabel(objectSlug)}</dd>
          <dt>First tab after reset</dt><dd>History</dd></dl>
        <DialogFooter>
          <Button variant="secondary" onClick={() => setReviewReset(false)}>Cancel</Button>
          <Button variant="ink" disabled={busy} onClick={() => {
            setReviewReset(false);
            void handleResetDefaults();
          }}>Use defaults</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </SidePanel>;
}
