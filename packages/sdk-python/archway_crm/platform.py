"""Archway CRM platform endpoints for full TypeScript/Python SDK parity.

Uses only the Python standard library.
"""

from __future__ import annotations

import urllib.parse
import uuid
from typing import Any, Callable, Dict, Mapping, Optional, Sequence

Json = Dict[str, Any]


def _segment(value: str) -> str:
    """Escapes one path segment."""
    if not value or value in (".", ".."):
        raise ValueError(f"Invalid path value {value!r}")
    return urllib.parse.quote(value, safe="")


def _present(**values: Any) -> Json:
    """Drops arguments the caller left out."""
    return {key: value for key, value in values.items() if value is not None}


class PlatformMixin:
    """Adds all remaining Archway CRM platform endpoints so :class:`ArchwayCrmClient` maintains
    1:1 workflow parity with ``@archwayai/crm-sdk``.

    Every mutating method sends an ``Idempotency-Key``. Pass ``idempotency_key`` to make your own
    retries safe too.
    """

    _request: Callable[..., Json]
    _request_text: Callable[..., str]
    _download: Callable[..., Dict[str, Any]]
    _rpc_id: int

    def _platform_write(
        self,
        method: str,
        path: str,
        body: Optional[Mapping[str, Any]],
        idempotency_key: Optional[str],
        headers: Optional[Mapping[str, str]] = None,
    ) -> Json:
        all_headers = {"Idempotency-Key": idempotency_key or str(uuid.uuid4()), **(headers or {})}
        return self._request(method, path, body, headers=all_headers)

    # -- Public discovery & metadata ---------------------------------------

    def get_agent_card(self) -> Json:
        """Fetches the public A2A Agent Card without sending credentials."""
        return self._request("GET", "/v1/agent-card.json", auth=False)

    def get_llms_txt(self) -> str:
        """Fetches the public llms.txt plain-text index without sending credentials."""
        return self._request_text("GET", "/v1/llms.txt", auth=False)

    def get_openapi(self) -> Json:
        """Fetches the public OpenAPI 3.1.0 specification without sending credentials."""
        return self._request("GET", "/v1/openapi.json", auth=False)

    # -- Records, 360, archive, deduplication & merge ----------------------

    def get_record_360(self, object_slug: str, record_id: str, *, compact: bool = False) -> Json:
        """Loads 360 context for a Company, Person, Deal, or custom object record."""
        query = {"compact": "1"} if compact else None
        return self._request(
            "GET",
            f"/v1/objects/{_segment(object_slug)}/records/{_segment(record_id)}/360",
            query=query,
        )

    def archive_record(
        self, object_slug: str, record_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Soft-deletes a CRM record into Deleted Items."""
        path = f"/v1/objects/{_segment(object_slug)}/records/{_segment(record_id)}"
        return self._platform_write("DELETE", path, None, idempotency_key)

    def scan_duplicates(
        self,
        object_slug: str,
        *,
        min_score_bps: Optional[int] = None,
        limit: Optional[int] = None,
    ) -> Json:
        """Scans active records using the crm-kernel fuzzy deduplication scorer."""
        query = _present(min_score_bps=min_score_bps, limit=limit)
        return self._request("GET", f"/v1/objects/{_segment(object_slug)}/duplicates", query=query or None)

    def merge_records(
        self,
        object_slug: str,
        winner_id: str,
        loser_id: str,
        *,
        reason: Optional[str] = None,
        winning_fields: Optional[Mapping[str, Any]] = None,
        warrant_token: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Merges a duplicate loser record into a winner record (Action Ledger gated)."""
        body = _present(
            winner_id=winner_id,
            loser_id=loser_id,
            reason=reason,
            winning_fields=winning_fields,
        )
        headers = {"X-Archway-Warrant": warrant_token} if warrant_token else None
        return self._platform_write(
            "POST", f"/v1/objects/{_segment(object_slug)}/merge", body, idempotency_key, headers
        )

    # -- Simulation, forecast, revenue analytics & renewals ----------------

    def simulate(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Runs a zero-write dry-run simulation of a CRM mutation or stage move."""
        return self._platform_write("POST", "/v1/agents/simulate", payload, idempotency_key)

    def get_forecast(
        self, *, quarter: Optional[str] = None, currency: Optional[str] = None
    ) -> Json:
        """Fetches quarterly revenue forecast rollup with FX conversion and quota attainment."""
        query = _present(quarter=quarter, currency=currency)
        return self._request("GET", "/v1/forecast", query=query or None)

    def get_revenue_analytics(self) -> Json:
        """Fetches executive revenue analytics (pipeline, funnel, commit, attribution)."""
        return self._request("GET", "/v1/analytics/revenue")

    def get_attribution(self, *, currency: Optional[str] = None) -> Json:
        """Fetches multi-touch channel attribution metrics."""
        query = _present(currency=currency)
        return self._request("GET", "/v1/analytics/attribution", query=query or None)

    def run_custom_analytics_query(
        self,
        object_slug: str,
        metric: str,
        *,
        group_by: Optional[str] = None,
        filter_json: Optional[Mapping[str, Any]] = None,
        limit: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Executes a bounded zero-raw-SQL crm-kernel aggregate query."""
        body = _present(
            object_slug=object_slug,
            metric=metric,
            group_by=group_by,
            filter_json=filter_json,
            limit=limit,
        )
        return self._platform_write("POST", "/v1/analytics/query", body, idempotency_key)

    def get_renewal_radar(self) -> Json:
        """Returns upcoming renewal accounts and expansion/churn signals."""
        return self._request("GET", "/v1/analytics/renewals")

    def queue_renewal_proposals(
        self,
        *,
        max_days: Optional[int] = None,
        max_count: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Queues renewal outreach proposals into the operator /today inbox."""
        body = _present(max_days=max_days, max_count=max_count)
        return self._platform_write("POST", "/v1/renewals/queue-proposals", body, idempotency_key)

    # -- Multi-agent coordination, proposals, evals & MCP JSON-RPC ---------

    def list_leases(
        self,
        *,
        object_slug: Optional[str] = None,
        record_id: Optional[str] = None,
        holder_agent_slug: Optional[str] = None,
    ) -> Json:
        """Lists active exclusive multi-agent record leases."""
        query = _present(
            object_slug=object_slug,
            record_id=record_id,
            holder_agent_slug=holder_agent_slug,
        )
        return self._request("GET", "/v1/agents/leases", query=query or None)

    def claim_lease(
        self,
        object_slug: str,
        record_id: str,
        purpose: str,
        *,
        ttl_seconds: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Claims an exclusive time-bounded lease on a CRM record."""
        body = _present(
            object_slug=object_slug,
            record_id=record_id,
            purpose=purpose,
            ttl_seconds=ttl_seconds,
        )
        return self._platform_write("POST", "/v1/agents/leases", body, idempotency_key)

    def release_lease(
        self,
        object_slug: str,
        record_id: str,
        *,
        lease_token: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Releases an active exclusive record lease."""
        body = _present(object_slug=object_slug, record_id=record_id, lease_token=lease_token)
        return self._platform_write("POST", "/v1/agents/leases/release", body, idempotency_key)

    def list_runs(
        self,
        *,
        agent_slug: Optional[str] = None,
        handoff_to_agent: Optional[str] = None,
        object_slug: Optional[str] = None,
        record_id: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> Json:
        """Lists shared cross-bot execution traces and handoffs."""
        query = _present(
            agent_slug=agent_slug,
            handoff_to_agent=handoff_to_agent,
            object_slug=object_slug,
            record_id=record_id,
            limit=limit,
        )
        return self._request("GET", "/v1/agents/runs", query=query or None)

    def log_handoff(
        self,
        summary: str,
        *,
        run_kind: Optional[str] = None,
        status: Optional[str] = None,
        object_slug: Optional[str] = None,
        record_id: Optional[str] = None,
        handoff_to_agent: Optional[str] = None,
        input: Optional[Mapping[str, Any]] = None,
        output: Optional[Mapping[str, Any]] = None,
        duration_ms: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Logs a cross-bot run trace or agent handoff."""
        body = _present(
            summary=summary,
            run_kind=run_kind,
            status=status,
            object_slug=object_slug,
            record_id=record_id,
            handoff_to_agent=handoff_to_agent,
            input=input,
            output=output,
            duration_ms=duration_ms,
        )
        return self._platform_write("POST", "/v1/agents/runs", body, idempotency_key)

    def queue_proposal(
        self, proposal: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Queues a human-review agent proposal into the operator /today inbox."""
        return self._platform_write("POST", "/v1/agent-proposals", proposal, idempotency_key)

    def list_eval_runs(
        self, *, agent_slug: Optional[str] = None, limit: Optional[int] = None
    ) -> Json:
        """Lists agent evaluation promotion bench runs."""
        query = _present(agent_slug=agent_slug, limit=limit)
        return self._request("GET", "/v1/agents/eval/runs", query=query or None)

    def run_agent_eval(
        self,
        agent_slug: str,
        *,
        mode: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Triggers an agent evaluation run (``deterministic`` or ``shadow_ai``)."""
        body = _present(agent_slug=agent_slug, mode=mode)
        return self._platform_write("POST", "/v1/agents/eval/runs", body, idempotency_key)

    def mcp(self, method: str, params: Optional[Mapping[str, Any]] = None) -> Json:
        """Sends a raw JSON-RPC 2.0 MCP request (e.g. ``initialize``, ``tools/list``, ``resources/read``)."""
        self._rpc_id += 1
        envelope: Json = {"jsonrpc": "2.0", "id": self._rpc_id, "method": method}
        if params is not None:
            envelope["params"] = dict(params)
        return self._request("POST", "/v1/mcp", envelope, retry_server_errors=False)

    # -- Integrations, OAuth, Portals & ABM Rooms --------------------------

    def get_integrations_status(self) -> Json:
        """Inspects Google Workspace, Microsoft 365, Archway Connect, and mailbox readiness."""
        return self._request("GET", "/v1/integrations/status")

    def start_oauth_connect(
        self,
        provider: str,
        *,
        scope_preset: Optional[str] = None,
        return_to: Optional[str] = None,
        login_hint: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Starts an OAuth connection flow for ``google`` or ``microsoft``."""
        body = _present(scope_preset=scope_preset, return_to=return_to, login_hint=login_hint)
        return self._platform_write("POST", f"/v1/oauth/{_segment(provider)}/start", body, idempotency_key)

    def revoke_oauth_binding(
        self, binding_ref: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Revokes a sealed OAuth credential binding reference."""
        return self._platform_write(
            "POST", "/v1/oauth/bindings/revoke", {"binding_ref": binding_ref}, idempotency_key
        )

    def mint_portal_link(
        self,
        kind: str,
        *,
        target_object_slug: Optional[str] = None,
        target_record_id: Optional[str] = None,
        slug: Optional[str] = None,
        expires_in_hours: Optional[int] = None,
        config: Optional[Mapping[str, Any]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Mints an HMAC-signed Public Portal link (``quote_room``, ``lead_form``, or ``booking_link``)."""
        body = _present(
            kind=kind,
            target_object_slug=target_object_slug,
            target_record_id=target_record_id,
            slug=slug,
            expires_in_hours=expires_in_hours,
            config=config,
        )
        return self._platform_write("POST", "/v1/portals/tokens", body, idempotency_key)

    def create_abm_room(
        self,
        *,
        company_id: Optional[str] = None,
        deal_id: Optional[str] = None,
        headline: Optional[str] = None,
        welcome_note: Optional[str] = None,
        package_preset: Optional[str] = None,
        booking_url: Optional[str] = None,
        expires_in_hours: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Creates a personalized ABM Buyer Room portal."""
        body = _present(
            company_id=company_id,
            deal_id=deal_id,
            headline=headline,
            welcome_note=welcome_note,
            package_preset=package_preset,
            booking_url=booking_url,
            expires_in_hours=expires_in_hours,
        )
        return self._platform_write("POST", "/v1/abm/rooms", body, idempotency_key)

    # -- Views, email templates & documents --------------------------------

    def list_views(self, *, object_slug: Optional[str] = None) -> Json:
        """Lists named Directory views."""
        query = _present(object_slug=object_slug)
        return self._request("GET", "/v1/views", query=query or None)

    def save_view(
        self, view: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Creates or updates a saved Directory view."""
        return self._platform_write("POST", "/v1/views", view, idempotency_key)

    def delete_view(self, slug: str, *, idempotency_key: Optional[str] = None) -> Json:
        """Deletes a saved Directory view by slug."""
        return self._platform_write("DELETE", f"/v1/views/{_segment(slug)}", None, idempotency_key)

    def list_email_templates(self, *, category: Optional[str] = None) -> Json:
        """Lists reusable email templates."""
        query = _present(category=category)
        return self._request("GET", "/v1/email-templates", query=query or None)

    def save_email_template(
        self, template: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Creates or updates a reusable email template."""
        return self._platform_write("POST", "/v1/email-templates", template, idempotency_key)

    def delete_email_template(self, slug: str, *, idempotency_key: Optional[str] = None) -> Json:
        """Deletes an email template by slug."""
        return self._platform_write("DELETE", f"/v1/email-templates/{_segment(slug)}", None, idempotency_key)

    def upload_deal_document(
        self,
        object_slug: str,
        record_id: str,
        document: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Uploads a base64-encoded document onto a deal or account record."""
        path = f"/v1/objects/{_segment(object_slug)}/records/{_segment(record_id)}/documents/upload"
        return self._platform_write("POST", path, document, idempotency_key)

    def download_deal_document(self, document_id: str) -> Dict[str, Any]:
        """Downloads a deal document and returns ``{"bytes", "content_type", "filename"}``."""
        return self._download(f"/v1/documents/{_segment(document_id)}/download")

    # -- RBAC policies, playbook rules, playbook runs & report widgets -----

    def list_role_policies(self) -> Json:
        """Lists configured human RBAC role policies."""
        return self._request("GET", "/v1/rbac/policies")

    def save_role_policy(
        self, policy: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Creates or updates a custom human RBAC role policy."""
        return self._platform_write("POST", "/v1/rbac/policies", policy, idempotency_key)

    def delete_role_policy(self, slug: str, *, idempotency_key: Optional[str] = None) -> Json:
        """Deletes a custom RBAC role policy by slug."""
        return self._platform_write("DELETE", f"/v1/rbac/policies/{_segment(slug)}", None, idempotency_key)

    def get_effective_role_policy(self) -> Json:
        """Returns effective RBAC permissions for the calling actor."""
        return self._request("GET", "/v1/rbac/effective")

    def list_playbook_rules(self) -> Json:
        """Lists declarative When -> If Filter AST -> Do Action playbook rules."""
        return self._request("GET", "/v1/playbook-rules")

    def save_playbook_rule(
        self, rule: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Creates or updates a declarative playbook rule."""
        return self._platform_write("POST", "/v1/playbook-rules", rule, idempotency_key)

    def delete_playbook_rule(self, slug: str, *, idempotency_key: Optional[str] = None) -> Json:
        """Deletes a declarative playbook rule by slug."""
        return self._platform_write("DELETE", f"/v1/playbook-rules/{_segment(slug)}", None, idempotency_key)

    def release_playbook_run(self, run_id: str, *, idempotency_key: Optional[str] = None) -> Json:
        """Releases a held playbook run for execution."""
        return self._platform_write("POST", f"/v1/playbooks/runs/{_segment(run_id)}/release", {}, idempotency_key)

    def dismiss_playbook_run(self, run_id: str, *, idempotency_key: Optional[str] = None) -> Json:
        """Dismisses a pending playbook run."""
        return self._platform_write("POST", f"/v1/playbooks/runs/{_segment(run_id)}/dismiss", {}, idempotency_key)

    def retry_playbook_run(self, run_id: str, *, idempotency_key: Optional[str] = None) -> Json:
        """Retries a failed playbook run."""
        return self._platform_write("POST", f"/v1/playbooks/runs/{_segment(run_id)}/retry", {}, idempotency_key)

    def list_report_widgets(self) -> Json:
        """Lists saved custom report widgets."""
        return self._request("GET", "/v1/reports/widgets")

    def save_report_widget(
        self, widget: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Creates or updates a custom report widget."""
        return self._platform_write("POST", "/v1/reports/widgets", widget, idempotency_key)

    def delete_report_widget(self, slug: str, *, idempotency_key: Optional[str] = None) -> Json:
        """Deletes a custom report widget by slug."""
        return self._platform_write("DELETE", f"/v1/reports/widgets/{_segment(slug)}", None, idempotency_key)

    def generate_executive_digest(
        self,
        *,
        quarter: Optional[str] = None,
        currency: Optional[str] = None,
        dispatch_webhooks: Optional[bool] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Generates an executive revenue digest report."""
        body = _present(quarter=quarter, currency=currency, dispatch_webhooks=dispatch_webhooks)
        return self._platform_write("POST", "/v1/reports/executive-digest", body, idempotency_key)

    # -- Estate signals, Deal Room 2.0, Autopilot & Transcripts ------------

    def get_estate_signals(self, object_slug: str, record_id: str) -> Json:
        """Fetches Archway Estate revenue graph signals for a deal, company, or person."""
        return self._request(
            "GET",
            "/v1/estate/signals",
            query={"object_slug": object_slug, "record_id": record_id},
        )

    def list_deal_milestones(self, deal_id: str) -> Json:
        """Lists Buyer Deal Room Mutual Action Plan milestones for a deal."""
        return self._request("GET", f"/v1/deals/{_segment(deal_id)}/milestones")

    def upsert_deal_milestone(
        self,
        deal_id: str,
        milestone: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Creates or updates a Mutual Action Plan milestone on a deal."""
        return self._platform_write(
            "POST", f"/v1/deals/{_segment(deal_id)}/milestones", milestone, idempotency_key
        )

    def list_deal_comments(self, deal_id: str) -> Json:
        """Lists Deal Room Q&A comments on a deal."""
        return self._request("GET", f"/v1/deals/{_segment(deal_id)}/comments")

    def post_deal_comment(
        self,
        deal_id: str,
        body_text: str,
        *,
        author_name: Optional[str] = None,
        quote_id: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Posts a seller comment in the Buyer Deal Room."""
        body = _present(body_text=body_text, author_name=author_name, quote_id=quote_id)
        return self._platform_write("POST", f"/v1/deals/{_segment(deal_id)}/comments", body, idempotency_key)

    def set_quote_signers(
        self,
        quote_id: str,
        signers: Sequence[Mapping[str, Any]],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Configures sequential multi-signer chains on a quote."""
        return self._platform_write(
            "PUT", f"/v1/quotes/{_segment(quote_id)}/signers", {"signers": list(signers)}, idempotency_key
        )

    def run_pricing_objection_autopilot(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Runs the closed-loop pricing objection Deal Desk Autopilot recipe."""
        return self._platform_write("POST", "/v1/autopilot/pricing-objection", payload, idempotency_key)

    def run_stale_deal_rescue(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Runs the stale deal rescue Deal Desk Autopilot recipe."""
        return self._platform_write("POST", "/v1/autopilot/stale-deal-rescue", payload, idempotency_key)

    def ingest_provider_transcript(
        self,
        provider: str,
        deal_id: str,
        payload: Mapping[str, Any],
        *,
        missing_stage_gate_fields: Optional[Sequence[str]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Ingests a call transcript from Granola, Fireflies, Zoom, Google Meet, or Recall.ai."""
        body = _present(
            deal_id=deal_id,
            payload=payload,
            missing_stage_gate_fields=(
                list(missing_stage_gate_fields) if missing_stage_gate_fields is not None else None
            ),
        )
        return self._platform_write(
            "POST", f"/v1/webhooks/transcripts/{_segment(provider)}", body, idempotency_key
        )

    def get_transcript_webhook_config(self) -> Json:
        """Fetches per-org direct public HMAC transcript webhook configuration."""
        return self._request("GET", "/v1/webhooks/transcripts/config")

    # -- Notifications, sequences, cadences, inbox notes & workers ---------

    def list_notifications(
        self, *, unread_only: Optional[bool] = None, limit: Optional[int] = None
    ) -> Json:
        """Lists rep notifications and unread counts."""
        query = _present(
            unread_only="1" if unread_only else None,
            limit=limit,
        )
        return self._request("GET", "/v1/notifications", query=query or None)

    def mark_notifications_read(
        self,
        *,
        ids: Optional[Sequence[str]] = None,
        all: Optional[bool] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Marks specific notification IDs or all notifications as read."""
        body = _present(ids=list(ids) if ids is not None else None, all=all)
        return self._platform_write("POST", "/v1/notifications/read", body, idempotency_key)

    def list_sequence_templates(self) -> Json:
        """Lists reusable multi-step outreach sequence templates."""
        return self._request("GET", "/v1/sequence-templates")

    def save_sequence_template(
        self, template: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Creates or updates a multi-step sequence template."""
        return self._platform_write("POST", "/v1/sequence-templates", template, idempotency_key)

    def delete_sequence_template(
        self, slug: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Deletes a sequence template by slug."""
        return self._platform_write("DELETE", f"/v1/sequence-templates/{_segment(slug)}", None, idempotency_key)

    def pause_cadence(
        self,
        cadence_run_id: str,
        *,
        reason: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Pauses an active cadence run."""
        body = {"reason": reason} if reason is not None else {}
        return self._platform_write(
            "POST", f"/v1/cadences/{_segment(cadence_run_id)}/pause", body, idempotency_key
        )

    def resume_cadence(
        self, cadence_run_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Resumes a paused cadence run."""
        return self._platform_write(
            "POST", f"/v1/cadences/{_segment(cadence_run_id)}/resume", {}, idempotency_key
        )

    def cancel_cadence(
        self,
        cadence_run_id: str,
        *,
        reason: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Cancels an enrolled cadence run."""
        body = {"reason": reason} if reason is not None else {}
        return self._platform_write(
            "POST", f"/v1/cadences/{_segment(cadence_run_id)}/cancel", body, idempotency_key
        )

    def list_inbox_thread_notes(self, thread_key: str) -> Json:
        """Lists private internal team notes on a shared inbox thread."""
        return self._request("GET", f"/v1/inbox/threads/{_segment(thread_key)}/notes")

    def get_worker_status(self) -> Json:
        """Fetches the latest durable background worker heartbeat and registered workflow specs."""
        return self._request("GET", "/v1/workers/status")

    # -- Ask history, auto-capture, capture policy, KB & user memory -------

    def list_ask_history(self, *, limit: int = 15) -> Json:
        """Lists recent Ask v1 Q&A sessions."""
        return self._request("GET", "/v1/agent/ask/history", query={"limit": limit})

    def dismiss_capture_suggestion(
        self, suggestion_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Dismisses a pending auto-capture contact/company suggestion."""
        return self._platform_write(
            "POST", f"/v1/capture/suggestions/{_segment(suggestion_id)}/dismiss", {}, idempotency_key
        )

    def accept_capture_suggestions_batch(
        self,
        *,
        ids: Optional[Sequence[str]] = None,
        min_confidence: Optional[float] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Batch-accepts auto-capture suggestions by IDs or minimum confidence threshold."""
        body = _present(
            ids=list(ids) if ids is not None else None,
            min_confidence=min_confidence,
        )
        return self._platform_write("POST", "/v1/capture/suggestions/accept-batch", body, idempotency_key)

    def get_capture_policy(self, *, mailbox_key: Optional[str] = None) -> Json:
        """Fetches mailbox auto-capture policy settings."""
        query = _present(mailbox_key=mailbox_key)
        return self._request("GET", "/v1/capture/policy", query=query or None)

    def update_capture_policy(
        self, policy: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Updates mailbox auto-capture mode and exclusion categories."""
        return self._platform_write("PUT", "/v1/capture/policy", policy, idempotency_key)

    def list_excluded_activities(self, *, status: Optional[str] = None) -> Json:
        """Lists quarantined activities excluded by capture policy."""
        query = _present(status=status)
        return self._request("GET", "/v1/capture/exclusions", query=query or None)

    def restore_excluded_activity(
        self, exclusion_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Restores a quarantined activity back to the CRM timeline."""
        return self._platform_write(
            "POST", f"/v1/capture/exclusions/{_segment(exclusion_id)}/restore", {}, idempotency_key
        )

    def delete_filesystem(self, path: str, *, idempotency_key: Optional[str] = None) -> Json:
        """Deletes a workspace or user Knowledge/Skills Markdown file."""
        return self._platform_write("DELETE", f"/v1/filesystem/{_segment(path)}", None, idempotency_key)

    def propose_kb_update(
        self,
        path: str,
        content_markdown: str,
        *,
        title: Optional[str] = None,
        tldr: Optional[str] = None,
        decline_code: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Submits a governed Knowledge Base update proposal."""
        body = _present(
            path=path,
            content_markdown=content_markdown,
            title=title,
            tldr=tldr,
            decline_code=decline_code,
        )
        return self._platform_write("POST", "/v1/kb/propose", body, idempotency_key)

    def delete_user_memory(
        self, memory_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Deletes a private per-user agent memory entry."""
        return self._platform_write("DELETE", f"/v1/agent/memory/{_segment(memory_id)}", None, idempotency_key)

    # -- Governance policies, agent settings & outbound MCP connectors -----

    def update_workspace_policy(
        self, policy: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Updates the workspace governance policy matrix."""
        return self._platform_write("PUT", "/v1/governance/policies", policy, idempotency_key)

    def get_agent_settings(self) -> Json:
        """Fetches the calling user's personal agent autonomy settings."""
        return self._request("GET", "/v1/agent/settings")

    def update_agent_settings(
        self, settings: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Updates the calling user's personal agent autonomy settings."""
        return self._platform_write("PUT", "/v1/agent/settings", settings, idempotency_key)

    def save_mcp_connector(
        self, connector: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Registers or updates an outbound MCP client connector."""
        return self._platform_write("POST", "/v1/connectors/mcp", connector, idempotency_key)

    def discover_mcp_connector(
        self, slug: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Discovers tools exposed by a registered outbound MCP connector."""
        return self._platform_write("POST", f"/v1/connectors/mcp/{_segment(slug)}/discover", {}, idempotency_key)

    def invoke_mcp_connector(
        self,
        slug: str,
        tool_name: str,
        *,
        arguments: Optional[Mapping[str, Any]] = None,
        warrant_token: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Invokes a tool on a registered outbound MCP connector under SSRF and warrant guards."""
        body = _present(tool_name=tool_name, arguments=arguments, warrant_token=warrant_token)
        return self._platform_write(
            "POST", f"/v1/connectors/mcp/{_segment(slug)}/invoke", body, idempotency_key
        )

    def delete_mcp_connector(self, slug: str, *, idempotency_key: Optional[str] = None) -> Json:
        """Deletes a registered outbound MCP connector by slug."""
        return self._platform_write("DELETE", f"/v1/connectors/mcp/{_segment(slug)}", None, idempotency_key)

    # -- Validation rules, formula fields, meeting prep & workspace --------

    def list_validation_rules(self, *, object_slug: Optional[str] = None) -> Json:
        """Lists cross-record validation rules."""
        query = _present(object_slug=object_slug)
        return self._request("GET", "/v1/validation-rules", query=query or None)

    def save_validation_rule(
        self, rule: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Creates or updates a validation rule."""
        return self._platform_write("POST", "/v1/validation-rules", rule, idempotency_key)

    def delete_validation_rule(
        self, rule_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Deletes a validation rule by ID."""
        return self._platform_write("DELETE", f"/v1/validation-rules/{_segment(rule_id)}", None, idempotency_key)

    def list_formula_fields(self, *, object_slug: Optional[str] = None) -> Json:
        """Lists computed formula fields."""
        query = _present(object_slug=object_slug)
        return self._request("GET", "/v1/formula-fields", query=query or None)

    def save_formula_field(
        self, formula: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Creates or updates a computed formula field."""
        return self._platform_write("POST", "/v1/formula-fields", formula, idempotency_key)

    def delete_formula_field(
        self, formula_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Deletes a computed formula field by ID."""
        return self._platform_write("DELETE", f"/v1/formula-fields/{_segment(formula_id)}", None, idempotency_key)

    def list_meeting_preps(
        self, *, object_slug: Optional[str] = None, record_id: Optional[str] = None
    ) -> Json:
        """Lists generated meeting prep briefs."""
        query = _present(object_slug=object_slug, record_id=record_id)
        return self._request("GET", "/v1/meetings/prep", query=query or None)

    def correct_meeting_prep(
        self, prep_id: str, correction: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Records a rep correction on a meeting prep brief."""
        return self._platform_write(
            "PATCH",
            f"/v1/meetings/prep/{_segment(prep_id)}/correction",
            {"correction": correction},
            idempotency_key,
        )

    def get_workspace_sync_readiness(self) -> Json:
        """Fetches workspace sync readiness diagnostics."""
        return self._request("GET", "/v1/workspace/sync-readiness")

    def get_portal_branding(self) -> Json:
        """Fetches public portal branding settings."""
        return self._request("GET", "/v1/workspace/portal-branding")

    def update_portal_branding(
        self, branding: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Updates public portal branding settings."""
        return self._platform_write("PUT", "/v1/workspace/portal-branding", branding, idempotency_key)

    def get_gtm_scoring_policy(self) -> Json:
        """Fetches GTM lead/account scoring policy thresholds."""
        return self._request("GET", "/v1/workspace/gtm-scoring")

    def update_gtm_scoring_policy(
        self, policy: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Updates GTM lead/account scoring policy thresholds."""
        return self._platform_write("PUT", "/v1/workspace/gtm-scoring", policy, idempotency_key)
