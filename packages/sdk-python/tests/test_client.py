import json
import threading
import time
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

from archway_crm import (
    ArchwayCrmClient,
    ArchwayCrmError,
    ArchwayPaginationError,
    ArchwayPaginationLimitError,
    __version__,
)


class Handler(BaseHTTPRequestHandler):
    """Records each request and answers with the next queued reply, or ``{"ok": true}``."""

    def _handle(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)
        self.server.seen.append(
            {
                "method": self.command,
                "path": self.path,
                "headers": {name.lower(): value for name, value in self.headers.items()},
                "body": json.loads(raw) if raw else None,
            }
        )
        reply = self.server.replies.pop(0) if self.server.replies else (200, {"ok": True})
        if callable(reply):
            reply = reply(self.server.seen[-1])
        status, payload, *extra = reply
        data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        try:
            self.send_response(status)
            for name, value in {"Content-Length": str(len(data)), **(extra[0] if extra else {})}.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass  # The timeout test hangs up first.

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _handle

    def log_message(self, *args):
        pass


class ClientTestCase(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.seen = []
        self.server.replies = []
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.crm = ArchwayCrmClient(self.url + "/", "tok_1", org_id="org_a", actor_id="rep_1", role="rep", timeout=5)
        patcher = mock.patch("archway_crm.client._RETRY_DELAY_SECONDS", 0)
        patcher.start()
        self.addCleanup(patcher.stop)

    @property
    def last(self):
        return self.server.seen[-1]

    def reply(self, *replies):
        self.server.replies.extend(replies)

    def fails(self, call, *args, **kwargs):
        with self.assertRaises(ArchwayCrmError) as caught:
            call(*args, **kwargs)
        return caught.exception


class RequestTests(ClientTestCase):
    def test_reads(self):
        crm = self.crm
        cases = [
            (lambda: crm.get_record("deal", "d1"), "GET", "/v1/objects/deal/records/d1", None),
            (lambda: crm.list_deleted_items(), "GET", "/v1/deleted-items", None),
            (
                lambda: crm.list_deleted_items(object_slug="deal", limit=5),
                "GET",
                "/v1/deleted-items?object_slug=deal&limit=5",
                None,
            ),
            (
                lambda: crm.list_capture_suggestions(status="pending", limit=3),
                "GET",
                "/v1/capture/suggestions?status=pending&limit=3",
                None,
            ),
            (lambda: crm.list_filesystem(), "GET", "/v1/filesystem", None),
            (
                lambda: crm.read_filesystem("knowledge/workspace/a b.md"),
                "GET",
                "/v1/filesystem/knowledge%2Fworkspace%2Fa%20b.md",
                None,
            ),
            (lambda: crm.list_user_memories(), "GET", "/v1/agent/memory", None),
            (lambda: crm.get_workspace_policy(), "GET", "/v1/governance/policies", None),
            (lambda: crm.list_mcp_connectors(), "GET", "/v1/connectors/mcp", None),
            (
                lambda: crm.query_records("deal", filter={"field": "status"}, limit=2, fields=["id"], compact=False),
                "POST",
                "/v1/objects/deal/query",
                {"filter": {"field": "status"}, "limit": 2, "fields": ["id"], "compact": False},
            ),
            (
                lambda: crm.query_records(
                    "deal",
                    cursor={"sort_value": 50000, "record_id": "00000000-0000-4000-8000-000000000001"},
                    limit=10,
                ),
                "POST",
                "/v1/objects/deal/query",
                {"cursor": {"sort_value": 50000, "record_id": "00000000-0000-4000-8000-000000000001"}, "limit": 10},
            ),
            (
                lambda: crm.list_inbox_threads(limit=25, cursor="cur_1", status="open", assignee="mine"),
                "GET",
                "/v1/inbox/threads?limit=25&cursor=cur_1&status=open&assignee=mine",
                None,
            ),
            (
                lambda: crm.hybrid_search("acme", object_slugs=["deal"], limit=4),
                "POST",
                "/v1/search/hybrid",
                {"query": "acme", "object_slugs": ["deal"], "limit": 4},
            ),
        ]
        for call, method, path, body in cases:
            with self.subTest(path=path):
                self.assertEqual(call(), {"ok": True})
                self.assertEqual((self.last["method"], self.last["path"], self.last["body"]), (method, path, body))
                self.assertNotIn("idempotency-key", self.last["headers"])

    def test_writes(self):
        crm = self.crm
        thread = "/v1/inbox/threads/deal%3Ad1"
        cases = [
            (crm.create_record, ("deal", {"title": "Zoë"}), {}, "POST", "/v1/objects/deal/records", {"title": "Zoë"}),
            (
                crm.update_record,
                ("deal", "d1", {"close_date": None}),
                {},
                "PATCH",
                "/v1/objects/deal/records/d1",
                {"close_date": None},
            ),
            (crm.restore_deleted_record, ("deal", "d1"), {}, "POST", "/v1/objects/deal/records/d1/restore", {}),
            (
                crm.ask_revenue_agent,
                ("What next?",),
                {"record_object_slug": "deal", "record_id": "d1", "route_context": "/today"},
                "POST",
                "/v1/agent/ask",
                {"question": "What next?", "record_object_slug": "deal", "record_id": "d1", "route_context": "/today"},
            ),
            (
                crm.execute_ask_action,
                ("s1", "a1"),
                {"mode": "execute"},
                "POST",
                "/v1/agent/ask/execute",
                {"session_id": "s1", "action_id": "a1", "mode": "execute"},
            ),
            (
                crm.scan_auto_capture,
                (),
                {"lookback_days": 7, "limit": 0},
                "POST",
                "/v1/capture/scan",
                {"lookback_days": 7, "limit": 0},
            ),
            (crm.accept_capture_suggestion, ("c1",), {}, "POST", "/v1/capture/suggestions/c1/accept", {}),
            (
                crm.update_inbox_thread_state,
                ("deal:d1", {"status": "open", "assignee_actor_id": None}),
                {},
                "PATCH",
                f"{thread}/state",
                {"status": "open", "assignee_actor_id": None},
            ),
            (
                crm.add_inbox_thread_note,
                ("deal:d1", "Hi"),
                {"author_name": "Jo"},
                "POST",
                f"{thread}/notes",
                {"body_text": "Hi", "author_name": "Jo"},
            ),
            (
                crm.draft_inbox_copilot_reply,
                ("deal:d1",),
                {"tone": "warm", "instruction": "Be brief"},
                "POST",
                f"{thread}/copilot-draft",
                {"tone": "warm", "instruction": "Be brief"},
            ),
            (
                crm.put_filesystem,
                ("skills/workspace/a.md", "# A"),
                {"title": "A", "root": "skills", "tldr": "Short"},
                "PUT",
                "/v1/filesystem/skills%2Fworkspace%2Fa.md",
                {
                    "path": "skills/workspace/a.md",
                    "content_markdown": "# A",
                    "title": "A",
                    "root": "skills",
                    "scope": "workspace",
                    "tldr": "Short",
                },
            ),
            (
                crm.add_user_memory,
                ("Prefers email",),
                {},
                "POST",
                "/v1/agent/memory",
                {"kind": "preference", "content": "Prefers email"},
            ),
            (crm.generate_meeting_prep, (), {"booking_id": "b1"}, "POST", "/v1/meetings/prep", {"booking_id": "b1"}),
            (
                crm.generate_meeting_prep,
                (),
                {"object_slug": "deal", "record_id": "d1"},
                "POST",
                "/v1/meetings/prep",
                {"object_slug": "deal", "record_id": "d1"},
            ),
        ]
        for call, args, kwargs, method, path, body in cases:
            with self.subTest(call=call.__name__):
                self.assertEqual(call(*args, **kwargs), {"ok": True})
                self.assertEqual((self.last["method"], self.last["path"], self.last["body"]), (method, path, body))
                self.assertEqual(self.last["headers"]["content-type"], "application/json")
                first = self.last["headers"]["idempotency-key"]
                uuid.UUID(first)
                call(*args, **kwargs)
                self.assertNotEqual(self.last["headers"]["idempotency-key"], first)
                call(*args, **kwargs, idempotency_key="mine-1")
                self.assertEqual(self.last["headers"]["idempotency-key"], "mine-1")

    def test_identity_headers(self):
        self.crm.get_record("deal", "d1")
        headers = self.last["headers"]
        self.assertEqual(headers["authorization"], "Bearer tok_1")
        self.assertEqual(headers["x-archway-org-id"], "org_a")
        self.assertEqual(headers["x-archway-actor-id"], "rep_1")
        self.assertEqual(headers["x-archway-role"], "rep")
        self.assertEqual(headers["user-agent"], f"archway-crm-python/{__version__}")

    def test_identity_headers_are_optional(self):
        ArchwayCrmClient(self.url, "tok_1").get_record("deal", "d1")
        self.assertFalse([name for name in self.last["headers"] if name.startswith("x-archway")])

    def test_health_sends_no_credentials(self):
        self.crm.health()
        self.assertEqual(self.last["path"], "/healthz")
        self.assertFalse([n for n in self.last["headers"] if n == "authorization" or n.startswith("x-archway")])

    def test_warrant_header(self):
        self.crm.update_record("deal", "d1", {"stage_slug": "closed_won"}, warrant_token="war_v1.x")
        self.assertEqual(self.last["headers"]["x-archway-warrant"], "war_v1.x")
        self.crm.update_record("deal", "d1", {"title": "x"})
        self.assertNotIn("x-archway-warrant", self.last["headers"])

    def test_rejects_bad_arguments_before_sending(self):
        for call in (
            lambda: self.crm.generate_meeting_prep(object_slug="deal"),
            lambda: self.crm.get_record("deal", ""),
            lambda: self.crm.get_record("..", "d1"),
            lambda: ArchwayCrmClient("file:///etc/passwd", "t"),
        ):
            self.assertRaises(ValueError, call)
        self.assertEqual(self.server.seen, [])

    def test_iter_records_paginates_until_cursor_exhausted(self):
        c1 = {"sort_value": 50000, "record_id": "00000000-0000-4000-8000-000000000002"}
        c2 = {"sort_value": None, "record_id": "00000000-0000-4000-8000-000000000003"}
        self.reply(
            (200, {"ok": True, "rows": [{"id": "d1"}, {"id": "d2"}], "nextCursor": c1}),
            (200, {"ok": True, "rows": [{"id": "d3"}], "nextCursor": c2}),
            (200, {"ok": True, "rows": [{"id": "d4"}], "nextCursor": None}),
        )
        rows = list(self.crm.iter_records("deal", sort={"field": "amount_cents", "dir": "desc"}, limit=2, compact=True))
        self.assertEqual([r["id"] for r in rows], ["d1", "d2", "d3", "d4"])
        self.assertEqual(
            [seen["body"] for seen in self.server.seen],
            [
                {"sort": {"field": "amount_cents", "dir": "desc"}, "limit": 2, "compact": True},
                {"sort": {"field": "amount_cents", "dir": "desc"}, "limit": 2, "compact": True, "cursor": c1},
                {"sort": {"field": "amount_cents", "dir": "desc"}, "limit": 2, "compact": True, "cursor": c2},
            ],
        )

    def test_iter_records_exhausts_beyond_100_pages_5001_and_25001(self):
        for total_records in (5001, 25001):
            page_size = 50
            calls = [0]

            def responder(req, total=total_records, size=page_size, counter=calls):
                counter[0] += 1
                cursor = (req["body"] or {}).get("cursor")
                start = int(cursor["sort_value"]) if cursor else 0
                end = min(total, start + size)
                rows = [{"id": f"rec_{i}"} for i in range(start, end)]
                next_cursor = {"sort_value": end, "record_id": f"rec_{end}"} if end < total else None
                return (200, {"ok": True, "rows": rows, "nextCursor": next_cursor})

            with mock.patch.object(
                self.crm,
                "query_records",
                side_effect=lambda slug, **kw: responder({"body": kw})[1],
            ):
                count = 0
                last_id = None
                for row in self.crm.iter_records("company", limit=page_size):
                    count += 1
                    last_id = row["id"]
                self.assertEqual(count, total_records)
                self.assertEqual(last_id, f"rec_{total_records - 1}")
                self.assertEqual(calls[0], (total_records + page_size - 1) // page_size)

    def test_iter_records_respects_max_pages_with_resumable_error_and_allow_truncate(self):
        self.reply(
            (200, {"ok": True, "rows": [{"id": "c1"}], "nextCursor": {"sort_value": 2, "record_id": "id2"}}),
            (200, {"ok": True, "rows": [{"id": "c2"}], "nextCursor": {"sort_value": 3, "record_id": "id3"}}),
            (200, {"ok": True, "rows": [{"id": "c3"}], "nextCursor": None}),
        )
        collected = []
        with self.assertRaises(ArchwayPaginationLimitError) as ctx:
            for row in self.crm.iter_records("company", limit=1, max_pages=2):
                collected.append(row["id"])
        err = ctx.exception
        self.assertEqual(err.code, "PAGINATION_LIMIT_EXCEEDED")
        self.assertEqual(err.max_pages, 2)
        self.assertEqual(err.pages_fetched, 2)
        self.assertEqual(err.items_yielded, 2)
        self.assertEqual(err.next_cursor, {"sort_value": 3, "record_id": "id3"})
        self.assertEqual(collected, ["c1", "c2"])
        self.assertEqual(len(self.server.seen), 2)

        # Resume cleanly with err.next_cursor
        for row in self.crm.iter_records("company", limit=1, cursor=err.next_cursor):
            collected.append(row["id"])
        self.assertEqual(collected, ["c1", "c2", "c3"])

        # Explicit allow_truncate=True stops cleanly without raising
        self.server.seen.clear()
        self.server.replies.clear()
        self.reply(
            (200, {"ok": True, "rows": [{"id": "t1"}], "nextCursor": {"sort_value": 2, "record_id": "id2"}}),
            (200, {"ok": True, "rows": [{"id": "t2"}], "nextCursor": {"sort_value": 3, "record_id": "id3"}}),
        )
        rows = list(self.crm.iter_records("company", limit=1, max_pages=2, allow_truncate=True))
        self.assertEqual([r["id"] for r in rows], ["t1", "t2"])
        self.assertEqual(len(self.server.seen), 2)

    def test_iter_records_raises_on_echoed_initial_or_reordered_cursor_loop(self):
        initial_cursor = {"record_id": "id1", "sort_value": 42}
        self.reply(
            (200, {"ok": True, "rows": [{"id": "r1"}], "nextCursor": {"sort_value": 42, "record_id": "id1"}}),
            (200, {"ok": True, "rows": [{"id": "r2_unreachable"}], "nextCursor": None}),
        )
        seen_rows = []
        with self.assertRaises(ArchwayPaginationError) as ctx1:
            for row in self.crm.iter_records("deal", cursor=initial_cursor, limit=10):
                seen_rows.append(row["id"])
        self.assertEqual(ctx1.exception.code, "PAGINATION_CURSOR_LOOP")
        self.assertEqual(ctx1.exception.pages_fetched, 1)
        self.assertEqual(ctx1.exception.items_yielded, 1)
        self.assertEqual(seen_rows, ["r1"])
        self.assertEqual(len(self.server.seen), 1)

        self.server.seen.clear()
        self.server.replies.clear()
        self.reply(
            (200, {"ok": True, "rows": [{"id": "p1"}], "nextCursor": {"sort_value": 100, "record_id": "id2"}}),
            (200, {"ok": True, "rows": [{"id": "p2"}], "nextCursor": {"sort_value": 200, "record_id": "id3"}}),
            (200, {"ok": True, "rows": [{"id": "p3"}], "nextCursor": {"record_id": "id2", "sort_value": 100}}),
        )
        seen_rows2 = []
        with self.assertRaises(ArchwayPaginationError) as ctx2:
            for row in self.crm.iter_records("deal", limit=1):
                seen_rows2.append(row["id"])
        self.assertEqual(ctx2.exception.pages_fetched, 3)
        self.assertEqual(ctx2.exception.items_yielded, 3)
        self.assertEqual(seen_rows2, ["p1", "p2", "p3"])
        self.assertEqual(len(self.server.seen), 3)


class FailureTests(ClientTestCase):
    def test_api_error_fields(self):
        remediation = {"action": "request_approval", "hint": "Ask an admin"}
        error = {"code": "APPROVAL_REQUIRED", "message": "Needs a warrant", "details": {"n": 1}, "remediation": remediation}
        self.reply((403, {"ok": False, "error": error}))
        err = self.fails(self.crm.update_record, "deal", "d1", {})
        self.assertEqual((err.status, err.code, err.message), (403, "APPROVAL_REQUIRED", "Needs a warrant"))
        self.assertEqual((err.details, err.remediation), ({"n": 1}, remediation))
        self.assertEqual(len(self.server.seen), 1)

    def test_error_without_the_usual_body(self):
        for payload, message in ((b"<html>", "Request failed (500)"), (b"", "Request failed (500)"), ({"error": "Boom"}, "Boom")):
            self.reply((500, payload))
            err = self.fails(self.crm.list_filesystem)
            self.assertEqual((err.status, err.code, err.message), (500, "API_ERROR", message))

    def test_success_that_is_not_a_json_object(self):
        for payload in (b"<html>", b"[1]"):
            self.reply((200, payload))
            self.assertEqual(self.fails(self.crm.list_filesystem).code, "INVALID_RESPONSE")
        self.reply((200, b""))
        self.assertEqual(self.crm.list_filesystem(), {})

    def test_retries_reuse_the_idempotency_key(self):
        self.reply((429, {}), (503, {}), (201, {"ok": True, "record": {"id": "d1"}}))
        self.assertEqual(self.crm.create_record("deal", {"title": "A"})["record"], {"id": "d1"})
        self.assertEqual(len(self.server.seen), 3)
        self.assertEqual(len({seen["headers"]["idempotency-key"] for seen in self.server.seen}), 1)

    def test_does_not_retry_http_version_not_supported(self):
        self.reply(*[(505, {})] * 3)
        err = self.fails(self.crm.create_record, "company", {"name": "Demo"})
        self.assertEqual(err.status, 505)
        self.assertEqual(len(self.server.seen), 1)

    def test_gives_up_after_max_retries(self):
        self.reply(*[(429, {"error": {"code": "RATE_LIMITED", "message": "Slow down"}})] * 3)
        self.assertEqual(self.fails(self.crm.list_filesystem).code, "RATE_LIMITED")
        self.assertEqual(len(self.server.seen), 3)

    def test_does_not_follow_redirects(self):
        self.reply((302, b"", {"Location": f"{self.url}/elsewhere"}))
        self.assertEqual(self.fails(self.crm.list_filesystem).status, 302)
        self.assertEqual(len(self.server.seen), 1)

    def test_timeout(self):
        def slow(_request):
            time.sleep(0.5)
            return 200, {}

        self.reply(slow)
        err = self.fails(ArchwayCrmClient(self.url, "t", timeout=0.1).list_filesystem)
        self.assertEqual((err.status, err.code), (0, "TIMEOUT"))

    def test_truncated_response(self):
        for status in (200, 500):
            self.reply((status, b"{", {"Content-Length": "50"}))
            err = self.fails(self.crm.list_filesystem)
            self.assertEqual((err.status, err.code), (0, "NETWORK_ERROR"))

    def test_connection_refused(self):
        spare = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = spare.server_port
        spare.server_close()
        err = self.fails(ArchwayCrmClient(f"http://127.0.0.1:{port}", "t").health)
        self.assertEqual((err.status, err.code), (0, "NETWORK_ERROR"))


class McpTests(ClientTestCase):
    @staticmethod
    def rpc(**payload):
        return lambda request: (200, {"jsonrpc": "2.0", "id": request["body"]["id"], **payload})

    def test_round_trip(self):
        value = {"deals": [{"id": "d1"}]}
        result = {"content": [{"type": "text", "text": json.dumps(value)}], "structuredContent": value}
        self.reply(self.rpc(result=result), self.rpc(result=result))
        self.assertEqual(self.crm.mcp_call_tool("crm_query_records", {"object": "deal"}), value)
        self.assertEqual((self.last["method"], self.last["path"]), ("POST", "/v1/mcp"))
        self.assertEqual(
            self.last["body"],
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "crm_query_records", "arguments": {"object": "deal"}},
            },
        )
        self.assertEqual(self.last["headers"]["authorization"], "Bearer tok_1")
        self.assertNotIn("idempotency-key", self.last["headers"])
        self.crm.mcp_call_tool("crm_get_today_briefing")
        self.assertEqual((self.last["body"]["id"], self.last["body"]["params"]["arguments"]), (2, {}))

    def test_tool_error(self):
        text = json.dumps({"code": "FORBIDDEN", "message": "No access", "details": {"object": "deal"}})
        self.reply(self.rpc(result={"isError": True, "content": [{"type": "text", "text": text}]}))
        err = self.fails(self.crm.mcp_call_tool, "crm_get_record")
        self.assertEqual((err.status, err.code, err.message, err.details), (200, "FORBIDDEN", "No access", {"object": "deal"}))

    def test_plain_text_tool_error(self):
        self.reply(self.rpc(result={"isError": True, "content": [{"type": "text", "text": "Broken"}]}))
        err = self.fails(self.crm.mcp_call_tool, "x")
        self.assertEqual((err.code, err.message), ("TOOL_ERROR", "Broken"))

    def test_protocol_error(self):
        self.reply(self.rpc(error={"code": -32601, "message": "Method not found"}))
        err = self.fails(self.crm.mcp_call_tool, "x")
        self.assertEqual((err.code, err.message), ("MCP_-32601", "Method not found"))

    def test_mismatched_response(self):
        self.reply((200, {"jsonrpc": "2.0", "id": 99, "result": {}}))
        self.assertEqual(self.fails(self.crm.mcp_call_tool, "x").code, "INVALID_RESPONSE")

    def test_retries_a_rate_limited_tool_call_with_the_same_rpc_id(self):
        self.reply((429, {}), self.rpc(result={"structuredContent": {"ok": True}}))
        self.assertEqual(self.crm.mcp_call_tool("crm_create_record"), {"ok": True})
        self.assertEqual(len(self.server.seen), 2)
        self.assertEqual(self.server.seen[0]["body"], self.server.seen[1]["body"])

    def test_never_retries_a_call_that_may_have_run(self):
        self.reply((502, {}))
        self.assertEqual(self.fails(self.crm.mcp_call_tool, "crm_create_record").status, 502)
        self.assertEqual(len(self.server.seen), 1)


class MigrationV2ParityTests(ClientTestCase):
    def test_create_plan_and_reconciliation_round_trip(self):
        plan_sha = "c" * 64
        rec_payload = {
            "ok": True,
            "reconciliation": {
                "job_id": "01950000-0000-7000-8000-0000000017a5",
                "source": "attio",
                "status": "completed",
                "unconfirmed_chunks": 0,
                "remaining_chunks": 0,
                "balanced": True,
                "clean": True,
                "plan_sha256": plan_sha,
                "content_fidelity": {
                    "total_rows_with_body": 1,
                    "preserved_rows": 1,
                    "unchanged_rows": 1,
                    "normalized_rows": 0,
                    "truncated_rows": 0,
                    "rejected_over_limit_rows": 0,
                    "original_body_length": 22,
                    "stored_body_length": 22,
                    "max_original_body_length": 22,
                    "max_stored_body_length": 22,
                    "content_preserved": True,
                },
                "items": [
                    {
                        "entity_type": "person",
                        "chunk_index": 0,
                        "source_row_number": 1,
                        "action": "created",
                        "reason_code": None,
                        "source_external_id": "hs_1",
                        "record_id": "01950000-0000-7000-8000-0000000017a6",
                        "error_message": None,
                        "commit_status": "committed",
                        "match_reason": "new_record",
                        "changed_fields": [],
                        "identity_source_columns": {"client@example.org": "Email"},
                        "source_column": "Email",
                    }
                ],
                "skipped_conflicts": [],
                "warnings": [],
            },
        }
        self.reply(
            (201, {"ok": True, "job": {"id": "job_1", "status": "staging"}}),
            (200, {"ok": True, "plan": {"job_id": "job_1", "plan_sha256": plan_sha}}),
            (200, rec_payload),
        )
        self.crm.create_migration_job(
            "attio",
            options={"dedupe_strategy": "update"},
            timezone="America/New_York",
            target_list_name="Strategic Accounts",
            list_name="Strategic Accounts",
            list_filename="strategic-accounts.csv",
        )
        self.crm.plan_migration_job(
            "job_1",
            timezone="America/New_York",
            target_list_name="Strategic Accounts",
            list_filename="strategic-accounts.csv",
        )
        rec = self.crm.get_migration_reconciliation("job_1")
        self.assertEqual(
            self.server.seen[0]["body"],
            {
                "source": "attio",
                "options": {
                    "dedupe_strategy": "update",
                    "timezone": "America/New_York",
                    "target_list_name": "Strategic Accounts",
                    "list_name": "Strategic Accounts",
                    "list_filename": "strategic-accounts.csv",
                },
            },
        )
        self.assertEqual(
            self.server.seen[1]["body"],
            {
                "timezone": "America/New_York",
                "target_list_name": "Strategic Accounts",
                "list_filename": "strategic-accounts.csv",
            },
        )
        self.assertEqual(rec["reconciliation"]["plan_sha256"], plan_sha)
        self.assertEqual(rec["reconciliation"]["content_fidelity"]["unchanged_rows"], 1)
        self.assertEqual(rec["reconciliation"]["items"][0]["commit_status"], "committed")
        self.assertEqual(rec["reconciliation"]["items"][0]["source_column"], "Email")
        self.assertEqual(
            rec["reconciliation"]["items"][0]["identity_source_columns"],
            {"client@example.org": "Email"},
        )
        self.assertEqual(rec["reconciliation"]["skipped_conflicts"], [])


if __name__ == "__main__":
    unittest.main()
