import {
  baseRoleSchema,
  compositeRequestSchema,
  createDealDocumentSchema,
  createLinkRequestSchema,
  createPipelineRequestSchema,
  createPipelineStageRequestSchema,
  createPortalTokenRequestSchema,
  createQuoteRequestSchema,
  createSubscriptionRequestSchema,
  deletePipelineRequestSchema,
  deletePipelineStageRequestSchema,
  enrichRecordRequestSchema,
  enrichmentPolicyUpsertSchema,
  mergeRecordsRequestSchema,
  mergeSnapshotStatusSchema,
  migrationV2JobStatusSchema,
  publicTrackerIngestSchema,
  quoteLineItemInputSchema,
  replacePipelineStagesRequestSchema,
  semanticSourceKindSchema,
  simulateActionRequestSchema,
  slugSchema,
  ssoProviderUpsertSchema,
  subscriptionStatusSchema,
  teamUpsertSchema,
  territoryRuleUpsertSchema,
  undoRecordMergeRequestSchema,
  updateListSchemaRequestSchema,
  updatePipelineRequestSchema,
  updatePipelineStageRequestSchema,
  upsertEmailTemplateSchema,
} from '@archwayai/crm-contracts';

export type JsonSchema = Record<string, unknown>;

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations: {
    readOnlyHint: boolean;
    idempotentHint: boolean;
    destructiveHint: boolean;
    requiresActionLedgerWarrant?: boolean;
  };
  inputSchema: Record<string, unknown>;
}

export interface ZodSchemaLike {
  _def: ZodDef;
  safeParse: (input: unknown) => { success: boolean; data?: unknown; error?: unknown };
  parse: (input: unknown) => unknown;
  optional: () => ZodSchemaLike;
  nullable: () => ZodSchemaLike;
  describe: (description: string) => ZodSchemaLike;
}

export interface ZodStringLike extends ZodSchemaLike {
  min: (length: number) => ZodStringLike;
  max: (length: number) => ZodStringLike;
  length: (length: number) => ZodStringLike;
  email: () => ZodStringLike;
  uuid: () => ZodStringLike;
  url: () => ZodStringLike;
  datetime: () => ZodStringLike;
  date: () => ZodStringLike;
  regex: (pattern: RegExp) => ZodStringLike;
  describe: (description: string) => ZodStringLike;
}

export interface ZodNumberLike extends ZodSchemaLike {
  int: () => ZodNumberLike;
  min: (value: number) => ZodNumberLike;
  max: (value: number) => ZodNumberLike;
  describe: (description: string) => ZodNumberLike;
}

export interface ZodArrayLike extends ZodSchemaLike {
  min: (length: number) => ZodArrayLike;
  max: (length: number) => ZodArrayLike;
  describe: (description: string) => ZodArrayLike;
}

export interface ZodObjectLike extends ZodSchemaLike {
  shape: Record<string, ZodSchemaLike>;
  strict: () => ZodObjectLike;
  passthrough: () => ZodObjectLike;
  extend: (shape: Record<string, ZodSchemaLike>) => ZodObjectLike;
  omit: (mask: Record<string, true>) => ZodObjectLike;
  pick: (mask: Record<string, true>) => ZodObjectLike;
  partial: (mask?: Record<string, true>) => ZodObjectLike;
  describe: (description: string) => ZodObjectLike;
}

interface ZodDef {
  typeName?: string;
  description?: string;
  innerType?: unknown;
  defaultValue?: () => unknown;
  schema?: unknown;
  in?: unknown;
  out?: unknown;
  getter?: () => unknown;
  checks?: Array<Record<string, unknown>>;
  values?: readonly unknown[];
  value?: unknown;
  type?: unknown;
  minLength?: { value?: number } | null;
  maxLength?: { value?: number } | null;
  valueType?: unknown;
  shape?: (() => Record<string, unknown>) | Record<string, unknown>;
  unknownKeys?: string;
  options?: readonly unknown[] | Map<unknown, unknown>;
  discriminator?: string;
}

type ZodCtor<T = ZodSchemaLike> = {
  create: (...args: unknown[]) => T;
};

const ZodObjectCtor = mergeRecordsRequestSchema.constructor as unknown as ZodCtor<ZodObjectLike>;
const ZodStringCtor = slugSchema.constructor as unknown as ZodCtor<ZodStringLike>;
const ZodBooleanCtor = (
  createQuoteRequestSchema.shape.sync_to_deal._def as unknown as { innerType: object }
).innerType.constructor as unknown as ZodCtor<ZodSchemaLike>;
const ZodNumberCtor = quoteLineItemInputSchema.shape.quantity.constructor as unknown as ZodCtor<ZodNumberLike>;
const ZodEnumCtor = baseRoleSchema.constructor as unknown as ZodCtor<ZodSchemaLike>;
const ZodArrayCtor = compositeRequestSchema.shape.operations.constructor as unknown as ZodCtor<ZodArrayLike>;
const ZodRecordCtor = (
  mergeRecordsRequestSchema.shape.winning_fields._def as unknown as { innerType: object }
).innerType.constructor as unknown as ZodCtor<ZodSchemaLike>;
const ZodDiscriminatedUnionCtor = simulateActionRequestSchema.constructor as unknown as ZodCtor<ZodSchemaLike>;
const ZodUnionCtor = publicTrackerIngestSchema.constructor as unknown as ZodCtor<ZodSchemaLike>;
const ZodLiteralCtor = (
  simulateActionRequestSchema._def.options[0] as unknown as { shape: { kind: object } }
).shape.kind.constructor as unknown as ZodCtor<ZodSchemaLike>;
const ZodUnknownCtor = (
  (createLinkRequestSchema.shape.metadata._def as unknown as { innerType: { _def: { valueType: object } } }).innerType
    ._def.valueType
).constructor as unknown as ZodCtor<ZodSchemaLike>;

/**
 * Runtime Zod builders backed by `@archwayai/crm-contracts`'s Zod 3 classes so every MCP tool
 * input schema is authored as a genuine runtime-validatable Zod schema.
 */
export const mcpZ = {
  object: (shape: Record<string, unknown>): ZodObjectLike => ZodObjectCtor.create(shape),
  string: (): ZodStringLike => ZodStringCtor.create(),
  number: (): ZodNumberLike => ZodNumberCtor.create(),
  boolean: (): ZodSchemaLike => ZodBooleanCtor.create(),
  enum: <T extends string>(values: readonly [T, ...T[]]): ZodSchemaLike => ZodEnumCtor.create([...values]),
  literal: <T extends string | number | boolean>(value: T): ZodSchemaLike => ZodLiteralCtor.create(value),
  array: (item: unknown): ZodArrayLike => ZodArrayCtor.create(item),
  record: (valueType?: unknown): ZodSchemaLike =>
    valueType === undefined
      ? ZodRecordCtor.create(ZodStringCtor.create(), ZodUnknownCtor.create())
      : ZodRecordCtor.create(ZodStringCtor.create(), valueType),
  union: (options: readonly unknown[]): ZodSchemaLike => ZodUnionCtor.create([...options]),
  discriminatedUnion: (discriminator: string, options: readonly unknown[]): ZodSchemaLike =>
    ZodDiscriminatedUnionCtor.create(discriminator, [...options]),
  unknown: (): ZodSchemaLike => ZodUnknownCtor.create(),
};

/** Non-enumerable provenance symbol attached to every `zodToMcpInputSchema` output. */
export const MCP_ZOD_SCHEMA_PROVENANCE = Symbol.for('archway.mcp.zodInputSchema');

function getZodDef(schema: unknown): ZodDef | null {
  if (!schema || typeof schema !== 'object' || !('_def' in schema)) return null;
  return (schema as { _def: ZodDef })._def;
}

export function isZodDerivedMcpInputSchema(schema: unknown): boolean {
  if (!schema || typeof schema !== 'object') return false;
  const source = (schema as Record<symbol, unknown>)[MCP_ZOD_SCHEMA_PROVENANCE];
  return Boolean(source && getZodDef(source) && typeof (source as { safeParse?: unknown }).safeParse === 'function');
}

export function getMcpZodSchema(schema: unknown): ZodSchemaLike | null {
  if (!isZodDerivedMcpInputSchema(schema)) return null;
  return (schema as Record<symbol, unknown>)[MCP_ZOD_SCHEMA_PROVENANCE] as ZodSchemaLike;
}

function withDescription(out: JsonSchema, description: string | undefined): JsonSchema {
  if (typeof description === 'string' && description.length > 0 && out.description === undefined) {
    return { ...out, description };
  }
  return out;
}

function isSimplePrimitiveTypeSchema(schema: JsonSchema): boolean {
  const keys = Object.keys(schema);
  return keys.length === 1 && keys[0] === 'type' && typeof schema.type === 'string';
}

function isObjectLikeSchema(schema: JsonSchema): boolean {
  return schema.type === 'object' || (Array.isArray(schema.type) && schema.type.includes('object'));
}

function isObjectSchemaWithProperties(schema: JsonSchema): boolean {
  return (
    isObjectLikeSchema(schema) &&
    Boolean(schema.properties) &&
    typeof schema.properties === 'object' &&
    !Array.isArray(schema.properties)
  );
}

function firstDescription(schemas: JsonSchema[]): string | undefined {
  for (const s of schemas) {
    if (typeof s.description === 'string' && s.description.length > 0) {
      return s.description;
    }
  }
  return undefined;
}

function stripAnnotationKeys(schema: JsonSchema): JsonSchema {
  const out: JsonSchema = {};
  for (const key of Object.keys(schema).sort()) {
    if (key === 'description' || key === 'default') continue;
    const val = schema[key];
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      out[key] = stripAnnotationKeys(val as JsonSchema);
    } else if (Array.isArray(val)) {
      out[key] = val.map((item) =>
        item && typeof item === 'object' && !Array.isArray(item) ? stripAnnotationKeys(item as JsonSchema) : item,
      );
    } else {
      out[key] = val;
    }
  }
  return out;
}

function mergePropertySchemas(schemas: JsonSchema[], isDiscriminator = false): JsonSchema {
  if (schemas.length === 1 && !isDiscriminator) return schemas[0]!;

  const desc = firstDescription(schemas);

  const allConstOrEnumString = schemas.every(
    (v) =>
      v.type === 'string' &&
      (('const' in v && typeof v.const === 'string') ||
        (Array.isArray(v.enum) && v.enum.every((item) => typeof item === 'string'))),
  );
  if (allConstOrEnumString) {
    const vals: string[] = [];
    for (const v of schemas) {
      if ('const' in v && typeof v.const === 'string') {
        if (!vals.includes(v.const)) vals.push(v.const);
      } else if (Array.isArray(v.enum)) {
        for (const item of v.enum) {
          if (typeof item === 'string' && !vals.includes(item)) vals.push(item);
        }
      }
    }
    if (vals.length > 0 && (isDiscriminator || vals.length > 1)) {
      return {
        type: 'string',
        enum: vals,
        ...(desc ? { description: desc } : {}),
      };
    }
  }

  if (schemas.every(isObjectSchemaWithProperties)) {
    const propBuckets = new Map<string, JsonSchema[]>();
    for (const s of schemas) {
      for (const [subKey, subSchema] of Object.entries(s.properties as Record<string, JsonSchema>)) {
        const list = propBuckets.get(subKey) ?? [];
        list.push(subSchema);
        propBuckets.set(subKey, list);
      }
    }

    const mergedProperties: Record<string, JsonSchema> = {};
    for (const [subKey, subSchemas] of propBuckets.entries()) {
      mergedProperties[subKey] = mergePropertySchemas(subSchemas);
    }

    const reqSets = schemas.map(
      (s) => new Set(Array.isArray(s.required) ? (s.required as string[]) : []),
    );
    const firstReqs = Array.isArray(schemas[0]?.required) ? (schemas[0].required as string[]) : [];
    const commonRequired = firstReqs.filter((k) => reqSets.every((set) => set.has(k)));

    const firstKeySet = new Set(Object.keys(schemas[0]!.properties as Record<string, JsonSchema>));
    const samePropertyKeySets = schemas.every((s) => {
      const keys = Object.keys(s.properties as Record<string, JsonSchema>);
      return keys.length === firstKeySet.size && keys.every((k) => firstKeySet.has(k));
    });

    const nullable = schemas.some((s) => Array.isArray(s.type) && s.type.includes('null'));
    const out: JsonSchema = {
      type: nullable ? ['object', 'null'] : 'object',
      properties: mergedProperties,
    };
    if (commonRequired.length > 0) out.required = commonRequired;
    if (samePropertyKeySets && schemas.every((s) => s.additionalProperties === false)) {
      out.additionalProperties = false;
    } else if (schemas.some((s) => s.additionalProperties === true)) {
      out.additionalProperties = true;
    }
    return withDescription(out, desc);
  }

  const normalizedFirst = JSON.stringify(stripAnnotationKeys(schemas[0]!));
  const structurallyEquivalent = schemas
    .slice(1)
    .every((s) => JSON.stringify(stripAnnotationKeys(s)) === normalizedFirst);
  if (structurallyEquivalent) {
    return withDescription(schemas[0]!, desc);
  }

  return withDescription({ anyOf: schemas }, desc);
}

function mergeObjectUnionBranches(
  branches: JsonSchema[],
  discriminator?: string,
): JsonSchema {
  const propBuckets = new Map<string, JsonSchema[]>();
  for (const branch of branches) {
    const bProps = (branch.properties ?? {}) as Record<string, JsonSchema>;
    for (const [k, v] of Object.entries(bProps)) {
      const list = propBuckets.get(k) ?? [];
      list.push(v);
      propBuckets.set(k, list);
    }
  }

  const mergedProps: Record<string, JsonSchema> = {};
  for (const [k, list] of propBuckets.entries()) {
    mergedProps[k] = mergePropertySchemas(list, k === discriminator);
  }

  const branchReqs = branches.map((b) => new Set(Array.isArray(b.required) ? (b.required as string[]) : []));
  const firstReqs = Array.isArray(branches[0]?.required) ? (branches[0].required as string[]) : [];
  const commonRequired = firstReqs.filter((k) => branchReqs.every((set) => set.has(k)));
  if (discriminator && !commonRequired.includes(discriminator) && branchReqs.every((set) => set.has(discriminator))) {
    commonRequired.unshift(discriminator);
  }

  return {
    type: 'object',
    properties: mergedProps,
    ...(commonRequired.length > 0 ? { required: commonRequired } : {}),
    oneOf: branches,
  };
}

export function isZodOptionalOrDefault(schema: unknown): boolean {
  let cur: unknown = schema;
  let guard = 0;
  while (guard < 12) {
    guard += 1;
    const def = getZodDef(cur);
    if (!def) break;
    if (def.typeName === 'ZodOptional' || def.typeName === 'ZodDefault') return true;
    if (def.typeName === 'ZodNullable') {
      cur = def.innerType;
      continue;
    }
    if (def.typeName === 'ZodEffects' || def.typeName === 'ZodPreprocess') {
      cur = def.schema;
      continue;
    }
    if (def.typeName === 'ZodPipeline') {
      cur = def.in;
      continue;
    }
    break;
  }
  return false;
}

export function zodToJsonSchema(schema: unknown, depth = 0, seenLazy = new Set<unknown>()): JsonSchema {
  if (depth > 14) return { type: 'object', additionalProperties: true };
  const def = getZodDef(schema);
  if (!def) return { type: 'object', additionalProperties: true };

  switch (def.typeName) {
    case 'ZodOptional':
      return withDescription(zodToJsonSchema(def.innerType, depth + 1, seenLazy), def.description);

    case 'ZodDefault': {
      const inner = zodToJsonSchema(def.innerType, depth + 1, seenLazy);
      if (typeof def.defaultValue === 'function') {
        const val = def.defaultValue();
        if (val !== undefined && typeof val !== 'function') {
          return withDescription({ ...inner, default: val }, def.description);
        }
      }
      return withDescription(inner, def.description);
    }

    case 'ZodNullable': {
      const inner = zodToJsonSchema(def.innerType, depth + 1, seenLazy);
      let out: JsonSchema;
      if (typeof inner.type === 'string') {
        out = { ...inner, type: [inner.type, 'null'] };
      } else if (Array.isArray(inner.type)) {
        out = inner.type.includes('null') ? inner : { ...inner, type: [...inner.type, 'null'] };
      } else {
        out = { anyOf: [inner, { type: 'null' }] };
      }
      return withDescription(out, def.description);
    }

    case 'ZodEffects':
    case 'ZodPreprocess':
      return withDescription(zodToJsonSchema(def.schema, depth + 1, seenLazy), def.description);

    case 'ZodPipeline': {
      const inSchema = zodToJsonSchema(def.in, depth + 1, seenLazy);
      if (Object.keys(inSchema).length === 0 && def.out) {
        return withDescription(zodToJsonSchema(def.out, depth + 1, seenLazy), def.description);
      }
      return withDescription(inSchema, def.description);
    }

    case 'ZodLazy': {
      if (typeof def.getter !== 'function' || seenLazy.has(def.getter)) {
        return { type: 'object', additionalProperties: true };
      }
      const nextSeen = new Set(seenLazy);
      nextSeen.add(def.getter);
      return withDescription(zodToJsonSchema(def.getter(), depth + 1, nextSeen), def.description);
    }

    case 'ZodString': {
      const out: JsonSchema = { type: 'string' };
      for (const ch of def.checks ?? []) {
        if (ch.kind === 'min' && typeof ch.value === 'number') out.minLength = ch.value;
        else if (ch.kind === 'max' && typeof ch.value === 'number') out.maxLength = ch.value;
        else if (ch.kind === 'length' && typeof ch.value === 'number') {
          out.minLength = ch.value;
          out.maxLength = ch.value;
        } else if (ch.kind === 'email') out.format = 'email';
        else if (ch.kind === 'uuid') out.format = 'uuid';
        else if (ch.kind === 'url') out.format = 'uri';
        else if (ch.kind === 'datetime') out.format = 'date-time';
        else if (ch.kind === 'date') out.format = 'date';
        else if (ch.kind === 'regex' && ch.regex instanceof RegExp) out.pattern = ch.regex.source;
      }
      return withDescription(out, def.description);
    }

    case 'ZodNumber': {
      const out: JsonSchema = { type: 'number' };
      for (const ch of def.checks ?? []) {
        if (ch.kind === 'int') out.type = 'integer';
        else if (ch.kind === 'min' && typeof ch.value === 'number') out.minimum = ch.value;
        else if (ch.kind === 'max' && typeof ch.value === 'number') out.maximum = ch.value;
      }
      return withDescription(out, def.description);
    }

    case 'ZodBoolean':
      return withDescription({ type: 'boolean' }, def.description);

    case 'ZodNull':
      return withDescription({ type: 'null' }, def.description);

    case 'ZodEnum':
      return withDescription(
        { type: 'string', enum: Array.isArray(def.values) ? [...def.values] : [] },
        def.description,
      );

    case 'ZodLiteral': {
      const v = def.value;
      const t = typeof v;
      if (t === 'string' || t === 'number' || t === 'boolean') {
        return withDescription({ type: t, const: v }, def.description);
      }
      return withDescription({ const: v }, def.description);
    }

    case 'ZodArray': {
      const out: JsonSchema = {
        type: 'array',
        items: zodToJsonSchema(def.type, depth + 1, seenLazy),
      };
      if (typeof def.minLength?.value === 'number') out.minItems = def.minLength.value;
      if (typeof def.maxLength?.value === 'number') out.maxItems = def.maxLength.value;
      return withDescription(out, def.description);
    }

    case 'ZodRecord': {
      const valueSchema = zodToJsonSchema(def.valueType, depth + 1, seenLazy);
      const out: JsonSchema =
        Object.keys(valueSchema).length === 0
          ? { type: 'object', additionalProperties: true }
          : { type: 'object', additionalProperties: valueSchema };
      return withDescription(out, def.description);
    }

    case 'ZodObject': {
      const shape = typeof def.shape === 'function' ? def.shape() : (def.shape ?? {});
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      for (const [key, fieldSchema] of Object.entries(shape)) {
        properties[key] = zodToJsonSchema(fieldSchema, depth + 1, seenLazy);
        if (!isZodOptionalOrDefault(fieldSchema)) {
          required.push(key);
        }
      }
      const out: JsonSchema = { type: 'object', properties };
      if (required.length > 0) out.required = required;
      if (def.unknownKeys === 'strict') out.additionalProperties = false;
      else if (def.unknownKeys === 'passthrough') out.additionalProperties = true;
      return withDescription(out, def.description);
    }

    case 'ZodUnion': {
      const options = Array.isArray(def.options) ? def.options : [];
      const compiled = options.map((opt) => zodToJsonSchema(opt, depth + 1, seenLazy));
      if (compiled.length > 0 && compiled.every(isSimplePrimitiveTypeSchema)) {
        const types = Array.from(new Set(compiled.map((c) => c.type as string)));
        return withDescription({ type: types }, def.description);
      }
      if (depth === 0 && compiled.length > 0 && compiled.every((c) => c.type === 'object' && c.properties)) {
        return withDescription(mergeObjectUnionBranches(compiled), def.description);
      }
      return withDescription({ anyOf: compiled }, def.description);
    }

    case 'ZodDiscriminatedUnion': {
      const options = Array.isArray(def.options)
        ? def.options
        : def.options instanceof Map
          ? Array.from(def.options.values())
          : [];
      const branches = options.map((opt) => zodToJsonSchema(opt, depth + 1, seenLazy));
      return withDescription(mergeObjectUnionBranches(branches, def.discriminator), def.description);
    }

    case 'ZodUnknown':
      return {};

    default:
      return { type: 'object', additionalProperties: true };
  }
}

export interface McpSchemaOverrides {
  /** Additional properties injected into the top-level MCP tool object (e.g. deal_id, warrant_token). */
  extraProperties?: Record<string, JsonSchema>;
  /** Additional required top-level keys (e.g. ['deal_id']). */
  extraRequired?: string[];
  /** Keys from the Zod schema omitted from the MCP tool surface. */
  omit?: string[];
  /** Per-property descriptions layered onto Zod-generated properties. */
  descriptions?: Record<string, string>;
  /** Optional schema-level anyOf constraint (e.g. at least one of company or person). */
  anyOf?: JsonSchema[];
  /** Optional schema-level oneOf branches. */
  oneOf?: JsonSchema[];
  /** Override additionalProperties on the top-level MCP object. */
  additionalProperties?: boolean;
}

/**
 * Derive an MCP tool `inputSchema` directly from the runtime Zod contract so declared properties,
 * required keys, enums, formats, numeric bounds, and array item shapes stay locked to runtime parsing.
 * Stamps a non-enumerable provenance symbol pointing back to the authoritative Zod schema.
 */
export function zodToMcpInputSchema(schema: unknown, opts: McpSchemaOverrides = {}): JsonSchema {
  if (!getZodDef(schema) || typeof (schema as { safeParse?: unknown }).safeParse !== 'function') {
    throw new TypeError('zodToMcpInputSchema requires a runtime Zod schema');
  }
  const base = zodToJsonSchema(schema);
  const omit = new Set(opts.omit ?? []);
  const properties: Record<string, JsonSchema> = {};

  if (opts.extraProperties) {
    for (const [k, v] of Object.entries(opts.extraProperties)) {
      if (!omit.has(k)) properties[k] = { ...v };
    }
  }
  const baseProps = (base.properties ?? {}) as Record<string, JsonSchema>;
  for (const [k, v] of Object.entries(baseProps)) {
    if (!omit.has(k)) properties[k] = { ...v };
  }
  if (opts.descriptions) {
    for (const [k, desc] of Object.entries(opts.descriptions)) {
      if (properties[k]) properties[k] = { ...properties[k], description: desc };
    }
  }

  const reqSet = new Set<string>();
  for (const k of opts.extraRequired ?? []) {
    if (!omit.has(k)) reqSet.add(k);
  }
  if (Array.isArray(base.required)) {
    for (const k of base.required as string[]) {
      if (!omit.has(k)) reqSet.add(k);
    }
  }

  const out: JsonSchema = {
    type: 'object',
    properties,
  };
  if (reqSet.size > 0) out.required = [...reqSet];
  if (opts.oneOf) out.oneOf = opts.oneOf;
  else if (Array.isArray(base.oneOf)) out.oneOf = base.oneOf;
  if (opts.anyOf) out.anyOf = opts.anyOf;
  else if (Array.isArray(base.anyOf)) out.anyOf = base.anyOf;
  if (opts.additionalProperties !== undefined) {
    out.additionalProperties = opts.additionalProperties;
  } else if (typeof base.additionalProperties === 'boolean' && !opts.extraProperties) {
    out.additionalProperties = base.additionalProperties;
  }

  Object.defineProperty(out, MCP_ZOD_SCHEMA_PROVENANCE, {
    value: schema,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return out;
}

function unwrapZodObjectShape(schema: unknown): Record<string, unknown> {
  let cur: unknown = schema;
  for (let i = 0; i < 12; i += 1) {
    const def = getZodDef(cur);
    if (!def) break;
    if (def.typeName === 'ZodObject') {
      return typeof def.shape === 'function' ? def.shape() : (def.shape ?? {});
    }
    if (def.typeName === 'ZodEffects' || def.typeName === 'ZodPreprocess') {
      cur = def.schema;
      continue;
    }
    if (def.typeName === 'ZodPipeline') {
      cur = def.in;
      continue;
    }
    break;
  }
  throw new TypeError('Expected a ZodObject schema');
}

const EMPTY_OBJECT_ZOD = mcpZ.object({});
const RECORD_REF_ZOD = mcpZ.object({
  object: mcpZ.string(),
  id: mcpZ.string().uuid(),
});
const WARRANT_TOKEN_OPT_ZOD = mcpZ.string().optional();
const PIPELINE_WARRANT_TOKEN_OPT_ZOD = mcpZ
  .string()
  .min(8)
  .max(4096)
  .describe('Action Ledger war_v1 warrant. Omit it on the first call to request approval.')
  .optional();

const DEAL_ROOM_MILESTONE_ZOD = mcpZ.object({
  id: mcpZ.string().uuid().optional(),
  title: mcpZ.string().min(1).max(240),
  owner_side: mcpZ.enum(['buyer', 'seller', 'joint']).optional(),
  owner_name: mcpZ.string().max(160).nullable().optional(),
  due_date: mcpZ.string().date().nullable().optional(),
  status: mcpZ.enum(['pending', 'in_progress', 'completed', 'blocked']).optional(),
  position: mcpZ.number().int().min(0).optional(),
});

const DEAL_ROOM_SIGNER_ZOD = mcpZ.object({
  signer_role: mcpZ.enum(['business', 'legal', 'finance', 'executive']).optional(),
  signer_name: mcpZ.string().min(1).max(160),
  signer_email: mcpZ.string().email(),
  signing_order: mcpZ.number().int().min(1).optional(),
});

const SEQUENCE_STEP_ZOD = mcpZ.object({
  delay_days: mcpZ.number().int().min(0).max(90),
  subject: mcpZ.string().min(1).max(200),
  body_template: mcpZ.string().min(1).max(8000),
  subject_b: mcpZ.string().max(200).optional(),
  body_template_b: mcpZ.string().max(8000).optional(),
});

/**
 * Runtime Zod definitions for all MCP tools that do not already map 1:1 to a single
 * `@archwayai/crm-contracts` request schema, ensuring 104/104 MCP tools derive their
 * `inputSchema` via `zodToMcpInputSchema(...)`.
 */
export const MCP_TOOL_ZOD_SCHEMAS: Record<string, ZodSchemaLike> = {
  crm_query_records: mcpZ.object({
    object: mcpZ.string(),
    filter: mcpZ.record().nullable().optional(),
    sort: mcpZ
      .object({
        field: mcpZ.string(),
        dir: mcpZ.enum(['asc', 'desc']),
      })
      .strict()
      .nullable()
      .optional(),
    cursor: mcpZ
      .object({
        sort_value: mcpZ
          .union([mcpZ.string(), mcpZ.number(), mcpZ.boolean()])
          .nullable()
          .describe('Active sort field value of the last row on the previous page (or null for NULLS LAST rows).'),
        record_id: mcpZ.string().uuid().describe('UUID of the last row on the previous page (tie-breaker).'),
      })
      .strict()
      .nullable()
      .optional()
      .describe('Keyset pagination cursor returned as nextCursor by a previous page ({ sort_value, record_id }).'),
    limit: mcpZ.number().int().min(1).max(200).optional(),
    compact: mcpZ.boolean().optional(),
    fields: mcpZ.array(mcpZ.string()).optional(),
  }),
  crm_get_record: RECORD_REF_ZOD,
  crm_get_record_history: mcpZ.object({
    object: mcpZ.string(),
    id: mcpZ.string().uuid(),
    field: mcpZ.string().optional(),
  }),
  crm_score_dedupe: mcpZ.object({
    a_name: mcpZ.string(),
    b_name: mcpZ.string(),
    a_domain: mcpZ.string().optional(),
    b_domain: mcpZ.string().optional(),
    a_email: mcpZ.string().optional(),
    b_email: mcpZ.string().optional(),
  }),
  crm_get_today_briefing: EMPTY_OBJECT_ZOD,
  crm_get_pipeline_board: mcpZ.object({
    pipeline_slug: mcpZ.string().optional(),
    stage_limit: mcpZ.number().int().min(0).max(200).optional(),
    sort: mcpZ.enum(['amount_desc', 'updated_desc']).optional(),
    owner_id: mcpZ.string().optional(),
    q: mcpZ.string().max(200).optional(),
    rotting_only: mcpZ.boolean().optional(),
  }),
  crm_get_360_context: RECORD_REF_ZOD,
  crm_compile_nl_filter: mcpZ.object({
    object: mcpZ.string(),
    query: mcpZ.string(),
  }),
  crm_get_meeting_brief: RECORD_REF_ZOD,
  crm_get_forecast: mcpZ.object({
    quarter: mcpZ.string().describe('Fiscal quarter such as 2026-Q4').optional(),
    currency: mcpZ.string().regex(/^[A-Z]{3}$/).describe('3-letter base currency code (default USD)').optional(),
  }),
  crm_list_deal_memories: mcpZ.object({
    object_slug: mcpZ.string().optional(),
    record_id: mcpZ.string().uuid().optional(),
    category: mcpZ
      .enum(['objection', 'concession', 'competitor', 'commitment', 'stakeholder_preference', 'enrichment'])
      .optional(),
  }),
  crm_list_playbooks: mcpZ.object({
    limit: mcpZ.number().int().min(1).max(100).optional(),
  }),
  crm_list_agent_runs: mcpZ.object({
    agent_slug: mcpZ.string().optional(),
    handoff_to_agent: mcpZ.string().optional(),
    object_slug: mcpZ.string().optional(),
    record_id: mcpZ.string().optional(),
    limit: mcpZ.number().int().min(1).max(100).optional(),
  }),
  crm_list_catalog_and_calendars: EMPTY_OBJECT_ZOD,
  crm_list_integrations: EMPTY_OBJECT_ZOD,
  crm_sync_mailbox: mcpZ.object({
    mailbox_id: mcpZ.string().describe('UUID of the connected rep mailbox to sync'),
  }),
  crm_list_saved_views: mcpZ.object({
    object_slug: mcpZ
      .string()
      .describe('Optional object slug filter (company, person, deal, or custom object)')
      .optional(),
  }),
  crm_scan_duplicates: mcpZ.object({
    object: mcpZ.enum(['company', 'person']),
    min_score_bps: mcpZ
      .number()
      .int()
      .min(1000)
      .max(10000)
      .describe('Minimum fuzzy match threshold in basis points (default 6500 = 65%)')
      .optional(),
    limit: mcpZ.number().int().min(1).max(100).optional(),
  }),
  crm_list_inbox_threads: mcpZ.object({
    direction: mcpZ
      .enum(['all', 'inbound', 'outbound'])
      .describe('Optional direction filter on latest message')
      .optional(),
    limit: mcpZ.number().int().min(1).max(100).optional(),
  }),
  crm_get_revenue_report: mcpZ.object({
    quarter: mcpZ.string().describe('Optional fiscal quarter such as 2026-Q4').optional(),
    currency: mcpZ.string().describe('Optional 3-letter ISO currency filter such as USD').optional(),
  }),
  crm_manage_email_templates: mcpZ.discriminatedUnion('action', [
    mcpZ.object({
      action: mcpZ.literal('list'),
      category: mcpZ.enum(['follow_up', 'quote_send', 'intro', 'renewal', 'onboarding', 'other']).optional(),
    }),
    mcpZ.object({
      action: mcpZ.literal('upsert'),
      ...upsertEmailTemplateSchema.shape,
    }),
    mcpZ.object({
      action: mcpZ.literal('render'),
      slug: slugSchema,
      variables: mcpZ.record().describe('Key-value merge map when action=render').optional(),
    }),
    mcpZ.object({
      action: mcpZ.literal('delete'),
      slug: slugSchema,
    }),
  ]),
  crm_list_rbac_policies: EMPTY_OBJECT_ZOD,
  crm_list_playbook_rules: EMPTY_OBJECT_ZOD,
  crm_get_estate_signals: mcpZ.object({
    object_slug: mcpZ.string(),
    record_id: mcpZ.string().uuid(),
  }),
  crm_manage_deal_room: mcpZ.discriminatedUnion('action', [
    mcpZ.object({
      action: mcpZ.literal('list_milestones'),
      deal_id: mcpZ.string().uuid(),
    }),
    mcpZ.object({
      action: mcpZ.literal('upsert_milestone'),
      deal_id: mcpZ.string().uuid(),
      milestone: DEAL_ROOM_MILESTONE_ZOD,
    }),
    mcpZ.object({
      action: mcpZ.literal('add_comment'),
      deal_id: mcpZ.string().uuid(),
      quote_id: mcpZ.string().uuid().optional(),
      author_name: mcpZ.string().max(160).optional(),
      body_text: mcpZ.string().min(1).max(5000),
    }),
    mcpZ.object({
      action: mcpZ.literal('set_signers'),
      quote_id: mcpZ.string().uuid(),
      signers: mcpZ.array(DEAL_ROOM_SIGNER_ZOD).max(20),
    }),
  ]),
  crm_run_deal_desk_autopilot: mcpZ.discriminatedUnion('recipe', [
    mcpZ.object({
      recipe: mcpZ.literal('pricing_objection'),
      deal_id: mcpZ.string().uuid(),
      person_id: mcpZ.string().uuid().optional(),
      buyer_email: mcpZ.string().email(),
      requested_discount_bps: mcpZ.number().int().min(0).max(10000).optional(),
      requested_net_terms_days: mcpZ.number().int().min(0).max(365).optional(),
      max_auto_discount_bps: mcpZ.number().int().min(0).max(10000).optional(),
      objection_summary: mcpZ.string().optional(),
      target_currency: mcpZ.string().regex(/^[A-Z]{3}$/).optional(),
    }),
    mcpZ.object({
      recipe: mcpZ.literal('stale_deal_rescue'),
      deal_id: mcpZ.string().uuid(),
      person_id: mcpZ.string().uuid().optional(),
      days_since_activity: mcpZ.number().int().min(0).optional(),
    }),
  ]),
  crm_ingest_provider_transcript: mcpZ.object({
    provider: mcpZ.enum(['granola', 'fireflies', 'zoom', 'google_meet', 'recall_ai']),
    deal_id: mcpZ.string().uuid(),
    deal_title: mcpZ.string().optional(),
    target_stage: mcpZ.string().optional(),
    missing_stage_gate_fields: mcpZ.array(mcpZ.string()).optional(),
    payload: mcpZ.record(),
  }),
  crm_manage_list_entry: mcpZ.object({
    list_slug: mcpZ.string(),
    record_id: mcpZ.string().uuid(),
    action: mcpZ.enum(['upsert', 'remove']).optional(),
    entry_values: mcpZ.record().optional(),
  }),
  crm_manage_documents: mcpZ.discriminatedUnion('action', [
    mcpZ.object({
      action: mcpZ.literal('list'),
      object_slug: mcpZ.string(),
      record_id: mcpZ.string().uuid(),
    }),
    mcpZ.object({
      action: mcpZ.literal('attach'),
      object_slug: mcpZ.string(),
      record_id: mcpZ.string().uuid(),
      ...createDealDocumentSchema.shape,
    }),
  ]),
  crm_create_record: mcpZ.object({
    object: mcpZ.string(),
    data: mcpZ.record(),
  }),
  crm_update_record: mcpZ.object({
    object: mcpZ.string(),
    id: mcpZ.string().uuid(),
    patch: mcpZ.record(),
  }),
  crm_create_quote: mcpZ.object({
    deal_id: mcpZ.string().uuid().describe('UUID of the deal this quote belongs to.'),
    ...createQuoteRequestSchema.shape,
  }),
  crm_mint_portal_link: mcpZ.union([
    mcpZ.object({
      action: mcpZ.literal('mint').describe('Default: mint').optional(),
      ...createPortalTokenRequestSchema.shape,
    }),
    mcpZ.object({
      action: mcpZ.literal('list'),
      kind: mcpZ.enum(['quote_room', 'lead_form', 'booking_link']).optional(),
    }),
    mcpZ.object({
      action: mcpZ.literal('revoke'),
      portal_id: mcpZ.string().uuid().describe('Required when action=revoke'),
    }),
  ]),
  crm_enrich_record: mcpZ.object({
    object_slug: mcpZ.enum(['company', 'person']),
    record_id: mcpZ.string().uuid(),
    ...enrichRecordRequestSchema.shape,
  }),
  crm_list_notifications: mcpZ.object({
    unread_only: mcpZ.boolean().optional(),
    limit: mcpZ.number().int().min(1).max(100).optional(),
  }),
  crm_manage_sequence_templates: mcpZ.discriminatedUnion('action', [
    mcpZ.object({ action: mcpZ.literal('list') }),
    mcpZ.object({ action: mcpZ.literal('delete'), slug: slugSchema }),
    mcpZ.object({
      action: mcpZ.literal('upsert'),
      slug: slugSchema,
      name: mcpZ.string().min(1).max(160),
      description: mcpZ.string().max(1000).optional(),
      status: mcpZ.enum(['active', 'paused', 'archived']).optional(),
      steps: mcpZ.array(SEQUENCE_STEP_ZOD).min(1).max(10),
      stop_on_reply: mcpZ.boolean().optional(),
      stop_on_deal_close: mcpZ.boolean().optional(),
      ab_enabled: mcpZ.boolean().optional(),
    }),
  ]),
  crm_get_transcript_webhook_config: EMPTY_OBJECT_ZOD,
  crm_manage_cadence_run: mcpZ.object({
    cadence_run_id: mcpZ.string().uuid(),
    action: mcpZ.enum(['pause', 'resume', 'cancel']),
    reason: mcpZ.string().optional(),
  }),
  crm_get_worker_status: EMPTY_OBJECT_ZOD,
  crm_ask_revenue_agent: mcpZ.object({
    question: mcpZ.string().min(1),
    route_context: mcpZ.string().optional(),
    record_object_slug: mcpZ.string().optional(),
    record_id: mcpZ.string().uuid().optional(),
  }),
  crm_list_capture_suggestions: mcpZ.object({
    status: mcpZ.enum(['pending', 'accepted', 'dismissed', 'all']).optional(),
    limit: mcpZ.number().int().min(1).max(100).optional(),
  }),
  crm_scan_auto_capture: mcpZ.object({
    lookback_days: mcpZ.number().int().min(1).max(365).optional(),
    limit: mcpZ.number().int().min(1).max(200).optional(),
  }),
  crm_resolve_capture_suggestion: mcpZ.discriminatedUnion('action', [
    mcpZ.object({ action: mcpZ.literal('accept'), suggestion_id: mcpZ.string().uuid() }),
    mcpZ.object({ action: mcpZ.literal('dismiss'), suggestion_id: mcpZ.string().uuid() }),
    mcpZ.object({
      action: mcpZ.literal('accept_batch'),
      ids: mcpZ.array(mcpZ.string().uuid()).optional(),
      min_confidence: mcpZ.number().min(0).max(1).optional(),
    }),
  ]),
  crm_update_inbox_thread_state: mcpZ.object({
    thread_key: mcpZ.string().min(1),
    status: mcpZ.enum(['open', 'snoozed', 'closed']).optional(),
    assignee_actor_id: mcpZ.string().nullable().optional(),
    priority: mcpZ.enum(['normal', 'high', 'urgent']).optional(),
    snoozed_until: mcpZ.string().datetime().nullable().optional(),
    tags: mcpZ.array(mcpZ.string()).optional(),
  }),
  crm_add_inbox_thread_note: mcpZ.object({
    thread_key: mcpZ.string().min(1),
    body_text: mcpZ.string().min(1),
    author_name: mcpZ.string().optional(),
  }),
  crm_draft_inbox_copilot_reply: mcpZ.object({
    thread_key: mcpZ.string().min(1),
    tone: mcpZ.enum(['concise', 'warm', 'executive', 'objection_handle']).optional(),
    instruction: mcpZ.string().optional(),
  }),
  crm_list_filesystem: mcpZ.object({
    root: mcpZ.enum(['knowledge', 'skills']).optional(),
    scope: mcpZ.enum(['workspace', 'user', 'system']).optional(),
    query: mcpZ.string().optional(),
  }),
  crm_read_filesystem: mcpZ.object({
    path: mcpZ.string().min(1),
  }),
  crm_put_filesystem: mcpZ.object({
    path: mcpZ.string().min(1),
    title: mcpZ.string().optional(),
    tldr: mcpZ.string().optional(),
    content_markdown: mcpZ.string().min(1),
    decline_code: mcpZ.string().optional(),
  }),
  crm_manage_user_memory: mcpZ.discriminatedUnion('action', [
    mcpZ.object({ action: mcpZ.literal('list') }),
    mcpZ.object({
      action: mcpZ.literal('add'),
      kind: mcpZ.enum(['preference', 'follow_up', 'correction', 'context']).optional(),
      content: mcpZ.string().min(1),
    }),
    mcpZ.object({ action: mcpZ.literal('delete'), memory_id: mcpZ.string().uuid() }),
  ]),
  crm_get_workspace_policy: EMPTY_OBJECT_ZOD,
  crm_restore_deleted_record: mcpZ.discriminatedUnion('action', [
    mcpZ.object({
      action: mcpZ.literal('list'),
      object_slug: mcpZ.string().optional(),
      limit: mcpZ.number().int().min(1).max(100).optional(),
    }),
    mcpZ.object({
      action: mcpZ.literal('restore'),
      object_slug: mcpZ.string(),
      record_id: mcpZ.string().uuid(),
    }),
  ]),
  crm_manage_capture_policy: mcpZ.discriminatedUnion('action', [
    mcpZ.object({ action: mcpZ.literal('get_policy'), mailbox_key: mcpZ.string().optional() }),
    mcpZ.object({ action: mcpZ.literal('list_exclusions') }),
    mcpZ.object({ action: mcpZ.literal('restore_exclusion'), exclusion_id: mcpZ.string().uuid() }),
  ]),
  crm_invoke_mcp_connector: mcpZ.discriminatedUnion('action', [
    mcpZ.object({ action: mcpZ.literal('list') }),
    mcpZ.object({ action: mcpZ.literal('discover'), connector_slug: mcpZ.string().min(1) }),
    mcpZ.object({
      action: mcpZ.literal('invoke'),
      connector_slug: mcpZ.string().min(1),
      tool_name: mcpZ.string().min(1),
      arguments: mcpZ.record().optional(),
      warrant_token: WARRANT_TOKEN_OPT_ZOD,
    }),
  ]),
  crm_manage_rules_and_formulas: mcpZ.discriminatedUnion('action', [
    mcpZ.object({ action: mcpZ.literal('list'), object_slug: mcpZ.string().optional() }),
    mcpZ.object({
      action: mcpZ.literal('evaluate'),
      object_slug: mcpZ.string(),
      record_id: mcpZ.string().uuid(),
    }),
  ]),
  crm_generate_meeting_prep: mcpZ.object({
    object_slug: mcpZ.string(),
    record_id: mcpZ.string().uuid(),
    booking_id: mcpZ.string().uuid().optional(),
    title: mcpZ.string().optional(),
  }),
  crm_issue_quote: mcpZ.object({
    quote_id: mcpZ.string().uuid(),
    recipient_email: mcpZ.string().email(),
    warrant_token: WARRANT_TOKEN_OPT_ZOD,
  }),
  crm_advance_deal_stage: mcpZ.object({
    deal_id: mcpZ.string().uuid(),
    stage_slug: mcpZ.string(),
    patch: mcpZ.record().optional(),
    warrant_token: WARRANT_TOKEN_OPT_ZOD,
  }),
  crm_propose_merge: mcpZ.object({
    object: mcpZ.string(),
    winner_id: mergeRecordsRequestSchema.shape.winner_id,
    loser_id: mergeRecordsRequestSchema.shape.loser_id,
    reason: mergeRecordsRequestSchema.shape.reason,
    warrant_token: WARRANT_TOKEN_OPT_ZOD,
  }),

  // V24 tools whose schemas are unified onto Zod here so every registered tool in CRM_MCP_TOOLS
  // derives its inputSchema from a runtime Zod schema.
  crm_list_ask_threads: mcpZ.object({
    limit: mcpZ.number().int().min(1).max(100).optional(),
  }),
  crm_search_semantic: mcpZ.object({
    query: mcpZ.string().min(1),
    source_kinds: mcpZ.array(semanticSourceKindSchema).optional(),
    object_slug: mcpZ.string().optional(),
    limit: mcpZ.number().int().min(1).max(100).optional(),
  }),
  crm_send_meeting_prep_slack: mcpZ.object({
    prep_id: mcpZ.string().uuid(),
  }),
  crm_manage_enrichment_policy: mcpZ.discriminatedUnion('action', [
    mcpZ.object({ action: mcpZ.literal('get') }),
    mcpZ.object({
      action: mcpZ.literal('update'),
      policy: enrichmentPolicyUpsertSchema.describe('Required for update. Omitted settings return to their defaults.'),
    }),
  ]),
  crm_get_relationships: mcpZ.object({
    object_slug: mcpZ.enum(['company', 'person']).describe('Required with record_id.').optional(),
    record_id: mcpZ.string().uuid().optional(),
    limit: mcpZ.number().int().min(1).max(500).optional(),
  }),
  crm_recompute_relationships: EMPTY_OBJECT_ZOD,
  crm_manage_territories: mcpZ.discriminatedUnion('action', [
    mcpZ.object({
      action: mcpZ.literal('list'),
      object_slug: mcpZ
        .enum(['company', 'person', 'deal'])
        .describe('Filters list. Selects the rules for evaluate (default company).')
        .optional(),
    }),
    mcpZ.object({
      action: mcpZ.literal('upsert'),
      rule: territoryRuleUpsertSchema.describe('Required for upsert.'),
    }),
    mcpZ.object({
      action: mcpZ.literal('delete'),
      slug: mcpZ.string().min(1).describe('Required for delete.'),
    }),
    mcpZ.object({
      action: mcpZ.literal('evaluate'),
      object_slug: mcpZ.enum(['company', 'person', 'deal']).optional(),
      record: mcpZ.record().describe('Record fields to test. Required for evaluate.'),
      commit_cursor: mcpZ.boolean().describe('On evaluate, also advance the round-robin position.').optional(),
    }),
  ]),
  crm_manage_teams_sso_scim: mcpZ.discriminatedUnion('action', [
    mcpZ.object({
      action: mcpZ.enum(['list_teams', 'list_sso_providers', 'list_scim_tokens', 'list_scim_users']),
    }),
    mcpZ.object({
      action: mcpZ.literal('upsert_team'),
      team: teamUpsertSchema.describe('Required for upsert_team.'),
    }),
    mcpZ.object({
      action: mcpZ.enum(['delete_team', 'delete_sso_provider']),
      slug: mcpZ.string().min(1).describe('Required for delete_team and delete_sso_provider.'),
    }),
    mcpZ.object({
      action: mcpZ.literal('upsert_sso_provider'),
      sso_provider: ssoProviderUpsertSchema.describe('Required for upsert_sso_provider.'),
    }),
    mcpZ.object({
      action: mcpZ.literal('revoke_scim_token'),
      token_id: mcpZ.string().uuid().describe('Required for revoke_scim_token.'),
    }),
  ]),

  // V25 pipeline tools unified onto runtime Zod schemas.
  crm_list_pipelines: mcpZ.object({
    include_archived: mcpZ
      .boolean()
      .describe('Include archived pipelines in the response (default false).')
      .optional(),
  }),
  crm_manage_pipeline: mcpZ.discriminatedUnion('action', [
    mcpZ.object({
      action: mcpZ.literal('create'),
      ...unwrapZodObjectShape(createPipelineRequestSchema),
    }),
    mcpZ.object({
      action: mcpZ.literal('update'),
      slug: slugSchema,
      ...unwrapZodObjectShape(updatePipelineRequestSchema),
    }),
    mcpZ.object({
      action: mcpZ.literal('set_default'),
      slug: slugSchema,
    }),
    mcpZ.object({
      action: mcpZ.enum(['archive', 'delete']),
      slug: slugSchema,
      migrate_to_pipeline_slug: deletePipelineRequestSchema.shape.migrate_to_pipeline_slug,
      migrate_to_stage_slug: deletePipelineRequestSchema.shape.migrate_to_stage_slug,
      dry_run: deletePipelineRequestSchema.shape.dry_run,
      warrant_token: PIPELINE_WARRANT_TOKEN_OPT_ZOD,
    }),
  ]),
  crm_manage_pipeline_stages: mcpZ.discriminatedUnion('action', [
    mcpZ.object({
      action: mcpZ.literal('add'),
      pipeline_slug: slugSchema.describe('Target pipeline slug.'),
      stage: createPipelineStageRequestSchema,
    }),
    mcpZ.object({
      action: mcpZ.literal('update'),
      pipeline_slug: slugSchema,
      stage_slug: slugSchema.describe('Target stage slug (required for update and delete).'),
      stage: updatePipelineStageRequestSchema,
      warrant_token: PIPELINE_WARRANT_TOKEN_OPT_ZOD,
    }),
    mcpZ.object({
      action: mcpZ.literal('reorder_replace'),
      pipeline_slug: slugSchema,
      ...unwrapZodObjectShape(replacePipelineStagesRequestSchema),
    }),
    mcpZ.object({
      action: mcpZ.literal('delete'),
      pipeline_slug: slugSchema,
      stage_slug: slugSchema,
      ...unwrapZodObjectShape(deletePipelineStageRequestSchema),
    }),
  ]),

  // Wave 12 tools unified onto runtime Zod schemas (104/104 Zod provenance).
  crm_get_pipeline_stage_deals: mcpZ.object({
    pipeline_slug: slugSchema.describe('Pipeline slug.'),
    stage_slug: slugSchema.describe('Stage slug within pipeline_slug.'),
    limit: mcpZ.number().int().min(1).max(200).optional(),
    cursor: mcpZ.string().max(1024).optional(),
    sort: mcpZ.enum(['amount_desc', 'updated_desc']).optional(),
    owner_id: mcpZ.string().max(160).optional(),
    q: mcpZ.string().max(200).optional(),
    rotting_only: mcpZ.boolean().optional(),
  }),
  crm_get_saas_metrics: mcpZ.object({
    start_date: mcpZ
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .describe('Start date (YYYY-MM-DD, defaults to current fiscal quarter start).')
      .optional(),
    end_date: mcpZ
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .describe('End date (YYYY-MM-DD, defaults to today UTC).')
      .optional(),
    cohort_grain: mcpZ.enum(['month', 'quarter']).optional(),
    currency: mcpZ
      .string()
      .regex(/^[A-Z]{3}$/)
      .describe('Optional 3-letter uppercase ISO-4217 target currency code.')
      .optional(),
  }),
  crm_list_subscriptions: mcpZ.object({
    company_id: mcpZ.string().uuid().optional(),
    status: subscriptionStatusSchema.optional(),
    currency: mcpZ
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    renewing_within_days: mcpZ.number().int().min(0).max(3650).optional(),
    limit: mcpZ.number().int().min(1).max(200).optional(),
    cursor: mcpZ.string().max(1024).optional(),
  }),
  crm_create_subscription: mcpZ.object({
    ...unwrapZodObjectShape(createSubscriptionRequestSchema),
    warrant_token: PIPELINE_WARRANT_TOKEN_OPT_ZOD,
  }),
  crm_list_record_merges: mcpZ.object({
    object_slug: slugSchema.optional(),
    record_id: mcpZ.string().uuid().optional(),
    status: mergeSnapshotStatusSchema.optional(),
    limit: mcpZ.number().int().min(1).max(100).optional(),
  }),
  crm_undo_record_merge: mcpZ.object({
    merge_id: mcpZ.string().uuid().describe('UUID of the reversible merge snapshot to undo.'),
    ...unwrapZodObjectShape(undoRecordMergeRequestSchema),
  }),
  crm_update_list_attributes: mcpZ.object({
    slug: slugSchema.describe('Curated list slug.'),
    ...unwrapZodObjectShape(updateListSchemaRequestSchema),
  }),
  crm_list_migration_jobs: mcpZ.object({
    status: migrationV2JobStatusSchema.optional(),
    limit: mcpZ.number().int().min(1).max(100).optional(),
  }),
  crm_get_migration_reconciliation: mcpZ.object({
    job_id: mcpZ.string().uuid().describe('UUID of the Migration v2 job.'),
  }),
  crm_get_mailbox_reply_routing_status: mcpZ.object({
    mailbox_id: mcpZ.string().uuid().describe('UUID of the connected rep mailbox.'),
  }),
};
