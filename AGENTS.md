# Archway CRM agent rules

Only rules not enforced by `scripts/check-invariants.mjs`, `deny.toml`, or runtime startup checks live here.

1. Keep the repository clean-room Apache-2.0. Never copy, fork, or adapt AGPL, GPL, or EE code from Twenty CRM or other restricted projects.
2. Compile every user or agent query through `crates/crm-kernel` (`@archwayai/crm-kernel-wasm`). Never interpolate user or model text into SQL.
3. Gate agent-triggered external emails, quote sends, `closed_won` moves, bulk mutations, and merges behind a pre-verified Action Ledger `war_v1` warrant keyed by `warrant.actionId`.
4. Store third-party credentials only behind `$secretRef` (`connect:<profile>/<binding>` or `env:...`).
5. Keep estate scope strict. Build DAG workflows in `archway-flows`, B2C CDP in `archway-connections`, bulk campaigns in `archway-campaigns`, and ticket SLA desks in `archway-helpdesk`.
