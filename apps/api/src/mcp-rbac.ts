import {
  applyReadFieldMask,
  assertFieldWriteAllowed,
  assertObjectAccess,
  collectFilterFields,
  evaluateValidationRules,
  filterAndMaskPipelineBoard,
  filterAndMaskPipelineStageDeals,
  filterAndMaskRecordContext,
  filterAndMaskTodayBriefing,
  getObjectRule,
  matchesRowScope,
  RbacDeniedError,
  type EffectiveRolePolicy,
  type ValidationRuleDefinition,
} from '@archwayai/crm-contracts';
import {
  CrmDomainError,
  type ActorContext,
  type CrmPhase4Repository,
  type CrmRepository,
  type CrmV23Repository,
  type CrmWorkspaceRepository,
  type PipelineRbacScope,
} from '@archwayai/crm-db';

export interface RbacEnforcementDeps {
  repo: CrmRepository;
  phase4: CrmPhase4Repository;
  v23: CrmV23Repository;
  workspace: CrmWorkspaceRepository;
  resolveActorPolicy: (actor: ActorContext) => Promise<EffectiveRolePolicy>;
}

function omitHiddenKeysDeep(value: unknown, hidden: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => omitHiddenKeysDeep(item, hidden));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !hidden.has(key))
      .map(([key, nested]) => [key, omitHiddenKeysDeep(nested, hidden)]),
  );
}

function isAmountDescCursor(cursor: unknown): boolean {
  if (typeof cursor !== 'string' || !cursor) return false;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).s === 'amount_desc'
    );
  } catch {
    return false;
  }
}

export async function assertRecordWritableAndValidate(
  deps: RbacEnforcementDeps,
  actor: ActorContext,
  slug: string,
  id: string,
  patch: Record<string, unknown>,
): Promise<{ policy: EffectiveRolePolicy; existing: Record<string, unknown> | null }> {
  const [policy, allSlugRules] = await Promise.all([
    deps.resolveActorPolicy(actor),
    deps.repo.pool ? deps.v23.listValidationRules(actor, slug).catch(() => []) : Promise.resolve([]),
  ]);
  assertObjectAccess(policy, slug, 'update');
  assertFieldWriteAllowed(patch, policy, slug);

  const activeRules = allSlugRules.filter((r) => r.enabled);
  const needsDocs = activeRules.some((r) => {
    const req = (r.requirements_json ?? {}) as Record<string, unknown>;
    const linked = Array.isArray(req.linked_field_checks) ? req.linked_field_checks : [];
    return (
      typeof req.min_documents === 'number' ||
      linked.some((ch) => typeof ch === 'object' && ch !== null && (ch as Record<string, unknown>).collection === 'documents')
    );
  });
  const needsExisting = policy.policy_slugs.length > 0 || slug === 'deal';

  let existing: Record<string, unknown> | null = null;
  if (activeRules.length > 0) {
    const [ctx360, docs] = await Promise.all([
      deps.repo.getRecordContext(actor, slug, id).catch(() => null),
      needsDocs ? deps.workspace.listDealDocuments(actor, slug, id).catch(() => []) : Promise.resolve([]),
    ]);
    existing =
      (ctx360?.record as Record<string, unknown> | undefined) ??
      (needsExisting ? (await deps.repo.getRecord(actor, slug, id)).record : null);
    if (existing && !matchesRowScope(existing, policy, slug, actor.actorId, actor.teamIds ?? [])) {
      throw new CrmDomainError(403, 'RBAC_ROW_FORBIDDEN', `Role policy restricts updating '${slug}' record '${id}'`);
    }
    const mergedCustomFields =
      patch.custom_fields !== undefined
        ? {
            ...(existing?.custom_fields && typeof existing.custom_fields === 'object' && !Array.isArray(existing.custom_fields)
              ? (existing.custom_fields as Record<string, unknown>)
              : {}),
            ...(patch.custom_fields && typeof patch.custom_fields === 'object' && !Array.isArray(patch.custom_fields)
              ? (patch.custom_fields as Record<string, unknown>)
              : {}),
          }
        : existing?.custom_fields;
    const mergedRecord = {
      ...(existing ?? {}),
      ...patch,
      ...(mergedCustomFields !== undefined ? { custom_fields: mergedCustomFields } : {}),
    };
    const ruleEval = evaluateValidationRules(
      activeRules.map((r) => ({
        id: r.id,
        slug: r.slug,
        name: r.name,
        object_slug: r.object_slug,
        enabled: r.enabled,
        conditions: (r.conditions_json ?? {}) as ValidationRuleDefinition['conditions'],
        requirements: (r.requirements_json ?? {}) as ValidationRuleDefinition['requirements'],
      })),
      mergedRecord,
      {
        people: (ctx360?.related?.people ?? []) as Array<Record<string, unknown>>,
        deals: (ctx360?.related?.deals ?? []) as Array<Record<string, unknown>>,
        quotes: (ctx360?.related?.quotes ?? []) as Array<Record<string, unknown>>,
        documents: docs as Array<Record<string, unknown>>,
      },
    );
    if (!ruleEval.valid) {
      throw new CrmDomainError(
        422,
        'VALIDATION_RULE_FAILED',
        `Validation rules failed for ${slug}: ${ruleEval.violations.map((v) => v.message).join('; ')}`,
        { violations: ruleEval.violations },
      );
    }
  } else if (needsExisting) {
    existing = (await deps.repo.getRecord(actor, slug, id)).record;
    if (!matchesRowScope(existing, policy, slug, actor.actorId, actor.teamIds ?? [])) {
      throw new CrmDomainError(403, 'RBAC_ROW_FORBIDDEN', `Role policy restricts updating '${slug}' record '${id}'`);
    }
  }

  return { policy, existing };
}

export async function assertMergeAllowed(
  deps: RbacEnforcementDeps,
  actor: ActorContext,
  slug: string,
  winnerId: string,
  loserId: string,
  winningFields?: Record<string, unknown>,
): Promise<EffectiveRolePolicy> {
  const policy = await deps.resolveActorPolicy(actor);
  assertObjectAccess(policy, slug, 'update');
  assertObjectAccess(policy, slug, 'delete');
  if (winningFields && Object.keys(winningFields).length > 0) {
    assertFieldWriteAllowed(winningFields, policy, slug);
  }
  if (getObjectRule(policy, slug).row_scope !== 'all') {
    const [{ record: winner }, { record: loser }] = await Promise.all([
      deps.repo.getRecord(actor, slug, winnerId),
      deps.repo.getRecord(actor, slug, loserId),
    ]);
    if (
      !matchesRowScope(winner, policy, slug, actor.actorId, actor.teamIds ?? []) ||
      !matchesRowScope(loser, policy, slug, actor.actorId, actor.teamIds ?? [])
    ) {
      throw new CrmDomainError(
        403,
        'RBAC_ROW_FORBIDDEN',
        `Role policy restricts merging '${slug}' records '${winnerId}' and '${loserId}'`,
      );
    }
  }
  return policy;
}

/**
 * Wraps CrmRepository for MCP tool and resource execution so `/v1/mcp` enforces the
 * exact same `crm_role_policies`, org record quotas, and validation rules as REST.
 */
export function createRbacEnforcedRepo(deps: RbacEnforcementDeps): CrmRepository {
  const { repo, phase4, resolveActorPolicy } = deps;

  const assertRecordInScope = async (
    ctx: ActorContext,
    policy: EffectiveRolePolicy,
    objectSlug: string,
    recordId: string,
    action: 'read' | 'update' = 'read',
  ): Promise<void> => {
    assertObjectAccess(policy, objectSlug, action);
    if (getObjectRule(policy, objectSlug).row_scope !== 'all') {
      const { record } = await repo.getRecord(ctx, objectSlug, recordId);
      if (!matchesRowScope(record, policy, objectSlug, ctx.actorId, ctx.teamIds ?? [])) {
        throw new CrmDomainError(
          403,
          'RBAC_ROW_FORBIDDEN',
          `Role policy restricts access to '${objectSlug}' record '${recordId}'`,
        );
      }
    }
  };

  const overrides: Partial<CrmRepository> = {
    async queryRecords(ctx, objectSlug, opts = {}) {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, objectSlug, 'read');
      const hidden = new Set(getObjectRule(policy, objectSlug).hidden_fields);
      if (hidden.size > 0) {
        const filterFields = collectFilterFields(opts.filter);
        const sortField = opts.sort?.field;
        const probed = [...filterFields, ...(sortField ? [sortField] : [])].filter((f) => hidden.has(f));
        if (probed.length > 0) {
          throw new RbacDeniedError(
            'RBAC_FIELD_FORBIDDEN',
            `Role policy hides fields: ${Array.from(new Set(probed)).join(', ')}`,
            Array.from(new Set(probed)),
          );
        }
      }
      const out = await repo.queryRecords(ctx, objectSlug, opts);
      const rows = out.rows
        .filter((row) => matchesRowScope(row, policy, objectSlug, ctx.actorId, ctx.teamIds ?? []))
        .map((row) => applyReadFieldMask(row, policy, objectSlug));
      return { ...out, rows };
    },

    async getRecord(ctx, objectSlug, recordId) {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, objectSlug, 'read');
      const { record, redirectedFrom } = await repo.getRecord(ctx, objectSlug, recordId);
      if (!matchesRowScope(record, policy, objectSlug, ctx.actorId, ctx.teamIds ?? [])) {
        throw new CrmDomainError(
          403,
          'RBAC_ROW_FORBIDDEN',
          `Role policy restricts access to '${objectSlug}' record '${recordId}'`,
        );
      }
      return { record: applyReadFieldMask(record, policy, objectSlug), redirectedFrom };
    },

    async getRecordHistory(ctx, objectSlug, recordId, fieldSlug) {
      const policy = await resolveActorPolicy(ctx);
      await assertRecordInScope(ctx, policy, objectSlug, recordId, 'read');
      const hidden = new Set(getObjectRule(policy, objectSlug).hidden_fields);
      if (fieldSlug && hidden.has(fieldSlug)) {
        throw new RbacDeniedError(
          'RBAC_FIELD_FORBIDDEN',
          `Role policy hides field '${fieldSlug}' on '${objectSlug}'`,
          [fieldSlug],
        );
      }
      const history = await repo.getRecordHistory(ctx, objectSlug, recordId, fieldSlug);
      if (hidden.size === 0) return history;
      return history.map((ev) => ({
        ...ev,
        field_changes_json: omitHiddenKeysDeep(ev.field_changes_json, hidden),
      }));
    },

    async getTodayBriefing(ctx, opts) {
      const policy = await resolveActorPolicy(ctx);
      const dealRule = getObjectRule(policy, 'deal');
      const companyRule = getObjectRule(policy, 'company');
      const rbacScope: PipelineRbacScope = {
        rowScope: dealRule.row_scope,
        actorId: ctx.actorId,
        teamMemberIds: ctx.teamIds ?? [],
        teamIds: ctx.teamIds ?? [],
        isAdmin: ctx.role === 'admin',
        canSearchCompanyName: companyRule.object_access.read && !companyRule.hidden_fields.includes('name'),
        canSearchTitle: !dealRule.hidden_fields.includes('title'),
      };
      const briefing = await repo.getTodayBriefing(ctx, {
        ...opts,
        rbacScope,
        concealAmount: opts?.concealAmount ?? dealRule.hidden_fields.includes('amount_cents'),
      });
      return filterAndMaskTodayBriefing(
        briefing as unknown as Record<string, unknown>,
        policy,
        ctx.actorId,
        ctx.teamIds ?? [],
      ) as unknown as typeof briefing;
    },

    async getPipelineBoard(ctx, pipelineSlug, opts) {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, 'deal', 'read');
      const dealRule = getObjectRule(policy, 'deal');
      const companyRule = getObjectRule(policy, 'company');
      const amountHidden = dealRule.hidden_fields.includes('amount_cents');
      if (opts?.ownerId && dealRule.hidden_fields.includes('owner_id')) {
        throw new RbacDeniedError('RBAC_FIELD_FORBIDDEN', "Role policy hides field 'owner_id' on 'deal'", ['owner_id']);
      }
      if (opts?.sort === 'amount_desc' && amountHidden) {
        throw new RbacDeniedError(
          'RBAC_FIELD_FORBIDDEN',
          "Role policy hides field 'amount_cents' on 'deal'",
          ['amount_cents'],
        );
      }
      const rbacScope: PipelineRbacScope = {
        rowScope: dealRule.row_scope,
        actorId: ctx.actorId,
        teamMemberIds: ctx.teamIds ?? [],
        teamIds: ctx.teamIds ?? [],
        isAdmin: ctx.role === 'admin',
        canSearchCompanyName: companyRule.object_access.read && !companyRule.hidden_fields.includes('name'),
        canSearchTitle: !dealRule.hidden_fields.includes('title'),
      };
      const board = await repo.getPipelineBoard(ctx, pipelineSlug, {
        ...opts,
        sort: opts?.sort ?? (amountHidden ? 'updated_desc' : 'amount_desc'),
        rbacScope,
      });
      return filterAndMaskPipelineBoard(
        board as unknown as Record<string, unknown>,
        policy,
        ctx.actorId,
        ctx.teamIds ?? [],
      ) as unknown as typeof board;
    },

    async listPipelineStageDeals(ctx, pipelineSlug, stageSlug, opts) {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, 'deal', 'read');
      const dealRule = getObjectRule(policy, 'deal');
      const companyRule = getObjectRule(policy, 'company');
      const amountHidden = dealRule.hidden_fields.includes('amount_cents');
      if (opts?.ownerId && dealRule.hidden_fields.includes('owner_id')) {
        throw new RbacDeniedError('RBAC_FIELD_FORBIDDEN', "Role policy hides field 'owner_id' on 'deal'", ['owner_id']);
      }
      if (opts?.sort === 'amount_desc' && amountHidden) {
        throw new RbacDeniedError(
          'RBAC_FIELD_FORBIDDEN',
          "Role policy hides field 'amount_cents' on 'deal'",
          ['amount_cents'],
        );
      }
      const rbacScope: PipelineRbacScope = {
        rowScope: dealRule.row_scope,
        actorId: ctx.actorId,
        teamMemberIds: ctx.teamIds ?? [],
        teamIds: ctx.teamIds ?? [],
        isAdmin: ctx.role === 'admin',
        canSearchCompanyName: companyRule.object_access.read && !companyRule.hidden_fields.includes('name'),
        canSearchTitle: !dealRule.hidden_fields.includes('title'),
      };
      const page = await repo.listPipelineStageDeals(ctx, pipelineSlug, stageSlug, {
        ...opts,
        sort: opts?.sort ?? (amountHidden ? 'updated_desc' : 'amount_desc'),
        rbacScope,
      });
      const scrubCursor = amountHidden && isAmountDescCursor(page.next_cursor);
      return {
        ...page,
        ...(scrubCursor ? { next_cursor: null, has_more: false } : {}),
        deals: filterAndMaskPipelineStageDeals(page.deals, policy, ctx.actorId, ctx.teamIds ?? []),
      };
    },

    async getRecordContext(ctx, objectSlug, recordId) {
      const [ctxOut, policy] = await Promise.all([
        repo.getRecordContext(ctx, objectSlug, recordId),
        resolveActorPolicy(ctx),
      ]);
      return filterAndMaskRecordContext(
        ctxOut as unknown as Record<string, unknown>,
        objectSlug,
        policy,
        ctx.actorId,
        ctx.teamIds ?? [],
      ) as unknown as typeof ctxOut;
    },

    async createRecord(ctx, objectSlug, data, opts) {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, objectSlug, 'create');
      assertFieldWriteAllowed(data, policy, objectSlug);
      if (repo.pool) {
        await phase4.assertRecordQuotaAvailable(ctx.orgId, 1);
      }
      const record = await repo.createRecord(ctx, objectSlug, data, opts);
      return applyReadFieldMask(record, policy, objectSlug);
    },

    async updateRecord(ctx, objectSlug, recordId, patch, opts) {
      const { policy } = await assertRecordWritableAndValidate(deps, ctx, objectSlug, recordId, patch);
      const updated = await repo.updateRecord(ctx, objectSlug, recordId, patch, opts);
      return applyReadFieldMask(updated, policy, objectSlug);
    },

    async upsertByUniqueField(ctx, objectSlug, uniqueField, rawValue, data, revise, opts) {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, objectSlug, 'create');
      assertObjectAccess(policy, objectSlug, 'update');
      assertFieldWriteAllowed({ ...data, [uniqueField]: rawValue }, policy, objectSlug);
      if (repo.pool) {
        await phase4.assertRecordQuotaAvailable(ctx.orgId, 1);
      }
      const out = await repo.upsertByUniqueField(ctx, objectSlug, uniqueField, rawValue, data, revise, {
        ...opts,
        beforeUpdateMatch: (slug, stored, patch) => {
          if (!matchesRowScope(stored, policy, slug, ctx.actorId, ctx.teamIds ?? [])) {
            throw new CrmDomainError(
              403,
              'RBAC_ROW_FORBIDDEN',
              `Role policy restricts updating '${slug}' record '${String(stored.id ?? '')}'`,
            );
          }
          opts?.beforeUpdateMatch?.(slug, stored, patch);
        },
      });
      return { ...out, record: applyReadFieldMask(out.record, policy, objectSlug) };
    },

    async mergeRecords(ctx, objectSlug, winnerId, loserId, reason, winningFields) {
      await assertMergeAllowed(deps, ctx, objectSlug, winnerId, loserId, winningFields);
      return repo.mergeRecords(ctx, objectSlug, winnerId, loserId, reason, winningFields);
    },

    async executeComposite(ctx, input) {
      const policy = await resolveActorPolicy(ctx);
      const objectByRef = new Map<string, string>();
      for (const op of input.operations) {
        if (op.object) objectByRef.set(op.refId, op.object);
      }
      const assertCompositeRefsAllowed = (value: unknown): void => {
        if (typeof value === 'string' && value.startsWith('@')) {
          const dot = value.indexOf('.');
          const refId = dot === -1 ? value.slice(1) : value.slice(1, dot);
          const field = dot === -1 ? 'id' : value.slice(dot + 1);
          const targetObject = objectByRef.get(refId);
          if (targetObject) {
            const hidden = new Set(getObjectRule(policy, targetObject).hidden_fields);
            if (hidden.has(field)) {
              throw new RbacDeniedError(
                'RBAC_FIELD_FORBIDDEN',
                `Role policy hides field '${field}' on '${targetObject}'`,
                [field],
              );
            }
          }
          return;
        }
        if (Array.isArray(value)) {
          for (const item of value) assertCompositeRefsAllowed(item);
          return;
        }
        if (value && typeof value === 'object') {
          for (const nested of Object.values(value as Record<string, unknown>)) {
            assertCompositeRefsAllowed(nested);
          }
        }
      };

      let creates = 0;
      for (const op of input.operations) {
        assertCompositeRefsAllowed(op.data);
        if (op.recordId) assertCompositeRefsAllowed(op.recordId);
        if (op.op === 'create') {
          if (!op.object) continue;
          creates += 1;
          assertObjectAccess(policy, op.object, 'create');
          assertFieldWriteAllowed(op.data, policy, op.object);
        } else if (op.op === 'upsert') {
          if (!op.object) continue;
          creates += 1;
          assertObjectAccess(policy, op.object, 'create');
          assertObjectAccess(policy, op.object, 'update');
          assertFieldWriteAllowed(op.data, policy, op.object);
        } else if (op.op === 'update') {
          if (!op.object) continue;
          assertObjectAccess(policy, op.object, 'update');
          assertFieldWriteAllowed(op.data, policy, op.object);
          if (op.recordId && !op.recordId.startsWith('@')) {
            await assertRecordInScope(ctx, policy, op.object, op.recordId, 'update');
          }
        } else if (op.op === 'link') {
          const srcSlug = typeof op.data.source_object_slug === 'string' ? op.data.source_object_slug : '';
          const dstSlug = typeof op.data.target_object_slug === 'string' ? op.data.target_object_slug : '';
          const srcId = typeof op.data.source_record_id === 'string' ? op.data.source_record_id : '';
          const dstId = typeof op.data.target_record_id === 'string' ? op.data.target_record_id : '';
          if (srcSlug) assertObjectAccess(policy, srcSlug, 'update');
          if (dstSlug) assertObjectAccess(policy, dstSlug, 'read');
          if (srcSlug && srcId && !srcId.startsWith('@')) {
            await assertRecordInScope(ctx, policy, srcSlug, srcId, 'update');
          }
          if (dstSlug && dstId && !dstId.startsWith('@')) {
            await assertRecordInScope(ctx, policy, dstSlug, dstId, 'read');
          }
        }
      }
      if (creates > 0 && repo.pool) {
        await phase4.assertRecordQuotaAvailable(ctx.orgId, creates);
      }
      const out = await repo.executeComposite(ctx, input, {
        beforeUpdateMatch: (slug, stored) => {
          if (!matchesRowScope(stored, policy, slug, ctx.actorId, ctx.teamIds ?? [])) {
            throw new CrmDomainError(
              403,
              'RBAC_ROW_FORBIDDEN',
              `Role policy restricts updating '${slug}' record '${String(stored.id ?? '')}'`,
            );
          }
        },
        maskIntermediateResult: (slug, row) => applyReadFieldMask(row, policy, slug),
        assertWriteAllowed: (slug, resolvedData) => {
          assertFieldWriteAllowed(resolvedData, policy, slug);
        },
      });
      const maskedResults: Record<string, Record<string, unknown>> = {};
      for (const [refId, rec] of Object.entries(out.results)) {
        const objSlug = objectByRef.get(refId);
        maskedResults[refId] = objSlug ? applyReadFieldMask(rec, policy, objSlug) : rec;
      }
      return { results: maskedResults };
    },

    async findDuplicateCandidates(ctx, objectSlug, opts) {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, objectSlug, 'read');
      const rule = getObjectRule(policy, objectSlug);
      if (rule.row_scope !== 'all') {
        throw new RbacDeniedError(
          'RBAC_OBJECT_FORBIDDEN',
          `Role policy restricts org-wide duplicate scans on '${objectSlug}'`,
        );
      }
      const candidates = await repo.findDuplicateCandidates(ctx, objectSlug, opts);
      if (rule.hidden_fields.length === 0) return candidates;
      return candidates.map((pair) => ({
        ...pair,
        winner: applyReadFieldMask(pair.winner, policy, objectSlug),
        loser: applyReadFieldMask(pair.loser, policy, objectSlug),
      }));
    },

    async createQuote(ctx, dealId, input) {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, 'quote', 'create');
      await assertRecordInScope(ctx, policy, 'deal', dealId, 'read');
      return repo.createQuote(ctx, dealId, input);
    },

    async getQuote(ctx, quoteId) {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, 'quote', 'read');
      assertObjectAccess(policy, 'deal', 'read');
      const quote = await repo.getQuote(ctx, quoteId);
      if (quote.deal_id) {
        await assertRecordInScope(ctx, policy, 'deal', String(quote.deal_id), 'read');
      }
      return applyReadFieldMask(quote, policy, 'quote');
    },

    async createActivity(ctx, input) {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, 'activity', 'create');
      await assertRecordInScope(ctx, policy, input.object_slug, input.record_id, 'read');
      return repo.createActivity(ctx, input);
    },

    async createTask(ctx, input) {
      const policy = await resolveActorPolicy(ctx);
      if (input.object_slug && input.record_id) {
        await assertRecordInScope(ctx, policy, input.object_slug, input.record_id, 'read');
      }
      return repo.createTask(ctx, input);
    },

    async createLink(ctx, input) {
      const policy = await resolveActorPolicy(ctx);
      await assertRecordInScope(ctx, policy, input.source_object_slug, input.source_record_id, 'update');
      await assertRecordInScope(ctx, policy, input.target_object_slug, input.target_record_id, 'read');
      return repo.createLink(ctx, input);
    },
  };

  return new Proxy(repo, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && Object.hasOwn(overrides, prop)) {
        return overrides[prop as keyof CrmRepository];
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
