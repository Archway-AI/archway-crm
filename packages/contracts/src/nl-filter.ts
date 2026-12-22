import type { FilterNode, SortSpec } from './filter-types.js';

export interface FilterChip {
  id: string;
  label: string;
  field: string;
  op:
    | 'eq'
    | 'neq'
    | 'gt'
    | 'gte'
    | 'lt'
    | 'lte'
    | 'in'
    | 'contains'
    | 'starts_with'
    | 'is_null'
    | 'is_not_null'
    | 'between_dates';
  value: unknown;
  node: FilterNode;
}

export interface CustomFieldHint {
  slug: string;
  label: string;
  field_type: string;
}

export interface ParsedNlFilter {
  rawQuery: string;
  objectSlug: string;
  chips: FilterChip[];
  filter: FilterNode | null;
  sort: SortSpec | null;
}

const KNOWN_DEAL_STAGES = new Map<string, string>([
  ['qualification', 'qualification'],
  ['qualified', 'qualification'],
  ['discovery', 'discovery'],
  ['sample review', 'sample_review'],
  ['sample_review', 'sample_review'],
  ['proposal', 'proposal'],
  ['negotiation', 'negotiation'],
  ['negotiating', 'negotiation'],
  ['closed won', 'closed_won'],
  ['closed_won', 'closed_won'],
  ['closed lost', 'closed_lost'],
  ['closed_lost', 'closed_lost'],
  ['credit check', 'credit_check'],
  ['credit_check', 'credit_check'],
  ['lead in', 'lead_in'],
  ['lead_in', 'lead_in'],
  ['scoping', 'scoping'],
]);

function parseCompactNumber(raw: string): number | null {
  const cleaned = raw.replace(/[$,_\s]/g, '').toLowerCase();
  const match = cleaned.match(/^(-?\d+(?:\.\d+)?)([kmb])?$/);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base)) return null;
  const suffix = match[2];
  const mult = suffix === 'b' ? 1_000_000_000 : suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1_000 : 1;
  return base * mult;
}

function formatMoneyChip(cents: number): string {
  const dollars = cents / 100;
  if (dollars >= 1_000_000 && dollars % 1_000_000 === 0) return `$${dollars / 1_000_000}M`;
  if (dollars >= 1_000 && dollars % 1_000 === 0) return `$${dollars / 1_000}k`;
  return `$${dollars.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function quarterBounds(now: Date): { start: string; end: string; label: string } {
  const year = now.getUTCFullYear();
  const q = Math.floor(now.getUTCMonth() / 3);
  const start = new Date(Date.UTC(year, q * 3, 1));
  const end = new Date(Date.UTC(year, q * 3 + 3, 0));
  return { start: isoDate(start), end: isoDate(end), label: `Q${q + 1} ${year}` };
}

function monthBounds(now: Date): { start: string; end: string; label: string } {
  const year = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const start = new Date(Date.UTC(year, m, 1));
  const end = new Date(Date.UTC(year, m + 1, 0));
  return {
    start: isoDate(start),
    end: isoDate(end),
    label: `${year}-${String(m + 1).padStart(2, '0')}`,
  };
}

function mapComparator(sym: string): 'gt' | 'gte' | 'lt' | 'lte' | 'eq' {
  if (sym === '>=' || sym === 'at least') return 'gte';
  if (sym === '>' || sym === 'over' || sym === 'above') return 'gt';
  if (sym === '<=' || sym === 'at most') return 'lte';
  if (sym === '<' || sym === 'under' || sym === 'below') return 'lt';
  return 'eq';
}

function resolveFieldAlias(
  objectSlug: string,
  rawField: string,
  customFields: CustomFieldHint[],
): { field: string; isMoneyCents: boolean; isNumeric: boolean } {
  const key = rawField.toLowerCase();
  const custom = customFields.find((f) => f.slug.toLowerCase() === key);
  if (custom) {
    return {
      field: custom.slug,
      isMoneyCents: custom.field_type === 'money',
      isNumeric: custom.field_type === 'number' || custom.field_type === 'money',
    };
  }
  if (objectSlug === 'deal') {
    if (key === 'amount' || key === 'value' || key === 'deal' || key === 'deals' || key === 'amount_cents') {
      return { field: 'amount_cents', isMoneyCents: key !== 'amount_cents', isNumeric: true };
    }
    if (key === 'stage') return { field: 'stage_slug', isMoneyCents: false, isNumeric: false };
    if (key === 'pipeline') return { field: 'pipeline_slug', isMoneyCents: false, isNumeric: false };
    if (key === 'owner') return { field: 'owner_id', isMoneyCents: false, isNumeric: false };
    if (key === 'close' || key === 'close_date') return { field: 'close_date', isMoneyCents: false, isNumeric: false };
    if (key === 'status') return { field: 'status', isMoneyCents: false, isNumeric: false };
    if (key === 'probability') return { field: 'probability_bps', isMoneyCents: false, isNumeric: true };
  } else if (objectSlug === 'company') {
    if (key === 'arr' || key === 'revenue' || key === 'arr_cents') {
      return { field: 'arr_cents', isMoneyCents: key !== 'arr_cents', isNumeric: true };
    }
    if (key === 'domain' || key === 'website') return { field: 'domain_norm', isMoneyCents: false, isNumeric: false };
    if (key === 'owner') return { field: 'owner_id', isMoneyCents: false, isNumeric: false };
    if (key === 'stage' || key === 'lifecycle') return { field: 'lifecycle_stage', isMoneyCents: false, isNumeric: false };
    if (key === 'industry') return { field: 'industry', isMoneyCents: false, isNumeric: false };
  } else if (objectSlug === 'person') {
    if (key === 'email') return { field: 'primary_email_norm', isMoneyCents: false, isNumeric: false };
    if (key === 'score' || key === 'warmth' || key === 'relationship') {
      return { field: 'relationship_score', isMoneyCents: false, isNumeric: true };
    }
    if (key === 'owner') return { field: 'owner_id', isMoneyCents: false, isNumeric: false };
    if (key === 'title' || key === 'role') return { field: 'title', isMoneyCents: false, isNumeric: false };
  }
  return { field: key, isMoneyCents: false, isNumeric: false };
}

export function buildFilterFromChips(chips: readonly FilterChip[]): FilterNode | null {
  if (chips.length === 0) return null;
  if (chips.length === 1) return chips[0]!.node;
  return { op: 'and', children: chips.map((c) => c.node) };
}

/**
 * Deterministic Natural-Language & Shorthand -> crm-kernel FilterNode AST Compiler.
 * Never produces raw SQL; every chip maps directly to a validated crm-kernel FilterNode.
 */
export function parseNaturalLanguageFilter(
  objectSlug: string,
  rawQuery: string,
  opts: { now?: Date; customFields?: CustomFieldHint[] } = {},
): ParsedNlFilter {
  const now = opts.now ?? new Date();
  const customFields = opts.customFields ?? [];
  const chips: FilterChip[] = [];
  let sort: SortSpec | null = null;
  let remaining = rawQuery.trim();
  let chipSeq = 0;

  const pushChip = (chip: Omit<FilterChip, 'id'>) => {
    chipSeq += 1;
    chips.push({ ...chip, id: `chip_${chipSeq}` });
  };

  if (!remaining) {
    return { rawQuery, objectSlug, chips: [], filter: null, sort: null };
  }

  // 1. Explicit sort directive: sort:amount:desc
  remaining = remaining.replace(/\bsort:([a-z_]+)(?::(asc|desc))?\b/gi, (_, rawField: string, dir?: string) => {
    const resolved = resolveFieldAlias(objectSlug, rawField, customFields);
    sort = { field: resolved.field, dir: dir?.toLowerCase() === 'asc' ? 'asc' : 'desc' };
    return ' ';
  });

  // Natural-language sort cues
  if (/\b(largest|biggest|highest\s+value|top\s+value)\b/i.test(remaining)) {
    sort = { field: objectSlug === 'company' ? 'arr_cents' : 'amount_cents', dir: 'desc' };
    remaining = remaining.replace(/\b(largest|biggest|highest\s+value|top\s+value)(\s+first)?\b/gi, ' ');
  } else if (/\b(soonest\s+close|closing\s+soon)\b/i.test(remaining) && objectSlug === 'deal') {
    sort = { field: 'close_date', dir: 'asc' };
    remaining = remaining.replace(/\b(soonest\s+close|closing\s+soon)\b/gi, ' ');
  } else if (/\b(warmest|strongest\s+intro)\b/i.test(remaining) && objectSlug === 'person') {
    sort = { field: 'relationship_score', dir: 'desc' };
    remaining = remaining.replace(/\b(warmest|strongest\s+intro)\b/gi, ' ');
  }

  // 2. Structured comparison tokens: field>=value, amount>$25k, score>=70, close<=2026-12-31
  remaining = remaining.replace(
    /\b([a-z][a-z0-9_]*)\s*(>=|<=|>|<)\s*(\$?\d[\d.,]*[kmb]?|\d{4}-\d{2}-\d{2})\b/gi,
    (_, rawField: string, sym: string, rawVal: string) => {
      const resolved = resolveFieldAlias(objectSlug, rawField, customFields);
      const op = mapComparator(sym);
      if (/^\d{4}-\d{2}-\d{2}$/.test(rawVal)) {
        pushChip({
          label: `${resolved.field} ${sym} ${rawVal}`,
          field: resolved.field,
          op,
          value: rawVal,
          node: { op, field: resolved.field, value: rawVal },
        });
      } else {
        const parsed = parseCompactNumber(rawVal);
        if (parsed !== null) {
          const val = resolved.isMoneyCents ? Math.round(parsed * 100) : parsed;
          pushChip({
            label: resolved.isMoneyCents
              ? `${rawField} ${sym} ${formatMoneyChip(val)}`
              : `${resolved.field} ${sym} ${val}`,
            field: resolved.field,
            op,
            value: val,
            node: { op, field: resolved.field, value: val },
          });
        }
      }
      return ' ';
    },
  );

  // 3. Structured key:value tokens: stage:proposal owner:alice industry:beverage tier:enterprise
  remaining = remaining.replace(
    /\b([a-z][a-z0-9_]*):(?:"([^"]+)"|([^\s]+))/gi,
    (_, rawField: string, quoted?: string, bare?: string) => {
      const val = (quoted ?? bare ?? '').trim();
      if (!val) return ' ';
      const resolved = resolveFieldAlias(objectSlug, rawField, customFields);
      const lowered = val.toLowerCase();
      if (lowered === 'null' || lowered === 'empty') {
        pushChip({
          label: `${resolved.field} is empty`,
          field: resolved.field,
          op: 'is_null',
          value: null,
          node: { op: 'is_null', field: resolved.field },
        });
      } else if (resolved.isNumeric) {
        const num = parseCompactNumber(val);
        if (num !== null) {
          const finalNum = resolved.isMoneyCents ? Math.round(num * 100) : num;
          pushChip({
            label: resolved.isMoneyCents
              ? `${rawField} = ${formatMoneyChip(finalNum)}`
              : `${resolved.field} = ${finalNum}`,
            field: resolved.field,
            op: 'eq',
            value: finalNum,
            node: { op: 'eq', field: resolved.field, value: finalNum },
          });
        }
      } else if (resolved.field === 'primary_email_norm' || resolved.field === 'domain_norm') {
        const op = val.startsWith('@') ? 'contains' : 'eq';
        pushChip({
          label: `${rawField} ${op === 'contains' ? 'contains' : '='} ${lowered}`,
          field: resolved.field,
          op,
          value: lowered,
          node: { op, field: resolved.field, value: lowered },
        });
      } else {
        pushChip({
          label: `${rawField} = ${val}`,
          field: resolved.field,
          op: 'eq',
          value: val,
          node: { op: 'eq', field: resolved.field, value: val },
        });
      }
      return ' ';
    },
  );

  // 4. Natural-language currency phrases: "> $25k", "over $50k", "at least $10,000", "under $5k"
  remaining = remaining.replace(
    /(>=|<=|>|<|\bover\b|\babove\b|\bat\s+least\b|\bunder\b|\bbelow\b|\bat\s+most\b)\s*\$(\d[\d.,]*[kmb]?)\b/gi,
    (_, rawOp: string, rawAmount: string) => {
      const parsed = parseCompactNumber(rawAmount);
      if (parsed === null) return ' ';
      const cents = Math.round(parsed * 100);
      const op = mapComparator(rawOp.toLowerCase().replace(/\s+/g, ' '));
      const moneyField =
        objectSlug === 'company'
          ? 'arr_cents'
          : objectSlug === 'deal'
            ? 'amount_cents'
            : customFields.find((f) => f.field_type === 'money')?.slug ?? 'amount_cents';
      const sym = op === 'gt' ? '>' : op === 'gte' ? '>=' : op === 'lt' ? '<' : op === 'lte' ? '<=' : '=';
      pushChip({
        label: `${moneyField === 'arr_cents' ? 'ARR' : 'Amount'} ${sym} ${formatMoneyChip(cents)}`,
        field: moneyField,
        op,
        value: cents,
        node: { op, field: moneyField, value: cents },
      });
      return ' ';
    },
  );

  // 5. Natural-language date windows for deals
  if (objectSlug === 'deal') {
    if (/\bclosing\s+this\s+quarter\b|\bthis\s+quarter\b/i.test(remaining)) {
      const q = quarterBounds(now);
      pushChip({
        label: `Closing ${q.label}`,
        field: 'close_date',
        op: 'between_dates',
        value: [q.start, q.end],
        node: {
          op: 'and',
          children: [
            { op: 'gte', field: 'close_date', value: q.start },
            { op: 'lte', field: 'close_date', value: q.end },
          ],
        },
      });
      remaining = remaining.replace(/\bclosing\s+this\s+quarter\b|\bthis\s+quarter\b/gi, ' ');
    } else if (/\bclosing\s+this\s+month\b|\bthis\s+month\b/i.test(remaining)) {
      const m = monthBounds(now);
      pushChip({
        label: `Closing ${m.label}`,
        field: 'close_date',
        op: 'between_dates',
        value: [m.start, m.end],
        node: {
          op: 'and',
          children: [
            { op: 'gte', field: 'close_date', value: m.start },
            { op: 'lte', field: 'close_date', value: m.end },
          ],
        },
      });
      remaining = remaining.replace(/\bclosing\s+this\s+month\b|\bthis\s+month\b/gi, ' ');
    } else {
      const daysMatch = remaining.match(/\b(?:closing\s+in\s+|next\s+)(\d{1,3})\s+days\b/i);
      if (daysMatch) {
        const days = Number(daysMatch[1]);
        const start = isoDate(now);
        const end = isoDate(new Date(now.getTime() + days * 86_400_000));
        pushChip({
          label: `Closing within ${days}d`,
          field: 'close_date',
          op: 'between_dates',
          value: [start, end],
          node: {
            op: 'and',
            children: [
              { op: 'gte', field: 'close_date', value: start },
              { op: 'lte', field: 'close_date', value: end },
            ],
          },
        });
        remaining = remaining.replace(daysMatch[0], ' ');
      }
    }

    // Deal status words
    for (const st of ['open', 'won', 'lost'] as const) {
      const rx = new RegExp(`\\b${st}(?:\\s+deals?)?\\b`, 'i');
      if (rx.test(remaining)) {
        pushChip({
          label: `Status = ${st}`,
          field: 'status',
          op: 'eq',
          value: st,
          node: { op: 'eq', field: 'status', value: st },
        });
        remaining = remaining.replace(rx, ' ');
      }
    }

    // Known deal stage phrases
    for (const [phrase, stageSlug] of KNOWN_DEAL_STAGES) {
      const rx = new RegExp(`\\b(?:in\\s+)?${phrase.replace('_', '[_\\s]')}\\b`, 'i');
      if (rx.test(remaining)) {
        pushChip({
          label: `Stage = ${stageSlug}`,
          field: 'stage_slug',
          op: 'eq',
          value: stageSlug,
          node: { op: 'eq', field: 'stage_slug', value: stageSlug },
        });
        remaining = remaining.replace(rx, ' ');
      }
    }
  }

  // 6. Relationship warmth phrases for people
  if (objectSlug === 'person') {
    if (/\b(strong\s+intros?|strong\s+relationships?|strong)\b/i.test(remaining)) {
      pushChip({
        label: 'Relationship >= 70 (Strong)',
        field: 'relationship_score',
        op: 'gte',
        value: 70,
        node: { op: 'gte', field: 'relationship_score', value: 70 },
      });
      remaining = remaining.replace(/\b(strong\s+intros?|strong\s+relationships?|strong)\b/gi, ' ');
    } else if (/\b(warm\s+intros?|warm\s+contacts?|warm)\b/i.test(remaining)) {
      pushChip({
        label: 'Relationship >= 50 (Warm)',
        field: 'relationship_score',
        op: 'gte',
        value: 50,
        node: { op: 'gte', field: 'relationship_score', value: 50 },
      });
      remaining = remaining.replace(/\b(warm\s+intros?|warm\s+contacts?|warm)\b/gi, ' ');
    } else if (/\b(cold\s+contacts?|cold)\b/i.test(remaining)) {
      pushChip({
        label: 'Relationship < 30 (Cold)',
        field: 'relationship_score',
        op: 'lt',
        value: 30,
        node: { op: 'lt', field: 'relationship_score', value: 30 },
      });
      remaining = remaining.replace(/\b(cold\s+contacts?|cold)\b/gi, ' ');
    }
  }

  // 7. Company lifecycle & custom select options matching
  if (objectSlug === 'company') {
    for (const stage of ['prospect', 'customer', 'partner', 'churned'] as const) {
      const rx = new RegExp(`\\b${stage}s?\\b`, 'i');
      if (rx.test(remaining)) {
        pushChip({
          label: `Lifecycle = ${stage}`,
          field: 'lifecycle_stage',
          op: 'eq',
          value: stage,
          node: { op: 'eq', field: 'lifecycle_stage', value: stage },
        });
        remaining = remaining.replace(rx, ' ');
      }
    }
  }

  // 8. Strip filler nouns & collapse remaining free-text into a contains chip
  const cleanedText = remaining
    .replace(/\b(deals?|companies|company|accounts?|people|contacts?|records?|with|and|for|the|all|show|me|find)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleanedText.length > 0) {
    if (objectSlug === 'deal') {
      pushChip({
        label: `Title contains "${cleanedText}"`,
        field: 'title',
        op: 'contains',
        value: cleanedText,
        node: { op: 'contains', field: 'title', value: cleanedText },
      });
    } else if (objectSlug === 'company') {
      pushChip({
        label: `Name contains "${cleanedText}"`,
        field: 'name',
        op: 'contains',
        value: cleanedText,
        node: { op: 'contains', field: 'name', value: cleanedText },
      });
    } else if (objectSlug === 'person') {
      pushChip({
        label: `Matches "${cleanedText}"`,
        field: 'primary_email_norm',
        op: 'contains',
        value: cleanedText,
        node: {
          op: 'or',
          children: [
            { op: 'contains', field: 'first_name', value: cleanedText },
            { op: 'contains', field: 'last_name', value: cleanedText },
            { op: 'contains', field: 'primary_email_norm', value: cleanedText.toLowerCase() },
            { op: 'contains', field: 'title', value: cleanedText },
          ],
        },
      });
    } else {
      pushChip({
        label: `Name contains "${cleanedText}"`,
        field: 'display_name',
        op: 'contains',
        value: cleanedText,
        node: { op: 'contains', field: 'display_name', value: cleanedText },
      });
    }
  }

  return {
    rawQuery,
    objectSlug,
    chips,
    filter: buildFilterFromChips(chips),
    sort,
  };
}
