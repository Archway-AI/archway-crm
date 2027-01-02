"""Archway CRM Wave 11-12 endpoints (stage pagination, reversible merges, list attributes,
Migration v2, canonical SaaS metrics & subscriptions, mailbox reply-routing & backfill).

Uses only the Python standard library.
"""

from __future__ import annotations

import urllib.parse
import uuid
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, TypedDict, Union

Json = Dict[str, Any]


class MigrationV2JobOptions(TypedDict, total=False):
    default_pipeline_slug: str
    number_format: str
    date_format: str
    timezone: str
    confirm_ambiguous_matches: bool
    create_missing_custom_fields: bool
    preserve_custom_schema: bool
    dedupe_strategy: str
    owner_map: Dict[str, str]
    pipeline_map: Dict[str, str]
    stage_map: Dict[str, str]
    column_maps: Dict[str, Dict[str, str]]
    target_list_name: str
    list_name: str
    list_filename: str
    manifest: Dict[str, Dict[str, int]]


class MigrationContentFidelitySummary(TypedDict, total=False):
    total_rows_with_body: int
    preserved_rows: int
    unchanged_rows: int
    normalized_rows: int
    truncated_rows: int
    rejected_over_limit_rows: int
    original_body_length: int
    stored_body_length: int
    max_original_body_length: int
    max_stored_body_length: int
    content_preserved: bool


class MigrationV2ReconciliationItemRow(TypedDict, total=False):
    entity_type: str
    chunk_index: Optional[int]
    source_row_number: Optional[int]
    action: str
    reason_code: Optional[str]
    source_external_id: Optional[str]
    record_id: Optional[str]
    error_message: Optional[str]
    commit_status: str
    match_reason: Optional[str]
    changed_fields: List[str]
    warnings: List[str]
    consent_effect: Optional[str]
    identity_source_columns: Dict[str, str]
    source_column: Optional[str]
    original_body_length: Optional[int]
    stored_body_length: Optional[int]
    content_preserved: Optional[bool]


class MigrationReconciliationReport(TypedDict, total=False):
    job_id: str
    source: str
    status: str
    committed_at: Optional[str]
    rolled_back_at: Optional[str]
    file_hashes: Dict[str, Any]
    before_totals: Dict[str, Any]
    after_totals: Dict[str, Any]
    deltas: Dict[str, int]
    deal_pipeline_totals: Dict[str, Any]
    totals_by_entity: Dict[str, Dict[str, Any]]
    withdrawn_addresses: Dict[str, Any]
    orphaned_associations: List[Dict[str, Any]]
    conflicts: List[Dict[str, Any]]
    unmapped_owners: List[str]
    stage_distribution: List[Dict[str, Any]]
    custom_fields_registered: List[Dict[str, Any]]
    unconfirmed_chunks: int
    remaining_chunks: int
    balanced: bool
    clean: bool
    plan_sha256: Optional[str]
    content_fidelity: MigrationContentFidelitySummary
    items: List[MigrationV2ReconciliationItemRow]
    skipped_conflicts: List[Dict[str, Any]]
    warnings: List[str]


def _segment(value: str) -> str:
    """Escapes one path segment."""
    if not value or value in (".", ".."):
        raise ValueError(f"Invalid path value {value!r}")
    return urllib.parse.quote(value, safe="")


def _present(**values: Any) -> Json:
    """Drops arguments the caller left out."""
    return {key: value for key, value in values.items() if value is not None}


class Wave12Mixin:
    """Adds Wave 11-12 endpoints to a class providing ``ArchwayCrmClient._request``."""

    _request: Callable[..., Json]
    _request_text: Callable[..., str]

    def _w12_write(
        self,
        method: str,
        path: str,
        body: Optional[Mapping[str, Any]],
        idempotency_key: Optional[str],
    ) -> Json:
        return self._request(
            method,
            path,
            body,
            headers={"Idempotency-Key": idempotency_key or str(uuid.uuid4())},
        )

    # -- Pipeline stage pagination ----------------------------------------

    def get_pipeline_stage_deals(
        self,
        pipeline_slug: str,
        stage_slug: str,
        *,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        sort: Optional[str] = None,
        owner_id: Optional[str] = None,
        q: Optional[str] = None,
        rotting_only: Optional[bool] = None,
    ) -> Json:
        query = _present(
            limit=limit,
            cursor=cursor,
            sort=sort,
            owner_id=owner_id,
            q=q,
            rotting_only=("true" if rotting_only else "false") if rotting_only is not None else None,
        )
        path = f"/v1/pipelines/{_segment(pipeline_slug)}/stages/{_segment(stage_slug)}/deals"
        return self._request("GET", path, query=query or None)

    # -- Reversible record merges -----------------------------------------

    def list_record_merges(
        self,
        *,
        object_slug: Optional[str] = None,
        record_id: Optional[str] = None,
        status: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> Json:
        query = _present(object_slug=object_slug, record_id=record_id, status=status, limit=limit)
        return self._request("GET", "/v1/records/merges", query=query or None)

    def undo_record_merge(
        self,
        merge_id: str,
        *,
        reason: Optional[str] = None,
        force: Optional[bool] = None,
        force_overwrite_modified: Optional[bool] = None,
        warrant_token: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        body = _present(
            reason=reason,
            force=force,
            force_overwrite_modified=force_overwrite_modified,
            warrant_token=warrant_token,
        )
        return self._w12_write("POST", f"/v1/records/merges/{_segment(merge_id)}/undo", body, idempotency_key)

    # -- Curated lists & typed per-list attributes ------------------------

    def list_lists(self) -> Json:
        return self._request("GET", "/v1/lists")

    def get_list(self, slug: str) -> Json:
        return self._request("GET", f"/v1/lists/{_segment(slug)}")

    def update_list_attributes(
        self,
        slug: str,
        attributes_schema: Sequence[Mapping[str, Any]],
        *,
        name: Optional[str] = None,
        description: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        body: Json = {"attributes_schema": list(attributes_schema)}
        if name is not None:
            body["name"] = name
        if description is not None:
            body["description"] = description
        return self._w12_write("PATCH", f"/v1/lists/{_segment(slug)}/attributes", body, idempotency_key)

    def list_list_entries(
        self,
        slug: str,
        *,
        sort_by: Optional[str] = None,
        sort_dir: Optional[str] = None,
        filter_attr: Optional[str] = None,
        filter_value: Optional[str] = None,
    ) -> Json:
        query = _present(
            sort_by=sort_by,
            sort_dir=sort_dir,
            filter_attr=filter_attr,
            filter_value=filter_value,
        )
        return self._request("GET", f"/v1/lists/{_segment(slug)}/entries", query=query or None)

    def upsert_list_entry(
        self,
        slug: str,
        record_id: str,
        *,
        entry_values: Optional[Mapping[str, Any]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        body = _present(record_id=record_id, entry_values=entry_values)
        return self._w12_write("POST", f"/v1/lists/{_segment(slug)}/entries", body, idempotency_key)

    def patch_list_entry_values(
        self,
        slug: str,
        record_id: str,
        entry_values: Mapping[str, Any],
        *,
        mode: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        body = _present(entry_values=entry_values, mode=mode)
        path = f"/v1/lists/{_segment(slug)}/entries/{_segment(record_id)}"
        return self._w12_write("PATCH", path, body, idempotency_key)

    def delete_list_entry(
        self,
        slug: str,
        record_id: str,
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = f"/v1/lists/{_segment(slug)}/entries/{_segment(record_id)}"
        return self._w12_write("DELETE", path, None, idempotency_key)

    # -- Migration v2 resumable multi-entity import -----------------------

    def list_migration_jobs(
        self,
        *,
        status: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> Json:
        query = _present(status=status, limit=limit)
        return self._request("GET", "/v1/migrations/jobs", query=query or None)

    def create_migration_job(
        self,
        source: str,
        *,
        options: Optional[Mapping[str, Any]] = None,
        timezone: Optional[str] = None,
        target_list_name: Optional[str] = None,
        list_name: Optional[str] = None,
        list_filename: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        merged_options: Json = dict(options) if options is not None else {}
        for key, val in (
            ("timezone", timezone),
            ("target_list_name", target_list_name),
            ("list_name", list_name),
            ("list_filename", list_filename),
        ):
            if val is not None:
                merged_options[key] = val
        body = _present(source=source, options=merged_options if merged_options or options is not None else None)
        return self._w12_write("POST", "/v1/migrations/jobs", body, idempotency_key)

    def get_migration_job(self, job_id: str) -> Json:
        return self._request("GET", f"/v1/migrations/jobs/{_segment(job_id)}")

    def upload_migration_chunk(
        self,
        job_id: str,
        chunk: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._w12_write(
            "POST", f"/v1/migrations/jobs/{_segment(job_id)}/chunks", chunk, idempotency_key
        )

    def plan_migration_job(
        self,
        job_id: str,
        options: Optional[Mapping[str, Any]] = None,
        *,
        timezone: Optional[str] = None,
        target_list_name: Optional[str] = None,
        list_name: Optional[str] = None,
        list_filename: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        body: Json = dict(options) if options is not None else {}
        for key, val in (
            ("timezone", timezone),
            ("target_list_name", target_list_name),
            ("list_name", list_name),
            ("list_filename", list_filename),
        ):
            if val is not None:
                body[key] = val
        return self._w12_write(
            "POST", f"/v1/migrations/jobs/{_segment(job_id)}/plan", body, idempotency_key
        )

    def commit_migration_job(
        self,
        job_id: str,
        *,
        chunk_limit: Optional[int] = None,
        expected_plan_sha256: Optional[str] = None,
        warrant_token: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        body = _present(
            chunk_limit=chunk_limit,
            expected_plan_sha256=expected_plan_sha256,
            warrant_token=warrant_token,
        )
        return self._w12_write(
            "POST", f"/v1/migrations/jobs/{_segment(job_id)}/commit", body, idempotency_key
        )

    def get_migration_reconciliation(
        self,
        job_id: str,
        *,
        format: Optional[str] = None,
    ) -> Union[Json, str]:
        path = f"/v1/migrations/jobs/{_segment(job_id)}/reconciliation"
        query = _present(format=format)
        if format == "csv":
            return self._request_text("GET", path, query=query)
        return self._request("GET", path, query=query or None)

    def rollback_migration_job(
        self,
        job_id: str,
        *,
        reason: Optional[str] = None,
        force: Optional[bool] = None,
        skip_modified: Optional[bool] = None,
        force_skip_modified: Optional[bool] = None,
        dry_run: Optional[bool] = None,
        warrant_token: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        body = _present(
            reason=reason,
            force=force,
            skip_modified=skip_modified,
            force_skip_modified=force_skip_modified,
            dry_run=dry_run,
            warrant_token=warrant_token,
        )
        return self._w12_write(
            "POST", f"/v1/migrations/jobs/{_segment(job_id)}/rollback", body, idempotency_key
        )

    def purge_migration_staged_payloads(
        self,
        job_id: str,
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._w12_write(
            "DELETE",
            f"/v1/migrations/jobs/{_segment(job_id)}/staged-payloads",
            None,
            idempotency_key,
        )

    # -- Canonical SaaS metrics & subscriptions ---------------------------

    def get_saas_metrics(
        self,
        *,
        start_date: Optional[str] = None,
        end_date: Optional[str] = None,
        cohort_grain: Optional[str] = None,
        currency: Optional[str] = None,
    ) -> Json:
        query = _present(
            start_date=start_date,
            end_date=end_date,
            cohort_grain=cohort_grain,
            currency=currency,
        )
        return self._request("GET", "/v1/analytics/saas-metrics", query=query or None)

    def list_subscriptions(
        self,
        *,
        company_id: Optional[str] = None,
        status: Optional[str] = None,
        currency: Optional[str] = None,
        renewing_within_days: Optional[int] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> Json:
        query = _present(
            company_id=company_id,
            status=status,
            currency=currency,
            renewing_within_days=renewing_within_days,
            limit=limit,
            cursor=cursor,
        )
        return self._request("GET", "/v1/subscriptions", query=query or None)

    def create_subscription(
        self,
        subscription: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._w12_write("POST", "/v1/subscriptions", subscription, idempotency_key)

    def get_subscription(self, subscription_id: str) -> Json:
        return self._request("GET", f"/v1/subscriptions/{_segment(subscription_id)}")

    def create_subscription_revision(
        self,
        subscription_id: str,
        revision: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._w12_write(
            "POST",
            f"/v1/subscriptions/{_segment(subscription_id)}/revisions",
            revision,
            idempotency_key,
        )

    # -- Mailbox reply-routing self-test & historical backfill ------------

    def verify_mailbox_reply_routing(
        self,
        mailbox_id: str,
        *,
        target_address: Optional[str] = None,
        ttl_minutes: Optional[int] = None,
        warrant_token: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        body = _present(
            target_address=target_address,
            ttl_minutes=ttl_minutes,
            warrant_token=warrant_token,
        )
        return self._w12_write(
            "POST", f"/v1/mailboxes/{_segment(mailbox_id)}/verify-reply-routing", body, idempotency_key
        )

    def get_mailbox_reply_routing_status(self, mailbox_id: str) -> Json:
        return self._request("GET", f"/v1/mailboxes/{_segment(mailbox_id)}/reply-routing-status")

    def start_mailbox_backfill(
        self,
        mailbox_id: str,
        window_days: int,
        *,
        anchor_at: Optional[str] = None,
        max_messages: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        body = _present(window_days=window_days, anchor_at=anchor_at, max_messages=max_messages)
        return self._w12_write(
            "POST", f"/v1/mailboxes/{_segment(mailbox_id)}/backfill", body, idempotency_key
        )

    def get_mailbox_backfill_status(self, mailbox_id: str) -> Json:
        return self._request("GET", f"/v1/mailboxes/{_segment(mailbox_id)}/backfill")

    def pause_mailbox_backfill(
        self, mailbox_id: str, job_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        path = f"/v1/mailboxes/{_segment(mailbox_id)}/backfill/{_segment(job_id)}/pause"
        return self._w12_write("POST", path, {}, idempotency_key)

    def resume_mailbox_backfill(
        self, mailbox_id: str, job_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        path = f"/v1/mailboxes/{_segment(mailbox_id)}/backfill/{_segment(job_id)}/resume"
        return self._w12_write("POST", path, {}, idempotency_key)

    def cancel_mailbox_backfill(
        self, mailbox_id: str, job_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        path = f"/v1/mailboxes/{_segment(mailbox_id)}/backfill/{_segment(job_id)}/cancel"
        return self._w12_write("POST", path, {}, idempotency_key)
