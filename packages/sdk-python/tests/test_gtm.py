import json
import sys
import unittest
import uuid
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from archway_crm import ArchwayCrmClient  # noqa: E402
from archway_crm.gtm import GtmMixin  # noqa: E402

GTM_CONFIG = {"schema": "archway.crm.gtm.v1", "scoring": {"tier1_min_score": 78}}
CAPTURE_PAYLOAD = {
    "origin_bucket": "pricing_estimator",
    "event_type": "completed_pricing_calculator",
    "submission_id": "sub_001",
    "person": {"first_name": "Maya", "email": "maya@northstar.io"},
}
DEAL_OUTCOME = {
    "deal_outcome": "lost",
    "reason_for_loss": "Budget freeze until Q3 2027",
    "origin_bucket": "linkedin_dm",
    "competitor": "HubSpot",
    "time_in_motion_days": 24,
}

READS = [
    ("export_gtm_config", (), {}, "GET", "/v1/gtm/config/export", {}),
    ("get_origin_buckets", (), {}, "GET", "/v1/analytics/origin-buckets", {}),
    ("get_revival_radar", (), {}, "GET", "/v1/analytics/revival-radar", {}),
    ("get_account_gtm_journey", ("deal", "deal_123"), {}, "GET", "/v1/records/deal/deal_123/gtm-journey", {}),
    ("get_threading_gaps", (), {}, "GET", "/v1/analytics/threading-gaps", {}),
    ("get_threading_gaps", (), {"min_amount_cents": 2500000}, "GET", "/v1/analytics/threading-gaps", {"min_amount_cents": "2500000"}),
]

WRITES = [
    ("diff_gtm_config", (GTM_CONFIG,), {}, "POST", "/v1/gtm/config/diff", GTM_CONFIG),
    ("apply_gtm_config", (GTM_CONFIG,), {}, "POST", "/v1/gtm/config/apply", GTM_CONFIG),
    ("capture_gtm_lead", (CAPTURE_PAYLOAD,), {}, "POST", "/v1/gtm/capture", CAPTURE_PAYLOAD),
    ("record_deal_outcome", ("deal_123", DEAL_OUTCOME), {}, "POST", "/v1/deals/deal_123/outcome", DEAL_OUTCOME),
    (
        "queue_revival_proposals",
        (),
        {"deal_ids": ["d1"], "max_count": 3},
        "POST",
        "/v1/revivals/queue-proposals",
        {"deal_ids": ["d1"], "max_count": 3},
    ),
    (
        "generate_evidence_drop",
        (),
        {"quarter": "2026-Q4"},
        "POST",
        "/v1/reports/evidence-drop",
        {"quarter": "2026-Q4"},
    ),
    (
        "promote_record_motion_lane",
        ("company", "comp_1", "HIGH"),
        {"reason": "Founder requested walkthrough"},
        "POST",
        "/v1/records/company/comp_1/promote-lane",
        {"target_lane": "HIGH", "reason": "Founder requested walkthrough"},
    ),
    ("run_gtm_dreaming", (), {"apply": True}, "POST", "/v1/gtm/dream", {"apply": True}),
    (
        "queue_threading_proposals",
        (),
        {"deal_ids": ["d2"], "max_count": 2},
        "POST",
        "/v1/analytics/threading-gaps/queue-proposals",
        {"deal_ids": ["d2"], "max_count": 2},
    ),
    (
        "simulate_gtm_journey",
        (),
        {"company_name": "Acme Cloud"},
        "POST",
        "/v1/gtm/simulate-journey",
        {"company_name": "Acme Cloud"},
    ),
    ("run_gtm_command_sweep", (), {"dry_run": True}, "POST", "/v1/gtm/command-sweep", {"dry_run": True}),
    (
        "preview_cadence_batch",
        ("saas_outbound_3step", ["p1", "p2"]),
        {"mailbox_ids": ["mb1"]},
        "POST",
        "/v1/cadences/preview-batch",
        {"sequence_slug": "saas_outbound_3step", "person_ids": ["p1", "p2"], "mailbox_ids": ["mb1"]},
    ),
    (
        "enroll_cadence_batch",
        ("saas_outbound_3step", ["p1", "p2"]),
        {"mailbox_ids": ["mb1"], "template_id": "t1", "template_revision": "r1"},
        "POST",
        "/v1/cadences/enroll-batch",
        {
            "sequence_slug": "saas_outbound_3step", "person_ids": ["p1", "p2"], "mailbox_ids": ["mb1"],
            "template_id": "t1", "template_revision": "r1",
        },
    ),
]


class GtmMixinTests(unittest.TestCase):
    def setUp(self) -> None:
        self.client = ArchwayCrmClient("https://api.crm.archwayai.com", "tok_test", org_id="org_demo")

    def _capture(self, fn):
        calls = []

        def fake_send(method, url, data, headers):
            calls.append((method, url, data, headers))
            return 200, b'{"ok":true}'

        with mock.patch.object(self.client, "_send", side_effect=fake_send):
            out = fn()
        self.assertEqual(out, {"ok": True})
        self.assertEqual(len(calls), 1)
        return calls[0]

    def test_reads(self) -> None:
        for method_name, args, kwargs, expected_http, expected_path, expected_query in READS:
            with self.subTest(method=method_name, kwargs=kwargs):
                http_method, url, data, headers = self._capture(
                    lambda: getattr(self.client, method_name)(*args, **kwargs)
                )
                self.assertEqual(http_method, expected_http)
                base, _, qs = url.partition("?")
                self.assertEqual(base, f"https://api.crm.archwayai.com{expected_path}")
                parsed_qs = dict(pair.split("=", 1) for pair in qs.split("&") if pair)
                self.assertEqual(parsed_qs, expected_query)
                self.assertIsNone(data)
                self.assertNotIn("Idempotency-Key", headers)

    def test_writes_send_idempotency_key_and_body(self) -> None:
        for method_name, args, kwargs, expected_http, expected_path, expected_body in WRITES:
            with self.subTest(method=method_name):
                http_method, url, data, headers = self._capture(
                    lambda: getattr(self.client, method_name)(*args, **kwargs)
                )
                self.assertEqual(http_method, expected_http)
                self.assertEqual(url, f"https://api.crm.archwayai.com{expected_path}")
                self.assertEqual(json.loads(data.decode("utf-8")), expected_body)
                uuid.UUID(headers["Idempotency-Key"])

    def test_explicit_idempotency_key_preserved(self) -> None:
        _, _, _, headers = self._capture(
            lambda: self.client.capture_gtm_lead(CAPTURE_PAYLOAD, idempotency_key="idem-custom-77")
        )
        self.assertEqual(headers["Idempotency-Key"], "idem-custom-77")

    def test_gtm_mixin_covers_all_18_methods(self) -> None:
        public_methods = [name for name in GtmMixin.__dict__ if not name.startswith("_")]
        self.assertEqual(len(public_methods), 18)
        covered = {row[0] for row in READS} | {row[0] for row in WRITES}
        self.assertEqual(set(public_methods), covered)


if __name__ == "__main__":
    unittest.main()
