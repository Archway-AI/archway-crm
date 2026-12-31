import { withReadState } from '@/components/ReadState';
import { fetchPipelineBoard } from '@/lib/crm-api';
import { PipelineBoard } from '@/components/PipelineBoard';

export const dynamic = 'force-dynamic';

export default async function PipelinePage({
  searchParams,
}: {
  searchParams: Promise<{ pipeline?: string }>;
}) {
  return withReadState(async () => {
    const sp = await searchParams;
    const board = await fetchPipelineBoard(sp.pipeline);
    return <PipelineBoard initialBoard={board} />;
  });
}
