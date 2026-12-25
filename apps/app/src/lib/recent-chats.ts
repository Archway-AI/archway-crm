export interface RecentChatItem {
  id: string;
  title: string;
}

const STORAGE_KEY = 'archway_crm_recent_chats_v1';
export const RECENT_CHATS_CHANGED_EVENT = 'archway-crm-recent-chats-changed';
const MAX_RECENT_CHATS = 4;

export function readRecentChats(): RecentChatItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (x): x is RecentChatItem =>
          Boolean(x && typeof x === 'object' && typeof (x as RecentChatItem).id === 'string' && typeof (x as RecentChatItem).title === 'string'),
      )
      .slice(0, MAX_RECENT_CHATS);
  } catch {
    return [];
  }
}

export function recordRecentChat(item: RecentChatItem): RecentChatItem[] {
  const id = item.id.trim();
  const title = item.title.trim();
  if (!id || !title) return readRecentChats();
  const current = readRecentChats().filter((x) => x.id !== id);
  const next = [{ id, title: title.slice(0, 64) }, ...current].slice(0, MAX_RECENT_CHATS);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage failures.
    }
    window.dispatchEvent(new CustomEvent(RECENT_CHATS_CHANGED_EVENT, { detail: next }));
  }
  return next;
}
