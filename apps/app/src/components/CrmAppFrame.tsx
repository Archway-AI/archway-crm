'use client';

import NextLink from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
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
import { parseNaturalLanguageFilter } from '@archwayai/crm-contracts';
import { CommandBar } from './CommandBar';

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
  if (pathname.startsWith('/pipeline')) return { title: 'Pipeline', currentId: 'pipeline' };
  if (pathname.startsWith('/directory')) return { title: 'Directory', currentId: 'directory' };
  if (pathname.startsWith('/records/')) return { title: 'Record 360', currentId: 'directory' };
  return { title: 'Today', currentId: 'today' };
}

export function CrmAppFrame({
  pendingDecisions,
  customObjects,
  dataSource,
  consoleConfigured = false,
  consoleState = 'none',
  signedIn = false,
  accountName,
  children,
}: {
  pendingDecisions: number;
  customObjects: CustomObjectLink[];
  dataSource: 'live' | 'preview';
  consoleConfigured?: boolean;
  consoleState?: FrameConsole | 'unavailable' | 'none';
  signedIn?: boolean;
  accountName?: string;
  children: ReactNode;
}) {
  const pathname = usePathname() || '/today';
  const router = useRouter();
  const signOutRef = useRef<HTMLFormElement>(null);
  const [mode, setMode] = useState<'light' | 'dark'>('light');
  const [cmdOpen, setCmdOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [assistantLog, setAssistantLog] = useState<Array<{ q: string; summary: string; href: string }>>([]);

  useEffect(() => {
    const saved = sessionStorage.getItem('archway-crm-mode');
    if (saved === 'light' || saved === 'dark') {
      setMode(saved);
      document.documentElement.dataset.dsMode = saved;
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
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
          label: 'Daily driver',
          items: [
            {
              id: 'today',
              label: 'Today',
              href: '/today',
              icon: 'inbox',
              count: pendingDecisions > 0 ? pendingDecisions : undefined,
            },
            {
              id: 'pipeline',
              label: 'Pipeline',
              href: '/pipeline',
              icon: 'trend',
            },
            {
              id: 'directory',
              label: 'Directory',
              href: '/directory',
              icon: 'people',
            },
          ],
        },
        ...(customObjects.length > 0
          ? [
              {
                label: 'Custom objects',
                items: customObjects.map((obj) => ({
                  id: `custom:${obj.slug}`,
                  label: obj.pluralName,
                  href: `/directory/${obj.slug}`,
                  icon: 'grid' as const,
                })),
              },
            ]
          : []),
      ],
    }),
    [customObjects, meta.currentId, pendingDecisions],
  );

  const account: FrameAccount = useMemo(
    () => ({
      name: accountName ?? (dataSource === 'live' ? 'Operator · Live' : 'Operator · Preview'),
      items: [
        {
          label: mode === 'light' ? 'Dark appearance' : 'Light appearance',
          onSelect: toggleMode,
        },
        {
          label: 'Command bar (⌘K)',
          onSelect: () => setCmdOpen(true),
        },
        ...(consoleConfigured && signedIn
          ? [{ label: 'Sign out', onSelect: () => signOutRef.current?.requestSubmit() }]
          : consoleConfigured
            ? [{ label: 'Sign in with Console', href: `/api/auth/sign-in?returnTo=${encodeURIComponent(pathname)}` }]
            : []),
      ],
    }),
    [accountName, consoleConfigured, dataSource, mode, pathname, signedIn, toggleMode],
  );

  const handleAssistantAsk = useCallback(
    (question: string) => {
      const q = question.trim();
      if (!q) return;
      const targetSlug = /\b(people|person|contact|intro|warm)\b/i.test(q)
        ? 'person'
        : /\b(company|companies|account|arr)\b/i.test(q)
          ? 'company'
          : 'deal';
      const parsed = parseNaturalLanguageFilter(targetSlug, q);
      const chipLabels = parsed.chips.map((c) => c.label).join(' · ') || 'All matching records';
      const href = `/directory/${targetSlug}?q=${encodeURIComponent(q)}`;
      setAssistantLog((prev) => [{ q, summary: `${targetSlug}: ${chipLabels}`, href }, ...prev].slice(0, 6));
      router.push(href);
    },
    [router],
  );

  const assistant: FrameAssistant = useMemo(
    () => ({
      name: 'Revenue Agent',
      context: `Viewing ${meta.title}`,
      open: assistantOpen,
      onOpenChange: setAssistantOpen,
      ask: {
        placeholder: 'e.g. open deals > $25k in proposal closing this quarter',
        onAsk: handleAssistantAsk,
      },
      content: (
        <div style={{ display: 'grid', gap: '0.75rem', fontSize: '0.875rem' }}>
          <p className="crm-muted" style={{ margin: 0 }}>
            Natural language compiles deterministically into a <span className="crm-mono">crm-kernel</span> Filter AST
            with zero raw SQL. Sensitive mutations always route through Action Ledger approval warrants.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
            {[
              'open deals > $25k in proposal',
              'warm intros warmest',
              'customer companies',
            ].map((sample) => (
              <button
                key={sample}
                type="button"
                className="crm-btn"
                onClick={() => handleAssistantAsk(sample)}
              >
                {sample}
              </button>
            ))}
          </div>
          {assistantLog.length > 0 && (
            <div style={{ display: 'grid', gap: '0.5rem', marginTop: '0.25rem' }}>
              {assistantLog.map((item, idx) => (
                <div key={`${item.q}-${idx}`} className="crm-card" style={{ padding: '0.75rem' }}>
                  <div style={{ fontWeight: 600 }}>{item.q}</div>
                  <div className="crm-muted" style={{ fontSize: '0.75rem' }}>{item.summary}</div>
                  <NextLink href={item.href} style={{ fontSize: '0.8125rem', color: 'var(--ds-brand)' }}>
                    Open filtered view →
                  </NextLink>
                </div>
              ))}
            </div>
          )}
        </div>
      ),
    }),
    [assistantLog, assistantOpen, handleAssistantAsk, meta.title],
  );

  return (
    <>
      <AppFrame
        appSlug="crm"
        appName="CRM"
        console={consoleState}
        nav={nav}
        title={meta.title}
        search={{
          label: 'Jump or filter',
          shortcut: '⌘K',
          onOpen: () => setCmdOpen(true),
        }}
        approvals={pendingDecisions > 0 ? { href: '/today', count: pendingDecisions } : undefined}
        assistant={assistant}
        account={account}
        LinkComponent={FrameLink}
      >
        <div className="crm-frame-body">{children}</div>
      </AppFrame>

      {consoleConfigured && signedIn && (
        <form ref={signOutRef} method="post" action="/api/auth/sign-out" style={{ display: 'none' }} aria-hidden="true" />
      )}

      <CommandBar
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        customObjects={customObjects}
      />
    </>
  );
}
