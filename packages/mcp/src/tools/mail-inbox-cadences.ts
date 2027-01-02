import {
  classifyReplyRequestSchema,
  enrollCadenceRequestSchema,
  extractTemplateVariables,
  renderTemplateVariables,
  upsertEmailTemplateSchema,
} from '@archwayai/crm-contracts';
import { CrmDomainError, type ActorContext } from '@archwayai/crm-db';
import type { CrmMcpRuntime, McpToolDispatchResult } from '../runtime-types.js';

export async function dispatchMailInboxCadencesTool(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolDispatchResult> {
  if (name === 'crm_list_integrations') {
    if (!runtime.getIntegrationsStatus) {
      throw new CrmDomainError(501, 'INTEGRATIONS_NOT_CONFIGURED', 'Integrations inspection is not enabled on this server');
    }
    return { handled: true, result: await runtime.getIntegrationsStatus(ctx) };
  }

  if (name === 'crm_sync_mailbox') {
    if (!runtime.syncMailbox) {
      throw new CrmDomainError(501, 'MAILBOX_SYNC_NOT_CONFIGURED', 'Mailbox sync runtime is not enabled on this server');
    }
    const mailboxId = String(args.mailbox_id ?? '');
    if (!mailboxId) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'mailbox_id is required');
    }
    return { handled: true, result: await runtime.syncMailbox(ctx, mailboxId) };
  }

  if (name === 'crm_classify_reply_intent') {
    if (!runtime.classifyReplyIntent) {
      throw new CrmDomainError(503, 'REPLY_AGENT_UNAVAILABLE', 'Reply-intent agent not attached to MCP runtime');
    }
    const parsed = classifyReplyRequestSchema.parse(args);
    return {
      handled: true,
      result: await runtime.classifyReplyIntent(ctx, {
        fromEmail: parsed.from_email,
        subject: parsed.subject,
        bodyText: parsed.body_text,
        dealId: parsed.deal_id,
        personId: parsed.person_id,
        threadId: parsed.thread_id,
        externalMessageId: parsed.external_message_id,
      }),
    };
  }

  if (name === 'crm_enroll_cadence') {
    if (!runtime.enrollCadence) {
      throw new CrmDomainError(501, 'CADENCE_NOT_CONFIGURED', 'Cadence enrollment is not enabled on this server');
    }
    const parsed = enrollCadenceRequestSchema.parse(args);
    const run = await runtime.enrollCadence(ctx, {
      ...parsed,
      origin_actor_type: 'agent',
    });
    return { handled: true, result: { run } };
  }

  if (name === 'crm_manage_cadence_run') {
    if (!runtime.manageCadenceRun) {
      throw new CrmDomainError(501, 'CADENCE_NOT_CONFIGURED', 'Cadence lifecycle controls are not enabled on this server');
    }
    const action = String(args.action ?? '');
    if (action !== 'pause' && action !== 'resume' && action !== 'cancel') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'pause', 'resume', or 'cancel'");
    }
    return {
      handled: true,
      result: await runtime.manageCadenceRun(ctx, {
        cadence_run_id: String(args.cadence_run_id ?? ''),
        action,
        reason: typeof args.reason === 'string' ? args.reason : undefined,
      }),
    };
  }

  if (name === 'crm_manage_sequence_templates') {
    if (!runtime.manageSequenceTemplates) {
      throw new CrmDomainError(501, 'SEQUENCES_NOT_CONFIGURED', 'Sequence templates are not enabled on this server');
    }
    return { handled: true, result: await runtime.manageSequenceTemplates(ctx, args) };
  }

  if (name === 'crm_manage_email_templates') {
    const action = String(args.action ?? 'list');
    if (action === 'list') {
      if (!runtime.listEmailTemplates) {
        throw new CrmDomainError(501, 'TEMPLATES_NOT_CONFIGURED', 'Email templates are not enabled on this server');
      }
      const category = typeof args.category === 'string' && args.category.trim() ? args.category.trim() : undefined;
      const templates = await runtime.listEmailTemplates(ctx, category);
      return { handled: true, result: { templates } };
    }
    if (action === 'render') {
      if (!runtime.listEmailTemplates) {
        throw new CrmDomainError(501, 'TEMPLATES_NOT_CONFIGURED', 'Email templates are not enabled on this server');
      }
      const slug = String(args.slug ?? '').trim();
      const templates = await runtime.listEmailTemplates(ctx);
      const found = templates.find((t) => String(t.slug) === slug);
      if (!found) {
        throw new CrmDomainError(404, 'TEMPLATE_NOT_FOUND', `Email template '${slug}' not found`);
      }
      const rawVars = (args.variables && typeof args.variables === 'object' ? args.variables : {}) as Record<
        string,
        unknown
      >;
      const strVars: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawVars)) {
        if (v !== undefined && v !== null) strVars[k] = String(v);
      }
      return {
        handled: true,
        result: {
          slug,
          subject: renderTemplateVariables(String(found.subject_template ?? ''), strVars),
          body: renderTemplateVariables(String(found.body_template ?? ''), strVars),
        },
      };
    }
    if (action === 'delete') {
      if (!runtime.deleteEmailTemplate) {
        throw new CrmDomainError(501, 'TEMPLATES_NOT_CONFIGURED', 'Email templates are not enabled on this server');
      }
      const slug = String(args.slug ?? '').trim();
      if (!slug) throw new CrmDomainError(422, 'INVALID_REQUEST', 'slug is required to delete a template');
      return { handled: true, result: await runtime.deleteEmailTemplate(ctx, slug) };
    }
    if (!runtime.upsertEmailTemplate) {
      throw new CrmDomainError(501, 'TEMPLATES_NOT_CONFIGURED', 'Email templates are not enabled on this server');
    }
    const parsed = upsertEmailTemplateSchema.parse({
      slug: args.slug,
      name: args.name,
      category: args.category,
      subject_template: args.subject_template,
      body_template: args.body_template,
    });
    const variables = extractTemplateVariables(`${parsed.subject_template}\n${parsed.body_template}`);
    const template = await runtime.upsertEmailTemplate(ctx, { ...parsed, variables });
    return { handled: true, result: { template } };
  }

  if (name === 'crm_list_inbox_threads') {
    if (!runtime.listInboxThreads) {
      throw new CrmDomainError(501, 'INBOX_NOT_CONFIGURED', 'Team inbox is not enabled on this server');
    }
    const limit = typeof args.limit === 'number' ? args.limit : 50;
    const direction = typeof args.direction === 'string' ? args.direction : 'all';
    const rawThreads = await runtime.listInboxThreads(ctx, { limit });
    const threads =
      direction === 'inbound' || direction === 'outbound'
        ? rawThreads.filter((t) => t.latest_direction === direction)
        : rawThreads;
    return { handled: true, result: { threads } };
  }

  if (name === 'crm_update_inbox_thread_state') {
    if (!runtime.updateInboxThreadState) {
      throw new CrmDomainError(501, 'INBOX_COLLAB_NOT_CONFIGURED', 'Shared inbox thread collaboration is not enabled on this server');
    }
    const threadKey = String(args.thread_key ?? '').trim();
    if (!threadKey) throw new CrmDomainError(422, 'INVALID_REQUEST', 'thread_key is required');
    return {
      handled: true,
      result: await runtime.updateInboxThreadState(ctx, threadKey, {
        status: typeof args.status === 'string' ? (args.status as 'open' | 'snoozed' | 'closed') : undefined,
        assignee_actor_id:
          args.assignee_actor_id === null
            ? null
            : typeof args.assignee_actor_id === 'string'
              ? args.assignee_actor_id
              : undefined,
        priority: typeof args.priority === 'string' ? (args.priority as 'normal' | 'high' | 'urgent') : undefined,
        snoozed_until:
          args.snoozed_until === null
            ? null
            : typeof args.snoozed_until === 'string'
              ? args.snoozed_until
              : undefined,
        tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
      }),
    };
  }

  if (name === 'crm_add_inbox_thread_note') {
    if (!runtime.addInboxThreadNote) {
      throw new CrmDomainError(501, 'INBOX_COLLAB_NOT_CONFIGURED', 'Shared inbox notes are not enabled on this server');
    }
    const threadKey = String(args.thread_key ?? '').trim();
    const bodyText = String(args.body_text ?? '').trim();
    if (!threadKey || !bodyText) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'thread_key and body_text are required');
    }
    return {
      handled: true,
      result: await runtime.addInboxThreadNote(ctx, threadKey, {
        body_text: bodyText,
        author_name: typeof args.author_name === 'string' ? args.author_name : undefined,
      }),
    };
  }

  if (name === 'crm_draft_inbox_copilot_reply') {
    if (!runtime.draftInboxCopilotReply) {
      throw new CrmDomainError(501, 'INBOX_COPILOT_NOT_CONFIGURED', 'Inbox Copilot drafting is not enabled on this server');
    }
    const threadKey = String(args.thread_key ?? '').trim();
    if (!threadKey) throw new CrmDomainError(422, 'INVALID_REQUEST', 'thread_key is required');
    return {
      handled: true,
      result: await runtime.draftInboxCopilotReply(ctx, threadKey, {
        tone:
          typeof args.tone === 'string'
            ? (args.tone as 'concise' | 'warm' | 'executive' | 'objection_handle')
            : undefined,
        instruction: typeof args.instruction === 'string' ? args.instruction : undefined,
      }),
    };
  }

  if (name === 'crm_list_notifications') {
    if (!runtime.listNotifications) {
      throw new CrmDomainError(501, 'NOTIFICATIONS_NOT_CONFIGURED', 'Rep notifications are not enabled on this server');
    }
    return {
      handled: true,
      result: await runtime.listNotifications(ctx, {
        unreadOnly: Boolean(args.unread_only),
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      }),
    };
  }

  if (name === 'crm_get_worker_status') {
    if (!runtime.getWorkerStatus) {
      throw new CrmDomainError(501, 'WORKERS_NOT_CONFIGURED', 'Durable worker status is not enabled on this server');
    }
    return { handled: true, result: await runtime.getWorkerStatus(ctx) };
  }

  return { handled: false };
}
