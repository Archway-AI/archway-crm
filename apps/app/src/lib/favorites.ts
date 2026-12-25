export interface FavoriteRecordItem {
  objectSlug: string;
  id: string;
  title: string;
  subtitle?: string;
}

const STORAGE_KEY = 'archway_crm_favorites_v1';
export const FAVORITES_CHANGED_EVENT = 'archway-crm-favorites-changed';
const MAX_FAVORITES = 8;

export function favoriteKey(objectSlug: string, id: string): string {
  return `${objectSlug}:${id}`;
}

export function readFavorites(): FavoriteRecordItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (x): x is FavoriteRecordItem =>
          Boolean(x && typeof x === 'object' && typeof (x as FavoriteRecordItem).objectSlug === 'string' && typeof (x as FavoriteRecordItem).id === 'string' && typeof (x as FavoriteRecordItem).title === 'string'),
      )
      .slice(0, MAX_FAVORITES);
  } catch {
    return [];
  }
}

export function isFavoriteRecord(objectSlug: string, id: string): boolean {
  const key = favoriteKey(objectSlug, id);
  return readFavorites().some((item) => favoriteKey(item.objectSlug, item.id) === key);
}

export function toggleFavoriteRecord(item: FavoriteRecordItem): { pinned: boolean; items: FavoriteRecordItem[] } {
  const current = readFavorites();
  const key = favoriteKey(item.objectSlug, item.id);
  const exists = current.some((x) => favoriteKey(x.objectSlug, x.id) === key);
  const next = exists
    ? current.filter((x) => favoriteKey(x.objectSlug, x.id) !== key)
    : [{ objectSlug: item.objectSlug, id: item.id, title: item.title.trim() || 'Untitled record', subtitle: item.subtitle }, ...current].slice(0, MAX_FAVORITES);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota / private mode failures.
    }
    window.dispatchEvent(new CustomEvent(FAVORITES_CHANGED_EVENT, { detail: next }));
  }
  return { pinned: !exists, items: next };
}
