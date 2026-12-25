'use client';

import { useId, useMemo, useState } from 'react';
import { ListFilter, Plus, X } from 'lucide-react';
import type { FilterNode } from '@archwayai/crm-contracts';
import {
  isListOperator,
  isNullOperator,
  joinListInput,
  nextRuleId,
  operatorsForType,
  readRecordField,
  ruleToNode,
  splitListInput,
  type ConditionRule,
  type FilterField,
  type FilterFieldType,
  type FilterOperator,
  type FilterRuleSet,
} from '@/lib/directory-filter-ast';
import { formatCurrencyCents, formatHumanLabel, formatShortDate } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

const OPERATOR_LABELS: Record<FilterOperator, string> = {
  eq: 'is',
  neq: 'is not',
  contains: 'contains',
  starts_with: 'starts with',
  gt: 'is over',
  gte: 'is at least',
  lt: 'is under',
  lte: 'is at most',
  in: 'is any of',
  not_in: 'is none of',
  is_null: 'is empty',
  is_not_null: 'is not empty',
};

const DATE_OPERATOR_LABELS: Partial<Record<FilterOperator, string>> = {
  gt: 'is after',
  gte: 'is on or after',
  lt: 'is before',
  lte: 'is on or before',
};

const MAX_SUGGESTIONS = 50;

function isDateType(type: FilterFieldType | undefined): boolean {
  return type === 'date' || type === 'timestamptz';
}

function operatorLabel(op: FilterOperator, type: FilterFieldType | undefined): string {
  return (isDateType(type) && DATE_OPERATOR_LABELS[op]) || OPERATOR_LABELS[op];
}

function formatKernelValue(value: unknown, type: FilterFieldType | undefined): string {
  if (type === 'money' && typeof value === 'number') return formatCurrencyCents(value);
  if (isDateType(type)) return formatShortDate(String(value));
  if (type === 'select' || type === 'boolean') return formatHumanLabel(String(value));
  return String(value);
}

function describeNode(node: FilterNode, fields: readonly FilterField[]): string {
  if (node.op === 'and' || node.op === 'or') {
    return node.children.length > 0
      ? node.children.map((child) => describeNode(child, fields)).join(` ${node.op} `)
      : 'Matches nothing';
  }
  if (node.op === 'not') return `not (${describeNode(node.child, fields)})`;
  const field = fields.find((f) => f.key === node.field);
  const values = 'values' in node ? node.values : 'value' in node ? [node.value] : [];
  return [
    field?.label ?? formatHumanLabel(node.field),
    operatorLabel(node.op, field?.type),
    values.map((v) => formatKernelValue(v, field?.type)).join(', '),
  ]
    .filter(Boolean)
    .join(' ');
}

interface Draft {
  ruleId: string | null;
  field: string;
  op: FilterOperator;
  text: string;
  picked: string[];
}

export function DirectoryFilterBuilder({
  fields,
  ruleSet,
  sampleRows,
  onChange,
}: {
  fields: FilterField[];
  ruleSet: FilterRuleSet;
  sampleRows: Array<Record<string, unknown>>;
  onChange: (next: FilterRuleSet) => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const suggestionsId = useId();
  const { combinator, rules } = ruleSet;

  const draftField = draft ? fields.find((f) => f.key === draft.field) : undefined;
  const draftOptions = draftField?.type === 'boolean' ? ['true', 'false'] : draftField?.options;

  const fieldOptions = useMemo<CrmSelectOption[]>(
    () => fields.map((f) => ({ value: f.key, label: f.label })),
    [fields],
  );

  const toRule = (d: Draft): ConditionRule => ({
    kind: 'condition',
    id: d.ruleId ?? nextRuleId(rules),
    field: d.field,
    op: d.op,
    values: isNullOperator(d.op)
      ? []
      : isListOperator(d.op)
        ? draftOptions
          ? d.picked
          : splitListInput(d.text)
        : [d.text.trim()],
  });

  const draftComplete = draft !== null && ruleToNode(toRule(draft), fields) !== null;

  const startAdding = () => {
    const first = fields[0]!;
    setDraft({ ruleId: null, field: first.key, op: operatorsForType(first.type)[0]!, text: '', picked: [] });
  };

  const startEditing = (rule: ConditionRule) => {
    setDraft({
      ruleId: rule.id,
      field: rule.field,
      op: rule.op,
      text: isListOperator(rule.op) ? joinListInput(rule.values) : (rule.values[0] ?? ''),
      picked: isListOperator(rule.op) ? rule.values : [],
    });
  };

  const changeField = (key: string) => {
    const next = fields.find((f) => f.key === key);
    if (!draft || !next) return;
    const offered = operatorsForType(next.type);
    setDraft({
      ...draft,
      field: key,
      op: offered.includes(draft.op) ? draft.op : offered[0]!,
      text: '',
      picked: [],
    });
  };

  const commitDraft = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft || !draftComplete) return;
    const rule = toRule(draft);
    onChange({
      combinator,
      rules: draft.ruleId ? rules.map((r) => (r.id === rule.id ? rule : r)) : [...rules, rule],
    });
    setDraft(null);
  };

  const removeRule = (id: string) => {
    if (draft?.ruleId === id) setDraft(null);
    onChange({ combinator, rules: rules.filter((r) => r.id !== id) });
  };

  const renderValueControl = (d: Draft, field: FilterField) => {
    if (isNullOperator(d.op)) return null;

    if (draftOptions && isListOperator(d.op)) {
      const choices = [...new Set([...draftOptions, ...d.picked])];
      return (
        <fieldset className="crm-filter-options" aria-label={`${field.label} values`}>
          {choices.map((option) => (
            <label key={option}>
              <input
                type="checkbox"
                checked={d.picked.includes(option)}
                onChange={() =>
                  setDraft({
                    ...d,
                    picked: d.picked.includes(option)
                      ? d.picked.filter((v) => v !== option)
                      : [...d.picked, option],
                  })
                }
              />
              {formatHumanLabel(option)}
            </label>
          ))}
        </fieldset>
      );
    }

    if (draftOptions) {
      const choices = d.text && !draftOptions.includes(d.text) ? [...draftOptions, d.text] : draftOptions;
      const valueOptions: CrmSelectOption[] = choices.map((option) => ({
        value: option,
        label: formatHumanLabel(option),
      }));
      return (
        <CrmSelect
          ariaLabel="Filter value"
          size="sm"
          placeholder="Choose a value"
          value={d.text}
          options={valueOptions}
          style={{ minWidth: '9.5rem' }}
          onChange={(val) => setDraft({ ...d, text: val })}
        />
      );
    }

    const isNumeric = field.type === 'number' || field.type === 'money';
    const suggestions =
      isNumeric || isDateType(field.type)
        ? []
        : [
            ...new Set(
              sampleRows
                .map((row) => readRecordField(row, field.key))
                .filter((v): v is string => typeof v === 'string' && v !== ''),
            ),
          ].slice(0, MAX_SUGGESTIONS);
    return (
      <>
        <input
          aria-label="Filter value"
          className={isNumeric || isDateType(field.type) ? 'crm-input crm-num' : 'crm-input'}
          style={{ minHeight: 'var(--crm-ctrl-sm)', minWidth: '10rem' }}
          type={isNumeric ? 'number' : isDateType(field.type) ? 'date' : 'text'}
          step={field.type === 'money' ? '0.01' : isNumeric ? 'any' : undefined}
          placeholder={
            isListOperator(d.op) ? 'Separate values with commas' : field.type === 'money' ? 'Amount in dollars' : 'Value'
          }
          list={suggestions.length > 0 ? suggestionsId : undefined}
          value={isDateType(field.type) ? d.text.slice(0, 10) : d.text}
          autoFocus
          onChange={(e) => setDraft({ ...d, text: e.target.value })}
        />
        {suggestions.length > 0 && (
          <datalist id={suggestionsId}>
            {suggestions.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        )}
      </>
    );
  };

  const draftOperators = draftField ? operatorsForType(draftField.type) : [];

  return (
    <div className="crm-filter-builder" role="group" aria-label="Filters">
      <div className="crm-filter-bar">
        <ListFilter size={14} className="crm-filter-icon" aria-hidden="true" />
        <div className="crm-tabs" role="group" aria-label="Match all or any filters">
          {(['and', 'or'] as const).map((op) => (
            <button
              key={op}
              type="button"
              className="crm-tab"
              data-active={combinator === op}
              aria-pressed={combinator === op}
              title={op === 'and' ? 'Records must match every filter' : 'Records can match any filter'}
              onClick={() => combinator !== op && onChange({ combinator: op, rules })}
            >
              {op.toUpperCase()}
            </button>
          ))}
        </div>

        {rules.map((rule) => {
          const node = ruleToNode(rule, fields);
          const label = node ? describeNode(node, fields) : 'Incomplete filter';
          return (
            <span key={rule.id} className="crm-chip crm-filter-chip" data-editing={draft?.ruleId === rule.id}>
              {rule.kind === 'condition' ? (
                <button
                  type="button"
                  className="crm-filter-chip-label"
                  title={label}
                  aria-label={`Edit filter ${label}`}
                  onClick={() => startEditing(rule)}
                >
                  {label}
                </button>
              ) : (
                <span className="crm-filter-chip-label" title={label}>
                  ({label})
                </span>
              )}
              <button type="button" aria-label={`Remove filter ${label}`} onClick={() => removeRule(rule.id)}>
                <X size={12} />
              </button>
            </span>
          );
        })}

        <button type="button" className="crm-btn crm-btn-sm" aria-expanded={draft !== null} onClick={startAdding}>
          <Plus size={12} /> Add Filter
        </button>
        {rules.length > 0 && (
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            onClick={() => {
              setDraft(null);
              onChange({ combinator: 'and', rules: [] });
            }}
          >
            Clear
          </button>
        )}
      </div>

      {draft && draftField && (
        <form
          className="crm-filter-editor"
          aria-label={draft.ruleId ? 'Edit filter' : 'New filter'}
          onSubmit={commitDraft}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setDraft(null);
          }}
        >
          <CrmSelect
            ariaLabel="Filter field"
            size="sm"
            value={draft.field}
            options={fieldOptions}
            style={{ minWidth: '8.5rem' }}
            onChange={changeField}
          />
          <CrmSelect
            ariaLabel="Filter operator"
            size="sm"
            value={draft.op}
            options={(draftOperators.includes(draft.op) ? draftOperators : [...draftOperators, draft.op]).map((op) => ({
              value: op,
              label: operatorLabel(op, draftField.type),
            }))}
            style={{ minWidth: '8rem' }}
            onChange={(val) => setDraft({ ...draft, op: val as FilterOperator })}
          />
          {renderValueControl(draft, draftField)}
          <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={!draftComplete}>
            Apply
          </button>
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setDraft(null)}>
            Cancel
          </button>
        </form>
      )}
    </div>
  );
}
