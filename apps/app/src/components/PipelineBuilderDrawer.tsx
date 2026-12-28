'use client';

import { Card, CardHeader, CardTitle, CardFooter, Disclosure } from '@archwayai/ui/ui';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Archive, CheckCircle2, ChevronDown, ChevronRight, ChevronUp, GitBranch, GripVertical, Lock, Plus, Trash2, X } from 'lucide-react';
import {
  PIPELINE_STARTER_TEMPLATES,
  STAGE_GATE_COMMON_FIELDS,
  STAGE_GATE_COMMON_ROLES,
  type PipelineStageInput,
  type PipelineStarterTemplate,
  type StageGateConfig,
} from '@archwayai/crm-contracts';
import { PageActions } from '@archwayai/ui/frame';
import { Button, Checkbox, DataTable, Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter, SelectField, SidePanel, Switch } from '@archwayai/ui/ui';
import { confirmDraftExit, useDraftNavigation, mayLeaveDraft } from '@/lib/draft-navigation';
import { formatHumanLabel, formatCurrencyCents } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

export interface PipelineBuilderDrawerProps {
  mode: 'drawer' | 'embedded' | 'page';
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
  deal_count: number | null;
  open_deal_count: number | null;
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
  deal_count: number | null;
  open_deal_count: number | null;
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
  dealCount: number | null;
  openDealCount: number | null;
  gateExpanded: boolean;
  commonFields: string[];
  customFieldsText: string;
  commonRoles: string[];
  extraRoles: string[];
  requiresApproval: boolean;
  preservedRules: ValidationRuleRef[];
}

interface RemovedStageMigration {
  index: number;
  stage: EditableStageRow;
  migrateToSlug: string;
}

// Keep pending rows in their displayed slots even when undoing removals out of order.
function stagesWithRemovals(stages: EditableStageRow[], removals: RemovedStageMigration[]) {
  const rows = [...stages];
  for (const {stage, index} of [...removals].sort((a, b) => a.index - b.index)) {
    rows.splice(index, 0, stage);
  }
  return rows;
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
const currencyNames = new Intl.DisplayNames(['en'], {type:'currency', fallback:'none'});
function currencyName(code: string) {
  if (!/^[A-Z]{3}$/.test(code)) return code || '—';
  if (code === 'USD') return 'US dollar';
  return currencyNames.of(code) ?? code;
}
const CURRENCY_SELECT_OPTIONS: readonly CrmSelectOption[] = CURRENCY_OPTIONS.map((ccy) => ({
  value: ccy,
  label: `${currencyName(ccy)} (${ccy})`,
}));
const STAGE_CATEGORY_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'open', label: 'Open' },
  { value: 'won', label: 'Won' },
  { value: 'lost', label: 'Lost' },
];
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

function readCount(value: unknown) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  return Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null;
}

export function parseStageDto(raw: unknown, fallbackIndex: number): PipelineStageItem | null {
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
    deal_count: readCount(rec.deal_count),
    open_deal_count: readCount(rec.open_deal_count),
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
    deal_count: readCount(rec.deal_count),
    open_deal_count: rec.open_deal_count != null && Number.isFinite(Number(rec.open_deal_count)) ? Number(rec.open_deal_count) : null,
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
          error: `Stage "${name}" time limit must be blank or a whole number between 1 and 365 days.`,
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

function entryLabel(value: string) {
  if (value === "amount_cents") return "Amount";
  if (value === "close_date") return "Close date";
  const field = STAGE_GATE_COMMON_FIELDS.find(item => item.slug === value);
  const role = STAGE_GATE_COMMON_ROLES.find(item => item.slug === value);
  return (field?.label ?? role?.label ?? formatHumanLabel(value)).replace(/ \([a-z_]+\)$/, '');
}


function serializeEditableStages(rows: EditableStageRow[]): string {
  return JSON.stringify(
    rows.map((r) => ({
      slug: r.slug.trim(),
      name: r.name,
      probabilityPct: r.probabilityPct,
      stageCategory: r.stageCategory,
      rottingDays: r.rottingDays,
      commonFields: [...r.commonFields].sort(),
      customFields: r.customFieldsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .sort(),
      commonRoles: [...r.commonRoles].sort(),
      extraRoles: [...r.extraRoles].sort(),
      requiresApproval: r.requiresApproval,
    })),
  );
}

function normalizeErrText(s: string): string {
  return s.trim().toLowerCase().replace(/[.:\s]+$/, '');
}

function sentenceCase(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function ErrorBanner({ error, onDismiss }: { error: BannerError; onDismiss?: () => void }) {
  const uniqueViolations: ApiViolation[] = [];
  const seen = new Set<string>();
  for (const v of error.violations ?? []) {
    const key = normalizeErrText(v.message);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    uniqueViolations.push(v);
  }

  const normMessage = normalizeErrText(error.message);
  const joinedViolations = normalizeErrText(uniqueViolations.map((v) => v.message).join('; '));
  const messageDuplicatesViolations =
    uniqueViolations.length > 0 &&
    (normMessage === joinedViolations ||
      (uniqueViolations.length === 1 && normMessage === normalizeErrText(uniqueViolations[0]!.message)));

  const distinctViolations = messageDuplicatesViolations
    ? uniqueViolations.length > 1
      ? uniqueViolations
      : []
    : uniqueViolations.filter((v) => normalizeErrText(v.message) !== normMessage);

  const heading =
    messageDuplicatesViolations && uniqueViolations.length > 1
      ? error.requiresApproval
        ? 'Approval required'
        : 'Please review the following issues'
      : messageDuplicatesViolations && uniqueViolations.length === 1
        ? sentenceCase(uniqueViolations[0]!.message)
        : error.message;

  return (
    <div
      className="crm-runs"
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
              {heading}
            </span>
            {distinctViolations.length > 0 && (
              <ul className="crm-gate-violations">
                {distinctViolations.map((v, idx) => (
                  <li key={`${v.field ?? 'rule'}-${idx}`}>
                    <span>{sentenceCase(v.message)}</span>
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
  removals?: RemovedStageMigration[];
  stages: EditableStageRow[];
  disabled?: boolean;
  onChange: (updater: (prev: EditableStageRow[]) => EditableStageRow[]) => void;
  onRequestRemove: (row: EditableStageRow) => void;
  onAddStage: () => void;
}

function StageListEditor({
  stages,
  removals = [],
  disabled: readOnly = false,
  onChange,
  onRequestRemove,
  onAddStage,
}: StageListEditorProps) {
  const updateRow = (localId: string, patch: Partial<EditableStageRow>) => {
    onChange((prev) => prev.map((r) => (r.localId === localId ? { ...r, ...patch } : r)));
  };

  const draggedStage = useRef<string | null>(null);
  const moveRow = (localId: string, target: number) => {
    if (target < 0 || target >= stages.length) return;
    onChange((prev) => {
      const index = prev.findIndex(stage => stage.localId === localId);
      if (index < 0 || index === target || target >= prev.length) return prev;
      const moved = prev[index];
      if (!moved) return prev;
      const next = prev.filter(stage => stage.localId !== localId);
      next.splice(target, 0, moved);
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

  const displayed = stagesWithRemovals(stages, removals);
  return (
    <>
    <div className="crm-stage-table">
      <div className="crm-stage-row crm-stage-head" aria-hidden="true">
        <span>Stage</span><span>Chance to win</span><span>Limit</span>
        <span>Needed to enter</span><span>Needs approval</span>
      </div>
      {displayed.map(row => {
        const idx = stages.indexOf(row);
        const disabled = readOnly || idx < 0;

        const requirements = [...row.commonFields, ...row.commonRoles, ...row.extraRoles].map(entryLabel);
        if (row.customFieldsText.trim()) requirements.push('Custom fields');
        if (row.preservedRules.length) requirements.push('Other rules');
        return (
          <div key={row.localId}>
            <div className="crm-stage-row" data-removing={idx < 0}
              onDragOver={event => {
                if (disabled || !draggedStage.current) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
              }}
              onDrop={event => {
                if (disabled || !draggedStage.current) return;
                event.preventDefault();
                moveRow(draggedStage.current, idx);
                draggedStage.current = null;
              }}>
              <div className="crm-form-field crm-stage-name">
                  {idx < 0 && <span className="crm-stage-handle" aria-label="Removal pending" style={{cursor:'default'}}><GripVertical size={16} aria-hidden/></span>}
                  {!disabled && <span className="crm-stage-handle" draggable
                    aria-label={`Drag ${row.name || `stage ${idx + 1}`} to reorder`}
                    title="Drag to reorder"
                    onDragStart={event => {
                      draggedStage.current = row.localId;
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', row.localId);
                    }}
                    onDragEnd={() => { draggedStage.current = null; }}>
                    <GripVertical size={16} aria-hidden="true" />
                  </span>}
                <label htmlFor={`${row.localId}-name`} className="crm-form-label">
                  Stage name
                </label>
                <input
                  id={`${row.localId}-name`}
                  type="text"
                  className="crm-input"
                  style={{
                    minHeight: 'var(--crm-ctrl-sm)',
                    backgroundColor: 'var(--ds-card)',
                  }}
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
              </div>
              <div className="crm-form-field">
                <label htmlFor={`${row.localId}-prob`} className="crm-form-label">
                  Chance to win
                </label>
                <div className="crm-stage-unit">
                <input
                  id={`${row.localId}-prob`}
                  title="0–100%"
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  className="crm-input crm-num"
                  style={{
                    minHeight: 'var(--crm-ctrl-sm)',
                    paddingInline: 0,
                    width: `${Math.max(1, row.probabilityPct.length)}ch`,
                  }}
                  disabled={disabled}
                  value={row.probabilityPct}
                  onChange={(e) => updateRow(row.localId, { probabilityPct: e.target.value })}
                />
                {row.probabilityPct !== '' && <span aria-hidden="true">%</span>}
                </div>
              </div>
              <div className="crm-form-field">
                <label htmlFor={`${row.localId}-sla`} className="crm-form-label">
                  Limit
                </label>
                <div className="crm-stage-unit">
                <input
                  id={`${row.localId}-sla`}
                  title="Leave blank or enter 1–365 whole days"
                  type="number"
                  min={1}
                  max={365}
                  step={1}
                  className="crm-input crm-num"
                  style={{
                    minHeight: 'var(--crm-ctrl-sm)',
                    paddingInline: 0,
                    width: `${row.rottingDays.length || 5}ch`,
                  }}
                  disabled={disabled}
                  placeholder="None"
                  value={row.rottingDays}
                  onChange={(e) => updateRow(row.localId, { rottingDays: e.target.value })}
                />
                {row.rottingDays !== '' && <span aria-hidden="true">{row.rottingDays === '1' ? 'day' : 'days'}</span>}
                </div>
              </div>

              <div className="crm-form-field">
                <span className="crm-stage-label">Needed to enter</span>
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  style={{ minHeight: '1.75rem', padding: '0.1875rem 0.5rem' }}
                  disabled={disabled}
                  aria-expanded={row.gateExpanded}
                  onClick={() => updateRow(row.localId, { gateExpanded: !row.gateExpanded })}
                >
                  {requirements.join(', ') || 'Nothing'}

                </button>
              </div>
              <label className="crm-stage-approval"><span className="crm-stage-label">Needs approval</span>
                <Switch aria-label={'Needs approval for '+row.name} checked={row.requiresApproval}
                  disabled={disabled} onCheckedChange={checked=>updateRow(row.localId,{requiresApproval:checked})} />
              </label>
              <div className="crm-panel-buttons">
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.125rem' }}>
                  <button
                    type="button"
                    className="crm-btn crm-btn-ghost crm-btn-sm"
                    style={{ padding: '0.1875rem', minHeight: '1.5rem' }}
                    disabled={disabled || idx === 0}
                    aria-label={`Move ${row.name || `stage ${idx + 1}`} up`}
                    title="Move stage up"
                    onClick={() => moveRow(row.localId, idx - 1)}
                  >
                    <ChevronUp size={14} />
                  </button>
                  <button
                    type="button"
                    className="crm-btn crm-btn-ghost crm-btn-sm"
                    style={{ padding: '0.1875rem', minHeight: '1.5rem' }}
                    disabled={disabled || idx === stages.length - 1}
                    aria-label={`Move ${row.name || `stage ${idx + 1}`} down`}
                    title="Move stage down"
                    onClick={() => moveRow(row.localId, idx + 1)}
                  >
                    <ChevronDown size={14} />
                  </button>
                </div>
                <button
                  type="button"
                  className="crm-btn crm-btn-danger-ghost crm-btn-sm"
                  style={{ padding: 0, minHeight: '1.75rem', width: '1.75rem' }}
                  disabled={disabled || stages.length <= 1}
                  id={`${row.localId}-remove`}
                  aria-label="Remove stage"
                  title={stages.length <= 1 ? 'Pipeline requires at least one stage' : `Remove ${row.name || `stage ${idx + 1}`}`}
                  onClick={() => onRequestRemove(row)}
                >
                  <Trash2 size={13} />
                </button>

              </div>
            </div>
            {/* Expandable Entry requirements Editor */}
            {idx >= 0 && row.gateExpanded && (
              <div
                style={{
                  borderTop: '1px solid var(--ds-line)',
                  paddingTop: '0.75rem',
                  display: 'grid',
                  gap: '0.75rem',
                  minWidth: 0,
                }}
              >
                <div className="crm-panel-buttons">
              <div className="crm-form-field">
                <label htmlFor={`${row.localId}-category`} className="crm-form-label">
                  Category
                </label>
                <CrmSelect
                  id={`${row.localId}-category`}
                  ariaLabel={`Stage ${idx + 1} category`}
                  size="sm"
                  disabled={disabled}
                  value={row.stageCategory}
                  options={STAGE_CATEGORY_OPTIONS}
                  style={{ width: '100%', backgroundColor: 'var(--ds-card)', fontSize: '0.8125rem' }}
                  onChange={(val) => {
                    const nextCat = val as StageCategory;
                    const patch: Partial<EditableStageRow> = { stageCategory: nextCat };
                    if (nextCat === 'won' && row.probabilityPct !== '100') patch.probabilityPct = '100';
                    if (nextCat === 'lost' && row.probabilityPct !== '0') patch.probabilityPct = '0';
                    updateRow(row.localId, patch);
                  }}
                />
              </div>
                {row.isExisting && row.dealCount != null && row.dealCount > 0 && (
                  <span
                    className="crm-pill crm-num"
                    style={{ fontSize: '0.6875rem', backgroundColor: 'var(--ds-card)' }}
                  >
                    {row.dealCount} {row.dealCount === 1 ? 'deal' : 'deals'}
                  </span>
                )}
                </div>
                <Disclosure summary="Stage identifier" openOnError>
              <div className="crm-form-field">
                <label
                  htmlFor={`${row.localId}-slug`}
                  className="crm-form-label"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                >
                  Short name
                  {row.isExisting && <Lock size={10} aria-label="Locked" />}
                </label>
                <input
                  id={`${row.localId}-slug`}
                  type="text"
                  className="crm-input crm-mono"
                  style={{
                    minHeight: 'var(--crm-ctrl-sm)',
                    fontSize: '0.75rem',
                    backgroundColor: row.isExisting ? 'var(--ds-ground)' : 'var(--ds-card)',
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
              </div>
                </Disclosure>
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
                          <Checkbox
                            disabled={disabled}
                            checked={checked}
                            onCheckedChange={() => toggleCommonField(row, field.slug)}
                          />
                          <span style={{ overflowWrap: 'anywhere' }}>{entryLabel(field.slug)}</span>
                        </label>
                      );
                    })}
                  </div>
                  <div className="crm-form-field" style={{ marginTop: '0.25rem' }}>
                    <label htmlFor={`${row.localId}-custom-fields`} className="crm-form-label">
                      Custom required field slugs (comma-separated)
                    </label>
                    <input
                      id={`${row.localId}-custom-fields`}
                      type="text"
                      className="crm-input crm-mono"
                      style={{ minHeight: 'var(--crm-ctrl-sm)', fontSize: '0.75rem', backgroundColor: 'var(--ds-card)' }}
                      disabled={disabled}
                      placeholder="e.g. champion_notes, legal_entity_id"
                      value={row.customFieldsText}
                      onChange={(e) => updateRow(row.localId, { customFieldsText: e.target.value })}
                    />
                  </div>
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
                          <Checkbox
                            disabled={disabled}
                            checked={checked}
                            onCheckedChange={() => toggleCommonRole(row, role.slug)}
                          />
                          <span>{entryLabel(role.slug)}</span>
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
    </div>
      <div>
        <button
          type="button"
          className="crm-btn crm-btn-ghost crm-btn-sm"
          disabled={readOnly || stages.length >= 30}
          onClick={onAddStage}
        >

          <Plus size={14} aria-hidden="true" /> Add stage
        </button>
      </div>
    </>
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
  const createFormId = useId();
  const nextLocalIdRef = useRef(1);
  const allocateLocalId = (prefix: string) => {
    const id = `${prefix}_${nextLocalIdRef.current}`;
    nextLocalIdRef.current += 1;
    return id;
  };

  const isActive = mode !== 'drawer' || open;

  const [pipelines, setPipelines] = useState<PipelineItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<BannerError | null>(null);
  const [view, setView] = useState<BuilderView>(initialView);
  const [selectedSlug, setSelectedSlug] = useState<string>(initialPipelineSlug ?? '');
  const [editing, setEditing] = useState(false);

  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<BannerError | null>(null);
  const [reloadRequired, setReloadRequired] = useState<string | null>(null);
  const [reviewDefault, setReviewDefault] = useState(false);
  const [reviewDelete, setReviewDelete] = useState(false);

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
  const [savingAll, setSavingAll] = useState(false);
  const [settingDefault, setSettingDefault] = useState(false);
  const [unarchivingSlug, setUnarchivingSlug] = useState<string | null>(null);

  // Customize Stages state
  const [editStages, setEditStages] = useState<EditableStageRow[]>([]);
  const [removedMigrations, setRemovedMigrations] = useState<RemovedStageMigration[]>([]);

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
    () => pipelines.find((p) => p.slug === selectedSlug) ?? null,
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
    savingAll ||
    settingDefault ||
    checkingImpact ||
    deletingPipeline ||
    unarchivingSlug !== null;

  const metaDirty = useMemo(() => {
    if (!selectedPipeline) return false;
    return (
      metaName !== selectedPipeline.name ||
      metaDescription !== (selectedPipeline.description ?? '') ||
      metaCurrency !== selectedPipeline.currency
    );
  }, [selectedPipeline, metaName, metaDescription, metaCurrency]);

  const baselineStagesSig = useMemo(() => {
    if (!selectedPipeline) return '';
    return serializeEditableStages(
      selectedPipeline.stages.map((st) => makeEditableFromPersisted(st, 'baseline')),
    );
  }, [selectedPipeline]);

  const currentStagesSig = useMemo(() => serializeEditableStages(editStages), [editStages]);

  const stagesDirty = useMemo(() => {
    if (!selectedPipeline) return false;
    return removedMigrations.length > 0 || currentStagesSig !== baselineStagesSig;
  }, [selectedPipeline, removedMigrations.length, currentStagesSig, baselineStagesSig]);

  const isDirty = metaDirty || stagesDirty;
  const [pending, setPending] = useState<EditableStageRow | null>(null);
  const [destination, setDestination] = useState('');
  const [newDirty, setNewDirty] = useState(false);
  useDraftNavigation(isActive && (view === 'create' ? newDirty : isDirty));
  const target = editStages.find(stage => stage.slug === destination && destination);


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
        if (!res.ok || !json?.ok) {
          setLoadError(parseApiError(res.status, json, 'Unable to load pipelines'));
          return;
        }
        const rawList = Array.isArray(json?.pipelines) ? json.pipelines : [];
        const parsed = rawList
          .map(parsePipelineDto)
          .filter((p): p is PipelineItem => p !== null);
        setPipelines(parsed);

        const active = parsed.filter((p) => !p.archived_at);
        if (preferredSlug && !parsed.some(p => p.slug === preferredSlug)) {
          setSelectedSlug('');
          hydrateCustomizeFromPipeline(null);
          setLoadError({ message: 'This pipeline is unavailable. Choose another pipeline.' });
          return;
        }
        const targetSlug = preferredSlug ||
          active.find((p) => p.is_default)?.slug ||
          active[0]?.slug ||
          parsed[0]?.slug ||
          '';

        if (targetSlug) {
          setSelectedSlug(targetSlug);
          const matched = parsed.find((p) => p.slug === targetSlug) ?? null;
          hydrateCustomizeFromPipeline(matched);
          if (matched) setReloadRequired(current => current === targetSlug ? null : current);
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

  const metaCurrencyOptions = useMemo<CrmSelectOption[]>(() => {
    const base: string[] = [...CURRENCY_OPTIONS];
    if (metaCurrency && !base.includes(metaCurrency)) base.push(metaCurrency);
    return base.map((ccy) => ({ value: ccy, label: ccy }));
  }, [metaCurrency]);

  const activePipelineOptions = useMemo<CrmSelectOption[]>(
    () =>
      activePipelines.map((pip) => ({
        value: pip.slug,
        label: pip.name,
        hint: `${pip.deal_count ?? 'Unknown'} ${pip.deal_count === 1 ? 'deal' : 'deals'}`,
      })),
    [activePipelines],
  );

  const editStageMigrationOptions = useMemo<CrmSelectOption[]>(
    () =>
      editStages.map((s) => ({
        value: s.slug,
        label: s.name + ', ' + s.probabilityPct + '% chance to win',
      })),
    [editStages],
  );

  const migrationPipelineOptions = useMemo<CrmSelectOption[]>(
    () =>
      otherActivePipelines.map((p) => ({
        value: p.slug,
        label: p.name,
        hint: p.currency,
      })),
    [otherActivePipelines],
  );

  const migrationStageOptions = useMemo<CrmSelectOption[]>(
    () =>
      (destinationPipeline?.stages ?? []).map((st) => ({
        value: st.slug,
        label: st.name,
        hint: `${Math.round(st.probability_bps / 100)}%`,
      })),
    [destinationPipeline],
  );

  if (mode === 'drawer' && !open) {
    return null;
  }

  const handleSelectPipeline = (pip: PipelineItem) => {
    if (!mayLeaveDraft()) return;
    setLoadError(null);
    setSelectedSlug(pip.slug);
    setView('customize');
    setNotice(null);
    setActionError(null);
    hydrateCustomizeFromPipeline(pip);
  };

  const handleOpenCreateView = () => {
    if (!mayLeaveDraft()) return;
    if (selectedPipeline) hydrateCustomizeFromPipeline(selectedPipeline);
    setNewDirty(false);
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
      if (!res.ok || !json?.ok) {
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

  const handleSaveAll = async () => {
    if (!selectedPipeline || reloadRequired === selectedPipeline.slug || (!metaDirty && !stagesDirty)) return;
    setNotice(null);
    setActionError(null);

    const trimmedName = metaName.trim();
    if (metaDirty && !trimmedName) {
      setActionError({ message: 'Pipeline name cannot be empty.' });
      return;
    }

    let stagesPayload: Record<string, unknown> | null = null;
    if (stagesDirty) {
      const built = buildStageInputs(editStages);
      if (!built.ok) {
        setActionError({ message: built.error });
        return;
      }

      const retainedSlugs = new Set(built.stages.map((s) => s.slug));
      const migrateRemovedTo: Record<string, string> = {};
      for (const rem of removedMigrations) {
        if (rem.stage.dealCount === 0) continue;
        if (!rem.migrateToSlug || !retainedSlugs.has(rem.migrateToSlug)) {
          setActionError({
            message: `Choose a remaining destination stage to migrate ${rem.stage.dealCount} deal(s) from "${rem.stage.name}".`,
          });
          return;
        }
        migrateRemovedTo[rem.stage.slug] = rem.migrateToSlug;
      }

      stagesPayload = { stages: built.stages };
      if (Object.keys(migrateRemovedTo).length > 0) {
        stagesPayload.migrate_removed_to = migrateRemovedTo;
      }
    }

    setSavingAll(true);
    let savedMeta = false;
    let savedStages = false;
    let migratedCount = 0;

    try {
      if (metaDirty) {
        const res = await fetch(`/api/crm/pipelines/${encodeURIComponent(selectedPipeline.slug)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(metaName !== selectedPipeline.name ? {name: trimmedName} : {}),
            ...(metaDescription !== (selectedPipeline.description ?? '') ? {description: metaDescription.trim() || null} : {}),
            ...(metaCurrency !== selectedPipeline.currency ? {currency: metaCurrency} : {}),
          }),
        });
        const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !json?.ok) {
          setActionError(parseApiError(res.status, json, 'Could not save pipeline details'));
          return;
        }
        savedMeta = true;
      }

      if (stagesPayload) {
        const res = await fetch(
          `/api/crm/pipelines/${encodeURIComponent(selectedPipeline.slug)}/stages`,
          {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(stagesPayload),
          },
        );
        const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !json?.ok) {
          if (savedMeta || res.ok || res.status >= 500) setReloadRequired(selectedPipeline.slug);
          if (savedMeta) {
            setPipelines((prev) =>
              prev.map((p) =>
                p.slug === selectedPipeline.slug
                  ? {
                      ...p,
                      name: trimmedName,
                      description: metaDescription.trim() || null,
                      currency: metaCurrency,
                    }
                  : p,
              ),
            );
            onChanged?.(selectedPipeline.slug);
            setNotice('Pipeline details were saved. The stage changes were not confirmed.');
          }
          setActionError(parseApiError(res.status, json, 'Could not save stages'));
          return;
        }
        savedStages = true;
        migratedCount = Number(json?.migrated_deals ?? 0);
      }

      if (savedMeta && savedStages) {
        setNotice(
          migratedCount > 0
            ? `Saved pipeline changes and migrated ${migratedCount} ${migratedCount === 1 ? 'deal' : 'deals'}.`
            : 'Saved pipeline details and stages.',
        );
      } else if (savedMeta) {
        setNotice('Saved pipeline details.');
      } else if (savedStages) {
        setNotice(
          migratedCount > 0
            ? `Saved stages and migrated ${migratedCount} ${migratedCount === 1 ? 'deal' : 'deals'}.`
            : 'Saved pipeline stages and entry rules.',
        );
      }

      await fetchPipelines(selectedPipeline.slug);
      onChanged?.(selectedPipeline.slug);
    } catch {
      setReloadRequired(selectedPipeline.slug);
      setActionError({message: savedMeta
        ? 'Pipeline details were saved. The stage changes were not confirmed.'
        : 'Could not confirm the pipeline changes.'});
    } finally {
      setSavingAll(false);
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
      if (!res.ok || !json?.ok) {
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
      if (!res.ok || !json?.ok) {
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
    if (row.isExisting && row.dealCount == null) {
      setActionError({message:'Reload stages to check the deal count before removing this stage.'});
      return;
    }
    const remaining = editStages.filter((s) => s.localId !== row.localId);
    if (remaining.length === 0) {
      setActionError({ message: 'A pipeline must retain at least one stage.' });
      return;
    }

    setEditStages(remaining);

    // A removed destination requires a fresh choice.
    setRemovedMigrations((prev) => {
      const updated = prev.map((m) =>
        m.migrateToSlug === row.slug ? { ...m, migrateToSlug: '' } : m,
      );
      if (row.isExisting && row.dealCount != null) {
        return [...updated, { index: stagesWithRemovals(editStages, prev).indexOf(row), stage: row, migrateToSlug: destination }];
      }
      return updated;
    });
  };

  const handleUndoRemoveStage = (slugToRestore: string) => {
    const entry = removedMigrations.find((m) => m.stage.slug === slugToRestore);
    if (!entry) return;
    setRemovedMigrations((prev) => prev.filter((m) => m.stage.slug !== slugToRestore));
    setEditStages(prev => {
      const restored = [...prev];
      const earlier = removedMigrations.filter(item => item.index < entry.index).length;
      restored.splice(entry.index - earlier, 0, entry.stage);
      return restored;
    });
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
      if (!res.ok || !json?.ok) {
        setImpactPreview(null);
        setActionError(parseApiError(res.status, json, 'Could not check pipeline impact'));
        return;
      }

      const rawImpact =
        (json?.impact && typeof json.impact === 'object' ? (json.impact as Record<string, unknown>) : null) ??
        (json?.preview && typeof json.preview === 'object' ? (json.preview as Record<string, unknown>) : null) ??
        json ??
        {};

      if (typeof rawImpact.affected_deals !== 'number' || !Number.isInteger(rawImpact.affected_deals) ||
          rawImpact.affected_deals < 0 || typeof rawImpact.open_deals !== 'number' ||
          !Number.isInteger(rawImpact.open_deals) || rawImpact.open_deals < 0) {
        setImpactPreview(null);
        setActionError({message:'Could not confirm how many deals use this pipeline. Check impact again.'});
        return;
      }
      setImpactPreview({
        mode: deleteMode,
        affected_deals: rawImpact.affected_deals,
        open_deals: rawImpact.open_deals,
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
    if (!selectedPipeline || !impactPreview || impactPreview.mode !== deleteMode ||
        (deleteMode === 'delete' && impactPreview.affected_deals !== 0)) return;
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
      if (!res.ok || !json?.ok) {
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

  const canConfirmDelete =
    impactPreview !== null &&
    impactPreview.mode === deleteMode &&
    impactPreview.active_pipelines_remaining !== 0 &&
    (impactPreview.affected_deals === 0 || (deleteMode === 'archive' && Boolean(migrateToPipelineSlug) && Boolean(migrateToStageSlug)));

  const [showSettings, setShowSettings] = useState(false);
  const subheaderSwitcher = () => <>
            {/* Inline Migration Prompts for Removed Stages with Deals */}
            {view === 'customize' && selectedPipeline && removedMigrations.length > 0 && (
              <div className="crm-runs" role="alert" style={{ fontSize: '0.8125rem' }}>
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
                        padding: '0.75rem 1rem',
                        borderRadius: 'var(--ds-radius-sm)',
                        border: '1px solid var(--ds-line)',
                        backgroundColor: 'var(--ds-card)',
                      }}
                    >
                      <AlertTriangle size={14} color="var(--ds-warning)"/>
                      <span className="crm-muted" style={{flex:'1 1 14rem'}}>
                        <strong style={{fontSize:14, color:"var(--ds-foreground)", fontWeight:500, marginRight:6}}>{rem.stage.name} will be removed when you save.</strong>{' '}
                        {rem.stage.dealCount === 0 ? 'No deals are affected.' : <>
                          {rem.stage.dealCount} {rem.stage.dealCount === 1 ? 'deal' : 'deals'} will move to{' '}
                          {editStages.find(stage => stage.slug === rem.migrateToSlug)?.name ?? 'a stage you must select'}.
                        </>}
                      </span>
                      {rem.stage.dealCount !== 0 && !rem.migrateToSlug && <div>
                        <CrmSelect
                          ariaLabel={`Migrate ${rem.stage.dealCount} ${rem.stage.dealCount === 1 ? 'deal' : 'deals'} from ${rem.stage.name} to`}
                          size="sm"
                          disabled={busy}
                          placeholder="Select destination stage..."
                          value={editStages.some((s) => s.slug === rem.migrateToSlug) ? rem.migrateToSlug : ''}
                          options={editStageMigrationOptions}
                          style={{ minWidth: '12rem', maxWidth: '100%' }}
                          onChange={(nextTarget) => {
                            setRemovedMigrations((prev) =>
                              prev.map((m) =>
                                m.stage.slug === rem.stage.slug ? { ...m, migrateToSlug: nextTarget } : m,
                              ),
                            );
                          }}
                        />
                      </div>}
                      <button
                        type="button"
                        className="crm-btn crm-btn-sm"
                        disabled={busy}
                        onClick={() => handleUndoRemoveStage(rem.stage.slug)}
                      >

                        Undo removal
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
    {pipelineSwitcher}</>;

  const pipelineSwitcher =
    view === 'create' && mode !== 'page' ? (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.5rem',
          minHeight: '2.75rem',
          padding: mode === 'drawer' ? '0.375rem 1.25rem' : '0.375rem 0.75rem',
          borderBottom: mode === 'drawer' ? '1px solid var(--ds-line)' : undefined,
          border: mode === 'embedded' ? '1px solid var(--ds-line)' : undefined,
          borderRadius: mode === 'embedded' ? 'var(--ds-radius-md)' : undefined,
          backgroundColor: 'var(--ds-card)',
          flexShrink: 0,
        }}
      >
        <button
          type="button"
          className="crm-btn crm-btn-ghost crm-btn-sm"
          style={{ paddingLeft: '0.25rem', color: 'var(--ds-muted)' }}
          disabled={busy}
          onClick={() => {
            setView('customize');
            setActionError(null);
            setNotice(null);
          }}
        >

          Back to {selectedPipeline?.name ?? 'pipelines'}
        </button>
      </div>
    ) : (
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.5rem',
          minHeight: '2rem',
          padding: mode === 'drawer' ? '0.375rem 1.25rem' : 0,
          borderBottom: mode === 'drawer' ? '1px solid var(--ds-line)' : undefined,
          border: mode === 'embedded' ? '1px solid var(--ds-line)' : undefined,
          borderRadius: mode === 'embedded' ? 'var(--ds-radius-md)' : undefined,
          backgroundColor: 'var(--ds-card)',
          flexShrink: 0,
          minWidth: 0,
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem', minWidth: 0, flex: '1 1 17rem' }}>
          {loading && pipelines.length === 0 ? (
            <span className="crm-dim">Loading pipelines...</span>
          ) : loadError && !pipelines.length ? null : activePipelines.length === 0 ? (
            <span className="crm-dim">No active pipelines</span>
          ) : (
            <CrmSelect
              prefix="Pipeline" ariaLabel="Select pipeline to customize"
              size="sm"
              disabled={busy}
              value={selectedPipeline?.slug ?? ''}
              options={activePipelineOptions}
              style={{ fontSize: '0.8125rem', fontWeight: 500, minWidth: '12rem', maxWidth: '20rem' }}
              onChange={(val) => {
                const matched = activePipelines.find((p) => p.slug === val);
                if (matched) handleSelectPipeline(matched);
              }}
            />
          )}
          {selectedPipeline?.is_default && <span className="crm-stage-default">Default</span>}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', flexShrink: 0 }}>

          <button
            type="button"
            className="crm-btn crm-btn-sm"
            disabled={busy}
            onClick={handleOpenCreateView}
          >

            New pipeline
          </button>
          <details className="crm-more"><summary className="crm-btn">More <ChevronDown size={12}/></summary>
            <div className="crm-menu-popover" onClick={event=>event.currentTarget.closest('details')?.removeAttribute('open')}>
              <button className="crm-btn" type="button" onClick={()=>setShowSettings(!showSettings)}>{showSettings ? 'Hide pipeline details' : 'Edit pipeline details'}</button>
              <button className="crm-btn" type="button" onClick={() => setDangerExpanded(value => !value)}>{dangerExpanded ? 'Hide archive options' : 'Archive or delete pipeline'}</button>
              {removedMigrations.filter(rem => rem.migrateToSlug && rem.stage.dealCount).map(rem =>
                <button key={rem.stage.slug} className="crm-btn" type="button" disabled={busy}
                  onClick={() => setRemovedMigrations(prev => prev.map(item => item === rem ? {...item, migrateToSlug:''} : item))}>
                  Change destination for {rem.stage.name}
                </button>)}
              <button className="crm-btn" type="button" disabled={loading || busy} onClick={()=>void fetchPipelines(selectedPipeline?.slug)}>Refresh</button>
            </div>
          </details>
        </div>
      </div>
    );

  const archivedSection = archivedPipelines.length > 0 && (
    <Card>
      <CardHeader><CardTitle className="text-[15px] font-semibold">Archived pipelines</CardTitle></CardHeader>
      <DataTable label="Archived pipelines" rows={archivedPipelines} rowId={row => row.slug}
        columns={[{id:'name', label:'Pipeline', phone:'primary', cell:row => row.name}]}
        rowActions={row => <Button variant="secondary" size="sm" disabled={busy} aria-label={`Restore ${row.name}`}
          onClick={() => void handleUnarchivePipeline(row)}>
          {unarchivingSlug === row.slug ? 'Restoring…' : 'Restore'}
        </Button>} />
      <CardFooter className="crm-help flex-wrap">
        <span>Archived pipelines: {archivedPipelines.length}. An archived pipeline keeps its history and can be brought back.</span>{' '}
        <span>Restoring makes the pipeline available to select again.</span>
      </CardFooter>
    </Card>
  );

  const reloadNotice = selectedPipeline && reloadRequired === selectedPipeline.slug && (
    <div className="crm-subtle-banner crm-notice" role="alert">
      <AlertTriangle size={16} aria-hidden="true" />
      <div>
        <strong>{notice || 'Stage changes were not confirmed.'}</strong>{' '}
        {actionError && (actionError.requiresApproval || actionError.violations?.length
          ? <ErrorBanner error={actionError} />
          : <span>{actionError.message === 'Could not reach Archway CRM API.' ? 'Could not reach CRM.' : actionError.message}</span>)}{' '}
        Reload before saving.
      </div>
      <Button variant="secondary" disabled={loading} onClick={() => {
        if (isDirty && !window.confirm('Reload the saved pipeline and discard the remaining draft changes?')) return;
        void fetchPipelines(selectedPipeline.slug);
      }}>{loading ? 'Reloading…' : 'Reload'}</Button>
    </div>
  );

  const renderBuilder = (screen: BuilderView) => (
    <div style={{ display: 'grid', gap: '0.875rem', alignContent: 'start', minWidth: 0 }}>
      {/* Inline Status & Error Banners */}
      {loadError && <div>
        <ErrorBanner error={loadError} />
        <Button variant="secondary" disabled={busy || loading} onClick={() => void fetchPipelines(selectedPipeline?.slug ?? initialPipelineSlug)}>Try again</Button>
      </div>}
      {actionError && reloadRequired !== selectedPipeline?.slug && <ErrorBanner error={actionError} onDismiss={() => setActionError(null)} />}
      {mode !== 'page' && reloadNotice}
      {notice && reloadRequired !== selectedPipeline?.slug && (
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
      {screen === 'create' && (
        <form id={createFormId} onSubmit={handleCreatePipeline} style={{ display: 'grid', gap: '0.875rem', minWidth: 0 }}>
          <section style={{display:'grid', gap:'1rem'}}>
            <p className="crm-muted">Start from a ready set of stages or from nothing. You can change everything later.</p>
            <div className="crm-form-field">
              <label className="crm-form-label" htmlFor={`${createFormId}-starter`}>Start from</label>
              <CrmSelect id={`${createFormId}-starter`} ariaLabel="Start from" value={selectedTemplate}
                disabled={creating}
                options={[...PIPELINE_STARTER_TEMPLATES.map(template => ({value:template.key, label:template.name})),
                  {value:'blank_custom', label:'Blank pipeline'}]}
                onChange={value => {
                  const template = PIPELINE_STARTER_TEMPLATES.find(option => option.key === value);
                  if (template) applyStarterTemplate(template.key);
                  if (value === 'blank_custom') applyStarterTemplate(value);
                }}/>
            </div>

            {/* Metadata Inputs */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'minmax(0,1fr)',
                gap: '0.625rem',
                alignItems: 'end',
                minWidth: 0,
              }}
            >
              <div className="crm-form-field">
                <label htmlFor={`${createFormId}-name`} className="crm-form-label">
                  Name
                </label>
                <input
                  id={`${createFormId}-name`}
                  required
                  type="text"
                  className="crm-input"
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
              </div>



              <div className="crm-form-field">
                <label htmlFor={`${createFormId}-currency`} className="crm-form-label">
                  Currency
                </label>
                <CrmSelect
                  id={`${createFormId}-currency`}
                  ariaLabel="Pipeline currency"
                  mono
                  disabled={creating}
                  value={createCurrency}
                  options={CURRENCY_SELECT_OPTIONS}
                  style={{ width: '100%' }}
                  onChange={setCreateCurrency}
                />
              </div>
            </div>
            {createSlug && pipelines.some((p) => p.slug === createSlug.trim()) && (
              <p className="crm-dim" style={{ margin: 0, color: 'var(--ds-warning)' }}>
                This pipeline’s short name is already in use. Choose a different name or change the Short name field.
              </p>
            )}

            <div className="crm-form-field">
              <label htmlFor={`${createFormId}-desc`} className="crm-form-label">
                Description
              </label>
              <textarea
                id={`${createFormId}-desc`}
                className="crm-textarea"
                rows={2}
                style={{ minHeight: '3.5rem', height:'auto', lineHeight:1.45 }}
                maxLength={500}
                disabled={creating}
                placeholder="Describe when to use this pipeline."
                value={createDescription}
                onChange={(e) => setCreateDescription(e.target.value)}
              />
            </div>

            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.5rem',
                fontSize: '0.875rem',
                fontWeight: 400,
                cursor: creating ? 'not-allowed' : 'pointer',
              }}
            >
              <Checkbox
                disabled={creating}
                checked={createIsDefault}
                onCheckedChange={(e) => setCreateIsDefault(e === true)}
              />
              Use it for new deals
            </label>
          </section>

          <p className="crm-muted">{createStages.map(stage => stage.name || 'Unnamed stage').join(', ')}</p>
          <div className="crm-form-field">
            <label htmlFor={`${createFormId}-slug`} className="crm-form-label">
              Short name
            </label>
            <input
              id={`${createFormId}-slug`}
              required
              type="text"
              className="crm-input crm-mono"
              disabled={creating}
              placeholder="enterprise_new_business"
              value={createSlug}
              onChange={(e) => {
                setCreateSlug(e.target.value.toLowerCase());
                setCreateSlugEdited(true);
              }}
            />
          </div>
          <Disclosure summary="More">

            <h3>Edit stages before creating</h3>
            <StageListEditor
              stages={createStages}
              disabled={creating}
              onChange={setCreateStages}
              onRequestRemove={(row) => {
                setCreateStages((prev) => (prev.length <= 1 ? prev : prev.filter((s) => s.localId !== row.localId)));
              }}
              onAddStage={() => appendNewStage(setCreateStages, 'create_stage')}
            />
          </Disclosure>
        </form>
      )}

      {/* CUSTOMIZE PIPELINE VIEW */}
      {screen === 'customize' && !selectedPipeline && !loading && !loadError && (
        <div style={{ display: 'grid', gap: '0.875rem' }}>
          <div className="crm-subtle-banner">
            <span>{activePipelines.length ? 'Select an available pipeline above.' : 'No active pipelines found. Create your first pipeline to get started.'}</span>
          </div>
          {archivedSection}
        </div>
      )}

      {screen === 'customize' && selectedPipeline && (
        <div style={{ display: 'grid', gap: '0.875rem', minWidth: 0 }}>
          <section className="crm-stage-editor">
            <StageListEditor
              stages={editStages}
              removals={removedMigrations}
              disabled={busy}
              onChange={setEditStages}
              onRequestRemove={row => {
                setDestination('');
                setPending(row);
              }}
              onAddStage={() => appendNewStage(setEditStages, 'edit_stage')}
            />
            <p className="crm-muted">A deal that stays longer than the limit shows in red. “Needs approval” holds the move until an approver says yes with a signed approval in Action Ledger.</p>

          </section>

          {/* Pipeline Metadata Card */}
          {showSettings && <form
            onSubmit={(e) => {
              e.preventDefault();
              if (isDirty && !busy) void handleSaveAll();
            }}
            className="crm-card"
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
                <Disclosure summary="For developers">{selectedPipeline.slug}</Disclosure>

              {!selectedPipeline.is_default && !selectedPipeline.archived_at && (
                <button
                  type="button"
                  className="crm-btn crm-btn-sm"
                  disabled={busy}
                  onClick={() => setReviewDefault(true)}
                >

                  {settingDefault ? 'Setting default…' : 'Make default'}
                </button>
              )}
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'minmax(0, 1fr) 6.5rem',
                gap: '0.625rem',
                alignItems: 'end',
                minWidth: 0,
              }}
            >
              <div className="crm-form-field">
                <label htmlFor={`${titleId}-meta-name`} className="crm-form-label">
                  Pipeline name
                </label>
                <input
                  id={`${titleId}-meta-name`}
                  required
                  type="text"
                  className="crm-input"
                  disabled={busy}
                  value={metaName}
                  onChange={(e) => setMetaName(e.target.value)}
                />
              </div>

              <div className="crm-form-field">
                <label htmlFor={`${titleId}-meta-currency`} className="crm-form-label">
                  Currency
                </label>
                <CrmSelect
                  id={`${titleId}-meta-currency`}
                  ariaLabel="Pipeline currency"
                  mono
                  disabled={busy}
                  value={metaCurrency}
                  options={metaCurrencyOptions}
                  style={{ width: '100%' }}
                  onChange={setMetaCurrency}
                />
              </div>
            </div>

            <div className="crm-form-field">
              <label htmlFor={`${titleId}-meta-desc`} className="crm-form-label">
                Description
              </label>
              <textarea
                id={`${titleId}-meta-desc`}
                className="crm-textarea"
                rows={2}
                style={{ minHeight: '2.75rem' }}
                maxLength={500}
                disabled={busy}
                placeholder="Optional pipeline description..."
                value={metaDescription}
                onChange={(e) => setMetaDescription(e.target.value)}
              />
            </div>
          </form>}
          {dangerExpanded && <section className="crm-card" style={{ gap: '0.625rem' }}>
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
                Archive or delete pipeline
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
                    ) : impactPreview.affected_deals > 0 && deleteMode === 'delete' ? (
                      <p role="alert">Move all {impactPreview.affected_deals} deals to another pipeline before deleting {selectedPipeline.name}.</p>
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
                            <div className="crm-form-field">
                              <label htmlFor={`${titleId}-migrate-pipeline`} className="crm-form-label">
                                Destination pipeline
                              </label>
                              <CrmSelect
                                id={`${titleId}-migrate-pipeline`}
                                ariaLabel="Destination pipeline"
                                size="sm"
                                disabled={busy}
                                value={migrateToPipelineSlug}
                                options={migrationPipelineOptions}
                                style={{ width: '100%' }}
                                onChange={setMigrateToPipelineSlug}
                              />
                            </div>
                            <div className="crm-form-field">
                              <label htmlFor={`${titleId}-migrate-stage`} className="crm-form-label">
                                Destination stage
                              </label>
                              <CrmSelect
                                id={`${titleId}-migrate-stage`}
                                ariaLabel="Destination stage"
                                size="sm"
                                disabled={busy || !destinationPipeline}
                                value={migrateToStageSlug}
                                options={migrationStageOptions}
                                style={{ width: '100%' }}
                                onChange={setMigrateToStageSlug}
                              />
                            </div>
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
                        className="crm-btn crm-btn-danger crm-btn-sm"
                        disabled={busy || !canConfirmDelete}
                        onClick={() => setReviewDelete(true)}
                      >

                        {deletingPipeline
                          ? deleteMode === 'delete'
                            ? 'Deleting...'
                            : 'Archiving...'
                          : deleteMode === 'delete'
                            ? 'Review permanent deletion'
                            : 'Review archive'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>}

          {archivedSection}
        </div>
      )}
    </div>
  );

  const footerContent = selectedPipeline ? (
      <>
        <button
          type="button"
          className="crm-btn crm-btn-sm"
          disabled={!isDirty || busy}
          onClick={() => {
            setActionError(null);
            setNotice(null);
            hydrateCustomizeFromPipeline(selectedPipeline);
          }}
        >

          Discard
        </button>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          {mode === 'drawer' && onClose && (
            <button type="button" className="crm-btn crm-btn-sm" disabled={busy} onClick={onClose}>
              Close
            </button>
          )}
          <button
            type="button"
            className={pending || reviewDelete || reloadRequired === selectedPipeline.slug ? 'crm-btn crm-btn-sm' : 'crm-btn crm-btn-primary crm-btn-sm'}
            disabled={!isDirty || busy || reloadRequired === selectedPipeline.slug}
            onClick={() => void handleSaveAll()}
          >

            {savingAll ? 'Saving...' : 'Save'}
          </button>
        </div>
      </>
    ) : null;

  const removeDialog = pending && <Dialog open onOpenChange={value => { if (!value) setPending(null); }}>
    <DialogContent onCloseAutoFocus={event => {
      event.preventDefault();
      const next = editStages.find(stage => stage.localId !== pending.localId);
      const trigger = document.getElementById(`${pending.localId}-remove`);
      (trigger ?? document.getElementById(`${next?.localId}-name`))?.focus();
    }}>
      <DialogTitle>Remove “{pending.name}”?</DialogTitle>
      <DialogDescription>{pending.dealCount ?? 'Unknown'} {pending.dealCount === 1 ? 'deal' : 'deals'} {pending.dealCount === 1 ? 'is' : 'are'} in this stage. Choose where they go. {pending.openDealCount ?? 'unknown'} open. Changes take effect on Save.</DialogDescription>
      {pending.dealCount != null && pending.dealCount > 0 && <>
        <div className="crm-form-field" style={{marginBlock:'1rem'}}>
          <span>Move them to</span>
          <SelectField aria-label="Move them to" placeholder="Choose a stage" value={destination}
          options={editStageMigrationOptions.filter(option => option.value && option.value !== pending.slug)} onValueChange={setDestination} />
        </div>
        {target && <div className="crm-stage-removal-effects">
          <p>For each {formatCurrencyCents(10000, metaCurrency)} in open deals, expected value changes from{' '}
            {formatCurrencyCents(pending.stageCategory === 'open' ? Number(pending.probabilityPct) * 100 : 0, metaCurrency)}
            {' '}to {formatCurrencyCents(target.stageCategory === 'open' ? Number(target.probabilityPct) * 100 : 0, metaCurrency)}.</p>
          <p>Open deals take the new stage’s {target.probabilityPct}% chance and become {formatHumanLabel(target.stageCategory).toLowerCase()}.
            {' '}Closed deals keep their status and chance.</p>
        </div>}
      </>}
      <DialogFooter>
        <Button variant="secondary" onClick={() => setPending(null)}>Cancel</Button>
        <Button variant="danger" disabled={pending.dealCount == null || (pending.dealCount > 0 && !target)} onClick={() => {
          handleRequestRemoveEditStage(pending);
          setPending(null);
        }}>{pending.dealCount ? 'Move deals and remove' : 'Remove stage'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;

  const defaultName = activePipelines.find(pipeline => pipeline.is_default)?.name;
  const defaultDialog = <Dialog open={reviewDefault} onOpenChange={setReviewDefault}>
    <DialogContent>
      <DialogTitle>{`Make ${selectedPipeline?.name} the default?`}</DialogTitle>
      <dl className="crm-plain-facts crm-pipeline-facts">
        <dt>Current default</dt><dd>{defaultName ?? 'None'}</dd>
        <dt>New default</dt><dd>{selectedPipeline?.name ?? 'Unavailable'}</dd>
      </dl>
      <DialogDescription className="text-[13px]">New deals will start here unless you choose another pipeline.</DialogDescription>
      <div className="crm-panel-buttons">
        <Button variant="secondary" onClick={() => setReviewDefault(false)}>Cancel</Button>
        <Button variant="ink" disabled={busy} onClick={() => {setReviewDefault(false); void handleSetDefault();}}>Make default</Button>
      </div>
    </DialogContent>
  </Dialog>;
  const permanent = deleteMode === 'delete';
  const impactFacts = (
    <dl className="crm-plain-facts crm-pipeline-facts">
      <dt>Open deals</dt><dd>{impactPreview?.open_deals ?? 'Not known'}</dd>
      {permanent && <><dt>All deals</dt><dd>{impactPreview?.affected_deals ?? 'Not known'}</dd></>}
      <dt>Default</dt><dd>{selectedPipeline?.is_default == null ? 'Not known' : selectedPipeline.is_default ? 'Yes' : 'No'}</dd>
    </dl>
  );
  const reviewActions = <>
    <Button variant="secondary" onClick={() => setReviewDelete(false)}>Cancel</Button>
    <Button variant={permanent ? 'danger' : 'ink'} disabled={busy} onClick={() => {
      setReviewDelete(false);
      void handleConfirmDeleteOrArchive();
    }}>{permanent ? 'Delete pipeline' : 'Archive pipeline'}</Button>
  </>;
  const deleteDialog = <Dialog open={reviewDelete && canConfirmDelete} onOpenChange={setReviewDelete}>
    <DialogContent>
      <DialogTitle>{`${permanent ? 'Delete' : 'Archive'} ${selectedPipeline?.name}?`}</DialogTitle>
      {!permanent && impactFacts}
      <DialogDescription className="text-[13px]">
        {permanent ? 'This permanently deletes the pipeline. Move any deals that still use it before you delete it. Only an empty pipeline can be deleted.' :
          'Find it under Archived pipelines if you need to restore it.'}
        {deleteMode === 'archive' && !!impactPreview?.affected_deals &&
          ` ${impactPreview.affected_deals} deals will move to ${destinationPipeline?.name} in ${destinationPipeline?.stages.find(stage => stage.slug === migrateToStageSlug)?.name}.`}
      </DialogDescription>
      {permanent ? <>
        {impactFacts}
        <DialogFooter>{reviewActions}</DialogFooter>
      </> : <div className="crm-panel-buttons">{reviewActions}</div>}
    </DialogContent>
  </Dialog>;

  if (view === 'create' || mode === 'drawer') {
    const close = () => {
      if (busy) return;
      const leave = () => {
        setNewDirty(false);
        applyStarterTemplate('b2b_sales');
        if (mode === 'drawer') onClose?.();
        else setView('customize');
      };
      if (newDirty && view === 'create') confirmDraftExit(leave);
      else if (mayLeaveDraft()) leave();
    };
    return <>
      {mode === 'page' && <section className="crm-stages" inert>
        <PageActions title="Edit stages" back={{label:"Pipeline",href:"/pipeline"}}><Button variant="secondary" disabled>Save</Button></PageActions>
        {subheaderSwitcher()}
        {renderBuilder('customize')}
      </section>}
      <SidePanel title={view === 'create' ? 'New pipeline' : 'Edit stages'} onClose={close}
      footer={view === 'create' ? <div className="crm-panel-buttons">
        <Button variant="ink" type="submit" form={createFormId} disabled={busy}>Create pipeline</Button>
        <Button variant="secondary" onClick={close} disabled={busy}>Cancel</Button>
      </div> : footerContent}>
      <div className="crm-stage-panel" onChange={() => setNewDirty(true)} onClick={event => {
        if ((event.target as Element).closest('button,[role=option]')) setNewDirty(true);
      }}>
        {renderBuilder(view)}
        {removeDialog}
        {defaultDialog}
        {deleteDialog}
      </div>
      </SidePanel>
    </>;
  }

  if (mode === 'page') return <section className="crm-stages">
    <PageActions title="Edit stages" back={{label:"Pipeline",href:"/pipeline"}}>{footerContent}</PageActions>
    {reloadNotice}
    {subheaderSwitcher()}
    {renderBuilder(view)}
    {removeDialog}
    {defaultDialog}
    {deleteDialog}
  </section>;

  if (mode === 'embedded' && !editing) return <>
    <PageActions title="Stages"><Button variant="ink" onClick={handleOpenCreateView}>New pipeline</Button></PageActions>
    {loadError && <ErrorBanner error={loadError} onDismiss={() => void fetchPipelines()} />}
    {actionError && <ErrorBanner error={actionError} onDismiss={() => setActionError(null)} />}
    {notice && <p role="status">{notice}</p>}
    {loading ? <p>Loading pipelines…</p> : activePipelines.length ? <DataTable label="Pipelines" compactColumns={['name','stages','count','edit']} rows={activePipelines}
      rowId={row => row.slug} columns={[
        {id:'name',label:'Pipeline',width:'39%',phone:'primary',cell:row => <><span className="crm-settings-name">{row.name}</span><div className="crm-muted crm-pipeline-note">{row.is_default ? 'Default, used for new deals' : currencyName(row.currency)}</div></>},
        {id:'stages',label:'Stages',phone:'secondary',cell:row => row.stages.map(stage => stage.name).join(', ') || 'No stages'},
        {id:'count',label:'Open deals',width:'15%',align:'right',phone:'value',cell:row => row.open_deal_count ?? '—'},
        {id:'edit',label:'',width:'10rem',align:'right',phone:'state',cell:row => <Button variant="secondary" onClick={()=>{handleSelectPipeline(row); setEditing(true);}}>Edit stages</Button>},
      ]}/> : !loadError && <p>No active pipelines</p>}
    {archivedSection}
  </>;
  if (mode === 'embedded') return <section className="crm-stages">
    <PageActions title="Edit stages" back={{label:"Stages",href:"/catalog?tab=pipelines"}}>{footerContent}</PageActions>
    <Button variant="secondary" onClick={()=>{if(mayLeaveDraft()){if(selectedPipeline) hydrateCustomizeFromPipeline(selectedPipeline); setEditing(false);}}}>All pipelines</Button>
    {subheaderSwitcher()}
    {renderBuilder(view)}
    {removeDialog}
    {defaultDialog}
    {deleteDialog}
  </section>;

  return null;
}
