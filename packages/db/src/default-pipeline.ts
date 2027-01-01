import type { PoolClient } from 'pg';

/**
 * Canonical default-pipeline ordering shared by board display, migrations,
 * inbound routing, bootstrap probes, and pipeline archival fallback.
 */
export const CANONICAL_DEFAULT_PIPELINE_ORDER_SQL =
  'is_default DESC, display_order ASC, created_at ASC, slug ASC';

export function canonicalDefaultPipelineOrderSql(alias?: string): string {
  if (!alias) return CANONICAL_DEFAULT_PIPELINE_ORDER_SQL;
  return `${alias}.is_default DESC, ${alias}.display_order ASC, ${alias}.created_at ASC, ${alias}.slug ASC`;
}

export interface DefaultPipelineRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  currency: string;
  display_order: number;
  is_default: boolean;
}

export async function resolveDefaultPipelineTx(
  client: PoolClient,
  explicitSlug?: string | null,
): Promise<DefaultPipelineRow | null> {
  const normalizedSlug = explicitSlug?.trim() || null;
  const res = await client.query<DefaultPipelineRow>(
    `SELECT id, slug, name, description, currency, display_order, is_default
     FROM public.crm_pipelines
     WHERE archived_at IS NULL
       AND (($1::text IS NOT NULL AND slug = $1) OR $1::text IS NULL)
     ORDER BY ${CANONICAL_DEFAULT_PIPELINE_ORDER_SQL}
     LIMIT 1`,
    [normalizedSlug],
  );
  return res.rows[0] ?? null;
}
