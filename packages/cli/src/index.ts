#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { planConfigApply, validateConfigPack } from '@archwayai/crm-config';
import { createCrmPool, CrmRepository } from '@archwayai/crm-db';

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

  console.log(
    JSON.stringify({
      cli: 'archway-crm',
      version: '0.1.0',
      commands: ['validate <pack.json>', 'plan <pack.json>', 'apply <pack.json> --dry-run=false'],
    }),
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
