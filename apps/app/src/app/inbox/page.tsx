import { InboxWorkspace } from '@/components/InboxWorkspace';
import { getRequestConsoleAuth } from '@/lib/crm-api';

export const dynamic = 'force-dynamic';

export default async function InboxPage() {
  const auth = await getRequestConsoleAuth();
  const currentActorId =
    auth.session?.actor.subject ?? process.env.ARCHWAY_CRM_ACTOR_ID ?? 'operator';
  return <InboxWorkspace currentActorId={currentActorId} />;
}
