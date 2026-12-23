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
  let consoleState: FrameConsole | 'unavailable' | 'none' = 'none';
  const consoleConfigured = auth.consoleConfigured;
  const signedIn = Boolean(auth.session);
  const accountName = auth.session?.actor.subject;

  if (consoleConfigured) {
    if (auth.cfg && auth.session) {
      consoleState = (await fetchConsoleFrame(auth.cfg, auth.session.accessToken)) ?? 'unavailable';
    } else {
      consoleState = 'unavailable';
    }
  }

  const requiresSignIn = consoleConfigured && !signedIn && !auth.allowStandaloneFallback;
  const shell = requiresSignIn
    ? { pendingDecisionsCount: 0, customObjects: [], source: 'live' as const }
    : await fetchShellSummary();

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
        <CrmAppFrame
          pendingDecisions={shell.pendingDecisionsCount}
          customObjects={shell.customObjects}
          dataSource={shell.source}
          consoleConfigured={consoleConfigured}
          consoleState={consoleState}
          signedIn={signedIn}
          accountName={accountName}
        >
          {requiresSignIn ? (
            <section
              className="crm-card"
              style={{
                maxWidth: '28rem',
                margin: '4rem auto',
                padding: '1.75rem',
                display: 'grid',
                gap: '0.875rem',
              }}
            >
              <div style={{ display: 'grid', gap: '0.25rem' }}>
                <span className="crm-dim">Archway Estate</span>
                <h1 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 600 }}>Sign in to Archway CRM</h1>
              </div>
              <p className="crm-muted" style={{ margin: 0, fontSize: '0.875rem', lineHeight: 1.5 }}>
                Authenticate with your Archway Console workspace to access your organization&apos;s accounts,
                pipeline, quotes, and governed agent actions.
              </p>
              <div style={{ paddingTop: '0.25rem' }}>
                <a
                  href="/api/auth/sign-in?returnTo=/today"
                  className="crm-btn crm-btn-primary"
                  style={{ display: 'inline-flex', alignItems: 'center', textDecoration: 'none' }}
                >
                  Sign in with Archway Console
                </a>
              </div>
            </section>
          ) : (
            children
          )}
        </CrmAppFrame>
      </body>
    </html>
  );
}
