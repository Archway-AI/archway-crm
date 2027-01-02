import { NextResponse } from 'next/server';
import {
  DEMO_COMPANIES,
  DEMO_METADATA,
  DEMO_OWNERS,
  DEMO_PEOPLE,
} from '@/lib/demo-data';
import { previewError, type PreviewRequestContext } from '@/lib/preview-simulator/types';

export function handleListsAndMergesPreview(ctx: PreviewRequestContext): Response | null {
  const { req, joined, parsedBody, actorId } = ctx;

  const listDetailMatch = joined.match(/^lists\/([^/]+)$/);

  if (listDetailMatch && req.method === 'GET') {
    const slug = decodeURIComponent(listDetailMatch[1]!);
    const found = DEMO_METADATA.lists.find((l) => l.slug === slug);
    if (!found) return previewError(404, 'LIST_NOT_FOUND', `List '${slug}' not found`);
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        list: {
          ...found,
          description: (found as Record<string, unknown>).description ?? null,
          attributes_schema: Array.isArray((found as Record<string, unknown>).attributes_schema)
            ? (found as Record<string, unknown>).attributes_schema
            : [],
          attributes_schema_json: Array.isArray((found as Record<string, unknown>).attributes_schema)
            ? (found as Record<string, unknown>).attributes_schema
            : [],
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const listAttrsMatch = joined.match(/^lists\/([^/]+)\/attributes$/);

  if (listAttrsMatch && req.method === 'PATCH') {
    const slug = decodeURIComponent(listAttrsMatch[1]!);
    const found = DEMO_METADATA.lists.find((l) => l.slug === slug);
    if (!found) return previewError(404, 'LIST_NOT_FOUND', `List '${slug}' not found`);
    const attrs = Array.isArray(parsedBody.attributes_schema) ? parsedBody.attributes_schema : [];
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        list: {
          ...found,
          name: typeof parsedBody.name === 'string' ? parsedBody.name : found.name,
          description: parsedBody.description !== undefined ? parsedBody.description : null,
          attributes_schema: attrs,
          attributes_schema_json: attrs,
          updated_at: new Date().toISOString(),
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const listEntriesMatch = joined.match(/^lists\/([^/]+)\/entries$/);

  if (listEntriesMatch && req.method === 'GET') {
    const slug = decodeURIComponent(listEntriesMatch[1]!);
    const found = DEMO_METADATA.lists.find((l) => l.slug === slug);
    if (!found) return previewError(404, 'LIST_NOT_FOUND', `List '${slug}' not found`);
    const rawEntries = Array.isArray((found as Record<string, unknown>).entries)
      ? ((found as Record<string, unknown>).entries as Array<Record<string, unknown>>)
      : [];
    const hydrated = rawEntries.map((e, idx) => ({
      entry_id: `preview-entry-${slug}-${idx}`,
      record_id: String(e.record_id),
      name: e.label,
      first_name: e.label,
      title: e.label,
      entry_values_json: e.values ?? {},
      added_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      score: typeof e.warmth === 'number' ? e.warmth : 72,
      tier: 'strong',
      touch_count: 6,
      last_inbound_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      last_outbound_at: new Date(Date.now() - 86_400_000).toISOString(),
      response_rate_bps: 7500,
    }));
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        list: {
          ...found,
          attributes_schema: Array.isArray((found as Record<string, unknown>).attributes_schema)
            ? (found as Record<string, unknown>).attributes_schema
            : [],
        },
        entries: hydrated,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (listEntriesMatch && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        entry: { list_slug: listEntriesMatch[1], record_id: parsedBody.record_id, added: true },
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const removeListEntryMatch = joined.match(/^lists\/([^/]+)\/entries\/([^/]+)$/);

  if (removeListEntryMatch && req.method === 'PATCH') {
    const slug = decodeURIComponent(removeListEntryMatch[1]!);
    const recordId = decodeURIComponent(removeListEntryMatch[2]!);
    const found = DEMO_METADATA.lists.find((l) => l.slug === slug);
    const patchValues =
      parsedBody.entry_values && typeof parsedBody.entry_values === 'object'
        ? (parsedBody.entry_values as Record<string, unknown>)
        : {};
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        list: found ?? { slug },
        entry: {
          entry_id: `preview-entry-${slug}-${recordId}`,
          record_id: recordId,
          entry_values_json: patchValues,
          updated_at: new Date().toISOString(),
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (removeListEntryMatch && req.method === 'DELETE') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        removed: true,
        list_slug: removeListEntryMatch[1],
        record_id: removeListEntryMatch[2],
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const duplicatesMatch = joined.match(/^objects\/([a-z0-9_]+)\/duplicates$/);

  if (duplicatesMatch && req.method === 'GET') {
    const slug = duplicatesMatch[1]!;
    if (slug === 'company') {
      const northstar = DEMO_COMPANIES[0]!;
      return NextResponse.json({
        ok: true,
        previewMode: true,
        object_slug: 'company',
        count: 1,
        candidates: [
          {
            object_slug: 'company',
            score_bps: 9100,
            match_band: 'high',
            reason: 'Matched normalized domain and fuzzy company name (91%)',
            winner: northstar,
            loser: {
              ...northstar,
              id: '01944444-1000-7000-8000-000000000099',
              name: 'Northstar Roasters LLC',
              industry: 'Craft Coffee Roasters',
              arr_cents: 45000000,
              ...DEMO_OWNERS.marcus,
            },
            differing_fields: ['name', 'industry', 'arr_cents', 'owner_id'],
          },
        ],
      });
    }
    if (slug === 'person') {
      const maya = DEMO_PEOPLE[0]!;
      return NextResponse.json({
        ok: true,
        previewMode: true,
        object_slug: 'person',
        count: 1,
        candidates: [
          {
            object_slug: 'person',
            score_bps: 9400,
            match_band: 'high',
            reason: 'Matched full name and corporate email domain (94%)',
            winner: maya,
            loser: {
              ...maya,
              id: '01944444-2000-7000-8000-000000000099',
              title: 'SVP Wholesale & Supply Chain',
              primary_email_norm: 'm.chen@example.com',
              ...DEMO_OWNERS.marcus,
            },
            differing_fields: ['title', 'primary_email_norm', 'owner_id'],
          },
        ],
      });
    }
    return NextResponse.json({ ok: true, previewMode: true, object_slug: slug, count: 0, candidates: [] });
  }

  const mergeMatch = joined.match(/^objects\/([a-z0-9_]+)\/merge$/);

  if (mergeMatch && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        merge_id: crypto.randomUUID(),
        winnerId: parsedBody.winner_id,
        loserId: parsedBody.loser_id,
        redirectRecorded: true,
        appliedFields: Object.keys((parsedBody.winning_fields as Record<string, unknown> | undefined) ?? {}),
        undoable: true,
        merged_at: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (joined === 'records/merges' && req.method === 'GET') {
    const objectSlugFilter = req.nextUrl.searchParams.get('object_slug');
    const northstar = DEMO_COMPANIES[0]!;
    const sampleMerges = [
      {
        id: '01950000-0000-7000-8000-00000000c001',
        org_id: 'org_demo',
        object_slug: 'company',
        winner_id: String(northstar.id),
        loser_id: '01944444-1000-7000-8000-000000000099',
        winner_label: String(northstar.name),
        loser_label: 'Northstar Roasters LLC',
        status: 'applied',
        reason: 'Side-by-side duplicate domain merge',
        winner_before_json: { name: northstar.name, domain_norm: northstar.domain_norm },
        loser_before_json: { name: 'Northstar Roasters LLC', domain_norm: northstar.domain_norm },
        winner_updated_at_after: new Date().toISOString(),
        applied_fields_json: ['industry'],
        repointed_json: { activity_ids: [], deal_company_ids: [] },
        merged_by: actorId,
        merged_at: new Date().toISOString(),
        undone_by: null,
        undone_at: null,
      },
    ].filter((m) => !objectSlugFilter || m.object_slug === objectSlugFilter);
    return NextResponse.json(
      { ok: true, previewMode: true, merges: sampleMerges },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const undoMergeMatch = joined.match(/^records\/merges\/([^/]+)\/undo$/);

  if (undoMergeMatch && req.method === 'POST') {
    const mergeId = decodeURIComponent(undoMergeMatch[1]!);
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        snapshot_id: mergeId,
        merge_id: mergeId,
        status: 'undone',
        object_slug: 'company',
        winner_id: String(DEMO_COMPANIES[0]!.id),
        loser_id: '01944444-1000-7000-8000-000000000099',
        restored_winner: true,
        restored_loser: true,
        restored_links_count: 1,
        compliance_preserved: true,
        already_undone: false,
        conflicts: parsedBody.force ? ['winner_modified_post_merge_forced'] : [],
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  return null;
}
