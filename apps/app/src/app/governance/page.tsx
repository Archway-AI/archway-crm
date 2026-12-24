import { GovernanceView } from '@/components/GovernanceView';
import { fetchGovernanceBootstrap } from '@/lib/crm-api';

export const dynamic = 'force-dynamic';

export default async function GovernancePage() {
  const initialData = await fetchGovernanceBootstrap();
  const configuredPublic = process.env.CRM_PUBLIC_API_URL?.trim();
  const configuredApi = process.env.CRM_API_URL?.trim();
  const apiBaseUrl =
    configuredPublic ||
    (configuredApi && !configuredApi.includes('://crm-api') ? configuredApi : 'https://api.crm.archwayai.com');
  return <GovernanceView apiBaseUrl={apiBaseUrl.replace(/\/+$/, '')} initialData={initialData} />;
}
