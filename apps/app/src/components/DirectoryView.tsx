'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Code2, Search, Sparkles, Upload, X } from 'lucide-react';
import {
  buildFilterFromChips,
  type FilterChip,
  type FilterNode,
} from '@archwayai/crm-contracts';
import { formatCurrencyCents, formatShortDate, recordDisplayTitle } from '@/lib/format';
import { CsvImportDialog } from './CsvImportDialog';

export function DirectoryView({
  activeSlug,
  objects,
  lists,
  initialRows,
  initialQuery,
  initialChips,
  initialFilterAst,
  dataSource,
}: {
  activeSlug: string;
  objects: Array<Record<string, unknown>>;
  lists: Array<Record<string, unknown>>;
  initialRows: Array<Record<string, unknown>>;
  initialQuery: string;
  initialChips: FilterChip[];
  initialFilterAst: FilterNode | null;
  dataSource: 'live' | 'preview';
}) {
  const [queryText, setQueryText] = useState(initialQuery);
  const [chips, setChips] = useState<FilterChip[]>(initialChips);
  const [filterAst, setFilterAst] = useState<FilterNode | null>(initialFilterAst);
  const [rows, setRows] = useState<Array<Record<string, unknown>>>(initialRows);
  const [showAst, setShowAst] = useState(false);
  const [loading, setLoading] = useState(false);
  const [csvOpen, setCsvOpen] = useState(false);

  const activeObject = objects.find((o) => String(o.slug) === activeSlug);
  const isCustom = String(activeObject?.kind ?? '') === 'custom';
  const customFields = (activeObject?.fields as Array<Record<string, unknown>> | undefined) ?? [];

  const runQuery = async (nextFilter: FilterNode | null, nextSort?: unknown) => {
    setLoading(true);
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

  const navTabs = [
    { slug: 'deal', label: 'Deals' },
    { slug: 'company', label: 'Companies' },
    { slug: 'person', label: 'People' },
    { slug: 'lists', label: `Lists (${lists.length})` },
    ...objects
      .filter((o) => o.kind === 'custom')
      .map((o) => ({ slug: String(o.slug), label: String(o.plural_name) })),
  ];

  const placeholderBySlug: Record<string, string> = {
    deal: 'Ask naturally: e.g. "open deals > $25k in proposal closing this quarter"',
    company: 'Ask naturally: e.g. "customer companies arr>$500k" or "industry:Retail"',
    person: 'Ask naturally: e.g. "warm intros warmest" or "email:@northstarroasters.com"',
  };

  return (
    <div className="crm-page">
      {/* Object switcher + CSV import button */}
      <div className="crm-section-head">
        <div className="crm-tabs" role="tablist" aria-label="CRM Directory Objects">
          {navTabs.map((t) => (
            <Link
              key={t.slug}
              href={`/directory/${t.slug}`}
              className="crm-tab"
              data-active={activeSlug === t.slug}
            >
              {t.label}
            </Link>
          ))}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          {activeSlug !== 'lists' && (
            <button type="button" className="crm-btn" onClick={() => setCsvOpen(true)}>
              <Upload size={14} /> Import CSV
            </button>
          )}
          <span className="crm-pill">
            {dataSource === 'live' && <span className="crm-live-dot" aria-hidden="true" />}
            {dataSource === 'live' ? 'Live' : 'Preview'}
          </span>
        </div>
      </div>

      {/* Folk-style Curated Lists Tab */}
      {activeSlug === 'lists' ? (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(18rem, 1fr))', gap: '1rem' }}>
          {lists.length === 0 ? (
            <div className="crm-card">
              <p className="crm-muted" style={{ margin: 0 }}>
                No curated lists yet. Define lists in your CRM config pack or sync a cohort from{' '}
                <span className="crm-mono">connections-cdp</span>.
              </p>
            </div>
          ) : (
            lists.map((l) => (
              <div key={String(l.slug)} className="crm-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong>{String(l.name)}</strong>
                  <span className="crm-pill crm-mono">{String(l.entry_count ?? 0)}</span>
                </div>
                <div className="crm-muted" style={{ fontSize: '0.8125rem' }}>
                  Slug: <span className="crm-mono">{String(l.slug)}</span> · Target:{' '}
                  <span className="crm-mono">{String(l.target_object_slug)}</span>
                </div>
                <div>
                  <Link href={`/directory/${String(l.target_object_slug)}`} className="crm-btn">
                    Browse{' '}
                    {String(l.target_object_slug) === 'company'
                      ? 'Companies'
                      : String(l.target_object_slug) === 'person'
                        ? 'People'
                        : `${String(l.target_object_slug)}s`}{' '}
                    →
                  </Link>
                </div>
              </div>
            ))
          )}
        </div>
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
                  border: '1px solid var(--ds-line-strong)',
                  borderRadius: 'var(--ds-radius-sm)',
                  backgroundColor: 'var(--ds-ground)',
                }}
              >
                <Sparkles size={15} style={{ color: 'var(--ds-brand)', flexShrink: 0 }} />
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
                className="crm-btn"
                onClick={() => setShowAst((v) => !v)}
                aria-expanded={showAst}
              >
                <Code2 size={14} /> AST
              </button>
            </form>

            {chips.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                {chips.map((chip) => (
                  <span key={chip.id} className="crm-chip">
                    <span>{chip.label}</span>
                    <button
                      type="button"
                      aria-label={`Remove filter ${chip.label}`}
                      onClick={() => removeChip(chip.id)}
                    >
                      <X size={13} />
                    </button>
                  </span>
                ))}
                <button
                  type="button"
                  className="crm-btn crm-btn-ghost"
                  style={{ minHeight: '1.75rem', fontSize: '0.75rem' }}
                  onClick={() => {
                    setChips([]);
                    setFilterAst(null);
                    setQueryText('');
                    runQuery(null);
                  }}
                >
                  Clear all
                </button>
              </div>
            )}

            {showAst && (
              <pre
                className="crm-mono"
                style={{
                  margin: 0,
                  padding: '0.75rem',
                  borderRadius: 'var(--ds-radius-xs)',
                  backgroundColor: 'var(--ds-subtle)',
                  fontSize: '0.75rem',
                  overflowX: 'auto',
                }}
              >
                {JSON.stringify(filterAst ?? { filter: null, note: 'Unfiltered crm-kernel keyset scan' }, null, 2)}
              </pre>
            )}
          </section>

          {/* Fast Paginated Calm Table */}
          <div className="crm-table-wrap">
            <table className="crm-table">
              <thead>
                {activeSlug === 'deal' && (
                  <tr>
                    <th>Deal</th>
                    <th>Stage</th>
                    <th>Status</th>
                    <th>Amount</th>
                    <th>Close Date</th>
                    <th>Owner</th>
                  </tr>
                )}
                {activeSlug === 'company' && (
                  <tr>
                    <th>Company</th>
                    <th>Domain</th>
                    <th>Industry</th>
                    <th>ARR</th>
                    <th>Lifecycle</th>
                    <th>Owner</th>
                  </tr>
                )}
                {activeSlug === 'person' && (
                  <tr>
                    <th>Person</th>
                    <th>Title</th>
                    <th>Email</th>
                    <th>Warmth</th>
                    <th>Consent</th>
                    <th>Owner</th>
                  </tr>
                )}
                {isCustom && (
                  <tr>
                    <th>Record</th>
                    {customFields.slice(0, 4).map((f) => (
                      <th key={String(f.slug)}>{String(f.label ?? f.slug)}</th>
                    ))}
                    <th>Owner</th>
                  </tr>
                )}
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="crm-muted" style={{ textAlign: 'center', padding: '2rem' }}>
                      No matching {activeSlug} records. Try clearing a filter chip or importing a CSV.
                    </td>
                  </tr>
                ) : (
                  rows.map((row) => {
                    const id = String(row.id);
                    const href = `/records/${activeSlug}/${id}`;

                    if (activeSlug === 'deal') {
                      return (
                        <tr key={id}>
                          <td>
                            <Link href={href} style={{ fontWeight: 600, textDecoration: 'none' }}>
                              {String(row.title)}
                            </Link>
                          </td>
                          <td>
                            <span className="crm-pill">{String(row.stage_slug)}</span>
                          </td>
                          <td>{String(row.status)}</td>
                          <td className="crm-num">
                            {formatCurrencyCents(Number(row.amount_cents ?? 0), String(row.currency ?? 'USD'))}
                          </td>
                          <td className="crm-num">{formatShortDate(row.close_date ? String(row.close_date) : null)}</td>
                          <td className="crm-muted">{String(row.owner_id ?? '—')}</td>
                        </tr>
                      );
                    }

                    if (activeSlug === 'company') {
                      const lifecycle = String(row.lifecycle_stage ?? 'prospect');
                      return (
                        <tr key={id}>
                          <td>
                            <Link href={href} style={{ fontWeight: 600, textDecoration: 'none' }}>
                              {String(row.name)}
                            </Link>
                          </td>
                          <td className="crm-mono crm-muted">{String(row.domain_norm ?? '—')}</td>
                          <td>{String(row.industry ?? '—')}</td>
                          <td className="crm-num">
                            {row.arr_cents
                              ? formatCurrencyCents(Number(row.arr_cents), String(row.currency ?? 'USD'))
                              : '—'}
                          </td>
                          <td>
                            <span className={`crm-pill ${lifecycle === 'customer' ? 'crm-pill-ok' : ''}`}>
                              {lifecycle.charAt(0).toUpperCase() + lifecycle.slice(1)}
                            </span>
                          </td>
                          <td className="crm-muted">{String(row.owner_id ?? '—')}</td>
                        </tr>
                      );
                    }

                    if (activeSlug === 'person') {
                      const score = Number(row.relationship_score ?? 0);
                      return (
                        <tr key={id}>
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
                                score >= 70 ? 'crm-pill-ok' : score >= 45 ? 'crm-pill-brand' : ''
                              }`}
                            >
                              {score}/100
                            </span>
                          </td>
                          <td>{String(row.consent_state ?? 'unknown')}</td>
                          <td className="crm-muted">{String(row.owner_id ?? '—')}</td>
                        </tr>
                      );
                    }

                    const vals = (row.values_json as Record<string, unknown> | undefined) ?? {};
                    return (
                      <tr key={id}>
                        <td>
                          <Link href={href} style={{ fontWeight: 600, textDecoration: 'none' }}>
                            {recordDisplayTitle(activeSlug, row)}
                          </Link>
                        </td>
                        {customFields.slice(0, 4).map((f) => {
                          const v = vals[String(f.slug)];
                          return (
                            <td key={String(f.slug)} className={f.field_type === 'money' ? 'crm-num' : ''}>
                              {f.field_type === 'money' && typeof v === 'number'
                                ? formatCurrencyCents(v)
                                : v !== undefined && v !== null
                                  ? String(v)
                                  : '—'}
                            </td>
                          );
                        })}
                        <td className="crm-muted">{String(row.owner_id ?? '—')}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <CsvImportDialog
            objectSlug={activeSlug}
            open={csvOpen}
            onClose={() => setCsvOpen(false)}
            onImported={() => runQuery(filterAst)}
          />
        </>
      )}
    </div>
  );
}
