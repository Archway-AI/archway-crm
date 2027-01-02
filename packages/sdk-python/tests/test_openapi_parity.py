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

    # Wave12Mixin
    "get_pipeline_stage_deals": lambda c: c.get_pipeline_stage_deals("new_business", "discovery", limit=25, sort="amount_desc"),
    "list_record_merges": lambda c: c.list_record_merges(object_slug="company", status="applied", limit=20),
    "undo_record_merge": lambda c: c.undo_record_merge("merge_1", reason="incorrect match", force=False),
    "list_lists": lambda c: c.list_lists(),
    "get_list": lambda c: c.get_list("vip_accounts"),
    "update_list_attributes": lambda c: c.update_list_attributes(
        "vip_accounts", [{"slug": "tier", "label": "Tier", "type": "text"}], name="VIP Accounts"
    ),
    "list_list_entries": lambda c: c.list_list_entries("vip_accounts", sort_by="score", sort_dir="desc"),
    "upsert_list_entry": lambda c: c.upsert_list_entry("vip_accounts", "co_1", entry_values={"tier": "gold"}),
    "patch_list_entry_values": lambda c: c.patch_list_entry_values("vip_accounts", "co_1", {"tier": "platinum"}, mode="merge"),
    "delete_list_entry": lambda c: c.delete_list_entry("vip_accounts", "co_1"),
    "list_migration_jobs": lambda c: c.list_migration_jobs(status="completed", limit=10),
    "create_migration_job": lambda c: c.create_migration_job("hubspot", options={"default_pipeline_slug": "sales"}),
    "get_migration_job": lambda c: c.get_migration_job("job_1"),
    "upload_migration_chunk": lambda c: c.upload_migration_chunk(
        "job_1",
        {
            "entity_type": "company",
            "chunk_index": 0,
            "file_sha256": "a" * 64,
            "row_start": 1,
            "row_count": 1,
            "payload_csv": "name,domain\nAcme,acme.test\n",
        },
    ),
    "plan_migration_job": lambda c: c.plan_migration_job("job_1", {"preserve_custom_schema": True}),
    "commit_migration_job": lambda c: c.commit_migration_job(
        "job_1", chunk_limit=50, expected_plan_sha256="b" * 64
    ),
    "get_migration_reconciliation": lambda c: c.get_migration_reconciliation("job_1", format="json"),
    "rollback_migration_job": lambda c: c.rollback_migration_job("job_1", dry_run=True, reason="revert"),
    "purge_migration_staged_payloads": lambda c: c.purge_migration_staged_payloads("job_1"),
    "get_saas_metrics": lambda c: c.get_saas_metrics(
        start_date="2026-01-01", end_date="2026-12-31", cohort_grain="quarter", currency="USD"
    ),
    "list_subscriptions": lambda c: c.list_subscriptions(status="active", currency="USD", limit=20),
    "create_subscription": lambda c: c.create_subscription(
        {
            "company_id": "co_1",
            "plan_name": "Enterprise Annual",
            "currency": "USD",
            "billing_interval": "annual",
            "current_arr_cents": 1200000,
            "current_mrr_cents": 100000,
            "started_on": "2026-01-01",
            "current_term_start": "2026-01-01",
            "current_term_end": "2026-12-31",
        }
    ),
    "get_subscription": lambda c: c.get_subscription("sub_1"),
    "create_subscription_revision": lambda c: c.create_subscription_revision(
        "sub_1",
        {
            "event_type": "expansion",
            "effective_from": "2026-06-01",
            "currency": "USD",
            "new_arr_cents": 1800000,
            "new_mrr_cents": 150000,
        },
    ),
    "verify_mailbox_reply_routing": lambda c: c.verify_mailbox_reply_routing("mb_1", ttl_minutes=15),
    "get_mailbox_reply_routing_status": lambda c: c.get_mailbox_reply_routing_status("mb_1"),
    "start_mailbox_backfill": lambda c: c.start_mailbox_backfill("mb_1", 90, max_messages=500),
    "get_mailbox_backfill_status": lambda c: c.get_mailbox_backfill_status("mb_1"),
    "pause_mailbox_backfill": lambda c: c.pause_mailbox_backfill("mb_1", "bf_1"),
    "resume_mailbox_backfill": lambda c: c.resume_mailbox_backfill("mb_1", "bf_1"),
    "cancel_mailbox_backfill": lambda c: c.cancel_mailbox_backfill("mb_1", "bf_1"),

    # PlatformExtendedMixin
    "get_auth_me": lambda c: c.get_auth_me(),
    "list_standalone_users": lambda c: c.list_standalone_users(),
    "create_standalone_user": lambda c: c.create_standalone_user({"email": "rep@acme.test", "name": "Rep", "role": "rep"}),
    "list_pending_warrants": lambda c: c.list_pending_warrants(status="pending", limit=20),
    "get_warrant": lambda c: c.get_warrant("act_1"),
    "approve_warrant": lambda c: c.approve_warrant("act_1"),
    "reject_warrant": lambda c: c.reject_warrant("act_1", reason="not ready"),
    "get_config": lambda c: c.get_config(),
    "put_config": lambda c: c.put_config({"dryRun": True, "pack": {}}),
    "get_today_briefing": lambda c: c.get_today_briefing(),
    "get_metadata": lambda c: c.get_metadata(),
    "get_pipeline_board": lambda c: c.get_pipeline_board(stage_limit=25, sort="amount_desc"),
    "get_pipeline_board_by_slug": lambda c: c.get_pipeline_board_by_slug("new_business", stage_limit=25),
    "request_deal_stage_approval": lambda c: c.request_deal_stage_approval("deal_1", {"target_stage_slug": "closed_won"}),
    "upsert_record": lambda c: c.upsert_record("company", "domain", "acme.test", {"name": "Acme"}),
    "batch_upsert_records": lambda c: c.batch_upsert_records("company", {"unique_field": "domain", "records": [{"name": "Acme"}]}),
    "get_record_history": lambda c: c.get_record_history("deal", "deal_1", field="stage_slug"),
    "compose_record_email": lambda c: c.compose_record_email("deal", "deal_1", {"to": "buyer@acme.test", "subject": "Hi", "text": "Hello"}),
    "list_record_documents": lambda c: c.list_record_documents("deal", "deal_1"),
    "attach_record_document": lambda c: c.attach_record_document("deal", "deal_1", {"title": "MSA", "doc_kind": "msa", "storage_ref": "s3://doc"}),
    "enrich_record": lambda c: c.enrich_record("company", "co_1", {"domain": "acme.test", "apply_fields": False}),
    "execute_composite": lambda c: c.execute_composite({"operations": []}),
    "create_record_link": lambda c: c.create_record_link({"from_object": "person", "from_id": "p1", "to_object": "deal", "to_id": "d1"}),
    "delete_record_link": lambda c: c.delete_record_link("lnk_1"),
    "create_activity": lambda c: c.create_activity({"object_slug": "deal", "record_id": "deal_1", "kind": "note", "summary": "Called"}),
    "create_task": lambda c: c.create_task({"title": "Follow up", "object_slug": "deal", "record_id": "deal_1"}),
    "update_task": lambda c: c.update_task("task_1", {"status": "done"}),
    "run_bulk_job": lambda c: c.run_bulk_job({"object_slug": "deal", "operations": []}),
    "import_csv": lambda c: c.import_csv({"object_slug": "company", "csv_text": "name\nAcme\n", "dry_run": True}),
    "import_csv_chunked": lambda c: c.import_csv_chunked({"object_slug": "company", "chunk_index": 0, "csv_text": "name\nAcme\n", "file_sha256": "b" * 64}),
    "list_csv_import_manifests": lambda c: c.list_csv_import_manifests(object_slug="company", limit=10),
    "rollback_csv_import_manifest": lambda c: c.rollback_csv_import_manifest("man_1", {"dry_run": True}),
    "import_migrate": lambda c: c.import_migrate({"source": "hubspot", "dry_run": True}),
    "route_inbound_lead": lambda c: c.route_inbound_lead({"email": "lead@acme.test", "company_name": "Acme"}),
    "create_quote": lambda c: c.create_quote("deal_1", {"title": "Quote v1", "currency": "USD", "line_items": []}),
    "decide_quote": lambda c: c.decide_quote("quote_1", {"decision": "approve"}),
    "issue_quote": lambda c: c.issue_quote("quote_1", {"recipient_email": "buyer@acme.test"}),
    "list_quote_signers": lambda c: c.list_quote_signers("quote_1"),
    "update_deal_milestone": lambda c: c.update_deal_milestone("deal_1", "ms_1", {"status": "completed"}),
    "list_products": lambda c: c.list_products(),
    "create_product": lambda c: c.create_product({"sku": "PLAT-ANNUAL", "name": "Platform Annual", "unit_price_cents": 100000}),
    "list_price_books": lambda c: c.list_price_books(),
    "create_price_book": lambda c: c.create_price_book({"slug": "std", "name": "Standard", "currency": "USD"}),
    "preview_quote_price": lambda c: c.preview_quote_price({"items": [{"sku": "PLAT-ANNUAL", "quantity": 1}]}),
    "list_fx_rates": lambda c: c.list_fx_rates(),
    "upsert_fx_rate": lambda c: c.upsert_fx_rate({"from_currency": "EUR", "to_currency": "USD", "rate_micros": 1100000}),
    "upsert_forecast_quota": lambda c: c.upsert_forecast_quota({"quarter": "2027-Q1", "target_cents": 50000000}),
    "record_deal_attribution": lambda c: c.record_deal_attribution("deal_1", {"channel": "organic", "campaign": "launch"}),
    "get_web_funnel_analytics": lambda c: c.get_web_funnel_analytics(),
    "capture_pipeline_snapshot": lambda c: c.capture_pipeline_snapshot({"snapshot_date": "2027-01-01"}),
    "get_pipeline_waterfall": lambda c: c.get_pipeline_waterfall({"from_date": "2026-12-01", "to_date": "2027-01-01"}),
    "reorder_report_widgets": lambda c: c.reorder_report_widgets({"widget_slugs": ["w1"]}),
    "preview_dashboard_digest": lambda c: c.preview_dashboard_digest("exec"),
    "list_mailboxes": lambda c: c.list_mailboxes(),
    "create_mailbox": lambda c: c.create_mailbox({"provider": "bcc", "email_address": "rep@acme.test"}),
    "connect_imap_mailbox": lambda c: c.connect_imap_mailbox({"email_address": "rep@acme.test", "imap_host": "imap.acme.test"}),
    "sync_mailbox": lambda c: c.sync_mailbox("mb_1"),
    "send_mailbox_email": lambda c: c.send_mailbox_email("mb_1", {"to": "buyer@acme.test", "subject": "Hi", "text": "Hello"}),
    "list_calendars": lambda c: c.list_calendars(),
    "upsert_calendar": lambda c: c.upsert_calendar({"provider": "google", "timezone": "UTC"}),
    "list_cadences": lambda c: c.list_cadences(),
    "enroll_cadence": lambda c: c.enroll_cadence({"sequence_slug": "seq_1", "person_id": "p1"}),
    "advance_cadence": lambda c: c.advance_cadence("cad_1"),
    "list_starter_packs": lambda c: c.list_starter_packs(),
    "apply_starter_pack": lambda c: c.apply_starter_pack("b2b_saas"),
    "list_portal_tokens": lambda c: c.list_portal_tokens(kind="lead_form"),
    "revoke_portal_token": lambda c: c.revoke_portal_token("pt_1"),
    "compile_nl_filter": lambda c: c.compile_nl_filter({"object_slug": "deal", "query": "open deals over 50k"}),
    "list_memories": lambda c: c.list_memories(object_slug="deal", record_id="deal_1", limit=10),
    "create_memory": lambda c: c.create_memory({"object_slug": "deal", "record_id": "deal_1", "category": "objection", "summary": "Needs SOC2"}),
    "search_apollo_prospects": lambda c: c.search_apollo_prospects({"q_organization_domains": ["acme.test"]}),
    "enrich_apollo_prospects": lambda c: c.enrich_apollo_prospects({"confirm_credits": False, "people": []}),
    "list_webhooks": lambda c: c.list_webhooks(),
    "create_webhook": lambda c: c.create_webhook({"url": "https://hooks.acme.test/crm", "events": ["crm_deal_won"]}),
    "update_webhook": lambda c: c.update_webhook("wh_1", {"enabled": False}),
    "delete_webhook": lambda c: c.delete_webhook("wh_1"),
    "list_webhook_deliveries": lambda c: c.list_webhook_deliveries(status="failed", limit=10),
    "replay_webhook_delivery": lambda c: c.replay_webhook_delivery("del_1"),
    "test_webhook": lambda c: c.test_webhook("wh_1"),
    "list_slack_deliveries": lambda c: c.list_slack_deliveries(limit=10),
    "list_worker_specs": lambda c: c.list_worker_specs(),
    "run_rotting_sweep": lambda c: c.run_rotting_sweep({"dry_run": True}),
    "get_delivery_health": lambda c: c.get_delivery_health(limit=20),
    "resolve_cadence_dispatch": lambda c: c.resolve_cadence_dispatch("cad_1", 0, {"action": "release"}),
    "retry_buyer_outbox_item": lambda c: c.retry_buyer_outbox_item("eff_1"),
    "confirm_buyer_outbox_sent": lambda c: c.confirm_buyer_outbox_sent("eff_1", {"provider_message_id": "msg_1"}),
    "confirm_quote_delivery_sent": lambda c: c.confirm_quote_delivery_sent("quote_1", {"provider_message_id": "msg_2"}),
    "release_quote_delivery_for_retry": lambda c: c.release_quote_delivery_for_retry("quote_1", {"reason": "not sent"}),
    "confirm_outbound_mail_delivery_sent": lambda c: c.confirm_outbound_mail_delivery_sent(
        "compose:idem_1", {"provider_message_id": "ses_1", "reason": "verified in SES"}
    ),
    "release_outbound_mail_delivery_for_retry": lambda c: c.release_outbound_mail_delivery_for_retry(
        "compose:idem_1", {"reason": "verified not sent in SES"}
    ),
    "list_agent_principals": lambda c: c.list_agent_principals(),
    "create_agent_principal": lambda c: c.create_agent_principal({"slug": "scout", "display_name": "Scout", "allowed_tools": []}),
    "update_agent_principal": lambda c: c.update_agent_principal("ag_1", {"autonomy_rung": "human_approved"}),
    "trigger_agent_kill_switch": lambda c: c.trigger_agent_kill_switch({"reason": "audit"}),
    "classify_reply": lambda c: c.classify_reply({"from_email": "buyer@acme.test", "subject": "Re: Quote", "body_text": "Yes"}),
    "ingest_transcript": lambda c: c.ingest_transcript({"deal_id": "deal_1", "transcript_text": "We like the annual plan"}),
    "get_agent_brief": lambda c: c.get_agent_brief("deal", "deal_1"),
    "infer_magic_fields": lambda c: c.infer_magic_fields("deal", "deal_1"),
    "list_agent_proposals": lambda c: c.list_agent_proposals(status="pending", limit=20),
    "decide_agent_proposal": lambda c: c.decide_agent_proposal("prop_1", {"decision": "approve"}),
    "run_agent_eval_suite": lambda c: c.run_agent_eval_suite({"mode": "deterministic"}),
    "get_backfill_job": lambda c: c.get_backfill_job("job_1"),
    "rename_filesystem_path": lambda c: c.rename_filesystem_path("knowledge/workspace/icp.md", {"new_path": "knowledge/workspace/icp-v2.md"}),
    "list_playbooks": lambda c: c.list_playbooks(limit=20),
    "get_admin_quotas": lambda c: c.get_admin_quotas(),
    "update_admin_quotas": lambda c: c.update_admin_quotas({"max_requests_per_minute": 600}),
}

# Documented, justified allowlist of OpenAPI 3.1 /v1/* routes intentionally excluded from the
# authenticated CRM SDK client surface. Kept in exact lockstep with packages/sdk/test/openapi-sdk-parity.test.mjs.
NON_SDK_ROUTE_ALLOWLIST: Dict[str, str] = {
    # Unauthenticated public buyer portal, form, estimator, tracker, booking, unsubscribe & webhook routes
    "GET /v1/public/unsubscribe/{token}": "Public unauthenticated email unsubscribe landing route",
    "POST /v1/public/unsubscribe/{token}": "Public RFC 8058 one-click unsubscribe callback",
    "GET /v1/public/track/open/{token}": "Public HMAC-signed 1x1 open-tracking pixel",
    "GET /v1/public/track/click/{token}": "Public HMAC-signed link click redirect",
    "GET /v1/public/forms/{token}": "Public unauthenticated website lead form config",
    "POST /v1/public/forms/{token}/submit": "Public unauthenticated website lead form submission",
    "GET /v1/public/tracker/{token}/archway.js": "Public browser tracking script asset",
    "POST /v1/public/tracker/{token}/events": "Public browser intent event ingestion",
    "GET /v1/public/estimator/{token}": "Public interactive pricing estimator config",
    "POST /v1/public/estimator/{token}/submit": "Public interactive pricing estimator submission",
    "GET /v1/public/bookings/{token}": "Public booking portal metadata",
    "POST /v1/public/bookings/{token}": "Public booking slot reservation",
    "GET /v1/public/bookings/{token}/slots": "Public booking free-busy slot lookup",
    "GET /v1/public/quotes/{token}": "Public Buyer Quote Room read payload",
    "GET /v1/public/quotes/{token}/pdf": "Public Buyer Quote Room PDF download",
    "POST /v1/public/quotes/{token}/accept": "Public Buyer Quote Room e-signature acceptance",
    "POST /v1/public/quotes/{token}/checkout": "Public Buyer Quote Room settlement intent",
    "POST /v1/public/quotes/{token}/documents": "Public Buyer Quote Room buyer document upload",
    "GET /v1/public/quotes/{token}/documents/{docId}/download": "Public Buyer Quote Room document download",
    "POST /v1/public/quotes/{token}/comments": "Public Buyer Quote Room comment submission",
    "POST /v1/public/quotes/{token}/milestones/{milestoneId}": "Public Buyer Quote Room milestone toggle",
    "POST /v1/public/slack/interactions/{orgId}": "Inbound HMAC-verified Slack interactive callback",
    "POST /v1/public/webhooks/transcripts/{orgId}/{provider}": "Inbound HMAC-verified public transcript webhook",

    # Inbound third-party webhooks & OAuth browser redirect callback
    "POST /v1/commerce/payments/webhook": "Inbound HMAC-verified Commerce/Stripe settlement webhook",
    "POST /v1/mail/inbound/bcc": "Inbound Cloudflare Email Routing bcc+ webhook",
    "POST /v1/mail/inbound/reply": "Inbound Cloudflare Email Routing reply+ webhook",
    "POST /v1/mail/webhooks/resend": "Inbound Svix-signed Resend delivery webhook",
    "GET /v1/oauth/{provider}/callback": "Browser OAuth 2.0 PKCE redirect callback",

    # Interactive HTML docs, full markdown dump & raw SSE streams
    "GET /v1/docs": "Interactive HTML OpenAPI explorer UI",
    "GET /v1/llms-full.txt": "Full plain-text LLM specification bundle (agent discovery alias)",
    "GET /v1/events/stream": "Raw Server-Sent Events (SSE) persistent stream",
    "POST /v1/agent/ask/stream": "Raw Server-Sent Events (SSE) Ask streaming endpoint",

    # Unauthenticated standalone browser login/setup flow
    "GET /v1/auth/standalone/status": "Pre-login standalone setup status check",
    "POST /v1/auth/standalone/setup": "Initial standalone browser admin bootstrap",
    "POST /v1/auth/standalone/login": "Standalone browser email/password login",

    # First-party Next.js 1-RTT UI page bootstrap bundles
    "GET /v1/shell": "First-party Next.js navigation shell badge bundle",
    "GET /v1/ask/bootstrap": "First-party Next.js /ask 1-RTT page bootstrap",
    "GET /v1/governance/bootstrap": "First-party Next.js /governance 1-RTT page bootstrap",
    "GET /v1/inbox/bootstrap": "First-party Next.js /inbox 1-RTT page bootstrap",
    "GET /v1/catalog/bootstrap": "First-party Next.js /catalog 1-RTT page bootstrap",
    "GET /v1/reports/bootstrap": "First-party Next.js /reports 1-RTT page bootstrap",

    # RFC 7644 SCIM 2.0 IdP protocol endpoints (invoked by Okta/Entra, not CRM SDKs)
    "POST /v1/scim/v2/Users": "SCIM 2.0 IdP user provisioning protocol endpoint",
    "PATCH /v1/scim/v2/Users/{id}": "SCIM 2.0 IdP PatchOp protocol endpoint",
    "DELETE /v1/scim/v2/Users/{id}": "SCIM 2.0 IdP deprovisioning protocol endpoint",
    "GET /v1/scim/v2/Groups": "SCIM 2.0 IdP groups protocol endpoint",

    # Archway Estate & Flows internal service-to-service ingestion / catalog hooks
    "GET /v1/extensions/manifest": "Archway Flows internal extension manifest",
    "GET /v1/extensions/templates": "Archway Flows internal workflow template catalog",
    "POST /v1/estate/commerce/order": "Archway Estate Commerce service-to-service ingestion hook",
    "POST /v1/estate/subscriptions/renewal": "Archway Estate Subscriptions service-to-service ingestion hook",
    "POST /v1/estate/helpdesk/ticket": "Archway Estate Helpdesk service-to-service ingestion hook",
    "POST /v1/cdp/cohort-sync": "Archway Connections CDP service-to-service cohort sync hook",

    # Streaming raw flat-file exports & internal tracking ingestion
    "POST /v1/objects/{slug}/export.csv": "Streaming RFC 4180 CSV file export download",
    "GET /v1/analytics/snapshots/export.ndjson": "Streaming NDJSON pipeline snapshot export",
    "GET /v1/audit/export.jsonl": "Streaming JSONL audit log export",
    "POST /v1/email-tracking/events": "Internal email open/click tracking collector hook",

    # Exact REST aliases already covered by canonical SDK methods
    "GET /v1/objects/{slug}/records/{id}/context": "Alias of GET /v1/objects/{slug}/records/{id}/360 (covered by get_record_360)",
    "DELETE /v1/agents/leases/{objectSlug}/{recordId}": "Alias of POST /v1/agents/leases/release (covered by release_lease)",
    "GET /v1/config/export": "Estate alias of GET /v1/config (covered by get_config)",
    "POST /v1/config/plan": "Estate alias of PUT /v1/config?dryRun=true (covered by put_config)",
    "POST /v1/config/apply": "Estate alias of PUT /v1/config (covered by put_config)",
    "POST /v1/cadences/enroll-reviewed": "Alias of POST /v1/cadences/enroll-batch (covered by enroll_cadence_batch)",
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
        self.assertEqual(len(py_methods), 342)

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

        # Bidirectional parity: every OpenAPI 3.1 /v1/* operation must be covered by a Python SDK method
        # OR explicitly justified in NON_SDK_ROUTE_ALLOWLIST.
        all_v1_ops: Set[str] = set()
        for route_path, methods in self.openapi_paths.items():
            if not route_path.startswith("/v1/") or not isinstance(methods, dict):
                continue
            for method in methods:
                upper = method.upper()
                if upper in ("GET", "POST", "PUT", "PATCH", "DELETE"):
                    all_v1_ops.add(f"{upper} {route_path}")

        uncovered = sorted(op for op in all_v1_ops if op not in verified_templates and op not in NON_SDK_ROUTE_ALLOWLIST)
        self.assertEqual(
            uncovered,
            [],
            "Found OpenAPI /v1/* operations missing from Python SDK (add methods or justify in NON_SDK_ROUTE_ALLOWLIST):\n"
            + "\n".join(uncovered),
        )

        stale = sorted(op for op in NON_SDK_ROUTE_ALLOWLIST if op not in all_v1_ops)
        self.assertEqual(stale, [], "Stale NON_SDK_ROUTE_ALLOWLIST entries not in OpenAPI 3.1:\n" + "\n".join(stale))

        redundant = sorted(op for op in NON_SDK_ROUTE_ALLOWLIST if op in verified_templates)
        self.assertEqual(
            redundant,
            [],
            "NON_SDK_ROUTE_ALLOWLIST entries already covered by Python SDK methods:\n" + "\n".join(redundant),
        )

        for op, reason in NON_SDK_ROUTE_ALLOWLIST.items():
            self.assertGreaterEqual(len(reason.strip()), 10, f"Allowlist entry {op} needs a clear justification")

        self.assertEqual(
            len(verified_templates) + len(NON_SDK_ROUTE_ALLOWLIST) - 1,  # -1 for GET /healthz (non-/v1)
            len(all_v1_ops),
        )

    def test_migration_reconciliation_csv_returns_text(self) -> None:
        client = ArchwayCrmClient("https://api.crm.archwayai.com", "tok_parity", org_id="org_parity")
        csv_body = "entity_type,row_number,reason\ncompany,4,ambiguous_domain\n"

        def fake_send_with_headers(method: str, url: str, data: bytes | None, headers: Dict[str, str]):
            parsed = urllib.parse.urlsplit(url)
            self.assertEqual(method, "GET")
            self.assertEqual(parsed.path, "/v1/migrations/jobs/job_1/reconciliation")
            self.assertEqual(urllib.parse.parse_qs(parsed.query).get("format"), ["csv"])
            return 200, csv_body.encode("utf-8"), {"content-type": "text/csv; charset=utf-8"}

        with mock.patch.object(client, "_send_with_headers", side_effect=fake_send_with_headers):
            out = client.get_migration_reconciliation("job_1", format="csv")
        self.assertEqual(out, csv_body)

    def test_commit_migration_job_matches_contract_schema(self) -> None:
        client = ArchwayCrmClient("https://api.crm.archwayai.com", "tok_parity", org_id="org_parity")
        captured: Dict[str, Any] = {}

        def fake_send_with_headers(method: str, url: str, data: bytes | None, headers: Dict[str, str]):
            captured["method"] = method
            captured["path"] = urllib.parse.urlsplit(url).path
            captured["body"] = json.loads(data.decode("utf-8")) if data else None
            return 200, b'{"ok": true, "job": {"id": "job_1", "status": "completed"}}', {}

        with mock.patch.object(client, "_send_with_headers", side_effect=fake_send_with_headers):
            client.commit_migration_job(
                "job_1",
                chunk_limit=25,
                expected_plan_sha256="c" * 64,
                warrant_token="war_v1.valid_token",
            )
        self.assertEqual(captured["method"], "POST")
        self.assertEqual(captured["path"], "/v1/migrations/jobs/job_1/commit")
        self.assertEqual(
            captured["body"],
            {
                "chunk_limit": 25,
                "expected_plan_sha256": "c" * 64,
                "warrant_token": "war_v1.valid_token",
            },
        )
        with self.assertRaises(TypeError):
            client.commit_migration_job("job_1", apply_schema_changes=True)  # type: ignore[call-arg]
        with self.assertRaises(TypeError):
            client.commit_migration_job("job_1", confirm_ambiguous_matches=True)  # type: ignore[call-arg]


if __name__ == "__main__":
    unittest.main()
