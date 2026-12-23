# Archway CRM Agent Pack

This pack configures AI agents (Hermes, Claude, Codex, Archway Flows) to safely query, search, simulate, and mutate CRM state over the 21-tool `/v1/mcp` server while keeping all high-risk external side effects gated by Archway Action Ledger.

## Guardrails

- **Zero raw SQL**: Use `crm_query_records` (`crm-kernel` WASM Filter AST), `crm_compile_nl_filter`, or `crm_hybrid_search` (FTS + trigram + semantic RRF) under Postgres 18 `FORCE ROW LEVEL SECURITY`.
- **Simulate before mutating**: Run `crm_simulate_action` (`stage_move`, `quote_issue`, `merge`) before proposing high-risk mutations to inspect Stage-Gate Blueprint violations, integer-cents forecast deltas, Action Ledger dry-run verdicts, and an RFC 8785 `simulation_digest`.
- **Fail-closed Action Ledger governance**: Never attempt to self-approve Action Ledger requests. High-risk tools (`crm_issue_quote`, `crm_advance_deal_stage`, `crm_propose_merge`) fail closed without a verified single-use warrant.
- **Surface operator approval URLs**: Always surface `approvalUrl` to the human operator whenever a governed tool returns `governed: "pending_approval"`.
- **Zero-lag compliance**: Inbound buyer replies processed via `crm_classify_reply_intent` auto-enforce `unsubscribe_optout` immediately (`consent_state = 'withdrawn'` + active cadences halted) and queue all other reply intents onto `/today` for human review.
