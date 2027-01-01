'use client';

import { Checkbox, Disclosure } from '@archwayai/ui/ui';
import { useMemo, useState, type CSSProperties } from 'react';
import Link from 'next/link';
import {Button, SidePanel} from '@archwayai/ui/ui';

import {
  formatCanonicalMoney,
  isValidIsoCurrency,
  type AskArtifactChart,
  type AskArtifactTable,
  type AskSchemaProposal,
} from '@archwayai/crm-contracts';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ExternalLink,
} from 'lucide-react';
import { formatCurrencyCents, formatHumanLabel, formatShortDate } from '@/lib/format';
import { asObject, asText, crmRequest, errorMessage } from './RevenueAgentDrawer';

const SAFE_RELATIVE_PATH_RE = /^\/[a-zA-Z0-9/_-]*$/;
const SAFE_CHART_HREF_RE = /^\/[a-zA-Z0-9/_-]+(\?[a-zA-Z0-9_=&%-]+)?$/;

/** Sanitizes model- or API-provided relative links against protocol/origin escapes and API paths. */
export function sanitizeSafeRelativePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const path = raw.trim();
  if (!path || path.startsWith('//') || /^\/api(\/|$)/i.test(path)) return null;
  return SAFE_RELATIVE_PATH_RE.test(path) ? path : null;
}

function sanitizeSafeChartHref(raw: unknown): string | null {
  const strict = sanitizeSafeRelativePath(raw);
  if (strict) return strict;
  if (typeof raw !== 'string') return null;
  const path = raw.trim();
  if (!path || path.startsWith('//') || /^\/api(\/|$)/i.test(path)) return null;
  const stage = /^\/deals\?stage=([a-z0-9_-]+)$/.exec(path)?.[1];
  if (stage && !['null','empty'].includes(stage)) {
    return '/directory/deal?q=' + encodeURIComponent('status:open stage:' + stage);
  }
  if (path.startsWith('/deals?')) return null;
  return SAFE_CHART_HREF_RE.test(path) ? path : null;
}

function badgeToneClass(raw: string): string {
  const key = raw.trim().toLowerCase();
  if (
    key === 'very_strong' ||
    key === 'strong' ||
    key === 'rising' ||
    key === 'closed_won' ||
    key === 'customer' ||
    key === 'completed' ||
    key === 'active'
  ) {
    return 'crm-pill crm-pill-ok';
  }
  if (
    key === 'warm' ||
    key === 'negotiation' ||
    key === 'proposal' ||
    key === 'cooling' ||
    key === 'at_risk' ||
    key === 'sample_review'
  ) {
    return 'crm-pill crm-pill-warn';
  }
  if (key === 'cold' || key === 'weak' || key === 'closed_lost' || key === 'rotting' || key === 'failed') {
    return 'crm-pill crm-pill-danger';
  }
  return 'crm-pill';
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function extractLinkCell(
  row: Record<string, unknown>,
  colKey: string,
): { label: string; href: string | null } {
  const raw = row[colKey];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const label = asText(obj.label, obj.title, obj.name) || '—';
    const href = sanitizeSafeRelativePath(obj.href);
    return { label, href };
  }
  const label = raw === null || raw === undefined || String(raw).trim() === '' ? '—' : String(raw);
  const candidateHref = row[`${colKey}_href`] ?? row.href;
  return { label, href: sanitizeSafeRelativePath(candidateHref) };
}

function comparableCellValue(
  row: Record<string, unknown>,
  colKey: string,
  format: AskArtifactTable['columns'][number]['format'],
): number | string | null {
  const raw = row[colKey];
  if (raw === null || raw === undefined || raw === '' || raw === '—') return null;
  if (format === 'currency_cents' || format === 'number') {
    return toFiniteNumber(raw);
  }
  if (format === 'link' && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    return (asText(obj.label, obj.title, obj.name) || '').toLowerCase();
  }
  return String(raw).toLowerCase();
}

export function AskArtifactTableCard({ artifact }: { artifact: AskArtifactTable }) {
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  const handleToggleSort = (key: string) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir('asc');
    }
  };

  const sortedRows = useMemo(() => {
    if (!sortKey) return artifact.rows;
    const col = artifact.columns.find((c) => c.key === sortKey);
    const fmt = col?.format ?? 'text';
    return [...artifact.rows].sort((a, b) => {
      const va = comparableCellValue(a, sortKey, fmt);
      const vb = comparableCellValue(b, sortKey, fmt);
      if (va === null && vb === null) return 0;
      if (va === null) return 1;
      if (vb === null) return -1;
      let cmp = 0;
      if (typeof va === 'number' && typeof vb === 'number') {
        cmp = va - vb;
      } else {
        cmp = String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: 'base' });
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }, [artifact.columns, artifact.rows, sortDir, sortKey]);

  const stageSummary = artifact.object_slug === 'deal' &&
    /^title,stage,(days|days_in_stage),owner,amount$/.test(artifact.columns.map(col => col.key).join(','));
  return (
    <section
      className="crm-table-wrap"
      aria-label={artifact.title}
      style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' }}
    >
      <div style={{ width: '100%', maxWidth: '100%', overflowX: 'auto' }}>
        <table className={stageSummary ? "crm-table crm-stage-summary" : "crm-table"} style={{ fontSize: stageSummary ? '0.875rem' : '0.8125rem' }}>
          <thead>
            <tr>
              {artifact.columns.map((col) => {
                const isActive = sortKey === col.key;
                const isNumeric = col.format === 'currency_cents' || (col.format === 'number' && !['days','days_in_stage'].includes(col.key));
                return (
                  <th
                    key={col.key}
                    scope="col"
                    aria-sort={isActive ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                    style={{ textAlign: isNumeric ? 'right' : 'left' }}
                  >
                    <button
                      type="button"
                      className="crm-sort-btn"
                      onClick={() => handleToggleSort(col.key)}
                      style={{
                        justifyContent: isNumeric ? 'flex-end' : 'flex-start',
                        width: '100%',
                        color: isActive ? 'var(--ds-foreground)' : undefined,
                        fontWeight: isActive ? 500 : 400,
                      }}
                    >
                      <span>{artifact.object_slug === 'deal' && ['days','days_in_stage'].includes(col.key) ? 'In this stage' : col.label}</span>
                      {isActive ? (
                        sortDir === 'asc' ? (
                          <ArrowUp size={12} aria-hidden="true" />
                        ) : (
                          <ArrowDown size={12} aria-hidden="true" />
                        )
                      ) : null}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {sortedRows.length === 0 ? (
              <tr>
                <td colSpan={artifact.columns.length} className="crm-muted" style={{ textAlign: 'center', padding: '1.25rem' }}>
                  No matching rows returned.
                </td>
              </tr>
            ) : (
              sortedRows.map((row, rowIndex) => {
                const rowKey = asText(row.id) || `row-${rowIndex}`;
                return (
                  <tr key={rowKey}>
                    {artifact.columns.map((col) => {
                      const rawVal = row[col.key];
                      if (artifact.object_slug === 'deal') {
                        if (['days','days_in_stage'].includes(col.key)) {
                          const days = toFiniteNumber(rawVal);
                          const limit = toFiniteNumber(row.rotting_days ?? row.stage_limit_days);
                          return <td key={col.key} style={{textAlign:'left',color:days !== null && limit !== null && days > limit ? 'var(--ds-danger)' : undefined}}>
                            {days === null ? '—' : days + (days === 1 ? ' day' : ' days') + (limit === null ? '' : ', limit ' + limit)}
                          </td>;
                        }
                        if (col.key === 'owner' && typeof rawVal === 'string' && rawVal.trim()) {
                          return <td key={col.key}><span className="crm-initials" aria-hidden>{rawVal.trim().split(/\s+/).slice(0,2).map(word=>word[0]).join('')}</span>{rawVal}</td>;
                        }
                        if (col.key === 'title' && typeof rawVal === 'string' && row.company_name && col.format !== 'link') {
                          return <td key={col.key}><span>{asText(row.company_name)}</span><div className="crm-muted">{rawVal}</div></td>;
                        }
                      }
                      if (col.format === 'link') {
                        const { label, href } = extractLinkCell(row, col.key);
                        return (
                          <td key={col.key} style={{ maxWidth: '18rem', overflowWrap: 'anywhere' }}>
                            {href ? (
                              <Link
                                href={href}
                                style={{
                                  color: 'var(--ds-foreground)',
                                  fontWeight: 500,
                                  textDecoration: 'underline',
                                  textDecorationColor: 'var(--ds-line-strong)',
                                  textUnderlineOffset: '2px',
                                }}
                              >
                                {label}
                              </Link>
                            ) : (
                              <span style={{ fontWeight: 500 }}>{label}</span>
                            )}
                          </td>
                        );
                      }
                      if (col.format === 'currency_cents') {
                        const num = toFiniteNumber(rawVal);
                        const rowCurrency =
                          extractIsoCurrency(row[`${col.key}_currency`]) ??
                          extractIsoCurrency(row.currency) ??
                          'USD';
                        return (
                          <td key={col.key} className="crm-num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                            {num === null ? '—' : formatCurrencyCents(num, rowCurrency)}
                          </td>
                        );
                      }
                      if (col.format === 'number') {
                        const num = toFiniteNumber(rawVal);
                        return (
                          <td key={col.key} className="crm-num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                            {num === null ? '—' : new Intl.NumberFormat('en-US').format(num)}
                          </td>
                        );
                      }
                      if (col.format === 'date') {
                        const text = typeof rawVal === 'string' ? rawVal.trim() : '';
                        return (
                          <td key={col.key} className="crm-num" style={{ whiteSpace: 'nowrap', color: 'var(--ds-muted)' }}>
                            {!text || text === '—' ? '—' : formatShortDate(text)}
                          </td>
                        );
                      }
                      if (col.format === 'badge') {
                        const text = rawVal === null || rawVal === undefined ? '' : String(rawVal).trim();
                        return (
                          <td key={col.key} style={{ whiteSpace: 'nowrap' }}>
                            {text ? (
                              <span className={badgeToneClass(text)}>{formatHumanLabel(text)}</span>
                            ) : (
                              <span className="crm-dim">—</span>
                            )}
                          </td>
                        );
                      }
                      const text = rawVal === null || rawVal === undefined || String(rawVal).trim() === '' ? '—' : String(rawVal);
                      return (
                        <td key={col.key} style={{ color: stageSummary ? 'var(--ds-foreground)' : 'var(--ds-muted)', maxWidth: '16rem', overflowWrap: 'anywhere' }}>
                          {text}
                        </td>
                      );
                    })}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function extractIsoCurrency(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) && isValidIsoCurrency(code) ? code : null;
}

function extractCurrencyFromLabel(label: string): string | null {
  const match = /\(([A-Z]{3})\)\s*$/i.exec(label.trim());
  return match ? extractIsoCurrency(match[1]) : null;
}

function extractSingleCurrencyFromSubtitle(subtitle: string | undefined): string | null {
  if (!subtitle) return null;
  if (/\([A-Z]{3}\s*,/i.test(subtitle)) return null;
  const match = /(?:·|in)\s+([A-Z]{3})\s*$/i.exec(subtitle.trim());
  return match ? extractIsoCurrency(match[1]) : null;
}

function resolveChartSeriesCurrency(
  item: AskArtifactChart['series'][number],
  artifact: AskArtifactChart,
): string {
  const itemCurrency = extractIsoCurrency((item as Record<string, unknown>).currency);
  if (itemCurrency) return itemCurrency;
  const labelCurrency = extractCurrencyFromLabel(item.label);
  if (labelCurrency) return labelCurrency;
  const artifactCurrency = extractIsoCurrency((artifact as Record<string, unknown>).currency);
  if (artifactCurrency) return artifactCurrency;
  const subtitleCurrency = extractSingleCurrencyFromSubtitle(artifact.subtitle);
  if (subtitleCurrency) return subtitleCurrency;
  return 'USD';
}

function formatChartValue(value: number, unit: AskArtifactChart['unit'], currency = 'USD'): string {
  const safe = Number.isFinite(value) ? value : 0;
  if (unit === 'currency_cents') return formatCurrencyCents(safe, currency);
  if (unit === 'percent') return `${Number.isInteger(safe) ? safe : safe.toFixed(1)}%`;
  return new Intl.NumberFormat('en-US').format(safe);
}

function formatAxisTick(value: number, unit: AskArtifactChart['unit'], currency = 'USD', multiCurrency = false): string {
  const safe = Number.isFinite(value) ? value : 0;
  if (unit === 'currency_cents') {
    if (multiCurrency) return '';
    return formatCanonicalMoney(safe, currency, { compact: true });
  }
  if (unit === 'percent') return `${Math.round(safe)}%`;
  if (Math.abs(safe) >= 1_000) return `${(safe / 1_000).toFixed(1)}k`;
  return String(Math.round(safe));
}

function truncateLabel(label: string, maxChars: number): string {
  return label.length > maxChars ? `${label.slice(0, Math.max(1, maxChars - 1))}…` : label;
}

function formatSecondarySummary(secondaryValue: number, unit: AskArtifactChart['unit'], currency = 'USD'): string {
  if (unit === 'currency_cents') {
    return `${new Intl.NumberFormat('en-US').format(secondaryValue)} ${secondaryValue === 1 ? 'record' : 'records'}`;
  }
  return formatChartValue(secondaryValue, unit, currency);
}

export function AskArtifactChartCard({ artifact }: { artifact: AskArtifactChart }) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const series = artifact.series.filter(item => Number.isFinite(item.value));
  const missing = artifact.series.filter(item => !Number.isFinite(item.value));
  const itemCurrencies = series.map((item) => resolveChartSeriesCurrency(item, artifact));
  const uniqueCurrencies = new Set(itemCurrencies);
  const hasMixedCurrencies = artifact.unit === 'currency_cents' && uniqueCurrencies.size > 1;
  const singleCurrency = uniqueCurrencies.size === 1 ? [...uniqueCurrencies][0]! : 'USD';
  const destinations = new Set(series.map(item => sanitizeSafeChartHref(item.href)));
  const [destination] = destinations;
  const pipeline = destinations.size === 1 && destination?.startsWith('/directory/deal?q=') ? destination : null;
  const hasSecondary = series.some((s) => typeof s.secondary_value === 'number' && Number.isFinite(s.secondary_value));
  const activeItem = activeIndex !== null ? series[activeIndex] ?? null : null;
  const activeCurrency = activeIndex !== null ? itemCurrencies[activeIndex] ?? singleCurrency : singleCurrency;
  const activeHref = activeItem ? sanitizeSafeChartHref(activeItem.href) : null;

  const horizontal = artifact.chart_type === 'bar' && series.length > 0 && series.every(item => item.value >= 0);
  const chartBody = (() => {
    if (horizontal) {
      const maximum = Math.max(1, ...series.map(item => item.value));
      const maxByCurrency = new Map<string, number>();
      if (hasMixedCurrencies) {
        series.forEach((item, index) => {
          const cur = itemCurrencies[index]!;
          maxByCurrency.set(cur, Math.max(maxByCurrency.get(cur) ?? 1, item.value));
        });
      }
      return series.map((item, index) => {
        const href = sanitizeSafeChartHref(item.href);
        const pipeline = href?.startsWith('/directory/deal?q=');
        const itemCurrency = itemCurrencies[index] ?? singleCurrency;
        const barMax = hasMixedCurrencies ? (maxByCurrency.get(itemCurrency) ?? 1) : maximum;
        return <div className="crm-stage-bar" key={index}>
          {href ? <Link href={href} aria-label={(pipeline ? 'Open pipeline · ' : 'Open · ') + item.label}>{item.label}</Link> : <span>{item.label}</span>}
          <div><div style={{width:item.value / barMax * 100 + '%'}}/></div>
          <span>{typeof item.secondary_value === 'number' && formatSecondarySummary(item.secondary_value, artifact.unit, itemCurrency)}</span>
          <strong>{formatChartValue(item.value, artifact.unit, itemCurrency)}</strong>
        </div>;
      });
    }
    if (series.length === 0) {
      return (
        <div className="crm-muted" style={{ padding: '1.5rem 0', textAlign: 'center' }}>
          No chart data available.
        </div>
      );
    }

    if (artifact.chart_type === 'funnel') {
      const width = 560;
      const rowH = 38;
      const padTop = 12;
      const padBottom = 12;
      const height = Math.max(140, padTop + padBottom + series.length * rowH);
      const maxVal = Math.max(...series.map((s) => Math.max(0, s.value)), 1);
      const topVal = Math.max(series[0]?.value ?? maxVal, 1);
      const funnelCenterX = 250;
      const maxBarW = 310;

      return (
        <svg
          role="img"
          aria-label={artifact.title}
          viewBox={`0 0 ${width} ${height}`}
          style={{ width: '100%', height: 'auto', display: 'block' }}
        >
          <title>{artifact.title}</title>
          {series.map((item, idx) => {
            const val = Math.max(0, item.value);
            const nextVal = idx < series.length - 1 ? Math.max(0, series[idx + 1]!.value) : val * 0.82;
            const wTop = Math.max(58, (val / maxVal) * maxBarW);
            const wBot = Math.max(48, (Math.min(val, nextVal) / maxVal) * maxBarW);
            const y0 = padTop + idx * rowH + 3;
            const y1 = y0 + rowH - 8;
            const isActive = activeIndex === idx;
            const opacity = activeIndex !== null && !isActive ? 0.42 : Math.max(0.42, 1 - idx * 0.11);
            const pct = Math.round((val / topVal) * 100);
            const points = [
              `${funnelCenterX - wTop / 2},${y0}`,
              `${funnelCenterX + wTop / 2},${y0}`,
              `${funnelCenterX + wBot / 2},${y1}`,
              `${funnelCenterX - wBot / 2},${y1}`,
            ].join(' ');

            return (
              <g
                key={`${item.label}-${idx}`}
                tabIndex={0}
                style={{ cursor: 'pointer', outline: 'none' }}
                onMouseEnter={() => setActiveIndex(idx)}
                onMouseLeave={() => setActiveIndex(null)}
                onFocus={() => setActiveIndex(idx)}
                onBlur={() => setActiveIndex(null)}
              >
                <polygon
                  points={points}
                  fill={isActive ? 'var(--ds-foreground)' : 'var(--ds-accent)'}
                  fillOpacity={isActive ? 0.92 : opacity}
                  stroke="var(--ds-card)"
                  strokeWidth={1.5}
                />
                <text
                  x={12}
                  y={(y0 + y1) / 2 + 4}
                  fontSize="11"
                  fontWeight={isActive ? 600 : 500}
                  fill={isActive ? 'var(--ds-foreground)' : 'var(--ds-muted)'}
                >
                  {truncateLabel(item.label, 14)}
                </text>
                <text
                  x={width - 12}
                  y={(y0 + y1) / 2 + 4}
                  textAnchor="end"
                  fontSize="11"
                  fontWeight={600}
                  fill="var(--ds-foreground)"
                  style={{ fontFamily: 'var(--font-geist-mono), monospace' }}
                >
                  {formatChartValue(item.value, artifact.unit, itemCurrencies[idx] ?? singleCurrency)}{hasMixedCurrencies ? '' : ` (${pct}%)`}
                </text>
              </g>
            );
          })}
        </svg>
      );
    }

    if (artifact.chart_type === 'bar' && series.length > 7) {
      const width = 560;
      const rowH = 30;
      const padLeft = 148;
      const padRight = 88;
      const padY = 12;
      const plotW = width - padLeft - padRight;
      const height = padY * 2 + series.length * rowH;
      const maxVal = Math.max(...series.map((s) => Math.max(0, s.value)), 1);

      return (
        <svg
          role="img"
          aria-label={artifact.title}
          viewBox={`0 0 ${width} ${height}`}
          style={{ width: '100%', height: 'auto', display: 'block' }}
        >
          <title>{artifact.title}</title>
          {[0.25, 0.5, 0.75, 1].map((t) => {
            const x = padLeft + t * plotW;
            return (
              <line
                key={t}
                x1={x}
                x2={x}
                y1={padY}
                y2={height - padY}
                stroke="var(--ds-line)"
                strokeDasharray="3 3"
              />
            );
          })}
          {series.map((item, idx) => {
            const y = padY + idx * rowH;
            const barW = Math.max(3, (Math.max(0, item.value) / maxVal) * plotW);
            const isActive = activeIndex === idx;
            const dimmed = activeIndex !== null && !isActive;

            return (
              <g
                key={`${item.label}-${idx}`}
                tabIndex={0}
                style={{ cursor: 'pointer', outline: 'none' }}
                onMouseEnter={() => setActiveIndex(idx)}
                onMouseLeave={() => setActiveIndex(null)}
                onFocus={() => setActiveIndex(idx)}
                onBlur={() => setActiveIndex(null)}
              >
                <rect x={0} y={y} width={width} height={rowH} fill="transparent" />
                <text
                  x={padLeft - 10}
                  y={y + rowH / 2 + 4}
                  textAnchor="end"
                  fontSize="11"
                  fontWeight={isActive ? 600 : 400}
                  fill={isActive ? 'var(--ds-foreground)' : 'var(--ds-muted)'}
                >
                  {truncateLabel(item.label, 20)}
                </text>
                <rect
                  x={padLeft}
                  y={y + 6}
                  width={barW}
                  height={rowH - 12}
                  rx={4}
                  fill={isActive ? 'var(--ds-foreground)' : 'var(--ds-accent)'}
                  fillOpacity={dimmed ? 0.35 : 0.9}
                />
                <text
                  x={padLeft + barW + 8}
                  y={y + rowH / 2 + 4}
                  fontSize="11"
                  fontWeight={isActive ? 600 : 500}
                  fill="var(--ds-foreground)"
                  style={{ fontFamily: 'var(--font-geist-mono), monospace' }}
                >
                  {formatChartValue(item.value, artifact.unit, itemCurrencies[idx] ?? singleCurrency)}
                </text>
              </g>
            );
          })}
        </svg>
      );
    }

    const width = 560;
    const height = 224;
    const padLeft = 62;
    const padRight = 18;
    const padTop = 22;
    const padBottom = 38;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;

    const isStacked = artifact.chart_type === 'stacked_bar';
    const maxVal = Math.max(
      ...series.map((s) => {
        const primary = Math.max(0, s.value);
        const secondary = Math.max(0, s.secondary_value ?? 0);
        if (isStacked) return primary + secondary;
        if (artifact.chart_type === 'line' || artifact.chart_type === 'area') {
          return Math.max(primary, secondary);
        }
        return primary;
      }),
      1,
    );

    const gridSteps = [0, 0.25, 0.5, 0.75, 1];
    const yFor = (val: number) => padTop + plotH - (Math.max(0, val) / maxVal) * plotH;

    if (artifact.chart_type === 'line' || artifact.chart_type === 'area') {
      const stepX = series.length > 1 ? plotW / (series.length - 1) : 0;
      const xFor = (idx: number) => (series.length === 1 ? padLeft + plotW / 2 : padLeft + idx * stepX);
      const primaryPoints = series.map((s, i) => ({ x: xFor(i), y: yFor(s.value) }));
      const lineD = primaryPoints
        .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
        .join(' ');
      const areaD =
        primaryPoints.length > 0
          ? `${lineD} L ${primaryPoints[primaryPoints.length - 1]!.x.toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${primaryPoints[0]!.x.toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`
          : '';
      const secondaryPoints = hasSecondary
        ? series
            .map((s, i) => (typeof s.secondary_value === 'number' ? { x: xFor(i), y: yFor(s.secondary_value) } : null))
            .filter((pt): pt is { x: number; y: number } => pt !== null)
        : [];
      const secondaryD = secondaryPoints
        .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
        .join(' ');

      const labelStride = Math.max(1, Math.ceil(series.length / 6));

      return (
        <svg
          role="img"
          aria-label={artifact.title}
          viewBox={`0 0 ${width} ${height}`}
          style={{ width: '100%', height: 'auto', display: 'block' }}
        >
          <title>{artifact.title}</title>
          {gridSteps.map((t) => {
            const y = padTop + plotH * (1 - t);
            return (
              <g key={t}>
                <line
                  x1={padLeft}
                  x2={width - padRight}
                  y1={y}
                  y2={y}
                  stroke="var(--ds-line)"
                  strokeDasharray={t === 0 ? undefined : '3 3'}
                />
                <text
                  x={padLeft - 8}
                  y={y + 4}
                  textAnchor="end"
                  fontSize="10"
                  fill="var(--ds-dim)"
                  style={{ fontFamily: 'var(--font-geist-mono), monospace' }}
                >
                  {formatAxisTick(maxVal * t, artifact.unit, singleCurrency, hasMixedCurrencies)}
                </text>
              </g>
            );
          })}

          {artifact.chart_type === 'area' && areaD && (
            <path d={areaD} fill="var(--ds-accent)" fillOpacity={0.14} />
          )}
          {lineD && (
            <path d={lineD} fill="none" stroke="var(--ds-accent)" strokeWidth={2.25} strokeLinejoin="round" />
          )}
          {secondaryD && (
            <path
              d={secondaryD}
              fill="none"
              stroke="var(--ds-foreground)"
              strokeWidth={1.75}
              strokeDasharray="4 3"
              strokeOpacity={0.75}
            />
          )}

          {series.map((item, idx) => {
            const pt = primaryPoints[idx]!;
            const isActive = activeIndex === idx;
            const showTick = idx % labelStride === 0 || idx === series.length - 1;
            const hitW = series.length > 1 ? Math.max(18, stepX) : plotW;

            return (
              <g
                key={`${item.label}-${idx}`}
                tabIndex={0}
                style={{ cursor: 'pointer', outline: 'none' }}
                onMouseEnter={() => setActiveIndex(idx)}
                onMouseLeave={() => setActiveIndex(null)}
                onFocus={() => setActiveIndex(idx)}
                onBlur={() => setActiveIndex(null)}
              >
                <rect
                  x={Math.max(padLeft, pt.x - hitW / 2)}
                  y={padTop}
                  width={hitW}
                  height={plotH + padBottom}
                  fill="transparent"
                />
                {isActive && (
                  <line
                    x1={pt.x}
                    x2={pt.x}
                    y1={padTop}
                    y2={padTop + plotH}
                    stroke="var(--ds-foreground)"
                    strokeOpacity={0.25}
                    strokeDasharray="2 2"
                  />
                )}
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={isActive ? 5.5 : 3.5}
                  fill={isActive ? 'var(--ds-foreground)' : 'var(--ds-accent)'}
                  stroke="var(--ds-card)"
                  strokeWidth={2}
                />
                {isActive && (
                  <text
                    x={Math.min(width - padRight - 4, Math.max(padLeft + 4, pt.x))}
                    y={Math.max(13, pt.y - 10)}
                    textAnchor="middle"
                    fontSize="10.5"
                    fontWeight={600}
                    fill="var(--ds-foreground)"
                    style={{ fontFamily: 'var(--font-geist-mono), monospace' }}
                  >
                    {formatChartValue(item.value, artifact.unit, itemCurrencies[idx] ?? singleCurrency)}
                  </text>
                )}
                {showTick && (
                  <text
                    x={pt.x}
                    y={height - 12}
                    textAnchor="middle"
                    fontSize="10.5"
                    fill={isActive ? 'var(--ds-foreground)' : 'var(--ds-dim)'}
                    fontWeight={isActive ? 600 : 400}
                  >
                    {truncateLabel(item.label, 12)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      );
    }

    // Vertical bar or stacked_bar
    const slotW = plotW / series.length;
    const barW = Math.min(48, Math.max(14, slotW * 0.58));

    return (
      <svg
        role="img"
        aria-label={artifact.title}
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: '100%', height: 'auto', display: 'block' }}
      >
        <title>{artifact.title}</title>
        {gridSteps.map((t) => {
          const y = padTop + plotH * (1 - t);
          return (
            <g key={t}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={y}
                y2={y}
                stroke="var(--ds-line)"
                strokeDasharray={t === 0 ? undefined : '3 3'}
              />
              <text
                x={padLeft - 8}
                y={y + 4}
                textAnchor="end"
                fontSize="10"
                fill="var(--ds-dim)"
                style={{ fontFamily: 'var(--font-geist-mono), monospace' }}
              >
                {formatAxisTick(maxVal * t, artifact.unit, singleCurrency, hasMixedCurrencies)}
              </text>
            </g>
          );
        })}

        {series.map((item, idx) => {
          const cx = padLeft + idx * slotW + slotW / 2;
          const x = cx - barW / 2;
          const primaryVal = Math.max(0, item.value);
          const secondaryVal = isStacked ? Math.max(0, item.secondary_value ?? 0) : 0;
          const primaryH = Math.max(primaryVal > 0 ? 3 : 0, (primaryVal / maxVal) * plotH);
          const secondaryH = isStacked && secondaryVal > 0 ? Math.max(2, (secondaryVal / maxVal) * plotH) : 0;
          const primaryY = padTop + plotH - primaryH;
          const secondaryY = primaryY - secondaryH;
          const topY = isStacked ? secondaryY : primaryY;
          const isActive = activeIndex === idx;
          const dimmed = activeIndex !== null && !isActive;

          return (
            <g
              key={`${item.label}-${idx}`}
              tabIndex={0}
              style={{ cursor: 'pointer', outline: 'none' }}
              onMouseEnter={() => setActiveIndex(idx)}
              onMouseLeave={() => setActiveIndex(null)}
              onFocus={() => setActiveIndex(idx)}
              onBlur={() => setActiveIndex(null)}
            >
              <rect x={padLeft + idx * slotW} y={padTop} width={slotW} height={plotH + padBottom} fill="transparent" />
              <rect
                x={x}
                y={primaryY}
                width={barW}
                height={primaryH}
                rx={secondaryH > 0 ? 2 : 4}
                fill={isActive && !isStacked ? 'var(--ds-foreground)' : 'var(--ds-accent)'}
                fillOpacity={dimmed ? 0.35 : 0.92}
              />
              {isStacked && secondaryH > 0 && (
                <rect
                  x={x}
                  y={secondaryY}
                  width={barW}
                  height={secondaryH}
                  rx={3}
                  fill="var(--ds-foreground)"
                  fillOpacity={dimmed ? 0.3 : 0.82}
                />
              )}
              {isActive && (
                <text
                  x={cx}
                  y={Math.max(13, topY - 7)}
                  textAnchor="middle"
                  fontSize="10.5"
                  fontWeight={600}
                  fill="var(--ds-foreground)"
                  style={{ fontFamily: 'var(--font-geist-mono), monospace' }}
                >
                  {formatChartValue(isStacked ? primaryVal + secondaryVal : primaryVal, artifact.unit, itemCurrencies[idx] ?? singleCurrency)}
                </text>
              )}
              <text
                x={cx}
                y={height - 12}
                textAnchor="middle"
                fontSize="10.5"
                fontWeight={isActive ? 600 : 400}
                fill={isActive ? 'var(--ds-foreground)' : 'var(--ds-dim)'}
              >
                {truncateLabel(item.label, series.length <= 5 ? 14 : 10)}
              </text>
            </g>
          );
        })}
      </svg>
    );
  })();

  const swatchStyle = (color: string): CSSProperties => ({
    width: '8px',
    height: '8px',
    borderRadius: '2px',
    backgroundColor: color,
    display: 'inline-block',
    flexShrink: 0,
  });

  return (
    <section
      className="crm-card"
      aria-label={artifact.title}
      style={{ gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.75rem' }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '0.5rem',
        }}
      >
        <div style={{ display: 'grid', gap: '0.1875rem', minWidth: 0 }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
            <strong style={{ fontSize: '0.9375rem', fontWeight: 600, overflowWrap: 'anywhere' }}>
              {artifact.title}
            </strong>
          </div>
          {artifact.subtitle && (
            <span className="crm-dim" style={{ overflowWrap: 'anywhere' }}>
              {artifact.subtitle}
            </span>
          )}
        </div>
        <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
          {pipeline && <Link className="crm-btn crm-btn-sm" href={pipeline}>Open pipeline</Link>}
          {activeItem && (
            <span
              className="crm-pill"
              style={{
                maxWidth: '100%',
                whiteSpace: 'normal',
                flexWrap: 'wrap',
                borderColor: 'var(--ds-foreground)',
                backgroundColor: 'var(--ds-card)',
                color: 'var(--ds-foreground)',
              }}
            >
              <span>{activeItem.label}:</span>
              <strong className="crm-num">{formatChartValue(activeItem.value, artifact.unit, activeCurrency)}</strong>
              {typeof activeItem.secondary_value === 'number' && (
                <span className="crm-dim">
                  ({formatSecondarySummary(activeItem.secondary_value, artifact.unit, activeCurrency)})
                </span>
              )}
              {activeHref && (
                <Link
                  href={activeHref}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.1875rem',
                    color: 'var(--ds-accent)',
                    textDecoration: 'none',
                    marginLeft: '0.25rem',
                  }}
                >
                  Open <ExternalLink size={11} aria-hidden="true" />
                </Link>
              )}
            </span>
          )}
        </div>
      </div>

      <div style={{ display:'grid', gap:'.5rem', width: '100%', minWidth: 0 }}>{chartBody}</div>

      {missing.map((item, index) => <div className="crm-section-head" key={index}>
        <span>{item.label}</span><strong>Unavailable</strong>
      </div>)}
      {!horizontal && series.length > 0 && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.5rem 1rem',
            paddingTop: '0.5rem',
            borderTop: '1px solid var(--ds-line)',
          }}
        >
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.75rem', fontSize: '0.75rem', color: 'var(--ds-muted)' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <span style={swatchStyle('var(--ds-accent)')} aria-hidden="true" />
              {artifact.unit === 'currency_cents'
                ? hasMixedCurrencies
                  ? 'Value (per currency)'
                  : `Value (${singleCurrency})`
                : artifact.unit === 'percent'
                  ? 'Share (%)'
                  : 'Primary'}
            </span>
            {hasSecondary && (artifact.chart_type === 'stacked_bar' || artifact.chart_type === 'line' || artifact.chart_type === 'area') && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                <span style={swatchStyle('var(--ds-foreground)')} aria-hidden="true" />
                Secondary
              </span>
            )}
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3125rem', minWidth: 0 }}>
            {series.slice(0, 8).map((item, idx) => {
              const safeHref = sanitizeSafeChartHref(item.href);
              const isActive = activeIndex === idx;
              const pillStyle: CSSProperties = {
                borderColor: isActive ? 'var(--ds-foreground)' : undefined,
                backgroundColor: isActive ? 'var(--ds-hover)' : undefined,
                textDecoration: 'none',
                cursor: 'pointer',
              };
              const content = (
                <>
                  <span>{truncateLabel(item.label, 18)}</span>
                  <span className="crm-num" style={{ color: 'var(--ds-muted)' }}>
                    {formatChartValue(item.value, artifact.unit, itemCurrencies[idx] ?? singleCurrency)}
                  </span>
                </>
              );
              if (safeHref) {
                return (
                  <Link
                    key={`${item.label}-${idx}`}
                    href={safeHref}
                    className="crm-chip"
                    style={pillStyle}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onMouseLeave={() => setActiveIndex(null)}
                    onFocus={() => setActiveIndex(idx)}
                    onBlur={() => setActiveIndex(null)}
                  >
                    {content}
                  </Link>
                );
              }
              return (
                <button
                  key={`${item.label}-${idx}`}
                  type="button"
                  className="crm-chip"
                  style={pillStyle}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseLeave={() => setActiveIndex(null)}
                  onFocus={() => setActiveIndex(idx)}
                  onBlur={() => setActiveIndex(null)}
                >
                  {content}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}

export interface SchemaProposalAppliedResult {
  object_slug: string;
  field_slug: string;
  already_exists: boolean;
  revision: number | null;
  prompt?: string;
  backfill_job: Record<string, unknown> | null;
}

type ApplySchemaState =
  | { phase: 'idle' }
  | { phase: 'busy'; withBackfill: boolean }
  | { phase: 'done'; result: SchemaProposalAppliedResult }
  | { phase: 'failed'; message: string };

export function AskSchemaProposalCard({
  proposal,
  onApplied,
}: {
  proposal: AskSchemaProposal;
  onApplied?: (result: SchemaProposalAppliedResult) => void;
}) {
  const [prompt, setPrompt] = useState(proposal.backfill_prompt ?? '');
  const [findNow, setFindNow] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [state, setState] = useState<ApplySchemaState>({ phase: 'idle' });

  const applySchema = async (runBackfill: boolean) => {
    setState({ phase: 'busy', withBackfill: runBackfill });
    try {
      const json = await crmRequest('agent/ask/apply-schema', 'POST', {
        object_slug: proposal.object_slug,
        field_slug: proposal.field_slug,
        label: proposal.label,
        field_type: proposal.field_type,
        ...(proposal.options && proposal.options.length > 0 ? { options: proposal.options } : {}),
        run_backfill: runBackfill,
        ...(runBackfill && prompt.trim() ? { backfill_prompt: prompt.trim() } : {}),
      });
      const appliedObj = asObject(json.applied);
      if (json.object_slug !== proposal.object_slug || json.field_slug !== proposal.field_slug ||
          typeof appliedObj.revision !== 'number') throw Error('Field change unconfirmed.');
      const rawJob = json.backfill_job && typeof json.backfill_job === 'object' && !Array.isArray(json.backfill_job)
        ? (json.backfill_job as Record<string, unknown>)
        : null;
      const result: SchemaProposalAppliedResult = {
        object_slug: asText(json.object_slug) || proposal.object_slug,
        field_slug: asText(json.field_slug) || proposal.field_slug,
        already_exists: appliedObj.already_exists === true,
        revision: typeof appliedObj.revision === 'number' ? appliedObj.revision : null,
        prompt: prompt.trim(),
        backfill_job: rawJob,
      };
      setState({ phase: 'done', result });
      onApplied?.(result);
    } catch (err) {
      setState({ phase: 'failed', message: errorMessage(err) });
    }
  };

  const isBusy = state.phase === 'busy';

  return (
    <section className="crm-change-card" aria-label={`Schema proposal: ${proposal.label}`}>
      <span>New field · {proposal.label}</span>
      <Button variant="secondary" onClick={() => setReviewing(true)}>Review field</Button>
      {reviewing && <SidePanel title="Add a field" onClose={() => {if (!isBusy) setReviewing(false);}}>
      <div className="crm-change-card">
        <strong>{proposal.label}</strong>
        <dl className="crm-plain-facts">
          <dt>Record type</dt><dd>{formatHumanLabel(proposal.object_slug)}</dd>
          <dt>Field type</dt><dd>{formatHumanLabel(proposal.field_type)}</dd>
          <dt>Required</dt><dd>No</dd>
        </dl>
      {proposal.options && proposal.options.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.3125rem' }}>
          <span className="crm-dim">Options:</span>
          {proposal.options.map((opt) => (
            <span key={opt} className="crm-chip">
              {opt}
            </span>
          ))}
        </div>
      )}

      <label className="crm-form-field">Find values later
        <textarea className="crm-textarea" rows={2} value={prompt} disabled={isBusy || state.phase === 'done'} onChange={event=>setPrompt(event.target.value)} />
      </label>
      {state.phase !== 'done' && <label className="crm-checkbox-label"><Checkbox checked={findNow} disabled={isBusy}
        onCheckedChange={value=>setFindNow(value === true)} /> Find values now for up to 50 records, for review</label>}
      <Disclosure summary="For developers"><code>{proposal.object_slug}.{proposal.field_slug}</code><p>{proposal.rationale}</p></Disclosure>
      {state.phase === 'failed' && (
        <div className="crm-gate-callout" role="alert" style={{ overflowWrap: 'anywhere', fontSize: '0.8125rem' }}>
          {state.message}
        </div>
      )}

      {state.phase === 'done' ? (
        <div
          className="crm-subtle-banner"
          role="status"
          style={{
            justifyContent: 'flex-start',
            gap: '0.5rem',
            backgroundColor: 'var(--ds-success-soft)',
            borderColor: 'color-mix(in srgb, var(--ds-success) 26%, transparent)',
            color: 'var(--ds-success)',
          }}
        >
          <Check size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span style={{ overflowWrap: 'anywhere' }}>
            {state.result.already_exists
              ? `${proposal.label} already exists`
              : `Added ${proposal.label}`}
            {state.result.revision !== null ? ` (config rev ${state.result.revision})` : ''}
            {state.result.backfill_job
              ? ` · 1 backfill job created (${state.result.backfill_job.proposed_count ?? 'Not known'} proposed across ${state.result.backfill_job.processed_records ?? 'Not known'} records)`
              : ' · No backfill job returned'}
          </span>
        </div>
      ) : (
        <Button variant="ink" disabled={isBusy} onClick={() => void applySchema(findNow)}>
          {isBusy ? 'Adding field…' : findNow ? 'Add field and find values' : 'Add field'}
        </Button>
      )}
      <Button variant="secondary" disabled={isBusy} onClick={()=>setReviewing(false)}>{state.phase === 'done' ? 'Close' : 'Cancel'}</Button>
      </div>
      </SidePanel>}
    </section>
  );
}
