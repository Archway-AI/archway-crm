import { buildApprovalCardSlackBlocks } from '@archwayai/crm-workers';

function revisionFacts(payload: unknown) {
  const missing = {amount: 'Not known', recipient: 'Not known'};
  if (!payload || typeof payload !== 'object') return missing;
  const data = payload as Record<string, unknown>;
  if (data.autopilot !== 'pricing_objection') return missing;
  const pricing = data.pricing as Record<string, unknown> | undefined;
  const amount = typeof pricing?.total_cents === 'number' && Number.isSafeInteger(pricing.total_cents)
    && typeof pricing.currency === 'string' && /^[A-Z]{3}$/.test(pricing.currency)
    ? new Intl.NumberFormat('en-US', {
      style: 'currency', currency: pricing.currency,
      minimumFractionDigits: pricing.total_cents % 100 === 0 ? 0 : 2,
    }).format(pricing.total_cents / 100) : missing.amount;
  const recipient = typeof data.from_email === 'string' && /^[^@\s]+@[^@\s]+$/.test(data.from_email)
    ? data.from_email : missing.recipient;
  return {amount, recipient};
}

function factRows(...rows: [string, string][]) {
  return {
    type: 'section',
    fields: rows.flat().map(value => ({type: 'plain_text', text: (value.trim() || 'Not known').slice(0, 2000)})),
  };
}

// Keep machine identifiers in the callback values, outside the visible message.
export function approvalCard(proposal: Parameters<typeof buildApprovalCardSlackBlocks>[0] & {payload_json?: unknown}) {
  const blocks = buildApprovalCardSlackBlocks(proposal);
  const facts = revisionFacts(proposal.payload_json);
  const revision = proposal.action_kind === 'quote_revision';
  const quote = revision || proposal.action_kind === 'send_quote';
  return blocks.flatMap((block): Record<string, unknown>[] => {
    if (block.type === 'actions' && Array.isArray(block.elements)) {
      const labels: Record<string,string> = {
        crm_proposal_reject: 'Decline', crm_open_record: 'Open in CRM',
      };
      return [{...block,elements:block.elements.map(button=>labels[button.action_id]
        ? {...button,text:{...button.text,text:labels[button.action_id]}} : button)}];
    }
    if (block.type === 'header' && quote) {
      return [
        {type:'header',text:{type:'plain_text',text:'CRM · Slack'}},
        {type:'section',text:{type:'plain_text',text:'Quote needs a decision'}},
        revision
          ? factRows(['Quote', proposal.headline], ['Amount', facts.amount], ['Recipient', facts.recipient])
          : factRows(['Send quote', proposal.headline]),
        ...(revision ? [
          {type:'section',text:{type:'plain_text',text:'Approval records your decision. It does not send the quote.'}},
        ] : []),
      ];
    }
    if (block.type !== 'context') return [block];
    if (quote) return [];
    const action = proposal.action_kind?.trim().replace(/[_-]+/g, ' ');
    return action ? [{ type: 'context', elements: [{ type: 'plain_text', text: action }] }] : [];
  });
}

export type SlackDecisionOutcomeState = 'approved' | 'declined' | 'executed' | 'failed' | 'unknown';

function resolveDecisionOutcome(rawStatus: unknown): {
  outcome_state: SlackDecisionOutcomeState;
  label: string;
  summary: string;
} {
  const normalized = String(rawStatus || '').trim().toLowerCase();
  if (normalized === 'approved') {
    return {
      outcome_state: 'approved',
      label: 'Approved',
      summary: 'Proposal approved in CRM. Underlying action has not executed yet; open CRM to review or run execution.',
    };
  }
  if (normalized === 'declined' || normalized === 'rejected') {
    return {
      outcome_state: 'declined',
      label: 'Declined',
      summary: 'Proposal declined in CRM. No action was executed.',
    };
  }
  if (normalized === 'executed') {
    return {
      outcome_state: 'executed',
      label: 'Executed',
      summary: 'Action executed and recorded in CRM.',
    };
  }
  if (normalized === 'failed') {
    return {
      outcome_state: 'failed',
      label: 'Failed',
      summary: 'Action failed to complete. Open CRM to inspect the error and retry.',
    };
  }
  const clean = normalized.replace(/[_-]+/g, ' ');
  return {
    outcome_state: 'unknown',
    label: clean ? clean[0]!.toUpperCase() + clean.slice(1) : 'Decision unavailable',
    summary: 'Open CRM to inspect the current proposal state.',
  };
}

// Completed proposals expose a record link, never another decision button.
export function slackDecision(proposal: Record<string, unknown>, base?: string) {
  const outcome = resolveDecisionOutcome(proposal.status);
  const decision = outcome.label;
  const title = String(proposal.headline || 'CRM proposal').slice(0, 150);
  const revision = proposal.kind === 'quote_revision';
  const failureReason =
    typeof proposal.failureReason === 'string' && proposal.failureReason.trim()
      ? proposal.failureReason.trim().slice(0, 300)
      : null;
  const blocks: Record<string, unknown>[] = [
    { type: 'header', text: { type: 'plain_text', text: revision ? 'CRM · Slack' : title } },
  ];
  if (revision) {
    const by = typeof proposal.decisionName === 'string' && proposal.decisionName.trim() || 'Not known';
    const note =
      outcome.outcome_state === 'failed'
        ? failureReason
          ? `Decision failed: ${failureReason}. Open CRM to inspect.`
          : 'Decision failed. Open CRM to inspect.'
        : outcome.outcome_state === 'executed'
          ? 'Revision executed. Open CRM to inspect the delivery record.'
          : outcome.outcome_state === 'declined'
            ? 'Revision declined. No quote was sent.'
            : 'Open CRM to check the confirmed delivery result.';
    blocks.push(
      {type:'section', text:{type:'plain_text', text:title}},
      factRows(['Decision', decision], ['By', by], ['Amount', revisionFacts(proposal.payload_json).amount]),
      {type:'section', text:{type:'plain_text', text:note}},
    );
  } else {
    const detailText =
      outcome.outcome_state === 'failed' && failureReason
        ? `Action failed: ${failureReason}`
        : outcome.summary;
    blocks.push(
      { type: 'section', text: { type: 'plain_text', text: 'Decision · ' + decision } },
      { type: 'section', text: { type: 'plain_text', text: detailText } },
    );
  }
  if (base && URL.canParse(base)) {
    const url = new URL(base);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) {
      const slug = String(proposal.object_slug ?? '');
      const id = String(proposal.record_id ?? '');
      url.pathname = /^[\w-]+$/.test(slug) && /^[\w-]+$/.test(id) ? `/records/${slug}/${id}` : '/today';
      url.search = '';
      url.hash = '';
      blocks.push({ type: 'actions', elements: [
        { type: 'button', action_id: 'crm_open_record', text: { type: 'plain_text', text: 'Open in CRM' }, url: url.href },
      ] });
    }
  }
  return {
    replace_original: true,
    outcome_state: outcome.outcome_state,
    text: `${title} · ${decision}`,
    blocks,
  };
}
