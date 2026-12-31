export const MAX_WASM_INPUT_BYTES = 16 * 1024 * 1024;

export type FieldType =
  | 'text'
  | 'select'
  | 'number'
  | 'money'
  | 'date'
  | 'timestamptz'
  | 'boolean'
  | 'uuid'
  | 'email'
  | 'phone'
  | 'url';

export type FieldStorage =
  | { core_column: { column: string } }
  | { indexed_custom: { field_id: string } }
  | 'jsonb_custom';

export interface FieldSchema {
  slug: string;
  field_type: FieldType;
  storage: FieldStorage;
}

export type ObjectKind =
  | { standard: { table: string } }
  | { custom: { object_id: string } };

export interface ObjectSchema {
  slug: string;
  kind: ObjectKind;
  fields: FieldSchema[];
}

export type FilterNode =
  | { op: 'and'; children: FilterNode[] }
  | { op: 'or'; children: FilterNode[] }
  | { op: 'not'; child: FilterNode }
  | { op: 'eq'; field: string; value: unknown }
  | { op: 'neq'; field: string; value: unknown }
  | { op: 'gt'; field: string; value: unknown }
  | { op: 'gte'; field: string; value: unknown }
  | { op: 'lt'; field: string; value: unknown }
  | { op: 'lte'; field: string; value: unknown }
  | { op: 'in'; field: string; values: unknown[] }
  | { op: 'not_in'; field: string; values: unknown[] }
  | { op: 'contains'; field: string; value: string }
  | { op: 'starts_with'; field: string; value: string }
  | { op: 'is_null'; field: string }
  | { op: 'is_not_null'; field: string };

export interface SortSpec {
  field: string;
  dir: 'asc' | 'desc';
}

export interface CursorSpec {
  sort_value: unknown;
  record_id: string;
}

export interface VisibilityContext {
  actor_id: string;
  role: 'admin' | 'rep' | 'read_only';
  team_ids?: string[];
}

export interface ViewQueryRequest {
  schema: ObjectSchema;
  filter?: FilterNode | null;
  sort?: SortSpec | null;
  cursor?: CursorSpec | null;
  visibility?: VisibilityContext | null;
  limit: number;
}

export interface CompiledQuery {
  sql: string;
  params: unknown[];
}

export interface ValidationRuleSpec {
  id: string;
  field?: string | null;
  expr: string;
  message: string;
}

export interface StageGateSpec {
  required_fields?: string[];
  required_link_roles?: string[];
  rules?: ValidationRuleSpec[];
  requires_approval?: boolean;
}

export interface GateViolation {
  code: string;
  field: string | null;
  message: string;
}

export interface StageGateEvalResult {
  allowed: boolean;
  requires_approval: boolean;
  violations: GateViolation[];
}

export interface DedupePairInput {
  a_name: string;
  b_name: string;
  a_domain?: string | null;
  b_domain?: string | null;
  a_email?: string | null;
  b_email?: string | null;
}

export interface DedupeScoreOutput {
  score_bps: number;
  match_band: 'exact' | 'high' | 'possible' | 'none';
  reason: string;
}

export interface InteractionEvent {
  kind: 'meeting_1on1' | 'email_reply' | 'meeting_group' | 'email_outbound' | string;
  days_ago: number;
}

export interface RelationshipScoreOutput {
  score: number;
  band: 'strong' | 'warm' | 'fading' | 'cold';
}

export interface SecretFinding {
  path: string;
  pattern: string;
}

export interface CrmKernel {
  compileViewQuery(req: ViewQueryRequest): CompiledQuery;
  evalFormula(expr: string, ctx: Record<string, unknown>, linkRoles?: string[]): unknown;
  evaluateStageGate(
    gate: StageGateSpec,
    record: Record<string, unknown>,
    linkRoles?: string[],
  ): StageGateEvalResult;
  scoreDedupe(pair: DedupePairInput): DedupeScoreOutput;
  scoreRelationship(events: InteractionEvent[]): RelationshipScoreOutput;
  configDigest(domain: string, value: unknown): string;
  scanRawSecrets(value: unknown): SecretFinding[];
}

export type KernelSource = BufferSource | URL | string | Response;

export class KernelError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'KernelError';
    this.code = code;
  }
}

type Envelope<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } };

type Operation =
  | 'compile_view_query_json'
  | 'eval_formula_json'
  | 'evaluate_stage_gate_json'
  | 'score_dedupe_json'
  | 'score_relationship_json'
  | 'config_digest_json'
  | 'scan_raw_secrets_json';

type KernelExports = Record<Operation, (ptr: number, len: number) => bigint> & {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
};

function wrap(wasm: KernelExports, onTrap?: () => void): CrmKernel {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let poisoned = false;

  function invoke<T>(run: () => T): T {
    if (poisoned) throw new KernelError('KERNEL_TRAPPED', 'Kernel instance has trapped');
    try {
      return run();
    } catch (error) {
      if (!(error instanceof WebAssembly.RuntimeError)) throw error;
      poisoned = true;
      onTrap?.();
      throw new KernelError('KERNEL_TRAPPED', 'Kernel instance trapped');
    }
  }

  function call<T>(operation: Operation, input: unknown): T {
    const json = JSON.stringify(input);
    if (Buffer.byteLength(json, 'utf8') > MAX_WASM_INPUT_BYTES) {
      throw new KernelError('INPUT_TOO_LARGE', 'Kernel input exceeds 16 MiB');
    }
    const bytes = encoder.encode(json);
    const ptr = invoke(() => wasm.alloc(bytes.length)) >>> 0;
    if (!ptr) throw new KernelError('ALLOCATION_FAILED', 'Cannot allocate kernel input');
    try {
      new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
      const packed = BigInt.asUintN(64, invoke(() => wasm[operation](ptr, bytes.length)));
      const outPtr = Number(packed >> 32n);
      const outLen = Number(packed & 0xffffffffn);
      if (!outPtr) throw new KernelError('ALLOCATION_FAILED', 'Cannot allocate kernel output');
      try {
        const view = new Uint8Array(wasm.memory.buffer, outPtr, outLen);
        const result = JSON.parse(decoder.decode(view)) as Envelope<T>;
        if (!result.ok) throw new KernelError(result.error.code, result.error.message);
        return result.value;
      } finally {
        invoke(() => wasm.dealloc(outPtr, outLen));
      }
    } finally {
      if (!poisoned) invoke(() => wasm.dealloc(ptr, bytes.length));
    }
  }

  return {
    compileViewQuery: (req) => call<CompiledQuery>('compile_view_query_json', req),
    evalFormula: (expr, ctx, linkRoles = []) =>
      call('eval_formula_json', { expr, ctx, link_roles: linkRoles }),
    evaluateStageGate: (gate, record, linkRoles = []) =>
      call<StageGateEvalResult>('evaluate_stage_gate_json', {
        gate,
        record,
        link_roles: linkRoles,
      }),
    scoreDedupe: (pair) => call<DedupeScoreOutput>('score_dedupe_json', pair),
    scoreRelationship: (events) => call<RelationshipScoreOutput>('score_relationship_json', events),
    configDigest: (domain, value) => call<string>('config_digest_json', { domain, value }),
    scanRawSecrets: (value) => call<SecretFinding[]>('scan_raw_secrets_json', value),
  };
}

async function readSource(source: KernelSource): Promise<BufferSource> {
  if (typeof source === 'string' || source instanceof URL) {
    const url = new URL(source, import.meta.url);
    if (url.protocol === 'file:') {
      const fsModule = 'node:fs/promises';
      const urlModule = 'node:url';
      const { readFile } = await import(fsModule);
      const { fileURLToPath } = await import(urlModule);
      const p = typeof source === 'string' && !source.startsWith('file:') ? source : fileURLToPath(url);
      return readFile(p);
    }
    source = await fetch(url);
  }
  if (source instanceof Response) {
    if (!source.ok) throw new KernelError(`HTTP_${source.status}`, 'Cannot fetch crm_kernel.wasm');
    return source.arrayBuffer();
  }
  return source;
}

async function findWasm(): Promise<BufferSource> {
  const candidates = [
    './crm_kernel.wasm',
    '../dist/crm_kernel.wasm',
    '../../../target/wasm32-unknown-unknown/release/crm_kernel.wasm',
  ];
  for (const loc of candidates) {
    try {
      return await readSource(new URL(loc, import.meta.url));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'HTTP_404'))) {
        throw error;
      }
    }
  }
  throw new KernelError('WASM_NOT_FOUND', 'Run pnpm run wasm:build to compile crm_kernel.wasm');
}

let singleton: Promise<CrmKernel> | undefined;

export async function loadKernel(source?: KernelSource, onTrap?: () => void): Promise<CrmKernel> {
  const bytes = source === undefined ? await findWasm() : await readSource(source);
  const { instance } = await WebAssembly.instantiate(bytes);
  return wrap(instance.exports as unknown as KernelExports, onTrap);
}

export function initKernel(source?: KernelSource): Promise<CrmKernel> {
  if (singleton) return singleton;
  const pending = loadKernel(source, () => {
    if (singleton === pending) singleton = undefined;
  }).catch((err) => {
    if (singleton === pending) singleton = undefined;
    throw err;
  });
  singleton = pending;
  return pending;
}
