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
  const meta = await fetchMetadata();

  if (slug === 'lists') {
    return (
      <DirectoryView
        activeSlug="lists"
        objects={meta.objects}
        lists={meta.lists}
        initialRows={[]}
        initialQuery=""
        initialChips={[]}
        initialFilterAst={null}
        dataSource={meta.source}
      />
    );
  }

  const activeObj = meta.objects.find((o) => o.slug === slug);
  const customFields = Array.isArray(activeObj?.fields)
    ? (activeObj.fields as Array<{ slug: string; label: string; field_type: string }>)
    : [];

  const parsed = q.trim()
    ? parseNaturalLanguageFilter(slug, q, { customFields })
    : { chips: [], filter: null, sort: null };

  const { rows, source } = await fetchDirectoryRecords(slug, parsed.filter, parsed.sort);

  return (
    <DirectoryView
      activeSlug={slug}
      objects={meta.objects}
      lists={meta.lists}
      initialRows={rows}
      initialQuery={q}
      initialChips={parsed.chips}
      initialFilterAst={parsed.filter}
      dataSource={source}
    />
  );
}
