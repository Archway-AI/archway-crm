import { getRequestConsoleAuth } from '@/lib/crm-api';
import { organizationArrival } from '@/lib/organization-arrival';

// Resolve a Console launch before rendering the frame for a previously selected organization.
export async function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  if (!query.has('org_id')) {
    return new Response(null, { status: 307, headers: { Location: '/today' } });
  }
  const { cfg, session } = await getRequestConsoleAuth();
  return organizationArrival(query, cfg?.consoleUrl, session?.actor.orgId);
}
