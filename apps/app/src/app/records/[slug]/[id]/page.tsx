import { fetchRecordContext } from '@/lib/crm-api';
import { Record360View } from '@/components/Record360View';

export const dynamic = 'force-dynamic';

export default async function RecordPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const ctx = await fetchRecordContext(slug, id);
  return <Record360View slug={slug} initialContext={ctx} />;
}
