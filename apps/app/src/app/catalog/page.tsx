import { CatalogSettingsView } from '@/components/CatalogSettingsView';
import { fetchCatalogBootstrap } from '@/lib/crm-api';

export const dynamic = 'force-dynamic';

export default async function CatalogPage({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string | string[] }>;
}) {
  const [initialData, params] = await Promise.all([
    fetchCatalogBootstrap(),
    searchParams ? searchParams : Promise.resolve({} as { tab?: string | string[] }),
  ]);
  const rawTab = Array.isArray(params?.tab) ? params.tab[0] : params?.tab;
  return <CatalogSettingsView initialData={initialData} initialTab={rawTab} />;
}
