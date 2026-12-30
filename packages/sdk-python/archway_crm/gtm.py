"""Archway CRM GTM Router, Revival Radar, Threading Gaps, Dreaming, and Multi-Inbox Rotation endpoints.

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


class GtmMixin:
    """Adds GTM GitOps, Middle-Out Capture Router, Revival Radar, Buying Committee Threading,
    GTM Knowledge Dreaming, Buyer Journey Simulator, Command Sweep, and Multi-Inbox Sequence
    Rotation endpoints to :class:`ArchwayCrmClient`."""

    _request: Callable[..., Json]

    def _gtm_write(
        self,
        method: str,
        path: str,
        body: Optional[Mapping[str, Any]],
        idempotency_key: Optional[str],
    ) -> Json:
        return self._request(
            method,
            path,
            {} if body is None else body,
            headers={"Idempotency-Key": idempotency_key or str(uuid.uuid4())},
        )

    # -- GTM GitOps configuration ------------------------------------------

    def export_gtm_config(self) -> Json:
        """Exports the workspace's declarative GTM configuration as versioned JSON."""
        return self._request("GET", "/v1/gtm/config/export")

    def diff_gtm_config(
        self, config: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Computes a dry-run diff between a candidate GTM config and live workspace state."""
        return self._gtm_write("POST", "/v1/gtm/config/diff", config, idempotency_key)

    def apply_gtm_config(
        self, config: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Applies a declarative GTM configuration bundle to the workspace."""
        return self._gtm_write("POST", "/v1/gtm/config/apply", config, idempotency_key)

    # -- Middle-Out Capture Router & 4-Field Return Stroke -----------------

    def capture_gtm_lead(
        self, payload: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Captures an inbound or outbound GTM signal with immutable origin bucket locking and
        deterministic submission idempotency via ``Idempotency-Key`` or ``submission_id``."""
        return self._gtm_write("POST", "/v1/gtm/capture", payload, idempotency_key)

    def record_deal_outcome(
        self,
        deal_id: str,
        outcome: Mapping[str, Any],
        *,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Records the 4-field closed-deal return stroke (outcome, loss/win reason, origin bucket,
        competitor, and time in motion)."""
        return self._gtm_write("POST", f"/v1/deals/{_segment(deal_id)}/outcome", outcome, idempotency_key)

    def get_origin_buckets(self) -> Json:
        """Returns origin-bucket ROI, motion lane splits, and recent loss reasons."""
        return self._request("GET", "/v1/analytics/origin-buckets")

    # -- Revival Radar & Zero-PII Evidence Drops ---------------------------

    def get_revival_radar(self) -> Json:
        """Returns closed-lost deals entering their revival window based on parsed timing cues."""
        return self._request("GET", "/v1/analytics/revival-radar")

    def queue_revival_proposals(
        self,
        *,
        deal_ids: Optional[Sequence[str]] = None,
        max_count: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Queues warm revival drafts into the operator /today inbox."""
        body = _present(deal_ids=list(deal_ids) if deal_ids is not None else None, max_count=max_count)
        return self._gtm_write("POST", "/v1/revivals/queue-proposals", body, idempotency_key)

    def generate_evidence_drop(
        self, *, quarter: Optional[str] = None, idempotency_key: Optional[str] = None
    ) -> Json:
        """Generates a zero-PII quarterly GTM evidence drop summarizing loss themes and bucket ROI."""
        body = _present(quarter=quarter)
        return self._gtm_write("POST", "/v1/reports/evidence-drop", body, idempotency_key)

    # -- Living Account GTM Journey & Lane Promotion -----------------------

    def get_account_gtm_journey(self, object_slug: str, record_id: str) -> Json:
        """Loads the living GTM journey timeline, origin bucket, and return stroke for a record."""
        path = f"/v1/records/{_segment(object_slug)}/{_segment(record_id)}/gtm-journey"
        return self._request("GET", path)

    def promote_record_motion_lane(
        self,
        object_slug: str,
        record_id: str,
        target_lane: str,
        *,
        reason: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Promotes a person, company, or deal to a target motion lane (LOW, MID, or HIGH)."""
        path = f"/v1/records/{_segment(object_slug)}/{_segment(record_id)}/promote-lane"
        body = _present(target_lane=target_lane, reason=reason)
        return self._gtm_write("POST", path, body, idempotency_key)

    # -- GTM Knowledge Dreaming, Threading Gaps, Simulator & Command Sweep -

    def run_gtm_dreaming(
        self, *, apply: bool = False, idempotency_key: Optional[str] = None
    ) -> Json:
        """Previews or writes synthesized GTM learnings to ``knowledge/workspace/gtm-learnings.md``."""
        return self._gtm_write("POST", "/v1/gtm/dream", {"apply": apply}, idempotency_key)

    def get_threading_gaps(self, *, min_amount_cents: Optional[int] = None) -> Json:
        """Returns open high-value deals that are single-threaded and lack buying-committee roles."""
        query = {"min_amount_cents": str(min_amount_cents)} if min_amount_cents is not None else None
        return self._request("GET", "/v1/analytics/threading-gaps", query=query)

    def queue_threading_proposals(
        self,
        *,
        deal_ids: Optional[Sequence[str]] = None,
        max_count: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Queues multi-threading outreach proposals into the operator /today inbox."""
        body = _present(deal_ids=list(deal_ids) if deal_ids is not None else None, max_count=max_count)
        return self._gtm_write("POST", "/v1/analytics/threading-gaps/queue-proposals", body, idempotency_key)

    def simulate_gtm_journey(
        self,
        *,
        company_name: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Runs a live 3-step buyer journey simulation proving origin lock and HIGH-lane promotion."""
        body = _present(company_name=company_name)
        return self._gtm_write("POST", "/v1/gtm/simulate-journey", body, idempotency_key)

    def run_gtm_command_sweep(
        self, *, dry_run: bool = False, idempotency_key: Optional[str] = None
    ) -> Json:
        """Runs the Morning GTM Command Sweep across revivals, threading gaps, dreaming drift, and cadences."""
        return self._gtm_write("POST", "/v1/gtm/command-sweep", {"dry_run": dry_run}, idempotency_key)

    # -- Multi-Inbox Sequence Rotation (Commercial Eligibility Guarded) ----

    def preview_cadence_batch(
        self,
        sequence_slug: str,
        person_ids: Sequence[str],
        *,
        mailbox_ids: Optional[Sequence[str]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Returns eligibility, template_id and template_revision for the caller to review."""
        body = _present(
            sequence_slug=sequence_slug,
            person_ids=list(person_ids),
            mailbox_ids=list(mailbox_ids) if mailbox_ids is not None else None,
        )
        return self._gtm_write("POST", "/v1/cadences/preview-batch", body, idempotency_key)

    def enroll_cadence_batch(
        self,
        sequence_slug: str,
        person_ids: Sequence[str],
        *,
        template_id: str,
        template_revision: str,
        mailbox_ids: Optional[Sequence[str]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Round-robin enrolls contacts across active rep mailboxes, suppressing existing customers,
        contacts with unresolved critical Helpdesk escalations, opted-out contacts, and interlocks."""
        body = _present(
            sequence_slug=sequence_slug,
            template_id=template_id,
            template_revision=template_revision,
            person_ids=list(person_ids),
            mailbox_ids=list(mailbox_ids) if mailbox_ids is not None else None,
        )
        return self._gtm_write("POST", "/v1/cadences/enroll-batch", body, idempotency_key)
