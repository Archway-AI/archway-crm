import json
import sys
import threading
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from archway_crm import ArchwayCrmClient, ArchwayCrmError, PlatformMixin  # noqa: E402
from archway_crm.gtm import GtmMixin  # noqa: E402
from archway_crm.v24 import V24Mixin  # noqa: E402
from archway_crm.v25 import V25Mixin  # noqa: E402

PLATFORM_METHODS = {name for name in vars(PlatformMixin) if not name.startswith("_")}


class _StubClient(PlatformMixin):
    def __init__(self) -> None:
        self.calls: list[dict] = []
        self._rpc_id = 0

    def _request(
        self,
        method,
        path,
        body=None,
        *,
        query=None,
        headers=None,
        auth=True,
        retry_server_errors=True,
    ):
        self.calls.append(
            {
                "kind": "json",
                "method": method,
                "path": path,
                "body": body,
                "query": query,
                "headers": headers,
                "auth": auth,
                "retry_server_errors": retry_server_errors,
            }
        )
        return {"ok": True}

    def _request_text(self, method, path, *, query=None, headers=None, auth=True, retry_server_errors=True):
        self.calls.append(
            {
                "kind": "text",
                "method": method,
                "path": path,
                "body": None,
                "query": query,
                "headers": headers,
                "auth": auth,
                "retry_server_errors": retry_server_errors,
            }
        )
        return "# Archway CRM\n"

    def _download(self, path):
        self.calls.append(
            {
                "kind": "download",
                "method": "GET",
                "path": path,
                "body": None,
                "query": None,
                "headers": None,
                "auth": True,
                "retry_server_errors": True,
            }
        )
        return {"bytes": b"%PDF", "content_type": "application/pdf", "filename": "msa.pdf"}


READS = [
    ("get_agent_card", (), {}, "GET", "/v1/agent-card.json", None, False),
    ("get_openapi", (), {}, "GET", "/v1/openapi.json", None, False),
    ("get_record_360", ("deal", "d1"), {}, "GET", "/v1/objects/deal/records/d1/360", None, True),
    ("get_record_360", ("deal", "d1"), {"compact": True}, "GET", "/v1/objects/deal/records/d1/360", {"compact": "1"}, True),
    ("scan_duplicates", ("company",), {"min_score_bps": 7000, "limit": 10}, "GET", "/v1/objects/company/duplicates", {"min_score_bps": 7000, "limit": 10}, True),
    ("get_forecast", (), {"quarter": "2027-Q1", "currency": "USD"}, "GET", "/v1/forecast", {"quarter": "2027-Q1", "currency": "USD"}, True),
    ("get_revenue_analytics", (), {}, "GET", "/v1/analytics/revenue", None, True),
    ("get_attribution", (), {"currency": "USD"}, "GET", "/v1/analytics/attribution", {"currency": "USD"}, True),
    ("get_renewal_radar", (), {}, "GET", "/v1/analytics/renewals", None, True),
    ("list_leases", (), {"object_slug": "deal", "record_id": "d1", "holder_agent_slug": "eve"}, "GET", "/v1/agents/leases", {"object_slug": "deal", "record_id": "d1", "holder_agent_slug": "eve"}, True),
    ("list_runs", (), {"agent_slug": "eve", "handoff_to_agent": "hermes", "object_slug": "deal", "record_id": "d1", "limit": 20}, "GET", "/v1/agents/runs", {"agent_slug": "eve", "handoff_to_agent": "hermes", "object_slug": "deal", "record_id": "d1", "limit": 20}, True),
    ("list_eval_runs", (), {"agent_slug": "eve", "limit": 5}, "GET", "/v1/agents/eval/runs", {"agent_slug": "eve", "limit": 5}, True),
    ("get_integrations_status", (), {}, "GET", "/v1/integrations/status", None, True),
    ("list_views", (), {"object_slug": "deal"}, "GET", "/v1/views", {"object_slug": "deal"}, True),
    ("list_email_templates", (), {"category": "follow_up"}, "GET", "/v1/email-templates", {"category": "follow_up"}, True),
    ("list_role_policies", (), {}, "GET", "/v1/rbac/policies", None, True),
    ("get_effective_role_policy", (), {}, "GET", "/v1/rbac/effective", None, True),
    ("list_playbook_rules", (), {}, "GET", "/v1/playbook-rules", None, True),
    ("list_report_widgets", (), {}, "GET", "/v1/reports/widgets", None, True),
    ("get_estate_signals", ("deal", "d1"), {}, "GET", "/v1/estate/signals", {"object_slug": "deal", "record_id": "d1"}, True),
    ("list_deal_milestones", ("d1",), {}, "GET", "/v1/deals/d1/milestones", None, True),
    ("list_deal_comments", ("d1",), {}, "GET", "/v1/deals/d1/comments", None, True),
    ("get_transcript_webhook_config", (), {}, "GET", "/v1/webhooks/transcripts/config", None, True),
    ("list_notifications", (), {"unread_only": True, "limit": 10}, "GET", "/v1/notifications", {"unread_only": "1", "limit": 10}, True),
    ("list_sequence_templates", (), {}, "GET", "/v1/sequence-templates", None, True),
    ("list_inbox_thread_notes", ("deal:d1",), {}, "GET", "/v1/inbox/threads/deal%3Ad1/notes", None, True),
    ("get_worker_status", (), {}, "GET", "/v1/workers/status", None, True),
    ("list_ask_history", (), {"limit": 10}, "GET", "/v1/agent/ask/history", {"limit": 10}, True),
    ("get_capture_policy", (), {"mailbox_key": "mb_1"}, "GET", "/v1/capture/policy", {"mailbox_key": "mb_1"}, True),
    ("list_excluded_activities", (), {"status": "quarantined"}, "GET", "/v1/capture/exclusions", {"status": "quarantined"}, True),
    ("get_agent_settings", (), {}, "GET", "/v1/agent/settings", None, True),
    ("list_validation_rules", (), {"object_slug": "deal"}, "GET", "/v1/validation-rules", {"object_slug": "deal"}, True),
    ("list_formula_fields", (), {"object_slug": "deal"}, "GET", "/v1/formula-fields", {"object_slug": "deal"}, True),
    ("list_meeting_preps", (), {"object_slug": "deal", "record_id": "d1"}, "GET", "/v1/meetings/prep", {"object_slug": "deal", "record_id": "d1"}, True),
    ("get_workspace_sync_readiness", (), {}, "GET", "/v1/workspace/sync-readiness", None, True),
    ("get_portal_branding", (), {}, "GET", "/v1/workspace/portal-branding", None, True),
    ("get_gtm_scoring_policy", (), {}, "GET", "/v1/workspace/gtm-scoring", None, True),
]

WRITES = [
    ("archive_record", ("deal", "d1"), {}, "DELETE", "/v1/objects/deal/records/d1", None),
    ("merge_records", ("company", "c1", "c2"), {"reason": "dup"}, "POST", "/v1/objects/company/merge", {"winner_id": "c1", "loser_id": "c2", "reason": "dup"}),
    ("simulate", ({"action": "stage_move"},), {}, "POST", "/v1/agents/simulate", {"action": "stage_move"}),
    ("run_custom_analytics_query", ("deal", "sum_amount_cents"), {"group_by": "stage_slug", "limit": 20}, "POST", "/v1/analytics/query", {"object_slug": "deal", "metric": "sum_amount_cents", "group_by": "stage_slug", "limit": 20}),
    ("queue_renewal_proposals", (), {"max_days": 60, "max_count": 5}, "POST", "/v1/renewals/queue-proposals", {"max_days": 60, "max_count": 5}),
    ("claim_lease", ("deal", "d1", "review"), {"ttl_seconds": 120}, "POST", "/v1/agents/leases", {"object_slug": "deal", "record_id": "d1", "purpose": "review", "ttl_seconds": 120}),
    ("release_lease", ("deal", "d1"), {"lease_token": "lt_1"}, "POST", "/v1/agents/leases/release", {"object_slug": "deal", "record_id": "d1", "lease_token": "lt_1"}),
    ("log_handoff", ("Handed off",), {"handoff_to_agent": "eve", "object_slug": "deal", "record_id": "d1"}, "POST", "/v1/agents/runs", {"summary": "Handed off", "handoff_to_agent": "eve", "object_slug": "deal", "record_id": "d1"}),
    ("queue_proposal", ({"kind": "stage_move", "headline": "Advance"},), {}, "POST", "/v1/agent-proposals", {"kind": "stage_move", "headline": "Advance"}),
    ("run_agent_eval", ("eve",), {"mode": "deterministic"}, "POST", "/v1/agents/eval/runs", {"agent_slug": "eve", "mode": "deterministic"}),
    ("start_oauth_connect", ("google",), {"scope_preset": "mail_and_calendar"}, "POST", "/v1/oauth/google/start", {"scope_preset": "mail_and_calendar"}),
    ("revoke_oauth_binding", ("connect:default/google",), {}, "POST", "/v1/oauth/bindings/revoke", {"binding_ref": "connect:default/google"}),
    ("mint_portal_link", ("lead_form",), {"slug": "demo", "expires_in_hours": 24}, "POST", "/v1/portals/tokens", {"kind": "lead_form", "slug": "demo", "expires_in_hours": 24}),
    ("create_abm_room", (), {"company_id": "c1", "headline": "Welcome"}, "POST", "/v1/abm/rooms", {"company_id": "c1", "headline": "Welcome"}),
    ("save_view", ({"slug": "open", "name": "Open", "object_slug": "deal"},), {}, "POST", "/v1/views", {"slug": "open", "name": "Open", "object_slug": "deal"}),
    ("delete_view", ("open",), {}, "DELETE", "/v1/views/open", None),
    ("save_email_template", ({"slug": "t1", "name": "T1"},), {}, "POST", "/v1/email-templates", {"slug": "t1", "name": "T1"}),
    ("delete_email_template", ("t1",), {}, "DELETE", "/v1/email-templates/t1", None),
    ("upload_deal_document", ("deal", "d1", {"title": "MSA", "filename": "msa.pdf", "content_type": "application/pdf", "content_base64": "AA=="}), {}, "POST", "/v1/objects/deal/records/d1/documents/upload", {"title": "MSA", "filename": "msa.pdf", "content_type": "application/pdf", "content_base64": "AA=="}),
    ("save_role_policy", ({"slug": "ae", "name": "AE"},), {}, "POST", "/v1/rbac/policies", {"slug": "ae", "name": "AE"}),
    ("delete_role_policy", ("ae",), {}, "DELETE", "/v1/rbac/policies/ae", None),
    ("save_playbook_rule", ({"slug": "r1", "name": "R1"},), {}, "POST", "/v1/playbook-rules", {"slug": "r1", "name": "R1"}),
    ("delete_playbook_rule", ("r1",), {}, "DELETE", "/v1/playbook-rules/r1", None),
    ("release_playbook_run", ("run_1",), {}, "POST", "/v1/playbooks/runs/run_1/release", {}),
    ("dismiss_playbook_run", ("run_1",), {}, "POST", "/v1/playbooks/runs/run_1/dismiss", {}),
    ("retry_playbook_run", ("run_1",), {}, "POST", "/v1/playbooks/runs/run_1/retry", {}),
    ("save_report_widget", ({"slug": "w1", "name": "W1"},), {}, "POST", "/v1/reports/widgets", {"slug": "w1", "name": "W1"}),
    ("delete_report_widget", ("w1",), {}, "DELETE", "/v1/reports/widgets/w1", None),
    ("generate_executive_digest", (), {"quarter": "2027-Q1", "dispatch_webhooks": False}, "POST", "/v1/reports/executive-digest", {"quarter": "2027-Q1", "dispatch_webhooks": False}),
    ("upsert_deal_milestone", ("d1", {"title": "Security"}), {}, "POST", "/v1/deals/d1/milestones", {"title": "Security"}),
    ("post_deal_comment", ("d1", "Approved"), {"author_name": "Rep", "quote_id": "q1"}, "POST", "/v1/deals/d1/comments", {"body_text": "Approved", "author_name": "Rep", "quote_id": "q1"}),
    ("set_quote_signers", ("q1", [{"email": "cfo@acme.test"}]), {}, "PUT", "/v1/quotes/q1/signers", {"signers": [{"email": "cfo@acme.test"}]}),
    ("run_pricing_objection_autopilot", ({"deal_id": "d1"},), {}, "POST", "/v1/autopilot/pricing-objection", {"deal_id": "d1"}),
    ("run_stale_deal_rescue", ({"deal_id": "d1"},), {}, "POST", "/v1/autopilot/stale-deal-rescue", {"deal_id": "d1"}),
    ("ingest_provider_transcript", ("granola", "d1", {"text": "notes"}), {"missing_stage_gate_fields": ["amount_cents"]}, "POST", "/v1/webhooks/transcripts/granola", {"deal_id": "d1", "payload": {"text": "notes"}, "missing_stage_gate_fields": ["amount_cents"]}),
    ("mark_notifications_read", (), {"ids": ["n1"], "all": False}, "POST", "/v1/notifications/read", {"ids": ["n1"], "all": False}),
    ("save_sequence_template", ({"slug": "s1", "name": "S1", "steps": []},), {}, "POST", "/v1/sequence-templates", {"slug": "s1", "name": "S1", "steps": []}),
    ("delete_sequence_template", ("s1",), {}, "DELETE", "/v1/sequence-templates/s1", None),
    ("pause_cadence", ("cad_1",), {"reason": "hold"}, "POST", "/v1/cadences/cad_1/pause", {"reason": "hold"}),
    ("resume_cadence", ("cad_1",), {}, "POST", "/v1/cadences/cad_1/resume", {}),
    ("cancel_cadence", ("cad_1",), {"reason": "done"}, "POST", "/v1/cadences/cad_1/cancel", {"reason": "done"}),
    ("dismiss_capture_suggestion", ("sug_1",), {}, "POST", "/v1/capture/suggestions/sug_1/dismiss", {}),
    ("accept_capture_suggestions_batch", (), {"ids": ["s1"], "min_confidence": 0.9}, "POST", "/v1/capture/suggestions/accept-batch", {"ids": ["s1"], "min_confidence": 0.9}),
    ("update_capture_policy", ({"mode": "on_reply"},), {}, "PUT", "/v1/capture/policy", {"mode": "on_reply"}),
    ("restore_excluded_activity", ("exc_1",), {}, "POST", "/v1/capture/exclusions/exc_1/restore", {}),
    ("delete_filesystem", ("knowledge/workspace/icp.md",), {}, "DELETE", "/v1/filesystem/knowledge%2Fworkspace%2Ficp.md", None),
    ("propose_kb_update", ("knowledge/workspace/icp.md", "# ICP"), {"title": "ICP"}, "POST", "/v1/kb/propose", {"path": "knowledge/workspace/icp.md", "content_markdown": "# ICP", "title": "ICP"}),
    ("delete_user_memory", ("mem_1",), {}, "DELETE", "/v1/agent/memory/mem_1", None),
    ("update_workspace_policy", ({"require_approval": True},), {}, "PUT", "/v1/governance/policies", {"require_approval": True}),
    ("update_agent_settings", ({"default_tone": "concise"},), {}, "PUT", "/v1/agent/settings", {"default_tone": "concise"}),
    ("save_mcp_connector", ({"slug": "kb"},), {}, "POST", "/v1/connectors/mcp", {"slug": "kb"}),
    ("discover_mcp_connector", ("kb",), {}, "POST", "/v1/connectors/mcp/kb/discover", {}),
    ("invoke_mcp_connector", ("kb", "search"), {"arguments": {"q": "icp"}, "warrant_token": "war_v1.x"}, "POST", "/v1/connectors/mcp/kb/invoke", {"tool_name": "search", "arguments": {"q": "icp"}, "warrant_token": "war_v1.x"}),
    ("delete_mcp_connector", ("kb",), {}, "DELETE", "/v1/connectors/mcp/kb", None),
    ("save_validation_rule", ({"object_slug": "deal"},), {}, "POST", "/v1/validation-rules", {"object_slug": "deal"}),
    ("delete_validation_rule", ("vr_1",), {}, "DELETE", "/v1/validation-rules/vr_1", None),
    ("save_formula_field", ({"object_slug": "deal"},), {}, "POST", "/v1/formula-fields", {"object_slug": "deal"}),
    ("delete_formula_field", ("ff_1",), {}, "DELETE", "/v1/formula-fields/ff_1", None),
    ("correct_meeting_prep", ("prep_1", "Fix ARR"), {}, "PATCH", "/v1/meetings/prep/prep_1/correction", {"correction": "Fix ARR"}),
    ("update_portal_branding", ({"accent_color": "#000"},), {}, "PUT", "/v1/workspace/portal-branding", {"accent_color": "#000"}),
    ("update_gtm_scoring_policy", ({"tier1_min_score": 80},), {}, "PUT", "/v1/workspace/gtm-scoring", {"tier1_min_score": 80}),
]


class PlatformMixinDispatchTests(unittest.TestCase):
    def setUp(self) -> None:
        self.crm = _StubClient()

    def test_every_platform_method_is_covered(self) -> None:
        covered = {row[0] for row in READS} | {row[0] for row in WRITES} | {"get_llms_txt", "download_deal_document", "mcp"}
        self.assertEqual(covered, PLATFORM_METHODS)
        self.assertEqual(len(PLATFORM_METHODS), 100)

    def test_no_overlap_with_other_mixins_or_client(self) -> None:
        other = (
            {m for m in vars(ArchwayCrmClient) if not m.startswith("_")}
            | {m for m in vars(V24Mixin) if not m.startswith("_")}
            | {m for m in vars(V25Mixin) if not m.startswith("_")}
            | {m for m in vars(GtmMixin) if not m.startswith("_")}
        )
        self.assertEqual(PLATFORM_METHODS & other, set())

    def test_reads(self) -> None:
        for name, args, kwargs, method, path, query, auth in READS:
            with self.subTest(method=name, kwargs=kwargs):
                self.crm.calls.clear()
                self.assertEqual(getattr(self.crm, name)(*args, **kwargs), {"ok": True})
                sent = self.crm.calls[-1]
                self.assertEqual((sent["method"], sent["path"], sent["query"], sent["auth"]), (method, path, query, auth))
                self.assertIsNone(sent["headers"])

    def test_writes_and_idempotency_keys(self) -> None:
        for name, args, kwargs, method, path, body in WRITES:
            with self.subTest(method=name):
                self.crm.calls.clear()
                self.assertEqual(getattr(self.crm, name)(*args, **kwargs), {"ok": True})
                sent = self.crm.calls[-1]
                self.assertEqual((sent["method"], sent["path"], sent["body"]), (method, path, body))
                first_key = sent["headers"]["Idempotency-Key"]
                uuid.UUID(first_key)
                getattr(self.crm, name)(*args, **kwargs, idempotency_key="custom-idem-1")
                self.assertEqual(self.crm.calls[-1]["headers"]["Idempotency-Key"], "custom-idem-1")

    def test_special_methods_text_download_mcp_and_warrant(self) -> None:
        self.assertEqual(self.crm.get_llms_txt(), "# Archway CRM\n")
        self.assertEqual((self.crm.calls[-1]["path"], self.crm.calls[-1]["auth"]), ("/v1/llms.txt", False))

        dl = self.crm.download_deal_document("doc_1")
        self.assertEqual(dl["filename"], "msa.pdf")
        self.assertEqual(self.crm.calls[-1]["path"], "/v1/documents/doc_1/download")

        self.crm.mcp("tools/list", {"cursor": "c1"})
        sent = self.crm.calls[-1]
        self.assertEqual((sent["method"], sent["path"], sent["retry_server_errors"]), ("POST", "/v1/mcp", False))
        self.assertEqual(sent["body"], {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {"cursor": "c1"}})
        self.assertIsNone(sent["headers"])

        self.crm.merge_records("company", "c1", "c2", warrant_token="war_v1.tok")
        self.assertEqual(self.crm.calls[-1]["headers"]["X-Archway-Warrant"], "war_v1.tok")

    def test_invalid_path_values_rejected(self) -> None:
        for bad in ("", ".", ".."):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.crm.delete_view(bad)
        self.assertEqual(self.crm.calls, [])


class _LivePlatformHandler(BaseHTTPRequestHandler):
    def _handle(self):
        self.server.seen.append({"method": self.command, "path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}})
        if self.path == "/v1/llms.txt":
            raw = b"# Archway CRM\n"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        if self.path == "/v1/documents/doc_123/download":
            raw = b"%PDF-1.7"
            self.send_response(200)
            self.send_header("Content-Type", "application/pdf")
            self.send_header("Content-Disposition", 'attachment; filename="order-form.pdf"')
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        if self.path == "/v1/documents/missing/download":
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        raw = json.dumps({"ok": True}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _handle

    def log_message(self, *args):
        pass


class PlatformLiveHttpTests(unittest.TestCase):
    def setUp(self) -> None:
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _LivePlatformHandler)
        self.server.seen = []
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.crm = ArchwayCrmClient(f"http://127.0.0.1:{self.server.server_port}", "tok_live", org_id="org_live")

    def test_llms_txt_sends_no_auth_and_returns_text(self) -> None:
        text = self.crm.get_llms_txt()
        self.assertEqual(text, "# Archway CRM\n")
        self.assertNotIn("authorization", self.server.seen[-1]["headers"])

    def test_download_deal_document_returns_bytes_content_type_and_filename(self) -> None:
        res = self.crm.download_deal_document("doc_123")
        self.assertEqual(res["bytes"], b"%PDF-1.7")
        self.assertEqual(res["content_type"], "application/pdf")
        self.assertEqual(res["filename"], "order-form.pdf")
        self.assertEqual(self.server.seen[-1]["headers"]["authorization"], "Bearer tok_live")

    def test_download_deal_document_raises_on_404(self) -> None:
        with self.assertRaises(ArchwayCrmError) as caught:
            self.crm.download_deal_document("missing")
        self.assertEqual(caught.exception.status, 404)
        self.assertEqual(caught.exception.code, "DOWNLOAD_ERROR")


if __name__ == "__main__":
    unittest.main()
