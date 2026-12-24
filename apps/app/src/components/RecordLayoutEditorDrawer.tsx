'use client';

import { useEffect, useId, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Eye,
  EyeOff,
  LayoutGrid,
  Pin,
  PinOff,
  RotateCcw,
  Save,
  X,
} from 'lucide-react';
import { formatHumanLabel } from '@/lib/format';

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

const COLUMNS: Array<{ key: RecordLayoutColumn; label: string }> = [
  { key: 'left', label: 'Left Column' },
  { key: 'center', label: 'Center Column' },
  { key: 'right', label: 'Right Rail' },
];

export const DEFAULT_RECORD_LAYOUT_SECTIONS: Record<
  'company' | 'person' | 'deal',
  RecordLayoutSection[]
> = {
  company: [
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
      label: 'Company Properties',
      column: 'left',
      visible: true,
      pinned: true,
      order: 1,
    },
    {
      id: 'people',
      label: 'People',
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
      label: 'Estate Signals',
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
      id: 'pre_meeting_brief',
      label: 'Pre-Meeting Brief',
      column: 'right',
      visible: true,
      pinned: false,
      order: 2,
    },
    {
      id: 'institutional_memory',
      label: 'Institutional Memory',
      column: 'right',
      visible: true,
      pinned: false,
      order: 3,
    },
    {
      id: 'transcript_extract',
      label: 'Transcript to CRM',
      column: 'right',
      visible: true,
      pinned: false,
      order: 4,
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
      label: 'Estate Signals',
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
      id: 'pre_meeting_brief',
      label: 'Pre-Meeting Brief',
      column: 'right',
      visible: true,
      pinned: false,
      order: 2,
    },
    {
      id: 'institutional_memory',
      label: 'Institutional Memory',
      column: 'right',
      visible: true,
      pinned: false,
      order: 3,
    },
    {
      id: 'transcript_extract',
      label: 'Transcript to CRM',
      column: 'right',
      visible: true,
      pinned: false,
      order: 4,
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
      label: 'Estate Signals',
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
      id: 'pre_meeting_brief',
      label: 'Pre-Meeting Brief',
      column: 'right',
      visible: true,
      pinned: false,
      order: 2,
    },
    {
      id: 'institutional_memory',
      label: 'Institutional Memory',
      column: 'right',
      visible: true,
      pinned: false,
      order: 3,
    },
    {
      id: 'transcript_extract',
      label: 'Transcript to CRM',
      column: 'right',
      visible: true,
      pinned: false,
      order: 4,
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
    if (!raw || typeof raw.id !== 'string' || !raw.id.trim() || seenIds.has(raw.id)) continue;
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

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving && !resetting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, saving, resetting]);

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

  const moveSection = (column: RecordLayoutColumn, sectionId: string, direction: -1 | 1) => {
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
    if (!res.ok || json?.ok === false) {
      throw new Error(json?.error?.message ?? `Failed to save layout (${res.status}).`);
    }
    return json?.layout && Array.isArray(json.layout.sections) ? json.layout : payload;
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
    setSections(defaults.sections);
    setCompactHeader(defaults.compact_header);
    setDefaultTab(defaults.default_tab ?? 'timeline');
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
        onSaved(saved);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reset Record 360 layout.');
    } finally {
      setResetting(false);
    }
  };

  const visibleCount = sections.filter((s) => s.visible).length;
  const tabOptions =
    objectSlug === 'deal'
      ? [
          { value: 'timeline', label: 'Timeline' },
          { value: 'quotes', label: 'Quotes' },
          { value: 'deal_room', label: 'Deal Room' },
          { value: 'documents', label: 'Documents' },
          { value: 'tasks', label: 'Tasks' },
          { value: 'history', label: 'History & Audit' },
        ]
      : [
          { value: 'timeline', label: 'Timeline' },
          { value: 'documents', label: 'Documents' },
          { value: 'tasks', label: 'Tasks' },
          { value: 'history', label: 'History & Audit' },
        ];

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 65,
        backgroundColor: 'color-mix(in srgb, var(--ds-foreground) 34%, transparent)',
        display: 'flex',
        justifyContent: 'flex-end',
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={{
          width: '100%',
          maxWidth: '30rem',
          height: '100%',
          backgroundColor: 'var(--ds-card)',
          borderLeft: '1px solid var(--crm-line-control)',
          boxShadow: 'var(--ds-shadow-float)',
          display: 'flex',
          flexDirection: 'column',
          minWidth: 0,
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '0.75rem',
            padding: '1.125rem 1.25rem',
            borderBottom: '1px solid var(--ds-line)',
          }}
        >
          <div style={{ display: 'grid', gap: '0.1875rem', minWidth: 0 }}>
            <h2
              id={titleId}
              style={{
                margin: 0,
                fontSize: '1rem',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.5rem',
              }}
            >
              <LayoutGrid size={16} style={{ color: 'var(--ds-brand)' }} />
              Customize {formatHumanLabel(objectSlug)} Layout
            </h2>
            <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
              Toggle visibility, pin priority cards, and reorder sections for Record 360.
            </p>
          </div>
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            disabled={busy}
            aria-label="Close layout editor"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div
          style={{
            flex: 1,
            overflowY: 'auto',
            padding: '1rem 1.25rem',
            display: 'grid',
            gap: '1rem',
            alignContent: 'start',
          }}
        >
          {error && (
            <div className="crm-gate-callout" role="alert" style={{ fontSize: '0.8125rem' }}>
              {error}
            </div>
          )}

          {/* Header & Tab preferences */}
          <section
            style={{
              display: 'grid',
              gap: '0.75rem',
              padding: '0.875rem',
              border: '1px solid var(--ds-line)',
              borderRadius: 'var(--ds-radius-md)',
              backgroundColor: 'var(--ds-subtle)',
            }}
          >
            <label
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                justifyContent: 'space-between',
                gap: '0.75rem',
                cursor: 'pointer',
              }}
            >
              <div style={{ display: 'grid', gap: '0.125rem' }}>
                <span style={{ fontSize: '0.8125rem', fontWeight: 600, color: 'var(--ds-foreground)' }}>
                  Compact header
                </span>
                <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                  Condense Record 360 header padding and secondary badges.
                </span>
              </div>
              <input
                type="checkbox"
                checked={compactHeader}
                onChange={(e) => setCompactHeader(e.target.checked)}
                style={{ marginTop: '0.1875rem', accentColor: 'var(--ds-brand)' }}
              />
            </label>

            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.75rem',
                paddingTop: '0.625rem',
                borderTop: '1px solid var(--ds-line)',
              }}
            >
              <span style={{ fontSize: '0.8125rem', fontWeight: 500, color: 'var(--ds-foreground)' }}>
                Default center tab
              </span>
              <select
                aria-label="Default center tab"
                className="crm-select"
                style={{ minHeight: '1.875rem', fontSize: '0.75rem' }}
                value={defaultTab}
                onChange={(e) => setDefaultTab(e.target.value)}
              >
                {tabOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          </section>

          {/* Column sections */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: '0.8125rem', fontWeight: 600 }}>Record Sections</span>
            <span className="crm-dim crm-num">
              {visibleCount} of {sections.length} visible
            </span>
          </div>

          {COLUMNS.map((col) => {
            const colSections = sections
              .filter((s) => s.column === col.key)
              .sort((a, b) => a.order - b.order);
            if (colSections.length === 0) return null;

            return (
              <div key={col.key} style={{ display: 'grid', gap: '0.4375rem' }}>
                <div
                  className="crm-dim"
                  style={{
                    fontSize: '0.6875rem',
                    fontWeight: 600,
                    textTransform: 'uppercase',
                    letterSpacing: '0.04em',
                  }}
                >
                  {col.label}
                </div>
                <ul
                  style={{
                    margin: 0,
                    padding: 0,
                    listStyle: 'none',
                    display: 'grid',
                    gap: '0.375rem',
                  }}
                >
                  {colSections.map((section, idx) => (
                    <li
                      key={section.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '0.5rem',
                        padding: '0.5rem 0.625rem',
                        border: '1px solid var(--ds-line)',
                        borderRadius: 'var(--ds-radius-sm)',
                        backgroundColor: section.visible ? 'var(--ds-card)' : 'var(--ds-subtle)',
                        opacity: section.visible ? 1 : 0.68,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
                        <button
                          type="button"
                          className="crm-btn crm-btn-ghost crm-btn-sm"
                          style={{ padding: '0.25rem', minHeight: 'auto' }}
                          aria-pressed={section.visible}
                          aria-label={`${section.visible ? 'Hide' : 'Show'} ${section.label}`}
                          title={section.visible ? 'Hide section' : 'Show section'}
                          onClick={() => toggleVisible(section.id)}
                        >
                          {section.visible ? (
                            <Eye size={14} style={{ color: 'var(--ds-brand)' }} />
                          ) : (
                            <EyeOff size={14} style={{ color: 'var(--ds-dim)' }} />
                          )}
                        </button>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', minWidth: 0 }}>
                          <span
                            style={{
                              fontSize: '0.8125rem',
                              fontWeight: 500,
                              color: section.visible ? 'var(--ds-foreground)' : 'var(--ds-muted)',
                            }}
                          >
                            {section.label}
                          </span>
                          {section.pinned && (
                            <span className="crm-pill crm-pill-brand" style={{ fontSize: '0.6875rem' }}>
                              Pinned
                            </span>
                          )}
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.1875rem', flexShrink: 0 }}>
                        <button
                          type="button"
                          className="crm-btn crm-btn-ghost crm-btn-sm"
                          style={{ padding: '0.25rem', minHeight: 'auto' }}
                          aria-pressed={section.pinned}
                          aria-label={`${section.pinned ? 'Unpin' : 'Pin'} ${section.label}`}
                          title={section.pinned ? 'Unpin section' : 'Pin section'}
                          onClick={() => togglePinned(section.id)}
                        >
                          {section.pinned ? (
                            <Pin size={13} style={{ color: 'var(--ds-brand)' }} />
                          ) : (
                            <PinOff size={13} style={{ color: 'var(--ds-dim)' }} />
                          )}
                        </button>
                        <button
                          type="button"
                          className="crm-btn crm-btn-ghost crm-btn-sm"
                          style={{ padding: '0.25rem', minHeight: 'auto' }}
                          disabled={idx === 0}
                          aria-label={`Move ${section.label} up`}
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
                          aria-label={`Move ${section.label} down`}
                          title="Move down"
                          onClick={() => moveSection(col.key, section.id, 1)}
                        >
                          <ArrowDown size={13} />
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>

        {/* Footer */}
        <div
          className="crm-cmd-footer"
          style={{
            padding: '0.875rem 1.25rem',
            flexWrap: 'wrap',
            gap: '0.5rem',
          }}
        >
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            disabled={busy}
            onClick={() => void handleResetDefaults()}
          >
            <RotateCcw size={13} />
            {resetting ? 'Resetting...' : 'Reset Defaults'}
          </button>

          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              disabled={busy}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="button"
              className="crm-btn crm-btn-primary crm-btn-sm"
              disabled={busy}
              onClick={() => void handleSave()}
            >
              <Save size={13} />
              {saving ? 'Saving...' : 'Save Layout'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
