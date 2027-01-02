"""Archway CRM extended core platform endpoints for 100% bidirectional OpenAPI 3.1 parity.

Uses only the Python standard library.
"""

from __future__ import annotations

import urllib.parse
import uuid
from typing import Any, Callable, Dict, Mapping, Optional, Union

Json = Dict[str, Any]


def _segment(value: str) -> str:
    """Escapes one path segment."""
    if not value or value in (".", ".."):
        raise ValueError(f"Invalid path value {value!r}")
    return urllib.parse.quote(value, safe="")


def _present(**values: Any) -> Json:
    """Drops arguments the caller left out."""
    return {key: value for key, value in values.items() if value is not None}


class PlatformExtendedMixin:
    """Adds all remaining authenticated core platform endpoints to :class:`ArchwayCrmClient`."""

    _request: Callable[..., Json]

    def _ext_write(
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

    # -- Auth, standalone users & Action Ledger warrants ------------------

    def get_auth_me(self) -> Json:
        return self._request("GET", "/v1/auth/me")

    def list_standalone_users(self) -> Json:
        return self._request("GET", "/v1/auth/standalone/users")

    def create_standalone_user(
        self, user: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/auth/standalone/users", user, idempotency_key)

    def list_pending_warrants(
        self, *, status: Optional[str] = None, limit: Optional[int] = None
    ) -> Json:
        query = _present(status=status, limit=limit)
        return self._request("GET", "/v1/warrants/pending", query=query or None)

    def get_warrant(self, action_id: str) -> Json:
        return self._request("GET", f"/v1/warrants/{_segment(action_id)}")

    def approve_warrant(
        self, action_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", f"/v1/warrants/{_segment(action_id)}/approve", {}, idempotency_key)

    def reject_warrant(
        self,
        action_id: str,
        *,
        reason: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        body = _present(reason=reason)
        return self._ext_write("POST", f"/v1/warrants/{_segment(action_id)}/reject", body, idempotency_key)

    # -- Config, briefing, metadata & pipeline boards ---------------------

    def get_config(self) -> Json:
        return self._request("GET", "/v1/config")

    def put_config(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("PUT", "/v1/config", payload, idempotency_key)

    def get_today_briefing(self) -> Json:
        return self._request("GET", "/v1/today")

    def get_metadata(self) -> Json:
        return self._request("GET", "/v1/metadata")

    def get_pipeline_board(
        self,
        *,
        pipeline: Optional[str] = None,
        stage_limit: Optional[int] = None,
        sort: Optional[str] = None,
        owner_id: Optional[str] = None,
        q: Optional[str] = None,
        rotting_only: Optional[bool] = None,
    ) -> Json:
        query = _present(
            pipeline=pipeline,
            stage_limit=stage_limit,
            sort=sort,
            owner_id=owner_id,
            q=q,
            rotting_only=("true" if rotting_only else "false") if rotting_only is not None else None,
        )
        return self._request("GET", "/v1/pipelines/board", query=query or None)

    def get_pipeline_board_by_slug(
        self,
        slug: str,
        *,
        stage_limit: Optional[int] = None,
        sort: Optional[str] = None,
        owner_id: Optional[str] = None,
        q: Optional[str] = None,
        rotting_only: Optional[bool] = None,
    ) -> Json:
        query = _present(
            stage_limit=stage_limit,
            sort=sort,
            owner_id=owner_id,
            q=q,
            rotting_only=("true" if rotting_only else "false") if rotting_only is not None else None,
        )
        return self._request("GET", f"/v1/pipelines/{_segment(slug)}/board", query=query or None)

    def request_deal_stage_approval(
        self,
        deal_id: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._ext_write(
            "POST", f"/v1/deals/{_segment(deal_id)}/request-stage-approval", payload, idempotency_key
        )

    # -- Records upsert, history, email, docs, enrichment & links ---------

    def upsert_record(
        self,
        object_slug: str,
        unique_field: str,
        value: str,
        data: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = f"/v1/objects/{_segment(object_slug)}/upsert/{_segment(unique_field)}/{_segment(value)}"
        return self._ext_write("PUT", path, data, idempotency_key)

    def batch_upsert_records(
        self,
        object_slug: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = f"/v1/objects/{_segment(object_slug)}/batch/upsert"
        return self._ext_write("POST", path, payload, idempotency_key)

    def get_record_history(
        self,
        object_slug: str,
        record_id: str,
        *,
        field: Optional[str] = None,
    ) -> Json:
        path = f"/v1/objects/{_segment(object_slug)}/records/{_segment(record_id)}/history"
        return self._request("GET", path, query=_present(field=field) or None)

    def compose_record_email(
        self,
        object_slug: str,
        record_id: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = f"/v1/objects/{_segment(object_slug)}/records/{_segment(record_id)}/compose-email"
        return self._ext_write("POST", path, payload, idempotency_key)

    def list_record_documents(self, object_slug: str, record_id: str) -> Json:
        path = f"/v1/objects/{_segment(object_slug)}/records/{_segment(record_id)}/documents"
        return self._request("GET", path)

    def attach_record_document(
        self,
        object_slug: str,
        record_id: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = f"/v1/objects/{_segment(object_slug)}/records/{_segment(record_id)}/documents"
        return self._ext_write("POST", path, payload, idempotency_key)

    def enrich_record(
        self,
        object_slug: str,
        record_id: str,
        payload: Optional[Mapping[str, Any]] = None,
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = f"/v1/objects/{_segment(object_slug)}/records/{_segment(record_id)}/enrich"
        return self._ext_write("POST", path, payload or {}, idempotency_key)

    def execute_composite(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/composite", payload, idempotency_key)

    def create_record_link(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/records/links", payload, idempotency_key)

    def delete_record_link(
        self, link_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("DELETE", f"/v1/records/links/{_segment(link_id)}", None, idempotency_key)

    def create_activity(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/activities", payload, idempotency_key)

    def create_task(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/tasks", payload, idempotency_key)

    def update_task(
        self,
        task_id: str,
        patch: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._ext_write("PATCH", f"/v1/tasks/{_segment(task_id)}", patch, idempotency_key)

    # -- Bulk imports & lead routing --------------------------------------

    def run_bulk_job(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/bulk/jobs", payload, idempotency_key)

    def import_csv(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/bulk/csv", payload, idempotency_key)

    def import_csv_chunked(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/bulk/csv/chunked", payload, idempotency_key)

    def list_csv_import_manifests(
        self,
        *,
        object_slug: Optional[str] = None,
        file_sha256: Optional[str] = None,
        unique_field: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> Json:
        query = _present(
            object_slug=object_slug,
            file_sha256=file_sha256,
            unique_field=unique_field,
            limit=limit,
        )
        return self._request("GET", "/v1/bulk/csv/manifests", query=query or None)

    def rollback_csv_import_manifest(
        self,
        manifest_id: str,
        payload: Optional[Mapping[str, Any]] = None,
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._ext_write(
            "POST", f"/v1/bulk/csv/manifests/{_segment(manifest_id)}/rollback", payload or {}, idempotency_key
        )

    def import_migrate(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/import/migrate", payload, idempotency_key)

    def route_inbound_lead(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/routing/inbound", payload, idempotency_key)

    # -- Quotes, CPQ catalog, FX rates, quotas & analytics ----------------

    def create_quote(
        self,
        deal_id: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._ext_write("POST", f"/v1/deals/{_segment(deal_id)}/quotes", payload, idempotency_key)

    def decide_quote(
        self,
        quote_id: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._ext_write("POST", f"/v1/quotes/{_segment(quote_id)}/decide", payload, idempotency_key)

    def issue_quote(
        self,
        quote_id: str,
        payload: Optional[Mapping[str, Any]] = None,
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._ext_write(
            "POST", f"/v1/quotes/{_segment(quote_id)}/issue", payload or {}, idempotency_key
        )

    def list_quote_signers(self, quote_id: str) -> Json:
        return self._request("GET", f"/v1/quotes/{_segment(quote_id)}/signers")

    def update_deal_milestone(
        self,
        deal_id: str,
        milestone_id: str,
        patch: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = f"/v1/deals/{_segment(deal_id)}/milestones/{_segment(milestone_id)}"
        return self._ext_write("PATCH", path, patch, idempotency_key)

    def list_products(self) -> Json:
        return self._request("GET", "/v1/products")

    def create_product(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/products", payload, idempotency_key)

    def list_price_books(self) -> Json:
        return self._request("GET", "/v1/price-books")

    def create_price_book(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/price-books", payload, idempotency_key)

    def preview_quote_price(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/quotes/price-preview", payload, idempotency_key)

    def list_fx_rates(self) -> Json:
        return self._request("GET", "/v1/fx-rates")

    def upsert_fx_rate(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("PUT", "/v1/fx-rates", payload, idempotency_key)

    def upsert_forecast_quota(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("PUT", "/v1/forecast/quotas", payload, idempotency_key)

    def record_deal_attribution(
        self,
        deal_id: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._ext_write(
            "POST", f"/v1/deals/{_segment(deal_id)}/attribution", payload, idempotency_key
        )

    def get_web_funnel_analytics(self) -> Json:
        return self._request("GET", "/v1/analytics/web-funnel")

    def capture_pipeline_snapshot(
        self, payload: Optional[Mapping[str, Any]] = None, *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/analytics/snapshots", payload or {}, idempotency_key)

    def get_pipeline_waterfall(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/analytics/pipeline-waterfall", payload, idempotency_key)

    def reorder_report_widgets(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("PUT", "/v1/reports/widgets/reorder", payload, idempotency_key)

    def preview_dashboard_digest(self, slug: str) -> Json:
        return self._request("GET", f"/v1/reports/dashboards/{_segment(slug)}/preview-digest")

    # -- Mailboxes, calendars, cadences, starter packs & portal tokens ----

    def list_mailboxes(self) -> Json:
        return self._request("GET", "/v1/mailboxes")

    def create_mailbox(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/mailboxes", payload, idempotency_key)

    def connect_imap_mailbox(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/mailboxes/imap", payload, idempotency_key)

    def sync_mailbox(
        self,
        mailbox_id: str,
        payload: Optional[Mapping[str, Any]] = None,
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._ext_write(
            "POST", f"/v1/mailboxes/{_segment(mailbox_id)}/sync", payload or {}, idempotency_key
        )

    def send_mailbox_email(
        self,
        mailbox_id: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._ext_write(
            "POST", f"/v1/mailboxes/{_segment(mailbox_id)}/send", payload, idempotency_key
        )

    def list_calendars(self) -> Json:
        return self._request("GET", "/v1/calendars")

    def upsert_calendar(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("PUT", "/v1/calendars", payload, idempotency_key)

    def list_cadences(self) -> Json:
        return self._request("GET", "/v1/cadences")

    def enroll_cadence(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/cadences/enroll", payload, idempotency_key)

    def advance_cadence(
        self, cadence_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", f"/v1/cadences/{_segment(cadence_id)}/advance", {}, idempotency_key)

    def list_starter_packs(self) -> Json:
        return self._request("GET", "/v1/workspace/starter-packs")

    def apply_starter_pack(
        self, pack_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write(
            "POST", f"/v1/workspace/starter-packs/{_segment(pack_id)}/apply", {}, idempotency_key
        )

    def list_portal_tokens(self, *, kind: Optional[str] = None) -> Json:
        return self._request("GET", "/v1/portals/tokens", query=_present(kind=kind) or None)

    def revoke_portal_token(
        self, token_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("DELETE", f"/v1/portals/tokens/{_segment(token_id)}", None, idempotency_key)

    # -- NL filter, memories, Apollo, webhooks, workers & ops health ------

    def compile_nl_filter(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/nl-filter", payload, idempotency_key)

    def list_memories(
        self,
        *,
        object_slug: Optional[str] = None,
        record_id: Optional[str] = None,
        category: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> Json:
        query = _present(
            object_slug=object_slug, record_id=record_id, category=category, limit=limit
        )
        return self._request("GET", "/v1/memory", query=query or None)

    def create_memory(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/memory", payload, idempotency_key)

    def search_apollo_prospects(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/enrichment/apollo/search", payload, idempotency_key)

    def enrich_apollo_prospects(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/enrichment/apollo/enrich", payload, idempotency_key)

    def list_webhooks(self) -> Json:
        return self._request("GET", "/v1/webhooks")

    def create_webhook(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/webhooks", payload, idempotency_key)

    def update_webhook(
        self,
        webhook_id: str,
        patch: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._ext_write("PATCH", f"/v1/webhooks/{_segment(webhook_id)}", patch, idempotency_key)

    def delete_webhook(
        self, webhook_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("DELETE", f"/v1/webhooks/{_segment(webhook_id)}", None, idempotency_key)

    def list_webhook_deliveries(
        self,
        *,
        subscription_id: Optional[str] = None,
        status: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> Json:
        query = _present(subscription_id=subscription_id, status=status, limit=limit)
        return self._request("GET", "/v1/webhooks/deliveries", query=query or None)

    def replay_webhook_delivery(
        self, delivery_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write(
            "POST", f"/v1/webhooks/deliveries/{_segment(delivery_id)}/replay", {}, idempotency_key
        )

    def test_webhook(
        self, webhook_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", f"/v1/webhooks/{_segment(webhook_id)}/test", {}, idempotency_key)

    def list_slack_deliveries(self, *, limit: Optional[int] = None) -> Json:
        return self._request(
            "GET", "/v1/integrations/slack/deliveries", query=_present(limit=limit) or None
        )

    def list_worker_specs(self) -> Json:
        return self._request("GET", "/v1/workers/specs")

    def run_rotting_sweep(
        self, payload: Optional[Mapping[str, Any]] = None, *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/workers/rotting-sweep", payload or {}, idempotency_key)

    def get_delivery_health(
        self, *, stale_claim_ms: Optional[int] = None, limit: Optional[int] = None
    ) -> Json:
        query = _present(stale_claim_ms=stale_claim_ms, limit=limit)
        return self._request("GET", "/v1/ops/delivery-health", query=query or None)

    def resolve_cadence_dispatch(
        self,
        run_id: str,
        step_index: Union[int, str],
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = (
            f"/v1/ops/delivery-health/cadence-dispatches/{_segment(run_id)}"
            f"/{_segment(str(step_index))}/resolve"
        )
        return self._ext_write("POST", path, payload, idempotency_key)

    def retry_buyer_outbox_item(
        self, effect_key: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        path = f"/v1/ops/delivery-health/buyer-outbox/{_segment(effect_key)}/retry"
        return self._ext_write("POST", path, {}, idempotency_key)

    def confirm_buyer_outbox_sent(
        self,
        effect_key: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = f"/v1/ops/delivery-health/buyer-outbox/{_segment(effect_key)}/confirm-sent"
        return self._ext_write("POST", path, payload, idempotency_key)

    def confirm_quote_delivery_sent(
        self,
        quote_id: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = f"/v1/ops/delivery-health/quotes/{_segment(quote_id)}/confirm-sent"
        return self._ext_write("POST", path, payload, idempotency_key)

    def release_quote_delivery_for_retry(
        self,
        quote_id: str,
        payload: Optional[Mapping[str, Any]] = None,
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = f"/v1/ops/delivery-health/quotes/{_segment(quote_id)}/release-for-retry"
        return self._ext_write("POST", path, payload or {}, idempotency_key)

    def confirm_outbound_mail_delivery_sent(
        self,
        intent_key: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = f"/v1/ops/delivery-health/outbound-mail/{_segment(intent_key)}/confirm-sent"
        return self._ext_write("POST", path, payload, idempotency_key)

    def release_outbound_mail_delivery_for_retry(
        self,
        intent_key: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = f"/v1/ops/delivery-health/outbound-mail/{_segment(intent_key)}/release-for-retry"
        return self._ext_write("POST", path, payload, idempotency_key)

    # -- Agent principals, proposals, evals, filesystem, playbooks & quotas

    def list_agent_principals(self) -> Json:
        return self._request("GET", "/v1/agents/principals")

    def create_agent_principal(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/agents/principals", payload, idempotency_key)

    def update_agent_principal(
        self,
        principal_id: str,
        patch: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._ext_write(
            "PATCH", f"/v1/agents/principals/{_segment(principal_id)}", patch, idempotency_key
        )

    def trigger_agent_kill_switch(
        self, payload: Optional[Mapping[str, Any]] = None, *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/agents/kill-switch", payload or {}, idempotency_key)

    def classify_reply(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/agents/classify-reply", payload, idempotency_key)

    def ingest_transcript(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/agents/transcript", payload, idempotency_key)

    def get_agent_brief(self, object_slug: str, record_id: str) -> Json:
        return self._request("GET", f"/v1/agents/brief/{_segment(object_slug)}/{_segment(record_id)}")

    def infer_magic_fields(
        self,
        object_slug: str,
        record_id: str,
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        path = f"/v1/agents/magic-fields/{_segment(object_slug)}/{_segment(record_id)}"
        return self._ext_write("POST", path, {}, idempotency_key)

    def list_agent_proposals(
        self, *, status: Optional[str] = None, limit: Optional[int] = None
    ) -> Json:
        query = _present(status=status, limit=limit)
        return self._request("GET", "/v1/agent-proposals", query=query or None)

    def decide_agent_proposal(
        self,
        proposal_id: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        return self._ext_write(
            "POST", f"/v1/agent-proposals/{_segment(proposal_id)}/decide", payload, idempotency_key
        )

    def run_agent_eval_suite(
        self, payload: Optional[Mapping[str, Any]] = None, *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("POST", "/v1/agents/eval", payload or {}, idempotency_key)

    def get_backfill_job(self, job_id: str) -> Json:
        return self._request("GET", f"/v1/agents/backfill-jobs/{_segment(job_id)}")

    def rename_filesystem_path(
        self,
        path: str,
        payload: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        clean = path.lstrip("/")
        if not clean:
            raise ValueError("Invalid filesystem path")
        encoded = "/".join(_segment(part) for part in clean.split("/"))
        return self._ext_write("PATCH", f"/v1/filesystem/{encoded}", payload, idempotency_key)

    def list_playbooks(self, *, limit: Optional[int] = None) -> Json:
        return self._request("GET", "/v1/playbooks", query=_present(limit=limit) or None)

    def get_admin_quotas(self) -> Json:
        return self._request("GET", "/v1/admin/quotas")

    def update_admin_quotas(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._ext_write("PUT", "/v1/admin/quotas", payload, idempotency_key)
