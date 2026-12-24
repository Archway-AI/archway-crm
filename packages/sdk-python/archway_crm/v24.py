"""Archway CRM v2.4 endpoints. Uses only the Python standard library."""

from __future__ import annotations

import urllib.parse
import uuid
from typing import Any, Callable, Dict, Mapping, Sequence

Json = Dict[str, Any]


# These two match the helpers in client.py. They are repeated because client.py cannot use V24Mixin
# as a base class if this module imports from it.
def _segment(value: str) -> str:
    """Escapes one path segment."""
    if not value or value in (".", ".."):
        raise ValueError(f"Invalid path value {value!r}")
    return urllib.parse.quote(value, safe="")


def _present(**values: Any) -> Json:
    """Drops arguments the caller left out."""
    return {key: value for key, value in values.items() if value is not None}


class V24Mixin:
    """Adds the v2.4 endpoints to a class that has ``ArchwayCrmClient._request``.

    Methods that take a ``Mapping`` send it unchanged, so ``None`` values reach the server and clear
    nullable fields. Every mutating method sends an ``Idempotency-Key``. Pass ``idempotency_key`` to
    make your own retries safe too.
    """

    _request: Callable[..., Json]

    def _v24_write(
        self, method: str, path: str, body: Mapping[str, Any] | None, idempotency_key: str | None
    ) -> Json:
        return self._request(method, path, body, headers={"Idempotency-Key": idempotency_key or str(uuid.uuid4())})

    # -- Ask workspace, schema evolution and field backfill ----------------

    def ask_v2(
        self,
        question: str,
        *,
        thread_id: str | None = None,
        route_context: str | None = None,
        record_object_slug: str | None = None,
        record_id: str | None = None,
        enable_tools: bool | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        """Asks a question. Pass ``thread_id`` to continue a thread."""
        body = _present(
            question=question,
            thread_id=thread_id,
            route_context=route_context,
            record_object_slug=record_object_slug,
            record_id=record_id,
            enable_tools=enable_tools,
        )
        return self._v24_write("POST", "/v1/agent/ask/v2", body, idempotency_key)

    def list_ask_threads(self, *, limit: int | None = None) -> Json:
        return self._request("GET", "/v1/agent/ask/threads", query=_present(limit=limit))

    def get_ask_thread(self, thread_id: str) -> Json:
        """Returns the ``thread`` and its ``turns``."""
        return self._request("GET", f"/v1/agent/ask/threads/{_segment(thread_id)}")

    def delete_ask_thread(self, thread_id: str, *, idempotency_key: str | None = None) -> Json:
        return self._v24_write("DELETE", f"/v1/agent/ask/threads/{_segment(thread_id)}", None, idempotency_key)

    def apply_schema_field(
        self,
        object_slug: str,
        field_slug: str,
        *,
        label: str | None = None,
        field_type: str | None = None,
        options: Sequence[str] | None = None,
        run_backfill: bool | None = None,
        backfill_prompt: str | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        """Adds a field to an object. ``run_backfill`` also starts a propose-only backfill."""
        body = _present(
            object_slug=object_slug,
            field_slug=field_slug,
            label=label,
            field_type=field_type,
            options=options,
            run_backfill=run_backfill,
            backfill_prompt=backfill_prompt,
        )
        return self._v24_write("POST", "/v1/agent/ask/apply-schema", body, idempotency_key)

    def list_backfill_jobs(self, *, limit: int | None = None) -> Json:
        return self._request("GET", "/v1/agents/backfill-jobs", query=_present(limit=limit))

    def run_field_backfill(
        self,
        object_slug: str,
        field_slug: str,
        prompt: str,
        *,
        filter_ast: Mapping[str, Any] | None = None,
        mode: str | None = None,
        max_records: int | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        """``mode`` is ``propose`` (the default), which only stores proposals, or ``apply``, which also
        writes them to the records."""
        body = _present(
            object_slug=object_slug,
            field_slug=field_slug,
            prompt=prompt,
            filter_ast=filter_ast,
            mode=mode,
            max_records=max_records,
        )
        return self._v24_write("POST", "/v1/agents/backfill-field", body, idempotency_key)

    def apply_field_backfill(
        self,
        job_id: str,
        *,
        record_ids: Sequence[str] | None = None,
        min_confidence: float | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        """Writes a job's proposals to their records. Leave out ``record_ids`` to apply every proposal
        that meets ``min_confidence``."""
        body = _present(record_ids=record_ids, min_confidence=min_confidence)
        return self._v24_write("POST", f"/v1/agents/backfill-jobs/{_segment(job_id)}/apply", body, idempotency_key)

    # -- Semantic embeddings -----------------------------------------------

    def get_embedding_stats(self) -> Json:
        return self._request("GET", "/v1/search/embeddings/stats")

    def reindex_embeddings(
        self,
        *,
        source_kinds: Sequence[str] | None = None,
        limit: int | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        body = _present(source_kinds=source_kinds, limit=limit)
        return self._v24_write("POST", "/v1/search/embeddings/reindex", body, idempotency_key)

    def search_semantic(
        self,
        query: str,
        *,
        source_kinds: Sequence[str] | None = None,
        object_slug: str | None = None,
        limit: int | None = None,
    ) -> Json:
        body = _present(query=query, source_kinds=source_kinds, object_slug=object_slug, limit=limit)
        return self._request("POST", "/v1/search/semantic", body)

    # -- Slack -------------------------------------------------------------

    def get_slack_config(self) -> Json:
        """Returns the ``connection``, recent ``deliveries`` and ``interaction_webhook_url``."""
        return self._request("GET", "/v1/integrations/slack")

    def upsert_slack_config(self, config: Mapping[str, Any], *, idempotency_key: str | None = None) -> Json:
        """The ``*_ref`` keys take a secret reference such as ``connect:<profile>/<binding>`` or
        ``env:NAME``, never a raw credential."""
        return self._v24_write("PUT", "/v1/integrations/slack", config, idempotency_key)

    def delete_slack_config(self, *, idempotency_key: str | None = None) -> Json:
        return self._v24_write("DELETE", "/v1/integrations/slack", None, idempotency_key)

    def send_slack_notification(
        self,
        headline: str,
        body_markdown: str,
        *,
        event_kind: str | None = None,
        channel_id: str | None = None,
        related_object_slug: str | None = None,
        related_record_id: str | None = None,
        proposal_id: str | None = None,
        dedupe_key: str | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        """``event_kind`` is ``deal_alert`` (the default), ``approval_card``, ``meeting_prep``,
        ``digest`` or ``test``."""
        body = _present(
            event_kind=event_kind,
            channel_id=channel_id,
            headline=headline,
            body_markdown=body_markdown,
            related_object_slug=related_object_slug,
            related_record_id=related_record_id,
            proposal_id=proposal_id,
            dedupe_key=dedupe_key,
        )
        return self._v24_write("POST", "/v1/integrations/slack/notify", body, idempotency_key)

    def send_meeting_prep_to_slack(self, prep_id: str, *, idempotency_key: str | None = None) -> Json:
        path = f"/v1/integrations/slack/meeting-prep/{_segment(prep_id)}/send"
        return self._v24_write("POST", path, {}, idempotency_key)

    # -- Enrichment and relationship intelligence --------------------------

    def get_enrichment_policy(self) -> Json:
        return self._request("GET", "/v1/enrichment/policy")

    def update_enrichment_policy(self, policy: Mapping[str, Any], *, idempotency_key: str | None = None) -> Json:
        """Replaces the whole policy. Settings left out return to their defaults."""
        return self._v24_write("PUT", "/v1/enrichment/policy", policy, idempotency_key)

    def enrich_batch(
        self,
        object_slug: str,
        record_ids: Sequence[str],
        *,
        apply_fields: bool | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        """Enriches up to 50 records. Writes the found fields unless ``apply_fields`` is ``False``."""
        body = _present(record_ids=record_ids, apply_fields=apply_fields)
        return self._v24_write("POST", f"/v1/objects/{_segment(object_slug)}/enrich-batch", body, idempotency_key)

    def list_relationships(self, *, object_slug: str | None = None, limit: int | None = None) -> Json:
        """``object_slug`` is ``company`` or ``person``."""
        query = _present(object_slug=object_slug, limit=limit)
        return self._request("GET", "/v1/intelligence/relationships", query=query)

    def get_relationship_score(self, object_slug: str, record_id: str) -> Json:
        path = f"/v1/objects/{_segment(object_slug)}/records/{_segment(record_id)}/relationship"
        return self._request("GET", path)

    def recompute_relationships(self, *, idempotency_key: str | None = None) -> Json:
        return self._v24_write("POST", "/v1/intelligence/relationships/recompute", {}, idempotency_key)

    # -- View columns, record layouts and dashboards -----------------------

    def update_view_columns(
        self, view_slug: str, columns: Sequence[Mapping[str, Any]], *, idempotency_key: str | None = None
    ) -> Json:
        path = f"/v1/views/{_segment(view_slug)}/columns"
        return self._v24_write("PUT", path, {"columns": columns}, idempotency_key)

    def get_record_layout(self, object_slug: str) -> Json:
        return self._request("GET", f"/v1/layouts/{_segment(object_slug)}")

    def update_record_layout(
        self, object_slug: str, layout: Mapping[str, Any], *, idempotency_key: str | None = None
    ) -> Json:
        return self._v24_write("PUT", f"/v1/layouts/{_segment(object_slug)}", layout, idempotency_key)

    def list_dashboards(self) -> Json:
        return self._request("GET", "/v1/reports/dashboards")

    def upsert_dashboard(self, dashboard: Mapping[str, Any], *, idempotency_key: str | None = None) -> Json:
        return self._v24_write("POST", "/v1/reports/dashboards", dashboard, idempotency_key)

    def delete_dashboard(self, slug: str, *, idempotency_key: str | None = None) -> Json:
        return self._v24_write("DELETE", f"/v1/reports/dashboards/{_segment(slug)}", None, idempotency_key)

    def send_dashboard_digest(self, slug: str, *, idempotency_key: str | None = None) -> Json:
        path = f"/v1/reports/dashboards/{_segment(slug)}/send-digest"
        return self._v24_write("POST", path, {}, idempotency_key)

    # -- Mailbox limits, email tracking and the clipper --------------------

    def update_mailbox_limits(
        self,
        mailbox_id: str,
        *,
        daily_send_limit: int | None = None,
        hourly_send_limit: int | None = None,
        tracking_opens_enabled: bool | None = None,
        tracking_clicks_enabled: bool | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        """Changes only the settings you pass."""
        body = _present(
            daily_send_limit=daily_send_limit,
            hourly_send_limit=hourly_send_limit,
            tracking_opens_enabled=tracking_opens_enabled,
            tracking_clicks_enabled=tracking_clicks_enabled,
        )
        return self._v24_write("PATCH", f"/v1/mailboxes/{_segment(mailbox_id)}/limits", body, idempotency_key)

    def get_mailbox_quota(self, mailbox_id: str) -> Json:
        return self._request("GET", f"/v1/mailboxes/{_segment(mailbox_id)}/quota")

    def get_email_tracking_stats(self, *, template_slug: str | None = None) -> Json:
        return self._request("GET", "/v1/email-tracking/stats", query=_present(template_slug=template_slug))

    def clip_upsert(
        self,
        source_url: str,
        *,
        source_kind: str | None = None,
        person: Mapping[str, Any] | None = None,
        company: Mapping[str, Any] | None = None,
        note: str | None = None,
        auto_enrich: bool | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        """Creates or updates a company, a person, or both. ``source_kind`` is ``webpage`` (the
        default), ``linkedin_person``, ``linkedin_company`` or ``gmail_thread``."""
        if not person and not company:
            raise ValueError("Pass person, company, or both")
        body = _present(
            source_url=source_url,
            source_kind=source_kind,
            person=person,
            company=company,
            note=note,
            auto_enrich=auto_enrich,
        )
        return self._v24_write("POST", "/v1/clipper/upsert", body, idempotency_key)

    # -- Enterprise admin --------------------------------------------------

    def list_connector_catalog(self) -> Json:
        return self._request("GET", "/v1/connectors/catalog")

    def list_teams(self) -> Json:
        return self._request("GET", "/v1/admin/teams")

    def upsert_team(self, team: Mapping[str, Any], *, idempotency_key: str | None = None) -> Json:
        return self._v24_write("POST", "/v1/admin/teams", team, idempotency_key)

    def delete_team(self, slug: str, *, idempotency_key: str | None = None) -> Json:
        return self._v24_write("DELETE", f"/v1/admin/teams/{_segment(slug)}", None, idempotency_key)

    def list_territories(self, *, object_slug: str | None = None) -> Json:
        """Returns the assignment ``rules``."""
        return self._request("GET", "/v1/admin/territories", query=_present(object_slug=object_slug))

    def upsert_territory(self, rule: Mapping[str, Any], *, idempotency_key: str | None = None) -> Json:
        return self._v24_write("POST", "/v1/admin/territories", rule, idempotency_key)

    def delete_territory(self, slug: str, *, idempotency_key: str | None = None) -> Json:
        return self._v24_write("DELETE", f"/v1/admin/territories/{_segment(slug)}", None, idempotency_key)

    def evaluate_territories(
        self,
        record: Mapping[str, Any],
        *,
        object_slug: str | None = None,
        commit_cursor: bool | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        """Finds the rule a record matches. ``commit_cursor`` also advances its round-robin position."""
        body = _present(object_slug=object_slug, record=record, commit_cursor=commit_cursor)
        return self._v24_write("POST", "/v1/admin/territories/evaluate", body, idempotency_key)

    def list_sso_providers(self) -> Json:
        return self._request("GET", "/v1/admin/sso")

    def upsert_sso_provider(self, provider: Mapping[str, Any], *, idempotency_key: str | None = None) -> Json:
        """``client_credential_ref`` takes a secret reference, never the raw client secret."""
        return self._v24_write("POST", "/v1/admin/sso", provider, idempotency_key)

    def delete_sso_provider(self, slug: str, *, idempotency_key: str | None = None) -> Json:
        return self._v24_write("DELETE", f"/v1/admin/sso/{_segment(slug)}", None, idempotency_key)

    def list_scim_tokens(self) -> Json:
        return self._request("GET", "/v1/admin/scim/tokens")

    def create_scim_token(
        self, label: str, *, scopes: Sequence[str] | None = None, idempotency_key: str | None = None
    ) -> Json:
        """Returns the secret as ``raw_token``. The server shows it only this once."""
        body = _present(label=label, scopes=scopes)
        return self._v24_write("POST", "/v1/admin/scim/tokens", body, idempotency_key)

    def revoke_scim_token(self, token_id: str, *, idempotency_key: str | None = None) -> Json:
        return self._v24_write("DELETE", f"/v1/admin/scim/tokens/{_segment(token_id)}", None, idempotency_key)

    def list_scim_users(self) -> Json:
        """Returns a SCIM 2.0 list. The users are under ``Resources``."""
        return self._request("GET", "/v1/scim/v2/Users")
