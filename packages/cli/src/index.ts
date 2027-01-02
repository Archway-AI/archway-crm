#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { planConfigApply, validateConfigPack } from '@archwayai/crm-config';
import { parseNaturalLanguageFilter } from '@archwayai/crm-contracts';
import { mintSignedPortalToken } from '@archwayai/crm-contracts/server';
import {
  applyCrmMigrations,
  createCrmPool,
  createSubscription,
  CrmPhase2Repository,
  CrmRepository,
  withOrgReadQuery,
  withOrgTx,
} from '@archwayai/crm-db';
import { formatCliOutput, type CliOutputFormat } from './v23-formatters.js';
import { runCliImportCommand } from './cli-import-v2.js';
import { runCliDoctorCommand, runCliMcpConfigCommand } from './cli-devex.js';

export * from './v23-formatters.js';
export * from './cli-import-v2.js';
export * from './cli-devex.js';

function emitFormatted(data: unknown, flags: Record<string, string | boolean>): void {
  const rawFmt = typeof flags.format === 'string' ? flags.format.toLowerCase() : 'json';
  const format: CliOutputFormat =
    rawFmt === 'jsonl' || rawFmt === 'yaml' || rawFmt === 'pretty' ? rawFmt : 'json';
  const transform = typeof flags.transform === 'string' ? flags.transform : undefined;
  console.log(formatCliOutput(data, format, transform));
}

function parseArgs(argv: string[]) {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[arg.slice(2)] = next;
          i++;
        } else {
          flags[arg.slice(2)] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] ?? 'help', args: positionals.slice(1), flags };
}

export function parseBooleanFlag(
  name: string,
  raw: string | boolean | undefined,
): { ok: true; value: boolean } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: false };
  if (typeof raw === 'boolean') return { ok: true, value: raw };
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return { ok: true, value: true };
  if (normalized === 'false' || normalized === '0') return { ok: true, value: false };
  return {
    ok: false,
    error: `Invalid --${name} value "${raw}" (expected true, false, 1, or 0)`,
  };
}

export function resolveApiUrl(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw =
    (typeof flags['api-url'] === 'string' && flags['api-url'].trim()) ||
    env.ARCHWAY_CRM_API_URL?.trim() ||
    env.CRM_API_URL?.trim() ||
    'http://127.0.0.1:4201';
  return raw.replace(/\/+$/, '');
}

export function resolveSeedPortalSecret(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromFlag = typeof flags['portal-secret'] === 'string' ? flags['portal-secret'].trim() : '';
  if (fromFlag) return fromFlag;
  return (
    env.CRM_PORTAL_SIGNING_SECRET?.trim() ||
    env.CRM_REPLY_SIGNING_SECRET?.trim() ||
    'dev_reply_signing_secret_only'
  );
}

// REST refuses writes from agent keys.
const canWriteOverRest = (token: string): boolean => token !== '' && !token.startsWith('acrm_ag.');
const needsPersonToken = (command: string): string =>
  `${command} needs a person's token, because agent keys (acrm_ag.…) cannot write over REST. Set ARCHWAY_CRM_TOKEN or pass --token.`;

export async function runCli(argv: string[]): Promise<number> {
  const { command, args, flags } = parseArgs(argv);

  if (command === 'doctor') {
    return runCliDoctorCommand(flags, { resolveApiUrl });
  }

  if (command === 'mcp-config') {
    return runCliMcpConfigCommand(flags, { resolveApiUrl });
  }

  if (command === 'validate') {
    const file = args[0];
    if (!file) {
      console.error('Usage: archway-crm validate <pack.crm.json>');
      return 2;
    }
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const res = await validateConfigPack(raw);
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (command === 'plan') {
    const file = args[0];
    if (!file) {
      console.error('Usage: archway-crm plan <pack.crm.json> [--prune]');
      return 2;
    }
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const prune = Boolean(flags.prune);
    const dbUrl = typeof flags['database-url'] === 'string' ? flags['database-url'] : process.env.DATABASE_URL;
    const orgId = typeof flags.org === 'string' ? flags.org : (process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo');

    if (dbUrl) {
      const pool = createCrmPool(dbUrl);
      try {
        const repo = new CrmRepository(pool);
        const cur = await repo.getLatestConfig(orgId);
        const res = await planConfigApply(cur?.pack ?? null, raw, {
          prune,
          dryRun: true,
          currentRevision: cur?.revision ?? null,
        });
        console.log(JSON.stringify(res, null, 2));
        return res.ok ? 0 : 1;
      } finally {
        await pool.end();
      }
    }

    const res = await planConfigApply(null, raw, { prune, dryRun: true });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (command === 'apply') {
    const file = args[0];
    if (!file) {
      console.error('Usage: archway-crm apply <pack.crm.json> [--org <orgId>] [--dry-run=false] [--plan-hash <hash>]');
      return 2;
    }
    const dbUrl = typeof flags['database-url'] === 'string' ? flags['database-url'] : process.env.DATABASE_URL;
    if (!dbUrl) {
      console.error('DATABASE_URL or --database-url is required for apply');
      return 2;
    }
    const orgId = typeof flags.org === 'string' ? flags.org : (process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo');
    const dryRun = flags['dry-run'] === 'false' || flags['no-dry-run'] === true ? false : true;
    const expectedPlanHash = typeof flags['plan-hash'] === 'string' ? flags['plan-hash'] : undefined;
    const expectedRevision = typeof flags['expected-revision'] === 'string' ? flags['expected-revision'] : undefined;
    const raw = JSON.parse(readFileSync(file, 'utf8'));

    const pool = createCrmPool(dbUrl);
    try {
      const repo = new CrmRepository(pool);
      const out = await repo.applyConfigPack(
        {
          orgId,
          actorId: 'cli_operator',
          actorKind: 'person',
          sourceKind: 'cli',
          role: 'admin',
        },
        raw,
        { dryRun, expectedPlanHash, expectedRevision },
      );
      console.log(JSON.stringify({ ok: true, ...out }, null, 2));
      return 0;
    } finally {
      await pool.end();
    }
  }

  if (command === 'migrate') {
    const dbUrl = typeof flags['database-url'] === 'string' ? flags['database-url'] : process.env.DATABASE_URL;
    const appPassword = typeof flags['app-password'] === 'string' ? flags['app-password'] : process.env.CRM_APP_PASSWORD;
    const appRole = typeof flags['app-role'] === 'string' ? flags['app-role'] : 'crm_app';
    if (!dbUrl) {
      console.error('Usage: archway-crm migrate --database-url <adminUrl> [--app-password <>=16-char-secret>]');
      return 2;
    }
    const pool = createCrmPool(dbUrl);
    try {
      await applyCrmMigrations(pool, { appRole, appPassword });
      console.log(JSON.stringify({ ok: true, migrated: true, appRole: appPassword ? appRole : null }, null, 2));
      return 0;
    } finally {
      await pool.end();
    }
  }

  if (command === 'export') {
    const dbUrl = typeof flags['database-url'] === 'string' ? flags['database-url'] : process.env.DATABASE_URL;
    if (!dbUrl) {
      console.error('Usage: archway-crm export --database-url <appUrl> [--org <orgId>]');
      return 2;
    }
    const orgId = typeof flags.org === 'string' ? flags.org : (process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo');
    const pool = createCrmPool(dbUrl);
    try {
      const repo = new CrmRepository(pool);
      const latest = await repo.getLatestConfig(orgId);
      if (!latest) {
        console.error(`No config revision found for org '${orgId}'`);
        return 1;
      }
      console.log(JSON.stringify(latest.pack, null, 2));
      return 0;
    } finally {
      await pool.end();
    }
  }

  if (command === 'query') {
    const objectSlug = args[0];
    const nlQuery = args.slice(1).join(' ');
    const dbUrl = typeof flags['database-url'] === 'string' ? flags['database-url'] : process.env.DATABASE_URL;
    if (!objectSlug || !dbUrl) {
      console.error('Usage: archway-crm query <objectSlug> "<natural language filter>" --database-url <appUrl> [--org <orgId>]');
      return 2;
    }
    const orgId = typeof flags.org === 'string' ? flags.org : (process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo');
    const pool = createCrmPool(dbUrl);
    try {
      const repo = new CrmRepository(pool);
      const meta = await repo.getMetadata(orgId);
      const obj = meta.objects.find((o) => o.slug === objectSlug);
      const customFields = Array.isArray(obj?.fields)
        ? (obj.fields as Array<{ slug: string; label: string; field_type: string }>)
        : [];
      const compiled = parseNaturalLanguageFilter(objectSlug, nlQuery, { customFields });
      const res = await repo.queryRecords(
        { orgId, actorId: 'cli_operator', actorKind: 'person', sourceKind: 'cli', role: 'admin' },
        objectSlug,
        { filter: compiled.filter, sort: compiled.sort, limit: 50 },
      );
      console.log(JSON.stringify({ ok: true, chips: compiled.chips, count: res.rows.length, rows: res.rows }, null, 2));
      return 0;
    } finally {
      await pool.end();
    }
  }

  if (command === 'seed') {
    const dbUrl = typeof flags['database-url'] === 'string' ? flags['database-url'] : process.env.DATABASE_URL;
    if (!dbUrl) {
      console.error(
        'Usage: archway-crm seed --database-url <appUrl> [--org <orgId>] [--pack <slug>] [--portal-secret <secret>]',
      );
      return 2;
    }
    const orgId = typeof flags.org === 'string' ? flags.org : (process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo');
    const packSlug = typeof flags.pack === 'string' ? flags.pack : 'b2b-core';
    const portalSecret = resolveSeedPortalSecret(flags);

    interface SeedCustomRecord {
      refId: string;
      object: string;
      uniqueField: string;
      uniqueValue: string;
      data: Record<string, unknown>;
    }
    interface SeedDealSpec {
      refId: string;
      title: string;
      pipelineSlug: string;
      stageSlug: string;
      amountCents: number;
      probabilityBps: number;
      closeDate: string;
      companyRef: string;
      personRef: string;
      rottingAgeDays?: number;
    }
    interface SeedCanonicalSubscriptionSpec {
      externalContractKey: string;
      companyRef: string;
      personRef: string;
      planName: string;
      currency: string;
      billingInterval: 'monthly' | 'quarterly' | 'annual' | 'multi_year';
      arrCents: number;
      mrrCents: number;
      seatCount: number;
      startedOn: string;
      termStart: string;
      termEnd: string;
      ownerId: string;
    }
    interface SeedProfile {
      pipelineSlug: string;
      formSlug: string;
      companies: Array<{ refId: string; data: Record<string, unknown> }>;
      people: Array<{ refId: string; data: Record<string, unknown> }>;
      customRecords: SeedCustomRecord[];
      canonicalSubscriptions: SeedCanonicalSubscriptionSpec[];
      deals: [SeedDealSpec, SeedDealSpec, ...SeedDealSpec[]];
      primaryCompanyRef: string;
      primaryPersonRef: string;
      quote: {
        title: string;
        recipientEmail: string;
        lineItems: Array<{
          name: string;
          sku: string;
          quantity: number;
          unit_price_cents: number;
          discount_bps?: number;
        }>;
      };
      task1Title: string;
      task2Title: string;
      callSummary: string;
      callBody: string;
      agentSummary: string;
      flowSummary: string;
    }

    const packPath = fileURLToPath(new URL(`../../../packs/${packSlug}.crm.json`, import.meta.url));
    const pack = JSON.parse(readFileSync(packPath, 'utf8'));

    const buildSeedProfile = (slug: string): SeedProfile => {
      if (slug === 'b2b-wholesale-commerce') {
        return {
          pipelineSlug: 'wholesale',
          formSlug: 'wholesale_application',
          primaryCompanyRef: 'northstar',
          primaryPersonRef: 'maya',
          companies: [
            {
              refId: 'northstar',
              data: {
                name: 'Northstar Roasters',
                domain_norm: 'northstarroasters.com',
                industry: 'Specialty Beverage',
                arr_cents: 42_000_000,
                owner_id: 'alice',
              },
            },
            {
              refId: 'pacific',
              data: {
                name: 'Pacific Craft Grocers',
                domain_norm: 'pacificcraft.co',
                industry: 'Regional Retail',
                arr_cents: 115_000_000,
                lifecycle_stage: 'customer',
                owner_id: 'alice',
              },
            },
          ],
          people: [
            {
              refId: 'maya',
              data: {
                first_name: 'Maya',
                last_name: 'Chen',
                primary_email_norm: 'maya@northstarroasters.com',
                title: 'VP of Wholesale Buying',
                company_id: '@northstar.id',
                relationship_score: 86,
              },
            },
            {
              refId: 'devon',
              data: {
                first_name: 'Devon',
                last_name: 'Patel',
                primary_email_norm: 'devon@pacificcraft.co',
                title: 'Director of Merchandising',
                company_id: '@pacific.id',
                relationship_score: 74,
              },
            },
          ],
          customRecords: [],
          canonicalSubscriptions: [],
          deals: [
            {
              refId: 'deal_primary',
              title: 'Northstar Q1 Regional Wholesale Rollout',
              pipelineSlug: 'wholesale',
              stageSlug: 'proposal',
              amountCents: 4_800_000,
              probabilityBps: 6000,
              closeDate: '2027-01-30',
              companyRef: 'northstar',
              personRef: 'maya',
            },
            {
              refId: 'deal_secondary',
              title: 'Pacific Craft 2027 Annual Private Label Renewal',
              pipelineSlug: 'wholesale',
              stageSlug: 'proposal',
              amountCents: 12_500_000,
              probabilityBps: 8000,
              closeDate: '2027-01-15',
              companyRef: 'pacific',
              personRef: 'devon',
              rottingAgeDays: 19,
            },
          ],
          quote: {
            title: 'Northstar Q1 Wholesale Rollout — Net-30 Tier',
            recipientEmail: 'maya@northstarroasters.com',
            lineItems: [
              {
                name: 'Single-Origin Wholesale Pallet (Case x48)',
                sku: 'SKU-ROAST-48',
                quantity: 20,
                unit_price_cents: 220_000,
                discount_bps: 500,
              },
              {
                name: 'Cold Chain Regional Delivery & Merchandising Kit',
                sku: 'SKU-LOG-01',
                quantity: 1,
                unit_price_cents: 620_000,
              },
            ],
          },
          task1Title: 'Confirm Q1 cold-chain delivery window with Maya Chen',
          task2Title: 'Share revised Net-30 tier schedule for Pacific Craft renewal',
          callSummary: 'Discovery call with Maya Chen — confirmed 20-pallet Q1 rollout and Net-30 terms',
          callBody:
            'Maya approved sample roast profile across 14 regional stores; requested finalized quote PDF for procurement sign-off.',
          agentSummary:
            'Drafted Quote v1 ($48,000) with 5.0% pallet discount — queued for Action Ledger approval',
          flowSummary: 'Flagged Pacific Craft renewal (19d in Quote & Terms, 10d SLA threshold)',
        };
      }

      if (slug === 'agency-partnerships') {
        return {
          pipelineSlug: 'partnerships',
          formSlug: 'partner_inquiry',
          primaryCompanyRef: 'brightline',
          primaryPersonRef: 'maya',
          companies: [
            {
              refId: 'brightline',
              data: {
                name: 'Brightline Digital Studio',
                domain_norm: 'brightlinestudio.co',
                industry: 'Brand & Digital Agency',
                arr_cents: 36_000_000,
                owner_id: 'alice',
              },
            },
            {
              refId: 'northwind',
              data: {
                name: 'Northwind Media Group',
                domain_norm: 'northwindmedia.io',
                industry: 'Creator Network',
                arr_cents: 84_000_000,
                lifecycle_stage: 'customer',
                owner_id: 'alice',
              },
            },
          ],
          people: [
            {
              refId: 'maya',
              data: {
                first_name: 'Maya',
                last_name: 'Chen',
                primary_email_norm: 'maya@brightlinestudio.co',
                title: 'Managing Partner',
                company_id: '@brightline.id',
                relationship_score: 84,
              },
            },
            {
              refId: 'devon',
              data: {
                first_name: 'Devon',
                last_name: 'Patel',
                primary_email_norm: 'devon@northwindmedia.io',
                title: 'Head of Partnerships',
                company_id: '@northwind.id',
                relationship_score: 76,
              },
            },
          ],
          customRecords: [
            {
              refId: 'retainer_1',
              object: 'retainer',
              uniqueField: 'retainer_code',
              uniqueValue: 'RET-2027-001',
              data: {
                display_name: 'RET-2027-001 · Northwind Media Retainer',
                retainer_code: 'RET-2027-001',
                monthly_fee_cents: 1_500_000,
                renewal_date: '2027-03-01T00:00:00.000Z',
                health: 'green',
                owner_id: 'alice',
              },
            },
          ],
          canonicalSubscriptions: [],
          deals: [
            {
              refId: 'deal_primary',
              title: 'Brightline Q1 Brand & Web Retainer',
              pipelineSlug: 'partnerships',
              stageSlug: 'proposal',
              amountCents: 4_800_000,
              probabilityBps: 7500,
              closeDate: '2027-01-30',
              companyRef: 'brightline',
              personRef: 'maya',
            },
            {
              refId: 'deal_secondary',
              title: 'Northwind 2027 Creator Campaign Renewal',
              pipelineSlug: 'partnerships',
              stageSlug: 'scoping',
              amountCents: 9_600_000,
              probabilityBps: 5000,
              closeDate: '2027-02-15',
              companyRef: 'northwind',
              personRef: 'devon',
              rottingAgeDays: 19,
            },
          ],
          quote: {
            title: 'Brightline Q1 Retainer — Quarterly Statement of Work',
            recipientEmail: 'maya@brightlinestudio.co',
            lineItems: [
              {
                name: 'Dedicated Product & Brand Design Retainer (Monthly)',
                sku: 'SKU-RET-MO',
                quantity: 3,
                unit_price_cents: 1_400_000,
              },
              {
                name: 'Launch Analytics & Attribution Setup',
                sku: 'SKU-ANL-01',
                quantity: 1,
                unit_price_cents: 600_000,
              },
            ],
          },
          task1Title: 'Confirm Q1 creative milestone schedule with Maya Chen',
          task2Title: 'Share updated creator roster and deliverables with Devon Patel',
          callSummary: 'Scoping call with Maya Chen — aligned on 3-month design retainer and launch dates',
          callBody: 'Maya approved the Q1 sprint plan and requested a formal statement of work for sign-off.',
          agentSummary: 'Drafted Quote v1 ($48,000) for Brightline retainer — queued for Action Ledger approval',
          flowSummary: 'Flagged Northwind renewal (19d in Scoping, 14d SLA threshold)',
        };
      }

      const defaultPipeline = Array.isArray(pack?.resources?.pipelines)
        ? (pack.resources.pipelines.find((p: { is_default?: boolean }) => p.is_default) ?? pack.resources.pipelines[0])
        : null;
      const pipelineSlug = typeof defaultPipeline?.slug === 'string' ? defaultPipeline.slug : 'sales';
      const openStages = Array.isArray(defaultPipeline?.stages)
        ? (defaultPipeline.stages as Array<{ slug: string; stage_category?: string }>).filter(
            (s) => (s.stage_category ?? 'open') === 'open',
          )
        : [];
      const pickStage = (preferred: string, fallbackIndex: number) =>
        openStages.find((s) => s.slug === preferred)?.slug ??
        openStages[Math.min(fallbackIndex, Math.max(0, openStages.length - 1))]?.slug ??
        preferred;
      const hasWorkspaceDeploymentObject =
        Array.isArray(pack?.resources?.objects) &&
        pack.resources.objects.some((o: { slug?: string }) => o.slug === 'workspace_deployment');

      return {
        pipelineSlug,
        formSlug: 'saas_demo_request',
        primaryCompanyRef: 'acme',
        primaryPersonRef: 'maya',
        companies: [
          {
            refId: 'acme',
            data: {
              name: 'Acme Cloud Systems',
              domain_norm: 'acmecloud.io',
              industry: 'B2B SaaS',
              arr_cents: 48_000_000,
              owner_id: 'alice',
            },
          },
          {
            refId: 'meridian',
            data: {
              name: 'Meridian Data Labs',
              domain_norm: 'meridiandata.dev',
              industry: 'Developer Infrastructure',
              arr_cents: 120_000_000,
              lifecycle_stage: 'customer',
              owner_id: 'alice',
            },
          },
          {
            refId: 'veridian',
            data: {
              name: 'Veridian Analytics',
              domain_norm: 'veridian.ai',
              industry: 'Cloud Analytics',
              arr_cents: 64_000_000,
              lifecycle_stage: 'prospect',
              owner_id: 'marcus',
            },
          },
        ],
        people: [
          {
            refId: 'maya',
            data: {
              first_name: 'Maya',
              last_name: 'Chen',
              primary_email_norm: 'maya@acmecloud.io',
              title: 'VP of Revenue Operations',
              company_id: '@acme.id',
              relationship_score: 86,
            },
          },
          {
            refId: 'devon',
            data: {
              first_name: 'Devon',
              last_name: 'Patel',
              primary_email_norm: 'devon@meridiandata.dev',
              title: 'VP of Engineering',
              company_id: '@meridian.id',
              relationship_score: 74,
            },
          },
          {
            refId: 'elena',
            data: {
              first_name: 'Elena',
              last_name: 'Kovacs',
              primary_email_norm: 'elena@veridian.ai',
              title: 'Head of Platform',
              company_id: '@veridian.id',
              relationship_score: 62,
            },
          },
        ],
        customRecords: hasWorkspaceDeploymentObject
          ? [
              {
                refId: 'dep_meridian',
                object: 'workspace_deployment',
                uniqueField: 'deployment_code',
                uniqueValue: 'DEP-2027-001',
                data: {
                  display_name: 'DEP-2027-001 · Meridian Data Labs Production',
                  deployment_code: 'DEP-2027-001',
                  region: 'us_east',
                  environment_tier: 'enterprise',
                  seat_capacity: 120,
                  go_live_date: '2026-06-01T00:00:00.000Z',
                  active: true,
                  owner_id: 'alice',
                },
              },
              {
                refId: 'dep_acme',
                object: 'workspace_deployment',
                uniqueField: 'deployment_code',
                uniqueValue: 'DEP-2027-002',
                data: {
                  display_name: 'DEP-2027-002 · Acme Cloud Systems Growth Cluster',
                  deployment_code: 'DEP-2027-002',
                  region: 'eu_central',
                  environment_tier: 'growth',
                  seat_capacity: 40,
                  go_live_date: '2026-09-01T00:00:00.000Z',
                  active: true,
                  owner_id: 'alice',
                },
              },
            ]
          : [],
        canonicalSubscriptions: [
          {
            externalContractKey: 'SUB-2027-001',
            companyRef: 'meridian',
            personRef: 'devon',
            planName: 'Meridian Data Labs Enterprise Plan',
            currency: 'USD',
            billingInterval: 'annual',
            arrCents: 12_000_000,
            mrrCents: 1_000_000,
            seatCount: 120,
            startedOn: '2026-01-15',
            termStart: '2026-01-15',
            termEnd: '2027-01-15',
            ownerId: 'alice',
          },
          {
            externalContractKey: 'SUB-2027-002',
            companyRef: 'acme',
            personRef: 'maya',
            planName: 'Acme Cloud Systems Growth Pilot',
            currency: 'USD',
            billingInterval: 'annual',
            arrCents: 4_800_000,
            mrrCents: 400_000,
            seatCount: 40,
            startedOn: '2026-03-01',
            termStart: '2026-03-01',
            termEnd: '2027-03-01',
            ownerId: 'alice',
          },
        ],
        deals: [
          {
            refId: 'deal_primary',
            title: 'Acme Cloud Annual Enterprise Platform',
            pipelineSlug,
            stageSlug: pickStage('proposal', 2),
            amountCents: 4_800_000,
            probabilityBps: 6000,
            closeDate: '2027-01-30',
            companyRef: 'acme',
            personRef: 'maya',
          },
          {
            refId: 'deal_secondary',
            title: 'Meridian Data 2027 Annual Seat Expansion',
            pipelineSlug,
            stageSlug: pickStage('negotiation', 3),
            amountCents: 12_500_000,
            probabilityBps: 8000,
            closeDate: '2027-01-15',
            companyRef: 'meridian',
            personRef: 'devon',
            rottingAgeDays: 19,
          },
          {
            refId: 'deal_discovery',
            title: 'Veridian Analytics Team Rollout',
            pipelineSlug,
            stageSlug: pickStage('discovery', 1),
            amountCents: 3_200_000,
            probabilityBps: 3000,
            closeDate: '2027-02-20',
            companyRef: 'veridian',
            personRef: 'elena',
          },
        ],
        quote: {
          title: 'Acme Cloud Annual Enterprise Platform — Annual SaaS Plan',
          recipientEmail: 'maya@acmecloud.io',
          lineItems: [
            {
              name: 'Archway Enterprise Workspace (Annual Seat)',
              sku: 'SKU-ENT-SEAT',
              quantity: 40,
              unit_price_cents: 100_000,
              discount_bps: 500,
            },
            {
              name: 'Dedicated Onboarding & SSO Configuration',
              sku: 'SKU-ONB-01',
              quantity: 1,
              unit_price_cents: 1_000_000,
            },
          ],
        },
        task1Title: 'Confirm security review and procurement sign-off with Maya Chen',
        task2Title: 'Share revised multi-year seat expansion schedule with Devon Patel',
        callSummary: 'Discovery call with Maya Chen — confirmed 40-seat Q1 rollout and SSO requirements',
        callBody:
          'Maya approved the enterprise security architecture and requested a finalized annual order form for procurement sign-off.',
        agentSummary:
          'Drafted Quote v1 ($48,000) with 5.0% annual seat discount — queued for Action Ledger approval',
        flowSummary: 'Flagged Meridian Data seat expansion (19d in Negotiation, 7d SLA threshold)',
      };
    };

    const profile = buildSeedProfile(packSlug);
    const pool = createCrmPool(dbUrl);
    try {
      const repo = new CrmRepository(pool);
      const phase2 = new CrmPhase2Repository(pool, repo);
      const ctx = {
        orgId,
        actorId: 'alice',
        actorKind: 'person' as const,
        sourceKind: 'cli' as const,
        role: 'admin' as const,
      };

      await repo.applyConfigPack(ctx, pack, { dryRun: false });

      const existingCustomCodes =
        profile.customRecords.length > 0
          ? await withOrgTx(pool, orgId, async (client) => {
              const firstCustom = profile.customRecords[0]!;
              const res = await client.query<{ norm_value: string }>(
                `SELECT u.norm_value
                 FROM public.crm_field_unique u
                 JOIN public.crm_object_definitions o ON o.id = u.object_id
                 WHERE o.slug = $1 AND u.norm_value = ANY($2::text[])`,
                [
                  firstCustom.object,
                  profile.customRecords.map((r) => r.uniqueValue.trim().toLowerCase()),
                ],
              );
              return new Set(res.rows.map((r) => r.norm_value));
            })
          : new Set<string>();

      const baseComp = await repo.executeComposite(ctx, {
        rollbackOnFail: true,
        operations: [
          ...profile.companies.map((c) => ({
            refId: c.refId,
            op: 'upsert' as const,
            object: 'company',
            uniqueField: 'domain_norm',
            data: c.data,
          })),
          ...profile.people.map((p) => ({
            refId: p.refId,
            op: 'upsert' as const,
            object: 'person',
            uniqueField: 'primary_email_norm',
            data: p.data,
          })),
          ...profile.customRecords.map((r) => ({
            refId: r.refId,
            op: 'upsert' as const,
            object: r.object,
            uniqueField: r.uniqueField,
            data: r.data,
          })),
        ],
      });

      const primaryCompanyId = String(baseComp.results[profile.primaryCompanyRef]!.id);
      const primaryPersonId = String(baseComp.results[profile.primaryPersonRef]!.id);
      const customRecordsCreated = profile.customRecords.filter(
        (r) => !existingCustomCodes.has(r.uniqueValue.trim().toLowerCase()),
      ).length;

      const dealTitles = profile.deals.map((d) => d.title);
      const primaryDealSpec = profile.deals[0];
      const secondaryDealSpec = profile.deals[1];

      const existing = await withOrgTx(pool, orgId, async (client) => {
        const dealsRes = await client.query<{ id: string; title: string }>(
          `SELECT id, title FROM public.crm_deals
           WHERE title = ANY($1::text[]) AND archived_at IS NULL
           ORDER BY created_at ASC`,
          [dealTitles],
        );
        const dealsByTitle = new Map<string, string>();
        for (const row of dealsRes.rows) {
          if (!dealsByTitle.has(row.title)) dealsByTitle.set(row.title, String(row.id));
        }

        const primaryDealExisting = dealsByTitle.get(primaryDealSpec.title) ?? null;

        const [linkRes, quoteRes, tasksRes, actsRes, tokensRes] = await Promise.all([
          primaryDealExisting
            ? client.query<{ id: string }>(
                `SELECT id FROM public.crm_record_links
                 WHERE relation_slug = 'deal_buying_committee'
                   AND source_record_id = $1 AND target_record_id = $2
                 LIMIT 1`,
                [primaryDealExisting, primaryPersonId],
              )
            : Promise.resolve({ rows: [] as Array<{ id: string }> }),
          primaryDealExisting
            ? client.query<{ id: string }>(
                `SELECT id FROM public.crm_quotes
                 WHERE deal_id = $1 AND title = $2
                 ORDER BY version_num ASC LIMIT 1`,
                [primaryDealExisting, profile.quote.title],
              )
            : Promise.resolve({ rows: [] as Array<{ id: string }> }),
          client.query<{ title: string }>(
            `SELECT title FROM public.crm_tasks WHERE title = ANY($1::text[])`,
            [[profile.task1Title, profile.task2Title]],
          ),
          client.query<{ summary: string }>(
            `SELECT summary FROM public.crm_activities WHERE summary = ANY($1::text[])`,
            [[profile.callSummary, profile.agentSummary, profile.flowSummary]],
          ),
          client.query<{ id: string; kind: string; slug: string | null; target_record_id: string | null }>(
            `SELECT id, kind, slug, target_record_id FROM public.crm_portal_tokens
             WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
               AND (kind = 'quote_room' OR slug = ANY($1::text[]))`,
            [[profile.formSlug, 'alice_discovery']],
          ),
        ]);

        return {
          dealsByTitle,
          primaryDealId: primaryDealExisting,
          secondaryDealId: dealsByTitle.get(secondaryDealSpec.title) ?? null,
          hasPrimaryDealLink: linkRes.rows.length > 0,
          quoteId: quoteRes.rows[0] ? String(quoteRes.rows[0].id) : null,
          taskTitles: new Set(tasksRes.rows.map((r) => r.title)),
          activitySummaries: new Set(actsRes.rows.map((r) => r.summary)),
          portalTokens: tokensRes.rows,
        };
      });

      let primaryDealId = existing.primaryDealId;
      let secondaryDealId = existing.secondaryDealId;
      let dealsCreated = 0;
      const missingOps: Array<
        | { refId: string; op: 'create'; object: 'deal'; data: Record<string, unknown> }
        | { refId: string; op: 'link'; data: Record<string, unknown> }
      > = [];

      for (const spec of profile.deals) {
        if (!existing.dealsByTitle.has(spec.title)) {
          missingOps.push({
            refId: spec.refId,
            op: 'create',
            object: 'deal',
            data: {
              title: spec.title,
              pipeline_slug: spec.pipelineSlug,
              stage_slug: spec.stageSlug,
              amount_cents: spec.amountCents,
              probability_bps: spec.probabilityBps,
              close_date: spec.closeDate,
              company_id: String(baseComp.results[spec.companyRef]!.id),
              primary_person_id: String(baseComp.results[spec.personRef]!.id),
            },
          });
          dealsCreated += 1;
        }
      }
      if (!existing.hasPrimaryDealLink) {
        missingOps.push({
          refId: 'link_primary',
          op: 'link',
          data: {
            relation_slug: 'deal_buying_committee',
            source_object_slug: 'deal',
            source_record_id: primaryDealId ?? `@${primaryDealSpec.refId}.id`,
            target_object_slug: 'person',
            target_record_id: primaryPersonId,
            role: 'champion',
          },
        });
      }

      if (missingOps.length > 0) {
        const dealComp = await repo.executeComposite(ctx, {
          rollbackOnFail: true,
          operations: missingOps,
        });
        if (!primaryDealId && dealComp.results[primaryDealSpec.refId]?.id) {
          primaryDealId = String(dealComp.results[primaryDealSpec.refId]!.id);
        }
        if (!secondaryDealId && dealComp.results[secondaryDealSpec.refId]?.id) {
          secondaryDealId = String(dealComp.results[secondaryDealSpec.refId]!.id);
          const rottingAgeDays = secondaryDealSpec.rottingAgeDays ?? 19;
          await withOrgTx(pool, orgId, async (client) => {
            await client.query(
              `UPDATE public.crm_deals SET stage_entered_at = now() - make_interval(days => $2) WHERE id = $1`,
              [secondaryDealId, rottingAgeDays],
            );
          });
        }
      }

      let quoteId = existing.quoteId;
      let quotesCreated = 0;
      if (!quoteId) {
        const quote = await repo.createQuote(ctx, primaryDealId!, {
          title: profile.quote.title,
          currency: 'USD',
          recipient_email: profile.quote.recipientEmail,
          line_items: profile.quote.lineItems,
        });
        quoteId = String(quote.quote.id);
        quotesCreated = 1;
      }

      if (!existing.taskTitles.has(profile.task1Title)) {
        await repo.createTask(ctx, {
          object_slug: 'deal',
          record_id: primaryDealId!,
          title: profile.task1Title,
          priority: 'high',
          assignee_id: 'alice',
          due_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        });
      }
      if (!existing.taskTitles.has(profile.task2Title)) {
        await repo.createTask(ctx, {
          object_slug: 'deal',
          record_id: secondaryDealId!,
          title: profile.task2Title,
          priority: 'normal',
          assignee_id: 'alice',
          due_at: new Date(Date.now() + 4 * 86_400_000).toISOString(),
        });
      }

      if (!existing.activitySummaries.has(profile.callSummary)) {
        await repo.createActivity(ctx, {
          object_slug: 'company',
          record_id: primaryCompanyId,
          kind: 'call',
          summary: profile.callSummary,
          body_text: profile.callBody,
        });
      }
      if (!existing.activitySummaries.has(profile.agentSummary)) {
        await repo.createActivity(
          { ...ctx, actorKind: 'agent', actorId: 'revenue-agent', sourceKind: 'agent' },
          {
            object_slug: 'deal',
            record_id: primaryDealId!,
            kind: 'note',
            summary: profile.agentSummary,
          },
        );
      }
      if (!existing.activitySummaries.has(profile.flowSummary)) {
        await repo.createActivity(
          { ...ctx, actorKind: 'flow', actorId: 'rotting-deal-sweep', sourceKind: 'flow' },
          {
            object_slug: 'deal',
            record_id: secondaryDealId!,
            kind: 'note',
            summary: profile.flowSummary,
          },
        );
      }

      const expiresAt = new Date(Date.now() + 14 * 86_400_000).toISOString();
      const hasQuoteToken = existing.portalTokens.some(
        (t) => t.kind === 'quote_room' && String(t.target_record_id ?? '') === quoteId,
      );
      const hasFormToken = existing.portalTokens.some(
        (t) => t.kind === 'lead_form' && t.slug === profile.formSlug,
      );
      const hasBookToken = existing.portalTokens.some(
        (t) => t.kind === 'booking_link' && t.slug === 'alice_discovery',
      );

      let quoteRoomPath: string | null = null;
      if (!hasQuoteToken) {
        const qTok = mintSignedPortalToken(orgId, portalSecret);
        await phase2.createPortalToken(ctx, {
          kind: 'quote_room',
          target_object_slug: 'quote',
          target_record_id: quoteId!,
          tokenSha256: qTok.tokenSha256,
          expiresAt,
        });
        quoteRoomPath = `/q/${qTok.rawToken}`;
      }

      let formPath: string | null = null;
      if (!hasFormToken) {
        const fTok = mintSignedPortalToken(orgId, portalSecret);
        await phase2.createPortalToken(ctx, {
          kind: 'lead_form',
          slug: profile.formSlug,
          tokenSha256: fTok.tokenSha256,
          expiresAt,
          config: { pipeline_slug: profile.pipelineSlug, round_robin_pool: ['alice', 'marcus'] },
        });
        formPath = `/apply/${fTok.rawToken}`;
      }

      let bookPath: string | null = null;
      if (!hasBookToken) {
        const bTok = mintSignedPortalToken(orgId, portalSecret);
        await phase2.createPortalToken(ctx, {
          kind: 'booking_link',
          slug: 'alice_discovery',
          tokenSha256: bTok.tokenSha256,
          expiresAt,
          config: { host_owner_id: 'alice' },
        });
        bookPath = `/book/${bTok.rawToken}`;
      }

      const existingSubKeys =
        profile.canonicalSubscriptions.length > 0
          ? await withOrgReadQuery<{ external_contract_key: string }>(
              pool,
              orgId,
              `SELECT external_contract_key
               FROM public.crm_subscriptions
               WHERE external_contract_key = ANY($1::text[])`,
              [profile.canonicalSubscriptions.map((s) => s.externalContractKey)],
            ).then((res) => new Set(res.rows.map((r) => r.external_contract_key)))
          : new Set<string>();

      let subscriptionsCreated = 0;
      for (const spec of profile.canonicalSubscriptions) {
        if (existingSubKeys.has(spec.externalContractKey)) continue;
        await createSubscription(pool, ctx, {
          company_id: String(baseComp.results[spec.companyRef]!.id),
          primary_person_id: String(baseComp.results[spec.personRef]!.id),
          external_contract_key: spec.externalContractKey,
          plan_name: spec.planName,
          currency: spec.currency,
          billing_interval: spec.billingInterval,
          status: 'active',
          current_arr_cents: spec.arrCents,
          current_mrr_cents: spec.mrrCents,
          seat_count: spec.seatCount,
          started_on: spec.startedOn,
          current_term_start: spec.termStart,
          current_term_end: spec.termEnd,
          auto_renew: true,
          owner_id: spec.ownerId,
          custom_fields: {},
          line_items_snapshot: [],
        });
        subscriptionsCreated += 1;
      }

      const subscriptionsCount = profile.canonicalSubscriptions.length;
      const workspaceDeploymentsCount = profile.customRecords.filter(
        (r) => r.object === 'workspace_deployment',
      ).length;
      const workspaceDeploymentsCreated = profile.customRecords.filter(
        (r) => r.object === 'workspace_deployment' && !existingCustomCodes.has(r.uniqueValue.trim().toLowerCase()),
      ).length;

      console.log(
        JSON.stringify(
          {
            ok: true,
            orgId,
            pack: packSlug,
            idempotent_reused: Boolean(
              dealsCreated === 0 &&
                quotesCreated === 0 &&
                customRecordsCreated === 0 &&
                subscriptionsCreated === 0,
            ),
            seeded: {
              companies: profile.companies.length,
              people: profile.people.length,
              deals: profile.deals.length,
              workspace_deployments: workspaceDeploymentsCount,
              subscriptions: subscriptionsCount,
              quotes: 1,
              deals_created: dealsCreated,
              workspace_deployments_created: workspaceDeploymentsCreated,
              subscriptions_created: subscriptionsCreated,
              quotes_created: quotesCreated,
            },
            portals: {
              quote_room: quoteRoomPath,
              lead_form: formPath,
              ...(packSlug === 'b2b-wholesale-commerce' ? { wholesale_application: formPath } : {}),
              booking_link: bookPath,
            },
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

  if (command === 'import') {
    return runCliImportCommand(args, flags, {
      resolveApiUrl,
      parseBooleanFlag,
    });
  }

  if (command === 'eval') {
    const apiUrl = resolveApiUrl(flags);
    const token = typeof flags.token === 'string' ? flags.token : (process.env.ARCHWAY_CRM_TOKEN ?? '');
    const mode = typeof flags.mode === 'string' ? flags.mode : 'both';
    const res = await fetch(`${apiUrl}/v1/agents/eval`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ mode }),
    });
    const json = (await res.json()) as { ok?: boolean; report?: { overall_passed?: boolean } };
    console.log(JSON.stringify(json, null, 2));
    return res.ok && json.ok && json.report?.overall_passed ? 0 : 1;
  }

  if (command === 'mcp-stdio') {
    const apiUrl = resolveApiUrl(flags);
    const token =
      typeof flags.token === 'string'
        ? flags.token
        : (process.env.ARCHWAY_CRM_AGENT_KEY ?? process.env.ARCHWAY_CRM_TOKEN ?? '');
    const orgId = typeof flags.org === 'string' ? flags.org : process.env.ARCHWAY_CRM_ORG_ID;
    if (!token) {
      console.error('mcp-stdio requires --token or ARCHWAY_CRM_AGENT_KEY / ARCHWAY_CRM_TOKEN');
      return 2;
    }

    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      let isNotification = false;
      let parsedId: string | number | null = null;
      try {
        const rpc = JSON.parse(line) as Record<string, unknown>;
        const isObj = Boolean(rpc) && typeof rpc === 'object' && !Array.isArray(rpc);
        const hasId = isObj && Object.prototype.hasOwnProperty.call(rpc, 'id') && rpc.id !== undefined;
        isNotification = isObj && rpc.jsonrpc === '2.0' && typeof rpc.method === 'string' && !hasId;
        parsedId = hasId ? ((rpc.id as string | number | null) ?? null) : null;
        const res = await fetch(`${apiUrl}/v1/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${token}`,
            ...(orgId ? { 'x-archway-org-id': orgId } : {}),
          },
          body: line,
        });
        const text = (await res.text()).trim();
        if (isNotification || res.status === 202 || res.status === 204 || !text) {
          continue;
        }
        process.stdout.write(`${text.replace(/\r?\n/g, ' ')}\n`);
      } catch (err) {
        if (isNotification) {
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const code = err instanceof SyntaxError ? -32700 : -32603;
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: parsedId, error: { code, message: msg } })}\n`,
        );
      }
    }
    return 0;
  }

  if (command === 'ask') {
    const question = args.join(' ').trim();
    if (!question) {
      console.error('Usage: archway-crm ask "<question>" [--api-url <url>] [--token <token>] [--org <orgId>] [--format json|jsonl|yaml|pretty] [--transform <path>]');
      return 2;
    }
    const apiUrl = resolveApiUrl(flags);
    const token = typeof flags.token === 'string' ? flags.token : (process.env.ARCHWAY_CRM_TOKEN ?? '');
    const orgId = typeof flags.org === 'string' ? flags.org : process.env.ARCHWAY_CRM_ORG_ID;
    if (!canWriteOverRest(token)) {
      console.error(needsPersonToken('ask'));
      return 2;
    }
    const res = await fetch(`${apiUrl}/v1/agent/ask`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        ...(orgId ? { 'x-archway-org-id': orgId } : {}),
      },
      body: JSON.stringify({
        question,
        record_object_slug: typeof flags.object === 'string' ? flags.object : undefined,
        record_id: typeof flags.record === 'string' ? flags.record : undefined,
      }),
    });
    const data = await res.json();
    emitFormatted(data, flags);
    return res.ok ? 0 : 1;
  }

  if (command === 'fs') {
    const sub = args[0] ?? 'ls';
    const targetPath = args[1] ?? '';
    const apiUrl = resolveApiUrl(flags);
    const isWrite = sub === 'put' || sub === 'rm';
    const token =
      typeof flags.token === 'string'
        ? flags.token
        : ((isWrite ? undefined : process.env.ARCHWAY_CRM_AGENT_KEY) ?? process.env.ARCHWAY_CRM_TOKEN ?? '');
    const orgId = typeof flags.org === 'string' ? flags.org : process.env.ARCHWAY_CRM_ORG_ID;
    if (isWrite && !canWriteOverRest(token)) {
      console.error(needsPersonToken(`fs ${sub}`));
      return 2;
    }
    if (!token) {
      console.error('fs requires --token or ARCHWAY_CRM_AGENT_KEY / ARCHWAY_CRM_TOKEN');
      return 2;
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      ...(orgId ? { 'x-archway-org-id': orgId } : {}),
    };
    let res: Response;
    if (sub === 'ls') {
      res = await fetch(`${apiUrl}/v1/filesystem`, { headers });
    } else if (sub === 'get') {
      if (!targetPath) {
        console.error('Usage: archway-crm fs get <knowledge|skills>/<scope>/<file.md>');
        return 2;
      }
      res = await fetch(`${apiUrl}/v1/filesystem/${targetPath.replace(/^\/+/, '')}`, { headers });
    } else if (sub === 'put') {
      const localFile = args[2];
      if (!targetPath || !localFile) {
        console.error('Usage: archway-crm fs put <knowledge|skills>/<scope>/<file.md> <localFile.md>');
        return 2;
      }
      const content = readFileSync(localFile, 'utf8');
      res = await fetch(`${apiUrl}/v1/filesystem/${targetPath.replace(/^\/+/, '')}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          title: typeof flags.title === 'string' ? flags.title : targetPath.split('/').pop(),
          tldr: typeof flags.tldr === 'string' ? flags.tldr : undefined,
          content_markdown: content,
        }),
      });
    } else if (sub === 'rm') {
      if (!targetPath) {
        console.error('Usage: archway-crm fs rm <knowledge|skills>/<scope>/<file.md>');
        return 2;
      }
      res = await fetch(`${apiUrl}/v1/filesystem/${targetPath.replace(/^\/+/, '')}`, {
        method: 'DELETE',
        headers,
      });
    } else {
      console.error('Usage: archway-crm fs <ls|get|put|rm> [path] [localFile]');
      return 2;
    }
    const data = await res.json();
    emitFormatted(data, flags);
    return res.ok ? 0 : 1;
  }

  if (command === 'pipelines') {
    const apiUrl = resolveApiUrl(flags);
    const token = String(flags.token ?? process.env.ARCHWAY_CRM_TOKEN ?? '');
    if (!token) {
      console.error('Missing token: pass --token or set ARCHWAY_CRM_TOKEN');
      return 2;
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };
    if (typeof flags.org === 'string') headers['x-archway-org-id'] = flags.org;
    const sub = args[0] ?? 'list';
    let res: Response;
    if (sub === 'list') {
      const qs = flags['include-archived'] ? '?include_archived=true' : '';
      res = await fetch(`${apiUrl}/v1/pipelines${qs}`, { headers });
    } else if (sub === 'get') {
      const slug = args[1];
      if (!slug) {
        console.error('Usage: archway-crm pipelines get <slug>');
        return 2;
      }
      res = await fetch(`${apiUrl}/v1/pipelines/${encodeURIComponent(slug)}`, { headers });
    } else if (sub === 'create') {
      const file = args[1];
      if (!file) {
        console.error('Usage: archway-crm pipelines create <pipeline.json>');
        return 2;
      }
      res = await fetch(`${apiUrl}/v1/pipelines`, {
        method: 'POST',
        headers,
        body: readFileSync(file, 'utf8'),
      });
    } else if (sub === 'transfer') {
      const dealId = args[1];
      const pipelineSlug = args[2];
      const stageSlug = args[3];
      if (!dealId || !pipelineSlug || !stageSlug) {
        console.error('Usage: archway-crm pipelines transfer <dealId> <pipelineSlug> <stageSlug> [--notes "..."]');
        return 2;
      }
      res = await fetch(`${apiUrl}/v1/deals/${encodeURIComponent(dealId)}/transfer-pipeline`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          pipeline_slug: pipelineSlug,
          stage_slug: stageSlug,
          ...(typeof flags.notes === 'string' ? { notes: flags.notes } : {}),
        }),
      });
    } else {
      console.error('Usage: archway-crm pipelines <list|get|create|transfer> ...');
      return 2;
    }
    const data = await res.json();
    emitFormatted(data, flags);
    return res.ok ? 0 : 1;
  }

  if (command === 'gtm') {
    const apiUrl = resolveApiUrl(flags);
    const token = String(flags.token ?? process.env.ARCHWAY_CRM_TOKEN ?? '');
    if (!token) {
      console.error('Missing token: pass --token or set ARCHWAY_CRM_TOKEN');
      return 2;
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };
    if (typeof flags.org === 'string') headers['x-archway-org-id'] = flags.org;
    const sub = args[0] ?? 'export';

    if (sub === 'export') {
      const res = await fetch(`${apiUrl}/v1/gtm/config/export`, { headers });
      const data = (await res.json()) as { ok?: boolean; bundle?: unknown; content_sha256?: string };
      if (res.ok && typeof flags.out === 'string' && flags.out.trim() && data.bundle) {
        writeFileSync(flags.out.trim(), `${JSON.stringify(data.bundle, null, 2)}\n`, 'utf8');
        emitFormatted({ ok: true, wrote: flags.out.trim(), content_sha256: data.content_sha256 ?? null }, flags);
        return 0;
      }
      emitFormatted(data, flags);
      return res.ok ? 0 : 1;
    }

    if (sub === 'diff' || sub === 'apply') {
      const file = args[1];
      if (!file) {
        console.error(`Usage: archway-crm gtm ${sub} <gtm-config.json> [--exit-code]`);
        return 2;
      }
      const parsedBundle = JSON.parse(readFileSync(file, 'utf8'));
      const res = await fetch(`${apiUrl}/v1/gtm/config/${sub}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ bundle: parsedBundle }),
      });
      const data = (await res.json()) as { ok?: boolean; diff?: { has_changes?: boolean } };
      emitFormatted(data, flags);
      if (!res.ok) return 1;
      if (sub === 'diff' && Boolean(flags['exit-code']) && data.diff?.has_changes) {
        return 1;
      }
      return 0;
    }

    if (sub === 'buckets') {
      const res = await fetch(`${apiUrl}/v1/analytics/origin-buckets`, { headers });
      const data = await res.json();
      emitFormatted(data, flags);
      return res.ok ? 0 : 1;
    }

    if (sub === 'revivals') {
      const res = await fetch(`${apiUrl}/v1/analytics/revival-radar`, { headers });
      const data = await res.json();
      emitFormatted(data, flags);
      return res.ok ? 0 : 1;
    }

    if (sub === 'evidence') {
      const quarter = typeof flags.quarter === 'string' && flags.quarter.trim() ? flags.quarter.trim() : undefined;
      const res = await fetch(`${apiUrl}/v1/reports/evidence-drop`, {
        method: 'POST',
        headers,
        body: JSON.stringify(quarter ? { quarter } : {}),
      });
      const data = await res.json();
      emitFormatted(data, flags);
      return res.ok ? 0 : 1;
    }

    if (sub === 'dream') {
      const res = await fetch(`${apiUrl}/v1/gtm/dream`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ apply: Boolean(flags.apply) }),
      });
      const data = await res.json();
      emitFormatted(data, flags);
      return res.ok ? 0 : 1;
    }

    if (sub === 'threading') {
      const qs =
        typeof flags['min-amount-cents'] === 'string' && flags['min-amount-cents'].trim()
          ? `?min_amount_cents=${encodeURIComponent(flags['min-amount-cents'].trim())}`
          : '';
      const res = await fetch(`${apiUrl}/v1/analytics/threading-gaps${qs}`, { headers });
      const data = await res.json();
      emitFormatted(data, flags);
      return res.ok ? 0 : 1;
    }

    if (sub === 'simulate') {
      const res = await fetch(`${apiUrl}/v1/gtm/simulate-journey`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          ...(typeof flags.email === 'string' && flags.email.trim() ? { email: flags.email.trim() } : {}),
          ...(typeof flags.company === 'string' && flags.company.trim() ? { company_name: flags.company.trim() } : {}),
        }),
      });
      const data = await res.json();
      emitFormatted(data, flags);
      return res.ok ? 0 : 1;
    }

    if (sub === 'sweep') {
      const res = await fetch(`${apiUrl}/v1/gtm/command-sweep`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ dry_run: Boolean(flags['dry-run']) }),
      });
      const data = await res.json();
      emitFormatted(data, flags);
      return res.ok ? 0 : 1;
    }

    if (sub === 'capture') {
      const bucket = typeof flags.bucket === 'string' && flags.bucket.trim() ? flags.bucket.trim() : args[1];
      if (!bucket) {
        console.error(
          'Usage: archway-crm gtm capture --bucket <origin_bucket> [--email <email>] [--first-name <name>] [--last-name <name>] [--company <name>] [--domain <domain>] [--title <title>] [--note <text>]',
        );
        return 2;
      }
      const person: Record<string, string> = {};
      if (typeof flags.email === 'string' && flags.email.trim()) person.email = flags.email.trim();
      if (typeof flags['first-name'] === 'string' && flags['first-name'].trim()) person.first_name = flags['first-name'].trim();
      if (typeof flags['last-name'] === 'string' && flags['last-name'].trim()) person.last_name = flags['last-name'].trim();
      if (typeof flags.name === 'string' && flags.name.trim()) person.full_name = flags.name.trim();
      if (typeof flags.title === 'string' && flags.title.trim()) person.title = flags.title.trim();
      if (typeof flags.linkedin === 'string' && flags.linkedin.trim()) person.linkedin_url = flags.linkedin.trim();
      const company: Record<string, string> = {};
      if (typeof flags.company === 'string' && flags.company.trim()) company.name = flags.company.trim();
      if (typeof flags.domain === 'string' && flags.domain.trim()) company.domain = flags.domain.trim();
      if (typeof flags.industry === 'string' && flags.industry.trim()) company.industry = flags.industry.trim();

      const payload: Record<string, unknown> = {
        origin_bucket: bucket,
        ...(typeof flags.event === 'string' && flags.event.trim() ? { event_type: flags.event.trim() } : {}),
        ...(typeof flags.url === 'string' && flags.url.trim() ? { source_url: flags.url.trim() } : {}),
        ...(Object.keys(person).length > 0 ? { person } : {}),
        ...(company.name ? { company } : {}),
        ...(typeof flags.note === 'string' && flags.note.trim() ? { note: flags.note.trim() } : {}),
      };
      const res = await fetch(`${apiUrl}/v1/gtm/capture`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      emitFormatted(data, flags);
      return res.ok ? 0 : 1;
    }

    console.error('Usage: archway-crm gtm <export|diff|apply|capture|buckets|revivals|evidence|dream|threading|simulate|sweep> [args] [--out file] [--exit-code]');
    return 2;
  }

  emitFormatted(
    {
      cli: 'archway-crm',
      version: '2.7.0',
      commands: [
        'migrate --database-url <adminUrl> --app-password <secret>',
        'seed --database-url <appUrl> [--org org_demo] [--pack b2b-core] [--portal-secret <secret>]',
        'import --source salesforce|hubspot|folk|attio|apollo|generic (--api-url <url> --token <token> | --database-url <appUrl>) [--org org_demo] [--pipeline <slug>] [--dry-run] [--number-format auto|us|eu] [--date-format auto|iso|mdy|dmy] [--confirm-ambiguous-matches] [--preserve-custom-schema] [--target-list-name <name> | --list-name <name>] [--owner-map file.json] [--pipeline-map file.json] [--stage-map file.json] [--reconciliation-out file.json] [--companies ... --people ... --deals ... --activities ... --lists ...]',
        'import status <jobId> [--api-url <url>] [--token <token>] [--reconciliation-out file.json]',
        'import rollback <jobId> [--force] [--force-skip-modified] [--dry-run] [--api-url <url>] [--token <token>]',
        'validate <pack.json>',
        'plan <pack.json> [--prune]',
        'apply <pack.json> --dry-run=false',
        'export --database-url <appUrl> [--org org_demo]',
        'query <objectSlug> "<nl query>" --database-url <appUrl>',
        'ask "<question>" [--api-url <url>] [--token <token>] [--format json|jsonl|yaml|pretty] [--transform <path>]',
        'fs <ls|get|put|rm> [path] [localFile] [--api-url <url>] [--token <token>] [--format json|jsonl|yaml|pretty]',
        'pipelines <list|get|create|transfer> [args] [--api-url <url>] [--token <token>] [--format json|jsonl|yaml|pretty]',
        'gtm <export|diff|apply|capture|buckets|revivals|evidence|dream|threading|simulate|sweep> [args] [--out file] [--exit-code] [--apply] [--dry-run] [--api-url <url>] [--token <token>]',
        'eval [--api-url <url>] [--token <token>] [--mode deterministic|live_ai|both]',
        'mcp-stdio [--api-url <url>] [--token <acrm_ag_or_token>] [--org <orgId>]',
        'doctor [--api-url <url>] [--database-url <appUrl>] [--format pretty|json]',
        'mcp-config --client claude|cursor|codex|http [--api-url <url>] [--token <token>] [--transport stdio|http] [--org <orgId>]',
      ],
    },
    flags,
  );
  return 0;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
