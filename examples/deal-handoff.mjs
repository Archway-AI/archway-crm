import assert from 'node:assert/strict';

// Keep raw responses and credentials out of diagnostics.
async function attempt(agent, name, args) {
  try {
    const { result } = await agent.callTool(name, args);
    if (result.isError === true) {
      return { code: JSON.parse(result.content[0].text).code };
    }
    return { value: result.structuredContent };
  } catch {
    return { code: 'CALL_FAILED' };
  }
}

async function call(agent, name, args) {
  const { value } = await attempt(agent, name, args);
  assert(value, `${name} did not succeed`);
  return value;
}

async function release(agent, dealId, lease) {
  const result = await call(agent, 'crm_release_record', {
    object_slug: 'deal',
    record_id: dealId,
    lease_token: lease.lease_token,
  });
  assert(result.released === true, 'lease was not released');
}

function assertLease(lease, agent, dealId) {
  assert(typeof lease.lease_token === 'string' && lease.lease_token, 'missing lease token');
  assert(lease.holder_agent_slug === agent.slug, 'unexpected lease holder');
  assert(lease.object_slug === 'deal' && lease.record_id === dealId, 'unexpected leased record');
}

export async function runHandoff({ agents, dealId }) {
  assert(agents.length === 2 && agents[0].slug !== agents[1].slug, 'two distinct agents required');
  const claimArgs = { object_slug: 'deal', record_id: dealId, purpose: 'review wholesale application' };

  // 1. Both agents race for the same deal. Either one may win.
  const claims = await Promise.all(
    agents.map(async (agent) => ({ agent, ...(await attempt(agent, 'crm_claim_record', claimArgs)) })),
  );
  const held = claims.filter((claim) => claim.value?.lease);
  const lost = claims.filter((claim) => claim.code === 'RECORD_LEASE_HELD');

  // 2. The winner leaves an addressed handoff, then releases.
  const winner = held[0]?.agent;
  const recipient = lost[0]?.agent;
  let runId;
  try {
    assert(held.length === 1 && lost.length === 1, 'expected one winner and one RECORD_LEASE_HELD');
    assertLease(held[0].value.lease, winner, dealId);

    const { run } = await call(winner, 'crm_log_handoff', {
      object_slug: 'deal',
      record_id: dealId,
      run_kind: 'handoff',
      status: 'handoff',
      summary: 'Check whether this wholesale application can move to proposal.',
      handoff_to_agent: recipient.slug,
    });
    assert(typeof run?.id === 'string' && run.id, 'handoff run has no id');
    runId = run.id;
  } finally {
    await Promise.all(held.map((claim) => release(claim.agent, dealId, claim.value.lease)));
  }

  // 3. The recipient finds that exact handoff in its own inbox.
  const { runs } = await call(recipient, 'crm_list_agent_runs', {
    handoff_to_agent: recipient.slug,
    record_id: dealId,
  });
  const handoff = runs?.find((run) => run.id === runId);
  assert(handoff, 'new handoff run not found');
  assert(handoff.agent_slug === winner.slug, 'unexpected handoff sender');
  assert(handoff.handoff_to_agent === recipient.slug, 'unexpected handoff target');
  assert(handoff.run_kind === 'handoff' && handoff.status === 'handoff', 'unexpected handoff state');
  assert(handoff.object_slug === 'deal' && handoff.record_id === dealId, 'unexpected handoff record');

  // 4. The recipient claims the handed-off deal and previews the stage move.
  const { lease } = await call(recipient, 'crm_claim_record', {
    ...claimArgs,
    record_id: handoff.record_id,
  });
  assert(lease, 'recipient received no lease');

  let preview;
  try {
    assertLease(lease, recipient, dealId);
    preview = await call(recipient, 'crm_simulate_action', {
      kind: 'stage_move',
      deal_id: handoff.record_id,
      target_stage: 'proposal',
    });
    assert(preview.dry_run === true && preview.zero_writes === true, 'preview was not a dry run');
    assert(preview.would_pass === false, 'preview was expected to fail');
    assert(preview.violations?.some((item) => item.field === 'close_date'), 'close_date violation missing');
    assert(preview.impact?.deal_id === dealId, 'unexpected preview deal');
    assert(preview.impact.to_stage === 'proposal', 'unexpected preview stage');
  } finally {
    await release(recipient, dealId, lease);
  }

  return {
    winner: handoff.agent_slug,
    recipient: handoff.handoff_to_agent,
    conflict: lost[0].code,
    missingCloseDate: preview.violations.some((item) => item.field === 'close_date'),
    wouldPass: preview.would_pass,
  };
}
