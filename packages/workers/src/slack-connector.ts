import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  isPrivateOrBlockedHost,
  type ActorContext,
  type CrmV24Repository,
  type SlackConnectionRow,
  type SlackDeliveryRow,
} from '@archwayai/crm-db';

export type SlackEventKind = 'meeting_prep' | 'approval_card' | 'deal_alert' | 'digest' | 'test';

export interface SlackSignatureInput {
  rawBody: string;
  timestampHeader: string | null | undefined;
  signatureHeader: string | null | undefined;
  signingSecret: string;
  nowMs?: number;
}

export interface SlackSignatureResult {
  valid: boolean;
  reason?: string;
}

export interface MeetingPrepSlackInput {
  id: string;
  title: string;
  summary: string;
  talking_points: string[];
  risk_flags: string[];
  scheduled_at?: string | null;
  appBaseUrl?: string;
  object_slug?: string;
  record_id?: string;
}

export interface ApprovalCardSlackInput {
  id: string;
  headline: string;
  rationale: string;
  action_kind?: string;
  object_slug?: string;
  record_id?: string;
  appBaseUrl?: string;
}

export interface DealAlertSlackInput {
  headline: string;
  body_markdown: string;
  object_slug?: string;
  record_id?: string;
  appBaseUrl?: string;
}

export interface ParsedSlackInteraction {
  type: string;
  team_id: string | null;
  channel_id: string | null;
  message_ts: string | null;
  slack_user_id: string | null;
  slack_user_name: string | null;
  action_id: string | null;
  action_value: string | null;
  response_url?: string | null;
  proposal_decision?: { proposal_id: string; decision: 'approved' | 'rejected' } | null;
}

export interface SlackResponseUrlUpdateResult {
  attempted: boolean;
  ok: boolean;
  status: 'sent' | 'skipped_no_url' | 'rejected_unsafe_url' | 'failed';
  http_status?: number;
  error?: string;
}

export type SlackDispatchRepository = Pick<CrmV24Repository, 'getSlackConnection' | 'recordSlackDelivery'>;

export interface DispatchSlackDeps {
  v24: SlackDispatchRepository;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  appBaseUrl?: string;
}

export interface DispatchSlackInput {
  event_kind: SlackEventKind;
  channel_id?: string;
  text: string;
  blocks: Record<string, unknown>[];
  related_object_slug?: string;
  related_record_id?: string;
  dedupe_key?: string;
}

const SLACK_REPLAY_WINDOW_SEC = 300;
const SLACK_POST_MESSAGE_URL = 'https://slack.com/api/chat.postMessage';
const SLACK_FETCH_TIMEOUT_MS = 10_000;
const SLACK_RESPONSE_URL_TIMEOUT_MS = 2_500;
const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SLACK_TS_RE = /^\d{1,12}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateText(text: string, maxLength: number): string {
  const normalized = text.trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function buildRecordUrl(appBaseUrl?: string, objectSlug?: string, recordId?: string): string | null {
  const base = asNonEmptyString(appBaseUrl);
  const slug = asNonEmptyString(objectSlug);
  const id = asNonEmptyString(recordId);
  if (!base || !slug || !id) return null;
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    const cleanBase = base.replace(/\/+$/, '');
    return `${cleanBase}/records/${encodeURIComponent(slug)}/${encodeURIComponent(id)}`;
  } catch {
    return null;
  }
}

const ALLOWED_SLACK_ENV_PREFIX = 'CRM_SLACK_';

function isSafeSlackWebhookUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'hooks.slack.com' && host !== 'hooks.gov-slack.com') return false;
    if (isPrivateOrBlockedHost(host)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Strictly validates a Slack interactive `response_url` against the exact
 * `https://hooks.slack.com/` origin (HTTPS only, default port 443, no credentials,
 * non-empty path) to prevent SSRF via attacker-supplied callback URLs.
 */
export function isSafeSlackResponseUrl(rawUrl: string | null | undefined): boolean {
  const candidate = asNonEmptyString(rawUrl);
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port !== '') return false;
    if (parsed.origin !== 'https://hooks.slack.com') return false;
    if (!parsed.pathname.startsWith('/') || parsed.pathname.length <= 1) return false;
    if (isPrivateOrBlockedHost(parsed.hostname.toLowerCase())) return false;
    return true;
  } catch {
    return false;
  }
}

export async function postSlackResponseUrlUpdate(opts: {
  responseUrl: string | null | undefined;
  payload: {
    replace_original: boolean;
    text: string;
    blocks?: Record<string, unknown>[];
  };
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<SlackResponseUrlUpdateResult> {
  const rawUrl = asNonEmptyString(opts.responseUrl);
  if (!rawUrl) {
    return { attempted: false, ok: false, status: 'skipped_no_url' };
  }
  if (!isSafeSlackResponseUrl(rawUrl)) {
    return {
      attempted: false,
      ok: false,
      status: 'rejected_unsafe_url',
      error: 'unsafe_slack_response_url',
    };
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = Math.max(250, Math.min(opts.timeoutMs ?? SLACK_RESPONSE_URL_TIMEOUT_MS, SLACK_FETCH_TIMEOUT_MS));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(rawUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        replace_original: opts.payload.replace_original,
        text: opts.payload.text,
        ...(opts.payload.blocks ? { blocks: opts.payload.blocks } : {}),
      }),
      signal: controller.signal,
    });
    if (resp.ok) {
      return {
        attempted: true,
        ok: true,
        status: 'sent',
        http_status: resp.status,
      };
    }
    const errText = await resp.text().catch(() => '');
    return {
      attempted: true,
      ok: false,
      status: 'failed',
      http_status: resp.status,
      error: errText ? truncateText(errText, 240) : `slack_response_url_http_${resp.status}`,
    };
  } catch (err) {
    return {
      attempted: true,
      ok: false,
      status: 'failed',
      error: truncateText(err instanceof Error ? err.message : String(err), 240),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function deriveOrgSlackSigningSecret(masterSecret: string, orgId: string): string {
  return createHmac('sha256', masterSecret).update(`archway-crm-slack:${orgId}`).digest('hex');
}

function resolveTargetChannel(
  conn: SlackConnectionRow | null,
  eventKind: SlackEventKind,
  explicitChannel?: string,
): string {
  const direct = asNonEmptyString(explicitChannel);
  if (direct) return direct;
  if (conn) {
    if (eventKind === 'meeting_prep' && asNonEmptyString(conn.meeting_prep_channel_id)) {
      return conn.meeting_prep_channel_id!.trim();
    }
    if (eventKind === 'approval_card' && asNonEmptyString(conn.approvals_channel_id)) {
      return conn.approvals_channel_id!.trim();
    }
    if (eventKind === 'deal_alert' && asNonEmptyString(conn.deal_alerts_channel_id)) {
      return conn.deal_alerts_channel_id!.trim();
    }
    if (asNonEmptyString(conn.default_channel_id)) {
      return conn.default_channel_id!.trim();
    }
  }
  return '#crm-notifications';
}

function redactSecret(message: string, secret: string): string {
  return secret ? message.replaceAll(secret, '[redacted]') : message;
}

export function verifySlackSignature(input: SlackSignatureInput): SlackSignatureResult {
  if (!input.signingSecret) {
    return { valid: false, reason: 'missing_signing_secret' };
  }
  const tsRaw = asNonEmptyString(input.timestampHeader);
  const sigRaw = asNonEmptyString(input.signatureHeader);
  if (!tsRaw || !sigRaw) {
    return { valid: false, reason: 'missing_headers' };
  }
  if (!SLACK_TS_RE.test(tsRaw)) {
    return { valid: false, reason: 'invalid_timestamp' };
  }
  const ts = Number(tsRaw);
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - ts) > SLACK_REPLAY_WINDOW_SEC) {
    return { valid: false, reason: 'timestamp_out_of_window' };
  }
  if (!sigRaw.startsWith('v0=')) {
    return { valid: false, reason: 'invalid_signature_format' };
  }

  const expected = `v0=${createHmac('sha256', input.signingSecret).update(`v0:${tsRaw}:${input.rawBody}`).digest('hex')}`;
  const providedBuf = Buffer.from(sigRaw, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, reason: 'signature_mismatch' };
  }
  return { valid: true };
}

export function buildMeetingPrepSlackBlocks(prep: MeetingPrepSlackInput): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: truncateText(prep.title || 'Meeting Prep Brief', 150),
        emoji: true,
      },
    },
  ];

  const contextParts: string[] = [];
  if (asNonEmptyString(prep.scheduled_at)) {
    contextParts.push(`*Scheduled:* ${prep.scheduled_at!.trim()}`);
  }
  contextParts.push(`*Brief:* \`${prep.id}\``);
  blocks.push({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: contextParts.join('  |  ') }],
  });

  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: truncateText(prep.summary || 'No meeting summary provided.', 3000),
    },
  });

  const points = prep.talking_points.map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (points.length > 0) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: truncateText(`*Talking Points*\n${points.map((p) => `• ${p}`).join('\n')}`, 3000),
      },
    });
  }

  const risks = prep.risk_flags.map((r) => r.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (risks.length > 0) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: truncateText(`*Risk Flags*\n${risks.map((r) => `• ${r}`).join('\n')}`, 3000),
      },
    });
  }

  const recordUrl = buildRecordUrl(prep.appBaseUrl, prep.object_slug, prep.record_id);
  if (recordUrl) {
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Open in Archway CRM', emoji: true },
          action_id: 'crm_open_record',
          url: recordUrl,
        },
      ],
    });
  }

  return blocks;
}

export function buildApprovalCardSlackBlocks(proposal: ApprovalCardSlackInput): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: truncateText(proposal.headline || 'Approval Required', 150),
        emoji: true,
      },
    },
  ];

  const metaParts: string[] = [];
  if (asNonEmptyString(proposal.action_kind)) {
    metaParts.push(`*Action:* \`${proposal.action_kind!.trim()}\``);
  }
  metaParts.push(`*Proposal:* \`${proposal.id}\``);
  blocks.push({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: metaParts.join('  |  ') }],
  });

  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: truncateText(proposal.rationale || 'Review required before execution.', 3000),
    },
  });

  const elements: Record<string, unknown>[] = [
    {
      type: 'button',
      style: 'primary',
      text: { type: 'plain_text', text: 'Approve', emoji: true },
      action_id: 'crm_proposal_approve',
      value: proposal.id,
    },
    {
      type: 'button',
      style: 'danger',
      text: { type: 'plain_text', text: 'Reject', emoji: true },
      action_id: 'crm_proposal_reject',
      value: proposal.id,
    },
  ];

  const recordUrl = buildRecordUrl(proposal.appBaseUrl, proposal.object_slug, proposal.record_id);
  if (recordUrl) {
    elements.push({
      type: 'button',
      text: { type: 'plain_text', text: 'View Record', emoji: true },
      action_id: 'crm_open_record',
      url: recordUrl,
    });
  }

  blocks.push({ type: 'actions', elements });
  return blocks;
}

export function buildDealAlertSlackBlocks(input: DealAlertSlackInput): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: truncateText(input.headline || 'Deal Alert', 150),
        emoji: true,
      },
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: truncateText(input.body_markdown || 'No details provided.', 3000) || 'No details provided.',
      },
    },
  ];

  const recordUrl = buildRecordUrl(input.appBaseUrl, input.object_slug, input.record_id);
  if (recordUrl) {
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Open Deal in CRM', emoji: true },
          action_id: 'crm_open_record',
          url: recordUrl,
        },
      ],
    });
  }

  return blocks;
}

function extractProposalId(actionValue: string | null): string | null {
  if (!actionValue) return null;
  const trimmed = actionValue.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        return asNonEmptyString(parsed.proposal_id) ?? asNonEmptyString(parsed.id);
      }
    } catch {
      return null;
    }
  }
  return trimmed;
}

export function parseSlackInteractionPayload(rawFormOrJson: string): ParsedSlackInteraction {
  const trimmed = rawFormOrJson.trim();
  if (!trimmed) {
    throw new Error('Slack interaction payload is empty');
  }

  let jsonSource = trimmed;
  if (!trimmed.startsWith('{')) {
    const params = new URLSearchParams(trimmed);
    const extracted = params.get('payload');
    if (!extracted) {
      throw new Error('Slack interaction form payload is missing payload field');
    }
    jsonSource = extracted;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonSource);
  } catch {
    throw new Error('Slack interaction payload is not valid JSON');
  }

  if (!isRecord(parsed)) {
    throw new Error('Slack interaction payload must be a JSON object');
  }

  const team = isRecord(parsed.team) ? parsed.team : null;
  const channel = isRecord(parsed.channel) ? parsed.channel : null;
  const container = isRecord(parsed.container) ? parsed.container : null;
  const message = isRecord(parsed.message) ? parsed.message : null;
  const user = isRecord(parsed.user) ? parsed.user : null;
  const actions = Array.isArray(parsed.actions) ? parsed.actions : [];
  const firstAction = isRecord(actions[0]) ? actions[0] : null;
  const selectedOption = firstAction && isRecord(firstAction.selected_option) ? firstAction.selected_option : null;

  const actionId = asNonEmptyString(firstAction?.action_id);
  const actionValue = asNonEmptyString(firstAction?.value) ?? asNonEmptyString(selectedOption?.value);

  let proposalDecision: { proposal_id: string; decision: 'approved' | 'rejected' } | null = null;
  if (actionId === 'crm_proposal_approve' || actionId === 'crm_proposal_reject') {
    const proposalId = extractProposalId(actionValue);
    if (proposalId) {
      proposalDecision = {
        proposal_id: proposalId,
        decision: actionId === 'crm_proposal_approve' ? 'approved' : 'rejected',
      };
    }
  }

  const responseUrl = asNonEmptyString(parsed.response_url);

  return {
    type: asNonEmptyString(parsed.type) ?? 'unknown',
    team_id: asNonEmptyString(team?.id) ?? asNonEmptyString(parsed.team_id),
    channel_id:
      asNonEmptyString(channel?.id) ?? asNonEmptyString(container?.channel_id) ?? asNonEmptyString(parsed.channel_id),
    message_ts:
      asNonEmptyString(message?.ts) ?? asNonEmptyString(container?.message_ts) ?? asNonEmptyString(parsed.message_ts),
    slack_user_id: asNonEmptyString(user?.id) ?? asNonEmptyString(parsed.user_id),
    slack_user_name:
      asNonEmptyString(user?.username) ?? asNonEmptyString(user?.name) ?? asNonEmptyString(parsed.user_name),
    action_id: actionId,
    action_value: actionValue,
    ...(responseUrl ? { response_url: responseUrl } : {}),
    proposal_decision: proposalDecision,
  };
}

export function resolveSlackSecretRef(
  ref: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const trimmed = asNonEmptyString(ref);
  if (!trimmed) return null;
  if (trimmed.startsWith('env:')) {
    const varName = trimmed.slice(4).trim();
    if (!ENV_VAR_RE.test(varName)) return null;
    if (!varName.startsWith(ALLOWED_SLACK_ENV_PREFIX)) return null;
    return asNonEmptyString(env[varName]);
  }
  return null;
}

export async function dispatchSlackMessage(
  deps: DispatchSlackDeps,
  ctx: ActorContext,
  input: DispatchSlackInput,
): Promise<SlackDeliveryRow> {
  const conn = await deps.v24.getSlackConnection(ctx);
  const channelId = resolveTargetChannel(conn, input.event_kind, input.channel_id);
  const basePayload: Record<string, unknown> = {
    channel: channelId,
    text: input.text,
    blocks: input.blocks,
  };

  if (!conn || !conn.enabled) {
    return deps.v24.recordSlackDelivery(ctx, {
      event_kind: input.event_kind,
      channel_id: channelId,
      dedupe_key: input.dedupe_key ?? null,
      related_object_slug: input.related_object_slug ?? null,
      related_record_id: input.related_record_id ?? null,
      payload: {
        ...basePayload,
        mode: 'simulated',
        reason: conn ? 'connection_disabled' : 'connection_not_configured',
      },
      status: 'simulated',
    });
  }

  const env = deps.env ?? process.env;
  const botToken = resolveSlackSecretRef(conn.bot_credential_ref, env);
  const webhookUrl = resolveSlackSecretRef(conn.webhook_url_ref, env);
  const fetchImpl = deps.fetchImpl ?? fetch;

  if (botToken) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SLACK_FETCH_TIMEOUT_MS);
    try {
      const resp = await fetchImpl(SLACK_POST_MESSAGE_URL, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          authorization: `Bearer ${botToken}`,
        },
        body: JSON.stringify({
          channel: channelId,
          text: input.text,
          blocks: input.blocks,
        }),
        signal: controller.signal,
      });
      const body: unknown = await resp.json().catch(() => null);
      const data = isRecord(body) ? body : null;
      if (resp.ok && data?.ok === true) {
        return deps.v24.recordSlackDelivery(ctx, {
          event_kind: input.event_kind,
          channel_id: asNonEmptyString(data.channel) ?? channelId,
          message_ts: asNonEmptyString(data.ts),
          dedupe_key: input.dedupe_key ?? null,
          related_object_slug: input.related_object_slug ?? null,
          related_record_id: input.related_record_id ?? null,
          payload: { ...basePayload, transport: 'bot_api' },
          status: 'sent',
        });
      }
      const apiErr = asNonEmptyString(data?.error);
      return deps.v24.recordSlackDelivery(ctx, {
        event_kind: input.event_kind,
        channel_id: channelId,
        dedupe_key: input.dedupe_key ?? null,
        related_object_slug: input.related_object_slug ?? null,
        related_record_id: input.related_record_id ?? null,
        payload: { ...basePayload, transport: 'bot_api' },
        status: 'failed',
        error_message: apiErr ? `slack_api:${apiErr}` : `slack_http_${resp.status}`,
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      return deps.v24.recordSlackDelivery(ctx, {
        event_kind: input.event_kind,
        channel_id: channelId,
        dedupe_key: input.dedupe_key ?? null,
        related_object_slug: input.related_object_slug ?? null,
        related_record_id: input.related_record_id ?? null,
        payload: { ...basePayload, transport: 'bot_api' },
        status: 'failed',
        error_message: truncateText(redactSecret(rawMsg, botToken), 300),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  if (webhookUrl) {
    if (!isSafeSlackWebhookUrl(webhookUrl)) {
      return deps.v24.recordSlackDelivery(ctx, {
        event_kind: input.event_kind,
        channel_id: channelId,
        dedupe_key: input.dedupe_key ?? null,
        related_object_slug: input.related_object_slug ?? null,
        related_record_id: input.related_record_id ?? null,
        payload: { ...basePayload, transport: 'webhook' },
        status: 'failed',
        error_message: 'unsafe_slack_webhook_url',
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SLACK_FETCH_TIMEOUT_MS);
    try {
      const resp = await fetchImpl(webhookUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify({
          text: input.text,
          blocks: input.blocks,
        }),
        signal: controller.signal,
      });
      await resp.body?.cancel().catch(() => {});
      if (resp.ok) {
        return deps.v24.recordSlackDelivery(ctx, {
          event_kind: input.event_kind,
          channel_id: channelId,
          dedupe_key: input.dedupe_key ?? null,
          related_object_slug: input.related_object_slug ?? null,
          related_record_id: input.related_record_id ?? null,
          payload: { ...basePayload, transport: 'webhook' },
          status: 'sent',
        });
      }
      return deps.v24.recordSlackDelivery(ctx, {
        event_kind: input.event_kind,
        channel_id: channelId,
        dedupe_key: input.dedupe_key ?? null,
        related_object_slug: input.related_object_slug ?? null,
        related_record_id: input.related_record_id ?? null,
        payload: { ...basePayload, transport: 'webhook' },
        status: 'failed',
        error_message: `webhook_http_${resp.status}`,
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      return deps.v24.recordSlackDelivery(ctx, {
        event_kind: input.event_kind,
        channel_id: channelId,
        dedupe_key: input.dedupe_key ?? null,
        related_object_slug: input.related_object_slug ?? null,
        related_record_id: input.related_record_id ?? null,
        payload: { ...basePayload, transport: 'webhook' },
        status: 'failed',
        error_message: truncateText(redactSecret(rawMsg, webhookUrl), 300),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return deps.v24.recordSlackDelivery(ctx, {
    event_kind: input.event_kind,
    channel_id: channelId,
    dedupe_key: input.dedupe_key ?? null,
    related_object_slug: input.related_object_slug ?? null,
    related_record_id: input.related_record_id ?? null,
    payload: {
      ...basePayload,
      mode: 'simulated',
      reason: 'credentials_not_resolved',
    },
    status: 'simulated',
  });
}
