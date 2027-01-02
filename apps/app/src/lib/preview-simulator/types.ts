import { NextRequest, NextResponse } from 'next/server';

export interface PreviewRequestContext {
  req: NextRequest;
  path: string[];
  joined: string;
  parsedBody: Record<string, unknown>;
  orgId: string;
  actorId: string;
}

export type PreviewDomainHandler = (ctx: PreviewRequestContext) => Response | null;

export function previewError(status: number, code: string, message: string): NextResponse {
  return NextResponse.json({ ok: false, previewMode: true, error: { code, message } }, { status });
}

export function evalPreviewFilter(
  rows: Array<Record<string, unknown>>,
  node: Record<string, unknown> | null,
): Array<Record<string, unknown>> {
  if (!node) return rows;
  const match = (row: Record<string, unknown>, n: Record<string, unknown>): boolean => {
    const op = String(n.op ?? '');
    if (op === 'and' && Array.isArray(n.children)) {
      return n.children.every((c) => match(row, c as Record<string, unknown>));
    }
    if (op === 'or' && Array.isArray(n.children)) {
      return n.children.some((c) => match(row, c as Record<string, unknown>));
    }
    if (op === 'not' && n.child) {
      return !match(row, n.child as Record<string, unknown>);
    }
    const field = String(n.field ?? '');
    const nested = (row.values_json as Record<string, unknown> | undefined) ?? {};
    const val = field in row ? row[field] : nested[field];
    const target = n.value;
    if (op === 'eq') return String(val ?? '').toLowerCase() === String(target ?? '').toLowerCase();
    if (op === 'neq') return String(val ?? '').toLowerCase() !== String(target ?? '').toLowerCase();
    if (op === 'gt') return Number(val) > Number(target);
    if (op === 'gte') {
      return typeof target === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(target)
        ? String(val ?? '') >= target
        : Number(val) >= Number(target);
    }
    if (op === 'lt') return Number(val) < Number(target);
    if (op === 'lte') {
      return typeof target === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(target)
        ? String(val ?? '') <= target
        : Number(val) <= Number(target);
    }
    if (op === 'contains') return String(val ?? '').toLowerCase().includes(String(target ?? '').toLowerCase());
    if (op === 'is_null') return val === null || val === undefined || val === '';
    if (op === 'is_not_null') return val !== null && val !== undefined && val !== '';
    return true;
  };
  return rows.filter((r) => match(r, node));
}
