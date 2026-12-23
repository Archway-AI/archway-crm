import type { PoolClient } from 'pg';
import type {
  FieldSchema,
  FieldType,
  ObjectSchema,
  ValidationRuleSpec,
} from '@archwayai/crm-kernel-wasm';

export interface LoadedObjectMeta {
  slug: string;
  kind: 'standard' | 'custom';
  objectId: string | null;
  storageTable: string;
  validationRules: ValidationRuleSpec[];
  kernelSchema: ObjectSchema;
  customFieldsBySlug: Map<
    string,
    {
      id: string;
      slug: string;
      fieldType: string;
      isIndexed: boolean;
      isUnique: boolean;
      isRequired: boolean;
    }
  >;
}

const SCHEMA_META_TTL_MS = 30_000;
const SCHEMA_META_MAX_ENTRIES = 2_000;
const schemaMetaCache = new Map<string, { value: LoadedObjectMeta | null; expiresAt: number }>();

export function invalidateOrgSchemaMeta(orgId: string): void {
  const prefix = `${orgId}:`;
  for (const key of schemaMetaCache.keys()) {
    if (key.startsWith(prefix)) schemaMetaCache.delete(key);
  }
}

export function clearSchemaMetaCache(): void {
  schemaMetaCache.clear();
}

export function getCachedObjectMeta(orgId: string, slug: string): LoadedObjectMeta | null | undefined {
  const cacheKey = `${orgId}:${slug}`;
  const hit = schemaMetaCache.get(cacheKey);
  if (!hit) return undefined;
  if (hit.expiresAt > Date.now()) return hit.value;
  schemaMetaCache.delete(cacheKey);
  return undefined;
}

const STANDARD_SCHEMAS: Record<
  string,
  { table: string; fields: FieldSchema[] }
> = {
  company: {
    table: 'crm_companies',
    fields: [
      { slug: 'id', field_type: 'uuid', storage: { core_column: { column: 'id' } } },
      { slug: 'name', field_type: 'text', storage: { core_column: { column: 'name' } } },
      { slug: 'domain_norm', field_type: 'text', storage: { core_column: { column: 'domain_norm' } } },
      { slug: 'parent_company_id', field_type: 'uuid', storage: { core_column: { column: 'parent_company_id' } } },
      { slug: 'industry', field_type: 'text', storage: { core_column: { column: 'industry' } } },
      { slug: 'arr_cents', field_type: 'money', storage: { core_column: { column: 'arr_cents' } } },
      { slug: 'currency', field_type: 'text', storage: { core_column: { column: 'currency' } } },
      { slug: 'owner_id', field_type: 'text', storage: { core_column: { column: 'owner_id' } } },
      { slug: 'team_id', field_type: 'uuid', storage: { core_column: { column: 'team_id' } } },
      { slug: 'visibility_scope', field_type: 'select', storage: { core_column: { column: 'visibility_scope' } } },
      { slug: 'lifecycle_stage', field_type: 'select', storage: { core_column: { column: 'lifecycle_stage' } } },
      { slug: 'created_at', field_type: 'timestamptz', storage: { core_column: { column: 'created_at' } } },
      { slug: 'updated_at', field_type: 'timestamptz', storage: { core_column: { column: 'updated_at' } } },
    ],
  },
  person: {
    table: 'crm_people',
    fields: [
      { slug: 'id', field_type: 'uuid', storage: { core_column: { column: 'id' } } },
      { slug: 'first_name', field_type: 'text', storage: { core_column: { column: 'first_name' } } },
      { slug: 'last_name', field_type: 'text', storage: { core_column: { column: 'last_name' } } },
      { slug: 'primary_email_norm', field_type: 'email', storage: { core_column: { column: 'primary_email_norm' } } },
      { slug: 'title', field_type: 'text', storage: { core_column: { column: 'title' } } },
      { slug: 'company_id', field_type: 'uuid', storage: { core_column: { column: 'company_id' } } },
      { slug: 'owner_id', field_type: 'text', storage: { core_column: { column: 'owner_id' } } },
      { slug: 'team_id', field_type: 'uuid', storage: { core_column: { column: 'team_id' } } },
      { slug: 'visibility_scope', field_type: 'select', storage: { core_column: { column: 'visibility_scope' } } },
      { slug: 'relationship_score', field_type: 'number', storage: { core_column: { column: 'relationship_score' } } },
      { slug: 'last_contacted_at', field_type: 'timestamptz', storage: { core_column: { column: 'last_contacted_at' } } },
      { slug: 'created_at', field_type: 'timestamptz', storage: { core_column: { column: 'created_at' } } },
      { slug: 'updated_at', field_type: 'timestamptz', storage: { core_column: { column: 'updated_at' } } },
    ],
  },
  deal: {
    table: 'crm_deals',
    fields: [
      { slug: 'id', field_type: 'uuid', storage: { core_column: { column: 'id' } } },
      { slug: 'title', field_type: 'text', storage: { core_column: { column: 'title' } } },
      { slug: 'pipeline_slug', field_type: 'select', storage: { core_column: { column: 'pipeline_slug' } } },
      { slug: 'stage_slug', field_type: 'select', storage: { core_column: { column: 'stage_slug' } } },
      { slug: 'status', field_type: 'select', storage: { core_column: { column: 'status' } } },
      { slug: 'amount_cents', field_type: 'money', storage: { core_column: { column: 'amount_cents' } } },
      { slug: 'currency', field_type: 'text', storage: { core_column: { column: 'currency' } } },
      { slug: 'probability_bps', field_type: 'number', storage: { core_column: { column: 'probability_bps' } } },
      { slug: 'close_date', field_type: 'date', storage: { core_column: { column: 'close_date' } } },
      { slug: 'company_id', field_type: 'uuid', storage: { core_column: { column: 'company_id' } } },
      { slug: 'owner_id', field_type: 'text', storage: { core_column: { column: 'owner_id' } } },
      { slug: 'team_id', field_type: 'uuid', storage: { core_column: { column: 'team_id' } } },
      { slug: 'visibility_scope', field_type: 'select', storage: { core_column: { column: 'visibility_scope' } } },
      { slug: 'stage_entered_at', field_type: 'timestamptz', storage: { core_column: { column: 'stage_entered_at' } } },
      { slug: 'created_at', field_type: 'timestamptz', storage: { core_column: { column: 'created_at' } } },
      { slug: 'updated_at', field_type: 'timestamptz', storage: { core_column: { column: 'updated_at' } } },
    ],
  },
  quote: {
    table: 'crm_quotes',
    fields: [
      { slug: 'id', field_type: 'uuid', storage: { core_column: { column: 'id' } } },
      { slug: 'deal_id', field_type: 'uuid', storage: { core_column: { column: 'deal_id' } } },
      { slug: 'version_num', field_type: 'number', storage: { core_column: { column: 'version_num' } } },
      { slug: 'title', field_type: 'text', storage: { core_column: { column: 'title' } } },
      { slug: 'status', field_type: 'select', storage: { core_column: { column: 'status' } } },
      { slug: 'total_cents', field_type: 'money', storage: { core_column: { column: 'total_cents' } } },
      { slug: 'currency', field_type: 'text', storage: { core_column: { column: 'currency' } } },
      { slug: 'expires_at', field_type: 'timestamptz', storage: { core_column: { column: 'expires_at' } } },
      { slug: 'created_at', field_type: 'timestamptz', storage: { core_column: { column: 'created_at' } } },
    ],
  },
};

function toKernelFieldType(raw: string): FieldType {
  switch (raw) {
    case 'text':
    case 'select':
    case 'number':
    case 'money':
    case 'date':
    case 'timestamptz':
    case 'boolean':
    case 'uuid':
    case 'email':
    case 'phone':
    case 'url':
      return raw;
    default:
      return 'text';
  }
}

export async function loadObjectMeta(
  client: PoolClient,
  slug: string,
  orgId?: string,
): Promise<LoadedObjectMeta | null> {
  const cacheKey = orgId ? `${orgId}:${slug}` : null;
  if (cacheKey) {
    const hit = schemaMetaCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) {
      return hit.value;
    }
    if (hit) schemaMetaCache.delete(cacheKey);
  }

  const std = STANDARD_SCHEMAS[slug];
  // Single query combining crm_object_definitions + crm_field_definitions (eliminates 2nd RTT on cache miss)
  const objRes = await client.query<{
    id: string;
    kind: 'standard' | 'custom';
    storage_table: string;
    validation_rules_json: ValidationRuleSpec[];
    fields_json: Array<{
      id: string;
      slug: string;
      field_type: string;
      is_indexed: boolean;
      is_unique: boolean;
      is_required: boolean;
    }>;
  }>(
    `SELECT o.id, o.kind, o.storage_table, o.validation_rules_json,
            COALESCE(
              (SELECT jsonb_agg(jsonb_build_object(
                 'id', f.id,
                 'slug', f.slug,
                 'field_type', f.field_type,
                 'is_indexed', f.is_indexed,
                 'is_unique', f.is_unique,
                 'is_required', f.is_required
               ))
               FROM public.crm_field_definitions f
               WHERE f.org_id = o.org_id AND f.object_id = o.id),
              '[]'::jsonb
            ) AS fields_json
     FROM public.crm_object_definitions o
     WHERE o.slug = $1 AND o.is_active = true`,
    [slug],
  );

  const dbObj = objRes.rows[0];
  const customFieldsBySlug = new Map<
    string,
    {
      id: string;
      slug: string;
      fieldType: string;
      isIndexed: boolean;
      isUnique: boolean;
      isRequired: boolean;
    }
  >();

  const extraFields: FieldSchema[] = [];
  if (dbObj && Array.isArray(dbObj.fields_json)) {
    for (const f of dbObj.fields_json) {
      customFieldsBySlug.set(f.slug, {
        id: f.id,
        slug: f.slug,
        fieldType: f.field_type,
        isIndexed: f.is_indexed,
        isUnique: f.is_unique,
        isRequired: f.is_required,
      });
      extraFields.push({
        slug: f.slug,
        field_type: toKernelFieldType(f.field_type),
        storage:
          !std && f.is_indexed
            ? { indexed_custom: { field_id: f.id } }
            : 'jsonb_custom',
      });
    }
  }

  let loaded: LoadedObjectMeta | null = null;
  if (std) {
    loaded = {
      slug,
      kind: 'standard',
      objectId: dbObj?.id ?? null,
      storageTable: std.table,
      validationRules: dbObj?.validation_rules_json ?? [],
      kernelSchema: {
        slug,
        kind: { standard: { table: std.table } },
        fields: [...std.fields, ...extraFields],
      },
      customFieldsBySlug,
    };
  } else if (dbObj) {
    const coreCustomCols: FieldSchema[] = [
      { slug: 'id', field_type: 'uuid', storage: { core_column: { column: 'id' } } },
      { slug: 'display_name', field_type: 'text', storage: { core_column: { column: 'display_name' } } },
      { slug: 'owner_id', field_type: 'text', storage: { core_column: { column: 'owner_id' } } },
      { slug: 'team_id', field_type: 'uuid', storage: { core_column: { column: 'team_id' } } },
      { slug: 'visibility_scope', field_type: 'select', storage: { core_column: { column: 'visibility_scope' } } },
      { slug: 'created_at', field_type: 'timestamptz', storage: { core_column: { column: 'created_at' } } },
      { slug: 'updated_at', field_type: 'timestamptz', storage: { core_column: { column: 'updated_at' } } },
    ];
    loaded = {
      slug,
      kind: 'custom',
      objectId: dbObj.id,
      storageTable: 'crm_custom_records',
      validationRules: dbObj.validation_rules_json ?? [],
      kernelSchema: {
        slug,
        kind: { custom: { object_id: dbObj.id } },
        fields: [...coreCustomCols, ...extraFields],
      },
      customFieldsBySlug,
    };
  }

  if (cacheKey) {
    if (schemaMetaCache.size >= SCHEMA_META_MAX_ENTRIES) {
      const oldestKey = schemaMetaCache.keys().next().value;
      if (oldestKey !== undefined) schemaMetaCache.delete(oldestKey);
    }
    schemaMetaCache.set(cacheKey, { value: loaded, expiresAt: Date.now() + SCHEMA_META_TTL_MS });
  }
  return loaded;
}
