"""阶段 4 云端发布桥接执行器（运行在已加微信白名单的本地/固定 IP 主机）。

工作流：
1. 使用独立 PUBLISHER_API_TOKEN 轮询 <MP_STUDIO_URL>/api/publisher/operations/claim；
2. 无待发布操作时收到 204，静默等待；
3. 领取操作后，仅下载该操作关联的 R2 私有图片（封面 + 正文图）；若图片为 SVG 占位图，自动栅格化为微信支持的 PNG/JPEG；
4. 调用本地 WeChatPublishService.sync_draft / update_draft 执行真实微信 API 同步；
5. 将状态（succeeded / conflict / needs_reconciliation / failed）、draft_media_id 与错误信息回写给云端。
"""

from __future__ import annotations

import io
import json
import socket
import time
from typing import Any, Dict, List, Optional
from urllib.parse import urlsplit

import requests
from PIL import Image, ImageDraw

from .config import get_settings
from .service import AssetInput, DraftSyncRequest, WeChatPublishService


def _rasterize_fallback_image(title: str, purpose: str) -> tuple[bytes, str, str]:
    """将 SVG 占位图或缺失封面转为微信接受的 PNG/JPEG 栅格图。"""
    w, h = (900, 383) if purpose == "cover" else (800, 450)
    bg = (239, 246, 255) if purpose == "cover" else (248, 250, 252)
    accent = (30, 64, 175) if purpose == "cover" else (15, 118, 110)

    img = Image.new("RGB", (w, h), bg)
    draw = ImageDraw.Draw(img)
    draw.rectangle([20, 20, w - 20, h - 20], fill=(255, 255, 255), outline=accent, width=4)
    draw.rectangle([42, 42, 260, 82], fill=accent)
    draw.text((58, 55), "MP STUDIO COVER" if purpose == "cover" else "INLINE FIGURE", fill=(255, 255, 255))
    # ASCII safe subtitle for default bitmap font
    safe_title = "".join(ch if 32 <= ord(ch) < 127 else " " for ch in title).strip() or "AI News Studio"
    draw.text((42, 130), safe_title[:48], fill=(15, 23, 42))
    draw.text((42, h - 62), "MP News Studio | WeChat Draft Sync", fill=(100, 116, 139))

    buf = io.BytesIO()
    if purpose == "cover":
        img.save(buf, format="JPEG", quality=90)
        return buf.getvalue(), "image/jpeg", "cover.jpg"
    img.save(buf, format="PNG")
    return buf.getvalue(), "image/png", "figure.png"


class CloudPublishBridge:
    def __init__(self, studio_url: str, publisher_token: str, publisher_id: Optional[str] = None, *, require_existing_store: bool = False):
        self.studio_url = studio_url.rstrip("/")
        self.publisher_token = publisher_token
        self.publisher_id = publisher_id or f"publisher-{socket.gethostname()}"
        self.settings = get_settings()
        if require_existing_store and not (self.settings.data_dir / "wechat_publisher.db").is_file():
            raise FileNotFoundError("Existing publisher database is required")
        self.service = WeChatPublishService(settings=self.settings)
        self.http = requests.Session()
        self.http.headers.update({"Authorization": f"Bearer {publisher_token}"})

    def _download_asset(self, asset_id: str, purpose: str, title_hint: str) -> AssetInput:
        if not asset_id or not all(c.isascii() and (c.isalnum() or c in "_-") for c in asset_id):
            raise ValueError("Invalid asset ID")
        resp = self.http.get(f"{self.studio_url}/api/publisher/assets/{asset_id}", timeout=30, allow_redirects=False)
        if resp.status_code != 200:
            raise ValueError("Asset download failed")
        mime = (resp.headers.get("Content-Type") or "image/png").split(";")[0].strip().lower()
        raw = resp.content

        if mime == "image/svg+xml" or raw.lstrip().startswith(b"<svg") or raw.lstrip().startswith(b"<?xml"):
            raw, mime, fname = _rasterize_fallback_image(title_hint, purpose)
            return AssetInput(asset_id=asset_id, filename=f"{asset_id}-{fname}", mime_type=mime, content_bytes=raw)

        ext = "jpg" if "jpeg" in mime else "webp" if "webp" in mime else "png"
        return AssetInput(asset_id=asset_id, filename=f"{asset_id}.{ext}", mime_type=mime, content_bytes=raw)

    def run_once(self) -> Optional[Dict[str, Any]]:
        claim_resp = self.http.post(
            f"{self.studio_url}/api/publisher/operations/claim",
            json={"publisher_id": self.publisher_id},
            timeout=20,
        )
        if claim_resp.status_code == 204:
            return None
        claim_resp.raise_for_status()
        task = claim_resp.json()
        return self._execute(task)

    def run_handoff(self, ticket: str) -> Dict[str, Any]:
        url = urlsplit(self.studio_url)
        if url.scheme != "https" or not url.hostname or url.username or url.password or url.path or url.query or url.fragment:
            return {"status": "blocked", "error_code": "INVALID_APPROVED_STUDIO_URL"}
        response = self.http.post(f"{self.studio_url}/api/publisher/draft-handoffs/claim",
                                  json={"ticket": ticket}, timeout=20, allow_redirects=False)
        if response.status_code != 200:
            return {"status": "blocked", "error_code": {
                400: "INVALID_OR_EXPIRED_HANDOFF", 401: "PUBLISHER_UNAUTHORIZED", 403: "PUBLISHER_UNAUTHORIZED",
                404: "HANDOFF_API_UNAVAILABLE", 409: "VERSION_CHANGED_OR_DRAFT_BUSY",
            }.get(response.status_code, "CLAIM_UNCONFIRMED")}
        claimed = response.json()
        if claimed.get("operation"):
            previous = claimed["operation"]
            return {**previous, "readback_verified": bool(previous.get("readback_verified")), "idempotent_replay": True}
        reported = self._execute(claimed["task"], handoff=True)["reported"]
        return {"operation_id": reported["id"], **{key: reported.get(key) for key in (
            "article_version", "action", "status", "draft_media_id", "error_code",
        )}, "readback_verified": (reported.get("result") or {}).get("readback_verified", False)}

    def _execute(self, task: Dict[str, Any], *, handoff: bool = False) -> Dict[str, Any]:
        op_id = task["operation_id"]
        art = task["article"]
        title = art.get("title") or "未命名稿件"

        started_service = False
        try:
            if handoff and (task["action"] not in {"draft_add", "draft_update"}
                            or task.get("conflict_resolution") != "abort"
                            or bool(task.get("draft_media_id")) != (task["action"] == "draft_update")):
                raise ValueError("Invalid draft handoff action")
            cover_asset_id = art.get("cover_asset_id")
            if cover_asset_id:
                cover = self._download_asset(cover_asset_id, "cover", title)
            else:
                raw, mime, fname = _rasterize_fallback_image(title, "cover")
                cover = AssetInput(asset_id="auto-cover", filename=fname, mime_type=mime, content_bytes=raw)

            body_assets: List[AssetInput] = []
            seen_ids = set()
            for blk in art.get("blocks") or []:
                if blk.get("type") == "image" and blk.get("asset_id") and blk["asset_id"] not in seen_ids:
                    aid = blk["asset_id"]
                    seen_ids.add(aid)
                    body_assets.append(self._download_asset(aid, "body", blk.get("caption") or title))

            req = DraftSyncRequest(
                account_key=task.get("account_key"),
                article_id=task["article_id"],
                article_version=int(task["article_version"]),
                title=title,
                digest=art.get("digest") or "",
                cover=cover,
                html_content=art.get("formal_html"),
                blocks=None if art.get("formal_html") else art.get("blocks"),
                body_assets=body_assets,
                public_sources=art.get("public_sources"),
                idempotency_key=task.get("idempotency_key"),
                draft_media_id=task.get("draft_media_id"),
                conflict_resolution=task.get("conflict_resolution") or "abort",
                check_current=(lambda: self._handoff_current(op_id)) if handoff else None,
            )

            started_service = True
            if task["action"] == "draft_update":
                local_res = self.service.update_draft(req)
            else:
                local_res = self.service.sync_draft(req)

            report_payload = {
                "status": local_res["status"],
                "draft_media_id": local_res.get("draft_media_id"),
                "publish_id": local_res.get("publish_id"),
                "article_url": local_res.get("article_url"),
                "error_code": local_res.get("error_code"),
                "error_message": local_res.get("error_message"),
                "result": local_res.get("result"),
            }
            if handoff:
                status = local_res["status"]
                if status not in {"succeeded", "failed", "conflict", "needs_reconciliation"} or (
                    status == "succeeded" and not (local_res.get("result") or {}).get("readback_verified")
                ):
                    status = "needs_reconciliation"
                code = local_res.get("error_code")
                report_payload = {
                    "status": status,
                    "draft_media_id": local_res.get("draft_media_id"),
                    "error_code": code if isinstance(code, str) and code.isascii() and code.replace("_", "").isalnum() and len(code) <= 64 else None,
                    "result": {
                        "readback_verified": status == "succeeded",
                        "ui_status": {"succeeded": "微信草稿已回读确认", "failed": "草稿同步失败", "conflict": "草稿冲突，未更新", "needs_reconciliation": "结果待人工核对"}[status],
                    },
                }
        except Exception as exc:
            report_payload = {"status": "needs_reconciliation" if started_service else "failed",
                              "error_code": "BRIDGE_ERROR"} if handoff else {
                "status": "failed",
                "error_code": "BRIDGE_ERROR",
                "error_message": str(exc),
                "result": {"ui_status": "发布桥接异常", "detail": str(exc)},
            }

        rep_resp = self.http.post(
            f"{self.studio_url}/api/publisher/operations/{op_id}/report",
            json=report_payload,
            timeout=20,
            allow_redirects=False,
        )
        if rep_resp.status_code != 200:
            raise RuntimeError("Studio report not confirmed")
        return {
            "operation_id": op_id,
            "action": task["action"],
            "reported": rep_resp.json(),
        }

    def _handoff_current(self, operation_id: str) -> bool:
        try:
            res = self.http.get(f"{self.studio_url}/api/publisher/draft-handoffs/{operation_id}/current",
                                timeout=10, allow_redirects=False)
            return res.status_code == 204
        except requests.RequestException:
            return False

    def run_loop(self, interval_sec: int = 5) -> None:
        while True:
            res = self.run_once()
            if res is not None:
                print(json.dumps(res, ensure_ascii=False, indent=2), flush=True)
            else:
                time.sleep(max(1, interval_sec))
