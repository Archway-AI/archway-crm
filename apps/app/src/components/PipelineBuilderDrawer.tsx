'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  GitBranch,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import {
  PIPELINE_STARTER_TEMPLATES,
  STAGE_GATE_COMMON_FIELDS,
  STAGE_GATE_COMMON_ROLES,
  type PipelineStageInput,
  type PipelineStarterTemplate,
  type StageGateConfig,
} from '@archwayai/crm-contracts';
import { formatHumanLabel } from '@/lib/format';

export interface PipelineBuilderDrawerProps {
  mode: 'drawer' | 'embedded';
  open?: boolean;
  initialPipelineSlug?: string;
  initialView?: 'customize' | 'create';
  onClose?: () => void;
  onChanged?: (activePipelineSlug?: string) => void;
}

type StageCategory = 'open' | 'won' | 'lost';
type BuilderView = 'customize' | 'create';
type DeleteMode = 'archive' | 'delete';
type TemplateKey = PipelineStarterTemplate['key'] | 'blank_custom';

interface ValidationRuleRef {
  id: string;
  field?: string | null;
  expr: string;
  message: string;
}

interface NormalizedStageGate {
  required_fields: string[];
  required_link_roles: string[];
  rules: ValidationRuleRef[];
  requires_approval: boolean;
}

interface PipelineStageItem {
  slug: string;
  name: string;
  position: number;
  probability_bps: number;
  stage_category: StageCategory;
  rotting_days: number | null;
  stage_gate: NormalizedStageGate;
  deal_count: number;
  open_deal_count: number;
}

interface PipelineItem {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  currency: string;
  display_order: number;
  is_default: boolean;
  archived_at: string | null;
  deal_count: number;
  open_deal_count: number;
  stages: PipelineStageItem[];
}

interface EditableStageRow {
  localId: string;
  isExisting: boolean;
  slug: string;
  slugEdited: boolean;
  name: string;
  probabilityPct: string;
  stageCategory: StageCategory;
  rottingDays: string;
  dealCount: number;
  openDealCount: number;
  gateExpanded: boolean;
  commonFields: string[];
  customFieldsText: string;
  commonRoles: string[];
  extraRoles: string[];
  requiresApproval: boolean;
  preservedRules: ValidationRuleRef[];
}

interface RemovedStageMigration {
  stage: EditableStageRow;
  migrateToSlug: string;
}

interface DeleteImpactState {
  mode: DeleteMode;
  affected_deals: number;
  open_deals: number;
  active_pipelines_remaining?: number;
}

interface ApiViolation {
  code?: string;
  field?: string | null;
  message: string;
}

interface BannerError {
  message: string;
  requiresApproval?: boolean;
  violations?: ApiViolation[];
}

const CURRENCY_OPTIONS = ['USD', 'EUR', 'GBP', 'CAD', 'AUD'] as const;
const SLUG_RE = /^[a-z][a-z0-9_]{1,62}$/;
const FIELD_SLUG_RE = /^[a-z][a-z0-9_]{0,62}$/;
const COMMON_FIELD_SET = new Set(STAGE_GATE_COMMON_FIELDS.map((f) => f.slug));
const COMMON_ROLE_SET = new Set(STAGE_GATE_COMMON_ROLES.map((r) => r.slug));

const BLANK_CUSTOM_STAGES: PipelineStageInput[] = [
  {
    slug: 'qualification',
    name: 'Qualification',
    position: 0,
    probability_bps: 2000,
    stage_category: 'open',
    rotting_days: 14,
  },
  {
    slug: 'closed_won',
    name: 'Closed Won',
    position: 1,
    probability_bps: 10000,
    stage_category: 'won',
  },
  {
    slug: 'closed_lost',
    name: 'Closed Lost',
    position: 2,
    probability_bps: 0,
    stage_category: 'lost',
  },
];

function toValidSlug(raw: string, fallbackPrefix = 'p'): string {
  const cleaned = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '');
  if (!cleaned) return '';
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `${fallbackPrefix}_${cleaned}`;
  return prefixed.slice(0, 63);
}

function normalizeGate(raw: unknown): NormalizedStageGate {
  if (!raw || typeof raw !== 'object') {
    return { required_fields: [], required_link_roles: [], rules: [], requires_approval: false };
  }
  const rec = raw as Record<string, unknown>;
  const required_fields = Array.isArray(rec.required_fields)
    ? rec.required_fields.map((v) => String(v).trim()).filter(Boolean)
    : [];
  const required_link_roles = Array.isArray(rec.required_link_roles)
    ? rec.required_link_roles.map((v) => String(v).trim()).filter(Boolean)
    : [];
  const rules: ValidationRuleRef[] = Array.isArray(rec.rules)
    ? rec.rules
        .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
        .map((r) => ({
          id: String(r.id ?? ''),
          field: r.field == null ? null : String(r.field),
          expr: String(r.expr ?? ''),
          message: String(r.message ?? ''),
        }))
        .filter((r) => r.id && r.expr && r.message)
    : [];
  return {
    required_fields,
    required_link_roles,
    rules,
    requires_approval: Boolean(rec.requires_approval),
  };
}

function parseStageDto(raw: unknown, fallbackIndex: number): PipelineStageItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const slug = typeof rec.slug === 'string' ? rec.slug.trim() : '';
  if (!slug) return null;
  const cat = rec.stage_category === 'won' || rec.stage_category === 'lost' ? rec.stage_category : 'open';
  const rotting =
    rec.rotting_days == null || rec.rotting_days === ''
      ? null
      : Number.isFinite(Number(rec.rotting_days))
        ? Number(rec.rotting_days)
        : null;
  return {
    slug,
    name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : formatHumanLabel(slug),
    position: Number.isFinite(Number(rec.position)) ? Number(rec.position) : fallbackIndex,
    probability_bps: Number.isFinite(Number(rec.probability_bps)) ? Number(rec.probability_bps) : 0,
    stage_category: cat,
    rotting_days: rotting,
    stage_gate: normalizeGate(rec.stage_gate_json ?? rec.stage_gate),
    deal_count: Number.isFinite(Number(rec.deal_count)) ? Number(rec.deal_count) : 0,
    open_deal_count: Number.isFinite(Number(rec.open_deal_count)) ? Number(rec.open_deal_count) : 0,
  };
}

function parsePipelineDto(raw: unknown): PipelineItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const slug = typeof rec.slug === 'string' ? rec.slug.trim() : '';
  if (!slug) return null;
  const rawStages = Array.isArray(rec.stages) ? rec.stages : [];
  const stages = rawStages
    .map((s, idx) => parseStageDto(s, idx))
    .filter((s): s is PipelineStageItem => s !== null)
    .sort((a, b) => a.position - b.position);
  return {
    id: String(rec.id ?? slug),
    slug,
    name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : formatHumanLabel(slug),
    description: rec.description == null ? null : String(rec.description),
    currency: typeof rec.currency === 'string' && /^[A-Z]{3}$/.test(rec.currency) ? rec.currency : 'USD',
    display_order: Number.isFinite(Number(rec.display_order)) ? Number(rec.display_order) : 0,
    is_default: Boolean(rec.is_default),
    archived_at: rec.archived_at == null ? null : String(rec.archived_at),
    deal_count: Number.isFinite(Number(rec.deal_count)) ? Number(rec.deal_count) : 0,
    open_deal_count: Number.isFinite(Number(rec.open_deal_count)) ? Number(rec.open_deal_count) : 0,
    stages,
  };
}

function parseApiError(resStatus: number, json: unknown, fallback: string): BannerError {
  if (!json || typeof json !== 'object') {
    return { message: `${fallback} (${resStatus}).`, requiresApproval: resStatus === 403 };
  }
  const rec = json as Record<string, unknown>;
  const errObj = rec.error && typeof rec.error === 'object' ? (rec.error as Record<string, unknown>) : null;
  const details =
    errObj?.details && typeof errObj.details === 'object'
      ? (errObj.details as Record<string, unknown>)
      : null;
  const code = typeof errObj?.code === 'string' ? errObj.code : undefined;
  const message =
    (typeof errObj?.message === 'string' && errObj.message.trim()) ||
    (typeof rec.message === 'string' && rec.message.trim()) ||
    `${fallback} (${resStatus}).`;

  const violations: ApiViolation[] = [];
  if (Array.isArray(details?.violations)) {
    for (const v of details.violations) {
      if (!v || typeof v !== 'object') continue;
      const vr = v as Record<string, unknown>;
      if (typeof vr.message === 'string' && vr.message.trim()) {
        violations.push({
          code: typeof vr.code === 'string' ? vr.code : undefined,
          field: vr.field == null ? null : String(vr.field),
          message: vr.message,
        });
      }
    }
  } else if (Array.isArray(details?.issues)) {
    for (const issue of details.issues) {
      if (!issue || typeof issue !== 'object') continue;
      const ir = issue as Record<string, unknown>;
      const path = Array.isArray(ir.path) ? ir.path.map(String).join('.') : null;
      if (typeof ir.message === 'string' && ir.message.trim()) {
        violations.push({ field: path || null, message: ir.message });
      }
    }
  }

  return {
    message,
    requiresApproval:
      resStatus === 403 || code === 'APPROVAL_REQUIRED' || Boolean(details?.requires_approval),
    violations: violations.length > 0 ? violations : undefined,
  };
}

function makeEditableFromPersisted(stage: PipelineStageItem, idPrefix: string): EditableStageRow {
  const commonFields = stage.stage_gate.required_fields.filter((f) => COMMON_FIELD_SET.has(f));
  const customFields = stage.stage_gate.required_fields.filter((f) => !COMMON_FIELD_SET.has(f));
  const commonRoles = stage.stage_gate.required_link_roles.filter((r) => COMMON_ROLE_SET.has(r));
  const extraRoles = stage.stage_gate.required_link_roles.filter((r) => !COMMON_ROLE_SET.has(r));
  return {
    localId: `${idPrefix}_${stage.slug}`,
    isExisting: true,
    slug: stage.slug,
    slugEdited: true,
    name: stage.name,
    probabilityPct: String(Math.round(stage.probability_bps / 100)),
    stageCategory: stage.stage_category,
    rottingDays: stage.rotting_days == null ? '' : String(stage.rotting_days),
    dealCount: stage.deal_count,
    openDealCount: stage.open_deal_count,
    gateExpanded: false,
    commonFields,
    customFieldsText: customFields.join(', '),
    commonRoles,
    extraRoles,
    requiresApproval: stage.stage_gate.requires_approval,
    preservedRules: stage.stage_gate.rules,
  };
}

function makeEditableFromInput(stage: PipelineStageInput, index: number, idPrefix: string): EditableStageRow {
  const gate = normalizeGate(stage.stage_gate);
  const commonFields = gate.required_fields.filter((f) => COMMON_FIELD_SET.has(f));
  const customFields = gate.required_fields.filter((f) => !COMMON_FIELD_SET.has(f));
  const commonRoles = gate.required_link_roles.filter((r) => COMMON_ROLE_SET.has(r));
  const extraRoles = gate.required_link_roles.filter((r) => !COMMON_ROLE_SET.has(r));
  return {
    localId: `${idPrefix}_${index}_${stage.slug}`,
    isExisting: false,
    slug: stage.slug,
    slugEdited: true,
    name: stage.name,
    probabilityPct: String(Math.round((stage.probability_bps ?? 0) / 100)),
    stageCategory: stage.stage_category ?? 'open',
    rottingDays: stage.rotting_days == null ? '' : String(stage.rotting_days),
    dealCount: 0,
    openDealCount: 0,
    gateExpanded: false,
    commonFields,
    customFieldsText: customFields.join(', '),
    commonRoles,
    extraRoles,
    requiresApproval: gate.requires_approval,
    preservedRules: gate.rules,
  };
}

function buildStageInputs(
  rows: EditableStageRow[],
): { ok: true; stages: PipelineStageInput[] } | { ok: false; error: string } {
  if (rows.length === 0) {
    return { ok: false, error: 'A pipeline must have at least one stage.' };
  }
  if (rows.length > 30) {
    return { ok: false, error: 'A pipeline can contain at most 30 stages.' };
  }

  const seenSlugs = new Set<string>();
  let openCount = 0;
  const stages: PipelineStageInput[] = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const name = row.name.trim();
    const slug = row.slug.trim();

    if (!name) {
      return { ok: false, error: `Stage #${i + 1} needs a name.` };
    }
    if (!SLUG_RE.test(slug)) {
      return {
        ok: false,
        error: `Stage "${name}" has an invalid slug "${slug || '(empty)'}". Use 2–63 lowercase letters, numbers, or underscores starting with a letter.`,
      };
    }
    if (seenSlugs.has(slug)) {
      return { ok: false, error: `Duplicate stage slug "${slug}". Each stage slug must be unique.` };
    }
    seenSlugs.add(slug);

    const pctNum = Number(row.probabilityPct === '' ? '0' : row.probabilityPct);
    if (!Number.isFinite(pctNum) || pctNum < 0 || pctNum > 100) {
      return { ok: false, error: `Stage "${name}" probability must be between 0% and 100%.` };
    }
    const probability_bps = Math.round(pctNum * 100);

    let rotting_days: number | null = null;
    const rawRotting = row.rottingDays.trim();
    if (rawRotting !== '') {
      const days = Number(rawRotting);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        return {
          ok: false,
          error: `Stage "${name}" rotting SLA must be blank or a whole number between 1 and 365 days.`,
        };
      }
      rotting_days = days;
    }

    const customFields = row.customFieldsText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const cf of customFields) {
      if (!FIELD_SLUG_RE.test(cf)) {
        return {
          ok: false,
          error: `Stage "${name}" has an invalid custom required field slug "${cf}". Use lowercase snake_case.`,
        };
      }
    }

    const required_fields = Array.from(new Set([...row.commonFields, ...customFields]));
    const required_link_roles = Array.from(new Set([...row.commonRoles, ...row.extraRoles]));

    if (row.stageCategory === 'open') {
      openCount += 1;
    }

    const stage_gate: StageGateConfig = {
      required_fields,
      required_link_roles,
      rules: row.preservedRules,
      requires_approval: row.requiresApproval,
    };

    stages.push({
      slug,
      name,
      position: i,
      probability_bps,
      stage_category: row.stageCategory,
      rotting_days,
      stage_gate,
    });
  }

  if (openCount === 0) {
    return { ok: false, error: 'Pipeline must contain at least one open stage.' };
  }

  return { ok: true, stages };
}

function gateSummaryCounts(row: EditableStageRow): {
  fields: number;
  roles: number;
  approval: boolean;
  total: number;
} {
  const customCount = row.customFieldsText
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && !COMMON_FIELD_SET.has(s)).length;
  const fields = row.commonFields.length + customCount;
  const roles = row.commonRoles.length + row.extraRoles.length;
  const approval = row.requiresApproval;
  return { fields, roles, approval, total: fields + roles + (approval ? 1 : 0) };
}

function ErrorBanner({ error, onDismiss }: { error: BannerError; onDismiss?: () => void }) {
  return (
    <div
      className={error.requiresApproval ? 'crm-approval-callout' : 'crm-gate-callout'}
      role="alert"
      style={{ fontSize: '0.8125rem' }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.5rem' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', minWidth: 0 }}>
          {error.requiresApproval ? (
            <Lock size={15} style={{ color: 'var(--ds-warning)', marginTop: '0.125rem', flexShrink: 0 }} />
          ) : (
            <AlertTriangle size={15} style={{ color: 'var(--ds-danger)', marginTop: '0.125rem', flexShrink: 0 }} />
          )}
          <div style={{ display: 'grid', gap: '0.3125rem', minWidth: 0 }}>
            <span style={{ fontWeight: 600, color: 'var(--ds-foreground)', overflowWrap: 'anywhere' }}>
              {error.message}
            </span>
            {error.violations && error.violations.length > 0 && (
              <ul style={{ margin: 0, paddingLeft: '1.125rem', display: 'grid', gap: '0.25rem' }}>
                {error.violations.map((v, idx) => (
                  <li key={`${v.field ?? 'rule'}-${idx}`} style={{ color: 'var(--ds-foreground)' }}>
                    {v.field && (
                      <span className="crm-mono" style={{ fontWeight: 600, marginRight: '0.375rem' }}>
                        {v.field}:
                      </span>
                    )}
                    {v.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
        {onDismiss && (
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            style={{ padding: '0.125rem', minHeight: 'auto', flexShrink: 0 }}
            aria-label="Dismiss message"
            onClick={onDismiss}
          >
            <X size={14} />
          </button>
        )}
      </div>
    </div>
  );
}

interface StageListEditorProps {
  stages: EditableStageRow[];
  disabled?: boolean;
  onChange: (updater: (prev: EditableStageRow[]) => EditableStageRow[]) => void;
  onRequestRemove: (row: EditableStageRow) => void;
  onAddStage: () => void;
}

function StageListEditor({
  stages,
  disabled = false,
  onChange,
  onRequestRemove,
  onAddStage,
}: StageListEditorProps) {
  const updateRow = (localId: string, patch: Partial<EditableStageRow>) => {
    onChange((prev) => prev.map((r) => (r.localId === localId ? { ...r, ...patch } : r)));
  };

  const moveRow = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= stages.length) return;
    onChange((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved!);
      return next;
    });
  };

  const toggleCommonField = (row: EditableStageRow, fieldSlug: string) => {
    const exists = row.commonFields.includes(fieldSlug);
    const next = exists
      ? row.commonFields.filter((f) => f !== fieldSlug)
      : [...row.commonFields, fieldSlug];
    updateRow(row.localId, { commonFields: next });
  };

  const toggleCommonRole = (row: EditableStageRow, roleSlug: string) => {
    const exists = row.commonRoles.includes(roleSlug);
    const next = exists
      ? row.commonRoles.filter((r) => r !== roleSlug)
      : [...row.commonRoles, roleSlug];
    updateRow(row.localId, { commonRoles: next });
  };

  const removeExtraRole = (row: EditableStageRow, roleSlug: string) => {
    updateRow(row.localId, { extraRoles: row.extraRoles.filter((r) => r !== roleSlug) });
  };

  return (
    <div style={{ display: 'grid', gap: '0.625rem', minWidth: 0 }}>
      {stages.map((row, idx) => {
        const counts = gateSummaryCounts(row);
        const categoryPillClass =
          row.stageCategory === 'won'
            ? 'crm-pill crm-pill-ok'
            : row.stageCategory === 'lost'
              ? 'crm-pill crm-pill-danger'
              : 'crm-pill';

        return (
          <div
            key={row.localId}
            style={{
              border: '1px solid var(--ds-line)',
              borderRadius: 'var(--ds-radius-md)',
              backgroundColor: 'var(--ds-ground)',
              padding: '0.75rem',
              display: 'grid',
              gap: '0.625rem',
              minWidth: 0,
            }}
          >
            {/* Stage Row Header: reorder controls + pills + gate toggle + remove */}
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.5rem',
                minWidth: 0,
              }}
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', minWidth: 0 }}>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.125rem' }}>
                  <button
                    type="button"
                    className="crm-btn crm-btn-ghost crm-btn-sm"
                    style={{ padding: '0.1875rem', minHeight: '1.625rem' }}
                    disabled={disabled || idx === 0}
                    aria-label={`Move ${row.name || `stage ${idx + 1}`} up`}
                    title="Move stage up"
                    onClick={() => moveRow(idx, -1)}
                  >
                    <ChevronUp size={14} />
                  </button>
                  <button
                    type="button"
                    className="crm-btn crm-btn-ghost crm-btn-sm"
                    style={{ padding: '0.1875rem', minHeight: '1.625rem' }}
                    disabled={disabled || idx === stages.length - 1}
                    aria-label={`Move ${row.name || `stage ${idx + 1}`} down`}
                    title="Move stage down"
                    onClick={() => moveRow(idx, 1)}
                  >
                    <ChevronDown size={14} />
                  </button>
                </div>

                <span className="crm-pill crm-num" style={{ fontSize: '0.6875rem' }}>
                  #{idx + 1}
                </span>
                <span className={categoryPillClass} style={{ fontSize: '0.6875rem' }}>
                  {formatHumanLabel(row.stageCategory)}
                </span>
                <span className="crm-pill crm-num" style={{ fontSize: '0.6875rem' }}>
                  {row.dealCount} {row.dealCount === 1 ? 'deal' : 'deals'}
                </span>
                {counts.approval && (
                  <span className="crm-pill crm-pill-warn" style={{ fontSize: '0.6875rem' }}>
                    <Lock size={10} />
                    Approval
                  </span>
                )}
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  disabled={disabled}
                  aria-expanded={row.gateExpanded}
                  onClick={() => updateRow(row.localId, { gateExpanded: !row.gateExpanded })}
                >
                  <ShieldCheck size={13} style={{ color: counts.total > 0 ? 'var(--ds-brand)' : 'var(--ds-dim)' }} />
                  Gate rules{counts.total > 0 ? ` (${counts.total})` : ''}
                  {row.gateExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                </button>
                <button
                  type="button"
                  className="crm-btn crm-btn-ghost crm-btn-sm"
                  style={{ color: 'var(--ds-danger)' }}
                  disabled={disabled || stages.length <= 1}
                  aria-label={`Remove ${row.name || `stage ${idx + 1}`}`}
                  title={stages.length <= 1 ? 'Pipeline requires at least one stage' : 'Remove stage'}
                  onClick={() => onRequestRemove(row)}
                >
                  <Trash2 size={13} />
                  Remove
                </button>
              </div>
            </div>

            {/* Stage Editable Fields Grid */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 8.25rem), 1fr))',
                gap: '0.5rem',
                minWidth: 0,
              }}
            >
              <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.75rem', fontWeight: 500, minWidth: 0 }}>
                <span className="crm-dim">Stage name</span>
                <input
                  type="text"
                  className="crm-input"
                  style={{ width: '100%', minWidth: 0, minHeight: '2rem', fontSize: '0.8125rem' }}
                  disabled={disabled}
                  placeholder="Qualification"
                  value={row.name}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    if (!row.isExisting && !row.slugEdited) {
                      updateRow(row.localId, { name: nextName, slug: toValidSlug(nextName, 's') });
                    } else {
                      updateRow(row.localId, { name: nextName });
                    }
                  }}
                />
              </label>

              <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.75rem', fontWeight: 500, minWidth: 0 }}>
                <span className="crm-dim">
                  Slug{row.isExisting ? ' (locked)' : ''}
                </span>
                <input
                  type="text"
                  className="crm-input crm-mono"
                  style={{
                    width: '100%',
                    minWidth: 0,
                    minHeight: '2rem',
                    fontSize: '0.75rem',
                    backgroundColor: row.isExisting ? 'var(--ds-subtle)' : 'var(--ds-ground)',
                    color: row.isExisting ? 'var(--ds-muted)' : 'var(--ds-foreground)',
                  }}
                  disabled={disabled}
                  readOnly={row.isExisting}
                  placeholder="qualification"
                  value={row.slug}
                  onChange={(e) => {
                    if (row.isExisting) return;
                    updateRow(row.localId, { slug: e.target.value.toLowerCase(), slugEdited: true });
                  }}
                />
              </label>

              <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.75rem', fontWeight: 500, minWidth: 0 }}>
                <span className="crm-dim">Probability %</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  className="crm-input crm-num"
                  style={{ width: '100%', minWidth: 0, minHeight: '2rem', fontSize: '0.8125rem' }}
                  disabled={disabled}
                  value={row.probabilityPct}
                  onChange={(e) => updateRow(row.localId, { probabilityPct: e.target.value })}
                />
              </label>

              <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.75rem', fontWeight: 500, minWidth: 0 }}>
                <span className="crm-dim">Category</span>
                <select
                  className="crm-select"
                  style={{ width: '100%', minWidth: 0, minHeight: '2rem', fontSize: '0.8125rem' }}
                  disabled={disabled}
                  value={row.stageCategory}
                  onChange={(e) => {
                    const nextCat = e.target.value as StageCategory;
                    const patch: Partial<EditableStageRow> = { stageCategory: nextCat };
                    if (nextCat === 'won' && row.probabilityPct !== '100') patch.probabilityPct = '100';
                    if (nextCat === 'lost' && row.probabilityPct !== '0') patch.probabilityPct = '0';
                    updateRow(row.localId, patch);
                  }}
                >
                  <option value="open">Open</option>
                  <option value="won">Won</option>
                  <option value="lost">Lost</option>
                </select>
              </label>

              <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.75rem', fontWeight: 500, minWidth: 0 }}>
                <span className="crm-dim">Rotting SLA (days)</span>
                <input
                  type="number"
                  min={1}
                  max={365}
                  step={1}
                  className="crm-input crm-num"
                  style={{ width: '100%', minWidth: 0, minHeight: '2rem', fontSize: '0.8125rem' }}
                  disabled={disabled}
                  placeholder="None"
                  value={row.rottingDays}
                  onChange={(e) => updateRow(row.localId, { rottingDays: e.target.value })}
                />
              </label>
            </div>

            {/* Expandable Stage-Gate Blueprint Editor */}
            {row.gateExpanded && (
              <div
                style={{
                  borderTop: '1px solid var(--ds-line)',
                  paddingTop: '0.75rem',
                  display: 'grid',
                  gap: '0.75rem',
                  minWidth: 0,
                }}
              >
                <div style={{ display: 'grid', gap: '0.375rem', minWidth: 0 }}>
                  <span style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--ds-foreground)' }}>
                    Required fields to enter stage
                  </span>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12.5rem), 1fr))',
                      gap: '0.375rem 0.75rem',
                    }}
                  >
                    {STAGE_GATE_COMMON_FIELDS.map((field) => {
                      const checked = row.commonFields.includes(field.slug);
                      return (
                        <label
                          key={field.slug}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.4375rem',
                            fontSize: '0.75rem',
                            cursor: disabled ? 'not-allowed' : 'pointer',
                            color: 'var(--ds-foreground)',
                          }}
                        >
                          <input
                            type="checkbox"
                            disabled={disabled}
                            checked={checked}
                            style={{ accentColor: 'var(--ds-brand)' }}
                            onChange={() => toggleCommonField(row, field.slug)}
                          />
                          <span style={{ overflowWrap: 'anywhere' }}>{field.label}</span>
                        </label>
                      );
                    })}
                  </div>
                  <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.75rem', marginTop: '0.25rem', minWidth: 0 }}>
                    <span className="crm-dim">Custom required field slugs (comma-separated)</span>
                    <input
                      type="text"
                      className="crm-input crm-mono"
                      style={{ width: '100%', minWidth: 0, minHeight: '2rem', fontSize: '0.75rem' }}
                      disabled={disabled}
                      placeholder="e.g. champion_notes, legal_entity_id"
                      value={row.customFieldsText}
                      onChange={(e) => updateRow(row.localId, { customFieldsText: e.target.value })}
                    />
                  </label>
                </div>

                <div style={{ display: 'grid', gap: '0.375rem', minWidth: 0 }}>
                  <span style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--ds-foreground)' }}>
                    Required buying committee roles
                  </span>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))',
                      gap: '0.375rem 0.75rem',
                    }}
                  >
                    {STAGE_GATE_COMMON_ROLES.map((role) => {
                      const checked = row.commonRoles.includes(role.slug);
                      return (
                        <label
                          key={role.slug}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.4375rem',
                            fontSize: '0.75rem',
                            cursor: disabled ? 'not-allowed' : 'pointer',
                            color: 'var(--ds-foreground)',
                          }}
                        >
                          <input
                            type="checkbox"
                            disabled={disabled}
                            checked={checked}
                            style={{ accentColor: 'var(--ds-brand)' }}
                            onChange={() => toggleCommonRole(row, role.slug)}
                          />
                          <span>{role.label}</span>
                        </label>
                      );
                    })}
                  </div>
                  {row.extraRoles.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', marginTop: '0.125rem' }}>
                      <span className="crm-dim">Custom roles:</span>
                      {row.extraRoles.map((extraRole) => (
                        <span key={extraRole} className="crm-chip crm-mono">
                          {extraRole}
                          <button
                            type="button"
                            disabled={disabled}
                            aria-label={`Remove role ${extraRole}`}
                            onClick={() => removeExtraRole(row, extraRole)}
                          >
                            <X size={11} />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <label
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    justifyContent: 'space-between',
                    gap: '0.75rem',
                    padding: '0.625rem 0.75rem',
                    border: '1px solid var(--ds-line)',
                    borderRadius: 'var(--ds-radius-sm)',
                    backgroundColor: row.requiresApproval ? 'var(--ds-warning-soft)' : 'var(--ds-subtle)',
                    cursor: disabled ? 'not-allowed' : 'pointer',
                  }}
                >
                  <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
                    <span
                      style={{
                        fontSize: '0.8125rem',
                        fontWeight: 600,
                        color: 'var(--ds-foreground)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.375rem',
                      }}
                    >
                      <Lock size={13} style={{ color: row.requiresApproval ? 'var(--ds-warning)' : 'var(--ds-dim)' }} />
                      Require Action Ledger approval warrant
                    </span>
                    <span className="crm-dim">
                      Sets <span className="crm-mono">requires_approval</span> so transitions into this stage require a signed approval warrant.
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={row.requiresApproval}
                    style={{ marginTop: '0.1875rem', accentColor: 'var(--ds-brand)', flexShrink: 0 }}
                    onChange={(e) => updateRow(row.localId, { requiresApproval: e.target.checked })}
                  />
                </label>

                {row.preservedRules.length > 0 && (
                  <p className="crm-dim" style={{ margin: 0 }}>
                    Preserving {row.preservedRules.length} kernel expression validation{' '}
                    {row.preservedRules.length === 1 ? 'rule' : 'rules'} configured on this stage.
                  </p>
                )}
              </div>
            )}
          </div>
        );
      })}

      <div>
        <button
          type="button"
          className="crm-btn crm-btn-sm"
          disabled={disabled || stages.length >= 30}
          onClick={onAddStage}
        >
          <Plus size={13} />
          Add stage
        </button>
      </div>
    </div>
  );
}

export function PipelineBuilderDrawer({
  mode,
  open = false,
  initialPipelineSlug,
  initialView = 'customize',
  onClose,
  onChanged,
}: PipelineBuilderDrawerProps) {
  const titleId = useId();
  const nextLocalIdRef = useRef(1);
  const allocateLocalId = (prefix: string) => {
    const id = `${prefix}_${nextLocalIdRef.current}`;
    nextLocalIdRef.current += 1;
    return id;
  };

  const isActive = mode === 'embedded' || open;

  const [pipelines, setPipelines] = useState<PipelineItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<BannerError | null>(null);
  const [view, setView] = useState<BuilderView>(initialView);
  const [selectedSlug, setSelectedSlug] = useState<string>(initialPipelineSlug ?? '');
  const [archivedExpanded, setArchivedExpanded] = useState(false);

  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<BannerError | null>(null);

  // Create Pipeline form state
  const [selectedTemplate, setSelectedTemplate] = useState<TemplateKey>('b2b_sales');
  const [createName, setCreateName] = useState('');
  const [createSlug, setCreateSlug] = useState('');
  const [createSlugEdited, setCreateSlugEdited] = useState(false);
  const [createDescription, setCreateDescription] = useState('');
  const [createCurrency, setCreateCurrency] = useState<string>('USD');
  const [createIsDefault, setCreateIsDefault] = useState(false);
  const [createStages, setCreateStages] = useState<EditableStageRow[]>([]);
  const [creating, setCreating] = useState(false);

  // Customize Pipeline metadata state
  const [metaName, setMetaName] = useState('');
  const [metaDescription, setMetaDescription] = useState('');
  const [metaCurrency, setMetaCurrency] = useState<string>('USD');
  const [savingMeta, setSavingMeta] = useState(false);
  const [settingDefault, setSettingDefault] = useState(false);
  const [unarchivingSlug, setUnarchivingSlug] = useState<string | null>(null);

  // Customize Stages state
  const [editStages, setEditStages] = useState<EditableStageRow[]>([]);
  const [removedMigrations, setRemovedMigrations] = useState<RemovedStageMigration[]>([]);
  const [savingStages, setSavingStages] = useState(false);

  // Archive / Delete state
  const [dangerExpanded, setDangerExpanded] = useState(false);
  const [deleteMode, setDeleteMode] = useState<DeleteMode>('archive');
  const [checkingImpact, setCheckingImpact] = useState(false);
  const [impactPreview, setImpactPreview] = useState<DeleteImpactState | null>(null);
  const [migrateToPipelineSlug, setMigrateToPipelineSlug] = useState('');
  const [migrateToStageSlug, setMigrateToStageSlug] = useState('');
  const [deletingPipeline, setDeletingPipeline] = useState(false);

  const activePipelines = useMemo(() => pipelines.filter((p) => !p.archived_at), [pipelines]);
  const archivedPipelines = useMemo(() => pipelines.filter((p) => Boolean(p.archived_at)), [pipelines]);

  const selectedPipeline = useMemo(
    () => pipelines.find((p) => p.slug === selectedSlug) ?? activePipelines[0] ?? pipelines[0] ?? null,
    [pipelines, activePipelines, selectedSlug],
  );

  const otherActivePipelines = useMemo(
    () => activePipelines.filter((p) => p.slug !== selectedPipeline?.slug),
    [activePipelines, selectedPipeline?.slug],
  );

  const destinationPipeline = useMemo(
    () => otherActivePipelines.find((p) => p.slug === migrateToPipelineSlug) ?? otherActivePipelines[0] ?? null,
    [otherActivePipelines, migrateToPipelineSlug],
  );

  const busy =
    creating ||
    savingMeta ||
    settingDefault ||
    savingStages ||
    checkingImpact ||
    deletingPipeline ||
    unarchivingSlug !== null;

  const applyStarterTemplate = useCallback((key: TemplateKey) => {
    setSelectedTemplate(key);
    setActionError(null);
    if (key === 'blank_custom') {
      setCreateName('');
      setCreateSlug('');
      setCreateSlugEdited(false);
      setCreateDescription('');
      setCreateCurrency('USD');
      setCreateIsDefault(false);
      setCreateStages(BLANK_CUSTOM_STAGES.map((st, idx) => makeEditableFromInput(st, idx, 'new_blank')));
      return;
    }
    const tmpl = PIPELINE_STARTER_TEMPLATES.find((t) => t.key === key) ?? PIPELINE_STARTER_TEMPLATES[0]!;
    setCreateName(tmpl.name);
    setCreateSlug(tmpl.slug);
    setCreateSlugEdited(false);
    setCreateDescription(tmpl.description);
    setCreateCurrency(tmpl.currency);
    setCreateStages(tmpl.stages.map((st, idx) => makeEditableFromInput(st, idx, `tmpl_${tmpl.key}`)));
  }, []);

  const hydrateCustomizeFromPipeline = useCallback((pip: PipelineItem | null) => {
    if (!pip) {
      setMetaName('');
      setMetaDescription('');
      setMetaCurrency('USD');
      setEditStages([]);
      setRemovedMigrations([]);
      setImpactPreview(null);
      setDangerExpanded(false);
      return;
    }
    setMetaName(pip.name);
    setMetaDescription(pip.description ?? '');
    setMetaCurrency(pip.currency);
    setEditStages(pip.stages.map((st) => makeEditableFromPersisted(st, `persisted_${pip.slug}`)));
    setRemovedMigrations([]);
    setImpactPreview(null);
    setDangerExpanded(false);
    setDeleteMode('archive');
  }, []);

  const fetchPipelines = useCallback(
    async (preferredSlug?: string) => {
      setLoading(true);
      setLoadError(null);
      try {
        const res = await fetch('/api/crm/pipelines?include_archived=true', { cache: 'no-store' });
        const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || json?.ok === false) {
          setLoadError(parseApiError(res.status, json, 'Unable to load pipelines'));
          return;
        }
        const rawList = Array.isArray(json?.pipelines) ? json.pipelines : [];
        const parsed = rawList
          .map(parsePipelineDto)
          .filter((p): p is PipelineItem => p !== null);
        setPipelines(parsed);

        const active = parsed.filter((p) => !p.archived_at);
        const targetSlug =
          (preferredSlug && parsed.some((p) => p.slug === preferredSlug) && preferredSlug) ||
          (initialPipelineSlug && parsed.some((p) => p.slug === initialPipelineSlug) && initialPipelineSlug) ||
          active.find((p) => p.is_default)?.slug ||
          active[0]?.slug ||
          parsed[0]?.slug ||
          '';

        if (targetSlug) {
          setSelectedSlug(targetSlug);
          const matched = parsed.find((p) => p.slug === targetSlug) ?? null;
          hydrateCustomizeFromPipeline(matched);
        } else {
          setSelectedSlug('');
          hydrateCustomizeFromPipeline(null);
        }
      } catch (err) {
        setLoadError({
          message: err instanceof Error ? err.message : 'Network error loading pipelines.',
        });
      } finally {
        setLoading(false);
      }
    },
    [hydrateCustomizeFromPipeline, initialPipelineSlug],
  );

  const wasActiveRef = useRef(false);
  const lastInitialSlugRef = useRef<string | undefined>(initialPipelineSlug);

  useEffect(() => {
    if (!isActive) {
      wasActiveRef.current = false;
      return;
    }
    if (!wasActiveRef.current) {
      wasActiveRef.current = true;
      lastInitialSlugRef.current = initialPipelineSlug;
      setView(initialView);
      setNotice(null);
      setActionError(null);
      applyStarterTemplate('b2b_sales');
      void fetchPipelines(initialPipelineSlug);
      return;
    }
    if (initialPipelineSlug && initialPipelineSlug !== lastInitialSlugRef.current) {
      lastInitialSlugRef.current = initialPipelineSlug;
      const matched = pipelines.find((p) => p.slug === initialPipelineSlug);
      if (matched && matched.slug !== selectedSlug) {
        setSelectedSlug(matched.slug);
        hydrateCustomizeFromPipeline(matched);
      }
    }
  }, [
    isActive,
    initialView,
    initialPipelineSlug,
    applyStarterTemplate,
    fetchPipelines,
    pipelines,
    selectedSlug,
    hydrateCustomizeFromPipeline,
  ]);

  useEffect(() => {
    if (mode !== 'drawer' || !open || !onClose) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, open, onClose, busy]);

  // Keep migration target pipeline/stage aligned with remaining active pipelines
  useEffect(() => {
    if (otherActivePipelines.length === 0) {
      setMigrateToPipelineSlug('');
      setMigrateToStageSlug('');
      return;
    }
    const validPip =
      otherActivePipelines.find((p) => p.slug === migrateToPipelineSlug) ?? otherActivePipelines[0]!;
    if (validPip.slug !== migrateToPipelineSlug) {
      setMigrateToPipelineSlug(validPip.slug);
    }
    const validStage =
      validPip.stages.find((s) => s.slug === migrateToStageSlug) ??
      validPip.stages.find((s) => s.stage_category === 'open') ??
      validPip.stages[0];
    const nextStageSlug = validStage?.slug ?? '';
    if (nextStageSlug !== migrateToStageSlug) {
      setMigrateToStageSlug(nextStageSlug);
    }
  }, [otherActivePipelines, migrateToPipelineSlug, migrateToStageSlug]);

  if (mode === 'drawer' && !open) {
    return null;
  }

  const handleSelectPipeline = (pip: PipelineItem) => {
    setSelectedSlug(pip.slug);
    setView('customize');
    setNotice(null);
    setActionError(null);
    hydrateCustomizeFromPipeline(pip);
  };

  const handleOpenCreateView = () => {
    setView('create');
    setNotice(null);
    setActionError(null);
    if (createStages.length === 0) {
      applyStarterTemplate('b2b_sales');
    }
  };

  const handleCreatePipeline = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    setActionError(null);

    const trimmedName = createName.trim();
    const trimmedSlug = createSlug.trim();
    if (!trimmedName) {
      setActionError({ message: 'Enter a pipeline name.' });
      return;
    }
    if (!SLUG_RE.test(trimmedSlug)) {
      setActionError({
        message: 'Pipeline slug must be 2–63 lowercase letters, numbers, or underscores starting with a letter.',
      });
      return;
    }

    const built = buildStageInputs(createStages);
    if (!built.ok) {
      setActionError({ message: built.error });
      return;
    }

    setCreating(true);
    try {
      const res = await fetch('/api/crm/pipelines', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: trimmedSlug,
          name: trimmedName,
          description: createDescription.trim() || null,
          currency: createCurrency,
          is_default: createIsDefault,
          stages: built.stages,
        }),
      });
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || json?.ok === false) {
        setActionError(parseApiError(res.status, json, 'Could not create pipeline'));
        return;
      }

      const createdObj = parsePipelineDto(json?.pipeline ?? json);
      const createdSlug = createdObj?.slug ?? trimmedSlug;
      setNotice(`Created pipeline "${createdObj?.name ?? trimmedName}".`);
      setView('customize');
      await fetchPipelines(createdSlug);
      onChanged?.(createdSlug);
    } catch (err) {
      setActionError({ message: err instanceof Error ? err.message : 'Network error creating pipeline.' });
    } finally {
      setCreating(false);
    }
  };

  const handleSaveMetadata = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedPipeline) return;
    setNotice(null);
    setActionError(null);

    const trimmedName = metaName.trim();
    if (!trimmedName) {
      setActionError({ message: 'Pipeline name cannot be empty.' });
      return;
    }

    setSavingMeta(true);
    try {
      const res = await fetch(`/api/crm/pipelines/${encodeURIComponent(selectedPipeline.slug)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: trimmedName,
          description: metaDescription.trim() || null,
          currency: metaCurrency,
        }),
      });
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || json?.ok === false) {
        setActionError(parseApiError(res.status, json, 'Could not save pipeline details'));
        return;
      }

      setNotice('Saved pipeline details.');
      await fetchPipelines(selectedPipeline.slug);
      onChanged?.(selectedPipeline.slug);
    } catch (err) {
      setActionError({ message: err instanceof Error ? err.message : 'Network error saving pipeline details.' });
    } finally {
      setSavingMeta(false);
    }
  };

  const handleSetDefault = async () => {
    if (!selectedPipeline) return;
    setNotice(null);
    setActionError(null);
    setSettingDefault(true);
    try {
      const res = await fetch(
        `/api/crm/pipelines/${encodeURIComponent(selectedPipeline.slug)}/set-default`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || json?.ok === false) {
        setActionError(parseApiError(res.status, json, 'Could not set default pipeline'));
        return;
      }

      setNotice(`"${selectedPipeline.name}" is now the default workspace pipeline.`);
      await fetchPipelines(selectedPipeline.slug);
      onChanged?.(selectedPipeline.slug);
    } catch (err) {
      setActionError({ message: err instanceof Error ? err.message : 'Network error updating default pipeline.' });
    } finally {
      setSettingDefault(false);
    }
  };

  const handleUnarchivePipeline = async (pip: PipelineItem) => {
    setNotice(null);
    setActionError(null);
    setUnarchivingSlug(pip.slug);
    try {
      const res = await fetch(`/api/crm/pipelines/${encodeURIComponent(pip.slug)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ unarchive: true }),
      });
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || json?.ok === false) {
        setActionError(parseApiError(res.status, json, 'Could not unarchive pipeline'));
        return;
      }

      setNotice(`Unarchived pipeline "${pip.name}".`);
      setView('customize');
      await fetchPipelines(pip.slug);
      onChanged?.(pip.slug);
    } catch (err) {
      setActionError({ message: err instanceof Error ? err.message : 'Network error unarchiving pipeline.' });
    } finally {
      setUnarchivingSlug(null);
    }
  };

  const handleRequestRemoveEditStage = (row: EditableStageRow) => {
    setActionError(null);
    const remaining = editStages.filter((s) => s.localId !== row.localId);
    if (remaining.length === 0) {
      setActionError({ message: 'A pipeline must retain at least one stage.' });
      return;
    }

    setEditStages(remaining);

    // Re-point any existing migrations that pointed at the removed stage
    const fallbackTarget =
      remaining.find((s) => s.isExisting && s.stageCategory === 'open')?.slug ??
      remaining.find((s) => s.stageCategory === 'open')?.slug ??
      remaining[0]?.slug ??
      '';
    setRemovedMigrations((prev) => {
      const updated = prev.map((m) =>
        m.migrateToSlug === row.slug ? { ...m, migrateToSlug: fallbackTarget } : m,
      );
      if (row.isExisting && row.dealCount > 0) {
        return [...updated, { stage: row, migrateToSlug: fallbackTarget }];
      }
      return updated;
    });
  };

  const handleUndoRemoveStage = (slugToRestore: string) => {
    const entry = removedMigrations.find((m) => m.stage.slug === slugToRestore);
    if (!entry) return;
    setRemovedMigrations((prev) => prev.filter((m) => m.stage.slug !== slugToRestore));
    setEditStages((prev) => [...prev, entry.stage]);
  };

  const handleSaveStages = async () => {
    if (!selectedPipeline) return;
    setNotice(null);
    setActionError(null);

    const built = buildStageInputs(editStages);
    if (!built.ok) {
      setActionError({ message: built.error });
      return;
    }

    const retainedSlugs = new Set(built.stages.map((s) => s.slug));
    const migrateRemovedTo: Record<string, string> = {};
    for (const rem of removedMigrations) {
      if (rem.stage.dealCount <= 0) continue;
      if (!rem.migrateToSlug || !retainedSlugs.has(rem.migrateToSlug)) {
        setActionError({
          message: `Choose a remaining destination stage to migrate ${rem.stage.dealCount} deal(s) from "${rem.stage.name}".`,
        });
        return;
      }
      migrateRemovedTo[rem.stage.slug] = rem.migrateToSlug;
    }

    setSavingStages(true);
    try {
      const payload: Record<string, unknown> = { stages: built.stages };
      if (Object.keys(migrateRemovedTo).length > 0) {
        payload.migrate_removed_to = migrateRemovedTo;
      }

      const res = await fetch(
        `/api/crm/pipelines/${encodeURIComponent(selectedPipeline.slug)}/stages`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || json?.ok === false) {
        setActionError(parseApiError(res.status, json, 'Could not save stages'));
        return;
      }

      const migratedCount = Number(json?.migrated_deals ?? 0);
      setNotice(
        migratedCount > 0
          ? `Saved stages and migrated ${migratedCount} ${migratedCount === 1 ? 'deal' : 'deals'}.`
          : 'Saved pipeline stages and Stage-Gate rules.',
      );
      await fetchPipelines(selectedPipeline.slug);
      onChanged?.(selectedPipeline.slug);
    } catch (err) {
      setActionError({ message: err instanceof Error ? err.message : 'Network error saving stages.' });
    } finally {
      setSavingStages(false);
    }
  };

  const handleCheckDeleteImpact = async () => {
    if (!selectedPipeline) return;
    setNotice(null);
    setActionError(null);
    setCheckingImpact(true);
    try {
      const qs = new URLSearchParams({ dry_run: 'true', mode: deleteMode });
      const res = await fetch(
        `/api/crm/pipelines/${encodeURIComponent(selectedPipeline.slug)}?${qs.toString()}`,
        {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ dry_run: true, mode: deleteMode }),
        },
      );
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || json?.ok === false) {
        setImpactPreview(null);
        setActionError(parseApiError(res.status, json, 'Could not check pipeline impact'));
        return;
      }

      const rawImpact =
        (json?.impact && typeof json.impact === 'object' ? (json.impact as Record<string, unknown>) : null) ??
        (json?.preview && typeof json.preview === 'object' ? (json.preview as Record<string, unknown>) : null) ??
        json ??
        {};

      setImpactPreview({
        mode: deleteMode,
        affected_deals: Number(rawImpact.affected_deals ?? 0),
        open_deals: Number(rawImpact.open_deals ?? 0),
        active_pipelines_remaining:
          typeof rawImpact.active_pipelines_remaining === 'number'
            ? rawImpact.active_pipelines_remaining
            : undefined,
      });
    } catch (err) {
      setActionError({ message: err instanceof Error ? err.message : 'Network error checking impact.' });
    } finally {
      setCheckingImpact(false);
    }
  };

  const handleConfirmDeleteOrArchive = async () => {
    if (!selectedPipeline || !impactPreview || impactPreview.mode !== deleteMode) return;
    setNotice(null);
    setActionError(null);

    if (impactPreview.affected_deals > 0 && (!migrateToPipelineSlug || !migrateToStageSlug)) {
      setActionError({
        message: 'Select a destination active pipeline and stage to migrate existing deals before confirming.',
      });
      return;
    }

    setDeletingPipeline(true);
    try {
      const qs = new URLSearchParams({ mode: deleteMode });
      const bodyPayload: Record<string, unknown> = { mode: deleteMode, dry_run: false };
      if (impactPreview.affected_deals > 0) {
        qs.set('migrate_to_pipeline_slug', migrateToPipelineSlug);
        qs.set('migrate_to_stage_slug', migrateToStageSlug);
        bodyPayload.migrate_to_pipeline_slug = migrateToPipelineSlug;
        bodyPayload.migrate_to_stage_slug = migrateToStageSlug;
      }

      const res = await fetch(
        `/api/crm/pipelines/${encodeURIComponent(selectedPipeline.slug)}?${qs.toString()}`,
        {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(bodyPayload),
        },
      );
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || json?.ok === false) {
        setActionError(
          parseApiError(
            res.status,
            json,
            deleteMode === 'delete' ? 'Could not delete pipeline' : 'Could not archive pipeline',
          ),
        );
        return;
      }

      const migratedCount = Number(json?.migrated_deals ?? 0);
      const promotedSlug =
        typeof json?.promoted_default_slug === 'string' ? json.promoted_default_slug : undefined;
      const nextPreferred = promotedSlug || migrateToPipelineSlug || otherActivePipelines[0]?.slug;

      setNotice(
        deleteMode === 'delete'
          ? `Deleted pipeline "${selectedPipeline.name}"${migratedCount > 0 ? ` and migrated ${migratedCount} deal(s)` : ''}.`
          : `Archived pipeline "${selectedPipeline.name}"${migratedCount > 0 ? ` and migrated ${migratedCount} deal(s)` : ''}.`,
      );
      setImpactPreview(null);
      setDangerExpanded(false);
      await fetchPipelines(nextPreferred);
      onChanged?.(nextPreferred);
    } catch (err) {
      setActionError({ message: err instanceof Error ? err.message : 'Network error updating pipeline.' });
    } finally {
      setDeletingPipeline(false);
    }
  };

  const appendNewStage = (setter: React.Dispatch<React.SetStateAction<EditableStageRow[]>>, prefix: string) => {
    setter((prev) => {
      const nextNum = prev.length + 1;
      const slugBase = `stage_${nextNum}`;
      const existing = new Set(prev.map((s) => s.slug));
      let uniqueSlug = slugBase;
      let counter = nextNum;
      while (existing.has(uniqueSlug)) {
        counter += 1;
        uniqueSlug = `stage_${counter}`;
      }
      return [
        ...prev,
        {
          localId: allocateLocalId(prefix),
          isExisting: false,
          slug: uniqueSlug,
          slugEdited: false,
          name: `Stage ${nextNum}`,
          probabilityPct: '50',
          stageCategory: 'open',
          rottingDays: '14',
          dealCount: 0,
          openDealCount: 0,
          gateExpanded: false,
          commonFields: [],
          customFieldsText: '',
          commonRoles: [],
          extraRoles: [],
          requiresApproval: false,
          preservedRules: [],
        },
      ];
    });
  };

  const currencyChoices = useMemo(() => {
    const base: string[] = [...CURRENCY_OPTIONS];
    if (metaCurrency && !base.includes(metaCurrency)) base.push(metaCurrency);
    return base;
  }, [metaCurrency]);

  const canConfirmDelete =
    impactPreview !== null &&
    impactPreview.mode === deleteMode &&
    impactPreview.active_pipelines_remaining !== 0 &&
    (impactPreview.affected_deals === 0 || (Boolean(migrateToPipelineSlug) && Boolean(migrateToStageSlug)));

  const builderContent = (
    <div style={{ display: 'grid', gap: '1rem', alignContent: 'start', minWidth: 0 }}>
      {/* Pipeline Switcher Bar / List */}
      <section className="crm-card" style={{ gap: '0.625rem' }}>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.5rem',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
            <span style={{ fontSize: '0.8125rem', fontWeight: 600 }}>Active Pipelines</span>
            <span className="crm-pill crm-num">{activePipelines.length}</span>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              disabled={loading || busy}
              onClick={() => void fetchPipelines(selectedPipeline?.slug)}
            >
              <RefreshCw size={12} />
              Refresh
            </button>
            <button
              type="button"
              className={`crm-btn crm-btn-sm ${view === 'create' ? 'crm-btn-primary' : ''}`}
              disabled={busy}
              onClick={handleOpenCreateView}
            >
              <Plus size={13} />
              New pipeline
            </button>
          </div>
        </div>

        {loading && pipelines.length === 0 ? (
          <div style={{ display: 'grid', gap: '0.5rem' }}>
            <div className="crm-skeleton-bar" style={{ width: '100%', height: '2.5rem' }} />
            <div className="crm-skeleton-bar" style={{ width: '72%', height: '2.5rem' }} />
          </div>
        ) : activePipelines.length === 0 ? (
          <div className="crm-subtle-banner">
            <span>No active pipelines found. Create your first pipeline to get started.</span>
          </div>
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))',
              gap: '0.5rem',
              minWidth: 0,
            }}
          >
            {activePipelines.map((pip) => {
              const isSelected = view === 'customize' && selectedPipeline?.slug === pip.slug;
              return (
                <button
                  key={pip.slug}
                  type="button"
                  onClick={() => handleSelectPipeline(pip)}
                  style={{
                    textAlign: 'left',
                    padding: '0.625rem 0.75rem',
                    borderRadius: 'var(--ds-radius-sm)',
                    border: isSelected ? '1px solid var(--ds-brand)' : '1px solid var(--ds-line)',
                    backgroundColor: isSelected
                      ? 'color-mix(in srgb, var(--ds-brand) 8%, var(--ds-card))'
                      : 'var(--ds-ground)',
                    color: 'var(--ds-foreground)',
                    cursor: 'pointer',
                    display: 'grid',
                    gap: '0.3125rem',
                    minWidth: 0,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.375rem',
                      minWidth: 0,
                    }}
                  >
                    <span
                      style={{
                        fontSize: '0.8125rem',
                        fontWeight: 600,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {pip.name}
                    </span>
                    {pip.is_default && (
                      <span className="crm-pill crm-pill-brand" style={{ fontSize: '0.6875rem' }}>
                        Default
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', minWidth: 0 }}>
                    <span className="crm-mono crm-dim" style={{ overflowWrap: 'anywhere' }}>
                      {pip.slug}
                    </span>
                    <span className="crm-pill crm-mono" style={{ fontSize: '0.6875rem' }}>
                      {pip.currency}
                    </span>
                    <span className="crm-pill crm-num" style={{ fontSize: '0.6875rem' }}>
                      {pip.deal_count} {pip.deal_count === 1 ? 'deal' : 'deals'}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {/* Collapsible Archived Pipelines */}
        {archivedPipelines.length > 0 && (
          <div style={{ borderTop: '1px solid var(--ds-line)', paddingTop: '0.5rem', display: 'grid', gap: '0.5rem' }}>
            <button
              type="button"
              className="crm-btn crm-btn-ghost crm-btn-sm"
              style={{ justifySelf: 'start', paddingLeft: '0.25rem' }}
              aria-expanded={archivedExpanded}
              onClick={() => setArchivedExpanded((v) => !v)}
            >
              {archivedExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <Archive size={13} />
              Archived pipelines ({archivedPipelines.length})
            </button>

            {archivedExpanded && (
              <div style={{ display: 'grid', gap: '0.375rem', minWidth: 0 }}>
                {archivedPipelines.map((pip) => (
                  <div
                    key={pip.slug}
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.5rem',
                      padding: '0.5rem 0.625rem',
                      border: '1px solid var(--ds-line)',
                      borderRadius: 'var(--ds-radius-sm)',
                      backgroundColor: 'var(--ds-subtle)',
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', minWidth: 0 }}>
                      <span style={{ fontSize: '0.8125rem', fontWeight: 500, color: 'var(--ds-muted)' }}>
                        {pip.name}
                      </span>
                      <span className="crm-mono crm-dim">{pip.slug}</span>
                      <span className="crm-pill crm-mono" style={{ fontSize: '0.6875rem' }}>
                        {pip.currency}
                      </span>
                      <span className="crm-pill crm-num" style={{ fontSize: '0.6875rem' }}>
                        {pip.deal_count} {pip.deal_count === 1 ? 'deal' : 'deals'}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      disabled={busy}
                      onClick={() => void handleUnarchivePipeline(pip)}
                    >
                      {unarchivingSlug === pip.slug ? 'Unarchiving...' : 'Unarchive'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Inline Status & Error Banners */}
      {loadError && <ErrorBanner error={loadError} onDismiss={() => setLoadError(null)} />}
      {actionError && <ErrorBanner error={actionError} onDismiss={() => setActionError(null)} />}
      {notice && (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.5rem',
            padding: '0.625rem 0.875rem',
            borderRadius: 'var(--ds-radius-md)',
            border: '1px solid color-mix(in srgb, var(--ds-success) 28%, transparent)',
            backgroundColor: 'var(--ds-success-soft)',
            color: 'var(--ds-foreground)',
            fontSize: '0.8125rem',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4375rem', minWidth: 0 }}>
            <CheckCircle2 size={14} style={{ color: 'var(--ds-success)', flexShrink: 0 }} />
            <span>{notice}</span>
          </span>
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            style={{ padding: '0.125rem', minHeight: 'auto' }}
            aria-label="Dismiss status"
            onClick={() => setNotice(null)}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* CREATE PIPELINE VIEW */}
      {view === 'create' && (
        <form onSubmit={handleCreatePipeline} style={{ display: 'grid', gap: '1rem', minWidth: 0 }}>
          <section className="crm-card">
            <div style={{ display: 'grid', gap: '0.25rem' }}>
              <h3 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.4375rem' }}>
                <Sparkles size={15} style={{ color: 'var(--ds-brand)' }} />
                Create Pipeline
              </h3>
              <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                Start from an Archway blueprint or build a blank custom motion with tailored Stage-Gate rules.
              </p>
            </div>

            {/* Starter Template Selector */}
            <div style={{ display: 'grid', gap: '0.375rem' }}>
              <span className="crm-dim" style={{ fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                Starter template
              </span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                {PIPELINE_STARTER_TEMPLATES.map((tmpl) => (
                  <button
                    key={tmpl.key}
                    type="button"
                    className={`crm-btn crm-btn-sm ${selectedTemplate === tmpl.key ? 'crm-btn-primary' : ''}`}
                    disabled={creating}
                    onClick={() => applyStarterTemplate(tmpl.key)}
                  >
                    {tmpl.name}
                  </button>
                ))}
                <button
                  type="button"
                  className={`crm-btn crm-btn-sm ${selectedTemplate === 'blank_custom' ? 'crm-btn-primary' : ''}`}
                  disabled={creating}
                  onClick={() => applyStarterTemplate('blank_custom')}
                >
                  Blank Custom
                </button>
              </div>
            </div>

            {/* Metadata Inputs */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))',
                gap: '0.625rem',
                minWidth: 0,
              }}
            >
              <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.8125rem', fontWeight: 500, minWidth: 0 }}>
                <span>Pipeline name</span>
                <input
                  required
                  type="text"
                  className="crm-input"
                  style={{ width: '100%', minWidth: 0 }}
                  disabled={creating}
                  placeholder="Enterprise New Business"
                  value={createName}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    setCreateName(nextName);
                    if (!createSlugEdited) {
                      setCreateSlug(toValidSlug(nextName, 'p'));
                    }
                  }}
                />
              </label>

              <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.8125rem', fontWeight: 500, minWidth: 0 }}>
                <span>Slug</span>
                <input
                  required
                  type="text"
                  className="crm-input crm-mono"
                  style={{ width: '100%', minWidth: 0 }}
                  disabled={creating}
                  placeholder="enterprise_new_business"
                  value={createSlug}
                  onChange={(e) => {
                    setCreateSlug(e.target.value.toLowerCase());
                    setCreateSlugEdited(true);
                  }}
                />
              </label>

              <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.8125rem', fontWeight: 500, minWidth: 0 }}>
                <span>Currency</span>
                <select
                  className="crm-select crm-mono"
                  style={{ width: '100%', minWidth: 0 }}
                  disabled={creating}
                  value={createCurrency}
                  onChange={(e) => setCreateCurrency(e.target.value)}
                >
                  {CURRENCY_OPTIONS.map((ccy) => (
                    <option key={ccy} value={ccy}>
                      {ccy}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {createSlug && pipelines.some((p) => p.slug === createSlug.trim()) && (
              <p className="crm-dim" style={{ margin: 0, color: 'var(--ds-warning)' }}>
                A pipeline with slug <span className="crm-mono">{createSlug.trim()}</span> already exists. Choose a unique slug before creating.
              </p>
            )}

            <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.8125rem', fontWeight: 500, minWidth: 0 }}>
              <span>Description (optional)</span>
              <textarea
                className="crm-textarea"
                style={{ width: '100%', minWidth: 0, minHeight: '3.75rem' }}
                maxLength={500}
                disabled={creating}
                placeholder="Describe which revenue motion and deal segment belong in this pipeline."
                value={createDescription}
                onChange={(e) => setCreateDescription(e.target.value)}
              />
            </label>

            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.5rem',
                fontSize: '0.8125rem',
                fontWeight: 500,
                cursor: creating ? 'not-allowed' : 'pointer',
              }}
            >
              <input
                type="checkbox"
                disabled={creating}
                checked={createIsDefault}
                style={{ accentColor: 'var(--ds-brand)' }}
                onChange={(e) => setCreateIsDefault(e.target.checked)}
              />
              Set as default pipeline
            </label>
          </section>

          <section className="crm-card">
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <div style={{ display: 'grid', gap: '0.125rem' }}>
                <h4 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>Initial Stages</h4>
                <span className="crm-dim">
                  Reorder, tune probability %, rotting SLA days, and Stage-Gate Blueprints before creating.
                </span>
              </div>
              <span className="crm-pill crm-num">{createStages.length} stages</span>
            </div>

            <StageListEditor
              stages={createStages}
              disabled={creating}
              onChange={setCreateStages}
              onRequestRemove={(row) => {
                setCreateStages((prev) => (prev.length <= 1 ? prev : prev.filter((s) => s.localId !== row.localId)));
              }}
              onAddStage={() => appendNewStage(setCreateStages, 'create_stage')}
            />

            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'flex-end',
                gap: '0.5rem',
                paddingTop: '0.5rem',
                borderTop: '1px solid var(--ds-line)',
              }}
            >
              {selectedPipeline && (
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  disabled={creating}
                  onClick={() => setView('customize')}
                >
                  Cancel
                </button>
              )}
              <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={creating}>
                <Plus size={13} />
                {creating ? 'Creating pipeline...' : 'Create pipeline'}
              </button>
            </div>
          </section>
        </form>
      )}

      {/* CUSTOMIZE PIPELINE VIEW */}
      {view === 'customize' && selectedPipeline && (
        <div style={{ display: 'grid', gap: '1rem', minWidth: 0 }}>
          {/* Pipeline Metadata Card */}
          <form onSubmit={handleSaveMetadata} className="crm-card">
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'flex-start',
                justifyContent: 'space-between',
                gap: '0.5rem',
              }}
            >
              <div style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.4375rem' }}>
                  <h3 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>{selectedPipeline.name}</h3>
                  <span className="crm-pill crm-mono" style={{ fontSize: '0.6875rem' }}>
                    {selectedPipeline.slug}
                  </span>
                  {selectedPipeline.is_default && (
                    <span className="crm-pill crm-pill-brand" style={{ fontSize: '0.6875rem' }}>
                      Default
                    </span>
                  )}
                  <span className="crm-pill crm-num" style={{ fontSize: '0.6875rem' }}>
                    {selectedPipeline.deal_count} {selectedPipeline.deal_count === 1 ? 'deal' : 'deals'}
                  </span>
                </div>
                <span className="crm-dim">
                  Edit workspace metadata or promote this pipeline as the default for new deals.
                </span>
              </div>

              {!selectedPipeline.is_default && !selectedPipeline.archived_at && (
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  disabled={busy}
                  onClick={() => void handleSetDefault()}
                >
                  <Star size={13} />
                  {settingDefault ? 'Setting default...' : 'Set as default'}
                </button>
              )}
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))',
                gap: '0.625rem',
                minWidth: 0,
              }}
            >
              <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.8125rem', fontWeight: 500, minWidth: 0 }}>
                <span>Pipeline name</span>
                <input
                  required
                  type="text"
                  className="crm-input"
                  style={{ width: '100%', minWidth: 0 }}
                  disabled={busy}
                  value={metaName}
                  onChange={(e) => setMetaName(e.target.value)}
                />
              </label>

              <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.8125rem', fontWeight: 500, minWidth: 0 }}>
                <span>Currency</span>
                <select
                  className="crm-select crm-mono"
                  style={{ width: '100%', minWidth: 0 }}
                  disabled={busy}
                  value={metaCurrency}
                  onChange={(e) => setMetaCurrency(e.target.value)}
                >
                  {currencyChoices.map((ccy) => (
                    <option key={ccy} value={ccy}>
                      {ccy}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.8125rem', fontWeight: 500, minWidth: 0 }}>
              <span>Description</span>
              <textarea
                className="crm-textarea"
                style={{ width: '100%', minWidth: 0, minHeight: '3.5rem' }}
                maxLength={500}
                disabled={busy}
                placeholder="Optional pipeline description..."
                value={metaDescription}
                onChange={(e) => setMetaDescription(e.target.value)}
              />
            </label>

            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy}>
                <Save size={13} />
                {savingMeta ? 'Saving details...' : 'Save pipeline details'}
              </button>
            </div>
          </form>

          {/* Stage & Stage-Gate Blueprint Editor Card */}
          <section className="crm-card">
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <div style={{ display: 'grid', gap: '0.125rem' }}>
                <h4 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>
                  Stages &amp; Stage-Gate Blueprint
                </h4>
                <span className="crm-dim">
                  Changes apply atomically via <span className="crm-mono">PUT /pipelines/{selectedPipeline.slug}/stages</span>.
                </span>
              </div>
              <span className="crm-pill crm-num">{editStages.length} stages</span>
            </div>

            <StageListEditor
              stages={editStages}
              disabled={busy}
              onChange={setEditStages}
              onRequestRemove={handleRequestRemoveEditStage}
              onAddStage={() => appendNewStage(setEditStages, 'edit_stage')}
            />

            {/* Inline Migration Prompts for Removed Stages with Deals */}
            {removedMigrations.length > 0 && (
              <div className="crm-approval-callout" style={{ fontSize: '0.8125rem' }}>
                <div style={{ fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                  <AlertTriangle size={14} style={{ color: 'var(--ds-warning)' }} />
                  Removed stages with active deals require a migration target
                </div>
                <div style={{ display: 'grid', gap: '0.5rem' }}>
                  {removedMigrations.map((rem) => (
                    <div
                      key={rem.stage.slug}
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '0.5rem',
                        padding: '0.5rem 0.625rem',
                        borderRadius: 'var(--ds-radius-sm)',
                        border: '1px solid var(--ds-line)',
                        backgroundColor: 'var(--ds-card)',
                      }}
                    >
                      <label
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          gap: '0.5rem',
                          flex: '1 1 14rem',
                          minWidth: 0,
                        }}
                      >
                        <span style={{ fontWeight: 500 }}>
                          Migrate <span className="crm-num">{rem.stage.dealCount}</span>{' '}
                          {rem.stage.dealCount === 1 ? 'deal' : 'deals'} from{' '}
                          <span className="crm-mono">{rem.stage.name}</span> to
                        </span>
                        <select
                          aria-label={`Migrate ${rem.stage.dealCount} deals from ${rem.stage.name} to`}
                          className="crm-select"
                          style={{ minHeight: '1.875rem', fontSize: '0.75rem', maxWidth: '100%' }}
                          disabled={busy}
                          value={editStages.some((s) => s.slug === rem.migrateToSlug) ? rem.migrateToSlug : ''}
                          onChange={(e) => {
                            const nextTarget = e.target.value;
                            setRemovedMigrations((prev) =>
                              prev.map((m) =>
                                m.stage.slug === rem.stage.slug ? { ...m, migrateToSlug: nextTarget } : m,
                              ),
                            );
                          }}
                        >
                          {!editStages.some((s) => s.slug === rem.migrateToSlug) && (
                            <option value="">Select destination stage...</option>
                          )}
                          {editStages.map((s) => (
                            <option key={s.localId} value={s.slug}>
                              {s.name} ({s.slug})
                            </option>
                          ))}
                        </select>
                      </label>
                      <button
                        type="button"
                        className="crm-btn crm-btn-sm"
                        disabled={busy}
                        onClick={() => handleUndoRemoveStage(rem.stage.slug)}
                      >
                        <RotateCcw size={12} />
                        Undo
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.5rem',
                paddingTop: '0.5rem',
                borderTop: '1px solid var(--ds-line)',
              }}
            >
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                disabled={busy}
                onClick={() => {
                  setActionError(null);
                  setNotice(null);
                  hydrateCustomizeFromPipeline(selectedPipeline);
                }}
              >
                <RotateCcw size={13} />
                Reset edits
              </button>
              <button
                type="button"
                className="crm-btn crm-btn-primary crm-btn-sm"
                disabled={busy}
                onClick={() => void handleSaveStages()}
              >
                <Save size={13} />
                {savingStages ? 'Saving stages...' : 'Save stages'}
              </button>
            </div>
          </section>

          {/* Safe Archive or Delete Collapsible Card */}
          <section className="crm-card" style={{ gap: '0.625rem' }}>
            <button
              type="button"
              className="crm-btn crm-btn-ghost crm-btn-sm"
              style={{
                justifyContent: 'space-between',
                width: '100%',
                padding: '0.125rem 0',
                minHeight: 'auto',
              }}
              aria-expanded={dangerExpanded}
              onClick={() => setDangerExpanded((v) => !v)}
            >
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.4375rem',
                  fontSize: '0.8125rem',
                  fontWeight: 600,
                  color: 'var(--ds-danger)',
                }}
              >
                <Archive size={14} />
                Archive or Delete Pipeline
              </span>
              {dangerExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>

            {dangerExpanded && (
              <div
                style={{
                  borderTop: '1px solid var(--ds-line)',
                  paddingTop: '0.75rem',
                  display: 'grid',
                  gap: '0.75rem',
                  minWidth: 0,
                }}
              >
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'center' }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.8125rem', cursor: 'pointer' }}>
                    <input
                      type="radio"
                      name={`delete-mode-${selectedPipeline.slug}`}
                      value="archive"
                      checked={deleteMode === 'archive'}
                      disabled={busy}
                      style={{ accentColor: 'var(--ds-brand)' }}
                      onChange={() => {
                        setDeleteMode('archive');
                        setImpactPreview(null);
                      }}
                    />
                    Archive (reversible)
                  </label>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.8125rem', cursor: 'pointer' }}>
                    <input
                      type="radio"
                      name={`delete-mode-${selectedPipeline.slug}`}
                      value="delete"
                      checked={deleteMode === 'delete'}
                      disabled={busy}
                      style={{ accentColor: 'var(--ds-danger)' }}
                      onChange={() => {
                        setDeleteMode('delete');
                        setImpactPreview(null);
                      }}
                    />
                    Permanently delete
                  </label>
                </div>

                <div>
                  <button
                    type="button"
                    className="crm-btn crm-btn-sm"
                    disabled={busy}
                    onClick={() => void handleCheckDeleteImpact()}
                  >
                    {checkingImpact ? 'Checking impact...' : 'Check impact'}
                  </button>
                </div>

                {impactPreview && impactPreview.mode === deleteMode && (
                  <div
                    className={
                      impactPreview.affected_deals > 0 || impactPreview.active_pipelines_remaining === 0
                        ? 'crm-approval-callout'
                        : 'crm-subtle-banner'
                    }
                    style={{ display: 'grid', gap: '0.625rem', fontSize: '0.8125rem' }}
                  >
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                      <span style={{ fontWeight: 600, color: 'var(--ds-foreground)' }}>
                        Impact preview ({impactPreview.mode === 'delete' ? 'Permanent delete' : 'Archive'}):
                      </span>
                      <span className="crm-pill crm-num">
                        {impactPreview.affected_deals} affected{' '}
                        {impactPreview.affected_deals === 1 ? 'deal' : 'deals'}
                      </span>
                      {impactPreview.open_deals > 0 && (
                        <span className="crm-pill crm-pill-warn crm-num">
                          {impactPreview.open_deals} open
                        </span>
                      )}
                    </div>

                    {impactPreview.active_pipelines_remaining === 0 ? (
                      <p style={{ margin: 0, color: 'var(--ds-danger)', fontWeight: 500 }}>
                        At least one active pipeline must remain in the workspace. Create another pipeline before archiving or deleting this one.
                      </p>
                    ) : impactPreview.affected_deals > 0 ? (
                      <div style={{ display: 'grid', gap: '0.5rem' }}>
                        <p style={{ margin: 0, color: 'var(--ds-foreground)' }}>
                          Choose a destination active pipeline and stage to migrate all{' '}
                          <strong className="crm-num">{impactPreview.affected_deals}</strong>{' '}
                          {impactPreview.affected_deals === 1 ? 'deal' : 'deals'} before confirming.
                        </p>
                        {otherActivePipelines.length === 0 ? (
                          <p style={{ margin: 0, color: 'var(--ds-danger)' }}>
                            No other active pipeline is available for deal migration.
                          </p>
                        ) : (
                          <div
                            style={{
                              display: 'grid',
                              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))',
                              gap: '0.5rem',
                            }}
                          >
                            <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.75rem', fontWeight: 500 }}>
                              <span>Destination pipeline</span>
                              <select
                                className="crm-select"
                                style={{ width: '100%', minWidth: 0, fontSize: '0.8125rem' }}
                                disabled={busy}
                                value={migrateToPipelineSlug}
                                onChange={(e) => setMigrateToPipelineSlug(e.target.value)}
                              >
                                {otherActivePipelines.map((p) => (
                                  <option key={p.slug} value={p.slug}>
                                    {p.name} ({p.currency})
                                  </option>
                                ))}
                              </select>
                            </label>
                            <label style={{ display: 'grid', gap: '0.25rem', fontSize: '0.75rem', fontWeight: 500 }}>
                              <span>Destination stage</span>
                              <select
                                className="crm-select"
                                style={{ width: '100%', minWidth: 0, fontSize: '0.8125rem' }}
                                disabled={busy || !destinationPipeline}
                                value={migrateToStageSlug}
                                onChange={(e) => setMigrateToStageSlug(e.target.value)}
                              >
                                {(destinationPipeline?.stages ?? []).map((st) => (
                                  <option key={st.slug} value={st.slug}>
                                    {st.name} ({Math.round(st.probability_bps / 100)}%)
                                  </option>
                                ))}
                              </select>
                            </label>
                          </div>
                        )}
                      </div>
                    ) : (
                      <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                        0 deals are currently in this pipeline. Safe to {deleteMode}.
                      </p>
                    )}

                    <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '0.5rem' }}>
                      <button
                        type="button"
                        className="crm-btn crm-btn-sm"
                        disabled={busy}
                        onClick={() => setImpactPreview(null)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="crm-btn crm-btn-sm"
                        style={{
                          borderColor: 'var(--ds-danger)',
                          backgroundColor: 'var(--ds-danger)',
                          color: 'var(--ds-on-brand)',
                          fontWeight: 600,
                        }}
                        disabled={busy || !canConfirmDelete}
                        onClick={() => void handleConfirmDeleteOrArchive()}
                      >
                        <Trash2 size={13} />
                        {deletingPipeline
                          ? deleteMode === 'delete'
                            ? 'Deleting...'
                            : 'Archiving...'
                          : deleteMode === 'delete'
                            ? 'Confirm permanent delete'
                            : 'Confirm archive'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );

  if (mode === 'embedded') {
    return (
      <section className="crm-section" style={{ minWidth: 0, maxWidth: '100%', overflowX: 'hidden' }}>
        <div className="crm-section-head">
          <div style={{ display: 'grid', gap: '0.1875rem', minWidth: 0 }}>
            <h2 style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
              <GitBranch size={16} style={{ color: 'var(--ds-brand)' }} />
              Pipelines &amp; Stage-Gate Blueprints
            </h2>
            <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
              Create revenue pipelines, reorder stages, configure required fields, buying committee roles, and approval gates.
            </p>
          </div>
        </div>
        {builderContent}
      </section>
    );
  }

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
        if (e.target === e.currentTarget && !busy) onClose?.();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={{
          width: '100%',
          maxWidth: '46rem',
          height: '100%',
          backgroundColor: 'var(--ds-card)',
          borderLeft: '1px solid var(--crm-line-control)',
          boxShadow: 'var(--ds-shadow-float)',
          display: 'flex',
          flexDirection: 'column',
          minWidth: 0,
          overflowX: 'hidden',
        }}
      >
        {/* Drawer Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '0.75rem',
            padding: '1.125rem 1.25rem',
            borderBottom: '1px solid var(--ds-line)',
            flexShrink: 0,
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
              <GitBranch size={16} style={{ color: 'var(--ds-brand)' }} />
              Pipeline &amp; Stage-Gate Builder
            </h2>
            <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
              Configure pipelines, stage probability, rotting SLAs, and Action Ledger Stage-Gate rules.
            </p>
          </div>
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            disabled={busy}
            aria-label="Close pipeline builder"
            onClick={() => onClose?.()}
          >
            <X size={16} />
          </button>
        </div>

        {/* Drawer Body */}
        <div
          style={{
            flex: 1,
            overflowY: 'auto',
            overflowX: 'hidden',
            padding: '1rem 1.25rem 1.5rem',
            minWidth: 0,
          }}
        >
          {builderContent}
        </div>
      </div>
    </div>
  );
}
