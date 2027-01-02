import {
  CRM_CONFIG_SCHEMA,
  crmConfigPackSchema,
  type CrmConfigPack,
} from '@archwayai/crm-contracts';
import {
  loadRootEnvIfPresent,
  parseDotEnvContent,
  sha256Hex as rawSha256Hex,
  type LoadRootEnvOptions,
  type LoadRootEnvResult,
} from '@archwayai/crm-contracts/server';
import { initKernel, type SecretFinding } from '@archwayai/crm-kernel-wasm';

export {
  loadRootEnvIfPresent,
  parseDotEnvContent,
  type LoadRootEnvOptions,
  type LoadRootEnvResult,
};

export interface ConfigValidationError {
  path: string;
  message: string;
}

export type ConfigValidationResult =
  | {
      ok: true;
      pack: CrmConfigPack;
      content_sha256: string;
      revision: string;
      errors: [];
    }
  | {
      ok: false;
      errors: ConfigValidationError[];
    };

export interface ConfigDiffEntry {
  resourceType: keyof CrmConfigPack['resources'];
  slug: string;
  action: 'create' | 'update' | 'delete' | 'unchanged';
}

export interface ConfigPlan {
  from_revision: string | null;
  to_revision: string;
  content_sha256: string;
  plan_hash: string;
  prune: boolean;
  dry_run: boolean;
  changes: ConfigDiffEntry[];
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`;
  }
  throw new Error('Unsupported JSON value');
}

export function sha256Hex(input: string): string {
  return `sha256:${rawSha256Hex(input)}`;
}

export function stripContentHash(pack: CrmConfigPack): Omit<CrmConfigPack, 'content_sha256'> {
  const { content_sha256: _ignored, ...rest } = pack;
  return rest;
}

export async function validateConfigPack(raw: unknown): Promise<ConfigValidationResult> {
  const kernel = await initKernel();
  const secretFindings: SecretFinding[] = kernel.scanRawSecrets(raw);
  if (secretFindings.length > 0) {
    return {
      ok: false,
      errors: secretFindings.map((f) => ({
        path: f.path,
        message: `Raw secret detected (${f.pattern}); use { "$secretRef": "connect:..." } instead`,
      })),
    };
  }

  const parsed = crmConfigPackSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => ({
        path: `$.${i.path.join('.')}`,
        message: i.message,
      })),
    };
  }

  const pack = parsed.data;
  const errors: ConfigValidationError[] = [];

  // Guard max 50 indexed custom fields per object (RFC Section 4.1)
  for (const obj of pack.resources.objects) {
    const indexedCount = obj.fields.filter((f) => f.is_indexed).length;
    if (indexedCount > 50) {
      errors.push({
        path: `$.resources.objects.${obj.slug}`,
        message: `Object '${obj.slug}' declares ${indexedCount} indexed fields (max 50)`,
      });
    }
    const fieldSlugs = new Set<string>();
    for (const f of obj.fields) {
      if (fieldSlugs.has(f.slug)) {
        errors.push({
          path: `$.resources.objects.${obj.slug}.fields.${f.slug}`,
          message: `Duplicate field slug '${f.slug}'`,
        });
      }
      fieldSlugs.add(f.slug);
    }
  }

  // Validate unique slugs per resource family
  const checkUnique = (items: Array<{ slug?: string; provider?: string }>, family: string) => {
    const seen = new Set<string>();
    for (const item of items) {
      const key = item.slug ?? item.provider ?? '';
      if (seen.has(key)) {
        errors.push({ path: `$.resources.${family}.${key}`, message: `Duplicate slug '${key}'` });
      }
      seen.add(key);
    }
  };
  checkUnique(pack.resources.objects, 'objects');
  checkUnique(pack.resources.relations, 'relations');
  checkUnique(pack.resources.pipelines, 'pipelines');
  checkUnique(pack.resources.views, 'views');
  checkUnique(pack.resources.lists, 'lists');
  checkUnique(pack.resources.teams, 'teams');

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const stripped = stripContentHash(pack);
  const content_sha256 = kernel.configDigest(CRM_CONFIG_SCHEMA, stripped);
  if (pack.content_sha256 && pack.content_sha256 !== content_sha256) {
    return {
      ok: false,
      errors: [
        {
          path: '$.content_sha256',
          message: `Digest mismatch: expected ${content_sha256}, got ${pack.content_sha256}`,
        },
      ],
    };
  }

  const revision = `cfg_${content_sha256.slice('sha256:'.length, 'sha256:'.length + 16)}`;
  return {
    ok: true,
    pack: { ...stripped, content_sha256 },
    content_sha256,
    revision,
    errors: [],
  };
}

export async function planConfigApply(
  current: CrmConfigPack | null,
  desiredRaw: unknown,
  opts: { prune?: boolean; dryRun?: boolean; currentRevision?: string | null } = {},
): Promise<{ ok: true; plan: ConfigPlan; pack: CrmConfigPack } | { ok: false; errors: ConfigValidationError[] }> {
  const validated = await validateConfigPack(desiredRaw);
  if (!validated.ok) return validated;

  const prune = opts.prune ?? false;
  const dryRun = opts.dryRun ?? true;
  const changes: ConfigDiffEntry[] = [];

  const families: Array<{ key: keyof CrmConfigPack['resources']; keyFn: (x: Record<string, unknown>) => string }> = [
    { key: 'objects', keyFn: (x) => String(x.slug) },
    { key: 'relations', keyFn: (x) => String(x.slug) },
    { key: 'pipelines', keyFn: (x) => String(x.slug) },
    { key: 'views', keyFn: (x) => String(x.slug) },
    { key: 'lists', keyFn: (x) => String(x.slug) },
    { key: 'teams', keyFn: (x) => String(x.slug) },
    { key: 'mail_transports', keyFn: (x) => `${String(x.provider)}:${String(x.from_email)}` },
  ];

  for (const { key, keyFn } of families) {
    const curList = (current?.resources[key] ?? []) as Array<Record<string, unknown>>;
    const desList = validated.pack.resources[key] as Array<Record<string, unknown>>;
    const curMap = new Map(curList.map((item) => [keyFn(item), canonicalJson(item)]));
    const desMap = new Map(desList.map((item) => [keyFn(item), canonicalJson(item)]));

    for (const [slug, desCanon] of desMap) {
      const curCanon = curMap.get(slug);
      if (curCanon === undefined) {
        changes.push({ resourceType: key, slug, action: 'create' });
      } else if (curCanon !== desCanon) {
        changes.push({ resourceType: key, slug, action: 'update' });
      } else {
        changes.push({ resourceType: key, slug, action: 'unchanged' });
      }
    }
    if (prune) {
      for (const slug of curMap.keys()) {
        if (!desMap.has(slug)) {
          changes.push({ resourceType: key, slug, action: 'delete' });
        }
      }
    }
  }

  const fromRevision = opts.currentRevision ?? null;
  const planBody = {
    from_revision: fromRevision,
    to_revision: validated.revision,
    content_sha256: validated.content_sha256,
    prune,
    changes,
  };
  const plan_hash = sha256Hex(canonicalJson(planBody));

  return {
    ok: true,
    pack: validated.pack,
    plan: {
      ...planBody,
      plan_hash,
      dry_run: dryRun,
    },
  };
}
