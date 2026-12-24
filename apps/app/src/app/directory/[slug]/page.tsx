import { parseNaturalLanguageFilter } from '@archwayai/crm-contracts';
import { fetchDirectoryRecords, fetchMetadata } from '@/lib/crm-api';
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

  let meta: Awaited<ReturnType<typeof fetchMetadata>>;
  let parsed: Pick<ReturnType<typeof parseNaturalLanguageFilter>, 'chips' | 'filter' | 'sort'>;
  let recordsRes: Awaited<ReturnType<typeof fetchDirectoryRecords>>;

  if (!trimmedQ) {
    [meta, recordsRes] = await Promise.all([fetchMetadata(), fetchDirectoryRecords(slug, null, null)]);
    parsed = { chips: [], filter: null, sort: null };
  } else {
    meta = await fetchMetadata();
    const activeObj = meta.objects.find((o) => o.slug === slug);
    const customFields = Array.isArray(activeObj?.fields)
      ? (activeObj.fields as Array<{ slug: string; label: string; field_type: string }>)
      : [];
    parsed = parseNaturalLanguageFilter(slug, q, { customFields });
    recordsRes = await fetchDirectoryRecords(slug, parsed.filter, parsed.sort);
  }

  const { rows, source } = recordsRes;

  return (
    <DirectoryView
      activeSlug={slug}
      objects={meta.objects}
      lists={meta.lists}
      initialViews={meta.views ?? []}
      initialPipelines={meta.pipelines ?? []}
      initialRows={rows}
      initialQuery={q}
      initialChips={parsed.chips}
      initialFilterAst={parsed.filter}
      dataSource={source}
      portalsBaseUrl={portalsBaseUrl}
    />
  );
}
