import { ReportsDashboardView } from '@/components/ReportsDashboardView';
import { fetchReportsBootstrap } from '@/lib/crm-api';
import { getCurrentQuarter } from '@/lib/quarters';

export const dynamic = 'force-dynamic';

export default async function ReportsPage() {
  const initialData = await fetchReportsBootstrap(getCurrentQuarter());
  return <ReportsDashboardView initialData={initialData} />;
}
