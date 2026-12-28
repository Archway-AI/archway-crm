import { PipelineBuilderDrawer } from '@/components/PipelineBuilderDrawer';

export default async function StagesPage({ searchParams }: {
  searchParams: Promise<{ pipeline?: string }>;
}) {
  const { pipeline } = await searchParams;
  return <PipelineBuilderDrawer mode="page" initialPipelineSlug={pipeline} />;
}
