import { AskWorkspace, type AskBootstrapInput } from '@/components/AskWorkspace';
import { crmServerFetch } from '@/lib/crm-api';

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EMPTY_ASK_BOOTSTRAP: AskBootstrapInput = {
  threads: [],
  active_thread: null,
  backfill_jobs: [],
  embedding_stats: {
    total_chunks: 0,
    by_kind: {},
    models: [],
    last_indexed_at: null,
  },
};

export default async function AskPage({
  searchParams,
}: {
  searchParams?: Promise<{ thread_id?: string }>;
}) {
  const params = searchParams ? await searchParams : undefined;
  const rawThreadId = typeof params?.thread_id === 'string' ? params.thread_id.trim() : '';
  const query = UUID_RE.test(rawThreadId) ? `?thread_id=${encodeURIComponent(rawThreadId)}` : '';
  const live = await crmServerFetch<AskBootstrapInput>(`/v1/ask/bootstrap${query}`);
  const bootstrap: AskBootstrapInput = live.ok ? live.data : EMPTY_ASK_BOOTSTRAP;

  const thread = (bootstrap.active_thread as { thread?: { id?: string } } | null)?.thread;
  const missing = !!rawThreadId && thread?.id !== rawThreadId;
  return <>
    {!live.ok && process.env.CRM_API_URL && <p role="alert">Could not load conversations or field runs.</p>}
    <AskWorkspace key={rawThreadId} missingThreadId={missing ? rawThreadId : undefined}
      initialBootstrap={missing ? { ...bootstrap, active_thread: null } : bootstrap} />
  </>;
}
