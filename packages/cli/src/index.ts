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
  CrmPhase2Repository,
  CrmPhase4Repository,
  CrmRepository,
  withOrgTx,
} from '@archwayai/crm-db';
import { formatCliOutput, type CliOutputFormat } from './v23-formatters.js';

export * from './v23-formatters.js';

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

// REST refuses writes from agent keys.
const canWriteOverRest = (token: string): boolean => token !== '' && !token.startsWith('acrm_ag.');
const needsPersonToken = (command: string): string =>
  `${command} needs a person's token, because agent keys (acrm_ag.…) cannot write over REST. Set ARCHWAY_CRM_TOKEN or pass --token.`;

export async function runCli(argv: string[]): Promise<number> {
  const { command, args, flags } = parseArgs(argv);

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
      console.error('Usage: archway-crm seed --database-url <appUrl> [--org <orgId>] [--pack <slug>]');
      return 2;
    }
    const orgId = typeof flags.org === 'string' ? flags.org : (process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo');
    const packSlug = typeof flags.pack === 'string' ? flags.pack : 'b2b-wholesale-commerce';
    const portalSecret =
      typeof flags['portal-secret'] === 'string'
        ? flags['portal-secret']
        : (process.env.CRM_REPLY_SIGNING_SECRET ?? 'dev_reply_signing_secret_only');

    const packPath = fileURLToPath(new URL(`../../../packs/${packSlug}.crm.json`, import.meta.url));
    const pack = JSON.parse(readFileSync(packPath, 'utf8'));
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

      const comp = await repo.executeComposite(ctx, {
        rollbackOnFail: true,
        operations: [
          {
            refId: 'northstar',
            op: 'upsert',
            object: 'company',
            uniqueField: 'domain_norm',
            data: { name: 'Northstar Roasters', domain_norm: 'northstarroasters.com', industry: 'Specialty Beverage', arr_cents: 42_000_000, owner_id: 'alice' },
          },
          {
            refId: 'pacific',
            op: 'upsert',
            object: 'company',
            uniqueField: 'domain_norm',
            data: { name: 'Pacific Craft Grocers', domain_norm: 'pacificcraft.co', industry: 'Regional Retail', arr_cents: 115_000_000, lifecycle_stage: 'customer', owner_id: 'alice' },
          },
          {
            refId: 'maya',
            op: 'upsert',
            object: 'person',
            uniqueField: 'primary_email_norm',
            data: { first_name: 'Maya', last_name: 'Chen', primary_email_norm: 'maya@northstarroasters.com', title: 'VP of Wholesale Buying', company_id: '@northstar.id', relationship_score: 86 },
          },
          {
            refId: 'devon',
            op: 'upsert',
            object: 'person',
            uniqueField: 'primary_email_norm',
            data: { first_name: 'Devon', last_name: 'Patel', primary_email_norm: 'devon@pacificcraft.co', title: 'Director of Merchandising', company_id: '@pacific.id', relationship_score: 74 },
          },
          {
            refId: 'deal_ns',
            op: 'create',
            object: 'deal',
            data: {
              title: 'Northstar Q1 Regional Wholesale Rollout',
              pipeline_slug: 'wholesale',
              stage_slug: 'proposal',
              amount_cents: 4_800_000,
              probability_bps: 6000,
              close_date: '2027-01-30',
              company_id: '@northstar.id',
              primary_person_id: '@maya.id',
            },
          },
          {
            refId: 'deal_pc',
            op: 'create',
            object: 'deal',
            data: {
              title: 'Pacific Craft 2027 Annual Private Label Renewal',
              pipeline_slug: 'wholesale',
              stage_slug: 'proposal',
              amount_cents: 12_500_000,
              probability_bps: 8000,
              close_date: '2027-01-15',
              company_id: '@pacific.id',
              primary_person_id: '@devon.id',
            },
          },
          {
            refId: 'link_ns',
            op: 'link',
            data: {
              relation_slug: 'deal_buying_committee',
              source_object_slug: 'deal',
              source_record_id: '@deal_ns.id',
              target_object_slug: 'person',
              target_record_id: '@maya.id',
              role: 'champion',
            },
          },
        ],
      });

      const northstarId = String(comp.results.northstar!.id);
      const dealNsId = String(comp.results.deal_ns!.id);
      const dealPcId = String(comp.results.deal_pc!.id);

      // Backdate Pacific Craft's stage_entered_at by 19 days so /today demonstrates live rotting SLA alerts
      await withOrgTx(pool, orgId, async (client) => {
        await client.query(
          `UPDATE public.crm_deals SET stage_entered_at = now() - interval '19 days' WHERE id = $1`,
          [dealPcId],
        );
      });

      const quote = await repo.createQuote(ctx, dealNsId, {
        title: 'Northstar Q1 Wholesale Rollout — Net-30 Tier',
        currency: 'USD',
        recipient_email: 'maya@northstarroasters.com',
        line_items: [
          { name: 'Single-Origin Wholesale Pallet (Case x48)', sku: 'SKU-ROAST-48', quantity: 20, unit_price_cents: 220_000, discount_bps: 500 },
          { name: 'Cold Chain Regional Delivery & Merchandising Kit', sku: 'SKU-LOG-01', quantity: 1, unit_price_cents: 620_000 },
        ],
      });

      // Seed realistic open tasks & timeline/awareness activity so /today and Record 360 look complete out of the box
      await repo.createTask(ctx, {
        object_slug: 'deal',
        record_id: dealNsId,
        title: 'Confirm Q1 cold-chain delivery window with Maya Chen',
        priority: 'high',
        assignee_id: 'alice',
        due_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      });
      await repo.createTask(ctx, {
        object_slug: 'deal',
        record_id: dealPcId,
        title: 'Share revised Net-30 tier schedule for Pacific Craft renewal',
        priority: 'normal',
        assignee_id: 'alice',
        due_at: new Date(Date.now() + 4 * 86_400_000).toISOString(),
      });
      await repo.createActivity(ctx, {
        object_slug: 'company',
        record_id: northstarId,
        kind: 'call',
        summary: 'Discovery call with Maya Chen — confirmed 20-pallet Q1 rollout and Net-30 terms',
        body_text: 'Maya approved sample roast profile across 14 regional stores; requested finalized quote PDF for procurement sign-off.',
      });
      await repo.createActivity(
        { ...ctx, actorKind: 'agent', actorId: 'revenue-agent', sourceKind: 'agent' },
        {
          object_slug: 'deal',
          record_id: dealNsId,
          kind: 'note',
          summary: 'Drafted Quote v1 ($48,000) with 5.0% pallet discount — queued for Action Ledger approval',
        },
      );
      await repo.createActivity(
        { ...ctx, actorKind: 'flow', actorId: 'rotting-deal-sweep', sourceKind: 'flow' },
        {
          object_slug: 'deal',
          record_id: dealPcId,
          kind: 'note',
          summary: 'Flagged Pacific Craft renewal (19d in Quote & Terms, 10d SLA threshold)',
        },
      );

      const expiresAt = new Date(Date.now() + 14 * 86_400_000).toISOString();
      const qTok = mintSignedPortalToken(orgId, portalSecret);
      await phase2.createPortalToken(ctx, {
        kind: 'quote_room',
        target_object_slug: 'quote',
        target_record_id: String(quote.quote.id),
        tokenSha256: qTok.tokenSha256,
        expiresAt,
      });

      const fTok = mintSignedPortalToken(orgId, portalSecret);
      await phase2.createPortalToken(ctx, {
        kind: 'lead_form',
        slug: 'wholesale_application',
        tokenSha256: fTok.tokenSha256,
        expiresAt,
        config: { pipeline_slug: 'wholesale', round_robin_pool: ['alice', 'marcus'] },
      });

      const bTok = mintSignedPortalToken(orgId, portalSecret);
      await phase2.createPortalToken(ctx, {
        kind: 'booking_link',
        slug: 'alice_discovery',
        tokenSha256: bTok.tokenSha256,
        expiresAt,
        config: { host_owner_id: 'alice' },
      });

      console.log(
        JSON.stringify(
          {
            ok: true,
            orgId,
            pack: packSlug,
            seeded: {
              companies: 2,
              people: 2,
              deals: 2,
              quotes: 1,
            },
            portals: {
              quote_room: `/q/${qTok.rawToken}`,
              wholesale_application: `/apply/${fTok.rawToken}`,
              booking_link: `/book/${bTok.rawToken}`,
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
    const source = typeof flags.source === 'string' ? flags.source : '';
    const dbUrl = typeof flags['database-url'] === 'string' ? flags['database-url'] : process.env.DATABASE_URL;
    if (!['salesforce', 'hubspot', 'folk', 'attio'].includes(source) || !dbUrl) {
      console.error('Usage: archway-crm import --source salesforce|hubspot|folk|attio --database-url <appUrl> [--companies f.csv] [--people f.csv] [--deals f.csv]');
      return 2;
    }
    const orgId = typeof flags.org === 'string' ? flags.org : (process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo');
    const pool = createCrmPool(dbUrl);
    try {
      const repo = new CrmRepository(pool);
      const phase4 = new CrmPhase4Repository(pool, repo);
      const out = await phase4.executeIncumbentMigration(
        { orgId, actorId: 'cli_importer', actorKind: 'person', sourceKind: 'cli', role: 'admin' },
        {
          source: source as 'salesforce' | 'hubspot' | 'folk' | 'attio',
          companiesCsv: typeof flags.companies === 'string' ? readFileSync(flags.companies, 'utf8') : undefined,
          peopleCsv: typeof flags.people === 'string' ? readFileSync(flags.people, 'utf8') : undefined,
          dealsCsv: typeof flags.deals === 'string' ? readFileSync(flags.deals, 'utf8') : undefined,
        },
      );
      console.log(JSON.stringify({ ok: true, ...out }, null, 2));
      return 0;
    } finally {
      await pool.end();
    }
  }

  if (command === 'eval') {
    const apiUrl = (typeof flags['api-url'] === 'string' ? flags['api-url'] : process.env.CRM_API_URL ?? 'http://127.0.0.1:4201').replace(/\/+$/, '');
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
    const apiUrl = (
      typeof flags['api-url'] === 'string'
        ? flags['api-url']
        : process.env.CRM_API_URL ?? 'https://api.crm.archwayai.com'
    ).replace(/\/+$/, '');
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
      let parsedId: string | number | null = null;
      try {
        const rpc = JSON.parse(line) as { id?: string | number | null };
        parsedId = rpc.id ?? null;
        const res = await fetch(`${apiUrl}/v1/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
            ...(orgId ? { 'x-archway-org-id': orgId } : {}),
          },
          body: line,
        });
        const text = await res.text();
        process.stdout.write(`${text.replace(/\r?\n/g, ' ')}\n`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: parsedId, error: { code: -32603, message: msg } })}\n`,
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
    const apiUrl = (
      typeof flags['api-url'] === 'string'
        ? flags['api-url']
        : process.env.CRM_API_URL ?? 'https://api.crm.archwayai.com'
    ).replace(/\/+$/, '');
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
    const apiUrl = (
      typeof flags['api-url'] === 'string'
        ? flags['api-url']
        : process.env.CRM_API_URL ?? 'https://api.crm.archwayai.com'
    ).replace(/\/+$/, '');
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
    const apiUrl = String(flags['api-url'] ?? process.env.CRM_API_URL ?? 'http://127.0.0.1:4201').replace(/\/+$/, '');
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
    const apiUrl = String(flags['api-url'] ?? process.env.CRM_API_URL ?? 'http://127.0.0.1:4201').replace(/\/+$/, '');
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
      const quarter = typeof flags.quarter === 'string' && flags.quarter.trim() ? flags.quarter.trim() : '2026-Q4';
      const res = await fetch(`${apiUrl}/v1/reports/evidence-drop`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ quarter }),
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
      version: '2.5.0',
      commands: [
        'migrate --database-url <adminUrl> --app-password <secret>',
        'seed --database-url <appUrl> [--org org_demo]',
        'import --source salesforce|hubspot|folk --database-url <appUrl> [--companies ... --people ... --deals ...]',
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
