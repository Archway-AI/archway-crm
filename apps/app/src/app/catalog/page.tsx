import { CatalogSettingsView } from '@/components/CatalogSettingsView';
import { fetchCatalogBootstrap } from '@/lib/crm-api';

export const dynamic = 'force-dynamic';

export default async function CatalogPage() {
  const initialData = await fetchCatalogBootstrap();
  return <CatalogSettingsView initialData={initialData} />;
}
