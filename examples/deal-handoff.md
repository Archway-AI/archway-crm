# Two agents, one wholesale deal

A distributor asks for a proposal. Two reviewers pick up the same application. Who gets the first turn, how does the other reviewer continue, and can the deal move forward?

The [walkthrough](deal-handoff.mjs) uses two scripted clients with separate CRM principals. The [integration test](../apps/api/test/agent-default-deny-live-pg.test.mjs) runs the real MCP handler in process against PostgreSQL 18. It needs no model provider, HTTP server, Console or external approval service.

## Run it

Use a checkout with the [contributor prerequisites](../CONTRIBUTING.md#requirements) and the Rust target `wasm32-unknown-unknown`. From the repository root, build the API and its dependencies once.

```sh
pnpm install --frozen-lockfile
pnpm run wasm:build
pnpm --filter '@archwayai/crm-api...' build
```

Set `CRM_TEST_DATABASE_URL` in your shell to a **disposable PostgreSQL 18 test cluster** with a test administrator that can create databases and roles. The suite creates and removes a scratch database and login. Never point it at shared or production data. See [database test setup](../docs/database.md#6-live-postgresql-18-contract-verification-gate).

```sh
CRM_REQUIRE_PG=1 CRM_LIVE_DOMAIN_ENRICH=0 node --test --test-name-pattern='two agents hand off' apps/api/test/agent-default-deny-live-pg.test.mjs
```

Look for one passing test, zero skips and this diagnostic. Either reviewer can win.

```text
reviewer_b claimed the deal. reviewer_a saw RECORD_LEASE_HELD and received the handoff. Proposal preview found a missing close_date. Deal and history unchanged. 0 active leases.
```

## Follow the handoff

Each reviewer has the `rep` role and `shadow_mode` autonomy. The test checks each principal's `tools/list` against exactly the five tools below.

| Step | MCP call | Observed outcome |
| --- | --- | --- |
| Claim | Both call `crm_claim_record` for the same deal | One wins. The other sees the specific tool error `RECORD_LEASE_HELD`. Any other failure stops the example. |
| Hand off | Winner calls `crm_log_handoff` and `crm_release_record` | The addressed run persists after the first lease ends. |
| Resume | Recipient calls `crm_list_agent_runs` and `crm_claim_record` | It checks the run ID, sender, recipient and record, then takes its own lease. |
| Preview | Recipient calls `crm_simulate_action` and `crm_release_record` | CRM reports why the proposal would fail. A missing close date is one reason. The deal stays at `inbound_application`. |

The owner independently reads the active holder before handoff, between leases and before preview. It verifies one addressed run, no remaining lease and identical deal and history after the exercise. Fixture setup, claims and handoffs write local state. Only the stage move is a dry run.

## Adapt it

`runHandoff({ agents, dealId })` takes two entries with a `slug` and a `callTool(name, args)` function returning the full JSON-RPC response. This matches the [TypeScript SDK](../packages/sdk/src/index.ts). Keep each client's credentials and lease tokens private. Check the MCP result even when the HTTP request succeeds.

The example assumes the supplied synthetic wholesale deal and its known preview outcome. The coordinator waits for both claims and passes the handoff ID in memory. Leases coordinate cooperating clients. They confer no approval and do not make the handoff atomic. A third participant could claim the deal between turns. If a call is interrupted, check the owner's active leases and recorded runs before deciding whether to resume. The example has no automatic retries or external delivery.
