import { CatalogSettingsView } from '@/components/CatalogSettingsView';
import { fetchCatalogBootstrap } from '@/lib/crm-api';

export const dynamic = 'force-dynamic';

export default async function CatalogPage({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string | string[]; view?:string }>;
}) {
  const [initialData, params] = await Promise.all([
    fetchCatalogBootstrap(),
    searchParams ? searchParams : Promise.resolve({} as { tab?: string | string[]; view?:string }),
  ]);
  const rawTab = Array.isArray(params?.tab) ? params.tab[0] : params?.tab;
  return <CatalogSettingsView key={rawTab+'-'+params.view} view={params.view} initialData={initialData} initialTab={rawTab} />;
}
