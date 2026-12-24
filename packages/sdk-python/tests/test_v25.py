import json
import sys
import unittest
import uuid
from pathlib import Path
from unittest import mock

# Lets this file run from the repository root without PYTHONPATH.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from archway_crm import ArchwayCrmClient  # noqa: E402
from archway_crm.v25 import V25Mixin  # noqa: E402

STAGE_OPEN = {
    "slug": "qualification",
    "name": "Qualification",
    "position": 0,
    "probability_bps": 2000,
    "stage_category": "open",
    "rotting_days": 14,
}
STAGE_WON = {
    "slug": "closed_won",
    "name": "Closed Won",
    "position": 1,
    "probability_bps": 10000,
    "stage_category": "won",
    "stage_gate": {
        "required_fields": ["amount_cents"],
        "required_link_roles": [],
        "rules": [],
        "requires_approval": True,
    },
}
PIPELINE_CREATE = {
    "slug": "renewals_expansion",
    "name": "Renewals & Expansion",
    "description": None,
    "currency": "USD",
    "is_default": False,
    "stages": [STAGE_OPEN, STAGE_WON],
}
PIPELINE_PATCH = {"name": "Renewals", "description": None, "unarchive": True}
STAGE_PATCH = {"name": "Qualified", "rotting_days": None, "warrant_token": "war_v1_stage"}
ASK_PROPOSAL = {
    "action": "create_pipeline",
    "pipeline_slug": "partner_channel",
    "pipeline_name": "Partner Channel",
    "stages": [STAGE_OPEN, STAGE_WON],
    "rationale": "Separate reseller deals from direct sales.",
    "warrant_token": "war_v1_ask",
}

# (method, args, kwargs, HTTP method, path, query)
READS = [
    ("list_pipelines", (), {}, "GET", "/v1/pipelines", {}),
    ("list_pipelines", (), {"include_archived": True}, "GET", "/v1/pipelines", {"include_archived": "true"}),
    ("list_pipelines", (), {"include_archived": False}, "GET", "/v1/pipelines", {"include_archived": "false"}),
    ("get_pipeline", ("new_business",), {}, "GET", "/v1/pipelines/new_business", {}),
]

# (method, args, kwargs, HTTP method, path, body)
WRITES = [
    ("create_pipeline", (PIPELINE_CREATE,), {}, "POST", "/v1/pipelines", PIPELINE_CREATE),
    ("update_pipeline", ("renewals_expansion", PIPELINE_PATCH), {}, "PATCH", "/v1/pipelines/renewals_expansion", PIPELINE_PATCH),
    ("set_default_pipeline", ("renewals_expansion",), {}, "POST", "/v1/pipelines/renewals_expansion/set-default", {}),
    ("delete_pipeline", ("legacy",), {}, "DELETE", "/v1/pipelines/legacy", None),
    (
        "delete_pipeline",
        ("legacy",),
        {
            "mode": "delete",
            "migrate_to_pipeline_slug": "new_business",
            "migrate_to_stage_slug": "qualification",
            "dry_run": False,
            "warrant_token": "war_v1_del",
        },
        "DELETE",
        "/v1/pipelines/legacy",
        {
            "mode": "delete",
            "migrate_to_pipeline_slug": "new_business",
            "migrate_to_stage_slug": "qualification",
            "dry_run": False,
            "warrant_token": "war_v1_del",
        },
    ),
    (
        "create_pipeline_stage",
        ("new_business", STAGE_OPEN),
        {},
        "POST",
        "/v1/pipelines/new_business/stages",
        STAGE_OPEN,
    ),
    (
        "replace_pipeline_stages",
        ("new_business", [STAGE_OPEN, STAGE_WON]),
        {},
        "PUT",
        "/v1/pipelines/new_business/stages",
        {"stages": [STAGE_OPEN, STAGE_WON]},
    ),
    (
        "replace_pipeline_stages",
        ("new_business", [STAGE_OPEN, STAGE_WON]),
        {
            "migrate_removed_to": {"discovery": "qualification"},
            "dry_run": True,
            "warrant_token": "war_v1_rep",
        },
        "PUT",
        "/v1/pipelines/new_business/stages",
        {
            "stages": [STAGE_OPEN, STAGE_WON],
            "migrate_removed_to": {"discovery": "qualification"},
            "dry_run": True,
            "warrant_token": "war_v1_rep",
        },
    ),
    (
        "update_pipeline_stage",
        ("new_business", "qualification", STAGE_PATCH),
        {},
        "PATCH",
        "/v1/pipelines/new_business/stages/qualification",
        STAGE_PATCH,
    ),
    (
        "delete_pipeline_stage",
        ("new_business", "discovery"),
        {},
        "DELETE",
        "/v1/pipelines/new_business/stages/discovery",
        None,
    ),
    (
        "delete_pipeline_stage",
        ("new_business", "discovery"),
        {
            "migrate_to_stage_slug": "qualification",
            "dry_run": True,
            "warrant_token": "war_v1_stdel",
        },
        "DELETE",
        "/v1/pipelines/new_business/stages/discovery",
        {
            "migrate_to_stage_slug": "qualification",
            "dry_run": True,
            "warrant_token": "war_v1_stdel",
        },
    ),
    (
        "transfer_deal_pipeline",
        ("deal_123", "renewals_expansion", "qualification"),
        {},
        "POST",
        "/v1/deals/deal_123/transfer-pipeline",
        {"pipeline_slug": "renewals_expansion", "stage_slug": "qualification"},
    ),
    (
        "transfer_deal_pipeline",
        ("deal_123", "renewals_expansion", "closed_won"),
        {"notes": "Approved expansion order", "warrant_token": "war_v1_xfer"},
        "POST",
        "/v1/deals/deal_123/transfer-pipeline",
        {
            "pipeline_slug": "renewals_expansion",
            "stage_slug": "closed_won",
            "notes": "Approved expansion order",
            "warrant_token": "war_v1_xfer",
        },
    ),
    (
        "apply_ask_pipeline_proposal",
        (ASK_PROPOSAL,),
        {},
        "POST",
        "/v1/agent/ask/apply-pipeline",
        ASK_PROPOSAL,
    ),
]

ENDPOINT_METHODS = {name for name in vars(V25Mixin) if not name.startswith("_")}


class StubClient(V25Mixin):
    """Records each request in place of ``ArchwayCrmClient._request``."""

    def __init__(self):
        self.calls = []
        self.response = {"ok": True}

    def _request(self, method, path, body=None, *, query=None, headers=None):
        self.calls.append({"method": method, "path": path, "body": body, "query": query, "headers": headers})
        return self.response


class V25DispatchTests(unittest.TestCase):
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
                sent = self.call(name, args, {**kwargs, "idempotency_key": "key-v25-1"})
                self.assertEqual(sent["headers"], {"Idempotency-Key": "key-v25-1"})

    def test_generated_idempotency_keys_are_unique(self):
        keys = {self.call("set_default_pipeline", ("new_business",))["headers"]["Idempotency-Key"] for _ in range(3)}
        self.assertEqual(len(keys), 3)

    def test_omitted_options_are_not_sent(self):
        cases = [
            ("delete_pipeline", ("legacy",), None),
            ("replace_pipeline_stages", ("new_business", [STAGE_OPEN]), {"stages": [STAGE_OPEN]}),
            ("delete_pipeline_stage", ("new_business", "discovery"), None),
            (
                "transfer_deal_pipeline",
                ("d1", "new_business", "qualification"),
                {"pipeline_slug": "new_business", "stage_slug": "qualification"},
            ),
        ]
        for name, args, body in cases:
            with self.subTest(name=name):
                self.assertEqual(self.call(name, args)["body"], body)

    def test_every_endpoint_method_is_covered(self):
        tested = {case[0] for case in READS + WRITES}
        self.assertEqual(tested, ENDPOINT_METHODS)
        self.assertEqual(len(ENDPOINT_METHODS), 12)

    def test_path_values_are_escaped(self):
        cases = [
            ("get_pipeline", ("a/b?c",), "/v1/pipelines/a%2Fb%3Fc"),
            (
                "update_pipeline_stage",
                ("p/1", "s 2", {"name": "S2"}),
                "/v1/pipelines/p%2F1/stages/s%202",
            ),
            (
                "delete_pipeline_stage",
                ("p1", "../x"),
                "/v1/pipelines/p1/stages/..%2Fx",
            ),
            (
                "transfer_deal_pipeline",
                ("d/1", "new_business", "qualification"),
                "/v1/deals/d%2F1/transfer-pipeline",
            ),
        ]
        for name, args, path in cases:
            with self.subTest(name=name):
                self.assertEqual(self.call(name, args)["path"], path)

    def test_invalid_path_values_are_rejected(self):
        for value in ("", ".", ".."):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.crm.get_pipeline(value)
            with self.subTest(stage=value), self.assertRaises(ValueError):
                self.crm.delete_pipeline_stage("new_business", value)
        self.assertEqual(self.crm.calls, [])


class V25ClientIntegrationTests(unittest.TestCase):
    """Runs the mixin on the real client, so the stub cannot hide a ``_request`` signature mismatch."""

    def setUp(self):
        # This base order also works once ArchwayCrmClient itself inherits from V25Mixin.
        class Client(ArchwayCrmClient, V25Mixin):
            pass

        self.crm = Client("https://crm.example.com", "tok_1")
        patcher = mock.patch.object(self.crm, "_send", return_value=(200, b'{"ok": true}'))
        self.send = patcher.start()
        self.addCleanup(patcher.stop)

    def test_does_not_override_client_methods(self):
        self.assertEqual(ENDPOINT_METHODS & set(vars(ArchwayCrmClient)), set())

    def test_query_string_uses_lowercase_boolean(self):
        self.assertEqual(self.crm.list_pipelines(include_archived=True), {"ok": True})
        method, url, data, headers = self.send.call_args.args
        self.assertEqual(method, "GET")
        self.assertEqual(url, "https://crm.example.com/v1/pipelines?include_archived=true")
        self.assertIsNone(data)
        self.assertNotIn("Idempotency-Key", headers)

    def test_json_body_preserves_null_and_sends_headers(self):
        self.crm.update_pipeline("renewals_expansion", PIPELINE_PATCH, idempotency_key="key-1")
        method, url, data, headers = self.send.call_args.args
        self.assertEqual((method, url), ("PATCH", "https://crm.example.com/v1/pipelines/renewals_expansion"))
        self.assertEqual(json.loads(data), PIPELINE_PATCH)
        self.assertEqual(headers["Idempotency-Key"], "key-1")
        self.assertEqual(headers["Authorization"], "Bearer tok_1")
        self.assertEqual(headers["Content-Type"], "application/json")

    def test_delete_without_options_has_no_body(self):
        self.crm.delete_pipeline("legacy")
        method, url, data, headers = self.send.call_args.args
        self.assertEqual((method, url), ("DELETE", "https://crm.example.com/v1/pipelines/legacy"))
        self.assertIsNone(data)
        self.assertIn("Idempotency-Key", headers)

    def test_delete_with_options_sends_json_body(self):
        self.crm.delete_pipeline("legacy", mode="delete", dry_run=True, idempotency_key="key-del")
        method, url, data, headers = self.send.call_args.args
        self.assertEqual((method, url), ("DELETE", "https://crm.example.com/v1/pipelines/legacy"))
        self.assertEqual(json.loads(data), {"mode": "delete", "dry_run": True})
        self.assertEqual(headers["Idempotency-Key"], "key-del")
        self.assertEqual(headers["Content-Type"], "application/json")


if __name__ == "__main__":
    unittest.main()
