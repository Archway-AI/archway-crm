'use client';

import dynamic from 'next/dynamic';
import { CrmSignIn } from './CrmSignIn';
import { consoleSignInPrompt } from '@/lib/sign-in';
import NextLink from 'next/link';
import { useConfirmationKey } from './SettingsReview';
import { settingsNav } from './Settings';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  AppFrame,
  type FrameAccount,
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
import { DollarSign, Eye } from 'lucide-react';
import { RememberRecord, TitleTools } from './TitleTools';
import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@archwayai/ui/ui';
import { draftLinkEvent, mayLeaveDraft, type DraftLinkRequest } from '@/lib/draft-navigation';
import { crmSearch } from './crm-search';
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
import { shouldToggleShortcutsModalOnKeydown } from './KeyboardShortcutsModal';

const CreateRecordDialog = dynamic(() => import('./CreateRecordDialog').then((m) => m.CreateRecordDialog), {
  ssr: false,
});
const KeyboardShortcutsModal = dynamic(
  () => import('./KeyboardShortcutsModal').then((m) => m.KeyboardShortcutsModal),
  { ssr: false },
);
const RevenueAgentDrawer = dynamic(() => import('./RevenueAgentDrawer').then((m) => m.RevenueAgentDrawer), {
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
  { key: 'G', label: 'Agents' },
];

const FrameLink = forwardRef<HTMLAnchorElement, ArchwayShellLinkProps>(function FrameLink(
  { href, ...rest },
  ref,
) {
  if (/^https?:\/\//i.test(href) || href.startsWith('/api/')) {
    return <a ref={ref} href={href} {...rest} />;
  }
  if (href === '/directory/deal' && rest.className?.includes('aui-frame__item')) {
    return <NextLink ref={ref} href={href} {...rest}><DollarSign size={16} aria-hidden/>{rest.children}</NextLink>;
  }
  return <NextLink ref={ref} href={href} {...rest} />;
});

interface CustomObjectLink {
  slug: string;
  pluralName: string;
}

function pageMeta(pathname: string): { title: string; currentId: string } {
  if (pathname.startsWith('/ask')) return { title: 'Assistant', currentId: 'ask' };
  if (pathname === '/pipeline/stages') return { title: 'Edit stages', currentId: 'pipeline' };
  if (pathname.startsWith('/pipeline')) return { title: 'Pipeline', currentId: 'pipeline' };
  if (pathname.startsWith('/inbox')) return { title: 'Inbox', currentId: 'inbox' };
  if (pathname.startsWith('/subscriptions')) return { title: 'Subscriptions', currentId: 'subscriptions' };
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
  if (pathname.startsWith('/records/company/')) return { title: 'Record', currentId: 'companies' };
  if (pathname.startsWith('/records/person/')) return { title: 'Record', currentId: 'people' };
  if (pathname.startsWith('/records/deal/')) return { title: 'Record', currentId: 'deals' };
  if (pathname.startsWith('/records/')) {
    const slug = pathname.split('/')[2] ?? '';
    return { title: 'Record', currentId: slug ? `custom:${slug}` : 'deals' };
  }
  if (pathname.startsWith('/catalog')) return { title: 'CRM settings', currentId: 'settings' };
  if (pathname.startsWith('/governance')) return { title: 'Agents', currentId: 'governance' };
  return { title: 'Today', currentId: 'today' };
}

interface CrmAppFrameProps {
  organizationName?: string;
  pendingDecisions?: number;
  customObjects: CustomObjectLink[];
  initialNotifications?: NonNullable<Parameters<typeof NotificationBell>[0]>['initialNotifications'];
  initialUnreadNotifications?: number;
  dataSource: 'live' | 'preview' | 'failed';
  consoleConfigured?: boolean;
  consoleState?: FrameConsole | 'unavailable' | 'none';
  signedIn?: boolean;
  standaloneSignedIn?: boolean;
  accountName?: string;
  accountEmail?: string;
  children: ReactNode;
}

export function CrmAppFrame(props: CrmAppFrameProps) {
  const pathname = usePathname() || '/today';
  const params = useSearchParams();
  const signIn = consoleSignInPrompt(pathname, params.toString());
  // A failed switch can leave an older session intact. Keep its workspace shortcuts unmounted.
  if (props.consoleConfigured && signIn.message) return <CrmSignIn />;
  return <WorkspaceFrame {...props} signInHref={signIn.href} />;
}

function WorkspaceFrame({
  organizationName,
  pendingDecisions,
  customObjects,
  initialNotifications,
  initialUnreadNotifications,
  dataSource,
  consoleConfigured = false,
  consoleState = 'none',
  signedIn = false,
  standaloneSignedIn = false,
  accountName,
  accountEmail,
  children,
  signInHref,
}: CrmAppFrameProps & { signInHref: string }) {
  const pathname = usePathname() || '/today';
  const router = useRouter();
  const signOutRef = useRef<HTMLFormElement>(null);
  const standaloneSignOutRef = useRef<HTMLFormElement>(null);
  const [mode, setMode] = useState<'light' | 'dark' | 'auto'>('auto');
  const [createOpen, setCreateOpen] = useState(false);
  const [draftLink, setDraftLink] = useState<DraftLinkRequest | null>(null);
  const draftDialogKey = useConfirmationKey(draftLink !== null);
  const draftLinkTrigger = useRef<HTMLElement | null>(null);
  const [createSlug, setCreateSlug] = useState<string>('person');
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [goChordActive, setGoChordActive] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [favorites, setFavorites] = useState<FavoriteRecordItem[]>([]);
  const [retryQuery, setRetryQuery] = useState('');
  const [recentRecords, setRecentRecords] = useState<FavoriteRecordItem[]>([]);
  useEffect(() => {
    const review = (event: Event) => {
      const request = (event as CustomEvent<DraftLinkRequest>).detail;
      if (!request) return;
      event.preventDefault();
      draftLinkTrigger.current = request.trigger;
      setDraftLink(request);
    };
    window.addEventListener(draftLinkEvent, review);
    return () => window.removeEventListener(draftLinkEvent, review);
  }, []);
  const remember = useCallback((objectSlug: string, id: string, title: string, subtitle?:string) => {
    setRecentRecords(previous => [{objectSlug,id,title,subtitle}, ...previous.filter(record =>
      record.id !== id || record.objectSlug !== objectSlug)].slice(0, 5));
  }, []);
  useEffect(() => {
    if (!retryQuery) return;
    document.querySelector<HTMLButtonElement>('button[aria-label="Search CRM"]')?.click();
    const frame = requestAnimationFrame(() => setRetryQuery(''));
    return () => cancelAnimationFrame(frame);
  }, [retryQuery]);
  const [recentChats, setRecentChats] = useState<RecentChatItem[]>([]);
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
    const record = pathname.match(/^\/records\/([a-z0-9_]+)\//);
    if (record?.[1]) return record[1];
    if (pathname.startsWith('/pipeline') || pathname.startsWith('/directory/deal')) return 'deal';
    if (pathname.startsWith('/directory/company')) return 'company';
    if (pathname.startsWith('/directory/person')) return 'person';
    const customMatch = pathname.match(/^\/directory\/([a-z0-9_]+)$/);
    if (customMatch && customMatch[1] && customMatch[1] !== 'lists') return customMatch[1];
    return 'person';
  }, [pathname]);

  const openCreateDialog = useCallback((slugToCreate: string) => {
    if (!mayLeaveDraft()) return;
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
    if (saved === 'light' || saved === 'dark') setMode(saved);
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
      if ((e.metaKey || e.ctrlKey) && e.key === '/') {
        e.preventDefault();
        clearGoChord();
        if (!e.repeat) setAssistantOpen(true);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        clearGoChord();
        setAssistantOpen((open) => !open);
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
          if (mayLeaveDraft()) router.push(target.href);
          return;
        }
      }

      if (shouldToggleShortcutsModalOnKeydown(e, shortcutsOpenRef.current)) {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Escape') {
          setShortcutsOpen(false);
        } else {
          setShortcutsOpen((open) => !open);
        }
        return;
      }

      if (hasOpenModalDialog() || document.querySelector('.crm-record-form')) return;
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
  }, [armGoChord, clearGoChord, defaultCreateSlug, openCreateDialog, pathname, router]);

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
    const system = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      document.documentElement.dataset.dsMode = mode === 'auto' ? (system.matches ? 'dark' : 'light') : mode;
    };
    apply();
    if (mode !== 'auto') return;
    system.addEventListener('change', apply);
    return () => system.removeEventListener('change', apply);
  }, [mode]);

  const meta = pageMeta(pathname);
  const params = useSearchParams();
  const section=params.get('section') ?? params.get('tab') ?? (params.has('connected') || params.has('oauth_error') ? 'mailboxes':null);
  const setting = pathname === '/catalog' ? params.get('tab') || 'pipelines'
    : pathname === '/governance' && section !== 'agents' ? (section==='connectors'?'mailboxes':section) : null;

  const nav: FrameNav = useMemo(
    () => ({
      kind: 'menu',
      currentId: meta.currentId,
      groups: [
        {
          items: [
            {
              id: 'today',
              label: 'Today',
              href: '/today',
              icon: 'home',
              count: pendingDecisions && pendingDecisions > 0 ? pendingDecisions : undefined,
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
            },
            {
              id: 'subscriptions',
              label: 'Subscriptions',
              href: '/subscriptions',
              icon: 'chart',
            },
            {
              id: 'lists',
              label: 'Lists',
              href: '/directory/lists',
              icon: 'grid',
            },
            ...customObjects.map((obj) => ({
              id: `custom:${obj.slug}`,
              label: obj.pluralName,
              href: `/directory/${obj.slug}`,
              icon: 'grid' as const,
            })),
          ],
        },
        {
          label: 'Check',
          items: [
            {
              id: 'reports',
              label: 'Reports',
              href: '/reports',
              icon: 'chart',
            },
            {
              id: 'governance',
              label: 'Agents',
              href: '/governance',
              icon: 'check',
            },
          ],
        },
      ],
      settings: {
        id: 'settings',
        label: 'CRM settings',
        href: '/catalog',
        icon: 'gear',
      },
    }),
    [customObjects, meta.currentId, pendingDecisions],
  );

  const onSearchApp = useMemo(() => crmSearch(
    customObjects, favorites, recentChats, path => { if (mayLeaveDraft()) router.push(path); }, openCreateDialog, () => setShortcutsOpen(true), setRetryQuery, recentRecords, defaultCreateSlug,
  ), [customObjects, favorites, recentChats, recentRecords, router, openCreateDialog, defaultCreateSlug]);

  const account: FrameAccount = useMemo(
    () => ({
      name: accountName ?? 'Your account',
      email: accountEmail,
      theme: {
        value: mode,
        onChange: value => {
          setMode(value);
          sessionStorage.setItem('archway-crm-mode', value);
        },
      },
      items: [
        {
          label: 'Keyboard shortcuts',
          icon: 'grid',
          shortcut: '?',
          onSelect: () => setShortcutsOpen(true),
        },
        ...(consoleConfigured && signedIn
          ? [{ label: 'Sign out', icon: 'arrow' as const, onSelect: () => { if (mayLeaveDraft()) signOutRef.current?.requestSubmit(); } }]
          : consoleConfigured
            ? [{ label: 'Sign in with Archway Console', icon: 'arrow' as const, href: signInHref }]
            : standaloneSignedIn
              ? [{ label: 'Sign out', icon: 'arrow' as const, onSelect: () => { if (mayLeaveDraft()) standaloneSignOutRef.current?.requestSubmit(); } }]
              : []),
      ],
    }),
    [accountEmail, accountName, consoleConfigured, mode, signInHref, signedIn, standaloneSignedIn],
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
  const scopedRecordTitle = askScopeOverride?.recordTitle ?? recentRecords.find(record =>
    record.id === effectiveScope?.recordId && record.objectSlug === effectiveScope.recordObjectSlug,
  )?.title ?? null;

  const handleConsumedPendingQuestion = useCallback(() => {
    setPendingAskQuestion(null);
  }, []);

  const handleExecutedAgentAction = useCallback(() => {
    router.refresh();
  }, [router]);

  const assistant: FrameAssistant = useMemo(
    () => ({
      name: 'Assistant',
      open: assistantOpen,
      onOpenChange: setAssistantOpen,
      content: assistantOpen ? (
        <>
          <div className="crm-agent-context"><Eye size={14} aria-hidden/> Looking at {scopedRecordTitle || meta.title}</div>
          <RevenueAgentDrawer
            pathname={pathname}
            recordObjectSlug={effectiveScope?.recordObjectSlug ?? null}
            recordId={effectiveScope?.recordId ?? null}
            recordTitle={scopedRecordTitle}
            pendingQuestion={pendingAskQuestion}
            onConsumedPendingQuestion={handleConsumedPendingQuestion}
            onExecutedAction={handleExecutedAgentAction}
          />
        </>
      ) : null,
    }),
    [
      scopedRecordTitle,
      assistantOpen,
      effectiveScope?.recordId,
      effectiveScope?.recordObjectSlug,
      handleConsumedPendingQuestion,
      handleExecutedAgentAction,
      meta.title,
      pathname,
      pendingAskQuestion,
    ],
  );

  const create = <Button variant="secondary" onClick={() => openCreateDialog(defaultCreateSlug)}>New …</Button>;
  const notices = dataSource === 'failed' ? null : (
    <NotificationBell dataSource={dataSource} initialNotifications={initialNotifications}
      initialUnreadCount={initialUnreadNotifications} />
  );

  return (
    <div style={{ display: 'contents' }}
      onPointerDownCapture={event => event.currentTarget.dataset.pointer = 'true'}
      onKeyDownCapture={event => delete event.currentTarget.dataset.pointer}>
      <AppFrame
        appSlug="crm"
        appName="CRM"
        console={consoleState}
        nav={setting ? settingsNav(setting) : nav}
        title={meta.title}
        actions={{ content: setting ? null : create }}
        appHome="/today"
        organizationName={organizationName}
        titleBadge={dataSource === 'preview' ? <Badge>Sample data</Badge> : undefined}
        search={{label: 'Search CRM', shortcut: '⌘K', initialQuery: retryQuery, onSearchApp, onAsk: (q) => {
          setPendingAskQuestion(q);
          setAssistantOpen(true);
        }}}
        assistant={assistant}
        account={account}
        LinkComponent={FrameLink}
      >
        <div className="crm-frame-body">
          {dataSource === 'failed' && <div role="alert" className="crm-list-tools">
            Notices are not available <Button variant="secondary" onClick={() => router.refresh()}>Try again</Button>
          </div>}
          <RememberRecord.Provider value={remember}>
            <TitleTools.Provider value={{create, notices}}>{children}</TitleTools.Provider>
          </RememberRecord.Provider>
          <footer className="crm-shell-footer">
            <button
              type="button"
              className="crm-btn crm-btn-ghost crm-btn-sm crm-shortcuts-trigger"
              aria-label="Keyboard shortcuts"
              title="Keyboard shortcuts (?)"
              onClick={() => setShortcutsOpen(true)}
            >
              <span className="crm-kbd" aria-hidden="true">?</span>
              <span>Shortcuts</span>
            </button>
          </footer>
        </div>
      </AppFrame>

      {consoleConfigured && signedIn && (
        <form ref={signOutRef} method="post" action="/api/auth/sign-out" style={{ display: 'none' }} aria-hidden="true" />
      )}

      {!consoleConfigured && standaloneSignedIn && (
        <form ref={standaloneSignOutRef} method="post" action="/api/auth/standalone/logout" style={{ display: 'none' }} aria-hidden="true" />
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

      {shortcutsOpen ? (
        <KeyboardShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      ) : null}

      {createOpen ? (
        <CreateRecordDialog
          open={createOpen}
          initialObjectSlug={createSlug}
          defaultOpenRecord={true}
          onClose={() => setCreateOpen(false)}
        />
      ) : null}
      <Dialog key={draftDialogKey} open={draftLink !== null} onOpenChange={open => {if (!open) setDraftLink(null);}}>
        <DialogContent onCloseAutoFocus={event => {
          if (draftLinkTrigger.current?.isConnected) {
            event.preventDefault();
            draftLinkTrigger.current.focus();
          }
        }}>
          <DialogTitle>Leave without saving?</DialogTitle>
          <DialogDescription>Your unsaved changes will be lost if you leave this page.</DialogDescription>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setDraftLink(null)}>Stay</Button>
            <Button variant="ink" onClick={() => {
              if (!draftLink) return;
              draftLinkTrigger.current = null;
              setDraftLink(null);
              if (typeof draftLink.leave === 'string') router.push(draftLink.leave);
              else draftLink.leave();
            }}>Leave</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
