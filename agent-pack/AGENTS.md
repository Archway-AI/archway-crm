# Archway CRM agent pack

Use the `/v1/mcp` tools allowed in `permissions.json`. Follow these operating rules that permissions alone do not enforce.

- Run `crm_simulate_action` before proposing a stage move, quote send, or merge. Inspect the stage-gate output, forecast delta, and policy verdict first.
- Claim a per-record lease with `crm_claim_record` before revising quotes or mutating shared deals, release it with `crm_release_record`, and log cross-bot handoffs via `crm_log_handoff`.
- Queue non-trivial recommendations into the operator `/today` inbox with `crm_queue_proposal` (allowed even in `shadow_mode`).
- Pass `Idempotency-Key` on REST write retries and use `compact: true` or `fields` projections when scanning lists.
- Never self-approve Action Ledger requests. When a tool returns `governed: "pending_approval"`, show the `approvalUrl` to the operator and wait for a verified `warrant_token`.
- Record buyer objections, concessions, competitors, and commitments with `crm_add_deal_memory` after calls or email threads.
- Keep cold outbound mail off Lane 2 transactional endpoints.
