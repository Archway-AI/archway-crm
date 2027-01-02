#!/usr/bin/env python3
"""Example 02: Python SDK (archway_crm) resumable Migration v2 workflow.

Creates a Migration v2 job, uploads a SHA-256 verified company CSV chunk,
runs deterministic dry-run planning, commits, and retrieves reconciliation.
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
from pathlib import Path

# Allow running directly from the repository root without installing the wheel.
REPO_ROOT = Path(__file__).resolve().parents[1]
SDK_PYTHON_DIR = REPO_ROOT / "packages" / "sdk-python"
if str(SDK_PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(SDK_PYTHON_DIR))

from archway_crm import ArchwayCrmClient  # noqa: E402


def run_migration_v2_example() -> dict:
    base_url = os.environ.get("ARCHWAY_CRM_API_URL", "http://127.0.0.1:4201")
    token = os.environ.get("ARCHWAY_CRM_TOKEN", "dev_bearer_token")
    org_id = os.environ.get("ARCHWAY_CRM_ORG_ID", "org_demo")

    client = ArchwayCrmClient(base_url, token, org_id=org_id)

    created = client.create_migration_job(
        "hubspot",
        options={"default_pipeline_slug": "sales", "preserve_custom_schema": True},
    )
    job_id = created["job"]["id"]

    csv_payload = "name,domain,industry\nNorthstar Labs,northstar.example,Software\n"
    file_sha256 = hashlib.sha256(csv_payload.encode("utf-8")).hexdigest()

    staged = client.upload_migration_chunk(
        job_id,
        {
            "entity_type": "company",
            "chunk_index": 0,
            "file_sha256": file_sha256,
            "row_start": 0,
            "row_count": 1,
            "payload_csv": csv_payload,
        },
    )

    plan = client.plan_migration_job(job_id, {"preserve_custom_schema": True})
    plan_body = plan["plan"]
    plan_sha256 = plan_body["plan_sha256"]
    committed = client.commit_migration_job(
        job_id,
        chunk_limit=50,
        expected_plan_sha256=plan_sha256,
    )
    reconciliation = client.get_migration_reconciliation(job_id, format="json")
    estimated_counts = plan_body.get("estimated_counts") or {}
    planned_rows = sum(
        int(counts.get("created", 0)) + int(counts.get("updated", 0))
        for counts in estimated_counts.values()
        if isinstance(counts, dict)
    )

    return {
        "ok": True,
        "example": "02-python-sdk-migration-v2",
        "job_id": job_id,
        "chunk_sha256": file_sha256,
        "chunk_status": staged["chunk"]["status"],
        "plan_sha256": plan_sha256,
        "planned_rows": planned_rows,
        "commit_status": committed["job"]["status"],
        "balanced": reconciliation["reconciliation"]["balanced"],
    }


if __name__ == "__main__":
    print(json.dumps(run_migration_v2_example(), indent=2))
