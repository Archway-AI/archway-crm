'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Keyboard, Plus, Search, Filter } from 'lucide-react';
import { parseNaturalLanguageFilter } from '@archwayai/crm-contracts';

interface CustomObjectLink {
  slug: string;
  pluralName: string;
}

interface HybridHit {
  object_slug: string;
  record_id: string;
  href: string;
  title: string;
  subtitle: string;
  match_signals?: string[];
}

interface CommandItem {
  id: string;
  section: 'nl' | 'create' | 'hybrid' | 'nav';
  label: string;
  detail?: string;
  badge?: string;
  hint: string;
  href?: string;
  createSlug?: string;
  onSelect?: () => void;
  keywords?: string;
}

export function CommandBar({
  open,
  onClose,
  customObjects,
  onCreate,
  onOpenShortcuts,
}: {
  open: boolean;
  onClose: () => void;
  customObjects: CustomObjectLink[];
  onCreate?: (slug: string) => void;
  onOpenShortcuts?: () => void;
}) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [focusIdx, setFocusIdx] = useState(0);
  const [hybridHits, setHybridHits] = useState<HybridHit[]>([]);
  const [searchingHybrid, setSearchingHybrid] = useState(false);

  const trimmed = query.trim();
  const inferredSlug = /\b(people|person|contact|warm|intro)\b/i.test(trimmed)
    ? 'person'
    : /\b(company|companies|account|arr|customer)\b/i.test(trimmed)
      ? 'company'
      : 'deal';
  const nlPreview = useMemo(
    () => (trimmed ? parseNaturalLanguageFilter(inferredSlug, trimmed) : null),
    [inferredSlug, trimmed],
  );

  // Debounced tenant-isolated Hybrid Search (FTS + Trigram + Semantic RRF)
  useEffect(() => {
    if (!open || trimmed.length < 2) {
      setHybridHits([]);
      setSearchingHybrid(false);
      return;
    }
    const controller = new AbortController();
    setSearchingHybrid(true);
    const timer = setTimeout(async () => {
      try {
        const res = await fetch('/api/crm/search/hybrid', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: trimmed, limit: 6 }),
          signal: controller.signal,
        });
        if (!res.ok) {
          setHybridHits([]);
          return;
        }
        const json = (await res.json()) as { hits?: HybridHit[] };
        setHybridHits(Array.isArray(json.hits) ? json.hits : []);
      } catch {
        // Aborted or offline
      } finally {
        if (!controller.signal.aborted) setSearchingHybrid(false);
      }
    }, 180);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, trimmed]);

  const items = useMemo<CommandItem[]>(() => {
    const out: CommandItem[] = [];
    if (nlPreview && trimmed && trimmed !== '?') {
      const targetLabel =
        inferredSlug === 'company' ? 'Companies' : inferredSlug === 'person' ? 'People' : 'Deals';
      out.push({
        id: 'nl-filter',
        section: 'nl',
        label: `Filter ${targetLabel} in Directory`,
        detail: nlPreview.chips.map((c) => c.label).join(', ') || trimmed,
        hint: '↵',
        href: `/directory/${inferredSlug}?q=${encodeURIComponent(trimmed)}`,
      });
    }

    const hybridItems: CommandItem[] = hybridHits.map((h) => ({
      id: `hybrid-${h.object_slug}-${h.record_id}`,
      section: 'hybrid',
      label: h.title,
      detail: h.subtitle,
      badge: h.object_slug,
      hint: (h.match_signals ?? []).slice(0, 2).join('+') || 'rrf',
      href: h.href,
    }));

    const qLower = trimmed.toLowerCase();

    const createActions: CommandItem[] = onCreate
      ? (
          [
            { id: 'create-person', section: 'create', label: 'New Contact', detail: 'Add a person to Directory', hint: 'person', createSlug: 'person' },
            { id: 'create-company', section: 'create', label: 'New Company', detail: 'Add an account to Directory', hint: 'company', createSlug: 'company' },
            { id: 'create-deal', section: 'create', label: 'New Deal', detail: 'Add a deal to Pipeline', hint: 'deal', createSlug: 'deal' },
            ...customObjects.map((o) => ({
              id: `create-custom-${o.slug}`,
              section: 'create' as const,
              label: `New ${o.pluralName}`,
              detail: 'Create custom object record',
              hint: o.slug,
              createSlug: o.slug,
            })),
          ] satisfies CommandItem[]
        ).filter(
          (item) =>
            !qLower ||
            item.label.toLowerCase().includes(qLower) ||
            (item.detail ?? '').toLowerCase().includes(qLower) ||
            /\b(new|add|create)\b/i.test(trimmed),
        )
      : [];

    const allNav: CommandItem[] = [
      { id: 'nav-today', section: 'nav', label: 'Today', detail: 'Action & briefing inbox', hint: 'G T', href: '/today', keywords: 'today briefing decisions' },
      { id: 'nav-ask', section: 'nav', label: 'Ask & Act', detail: 'Revenue agent workspace', hint: 'G A', href: '/ask', keywords: 'ask act agent ai chat' },
      { id: 'nav-inbox', section: 'nav', label: 'Inbox', detail: 'Threads, templates & sequences', hint: 'G I', href: '/inbox', keywords: 'inbox email threads sequences' },
      { id: 'nav-pipeline', section: 'nav', label: 'Pipeline', detail: 'Focused deal board, list & forecast', hint: 'G P', href: '/pipeline', keywords: 'pipeline board forecast kanban' },
      { id: 'nav-companies', section: 'nav', label: 'Companies', detail: 'Accounts directory', hint: 'G C', href: '/directory/company', keywords: 'companies accounts directory' },
      { id: 'nav-people', section: 'nav', label: 'People', detail: 'Contacts & warm intros', hint: 'G O', href: '/directory/person', keywords: 'people contacts directory warm intros' },
      { id: 'nav-deals', section: 'nav', label: 'Deals', detail: 'Deals directory', hint: 'G D', href: '/directory/deal', keywords: 'deals opportunities directory' },
      { id: 'nav-lists', section: 'nav', label: 'Lists', detail: 'Curated lists & segments', hint: 'G L', href: '/directory/lists', keywords: 'lists segments directory' },
      { id: 'nav-reports', section: 'nav', label: 'Reports', detail: 'Revenue, funnel & attribution', hint: 'G R', href: '/reports', keywords: 'reports analytics dashboard' },
      { id: 'nav-knowledge', section: 'nav', label: 'Knowledge & Skills', detail: 'Playbooks, SOPs & agent skills', hint: 'G K', href: '/catalog?tab=knowledge', keywords: 'knowledge skills playbooks' },
      { id: 'nav-catalog', section: 'nav', label: 'Catalog & Settings', detail: 'SKUs, FX, fields & calendars', hint: 'G S', href: '/catalog', keywords: 'catalog settings sku schema' },
      { id: 'nav-forms', section: 'nav', label: 'Web Forms & Embeds', detail: 'SaaS, agency & website lead forms', hint: '/catalog?tab=forms', href: '/catalog?tab=forms', keywords: 'web forms embed iframe webflow framer saas agency lead capture utm' },
      { id: 'nav-governance', section: 'nav', label: 'Governance', detail: 'Agents, webhooks & OAuth', hint: 'G G', href: '/governance', keywords: 'governance audit webhooks oauth' },
      ...customObjects.map((o) => ({
        id: `nav-custom-${o.slug}`,
        section: 'nav' as const,
        label: o.pluralName,
        detail: 'Custom object directory',
        hint: `/directory/${o.slug}`,
        href: `/directory/${o.slug}`,
        keywords: `${o.slug} custom object directory`,
      })),
      ...(onOpenShortcuts
        ? [
            {
              id: 'action-shortcuts',
              section: 'nav' as const,
              label: 'Keyboard shortcuts',
              detail: 'Navigation chords & hotkeys',
              hint: '?',
              onSelect: onOpenShortcuts,
              keywords: 'keyboard shortcuts hotkeys keybindings ?',
            },
          ]
        : []),
    ];
    const nav = allNav.filter(
      (item) =>
        !qLower ||
        item.label.toLowerCase().includes(qLower) ||
        (item.detail ?? '').toLowerCase().includes(qLower) ||
        (item.keywords ?? '').toLowerCase().includes(qLower) ||
        item.hint.toLowerCase().includes(qLower),
    );

    return [...out, ...createActions, ...hybridItems, ...nav];
  }, [customObjects, hybridHits, inferredSlug, nlPreview, onCreate, onOpenShortcuts, trimmed]);

  const activate = useCallback(
    (item: CommandItem) => {
      onClose();
      if (item.onSelect) {
        item.onSelect();
        return;
      }
      if (item.createSlug && onCreate) {
        onCreate(item.createSlug);
        return;
      }
      if (item.href) {
        router.push(item.href);
      }
    },
    [onClose, onCreate, router],
  );

  const go = useCallback(
    (href: string) => {
      onClose();
      router.push(href);
    },
    [onClose, router],
  );

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setFocusIdx(0);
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

  useEffect(() => {
    setFocusIdx(0);
  }, [trimmed]);

  if (!open) return null;

  const nlItems = items.filter((i) => i.section === 'nl');
  const createItems = items.filter((i) => i.section === 'create');
  const hybridItems = items.filter((i) => i.section === 'hybrid');
  const navItems = items.filter((i) => i.section === 'nav');

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setFocusIdx((idx) => (items.length > 0 ? (idx + 1) % items.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setFocusIdx((idx) => (items.length > 0 ? (idx - 1 + items.length) % items.length : 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = items[focusIdx];
      if (target) {
        activate(target);
      } else if (trimmed) {
        go(`/directory/${inferredSlug}?q=${encodeURIComponent(trimmed)}`);
      }
    }
  };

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
            padding: '0.875rem 1rem',
            borderBottom: '1px solid var(--ds-line)',
          }}
        >
          <Search size={16} style={{ color: 'var(--ds-foreground)', flexShrink: 0 }} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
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
          <span className="crm-pill crm-mono" style={{ borderRadius: '4px', fontSize: '0.6875rem' }}>
            ESC
          </span>
        </div>

        <div style={{ maxHeight: '22rem', overflowY: 'auto', padding: '0.5rem', display: 'grid', gap: '0.25rem' }}>
          {nlItems.length > 0 && (
            <>
              <div className="crm-cmd-section">Natural language filter</div>
              {nlItems.map((item) => {
                const idx = items.indexOf(item);
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="crm-cmd-item"
                    data-focused={idx === focusIdx}
                    onMouseEnter={() => setFocusIdx(idx)}
                    onClick={() => activate(item)}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.625rem', minWidth: 0 }}>
                      <Filter size={15} style={{ color: 'var(--ds-info)', flexShrink: 0 }} />
                      <span style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
                        <strong style={{ fontWeight: 600 }}>{item.label}</strong>
                        {item.detail && (
                          <span className="crm-mono crm-muted" style={{ fontSize: '0.75rem' }}>
                            {item.detail}
                          </span>
                        )}
                      </span>
                    </span>
                    <span className="crm-pill crm-mono" style={{ borderRadius: '4px', fontSize: '0.6875rem' }}>
                      {item.hint}
                    </span>
                  </button>
                );
              })}
            </>
          )}

          {createItems.length > 0 && (
            <>
              <div className="crm-cmd-section">Quick create</div>
              {createItems.map((item) => {
                const idx = items.indexOf(item);
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="crm-cmd-item"
                    data-focused={idx === focusIdx}
                    onMouseEnter={() => setFocusIdx(idx)}
                    onClick={() => activate(item)}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
                      <Plus size={14} style={{ color: 'var(--ds-brand)', flexShrink: 0 }} />
                      <span style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
                        <strong style={{ fontWeight: 600 }}>{item.label}</strong>
                        {item.detail && (
                          <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
                            {item.detail}
                          </span>
                        )}
                      </span>
                    </span>
                    <span className="crm-pill crm-mono" style={{ borderRadius: '4px', fontSize: '0.6875rem' }}>
                      {item.hint}
                    </span>
                  </button>
                );
              })}
            </>
          )}

          {(hybridItems.length > 0 || searchingHybrid) && (
            <>
              <div className="crm-cmd-section">
                Search results {searchingHybrid ? '(searching...)' : ''}
              </div>
              {hybridItems.map((item) => {
                const idx = items.indexOf(item);
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="crm-cmd-item"
                    data-focused={idx === focusIdx}
                    onMouseEnter={() => setFocusIdx(idx)}
                    onClick={() => activate(item)}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
                      {item.badge && (
                        <span className="crm-pill crm-mono" style={{ fontSize: '0.6875rem', padding: '0 0.4375rem' }}>
                          {item.badge}
                        </span>
                      )}
                      <span style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
                        <strong style={{ fontWeight: 600 }}>{item.label}</strong>
                        {item.detail && (
                          <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
                            {item.detail}
                          </span>
                        )}
                      </span>
                    </span>
                    <span className="crm-mono crm-dim" style={{ fontSize: '0.6875rem', flexShrink: 0 }}>
                      {item.hint}
                    </span>
                  </button>
                );
              })}
            </>
          )}

          {navItems.length > 0 && (
            <>
              <div className="crm-cmd-section">Jump to surface</div>
              {navItems.map((item) => {
                const idx = items.indexOf(item);
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="crm-cmd-item"
                    data-focused={idx === focusIdx}
                    onMouseEnter={() => setFocusIdx(idx)}
                    onClick={() => activate(item)}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
                      {item.id === 'action-shortcuts' ? (
                        <Keyboard size={14} style={{ color: 'var(--ds-muted)', flexShrink: 0 }} />
                      ) : null}
                      <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: '0.5rem', minWidth: 0 }}>
                        <strong style={{ fontWeight: 500 }}>{item.label}</strong>
                        {item.detail && (
                          <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
                            {item.detail}
                          </span>
                        )}
                      </span>
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', flexShrink: 0 }}>
                      {item.hint.startsWith('G ') ? (
                        <span className="crm-kbd-pair">
                          {item.hint.split(' ').map((part, i) => (
                            <kbd key={i} className="crm-kbd">
                              {part}
                            </kbd>
                          ))}
                        </span>
                      ) : item.hint === '?' ? (
                        <kbd className="crm-kbd">?</kbd>
                      ) : (
                        <span className="crm-mono crm-dim">{item.hint}</span>
                      )}
                      {idx === focusIdx && <ArrowRight size={13} style={{ color: 'var(--ds-muted)' }} />}
                    </span>
                  </button>
                );
              })}
            </>
          )}
        </div>

        <div className="crm-cmd-footer">
          <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.75rem' }}>
            <span>↑↓ Navigate</span>{' '}
            <span>↵ Open or filter</span>{' '}
            <span>Esc Close</span>
          </span>
        </div>
      </div>
    </div>
  );
}
