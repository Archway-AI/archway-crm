# Archway CRM agent instructions

These architectural boundaries are enforced alongside CI invariants:

1. **Apache-2.0 clean-room discipline.** Never copy, fork, or vendor AGPL/GPL/EE code (including from Twenty CRM). Keep all dependencies strictly permissive (`scripts/check-invariants.mjs` and `deny.toml`).
2. **Fail-closed Postgres 18 `FORCE ROW LEVEL SECURITY`.** Every `crm_*` table enforces `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, `org_id` regex `CHECK`, and `tenant_isolation` bound to `current_setting('app.org_id', true)`. Runtime connects exclusively as least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`).
3. **Zero raw SQL from users or LLMs.** All dynamic view queries, searches, and MCP queries compile strictly through `crates/crm-kernel` (`@archwayai/crm-kernel-wasm`).
4. **Zero plaintext third-party credentials.** Store Gmail/M365/IMAP/Resend/SES secrets behind `$secretRef` (`connect:<profile>/<binding>` or `env:...`) and never define raw credential columns in SQL.
5. **Governed AI side effects.** External email sends, quote issuance, `closed_won` transitions, bulk mutations, and record merges invoked by agents require a pre-verified Archway Action Ledger `war_v1` warrant keyed by `warrant.actionId`.
6. **Hard Estate boundaries.** Never build a DAG workflow engine (use `archway-flows`), high-volume B2C CDP (use `archway-connections`), bulk marketing blaster (use `archway-campaigns`), or support ticket SLA desk (use `archway-helpdesk`) inside `archway-crm`.
