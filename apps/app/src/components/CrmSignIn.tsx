'use client';

import { LonePage } from '@archwayai/ui/ui';
import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';

export function SignInAction({ status, consoleUrl }: { status: string | null; consoleUrl?: string }) {
  const failed = status === 'expired' || status === 'invalid' || status === 'token_failed' || status === 'refused';
  if (failed && consoleUrl) {
    return (
      <>
        <p role="alert">{status === 'expired' ? 'This sign-in attempt expired.' : 'We could not finish signing in.'}</p>
        <a className="crm-btn" href={new URL('/apps', consoleUrl).href}>Back to Console</a>
        <p className="crm-muted">Choose your organization in Console, then open CRM again.</p>
      </>
    );
  }
  return (
    <>
      {failed && <p role="alert">We could not finish signing in. Try again.</p>}
      <a className="crm-btn" href="/api/auth/sign-in?returnTo=/today">Continue with Archway</a>
      <p className="crm-muted">Archway brings you back to Today.</p>
    </>
  );
}

function SignInOptions({ consoleUrl }: { consoleUrl?: string }) {
  return <SignInAction status={useSearchParams().get('auth')} consoleUrl={consoleUrl} />;
}

export function CrmSignIn({ consoleUrl }: { consoleUrl?: string }) {
  return (
    <LonePage>
      <section className="crm-sign-in">
        <h1>Sign in to CRM</h1>
        <Suspense><SignInOptions consoleUrl={consoleUrl} /></Suspense>
      </section>
    </LonePage>
  );
}
