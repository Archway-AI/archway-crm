import { GovernanceView } from '@/components/GovernanceView';

export const dynamic = 'force-dynamic';

export default function GovernancePage() {
  const configuredPublic = process.env.CRM_PUBLIC_API_URL?.trim();
  const configuredApi = process.env.CRM_API_URL?.trim();
  const apiBaseUrl =
    configuredPublic ||
    (configuredApi && !configuredApi.includes('://crm-api') ? configuredApi : 'https://api.crm.archwayai.com');
  return <GovernanceView apiBaseUrl={apiBaseUrl.replace(/\/+$/, '')} />;
}
