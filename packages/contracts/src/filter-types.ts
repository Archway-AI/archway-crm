export type FilterNode =
  | { op: 'and'; children: FilterNode[] }
  | { op: 'or'; children: FilterNode[] }
  | { op: 'not'; child: FilterNode }
  | { op: 'eq'; field: string; value: unknown }
  | { op: 'neq'; field: string; value: unknown }
  | { op: 'gt'; field: string; value: unknown }
  | { op: 'gte'; field: string; value: unknown }
  | { op: 'lt'; field: string; value: unknown }
  | { op: 'lte'; field: string; value: unknown }
  | { op: 'in'; field: string; values: unknown[] }
  | { op: 'not_in'; field: string; values: unknown[] }
  | { op: 'contains'; field: string; value: string }
  | { op: 'starts_with'; field: string; value: string }
  | { op: 'is_null'; field: string }
  | { op: 'is_not_null'; field: string };

export interface SortSpec {
  field: string;
  dir: 'asc' | 'desc';
}
