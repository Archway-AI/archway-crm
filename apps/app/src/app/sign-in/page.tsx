import { redirect } from 'next/navigation';
import { StandaloneSignIn } from '@/components/StandaloneSignIn';
import { getRequestConsoleAuth } from '@/lib/crm-api';

export const dynamic = 'force-dynamic';

export default async function SignInPage() {
  const auth = await getRequestConsoleAuth();
  if (auth.session || auth.standaloneSession) {
    redirect('/today');
  }
  return <StandaloneSignIn />;
}
