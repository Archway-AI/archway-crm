export interface ColumnLayoutState {
  order: string[];
  widths: Record<string, number>;
  hidden: string[];
}

export interface SavedViewColumnItem {
  key: string;
  label?: string;
  visible?: boolean;
  width?: number;
  pinned?: boolean;
}

export interface SavedViewColumnsConfig {
  columns: SavedViewColumnItem[];
}

export interface GoShortcutDef {
  key: string;
  label: string;
  href: string;
}

const COL_LAYOUT_PREFIX = 'archway_crm_col_layout_v1:';
const WIDGET_ORDER_PREFIX = 'archway_crm_widget_order_v1:';

export const MIN_COL_WIDTH = 96;
export const MAX_COL_WIDTH = 520;

export const GO_SHORTCUTS: readonly GoShortcutDef[] = [
  { key: 't', label: 'Today', href: '/today' },
  { key: 'a', label: 'Assistant', href: '/ask' },
  { key: 'i', label: 'Inbox', href: '/inbox' },
  { key: 'p', label: 'Pipeline', href: '/pipeline' },
  { key: 'c', label: 'Companies', href: '/directory/company' },
  { key: 'o', label: 'People', href: '/directory/person' },
  { key: 'd', label: 'Deals', href: '/directory/deal' },
  { key: 'l', label: 'Lists', href: '/directory/lists' },
  { key: 'r', label: 'Reports', href: '/reports' },
  { key: 'k', label: 'Playbooks', href: '/catalog?tab=knowledge' },
  { key: 's', label: 'CRM settings', href: '/catalog' },
  { key: 'g', label: 'Agents', href: '/governance' },
];

export function resolveGoShortcut(key: string): GoShortcutDef | null {
  const norm = key.trim().toLowerCase();
  if (!norm) return null;
  return GO_SHORTCUTS.find((s) => s.key === norm) ?? null;
}

export function clampColumnWidth(width: number): number {
  if (!Number.isFinite(width)) return MIN_COL_WIDTH;
  return Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, Math.round(width)));
}

export function reorderKeys(keys: readonly string[], fromKey: string, toKey: string): string[] {
  if (fromKey === toKey) return [...keys];
  const fromIdx = keys.indexOf(fromKey);
  const toIdx = keys.indexOf(toKey);
  if (fromIdx < 0 || toIdx < 0) return [...keys];
  const next = [...keys];
  const [moved] = next.splice(fromIdx, 1);
  if (moved === undefined) return [...keys];
  next.splice(toIdx, 0, moved);
  return next;
}

export function applyColumnOrder<T extends { key: string; locked?: boolean }>(
  columns: readonly T[],
  savedOrder: readonly string[],
): T[] {
  if (columns.length <= 1) return [...columns];
  const locked = columns.filter((c) => c.locked);
  const movable = columns.filter((c) => !c.locked);
  if (savedOrder.length === 0) return [...locked, ...movable];
  const rank = new Map<string, number>();
  savedOrder.forEach((k, idx) => {
    if (!rank.has(k)) rank.set(k, idx);
  });
  const orderedMovable = [...movable].sort((a, b) => {
    const ra = rank.get(a.key);
    const rb = rank.get(b.key);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
  return [...locked, ...orderedMovable];
}

export function readColumnLayout(objectSlug: string): ColumnLayoutState | null {
  if (typeof window === 'undefined' || !objectSlug) return null;
  try {
    const raw = window.localStorage.getItem(`${COL_LAYOUT_PREFIX}${objectSlug}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ColumnLayoutState> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const order = Array.isArray(parsed.order) ? parsed.order.filter((x): x is string => typeof x === 'string') : [];
    const hidden = Array.isArray(parsed.hidden) ? parsed.hidden.filter((x): x is string => typeof x === 'string') : [];
    const widths: Record<string, number> = {};
    if (parsed.widths && typeof parsed.widths === 'object') {
      for (const [k, v] of Object.entries(parsed.widths)) {
        if (typeof v === 'number' && Number.isFinite(v)) widths[k] = clampColumnWidth(v);
      }
    }
    return { order, widths, hidden };
  } catch {
    return null;
  }
}

export function writeColumnLayout(objectSlug: string, layout: ColumnLayoutState | null): void {
  if (typeof window === 'undefined' || !objectSlug) return;
  try {
    const storageKey = `${COL_LAYOUT_PREFIX}${objectSlug}`;
    if (!layout) {
      window.localStorage.removeItem(storageKey);
    } else {
      window.localStorage.setItem(storageKey, JSON.stringify(layout));
    }
  } catch {
    // Ignore storage quota or private mode errors.
  }
}

export function applyWidgetOrder<T extends { slug: string }>(
  widgets: readonly T[],
  savedOrder: readonly string[],
): T[] {
  if (widgets.length <= 1 || savedOrder.length === 0) return [...widgets];
  const rank = new Map<string, number>();
  savedOrder.forEach((slug, idx) => {
    if (!rank.has(slug)) rank.set(slug, idx);
  });
  return [...widgets].sort((a, b) => {
    const ra = rank.get(a.slug);
    const rb = rank.get(b.slug);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

export function readWidgetOrder(dashboardSlug: string): string[] {
  if (typeof window === 'undefined' || !dashboardSlug) return [];
  try {
    const raw = window.localStorage.getItem(`${WIDGET_ORDER_PREFIX}${dashboardSlug}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function writeWidgetOrder(dashboardSlug: string, slugs: readonly string[] | null): void {
  if (typeof window === 'undefined' || !dashboardSlug) return;
  try {
    const key = `${WIDGET_ORDER_PREFIX}${dashboardSlug}`;
    if (!slugs || slugs.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify([...slugs]));
    }
  } catch {
    // Ignore storage errors.
  }
}

export interface PrimarySubmitKeydownLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean };
}

export function isPrimarySubmitKeydown(event: PrimarySubmitKeydownLike): boolean {
  if (event.repeat) return false;
  if (event.isComposing || event.nativeEvent?.isComposing) return false;
  if (event.altKey || event.shiftKey) return false;
  if (!event.metaKey && !event.ctrlKey) return false;
  return event.key === 'Enter';
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean; closest?: (sel: string) => unknown };
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  if (typeof el.closest === 'function') {
    if (el.closest('[contenteditable="true"], [role="combobox"][aria-expanded="true"], [role="listbox"]')) {
      return true;
    }
  }
  return false;
}

const DIRECTORY_INTERACTIVE_TARGET_SELECTOR =
  'a, button, [role="button"], [role="combobox"], [role="menuitem"]';

export function shouldIgnoreDirectoryShortcutTarget(target: EventTarget | null): boolean {
  if (isTypingTarget(target)) return true;
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'A' || tag === 'BUTTON') return true;
  if (typeof el.getAttribute === 'function') {
    const role = (el.getAttribute('role') ?? '').toLowerCase();
    if (role === 'button' || role === 'combobox' || role === 'menuitem') return true;
  }
  if (typeof el.closest === 'function') {
    if (el.closest(DIRECTORY_INTERACTIVE_TARGET_SELECTOR)) return true;
  }
  return false;
}

export function hasOpenModalDialog(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector(
      '[role="dialog"][aria-modal="true"], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
    ),
  );
}

export function buildViewColumnsPayload<T extends { key: string; label: string; locked?: boolean }>(
  rawColumns: readonly T[],
  layout: ColumnLayoutState,
  pinnedCols: readonly string[] = [],
): SavedViewColumnsConfig {
  const ordered = applyColumnOrder(rawColumns, layout.order);
  const pinnedSet = new Set(pinnedCols);
  return {
    columns: ordered.map((c) => {
      const width = layout.widths[c.key];
      return {
        key: c.key,
        label: c.label,
        visible: Boolean(c.locked || !layout.hidden.includes(c.key)),
        ...(typeof width === 'number' && Number.isFinite(width) ? { width: clampColumnWidth(width) } : {}),
        pinned: Boolean(c.locked || pinnedSet.has(c.key)),
      };
    }),
  };
}

export function extractSavedViewColumnLayout<T extends { key: string; locked?: boolean }>(
  columnsConfig: SavedViewColumnsConfig | null | undefined,
  rawColumns: readonly T[],
): ColumnLayoutState | null {
  const items = columnsConfig?.columns;
  if (!Array.isArray(items) || items.length === 0) return null;
  const knownKeys = new Set(rawColumns.map((c) => c.key));
  const lockedKeys = new Set(rawColumns.filter((c) => c.locked).map((c) => c.key));
  const order: string[] = [];
  const hidden: string[] = [];
  const widths: Record<string, number> = {};
  const seen = new Set<string>();

  for (const item of items) {
    if (!item || typeof item.key !== 'string' || !knownKeys.has(item.key) || seen.has(item.key)) {
      continue;
    }
    seen.add(item.key);
    if (!lockedKeys.has(item.key)) {
      order.push(item.key);
      if (item.visible === false) {
        hidden.push(item.key);
      }
    }
    if (typeof item.width === 'number' && Number.isFinite(item.width)) {
      widths[item.key] = clampColumnWidth(item.width);
    }
  }

  return { order, widths, hidden };
}

export function hasServerWidgetOrder(widgets: ReadonlyArray<{ display_order?: number | null }>): boolean {
  return widgets.some((w) => typeof w.display_order === 'number' && w.display_order > 0);
}
