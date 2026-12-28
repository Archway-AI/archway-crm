'use client';

import { LonePage } from '@archwayai/ui/ui';
import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';

function SignInFailure() {
  const status = useSearchParams().get('auth');
  if (status === 'expired') {
    return <p role="alert">We could not finish signing in. This sign-in attempt expired. Try again.</p>;
  }
  if (status === 'invalid' || status === 'token_failed' || status === 'refused') {
    return <p role="alert">We could not finish signing in. Try again.</p>;
  }
  return null;
}

export function CrmSignIn() {
  return (
    <LonePage>
      <section className="crm-sign-in">
        <h1>Sign in to CRM</h1>
        <Suspense><SignInFailure /></Suspense>
        <a className="crm-btn" href="/api/auth/sign-in?returnTo=/today">Continue with Archway</a>
        <p className="crm-muted">Archway brings you back to Today.</p>
      </section>
    </LonePage>
  );
}
