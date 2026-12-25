'use client';

import { Fragment, useEffect, type CSSProperties } from 'react';
import { Keyboard, X } from 'lucide-react';
import { GO_SHORTCUTS } from '@/lib/power-user';

interface ShortcutEntry {
  label: string;
  keys: readonly string[];
  separator?: string;
}

const GLOBAL_AI_SHORTCUTS: readonly ShortcutEntry[] = [
  { label: 'Command bar & hybrid search', keys: ['⌘K'] },
  { label: 'Ask Archway sidebar', keys: ['⌘J'] },
  { label: 'Quick Ask corner bar', keys: ['⌘/'] },
  { label: 'Create new record', keys: ['C'] },
  { label: 'Keyboard shortcuts', keys: ['?'] },
];

const DIRECTORY_PIPELINE_SHORTCUTS: readonly ShortcutEntry[] = [
  { label: 'Move selection down / up', keys: ['J', 'K'], separator: '/' },
  { label: 'Open full Record 360', keys: ['Enter'] },
  { label: 'Toggle Quick Preview drawer (Directory)', keys: ['P'] },
  { label: 'Quick Edit in drawer (Directory)', keys: ['E'] },
  { label: 'Board / List / Forecast (Pipeline)', keys: ['1', '2', '3'], separator: '/' },
];

const SECTION_HEADING_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '0.5rem',
  paddingBottom: '0.375rem',
  marginBottom: '0.125rem',
  borderBottom: '1px solid var(--ds-line)',
  fontSize: '0.6875rem',
  fontWeight: 600,
  letterSpacing: '0.03em',
  textTransform: 'uppercase',
  color: 'var(--ds-dim)',
};

export function KeyboardShortcutsDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="crm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard shortcuts"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="crm-modal crm-modal-lg" style={{ maxWidth: '54rem' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.75rem',
            padding: '0.875rem 1.125rem',
            borderBottom: '1px solid var(--ds-line)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.625rem', minWidth: 0 }}>
            <Keyboard size={16} style={{ color: 'var(--ds-muted)', flexShrink: 0 }} />
            <div style={{ display: 'grid', gap: '0.0625rem', minWidth: 0 }}>
              <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, letterSpacing: '-0.01em' }}>
                Keyboard shortcuts
              </h2>
              <span className="crm-dim">Navigate and act across Archway CRM without leaving the keyboard</span>
            </div>
          </div>
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            onClick={onClose}
            aria-label="Close keyboard shortcuts"
            style={{ padding: '0.25rem', minWidth: '1.75rem' }}
          >
            <X size={15} />
          </button>
        </div>

        <div style={{ maxHeight: 'min(70vh, 34rem)', overflowY: 'auto', padding: '1rem 1.125rem' }}>
          <div className="crm-shortcuts-grid">
            <section style={{ display: 'grid', alignContent: 'start', gap: '0.125rem', minWidth: 0 }}>
              <div style={SECTION_HEADING_STYLE}>
                <span>Go to</span>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.25rem',
                    fontWeight: 500,
                    textTransform: 'none',
                    letterSpacing: 0,
                  }}
                >
                  press <kbd className="crm-kbd">G</kbd>, then key
                </span>
              </div>
              <div>
                {GO_SHORTCUTS.map((item) => (
                  <div key={item.key} className="crm-shortcut-row">
                    <span>{item.label}</span>
                    <span className="crm-kbd-pair">
                      <kbd className="crm-kbd">G</kbd>
                      <kbd className="crm-kbd">{item.key.toUpperCase()}</kbd>
                    </span>
                  </div>
                ))}
              </div>
            </section>

            <section style={{ display: 'grid', alignContent: 'start', gap: '0.125rem', minWidth: 0 }}>
              <div style={SECTION_HEADING_STYLE}>
                <span>Global &amp; AI</span>
              </div>
              <div>
                {GLOBAL_AI_SHORTCUTS.map((item) => (
                  <div key={item.label} className="crm-shortcut-row">
                    <span>{item.label}</span>
                    <span className="crm-kbd-pair">
                      {item.keys.map((key) => (
                        <kbd key={key} className="crm-kbd">
                          {key}
                        </kbd>
                      ))}
                    </span>
                  </div>
                ))}
              </div>
            </section>

            <section style={{ display: 'grid', alignContent: 'start', gap: '0.125rem', minWidth: 0 }}>
              <div style={SECTION_HEADING_STYLE}>
                <span>Directory &amp; Pipeline</span>
              </div>
              <div>
                {DIRECTORY_PIPELINE_SHORTCUTS.map((item) => (
                  <div key={item.label} className="crm-shortcut-row">
                    <span>{item.label}</span>
                    <span className="crm-kbd-pair">
                      {item.keys.map((key, idx) => (
                        <Fragment key={key}>
                          {idx > 0 && item.separator ? (
                            <span className="crm-dim" style={{ fontSize: '0.6875rem' }}>
                              {item.separator}
                            </span>
                          ) : null}
                          <kbd className="crm-kbd">{key}</kbd>
                        </Fragment>
                      ))}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </div>

        <div className="crm-cmd-footer">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <kbd className="crm-kbd">Esc</kbd> to close
          </span>
          <span className="crm-dim">Single-key shortcuts pause while typing or inside dialogs</span>
        </div>
      </div>
    </div>
  );
}
