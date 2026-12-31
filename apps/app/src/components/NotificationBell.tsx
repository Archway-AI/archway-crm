'use client';

import { Notice } from './Notice';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { Bell, Calendar, Check, FileText, Mail, RefreshCw, Users } from 'lucide-react';
import { Button, DataTable } from '@archwayai/ui/ui';
import { formatRelativeTime } from '@/lib/format';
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

const NOTICE_KINDS = {
  deal_room_question: { label: 'Buyer room question', icon: Mail },
  quote_signed: { label: 'Quote signed', icon: Check },
  mention: { label: 'Mention', icon: Users },
  buyer_reply: { label: 'Buyer reply', icon: Mail },
  transcript_review: { label: 'Transcript', icon: FileText },
  booking_created: { label: 'Booking', icon: Calendar },
  autopilot_queued: { label: 'Draft ready', icon: FileText },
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
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [marking, setMarking] = useState(false);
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
      if (!res.ok || !json.ok || !Number.isInteger(json.unread_count) || !Array.isArray(json.notifications)) throw new Error('Notifications unavailable');
      if (controller.signal.aborted) return;
      setItems(json.notifications);
      setUnread(json.unread_count ?? 0);
      setFailure(null);
    } catch {
      if (!controller.signal.aborted) {
        setFailure('Notices are not available');
        if (document.getElementById('crm-today-notice-failure')) setOpen(false);
      }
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
    if (marking) return;
    setMarking(true);
    // A poll already in flight would bring the old unread state back.
    requestRef.current?.abort();
    const readAt = new Date().toISOString();
    const ids = 'ids' in target ? target.ids : null;
    const res = await fetch('/api/crm/notifications/read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(target),
      keepalive: true,
    }).catch(() => null);
    if (res?.ok) {
      setItems((prev) => prev?.map((n) => (!n.read_at && (!ids || ids.includes(n.id)) ? { ...n, read_at: readAt } : n)) ?? prev);
      if (dataSource === 'live') await load();
      else setUnread(count => ids ? Math.max(0, count - ids.length) : 0);
    } else {
      setFailure('Could not mark notifications as read.');
    }
    setMarking(false);
  };

  useEffect(() => {
    const showNotices = () => {
      if (location.hash === '#notices') {
        setOpen(true);
        void load();
        history.replaceState(history.state, '', location.pathname + location.search);
      }
    };
    showNotices();
    window.addEventListener('hashchange', showNotices);
    return () => window.removeEventListener('hashchange', showNotices);
  }, [load]);

  const badge = failure ? null : formatNotificationBadge(unread);
  const selected = selectedId ? items?.find(item => item.id === selectedId) : items?.[0];
  const failureTarget = failure === 'Notices are not available' ? document.getElementById('crm-today-notice-failure') : null;

  return (
    <>
      {!failureTarget && <Button
        id="notices"
        ref={buttonRef}
        type="button"
        variant="secondary"
        aria-label={!failure && unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (!open) void load();
          setOpen(!open);
        }}
      >
        <Bell size={16} aria-hidden="true" />
        {badge && (
          <span className="crm-num" aria-hidden="true">
            {badge}
          </span>
        )}
      </Button>}

      {failureTarget && createPortal(
        <Notice error title="Notices could not load." action={<Button variant="secondary" size="sm" onClick={() => void load()}>Try again</Button>}>
          You can still review tasks and decisions.
        </Notice>, failureTarget,
      )}
      {failure && !failureTarget && !open && <Button variant="secondary" size="sm" onClick={() => void load()}>
        Notices could not load · Try again
      </Button>}
      {open && !failureTarget &&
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
              width: '25rem',
              maxWidth: 'calc(100vw - 1.5rem)',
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
              <h2 id={titleId} style={{ margin: 0, fontSize: '0.875rem', fontWeight: 500 }}>
                Notifications
              </h2>
              {!failure && unread > 0 && (
                <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" style={{color:"var(--ds-muted)"}} disabled={marking} onClick={() => void markRead({ all: true })}>
                  Mark all read
                </button>
              )}
            </div>

            {failure && !failureTarget && (
              <div className="crm-subtle-banner" role="alert" style={{ margin: '0 0.875rem 0.75rem' }}>
                <span>{failure}</span>
                <button type="button" className="crm-btn crm-btn-sm" onClick={() => void load()}>
                  <RefreshCw size={11} /> Try again
                </button>
              </div>
            )}
            {!items && !failure && <DataTable<never> label="Notifications" rows={[]} columns={[]} rowId={() => ''} state="loading"/>}
            {!failure && items?.length === 0 && (
              <p className="crm-muted" style={{ margin: 0, padding: '0 0.875rem 0.875rem' }}>
                No notifications yet. Buyer replies, signatures, and @mentions appear here.
              </p>
            )}

            <ul style={{ margin: 0, padding: 0, listStyle: 'none' }}>
              {items?.map((item) => (
                <li key={item.id} style={{ borderTop: '1px solid var(--ds-line)' }}>
                  <NotificationEntry
                    item={item}
                    selected={selected?.id === item.id}
                    onSelect={() => setSelectedId(item.id)}
                  />
                </li>
              ))}
            </ul>
            {selected && <div className="crm-notice-footer">
              <Button variant="ghost" size="sm" disabled={marking || !!selected.read_at}
                onClick={() => void markRead({ids:[selected.id]})}>Mark selected read</Button>
              {selected.href && <Link className="crm-btn crm-btn-ghost crm-btn-sm" href={selected.href} style={{color:"var(--ds-muted)"}} onClick={() => {
                if (!selected.read_at) void markRead({ids:[selected.id]});
                close(false);
              }}>Open notice</Link>}
            </div>}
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

function NotificationEntry({ item, selected, onSelect }: { item: NotificationItem; selected: boolean; onSelect: () => void }) {
  const kind = Object.entries(NOTICE_KINDS).find(([key]) => key === item.kind)?.[1];
  const Icon = kind?.icon ?? Bell;
  return (
    <button type="button" className="crm-notice-entry" style={{
      ...ENTRY_STYLE, backgroundColor: selected ? 'var(--ds-subtle)' : 'transparent',
    }} aria-pressed={selected} onClick={onSelect}>
      <span className="crm-notice-icon" title={kind?.label ?? 'Notice'}><Icon size={15} aria-hidden="true"/></span>
      <span className="crm-notice-copy">
        <span style={{ fontWeight: item.read_at ? 400 : 500 }}>{item.title}</span>
        {item.body && <span className="crm-muted">{item.body}</span>}
      </span>
      <span className="crm-notice-time">
        <time className="crm-dim" dateTime={item.created_at}>{formatRelativeTime(item.created_at)}</time>
        {!item.read_at && <span className="crm-notice-unread" role="img" aria-label="Unread"/>}
      </span>
    </button>
  );
}
