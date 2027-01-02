import { NextResponse } from 'next/server';
import { slugSchema } from '@archwayai/crm-contracts';
import { DEMO_DEALS } from '@/lib/demo-data';
import { DEMO_INBOX_THREADS, getPreviewInboxBootstrap } from '@/lib/preview-bootstraps';
import type { PreviewRequestContext } from '@/lib/preview-simulator/types';

export function handleMailboxesAndInboxPreview(ctx: PreviewRequestContext): Response | null {
  const { req, joined, parsedBody, orgId, actorId } = ctx;

  if (joined === 'inbox/threads' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      threads: DEMO_INBOX_THREADS,
    });
  }

  if (joined === 'email-templates' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      templates: [
        {
          id: 'tpl-1',
          slug: 'quote_followup',
          name: 'Quote Room Follow-Up',
          category: 'quote_send',
          subject_template: 'Your Buyer Quote Room for {{deal.title}}',
          body_template: 'Hi {{first_name}},\n\nYour Quote Room for {{deal.title}} is ready for review and e-signature: {{quote.portal_url}}\n\nBest,\nArchway Team',
          variables_json: ['deal.title', 'first_name', 'quote.portal_url'],
        },
        {
          id: 'tpl-2',
          slug: 'sample_checkin',
          name: 'Post-Sample Check-In',
          category: 'follow_up',
          subject_template: 'Checking in on {{company.name}} tasting samples',
          body_template: 'Hi {{first_name}},\n\nWanted to make sure the wholesale samples arrived cleanly for {{company.name}}. Happy to walk through volume tiers whenever ready.',
          variables_json: ['company.name', 'first_name'],
        },
      ],
    });
  }

  if (joined === 'email-templates' && req.method === 'POST') {
    const subj = String(parsedBody.subject_template ?? '');
    const body = String(parsedBody.body_template ?? '');
    const vars = Array.from(new Set(Array.from(`${subj}\n${body}`.matchAll(/\{\{\s*([a-zA-Z0-9_.]{1,64})\s*\}\}/g)).map((m) => m[1]!)));
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        template: {
          id: `tpl-${Date.now()}`,
          slug: String(parsedBody.slug ?? 'custom_template'),
          name: String(parsedBody.name ?? 'Custom Template'),
          category: String(parsedBody.category ?? 'follow_up'),
          subject_template: subj,
          body_template: body,
          variables_json: vars,
        },
      },
      { status: 201 },
    );
  }

  const deleteTplMatch = joined.match(/^email-templates\/([^/]+)$/);

  if (deleteTplMatch && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, slug: deleteTplMatch[1], deleted: true });
  }

  if (joined === 'cadences' && req.method === 'GET') {
    const runs = [
      {
        id: 'cad-run-1',
        cadence_slug: 'post_sample_followup',
        mailbox_id: '01944444-9000-7000-8000-000000000001',
        person_id: '01944444-2000-7000-8000-000000000003',
        person_email: 'elena@example.com',
        first_name: 'Elena',
        last_name: 'Vance',
        deal_id: '01944444-3000-7000-8000-000000000003',
        status: 'active',
        current_step: 1,
        current_step_idx: 1,
        steps_json: [
          { delay_hours: 0, subject: 'Checking in on your tasting kit', body_text: 'Hi Elena...' },
          { delay_hours: 72, subject: 'Re: Wholesale tiers', body_text: 'Following up...' },
        ],
        stopped_reason: null,
        stop_reason: null,
      },
      {
        id: 'cad-run-2',
        cadence_slug: 'saas_outbound_3step',
        mailbox_id: '01944444-9000-7000-8000-000000000002',
        person_id: '01944444-2000-7000-8000-000000000002',
        person_email: 'david@pacificcraft.com',
        first_name: 'David',
        last_name: 'Lin',
        deal_id: null,
        status: 'stopped_reply',
        current_step: 0,
        current_step_idx: 0,
        steps_json: [
          { delay_hours: 0, subject: 'Quick 15-min setup', body_text: 'Hi David...' },
          { delay_hours: 72, subject: 'Re: Quick 15-min setup', body_text: 'Bumping this...' },
        ],
        stopped_reason: 'Inbound reply detected on mailbox timeline',
        stop_reason: 'Inbound reply detected on mailbox timeline',
      },
    ];
    return NextResponse.json({
      ok: true,
      previewMode: true,
      outbound_simulated: true,
      runs,
      health: {
        total: 2,
        active: 1,
        paused: 0,
        stopped_reply: 1,
        stopped_deal_closed: 0,
        stopped_consent: 0,
        completed: 0,
        reply_pause_rate_pct: 50,
      },
    });
  }

  if (joined === 'cadences/preview-batch' && req.method === 'POST') {
    const template = getPreviewInboxBootstrap().sequence_templates.find(row => row.slug === parsedBody.sequence_slug);
    if (!template) return NextResponse.json({ ok: false, previewMode: true }, { status: 404 });
    return NextResponse.json({
      ok: true, previewMode: true, assigned: parsedBody.person_ids, skipped: [],
      template_id: template.id, template_revision: template.template_revision, template_name: template.name,
    });
  }

  if ((joined === 'cadences/enroll-batch' || joined === 'cadences/enroll-reviewed') && req.method === 'POST') {
    const personIds = Array.isArray(parsedBody.person_ids) ? parsedBody.person_ids.map(String) : [];
    const slug = String(parsedBody.sequence_slug ?? 'post_sample_followup');
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        outbound_simulated: true,
        cadence_slug: slug,
        enrolled_count: personIds.length,
        skipped_count: 0,
        enrolled: personIds.map((pid, idx) => ({
          run_id: `cad-batch-${idx + 1}`,
          person_id: pid,
          email: `contact${idx + 1}@example.com`,
          mailbox_id: idx % 2 === 0 ? '01944444-9000-7000-8000-000000000001' : '01944444-9000-7000-8000-000000000002',
          mailbox_email: idx % 2 === 0 ? 'alice@archwayai.com' : 'marcus@archwayai.com',
        })),
        skipped: [],
        mailbox_summary: [
          { mailbox_id: '01944444-9000-7000-8000-000000000001', email_address: 'alice@archwayai.com', provider: 'gmail', daily_send_cap: 100, sent_today: 12, assigned_now: Math.ceil(personIds.length / 2), remaining_after: 80 },
          { mailbox_id: '01944444-9000-7000-8000-000000000002', email_address: 'marcus@archwayai.com', provider: 'm365', daily_send_cap: 80, sent_today: 4, assigned_now: Math.floor(personIds.length / 2), remaining_after: 74 },
        ],
      },
      { status: 201 },
    );
  }

  if (joined === 'cadences/enroll' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        outbound_simulated: true,
        run: {
          id: `cad-run-${Date.now()}`,
          cadence_slug: String(parsedBody.cadence_slug ?? 'sequence'),
          mailbox_id: String(parsedBody.mailbox_id ?? ''),
          person_id: String(parsedBody.person_id ?? ''),
          deal_id: parsedBody.deal_id ?? null,
          status: 'active',
          current_step_idx: 0,
          steps_json: Array.isArray(parsedBody.steps) ? parsedBody.steps : [],
          stop_reason: null,
        },
      },
      { status: 201 },
    );
  }

  const advanceCadMatch = joined.match(/^cadences\/([^/]+)\/advance$/);

  if (advanceCadMatch && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, outbound_simulated: true, status: 'advanced', runId: advanceCadMatch[1] });
  }

  const mailboxSendMatch = joined.match(/^mailboxes\/([^/]+)\/send$/);

  if (mailboxSendMatch && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        mailbox_id: mailboxSendMatch[1],
        to_email: String(parsedBody.to_email ?? ''),
        subject: String(parsedBody.subject ?? ''),
        external_message_id: `l1_preview_${Date.now()}`,
      },
      { status: 201 },
    );
  }

  const composeEmailMatch = joined.match(/^objects\/([a-z0-9_]+)\/records\/([^/]+)\/compose-email$/);

  if (composeEmailMatch && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        provider: 'sandbox',
        transport_provider: 'sandbox',
        simulated: true,
        delivery_status: 'simulated',
        providerMessageId: `msg_prev_${Date.now()}`,
        replyTo: `reply+org_demo.d.${composeEmailMatch[2]!.slice(0, 8)}.preview123456@inbound.crm.archwayai.com`,
      },
      { status: 201 },
    );
  }

  if (joined === 'mailboxes' && req.method === 'POST') {
    const id = `01944444-9000-7000-8000-${String(Date.now()).slice(-12)}`;
    const bccAddress = `bcc+org_demo.${id}.preview00000000@inbound.crm.archwayai.com`;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        mailbox: {
          id,
          email_address: String(parsedBody.email_address ?? 'rep@archwayai.com'),
          provider: String(parsedBody.provider ?? 'bcc'),
          privacy_tier: String(parsedBody.privacy_tier ?? 'metadata_only'),
          status: 'active',
          daily_send_cap: Number(parsedBody.daily_send_cap ?? 100),
          sent_today: 0,
        },
        bcc_address: bccAddress,
      },
      { status: 201 },
    );
  }

  if (joined === 'mailboxes' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      mailboxes: [
        {
          id: 'mb-preview-1',
          email_address: 'alice@archwayai.com',
          provider: 'bcc',
          privacy_tier: 'metadata_only',
          status: 'active',
          sent_today: 4,
          daily_send_cap: 100,
          bcc_address: 'bcc+org_demo.mb-preview-1.preview00000000@inbound.crm.archwayai.com',
        },
      ],
    });
  }

  const mailboxBackfillMatch = joined.match(/^mailboxes\/([^/]+)\/backfill$/);

  if (mailboxBackfillMatch && req.method === 'GET') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        mailbox_id: mailboxBackfillMatch[1],
        job: null,
        recent_jobs: [],
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (mailboxBackfillMatch && req.method === 'POST') {
    const windowDays = Number(parsedBody.window_days ?? 90);
    const nowIso = new Date().toISOString();
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        created: true,
        job: {
          id: `bf-preview-${Date.now()}`,
          org_id: orgId,
          mailbox_id: mailboxBackfillMatch[1],
          provider: 'gmail',
          status: 'queued',
          window_days: windowDays,
          anchor_at: nowIso,
          since_at: new Date(Date.now() - windowDays * 86_400_000).toISOString(),
          max_messages: Number(parsedBody.max_messages ?? 5000),
          checkpoint_json: { provider: 'gmail', pageToken: null },
          pages_processed: 0,
          messages_scanned: 0,
          messages_imported: 0,
          messages_deduped: 0,
          contacts_matched: 0,
          retry_after_at: null,
          last_error: null,
          started_at: null,
          completed_at: null,
          created_by: actorId,
          created_at: nowIso,
          updated_at: nowIso,
        },
      },
      { status: 202, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const mailboxBackfillCtrlMatch = joined.match(/^mailboxes\/([^/]+)\/backfill\/([^/]+)\/(pause|resume|cancel)$/);

  if (mailboxBackfillCtrlMatch && req.method === 'POST') {
    const [, mailboxIdParam, jobIdParam, action] = mailboxBackfillCtrlMatch;
    const nowIso = new Date().toISOString();
    const status = action === 'pause' ? 'paused' : action === 'resume' ? 'queued' : 'cancelled';
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        mailbox_id: mailboxIdParam,
        job: {
          id: jobIdParam,
          org_id: orgId,
          mailbox_id: mailboxIdParam,
          provider: 'gmail',
          status,
          window_days: 90,
          anchor_at: nowIso,
          since_at: new Date(Date.now() - 90 * 86_400_000).toISOString(),
          max_messages: 5000,
          checkpoint_json: { provider: 'gmail', pageToken: null },
          pages_processed: 0,
          messages_scanned: 0,
          messages_imported: 0,
          messages_deduped: 0,
          contacts_matched: 0,
          retry_after_at: null,
          last_error: null,
          started_at: nowIso,
          completed_at: action === 'cancel' ? nowIso : null,
          created_by: actorId,
          created_at: nowIso,
          updated_at: nowIso,
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const mailboxVerifyRoutingMatch = joined.match(/^mailboxes\/([^/]+)\/(verify-reply-routing|reply-routing-status)$/);

  if (mailboxVerifyRoutingMatch && (req.method === 'POST' || req.method === 'GET')) {
    const [, mailboxIdParam, op] = mailboxVerifyRoutingMatch;
    const isVerify = op === 'verify-reply-routing' && req.method === 'POST';
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        mailbox_id: mailboxIdParam,
        probe_id: isVerify ? `probe-preview-${Date.now()}` : null,
        status: isVerify ? 'outbound_only_verified' : 'not_tested',
        mode: 'mailbox_sync_monitored',
        config_ok: true,
        signing_ok: false,
        outbound_ok: isVerify,
        inbound_verified: false,
        shadow_mode: true,
        reply_to_address: 'alice@archwayai.com',
        target_address: 'alice@archwayai.com',
        outbound_message_id: isVerify ? 'preview_probe_msg' : null,
        sent_at: isVerify ? new Date().toISOString() : null,
        verified_at: null,
        round_trip_ms: null,
        remediation_steps: [
          'Dedicated signed Reply-To domain is not configured; CRM monitors replies via mailbox sync. Set CRM_MAIL_REPLY_TO_DOMAIN and CRM_REPLY_SIGNING_SECRET with MX records pointing to Cloudflare Email Routing -> POST /v1/mail/inbound/reply.',
        ],
        probe: null,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (joined === 'mailboxes/imap' && req.method === 'POST') {
    const email = String(parsedBody.email_address ?? 'rep@example.com').toLowerCase();
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        sealed: true,
        binding_ref: `vault:imap_smtp/${email.replace(/[^a-z0-9._-]/g, '_')}`,
        mailbox: {
          id: `mb-imap-${Date.now()}`,
          email_address: email,
          provider: 'imap_smtp',
          privacy_tier: String(parsedBody.privacy_tier ?? 'metadata_only'),
          status: 'active',
          daily_send_cap: Number(parsedBody.daily_send_cap ?? 100),
        },
        bcc_address: `bcc+org_demo.imap.preview00000000@inbound.crm.archwayai.com`,
      },
      { status: 201 },
    );
  }

  const cadenceControlMatch = joined.match(/^cadences\/([^/]+)\/(pause|resume|cancel)$/);

  if (cadenceControlMatch && req.method === 'POST') {
    const [, runId, action] = cadenceControlMatch;
    const status = action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'cancelled';
    return NextResponse.json({
      ok: true,
      previewMode: true,
      outbound_simulated: true,
      run: {
        id: runId,
        status,
        stopped_reason: action === 'resume' ? null : `${action === 'pause' ? 'Paused' : 'Cancelled'} by operator`,
        updated_at: new Date().toISOString(),
      },
    });
  }

  if (joined === 'notifications' && req.method === 'GET') {
    const now = Date.now();
    return NextResponse.json({
      ok: true,
      previewMode: true,
      unread_count: 2,
      notifications: [
        {
          id: '01890000-0000-7000-8000-000000000901',
          kind: 'deal_room_question',
          title: 'Maya Chen asked a question on Northstar Q1 Wholesale Rollout',
          body: 'Can we confirm Net-30 invoicing starts after first pallet delivery?',
          object_slug: 'deal',
          record_id: String(DEMO_DEALS[0]?.id ?? ''),
          href: `/records/deal/${String(DEMO_DEALS[0]?.id ?? '')}`,
          read_at: null,
          created_at: new Date(now - 14 * 60_000).toISOString(),
        },
        {
          id: '01890000-0000-7000-8000-000000000902',
          kind: 'mention',
          title: 'alex mentioned you in deal activity',
          body: '@operator Please review the revised 5% volume tier before Friday close.',
          object_slug: 'deal',
          record_id: String(DEMO_DEALS[0]?.id ?? ''),
          href: `/records/deal/${String(DEMO_DEALS[0]?.id ?? '')}`,
          read_at: null,
          created_at: new Date(now - 55 * 60_000).toISOString(),
        },
        {
          id: '01890000-0000-7000-8000-000000000903',
          kind: 'quote_signed',
          title: 'Priya Raman (legal) signed Northstar Quote v1',
          body: 'Waiting on Daniel Ortiz (finance).',
          object_slug: 'deal',
          record_id: String(DEMO_DEALS[0]?.id ?? ''),
          href: `/records/deal/${String(DEMO_DEALS[0]?.id ?? '')}`,
          read_at: new Date(now - 3 * 3600_000).toISOString(),
          created_at: new Date(now - 5 * 3600_000).toISOString(),
        },
      ],
    });
  }

  if (joined === 'notifications/read' && req.method === 'POST') {
    const ids = Array.isArray(parsedBody.ids) ? parsedBody.ids.length : 0;
    return NextResponse.json({ ok: true, previewMode: true, updated: parsedBody.all ? 2 : ids });
  }

  if (joined === 'sequence-templates' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      outbound_simulated: true,
      templates: getPreviewInboxBootstrap().sequence_templates,
    });
  }

  if (joined === 'sequence-templates' && req.method === 'POST') {
    const slug = slugSchema.safeParse(parsedBody.slug);
    if (!slug.success) {
      return NextResponse.json({ ok: false, error: {
        code: 'INVALID_CADENCE_SLUG', message: 'Use 2 to 63 lowercase letters, digits or underscores, starting with a letter.',
      } }, { status: 422 });
    }
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        outbound_simulated: true,
        template: {
          id: `01890000-0000-7000-8000-${String(Date.now()).slice(-12)}`,
          slug: slug.data,
          name: String(parsedBody.name ?? 'Custom Sequence'),
          description: typeof parsedBody.description === 'string' ? parsedBody.description : null,
          status: 'active',
          stop_on_reply: parsedBody.stop_on_reply !== false,
          stop_on_deal_close: parsedBody.stop_on_deal_close !== false,
          steps_json: Array.isArray(parsedBody.steps) ? parsedBody.steps : [],
          metrics: { enrolled: 0, active: 0, replied: 0, completed: 0, opted_out: 0, reply_rate_bps: null },
        },
      },
      { status: 201 },
    );
  }

  const deleteSeqTplMatch = joined.match(/^sequence-templates\/([^/]+)$/);

  if (deleteSeqTplMatch && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, deleted: true, slug: deleteSeqTplMatch[1]! });
  }

  const threadStateMatch = joined.match(/^inbox\/threads\/([^/]+)\/state$/);

  if (threadStateMatch && req.method === 'PATCH') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      state: {
        thread_key: decodeURIComponent(threadStateMatch[1]!),
        status: String(parsedBody.status ?? 'open'),
        assignee_actor_id: parsedBody.assignee_actor_id ?? null,
        priority: String(parsedBody.priority ?? 'normal'),
        snoozed_until: parsedBody.snoozed_until ?? null,
        tags_json: Array.isArray(parsedBody.tags) ? parsedBody.tags : [],
        updated_at: new Date().toISOString(),
      },
    });
  }

  const threadNotesMatch = joined.match(/^inbox\/threads\/([^/]+)\/notes$/);

  if (threadNotesMatch && req.method === 'GET') {
    return NextResponse.json({ ok: true, previewMode: true, notes: [] });
  }

  if (threadNotesMatch && req.method === 'POST') {
    const bodyText = String(parsedBody.body_text ?? '');
    const mentions = Array.from(new Set(Array.from(bodyText.matchAll(/(?:^|\s)@([a-z0-9._-]{2,40})/gi)).map((m) => m[1]!.toLowerCase())));
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        note: {
          id: `01890000-0000-7000-8000-${String(Date.now()).slice(-12)}`,
          thread_key: decodeURIComponent(threadNotesMatch[1]!),
          author_actor_id: 'operator',
          author_name: String(parsedBody.author_name ?? 'operator'),
          body_text: bodyText,
          mentions_json: mentions,
          mentions,
          created_at: new Date().toISOString(),
        },
        mentions,
      },
      { status: 201 },
    );
  }

  const copilotMatch = joined.match(/^inbox\/threads\/([^/]+)\/copilot-draft$/);

  if (copilotMatch && req.method === 'POST') {
    const tone = String(parsedBody.tone ?? 'concise');
    const topDeal = DEMO_DEALS[0]!;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      draft: {
        subject: `Re: ${String(topDeal.title)}`,
        body_text: `Hi Maya,\n\nThanks for confirming the Net-30 requirement. We have locked in the 20-pallet Q1 tier pricing and updated the Deal Room quote so your finance team can review and e-sign directly.\n\nHappy to jump on a quick 10-minute call tomorrow if legal needs any final clarifications.\n\nBest,\nArchway Team`,
        rationale: `Grounded in the buyer thread and ${String(topDeal.title)} ($48,000, ${tone} tone). Private team notes were kept internal.`,
        suggested_next_step: 'Send reply and confirm Friday e-sign target.',
        citations: [{ id: String(topDeal.id), object_slug: 'deal', title: String(topDeal.title), href: `/records/deal/${String(topDeal.id)}` }],
        confidence: 0.91,
        ai_meta: { provider: 'deterministic', model: 'preview-copilot-v1', usedLlm: false, latencyMs: 11 },
      },
    });
  }

  if (joined === 'inbox/bootstrap' && req.method === 'GET') {
    return NextResponse.json(getPreviewInboxBootstrap());
  }

  return null;
}
