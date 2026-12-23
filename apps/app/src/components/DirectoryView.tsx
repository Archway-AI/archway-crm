'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Archive, Check, Code2, Copy, ExternalLink, ListPlus, Plus, Search, Share2, Sparkles, Upload, UserCheck, X } from 'lucide-react';
import {
  buildFilterFromChips,
  type FilterChip,
  type FilterNode,
} from '@archwayai/crm-contracts';
import {
  formatCurrencyCents,
  formatHumanLabel,
  formatShortDate,
  recordDisplayTitle,
} from '@/lib/format';
import { CreateRecordDialog } from './CreateRecordDialog';
import { CsvImportDialog } from './CsvImportDialog';

interface CuratedListEntry {
  record_id: string;
  label: string;
  sublabel?: string;
  warmth?: number;
  arr_cents?: number;
  values?: Record<string, string>;
}

export function DirectoryView({
  activeSlug,
  objects,
  lists,
  initialRows,
  initialQuery,
  initialChips,
  initialFilterAst,
  dataSource,
  portalsBaseUrl = 'https://portals.crm.archwayai.com',
}: {
  activeSlug: string;
  objects: Array<Record<string, unknown>>;
  lists: Array<Record<string, unknown>>;
  initialRows: Array<Record<string, unknown>>;
  initialQuery: string;
  initialChips: FilterChip[];
  initialFilterAst: FilterNode | null;
  dataSource: 'live' | 'preview';
  portalsBaseUrl?: string;
}) {
  const [queryText, setQueryText] = useState(initialQuery);
  const [chips, setChips] = useState<FilterChip[]>(initialChips);
  const [filterAst, setFilterAst] = useState<FilterNode | null>(initialFilterAst);
  const [rows, setRows] = useState<Array<Record<string, unknown>>>(initialRows);
  const [showAst, setShowAst] = useState(false);
  const [loading, setLoading] = useState(false);
  const [csvOpen, setCsvOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createdBanner, setCreatedBanner] = useState<{ slug: string; id: string; label: string } | null>(null);
  const [intakeLink, setIntakeLink] = useState<{ url: string; copied: boolean } | null>(null);
  const [mintingIntake, setMintingIntake] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkOwner, setBulkOwner] = useState('');
  const [bulkStatusVal, setBulkStatusVal] = useState('');
  const [bulkListSlug, setBulkListSlug] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkConfirmArchive, setBulkConfirmArchive] = useState(false);
  const [bulkNotice, setBulkNotice] = useState<string | null>(null);
  const [selectedListSlug, setSelectedListSlug] = useState<string>(
    lists[0] ? String(lists[0].slug) : '',
  );

  const activeObject = objects.find((o) => String(o.slug) === activeSlug);
  const isCustom = String(activeObject?.kind ?? '') === 'custom';
  const customFields = (activeObject?.fields as Array<Record<string, unknown>> | undefined) ?? [];

  const runQuery = async (nextFilter: FilterNode | null, nextSort?: unknown) => {
    setLoading(true);
    setSelectedIds([]);
    setBulkConfirmArchive(false);
    try {
      const res = await fetch(`/api/crm/objects/${encodeURIComponent(activeSlug)}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filter: nextFilter, sort: nextSort ?? null, limit: 50 }),
      });
      const json = (await res.json()) as { ok?: boolean; rows?: Array<Record<string, unknown>> };
      if (res.ok && json.ok && Array.isArray(json.rows)) {
        setRows(json.rows);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleNlSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      const res = await fetch('/api/crm/nl-filter', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ object_slug: activeSlug, query: queryText }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        chips?: FilterChip[];
        filter?: FilterNode | null;
        sort?: unknown;
      };
      if (res.ok && json.ok) {
        setChips(json.chips ?? []);
        setFilterAst(json.filter ?? null);
        await runQuery(json.filter ?? null, json.sort);
      }
    } finally {
      setLoading(false);
    }
  };

  const removeChip = async (chipId: string) => {
    const remaining = chips.filter((c) => c.id !== chipId);
    const nextFilter = buildFilterFromChips(remaining);
    setChips(remaining);
    setFilterAst(nextFilter);
    if (remaining.length === 0) setQueryText('');
    await runQuery(nextFilter);
  };

  const clearAllFilters = async () => {
    setChips([]);
    setFilterAst(null);
    setQueryText('');
    await runQuery(null);
  };

  const handleShareIntakeLink = async () => {
    setMintingIntake(true);
    try {
      const res = await fetch('/api/crm/portals/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'lead_form', slug: 'wholesale-intake', expires_in_hours: 720 }),
      });
      const json = (await res.json()) as { ok?: boolean; portal_url?: string; portal_path?: string };
      if (!res.ok || !json.ok || (!json.portal_url && !json.portal_path)) return;
      const url = json.portal_url ?? `${portalsBaseUrl.replace(/\/+$/, '')}${json.portal_path}`;
      let copied = false;
      try {
        await navigator.clipboard.writeText(url);
        copied = true;
      } catch {
        copied = false;
      }
      setIntakeLink({ url, copied });
    } finally {
      setMintingIntake(false);
    }
  };

  const navTabs = [
    { slug: 'deal', label: 'Deals' },
    { slug: 'company', label: 'Companies' },
    { slug: 'person', label: 'People' },
    { slug: 'lists', label: `Lists · ${lists.length}` },
    ...objects
      .filter((o) => o.kind === 'custom')
      .map((o) => ({ slug: String(o.slug), label: String(o.plural_name) })),
  ];

  const placeholderBySlug: Record<string, string> = {
    deal: 'Ask naturally: e.g. "open deals > $25k in proposal closing this quarter"',
    company: 'Ask naturally: e.g. "customer companies arr>$500k" or "industry:Retail"',
    person: 'Ask naturally: e.g. "warm intros warmest" or "email:@northstarroasters.com"',
  };

  const activeList = lists.find((l) => String(l.slug) === selectedListSlug) ?? lists[0] ?? null;
  const activeListColumns = (activeList?.columns as string[] | undefined) ?? [];
  const activeListEntries = (activeList?.entries as CuratedListEntry[] | undefined) ?? [];
  const activeListTarget = activeList ? String(activeList.target_object_slug ?? 'company') : 'company';
  const eligibleLists = lists.filter((l) => String(l.target_object_slug ?? '') === activeSlug);
  const allVisibleIds = rows.map((r) => String(r.id));
  const allSelected = allVisibleIds.length > 0 && allVisibleIds.every((id) => selectedIds.includes(id));

  const toggleSelectAll = () => {
    setBulkConfirmArchive(false);
    if (allSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(allVisibleIds);
    }
  };

  const toggleSelectRow = (id: string) => {
    setBulkConfirmArchive(false);
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const runBulkPatch = async (patch: Record<string, unknown>, label: string) => {
    if (selectedIds.length === 0) return;
    setBulkBusy(true);
    setBulkNotice(null);
    let updated = 0;
    let failed = 0;
    try {
      for (const id of selectedIds) {
        const res = await fetch(`/api/crm/objects/${encodeURIComponent(activeSlug)}/records/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        }).catch(() => null);
        if (res && res.ok) {
          updated += 1;
        } else {
          failed += 1;
        }
      }
      if (updated > 0) {
        setRows((prev) =>
          prev.map((r) => (selectedIds.includes(String(r.id)) ? { ...r, ...patch } : r)),
        );
      }
      setBulkNotice(
        `${label}: updated ${updated} record${updated === 1 ? '' : 's'}${failed > 0 ? ` (${failed} blocked)` : ''}.`,
      );
      setSelectedIds([]);
      setBulkOwner('');
      setBulkStatusVal('');
    } finally {
      setBulkBusy(false);
    }
  };

  const runBulkAddToList = async () => {
    const targetList = bulkListSlug || (eligibleLists[0] ? String(eligibleLists[0].slug) : '');
    if (!targetList || selectedIds.length === 0) return;
    setBulkBusy(true);
    setBulkNotice(null);
    let added = 0;
    try {
      for (const id of selectedIds) {
        const res = await fetch(`/api/crm/lists/${encodeURIComponent(targetList)}/entries`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ record_id: id, values: {} }),
        }).catch(() => null);
        if (res && res.ok) added += 1;
      }
      setBulkNotice(`Added ${added} record${added === 1 ? '' : 's'} to list ${targetList}.`);
      setSelectedIds([]);
    } finally {
      setBulkBusy(false);
    }
  };

  const runBulkArchive = async () => {
    if (selectedIds.length === 0) return;
    setBulkBusy(true);
    setBulkNotice(null);
    const archivedIds: string[] = [];
    let failed = 0;
    try {
      for (const id of selectedIds) {
        const res = await fetch(`/api/crm/objects/${encodeURIComponent(activeSlug)}/records/${encodeURIComponent(id)}`, {
          method: 'DELETE',
        }).catch(() => null);
        if (res && res.ok) {
          archivedIds.push(id);
        } else {
          failed += 1;
        }
      }
      if (archivedIds.length > 0) {
        setRows((prev) => prev.filter((r) => !archivedIds.includes(String(r.id))));
      }
      setBulkNotice(
        `Archived ${archivedIds.length} record${archivedIds.length === 1 ? '' : 's'}${failed > 0 ? ` (${failed} failed)` : ''}.`,
      );
      setSelectedIds([]);
      setBulkConfirmArchive(false);
    } finally {
      setBulkBusy(false);
    }
  };

  return (
    <div className="crm-page">
      {/* Estate underline object switcher + CSV import button */}
      <div className="crm-underline-bar">
        <div className="crm-underline-tabs" role="tablist" aria-label="CRM Directory Objects">
          {navTabs.map((t) => (
            <Link
              key={t.slug}
              href={`/directory/${t.slug}`}
              className="crm-underline-tab"
              data-active={activeSlug === t.slug}
            >
              {t.label}
            </Link>
          ))}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', paddingBottom: '0.5rem' }}>
          {activeSlug !== 'lists' && (
            <>
              <button
                type="button"
                className="crm-btn crm-btn-primary crm-btn-sm"
                onClick={() => setCreateOpen(true)}
              >
                <Plus size={13} /> New{' '}
                {activeSlug === 'person'
                  ? 'Contact'
                  : activeSlug === 'company'
                    ? 'Company'
                    : activeSlug === 'deal'
                      ? 'Deal'
                      : String(activeObject?.singular_name ?? formatHumanLabel(activeSlug))}
              </button>
              <button type="button" className="crm-btn crm-btn-sm" onClick={() => setCsvOpen(true)}>
                <Upload size={13} /> Import CSV
              </button>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                disabled={mintingIntake}
                onClick={handleShareIntakeLink}
              >
                <Share2 size={13} /> Share Intake Link
              </button>
            </>
          )}
          <span className="crm-pill" style={{ backgroundColor: 'var(--ds-card)' }}>
            <span className={`crm-live-dot ${dataSource === 'live' ? '' : 'crm-live-dot-warn'}`} aria-hidden="true" />
            {dataSource === 'live' ? 'Live' : 'Preview'}
          </span>
        </div>
      </div>

      {intakeLink && (
        <div
          className="crm-subtle-banner"
          role="status"
          style={{
            borderColor: 'color-mix(in srgb, var(--ds-success) 28%, transparent)',
            backgroundColor: 'var(--ds-success-soft)',
            color: 'var(--ds-success)',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
            <strong>Wholesale Intake Portal {intakeLink.copied ? '(copied to clipboard)' : '(ready to share)'}</strong>
            <span className="crm-mono" style={{ fontSize: '0.75rem', wordBreak: 'break-all' }}>
              {intakeLink.url}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', flexShrink: 0 }}>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(intakeLink.url);
                  setIntakeLink({ ...intakeLink, copied: true });
                } catch {}
              }}
            >
              {intakeLink.copied ? <Check size={12} /> : <Copy size={12} />}
              {intakeLink.copied ? 'Copied' : 'Copy'}
            </button>
            <a
              href={intakeLink.url}
              target="_blank"
              rel="noreferrer"
              className="crm-btn crm-btn-sm"
              style={{ textDecoration: 'none' }}
            >
              <ExternalLink size={12} /> Open
            </a>
            <button
              type="button"
              className="crm-btn crm-btn-ghost crm-btn-sm"
              onClick={() => setIntakeLink(null)}
              aria-label="Dismiss intake link"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {createdBanner && (
        <div
          className="crm-subtle-banner"
          role="status"
          style={{
            borderColor: 'color-mix(in srgb, var(--ds-success) 28%, transparent)',
            backgroundColor: 'var(--ds-success-soft)',
            color: 'var(--ds-success)',
          }}
        >
          <span>
            Created <strong>{createdBanner.label}</strong>.{' '}
            <Link
              href={`/records/${createdBanner.slug}/${createdBanner.id}`}
              style={{ color: 'inherit', fontWeight: 600, textDecoration: 'underline' }}
            >
              Open Record 360
            </Link>
          </span>
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            onClick={() => setCreatedBanner(null)}
            aria-label="Dismiss"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Folk-style Curated Lists Table View */}
      {activeSlug === 'lists' ? (
        lists.length === 0 ? (
          <div className="crm-empty-card">
            <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>No curated lists yet</h2>
            <p className="crm-muted" style={{ margin: 0, maxWidth: '28rem' }}>
              Define lists in your CRM GitOps pack or sync a high-intent cohort from{' '}
              <span className="crm-mono">connections-cdp</span>.
            </p>
          </div>
        ) : (
          <div style={{ display: 'grid', gap: '0.875rem' }}>
            <div className="crm-section-head">
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                {lists.map((l) => {
                  const lSlug = String(l.slug);
                  const isActive = lSlug === String(activeList?.slug ?? '');
                  return (
                    <button
                      key={lSlug}
                      type="button"
                      className={`crm-btn crm-btn-sm ${isActive ? 'crm-btn-primary' : ''}`}
                      style={{ borderRadius: '999px' }}
                      onClick={() => setSelectedListSlug(lSlug)}
                    >
                      <span>{String(l.name)}</span>
                      <span className="crm-mono" style={isActive ? undefined : { opacity: 0.78 }}>
                        {String(l.entry_count ?? 0)}
                      </span>
                    </button>
                  );
                })}
              </div>
              <span className="crm-dim">Custom list columns scoped to this list only</span>
            </div>

            {activeList && activeListEntries.length > 0 ? (
              <div className="crm-table-wrap">
                <table className="crm-table">
                  <thead>
                    <tr>
                      <th>{formatHumanLabel(activeListTarget)}</th>
                      {activeListColumns.map((col) => (
                        <th key={col} style={{ color: 'var(--ds-info)' }}>
                          {col} ✦
                        </th>
                      ))}
                      <th>Warmth</th>
                      {activeListTarget === 'company' && <th style={{ textAlign: 'right' }}>ARR</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {activeListEntries.map((entry) => (
                      <tr key={entry.record_id}>
                        <td>
                          <Link
                            href={`/records/${activeListTarget}/${entry.record_id}`}
                            style={{ fontWeight: 600, textDecoration: 'none' }}
                          >
                            {entry.label}
                          </Link>
                          {entry.sublabel && <div className="crm-dim crm-mono">{entry.sublabel}</div>}
                        </td>
                        {activeListColumns.map((col) => {
                          const val = entry.values?.[col] ?? '—';
                          return (
                            <td key={col}>
                              <span className="crm-pill">{val}</span>
                            </td>
                          );
                        })}
                        <td>
                          {entry.warmth !== undefined ? (
                            <span
                              className={`crm-pill crm-num ${
                                entry.warmth >= 70 ? 'crm-pill-ok' : entry.warmth >= 45 ? 'crm-pill-agent' : ''
                              }`}
                            >
                              {entry.warmth}/100
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        {activeListTarget === 'company' && (
                          <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600 }}>
                            {entry.arr_cents ? formatCurrencyCents(entry.arr_cents) : '—'}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="crm-table-footer">
                  <span className="crm-mono">
                    {activeListEntries.length} records in {String(activeList.name)}
                  </span>
                  <Link
                    href={`/directory/${activeListTarget}`}
                    style={{ color: 'var(--ds-foreground)', fontWeight: 500, textDecoration: 'none' }}
                  >
                    Browse all {activeListTarget === 'company' ? 'Companies' : activeListTarget === 'person' ? 'People' : `${activeListTarget}s`} →
                  </Link>
                </div>
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(18rem, 1fr))', gap: '1rem' }}>
                {lists.map((l) => (
                  <div key={String(l.slug)} className="crm-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <strong>{String(l.name)}</strong>
                      <span className="crm-pill crm-mono">{String(l.entry_count ?? 0)}</span>
                    </div>
                    <div className="crm-dim">
                      Slug: <span className="crm-mono">{String(l.slug)}</span> · Target:{' '}
                      <span className="crm-mono">{String(l.target_object_slug)}</span>
                    </div>
                    <div>
                      <Link href={`/directory/${String(l.target_object_slug)}`} className="crm-btn crm-btn-sm">
                        Open {formatHumanLabel(String(l.target_object_slug))} →
                      </Link>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      ) : (
        <>
          {/* Natural Language -> crm-kernel Filter AST Bar */}
          <section className="crm-card" aria-label="Natural language filter">
            <form onSubmit={handleNlSubmit} style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div
                style={{
                  flex: 1,
                  minWidth: '16rem',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.5rem',
                  padding: '0 0.75rem',
                  border: '1px solid var(--crm-line-control)',
                  borderRadius: 'var(--ds-radius-sm)',
                  backgroundColor: 'var(--ds-ground)',
                }}
              >
                <Sparkles size={14} style={{ color: 'var(--ds-info)', flexShrink: 0 }} />
                <input
                  value={queryText}
                  onChange={(e) => setQueryText(e.target.value)}
                  placeholder={placeholderBySlug[activeSlug] ?? `Filter ${activeSlug} (e.g. tier:enterprise)`}
                  style={{
                    width: '100%',
                    minHeight: '2.25rem',
                    border: 0,
                    outline: 'none',
                    background: 'transparent',
                    color: 'var(--ds-foreground)',
                    fontSize: '0.875rem',
                  }}
                />
              </div>
              <button type="submit" className="crm-btn crm-btn-primary" disabled={loading}>
                <Search size={14} /> Filter
              </button>
              <button
                type="button"
                className="crm-btn crm-mono"
                onClick={() => setShowAst((v) => !v)}
                aria-expanded={showAst}
              >
                <Code2 size={14} /> AST
              </button>
            </form>

            {chips.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                  {chips.map((chip) => (
                    <span key={chip.id} className="crm-chip crm-mono">
                      <span>{chip.label}</span>
                      <button
                        type="button"
                        aria-label={`Remove filter ${chip.label}`}
                        onClick={() => removeChip(chip.id)}
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                  <button
                    type="button"
                    className="crm-btn crm-btn-ghost crm-btn-sm"
                    onClick={clearAllFilters}
                  >
                    Clear all
                  </button>
                </div>
                <span className="crm-dim crm-mono">Compiled by crm-kernel</span>
              </div>
            )}

            {showAst && (
              <pre
                className="crm-mono"
                style={{
                  margin: 0,
                  padding: '0.75rem',
                  borderRadius: '6px',
                  backgroundColor: 'var(--ds-subtle)',
                  fontSize: '0.75rem',
                  overflowX: 'auto',
                }}
              >
                {JSON.stringify(filterAst ?? { filter: null, note: 'Unfiltered crm-kernel keyset scan' }, null, 2)}
              </pre>
            )}
          </section>

          {/* Fast Paginated Calm Table / Loading Skeleton / Zero-Results Empty State */}
          {bulkNotice && (
            <div className="crm-subtle-banner" role="status">
              <span>{bulkNotice}</span>
              <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setBulkNotice(null)} aria-label="Dismiss bulk status">
                <X size={13} />
              </button>
            </div>
          )}

          {selectedIds.length > 0 && (
            <div className="crm-bulk-bar" role="region" aria-label="Bulk record actions">
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                <strong className="crm-mono">{selectedIds.length} selected</strong>
                <button
                  type="button"
                  className="crm-btn crm-btn-ghost crm-btn-sm"
                  onClick={() => {
                    setSelectedIds([]);
                    setBulkConfirmArchive(false);
                  }}
                >
                  Clear
                </button>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                <form
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!bulkOwner.trim()) return;
                    void runBulkPatch({ owner_id: bulkOwner.trim() }, 'Assign owner');
                  }}
                >
                  <input
                    className="crm-input"
                    style={{ minHeight: '1.875rem', width: '8.5rem', fontSize: '0.75rem', backgroundColor: 'var(--ds-card)' }}
                    placeholder="Owner ID..."
                    value={bulkOwner}
                    onChange={(e) => setBulkOwner(e.target.value)}
                  />
                  <button type="submit" className="crm-btn crm-btn-sm" disabled={bulkBusy || !bulkOwner.trim()}>
                    <UserCheck size={12} /> Assign
                  </button>
                </form>

                {activeSlug === 'company' && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                    <select
                      aria-label="Bulk lifecycle stage"
                      className="crm-select"
                      style={{ minHeight: '1.875rem', fontSize: '0.75rem' }}
                      value={bulkStatusVal}
                      onChange={(e) => setBulkStatusVal(e.target.value)}
                    >
                      <option value="">Lifecycle...</option>
                      <option value="prospect">Prospect</option>
                      <option value="customer">Customer</option>
                      <option value="partner">Partner</option>
                      <option value="churned">Churned</option>
                    </select>
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      disabled={bulkBusy || !bulkStatusVal}
                      onClick={() => void runBulkPatch({ lifecycle_stage: bulkStatusVal }, 'Lifecycle update')}
                    >
                      Apply
                    </button>
                  </div>
                )}

                {activeSlug === 'person' && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                    <select
                      aria-label="Bulk consent state"
                      className="crm-select"
                      style={{ minHeight: '1.875rem', fontSize: '0.75rem' }}
                      value={bulkStatusVal}
                      onChange={(e) => setBulkStatusVal(e.target.value)}
                    >
                      <option value="">Consent...</option>
                      <option value="granted">Granted</option>
                      <option value="unknown">Unknown</option>
                      <option value="withdrawn">Withdrawn</option>
                    </select>
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      disabled={bulkBusy || !bulkStatusVal}
                      onClick={() => void runBulkPatch({ consent_state: bulkStatusVal }, 'Consent update')}
                    >
                      Apply
                    </button>
                  </div>
                )}

                {activeSlug === 'deal' && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                    <select
                      aria-label="Bulk deal status"
                      className="crm-select"
                      style={{ minHeight: '1.875rem', fontSize: '0.75rem' }}
                      value={bulkStatusVal}
                      onChange={(e) => setBulkStatusVal(e.target.value)}
                    >
                      <option value="">Status...</option>
                      <option value="open">Open</option>
                      <option value="won">Won</option>
                      <option value="lost">Lost</option>
                    </select>
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      disabled={bulkBusy || !bulkStatusVal}
                      onClick={() => void runBulkPatch({ status: bulkStatusVal }, 'Status update')}
                    >
                      Apply
                    </button>
                  </div>
                )}

                {eligibleLists.length > 0 && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                    <select
                      aria-label="Target curated list"
                      className="crm-select"
                      style={{ minHeight: '1.875rem', fontSize: '0.75rem' }}
                      value={bulkListSlug || String(eligibleLists[0]!.slug)}
                      onChange={(e) => setBulkListSlug(e.target.value)}
                    >
                      {eligibleLists.map((l) => (
                        <option key={String(l.slug)} value={String(l.slug)}>
                          {String(l.name)}
                        </option>
                      ))}
                    </select>
                    <button type="button" className="crm-btn crm-btn-sm" disabled={bulkBusy} onClick={runBulkAddToList}>
                      <ListPlus size={12} /> Add to List
                    </button>
                  </div>
                )}

                {bulkConfirmArchive ? (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      style={{ backgroundColor: 'var(--ds-danger)', color: '#fff', borderColor: 'var(--ds-danger)' }}
                      disabled={bulkBusy}
                      onClick={runBulkArchive}
                    >
                      Confirm Archive ({selectedIds.length})
                    </button>
                    <button
                      type="button"
                      className="crm-btn crm-btn-ghost crm-btn-sm"
                      onClick={() => setBulkConfirmArchive(false)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="crm-btn crm-btn-sm"
                    style={{ color: 'var(--ds-danger)' }}
                    disabled={bulkBusy}
                    onClick={() => setBulkConfirmArchive(true)}
                  >
                    <Archive size={12} /> Archive
                  </button>
                )}
              </div>
            </div>
          )}

          {!loading && rows.length === 0 ? (
            <div className="crm-empty-card">
              <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>
                No matching {activeSlug === 'company' ? 'companies' : activeSlug === 'person' ? 'people' : `${activeSlug}s`}
              </h2>
              <p className="crm-muted" style={{ margin: 0 }}>
                Remove a filter chip above, clear all filters, or import records from a CSV.
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.25rem' }}>
                {chips.length > 0 && (
                  <button type="button" className="crm-btn crm-btn-primary" onClick={clearAllFilters}>
                    Clear filters
                  </button>
                )}
                <button type="button" className="crm-btn" onClick={() => setCsvOpen(true)}>
                  <Upload size={14} /> Import CSV
                </button>
              </div>
            </div>
          ) : (
            <div className="crm-table-wrap">
              <table className="crm-table">
                <thead>
                  {activeSlug === 'deal' && (
                    <tr>
                      <th style={{ width: '2.25rem' }}>
                        <input type="checkbox" aria-label="Select all deals" checked={allSelected} onChange={toggleSelectAll} />
                      </th>
                      <th>Deal</th>
                      <th>Stage</th>
                      <th>Status</th>
                      <th style={{ textAlign: 'right' }}>Amount</th>
                      <th style={{ textAlign: 'right' }}>Close date</th>
                      <th style={{ textAlign: 'right' }}>Owner</th>
                    </tr>
                  )}
                  {activeSlug === 'company' && (
                    <tr>
                      <th style={{ width: '2.25rem' }}>
                        <input type="checkbox" aria-label="Select all companies" checked={allSelected} onChange={toggleSelectAll} />
                      </th>
                      <th>Company</th>
                      <th>Domain</th>
                      <th>Industry</th>
                      <th style={{ textAlign: 'right' }}>ARR</th>
                      <th>Lifecycle</th>
                      <th style={{ textAlign: 'right' }}>Owner</th>
                    </tr>
                  )}
                  {activeSlug === 'person' && (
                    <tr>
                      <th style={{ width: '2.25rem' }}>
                        <input type="checkbox" aria-label="Select all people" checked={allSelected} onChange={toggleSelectAll} />
                      </th>
                      <th>Person</th>
                      <th>Title</th>
                      <th>Email</th>
                      <th>Warmth</th>
                      <th>Consent</th>
                      <th style={{ textAlign: 'right' }}>Owner</th>
                    </tr>
                  )}
                  {isCustom && (
                    <tr>
                      <th style={{ width: '2.25rem' }}>
                        <input type="checkbox" aria-label={`Select all ${activeSlug}`} checked={allSelected} onChange={toggleSelectAll} />
                      </th>
                      <th>Record</th>
                      {customFields.slice(0, 4).map((f) => (
                        <th key={String(f.slug)} style={f.field_type === 'money' ? { textAlign: 'right' } : undefined}>
                          {String(f.label ?? f.slug)}
                        </th>
                      ))}
                      <th style={{ textAlign: 'right' }}>Owner</th>
                    </tr>
                  )}
                </thead>
                <tbody>
                  {loading
                    ? [0, 1, 2].map((idx) => (
                        <tr key={`skel-${idx}`} aria-hidden="true">
                          <td />
                          <td><div className="crm-skeleton-bar" style={{ width: '11rem' }} /></td>
                          <td><div className="crm-skeleton-bar" style={{ width: '7rem' }} /></td>
                          <td><div className="crm-skeleton-bar" style={{ width: '5rem' }} /></td>
                          <td><div className="crm-skeleton-bar" style={{ width: '5.5rem', marginLeft: 'auto' }} /></td>
                          <td><div className="crm-skeleton-bar" style={{ width: '5rem', marginLeft: 'auto' }} /></td>
                          <td><div className="crm-skeleton-bar" style={{ width: '4rem', marginLeft: 'auto' }} /></td>
                        </tr>
                      ))
                    : rows.map((row) => {
                        const id = String(row.id);
                        const href = `/records/${activeSlug}/${id}`;
                        const isChecked = selectedIds.includes(id);

                        if (activeSlug === 'deal') {
                          const stageSlug = String(row.stage_slug ?? '');
                          return (
                            <tr key={id}>
                              <td>
                                <input
                                  type="checkbox"
                                  aria-label={`Select ${String(row.title)}`}
                                  checked={isChecked}
                                  onChange={() => toggleSelectRow(id)}
                                />
                              </td>
                              <td>
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
                                  <Link href={href} style={{ fontWeight: 600, textDecoration: 'none' }}>
                                    {String(row.title)}
                                  </Link>
                                  {Boolean(row.is_rotting) && (
                                    <span className="crm-pill crm-pill-danger crm-mono" style={{ fontSize: '0.6875rem' }}>
                                      {String(row.days_in_stage)}d
                                    </span>
                                  )}
                                </span>
                              </td>
                              <td>
                                <span className={`crm-pill ${stageSlug === 'negotiation' ? 'crm-pill-warn' : ''}`}>
                                  {formatHumanLabel(stageSlug)}
                                </span>
                              </td>
                              <td className="crm-muted">{formatHumanLabel(String(row.status ?? 'open'))}</td>
                              <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600 }}>
                                {formatCurrencyCents(Number(row.amount_cents ?? 0), String(row.currency ?? 'USD'))}
                              </td>
                              <td className="crm-num crm-muted" style={{ textAlign: 'right' }}>
                                {formatShortDate(row.close_date ? String(row.close_date) : null)}
                              </td>
                              <td className="crm-dim" style={{ textAlign: 'right' }}>
                                {String(row.owner_id ?? '—')}
                              </td>
                            </tr>
                          );
                        }

                        if (activeSlug === 'company') {
                          const lifecycle = String(row.lifecycle_stage ?? 'prospect');
                          return (
                            <tr key={id}>
                              <td>
                                <input
                                  type="checkbox"
                                  aria-label={`Select ${String(row.name)}`}
                                  checked={isChecked}
                                  onChange={() => toggleSelectRow(id)}
                                />
                              </td>
                              <td>
                                <Link href={href} style={{ fontWeight: 600, textDecoration: 'none' }}>
                                  {String(row.name)}
                                </Link>
                              </td>
                              <td className="crm-mono crm-muted">{String(row.domain_norm ?? '—')}</td>
                              <td>{String(row.industry ?? '—')}</td>
                              <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600 }}>
                                {row.arr_cents
                                  ? formatCurrencyCents(Number(row.arr_cents), String(row.currency ?? 'USD'))
                                  : '—'}
                              </td>
                              <td>
                                <span className={`crm-pill ${lifecycle === 'customer' ? 'crm-pill-ok' : ''}`}>
                                  {formatHumanLabel(lifecycle)}
                                </span>
                              </td>
                              <td className="crm-dim" style={{ textAlign: 'right' }}>
                                {String(row.owner_id ?? '—')}
                              </td>
                            </tr>
                          );
                        }

                        if (activeSlug === 'person') {
                          const score = Number(row.relationship_score ?? 0);
                          return (
                            <tr key={id}>
                              <td>
                                <input
                                  type="checkbox"
                                  aria-label={`Select ${recordDisplayTitle('person', row)}`}
                                  checked={isChecked}
                                  onChange={() => toggleSelectRow(id)}
                                />
                              </td>
                              <td>
                                <Link href={href} style={{ fontWeight: 600, textDecoration: 'none' }}>
                                  {recordDisplayTitle('person', row)}
                                </Link>
                              </td>
                              <td className="crm-muted">{String(row.title ?? '—')}</td>
                              <td className="crm-mono">{String(row.primary_email_norm ?? '—')}</td>
                              <td>
                                <span
                                  className={`crm-pill crm-num ${
                                    score >= 70 ? 'crm-pill-ok' : score >= 45 ? 'crm-pill-agent' : ''
                                  }`}
                                >
                                  {score}/100
                                </span>
                              </td>
                              <td>{formatHumanLabel(String(row.consent_state ?? 'unknown'))}</td>
                              <td className="crm-dim" style={{ textAlign: 'right' }}>
                                {String(row.owner_id ?? '—')}
                              </td>
                            </tr>
                          );
                        }

                        const vals = (row.values_json as Record<string, unknown> | undefined) ?? {};
                        return (
                          <tr key={id}>
                            <td>
                              <input
                                type="checkbox"
                                aria-label={`Select ${recordDisplayTitle(activeSlug, row)}`}
                                checked={isChecked}
                                onChange={() => toggleSelectRow(id)}
                              />
                            </td>
                            <td>
                              <Link href={href} style={{ fontWeight: 600, textDecoration: 'none' }}>
                                {recordDisplayTitle(activeSlug, row)}
                              </Link>
                            </td>
                            {customFields.slice(0, 4).map((f) => {
                              const v = vals[String(f.slug)];
                              const isMoney = f.field_type === 'money';
                              return (
                                <td
                                  key={String(f.slug)}
                                  className={isMoney || f.field_type === 'date' ? 'crm-num' : ''}
                                  style={isMoney ? { textAlign: 'right', fontWeight: 600 } : undefined}
                                >
                                  {isMoney && typeof v === 'number'
                                    ? formatCurrencyCents(v)
                                    : v !== undefined && v !== null
                                      ? f.field_type === 'select'
                                        ? formatHumanLabel(String(v))
                                        : String(v)
                                      : '—'}
                                </td>
                              );
                            })}
                            <td className="crm-dim" style={{ textAlign: 'right' }}>
                              {String(row.owner_id ?? '—')}
                            </td>
                          </tr>
                        );
                      })}
                </tbody>
              </table>
              <div className="crm-table-footer">
                <span className="crm-mono">
                  {loading
                    ? 'Running crm-kernel keyset scan...'
                    : `Showing 1–${rows.length} of ${rows.length} ${rows.length === 1 ? 'record' : 'records'}`}
                </span>
                <span>Keyset pagination · Zero raw SQL</span>
              </div>
            </div>
          )}

          <CsvImportDialog
            objectSlug={activeSlug}
            open={csvOpen}
            onClose={() => setCsvOpen(false)}
            onImported={() => runQuery(filterAst)}
          />

          <CreateRecordDialog
            open={createOpen}
            initialObjectSlug={activeSlug}
            objects={objects}
            onClose={() => setCreateOpen(false)}
            onCreated={(createdSlug, rec) => {
              const label = recordDisplayTitle(createdSlug, rec);
              if (rec.id) {
                setCreatedBanner({ slug: createdSlug, id: String(rec.id), label });
              }
              if (createdSlug === activeSlug) {
                setRows((prev) => [rec, ...prev.filter((r) => String(r.id) !== String(rec.id))]);
                void runQuery(filterAst);
              }
            }}
          />
        </>
      )}
    </div>
  );
}
