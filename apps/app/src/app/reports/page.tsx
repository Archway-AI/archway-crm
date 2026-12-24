import { ReportsDashboardView } from '@/components/ReportsDashboardView';
import { fetchReportsBootstrap } from '@/lib/crm-api';

export const dynamic = 'force-dynamic';

export default async function ReportsPage() {
  const initialData = await fetchReportsBootstrap('2026-Q4');
  return <ReportsDashboardView initialData={initialData} />;
}
