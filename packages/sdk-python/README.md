# Archway CRM Python SDK

A Python client for the Archway CRM API. It needs Python 3.10 or later and has no third-party runtime dependencies. Licensed under Apache-2.0.

## Install

Activate a Python virtual environment. Run the examples from the repository root.

```bash
python3 -m pip install ./packages/sdk-python
```

## Query the seeded workspace

Follow the [standalone quickstart](../../README.md#quickstart) to start CRM with `--seed`. This command reads the local token from the generated `deploy/.env` and requests read-only access. It prints company names from the default `b2b-core` seed, including `Acme Cloud Systems`.

```bash
ARCHWAY_CRM_TOKEN="$(sed -n 's/^ARCHWAY_CRM_TOKEN=//p' deploy/.env)" python3 - <<'PY'
import os

from archway_crm import ArchwayCrmClient

crm = ArchwayCrmClient(
    "http://127.0.0.1:4201",
    os.environ["ARCHWAY_CRM_TOKEN"],
    org_id="org_demo",
    role="read_only",
)
companies = crm.query_records("company", fields=["name"], limit=10)
for company in companies["rows"]:
    print(company["name"])
PY
```

Only the standalone token lets you select `org_id`, `actor_id`, and `role` through request headers. Keep this token private. It defaults to the admin role.

## Query companies with a scoped agent key

Agent keys have no MCP tools by default. Ask your administrator to include `crm_query_records` in the agent's `allowed_tools`. Set `CRM_API_URL` to your test API origin, such as `http://127.0.0.1:4201` for local CRM. Supply `ARCHWAY_CRM_AGENT_KEY` through your secret manager.

```bash
python3 - <<'PY'
import os

from archway_crm import ArchwayCrmClient

agent = ArchwayCrmClient(os.environ["CRM_API_URL"], os.environ["ARCHWAY_CRM_AGENT_KEY"])
companies = agent.mcp_call_tool(
    "crm_query_records",
    {"object": "company", "fields": ["name"], "limit": 10},
)
print(len(companies["rows"]), "companies returned")
PY
```

`mcp_call_tool` returns the tool's structured result. If the tool is missing from the allowlist, the SDK raises `ArchwayCrmError` with code `TOOL_NOT_ALLOWED` even when the HTTP status is 200.

Scoped agents must use MCP for writes. Calls to the REST methods `generate_meeting_prep`, `ask_revenue_agent`, and `update_record` return HTTP 403 with an agent key. Use the corresponding MCP tools `crm_generate_meeting_prep`, `crm_ask_revenue_agent`, and `crm_update_record` when permitted.

## Idempotency and retries

Each REST write sends an `Idempotency-Key`. The client generates one per call and reuses it when it retries a 429, 502, 503, or 504 response. For manual retries, pass the same `idempotency_key` on the first attempt and each retry of that write.

The MCP endpoint ignores idempotency keys, so `mcp_call_tool` retries only a 429. Set `max_retries=0` to turn retries off.

## Approvals

A stage move to `closed_won` needs an Action Ledger warrant. Pass it as `warrant_token` to `update_record` for a REST write. Scoped agents use the `crm_advance_deal_stage` tool with `deal_id`, `stage_slug`, and `warrant_token`.

## Errors

Failures raise `ArchwayCrmError` with `status`, `code`, `message`, `details` and `remediation`. `status` is 0 when no response arrived, and `code` is then `TIMEOUT` or `NETWORK_ERROR`. The client does not follow redirects, because that could send your token to another host.

## Test

Run the SDK tests from the repository root.

```bash
PYTHONPATH=packages/sdk-python python3 -m unittest discover -s packages/sdk-python/tests -v
```
