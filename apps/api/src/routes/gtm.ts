import {
  applyReadFieldMask,
  assertFieldWriteAllowed,
  assertObjectAccess,
  cdpCohortSyncRequestSchema,
  dealOutcomeReturnStrokeSchema,
  type EffectiveRolePolicy,
  filterAndMaskRevenueReport,
  getObjectRule,
  gtmCaptureRequestSchema,
  type GtmConfigBundle,
  gtmConfigBundleSchema,
  gtmScoringPolicySchema,
  inboundLeadRouteRequestSchema,
  matchesRowScope,
  RbacDeniedError,
} from '@archwayai/crm-contracts';
import {
  type ActorContext,
  type CaptureMode,
  CrmDomainError,
  currentFiscalQuarter,
  type ExclusionCategory,
  type ExclusionSourceKind,
  extractPersonEmailIdentities,
  findSuppressedEmailsTx,
  findSuppressedPersonIdsTx,
  forecastOutcome,
  withOrgRead,
} from '@archwayai/crm-db';
import { listCadenceRuns } from '@archwayai/crm-workers';
import type { ApiApp, CrmAppContext } from '../app-context.js';
import { buildGtmCommandSweepSummary, summarizeCadenceRunHealth } from '../cadence-rotation.js';
import { diffGtmConfigBundles, hashGtmConfigBundle } from '../gtm-config-bundle.js';
import {
  buildMultiThreadProposal,
  computeBuyingCommitteeThreadingGaps,
  synthesizeGtmDreamingProposal,
} from '../gtm-dreaming.js';
import { buildAccountGtmJourney, hasGtmOrigin } from '../gtm-journey.js';
import {
  computeGtmRouterDecision,
  computeOriginBucketAnalytics,
  computeTimeInMotionDays,
  findDuplicateCaptureSubmission,
  GTM_ORIGIN_BUCKET_CATALOG,
  isConsumerEmailDomain,
  mergeImmutableOriginBucket,
  normalizeOriginBucket,
} from '../gtm-router.js';
import { notifyAssignment, notifyLead } from '../lead-events.js';
import {
  buildRevivalCheckinProposal,
  buildZeroPiiEvidenceDrop,
  computeClosedLostRevivalRadar,
} from '../revival-and-evidence.js';
import {
  formatCapturePolicyForUi,
  loadOrgRenewalRadar,
  restoreExcludedActivityForActor,
  updateRecordLocked,
} from '../services/workspace-helpers.js';

export function registerGtmRoutes(app: ApiApp, appCtx: CrmAppContext): void {
  const {
    cfg,
    events,
    mcpRuntime,
    phase2,
    pipelinesRepo,
    resolveActorPolicy,
    revenue,
    v17,
    v20,
    v23,
    wave6,
    workerDeps,
    workspace,
  } = appCtx;

  const exportLiveGtmBundle = async (actor: ActorContext): Promise<GtmConfigBundle> => {
    const [branding, scoring, pipelines, sequences, playbooks, vfsEntries] = await Promise.all([
      phase2.getPortalBranding(actor.orgId),
      phase2.getGtmScoringPolicy(actor.orgId),
      pipelinesRepo.listPipelines(actor, { includeArchived: false }).catch(() => []),
      v20.listSequenceTemplates(actor).catch(() => []),
      v17.listPlaybookRules(actor).catch(() => []),
      v23.listFilesystemEntries(actor, { scope: 'workspace' }).catch(() => []),
    ]);
    const knowledgeFiles: NonNullable<GtmConfigBundle['knowledge_files']> = [];
    for (const entry of vfsEntries.slice(0, 40)) {
      const full = await v23.readFilesystemFile(actor, entry.path).catch(() => null);
      if (full?.content_markdown) {
        knowledgeFiles.push({
          path: full.path,
          title: full.title || full.path,
          ...(full.tldr ? { tldr: full.tldr } : {}),
          content_markdown: full.content_markdown,
        });
      }
    }
    return {
      schema: 'archway.gtm.bundle.v1',
      exported_at: new Date().toISOString(),
      portal_branding: branding,
      gtm_scoring_rules: scoring,
      pipelines: pipelines.map((p) => ({
        slug: p.slug,
        name: p.name,
        ...(p.description ? { description: p.description } : {}),
        ...(p.currency ? { currency: p.currency } : {}),
        display_order: p.display_order,
        is_default: p.is_default,
        stages: p.stages.map((s) => ({
          slug: s.slug,
          name: s.name,
          position: s.position,
          probability_bps: s.probability_bps,
          stage_category: s.stage_category,
          ...(s.rotting_days != null ? { rotting_days: s.rotting_days } : {}),
          stage_gate: s.stage_gate_json,
        })),
      })),
      sequence_templates: sequences.map((seq) => ({
        slug: seq.slug,
        name: seq.name,
        ...(seq.description ? { description: seq.description } : {}),
        status: seq.status,
        steps_json: seq.steps_json.map((st) => ({
          delay_days: Number(st.delay_days ?? 0),
          subject: String(st.subject ?? ''),
          body_template: String(st.body_template ?? ''),
        })),
      })),
      playbook_rules: playbooks.map((r) => ({
        slug: r.slug,
        name: r.name,
        trigger_event: r.trigger_event,
        object_slug: r.object_slug,
        enabled: r.enabled,
        filter_json: (r.filter_json as NonNullable<GtmConfigBundle['playbook_rules']>[number]['filter_json']) ?? null,
        actions_json: r.actions_json as NonNullable<GtmConfigBundle['playbook_rules']>[number]['actions_json'],
      })),
      knowledge_files: knowledgeFiles,
    };
  };

  const loadJourneyRecords = async (actor: ActorContext, policy: EffectiveRolePolicy, slug: string, id: string) => {
    const read = async (object: string, recordId: string) => {
      assertObjectAccess(policy, object, 'read');
      const { record } = await cfg.repo.getRecord(actor, object, recordId);
      if (!matchesRowScope(record, policy, object, actor.actorId, actor.teamIds)) {
        throw new CrmDomainError(403, 'RBAC_ROW_FORBIDDEN', `Role policy restricts access to '${object}' record '${recordId}'`);
      }
      return record;
    };
    const raw = await read(slug, id);
    const record = applyReadFieldMask(raw, policy, slug);
    const [relatedCompany, relatedPerson] = await Promise.all([
      slug !== 'company' && record.company_id ? read('company', String(record.company_id)) : null,
      slug === 'deal' && record.primary_person_id ? read('person', String(record.primary_person_id)) : null,
    ]);
    return {
      record,
      originalFields: raw.custom_fields,
      relatedCompany: relatedCompany && applyReadFieldMask(relatedCompany, policy, 'company'),
      relatedPerson: relatedPerson && applyReadFieldMask(relatedPerson, policy, 'person'),
    };
  };

  app.post('/v1/routing/inbound', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot route leads');
    const parsed = inboundLeadRouteRequestSchema.parse(await c.req.json());
    const routed = await cfg.repo.routeInboundLead(actor, parsed);
    const notificationStatus = await notifyAssignment(events, actor.orgId, routed, parsed.source);
    return c.json({ ok: true, ...routed, notification_status: notificationStatus }, 201);
  });

  app.post('/v1/cdp/cohort-sync', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot sync cohorts');
    const parsed = cdpCohortSyncRequestSchema.parse(await c.req.json());
    const result = await cfg.repo.syncCdpCohort(actor, parsed);
    return c.json({ ok: true, ...result });
  });

  app.get('/v1/workspace/gtm-scoring', async (c) => {
    const actor = c.get('actor');
    const policy = await phase2.getGtmScoringPolicy(actor.orgId);
    return c.json({ ok: true, policy });
  });

  app.put('/v1/workspace/gtm-scoring', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only workspace admins can update GTM ICP scoring rules');
    }
    const parsed = gtmScoringPolicySchema.parse(await c.req.json());
    const policy = await phase2.upsertGtmScoringPolicy(actor, parsed);
    return c.json({ ok: true, policy });
  });

  app.get('/v1/gtm/config/export', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only workspace admins can export GTM config bundles');
    }
    const bundle = await exportLiveGtmBundle(actor);
    return c.json({
      ok: true,
      content_sha256: hashGtmConfigBundle(bundle),
      bundle,
    });
  });

  app.post('/v1/gtm/config/diff', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only workspace admins can diff GTM config bundles');
    }
    const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const incoming = gtmConfigBundleSchema.parse(raw.bundle ?? raw);
    const current = await exportLiveGtmBundle(actor);
    const diff = diffGtmConfigBundles(current, incoming);
    return c.json({ ok: true, diff });
  });

  app.post('/v1/gtm/config/apply', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only workspace admins can apply GTM config bundles');
    }
    const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const incoming = gtmConfigBundleSchema.parse(raw.bundle ?? raw);
    const before = await exportLiveGtmBundle(actor);
    const diff = diffGtmConfigBundles(before, incoming);

    const applied = {
      portal_branding: false,
      gtm_scoring_rules: false,
      pipelines_created: 0,
      sequences_upserted: 0,
      playbooks_upserted: 0,
      knowledge_upserted: 0,
    };

    if (incoming.portal_branding) {
      await phase2.upsertPortalBranding(actor, incoming.portal_branding);
      applied.portal_branding = true;
    }
    if (incoming.gtm_scoring_rules) {
      await phase2.upsertGtmScoringPolicy(actor, incoming.gtm_scoring_rules);
      applied.gtm_scoring_rules = true;
    }
    if (incoming.pipelines && incoming.pipelines.length > 0) {
      const existing = await pipelinesRepo.listPipelines(actor, { includeArchived: false });
      const existingSlugs = new Set(existing.map((p) => p.slug));
      for (const p of incoming.pipelines) {
        if (!existingSlugs.has(p.slug)) {
          await pipelinesRepo.createPipeline(actor, {
            slug: p.slug,
            name: p.name,
            description: p.description ?? undefined,
            currency: p.currency ?? 'USD',
            is_default: p.is_default,
            stages: p.stages.map((s) => ({
              slug: s.slug,
              name: s.name,
              position: s.position,
              probability_bps: s.probability_bps,
              stage_category: s.stage_category,
              rotting_days: s.rotting_days,
              stage_gate: s.stage_gate,
            })),
          });
          applied.pipelines_created += 1;
        }
      }
    }
    if (incoming.sequence_templates && incoming.sequence_templates.length > 0) {
      for (const seq of incoming.sequence_templates) {
        await v20.upsertSequenceTemplate(actor, {
          slug: seq.slug,
          name: seq.name,
          description: seq.description ?? null,
          status: seq.status,
          steps: seq.steps_json,
        });
        applied.sequences_upserted += 1;
      }
    }
    if (incoming.playbook_rules && incoming.playbook_rules.length > 0) {
      for (const rule of incoming.playbook_rules) {
        await v17.upsertPlaybookRule(actor, rule);
        applied.playbooks_upserted += 1;
      }
    }
    if (incoming.knowledge_files && incoming.knowledge_files.length > 0) {
      for (const doc of incoming.knowledge_files) {
        await v23.putFilesystemFile(actor, {
          path: doc.path,
          title: doc.title,
          tldr: doc.tldr,
          content_markdown: doc.content_markdown,
        });
        applied.knowledge_upserted += 1;
      }
    }

    return c.json({
      ok: true,
      content_sha256: diff.content_sha256,
      applied,
      diff,
    });
  });

  app.post('/v1/gtm/capture', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot capture GTM router leads');
    }
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = gtmCaptureRequestSchema.parse(rawBody);
    if (!parsed.person && !parsed.company) {
      throw new CrmDomainError(422, 'INVALID_CAPTURE', 'GTM capture payload must include at least a person or company');
    }
    const submissionId =
      (parsed.submission_id?.trim() ? parsed.submission_id.trim() : undefined) ||
      c.req.header('idempotency-key')?.trim() ||
      undefined;

    const nowIso = new Date().toISOString();
    const scoringPolicy = await phase2.getGtmScoringPolicy(actor.orgId).catch(() => null);

    const incomingConsent: 'granted' | 'withdrawn' | undefined =
      parsed.person?.consent_state === 'withdrawn'
        ? 'withdrawn'
        : parsed.person?.consent_state === 'granted'
          ? 'granted'
          : undefined;

    const resolveStickyConsent = (
      storedConsent: unknown,
    ): 'granted' | 'withdrawn' | 'unknown' => {
      const existing =
        storedConsent === 'withdrawn' || storedConsent === 'granted' || storedConsent === 'unknown'
          ? storedConsent
          : 'unknown';
      if (existing === 'withdrawn' || incomingConsent === 'withdrawn') return 'withdrawn';
      if (incomingConsent === 'granted') return 'granted';
      return existing;
    };

    // Pre-check person-level submission idempotency before creating any company without a business domain,
    // so retries with consumer domains or missing domains never spawn duplicate company records.
    // Never short-circuit when the incoming payload withdraws consent on a non-withdrawn contact.
    if (submissionId && parsed.person?.email) {
      const preEmail = parsed.person.email.trim().toLowerCase();
      const preLookup = await cfg.repo
        .queryRecords(actor, 'person', {
          filter: { op: 'eq', field: 'primary_email_norm', value: preEmail },
          limit: 1,
        })
        .catch(() => ({ rows: [] as Record<string, unknown>[] }));
      const existingPrePerson = preLookup.rows[0];
      const existingPreCf = (existingPrePerson?.custom_fields as Record<string, unknown> | undefined) ?? {};
      let preDurablySuppressed = false;
      if (existingPrePerson) {
        const preEmails = [
          preEmail,
          ...extractPersonEmailIdentities(existingPrePerson).allEmails,
        ];
        preDurablySuppressed = await withOrgRead(cfg.repo.pool, actor.orgId, async (client) => {
          const supEmails = await findSuppressedEmailsTx(client, preEmails);
          if (supEmails.size > 0) return true;
          const supIds = await findSuppressedPersonIdsTx(client, [String(existingPrePerson.id)]);
          return supIds.has(String(existingPrePerson.id));
        });
      }
      const needsConsentWithdrawal =
        (incomingConsent === 'withdrawn' || preDurablySuppressed) &&
        existingPrePerson?.consent_state !== 'withdrawn';
      if (existingPrePerson && !needsConsentWithdrawal && findDuplicateCaptureSubmission(existingPreCf, submissionId)) {
        const lockedOrigin = normalizeOriginBucket(existingPreCf.origin_bucket, parsed.origin_bucket);
        const laneRaw = typeof existingPreCf.gtm_motion_lane === 'string' ? existingPreCf.gtm_motion_lane.toUpperCase() : 'LOW';
        const lane = laneRaw === 'HIGH' ? 'HIGH' : laneRaw === 'MID' ? 'MID' : 'LOW';
        const existingConsent = preDurablySuppressed
          ? 'withdrawn'
          : String(existingPrePerson.consent_state ?? 'unknown');
        return c.json(
          {
            ok: true,
            deduplicated: true,
            submission_id: submissionId,
            person: existingPrePerson,
            company: null,
            origin_bucket: lockedOrigin,
            origin_locked: true,
            origin_captured_at:
              typeof existingPreCf.origin_captured_at === 'string' ? existingPreCf.origin_captured_at : nowIso,
            capture_event_count:
              typeof existingPreCf.capture_event_count === 'number' ? existingPreCf.capture_event_count : 1,
            distinct_bucket_count:
              typeof existingPreCf.distinct_bucket_count === 'number' ? existingPreCf.distinct_bucket_count : 1,
            router: {
              motion_lane: lane,
              total_score: typeof existingPreCf.gtm_score === 'number' ? existingPreCf.gtm_score : 0,
              promoted: Boolean(existingPreCf.gtm_promoted),
            },
            consent_state: existingConsent,
            suppressed_contacts: existingConsent === 'withdrawn' ? 1 : 0,
            proposal_queued: false,
            notification_status: 'skipped',
          },
          200,
        );
      }
    }

    let companyRecord: Record<string, unknown> | null = null;
    let personRecord: Record<string, unknown> | null = null;
    let mergedOrigin!: ReturnType<typeof mergeImmutableOriginBucket>;
    let decision!: ReturnType<typeof computeGtmRouterDecision>;
    let deduplicated = false;

    const buildRoutedCustomFields = (
      existingCfRaw: Record<string, unknown> | undefined,
      context: {
        email?: string | null;
        title?: string | null;
        industry?: string | null;
        companyName?: string | null;
        firstName?: string | null;
        extraFields?: Record<string, unknown>;
      },
    ): Record<string, unknown> => {
      const existingCf = existingCfRaw ?? {};
      if (findDuplicateCaptureSubmission(existingCf, submissionId)) {
        deduplicated = true;
        return existingCf;
      }
      const priorScore = typeof existingCf.gtm_score === 'number' ? existingCf.gtm_score : null;
      const merged = mergeImmutableOriginBucket(existingCf, parsed.origin_bucket, {
        eventType: parsed.event_type,
        sourceUrl: parsed.source_url,
        submissionId,
        nowIso,
        extraFields: context.extraFields,
      });
      const routed = computeGtmRouterDecision({
        originBucket: merged.origin_bucket,
        latestBucket: parsed.origin_bucket,
        email: context.email ?? null,
        title: context.title ?? null,
        industry: context.industry ?? null,
        companyName: context.companyName ?? null,
        firstName: context.firstName ?? null,
        estimatedBudgetCents: parsed.estimated_budget_cents ?? null,
        capturedAt: nowIso,
        priorTouch: merged.prior_touch,
        previousMotionLane: merged.previous_motion_lane,
        priorScore,
        note: parsed.note ?? null,
        scoringRules: scoringPolicy,
      });
      const historyArr = Array.isArray(merged.custom_fields.capture_history)
        ? [...(merged.custom_fields.capture_history as Array<Record<string, unknown>>)]
        : [];
      if (historyArr.length > 0) {
        historyArr[historyArr.length - 1] = {
          ...historyArr[historyArr.length - 1],
          signal_score: routed.total_score,
        };
      }
      mergedOrigin = merged;
      decision = routed;
      return {
        ...merged.custom_fields,
        capture_history: historyArr,
        gtm_score: routed.total_score,
        gtm_fit_score: routed.fit_score,
        gtm_intent_score: routed.intent_score,
        gtm_motion_lane: routed.motion_lane,
        ...(routed.previous_motion_lane ? { gtm_previous_motion_lane: routed.previous_motion_lane } : {}),
        gtm_promoted: Boolean(existingCf.gtm_promoted) || routed.promoted,
        gtm_tier: routed.motion_lane === 'HIGH' ? 'tier_1' : routed.motion_lane === 'MID' ? 'tier_2' : 'tier_3',
      };
    };

    const upsertLockedWithRetry = async (
      objectSlug: 'company' | 'person',
      uniqueField: string,
      value: string,
      data: Record<string, unknown>,
      revise: (stored: Record<string, unknown>, patch: Record<string, unknown>) => Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const run = () => cfg.repo.upsertByUniqueField(actor, objectSlug, uniqueField, value, data, revise);
      const { record } = await run().catch((err: { code?: string }) => {
        if (err.code !== '23505') throw err;
        return run();
      });
      return record;
    };

    if (parsed.company) {
      const domain = parsed.company.domain
        ?.trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/^www\./, '')
        .split('/')[0];
      const companyExtraFields: Record<string, unknown> = {
        ...(parsed.company.linkedin_url ? { linkedin_url: parsed.company.linkedin_url } : {}),
        ...(parsed.heard_about_us?.trim() && !parsed.person ? { heard_about_us: parsed.heard_about_us.trim() } : {}),
        ...(parsed.source_url ? { source_url: parsed.source_url } : {}),
      };
      const buildCompanyCf = (existingCf: Record<string, unknown> | undefined) => {
        if (!parsed.person) {
          return buildRoutedCustomFields(existingCf, {
            industry: parsed.company!.industry ?? null,
            companyName: parsed.company!.name,
            extraFields: companyExtraFields,
          });
        }
        const safeExisting = existingCf ?? {};
        if (findDuplicateCaptureSubmission(safeExisting, submissionId)) {
          return safeExisting;
        }
        return mergeImmutableOriginBucket(safeExisting, parsed.origin_bucket, {
          eventType: parsed.event_type,
          sourceUrl: parsed.source_url,
          submissionId,
          nowIso,
          extraFields: companyExtraFields,
        }).custom_fields;
      };
      const companyFields: Record<string, unknown> = {
        name: parsed.company.name,
        ...(parsed.company.industry ? { industry: parsed.company.industry } : {}),
        custom_fields: buildCompanyCf(undefined),
      };
      if (domain && domain.includes('.') && !isConsumerEmailDomain(domain)) {
        companyRecord = await upsertLockedWithRetry(
          'company',
          'domain_norm',
          domain,
          { ...companyFields, domain },
          (stored, patch) => ({
            ...patch,
            custom_fields: buildCompanyCf(stored.custom_fields as Record<string, unknown> | undefined),
          }),
        );
      } else {
        companyRecord = await cfg.repo.createRecord(actor, 'company', companyFields);
      }
    }

    if (parsed.person) {
      const fullName = parsed.person.full_name?.trim() ?? '';
      const nameParts = fullName ? fullName.split(/\s+/) : [];
      const firstName = parsed.person.first_name?.trim() || nameParts[0] || 'Contact';
      const lastName = parsed.person.last_name?.trim() || nameParts.slice(1).join(' ') || '';
      const email = parsed.person.email?.trim().toLowerCase();
      const personExtraFields: Record<string, unknown> = {
        ...(parsed.person.linkedin_url ? { linkedin_url: parsed.person.linkedin_url } : {}),
        ...(parsed.heard_about_us?.trim() ? { heard_about_us: parsed.heard_about_us.trim() } : {}),
        ...(parsed.source_url ? { source_url: parsed.source_url } : {}),
      };
      const buildPersonCf = (stored: Record<string, unknown> | null) =>
        buildRoutedCustomFields((stored?.custom_fields as Record<string, unknown> | undefined) ?? undefined, {
          email:
            parsed.person?.email ??
            (stored?.primary_email_norm
              ? String(stored.primary_email_norm)
              : stored?.primary_email
                ? String(stored.primary_email)
                : null),
          title: parsed.person?.title ?? (stored?.title ? String(stored.title) : null),
          industry: parsed.company?.industry ?? (companyRecord?.industry ? String(companyRecord.industry) : null),
          companyName: parsed.company?.name ?? (companyRecord?.name ? String(companyRecord.name) : null),
          firstName: parsed.person?.first_name ?? (stored?.first_name ? String(stored.first_name) : firstName),
          extraFields: personExtraFields,
        });
      const baseFields: Record<string, unknown> = {
        first_name: firstName,
        last_name: lastName,
        ...(parsed.person.title ? { title: parsed.person.title } : {}),
        ...(companyRecord?.id ? { company_id: String(companyRecord.id) } : {}),
        ...(incomingConsent ? { consent_state: incomingConsent } : {}),
        custom_fields: buildPersonCf(null),
      };
      if (email) {
        personRecord = await upsertLockedWithRetry(
          'person',
          'primary_email_norm',
          email,
          { ...baseFields, primary_email: email },
          (stored, patch) => ({
            ...patch,
            consent_state: resolveStickyConsent(stored.consent_state),
            custom_fields: buildPersonCf(stored),
          }),
        );
      } else {
        personRecord = await cfg.repo.createRecord(actor, 'person', baseFields);
      }
    }

    const primaryRecord = personRecord ?? companyRecord;
    const primarySlug = personRecord ? 'person' : 'company';
    const primaryId = String(primaryRecord!.id);
    const captureCandidateEmails = [
      ...(parsed.person?.email ? [parsed.person.email] : []),
      ...(personRecord ? extractPersonEmailIdentities(personRecord).allEmails : []),
    ];
    let durablySuppressed = false;
    if (captureCandidateEmails.length > 0 || personRecord?.id) {
      durablySuppressed = await withOrgRead(cfg.repo.pool, actor.orgId, async (client) => {
        if (captureCandidateEmails.length > 0) {
          const sup = await findSuppressedEmailsTx(client, captureCandidateEmails);
          if (sup.size > 0) return true;
        }
        if (personRecord?.id) {
          const supIds = await findSuppressedPersonIdsTx(client, [String(personRecord.id)]);
          if (supIds.has(String(personRecord.id))) return true;
        }
        return false;
      });
    }
    const effectivePersonConsent = personRecord
      ? durablySuppressed
        ? 'withdrawn'
        : String(personRecord.consent_state ?? 'unknown')
      : durablySuppressed
        ? 'withdrawn'
        : null;
    const isConsentWithdrawn = effectivePersonConsent === 'withdrawn' || durablySuppressed;
    const suppressedContacts = isConsentWithdrawn ? 1 : 0;

    if (deduplicated) {
      const existingCf = (primaryRecord!.custom_fields as Record<string, unknown> | undefined) ?? {};
      const lockedOrigin = normalizeOriginBucket(existingCf.origin_bucket, parsed.origin_bucket);
      const laneRaw = typeof existingCf.gtm_motion_lane === 'string' ? existingCf.gtm_motion_lane.toUpperCase() : 'LOW';
      const lane = laneRaw === 'HIGH' ? 'HIGH' : laneRaw === 'MID' ? 'MID' : 'LOW';
      return c.json(
        {
          ok: true,
          deduplicated: true,
          submission_id: submissionId ?? null,
          person: personRecord,
          company: companyRecord,
          origin_bucket: lockedOrigin,
          origin_locked: true,
          origin_captured_at:
            typeof existingCf.origin_captured_at === 'string' ? existingCf.origin_captured_at : nowIso,
          capture_event_count:
            typeof existingCf.capture_event_count === 'number' ? existingCf.capture_event_count : 1,
          distinct_bucket_count:
            typeof existingCf.distinct_bucket_count === 'number' ? existingCf.distinct_bucket_count : 1,
          router: {
            motion_lane: lane,
            total_score: typeof existingCf.gtm_score === 'number' ? existingCf.gtm_score : 0,
            promoted: Boolean(existingCf.gtm_promoted),
          },
          consent_state: effectivePersonConsent,
          suppressed_contacts: suppressedContacts,
          proposal_queued: false,
          notification_status: 'skipped',
        },
        200,
      );
    }

    await cfg.repo
      .createActivity(actor, {
        object_slug: primarySlug,
        record_id: primaryId,
        kind: 'note',
        summary: `GTM Router (${decision.motion_lane} lane · ${decision.total_score}/100 · origin=${mergedOrigin.origin_bucket}${decision.promoted ? ' · PROMOTED' : ''}${isConsentWithdrawn ? ' · OPT-OUT SUPPRESSED' : ''})`,
        body_text: [
          `Latest capture bucket: ${parsed.origin_bucket} (${parsed.event_type})`,
          `Immutable origin bucket: ${mergedOrigin.origin_bucket}`,
          `Signals: ${decision.reasons.join(' · ')}`,
          ...(isConsentWithdrawn ? ['Consent state: withdrawn (outbound outreach and auto-enrichment suppressed)'] : []),
          ...(parsed.note?.trim() ? [`Note: ${parsed.note.trim()}`] : []),
          ...(parsed.source_url ? [`Source: ${parsed.source_url}`] : []),
        ].join('\n'),
      })
      .catch(() => null);

    let proposalQueued = false;
    if (decision.motion_lane === 'HIGH' && !isConsentWithdrawn) {
      const existingPending = await wave6.listAgentProposals(actor, { status: 'pending', limit: 50 }).catch(() => []);
      const alreadyPending = existingPending.some(
        (p) => String(p.record_id) === primaryId && String(p.intent) === 'gtm_router_high_lane',
      );
      if (!alreadyPending) {
        const createdProposal = await wave6
          .createAgentProposal(actor, {
            kind: 'reply_response',
            intent: 'gtm_router_high_lane',
            confidenceBps: Math.min(9600, Math.max(7200, decision.total_score * 96)),
            risk: 'low',
            status: 'pending',
            objectSlug: primarySlug,
            recordId: primaryId,
            personId: personRecord?.id ? String(personRecord.id) : undefined,
            headline: decision.promoted
              ? `Promoted to HIGH lane (${decision.total_score}/100): ${parsed.company?.name ?? parsed.person?.full_name ?? parsed.person?.email ?? 'Lead'}`
              : `HIGH lane manual touch (${decision.total_score}/100): ${parsed.company?.name ?? parsed.person?.full_name ?? parsed.person?.email ?? 'Lead'}`,
            rationale: `${decision.reasons.join(' · ')}. Origin bucket locked as ${mergedOrigin.origin_bucket}.`,
            draftReplySubject: decision.draft_subject,
            draftReplyText: decision.draft_reply_text,
            payload: {
              origin_bucket: mergedOrigin.origin_bucket,
              latest_bucket: parsed.origin_bucket,
              motion_lane: decision.motion_lane,
              promoted: decision.promoted,
              score: decision.total_score,
            },
          })
          .catch(() => null);
        proposalQueued = Boolean(createdProposal);
      }

      let notificationStatus: 'dispatched' | 'skipped' | 'failed' = 'skipped';
      if (scoringPolicy?.speed_to_lead_webhooks !== false) {
        notificationStatus = await notifyLead(events, actor.orgId, 'crm_lead_scored_v1', {
          simulated: false,
          origin_bucket: mergedOrigin.origin_bucket,
          latest_bucket: parsed.origin_bucket,
          motion_lane: decision.motion_lane,
          promoted: decision.promoted,
          score: decision.total_score,
          person_id: personRecord?.id ?? null,
          company_id: companyRecord?.id ?? null,
          message: decision.slack_alert_text,
          occurred_at: nowIso,
        });
      }

      return c.json(
        {
          ok: true,
          deduplicated: false,
          submission_id: submissionId ?? null,
          person: personRecord,
          company: companyRecord,
          origin_bucket: mergedOrigin.origin_bucket,
          origin_locked: mergedOrigin.origin_locked,
          origin_captured_at: mergedOrigin.origin_captured_at,
          capture_event_count: mergedOrigin.capture_event_count,
          distinct_bucket_count: mergedOrigin.distinct_bucket_count,
          router: decision,
          consent_state: effectivePersonConsent,
          suppressed_contacts: suppressedContacts,
          proposal_queued: proposalQueued,
          notification_status: notificationStatus,
        },
        201,
      );
    }

    return c.json(
      {
        ok: true,
        deduplicated: false,
        submission_id: submissionId ?? null,
        person: personRecord,
        company: companyRecord,
        origin_bucket: mergedOrigin.origin_bucket,
        origin_locked: mergedOrigin.origin_locked,
        origin_captured_at: mergedOrigin.origin_captured_at,
        capture_event_count: mergedOrigin.capture_event_count,
        distinct_bucket_count: mergedOrigin.distinct_bucket_count,
        router: decision,
        consent_state: effectivePersonConsent,
        suppressed_contacts: suppressedContacts,
        proposal_queued: proposalQueued,
        notification_status: 'skipped',
      },
      201,
    );
  });

  app.post('/v1/deals/:id/outcome', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot record deal outcomes');
    }
    const dealId = c.req.param('id');
    const parsed = dealOutcomeReturnStrokeSchema.parse(await c.req.json().catch(() => ({})));
    const { record: existingDeal } = await cfg.repo.getRecord(actor, 'deal', dealId);

    const linkedPerson = existingDeal.primary_person_id
      ? await cfg.repo.getRecord(actor, 'person', String(existingDeal.primary_person_id)).catch(() => null)
      : null;
    const linkedCompany = existingDeal.company_id
      ? await cfg.repo.getRecord(actor, 'company', String(existingDeal.company_id)).catch(() => null)
      : null;

    const dealCf = (existingDeal.custom_fields as Record<string, unknown> | undefined) ?? {};
    const personCf = (linkedPerson?.record?.custom_fields as Record<string, unknown> | undefined) ?? {};
    const companyCf = (linkedCompany?.record?.custom_fields as Record<string, unknown> | undefined) ?? {};

    const lockedOriginRaw =
      (typeof dealCf.origin_bucket === 'string' && dealCf.origin_bucket) ||
      (typeof personCf.origin_bucket === 'string' && personCf.origin_bucket) ||
      (typeof companyCf.origin_bucket === 'string' && companyCf.origin_bucket) ||
      null;
    const resolvedOrigin = lockedOriginRaw
      ? normalizeOriginBucket(lockedOriginRaw)
      : normalizeOriginBucket(parsed.origin_bucket, 'other');

    const firstSeenIso =
      (typeof personCf.first_seen_at === 'string' && personCf.first_seen_at) ||
      (typeof companyCf.first_seen_at === 'string' && companyCf.first_seen_at) ||
      (typeof dealCf.first_seen_at === 'string' && dealCf.first_seen_at) ||
      (linkedPerson?.record?.created_at ? String(linkedPerson.record.created_at) : null) ||
      (existingDeal.created_at ? String(existingDeal.created_at) : null);

    const closedAtIso = parsed.closed_at?.trim() || new Date().toISOString();
    const timeInMotionDays =
      typeof parsed.time_in_motion_days === 'number'
        ? parsed.time_in_motion_days
        : computeTimeInMotionDays(firstSeenIso, closedAtIso);

    const reasonForLoss = parsed.reason_for_loss?.trim() || null;
    const winReason = parsed.win_reason?.trim() || null;
    const competitor = parsed.competitor?.trim() || null;

    const updatedDeal = await updateRecordLocked(appCtx, actor, 'deal', dealId, (storedDeal) => {
      const outcome = forecastOutcome({
        status: String(storedDeal.status),
        forecast_category: String(storedDeal.forecast_category),
      });
      if (outcome !== parsed.deal_outcome) {
        throw new CrmDomainError(409, 'DEAL_OUTCOME_MISMATCH',
          `Move the deal to a ${parsed.deal_outcome} stage before recording this outcome.`);
      }
      const currentDealCf = (storedDeal.custom_fields as Record<string, unknown> | undefined) ?? {};
      const lockedDealOrigin =
        typeof currentDealCf.origin_bucket === 'string' && currentDealCf.origin_bucket.trim()
          ? normalizeOriginBucket(currentDealCf.origin_bucket)
          : resolvedOrigin;
      return {
        custom_fields: {
          ...currentDealCf,
          origin_bucket: lockedDealOrigin,
          origin_captured_at:
            (typeof currentDealCf.origin_captured_at === 'string' && currentDealCf.origin_captured_at) ||
            (typeof personCf.origin_captured_at === 'string' && personCf.origin_captured_at) ||
            firstSeenIso ||
            closedAtIso,
          deal_outcome: parsed.deal_outcome,
          ...(reasonForLoss ? { reason_for_loss: reasonForLoss } : {}),
          ...(winReason ? { win_reason: winReason } : {}),
          ...(competitor ? { competitor } : {}),
          time_in_motion_days: timeInMotionDays,
          outcome_recorded_at: closedAtIso,
          outcome_recorded_by: actor.actorId,
        },
      };
    });

    // Lock origin onto primary person if not yet locked so attribution stays consistent
    if (linkedPerson?.record?.id && !personCf.origin_bucket && resolvedOrigin !== 'other') {
      await updateRecordLocked(appCtx, actor, 'person', String(linkedPerson.record.id), (storedPerson) => {
        const currentPersonCf = (storedPerson.custom_fields as Record<string, unknown> | undefined) ?? {};
        const mergedPerson = mergeImmutableOriginBucket(currentPersonCf, resolvedOrigin, {
          eventType: `deal_${parsed.deal_outcome}`,
          nowIso: closedAtIso,
        });
        return { custom_fields: mergedPerson.custom_fields };
      }).catch(() => null);
    }

    const summaryText =
      parsed.deal_outcome === 'lost'
        ? `Closed-Lost Return Stroke (${resolvedOrigin}, ${timeInMotionDays}d in motion): ${reasonForLoss ?? 'No buyer reason entered'}${competitor ? ` (vs. ${competitor})` : ''}`
        : `Closed-Won Return Stroke (${resolvedOrigin}, ${timeInMotionDays}d in motion): ${winReason ?? 'Deal won'}${competitor ? ` (beat ${competitor})` : ''}`;

    await workspace
      .createAccountMemory(actor, {
        object_slug: 'deal',
        record_id: dealId,
        category: parsed.deal_outcome === 'lost' ? 'objection' : 'commitment',
        summary: summaryText.slice(0, 500),
        details: {
          source: 'gtm_return_stroke',
          deal_outcome: parsed.deal_outcome,
          reason_for_loss: reasonForLoss,
          win_reason: winReason,
          origin_bucket: resolvedOrigin,
          competitor,
          time_in_motion_days: timeInMotionDays,
          recorded_at: closedAtIso,
        },
        confidence_bps: 9800,
      })
      .catch(() => null);

    return c.json({
      ok: true,
      deal_id: dealId,
      return_stroke: {
        deal_outcome: parsed.deal_outcome,
        reason_for_loss: reasonForLoss,
        win_reason: winReason,
        origin_bucket: resolvedOrigin,
        origin_locked: Boolean(lockedOriginRaw),
        competitor,
        time_in_motion_days: timeInMotionDays,
        recorded_at: closedAtIso,
      },
      deal: updatedDeal,
    });
  });

  app.get('/v1/analytics/origin-buckets', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts access to org-wide GTM origin-bucket analytics',
      );
    }
    const source = await phase2.getGtmOriginBucketSourceData(actor);
    const report = computeOriginBucketAnalytics(source);
    return c.json({
      ok: true,
      origin_buckets: report,
      catalog: GTM_ORIGIN_BUCKET_CATALOG,
    });
  });

  app.get('/v1/analytics/revival-radar', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts access to org-wide closed-lost revival radar',
      );
    }
    const source = await phase2.getGtmOriginBucketSourceData(actor);
    const revivalRadar = computeClosedLostRevivalRadar(source);
    return c.json({ ok: true, revival_radar: revivalRadar });
  });

  app.post('/v1/revivals/queue-proposals', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot queue revival check-in proposals');
    }
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts queuing org-wide revival proposals',
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      max_count?: number;
      max_days?: number;
      deal_ids?: string[];
    };
    const maxCount = Math.max(1, Math.min(10, Number(body.max_count ?? 5) || 5));
    const maxDays = Math.max(0, Math.min(365, Number(body.max_days ?? 60) || 60));
    const explicitDealIds = Array.isArray(body.deal_ids)
      ? new Set(body.deal_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))
      : null;

    const [source, existingPending] = await Promise.all([
      phase2.getGtmOriginBucketSourceData(actor),
      wave6.listAgentProposals(actor, { status: 'pending', limit: 100 }).catch(() => []),
    ]);
    const radar = computeClosedLostRevivalRadar(source);
    const queuedKeys = new Set(
      existingPending
        .filter((p) => String(p.intent) === 'closed_lost_revival_checkin')
        .map((p) => `${String(p.object_slug)}:${String(p.record_id)}`),
    );

    const eligible = radar.items
      .filter((item) =>
        explicitDealIds ? explicitDealIds.has(item.deal_id) : item.days_until_revival <= maxDays,
      )
      .slice(0, maxCount);

    let queued = 0;
    let skipped = 0;
    for (const item of eligible) {
      const key = `deal:${item.deal_id}`;
      if (queuedKeys.has(key)) {
        skipped += 1;
        continue;
      }
      const draft = buildRevivalCheckinProposal(item);
      const created = await wave6
        .createAgentProposal(actor, {
          kind: 'reply_response',
          intent: 'closed_lost_revival_checkin',
          confidenceBps: item.timing_confidence === 'high' ? 9200 : 8400,
          risk: 'low',
          status: 'pending',
          objectSlug: 'deal',
          recordId: item.deal_id,
          dealId: item.deal_id,
          personId: item.primary_person_id ?? undefined,
          headline: draft.headline,
          rationale: draft.rationale,
          draftReplySubject: draft.draftSubject,
          draftReplyText: draft.draftReplyText,
          payload: {
            company_id: item.company_id,
            company_name: item.company_name,
            origin_bucket: item.origin_bucket,
            timing_cue: item.timing_cue,
            revival_date: item.revival_date,
            target_event_date: item.target_event_date,
            competitor: item.competitor,
          },
        })
        .catch(() => null);
      if (created) {
        queuedKeys.add(key);
        queued += 1;
      }
    }

    return c.json({ ok: true, queued, skipped, eligible_count: eligible.length });
  });

  app.post('/v1/reports/evidence-drop', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts generating org-wide evidence drops',
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as { quarter?: string };
    const quarter =
      typeof body.quarter === 'string' && /^\d{4}-Q[1-4]$/.test(body.quarter.trim())
        ? body.quarter.trim()
        : currentFiscalQuarter();
    const [originSource, revRaw] = await Promise.all([
      phase2.getGtmOriginBucketSourceData(actor),
      phase2.getRevenueAnalytics(actor).catch(() => null),
    ]);
    const originBuckets = computeOriginBucketAnalytics(originSource);
    const revivalRadar = computeClosedLostRevivalRadar(originSource);
    const revFiltered = revRaw
      ? filterAndMaskRevenueReport(revRaw as unknown as Record<string, unknown>, policy)
      : null;
    const evidenceDrop = buildZeroPiiEvidenceDrop({
      quarter,
      originBuckets,
      revivalRadar,
      measures: ((revFiltered as Record<string, unknown> | null)?.measures as Record<string, unknown> | null) ?? null,
    });
    return c.json({ ok: true, evidence_drop: evidenceDrop });
  });

  app.get('/v1/records/:slug/:id/gtm-journey', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    if (slug !== 'person' && slug !== 'company' && slug !== 'deal') {
      throw new CrmDomainError(422, 'INVALID_OBJECT', 'GTM journey is supported for person, company, and deal records');
    }
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, slug, 'read');
    const [{ record, relatedCompany, relatedPerson }, memories] = await Promise.all([
      loadJourneyRecords(actor, policy, slug, id),
      workspace.listAccountMemories(actor, { objectSlug: slug, recordId: id }).catch(() => []),
    ]);
    const extraMemories = relatedCompany?.id
      ? await workspace.listAccountMemories(actor, { objectSlug: 'company', recordId: String(relatedCompany.id) }).catch(() => [])
      : [];

    const journey = buildAccountGtmJourney({
      objectSlug: slug,
      record,
      relatedCompany,
      relatedPerson,
      memories: [...memories, ...extraMemories],
    });
    return c.json({ ok: true, journey });
  });

  app.post('/v1/records/:slug/:id/promote-lane', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot promote motion lanes');
    }
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    if (slug !== 'person' && slug !== 'company' && slug !== 'deal') {
      throw new CrmDomainError(422, 'INVALID_OBJECT', 'Motion-lane promotion is supported for person, company, and deal records');
    }
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, slug, 'update');
    const assertVisibleOrigin = (object: string) => {
      const hidden = getObjectRule(policy, object).hidden_fields;
      if (['custom_fields', 'origin_bucket', 'origin_captured_at', 'first_seen_at'].some((field) => hidden.includes(field))) {
        throw new RbacDeniedError('RBAC_FIELD_FORBIDDEN', 'Promotion requires access to first-touch attribution.');
      }
    };
    assertVisibleOrigin(slug);
    const body = (await c.req.json().catch(() => ({}))) as {
      target_lane?: string;
      reason?: string;
      queue_today_draft?: boolean;
    };
    const targetRaw = String(body.target_lane ?? 'HIGH').trim().toUpperCase();
    const targetLane: 'HIGH' | 'MID' | 'LOW' =
      targetRaw === 'MID' ? 'MID' : targetRaw === 'LOW' ? 'LOW' : 'HIGH';
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : null;
    const nowIso = new Date().toISOString();

    const { originalFields, ...sources } = await loadJourneyRecords(actor, policy, slug, id);
    const existing = sources.record;
    if (!hasGtmOrigin(existing.custom_fields)) {
      if (sources.relatedPerson) assertVisibleOrigin('person');
      if (sources.relatedCompany && !hasGtmOrigin(sources.relatedPerson?.custom_fields)) assertVisibleOrigin('company');
    }
    const journey = buildAccountGtmJourney({ objectSlug: slug, ...sources });
    const stored = originalFields && typeof originalFields === 'object' && !Array.isArray(originalFields)
      ? originalFields as Record<string, unknown>
      : {};
    const prevLane = journey.motion_lane;
    const rank = { LOW: 1, MID: 2, HIGH: 3 } as const;
    const promoted = rank[targetLane] > rank[prevLane];

    const merged = mergeImmutableOriginBucket(stored, journey.origin_bucket ?? 'other', {
      eventType: `manual_lane_${targetLane.toLowerCase()}`,
      signalScore: targetLane === 'HIGH' ? 90 : targetLane === 'MID' ? 65 : 30,
      nowIso,
      extraFields: {
        gtm_motion_lane: targetLane,
        gtm_previous_motion_lane: prevLane,
        gtm_promoted: Boolean(stored.gtm_promoted) || promoted,
        gtm_tier: targetLane === 'HIGH' ? 'tier_1' : targetLane === 'MID' ? 'tier_2' : 'tier_3',
        gtm_score: Math.max(Number(stored.gtm_score ?? 0) || 0, targetLane === 'HIGH' ? 90 : targetLane === 'MID' ? 65 : 30),
      },
    });

    // Keep an undated first touch undated when the capture helper timestamps the promotion.
    if (journey.origin_bucket) {
      merged.custom_fields.origin_captured_at = journey.origin_captured_at;
      merged.custom_fields.first_seen_at = journey.first_seen_at;
    }
    const changes = Object.entries(merged.custom_fields).filter(([key, value]) => value !== stored[key]);
    assertFieldWriteAllowed({ custom_fields: Object.fromEntries(changes) }, policy, slug);
    const updated = await cfg.repo.updateRecord(actor, slug, id, {
      custom_fields: merged.custom_fields,
    });

    await cfg.repo
      .createActivity(actor, {
        object_slug: slug,
        record_id: id,
        kind: 'note',
        summary: `GTM motion lane set to ${targetLane} (from ${prevLane})${reason ? `: ${reason}` : ''}`,
      })
      .catch(() => null);

    let proposalQueued = false;
    if (targetLane === 'HIGH' && body.queue_today_draft !== false) {
      const label =
        String(
          existing.name ??
            existing.title ??
            ([existing.first_name, existing.last_name].filter(Boolean).join(' ') || existing.primary_email || id),
        );
      const created = await wave6
        .createAgentProposal(actor, {
          kind: 'reply_response',
          intent: 'manual_high_lane_promotion',
          confidenceBps: 9200,
          risk: 'low',
          status: 'pending',
          objectSlug: slug,
          recordId: id,
          ...(slug === 'deal' ? { dealId: id } : {}),
          ...(slug === 'person' ? { personId: id } : {}),
          headline: `HIGH lane manual touch: ${label}`,
          rationale: reason ?? `Manually promoted from ${prevLane} to HIGH lane on Record 360.`,
          draftReplySubject: `Quick follow-up — ${label}`,
          draftReplyText: `Hi there,\n\nWanted to reach out directly with a quick note tailored to ${label}. Happy to share concrete next steps or jump on a 15-minute live walkthrough whenever timing works.\n\nBest,\nYour Archway Team`,
          payload: { previous_lane: prevLane, motion_lane: targetLane, origin_bucket: merged.origin_bucket },
        })
        .catch(() => null);
      proposalQueued = Boolean(created);
    }

    return c.json({
      ok: true,
      object_slug: slug,
      record_id: id,
      previous_lane: prevLane,
      motion_lane: targetLane,
      promoted,
      origin_bucket: merged.origin_bucket,
      proposal_queued: proposalQueued,
      record: applyReadFieldMask(updated, policy, slug),
    });
  });

  app.get('/v1/analytics/threading-gaps', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts access to org-wide buying committee threading analytics',
      );
    }
    const minParam = Number(c.req.query('min_amount_cents'));
    const minAmountCents = Number.isFinite(minParam) && minParam >= 0 ? minParam : 2_500_000;
    const targetCurrency = c.req.query('currency') || undefined;
    const [rows, fxRates] = await Promise.all([
      phase2.getDealThreadingSourceData(actor),
      revenue.listFxRates(actor).catch(() => []),
    ]);
    const threadingGaps = computeBuyingCommitteeThreadingGaps(rows, {
      minAmountCents,
      targetCurrency,
      fxRates: fxRates as Array<{ from_currency: string; to_currency: string; rate_micros: number }>,
    });
    return c.json({ ok: true, threading_gaps: threadingGaps });
  });

  app.post('/v1/analytics/threading-gaps/queue-proposals', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot queue multi-threading proposals');
    }
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts queuing org-wide multi-threading proposals',
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      deal_ids?: string[];
      max_count?: number;
      min_amount_cents?: number;
    };
    const maxCount = Math.max(1, Math.min(10, Number(body.max_count ?? 5) || 5));
    const minAmountCents =
      typeof body.min_amount_cents === 'number' && Number.isFinite(body.min_amount_cents) && body.min_amount_cents >= 0
        ? body.min_amount_cents
        : 2_500_000;
    const explicitDealIds = Array.isArray(body.deal_ids)
      ? new Set(body.deal_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))
      : null;

    const [rows, existingPending, fxRates] = await Promise.all([
      phase2.getDealThreadingSourceData(actor),
      wave6.listAgentProposals(actor, { status: 'pending', limit: 100 }).catch(() => []),
      revenue.listFxRates(actor).catch(() => []),
    ]);
    const report = computeBuyingCommitteeThreadingGaps(rows, {
      minAmountCents,
      fxRates: fxRates as Array<{ from_currency: string; to_currency: string; rate_micros: number }>,
    });
    const queuedKeys = new Set(
      existingPending
        .filter((p) => String(p.intent) === 'buying_committee_multithread')
        .map((p) => `${String(p.object_slug)}:${String(p.record_id)}`),
    );

    const eligible = report.gaps
      .filter((g) => (explicitDealIds ? explicitDealIds.has(g.deal_id) : true))
      .slice(0, maxCount);

    let queued = 0;
    let skipped = 0;
    for (const gap of eligible) {
      const key = `deal:${gap.deal_id}`;
      if (queuedKeys.has(key)) {
        skipped += 1;
        continue;
      }
      const draft = buildMultiThreadProposal(gap);
      const created = await wave6
        .createAgentProposal(actor, {
          kind: 'reply_response',
          intent: 'buying_committee_multithread',
          confidenceBps: gap.severity === 'high' ? 9300 : 8600,
          risk: 'low',
          status: 'pending',
          objectSlug: 'deal',
          recordId: gap.deal_id,
          dealId: gap.deal_id,
          personId: gap.primary_person_id ?? undefined,
          headline: draft.headline,
          rationale: draft.rationale,
          draftReplySubject: draft.draftSubject,
          draftReplyText: draft.draftReplyText,
          payload: {
            company_id: gap.company_id,
            company_name: gap.company_name,
            stakeholder_count: gap.stakeholder_count,
            missing_roles: gap.missing_roles,
            gap_codes: gap.gap_codes,
            severity: gap.severity,
          },
        })
        .catch(() => null);
      if (created) {
        queuedKeys.add(key);
        queued += 1;
      }
    }

    return c.json({ ok: true, queued, skipped, eligible_count: eligible.length });
  });

  app.post('/v1/gtm/dream', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts running org-wide GTM Knowledge Dreaming synthesis',
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as { apply?: boolean };
    const shouldApply = body.apply === true;
    if (shouldApply && actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot apply GTM Knowledge Dreaming updates');
    }

    const [originSource, threadingRows, existingFile, fxRates] = await Promise.all([
      phase2.getGtmOriginBucketSourceData(actor),
      phase2.getDealThreadingSourceData(actor),
      v23.readFilesystemFile(actor, 'knowledge/workspace/gtm-learnings.md').catch(() => null),
      revenue.listFxRates(actor).catch(() => []),
    ]);

    const originBuckets = computeOriginBucketAnalytics(originSource);
    const revivalRadar = computeClosedLostRevivalRadar(originSource);
    const threadingGaps = computeBuyingCommitteeThreadingGaps(threadingRows, {
      fxRates: fxRates as Array<{ from_currency: string; to_currency: string; rate_micros: number }>,
    });

    const proposal = synthesizeGtmDreamingProposal({
      originBuckets,
      revivalRadar,
      threadingGaps,
      existingMarkdown: existingFile?.content_markdown ?? null,
    });

    let savedFile: Record<string, unknown> | null = null;
    if (shouldApply) {
      savedFile = (await v23.putFilesystemFile(actor, {
        path: proposal.target_path,
        title: proposal.title,
        tldr: proposal.tldr,
        content_markdown: proposal.content_markdown,
        frontmatter: {
          source: 'gtm_dreaming_loop',
          generated_at: proposal.generated_at,
          lines_added: proposal.lines_added,
          lines_removed: proposal.lines_removed,
        },
      })) as unknown as Record<string, unknown>;
    }

    return c.json({
      ok: true,
      applied: shouldApply,
      file: savedFile,
      proposal,
    });
  });

  app.post('/v1/gtm/simulate-journey', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot run live buyer journey simulations');
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      email?: string;
      full_name?: string;
      company_name?: string;
      domain?: string;
      title?: string;
    };
    const nowIso = new Date().toISOString();
    const suffix = Date.now().toString(36).slice(-5);
    const companyName = body.company_name?.trim() || `Simulated Buyer Co (${suffix.toUpperCase()})`;
    const domain =
      body.domain
        ?.trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/^www\./, '')
        .split('/')[0] || `sim-${suffix}.acme-demo.io`;
    const email = body.email?.trim().toLowerCase() || `jordan.${suffix}@${domain}`;
    const fullName = body.full_name?.trim() || 'Jordan Rivera';
    const [firstName, ...restName] = fullName.split(/\s+/);
    const lastName = restName.join(' ') || 'Rivera';
    const title = body.title?.trim() || 'VP of Revenue Operations';
    const scoringPolicy = await phase2.getGtmScoringPolicy(actor.orgId).catch(() => null);

    // Step 1: Initial social touch locks immutable origin_bucket as linkedin_post_engager in LOW/MID lane
    const compUpsert = await cfg.repo.upsertByUniqueField(actor, 'company', 'domain_norm', domain, {
      name: companyName,
      domain,
      industry: 'SaaS',
    });
    const companyId = String(compUpsert.record.id);
    const compCf0 = (compUpsert.record.custom_fields as Record<string, unknown> | undefined) ?? {};
    const compMerged1 = mergeImmutableOriginBucket(compCf0, 'linkedin_post_engager', {
      eventType: 'liked_founder_post',
      sourceUrl: 'https://www.linkedin.com/feed/update/simulated-gtm-test',
      nowIso,
    });
    await cfg.repo.updateRecord(actor, 'company', companyId, { custom_fields: compMerged1.custom_fields });

    const personUpsert = await cfg.repo.upsertByUniqueField(actor, 'person', 'primary_email_norm', email, {
      first_name: firstName || 'Jordan',
      last_name: lastName,
      primary_email: email,
      title,
      company_id: companyId,
    });
    const personId = String(personUpsert.record.id);
    const personCf0 = (personUpsert.record.custom_fields as Record<string, unknown> | undefined) ?? {};
    const step1Merged = mergeImmutableOriginBucket(personCf0, 'linkedin_post_engager', {
      eventType: 'liked_founder_post',
      sourceUrl: 'https://www.linkedin.com/feed/update/simulated-gtm-test',
      nowIso,
    });
    const step1Decision = computeGtmRouterDecision({
      originBucket: step1Merged.origin_bucket,
      latestBucket: 'linkedin_post_engager',
      email: 'sim-initial@gmail.com',
      title: 'Operations Coordinator',
      industry: 'SaaS',
      companyName,
      firstName: firstName || 'Jordan',
      estimatedBudgetCents: null,
      capturedAt: nowIso,
      priorTouch: null,
      previousMotionLane: null,
      priorScore: null,
      note: 'Simulated initial LinkedIn post engagement.',
      scoringRules: scoringPolicy,
    });

    // Step 2: Pricing & security intent burst triggers cross-bucket promotion to HIGH lane while keeping origin locked
    const step2Iso = new Date(Date.now() + 1000).toISOString();
    const step2Merged = mergeImmutableOriginBucket(step1Merged.custom_fields, 'pricing_estimator', {
      eventType: 'pricing_and_security_intent_burst',
      sourceUrl: 'https://www.archwayai.com/pricing',
      nowIso: step2Iso,
      extraFields: {
        source_url: 'https://www.archwayai.com/pricing',
        simulated_journey: true,
      },
    });
    const step2Decision = computeGtmRouterDecision({
      originBucket: step2Merged.origin_bucket,
      latestBucket: 'pricing_estimator',
      email,
      title,
      industry: 'SaaS',
      companyName,
      firstName: firstName || 'Jordan',
      estimatedBudgetCents: 7_500_000,
      capturedAt: step2Iso,
      priorTouch: step2Merged.prior_touch,
      previousMotionLane: step1Decision.motion_lane,
      priorScore: step1Decision.total_score,
      note: 'Visited /pricing + /security and completed interactive ROI estimate ($75k ARR).',
      scoringRules: scoringPolicy,
    });

    const historyArr = Array.isArray(step2Merged.custom_fields.capture_history)
      ? [...(step2Merged.custom_fields.capture_history as Array<Record<string, unknown>>)]
      : [];
    if (historyArr.length > 0) {
      historyArr[historyArr.length - 1] = {
        ...historyArr[historyArr.length - 1],
        signal_score: step2Decision.total_score,
      };
    }

    await cfg.repo.updateRecord(actor, 'person', personId, {
      custom_fields: {
        ...step2Merged.custom_fields,
        capture_history: historyArr,
        gtm_score: step2Decision.total_score,
        gtm_fit_score: step2Decision.fit_score,
        gtm_intent_score: step2Decision.intent_score,
        gtm_motion_lane: step2Decision.motion_lane,
        gtm_previous_motion_lane: step1Decision.motion_lane,
        gtm_promoted: true,
        gtm_tier: 'tier_1',
      },
    });

    await cfg.repo
      .createActivity(actor, {
        object_slug: 'person',
        record_id: personId,
        kind: 'note',
        summary: `Simulated Buyer Journey (${step1Decision.motion_lane} -> ${step2Decision.motion_lane} · ${step2Decision.total_score}/100)`,
        body_text: [
          `Step 1: LinkedIn Post Engager capture locked origin_bucket=${step1Merged.origin_bucket} (${step1Decision.motion_lane} lane).`,
          `Step 2: /pricing + /security intent burst promoted lane to ${step2Decision.motion_lane} (${step2Decision.total_score}/100).`,
          `Step 3: Queued Today approval draft and emitted speed-to-lead webhook event.`,
        ].join('\n'),
      })
      .catch(() => null);

    // Step 3: Queue human-approval draft on /today + emit the simulated score
    const createdProposal = await wave6
      .createAgentProposal(actor, {
        kind: 'reply_response',
        intent: 'gtm_router_high_lane',
        confidenceBps: Math.min(9600, Math.max(8200, step2Decision.total_score * 96)),
        risk: 'low',
        status: 'pending',
        objectSlug: 'person',
        recordId: personId,
        personId,
        headline: `Simulated HIGH lane promotion (${step2Decision.total_score}/100): ${companyName}`,
        rationale: `Origin locked as ${step2Merged.origin_bucket}. Promoted from ${step1Decision.motion_lane} to ${step2Decision.motion_lane} after /pricing + /security burst.`,
        draftReplySubject: step2Decision.draft_subject,
        draftReplyText: step2Decision.draft_reply_text,
        payload: {
          simulated: true,
          origin_bucket: step2Merged.origin_bucket,
          motion_lane: step2Decision.motion_lane,
          promoted: step2Decision.promoted,
          score: step2Decision.total_score,
        },
      })
      .catch(() => null);

    const notificationStatus = await notifyLead(events, actor.orgId, 'crm_lead_scored_v1', {
      simulated: true,
      origin_bucket: step2Merged.origin_bucket,
      latest_bucket: 'pricing_estimator',
      motion_lane: step2Decision.motion_lane,
      promoted: step2Decision.promoted,
      score: step2Decision.total_score,
      person_id: personUpsert.record.id ?? null,
      company_id: compUpsert.record.id ?? null,
      message: `Simulation — ${step2Decision.slack_alert_text}`,
      occurred_at: step2Iso,
    });

    return c.json(
      {
        ok: true,
        person_id: personId,
        company_id: companyId,
        email,
        company_name: companyName,
        origin_bucket: step2Merged.origin_bucket,
        origin_locked: true,
        initial_lane: step1Decision.motion_lane,
        motion_lane: step2Decision.motion_lane,
        promoted: step2Decision.promoted,
        score: step2Decision.total_score,
        proposal_queued: Boolean(createdProposal),
        notification_status: notificationStatus,
        webhook_emitted: notificationStatus === 'dispatched',
        record_url: `/records/person/${personId}`,
        steps: [
          {
            step: 1,
            title: 'Capture LinkedIn Post Engager',
            status: 'passed',
            detail: `Locked immutable origin_bucket=${step2Merged.origin_bucket} in ${step1Decision.motion_lane} lane (${step1Decision.total_score}/100).`,
          },
          {
            step: 2,
            title: 'Detect /pricing + /security intent burst',
            status: 'passed',
            detail: `Promoted ${companyName} from ${step1Decision.motion_lane} to ${step2Decision.motion_lane} lane (${step2Decision.total_score}/100) with origin preserved.`,
          },
          {
            step: 3,
            title: 'Queue Today draft and speed-to-lead alert',
            status: createdProposal && notificationStatus === 'dispatched' ? 'passed' : 'failed',
            detail: `${createdProposal ? 'Queued draft on /today' : 'Draft unavailable'}. Simulated crm_lead_scored_v1 notification ${notificationStatus}.`,
          },
        ],
      },
      201,
    );
  });

  app.get('/v1/capture/suggestions', async (c) => {
    const actor = c.get('actor');
    const rawStatus = c.req.query('status') || 'pending';
    const status =
      rawStatus === 'accepted' || rawStatus === 'dismissed' || rawStatus === 'all' ? rawStatus : 'pending';
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 40;
    const out = await mcpRuntime.listCaptureSuggestions(actor, { status, limit });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/capture/scan', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { lookback_days?: number; limit?: number };
    const out = await mcpRuntime.scanAutoCapture(actor, body);
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/capture/suggestions/accept-batch', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { ids?: string[]; min_confidence?: number };
    const out = await mcpRuntime.resolveCaptureSuggestion(actor, {
      action: 'accept_batch',
      ids: body.ids,
      min_confidence: body.min_confidence,
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/capture/suggestions/:id/accept', async (c) => {
    const actor = c.get('actor');
    const out = await mcpRuntime.resolveCaptureSuggestion(actor, {
      action: 'accept',
      suggestion_id: c.req.param('id'),
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/capture/suggestions/:id/dismiss', async (c) => {
    const actor = c.get('actor');
    const out = await mcpRuntime.resolveCaptureSuggestion(actor, {
      action: 'dismiss',
      suggestion_id: c.req.param('id'),
    });
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/analytics/web-funnel', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    const canViewOrgAnalytics = getObjectRule(policy, 'deal').row_scope === 'all';
    const funnel = canViewOrgAnalytics ? await phase2.getWebsiteFunnelAnalytics(actor) : null;
    return c.json({ ok: true, funnel });
  });

  app.post('/v1/gtm/command-sweep', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts running org-wide GTM Command Sweeps',
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      dry_run?: boolean;
      max_per_category?: number;
    };
    const dryRun = body.dry_run === true;
    if (!dryRun && actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role can only run dry-run GTM Command Sweeps');
    }
    const maxPerCat = Math.max(1, Math.min(8, Number(body.max_per_category ?? 3) || 3));

    const [originSource, threadingRows, renewals, existingDreamFile, cadenceRuns, existingPending, fxRates] =
      await Promise.all([
        phase2.getGtmOriginBucketSourceData(actor),
        phase2.getDealThreadingSourceData(actor).catch(() => []),
        loadOrgRenewalRadar(appCtx, actor).catch(() => null),
        v23.readFilesystemFile(actor, 'knowledge/workspace/gtm-learnings.md').catch(() => null),
        listCadenceRuns(workerDeps, actor.orgId).catch(() => []),
        dryRun
          ? Promise.resolve([])
          : wave6.listAgentProposals(actor, { status: 'pending', limit: 120 }).catch(() => []),
        revenue.listFxRates(actor).catch(() => []),
      ]);

    const originBuckets = computeOriginBucketAnalytics(originSource);
    const revivalRadar = computeClosedLostRevivalRadar(originSource);
    const threadingGaps = computeBuyingCommitteeThreadingGaps(threadingRows, {
      fxRates: fxRates as Array<{ from_currency: string; to_currency: string; rate_micros: number }>,
    });
    const dreamingProposal = synthesizeGtmDreamingProposal({
      originBuckets,
      revivalRadar,
      threadingGaps,
      existingMarkdown: existingDreamFile?.content_markdown ?? null,
    });
    const cadenceHealth = summarizeCadenceRunHealth(cadenceRuns);

    let queuedRevivals = 0;
    let queuedThreading = 0;

    if (!dryRun) {
      const existingRevivalKeys = new Set(
        existingPending
          .filter((p) => String(p.intent) === 'closed_lost_revival_checkin')
          .map((p) => `${String(p.object_slug)}:${String(p.record_id)}`),
      );
      for (const item of revivalRadar.items.filter((i) => i.days_until_revival <= 30).slice(0, maxPerCat)) {
        const key = `deal:${item.deal_id}`;
        if (existingRevivalKeys.has(key)) continue;
        const draft = buildRevivalCheckinProposal(item);
        const created = await wave6
          .createAgentProposal(actor, {
            kind: 'reply_response',
            intent: 'closed_lost_revival_checkin',
            confidenceBps: item.timing_confidence === 'high' ? 9200 : 8400,
            risk: 'low',
            status: 'pending',
            objectSlug: 'deal',
            recordId: item.deal_id,
            dealId: item.deal_id,
            personId: item.primary_person_id ?? undefined,
            headline: draft.headline,
            rationale: draft.rationale,
            draftReplySubject: draft.draftSubject,
            draftReplyText: draft.draftReplyText,
            payload: { source: 'gtm_command_sweep', timing_cue: item.timing_cue },
          })
          .catch(() => null);
        if (created) {
          existingRevivalKeys.add(key);
          queuedRevivals += 1;
        }
      }

      const existingThreadKeys = new Set(
        existingPending
          .filter((p) => String(p.intent) === 'buying_committee_multithread')
          .map((p) => `${String(p.object_slug)}:${String(p.record_id)}`),
      );
      for (const gap of threadingGaps.gaps.filter((g) => g.severity === 'high').slice(0, maxPerCat)) {
        const key = `deal:${gap.deal_id}`;
        if (existingThreadKeys.has(key)) continue;
        const draft = buildMultiThreadProposal(gap);
        const created = await wave6
          .createAgentProposal(actor, {
            kind: 'reply_response',
            intent: 'buying_committee_multithread',
            confidenceBps: 9300,
            risk: 'low',
            status: 'pending',
            objectSlug: 'deal',
            recordId: gap.deal_id,
            dealId: gap.deal_id,
            personId: gap.primary_person_id ?? undefined,
            headline: draft.headline,
            rationale: draft.rationale,
            draftReplySubject: draft.draftSubject,
            draftReplyText: draft.draftReplyText,
            payload: { source: 'gtm_command_sweep', missing_roles: gap.missing_roles },
          })
          .catch(() => null);
        if (created) {
          existingThreadKeys.add(key);
          queuedThreading += 1;
        }
      }
    }

    const sweep = buildGtmCommandSweepSummary({
      dryRun,
      revivalRadar,
      threadingGaps,
      renewals,
      dreamingProposal,
      cadenceHealth,
      queuedRevivals,
      queuedThreading,
    });

    return c.json({ ok: true, sweep });
  });

  app.get('/v1/capture/policy', async (c) => {
    const actor = c.get('actor');
    const policy = await v23.getCapturePolicy(actor, c.req.query('mailbox_key') || undefined);
    return c.json({ ok: true, ...formatCapturePolicyForUi(policy) });
  });

  app.put('/v1/capture/policy', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawMode = String(body.capture_mode ?? body.mode ?? 'on_outbound');
    const captureMode: CaptureMode =
      rawMode === 'on_outreach'
        ? 'on_outbound'
        : rawMode === 'off' || rawMode === 'on_reply' || rawMode === 'on_outbound' || rawMode === 'always'
          ? rawMode
          : 'on_outbound';
    const rawCats = Array.isArray(body.exclusion_categories) ? (body.exclusion_categories as Array<Record<string, unknown>>) : undefined;
    const normalizeAppliesTo = (val: unknown): ExclusionSourceKind[] => {
      if (Array.isArray(val)) {
        const filtered = val.filter(
          (v): v is ExclusionSourceKind => v === 'email' || v === 'calendar' || v === 'booking' || v === 'transcript',
        );
        return filtered.length > 0 ? filtered : ['email', 'calendar'];
      }
      if (val === 'email') return ['email'];
      if (val === 'calendar') return ['calendar'];
      if (val === 'booking') return ['booking'];
      if (val === 'transcript') return ['transcript'];
      return ['email', 'calendar'];
    };
    const exclusion_categories: ExclusionCategory[] | undefined = rawCats?.map((cat) => ({
      slug: String(cat.slug ?? '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_'),
      name: String(cat.name ?? cat.label ?? cat.slug ?? 'Custom'),
      description: String(cat.description ?? cat.label ?? cat.name ?? 'Excluded activity'),
      applies_to: normalizeAppliesTo(cat.applies_to),
      enabled: cat.enabled !== false,
      ...(Array.isArray(cat.keywords) ? { keywords: cat.keywords.map(String) } : {}),
    }));
    const saved = await v23.upsertCapturePolicy(actor, {
      mailbox_key: typeof body.mailbox_key === 'string' ? body.mailbox_key : undefined,
      capture_mode: captureMode,
      exclusion_categories,
    });
    return c.json({ ok: true, ...formatCapturePolicyForUi(saved) });
  });

  app.get('/v1/capture/exclusions', async (c) => {
    const actor = c.get('actor');
    const rawStatus = c.req.query('status') || 'quarantined';
    const status = rawStatus === 'restored' || rawStatus === 'all' ? rawStatus : 'quarantined';
    const exclusions = await v23.listExcludedActivities(actor, { status });
    return c.json({ ok: true, exclusions });
  });

  app.post('/v1/capture/exclusions/:id/restore', async (c) => {
    const actor = c.get('actor');
    const out = await restoreExcludedActivityForActor(appCtx, actor, c.req.param('id'));
    return c.json({ ok: true, ...out });
  });
}
