import type { Metadata } from 'next';
import { Geist_Mono, Instrument_Sans } from 'next/font/google';
import type { FrameConsole } from '@archwayai/ui/frame';
import type { ReactNode } from 'react';
import { CrmAppFrame } from '@/components/CrmAppFrame';
import { fetchConsoleFrame } from '@/lib/console-session';
import { fetchShellSummary, getRequestConsoleAuth } from '@/lib/crm-api';
import './globals.css';

const instrumentSans = Instrument_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-instrument-sans',
  display: 'swap',
});

const geistMono = Geist_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-geist-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'Archway CRM',
  description: 'Calm, agent-first B2B CRM governed by Action Ledger and crm-kernel.',
};

export const dynamic = 'force-dynamic';

export default async function RootLayout({ children }: { children: ReactNode }) {
  const auth = await getRequestConsoleAuth();
  const consoleConfigured = auth.consoleConfigured;
  const signedIn = Boolean(auth.session);
  const accountName = auth.session?.actor.subject;
  const requiresSignIn = consoleConfigured && !signedIn && !auth.allowStandaloneFallback;
  const [consoleState, shell] = await Promise.all([
    consoleConfigured
      ? auth.cfg && auth.session
        ? fetchConsoleFrame(auth.cfg, auth.session.accessToken, auth.session.actor.orgId).then((r) => r ?? ('unavailable' as const))
        : Promise.resolve<'unavailable'>('unavailable')
      : Promise.resolve<'none'>('none'),
    requiresSignIn
      ? Promise.resolve({
          pendingDecisionsCount: 0,
          customObjects: [],
          notifications: [],
          unreadNotificationsCount: 0,
          source: 'live' as const,
        })
      : fetchShellSummary(),
  ]);

  return (
    <html
      lang="en"
      data-ds-surface="app"
      data-ds-theme="archway"
      data-ds-preset="teal"
      data-ds-mode="light"
      className={`${instrumentSans.variable} ${geistMono.variable}`}
    >
      <body>
        {requiresSignIn ? (
          <main
            style={{
              minHeight: '100dvh',
              display: 'grid',
              placeItems: 'center',
              padding: '2rem 1.25rem',
              backgroundColor: 'var(--ds-ground)',
              color: 'var(--ds-foreground)',
            }}
          >
            <section
              className="crm-card"
              style={{
                width: '100%',
                maxWidth: '26.5rem',
                padding: '2rem',
                display: 'grid',
                gap: '1.125rem',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.625rem' }}>
                <span
                  aria-hidden="true"
                  style={{
                    width: '2rem',
                    height: '2rem',
                    borderRadius: '8px',
                    backgroundColor: 'var(--ds-brand)',
                    color: 'var(--ds-on-brand)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontWeight: 700,
                    fontSize: '0.9375rem',
                    letterSpacing: '-0.02em',
                  }}
                >
                  A
                </span>
                <div style={{ display: 'grid', lineHeight: 1.2 }}>
                  <span style={{ fontWeight: 600, fontSize: '0.9375rem' }}>Archway CRM</span>
                  <span className="crm-dim">Archway Estate Workspace</span>
                </div>
              </div>

              <div style={{ display: 'grid', gap: '0.375rem' }}>
                <h1 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 600, letterSpacing: '-0.02em' }}>
                  Sign in to continue
                </h1>
                <p className="crm-muted" style={{ margin: 0, fontSize: '0.875rem', lineHeight: 1.55 }}>
                  Authenticate with Archway Console to access your organization&apos;s pipeline, accounts,
                  quotes, and Action Ledger governed agents.
                </p>
              </div>

              <a
                href="/api/auth/sign-in?returnTo=/today"
                className="crm-btn crm-btn-primary"
                style={{ width: '100%', textDecoration: 'none', minHeight: '2.5rem' }}
              >
                Sign in with Archway Console
              </a>

              <div
                className="crm-dim crm-mono"
                style={{
                  paddingTop: '0.75rem',
                  borderTop: '1px solid var(--ds-line)',
                  fontSize: '0.6875rem',
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                }}
              >
                <span>OAuth 2.1 PKCE</span>
                <span>Postgres 18 FORCE RLS</span>
              </div>
            </section>
          </main>
        ) : (
          <CrmAppFrame
            pendingDecisions={shell.pendingDecisionsCount}
            customObjects={shell.customObjects}
            initialNotifications={shell.notifications}
            initialUnreadNotifications={shell.unreadNotificationsCount}
            dataSource={shell.source}
            consoleConfigured={consoleConfigured}
            consoleState={consoleState}
            signedIn={signedIn}
            accountName={accountName}
          >
            {children}
          </CrmAppFrame>
        )}
      </body>
    </html>
  );
}
