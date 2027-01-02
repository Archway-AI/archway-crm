'use client';

import { useId, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { getCurrencyMinorUnitExponent, parseCanonicalMoney, type FilterNode } from '@archwayai/crm-contracts';
import {
  buildFilterAstFromRules,
  evaluateRecordAgainstAst,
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
  type NestedRule,
} from '@/lib/directory-filter-ast';
import { parseMoneyToCents } from '@/lib/directory-inline-csv';
import { formatCurrencyCents, formatHumanLabel, formatShortDate } from '@/lib/format';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

const OPERATOR_LABELS: Record<FilterOperator, string> = {
  eq: 'is',
  neq: 'is not',
  contains: 'contains',
  starts_with: 'starts with',
  gt: 'is more than',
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

function moneyInputStep(currency?: string): string {
  const exp = getCurrencyMinorUnitExponent(currency);
  return exp === 0 ? '1' : `0.${'0'.repeat(exp - 1)}1`;
}

function formatMoneyInputValue(raw: string, currency?: string): string | null {
  const parsed = parseMoneyToCents(raw, currency);
  if (!parsed.ok) return null;
  const resolvedCurrency =
    currency?.trim() || parseCanonicalMoney({ rawAmount: raw, numberFormat: 'us' }).currency || undefined;
  return formatCurrencyCents(parsed.cents, resolvedCurrency);
}

export function filterDescription(rule: ConditionRule | NestedRule, fields: FilterField[], currency?: string) {
  if (rule.kind !== 'condition') return 'Filter group';
  const field = fields.find(item => item.key === rule.field);
  const values = rule.values.map(value =>
    field?.type === 'money' && value.trim() ? (formatMoneyInputValue(value, currency) ?? value) : value,
  );
  return [field?.label ?? formatHumanLabel(rule.field), operatorLabel(rule.op, field?.type), ...values].join(' ');
}

export function suggestedFilters(set: FilterRuleSet, fields: FilterField[], currency?: string) {
  const labels: string[] = [];
  for (let i = 0; i < set.rules.length; i++) {
    const rule = set.rules[i]!;
    const next = set.rules[i + 1];
    if (set.combinator === 'and' && rule.kind === 'condition' && rule.field === 'close_date' && rule.op === 'gte' &&
        next?.kind === 'condition' && next.field === rule.field && next.op === 'lte' && /^\d{4}-\d{2}-01$/.test(rule.values[0] ?? '')) {
      const start = new Date(rule.values[0]!);
      const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
      if (Number.isFinite(end.getTime()) && next.values[0] === end.toISOString().slice(0,10)) {
        labels.push('Closes in ' + start.toLocaleDateString('en-US', {month:'long', timeZone:'UTC',
          year:start.getUTCFullYear() === new Date().getUTCFullYear() ? undefined : 'numeric'}));
        i++;
        continue;
      }
    }
    labels.push(filterDescription(rule, fields, currency).replace(/^Amount is more than /, 'Amount over '));
  }
  return labels;
}

const MAX_SUGGESTIONS = 50;

function isDateType(type: FilterFieldType | undefined): boolean {
  return type === 'date' || type === 'timestamptz';
}

function operatorLabel(op: FilterOperator, type: FilterFieldType | undefined): string {
  return (isDateType(type) && DATE_OPERATOR_LABELS[op]) || OPERATOR_LABELS[op];
}

function formatKernelValue(value: unknown, type: FilterFieldType | undefined, currency?: string): string {
  if (type === 'money' && typeof value === 'number') return formatCurrencyCents(value, currency || undefined);
  if (isDateType(type)) return formatShortDate(String(value));
  if (type === 'select' || type === 'boolean') return formatHumanLabel(String(value));
  return String(value);
}

function describeNode(node: FilterNode, fields: readonly FilterField[], currency?: string): string {
  if (node.op === 'and' || node.op === 'or') {
    return node.children.length > 0
      ? node.children.map((child) => describeNode(child, fields, currency)).join(` ${node.op} `)
      : 'Matches nothing';
  }
  if (node.op === 'not') return `not (${describeNode(node.child, fields, currency)})`;
  const field = fields.find((f) => f.key === node.field);
  const values = 'values' in node ? node.values : 'value' in node ? [node.value] : [];
  return [
    field?.label ?? formatHumanLabel(node.field),
    operatorLabel(node.op, field?.type),
    values.map((v) => formatKernelValue(v, field?.type, currency)).join(', '),
  ]
    .filter(Boolean)
    .join(' ');
}

interface Draft {
  kind: 'condition';
  id: string;
  field: string;
  op: FilterOperator;
  text: string;
  picked: string[];
}

function toDraft(rule: ConditionRule): Draft {
  return {
    ...rule,
    text: isListOperator(rule.op) ? joinListInput(rule.values) : (rule.values[0] ?? ''),
    picked: isListOperator(rule.op) ? rule.values : [],
  };
}

function optionsFor(field?: FilterField) {
  return field?.type === 'boolean' ? ['true', 'false'] : field?.options;
}

function toRule(draft: Draft, fields: FilterField[]): ConditionRule {
  return {
    kind: 'condition',
    id: draft.id,
    field: draft.field,
    op: draft.op,
    values: isNullOperator(draft.op) ? []
      : isListOperator(draft.op)
        ? optionsFor(fields.find(field => field.key === draft.field)) ? draft.picked : splitListInput(draft.text)
        : [draft.text.trim()],
  };
}

export function DirectoryFilterBuilder({
  fields,
  ruleSet,
  sampleRows,
  recordLabel,
  currency,
  onChange,
}: {
  fields: FilterField[];
  ruleSet: FilterRuleSet;
  sampleRows: Array<Record<string, unknown>> | null;
  recordLabel: string;
  currency?: string;
  onChange: (next: FilterRuleSet) => void;
}) {
  const [drafts, setDrafts] = useState<Array<Draft | NestedRule>>(() =>
    ruleSet.rules.map(rule => rule.kind === 'condition' ? toDraft(rule) : rule));
  const [combinator, setCombinator] = useState(ruleSet.combinator);
  const rules = drafts.map(draft => draft.kind === 'condition' ? toRule(draft, fields) : draft);
  const complete = rules.every(rule => {
    if (rule.kind === 'condition' && rule.field === 'lifecycle_stage' && !isListOperator(rule.op) && !isNullOperator(rule.op)) {
      const options = fields.find(field => field.key === rule.field)?.options;
      if (options && !options.includes(rule.values[0] ?? '')) return false;
    }
    return ruleToNode(rule, fields, currency) !== null;
  });
  const ast = complete ? buildFilterAstFromRules({ combinator, rules }, fields, currency) : null;
  const matching = complete && sampleRows ? sampleRows.filter(row => evaluateRecordAgainstAst(row, ast)).length : null;
  const first = fields[0];
  const firstOperator = first ? operatorsForType(first.type)[0] : undefined;

  return (
    <form className="crm-filter-builder" aria-label="Filters" onSubmit={event => {
      event.preventDefault();
      if (complete) onChange({ combinator, rules });
    }}>
      <div className="crm-filter-heading">
        <strong>Show {recordLabel} where</strong>
        <CrmSelect ariaLabel="Match all or any rules" size="sm" value={combinator}
          options={[{value:'and', label:'All of these'}, {value:'or', label:'Any of these'}]}
          onChange={value => { if (value === 'and' || value === 'or') setCombinator(value); }}/>
      </div>
      {drafts.map(draft => {
        const remove = () => setDrafts(current => current.filter(rule => rule.id !== draft.id));
        if (draft.kind === 'condition') return <FilterRuleEditor key={draft.id} draft={draft}
          fields={fields} sampleRows={sampleRows ?? []} currency={currency} onRemove={remove}
          onChange={next => setDrafts(current => current.map(rule => rule.id === draft.id ? next : rule))}/>;
        const node = ruleToNode(draft, fields, currency);
        return <div key={draft.id} className="crm-filter-heading">
          <span>{node ? describeNode(node, fields, currency) : 'Incomplete rule group'}</span>
          <button type="button" aria-label="Remove rule group" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={remove}><X size={14}/></button>
        </div>;
      })}
      <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm crm-filter-add" disabled={!first || !firstOperator}
        onClick={() => {
          if (first && firstOperator) setDrafts(current => [...current, {
            kind:'condition', id:nextRuleId(current.map(rule => rule.kind === 'condition' ? toRule(rule, fields) : rule)),
            field:first.key, op:firstOperator, text:'', picked:[],
          }]);
        }}><Plus size={14}/> Add a rule</button>
      <div className="crm-filter-footer">
        <span className="crm-muted">
          {!complete ? 'Finish entering the rules' : !sampleRows ? 'Match count unavailable' :
            `${matching} of ${sampleRows.length} loaded records match`}
        </span>
        <div className="crm-panel-buttons">
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => { setDrafts([]); setCombinator('and'); }}>Clear</button>
          <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={!complete}>Apply</button>
        </div>
      </div>
    </form>
  );
}

function FilterRuleEditor({ draft, fields, sampleRows, currency, onChange, onRemove }: {
  draft: Draft;
  fields: FilterField[];
  sampleRows: Array<Record<string, unknown>>;
  currency?: string;
  onChange: (value: Draft) => void;
  onRemove: () => void;
}) {
  const suggestionsId = useId();
  const [editing, setEditing] = useState(false);
  const field = fields.find(option => option.key === draft.field);
  const draftOptions = optionsFor(field);
  const renderValueControl = (d: Draft, field: FilterField) => {
    if (isNullOperator(d.op)) return null;

    if (draftOptions && isListOperator(d.op)) {
      const choices = [...new Set([...draftOptions, ...d.picked])];
      return (
        <fieldset className="crm-filter-values" aria-label={`${field.label} values`}>
          {choices.map((option) => (
            <label key={option}>
              <input
                type="checkbox"
                checked={d.picked.includes(option)}
                onChange={() =>
                  onChange({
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

    if (draftOptions && field.key === 'lifecycle_stage') {
      return <>
        <input className="crm-input" aria-label="Filter value" list={suggestionsId}
          value={d.text ? d.text[0]!.toUpperCase() + d.text.slice(1) : ''}
          onChange={event => onChange({...d,text:event.target.value.toLowerCase()})}/>
        <datalist id={suggestionsId}>{draftOptions.map(value => <option key={value} value={formatHumanLabel(value)}/>)}</datalist>
      </>;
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
          onChange={(val) => onChange({ ...d, text: val })}
        />
      );
    }

    const display = !editing && d.text && !isListOperator(d.op)
      ? field.type === 'money' ? formatMoneyInputValue(d.text, currency)
        : isDateType(field.type) ? formatShortDate(d.text) : null
      : null;
    const isNumeric = field.type === 'number' || field.type === 'money';
    const displayCurrency = currency?.trim().toUpperCase() || 'USD';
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
          onFocus={() => setEditing(true)} onBlur={() => setEditing(false)}
          type={display ? 'text' : isNumeric ? 'number' : isDateType(field.type) ? 'date' : 'text'}
          step={field.type === 'money' ? moneyInputStep(currency) : isNumeric ? 'any' : undefined}
          placeholder={
            isListOperator(d.op) ? 'Separate values with commas' : field.type === 'money' ? `Amount (${displayCurrency})` : 'Value'
          }
          list={suggestions.length > 0 ? suggestionsId : undefined}
          value={display ?? (isDateType(field.type) ? d.text.slice(0, 10) : d.text)}
          onChange={(e) => onChange({ ...d, text: e.target.value })}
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

  const operators = field ? operatorsForType(field.type) : [];
  const offered = operators.includes(draft.op) ? operators : [...operators, draft.op];
  const fieldOptions: CrmSelectOption[] = fields.map(option => ({value:option.key, label:option.label}));
  if (!field) fieldOptions.push({value:draft.field, label:'Field unavailable'});
  return (
    <div className="crm-filter-rule">
      <CrmSelect ariaLabel="Filter field" size="sm" value={draft.field} options={fieldOptions}
        onChange={value => {
          const next = fields.find(option => option.key === value);
          if (!next) return;
          const nextOperators = operatorsForType(next.type);
          const op = nextOperators.includes(draft.op) ? draft.op : nextOperators[0];
          if (op) onChange({...draft, field:value, op, text:'', picked:[]});
        }}/>
      <CrmSelect ariaLabel="Filter operator" size="sm" value={draft.op} disabled={!field}
        options={offered.map(op => ({value:op, label:operatorLabel(op, field?.type)}))}
        onChange={value => {
          const op = offered.find(option => option === value);
          if (op) onChange({...draft, op});
        }}/>
      <div className="crm-filter-value">{field ? renderValueControl(draft, field) : 'Unavailable'}</div>
      <button type="button" aria-label={`Remove ${field?.label ?? 'unavailable'} rule`}
        className="crm-btn crm-btn-ghost crm-btn-sm" onClick={onRemove}><X size={14}/></button>
    </div>
  );
}
