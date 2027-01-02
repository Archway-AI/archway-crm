import { createHash, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import {
  assertObjectAccess,
  filterAndMaskRecordContext,
  getObjectRule,
  RbacDeniedError,
  type EffectiveRolePolicy,
} from '@archwayai/crm-contracts';
import {
  assertChannelPolicyAllowed,
  CrmDomainError,
  currentFiscalQuarter,
  fiscalQuarterRange,
  getCanonicalSaasMetrics,
  getUncoveredLegacyRenewalData,
  getWholeOrgDealRenewalPipelineTotals,
  hasCanonicalSubscriptions,
  IDEMPOTENCY_UNCACHED_CONTENT_TYPE,
  type ActorContext,
  type EffectiveCapturePolicy,
  type PipelineBoardSort,
  type PolicyAccess,
  type PolicyChannel,
  type PolicyDomain,
  type WorkspacePolicy,
} from '@archwayai/crm-db';
import { buildSignedBccAddress } from '@archwayai/crm-mail';
import { computeCanonicalInputDigest } from '@archwayai/crm-mcp';
import {
  discoverExternalMcpTools,
  enrollRepCadence,
  evaluateAndRunPlaybooks,
  evaluateCustomPlaybookRules,
  generateMeetingPrepBrief,
  invokeExternalMcpTool,
} from '@archwayai/crm-workers';
import type { CrmAppContext } from '../app-context.js';
import { ConnectionsEventEmitter } from '../events.js';
import { extractViewedSkippedCallPrepContext } from '../pricing-estimator.js';
import { mutateWithRecordEvent } from '../record-events.js';
import {
  buildCanonicalRenewalRadarSummary,
  computeRenewalRadar,
  type RenewalRadarSummary,
} from '../renewal-radar.js';

export const ALLOWED_MCP_ENV_PREFIX = 'CRM_MCP_';
export const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]{0,127}$/;

export const IDEMPOTENCY_TTL_MS = 15 * 60_000;
export const MAX_IDEMPOTENCY_ENTRIES = 2_000;
export const MAX_IDEMPOTENCY_RESPONSE_BYTES = 512 * 1024;

export function timingSafeTokenEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function extractClientIp(c: Context): string {
  const cfIp = c.req.header('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;
  const xff = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  if (xff) return xff;
  const realIp = c.req.header('x-real-ip')?.trim();
  if (realIp) return realIp;
  return 'unknown';
}

export function isAgentActor(actor: ActorContext): boolean {
  return actor.actorKind === 'agent' || Boolean(actor.agentPrincipal);
}

export function parsePipelineSort(raw: string | undefined, policy: EffectiveRolePolicy): PipelineBoardSort {
  const amountHidden = getObjectRule(policy, 'deal').hidden_fields.includes('amount_cents');
  const trimmed = raw?.trim();
  if (!trimmed) return amountHidden ? 'updated_desc' : 'amount_desc';
  if (trimmed !== 'amount_desc' && trimmed !== 'updated_desc') {
    throw new CrmDomainError(400, 'INVALID_SORT', "sort must be 'amount_desc' or 'updated_desc'");
  }
  if (trimmed === 'amount_desc' && amountHidden) {
    throw new RbacDeniedError(
      'RBAC_FIELD_FORBIDDEN',
      "Role policy hides field 'amount_cents' on 'deal'",
      ['amount_cents'],
    );
  }
  return trimmed;
}

export function sanitizePublicHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

export function createResolveOrigin(publicBaseUrl: string | undefined) {
  const normalizedPublicBaseUrl = publicBaseUrl ? publicBaseUrl.replace(/\/+$/, '') : null;
  return (rawUrl: string, headers: Headers): string => {
    if (normalizedPublicBaseUrl) return normalizedPublicBaseUrl;
    const reqUrl = new URL(rawUrl);
    const fwdProto = headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    const proto = fwdProto === 'https' || fwdProto === 'http' ? `${fwdProto}:` : reqUrl.protocol;
    const fwdHost = headers.get('x-forwarded-host')?.split(',')[0]?.trim();
    const host = fwdHost && /^[a-zA-Z0-9.-]+(:\d+)?$/.test(fwdHost) ? fwdHost : reqUrl.host;
    return `${proto}//${host}`;
  };
}

export function parseIdempotencyTimingMs(
  raw: string | undefined,
  fallbackMs: number,
  minMs: number,
): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= minMs ? Math.trunc(parsed) : fallbackMs;
}

export function isNullBodyStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

export function isCacheableIdempotentStatus(status: number): boolean {
  return (
    status >= 200 &&
    status < 500 &&
    status !== 401 &&
    status !== 403 &&
    status !== 408 &&
    status !== 429
  );
}

export function isCacheableIdempotentContentType(rawContentType: string | null): boolean {
  if (!rawContentType) return true;
  const mime = rawContentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!mime) return true;
  if (mime === 'text/event-stream') return false;
  if (mime === 'application/json' || mime.endsWith('+json')) return true;
  if (mime === 'application/xml' || mime.endsWith('+xml')) return true;
  if (mime.startsWith('text/')) return true;
  return false;
}

export function buildCompactUncachedReceiptBody(status: number): string {
  return JSON.stringify({
    ok: status >= 200 && status < 300,
    idempotency_replayed: true,
    idempotency_body_omitted: true,
    status,
    original_status: status,
  });
}

export function buildIdempotentReplayResponse(
  status: number,
  contentType: string | null,
  responseBody: string,
  idemKey: string,
  opts?: { reconciled?: boolean },
): Response {
  const nullBody = isNullBodyStatus(status);
  const isBodyOmitted = contentType === IDEMPOTENCY_UNCACHED_CONTENT_TYPE;
  const headers: Record<string, string> = {
    'x-idempotent-replayed': 'true',
    'x-idempotency-replayed': 'true',
    'x-idempotency-key': idemKey,
  };
  if (opts?.reconciled) {
    headers['x-idempotency-reconciled'] = 'true';
  }
  if (isBodyOmitted) {
    headers['x-idempotency-body-omitted'] = 'true';
  }
  if (!nullBody) {
    if (isBodyOmitted) {
      headers['content-type'] = 'application/json; charset=utf-8';
    } else if (contentType) {
      headers['content-type'] = contentType;
    }
  }
  return new Response(nullBody ? null : responseBody, { status, headers });
}

export async function captureCacheableIdempotentResponse(
  res: Response,
): Promise<{ contentType: string | null; responseBody: string } | null> {
  const status = res.status;
  if (!isCacheableIdempotentStatus(status)) return null;
  if (isNullBodyStatus(status)) {
    return { contentType: null, responseBody: '' };
  }
  const contentEncoding = res.headers.get('content-encoding')?.trim().toLowerCase();
  if (contentEncoding && contentEncoding !== 'identity') return null;
  const rawContentType = res.headers.get('content-type');
  if (!isCacheableIdempotentContentType(rawContentType)) return null;
  const contentLengthRaw = res.headers.get('content-length');
  if (contentLengthRaw !== null) {
    const contentLength = Number(contentLengthRaw);
    if (Number.isFinite(contentLength) && contentLength > MAX_IDEMPOTENCY_RESPONSE_BYTES) {
      return null;
    }
  }
  const clone = res.clone();
  if (!clone.body) {
    return { contentType: rawContentType, responseBody: '' };
  }
  const reader = clone.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_IDEMPOTENCY_RESPONSE_BYTES) {
        // Do not await cancel() on a cloned tee() branch: per WHATWG Streams,
        // branch2's cancelPromise settles only after branch1 is also consumed/cancelled.
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    void reader.cancel().catch(() => {});
    return null;
  }
  const resText = Buffer.concat(chunks, totalBytes).toString('utf8');
  if (resText.includes('\u0000')) return null;
  return { contentType: rawContentType, responseBody: resText };
}

export function wireEventHooks(appCtx: CrmAppContext): void {
  const { cfg, emitter, enterprise, phase2, shadow, v17, wave6, webhookMasterSecret, workerDeps, workspace } = appCtx;
  if (!(emitter instanceof ConnectionsEventEmitter)) return;

  emitter.addOnEmitHook(async (ev) => {
    await enterprise.dispatchWebhookEvent(ev.org_id, ev, webhookMasterSecret, {
      fetchImpl: shadow?.enabled ? (cfg.shadowFetch ?? cfg.webhookFetch) : cfg.webhookFetch,
      allowPrivateUrls: cfg.allowPrivateWebhookUrls,
      shadow,
    });
  });
  emitter.addOnEmitHook(async (ev) => {
    await evaluateAndRunPlaybooks(workerDeps, ev);
  });
  emitter.addOnEmitHook(async (ev) => {
    if (!cfg.repo.pool) return;
    const sysActor: ActorContext = {
      orgId: ev.org_id,
      actorId: 'crm-playbook-rules',
      actorKind: 'flow',
      sourceKind: 'flow',
      role: 'admin',
    };
    const rules = await v17.listPlaybookRules(sysActor).catch(() => []);
    if (rules.length === 0) return;
    const objSlug = String(ev.properties.object_slug ?? (ev.properties.deal_id ? 'deal' : 'deal'));
    const recId = String(ev.properties.record_id ?? ev.properties.deal_id ?? '');
    await evaluateCustomPlaybookRules(rules, ev, {
      create_task: async (action) => {
        const dueAt =
          typeof action.due_in_hours === 'number'
            ? new Date(Date.now() + action.due_in_hours * 3_600_000).toISOString()
            : undefined;
        await cfg.repo.createTask(sysActor, {
          title: action.title,
          priority: action.priority,
          assignee_id: action.assignee_id,
          due_at: dueAt,
          object_slug: recId ? objSlug : undefined,
          record_id: recId || undefined,
        });
      },
      queue_proposal: async (action) => {
        if (!recId) return;
        await wave6.createAgentProposal(sysActor, {
          kind: action.kind,
          intent: `rule_${ev.event_name}`,
          confidenceBps: 9000,
          risk: action.risk,
          objectSlug: objSlug,
          recordId: recId,
          dealId: objSlug === 'deal' ? recId : undefined,
          headline: action.headline,
          rationale: action.rationale,
          payload: action.payload,
        });
      },
      add_memory: async (action) => {
        if (!recId) return;
        await workspace.createAccountMemory(sysActor, {
          object_slug: objSlug,
          record_id: recId,
          category: action.category,
          summary: action.summary,
          details: { source_event: ev.event_name },
          confidence_bps: action.confidence_bps,
        });
      },
      emit_webhook: async (action) => {
        await enterprise.dispatchWebhookEvent(
          ev.org_id,
          {
            event_id: `evt_rule_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
            org_id: ev.org_id,
            event_name: action.event_type,
            occurred_at: new Date().toISOString(),
            properties: { ...action.payload, source_event_id: ev.event_id, record_id: recId || undefined },
          },
          webhookMasterSecret,
          {
            fetchImpl: shadow?.enabled ? (cfg.shadowFetch ?? cfg.webhookFetch) : cfg.webhookFetch,
            allowPrivateUrls: cfg.allowPrivateWebhookUrls,
            shadow,
          },
        );
      },
      enroll_cadence: async (action) => {
        const personId = String(ev.properties.person_id ?? '');
        if (!personId) return;
        const mailboxes = await phase2.listMailboxes(sysActor).catch(() => []);
        const activeMailbox = mailboxes.find(
          (m) => String(m.status ?? 'active') === 'active' && String(m.provider ?? '').toLowerCase() !== 'bcc',
        );
        if (!activeMailbox?.id) return;
        await enrollRepCadence(workerDeps, sysActor, {
          cadence_slug: action.cadence_slug,
          mailbox_id: String(activeMailbox.id),
          person_id: personId,
          deal_id: ev.properties.deal_id ? String(ev.properties.deal_id) : undefined,
          steps: [
            {
              delay_hours: 0,
              subject: `Follow up: ${String(ev.properties.title ?? 'Next steps')}`,
              body_text: 'Checking in on next steps from our team.',
              requires_approval: true,
            },
          ],
        }).catch((error) => {
          if (
            !(error instanceof CrmDomainError) ||
            (error.code !== 'ALREADY_ENROLLED' && error.code !== 'CADENCE_LEGACY_ALIAS_AMBIGUOUS')
          ) {
            throw error;
          }
        });
      },
    });
  });
}

export async function loadOrgRenewalRadar(
  appCtx: CrmAppContext,
  actor: ActorContext,
  opts: { quarter?: string; targetCurrency?: string } = {},
): Promise<RenewalRadarSummary> {
  const { cfg, phase2 } = appCtx;
  const hasCanonical = cfg.repo.pool
    ? await hasCanonicalSubscriptions(cfg.repo.pool, actor).catch(() => false)
    : false;
  if (hasCanonical && cfg.repo.pool) {
    const range = fiscalQuarterRange(opts.quarter ?? currentFiscalQuarter());
    const todayUtc = new Date().toISOString().slice(0, 10);
    const endDate = opts.quarter ? range.end : todayUtc;
    const [metrics, dealTotals, uncoveredLegacy] = await Promise.all([
      getCanonicalSaasMetrics(cfg.repo.pool, actor, {
        startDate: range.start,
        endDate,
        cohortGrain: 'quarter',
        targetCurrency: opts.targetCurrency ?? null,
        renewalsAnchorDate: todayUtc,
      }),
      getWholeOrgDealRenewalPipelineTotals(cfg.repo.pool, actor),
      getUncoveredLegacyRenewalData(cfg.repo.pool, actor),
    ]);
    return buildCanonicalRenewalRadarSummary(metrics, dealTotals, {
      ...uncoveredLegacy,
      nowIso: new Date().toISOString(),
    });
  }
  const source = await phase2.getRenewalRadarSourceData(actor);
  return computeRenewalRadar(source);
}

export function serializeMailboxForActor(
  appCtx: CrmAppContext,
  actor: ActorContext,
  mailbox: Record<string, unknown>,
): Record<string, unknown> {
  const { cfg, configuredReplyToDomain } = appCtx;
  const { bcc_address: _omitBcc, inbound_address: _omitInbound, ...safeMailbox } = mailbox;
  if (isAgentActor(actor)) {
    return safeMailbox;
  }
  const bccAddress =
    configuredReplyToDomain && cfg.replySigningSecret?.trim()
      ? buildSignedBccAddress(actor.orgId, String(mailbox.id), configuredReplyToDomain, cfg.replySigningSecret)
      : undefined;
  return {
    ...safeMailbox,
    ...(bccAddress ? { bcc_address: bccAddress } : {}),
  };
}

export function updateRecordLocked(
  appCtx: CrmAppContext,
  actor: ActorContext,
  objectSlug: string,
  recordId: string,
  revise: (stored: Record<string, unknown>) => Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { cfg } = appCtx;
  if (typeof cfg.repo.updateRecordWithLock === 'function') {
    return cfg.repo.updateRecordWithLock(actor, objectSlug, recordId, revise);
  }
  return cfg.repo.getRecord(actor, objectSlug, recordId).then(({ record }) =>
    cfg.repo.updateRecord(actor, objectSlug, recordId, revise(record)),
  );
}

export async function buildIntegrationsSnapshot(appCtx: CrmAppContext, actor: ActorContext) {
  const { cfg, configuredReplyToDomain, mailTransport, oauthBroker, phase2, portalsBaseUrl, workspace } = appCtx;
  const [bindings, mailboxes, calendars] = await Promise.all([
    oauthBroker.listBindings(actor),
    phase2.listMailboxes(actor),
    workspace.listCalendarConnections(actor),
  ]);
  return {
    ok: true,
    oauth: oauthBroker.getStatus(),
    mail_transport: {
      provider: mailTransport.provider,
      from: cfg.mailFrom,
      reply_to_domain: configuredReplyToDomain,
      cloudflare_bcc_ready: Boolean(configuredReplyToDomain && cfg.replySigningSecret?.trim()),
    },
    portals_base_url: portalsBaseUrl,
    bindings,
    mailboxes: mailboxes.map((m) => serializeMailboxForActor(appCtx, actor, m)),
    calendars,
  };
}

export function flattenWorkspacePolicy(policy: WorkspacePolicy) {
  const domains: PolicyDomain[] = ['data_model', 'playbooks', 'connectors', 'deletion'];
  const channels: PolicyChannel[] = ['in_app', 'agents', 'api'];
  const rows: Array<{ domain: PolicyDomain; channel: PolicyChannel; level: PolicyAccess }> = [];
  for (const domain of domains) {
    for (const channel of channels) {
      rows.push({ domain, channel, level: policy[channel][domain] });
    }
  }
  return rows;
}

export function formatAgentSettingsForUi(s: {
  record_writes: string;
  external_http: string;
  delete_always_confirms: boolean;
}) {
  return {
    ...s,
    record_edits: s.record_writes === 'always_allow' ? 'auto_run' : 'ask',
    external_calls: s.external_http === 'always_allow' ? 'auto_approve' : 'ask',
    delete_always_confirms: true,
  };
}

export function formatCapturePolicyForUi(p: EffectiveCapturePolicy) {
  return {
    mailbox_key: p.mailbox_key,
    capture_mode: p.capture_mode,
    mode: p.capture_mode === 'on_outbound' ? 'on_outreach' : p.capture_mode,
    source: p.source,
    exclusion_categories_json: p.exclusion_categories_json,
    exclusion_categories: p.exclusion_categories_json.map((cat) => ({
      ...cat,
      label: cat.name,
      is_custom: ![
        'cold_sales_pitches',
        'mass_advertising',
        'promotional_events',
        'personal',
        'automated_noise',
      ].includes(cat.slug),
    })),
  };
}

export async function restoreDeletedRecordForActor(
  appCtx: CrmAppContext,
  ctx: ActorContext,
  objectSlug: string,
  recordId: string,
) {
  const { events, resolveActorPolicy, v23 } = appCtx;
  const [wsPolicy, rbacPolicy] = await Promise.all([v23.getWorkspacePolicy(ctx), resolveActorPolicy(ctx)]);
  assertChannelPolicyAllowed(wsPolicy, ctx, 'deletion');
  assertObjectAccess(rbacPolicy, objectSlug, 'update');
  const restored = await mutateWithRecordEvent(
    events,
    ctx.orgId,
    'crm_record_restored',
    (beforeCommit) => v23.restoreDeletedRecord(ctx, objectSlug, recordId, beforeCommit),
    () => ({ object_slug: objectSlug, record_id: recordId }),
  );
  return { restored: true, ...restored };
}

export async function restoreExcludedActivityForActor(appCtx: CrmAppContext, ctx: ActorContext, id: string) {
  const { cfg, v23 } = appCtx;
  const restored = await v23.restoreExcludedActivity(ctx, id);
  const payload = (restored.payload_json ?? {}) as Record<string, unknown>;
  if (typeof payload.object_slug === 'string' && typeof payload.record_id === 'string') {
    await cfg.repo
      .createActivity(ctx, {
        object_slug: payload.object_slug,
        record_id: payload.record_id,
        kind: restored.source_kind === 'email' ? 'email' : restored.source_kind === 'calendar' ? 'meeting' : 'call',
        summary: restored.subject,
        body_text: restored.snippet ?? undefined,
      })
      .catch(() => null);
  }
  return { restored: true, exclusion: restored };
}

export async function resolveConnectorBearerToken(
  appCtx: CrmAppContext,
  ctx: ActorContext,
  conn: { slug: string; auth_mode: string; credential_ref: string | null },
): Promise<string | undefined> {
  const { oauthBroker } = appCtx;
  const ref = conn.credential_ref?.trim();
  if (conn.auth_mode === 'none' || !ref) return undefined;
  let token: string | undefined;
  if (ref.startsWith('env:')) {
    const varName = ref.slice(4).trim();
    if (!ENV_VAR_NAME_RE.test(varName) || !varName.startsWith(ALLOWED_MCP_ENV_PREFIX)) {
      throw new CrmDomainError(
        422,
        'DISALLOWED_SECRET_REF',
        `Connector env references must start with env:${ALLOWED_MCP_ENV_PREFIX}`,
      );
    }
    token = process.env[varName]?.trim() || undefined;
  } else if (ref.startsWith('connect:') || ref.startsWith('vault:')) {
    token = await oauthBroker.resolveAccessToken(ctx.orgId, ref);
  } else {
    throw new CrmDomainError(
      422,
      'DISALLOWED_SECRET_REF',
      `Unsupported connector credential_ref scheme on '${conn.slug}'`,
    );
  }
  if (!token) {
    throw new CrmDomainError(
      502,
      'CONNECTOR_CREDENTIAL_UNRESOLVED',
      `Could not resolve credential_ref for MCP connector '${conn.slug}'`,
    );
  }
  return token;
}

export async function discoverConnectorForActor(appCtx: CrmAppContext, ctx: ActorContext, slug: string) {
  const { cfg, v23 } = appCtx;
  const conn = await v23.getMcpConnector(ctx, slug);
  if (!conn) throw new CrmDomainError(404, 'CONNECTOR_NOT_FOUND', `MCP connector '${slug}' not found`);
  const bearerToken = await resolveConnectorBearerToken(appCtx, ctx, conn);
  const tools = await discoverExternalMcpTools(conn.endpoint_url, {
    timeoutMs: 8000,
    bearerToken,
    fetchImpl: cfg.connectorFetch,
  });
  const updated = await v23.updateConnectorDiscoveredTools(ctx, slug, tools, 'active');
  return { connector: updated, tools, discovered_count: tools.length };
}

export async function invokeConnectorForActor(
  appCtx: CrmAppContext,
  ctx: ActorContext,
  slug: string,
  toolName: string,
  args: Record<string, unknown>,
  warrantToken?: string,
) {
  const { cfg, effectiveLedger, v23 } = appCtx;
  const conn = await v23.getMcpConnector(ctx, slug);
  if (!conn) throw new CrmDomainError(404, 'CONNECTOR_NOT_FOUND', `MCP connector '${slug}' not found`);
  const cachedTool = (Array.isArray(conn.discovered_tools_json) ? conn.discovered_tools_json : []).find(
    (t) => t.name === toolName,
  );
  const readOnly = cachedTool ? cachedTool.readOnlyHint === true : false;
  const bearerToken = await resolveConnectorBearerToken(appCtx, ctx, conn);
  const res = await invokeExternalMcpTool(conn.endpoint_url, toolName, args, {
    bearerToken,
    fetchImpl: cfg.connectorFetch,
    allowWrites: conn.allow_writes,
    readOnlyHint: readOnly,
    warrantToken,
    verifyWarrant:
      !readOnly && effectiveLedger
        ? async (tok, expectedAction) => {
            const v = await effectiveLedger.verifyWarrant(tok, expectedAction, {
              target: `connector:${slug}:${toolName}`,
              subject: `org:${ctx.orgId}`,
              inputDigest: computeCanonicalInputDigest({ connector: slug, tool: toolName, arguments: args }),
            });
            return { valid: v.valid, actionId: v.actionId ?? '', reason: v.reason };
          }
        : undefined,
  });
  return { connector: slug, tool: toolName, ...res };
}

export async function generateMeetingPrepForActor(
  appCtx: CrmAppContext,
  ctx: ActorContext,
  input: { object_slug: string; record_id: string; booking_id?: string; title?: string },
) {
  const { cfg, kbBridge, resolveActorPolicy, v23, workspace } = appCtx;
  const rbacPolicy = await resolveActorPolicy(ctx);
  assertObjectAccess(rbacPolicy, input.object_slug, 'read');
  const raw360 = await cfg.repo.getRecordContext(ctx, input.object_slug, input.record_id);
  const masked360 = filterAndMaskRecordContext(
    raw360 as Parameters<typeof filterAndMaskRecordContext>[0],
    input.object_slug,
    rbacPolicy,
    ctx.actorId,
    ctx.teamIds ?? [],
  );
  const rec = masked360.record as Record<string, unknown>;
  const rel = (masked360.related ?? {}) as Record<string, unknown>;
  const title =
    input.title?.trim() ||
    `Meeting Prep: ${String(rec.title ?? rec.name ?? (`${String(rec.first_name ?? '')} ${String(rec.last_name ?? '')}`.trim() || input.record_id))}`;
  const [priorCorrections, kbPacket, recMemories, companyMemories] = await Promise.all([
    v23.listMeetingPrepCorrections(ctx, input.object_slug, input.record_id),
    kbBridge.getContextPacket(ctx, title, { limit: 4 }).catch(() => null),
    workspace
      .listAccountMemories(ctx, { objectSlug: input.object_slug, recordId: input.record_id })
      .catch(() => []),
    rel.company && typeof rel.company === 'object' && (rel.company as Record<string, unknown>).id
      ? workspace
          .listAccountMemories(ctx, {
            objectSlug: 'company',
            recordId: String((rel.company as Record<string, unknown>).id),
          })
          .catch(() => [])
      : Promise.resolve([]),
  ]);
  const callPrepBehavior = extractViewedSkippedCallPrepContext([
    ...(Array.isArray(recMemories) ? (recMemories as Array<Record<string, unknown>>) : []),
    ...(Array.isArray(companyMemories) ? (companyMemories as Array<Record<string, unknown>>) : []),
  ]);
  const relatedPeople = (Array.isArray(rel.people) ? rel.people : []) as Array<Record<string, unknown>>;
  const rawDeals = (Array.isArray(rel.deals) ? rel.deals : []) as Array<Record<string, unknown>>;
  const dealRow = input.object_slug === 'deal' ? rec : (rawDeals[0] ?? null);
  const companyRow =
    input.object_slug === 'company'
      ? rec
      : rel.company && typeof rel.company === 'object'
        ? (rel.company as Record<string, unknown>)
        : null;
  const rawActivities = (Array.isArray(masked360.activities) ? masked360.activities : []) as Array<Record<string, unknown>>;
  const generated = await generateMeetingPrepBrief(cfg.ai, {
    meeting: { title },
    deal: dealRow
      ? {
          id: String(dealRow.id ?? input.record_id),
          title: String(dealRow.title ?? title),
          stage_slug: typeof dealRow.stage_slug === 'string' ? dealRow.stage_slug : null,
          status: typeof dealRow.status === 'string' ? dealRow.status : null,
          amount_cents:
            typeof dealRow.amount_cents === 'number' || typeof dealRow.amount_cents === 'string'
              ? dealRow.amount_cents
              : null,
          currency: typeof dealRow.currency === 'string' ? dealRow.currency : null,
          close_date: typeof dealRow.close_date === 'string' ? dealRow.close_date : null,
        }
      : null,
    company: companyRow
      ? {
          id: String(companyRow.id ?? input.record_id),
          name: String(companyRow.name ?? title),
          domain_norm: typeof companyRow.domain_norm === 'string' ? companyRow.domain_norm : null,
          industry: typeof companyRow.industry === 'string' ? companyRow.industry : null,
          lifecycle_stage: typeof companyRow.lifecycle_stage === 'string' ? companyRow.lifecycle_stage : null,
          arr_cents:
            typeof companyRow.arr_cents === 'number' || typeof companyRow.arr_cents === 'string'
              ? companyRow.arr_cents
              : null,
        }
      : null,
    attendees: relatedPeople.map((p) => ({
      id: typeof p.id === 'string' ? p.id : null,
      first_name: typeof p.first_name === 'string' ? p.first_name : null,
      last_name: typeof p.last_name === 'string' ? p.last_name : null,
      email: typeof p.primary_email_norm === 'string' ? p.primary_email_norm : null,
      title: typeof p.title === 'string' ? p.title : null,
      relationship_score: typeof p.relationship_score === 'number' ? p.relationship_score : null,
    })),
    recentActivities: rawActivities.slice(0, 12).map((a) => ({
      id: typeof a.id === 'string' ? a.id : null,
      kind: String(a.kind ?? 'activity'),
      summary: String(a.summary ?? ''),
      body_text: typeof a.body_text === 'string' ? a.body_text : null,
      occurred_at: String(a.occurred_at ?? new Date().toISOString()),
    })),
    knowledge: (kbPacket?.sources ?? []).map((s) => ({
      id: s.ref,
      title: s.title,
      excerpt: s.excerpt,
      kind: s.ref.startsWith('skills/') ? 'skill' : 'knowledge',
      status: 'active',
      href: null,
    })),
    priorCorrections,
  });
  let enrichedBriefMarkdown = generated.brief_markdown;
  const enrichedTalkingPoints = [...generated.talking_points];
  const enrichedRiskFlags = [...(generated.risk_flags as unknown as Array<Record<string, unknown>>)];
  if (callPrepBehavior) {
    const behaviorLines: string[] = ['', '### Website Behavior & Attribution (Call Prep)'];
    if (callPrepBehavior.gtmTier || callPrepBehavior.latestScore !== null) {
      const tierText = callPrepBehavior.gtmTier ? callPrepBehavior.gtmTier.replace('_', ' ').toUpperCase() : 'Scored';
      behaviorLines.push(
        `- **Qualification:** ${tierText}${callPrepBehavior.latestScore !== null ? ` (${callPrepBehavior.latestScore}/100)` : ''}`,
      );
    }
    if (callPrepBehavior.selfReportedSource) {
      behaviorLines.push(`- **Self-Reported Source:** ${callPrepBehavior.selfReportedSource}`);
    }
    if (callPrepBehavior.viewedPaths.length > 0) {
      behaviorLines.push(`- **Viewed Pages:** ${callPrepBehavior.viewedPaths.join(', ')}`);
    }
    if (callPrepBehavior.skippedPaths.length > 0) {
      behaviorLines.push(`- **Skipped Key Pages:** ${callPrepBehavior.skippedPaths.join(', ')}`);
      enrichedTalkingPoints.unshift(
        `Proactively cover unvisited buyer pages (${callPrepBehavior.skippedPaths.slice(0, 3).join(', ')}) during the call.`,
      );
    }
    if (callPrepBehavior.stuckSignal) {
      behaviorLines.push(`- **Friction / Stuck Signal:** ${callPrepBehavior.stuckSignal}`);
      enrichedRiskFlags.unshift({
        code: 'web_friction_stuck',
        label: callPrepBehavior.stuckSignal,
        severity: 'medium',
      });
    }
    enrichedBriefMarkdown = `${generated.brief_markdown}\n${behaviorLines.join('\n')}`;
  }

  const saved = await v23.upsertMeetingPrep(ctx, {
    booking_id: input.booking_id ?? null,
    object_slug: input.object_slug,
    record_id: input.record_id,
    title: generated.title,
    brief_markdown: enrichedBriefMarkdown,
    attendees: generated.attendees as unknown as Array<Record<string, unknown>>,
    talking_points: enrichedTalkingPoints,
    risk_flags: enrichedRiskFlags,
    kb_sources: generated.kb_sources as unknown as Array<Record<string, unknown>>,
    generated_by: generated.ai_meta.provider,
  });
  return {
    prep: {
      ...saved,
      sources: saved.kb_sources_json,
    },
    ai_meta: generated.ai_meta,
  };
}
