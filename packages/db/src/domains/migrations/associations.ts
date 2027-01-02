import { disambiguateListSlug } from '@archwayai/crm-contracts';
import type { MigrationTxContext } from './types.js';

export async function migrateAssociationsAndAuditTx(txCtx: MigrationTxContext): Promise<{
  lists: number;
  listEntries: number;
  listsPlanned: number;
  listMembershipsPlanned: number;
}> {
  const {
    client,
    ctx,
    migCtx,
    input,
    dryRun,
    importBatchId,
    bundle,
    warnings,
    pendingRecordLinks,
    personIdByEmail,
    dryPersonKeyByEmail,
    auditObjSlugs,
    auditRecIds,
    auditActions,
    auditChanges,
  } = txCtx;

  let listsCount = 0;
  let listEntries = 0;
  let listsPlanned = 0;
  let listMembershipsPlanned = 0;

  // Resolve list slugs against existing org lists across ALL target objects
  // (public.crm_lists enforces UNIQUE (org_id, slug) org-wide) so distinct
  // display names or non-person lists never collide with or receive person entries.
  const resolvedListAssignments: Array<{ listSlug: string; listName: string; email: string }> = [];
  if (bundle.listAssignments.length > 0) {
    const existingListsRes = await client.query<{
      id: string;
      slug: string;
      name: string;
      target_object_slug: string;
    }>(`SELECT id, slug, name, target_object_slug FROM public.crm_lists`);
    const existingBySlug = new Map(existingListsRes.rows.map((r) => [r.slug, r]));
    const existingByCanonicalName = new Map<
      string,
      { id: string; slug: string; name: string; target_object_slug: string }
    >();
    for (const r of existingListsRes.rows) {
      if (r.target_object_slug !== 'person') continue;
      const canon = r.name.trim().toLowerCase();
      if (!existingByCanonicalName.has(canon)) existingByCanonicalName.set(canon, r);
    }
    const takenSlugs = new Set<string>(existingBySlug.keys());
    const resolvedSlugByCanonicalName = new Map<string, { slug: string; name: string }>();

    for (const assign of bundle.listAssignments) {
      const trimmedName = assign.listName.trim();
      const canon = trimmedName.toLowerCase();
      let resolved = resolvedSlugByCanonicalName.get(canon);
      if (!resolved) {
        const byName = existingByCanonicalName.get(canon);
        if (byName) {
          resolved = { slug: byName.slug, name: byName.name };
        } else {
          const ownerBySlug = existingBySlug.get(assign.listSlug);
          if (ownerBySlug && ownerBySlug.target_object_slug !== 'person') {
            const newSlug = disambiguateListSlug(trimmedName, takenSlugs, assign.listSlug);
            takenSlugs.add(newSlug);
            resolved = { slug: newSlug, name: trimmedName };
            warnings.push(
              `${input.source}: List slug collision disambiguated against existing ${ownerBySlug.target_object_slug} list "${ownerBySlug.name}": "${trimmedName}" -> "${newSlug}" (slug "${assign.listSlug}" already belongs to ${ownerBySlug.target_object_slug})`,
            );
          } else if (ownerBySlug && ownerBySlug.name.trim().toLowerCase() !== canon) {
            const newSlug = disambiguateListSlug(trimmedName, takenSlugs, assign.listSlug);
            takenSlugs.add(newSlug);
            resolved = { slug: newSlug, name: trimmedName };
            warnings.push(
              `${input.source}: List slug collision disambiguated: "${trimmedName}" -> "${newSlug}" (existing list "${ownerBySlug.name}" already uses slug "${assign.listSlug}")`,
            );
          } else if (takenSlugs.has(assign.listSlug) && !ownerBySlug) {
            const newSlug = disambiguateListSlug(trimmedName, takenSlugs, assign.listSlug);
            takenSlugs.add(newSlug);
            resolved = { slug: newSlug, name: trimmedName };
            warnings.push(
              `${input.source}: List slug collision disambiguated: "${trimmedName}" -> "${newSlug}" (slug "${assign.listSlug}" already claimed)`,
            );
          } else {
            takenSlugs.add(assign.listSlug);
            resolved = { slug: assign.listSlug, name: trimmedName };
          }
        }
        resolvedSlugByCanonicalName.set(canon, resolved);
      }
      resolvedListAssignments.push({
        listSlug: resolved.slug,
        listName: resolved.name,
        email: assign.email,
      });
    }
  }

  if (dryRun) {
    const existingListSlugs = new Set<string>();
    const existingListIdBySlug = new Map<string, string>();
    if (resolvedListAssignments.length > 0) {
      const exRes = await client.query<{ id: string; slug: string }>(
        `SELECT id, slug FROM public.crm_lists WHERE slug = ANY($1::text[])`,
        [[...new Set(resolvedListAssignments.map((a) => a.listSlug))]],
      );
      for (const r of exRes.rows) {
        existingListSlugs.add(r.slug);
        existingListIdBySlug.set(r.slug, r.id);
      }
    }
    const existingEntryKeys = new Set<string>();
    const existingListIds = [...existingListIdBySlug.values()];
    if (existingListIds.length > 0) {
      const exEntryRes = await client.query<{ list_id: string; record_id: string }>(
        `SELECT list_id, record_id FROM public.crm_list_entries WHERE list_id = ANY($1::uuid[])`,
        [existingListIds],
      );
      for (const r of exEntryRes.rows) {
        existingEntryKeys.add(`${r.list_id}:${r.record_id}`);
      }
    }

    const plannedLists = new Map<string, string>();
    const plannedMemberships = new Set<string>();
    for (const assign of resolvedListAssignments) {
      const lowerEmail = assign.email.toLowerCase();
      const existingPersonId = personIdByEmail.get(lowerEmail);
      const personKey = existingPersonId ?? dryPersonKeyByEmail.get(lowerEmail);
      if (!personKey) continue;
      if (!existingListSlugs.has(assign.listSlug)) {
        plannedLists.set(assign.listSlug, assign.listName);
      }
      const existingListId = existingListIdBySlug.get(assign.listSlug);
      if (existingListId && existingPersonId && existingEntryKeys.has(`${existingListId}:${existingPersonId}`)) {
        continue;
      }
      plannedMemberships.add(`${assign.listSlug}:${personKey}`);
    }
    listsPlanned = plannedLists.size;
    listMembershipsPlanned = plannedMemberships.size;
  }

  if (!dryRun) {
    const secondaryLinks = [...pendingRecordLinks.values()];
    if (secondaryLinks.length > 0) {
      const linkRes = await client.query<{ id: string; created_at: string }>(
        `INSERT INTO public.crm_record_links
           (org_id, relation_slug, source_object_slug, source_record_id, target_object_slug, target_record_id, role, metadata_json)
         SELECT $1, u.relation_slug, u.source_object_slug, u.source_record_id, u.target_object_slug, u.target_record_id, u.role, u.metadata_json
         FROM unnest(
           $2::text[], $3::text[], $4::uuid[], $5::text[], $6::uuid[], $7::text[], $8::jsonb[]
         ) AS u(relation_slug, source_object_slug, source_record_id, target_object_slug, target_record_id, role, metadata_json)
         ON CONFLICT (org_id, relation_slug, source_record_id, target_record_id) DO NOTHING
         RETURNING id, created_at::text`,
        [
          ctx.orgId,
          secondaryLinks.map((l) => l.relationSlug),
          secondaryLinks.map((l) => l.sourceObjectSlug),
          secondaryLinks.map((l) => l.sourceRecordId),
          secondaryLinks.map((l) => l.targetObjectSlug),
          secondaryLinks.map((l) => l.targetRecordId),
          secondaryLinks.map((l) => l.role),
          secondaryLinks.map((l) => JSON.stringify(l.metadata)),
        ],
      );
      for (const lr of linkRes.rows) {
        txCtx.jobItems?.push({
          entityType: 'record_link',
          action: 'created',
          recordId: lr.id,
          sourceRowNumber: null,
          sourceExternalId: null,
          beforeSnapshot: null,
          recordUpdatedAtAfter: lr.created_at,
        });
      }
    }

    const uniqueLists = new Map<string, string>();
    const validAssignments: Array<{ listSlug: string; personId: string }> = [];
    for (const assign of resolvedListAssignments) {
      const personId = personIdByEmail.get(assign.email.toLowerCase());
      if (!personId) continue;
      uniqueLists.set(assign.listSlug, assign.listName);
      validAssignments.push({ listSlug: assign.listSlug, personId });
    }

    if (uniqueLists.size > 0) {
      const listSlugs = [...uniqueLists.keys()];
      const listNames = listSlugs.map((s) => uniqueLists.get(s)!);
      const lRes = await client.query<{
        id: string;
        slug: string;
        target_object_slug: string;
        inserted: boolean;
        updated_at: string;
      }>(
        `INSERT INTO public.crm_lists (org_id, slug, name, target_object_slug)
         SELECT $1, u.slug, u.name, 'person'
         FROM unnest($2::text[], $3::text[]) AS u(slug, name)
         ON CONFLICT (org_id, slug) DO UPDATE SET name = public.crm_lists.name
         RETURNING id, slug, target_object_slug, (xmax = 0) AS inserted, updated_at::text`,
        [ctx.orgId, listSlugs, listNames],
      );
      const listIdBySlug = new Map<string, string>();
      for (const r of lRes.rows) {
        if (r.target_object_slug !== 'person') {
          warnings.push(
            `${input.source}: Skipped list "${r.slug}" because it belongs to ${r.target_object_slug}, not person`,
          );
          continue;
        }
        listIdBySlug.set(r.slug, r.id);
        if (r.inserted) {
          txCtx.jobItems?.push({
            entityType: 'list',
            action: 'created',
            recordId: r.id,
            sourceRowNumber: null,
            sourceExternalId: r.slug,
            beforeSnapshot: null,
            recordUpdatedAtAfter: r.updated_at,
          });
        }
      }
      const dedupedEntries = new Map<string, { listId: string; personId: string }>();
      for (const a of validAssignments) {
        const listId = listIdBySlug.get(a.listSlug);
        if (!listId) continue;
        dedupedEntries.set(`${listId}:${a.personId}`, { listId, personId: a.personId });
      }
      const entries = [...dedupedEntries.values()];
      if (entries.length > 0) {
        const entryRes = await client.query<{ id: string; updated_at: string }>(
          `INSERT INTO public.crm_list_entries (org_id, list_id, record_id, entry_values_json, added_by)
           SELECT $1, u.list_id, u.record_id, $4::jsonb, $5
           FROM unnest($2::uuid[], $3::uuid[]) AS u(list_id, record_id)
           ON CONFLICT (org_id, list_id, record_id) DO NOTHING
           RETURNING id, updated_at::text`,
          [
            ctx.orgId,
            entries.map((e) => e.listId),
            entries.map((e) => e.personId),
            JSON.stringify({ migrated_from: input.source, import_batch_id: importBatchId }),
            ctx.actorId,
          ],
        );
        for (const er of entryRes.rows) {
          txCtx.jobItems?.push({
            entityType: 'list_entry',
            action: 'created',
            recordId: er.id,
            sourceRowNumber: null,
            sourceExternalId: null,
            beforeSnapshot: null,
            recordUpdatedAtAfter: er.updated_at,
          });
        }
        listEntries = entryRes.rows.length;
      }
      listsCount = listIdBySlug.size;
    }

    if (auditRecIds.length > 0) {
      await client.query(
        `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
         SELECT $1, u.obj_slug, u.rec_id, u.action, 'bulk', $6, $7, $8, u.changes
         FROM unnest($2::text[], $3::uuid[], $4::text[], $5::jsonb[]) AS u(obj_slug, rec_id, action, changes)`,
        [
          ctx.orgId,
          auditObjSlugs,
          auditRecIds,
          auditActions,
          auditChanges,
          migCtx.actorKind,
          migCtx.actorId,
          migCtx.ledgerReceiptId ?? null,
        ],
      );
    }
  }

  return {
    lists: listsCount,
    listEntries,
    listsPlanned,
    listMembershipsPlanned,
  };
}
