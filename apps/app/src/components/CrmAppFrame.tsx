'use client';

import dynamic from 'next/dynamic';
import NextLink from 'next/link';
import { ConsoleSignIn } from '@/components/ConsoleSignIn';
import { consoleSignInPrompt } from '@/lib/sign-in';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  AppFrame,
  type FrameAccount,
  type FrameActions,
  type FrameAssistant,
  type FrameConsole,
  type FrameNav,
} from '@archwayai/ui/frame';
import type { ArchwayShellLinkProps } from '@archwayai/ui/shell';
import {
  forwardRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  FAVORITES_CHANGED_EVENT,
  readFavorites,
  type FavoriteRecordItem,
} from '@/lib/favorites';
import {
  RECENT_CHATS_CHANGED_EVENT,
  readRecentChats,
  type RecentChatItem,
} from '@/lib/recent-chats';
import {
  hasOpenModalDialog,
  isTypingTarget,
  resolveGoShortcut,
} from '@/lib/power-user';
import {
  REVENUE_AGENT_ASK_EVENT,
  type RevenueAgentAskDetail,
} from '@/lib/revenue-agent-events';
import { NotificationBell } from './NotificationBell';

const CommandBar = dynamic(() => import('./CommandBar').then((m) => m.CommandBar), { ssr: false });
const CreateRecordDialog = dynamic(() => import('./CreateRecordDialog').then((m) => m.CreateRecordDialog), {
  ssr: false,
});
const KeyboardShortcutsDialog = dynamic(
  () => import('./KeyboardShortcutsDialog').then((m) => m.KeyboardShortcutsDialog),
  { ssr: false },
);
const RevenueAgentDrawer = dynamic(() => import('./RevenueAgentDrawer').then((m) => m.RevenueAgentDrawer), {
  ssr: false,
});
const ContextualAskBar = dynamic(() => import('./ContextualAskBar').then((m) => m.ContextualAskBar), {
  ssr: false,
});

const GO_CHORD_TIMEOUT_MS = 1100;

const CHORD_TOAST_HINTS: readonly { key: string; label: string }[] = [
  { key: 'T', label: 'Today' },
  { key: 'P', label: 'Pipeline' },
  { key: 'C', label: 'Companies' },
  { key: 'O', label: 'People' },
  { key: 'D', label: 'Deals' },
  { key: 'I', label: 'Inbox' },
  { key: 'R', label: 'Reports' },
  { key: 'K', label: 'Knowledge' },
  { key: 'S', label: 'Settings' },
  { key: 'G', label: 'Governance' },
];

const FrameLink = forwardRef<HTMLAnchorElement, ArchwayShellLinkProps>(function FrameLink(
  { href, ...rest },
  ref,
) {
  if (/^https?:\/\//i.test(href) || href.startsWith('/api/')) {
    return <a ref={ref} href={href} {...rest} />;
  }
  return <NextLink ref={ref} href={href} {...rest} />;
});

interface CustomObjectLink {
  slug: string;
  pluralName: string;
}

function pageMeta(pathname: string): { title: string; currentId: string } {
  if (pathname.startsWith('/ask')) return { title: 'Ask & Act', currentId: 'ask' };
  if (pathname.startsWith('/pipeline')) return { title: 'Pipeline', currentId: 'pipeline' };
  if (pathname.startsWith('/inbox')) return { title: 'Inbox', currentId: 'inbox' };
  if (pathname.startsWith('/reports')) return { title: 'Reports', currentId: 'reports' };
  if (pathname.startsWith('/directory/company') || pathname.startsWith('/directory/companies')) {
    return { title: 'Companies', currentId: 'companies' };
  }
  if (pathname.startsWith('/directory/person') || pathname.startsWith('/directory/people')) {
    return { title: 'People', currentId: 'people' };
  }
  if (pathname.startsWith('/directory/deal') || pathname.startsWith('/directory/deals')) {
    return { title: 'Deals', currentId: 'deals' };
  }
  if (pathname.startsWith('/directory/lists')) {
    return { title: 'Lists', currentId: 'lists' };
  }
  if (pathname.startsWith('/directory/')) {
    const slug = pathname.split('/')[2] ?? '';
    return { title: 'Directory', currentId: slug ? `custom:${slug}` : 'deals' };
  }
  if (pathname.startsWith('/directory')) return { title: 'Deals', currentId: 'deals' };
  if (pathname.startsWith('/records/company/')) return { title: 'Record 360', currentId: 'companies' };
  if (pathname.startsWith('/records/person/')) return { title: 'Record 360', currentId: 'people' };
  if (pathname.startsWith('/records/deal/')) return { title: 'Record 360', currentId: 'deals' };
  if (pathname.startsWith('/records/')) {
    const slug = pathname.split('/')[2] ?? '';
    return { title: 'Record 360', currentId: slug ? `custom:${slug}` : 'deals' };
  }
  if (pathname.startsWith('/catalog')) return { title: 'Catalog & Settings', currentId: 'settings' };
  if (pathname.startsWith('/governance')) return { title: 'Governance', currentId: 'governance' };
  return { title: 'Today', currentId: 'today' };
}

export function CrmAppFrame({
  pendingDecisions,
  customObjects,
  initialNotifications,
  initialUnreadNotifications,
  dataSource,
  consoleConfigured = false,
  consoleState = 'none',
  signedIn = false,
  accountName,
  children,
}: {
  pendingDecisions: number;
  customObjects: CustomObjectLink[];
  initialNotifications?: NonNullable<Parameters<typeof NotificationBell>[0]>['initialNotifications'];
  initialUnreadNotifications?: number;
  dataSource: 'live' | 'preview';
  consoleConfigured?: boolean;
  consoleState?: FrameConsole | 'unavailable' | 'none';
  signedIn?: boolean;
  accountName?: string;
  children: ReactNode;
}) {
  const pathname = usePathname() || '/today';
  const search = useSearchParams();
  const signIn = consoleSignInPrompt(pathname, search.toString());
  const router = useRouter();
  const signOutRef = useRef<HTMLFormElement>(null);
  const frameHostRef = useRef<HTMLDivElement>(null);
  const [bellPortalHost, setBellPortalHost] = useState<HTMLSpanElement | null>(null);
  const [mode, setMode] = useState<'light' | 'dark'>('light');
  const [cmdOpen, setCmdOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createSlug, setCreateSlug] = useState<string>('person');
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [goChordActive, setGoChordActive] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [quickAskOpen, setQuickAskOpen] = useState(false);
  const supportsQuickAsk = !['/ask', '/inbox', '/catalog', '/governance'].some(prefix => pathname.startsWith(prefix));
  const toggleQuickAsk = useCallback(() => {
    if (!supportsQuickAsk || window.matchMedia('(max-width: 768px)').matches) {
      setAssistantOpen(true);
      return;
    }
    setAssistantOpen(false);
    setQuickAskOpen(open => !open);
  }, [supportsQuickAsk]);
  const [favorites, setFavorites] = useState<FavoriteRecordItem[]>([]);
  const [recentChats, setRecentChats] = useState<RecentChatItem[]>([]);
  useEffect(() => {
    if (assistantOpen) setQuickAskOpen(false);
  }, [assistantOpen]);

  const [pendingAskQuestion, setPendingAskQuestion] = useState<string | null>(null);
  const [askScopeOverride, setAskScopeOverride] = useState<{
    recordObjectSlug?: string;
    recordId?: string;
    recordTitle?: string;
  } | null>(null);
  const goChordRef = useRef(false);
  const goChordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shortcutsOpenRef = useRef(false);
  shortcutsOpenRef.current = shortcutsOpen;

  const defaultCreateSlug = useMemo(() => {
    if (pathname.startsWith('/pipeline') || pathname.startsWith('/directory/deal')) return 'deal';
    if (pathname.startsWith('/directory/company')) return 'company';
    if (pathname.startsWith('/directory/person')) return 'person';
    const customMatch = pathname.match(/^\/directory\/([a-z0-9_]+)$/);
    if (customMatch && customMatch[1] && customMatch[1] !== 'lists') return customMatch[1];
    return 'person';
  }, [pathname]);

  const openCreateDialog = useCallback((slugToCreate: string) => {
    setCreateSlug(slugToCreate);
    setCreateOpen(true);
  }, []);

  const clearGoChord = useCallback(() => {
    if (goChordTimerRef.current) {
      clearTimeout(goChordTimerRef.current);
      goChordTimerRef.current = null;
    }
    goChordRef.current = false;
    setGoChordActive(false);
  }, []);

  const armGoChord = useCallback(() => {
    if (goChordTimerRef.current) {
      clearTimeout(goChordTimerRef.current);
    }
    goChordRef.current = true;
    setGoChordActive(true);
    goChordTimerRef.current = setTimeout(() => {
      goChordTimerRef.current = null;
      goChordRef.current = false;
      setGoChordActive(false);
    }, GO_CHORD_TIMEOUT_MS);
  }, []);

  useEffect(() => {
    const saved = sessionStorage.getItem('archway-crm-mode');
    if (saved === 'light' || saved === 'dark') {
      setMode(saved);
      document.documentElement.dataset.dsMode = saved;
    }
    setFavorites(readFavorites());
    setRecentChats(readRecentChats());
    const onFavs = () => setFavorites(readFavorites());
    const onChats = () => setRecentChats(readRecentChats());
    window.addEventListener(FAVORITES_CHANGED_EVENT, onFavs);
    window.addEventListener(RECENT_CHATS_CHANGED_EVENT, onChats);
    window.addEventListener('storage', onFavs);
    window.addEventListener('storage', onChats);
    return () => {
      window.removeEventListener(FAVORITES_CHANGED_EVENT, onFavs);
      window.removeEventListener(RECENT_CHATS_CHANGED_EVENT, onChats);
      window.removeEventListener('storage', onFavs);
      window.removeEventListener('storage', onChats);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        clearGoChord();
        setShortcutsOpen(false);
        setCmdOpen((open) => !open);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        clearGoChord();
        setAssistantOpen((open) => !open);
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key === '/') {
        e.preventDefault();
        if (!e.repeat) toggleQuickAsk();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      if (isTypingTarget(e.target)) return;

      if (goChordRef.current) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopImmediatePropagation();
          clearGoChord();
          return;
        }
        if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Meta') {
          return;
        }
        if (hasOpenModalDialog()) {
          clearGoChord();
          return;
        }
        const target = resolveGoShortcut(e.key);
        clearGoChord();
        if (target) {
          e.preventDefault();
          e.stopImmediatePropagation();
          router.push(target.href);
          return;
        }
      }

      const isQuestionKey = e.key === '?' || (e.shiftKey && e.key === '/');
      if (isQuestionKey) {
        if (shortcutsOpenRef.current) {
          e.preventDefault();
          setShortcutsOpen(false);
          return;
        }
        if (hasOpenModalDialog()) return;
        e.preventDefault();
        setShortcutsOpen(true);
        return;
      }

      if (hasOpenModalDialog()) return;
      if (e.shiftKey) return;

      const lower = e.key.toLowerCase();
      if (lower === 'g') {
        e.preventDefault();
        armGoChord();
        return;
      }
      if (lower === 'c' && !pathname.startsWith('/directory') && !pathname.startsWith('/pipeline')) {
        e.preventDefault();
        openCreateDialog(defaultCreateSlug);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [toggleQuickAsk, armGoChord, clearGoChord, defaultCreateSlug, openCreateDialog, pathname, router]);

  useEffect(() => {
    const onAskAgent = (e: Event) => {
      const detail = (e as CustomEvent<RevenueAgentAskDetail>).detail;
      if (!detail?.question) return;
      setAskScopeOverride(
        detail.recordObjectSlug
          ? {
              recordObjectSlug: detail.recordObjectSlug,
              recordId: detail.recordId,
              recordTitle: detail.recordTitle,
            }
          : null,
      );
      setPendingAskQuestion(detail.question);
      setAssistantOpen(true);
    };
    window.addEventListener(REVENUE_AGENT_ASK_EVENT, onAskAgent);
    return () => {
      window.removeEventListener(REVENUE_AGENT_ASK_EVENT, onAskAgent);
    };
  }, []);

  useEffect(() => {
    setAskScopeOverride(null);
    setQuickAskOpen(false);
    clearGoChord();
  }, [clearGoChord, pathname]);

  useEffect(() => {
    return () => {
      if (goChordTimerRef.current) {
        clearTimeout(goChordTimerRef.current);
        goChordTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const tools = frameHostRef.current?.querySelector('.aui-frame__tools');
    if (!tools) return;
    const host = document.createElement('span');
    host.className = 'crm-frame-bell-slot';
    const anchor = tools.lastElementChild;
    if (anchor) {
      tools.insertBefore(host, anchor);
    } else {
      tools.appendChild(host);
    }
    setBellPortalHost(host);
    return () => {
      setBellPortalHost(null);
      host.remove();
    };
  }, []);

  const toggleMode = useCallback(() => {
    setMode((cur) => {
      const next = cur === 'light' ? 'dark' : 'light';
      document.documentElement.dataset.dsMode = next;
      sessionStorage.setItem('archway-crm-mode', next);
      return next;
    });
  }, []);

  const meta = pageMeta(pathname);

  const nav: FrameNav = useMemo(
    () => ({
      kind: 'menu',
      currentId: meta.currentId,
      groups: [
        {
          label: 'Workspace',
          items: [
            {
              id: 'today',
              label: 'Today',
              href: '/today',
              icon: 'inbox',
              count: pendingDecisions > 0 ? pendingDecisions : undefined,
            },
            {
              id: 'ask',
              label: 'Ask & Act',
              href: '/ask',
              icon: 'grid',
            },
            {
              id: 'inbox',
              label: 'Inbox',
              href: '/inbox',
              icon: 'mail',
            },
            {
              id: 'pipeline',
              label: 'Pipeline',
              href: '/pipeline',
              icon: 'trend',
            },
          ],
        },
        {
          label: 'Records',
          items: [
            {
              id: 'companies',
              label: 'Companies',
              href: '/directory/company',
              icon: 'building',
            },
            {
              id: 'people',
              label: 'People',
              href: '/directory/person',
              icon: 'people',
            },
            {
              id: 'deals',
              label: 'Deals',
              href: '/directory/deal',
              icon: 'bag',
            },
            {
              id: 'lists',
              label: 'Lists',
              href: '/directory/lists',
              icon: 'star',
            },
            ...customObjects.map((obj) => ({
              id: `custom:${obj.slug}`,
              label: obj.pluralName,
              href: `/directory/${obj.slug}`,
              icon: 'grid' as const,
            })),
          ],
        },
        ...(favorites.length > 0
          ? [
              {
                label: 'Favorites',
                items: favorites.map((fav) => ({
                  id: `fav:${fav.objectSlug}:${fav.id}`,
                  label: fav.title,
                  href: `/records/${encodeURIComponent(fav.objectSlug)}/${encodeURIComponent(fav.id)}`,
                  icon: 'star' as const,
                })),
              },
            ]
          : []),
        ...(recentChats.length > 0
          ? [
              {
                label: 'Recent chats',
                items: recentChats.map((chat) => ({
                  id: `chat:${chat.id}`,
                  label: chat.title,
                  href: `/ask?thread_id=${encodeURIComponent(chat.id)}`,
                  icon: 'grid' as const,
                })),
              },
            ]
          : []),
        {
          label: 'Operations',
          items: [
            {
              id: 'reports',
              label: 'Reports',
              href: '/reports',
              icon: 'chart',
            },
            {
              id: 'knowledge',
              label: 'Knowledge & Skills',
              href: '/catalog?tab=knowledge',
              icon: 'flow',
            },
            {
              id: 'governance',
              label: 'Governance',
              href: '/governance',
              icon: 'check',
            },
          ],
        },
      ],
      settings: {
        id: 'settings',
        label: 'Catalog & Settings',
        href: '/catalog',
        icon: 'gear',
      },
    }),
    [customObjects, favorites, meta.currentId, pendingDecisions, recentChats],
  );

  const hasContextualPageCreate =
    pathname.startsWith('/pipeline') ||
    pathname.startsWith('/directory') ||
    pathname.startsWith('/records/') ||
    pathname.startsWith('/catalog') ||
    pathname.startsWith('/governance');

  const actions: FrameActions = useMemo(
    () =>
      hasContextualPageCreate
        ? {}
        : {
            primary: {
              label: '+ New',
              onSelect: () => openCreateDialog(defaultCreateSlug),
            },
          },
    [defaultCreateSlug, hasContextualPageCreate, openCreateDialog],
  );

  const account: FrameAccount = useMemo(
    () => ({
      name: accountName ?? (dataSource === 'live' ? 'Operator, Live' : 'Operator, Preview'),
      items: [
        {
          label: mode === 'light' ? 'Dark appearance' : 'Light appearance',
          onSelect: toggleMode,
        },
        {
          label: 'Command bar (⌘K)',
          onSelect: () => setCmdOpen(true),
        },
        {
          label: 'Ask Archway (⌘J)',
          onSelect: () => setAssistantOpen(true),
        },
        ...(supportsQuickAsk ? [{ label: 'Quick question (⌘/)', onSelect: toggleQuickAsk }] : []),
        {
          label: 'Keyboard shortcuts (?)',
          onSelect: () => setShortcutsOpen(true),
        },
        ...(consoleConfigured && signedIn
          ? [{ label: 'Sign out', onSelect: () => signOutRef.current?.requestSubmit() }]
          : consoleConfigured
            ? [{ label: 'Sign in with Archway Console', href: signIn.href }]
            : []),
      ],
    }),
    [supportsQuickAsk, toggleQuickAsk, accountName, consoleConfigured, dataSource, mode, signIn.href, signedIn, toggleMode],
  );

  const routeRecordScope = useMemo(() => {
    const match = pathname.match(/^\/records\/([^/]+)\/([^/?#]+)/);
    if (!match) return null;
    return {
      recordObjectSlug: decodeURIComponent(match[1]!),
      recordId: decodeURIComponent(match[2]!),
    };
  }, [pathname]);

  const effectiveScope = askScopeOverride ?? routeRecordScope;

  const handleConsumedPendingQuestion = useCallback(() => {
    setPendingAskQuestion(null);
  }, []);

  const handleExecutedAgentAction = useCallback(() => {
    router.refresh();
  }, [router]);

  const assistant: FrameAssistant = useMemo(
    () => ({
      name: 'Ask Archway',
      context: `Viewing ${meta.title}${pendingDecisions > 0 ? `, ${pendingDecisions} pending` : ''} (⌘J)`,
      open: assistantOpen,
      onOpenChange: setAssistantOpen,
      content: assistantOpen ? (
        <RevenueAgentDrawer
          pathname={pathname}
          recordObjectSlug={effectiveScope?.recordObjectSlug ?? null}
          recordId={effectiveScope?.recordId ?? null}
          recordTitle={askScopeOverride?.recordTitle ?? null}
          pendingQuestion={pendingAskQuestion}
          onConsumedPendingQuestion={handleConsumedPendingQuestion}
          onExecutedAction={handleExecutedAgentAction}
        />
      ) : null,
    }),
    [
      askScopeOverride?.recordTitle,
      assistantOpen,
      effectiveScope?.recordId,
      effectiveScope?.recordObjectSlug,
      handleConsumedPendingQuestion,
      handleExecutedAgentAction,
      meta.title,
      pathname,
      pendingAskQuestion,
      pendingDecisions,
    ],
  );

  // A failed switch can leave a previous session in place. Still explain the failure.
  if (consoleConfigured && signIn.message) return <ConsoleSignIn />;

  return (
    <div ref={frameHostRef} style={{ display: 'contents' }}>
      <AppFrame
        appSlug="crm"
        appName="CRM"
        console={consoleState}
        nav={nav}
        title={meta.title}
        actions={actions}
        search={{
          label: 'Jump or filter...',
          shortcut: '⌘K',
          onOpen: () => setCmdOpen(true),
        }}
        approvals={pendingDecisions > 0 ? { href: '/today', count: pendingDecisions } : undefined}
        assistant={assistant}
        account={account}
        LinkComponent={FrameLink}
      >
        <div className="crm-frame-body">
          {children}
          {supportsQuickAsk && !assistantOpen && (
              <ContextualAskBar
                expanded={quickAskOpen}
                setExpanded={setQuickAskOpen}
                pathname={pathname}
                recordObjectSlug={effectiveScope?.recordObjectSlug ?? null}
                recordId={effectiveScope?.recordId ?? null}
                onExecutedAction={handleExecutedAgentAction}
              />
            )}
        </div>
      </AppFrame>

      {bellPortalHost &&
        createPortal(
          <NotificationBell
            dataSource={dataSource}
            initialNotifications={initialNotifications}
            initialUnreadCount={initialUnreadNotifications}
          />,
          bellPortalHost,
        )}

      {consoleConfigured && signedIn && (
        <form ref={signOutRef} method="post" action="/api/auth/sign-out" style={{ display: 'none' }} aria-hidden="true" />
      )}

      {goChordActive ? (
        <div className="crm-chord-toast" role="status" aria-live="polite">
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.375rem',
              color: 'var(--ds-foreground)',
              fontWeight: 500,
            }}
          >
            <span className="crm-kbd">G</span> <span>Go to:</span>
          </span>
          {CHORD_TOAST_HINTS.map((hint) => (
            <span key={hint.key} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
              <span className="crm-kbd">{hint.key}</span>
              <span>{hint.label}</span>
            </span>
          ))}
        </div>
      ) : null}

      {cmdOpen ? (
        <CommandBar
          open={cmdOpen}
          onClose={() => setCmdOpen(false)}
          customObjects={customObjects}
          onCreate={(slug) => openCreateDialog(slug)}
          onOpenShortcuts={() => setShortcutsOpen(true)}
        />
      ) : null}

      {shortcutsOpen ? (
        <KeyboardShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      ) : null}

      {createOpen ? (
        <CreateRecordDialog
          open={createOpen}
          initialObjectSlug={createSlug}
          defaultOpenRecord={true}
          onClose={() => setCreateOpen(false)}
        />
      ) : null}
    </div>
  );
}
