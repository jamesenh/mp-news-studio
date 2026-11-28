"""微信发布服务单元测试（基于 stdlib unittest，无额外测试依赖）。

覆盖：
- 存入草稿箱幂等回放与素材 SHA-256 去重
- 更新草稿前远端修改冲突检测与确认覆盖
- 网络超时结果不确定 -> needs_reconciliation（结果待核对）
- 账号权限探测与站内直接发表门控
- FastAPI 鉴权中间件校验
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict

from fastapi import HTTPException

SERVICE_ROOT = Path(__file__).resolve().parent.parent
if str(SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVICE_ROOT))

from app.config import AccountConfig, ServiceSettings
from app.server import verify_auth
from app.service import AssetInput, DraftSyncRequest, FreePublishRequest, WeChatPublishService
from app.storage import OperationStore
from app.wechat_client import WeChatAPIError, WeChatAmbiguousTransportError


class FakeWeChatClient:
    def __init__(self) -> None:
        self.draft_add_calls = 0
        self.draft_update_calls = 0
        self.upload_img_calls = 0
        self.upload_thumb_calls = 0
        self.remote_drafts: Dict[str, Dict[str, Any]] = {}
        self.fail_draft_add_with_timeout = False
        self.freepublish_allowed = False

    def detect_egress_ip(self) -> str:
        return "203.0.113.10"

    def get_stable_token(self, account: AccountConfig, force_refresh: bool = False) -> Dict[str, Any]:
        return {"access_token": "fake_token", "expires_in": 7200, "cached": False}

    def get_material_count(self, account: AccountConfig) -> Dict[str, Any]:
        return {"image_count": 3, "news_count": 0, "voice_count": 0, "video_count": 0}

    def get_draft_count(self, account: AccountConfig) -> Dict[str, Any]:
        return {"total_count": len(self.remote_drafts)}

    def batchget_freepublish(self, account: AccountConfig, offset: int = 0, count: int = 1) -> Dict[str, Any]:
        if not self.freepublish_allowed:
            raise WeChatAPIError(48001, "api unauthorized", "freepublish/batchget")
        return {"total_count": 0, "item": []}

    def upload_content_image(
        self, account: AccountConfig, filename: str, content: bytes, mime_type: str = "image/png"
    ) -> str:
        self.upload_img_calls += 1
        return f"https://mmbiz.qpic.cn/fake/{self.upload_img_calls}.png"

    def upload_thumb_image(
        self, account: AccountConfig, filename: str, content: bytes, mime_type: str = "image/jpeg"
    ) -> Dict[str, str]:
        self.upload_thumb_calls += 1
        return {
            "media_id": f"thumb_{self.upload_thumb_calls}",
            "url": f"https://mmbiz.qpic.cn/thumb/{self.upload_thumb_calls}.jpg",
        }

    def add_draft(self, account: AccountConfig, article: Dict[str, Any]) -> str:
        self.draft_add_calls += 1
        if self.fail_draft_add_with_timeout:
            raise WeChatAmbiguousTransportError("draft/add", "read timed out")
        mid = f"draft_media_{self.draft_add_calls}"
        # 模拟微信服务端把单引号规范化为 &#39;
        stored = dict(article)
        stored["content"] = str(stored.get("content") or "").replace("'", "&#39;")
        self.remote_drafts[mid] = {"news_item": [stored]}
        return mid

    def get_draft(self, account: AccountConfig, media_id: str) -> Dict[str, Any]:
        return self.remote_drafts[media_id]

    def update_draft(
        self, account: AccountConfig, media_id: str, article: Dict[str, Any], index: int = 0
    ) -> Dict[str, Any]:
        self.draft_update_calls += 1
        self.remote_drafts[media_id] = {"news_item": [dict(article)]}
        return {"errcode": 0, "errmsg": "ok"}


def _make_req(article_id: str = "art-1", version: int = 1, title: str = "标题一") -> DraftSyncRequest:
    return DraftSyncRequest(
        account_key="demo",
        article_id=article_id,
        article_version=version,
        title=title,
        digest="摘要内容",
        cover=AssetInput(
            asset_id="c1", filename="c.jpg", mime_type="image/jpeg", content_bytes=b"cover-bytes"
        ),
        body_assets=[
            AssetInput(
                asset_id="b1", filename="b.png", mime_type="image/png", content_bytes=b"body-bytes"
            )
        ],
        blocks=[
            {"type": "paragraph", "text": "第一段内容"},
            {"type": "image", "asset_id": "b1", "caption": "图注"},
        ],
    )


class TestWeChatPublishService(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        tmp_path = Path(self._tmp.name)
        yaml_path = tmp_path / "accounts.yaml"
        yaml_path.write_text(
            """
default: demo
accounts:
  demo:
    name: 测试号
    app_id: wx1234567890
    app_secret: secret_value_not_exposed
    author: 测试编辑
    allow_free_publish: false
""",
            encoding="utf-8",
        )
        self.settings = ServiceSettings(
            host="127.0.0.1",
            port=8788,
            auth_token="test-token",
            data_dir=tmp_path / "data",
            default_account="demo",
            allow_free_publish_default=False,
            skill_dir=None,
            accounts_yaml=yaml_path,
        )
        self.settings.data_dir.mkdir(parents=True, exist_ok=True)
        self.fake = FakeWeChatClient()
        self.store = OperationStore(self.settings.data_dir / "test.db")
        self.svc = WeChatPublishService(
            settings=self.settings, client=self.fake, store=self.store
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_sync_draft_idempotency_and_asset_dedup(self) -> None:
        req = _make_req()
        r1 = self.svc.sync_draft(req)
        self.assertEqual(r1["status"], "succeeded")
        self.assertEqual(r1["draft_media_id"], "draft_media_1")
        self.assertFalse(r1["idempotent_replay"])
        self.assertEqual(self.fake.draft_add_calls, 1)
        self.assertEqual(self.fake.upload_img_calls, 1)
        self.assertEqual(self.fake.upload_thumb_calls, 1)

        # 重复提交相同版本 -> 幂等回放，不再重复调微信接口
        r2 = self.svc.sync_draft(req)
        self.assertTrue(r2["idempotent_replay"])
        self.assertEqual(r2["id"], r1["id"])
        self.assertEqual(r2["draft_media_id"], "draft_media_1")
        self.assertEqual(self.fake.draft_add_calls, 1)

    def test_update_draft_detects_remote_conflict(self) -> None:
        r1 = self.svc.sync_draft(_make_req(version=1, title="初版标题"))
        media_id = r1["draft_media_id"]

        # 模拟编辑在微信后台手动改过草稿
        self.fake.remote_drafts[media_id]["news_item"][0]["title"] = "微信后台手动修改过的标题"

        req_v2 = _make_req(version=2, title="站内新版标题")
        conflict_res = self.svc.update_draft(req_v2)
        self.assertEqual(conflict_res["status"], "conflict")
        self.assertEqual(conflict_res["error_code"], "REMOTE_DRAFT_MODIFIED")
        self.assertEqual(self.fake.draft_update_calls, 0)

        # 确认覆盖远端后，更新同一条草稿，并复用已上传图片
        req_v2.conflict_resolution = "overwrite_remote"
        ok_res = self.svc.update_draft(req_v2)
        self.assertEqual(ok_res["status"], "succeeded")
        self.assertEqual(ok_res["draft_media_id"], media_id)
        self.assertEqual(self.fake.draft_update_calls, 1)
        self.assertEqual(self.fake.upload_img_calls, 1)
        self.assertEqual(self.fake.upload_thumb_calls, 1)

    def test_ambiguous_timeout_marks_needs_reconciliation(self) -> None:
        self.fake.fail_draft_add_with_timeout = True
        res = self.svc.sync_draft(_make_req(article_id="art-timeout", version=1))
        self.assertEqual(res["status"], "needs_reconciliation")
        self.assertEqual(res["error_code"], "TRANSPORT_AMBIGUOUS")

        # 再次提交相同幂等键不应盲目重提
        res2 = self.svc.sync_draft(_make_req(article_id="art-timeout", version=1))
        self.assertTrue(res2["idempotent_replay"])
        self.assertEqual(res2["status"], "needs_reconciliation")
        self.assertEqual(self.fake.draft_add_calls, 1)

    def test_probe_and_free_publish_permission_gate(self) -> None:
        probe = self.svc.probe_account("demo")
        self.assertEqual(probe["allowed_actions"], ["draft_add", "draft_update"])
        self.assertEqual(probe["publish_mode"], "draft_only")

        with self.assertRaises(PermissionError):
            self.svc.submit_free_publish(
                FreePublishRequest(account_key="demo", article_id="art-1", article_version=1)
            )

    def test_auth_dependency(self) -> None:
        import app.server as srv

        orig = srv.settings
        try:
            srv.settings = self.settings
            with self.assertRaises(HTTPException) as ctx1:
                verify_auth(None)
            self.assertEqual(ctx1.exception.status_code, 401)

            with self.assertRaises(HTTPException) as ctx2:
                verify_auth("Bearer wrong-token")
            self.assertEqual(ctx2.exception.status_code, 403)

            # 正确 token 放行
            verify_auth("Bearer test-token")
        finally:
            srv.settings = orig

    def test_update_draft_no_false_conflict_after_wechat_html_normalization(self) -> None:
        r1 = self.svc.sync_draft(_make_req(article_id="art-norm", version=1, title="规范化测试"))
        media_id = r1["draft_media_id"]
        # 未在微信端人工修改时，直接更新 v2 不应误报冲突
        r2 = self.svc.update_draft(_make_req(article_id="art-norm", version=2, title="规范化测试 v2"))
        self.assertEqual(r2["status"], "succeeded")
        self.assertEqual(r2["draft_media_id"], media_id)
        self.assertEqual(self.fake.draft_update_calls, 1)

    def test_parse_json_utf8_handles_text_plain_without_charset(self) -> None:
        import requests
        from app.wechat_client import _parse_json_utf8

        resp = requests.Response()
        resp.status_code = 200
        resp.headers["Content-Type"] = "text/plain"
        resp._content = '{"title":"阶段1验收测试"}'.encode("utf-8")
        # requests 对无 charset 的 text/plain 默认 encoding=ISO-8859-1
        parsed = _parse_json_utf8(resp)
        self.assertEqual(parsed["title"], "阶段1验收测试")


if __name__ == "__main__":
    unittest.main()
