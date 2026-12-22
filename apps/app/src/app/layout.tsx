import type { Metadata } from 'next';
import { Geist_Mono, Instrument_Sans } from 'next/font/google';
import type { ReactNode } from 'react';
import { CrmAppFrame } from '@/components/CrmAppFrame';
import { fetchMetadata, fetchTodayBriefing } from '@/lib/crm-api';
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
  const [today, meta] = await Promise.all([fetchTodayBriefing(), fetchMetadata()]);
  const customObjects = meta.objects
    .filter((o) => o.kind === 'custom')
    .map((o) => ({ slug: String(o.slug), pluralName: String(o.plural_name) }));

  return (
    <html
      lang="en"
      data-ds-surface="app"
      data-ds-theme="archway"
      data-ds-preset="ink"
      data-ds-mode="light"
      className={`${instrumentSans.variable} ${geistMono.variable}`}
    >
      <body>
        <CrmAppFrame
          pendingDecisions={today.summary.pendingDecisionsCount}
          customObjects={customObjects}
          dataSource={today.source}
        >
          {children}
        </CrmAppFrame>
      </body>
    </html>
  );
}
