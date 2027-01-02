"""Automated OpenAPI 3.1 route parity and 1:1 TypeScript/Python SDK parity suite."""

from __future__ import annotations

import json
import re
import subprocess
import sys
import unittest
import urllib.parse
from pathlib import Path
from typing import Any, Callable, Dict, List, Set, Tuple
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from archway_crm import ArchwayCrmClient  # noqa: E402


def _load_openapi_and_ts_sdk() -> Tuple[Dict[str, Any], List[str]]:
    script = """
import { buildCrmOpenApiSpec } from './apps/api/dist/openapi.js';
import { createCrmClient } from './packages/sdk/dist/index.js';

const spec = buildCrmOpenApiSpec('https://api.crm.archwayai.com');
const client = createCrmClient({ baseUrl: 'https://api.crm.archwayai.com', token: 'tok' });
const tsMethods = Object.keys(client).filter((k) => typeof client[k] === 'function').sort();
console.log(JSON.stringify({ paths: spec.paths, tsMethods }));
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        check=True,
    )
    payload = json.loads(proc.stdout)
    return payload["paths"], payload["tsMethods"]


def _compile_openapi_matcher(paths: Dict[str, Any]) -> Callable[[str, str], str | None]:
    exact: Dict[str, str] = {}
    patterns: List[Tuple[str, str, re.Pattern[str]]] = []

    for route_path, methods in paths.items():
        if not isinstance(methods, dict):
            continue
        for method in methods:
            upper = method.upper()
            if upper not in ("GET", "POST", "PUT", "PATCH", "DELETE"):
                continue
            if "{" not in route_path:
                exact[f"{upper} {route_path}"] = route_path
                continue
            segments = []
            for segment in route_path.split("/"):
                if segment == "{path}" and route_path == "/v1/filesystem/{path}":
                    segments.append(".+")
                elif segment.startswith("{") and segment.endswith("}"):
                    segments.append("[^/]+")
                else:
                    segments.append(re.escape(segment))
            patterns.append((upper, route_path, re.compile("^" + "/".join(segments) + "$")))

    def match(method: str, pathname: str) -> str | None:
        upper = method.upper()
        direct = exact.get(f"{upper} {pathname}")
        if direct is not None:
            return direct
        for pat_method, template, regex in patterns:
            if pat_method == upper and regex.match(pathname):
                return template
        return None

    return match


# Explicit overrides where idiomatic Python names differ from naive camelCase->snake_case.
TS_TO_PYTHON_OVERRIDES: Dict[str, str] = {
    "healthz": "health",
    "iterateRecords": "iter_records",
    "callTool": "mcp_call_tool",
    "getOriginBucketAnalytics": "get_origin_buckets",
    "getOpenApi": "get_openapi",
    "getRecord360": "get_record_360",
    "startOAuthConnect": "start_oauth_connect",
    "revokeOAuthBinding": "revoke_oauth_binding",
}


def _ts_to_python_name(ts_name: str) -> str:
    if ts_name in TS_TO_PYTHON_OVERRIDES:
        return TS_TO_PYTHON_OVERRIDES[ts_name]
    return re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", ts_name).lower()


# Exhaustive invocation table for every public method on ArchwayCrmClient.
PYTHON_METHOD_CALLS: Dict[str, Callable[[ArchwayCrmClient], Any]] = {
    # Core client.py
    "health": lambda c: c.health(),
    "query_records": lambda c: c.query_records("deal", limit=5),
    "iter_records": lambda c: list(c.iter_records("deal", limit=1, max_pages=1)),
    "get_record": lambda c: c.get_record("deal", "rec_1"),
    "create_record": lambda c: c.create_record("deal", {"title": "Acme"}),
    "update_record": lambda c: c.update_record("deal", "rec_1", {"title": "Acme 2"}),
    "list_deleted_items": lambda c: c.list_deleted_items(object_slug="deal", limit=10),
    "restore_deleted_record": lambda c: c.restore_deleted_record("deal", "rec_1"),
    "hybrid_search": lambda c: c.hybrid_search("acme", object_slugs=["deal"], limit=5),
    "ask_revenue_agent": lambda c: c.ask_revenue_agent("Top deals?"),
    "execute_ask_action": lambda c: c.execute_ask_action("s1", "a1", mode="execute"),
    "list_capture_suggestions": lambda c: c.list_capture_suggestions(status="pending", limit=5),
    "scan_auto_capture": lambda c: c.scan_auto_capture(lookback_days=7),
    "accept_capture_suggestion": lambda c: c.accept_capture_suggestion("sug_1"),
    "list_inbox_threads": lambda c: c.list_inbox_threads(limit=20, status="open"),
    "update_inbox_thread_state": lambda c: c.update_inbox_thread_state("deal:d1", {"status": "open"}),
    "add_inbox_thread_note": lambda c: c.add_inbox_thread_note("deal:d1", "Internal note"),
    "draft_inbox_copilot_reply": lambda c: c.draft_inbox_copilot_reply("deal:d1", tone="concise"),
    "list_filesystem": lambda c: c.list_filesystem(root="knowledge"),
    "read_filesystem": lambda c: c.read_filesystem("knowledge/workspace/icp.md"),
    "put_filesystem": lambda c: c.put_filesystem("knowledge/workspace/icp.md", "# ICP", title="ICP"),
    "list_user_memories": lambda c: c.list_user_memories(),
    "add_user_memory": lambda c: c.add_user_memory("Prefers concise briefs"),
    "get_workspace_policy": lambda c: c.get_workspace_policy(),
    "list_mcp_connectors": lambda c: c.list_mcp_connectors(),
    "generate_meeting_prep": lambda c: c.generate_meeting_prep(object_slug="deal", record_id="rec_1"),
    "mcp_call_tool": lambda c: c.mcp_call_tool("crm_get_today_briefing", {}),

    # GtmMixin
    "export_gtm_config": lambda c: c.export_gtm_config(),
    "diff_gtm_config": lambda c: c.diff_gtm_config({"schema": "archway.crm.gtm.v1"}),
    "apply_gtm_config": lambda c: c.apply_gtm_config({"schema": "archway.crm.gtm.v1"}),
    "capture_gtm_lead": lambda c: c.capture_gtm_lead({"origin_bucket": "pricing_estimator"}),
    "record_deal_outcome": lambda c: c.record_deal_outcome("deal_1", {"deal_outcome": "won"}),
    "get_origin_buckets": lambda c: c.get_origin_buckets(),
    "get_revival_radar": lambda c: c.get_revival_radar(),
    "queue_revival_proposals": lambda c: c.queue_revival_proposals(max_count=3),
    "generate_evidence_drop": lambda c: c.generate_evidence_drop(quarter="2027-Q1"),
    "get_account_gtm_journey": lambda c: c.get_account_gtm_journey("deal", "deal_1"),
    "promote_record_motion_lane": lambda c: c.promote_record_motion_lane("deal", "deal_1", "HIGH"),
    "run_gtm_dreaming": lambda c: c.run_gtm_dreaming(apply=False),
    "get_threading_gaps": lambda c: c.get_threading_gaps(min_amount_cents=100000),
    "queue_threading_proposals": lambda c: c.queue_threading_proposals(max_count=2),
    "simulate_gtm_journey": lambda c: c.simulate_gtm_journey(company_name="Acme"),
    "run_gtm_command_sweep": lambda c: c.run_gtm_command_sweep(dry_run=True),
    "preview_cadence_batch": lambda c: c.preview_cadence_batch("seq_1", ["p1"]),
    "enroll_cadence_batch": lambda c: c.enroll_cadence_batch("seq_1", ["p1"], template_id="t1", template_revision="r1"),

    # V24Mixin
    "ask_v2": lambda c: c.ask_v2("Pipeline summary"),
    "list_ask_threads": lambda c: c.list_ask_threads(limit=10),
    "get_ask_thread": lambda c: c.get_ask_thread("thr_1"),
    "delete_ask_thread": lambda c: c.delete_ask_thread("thr_1"),
    "apply_schema_field": lambda c: c.apply_schema_field("deal", "tier"),
    "list_backfill_jobs": lambda c: c.list_backfill_jobs(limit=10),
    "run_field_backfill": lambda c: c.run_field_backfill("deal", "tier", "Extract tier"),
    "apply_field_backfill": lambda c: c.apply_field_backfill("job_1", min_confidence=0.8),
    "get_embedding_stats": lambda c: c.get_embedding_stats(),
    "reindex_embeddings": lambda c: c.reindex_embeddings(limit=10),
    "search_semantic": lambda c: c.search_semantic("enterprise security"),
    "get_slack_config": lambda c: c.get_slack_config(),
    "upsert_slack_config": lambda c: c.upsert_slack_config({"workspace_name": "Archway", "enabled": True}),
    "delete_slack_config": lambda c: c.delete_slack_config(),
    "send_slack_notification": lambda c: c.send_slack_notification("Alert", "Deal won"),
    "send_meeting_prep_to_slack": lambda c: c.send_meeting_prep_to_slack("prep_1"),
    "get_enrichment_policy": lambda c: c.get_enrichment_policy(),
    "update_enrichment_policy": lambda c: c.update_enrichment_policy({"auto_enrich_on_create": True}),
    "enrich_batch": lambda c: c.enrich_batch("company", ["co_1"]),
    "list_relationships": lambda c: c.list_relationships(object_slug="company", limit=10),
    "get_relationship_score": lambda c: c.get_relationship_score("company", "co_1"),
    "recompute_relationships": lambda c: c.recompute_relationships(),
    "update_view_columns": lambda c: c.update_view_columns("open_deals", [{"key": "title", "visible": True}]),
    "get_record_layout": lambda c: c.get_record_layout("deal"),
    "update_record_layout": lambda c: c.update_record_layout("deal", {"sections": []}),
    "list_dashboards": lambda c: c.list_dashboards(),
    "upsert_dashboard": lambda c: c.upsert_dashboard({"slug": "exec", "name": "Exec"}),
    "delete_dashboard": lambda c: c.delete_dashboard("exec"),
    "send_dashboard_digest": lambda c: c.send_dashboard_digest("exec"),
    "update_mailbox_limits": lambda c: c.update_mailbox_limits("mb_1", daily_send_limit=50),
    "get_mailbox_quota": lambda c: c.get_mailbox_quota("mb_1"),
    "get_email_tracking_stats": lambda c: c.get_email_tracking_stats(template_slug="intro"),
    "clip_upsert": lambda c: c.clip_upsert("https://acme.test", company={"name": "Acme"}),
    "list_connector_catalog": lambda c: c.list_connector_catalog(),
    "list_teams": lambda c: c.list_teams(),
    "upsert_team": lambda c: c.upsert_team({"slug": "west", "name": "West"}),
    "delete_team": lambda c: c.delete_team("west"),
    "list_territories": lambda c: c.list_territories(object_slug="company"),
    "upsert_territory": lambda c: c.upsert_territory({"slug": "na", "name": "North America"}),
    "delete_territory": lambda c: c.delete_territory("na"),
    "evaluate_territories": lambda c: c.evaluate_territories({"name": "Acme"}, object_slug="company"),
    "list_sso_providers": lambda c: c.list_sso_providers(),
    "upsert_sso_provider": lambda c: c.upsert_sso_provider({"slug": "okta", "protocol": "oidc", "display_name": "Okta"}),
    "delete_sso_provider": lambda c: c.delete_sso_provider("okta"),
    "list_scim_tokens": lambda c: c.list_scim_tokens(),
    "create_scim_token": lambda c: c.create_scim_token("Okta SCIM"),
    "revoke_scim_token": lambda c: c.revoke_scim_token("tok_1"),
    "list_scim_users": lambda c: c.list_scim_users(),

    # V25Mixin
    "list_pipelines": lambda c: c.list_pipelines(include_archived=True),
    "get_pipeline": lambda c: c.get_pipeline("new_business"),
    "create_pipeline": lambda c: c.create_pipeline({"slug": "enterprise", "name": "Enterprise", "stages": []}),
    "update_pipeline": lambda c: c.update_pipeline("enterprise", {"name": "Enterprise Sales"}),
    "set_default_pipeline": lambda c: c.set_default_pipeline("enterprise"),
    "delete_pipeline": lambda c: c.delete_pipeline("enterprise", dry_run=True),
    "create_pipeline_stage": lambda c: c.create_pipeline_stage("enterprise", {"slug": "proposal", "name": "Proposal"}),
    "replace_pipeline_stages": lambda c: c.replace_pipeline_stages("enterprise", [{"slug": "discovery", "name": "Discovery"}]),
    "update_pipeline_stage": lambda c: c.update_pipeline_stage("enterprise", "discovery", {"name": "Discovery Call"}),
    "delete_pipeline_stage": lambda c: c.delete_pipeline_stage("enterprise", "discovery", dry_run=True),
    "transfer_deal_pipeline": lambda c: c.transfer_deal_pipeline("deal_1", "enterprise", "discovery"),
    "apply_ask_pipeline_proposal": lambda c: c.apply_ask_pipeline_proposal({"action": "create_pipeline", "pipeline_slug": "partners"}),

    # PlatformMixin
    "get_agent_card": lambda c: c.get_agent_card(),
    "get_llms_txt": lambda c: c.get_llms_txt(),
    "get_openapi": lambda c: c.get_openapi(),
    "get_record_360": lambda c: c.get_record_360("deal", "rec_1", compact=True),
    "archive_record": lambda c: c.archive_record("deal", "rec_1"),
    "scan_duplicates": lambda c: c.scan_duplicates("company", min_score_bps=7000, limit=10),
    "merge_records": lambda c: c.merge_records("company", "co_1", "co_2", reason="dup"),
    "simulate": lambda c: c.simulate({"action": "stage_move", "deal_id": "rec_1"}),
    "get_forecast": lambda c: c.get_forecast(quarter="2027-Q1", currency="USD"),
    "get_revenue_analytics": lambda c: c.get_revenue_analytics(),
    "get_attribution": lambda c: c.get_attribution(currency="USD"),
    "run_custom_analytics_query": lambda c: c.run_custom_analytics_query("deal", "count"),
    "get_renewal_radar": lambda c: c.get_renewal_radar(),
    "queue_renewal_proposals": lambda c: c.queue_renewal_proposals(max_count=3),
    "list_leases": lambda c: c.list_leases(object_slug="deal"),
    "claim_lease": lambda c: c.claim_lease("deal", "rec_1", "review"),
    "release_lease": lambda c: c.release_lease("deal", "rec_1"),
    "list_runs": lambda c: c.list_runs(agent_slug="eve", limit=10),
    "log_handoff": lambda c: c.log_handoff("Handed off"),
    "queue_proposal": lambda c: c.queue_proposal({"kind": "stage_move", "headline": "Move deal"}),
    "list_eval_runs": lambda c: c.list_eval_runs(agent_slug="eve", limit=5),
    "run_agent_eval": lambda c: c.run_agent_eval("eve"),
    "mcp": lambda c: c.mcp("tools/list"),
    "get_integrations_status": lambda c: c.get_integrations_status(),
    "start_oauth_connect": lambda c: c.start_oauth_connect("google", scope_preset="mail_and_calendar"),
    "revoke_oauth_binding": lambda c: c.revoke_oauth_binding("connect:default/google"),
    "mint_portal_link": lambda c: c.mint_portal_link("lead_form", slug="demo"),
    "create_abm_room": lambda c: c.create_abm_room(company_id="co_1", headline="Welcome"),
    "list_views": lambda c: c.list_views(object_slug="deal"),
    "save_view": lambda c: c.save_view({"slug": "open_deals", "name": "Open Deals", "object_slug": "deal"}),
    "delete_view": lambda c: c.delete_view("open_deals"),
    "list_email_templates": lambda c: c.list_email_templates(category="follow_up"),
    "save_email_template": lambda c: c.save_email_template({"slug": "intro", "name": "Intro", "subject_template": "Hi", "body_template": "Hello"}),
    "delete_email_template": lambda c: c.delete_email_template("intro"),
    "upload_deal_document": lambda c: c.upload_deal_document("deal", "rec_1", {"title": "MSA", "filename": "msa.pdf", "content_type": "application/pdf", "content_base64": "JVBERi0="}),
    "download_deal_document": lambda c: c.download_deal_document("doc_1"),
    "list_role_policies": lambda c: c.list_role_policies(),
    "save_role_policy": lambda c: c.save_role_policy({"slug": "ae", "name": "AE"}),
    "delete_role_policy": lambda c: c.delete_role_policy("ae"),
    "get_effective_role_policy": lambda c: c.get_effective_role_policy(),
    "list_playbook_rules": lambda c: c.list_playbook_rules(),
    "save_playbook_rule": lambda c: c.save_playbook_rule({"slug": "rule_1", "name": "Rule 1"}),
    "delete_playbook_rule": lambda c: c.delete_playbook_rule("rule_1"),
    "release_playbook_run": lambda c: c.release_playbook_run("run_1"),
    "dismiss_playbook_run": lambda c: c.dismiss_playbook_run("run_1"),
    "retry_playbook_run": lambda c: c.retry_playbook_run("run_1"),
    "list_report_widgets": lambda c: c.list_report_widgets(),
    "save_report_widget": lambda c: c.save_report_widget({"slug": "w1", "name": "Widget 1"}),
    "delete_report_widget": lambda c: c.delete_report_widget("w1"),
    "generate_executive_digest": lambda c: c.generate_executive_digest(quarter="2027-Q1"),
    "get_estate_signals": lambda c: c.get_estate_signals("deal", "rec_1"),
    "list_deal_milestones": lambda c: c.list_deal_milestones("deal_1"),
    "upsert_deal_milestone": lambda c: c.upsert_deal_milestone("deal_1", {"title": "Security Review"}),
    "list_deal_comments": lambda c: c.list_deal_comments("deal_1"),
    "post_deal_comment": lambda c: c.post_deal_comment("deal_1", "Looks good"),
    "set_quote_signers": lambda c: c.set_quote_signers("quote_1", [{"email": "cfo@acme.test"}]),
    "run_pricing_objection_autopilot": lambda c: c.run_pricing_objection_autopilot({"deal_id": "deal_1"}),
    "run_stale_deal_rescue": lambda c: c.run_stale_deal_rescue({"deal_id": "deal_1"}),
    "ingest_provider_transcript": lambda c: c.ingest_provider_transcript("granola", "deal_1", {"text": "hello"}),
    "get_transcript_webhook_config": lambda c: c.get_transcript_webhook_config(),
    "list_notifications": lambda c: c.list_notifications(unread_only=True, limit=10),
    "mark_notifications_read": lambda c: c.mark_notifications_read(all=True),
    "list_sequence_templates": lambda c: c.list_sequence_templates(),
    "save_sequence_template": lambda c: c.save_sequence_template({"slug": "seq_1", "name": "Seq 1", "steps": []}),
    "delete_sequence_template": lambda c: c.delete_sequence_template("seq_1"),
    "pause_cadence": lambda c: c.pause_cadence("cad_1", reason="wait"),
    "resume_cadence": lambda c: c.resume_cadence("cad_1"),
    "cancel_cadence": lambda c: c.cancel_cadence("cad_1", reason="closed"),
    "list_inbox_thread_notes": lambda c: c.list_inbox_thread_notes("deal:d1"),
    "get_worker_status": lambda c: c.get_worker_status(),
    "list_ask_history": lambda c: c.list_ask_history(limit=10),
    "dismiss_capture_suggestion": lambda c: c.dismiss_capture_suggestion("sug_1"),
    "accept_capture_suggestions_batch": lambda c: c.accept_capture_suggestions_batch(ids=["sug_1"]),
    "get_capture_policy": lambda c: c.get_capture_policy(mailbox_key="mb_1"),
    "update_capture_policy": lambda c: c.update_capture_policy({"mode": "on_reply"}),
    "list_excluded_activities": lambda c: c.list_excluded_activities(status="quarantined"),
    "restore_excluded_activity": lambda c: c.restore_excluded_activity("exc_1"),
    "delete_filesystem": lambda c: c.delete_filesystem("knowledge/workspace/icp.md"),
    "propose_kb_update": lambda c: c.propose_kb_update("knowledge/workspace/icp.md", "# ICP"),
    "delete_user_memory": lambda c: c.delete_user_memory("mem_1"),
    "update_workspace_policy": lambda c: c.update_workspace_policy({"require_approval": True}),
    "get_agent_settings": lambda c: c.get_agent_settings(),
    "update_agent_settings": lambda c: c.update_agent_settings({"default_tone": "concise"}),
    "save_mcp_connector": lambda c: c.save_mcp_connector({"slug": "kb", "endpoint_url": "https://kb.example.test"}),
    "discover_mcp_connector": lambda c: c.discover_mcp_connector("kb"),
    "invoke_mcp_connector": lambda c: c.invoke_mcp_connector("kb", "search"),
    "delete_mcp_connector": lambda c: c.delete_mcp_connector("kb"),
    "list_validation_rules": lambda c: c.list_validation_rules(object_slug="deal"),
    "save_validation_rule": lambda c: c.save_validation_rule({"object_slug": "deal", "name": "Rule"}),
    "delete_validation_rule": lambda c: c.delete_validation_rule("vr_1"),
    "list_formula_fields": lambda c: c.list_formula_fields(object_slug="deal"),
    "save_formula_field": lambda c: c.save_formula_field({"object_slug": "deal", "slug": "arr"}),
    "delete_formula_field": lambda c: c.delete_formula_field("ff_1"),
    "list_meeting_preps": lambda c: c.list_meeting_preps(object_slug="deal", record_id="rec_1"),
    "correct_meeting_prep": lambda c: c.correct_meeting_prep("prep_1", "Use ARR"),
    "get_workspace_sync_readiness": lambda c: c.get_workspace_sync_readiness(),
    "get_portal_branding": lambda c: c.get_portal_branding(),
    "update_portal_branding": lambda c: c.update_portal_branding({"accent_color": "#111111"}),
    "get_gtm_scoring_policy": lambda c: c.get_gtm_scoring_policy(),
    "update_gtm_scoring_policy": lambda c: c.update_gtm_scoring_policy({"tier1_min_score": 75}),
}


class OpenApiAndTsParityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.openapi_paths, cls.ts_methods = _load_openapi_and_ts_sdk()
        cls.match_route = staticmethod(_compile_openapi_matcher(cls.openapi_paths))

    def test_1_to_1_method_parity_between_ts_and_python_sdks(self) -> None:
        py_methods = sorted(
            name
            for name in dir(ArchwayCrmClient)
            if not name.startswith("_") and callable(getattr(ArchwayCrmClient, name))
        )
        expected_py_from_ts = sorted(_ts_to_python_name(m) for m in self.ts_methods)

        missing_in_python = sorted(set(expected_py_from_ts) - set(py_methods))
        extra_in_python = sorted(set(py_methods) - set(expected_py_from_ts))

        self.assertEqual(missing_in_python, [], f"TS SDK methods missing from Python SDK: {missing_in_python}")
        self.assertEqual(extra_in_python, [], f"Python SDK methods missing from TS SDK: {extra_in_python}")
        self.assertEqual(len(py_methods), len(self.ts_methods))
        self.assertEqual(len(py_methods), 205)

    def test_100_percent_python_sdk_routes_exist_in_openapi_3_1(self) -> None:
        client = ArchwayCrmClient("https://api.crm.archwayai.com", "tok_parity", org_id="org_parity")
        recorded: List[Tuple[str, str]] = []

        def fake_send_with_headers(method: str, url: str, data: bytes | None, headers: Dict[str, str]):
            parsed = urllib.parse.urlsplit(url)
            recorded.append((method.upper(), parsed.path))
            if parsed.path == "/v1/llms.txt":
                return 200, b"# Archway CRM\n", {"content-type": "text/plain"}
            if parsed.path.endswith("/download"):
                return (
                    200,
                    b"%PDF",
                    {"content-type": "application/pdf", "content-disposition": 'attachment; filename="test.pdf"'},
                )
            if parsed.path == "/v1/mcp":
                req_body = json.loads(data.decode("utf-8")) if data else {}
                resp = {"jsonrpc": "2.0", "id": req_body.get("id", 1), "result": {"structuredContent": {"ok": True}}}
                return 200, json.dumps(resp).encode("utf-8"), {"content-type": "application/json"}
            return 200, b'{"ok":true,"rows":[],"nextCursor":null}', {"content-type": "application/json"}

        py_methods = sorted(
            name
            for name in dir(ArchwayCrmClient)
            if not name.startswith("_") and callable(getattr(ArchwayCrmClient, name))
        )
        self.assertEqual(sorted(PYTHON_METHOD_CALLS.keys()), py_methods)

        unmatched: List[str] = []
        verified_templates: Set[str] = set()

        with mock.patch.object(client, "_send_with_headers", side_effect=fake_send_with_headers):
            for method_name in py_methods:
                before = len(recorded)
                PYTHON_METHOD_CALLS[method_name](client)
                emitted = recorded[before:]
                self.assertGreaterEqual(len(emitted), 1, f"{method_name} did not emit any HTTP request")
                for http_method, pathname in emitted:
                    matched_template = self.match_route(http_method, pathname)
                    if matched_template is None:
                        unmatched.append(f"{method_name}: {http_method} {pathname}")
                    else:
                        verified_templates.add(f"{http_method} {matched_template}")

        self.assertEqual(unmatched, [], "Python SDK methods referencing routes absent from OpenAPI 3.1:\n" + "\n".join(unmatched))
        self.assertGreaterEqual(len(verified_templates), 195)


if __name__ == "__main__":
    unittest.main()
