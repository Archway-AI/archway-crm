import json
import sys
import unittest
import uuid
from pathlib import Path
from unittest import mock

# Lets this file run from the repository root without PYTHONPATH.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from archway_crm import ArchwayCrmClient  # noqa: E402
from archway_crm.v24 import V24Mixin  # noqa: E402

LAYOUT = {"sections": [{"id": "about", "label": "About", "order": 0}]}
TEAM = {"slug": "emea", "name": "EMEA", "manager_actor_id": None}
TERRITORY = {"slug": "dach", "name": "DACH", "assign_owner_id": None}
SSO = {
    "slug": "okta",
    "protocol": "oidc",
    "display_name": "Okta",
    "issuer_url": "https://idp.example.com",
    "sso_url": "https://idp.example.com/authorize",
    "client_credential_ref": "connect:okta/client",
}

# (method, args, kwargs, HTTP method, path, query)
READS = [
    ("list_ask_threads", (), {}, "GET", "/v1/agent/ask/threads", {}),
    ("list_ask_threads", (), {"limit": 5}, "GET", "/v1/agent/ask/threads", {"limit": 5}),
    ("get_ask_thread", ("t1",), {}, "GET", "/v1/agent/ask/threads/t1", {}),
    ("list_backfill_jobs", (), {}, "GET", "/v1/agents/backfill-jobs", {}),
    ("list_backfill_jobs", (), {"limit": 3}, "GET", "/v1/agents/backfill-jobs", {"limit": 3}),
    ("get_embedding_stats", (), {}, "GET", "/v1/search/embeddings/stats", {}),
    ("get_slack_config", (), {}, "GET", "/v1/integrations/slack", {}),
    ("get_enrichment_policy", (), {}, "GET", "/v1/enrichment/policy", {}),
    ("list_relationships", (), {}, "GET", "/v1/intelligence/relationships", {}),
    (
        "list_relationships",
        (),
        {"object_slug": "person", "limit": 20},
        "GET",
        "/v1/intelligence/relationships",
        {"object_slug": "person", "limit": 20},
    ),
    ("get_relationship_score", ("company", "c1"), {}, "GET", "/v1/objects/company/records/c1/relationship", {}),
    ("get_record_layout", ("deal",), {}, "GET", "/v1/layouts/deal", {}),
    ("list_dashboards", (), {}, "GET", "/v1/reports/dashboards", {}),
    ("get_mailbox_quota", ("m1",), {}, "GET", "/v1/mailboxes/m1/quota", {}),
    ("get_email_tracking_stats", (), {}, "GET", "/v1/email-tracking/stats", {}),
    (
        "get_email_tracking_stats",
        (),
        {"template_slug": "intro"},
        "GET",
        "/v1/email-tracking/stats",
        {"template_slug": "intro"},
    ),
    ("list_connector_catalog", (), {}, "GET", "/v1/connectors/catalog", {}),
    ("list_teams", (), {}, "GET", "/v1/admin/teams", {}),
    ("list_territories", (), {}, "GET", "/v1/admin/territories", {}),
    ("list_territories", (), {"object_slug": "deal"}, "GET", "/v1/admin/territories", {"object_slug": "deal"}),
    ("list_sso_providers", (), {}, "GET", "/v1/admin/sso", {}),
    ("list_scim_tokens", (), {}, "GET", "/v1/admin/scim/tokens", {}),
    ("list_scim_users", (), {}, "GET", "/v1/scim/v2/Users", {}),
]

# (method, args, kwargs, HTTP method, path, body)
WRITES = [
    ("ask_v2", ("Which deals slipped?",), {}, "POST", "/v1/agent/ask/v2", {"question": "Which deals slipped?"}),
    (
        "ask_v2",
        ("And why?",),
        {
            "thread_id": "t1",
            "route_context": "/deals",
            "record_object_slug": "deal",
            "record_id": "d1",
            "enable_tools": False,
        },
        "POST",
        "/v1/agent/ask/v2",
        {
            "question": "And why?",
            "thread_id": "t1",
            "route_context": "/deals",
            "record_object_slug": "deal",
            "record_id": "d1",
            "enable_tools": False,
        },
    ),
    ("delete_ask_thread", ("t1",), {}, "DELETE", "/v1/agent/ask/threads/t1", None),
    (
        "apply_schema_field",
        ("deal", "competitor"),
        {
            "label": "Competitor",
            "field_type": "select",
            "options": ["Acme"],
            "run_backfill": True,
            "backfill_prompt": "Find the competitor",
        },
        "POST",
        "/v1/agent/ask/apply-schema",
        {
            "object_slug": "deal",
            "field_slug": "competitor",
            "label": "Competitor",
            "field_type": "select",
            "options": ["Acme"],
            "run_backfill": True,
            "backfill_prompt": "Find the competitor",
        },
    ),
    (
        "run_field_backfill",
        ("deal", "competitor", "Find the competitor"),
        {"filter_ast": {"op": "and", "children": []}, "mode": "apply", "max_records": 10},
        "POST",
        "/v1/agents/backfill-field",
        {
            "object_slug": "deal",
            "field_slug": "competitor",
            "prompt": "Find the competitor",
            "filter_ast": {"op": "and", "children": []},
            "mode": "apply",
            "max_records": 10,
        },
    ),
    ("apply_field_backfill", ("j1",), {}, "POST", "/v1/agents/backfill-jobs/j1/apply", {}),
    (
        "apply_field_backfill",
        ("j1",),
        {"record_ids": ["d1"], "min_confidence": 0},
        "POST",
        "/v1/agents/backfill-jobs/j1/apply",
        {"record_ids": ["d1"], "min_confidence": 0},
    ),
    (
        "reindex_embeddings",
        (),
        {"source_kinds": ["email"], "limit": 50},
        "POST",
        "/v1/search/embeddings/reindex",
        {"source_kinds": ["email"], "limit": 50},
    ),
    (
        "upsert_slack_config",
        ({"bot_credential_ref": "connect:slack/bot", "default_channel_id": None},),
        {},
        "PUT",
        "/v1/integrations/slack",
        {"bot_credential_ref": "connect:slack/bot", "default_channel_id": None},
    ),
    ("delete_slack_config", (), {}, "DELETE", "/v1/integrations/slack", None),
    (
        "send_slack_notification",
        ("Deal moved", "Acme is in **Legal**"),
        {
            "event_kind": "approval_card",
            "channel_id": "C1",
            "related_object_slug": "deal",
            "related_record_id": "d1",
            "proposal_id": "p1",
            "dedupe_key": "deal:d1",
        },
        "POST",
        "/v1/integrations/slack/notify",
        {
            "event_kind": "approval_card",
            "channel_id": "C1",
            "headline": "Deal moved",
            "body_markdown": "Acme is in **Legal**",
            "related_object_slug": "deal",
            "related_record_id": "d1",
            "proposal_id": "p1",
            "dedupe_key": "deal:d1",
        },
    ),
    ("send_meeting_prep_to_slack", ("mp1",), {}, "POST", "/v1/integrations/slack/meeting-prep/mp1/send", {}),
    (
        "update_enrichment_policy",
        ({"refresh_after_days": 7},),
        {},
        "PUT",
        "/v1/enrichment/policy",
        {"refresh_after_days": 7},
    ),
    (
        "enrich_batch",
        ("company", ["c1", "c2"]),
        {"apply_fields": False},
        "POST",
        "/v1/objects/company/enrich-batch",
        {"record_ids": ["c1", "c2"], "apply_fields": False},
    ),
    ("recompute_relationships", (), {}, "POST", "/v1/intelligence/relationships/recompute", {}),
    (
        "update_view_columns",
        ("open-deals", [{"key": "title", "pinned": True}]),
        {},
        "PUT",
        "/v1/views/open-deals/columns",
        {"columns": [{"key": "title", "pinned": True}]},
    ),
    ("update_record_layout", ("deal", LAYOUT), {}, "PUT", "/v1/layouts/deal", LAYOUT),
    (
        "upsert_dashboard",
        ({"slug": "exec", "name": "Exec", "digest_target": None},),
        {},
        "POST",
        "/v1/reports/dashboards",
        {"slug": "exec", "name": "Exec", "digest_target": None},
    ),
    ("delete_dashboard", ("exec",), {}, "DELETE", "/v1/reports/dashboards/exec", None),
    ("send_dashboard_digest", ("exec",), {}, "POST", "/v1/reports/dashboards/exec/send-digest", {}),
    (
        "update_mailbox_limits",
        ("m1",),
        {
            "daily_send_limit": 200,
            "hourly_send_limit": 20,
            "tracking_opens_enabled": False,
            "tracking_clicks_enabled": True,
        },
        "PATCH",
        "/v1/mailboxes/m1/limits",
        {
            "daily_send_limit": 200,
            "hourly_send_limit": 20,
            "tracking_opens_enabled": False,
            "tracking_clicks_enabled": True,
        },
    ),
    (
        "clip_upsert",
        ("https://example.com/team",),
        {
            "source_kind": "webpage",
            "person": {"full_name": "Ada Lovelace"},
            "company": {"name": "Example"},
            "note": "Met at the summit",
            "auto_enrich": False,
        },
        "POST",
        "/v1/clipper/upsert",
        {
            "source_url": "https://example.com/team",
            "source_kind": "webpage",
            "person": {"full_name": "Ada Lovelace"},
            "company": {"name": "Example"},
            "note": "Met at the summit",
            "auto_enrich": False,
        },
    ),
    ("upsert_team", (TEAM,), {}, "POST", "/v1/admin/teams", TEAM),
    ("delete_team", ("emea",), {}, "DELETE", "/v1/admin/teams/emea", None),
    ("upsert_territory", (TERRITORY,), {}, "POST", "/v1/admin/territories", TERRITORY),
    ("delete_territory", ("dach",), {}, "DELETE", "/v1/admin/territories/dach", None),
    (
        "evaluate_territories",
        ({"industry": "Retail"},),
        {"object_slug": "company", "commit_cursor": True},
        "POST",
        "/v1/admin/territories/evaluate",
        {"object_slug": "company", "record": {"industry": "Retail"}, "commit_cursor": True},
    ),
    ("upsert_sso_provider", (SSO,), {}, "POST", "/v1/admin/sso", SSO),
    ("delete_sso_provider", ("okta",), {}, "DELETE", "/v1/admin/sso/okta", None),
    (
        "create_scim_token",
        ("Okta",),
        {"scopes": ["users:write"]},
        "POST",
        "/v1/admin/scim/tokens",
        {"label": "Okta", "scopes": ["users:write"]},
    ),
    ("revoke_scim_token", ("tok1",), {}, "DELETE", "/v1/admin/scim/tokens/tok1", None),
]

ENDPOINT_METHODS = {name for name in vars(V24Mixin) if not name.startswith("_")}


class StubClient(V24Mixin):
    """Records each request in place of ``ArchwayCrmClient._request``."""

    def __init__(self):
        self.calls = []
        self.response = {"ok": True}

    def _request(self, method, path, body=None, *, query=None, headers=None):
        self.calls.append({"method": method, "path": path, "body": body, "query": query, "headers": headers})
        return self.response


class V24DispatchTests(unittest.TestCase):
    def setUp(self):
        self.crm = StubClient()

    def call(self, name, args=(), kwargs=None):
        result = getattr(self.crm, name)(*args, **(kwargs or {}))
        self.assertIs(result, self.crm.response)
        return self.crm.calls[-1]

    def test_reads(self):
        for name, args, kwargs, method, path, query in READS:
            with self.subTest(name=name, kwargs=kwargs):
                sent = self.call(name, args, kwargs)
                self.assertEqual((sent["method"], sent["path"]), (method, path))
                self.assertEqual(sent["query"] or {}, query)
                self.assertIsNone(sent["body"])
                self.assertIsNone(sent["headers"])

    def test_writes(self):
        for name, args, kwargs, method, path, body in WRITES:
            with self.subTest(name=name, kwargs=kwargs):
                sent = self.call(name, args, kwargs)
                self.assertEqual((sent["method"], sent["path"]), (method, path))
                self.assertEqual(sent["body"], body)
                self.assertIsNone(sent["query"])
                self.assertEqual(list(sent["headers"]), ["Idempotency-Key"])
                uuid.UUID(sent["headers"]["Idempotency-Key"])

    def test_writes_use_the_callers_idempotency_key(self):
        for name, args, kwargs, *_ in WRITES:
            with self.subTest(name=name):
                sent = self.call(name, args, {**kwargs, "idempotency_key": "key-1"})
                self.assertEqual(sent["headers"], {"Idempotency-Key": "key-1"})

    def test_generated_idempotency_keys_are_unique(self):
        keys = {self.call("recompute_relationships")["headers"]["Idempotency-Key"] for _ in range(3)}
        self.assertEqual(len(keys), 3)

    def test_semantic_search_is_a_post_without_an_idempotency_key(self):
        sent = self.call("search_semantic", ("budget worries",), {"source_kinds": ["email"], "limit": 5})
        self.assertEqual((sent["method"], sent["path"]), ("POST", "/v1/search/semantic"))
        self.assertEqual(sent["body"], {"query": "budget worries", "source_kinds": ["email"], "limit": 5})
        self.assertIsNone(sent["headers"])

    def test_omitted_options_are_not_sent(self):
        cases = [
            ("apply_schema_field", ("deal", "tier"), {"object_slug": "deal", "field_slug": "tier"}),
            (
                "run_field_backfill",
                ("deal", "tier", "Find the tier"),
                {"object_slug": "deal", "field_slug": "tier", "prompt": "Find the tier"},
            ),
            ("reindex_embeddings", (), {}),
            ("search_semantic", ("q",), {"query": "q"}),
            ("send_slack_notification", ("H", "B"), {"headline": "H", "body_markdown": "B"}),
            ("enrich_batch", ("company", ["c1"]), {"record_ids": ["c1"]}),
            ("update_mailbox_limits", ("m1",), {}),
            ("evaluate_territories", ({},), {"record": {}}),
            ("create_scim_token", ("Okta",), {"label": "Okta"}),
        ]
        for name, args, body in cases:
            with self.subTest(name=name):
                self.assertEqual(self.call(name, args)["body"], body)

    def test_every_endpoint_method_is_covered(self):
        tested = {case[0] for case in READS + WRITES} | {"search_semantic"}
        self.assertEqual(tested, ENDPOINT_METHODS)
        self.assertEqual(len(ENDPOINT_METHODS), 48)

    def test_path_values_are_escaped(self):
        cases = [
            ("get_ask_thread", ("a/b?c",), "/v1/agent/ask/threads/a%2Fb%3Fc"),
            ("get_relationship_score", ("person", "a b"), "/v1/objects/person/records/a%20b/relationship"),
            ("delete_team", ("../sso",), "/v1/admin/teams/..%2Fsso"),
        ]
        for name, args, path in cases:
            with self.subTest(name=name):
                self.assertEqual(self.call(name, args)["path"], path)

    def test_invalid_path_values_are_rejected(self):
        for value in ("", ".", ".."):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.crm.delete_ask_thread(value)
        self.assertEqual(self.crm.calls, [])

    def test_clip_needs_a_person_or_company(self):
        with self.assertRaises(ValueError):
            self.crm.clip_upsert("https://example.com")
        self.assertEqual(self.crm.calls, [])


class V24ClientIntegrationTests(unittest.TestCase):
    """Runs the mixin on the real client, so the stub cannot hide a ``_request`` signature mismatch."""

    def setUp(self):
        # This base order also works once ArchwayCrmClient itself inherits from V24Mixin.
        class Client(ArchwayCrmClient, V24Mixin):
            pass

        self.crm = Client("https://crm.example.com", "tok_1")
        patcher = mock.patch.object(self.crm, "_send", return_value=(200, b'{"ok": true}'))
        self.send = patcher.start()
        self.addCleanup(patcher.stop)

    def test_does_not_override_client_methods(self):
        self.assertEqual(ENDPOINT_METHODS & set(vars(ArchwayCrmClient)), set())

    def test_query_string(self):
        self.assertEqual(self.crm.list_relationships(object_slug="person", limit=20), {"ok": True})
        method, url, data, headers = self.send.call_args.args
        self.assertEqual(method, "GET")
        self.assertEqual(
            url, "https://crm.example.com/v1/intelligence/relationships?object_slug=person&limit=20"
        )
        self.assertIsNone(data)
        self.assertNotIn("Idempotency-Key", headers)

    def test_json_body(self):
        self.crm.upsert_team(TEAM, idempotency_key="key-1")
        method, url, data, headers = self.send.call_args.args
        self.assertEqual((method, url), ("POST", "https://crm.example.com/v1/admin/teams"))
        self.assertEqual(json.loads(data), TEAM)
        self.assertEqual(headers["Idempotency-Key"], "key-1")
        self.assertEqual(headers["Authorization"], "Bearer tok_1")

    def test_delete_has_no_body(self):
        self.crm.delete_slack_config()
        method, url, data, headers = self.send.call_args.args
        self.assertEqual((method, url), ("DELETE", "https://crm.example.com/v1/integrations/slack"))
        self.assertIsNone(data)
        self.assertIn("Idempotency-Key", headers)


if __name__ == "__main__":
    unittest.main()
