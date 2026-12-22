'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Search, Sparkles } from 'lucide-react';
import { parseNaturalLanguageFilter } from '@archwayai/crm-contracts';

interface CustomObjectLink {
  slug: string;
  pluralName: string;
}

export function CommandBar({
  open,
  onClose,
  customObjects,
}: {
  open: boolean;
  onClose: () => void;
  customObjects: CustomObjectLink[];
}) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (!open) return;
    setQuery('');
    const timer = setTimeout(() => inputRef.current?.focus(), 20);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  if (!open) return null;

  const trimmed = query.trim();
  const inferredSlug = /\b(people|person|contact|warm|intro)\b/i.test(trimmed)
    ? 'person'
    : /\b(company|companies|account|arr|customer)\b/i.test(trimmed)
      ? 'company'
      : 'deal';
  const nlPreview = trimmed ? parseNaturalLanguageFilter(inferredSlug, trimmed) : null;

  const go = (href: string) => {
    onClose();
    router.push(href);
  };

  const quickNav = [
    { label: 'Today — Action & Briefing Inbox', hint: '/today', href: '/today' },
    { label: 'Pipeline — Focused Deal Board', hint: '/pipeline', href: '/pipeline' },
    { label: 'Directory — Deals', hint: '/directory/deal', href: '/directory/deal' },
    { label: 'Directory — Companies', hint: '/directory/company', href: '/directory/company' },
    { label: 'Directory — People & Warm Intros', hint: '/directory/person', href: '/directory/person' },
    { label: 'Directory — Curated Lists', hint: '/directory/lists', href: '/directory/lists' },
    ...customObjects.map((o) => ({
      label: `Custom Object — ${o.pluralName}`,
      hint: `/directory/${o.slug}`,
      href: `/directory/${o.slug}`,
    })),
  ].filter((item) => !trimmed || item.label.toLowerCase().includes(trimmed.toLowerCase()));

  return (
    <div
      className="crm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="CRM Command Bar"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="crm-modal">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '0.625rem',
            padding: '0.75rem 1rem',
            borderBottom: '1px solid var(--ds-line)',
          }}
        >
          <Search size={16} style={{ color: 'var(--ds-muted)', flexShrink: 0 }} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && trimmed) {
                go(`/directory/${inferredSlug}?q=${encodeURIComponent(trimmed)}`);
              }
            }}
            placeholder='Jump to a screen or filter naturally (e.g. "open deals > $25k in proposal")'
            style={{
              width: '100%',
              border: 0,
              outline: 'none',
              background: 'transparent',
              color: 'var(--ds-foreground)',
              fontSize: '0.9375rem',
            }}
          />
          <span className="crm-pill crm-mono">ESC</span>
        </div>

        <div style={{ maxHeight: '22rem', overflowY: 'auto' }}>
          {nlPreview && (
            <button
              type="button"
              className="crm-cmd-item"
              onClick={() => go(`/directory/${inferredSlug}?q=${encodeURIComponent(trimmed)}`)}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Sparkles size={15} style={{ color: 'var(--ds-brand)' }} />
                <span>
                  Filter <strong>{inferredSlug}s</strong>:{' '}
                  <span className="crm-muted">
                    {nlPreview.chips.map((c) => c.label).join(' · ') || trimmed}
                  </span>
                </span>
              </span>
              <ArrowRight size={14} style={{ color: 'var(--ds-muted)' }} />
            </button>
          )}

          {quickNav.map((item) => (
            <button key={item.href} type="button" className="crm-cmd-item" onClick={() => go(item.href)}>
              <span>{item.label}</span>
              <span className="crm-mono crm-muted" style={{ fontSize: '0.75rem' }}>
                {item.hint}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
