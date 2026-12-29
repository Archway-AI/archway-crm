'use client';

import { LonePage } from '@archwayai/ui/ui';
import { Suspense } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { consoleSignInPrompt } from '@/lib/sign-in';

function SignInLink() {
  const pathname = usePathname();
  const params = useSearchParams();
  const { href, message } = consoleSignInPrompt(pathname, params.toString());
  return (
    <>
      {message && <p role="alert">{message}</p>}
      <a className="crm-btn" href={href}>Sign in with Archway Console</a>
      <p className="crm-muted">After sign-in, you’ll return to this page.</p>
    </>
  );
}

export function CrmSignIn() {
  return (
    <LonePage>
      <section className="crm-sign-in">
        <h1>Sign in to CRM</h1>
        <Suspense><SignInLink /></Suspense>
      </section>
    </LonePage>
  );
}
