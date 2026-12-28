import { withReadState } from '@/components/ReadState';
import { getObjectRule, type EffectiveRolePolicy, parseNaturalLanguageFilter } from '@archwayai/crm-contracts';
import { crmServerFetch, fetchDirectoryRecords, fetchMetadata, ReadFailure } from '@/lib/crm-api';
import { DirectoryView } from '@/components/DirectoryView';

export const dynamic = 'force-dynamic';

const SLUG_ALIASES: Record<string, string> = {
  companies: 'company',
  people: 'person',
  deals: 'deal',
};

export default async function DirectorySlugPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ q?: string }>;
}) {
  return withReadState(async () => {
    const { slug: rawSlug } = await params;
    const slug = SLUG_ALIASES[rawSlug] ?? rawSlug;
    const { q = '' } = await searchParams;
    const trimmedQ = q.trim();

    const portalsBaseUrl = (
      process.env.PORTALS_URL?.trim() ||
      process.env.CRM_PORTALS_URL?.trim() ||
      'https://portals.crm.archwayai.com'
    ).replace(/\/+$/, '');

    if (slug === 'lists') {
      const meta = await fetchMetadata();
      return (
        <DirectoryView
          activeSlug="lists"
          objects={meta.objects}
          lists={meta.lists}
          initialViews={meta.views ?? []}
          initialPipelines={meta.pipelines ?? []}
          initialRows={[]}
          initialQuery=""
          initialChips={[]}
          initialFilterAst={null}
          dataSource={meta.source}
          portalsBaseUrl={portalsBaseUrl}
        />
      );
    }

    const rights = crmServerFetch<{policy: EffectiveRolePolicy}>('/v1/rbac/effective');
    let meta: Awaited<ReturnType<typeof fetchMetadata>>;
    let parsed: Pick<ReturnType<typeof parseNaturalLanguageFilter>, 'chips' | 'filter' | 'sort'>;
    function loadRecords(filter?: unknown, sort?: unknown) {
      return fetchDirectoryRecords(slug, filter, sort).then(result => ({...result, error:'', retryAfter: null})).catch(error => {
        if (!(error instanceof ReadFailure)) throw error;
        return {
          rows: [], hasMore: false, source: 'live' as const,
          retryAfter: error.status === 429 ? error.retryAfter ?? '60' : null,
          error: error.status === 429 ? '' : [401,403].includes(error.status) ? 'You don’t have access to these records.' : 'Could not load these records.',
        };
      });
    }
    let recordsRes: Awaited<ReturnType<typeof loadRecords>>;

    if (!trimmedQ) {
      [meta, recordsRes] = await Promise.all([fetchMetadata(), loadRecords()]);
      parsed = { chips: [], filter: null, sort: null };
    } else {
      meta = await fetchMetadata();
      const activeObj = meta.objects.find((o) => o.slug === slug);
      const customFields = Array.isArray(activeObj?.fields)
        ? (activeObj.fields as Array<{ slug: string; label: string; field_type: string }>)
        : [];
      parsed = parseNaturalLanguageFilter(slug, q, { customFields });
      recordsRes = await loadRecords(parsed.filter, parsed.sort);
    }

    const { rows, source, hasMore, error } = recordsRes;
    const result = await rights;
    const policy = result.ok ? result.data.policy : undefined;
    const access = policy && getObjectRule(policy, slug).object_access;
    if (access?.read === false) throw new ReadFailure(403);
    const canCreate = policy ? policy.base_role !== 'read_only' && access?.create === true : source === 'preview';

    return (
      <DirectoryView
        key={JSON.stringify([slug, q])}
        activeSlug={slug}
        objects={meta.objects}
        lists={meta.lists}
        initialViews={meta.views ?? []}
        initialPipelines={meta.pipelines ?? []}
        initialRows={rows}
        initialQuery={q}
        initialChips={parsed.chips}
        initialFilterAst={parsed.filter}
        initialSort={parsed.sort}
        initialHasMore={hasMore}
        canCreate={canCreate}
        initialReadError={error}
        initialRetryAfter={recordsRes.retryAfter}
        dataSource={source}
        portalsBaseUrl={portalsBaseUrl}
      />
    );
  });
}
