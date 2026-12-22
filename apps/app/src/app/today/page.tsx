import { fetchTodayBriefing } from '@/lib/crm-api';
import { TodayWorkspace } from '@/components/TodayWorkspace';

export const dynamic = 'force-dynamic';

export default async function TodayPage() {
  const briefing = await fetchTodayBriefing();
  return <TodayWorkspace initialData={briefing} />;
}
