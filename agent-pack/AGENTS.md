# Archway CRM agent pack

Use the `/v1/mcp` tools allowed in `permissions.json`. Follow these operating rules that permissions alone do not enforce.

- Run `crm_simulate_action` before proposing a stage move, quote send, or merge. Inspect the stage-gate output, forecast delta, and policy verdict first.
- Never self-approve Action Ledger requests. When a tool returns `governed: "pending_approval"`, show the `approvalUrl` to the operator and wait for a verified `warrant_token`.
- Record buyer objections, concessions, competitors, and commitments with `crm_add_deal_memory` after calls or email threads.
- Keep cold outbound mail off Lane 2 transactional endpoints.
