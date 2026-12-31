import { redirect } from 'next/navigation';
import { withReadState } from '@/components/ReadState';
import { fetchEstateSignals, fetchRecordContext, fetchTodayBriefing, ReadFailure } from '@/lib/crm-api';
import { Record360View } from '@/components/Record360View';

export const dynamic = 'force-dynamic';

export default async function RecordPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  return withReadState(async () => {
    const { slug, id } = await params;
    const [ctx, estateSignals, today] = await Promise.all([
      fetchRecordContext(slug, id).catch(error => {
        if (error instanceof ReadFailure && error.status === 404) redirect('/today?missing=record');
        throw error;
      }),
      fetchEstateSignals(slug, id),
      slug === 'company' ? fetchTodayBriefing().catch(error => {
        if (!(error instanceof ReadFailure)) throw error;
        return null;
      }) : null,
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
        companyReviewQuote={today?.pendingQuotes.find(quote => quote.status === 'pending_approval' &&
          ctx.related.deals.some(deal => deal.id === quote.deal_id))}
        initialEstateSignals={estateSignals}
        portalsBaseUrl={portalsBaseUrl}
      />
    );
  });
}
