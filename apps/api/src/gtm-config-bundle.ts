import { createHash } from 'node:crypto';
import type { GtmConfigBundle } from '@archwayai/crm-contracts';

export interface GtmConfigDiffEntry {
  section:
    | 'portal_branding'
    | 'gtm_scoring_rules'
    | 'pipelines'
    | 'sequence_templates'
    | 'playbook_rules'
    | 'knowledge_files';
  key: string;
  action: 'add' | 'update';
  summary: string;
}

export interface GtmConfigDiffResult {
  has_changes: boolean;
  content_sha256: string;
  summary: {
    added: number;
    updated: number;
    unchanged: number;
  };
  changes: GtmConfigDiffEntry[];
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}

export function hashGtmConfigBundle(bundle: GtmConfigBundle): string {
  const { exported_at: _omit, ...canonical } = bundle;
  return createHash('sha256').update(stableJson(canonical)).digest('hex');
}

export function diffGtmConfigBundles(
  current: GtmConfigBundle,
  incoming: GtmConfigBundle,
): GtmConfigDiffResult {
  const changes: GtmConfigDiffEntry[] = [];
  let added = 0;
  let updated = 0;
  let unchanged = 0;

  if (incoming.portal_branding) {
    if (stableJson(current.portal_branding ?? null) !== stableJson(incoming.portal_branding)) {
      updated += 1;
      changes.push({
        section: 'portal_branding',
        key: 'portal_branding',
        action: 'update',
        summary: `Portal branding updated (${incoming.portal_branding.brand_name}, ${incoming.portal_branding.accent_color})`,
      });
    } else {
      unchanged += 1;
    }
  }

  if (incoming.gtm_scoring_rules) {
    if (stableJson(current.gtm_scoring_rules ?? null) !== stableJson(incoming.gtm_scoring_rules)) {
      updated += 1;
      changes.push({
        section: 'gtm_scoring_rules',
        key: 'gtm_scoring_rules',
        action: 'update',
        summary: `GTM ICP scoring updated (Tier 1 >= ${incoming.gtm_scoring_rules.tier1_min_score}, ${incoming.gtm_scoring_rules.key_buyer_paths.length} key buyer paths)`,
      });
    } else {
      unchanged += 1;
    }
  }

  const diffKeyed = <T>(
    section: GtmConfigDiffEntry['section'],
    curList: readonly T[] | undefined,
    incList: readonly T[] | undefined,
    getKey: (item: T) => string,
    describe: (item: T, action: 'add' | 'update') => string,
  ) => {
    if (!incList) return;
    const curMap = new Map((curList ?? []).map((item) => [getKey(item), item]));
    for (const item of incList) {
      const key = getKey(item);
      const prev = curMap.get(key);
      if (!prev) {
        added += 1;
        changes.push({ section, key, action: 'add', summary: describe(item, 'add') });
      } else if (stableJson(prev) !== stableJson(item)) {
        updated += 1;
        changes.push({ section, key, action: 'update', summary: describe(item, 'update') });
      } else {
        unchanged += 1;
      }
    }
  };

  diffKeyed(
    'pipelines',
    current.pipelines,
    incoming.pipelines,
    (p) => p.slug,
    (p, a) => `${a === 'add' ? 'Create' : 'Update'} pipeline "${p.name}" (${p.stages.length} stages)`,
  );

  diffKeyed(
    'sequence_templates',
    current.sequence_templates,
    incoming.sequence_templates,
    (s) => s.slug,
    (s, a) => `${a === 'add' ? 'Create' : 'Update'} sequence "${s.name}" (${s.steps_json.length} steps)`,
  );

  diffKeyed(
    'playbook_rules',
    current.playbook_rules,
    incoming.playbook_rules,
    (r) => r.slug,
    (r, a) => `${a === 'add' ? 'Create' : 'Update'} playbook rule "${r.name}" (${r.trigger_event})`,
  );

  diffKeyed(
    'knowledge_files',
    current.knowledge_files,
    incoming.knowledge_files,
    (k) => k.path,
    (k, a) => `${a === 'add' ? 'Create' : 'Update'} knowledge doc ${k.path}`,
  );

  return {
    has_changes: changes.length > 0,
    content_sha256: hashGtmConfigBundle(incoming),
    summary: { added, updated, unchanged },
    changes,
  };
}
