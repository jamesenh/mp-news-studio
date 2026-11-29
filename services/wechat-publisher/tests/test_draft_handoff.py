import unittest
from unittest.mock import Mock, patch

from app.bridge import CloudPublishBridge
import test_service


class DraftHandoffTest(unittest.TestCase):
    def setUp(self):
        fixture = test_service.TestWeChatPublishService()
        fixture.setUp()
        self.addCleanup(fixture.tearDown)
        self.client = fixture.fake
        self.svc = fixture.svc
        with patch("app.bridge.get_settings", return_value=fixture.settings), patch("app.bridge.WeChatPublishService", return_value=self.svc):
            self.bridge = CloudPublishBridge("https://studio.example", "fake-token")
        self.bridge.http = Mock()
        self.current = True
        self.claim = None
        self.report = None
        self.calls = []
        self.bridge.http.post.side_effect = self.post
        self.bridge.http.get.side_effect = self.get
        self.read = Mock(wraps=self.client.get_draft)
        self.client.get_draft = self.read

    @staticmethod
    def response(status, data=None):
        return Mock(status_code=status, json=Mock(return_value=data))

    def post(self, url, *, json, timeout, allow_redirects):
        self.assertFalse(allow_redirects)
        self.calls.append(url)
        if url.endswith("/draft-handoffs/claim"):
            self.assertEqual(json, {"ticket": "fake-ticket"})
            return self.claim
        self.assertRegex(url, r"/api/publisher/operations/wxop_test\d+/report$")
        self.report = json
        return self.response(200, {**json, "id": self.task["operation_id"], "action": self.task["action"], "article_version": self.task["article_version"]})

    def get(self, url, *, timeout, allow_redirects):
        self.assertFalse(allow_redirects)
        self.calls.append(url)
        self.assertRegex(url, r"/api/publisher/draft-handoffs/wxop_test\d+/current$")
        return self.response(204 if self.current else 409)

    def run_task(self, version=1, media_id=None):
        action = "draft_update" if media_id else "draft_add"
        self.task = {
            "operation_id": f"wxop_test{version}", "account_key": "demo", "article_id": "art-1",
            "article_version": version, "action": action, "draft_media_id": media_id, "conflict_resolution": "abort",
            "idempotency_key": f"demo:art-1:v{version}:{action}",
            "article": {"title": f"已保存 v{version}", "formal_html": "<p>正文</p>"},
        }
        self.claim = self.response(200, {"task": self.task})
        return self.bridge.run_handoff("fake-ticket")

    def test_add_readback_report_repeat_and_update_same_media(self):
        saved = self.run_task()
        media = saved["draft_media_id"]
        self.assertTrue(saved["readback_verified"])
        self.assertEqual(saved["status"], "succeeded")
        self.assertEqual(self.read.call_count, 1)
        self.claim = self.response(200, {"operation": saved})
        self.assertTrue(self.bridge.run_handoff("fake-ticket")["idempotent_replay"])
        self.assertEqual(self.client.draft_add_calls, 1)
        updated = self.run_task(2, media)
        self.assertTrue(updated["readback_verified"])
        self.assertEqual(updated["draft_media_id"], media)
        self.assertEqual(updated["article_version"], 2)
        self.assertEqual(self.client.draft_update_calls, 1)
        self.assertEqual(self.read.call_count, 4)
        self.assertEqual(self.client.remote_drafts[media]["news_item"][0]["title"], "已保存 v2")
        self.assertFalse(any("/operations/claim" in url or "freepublish" in url for url in self.calls))

    def test_respects_remote_cover_edit_or_missing_baseline(self):
        self.assertEqual(self.run_task(2, "not-in-local-baseline")["error_code"], "BASELINE_UNAVAILABLE")
        media = self.run_task()["draft_media_id"]
        self.client.remote_drafts[media]["news_item"][0]["thumb_media_id"] = "editor-changed-cover"
        self.assertEqual(self.run_task(3, media)["error_code"], "REMOTE_DRAFT_MODIFIED")
        self.assertEqual(self.client.draft_update_calls, 0)

    def test_stops_stale_version_and_never_claims_queue(self):
        self.claim = self.response(409)
        self.assertEqual(self.bridge.run_handoff("fake-ticket")["status"], "blocked")
        self.assertEqual(len(self.calls), 1)
        self.current = False
        self.assertEqual(self.run_task()["error_code"], "HANDOFF_NOT_CURRENT")
        self.assertEqual(self.client.draft_add_calls, 0)
        self.assertEqual(self.client.draft_update_calls, 0)

    def test_missing_readback_is_not_success(self):
        self.read.side_effect = RuntimeError("untrusted-error with secret")
        result = self.run_task()
        self.assertEqual(result["status"], "needs_reconciliation")
        self.assertEqual(result["error_code"], "READBACK_UNVERIFIED")
        self.assertEqual(result["draft_media_id"], "draft_media_1")
        self.assertFalse(result["readback_verified"])
        self.assertNotIn("secret", str(self.report))

    def test_ambiguous_write_does_not_expose_remote_message(self):
        self.client.fail_draft_add_with_timeout = True
        out = self.run_task()
        self.assertEqual(out["status"], "needs_reconciliation")
        self.assertEqual(out["error_code"], "TRANSPORT_AMBIGUOUS")
        self.assertNotIn("timed out", str(self.report))