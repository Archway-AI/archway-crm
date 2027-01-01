# Security Policy

## Reporting a Vulnerability

Report security or tenant-isolation issues privately:
- GitHub Private Vulnerability Reporting on `Archway-AI/archway-crm`
- Email: `security@archwayai.com`

## Security Boundaries and Invariants

1. **Postgres 18 `FORCE ROW LEVEL SECURITY`:** Every `crm_*` table (98 tenant tables across migrations `0001` through `0034`) enforces `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` scoped to `(SELECT public.archway_org_id())`. The API connects exclusively as non-privileged `crm_app` (`NOSUPERUSER NOBYPASSRLS`) and asserts non-ownership at startup. `crm_audit_events` and `crm_config_revisions` are append-only (`SELECT, INSERT` only + `BEFORE UPDATE OR DELETE OR TRUNCATE` triggers).
2. **Zero Raw SQL Compilation:** All dynamic queries compile exclusively through `crates/crm-kernel` with strict identifier allowlists, parameterized `$N` values, AST depth `<= 10`, node limit `<= 64`, prototype-key blocking, and team/visibility predicate injection.
3. **Zero Plaintext Third-Party Secrets:** OAuth tokens and provider API keys exist only behind `$secretRef` (`connect:<profile>/<binding>` or `env:...`) or AES-256-GCM AAD-bound ciphertext sealed with `CRM_VAULT_MASTER_KEY` in `crm_oauth_sealed_bindings`. Config packs, payloads, and audit records run `scanRawSecrets`.
4. **Action Ledger AI Governance and Cross-Process Budgets:** Agent-initiated external emails, quote issuances, `closed_won` transitions, bulk mutations, and merges require a verified single-use `war_v1` (or standalone local `war_local_v1`) warrant with `Idempotency-Key: warrant.actionId`. Per-agent hourly mutation budgets are enforced atomically across API instances and restarts in PostgreSQL (`crm_agent_mutation_budgets`), interrupted REST writes whose receipts cannot be persisted enter a non-reclaimable `receipt_uncertain` state (`409 IDEMPOTENCY_RECEIPT_UNCERTAIN`), outbound mailbox sends record durable intents in `crm_outbound_mail_intents` (`409 MAILBOX_SEND_DELIVERY_UNCERTAIN` on retry after post-acceptance local write failures), and per-mailbox daily send caps reserve capacity atomically in `crm_mailbox_daily_sends`.
5. **Email Lane Policy, Booking Safety, and Hosted URL Preflight:** Resend and Amazon SES transports are restricted to transactional, portal, quote, and team-alias mail and reject cold-outbound campaign sends. Booking confirmation emails wait until external calendar event creation succeeds. Hosted deployments validate canonical `CRM_PUBLIC_BASE_URL`, `CRM_APP_URL`, and `CRM_PORTALS_URL` at startup and fail fast if customer-facing or provider-facing URLs resolve to loopback. See [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md) for current operational bounds and pre-deployment gates.
