import type { Metadata } from 'next';
import { Geist_Mono, Instrument_Sans } from 'next/font/google';
import type { FrameConsole } from '@archwayai/ui/frame';
import type { ReactNode } from 'react';
import { ConsoleSignIn } from '@/components/ConsoleSignIn';
import { CrmAppFrame } from '@/components/CrmAppFrame';
import { crmAccountName, fetchConsoleFrame } from '@/lib/console-session';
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
  description: 'Manage accounts, track deals and review your team’s next steps.',
};

export const dynamic = 'force-dynamic';

export default async function RootLayout({ children }: { children: ReactNode }) {
  const auth = await getRequestConsoleAuth();
  const consoleConfigured = auth.consoleConfigured;
  const signedIn = Boolean(auth.session);
  const accountName = auth.session ? crmAccountName(auth.session.actor) : undefined;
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
          <ConsoleSignIn />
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
