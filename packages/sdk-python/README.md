# Archway CRM Python SDK

A Python client for the Archway CRM API. It needs Python 3.9 or later and has no third-party runtime dependencies. Licensed under Apache-2.0.

## Install

From the root of this repository:

```bash
pip install ./packages/sdk-python
```

## Use

```python
import os

from archway_crm import ArchwayCrmClient, ArchwayCrmError

crm = ArchwayCrmClient(
    "https://crm.example.com",
    os.environ["ARCHWAY_CRM_TOKEN"],
    org_id="org_demo",
)

deals = crm.query_records("deal", limit=10)
brief = crm.generate_meeting_prep(object_slug="deal", record_id="<deal id>")
answer = crm.ask_revenue_agent("Which deals are at risk this week?")

try:
    crm.update_record("deal", "<deal id>", {"stage_slug": "proposal"})
except ArchwayCrmError as err:
    print(err.status, err.code, err.message, err.remediation)
```

`org_id`, `actor_id` and `role` are sent as headers. The server reads them only with a standalone token.

## Idempotency and retries

Every mutating method sends an `Idempotency-Key`. The client generates one per call and reuses it when it retries a 429, 502, 503 or 504 response. If you retry a call yourself, pass the same key both times:

```python
crm.create_record("company", {"name": "Acme"}, idempotency_key="import-acme-1")
```

The MCP endpoint ignores idempotency keys, so `mcp_call_tool` retries only a 429. Set `max_retries=0` to turn retries off.

## Approvals

A stage move to `closed_won` needs an Action Ledger warrant. Pass it as `warrant_token` to `update_record`.

## Errors

Failures raise `ArchwayCrmError` with `status`, `code`, `message`, `details` and `remediation`. `status` is 0 when no response arrived, and `code` is then `TIMEOUT` or `NETWORK_ERROR`. The client does not follow redirects, because that could send your token to another host.

## MCP tools

```python
briefing = crm.mcp_call_tool("crm_get_today_briefing")
```

This returns the tool's structured result. A tool failure raises `ArchwayCrmError` with the tool's own error code.

## Test

From the root of this repository:

```bash
PYTHONPATH=packages/sdk-python python3 -m unittest discover -s packages/sdk-python/tests -v
```
