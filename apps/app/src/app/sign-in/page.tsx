import { redirect } from 'next/navigation';
import { StandaloneSignIn } from '@/components/StandaloneSignIn';
import { getRequestConsoleAuth } from '@/lib/crm-api';
import { standalonePostSignInPath } from '@/lib/sign-in';

export const dynamic = 'force-dynamic';

export default async function SignInPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const auth = await getRequestConsoleAuth();
  if (auth.session || auth.standaloneSession) {
    const params = searchParams ? await searchParams : {};
    const rawNext = Array.isArray(params.next) ? params.next[0] : params.next;
    const query = rawNext ? `?next=${encodeURIComponent(rawNext)}` : '';
    redirect(standalonePostSignInPath('/sign-in', query));
  }
  return <StandaloneSignIn />;
}
