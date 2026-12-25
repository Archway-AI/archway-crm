# Archway CRM agent pack

Use the `/v1/mcp` tools allowed in `permissions.json`. Follow these operating rules that permissions alone do not enforce.

A principal can call only the tools named in its `allowed_tools`, and none by default. Mint it with the `allow` list from `permissions.json`, or a subset. The `allow` list leaves out the tools marked `require_action_ledger_warrant` under `approval_gates`; an operator adds the ones the agent needs. Agent keys write through `/v1/mcp`; most REST writes return `403 AGENT_SCOPED_TO_MCP`.

## Facts vs. Decisions

- Separate verified CRM facts (activities, quotes, deal amounts, Helpdesk tickets, lifecycle stages) from inferred recommendations or scores. Cite record IDs or timestamps when proposing changes.
- Run `crm_simulate_action` before proposing a stage move, quote send, or merge. Inspect the stage-gate output, forecast delta, and policy verdict first.
- Claim a per-record lease with `crm_claim_record` before revising quotes or mutating shared deals, release it with `crm_release_record`, and log cross-bot handoffs via `crm_log_handoff`.
- Queue non-trivial recommendations into the operator `/today` inbox with `crm_queue_proposal` (allowed even in `shadow_mode`).
- Use `compact: true` or `fields` projections when scanning lists.
- Never self-approve Action Ledger requests. When a tool returns `governed: "pending_approval"`, show the `approvalUrl` to the operator and wait for a verified `warrant_token`.
- Record buyer objections, concessions, competitors, and commitments with `crm_add_deal_memory` after calls or email threads.

## Commercial Eligibility & Outbound Interlock

- Never enroll existing customers (`lifecycle_stage = 'customer'`, active ARR, or closed-won deals) or contacts with unresolved `HIGH`/`URGENT` Helpdesk escalations into outbound sales cadences. The API and cadence worker enforce this fail-closed at both enrollment and step execution time.
- Respect `CRM_DISABLE_AUTOMATED_OUTBOUND=1` and `CRM_SHADOW_MODE=1`. When active, draft and queue proposals into `/today` only; never attempt to work around an active interlock or send cold outbound mail through Lane 2 transactional endpoints.
- Explicit non-capabilities: agents do not bypass billing or support suppression checks, do not send unapproved external email or Slack broadcasts, and do not modify production Postgres roles or RLS policies.
