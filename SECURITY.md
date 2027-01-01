# Security Policy

## Reporting a Vulnerability

Report security or tenant-isolation issues privately:
- GitHub Private Vulnerability Reporting on `Archway-AI/archway-crm`
- Email: `security@archwayai.com`

## Security Boundaries and Invariants

1. **Postgres 18 `FORCE ROW LEVEL SECURITY`:** Every `crm_*` table (94 tenant tables across migrations `0001` through `0031`) enforces `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` scoped to `(SELECT public.archway_org_id())`. The API connects exclusively as non-privileged `crm_app` (`NOSUPERUSER NOBYPASSRLS`) and asserts non-ownership at startup. `crm_audit_events` and `crm_config_revisions` are append-only (`SELECT, INSERT` only + `BEFORE UPDATE OR DELETE OR TRUNCATE` triggers).
2. **Zero Raw SQL Compilation:** All dynamic queries compile exclusively through `crates/crm-kernel` with strict identifier allowlists, parameterized `$N` values, AST depth `<= 10`, node limit `<= 64`, prototype-key blocking, and team/visibility predicate injection.
3. **Zero Plaintext Third-Party Secrets:** OAuth tokens and provider API keys exist only behind `$secretRef` (`connect:<profile>/<binding>` or `env:...`). Config packs, payloads, and audit records run `scanRawSecrets`.
4. **Action Ledger AI Governance:** Agent-initiated external emails, quote issuances, `closed_won` transitions, bulk mutations, and merges require a verified single-use `war_v1` warrant from Archway Action Ledger with `Idempotency-Key: warrant.actionId`.
5. **Email Lane Policy:** Resend and Amazon SES transports are strictly for transactional/portal/quote/team-alias mail and reject cold-outbound campaign sends.
