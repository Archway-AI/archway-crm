import type { FilterNode } from '@archwayai/crm-contracts';
// Import from '@archwayai/crm-contracts' once its barrel re-exports ./rbac.js.
import type { PlaybookRuleAction } from '../../contracts/dist/rbac.js';
import type { PlaybookTriggerEvent } from './playbooks.js';

const MAX_FILTER_DEPTH = 10;

export class FilterEvaluationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FilterEvaluationError';
  }
}

const NUMERIC_RE = /^-?\d+(\.\d+)?$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]|$)/;

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  return typeof value === 'string' && NUMERIC_RE.test(value) ? Number(value) : null;
}

function toTimestamp(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** Negative, zero, or positive like a sort comparator; null when the values are not comparable. */
function compare(actual: unknown, expected: unknown): number | null {
  if (typeof actual === 'number' || typeof expected === 'number') {
    const a = toNumber(actual);
    const b = toNumber(expected);
    return a === null || b === null ? null : a - b;
  }
  const a = toTimestamp(actual);
  const b = toTimestamp(expected);
  return a === null || b === null ? null : a - b;
}

function isEqual(actual: unknown, expected: unknown): boolean {
  return actual === expected || compare(actual, expected) === 0;
}

/** Three-valued, like the SQL crm-kernel emits: null means unknown because the field has no value. */
function evaluate(node: FilterNode, data: Record<string, unknown>, depth: number): boolean | null {
  if (depth > MAX_FILTER_DEPTH) throw new FilterEvaluationError(`Filter depth exceeds ${MAX_FILTER_DEPTH}`);

  switch (node.op) {
    case 'and': {
      const results = node.children.map((child) => evaluate(child, data, depth + 1));
      if (results.includes(false)) return false;
      return results.includes(null) ? null : true;
    }
    case 'or': {
      const results = node.children.map((child) => evaluate(child, data, depth + 1));
      if (results.includes(true)) return true;
      return results.includes(null) ? null : false;
    }
    case 'not': {
      const result = evaluate(node.child, data, depth + 1);
      return result === null ? null : !result;
    }
  }

  const actual = Object.hasOwn(data, node.field) ? (data[node.field] ?? null) : null;
  if (node.op === 'is_null') return actual === null;
  if (node.op === 'is_not_null') return actual !== null;

  const range = (test: (order: number) => boolean, expected: unknown): boolean | null => {
    const order = compare(actual, expected);
    return order === null ? null : test(order);
  };
  const text = (test: (haystack: string, needle: string) => boolean, needle: string): boolean | null =>
    actual === null ? null : test(String(actual).toLowerCase(), needle.toLowerCase());

  switch (node.op) {
    case 'eq':
      return actual === null ? null : isEqual(actual, node.value);
    case 'neq':
      return actual === null ? null : !isEqual(actual, node.value);
    case 'gt':
      return range((order) => order > 0, node.value);
    case 'gte':
      return range((order) => order >= 0, node.value);
    case 'lt':
      return range((order) => order < 0, node.value);
    case 'lte':
      return range((order) => order <= 0, node.value);
    case 'in':
      return actual === null ? null : node.values.some((value) => isEqual(actual, value));
    case 'not_in':
      return actual === null ? null : !node.values.some((value) => isEqual(actual, value));
    case 'contains':
      return text((haystack, needle) => haystack.includes(needle), node.value);
    case 'starts_with':
      return text((haystack, needle) => haystack.startsWith(needle), node.value);
    default:
      throw new FilterEvaluationError(`Unsupported filter operator '${String((node as { op: unknown }).op)}'`);
  }
}

/**
 * Evaluates a crm-kernel filter against an in-memory object. Matches the kernel's SQL
 * semantics: text search ignores case, and a missing field satisfies only `is_null`.
 * Throws `FilterEvaluationError` on an unknown operator or excessive depth.
 */
export function evaluateFilterNodeOnObject(
  filter: FilterNode | null | undefined,
  data: Record<string, unknown>,
): boolean {
  return filter ? evaluate(filter, data, 1) === true : true;
}

export interface EvaluablePlaybookRule {
  slug: string;
  org_id?: string;
  trigger_event: string;
  object_slug: string;
  enabled: boolean;
  filter_json: FilterNode | null;
  actions_json: PlaybookRuleAction[];
}

export interface PlaybookActionContext {
  rule: EvaluablePlaybookRule;
  event: PlaybookTriggerEvent;
  actionIndex: number;
  /** Stable across redeliveries of the same event. Persist it to dedupe side effects. */
  idempotencyKey: string;
}

export type PlaybookActionHandlers = {
  [T in PlaybookRuleAction['type']]?: (
    action: Extract<PlaybookRuleAction, { type: T }>,
    context: PlaybookActionContext,
  ) => Promise<unknown> | unknown;
} & {
  /** Atomically records the key. Return false when it is already claimed and the action is skipped. */
  claimAction?: (context: PlaybookActionContext) => Promise<boolean> | boolean;
  /** Called after a claimed action fails, so a redelivered event can retry it. */
  releaseAction?: (context: PlaybookActionContext) => Promise<void> | void;
};

export interface ExecutedPlaybookAction {
  rule_slug: string;
  action_type: PlaybookRuleAction['type'];
  action_index: number;
  idempotency_key: string;
}

export interface PlaybookRuleError {
  rule_slug: string;
  action_type: PlaybookRuleAction['type'] | null;
  action_index: number | null;
  message: string;
}

export interface PlaybookRulesOutcome {
  matchedRules: string[];
  executedActions: ExecutedPlaybookAction[];
  errors: PlaybookRuleError[];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Runs the actions of every enabled rule whose trigger and filter match the event. Failures are
 * collected per action and never stop the remaining work. Repeats within one call run once;
 * dedupe across redeliveries needs `claimAction`. Handlers own approval and warrant checks.
 */
export async function evaluateCustomPlaybookRules(
  rules: readonly EvaluablePlaybookRule[],
  event: PlaybookTriggerEvent,
  handlers: PlaybookActionHandlers,
): Promise<PlaybookRulesOutcome> {
  const outcome: PlaybookRulesOutcome = { matchedRules: [], executedActions: [], errors: [] };
  const seenRules = new Set<string>();

  for (const rule of rules) {
    if (!rule.enabled || rule.trigger_event !== event.event_name) continue;
    if (rule.org_id !== undefined && rule.org_id !== event.org_id) continue;
    if (seenRules.has(rule.slug)) continue;
    seenRules.add(rule.slug);

    try {
      if (!evaluateFilterNodeOnObject(rule.filter_json, event.properties)) continue;
    } catch (err) {
      outcome.errors.push({ rule_slug: rule.slug, action_type: null, action_index: null, message: errorMessage(err) });
      continue;
    }
    outcome.matchedRules.push(rule.slug);

    for (const [actionIndex, action] of rule.actions_json.entries()) {
      const context: PlaybookActionContext = {
        rule,
        event,
        actionIndex,
        idempotencyKey: `${event.org_id}:${event.event_id}:${rule.slug}:${actionIndex}`,
      };
      const fail = (err: unknown) =>
        outcome.errors.push({
          rule_slug: rule.slug,
          action_type: action.type,
          action_index: actionIndex,
          message: errorMessage(err),
        });

      const handler = handlers[action.type] as
        | ((action: PlaybookRuleAction, context: PlaybookActionContext) => Promise<unknown> | unknown)
        | undefined;
      if (!handler) {
        fail(`No handler registered for action '${action.type}'`);
        continue;
      }

      try {
        if (handlers.claimAction && !(await handlers.claimAction(context))) continue;
      } catch (err) {
        fail(err);
        continue;
      }

      try {
        await handler(action, context);
        outcome.executedActions.push({
          rule_slug: rule.slug,
          action_type: action.type,
          action_index: actionIndex,
          idempotency_key: context.idempotencyKey,
        });
      } catch (err) {
        fail(err);
        try {
          await handlers.releaseAction?.(context);
        } catch (releaseErr) {
          fail(releaseErr);
        }
      }
    }
  }

  return outcome;
}
