'use client';

import { useId, useMemo, useState } from 'react';
import { getCurrencyMinorUnitExponent } from '@archwayai/crm-contracts';
import { formatCurrencyCents, formatHumanLabel } from '@/lib/format';

export interface ChartDatum {
  group_key: string | null;
  series_key?: string | null;
  value: number;
  record_count: number;
  currencies?: string[];
}

export type InteractiveChartType = 'line' | 'area' | 'stacked_bar' | 'bar' | 'funnel' | 'pivot';

export interface InteractiveSvgChartProps {
  chartType: InteractiveChartType;
  rows: ChartDatum[];
  metric: string;
  title: string;
  height?: number;
}

interface SeriesSlice {
  seriesKey: string;
  label: string;
  value: number;
  recordCount: number;
  color: string;
}

interface GroupedPoint {
  groupKey: string;
  label: string;
  totalValue: number;
  totalRecords: number;
  currency: string;
  series: SeriesSlice[];
}

interface TooltipState {
  label: string;
  valueText: string;
  recordCount: number;
  metaText?: string;
  series?: SeriesSlice[];
}

const VIEW_W = 560;
const VIEW_H = 220;
const PAD_TOP = 18;
const PAD_RIGHT = 18;
const PAD_BOTTOM = 34;
const PAD_LEFT = 68;
const PLOT_W = VIEW_W - PAD_LEFT - PAD_RIGHT;
const PLOT_H = VIEW_H - PAD_TOP - PAD_BOTTOM;
const Y_BASE = PAD_TOP + PLOT_H;

const SERIES_PALETTE = [
  'var(--ds-brand)',
  'var(--ds-info)',
  'var(--ds-app-subscriptions)',
  'var(--ds-muted)',
  'var(--ds-app-helpdesk)',
  'var(--ds-app-attribution)',
  'var(--ds-dim)',
  'var(--ds-app-campaigns)',
] as const;

const DATE_OR_BUCKET_RE = /^\d{4}(?:[-/]\d{2}(?:[-/]\d{2})?|[- ]?Q[1-4]|-W\d{2})?$/i;

function isCurrencyMetric(metric: string): boolean {
  return (
    metric === 'sum_amount_cents' ||
    metric === 'avg_amount_cents' ||
    metric === 'sum_arr_cents' ||
    metric.endsWith('_cents')
  );
}

function isRateOrAvgMetric(metric: string): boolean {
  return metric === 'win_rate' || metric === 'avg_amount_cents';
}

export function formatMetricValue(value: number, metric: string, currency = 'USD'): string {
  const safe = Number.isFinite(value) ? value : 0;
  if (isCurrencyMetric(metric)) {
    return formatCurrencyCents(safe, currency || 'USD');
  }
  if (metric === 'win_rate') {
    return Number.isInteger(safe) ? `${safe}%` : `${safe.toFixed(1)}%`;
  }
  return safe.toLocaleString('en-US', {
    maximumFractionDigits: Number.isInteger(safe) ? 0 : 1,
  });
}

function formatAxisTick(value: number, metric: string, currency: string): string {
  const safe = Number.isFinite(value) ? value : 0;
  if (metric === 'win_rate') {
    return `${Math.round(safe)}%`;
  }
  if (isCurrencyMetric(metric)) {
    const validCurrency = /^[A-Z]{3}$/.test(currency) ? currency : 'USD';
    const divisor = 10 ** getCurrencyMinorUnitExponent(validCurrency);
    const major = safe / divisor;
    const abs = Math.abs(major);
    const symbol =
      new Intl.NumberFormat('en-US', { style: 'currency', currency: validCurrency })
        .formatToParts(0)
        .find((part) => part.type === 'currency')?.value ?? '$';
    const sign = major < 0 ? '-' : '';
    if (abs >= 1_000_000) {
      const n = abs / 1_000_000;
      return `${sign}${symbol}${Number.isInteger(n) ? n : n.toFixed(1)}M`;
    }
    if (abs >= 1_000) {
      const n = abs / 1_000;
      return `${sign}${symbol}${Number.isInteger(n) ? n : n.toFixed(1)}k`;
    }
    return formatCurrencyCents(safe, validCurrency);
  }
  const abs = Math.abs(safe);
  if (abs >= 1_000_000) return `${(safe / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(safe / 1_000).toFixed(1)}k`;
  return String(Math.round(safe));
}

function formatChartKey(raw: string | null | undefined, fallback = 'Unassigned'): string {
  if (!raw || !raw.trim()) return fallback;
  const trimmed = raw.trim();
  if (DATE_OR_BUCKET_RE.test(trimmed)) return trimmed;
  return formatHumanLabel(trimmed, fallback);
}

function truncateLabel(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

function computeNiceMax(rawMax: number, metric: string): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return metric === 'win_rate' ? 100 : 1;
  if (metric === 'win_rate' && rawMax <= 100) {
    if (rawMax <= 25) return 25;
    if (rawMax <= 50) return 50;
    return 100;
  }
  const exp = Math.floor(Math.log10(rawMax));
  const mag = 10 ** exp;
  const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  for (const step of steps) {
    const candidate = step * mag;
    if (candidate >= rawMax) return candidate;
  }
  return 10 * mag;
}

function aggregateMetricValue(
  items: Array<{ value: number; recordCount: number }>,
  metric: string,
): number {
  if (items.length === 0) return 0;
  if (!isRateOrAvgMetric(metric)) {
    return items.reduce((sum, item) => sum + item.value, 0);
  }
  const totalCount = items.reduce((sum, item) => sum + Math.max(0, item.recordCount), 0);
  if (totalCount > 0) {
    const weighted = items.reduce((sum, item) => sum + item.value * Math.max(0, item.recordCount), 0);
    return weighted / totalCount;
  }
  return items.reduce((sum, item) => sum + item.value, 0) / items.length;
}

function seriesColorAt(index: number): string {
  return SERIES_PALETTE[index % SERIES_PALETTE.length]!;
}

function buildGroupedModel(rows: ChartDatum[], metric: string): {
  groups: GroupedPoint[];
  seriesOrder: string[];
  seriesColors: Map<string, string>;
  primaryCurrency: string;
  hasMultipleSeries: boolean;
} {
  const primaryCurrency =
    rows.find((r) => Array.isArray(r.currencies) && r.currencies.length > 0)?.currencies?.[0] ?? 'USD';

  const seriesOrder: string[] = [];
  const seriesSeen = new Set<string>();
  const groupOrder: string[] = [];
  const groupBuckets = new Map<
    string,
    {
      currency: string;
      bySeries: Map<string, { value: number; recordCount: number; parts: Array<{ value: number; recordCount: number }> }>;
    }
  >();

  for (const row of rows) {
    const gKey = row.group_key == null || row.group_key.trim() === '' ? '__unassigned__' : row.group_key;
    const sKey = row.series_key == null || row.series_key.trim() === '' ? '__default__' : row.series_key;
    if (metric === 'win_rate' && (!Number.isFinite(row.value) || !(row.record_count > 0))) continue;
    const safeVal = Number.isFinite(row.value) ? row.value : 0;
    const safeCount = Number.isFinite(row.record_count) ? Math.max(0, row.record_count) : 0;

    if (!seriesSeen.has(sKey)) {
      seriesSeen.add(sKey);
      seriesOrder.push(sKey);
    }

    let bucket = groupBuckets.get(gKey);
    if (!bucket) {
      bucket = {
        currency: row.currencies?.[0] || primaryCurrency,
        bySeries: new Map(),
      };
      groupBuckets.set(gKey, bucket);
      groupOrder.push(gKey);
    }

    const existing = bucket.bySeries.get(sKey);
    if (existing) {
      existing.parts.push({ value: safeVal, recordCount: safeCount });
      existing.recordCount += safeCount;
      existing.value = aggregateMetricValue(existing.parts, metric);
    } else {
      bucket.bySeries.set(sKey, {
        value: safeVal,
        recordCount: safeCount,
        parts: [{ value: safeVal, recordCount: safeCount }],
      });
    }
  }

  const seriesColors = new Map<string, string>();
  seriesOrder.forEach((key, idx) => {
    seriesColors.set(key, seriesColorAt(idx));
  });

  const hasMultipleSeries =
    seriesOrder.length > 1 || (seriesOrder.length === 1 && seriesOrder[0] !== '__default__');

  const groups: GroupedPoint[] = groupOrder.map((gKey) => {
    const bucket = groupBuckets.get(gKey)!;
    const series: SeriesSlice[] = seriesOrder
      .map((sKey) => {
        const entry = bucket.bySeries.get(sKey);
        if (!entry) return null;
        return {
          seriesKey: sKey,
          label: sKey === '__default__' ? formatHumanLabel(metric) : formatChartKey(sKey, 'Other'),
          value: entry.value,
          recordCount: entry.recordCount,
          color: seriesColors.get(sKey) ?? SERIES_PALETTE[0],
        };
      })
      .filter((s): s is SeriesSlice => s !== null);

    const totalRecords = series.reduce((sum, s) => sum + s.recordCount, 0);
    const totalValue = aggregateMetricValue(
      series.map((s) => ({ value: s.value, recordCount: s.recordCount })),
      metric,
    );

    return {
      groupKey: gKey,
      label: gKey === '__unassigned__' ? 'Unassigned' : formatChartKey(gKey),
      totalValue,
      totalRecords,
      currency: bucket.currency,
      series,
    };
  });

  return { groups, seriesOrder, seriesColors, primaryCurrency, hasMultipleSeries };
}

function TooltipPanel({ tooltip, metric, currency }: { tooltip: TooltipState | null; metric: string; currency: string }) {
  if (!tooltip) {
    return (
      <div
        className="crm-dim"
        style={{
          minHeight: '1.75rem',
          display: 'flex',
          alignItems: 'center',
          fontSize: '0.75rem',
          padding: '0.25rem 0.5rem',
          borderRadius: 'var(--ds-radius-sm)',
          backgroundColor: 'var(--ds-subtle)',
        }}
      >
        Hover or focus any data point for exact value, record count, and breakdown.
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        display: 'grid',
        gap: '0.3125rem',
        padding: '0.4375rem 0.625rem',
        border: '1px solid var(--ds-line)',
        borderRadius: 'var(--ds-radius-sm)',
        backgroundColor: 'var(--ds-subtle)',
        fontSize: '0.75rem',
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <strong style={{ color: 'var(--ds-foreground)' }}>{tooltip.label}</strong>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
          <span className="crm-num" style={{ fontWeight: 600, color: 'var(--ds-foreground)' }}>
            {tooltip.valueText}
          </span>
          <span className="crm-dim crm-num">
            {tooltip.recordCount.toLocaleString('en-US')} {tooltip.recordCount === 1 ? 'record' : 'records'}
          </span>
          {tooltip.metaText && <span className="crm-pill crm-num">{tooltip.metaText}</span>}
        </div>
      </div>

      {tooltip.series && tooltip.series.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem 0.75rem', paddingTop: '0.1875rem', borderTop: '1px solid var(--ds-line)' }}>
          {tooltip.series.map((s) => (
            <span
              key={s.seriesKey}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3125rem', color: 'var(--ds-muted)' }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 2,
                  backgroundColor: s.color,
                  flexShrink: 0,
                }}
              />
              <span>{s.label}:</span>
              <strong className="crm-num" style={{ color: 'var(--ds-foreground)' }}>
                {formatMetricValue(s.value, metric, currency)}
              </strong>
              <span className="crm-dim crm-num">({s.recordCount})</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function SeriesLegend({
  seriesOrder,
  seriesColors,
  metric,
}: {
  seriesOrder: string[];
  seriesColors: Map<string, string>;
  metric: string;
}) {
  if (seriesOrder.length === 0) return null;
  return (
    <div
      aria-label="Chart legend"
      style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem 0.875rem', fontSize: '0.75rem' }}
    >
      {seriesOrder.map((sKey) => (
        <span
          key={sKey}
          style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3125rem', color: 'var(--ds-muted)' }}
        >
          <span
            aria-hidden="true"
            style={{
              width: 9,
              height: 9,
              borderRadius: 2,
              backgroundColor: seriesColors.get(sKey) ?? SERIES_PALETTE[0],
              flexShrink: 0,
            }}
          />
          <span>{sKey === '__default__' ? formatHumanLabel(metric) : formatChartKey(sKey, 'Other')}</span>
        </span>
      ))}
    </div>
  );
}

export function InteractiveSvgChart({
  chartType,
  rows,
  metric,
  title,
  height,
}: InteractiveSvgChartProps) {
  const reactId = useId();
  const safeId = reactId.replace(/[^a-zA-Z0-9_-]/g, '');
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [activeSeriesKey, setActiveSeriesKey] = useState<string | null>(null);
  const [pivotFocus, setPivotFocus] = useState<{ rowKey: string; colKey: string } | null>(null);

  const model = useMemo(() => buildGroupedModel(rows, metric), [rows, metric]);
  const { groups, seriesOrder, seriesColors, primaryCurrency, hasMultipleSeries } = model;

  if (groups.length === 0) {
    return (
      <div
        role="region"
        aria-label={title}
        style={{
          border: '1px dashed var(--ds-line)',
          borderRadius: 'var(--ds-radius-sm)',
          padding: '1.5rem 1rem',
          textAlign: 'center',
          backgroundColor: 'var(--ds-subtle)',
        }}
      >
        <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
          No data available for {title}.
        </p>
      </div>
    );
  }

  const svgStyle = height ? { height: `${height}px`, display: 'block' as const } : { display: 'block' as const };

  // ---------------------------------------------------------------------------
  // 1. PIVOT TABLE (cross-object matrix: group_key rows x series_key columns)
  // ---------------------------------------------------------------------------
  if (chartType === 'pivot') {
    const colTotals = new Map<string, { value: number; recordCount: number }>();
    for (const sKey of seriesOrder) {
      const cells: Array<{ value: number; recordCount: number }> = [];
      for (const g of groups) {
        const slice = g.series.find((s) => s.seriesKey === sKey);
        if (slice) cells.push({ value: slice.value, recordCount: slice.recordCount });
      }
      colTotals.set(sKey, {
        value: aggregateMetricValue(cells, metric),
        recordCount: cells.reduce((sum, c) => sum + c.recordCount, 0),
      });
    }
    const grandTotalValue = aggregateMetricValue(
      groups.map((g) => ({ value: g.totalValue, recordCount: g.totalRecords })),
      metric,
    );
    const grandTotalRecords = groups.reduce((sum, g) => sum + g.totalRecords, 0);

    let pivotTooltip: TooltipState | null = null;
    if (pivotFocus) {
      const g = groups.find((item) => item.groupKey === pivotFocus.rowKey);
      if (g) {
        if (pivotFocus.colKey === '__total__') {
          pivotTooltip = {
            label: `${g.label} · Row Total`,
            valueText: formatMetricValue(g.totalValue, metric, g.currency),
            recordCount: g.totalRecords,
            series: hasMultipleSeries ? g.series : undefined,
          };
        } else {
          const slice = g.series.find((s) => s.seriesKey === pivotFocus.colKey);
          pivotTooltip = {
            label: `${g.label} × ${
              pivotFocus.colKey === '__default__' ? formatHumanLabel(metric) : formatChartKey(pivotFocus.colKey)
            }`,
            valueText: slice ? formatMetricValue(slice.value, metric, g.currency) : 'Unavailable',
            recordCount: slice?.recordCount ?? 0,
          };
        }
      }
    }

    return (
      <div style={{ display: 'grid', gap: '0.5rem', minWidth: 0 }}>
        <div className="crm-table-wrap">
          <table className="crm-table" aria-label={title} style={{ fontSize: '0.8125rem' }}>
            <thead>
              <tr>
                <th scope="col">Group</th>
                {seriesOrder.map((sKey) => (
                  <th key={sKey} scope="col" style={{ textAlign: 'right' }}>
                    {sKey === '__default__' ? formatHumanLabel(metric) : formatChartKey(sKey, 'Other')}
                  </th>
                ))}
                <th scope="col" style={{ textAlign: 'right' }}>
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <tr key={g.groupKey}>
                  <th
                    scope="row"
                    style={{
                      fontWeight: 500,
                      color: 'var(--ds-foreground)',
                      backgroundColor: 'transparent',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {g.label}
                  </th>
                  {seriesOrder.map((sKey) => {
                    const slice = g.series.find((s) => s.seriesKey === sKey);
                    const isActive = pivotFocus?.rowKey === g.groupKey && pivotFocus?.colKey === sKey;
                    return (
                      <td
                        key={sKey}
                        tabIndex={0}
                        className="crm-num"
                        style={{
                          textAlign: 'right',
                          cursor: 'default',
                          backgroundColor: isActive ? 'var(--ds-accent-soft)' : undefined,
                          color: slice ? 'var(--ds-foreground)' : 'var(--ds-dim)',
                        }}
                        onMouseEnter={() => setPivotFocus({ rowKey: g.groupKey, colKey: sKey })}
                        onMouseLeave={() => setPivotFocus(null)}
                        onFocus={() => setPivotFocus({ rowKey: g.groupKey, colKey: sKey })}
                        onBlur={() => setPivotFocus(null)}
                      >
                        {slice ? formatMetricValue(slice.value, metric, g.currency) : '—'}
                      </td>
                    );
                  })}
                  <td
                    tabIndex={0}
                    className="crm-num"
                    style={{
                      textAlign: 'right',
                      fontWeight: 600,
                      backgroundColor:
                        pivotFocus?.rowKey === g.groupKey && pivotFocus?.colKey === '__total__'
                          ? 'var(--ds-accent-soft)'
                          : 'var(--ds-subtle)',
                    }}
                    onMouseEnter={() => setPivotFocus({ rowKey: g.groupKey, colKey: '__total__' })}
                    onMouseLeave={() => setPivotFocus(null)}
                    onFocus={() => setPivotFocus({ rowKey: g.groupKey, colKey: '__total__' })}
                    onBlur={() => setPivotFocus(null)}
                  >
                    {formatMetricValue(g.totalValue, metric, g.currency)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" style={{ fontWeight: 600, color: 'var(--ds-foreground)' }}>
                  Total ({grandTotalRecords.toLocaleString('en-US')})
                </th>
                {seriesOrder.map((sKey) => {
                  const col = colTotals.get(sKey);
                  return (
                    <td
                      key={sKey}
                      className="crm-num"
                      style={{ textAlign: 'right', fontWeight: 600, backgroundColor: 'var(--ds-subtle)' }}
                    >
                      {formatMetricValue(col?.value ?? 0, metric, primaryCurrency)}
                    </td>
                  );
                })}
                <td
                  className="crm-num"
                  style={{ textAlign: 'right', fontWeight: 700, backgroundColor: 'var(--ds-subtle)' }}
                >
                  {formatMetricValue(grandTotalValue, metric, primaryCurrency)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
        <TooltipPanel tooltip={pivotTooltip} metric={metric} currency={primaryCurrency} />
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // 2. FUNNEL (centered tapered trapezoids with stage-to-stage conversion %)
  // ---------------------------------------------------------------------------
  if (chartType === 'funnel') {
    const stages = groups;
    const maxStageVal = Math.max(1, ...stages.map((s) => Math.max(0, s.totalValue)));
    const firstStageVal = Math.max(0, stages[0]?.totalValue ?? 0);
    const gap = stages.length > 6 ? 4 : 6;
    const availH = VIEW_H - 20;
    const rowH = Math.min(34, Math.max(14, (availH - gap * Math.max(0, stages.length - 1)) / stages.length));
    const totalH = stages.length * rowH + Math.max(0, stages.length - 1) * gap;
    const startY = Math.max(10, (VIEW_H - totalH) / 2);

    const cx = 282;
    const maxFunnelW = 250;
    const minFunnelW = 42;
    const widthFor = (val: number) =>
      minFunnelW + (Math.max(0, val) / maxStageVal) * (maxFunnelW - minFunnelW);

    const conversion = (value: number, base: number) =>
      base > 0 ? Math.round(value / base * 100) + '%' : 'Unavailable';

    let funnelTooltip: TooltipState | null = null;
    if (activeIndex !== null && stages[activeIndex]) {
      const stage = stages[activeIndex]!;
      const prev = activeIndex > 0 ? stages[activeIndex - 1]! : null;
      const stepConv = conversion(stage.totalValue, prev?.totalValue ?? firstStageVal);
      const overallConv = conversion(stage.totalValue, firstStageVal);
      funnelTooltip = {
        label: stage.label,
        valueText: formatMetricValue(stage.totalValue, metric, stage.currency),
        recordCount: stage.totalRecords,
        metaText:
          activeIndex === 0
            ? 'Stage 1 baseline'
            : `${stepConv} from prev · ${overallConv} overall`,
        series: hasMultipleSeries ? stage.series : undefined,
      };
    }

    return (
      <div style={{ display: 'grid', gap: '0.5rem', minWidth: 0 }}>
        <svg
          role="img"
          aria-label={title}
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          className="w-full"
          style={svgStyle}
        >
          {stages.map((stage, idx) => {
            const y = startY + idx * (rowH + gap);
            const topW = widthFor(stage.totalValue);
            const nextStage = stages[idx + 1];
            const botW = nextStage
              ? widthFor(nextStage.totalValue)
              : Math.max(minFunnelW * 0.82, topW * 0.88);
            const prevStage = idx > 0 ? stages[idx - 1] : null;
            const convPct = conversion(stage.totalValue, prevStage?.totalValue ?? firstStageVal);
            const isActive = activeIndex === idx;
            const baseOpacity = Math.max(0.45, 0.92 - idx * 0.09);
            const points = [
              `${(cx - topW / 2).toFixed(1)},${y.toFixed(1)}`,
              `${(cx + topW / 2).toFixed(1)},${y.toFixed(1)}`,
              `${(cx + botW / 2).toFixed(1)},${(y + rowH).toFixed(1)}`,
              `${(cx - botW / 2).toFixed(1)},${(y + rowH).toFixed(1)}`,
            ].join(' ');
            const midY = y + rowH / 2 + 3.5;

            return (
              <g
                key={stage.groupKey}
                tabIndex={0}
                role="button"
                aria-label={`${stage.label}: ${formatMetricValue(stage.totalValue, metric, stage.currency)}, ${stage.totalRecords} records, ${convPct} conversion`}
                style={{ cursor: 'pointer', outline: 'none' }}
                onMouseEnter={() => setActiveIndex(idx)}
                onMouseLeave={() => setActiveIndex(null)}
                onFocus={() => setActiveIndex(idx)}
                onBlur={() => setActiveIndex(null)}
              >
                <title>
                  {`${stage.label}: ${formatMetricValue(stage.totalValue, metric, stage.currency)} (${stage.totalRecords} records, ${convPct})`}
                </title>
                <text
                  x={8}
                  y={midY}
                  fontSize="11"
                  fontWeight={isActive ? 600 : 500}
                  fill={isActive ? 'var(--ds-foreground)' : 'var(--ds-muted)'}
                >
                  {truncateLabel(stage.label, 18)}
                </text>
                <polygon
                  points={points}
                  fill="var(--ds-brand)"
                  fillOpacity={isActive ? 1 : baseOpacity}
                  stroke={isActive ? 'var(--ds-foreground)' : 'var(--ds-card)'}
                  strokeWidth={isActive ? 1.5 : 1}
                />
                <text
                  x={418}
                  y={midY}
                  fontSize="11"
                  fontWeight={600}
                  fill="var(--ds-foreground)"
                  style={{ fontVariantNumeric: 'tabular-nums' }}
                >
                  {formatMetricValue(stage.totalValue, metric, stage.currency)}
                </text>
                <text
                  x={552}
                  y={midY}
                  textAnchor="end"
                  fontSize="10"
                  fill={idx === 0 ? 'var(--ds-dim)' : 'var(--ds-brand)'}
                  fontWeight={idx === 0 ? 500 : 600}
                  style={{ fontVariantNumeric: 'tabular-nums' }}
                >
                  {idx === 0 ? convPct : `→ ${convPct}`}
                </text>
              </g>
            );
          })}
        </svg>
        <TooltipPanel tooltip={funnelTooltip} metric={metric} currency={primaryCurrency} />
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // 3. CARTESIAN CHARTS: line, area, bar, stacked_bar
  // ---------------------------------------------------------------------------
  const isStacked = chartType === 'stacked_bar';
  const isLineOrArea = chartType === 'line' || chartType === 'area';

  const rawMax = isStacked
    ? Math.max(
        0,
        ...groups.map((g) => g.series.reduce((sum, s) => sum + Math.max(0, s.value), 0)),
      )
    : isLineOrArea && hasMultipleSeries
      ? Math.max(0, ...groups.flatMap((g) => g.series.map((s) => Math.max(0, s.value))))
      : Math.max(0, ...groups.map((g) => Math.max(0, g.totalValue)));

  const yMax = computeNiceMax(rawMax, metric);
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => ({
    ratio,
    value: yMax * ratio,
    y: Y_BASE - ratio * PLOT_H,
  }));

  const xStepTick = Math.max(1, Math.ceil(groups.length / 7));
  const shouldShowXLabel = (idx: number) =>
    groups.length <= 7 || idx === 0 || idx === groups.length - 1 || (idx % xStepTick === 0 && idx < groups.length - 1);

  const scaleY = (val: number) => {
    const clamped = Math.max(0, Math.min(yMax, Number.isFinite(val) ? val : 0));
    return Y_BASE - (clamped / yMax) * PLOT_H;
  };

  let cartesianTooltip: TooltipState | null = null;
  if (activeIndex !== null && groups[activeIndex]) {
    const g = groups[activeIndex]!;
    const focusedSlice = activeSeriesKey ? g.series.find((s) => s.seriesKey === activeSeriesKey) : null;
    const displayVal = isStacked
      ? g.series.reduce((sum, s) => sum + Math.max(0, s.value), 0)
      : focusedSlice
        ? focusedSlice.value
        : g.totalValue;
    cartesianTooltip = {
      label: focusedSlice && hasMultipleSeries ? `${g.label} · ${focusedSlice.label}` : g.label,
      valueText: formatMetricValue(displayVal, metric, g.currency),
      recordCount: focusedSlice ? focusedSlice.recordCount : g.totalRecords,
      metaText:
        isStacked && focusedSlice
          ? `Segment: ${formatMetricValue(focusedSlice.value, metric, g.currency)}`
          : undefined,
      series: hasMultipleSeries || isStacked ? g.series : undefined,
    };
  }

  // Line & Area chart rendering
  if (isLineOrArea) {
    const xInset = 14;
    const xFor = (idx: number) =>
      groups.length <= 1
        ? PAD_LEFT + PLOT_W / 2
        : PAD_LEFT + xInset + (idx / (groups.length - 1)) * (PLOT_W - 2 * xInset);

    const seriesLines = hasMultipleSeries
      ? seriesOrder.map((sKey) => ({
          seriesKey: sKey,
          label: sKey === '__default__' ? formatHumanLabel(metric) : formatChartKey(sKey, 'Other'),
          color: seriesColors.get(sKey) ?? SERIES_PALETTE[0],
          points: groups.flatMap((g, idx) => {
            const slice = g.series.find((s) => s.seriesKey === sKey);
            if (!slice && metric === 'win_rate') return [];
            const val = slice?.value ?? 0;
            return {
              idx,
              group: g,
              value: val,
              recordCount: slice?.recordCount ?? 0,
              x: xFor(idx),
              y: scaleY(val),
            };
          }),
        }))
      : [
          {
            seriesKey: '__total__',
            label: formatHumanLabel(metric),
            color: SERIES_PALETTE[0],
            points: groups.map((g, idx) => ({
              idx,
              group: g,
              value: g.totalValue,
              recordCount: g.totalRecords,
              x: xFor(idx),
              y: scaleY(g.totalValue),
            })),
          },
        ];

    const gradId = `crm-area-grad-${safeId}`;

    return (
      <div style={{ display: 'grid', gap: '0.5rem', minWidth: 0 }}>
        <svg
          role="img"
          aria-label={title}
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          className="w-full"
          style={svgStyle}
        >
          {chartType === 'area' && (
            <defs>
              {seriesLines.map((line, lineIdx) => (
                <linearGradient
                  key={line.seriesKey}
                  id={`${gradId}-${lineIdx}`}
                  x1="0"
                  y1="0"
                  x2="0"
                  y2="1"
                >
                  <stop offset="0%" stopColor={line.color} stopOpacity={lineIdx === 0 ? 0.28 : 0.16} />
                  <stop offset="100%" stopColor={line.color} stopOpacity={0.02} />
                </linearGradient>
              ))}
            </defs>
          )}

          {/* Horizontal gridlines & Y-axis labels */}
          {yTicks.map((tick, idx) => (
            <g key={idx}>
              <line
                x1={PAD_LEFT}
                y1={tick.y}
                x2={VIEW_W - PAD_RIGHT}
                y2={tick.y}
                stroke={idx === 0 ? 'var(--ds-line-strong)' : 'var(--ds-line)'}
                strokeOpacity={idx === 0 ? 0.45 : 1}
                strokeDasharray={idx === 0 ? undefined : '2 3'}
                strokeWidth={1}
              />
              <text
                x={PAD_LEFT - 8}
                y={tick.y + 3.5}
                textAnchor="end"
                fontSize="10"
                fill="var(--ds-dim)"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {formatAxisTick(tick.value, metric, primaryCurrency)}
              </text>
            </g>
          ))}

          {/* Active vertical hover/focus guide */}
          {activeIndex !== null && groups[activeIndex] && (
            <line
              x1={xFor(activeIndex)}
              y1={PAD_TOP}
              x2={xFor(activeIndex)}
              y2={Y_BASE}
              stroke="var(--ds-line-strong)"
              strokeOpacity={0.35}
              strokeDasharray="3 3"
              strokeWidth={1}
            />
          )}

          {/* Area fills + polylines */}
          {seriesLines.map((line, lineIdx) => {
            const polyCoords = line.points.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
            const firstPt = line.points[0]!;
            const lastPt = line.points[line.points.length - 1]!;
            const areaCoords =
              line.points.length === 1
                ? `${(firstPt.x - 18).toFixed(1)},${Y_BASE} ${(firstPt.x - 18).toFixed(1)},${firstPt.y.toFixed(1)} ${(firstPt.x + 18).toFixed(1)},${firstPt.y.toFixed(1)} ${(firstPt.x + 18).toFixed(1)},${Y_BASE}`
                : `${firstPt.x.toFixed(1)},${Y_BASE} ${polyCoords} ${lastPt.x.toFixed(1)},${Y_BASE}`;

            return (
              <g key={line.seriesKey}>
                {chartType === 'area' && (
                  <polygon points={areaCoords} fill={`url(#${gradId}-${lineIdx})`} />
                )}
                {line.points.length > 1 ? (
                  <polyline
                    fill="none"
                    stroke={line.color}
                    strokeWidth={2.25}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    points={polyCoords}
                  />
                ) : (
                  <line
                    x1={firstPt.x - 18}
                    y1={firstPt.y}
                    x2={firstPt.x + 18}
                    y2={firstPt.y}
                    stroke={line.color}
                    strokeWidth={2.25}
                    strokeLinecap="round"
                  />
                )}
              </g>
            );
          })}

          {/* Interactive focusable data points */}
          {seriesLines.map((line) =>
            line.points.map((pt) => {
              const isPointActive =
                activeIndex === pt.idx &&
                (activeSeriesKey === null || activeSeriesKey === line.seriesKey || !hasMultipleSeries);
              return (
                <circle
                  key={`${line.seriesKey}-${pt.idx}`}
                  cx={pt.x}
                  cy={pt.y}
                  r={isPointActive ? 5.5 : 3.75}
                  fill={isPointActive ? 'var(--ds-card)' : line.color}
                  stroke={line.color}
                  strokeWidth={isPointActive ? 2.5 : 1.5}
                  tabIndex={0}
                  role="button"
                  aria-label={`${pt.group.label}${hasMultipleSeries ? ` (${line.label})` : ''}: ${formatMetricValue(pt.value, metric, pt.group.currency)}, ${pt.recordCount} records`}
                  style={{ cursor: 'pointer', outline: 'none' }}
                  onMouseEnter={() => {
                    setActiveIndex(pt.idx);
                    setActiveSeriesKey(hasMultipleSeries ? line.seriesKey : null);
                  }}
                  onMouseLeave={() => {
                    setActiveIndex(null);
                    setActiveSeriesKey(null);
                  }}
                  onFocus={() => {
                    setActiveIndex(pt.idx);
                    setActiveSeriesKey(hasMultipleSeries ? line.seriesKey : null);
                  }}
                  onBlur={() => {
                    setActiveIndex(null);
                    setActiveSeriesKey(null);
                  }}
                >
                  <title>
                    {`${pt.group.label}${hasMultipleSeries ? ` · ${line.label}` : ''}: ${formatMetricValue(pt.value, metric, pt.group.currency)} (${pt.recordCount} records)`}
                  </title>
                </circle>
              );
            }),
          )}

          {/* X-axis labels */}
          {groups.map((g, idx) =>
            shouldShowXLabel(idx) ? (
              <text
                key={g.groupKey}
                x={xFor(idx)}
                y={VIEW_H - 10}
                textAnchor={idx === 0 && groups.length > 1 ? 'start' : idx === groups.length - 1 && groups.length > 1 ? 'end' : 'middle'}
                fontSize="10"
                fontWeight={activeIndex === idx ? 600 : 400}
                fill={activeIndex === idx ? 'var(--ds-foreground)' : 'var(--ds-dim)'}
              >
                {truncateLabel(g.label, groups.length > 6 ? 10 : 14)}
              </text>
            ) : null,
          )}
        </svg>

        {hasMultipleSeries && (
          <SeriesLegend seriesOrder={seriesOrder} seriesColors={seriesColors} metric={metric} />
        )}
        <TooltipPanel tooltip={cartesianTooltip} metric={metric} currency={primaryCurrency} />
      </div>
    );
  }

  // Bar & Stacked Bar chart rendering
  const slotW = PLOT_W / Math.max(1, groups.length);
  const barW = Math.min(46, Math.max(10, slotW * 0.62));

  return (
    <div style={{ display: 'grid', gap: '0.5rem', minWidth: 0 }}>
      <svg
        role="img"
        aria-label={title}
        viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
        className="w-full"
        style={svgStyle}
      >
        {/* Horizontal gridlines & Y-axis labels */}
        {yTicks.map((tick, idx) => (
          <g key={idx}>
            <line
              x1={PAD_LEFT}
              y1={tick.y}
              x2={VIEW_W - PAD_RIGHT}
              y2={tick.y}
              stroke={idx === 0 ? 'var(--ds-line-strong)' : 'var(--ds-line)'}
              strokeOpacity={idx === 0 ? 0.45 : 1}
              strokeDasharray={idx === 0 ? undefined : '2 3'}
              strokeWidth={1}
            />
            <text
              x={PAD_LEFT - 8}
              y={tick.y + 3.5}
              textAnchor="end"
              fontSize="10"
              fill="var(--ds-dim)"
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              {formatAxisTick(tick.value, metric, primaryCurrency)}
            </text>
          </g>
        ))}

        {/* Bars */}
        {groups.map((g, idx) => {
          const x = PAD_LEFT + idx * slotW + (slotW - barW) / 2;
          const centerX = PAD_LEFT + idx * slotW + slotW / 2;
          const isGroupActive = activeIndex === idx;

          if (isStacked) {
            let yCursor = Y_BASE;
            const stackedTotal = g.series.reduce((sum, s) => sum + Math.max(0, s.value), 0);
            return (
              <g key={g.groupKey}>
                {g.series.map((slice, sIdx) => {
                  const val = Math.max(0, slice.value);
                  const segH = val > 0 ? Math.max(2, (val / yMax) * PLOT_H) : 0;
                  const segY = Math.max(PAD_TOP, yCursor - segH);
                  const actualH = Math.max(0, yCursor - segY);
                  yCursor = segY;
                  const isTop = sIdx === g.series.length - 1;
                  const isSegActive = isGroupActive && (activeSeriesKey === null || activeSeriesKey === slice.seriesKey);
                  return (
                    <rect
                      key={slice.seriesKey}
                      x={x}
                      y={segY}
                      width={barW}
                      height={actualH}
                      rx={isTop ? 2.5 : 0}
                      fill={slice.color}
                      fillOpacity={activeIndex === null || isSegActive ? 0.92 : 0.45}
                      stroke={isSegActive ? 'var(--ds-foreground)' : 'var(--ds-card)'}
                      strokeWidth={isSegActive ? 1.25 : 0.75}
                      tabIndex={0}
                      role="button"
                      aria-label={`${g.label}, ${slice.label}: ${formatMetricValue(slice.value, metric, g.currency)}, group total ${formatMetricValue(stackedTotal, metric, g.currency)}`}
                      style={{ cursor: 'pointer', outline: 'none' }}
                      onMouseEnter={() => {
                        setActiveIndex(idx);
                        setActiveSeriesKey(slice.seriesKey);
                      }}
                      onMouseLeave={() => {
                        setActiveIndex(null);
                        setActiveSeriesKey(null);
                      }}
                      onFocus={() => {
                        setActiveIndex(idx);
                        setActiveSeriesKey(slice.seriesKey);
                      }}
                      onBlur={() => {
                        setActiveIndex(null);
                        setActiveSeriesKey(null);
                      }}
                    >
                      <title>
                        {`${g.label} · ${slice.label}: ${formatMetricValue(slice.value, metric, g.currency)} (${slice.recordCount} records)`}
                      </title>
                    </rect>
                  );
                })}
                {shouldShowXLabel(idx) && (
                  <text
                    x={centerX}
                    y={VIEW_H - 10}
                    textAnchor="middle"
                    fontSize="10"
                    fontWeight={isGroupActive ? 600 : 400}
                    fill={isGroupActive ? 'var(--ds-foreground)' : 'var(--ds-dim)'}
                  >
                    {truncateLabel(g.label, groups.length > 6 ? 10 : 14)}
                  </text>
                )}
              </g>
            );
          }

          const val = Math.max(0, g.totalValue);
          const barH = val > 0 ? Math.max(2, (val / yMax) * PLOT_H) : 0;
          const barY = Y_BASE - barH;

          return (
            <g key={g.groupKey}>
              <rect
                x={x}
                y={barY}
                width={barW}
                height={barH}
                rx={3}
                fill="var(--ds-brand)"
                fillOpacity={activeIndex === null || isGroupActive ? 0.92 : 0.55}
                stroke={isGroupActive ? 'var(--ds-foreground)' : 'none'}
                strokeWidth={isGroupActive ? 1.25 : 0}
                tabIndex={0}
                role="button"
                aria-label={`${g.label}: ${formatMetricValue(g.totalValue, metric, g.currency)}, ${g.totalRecords} records`}
                style={{ cursor: 'pointer', outline: 'none' }}
                onMouseEnter={() => {
                  setActiveIndex(idx);
                  setActiveSeriesKey(null);
                }}
                onMouseLeave={() => {
                  setActiveIndex(null);
                  setActiveSeriesKey(null);
                }}
                onFocus={() => {
                  setActiveIndex(idx);
                  setActiveSeriesKey(null);
                }}
                onBlur={() => {
                  setActiveIndex(null);
                  setActiveSeriesKey(null);
                }}
              >
                <title>
                  {`${g.label}: ${formatMetricValue(g.totalValue, metric, g.currency)} (${g.totalRecords} records)`}
                </title>
              </rect>
              {shouldShowXLabel(idx) && (
                <text
                  x={centerX}
                  y={VIEW_H - 10}
                  textAnchor="middle"
                  fontSize="10"
                  fontWeight={isGroupActive ? 600 : 400}
                  fill={isGroupActive ? 'var(--ds-foreground)' : 'var(--ds-dim)'}
                >
                  {truncateLabel(g.label, groups.length > 6 ? 10 : 14)}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      {isStacked && (
        <SeriesLegend seriesOrder={seriesOrder} seriesColors={seriesColors} metric={metric} />
      )}
      <TooltipPanel tooltip={cartesianTooltip} metric={metric} currency={primaryCurrency} />
    </div>
  );
}
