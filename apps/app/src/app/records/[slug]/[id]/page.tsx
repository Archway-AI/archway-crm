import { fetchEstateSignals, fetchRecordContext } from '@/lib/crm-api';
import { Record360View } from '@/components/Record360View';

export const dynamic = 'force-dynamic';

export default async function RecordPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const [ctx, estateSignals] = await Promise.all([
    fetchRecordContext(slug, id),
    fetchEstateSignals(slug, id),
  ]);
  const portalsBaseUrl = (
    process.env.PORTALS_URL?.trim() ||
    process.env.CRM_PORTALS_URL?.trim() ||
    'https://portals.crm.archwayai.com'
  ).replace(/\/+$/, '');
  return (
    <Record360View
      slug={slug}
      initialContext={ctx}
      initialEstateSignals={estateSignals}
      portalsBaseUrl={portalsBaseUrl}
    />
  );
}
