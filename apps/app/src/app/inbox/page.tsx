import { InboxWorkspace } from '@/components/InboxWorkspace';
import { fetchInboxBootstrap, getRequestConsoleAuth } from '@/lib/crm-api';

export const dynamic = 'force-dynamic';

export default async function InboxPage() {
  const [auth, initialData] = await Promise.all([
    getRequestConsoleAuth(),
    fetchInboxBootstrap(),
  ]);
  const currentActorId =
    auth.session?.actor.subject ??
    (auth.standaloneSession ? `user:${auth.standaloneSession.user.id}` : process.env.ARCHWAY_CRM_ACTOR_ID ?? 'operator');
  return <InboxWorkspace currentActorId={currentActorId} initialData={initialData} />;
}
