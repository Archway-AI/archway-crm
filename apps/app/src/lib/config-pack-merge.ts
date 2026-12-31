export const STANDARD_OBJECT_SLUGS = new Set(['company', 'person', 'deal']);

export function isStandardObjectSlug(slug: string): boolean {
  return STANDARD_OBJECT_SLUGS.has(slug);
}

/**
 * Custom fields on standard objects live under `custom_fields.<slug>`, while
 * kernel required-field validation inspects top-level record keys. Forcing
 * `is_required: false` on standard objects prevents locking out creates/edits.
 */
export function canRequireCustomField(
  obj: { slug: string; kind?: string } | null | undefined,
): boolean {
  if (!obj) return false;
  return obj.kind !== 'standard' && !isStandardObjectSlug(obj.slug);
}

export interface ConfigFieldInput {
  slug: string;
  label: string;
  field_type: string;
  is_required: boolean;
  is_unique: boolean;
  is_indexed: boolean;
  pii_class: string;
  options?: string[];
  formula_expr?: string;
}

export interface ConfigObjectInput {
  slug: string;
  singular_name: string;
  plural_name: string;
  kind: 'standard' | 'custom';
  fields: ConfigFieldInput[];
  validation_rules: unknown[];
}

export interface ConfigListInput {
  slug: string;
  name: string;
  target_object: string;
}

export interface MutableConfigPack {
  schema: string;
  schema_version: string;
  pack_slug?: string;
  resources: {
    objects: Array<Record<string, unknown>>;
    relations: Array<Record<string, unknown>>;
    pipelines: Array<Record<string, unknown>>;
    views: Array<Record<string, unknown>>;
    lists: Array<Record<string, unknown>>;
    teams: Array<Record<string, unknown>>;
    mail_transports: Array<Record<string, unknown>>;
  };
  [key: string]: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function cloneConfigPackForMutation(rawPack: unknown): MutableConfigPack | null {
  if (!isPlainObject(rawPack) || !isPlainObject(rawPack.resources)) {
    return null;
  }
  const cloned = structuredClone(rawPack) as Record<string, unknown>;
  delete cloned.content_sha256;
  const rawResources = cloned.resources as Record<string, unknown>;
  const asArray = (val: unknown): Array<Record<string, unknown>> =>
    Array.isArray(val) ? (val as Array<Record<string, unknown>>) : [];

  return {
    ...cloned,
    schema: typeof cloned.schema === 'string' && cloned.schema ? cloned.schema : 'archway.crm.config.v1',
    schema_version: typeof cloned.schema_version === 'string' && cloned.schema_version ? cloned.schema_version : '1',
    resources: {
      objects: asArray(rawResources.objects),
      relations: asArray(rawResources.relations),
      pipelines: asArray(rawResources.pipelines),
      views: asArray(rawResources.views),
      lists: asArray(rawResources.lists),
      teams: asArray(rawResources.teams),
      mail_transports: asArray(rawResources.mail_transports),
    },
  };
}

export function mergeCustomObjectIntoPack(
  rawPack: unknown,
  newObject: ConfigObjectInput,
): { ok: true; pack: MutableConfigPack } | { ok: false; error: string } {
  const pack = cloneConfigPackForMutation(rawPack);
  if (!pack) {
    return { ok: false, error: 'Current workspace configuration is missing or invalid.' };
  }
  if (pack.resources.objects.some((o) => String(o.slug ?? '') === newObject.slug)) {
    return { ok: false, error: 'This short name is already in use. Choose another.' };
  }
  pack.resources.objects.push({
    slug: newObject.slug,
    singular_name: newObject.singular_name,
    plural_name: newObject.plural_name,
    kind: newObject.kind,
    fields: newObject.fields,
    validation_rules: newObject.validation_rules,
  });
  return { ok: true, pack };
}

export function mergeFieldIntoPack(
  rawPack: unknown,
  objectMeta: { slug: string; singular_name: string; plural_name: string; kind: 'standard' | 'custom' },
  newField: ConfigFieldInput,
): { ok: true; pack: MutableConfigPack } | { ok: false; error: string } {
  const pack = cloneConfigPackForMutation(rawPack);
  if (!pack) {
    return { ok: false, error: 'Current workspace configuration is missing or invalid.' };
  }
  const allowCustomConstraints = canRequireCustomField(objectMeta);
  const sanitizedField: ConfigFieldInput = {
    ...newField,
    is_required: allowCustomConstraints ? Boolean(newField.is_required) : false,
    is_unique: allowCustomConstraints ? Boolean(newField.is_unique) : false,
  };

  let targetObj = pack.resources.objects.find((o) => String(o.slug ?? '') === objectMeta.slug);
  if (!targetObj) {
    if (!isStandardObjectSlug(objectMeta.slug)) {
      return {
        ok: false,
        error: `Record type "${objectMeta.plural_name}" was not found in workspace configuration.`,
      };
    }
    targetObj = {
      slug: objectMeta.slug,
      singular_name: objectMeta.singular_name,
      plural_name: objectMeta.plural_name,
      kind: 'standard',
      fields: [],
      validation_rules: [],
    };
    pack.resources.objects.push(targetObj);
  }

  const fields = Array.isArray(targetObj.fields)
    ? (targetObj.fields as Array<Record<string, unknown>>)
    : [];
  if (fields.some((f) => String(f.slug ?? '') === sanitizedField.slug)) {
    return {
      ok: false,
      error: 'This field already exists. Choose another short name. Existing values have not changed.',
    };
  }
  fields.push({ ...sanitizedField });
  targetObj.fields = fields;
  return { ok: true, pack };
}

export function mergeListIntoPack(
  rawPack: unknown,
  newList: ConfigListInput,
): { ok: true; pack: MutableConfigPack } | { ok: false; error: string } {
  const pack = cloneConfigPackForMutation(rawPack);
  if (!pack) {
    return { ok: false, error: 'Current workspace configuration is missing or invalid.' };
  }
  if (pack.resources.lists.some((l) => String(l.slug ?? '') === newList.slug)) {
    return { ok: false, error: 'A list with this name already exists. Choose another name.' };
  }
  pack.resources.lists.push({
    slug: newList.slug,
    name: newList.name,
    target_object: newList.target_object,
  });
  return { ok: true, pack };
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export async function applyMergedConfigPack(options: {
  mutate: (
    currentPack: unknown,
  ) => { ok: true; pack: MutableConfigPack } | { ok: false; error: string };
  readFetch?: FetchLike;
  writeFetch?: FetchLike;
}): Promise<
  | { ok: true; previewMode?: boolean; planHash?: string; revision?: string | null }
  | { ok: false; status?: number; error: string }
> {
  const readFetch = options.readFetch ?? fetch;
  const writeFetch = options.writeFetch ?? fetch;

  const getRes = await readFetch('/api/crm/config', { method: 'GET', cache: 'no-store' });
  const getJson = (await getRes.json().catch(() => null)) as {
    ok?: boolean;
    config?: { revision?: string; pack?: unknown } | null;
    error?: { message?: string };
  } | null;

  if (!getRes.ok || !getJson?.ok || !getJson.config?.pack) {
    return {
      ok: false,
      status: getRes.status,
      error:
        getJson?.error?.message ??
        `Could not load current workspace configuration (${getRes.status}). Refresh and try again.`,
    };
  }

  const merged = options.mutate(getJson.config.pack);
  if (!merged.ok) {
    return { ok: false, error: merged.error };
  }

  const putBody: Record<string, unknown> = {
    pack: merged.pack,
    dryRun: false,
    prune: false,
  };
  if (typeof getJson.config.revision === 'string' && getJson.config.revision.trim()) {
    putBody.expectedRevision = getJson.config.revision.trim();
  }

  const putRes = await writeFetch('/api/crm/config', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(putBody),
  });
  const putJson = (await putRes.json().catch(() => null)) as {
    ok?: boolean;
    previewMode?: boolean;
    planHash?: string;
    revision?: string | null;
    error?: { message?: string };
  } | null;

  if (!putRes.ok || !putJson?.ok) {
    return {
      ok: false,
      status: putRes.status,
      error: putJson?.error?.message ?? `Configuration update rejected (${putRes.status}).`,
    };
  }

  return {
    ok: true,
    previewMode: putJson.previewMode,
    planHash: putJson.planHash,
    revision: putJson.revision,
  };
}
