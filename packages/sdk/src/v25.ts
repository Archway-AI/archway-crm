/** Sends one API request. Path and query are already encoded. */
export type V25Request = <T>(method: string, path: string, body?: unknown) => Promise<T>;

export type PipelineStageCategory = 'open' | 'won' | 'lost';

export interface PipelineValidationRule {
  id: string;
  field?: string | null;
  expr: string;
  message: string;
}

export interface PipelineStageGateInput {
  required_fields?: string[];
  required_link_roles?: string[];
  rules?: PipelineValidationRule[];
  requires_approval?: boolean;
}

export interface PipelineStageGateConfig {
  required_fields: string[];
  required_link_roles: string[];
  rules: PipelineValidationRule[];
  requires_approval: boolean;
}

export interface PipelineStageInput {
  slug: string;
  name: string;
  position?: number;
  probability_bps?: number;
  stage_category?: PipelineStageCategory;
  rotting_days?: number | null;
  stage_gate?: PipelineStageGateInput;
}

export interface PipelineStageRecord {
  id: string;
  pipeline_id: string;
  slug: string;
  name: string;
  position: number;
  probability_bps: number;
  stage_category: PipelineStageCategory;
  rotting_days: number | null;
  stage_gate_json: PipelineStageGateConfig;
  deal_count: number;
  open_deal_count: number;
  created_at: string;
}

export interface PipelineRecord {
  id: string;
  org_id: string;
  slug: string;
  name: string;
  description: string | null;
  currency: string;
  display_order: number;
  is_default: boolean;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  deal_count: number;
  open_deal_count: number;
  stages: PipelineStageRecord[];
}

export interface PipelineStarterTemplate {
  key: 'b2b_sales' | 'renewals_expansion' | 'partnerships' | 'wholesale_enterprise';
  name: string;
  slug: string;
  description: string;
  currency: string;
  stages: PipelineStageInput[];
}

export interface StageGateWeakeningReport {
  weakened: boolean;
  reasons: string[];
}

export interface ListPipelinesOptions {
  includeArchived?: boolean;
}

export interface ListPipelinesResponse {
  ok: true;
  pipelines: PipelineRecord[];
  starter_templates: PipelineStarterTemplate[];
}

export interface PipelineResponse {
  ok: true;
  pipeline: PipelineRecord;
}

export interface CreatePipelineRequest {
  slug: string;
  name: string;
  description?: string | null;
  currency?: string;
  display_order?: number;
  is_default?: boolean;
  stages: PipelineStageInput[];
}

export interface UpdatePipelineRequest {
  name?: string;
  description?: string | null;
  currency?: string;
  display_order?: number;
  is_default?: boolean;
  unarchive?: boolean;
}

export interface DeletePipelineRequest {
  mode?: 'archive' | 'delete';
  migrate_to_pipeline_slug?: string;
  migrate_to_stage_slug?: string;
  dry_run?: boolean;
  warrant_token?: string;
}

export interface PipelineImpactPreviewResponse {
  ok: true;
  dry_run: true;
  pipeline_slug: string;
  mode: 'archive' | 'delete';
  affected_deals: number;
  open_deals: number;
  active_pipelines_remaining: number;
  migrate_to_pipeline_slug: string | null;
  migrate_to_stage_slug: string | null;
}

export interface DeletePipelineResultResponse {
  ok: true;
  deleted: boolean;
  archived: boolean;
  pipeline_slug: string;
  migrated_deals: number;
  promoted_default_slug: string | null;
}

export type DeletePipelineResponse = PipelineImpactPreviewResponse | DeletePipelineResultResponse;

export type CreatePipelineStageRequest = PipelineStageInput;

export interface ReplacePipelineStagesRequest {
  stages: PipelineStageInput[];
  migrate_removed_to?: Record<string, string>;
  dry_run?: boolean;
  warrant_token?: string;
}

export interface ReplaceStagesImpactPreviewResponse {
  ok: true;
  dry_run: true;
  pipeline_slug: string;
  removed_stages: Array<{
    stage_slug: string;
    deal_count: number;
    migrate_to_stage_slug: string | null;
  }>;
  weakened_stages: Array<{
    stage_slug: string;
    reasons: string[];
  }>;
  total_deals_to_migrate: number;
}

export interface ReplacePipelineStagesResultResponse {
  ok: true;
  pipeline: PipelineRecord;
  migrated_deals: number;
  removed_stages: string[];
}

export type ReplacePipelineStagesResponse =
  | ReplaceStagesImpactPreviewResponse
  | ReplacePipelineStagesResultResponse;

export interface UpdatePipelineStageRequest {
  name?: string;
  position?: number;
  probability_bps?: number;
  stage_category?: PipelineStageCategory;
  rotting_days?: number | null;
  stage_gate?: PipelineStageGateInput;
  warrant_token?: string;
}

export interface UpdatePipelineStageResponse {
  ok: true;
  pipeline: PipelineRecord;
  weakening: StageGateWeakeningReport;
}

export interface DeletePipelineStageRequest {
  migrate_to_stage_slug?: string;
  dry_run?: boolean;
  warrant_token?: string;
}

export interface StageDeleteImpactPreviewResponse {
  ok: true;
  dry_run: true;
  pipeline_slug: string;
  stage_slug: string;
  affected_deals: number;
  open_deals: number;
  migrate_to_stage_slug: string | null;
}

export interface DeletePipelineStageResultResponse {
  ok: true;
  pipeline: PipelineRecord;
  deleted_stage_slug: string;
  migrated_deals: number;
}

export type DeletePipelineStageResponse =
  | StageDeleteImpactPreviewResponse
  | DeletePipelineStageResultResponse;

export interface TransferDealPipelineRequest {
  pipeline_slug: string;
  stage_slug: string;
  notes?: string;
  warrant_token?: string;
}

export interface TransferDealPipelineResponse {
  ok: true;
  deal: Record<string, unknown>;
  from_pipeline_slug: string;
  from_stage_slug: string;
  to_pipeline_slug: string;
  to_stage_slug: string;
}

export type AskPipelineProposalAction =
  | 'create_pipeline'
  | 'add_stage'
  | 'update_stage'
  | 'reorder_stages';

export interface ApplyAskPipelineProposalRequest {
  action: AskPipelineProposalAction;
  pipeline_slug: string;
  pipeline_name?: string;
  description?: string;
  currency?: string;
  is_default?: boolean;
  stages?: PipelineStageInput[];
  stage?: PipelineStageInput;
  rationale?: string;
  warrant_token?: string;
}

export interface ApplyAskPipelineProposalResponse {
  ok: true;
  applied: true;
  pipeline: PipelineRecord;
}

const seg = encodeURIComponent;

function withQuery(path: string, params: Record<string, string | number | boolean | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) qs.set(key, String(value));
  }
  const q = qs.toString();
  return q ? `${path}?${q}` : path;
}

export function createV25SdkMethods(req: V25Request) {
  return {
    listPipelines: (opts: ListPipelinesOptions = {}) =>
      req<ListPipelinesResponse>(
        'GET',
        withQuery('/v1/pipelines', { include_archived: opts.includeArchived }),
      ),

    getPipeline: (slug: string) =>
      req<PipelineResponse>('GET', `/v1/pipelines/${seg(slug)}`),

    createPipeline: (input: CreatePipelineRequest) =>
      req<PipelineResponse>('POST', '/v1/pipelines', input),

    updatePipeline: (slug: string, input: UpdatePipelineRequest) =>
      req<PipelineResponse>('PATCH', `/v1/pipelines/${seg(slug)}`, input),

    setDefaultPipeline: (slug: string) =>
      req<PipelineResponse>('POST', `/v1/pipelines/${seg(slug)}/set-default`, {}),

    deletePipeline: (slug: string, input?: DeletePipelineRequest) =>
      req<DeletePipelineResponse>('DELETE', `/v1/pipelines/${seg(slug)}`, input),

    createPipelineStage: (pipelineSlug: string, input: CreatePipelineStageRequest) =>
      req<PipelineResponse>('POST', `/v1/pipelines/${seg(pipelineSlug)}/stages`, input),

    replacePipelineStages: (pipelineSlug: string, input: ReplacePipelineStagesRequest) =>
      req<ReplacePipelineStagesResponse>('PUT', `/v1/pipelines/${seg(pipelineSlug)}/stages`, input),

    updatePipelineStage: (pipelineSlug: string, stageSlug: string, input: UpdatePipelineStageRequest) =>
      req<UpdatePipelineStageResponse>(
        'PATCH',
        `/v1/pipelines/${seg(pipelineSlug)}/stages/${seg(stageSlug)}`,
        input,
      ),

    deletePipelineStage: (pipelineSlug: string, stageSlug: string, input?: DeletePipelineStageRequest) =>
      req<DeletePipelineStageResponse>(
        'DELETE',
        `/v1/pipelines/${seg(pipelineSlug)}/stages/${seg(stageSlug)}`,
        input,
      ),

    transferDealPipeline: (dealId: string, input: TransferDealPipelineRequest) =>
      req<TransferDealPipelineResponse>('POST', `/v1/deals/${seg(dealId)}/transfer-pipeline`, input),

    applyAskPipelineProposal: (input: ApplyAskPipelineProposalRequest) =>
      req<ApplyAskPipelineProposalResponse>('POST', '/v1/agent/ask/apply-pipeline', input),
  };
}
