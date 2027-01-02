import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import {
  CsvChunkRowTooLargeError,
  DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES,
  DEFAULT_MIGRATION_V2_CHUNK_MAX_ROWS,
  isValidIanaTimeZone,
  slugSchema,
  splitCsvIntoChunks,
  type MigrationDateFormat,
  type MigrationNumberFormat,
  type MigrationV2ChunkEntityType,
  type MigrationV2Source,
} from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import {
  createCrmPool,
  CrmMigrationV2Repository,
  CrmPhase4Repository,
  CrmRepository,
} from '@archwayai/crm-db';

export interface CliImportDependencies {
  fetchImpl?: typeof fetch;
  resolveApiUrl: (flags: Record<string, string | boolean>) => string;
  parseBooleanFlag: (
    name: string,
    raw: string | boolean | undefined,
  ) => { ok: true; value: boolean } | { ok: false; error: string };
}

const VALID_SOURCES = new Set<MigrationV2Source>([
  'salesforce',
  'hubspot',
  'folk',
  'attio',
  'apollo',
  'generic',
]);

const DEFAULT_CHUNK_ROWS = DEFAULT_MIGRATION_V2_CHUNK_MAX_ROWS;
const DEFAULT_CHUNK_BYTES = DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES;

function readJsonMapFlag(
  flagName: string,
  raw: string | boolean | undefined,
): { ok: true; value?: Record<string, string> } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: `--${flagName} requires a path to a JSON object file` };
  }
  try {
    const parsed = JSON.parse(readFileSync(raw.trim(), 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: `--${flagName} file must contain a JSON key-value object` };
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== 'string') {
        return { ok: false, error: `--${flagName} entry "${k}" must map to a string value` };
      }
      out[k] = v;
    }
    return { ok: true, value: out };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to read --${flagName} JSON file "${raw}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function buildAuthHeaders(token: string, orgId?: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(orgId ? { 'x-archway-org-id': orgId } : {}),
  };
}

export async function runCliImportCommand(
  args: string[],
  flags: Record<string, string | boolean>,
  deps: CliImportDependencies,
): Promise<number> {
  const fetchFn = deps.fetchImpl ?? fetch;
  const subcommand = args[0];

  // =========================================================================
  // 1. archway-crm import status <jobId>
  // =========================================================================
  if (subcommand === 'status') {
    const jobId = args[1]?.trim();
    if (!jobId) {
      console.error(
        'Usage: archway-crm import status <jobId> [--api-url <url>] [--token <token>] [--org <orgId>] [--reconciliation-out <file.json>]',
      );
      return 2;
    }
    const apiUrl = deps.resolveApiUrl(flags);
    const token = typeof flags.token === 'string' ? flags.token : (process.env.ARCHWAY_CRM_TOKEN ?? '');
    const orgId = typeof flags.org === 'string' ? flags.org : process.env.ARCHWAY_CRM_ORG_ID;
    const headers = buildAuthHeaders(token, orgId);

    const detailRes = await fetchFn(`${apiUrl}/v1/migrations/jobs/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      headers,
    });
    const detailJson = (await detailRes.json().catch(() => null)) as Record<string, unknown> | null;
    if (!detailRes.ok || !detailJson?.ok) {
      console.log(JSON.stringify(detailJson ?? { ok: false, status: detailRes.status }, null, 2));
      return 1;
    }

    const recRes = await fetchFn(`${apiUrl}/v1/migrations/jobs/${encodeURIComponent(jobId)}/reconciliation`, {
      method: 'GET',
      headers,
    });
    const recJson = (await recRes.json().catch(() => null)) as Record<string, unknown> | null;
    const reconciliation = recRes.ok && recJson?.ok ? recJson.reconciliation : null;

    if (typeof flags['reconciliation-out'] === 'string' && flags['reconciliation-out'].trim() && reconciliation) {
      writeFileSync(flags['reconciliation-out'].trim(), JSON.stringify(reconciliation, null, 2), 'utf8');
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          job: detailJson.job,
          chunks: detailJson.chunks,
          items_summary: detailJson.items_summary,
          reconciliation,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  // =========================================================================
  // 2. archway-crm import rollback <jobId> [--force] [--skip-modified] [--force-skip-modified] [--dry-run]
  // =========================================================================
  if (subcommand === 'rollback') {
    const jobId = args[1]?.trim();
    if (!jobId) {
      console.error(
        'Usage: archway-crm import rollback <jobId> [--force] [--skip-modified] [--force-skip-modified] [--dry-run] [--reason <text>] [--warrant <token>] [--api-url <url>] [--token <token>] [--org <orgId>]',
      );
      return 2;
    }
    const parsedForce = deps.parseBooleanFlag('force', flags.force);
    if (!parsedForce.ok) {
      console.error(parsedForce.error);
      return 2;
    }
    const parsedSkipModified = deps.parseBooleanFlag('skip-modified', flags['skip-modified']);
    if (!parsedSkipModified.ok) {
      console.error(parsedSkipModified.error);
      return 2;
    }
    const parsedForceSkip = deps.parseBooleanFlag('force-skip-modified', flags['force-skip-modified']);
    if (!parsedForceSkip.ok) {
      console.error(parsedForceSkip.error);
      return 2;
    }
    const parsedDryRun = deps.parseBooleanFlag('dry-run', flags['dry-run']);
    if (!parsedDryRun.ok) {
      console.error(parsedDryRun.error);
      return 2;
    }
    const reason = typeof flags.reason === 'string' && flags.reason.trim() ? flags.reason.trim() : undefined;
    const warrantToken =
      typeof flags.warrant === 'string' && flags.warrant.trim() ? flags.warrant.trim() : undefined;

    const apiUrl = deps.resolveApiUrl(flags);
    const token = typeof flags.token === 'string' ? flags.token : (process.env.ARCHWAY_CRM_TOKEN ?? '');
    const orgId = typeof flags.org === 'string' ? flags.org : process.env.ARCHWAY_CRM_ORG_ID;
    const headers = buildAuthHeaders(token, orgId);

    const res = await fetchFn(`${apiUrl}/v1/migrations/jobs/${encodeURIComponent(jobId)}/rollback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        force: parsedForce.value,
        skip_modified: parsedSkipModified.value,
        force_skip_modified: parsedForceSkip.value,
        dry_run: parsedDryRun.value,
        ...(reason ? { reason } : {}),
        ...(warrantToken ? { warrant_token: warrantToken } : {}),
      }),
    });
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    console.log(JSON.stringify(json ?? { ok: false, status: res.status }, null, 2));
    return res.ok && json?.ok ? 0 : 1;
  }

  // =========================================================================
  // 2b. archway-crm import purge <jobId>
  // =========================================================================
  if (subcommand === 'purge') {
    const jobId = args[1]?.trim();
    if (!jobId) {
      console.error(
        'Usage: archway-crm import purge <jobId> [--api-url <url>] [--token <token>] [--org <orgId>]',
      );
      return 2;
    }
    const apiUrl = deps.resolveApiUrl(flags);
    const token = typeof flags.token === 'string' ? flags.token : (process.env.ARCHWAY_CRM_TOKEN ?? '');
    const orgId = typeof flags.org === 'string' ? flags.org : process.env.ARCHWAY_CRM_ORG_ID;
    const headers = buildAuthHeaders(token, orgId);
    const res = await fetchFn(`${apiUrl}/v1/migrations/jobs/${encodeURIComponent(jobId)}/staged-payloads`, {
      method: 'DELETE',
      headers,
    });
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    console.log(JSON.stringify(json ?? { ok: false, status: res.status }, null, 2));
    return res.ok && json?.ok ? 0 : 1;
  }

  // =========================================================================
  // 3. archway-crm import --source <source> ... (API v2 chunked OR direct DB)
  // =========================================================================
  const sourceRaw = typeof flags.source === 'string' ? flags.source.trim().toLowerCase() : '';
  const hasExplicitApi = typeof flags['api-url'] === 'string' || typeof flags.token === 'string';
  const dbUrl = typeof flags['database-url'] === 'string' ? flags['database-url'] : process.env.DATABASE_URL;
  const useApiMode = hasExplicitApi || (!dbUrl && Boolean(process.env.ARCHWAY_CRM_TOKEN || process.env.ARCHWAY_CRM_API_URL));

  if (!VALID_SOURCES.has(sourceRaw as MigrationV2Source) || (!useApiMode && !dbUrl)) {
    console.error(
      'Usage: archway-crm import --source salesforce|hubspot|folk|attio|apollo|generic (--api-url <url> --token <token> | --database-url <appUrl>) [--org <orgId>] [--pipeline <slug>] [--dry-run] [--number-format auto|us|eu] [--date-format auto|iso|mdy|dmy] [--confirm-ambiguous-matches] [--preserve-custom-schema] [--target-list-name <name> | --list-name <name>] [--owner-map file.json] [--pipeline-map file.json] [--stage-map file.json] [--reconciliation-out file.json] [--companies f.csv] [--people f.csv] [--deals f.csv] [--activities f.csv] [--lists f.csv]\n' +
        '       archway-crm import status <jobId> [--api-url <url>] [--token <token>]\n' +
        '       archway-crm import rollback <jobId> [--force] [--dry-run] [--api-url <url>] [--token <token>]',
    );
    return 2;
  }

  const source = sourceRaw as MigrationV2Source;
  const orgId = typeof flags.org === 'string' ? flags.org : (process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo');

  let defaultPipelineSlug: string | undefined;
  if (flags.pipeline !== undefined) {
    const rawPipeline = typeof flags.pipeline === 'string' ? flags.pipeline.trim() : '';
    const parsedSlug = slugSchema.safeParse(rawPipeline);
    if (!parsedSlug.success) {
      console.error('Invalid --pipeline slug (expected lowercase slug matching ^[a-z][a-z0-9_]{1,62}$)');
      return 2;
    }
    defaultPipelineSlug = parsedSlug.data;
  }

  let numberFormat: MigrationNumberFormat | undefined;
  if (flags['number-format'] !== undefined) {
    const rawFmt = typeof flags['number-format'] === 'string' ? flags['number-format'].trim().toLowerCase() : '';
    if (rawFmt !== 'auto' && rawFmt !== 'us' && rawFmt !== 'eu') {
      console.error('Invalid --number-format (expected auto, us, or eu)');
      return 2;
    }
    numberFormat = rawFmt;
  }

  let dateFormat: MigrationDateFormat | undefined;
  if (flags['date-format'] !== undefined) {
    const rawFmt = typeof flags['date-format'] === 'string' ? flags['date-format'].trim().toLowerCase() : '';
    if (rawFmt !== 'auto' && rawFmt !== 'iso' && rawFmt !== 'mdy' && rawFmt !== 'dmy') {
      console.error('Invalid --date-format (expected auto, iso, mdy, or dmy)');
      return 2;
    }
    dateFormat = rawFmt;
  }

  let timezone: string | undefined;
  if (flags.timezone !== undefined) {
    const rawTz = typeof flags.timezone === 'string' ? flags.timezone.trim() : '';
    if (!rawTz || !isValidIanaTimeZone(rawTz)) {
      console.error(`Invalid --timezone "${rawTz}" (expected IANA timezone such as UTC or America/New_York)`);
      return 2;
    }
    timezone = rawTz;
  }

  const parsedDryRun = deps.parseBooleanFlag('dry-run', flags['dry-run']);
  if (!parsedDryRun.ok) {
    console.error(parsedDryRun.error);
    return 2;
  }
  const parsedConfirmAmbiguous = deps.parseBooleanFlag(
    'confirm-ambiguous-matches',
    flags['confirm-ambiguous-matches'],
  );
  if (!parsedConfirmAmbiguous.ok) {
    console.error(parsedConfirmAmbiguous.error);
    return 2;
  }
  const parsedPreserveCustomSchema = deps.parseBooleanFlag(
    'preserve-custom-schema',
    flags['preserve-custom-schema'],
  );
  if (!parsedPreserveCustomSchema.ok) {
    console.error(parsedPreserveCustomSchema.error);
    return 2;
  }
  const parsedPurgeStaged = deps.parseBooleanFlag('purge-staged', flags['purge-staged']);
  if (!parsedPurgeStaged.ok) {
    console.error(parsedPurgeStaged.error);
    return 2;
  }

  let dedupeStrategy: 'skip' | 'update' | 'fail' | undefined;
  if (flags['dedupe-strategy'] !== undefined) {
    const rawStrat = typeof flags['dedupe-strategy'] === 'string' ? flags['dedupe-strategy'].trim().toLowerCase() : '';
    if (rawStrat !== 'skip' && rawStrat !== 'update' && rawStrat !== 'fail') {
      console.error('Invalid --dedupe-strategy (expected skip, update, or fail)');
      return 2;
    }
    dedupeStrategy = rawStrat;
  }

  const ownerMapRes = readJsonMapFlag('owner-map', flags['owner-map']);
  if (!ownerMapRes.ok) {
    console.error(ownerMapRes.error);
    return 2;
  }
  const pipelineMapRes = readJsonMapFlag('pipeline-map', flags['pipeline-map']);
  if (!pipelineMapRes.ok) {
    console.error(pipelineMapRes.error);
    return 2;
  }
  const stageMapRes = readJsonMapFlag('stage-map', flags['stage-map']);
  if (!stageMapRes.ok) {
    console.error(stageMapRes.error);
    return 2;
  }

  let chunkRows = DEFAULT_CHUNK_ROWS;
  if (flags['chunk-rows'] !== undefined) {
    const n = Number(flags['chunk-rows']);
    if (!Number.isInteger(n) || n < 1 || n > 5000) {
      console.error('Invalid --chunk-rows (expected integer between 1 and 5000)');
      return 2;
    }
    chunkRows = n;
  }

  const filesByEntity: Partial<Record<MigrationV2ChunkEntityType, string>> = {};
  if (typeof flags.companies === 'string') filesByEntity.company = readFileSync(flags.companies, 'utf8');
  if (typeof flags.people === 'string') filesByEntity.person = readFileSync(flags.people, 'utf8');
  if (typeof flags.deals === 'string') filesByEntity.deal = readFileSync(flags.deals, 'utf8');
  if (typeof flags.activities === 'string') filesByEntity.activity = readFileSync(flags.activities, 'utf8');
  if (typeof flags.lists === 'string') filesByEntity.list = readFileSync(flags.lists, 'utf8');

  const listFilename = typeof flags.lists === 'string' && flags.lists.trim() ? basename(flags.lists.trim()) : undefined;
  const targetListName =
    typeof flags['target-list-name'] === 'string' && flags['target-list-name'].trim()
      ? flags['target-list-name'].trim()
      : typeof flags['list-name'] === 'string' && flags['list-name'].trim()
        ? flags['list-name'].trim()
        : undefined;

  const reconciliationOut =
    typeof flags['reconciliation-out'] === 'string' && flags['reconciliation-out'].trim()
      ? flags['reconciliation-out'].trim()
      : undefined;
  const warrantToken =
    typeof flags.warrant === 'string' && flags.warrant.trim() ? flags.warrant.trim() : undefined;

  const jobOptions = {
    ...(defaultPipelineSlug ? { default_pipeline_slug: defaultPipelineSlug } : {}),
    ...(numberFormat ? { number_format: numberFormat } : {}),
    ...(dateFormat ? { date_format: dateFormat } : {}),
    ...(timezone ? { timezone } : {}),
    ...(dedupeStrategy ? { dedupe_strategy: dedupeStrategy } : {}),
    confirm_ambiguous_matches: parsedConfirmAmbiguous.value,
    preserve_custom_schema: parsedPreserveCustomSchema.value,
    create_missing_custom_fields: parsedPreserveCustomSchema.value,
    ...(targetListName ? { target_list_name: targetListName } : {}),
    ...(listFilename ? { list_filename: listFilename } : {}),
    ...(ownerMapRes.value ? { owner_map: ownerMapRes.value } : {}),
    ...(pipelineMapRes.value ? { pipeline_map: pipelineMapRes.value } : {}),
    ...(stageMapRes.value ? { stage_map: stageMapRes.value } : {}),
  };

  if (useApiMode) {
    const apiUrl = deps.resolveApiUrl(flags);
    const token = typeof flags.token === 'string' ? flags.token : (process.env.ARCHWAY_CRM_TOKEN ?? '');
    const headers = buildAuthHeaders(token, orgId);

    // 1. Create Migration v2 job
    const createRes = await fetchFn(`${apiUrl}/v1/migrations/jobs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ source, options: jobOptions }),
    });
    const createJson = (await createRes.json().catch(() => null)) as {
      ok?: boolean;
      job?: { id: string };
      error?: unknown;
    } | null;
    if (!createRes.ok || !createJson?.ok || !createJson.job?.id) {
      console.log(JSON.stringify(createJson ?? { ok: false, status: createRes.status }, null, 2));
      return 1;
    }
    const jobId = createJson.job.id;

    // 2. Auto-chunk (bounded by BOTH row count AND UTF-8 byte budget) & upload every entity CSV
    const entityOrder: MigrationV2ChunkEntityType[] = ['company', 'person', 'deal', 'activity', 'list'];
    const preparedEntityChunks: Array<{
      entityType: MigrationV2ChunkEntityType;
      chunks: ReturnType<typeof splitCsvIntoChunks>;
      expectedRows: number;
    }> = [];
    for (const entityType of entityOrder) {
      const csvText = filesByEntity[entityType];
      if (!csvText || !csvText.trim()) continue;
      let chunks: ReturnType<typeof splitCsvIntoChunks>;
      try {
        chunks = splitCsvIntoChunks(csvText, {
          maxRowsPerChunk: chunkRows,
          maxBytesPerChunk: DEFAULT_CHUNK_BYTES,
        });
      } catch (err) {
        if (err instanceof CsvChunkRowTooLargeError) {
          console.log(
            JSON.stringify(
              {
                ok: false,
                job_id: jobId,
                entity_type: entityType,
                error: { code: err.code, message: err.message, details: err.details },
              },
              null,
              2,
            ),
          );
          return 1;
        }
        throw err;
      }
      preparedEntityChunks.push({
        entityType,
        chunks,
        expectedRows: chunks.reduce((sum, c) => sum + c.rowCount, 0),
      });
    }

    let totalChunksUploaded = 0;
    for (const { entityType, chunks, expectedRows } of preparedEntityChunks) {
      for (const chunk of chunks) {
        const fileSha256 = sha256Hex(chunk.csvText);
        const stageRes = await fetchFn(`${apiUrl}/v1/migrations/jobs/${encodeURIComponent(jobId)}/chunks`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            entity_type: entityType,
            chunk_index: chunk.chunkIndex,
            file_sha256: fileSha256,
            row_start: chunk.rowStart,
            row_count: chunk.rowCount,
            total_chunks: chunks.length,
            expected_rows: expectedRows,
            payload_csv: chunk.csvText,
          }),
        });
        const stageJson = (await stageRes.json().catch(() => null)) as Record<string, unknown> | null;
        if (!stageRes.ok || !stageJson?.ok) {
          console.log(
            JSON.stringify(
              { ok: false, job_id: jobId, entity_type: entityType, chunk_index: chunk.chunkIndex, response: stageJson },
              null,
              2,
            ),
          );
          return 1;
        }
        totalChunksUploaded += 1;
      }
    }

    // 3. Plan (dry-run)
    const planRes = await fetchFn(`${apiUrl}/v1/migrations/jobs/${encodeURIComponent(jobId)}/plan`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    const planJson = (await planRes.json().catch(() => null)) as {
      ok?: boolean;
      plan?: { plan_sha256?: string };
    } | null;
    if (!planRes.ok || !planJson?.ok || !planJson.plan) {
      console.log(JSON.stringify(planJson ?? { ok: false, status: planRes.status }, null, 2));
      return 1;
    }

    if (parsedDryRun.value) {
      let purgeResult: unknown = undefined;
      if (parsedPurgeStaged.value) {
        const purgeRes = await fetchFn(
          `${apiUrl}/v1/migrations/jobs/${encodeURIComponent(jobId)}/staged-payloads`,
          { method: 'DELETE', headers },
        );
        const purgeJson = (await purgeRes.json().catch(() => null)) as Record<string, unknown> | null;
        if (!purgeRes.ok || !purgeJson?.ok) {
          console.log(JSON.stringify(purgeJson ?? { ok: false, status: purgeRes.status }, null, 2));
          return 1;
        }
        purgeResult = purgeJson.purge;
      }
      if (reconciliationOut) {
        writeFileSync(reconciliationOut, JSON.stringify(planJson.plan, null, 2), 'utf8');
      }
      console.log(
        JSON.stringify(
          {
            ok: true,
            dry_run: true,
            job_id: jobId,
            chunks_uploaded: totalChunksUploaded,
            plan: planJson.plan,
            ...(purgeResult ? { purge: purgeResult } : {}),
          },
          null,
          2,
        ),
      );
      return 0;
    }

    // 4. Commit
    const commitRes = await fetchFn(`${apiUrl}/v1/migrations/jobs/${encodeURIComponent(jobId)}/commit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        expected_plan_sha256: planJson.plan.plan_sha256,
        ...(warrantToken ? { warrant_token: warrantToken } : {}),
      }),
    });
    const commitJson = (await commitRes.json().catch(() => null)) as {
      ok?: boolean;
      job?: unknown;
      reconciliation?: unknown;
    } | null;
    if (!commitRes.ok || !commitJson?.ok) {
      console.log(JSON.stringify(commitJson ?? { ok: false, status: commitRes.status }, null, 2));
      return 1;
    }

    let purgeResult: unknown = undefined;
    if (parsedPurgeStaged.value) {
      const purgeRes = await fetchFn(
        `${apiUrl}/v1/migrations/jobs/${encodeURIComponent(jobId)}/staged-payloads`,
        { method: 'DELETE', headers },
      );
      const purgeJson = (await purgeRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (!purgeRes.ok || !purgeJson?.ok) {
        console.log(JSON.stringify(purgeJson ?? { ok: false, status: purgeRes.status }, null, 2));
        return 1;
      }
      purgeResult = purgeJson.purge;
    }

    if (reconciliationOut && commitJson.reconciliation) {
      writeFileSync(reconciliationOut, JSON.stringify(commitJson.reconciliation, null, 2), 'utf8');
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          dry_run: false,
          job_id: jobId,
          chunks_uploaded: totalChunksUploaded,
          job: commitJson.job,
          reconciliation: commitJson.reconciliation,
          ...(purgeResult ? { purge: purgeResult } : {}),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  // Direct DB mode
  const useV2DbEngine = Boolean(
    filesByEntity.activity ||
      filesByEntity.list ||
      parsedPreserveCustomSchema.value ||
      parsedPurgeStaged.value ||
      dedupeStrategy ||
      reconciliationOut ||
      source === 'generic',
  );
  const pool = createCrmPool(dbUrl!);
  try {
    const repo = new CrmRepository(pool);
    const actor = {
      orgId,
      actorId: 'cli_importer',
      actorKind: 'person' as const,
      sourceKind: 'cli' as const,
      role: 'admin' as const,
    };

    if (!useV2DbEngine) {
      const phase4 = new CrmPhase4Repository(pool, repo);
      const out = await phase4.executeIncumbentMigration(actor, {
        source,
        defaultPipelineSlug,
        dryRun: parsedDryRun.value,
        numberFormat,
        dateFormat,
        confirmAmbiguousMatches: parsedConfirmAmbiguous.value,
        ownerMap: ownerMapRes.value,
        pipelineMap: pipelineMapRes.value,
        stageMap: stageMapRes.value,
        companiesCsv: filesByEntity.company,
        peopleCsv: filesByEntity.person,
        dealsCsv: filesByEntity.deal,
      });
      console.log(JSON.stringify({ ok: true, ...out }, null, 2));
      return 0;
    }

    const v2 = new CrmMigrationV2Repository(pool, repo);
    const job = await v2.createMigrationJob(actor, { source, options: jobOptions });
    let totalChunksStaged = 0;
    const entityOrder: MigrationV2ChunkEntityType[] = ['company', 'person', 'deal', 'activity', 'list'];
    for (const entityType of entityOrder) {
      const csvText = filesByEntity[entityType];
      if (!csvText || !csvText.trim()) continue;
      let chunks: ReturnType<typeof splitCsvIntoChunks>;
      try {
        chunks = splitCsvIntoChunks(csvText, {
          maxRowsPerChunk: chunkRows,
          maxBytesPerChunk: DEFAULT_CHUNK_BYTES,
        });
      } catch (err) {
        if (err instanceof CsvChunkRowTooLargeError) {
          console.log(
            JSON.stringify(
              {
                ok: false,
                job_id: job.id,
                entity_type: entityType,
                error: { code: err.code, message: err.message, details: err.details },
              },
              null,
              2,
            ),
          );
          return 1;
        }
        throw err;
      }
      const expectedRows = chunks.reduce((sum, c) => sum + c.rowCount, 0);
      for (const chunk of chunks) {
        await v2.stageMigrationChunk(actor, job.id, {
          entityType,
          chunkIndex: chunk.chunkIndex,
          fileSha256: sha256Hex(chunk.csvText),
          rowStart: chunk.rowStart,
          rowCount: chunk.rowCount,
          totalChunks: chunks.length,
          expectedRows,
          csvText: chunk.csvText,
        });
        totalChunksStaged += 1;
      }
    }
    const plan = await v2.planMigrationJob(actor, job.id);
    if (parsedDryRun.value) {
      const purgeResult = parsedPurgeStaged.value ? await v2.purgeMigrationStagedPayloads(actor, job.id) : undefined;
      if (reconciliationOut) {
        writeFileSync(reconciliationOut, JSON.stringify(plan, null, 2), 'utf8');
      }
      console.log(
        JSON.stringify(
          {
            ok: true,
            dry_run: true,
            job_id: job.id,
            chunks_uploaded: totalChunksStaged,
            would_create: {
              companies: plan.would_create.company,
              people: plan.would_create.person,
              deals: plan.would_create.deal,
              activities: plan.would_create.activity,
              tasks: plan.would_create.task,
            },
            plan,
            ...(purgeResult ? { purge: purgeResult } : {}),
          },
          null,
          2,
        ),
      );
      return 0;
    }
    const committed = await v2.commitMigrationJob(actor, job.id, { expectedPlanSha256: plan.plan_sha256 });
    const purgeResult = parsedPurgeStaged.value ? await v2.purgeMigrationStagedPayloads(actor, job.id) : undefined;
    if (reconciliationOut) {
      writeFileSync(reconciliationOut, JSON.stringify(committed.reconciliation, null, 2), 'utf8');
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          dry_run: false,
          job_id: job.id,
          chunks_uploaded: totalChunksStaged,
          job: committed.job,
          reconciliation: committed.reconciliation,
          ...(purgeResult ? { purge: purgeResult } : {}),
        },
        null,
        2,
      ),
    );
    return 0;
  } finally {
    await pool.end();
  }
}
