export type JsonSchema = Record<string, unknown>;

interface ZodDef {
  typeName?: string;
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

function getZodDef(schema: unknown): ZodDef | null {
  if (!schema || typeof schema !== 'object' || !('_def' in schema)) return null;
  return (schema as { _def: ZodDef })._def;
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
      return zodToJsonSchema(def.innerType, depth + 1, seenLazy);

    case 'ZodDefault': {
      const inner = zodToJsonSchema(def.innerType, depth + 1, seenLazy);
      if (typeof def.defaultValue === 'function') {
        const val = def.defaultValue();
        if (val !== undefined && typeof val !== 'function') {
          return { ...inner, default: val };
        }
      }
      return inner;
    }

    case 'ZodNullable': {
      const inner = zodToJsonSchema(def.innerType, depth + 1, seenLazy);
      if (typeof inner.type === 'string') {
        return { ...inner, type: [inner.type, 'null'] };
      }
      if (Array.isArray(inner.type)) {
        return inner.type.includes('null') ? inner : { ...inner, type: [...inner.type, 'null'] };
      }
      return { anyOf: [inner, { type: 'null' }] };
    }

    case 'ZodEffects':
    case 'ZodPreprocess':
      return zodToJsonSchema(def.schema, depth + 1, seenLazy);

    case 'ZodPipeline': {
      const inSchema = zodToJsonSchema(def.in, depth + 1, seenLazy);
      if (Object.keys(inSchema).length === 0 && def.out) {
        return zodToJsonSchema(def.out, depth + 1, seenLazy);
      }
      return inSchema;
    }

    case 'ZodLazy': {
      if (typeof def.getter !== 'function' || seenLazy.has(def.getter)) {
        return { type: 'object', additionalProperties: true };
      }
      const nextSeen = new Set(seenLazy);
      nextSeen.add(def.getter);
      return zodToJsonSchema(def.getter(), depth + 1, nextSeen);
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
        else if (ch.kind === 'regex' && ch.regex instanceof RegExp) out.pattern = ch.regex.source;
      }
      return out;
    }

    case 'ZodNumber': {
      const out: JsonSchema = { type: 'number' };
      for (const ch of def.checks ?? []) {
        if (ch.kind === 'int') out.type = 'integer';
        else if (ch.kind === 'min' && typeof ch.value === 'number') out.minimum = ch.value;
        else if (ch.kind === 'max' && typeof ch.value === 'number') out.maximum = ch.value;
      }
      return out;
    }

    case 'ZodBoolean':
      return { type: 'boolean' };

    case 'ZodEnum':
      return { type: 'string', enum: Array.isArray(def.values) ? [...def.values] : [] };

    case 'ZodLiteral': {
      const v = def.value;
      const t = typeof v;
      if (t === 'string' || t === 'number' || t === 'boolean') {
        return { type: t, const: v };
      }
      return { const: v };
    }

    case 'ZodArray': {
      const out: JsonSchema = {
        type: 'array',
        items: zodToJsonSchema(def.type, depth + 1, seenLazy),
      };
      if (typeof def.minLength?.value === 'number') out.minItems = def.minLength.value;
      if (typeof def.maxLength?.value === 'number') out.maxItems = def.maxLength.value;
      return out;
    }

    case 'ZodRecord': {
      const valueSchema = zodToJsonSchema(def.valueType, depth + 1, seenLazy);
      return Object.keys(valueSchema).length === 0
        ? { type: 'object', additionalProperties: true }
        : { type: 'object', additionalProperties: valueSchema };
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
      return out;
    }

    case 'ZodUnion': {
      const options = Array.isArray(def.options) ? def.options : [];
      return { anyOf: options.map((opt) => zodToJsonSchema(opt, depth + 1, seenLazy)) };
    }

    case 'ZodDiscriminatedUnion': {
      const options = Array.isArray(def.options)
        ? def.options
        : def.options instanceof Map
          ? Array.from(def.options.values())
          : [];
      const branches = options.map((opt) => zodToJsonSchema(opt, depth + 1, seenLazy));
      const mergedProps: Record<string, JsonSchema> = {};
      const discriminatorValues: unknown[] = [];
      for (const branch of branches) {
        const bProps = (branch.properties ?? {}) as Record<string, JsonSchema>;
        for (const [k, v] of Object.entries(bProps)) {
          if (k === def.discriminator && 'const' in v) {
            discriminatorValues.push(v.const);
          } else if (!(k in mergedProps)) {
            mergedProps[k] = v;
          }
        }
      }
      if (def.discriminator && discriminatorValues.length > 0) {
        mergedProps[def.discriminator] = { type: 'string', enum: discriminatorValues };
      }
      return {
        type: 'object',
        properties: mergedProps,
        ...(def.discriminator ? { required: [def.discriminator] } : {}),
        oneOf: branches,
      };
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
 */
export function zodToMcpInputSchema(schema: unknown, opts: McpSchemaOverrides = {}): JsonSchema {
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
  return out;
}
