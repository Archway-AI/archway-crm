import { withReadState } from '@/components/ReadState';
import { fetchTodayBriefing, getRequestConsoleAuth } from '@/lib/crm-api';
import { TodayWorkspace } from '@/components/TodayWorkspace';

export const dynamic = 'force-dynamic';

export default async function TodayPage() {
  return withReadState(async () => {
    const [briefing, auth] = await Promise.all([fetchTodayBriefing(), getRequestConsoleAuth()]);
    const sample = briefing.source === 'preview';
    return <TodayWorkspace initialData={briefing}
      organizationName={sample ? 'Sample organization' : process.env.ARCHWAY_CRM_ORG_NAME}
      organizationConnected={sample || Boolean(auth.session)} />;
  });
}
