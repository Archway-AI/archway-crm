"""Archway CRM v2.5 multi-pipeline customization endpoints. Uses only the Python standard library."""

from __future__ import annotations

import urllib.parse
import uuid
from typing import Any, Callable, Dict, Mapping, Sequence

Json = Dict[str, Any]


# These two match the helpers in client.py. They are repeated because client.py cannot use V25Mixin
# as a base class if this module imports from it.
def _segment(value: str) -> str:
    """Escapes one path segment."""
    if not value or value in (".", ".."):
        raise ValueError(f"Invalid path value {value!r}")
    return urllib.parse.quote(value, safe="")


def _present(**values: Any) -> Json:
    """Drops arguments the caller left out."""
    return {key: value for key, value in values.items() if value is not None}


class V25Mixin:
    """Adds the v2.5 multi-pipeline endpoints to a class that has ``ArchwayCrmClient._request``.

    Methods that take a ``Mapping`` send it unchanged, so ``None`` values reach the server and clear
    nullable fields. Every mutating method sends an ``Idempotency-Key``. Pass ``idempotency_key`` to
    make your own retries safe too.
    """

    _request: Callable[..., Json]

    def _v25_write(
        self, method: str, path: str, body: Mapping[str, Any] | None, idempotency_key: str | None
    ) -> Json:
        return self._request(method, path, body, headers={"Idempotency-Key": idempotency_key or str(uuid.uuid4())})

    # -- Pipelines ---------------------------------------------------------

    def list_pipelines(self, *, include_archived: bool | None = None) -> Json:
        """Lists pipelines with ordered stages, Stage-Gate Blueprints, live deal counts, and starter templates."""
        query = (
            {"include_archived": "true" if include_archived else "false"}
            if include_archived is not None
            else None
        )
        return self._request("GET", "/v1/pipelines", query=query)

    def get_pipeline(self, slug: str) -> Json:
        return self._request("GET", f"/v1/pipelines/{_segment(slug)}")

    def create_pipeline(
        self, pipeline: Mapping[str, Any], *, idempotency_key: str | None = None
    ) -> Json:
        return self._v25_write("POST", "/v1/pipelines", pipeline, idempotency_key)

    def update_pipeline(
        self, slug: str, patch: Mapping[str, Any], *, idempotency_key: str | None = None
    ) -> Json:
        return self._v25_write("PATCH", f"/v1/pipelines/{_segment(slug)}", patch, idempotency_key)

    def set_default_pipeline(self, slug: str, *, idempotency_key: str | None = None) -> Json:
        return self._v25_write("POST", f"/v1/pipelines/{_segment(slug)}/set-default", {}, idempotency_key)

    def delete_pipeline(
        self,
        slug: str,
        *,
        mode: str | None = None,
        migrate_to_pipeline_slug: str | None = None,
        migrate_to_stage_slug: str | None = None,
        dry_run: bool | None = None,
        warrant_token: str | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        """Archives or permanently deletes a pipeline. Pass ``dry_run=True`` to preview affected deals."""
        body = _present(
            mode=mode,
            migrate_to_pipeline_slug=migrate_to_pipeline_slug,
            migrate_to_stage_slug=migrate_to_stage_slug,
            dry_run=dry_run,
            warrant_token=warrant_token,
        )
        return self._v25_write("DELETE", f"/v1/pipelines/{_segment(slug)}", body or None, idempotency_key)

    # -- Pipeline stages ---------------------------------------------------

    def create_pipeline_stage(
        self, pipeline_slug: str, stage: Mapping[str, Any], *, idempotency_key: str | None = None
    ) -> Json:
        path = f"/v1/pipelines/{_segment(pipeline_slug)}/stages"
        return self._v25_write("POST", path, stage, idempotency_key)

    def replace_pipeline_stages(
        self,
        pipeline_slug: str,
        stages: Sequence[Mapping[str, Any]],
        *,
        migrate_removed_to: Mapping[str, str] | None = None,
        dry_run: bool | None = None,
        warrant_token: str | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        """Atomically reorders or replaces all stages in a pipeline."""
        body = _present(
            stages=stages,
            migrate_removed_to=migrate_removed_to,
            dry_run=dry_run,
            warrant_token=warrant_token,
        )
        path = f"/v1/pipelines/{_segment(pipeline_slug)}/stages"
        return self._v25_write("PUT", path, body, idempotency_key)

    def update_pipeline_stage(
        self,
        pipeline_slug: str,
        stage_slug: str,
        patch: Mapping[str, Any],
        *,
        idempotency_key: str | None = None,
    ) -> Json:
        path = f"/v1/pipelines/{_segment(pipeline_slug)}/stages/{_segment(stage_slug)}"
        return self._v25_write("PATCH", path, patch, idempotency_key)

    def delete_pipeline_stage(
        self,
        pipeline_slug: str,
        stage_slug: str,
        *,
        migrate_to_stage_slug: str | None = None,
        dry_run: bool | None = None,
        warrant_token: str | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        """Deletes a stage, optionally migrating active deals to ``migrate_to_stage_slug``."""
        body = _present(
            migrate_to_stage_slug=migrate_to_stage_slug,
            dry_run=dry_run,
            warrant_token=warrant_token,
        )
        path = f"/v1/pipelines/{_segment(pipeline_slug)}/stages/{_segment(stage_slug)}"
        return self._v25_write("DELETE", path, body or None, idempotency_key)

    # -- Deal transfer & Ask pipeline proposals ----------------------------

    def transfer_deal_pipeline(
        self,
        deal_id: str,
        pipeline_slug: str,
        stage_slug: str,
        *,
        notes: str | None = None,
        warrant_token: str | None = None,
        idempotency_key: str | None = None,
    ) -> Json:
        """Moves a deal to another active pipeline and stage, evaluating target Stage-Gate Blueprints."""
        body = _present(
            pipeline_slug=pipeline_slug,
            stage_slug=stage_slug,
            notes=notes,
            warrant_token=warrant_token,
        )
        return self._v25_write("POST", f"/v1/deals/{_segment(deal_id)}/transfer-pipeline", body, idempotency_key)

    def apply_ask_pipeline_proposal(
        self, proposal: Mapping[str, Any], *, idempotency_key: str | None = None
    ) -> Json:
        """Applies a structured pipeline proposal returned by Ask Archway."""
        return self._v25_write("POST", "/v1/agent/ask/apply-pipeline", proposal, idempotency_key)
