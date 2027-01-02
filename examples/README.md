# Archway CRM runnable examples

Each script runs against a local Archway CRM server (`http://127.0.0.1:4201`) or any reachable instance via `ARCHWAY_CRM_API_URL` and `ARCHWAY_CRM_TOKEN`. Start a local stack with `pnpm run setup && pnpm run dev` before running against a live workspace.

## Prerequisites

- Node.js 24+ and a built workspace (`pnpm run build`).
- Python 3.10+ for the Python SDK example (zero third-party Python dependencies).

## Examples

| Script | What it runs | Command |
|---|---|---|
| `01-ts-sdk-pipeline-and-ndr.mjs` | Queries deals, paginates stage deals, creates a canonical subscription, and reads cohort NDR with `@archwayai/crm-sdk`. | `node examples/01-ts-sdk-pipeline-and-ndr.mjs` |
| `02-python-sdk-migration-v2.py` | Creates a Migration v2 job, stages a SHA-256 verified CSV chunk, runs dry-run planning, commits, and reads reconciliation with `archway_crm`. | `PYTHONPATH=packages/sdk-python python3 examples/02-python-sdk-migration-v2.py` |
| `03-mcp-agent-warrant-flow.mjs` | Connects over MCP `2025-06-18` Streamable HTTP, lists tools, calls `crm_get_saas_metrics`, and runs the warrant-gated `crm_create_subscription` proposal flow. | `node examples/03-mcp-agent-warrant-flow.mjs` |
| `04-signed-webhook-receiver.mjs` | Verifies `x-archway-signature` HMAC-SHA256 headers with `timingSafeEqual`, rejects tampered or replayed payloads, and dispatches CRM events. | `node examples/04-signed-webhook-receiver.mjs --self-test` |
| `deal-handoff.mjs` | Multi-agent lease claim and cross-bot handoff walkthrough ([deal-handoff.md](deal-handoff.md)). | `node examples/deal-handoff.mjs` |

## Verify all examples offline

Run the end-to-end test suite against an in-process loopback HTTP server:

```sh
node --test examples/examples.test.mjs
```
