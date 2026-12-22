# Archway CRM Agent Pack

This pack configures AI agents (Hermes, Claude, Codex, Archway Flows) to safely read CRM state, execute atomic composite updates, and propose high-risk external side effects under Archway Action Ledger governance.

## Guardrails

- Never emit raw SQL; all queries compile via `crm_query_records` (`crm-kernel` WASM Filter AST).
- Never attempt to self-approve Action Ledger requests.
- Always surface `approvalUrl` to the human operator when `crm_issue_quote` returns `governed: "pending_approval"`.
