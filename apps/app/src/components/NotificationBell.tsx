'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { Bell, RefreshCw } from 'lucide-react';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';
import { stableInitialJsonKey } from '@/lib/hydration-key';
import { subscribeCrmStream } from '@/lib/use-crm-stream';

interface NotificationItem {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  href: string | null;
  read_at: string | null;
  created_at: string;
}

const KIND_PILLS: Record<string, { label: string; tone: string }> = {
  deal_room_question: { label: 'Deal Room Q&A', tone: 'crm-pill-warn' },
  quote_signed: { label: 'Quote Signed', tone: 'crm-pill-ok' },
  mention: { label: 'Mention', tone: 'crm-pill-brand' },
  buyer_reply: { label: 'Buyer Reply', tone: 'crm-pill-agent' },
  transcript_review: { label: 'Transcript', tone: '' },
  booking_created: { label: 'Booking', tone: 'crm-pill-ok' },
  autopilot_queued: { label: 'Autopilot', tone: 'crm-pill-agent' },
};

const POLL_MS = 60_000;
const STREAM_DEBOUNCE_MS = 400;

const NOTIFYING_EVENTS: ReadonlySet<unknown> = new Set([
  'crm_notification_created',
  'crm_deal_room_comment_posted',
  'crm_deal_won',
  'crm_booking_created',
  'crm_activity_logged',
]);
const EDGE_PX = 12;

export function formatNotificationBadge(count: number): string {
  if (!(count > 0)) return '';
  return count > 9 ? '9+' : String(Math.floor(count));
}

/** The stream sends every CRM event as an SSE `crm` frame, with the event's own name inside the JSON. */
export function isNotifyingStreamFrame(data: unknown): boolean {
  try {
    const event = JSON.parse(String(data)) as { event_name?: unknown } | null;
    return NOTIFYING_EVENTS.has(event?.event_name);
  } catch {
    return false;
  }
}

export function NotificationBell({
  dataSource = 'live',
  initialNotifications,
  initialUnreadCount,
}: {
  dataSource?: 'live' | 'preview';
  initialNotifications?: NotificationItem[];
  initialUnreadCount?: number;
}) {
  const hasInitial = Array.isArray(initialNotifications);
  const initialKey = hasInitial
    ? stableInitialJsonKey('notifications', {
        notifications: initialNotifications,
        unread: initialUnreadCount ?? null,
      })
    : null;
  const [items, setItems] = useState<NotificationItem[] | null>(() => (hasInitial ? initialNotifications : null));
  const [unread, setUnread] = useState(() =>
    typeof initialUnreadCount === 'number'
      ? initialUnreadCount
      : hasInitial
        ? initialNotifications.filter((n) => !n.read_at).length
        : 0,
  );
  const [failure, setFailure] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; right: number }>({ top: 0, right: EDGE_PX });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef<AbortController | null>(null);
  const initialRef = useRef({ notifications: initialNotifications, unreadCount: initialUnreadCount });
  initialRef.current = { notifications: initialNotifications, unreadCount: initialUnreadCount };
  const appliedInitialKey = useRef<string | null>(initialKey);
  const titleId = useId();

  const load = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    try {
      const res = await fetch('/api/crm/notifications?limit=20', { signal: controller.signal });
      const json = (await res.json()) as { ok?: boolean; notifications?: NotificationItem[]; unread_count?: number };
      if (!res.ok || !json.ok || !Array.isArray(json.notifications)) throw new Error('Notifications unavailable');
      if (controller.signal.aborted) return;
      setItems(json.notifications);
      setUnread(json.unread_count ?? 0);
      setFailure(null);
    } catch {
      if (!controller.signal.aborted) setFailure('Could not load notifications.');
    }
  }, []);

  useEffect(() => {
    if (initialKey !== null) {
      if (appliedInitialKey.current !== initialKey && Array.isArray(initialRef.current.notifications)) {
        appliedInitialKey.current = initialKey;
        const nextItems = initialRef.current.notifications;
        setItems(nextItems);
        setUnread(
          typeof initialRef.current.unreadCount === 'number'
            ? initialRef.current.unreadCount
            : nextItems.filter((n) => !n.read_at).length,
        );
      }
      return;
    }
    appliedInitialKey.current = null;
    void load();
  }, [load, initialKey]);

  useEffect(() => {
    const timer =
      dataSource === 'live' ? setInterval(() => document.visibilityState === 'visible' && void load(), POLL_MS) : undefined;
    return () => {
      clearInterval(timer);
      requestRef.current?.abort();
    };
  }, [dataSource, load]);

  useEffect(() => {
    if (dataSource !== 'live') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeCrmStream({
      onRawFrame: (rawData) => {
        if (!isNotifyingStreamFrame(rawData)) return;
        clearTimeout(timer);
        timer = setTimeout(() => void load(), STREAM_DEBOUNCE_MS);
      },
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [dataSource, load]);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) buttonRef.current?.focus();
  }, []);

  // The panel is portaled to <body> with fixed coordinates, so a clipping or blurred header cannot
  // cut it off, and it stays on screen wherever the bell sits.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const button = buttonRef.current?.getBoundingClientRect();
      const panel = panelRef.current?.getBoundingClientRect();
      if (!button || !panel) return;
      const viewport = document.documentElement.clientWidth;
      const furthestRight = viewport - panel.width - EDGE_PX;
      setPosition({
        top: button.bottom + 8,
        right: Math.max(EDGE_PX, Math.min(viewport - button.right, furthestRight)),
      });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(true);
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!panelRef.current?.contains(target) && !buttonRef.current?.contains(target)) close(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open, close]);

  const markRead = async (target: { ids: string[] } | { all: true }) => {
    // A poll already in flight would bring the old unread state back.
    requestRef.current?.abort();
    const readAt = new Date().toISOString();
    const ids = 'ids' in target ? target.ids : null;
    setItems((prev) => prev?.map((n) => (!n.read_at && (!ids || ids.includes(n.id)) ? { ...n, read_at: readAt } : n)) ?? prev);
    setUnread((count) => (ids ? Math.max(0, count - ids.length) : 0));
    const res = await fetch('/api/crm/notifications/read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(target),
      keepalive: true,
    }).catch(() => null);
    // Reloading on failure puts the true unread state back.
    if (!res?.ok || dataSource === 'live') await load();
    if (!res?.ok) setFailure('Could not mark notifications as read.');
  };

  const badge = formatNotificationBadge(unread);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="crm-btn crm-btn-ghost crm-bell-btn"
        aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (!open) void load();
          setOpen(!open);
        }}
      >
        <Bell size={16} aria-hidden="true" />
        {badge && (
          <span className="crm-num crm-bell-badge" aria-hidden="true">
            {badge}
          </span>
        )}
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-labelledby={titleId}
            tabIndex={-1}
            style={{
              position: 'fixed',
              ...position,
              zIndex: 60,
              boxSizing: 'border-box',
              width: '22rem',
              maxWidth: 'min(22rem, calc(100vw - 1.5rem))',
              maxHeight: `calc(100dvh - ${position.top + EDGE_PX}px)`,
              overflowY: 'auto',
              border: '1px solid var(--crm-line-control)',
              borderRadius: 'var(--ds-radius-lg)',
              backgroundColor: 'var(--ds-card)',
              color: 'var(--ds-foreground)',
              boxShadow: 'var(--ds-shadow-float)',
              outline: 'none',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.5rem',
                minHeight: '3rem',
                padding: '0.5rem 0.875rem',
              }}
            >
              <h2 id={titleId} style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>
                Notifications
              </h2>
              {unread > 0 && (
                <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => void markRead({ all: true })}>
                  Mark all read
                </button>
              )}
            </div>

            {failure && (
              <div className="crm-subtle-banner" role="alert" style={{ margin: '0 0.875rem 0.75rem' }}>
                <span>{failure}</span>
                <button type="button" className="crm-btn crm-btn-sm" onClick={() => void load()}>
                  <RefreshCw size={11} /> Retry
                </button>
              </div>
            )}
            {!items && !failure && (
              <p className="crm-muted" style={{ margin: 0, padding: '0 0.875rem 0.875rem' }}>
                Loading notifications...
              </p>
            )}
            {items?.length === 0 && (
              <p className="crm-muted" style={{ margin: 0, padding: '0 0.875rem 0.875rem' }}>
                No notifications yet. Buyer replies, signatures, and @mentions appear here.
              </p>
            )}

            <ul style={{ margin: 0, padding: 0, listStyle: 'none' }}>
              {items?.map((item) => (
                <li key={item.id} style={{ borderTop: '1px solid var(--ds-line)' }}>
                  <NotificationEntry
                    item={item}
                    onSelect={() => {
                      if (!item.read_at) void markRead({ ids: [item.id] });
                      if (item.href) close(false);
                    }}
                  />
                </li>
              ))}
            </ul>
          </div>,
          document.body,
        )}
    </>
  );
}

const ENTRY_STYLE: CSSProperties = {
  display: 'grid',
  gap: '0.25rem',
  boxSizing: 'border-box',
  width: '100%',
  padding: '0.625rem 0.875rem',
  border: 0,
  color: 'inherit',
  font: 'inherit',
  textAlign: 'left',
  textDecoration: 'none',
  cursor: 'pointer',
};

function NotificationEntry({ item, onSelect }: { item: NotificationItem; onSelect: () => void }) {
  const pill = KIND_PILLS[item.kind] ?? { label: formatHumanLabel(item.kind), tone: '' };
  const style = { ...ENTRY_STYLE, backgroundColor: item.read_at ? 'transparent' : 'var(--ds-subtle)' };
  const content = (
    <>
      <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
        <span className={`crm-pill ${pill.tone}`}>
          {!item.read_at && <span className="crm-pill-dot" role="img" aria-label="Unread" />}
          {pill.label}
        </span>
        <span className="crm-dim crm-mono" style={{ marginLeft: 'auto', whiteSpace: 'nowrap' }}>
          {formatRelativeTime(item.created_at)}
        </span>
      </span>
      <span style={{ fontSize: '0.8125rem', fontWeight: item.read_at ? 400 : 600, overflowWrap: 'anywhere' }}>
        {item.title}
      </span>
      {item.body && (
        <span
          className="crm-muted"
          style={{
            display: '-webkit-box',
            WebkitBoxOrient: 'vertical',
            WebkitLineClamp: 2,
            overflow: 'hidden',
            fontSize: '0.75rem',
            overflowWrap: 'anywhere',
          }}
        >
          {item.body}
        </span>
      )}
    </>
  );
  return item.href ? (
    <Link href={item.href} style={style} onClick={onSelect}>
      {content}
    </Link>
  ) : (
    <button type="button" style={style} onClick={onSelect}>
      {content}
    </button>
  );
}
