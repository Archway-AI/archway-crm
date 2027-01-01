import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { CANONICAL_DEFAULT_PIPELINE_ORDER_SQL } from './default-pipeline.js';
import { createCrmPool, withOrgReadQuery } from './pool.js';
import { CrmRepository, type ActorContext } from './repository.js';

export const DEFAULT_STARTER_PACK_SLUG = 'b2b-core';
const PACK_SLUG_RE = /^[a-z0-9-]+$/;
const DEFAULT_PACKS_DIR = fileURLToPath(new URL('../../../packs', import.meta.url));
const DEMO_RECORDS_UNSUPPORTED_MESSAGE =
  'packages/db/src/seed.ts bootstraps empty workspace schema and pipeline metadata only and does not seed demo records; use `node packages/cli/dist/index.js seed` (or `./deploy/single-host/up.sh --seed`) to seed demo records.';
const ALLOWED_CLI_FLAGS = new Set(['database-url', 'org', 'pack']);

export interface BootstrapWorkspaceOptions {
  readonly orgId: string;
  readonly packSlug?: string;
  readonly includeDemoRecords?: boolean;
  readonly actorId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly packsDir?: string;
}

export interface BootstrapWorkspaceResult {
  readonly ok: true;
  readonly orgId: string;
  readonly packSlug: string;
  readonly includeDemoRecords: false;
  readonly appliedPack: boolean;
  readonly alreadyInitialized: boolean;
  readonly revision: string | null;
  readonly pipelineCount: number;
  readonly defaultPipelineSlug: string | null;
  readonly seededDemoRecords: false;
}

interface WorkspaceInitProbeRow {
  active_pipeline_count: number;
  default_pipeline_slug: string | null;
  latest_revision: string | null;
}

/**
 * Parses `CRM_SEED_DEMO_RECORDS` fail-closed.
 * Returns false when unset, empty, `0`, or `false`; returns true for `1` or `true`.
 */
export function parseSeedDemoRecordsFlag(raw: string | undefined): boolean {
  const trimmed = raw?.trim().toLowerCase() ?? '';
  if (trimmed === '' || trimmed === '0' || trimmed === 'false') return false;
  if (trimmed === '1' || trimmed === 'true') return true;
  throw new Error("CRM_SEED_DEMO_RECORDS must be '0', '1', 'false', or 'true'");
}

export function resolveIncludeDemoRecords(
  includeDemoRecords: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (includeDemoRecords !== undefined) return includeDemoRecords;
  return parseSeedDemoRecordsFlag(env.CRM_SEED_DEMO_RECORDS);
}

export function loadStarterPackJson(
  packSlug: string = DEFAULT_STARTER_PACK_SLUG,
  packsDir: string = DEFAULT_PACKS_DIR,
): unknown {
  const trimmed = packSlug.trim();
  if (!PACK_SLUG_RE.test(trimmed)) {
    throw new Error(`Invalid starter pack slug '${packSlug}' (expected lowercase letters, digits, and hyphens)`);
  }
  const packPath = path.resolve(packsDir, `${trimmed}.crm.json`);
  return JSON.parse(readFileSync(packPath, 'utf8'));
}

async function probeWorkspaceInitialization(pool: Pool, orgId: string): Promise<WorkspaceInitProbeRow> {
  const res = await withOrgReadQuery<WorkspaceInitProbeRow>(
    pool,
    orgId,
    `SELECT
       (SELECT COUNT(*)::int FROM public.crm_pipelines WHERE archived_at IS NULL) AS active_pipeline_count,
       (SELECT slug
        FROM public.crm_pipelines
        WHERE archived_at IS NULL
        ORDER BY ${CANONICAL_DEFAULT_PIPELINE_ORDER_SQL}
        LIMIT 1) AS default_pipeline_slug,
       (SELECT revision
        FROM public.crm_config_revisions
        ORDER BY applied_at DESC, id DESC
        LIMIT 1) AS latest_revision`,
  );
  return (
    res.rows[0] ?? {
      active_pipeline_count: 0,
      default_pipeline_slug: null,
      latest_revision: null,
    }
  );
}

/**
 * Idempotently bootstraps an empty CRM workspace with the starter metadata pack
 * (objects, fields, relations, default `sales` pipeline + stages with probabilities,
 * default views/lists/teams) without inserting demo companies, people, deals, quotes,
 * activities, or cadences.
 *
 * Safe to run repeatedly across restarts/upgrades: if the workspace already has an
 * active pipeline or a recorded config revision, existing operator customizations
 * are preserved untouched.
 */
export async function bootstrapWorkspace(
  pool: Pool,
  opts: BootstrapWorkspaceOptions,
): Promise<BootstrapWorkspaceResult> {
  const packSlug = opts.packSlug?.trim() || DEFAULT_STARTER_PACK_SLUG;
  const includeDemoRecords = resolveIncludeDemoRecords(opts.includeDemoRecords, opts.env);
  if (includeDemoRecords) {
    throw new Error(DEMO_RECORDS_UNSUPPORTED_MESSAGE);
  }
  const existing = await probeWorkspaceInitialization(pool, opts.orgId);

  if (existing.active_pipeline_count > 0 || existing.latest_revision !== null) {
    return {
      ok: true,
      orgId: opts.orgId,
      packSlug,
      includeDemoRecords: false,
      appliedPack: false,
      alreadyInitialized: true,
      revision: existing.latest_revision,
      pipelineCount: Number(existing.active_pipeline_count),
      defaultPipelineSlug: existing.default_pipeline_slug,
      seededDemoRecords: false,
    };
  }

  const pack = loadStarterPackJson(packSlug, opts.packsDir);
  const repo = new CrmRepository(pool);
  const ctx: ActorContext = {
    orgId: opts.orgId,
    actorId: opts.actorId ?? 'system_bootstrap',
    actorKind: 'person',
    sourceKind: 'cli',
    role: 'admin',
  };

  const applied = await repo.applyConfigPack(ctx, pack, { dryRun: false });
  const after = await probeWorkspaceInitialization(pool, opts.orgId);

  return {
    ok: true,
    orgId: opts.orgId,
    packSlug,
    includeDemoRecords: false,
    appliedPack: applied.applied,
    alreadyInitialized: false,
    revision: applied.revision,
    pipelineCount: Number(after.active_pipeline_count),
    defaultPipelineSlug: after.default_pipeline_slug,
    seededDemoRecords: false,
  };
}

function parseCliFlags(argv: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[arg.slice(2)] = next;
        i += 1;
      } else {
        flags[arg.slice(2)] = true;
      }
    }
  }
  return flags;
}

export async function runWorkspaceBootstrapCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const flags = parseCliFlags(argv);
  if ('demo-records' in flags) {
    throw new Error(DEMO_RECORDS_UNSUPPORTED_MESSAGE);
  }
  for (const key of Object.keys(flags)) {
    if (!ALLOWED_CLI_FLAGS.has(key)) {
      throw new Error(
        `Unknown option '--${key}'. Usage: node packages/db/dist/seed.js --database-url <appUrl> [--org <orgId>] [--pack b2b-core]`,
      );
    }
  }
  if (resolveIncludeDemoRecords(undefined, env)) {
    throw new Error(DEMO_RECORDS_UNSUPPORTED_MESSAGE);
  }

  const dbUrl = typeof flags['database-url'] === 'string' ? flags['database-url'] : env.DATABASE_URL;
  if (!dbUrl) {
    console.error(
      'Usage: node packages/db/dist/seed.js --database-url <appUrl> [--org <orgId>] [--pack b2b-core]',
    );
    return 2;
  }

  const orgId = typeof flags.org === 'string' ? flags.org : (env.ARCHWAY_CRM_ORG_ID ?? 'org_demo');
  const packSlug = typeof flags.pack === 'string' ? flags.pack : DEFAULT_STARTER_PACK_SLUG;

  const pool = createCrmPool(dbUrl);
  try {
    const result = await bootstrapWorkspace(pool, {
      orgId,
      packSlug,
      env,
    });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } finally {
    await pool.end();
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]!) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runWorkspaceBootstrapCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
