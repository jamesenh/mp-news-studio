"""微信发布核心业务编排。

严格落地实现方案第 6 节约定：
- 每次操作绑定账号、稿件版本和动作，单执行者加锁防重；
- 存入草稿箱：正文图 uploadimg 替换地址 -> 封面 add_material -> draft/add -> 持久化 media_id；
- 更新已同步草稿：先 draft/get 比对上次同步内容哈希；若远端有平台侧人工修改，返回 conflict 供编辑决策；
- 直接发表：仅当账号有权限且配置开启时允许；共用同版本已准备的草稿 media_id -> freepublish/submit -> freepublish/get 回查；
- 网络超时不确定结果：写入 needs_reconciliation（结果待核对），不盲目重提。
"""

from __future__ import annotations

import base64
import hashlib
import json
import mimetypes
import os
import socket
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from .config import AccountConfig, ServiceSettings, get_account, get_settings
from .renderer import (
    normalize_for_diff_hash,
    render_blocks_to_wechat_html,
    render_markdown_with_skill,
    replace_asset_placeholders,
)
from .storage import OperationStore
from .wechat_client import WeChatAPIError, WeChatAmbiguousTransportError, WeChatClient


@dataclass
class AssetInput:
    """图片素材输入：支持本地路径、base64 字节或直接传字节。"""

    asset_id: str
    filename: str
    mime_type: Optional[str] = None
    content_bytes: Optional[bytes] = None
    content_base64: Optional[str] = None
    local_path: Optional[str] = None

    def load_bytes(self) -> tuple[bytes, str]:
        if self.content_bytes is not None:
            raw = self.content_bytes
        elif self.content_base64:
            raw = base64.b64decode(self.content_base64)
        elif self.local_path:
            raw = Path(self.local_path).read_bytes()
        else:
            raise ValueError(f"素材 {self.asset_id} 未提供图片内容（content_bytes / content_base64 / local_path）")

        mime = self.mime_type or mimetypes.guess_type(self.filename)[0] or "image/png"
        return raw, mime


@dataclass
class DraftSyncRequest:
    article_id: str
    article_version: int
    title: str
    cover: AssetInput
    account_key: Optional[str] = None
    author: str = ""
    digest: str = ""
    content_source_url: str = ""
    blocks: Optional[List[Dict[str, Any]]] = None
    markdown: Optional[str] = None
    html_content: Optional[str] = None
    body_assets: List[AssetInput] = field(default_factory=list)
    public_sources: Optional[List[Dict[str, str]]] = None
    theme: Optional[str] = None
    idempotency_key: Optional[str] = None
    # 仅 draft_update 使用
    draft_media_id: Optional[str] = None
    conflict_resolution: str = "abort"  # abort | overwrite_remote
    # Used only by the Studio handoff CLI, immediately before a draft write.
    check_current: Optional[Callable[[], bool]] = None


@dataclass
class FreePublishRequest:
    article_id: str
    article_version: int
    account_key: Optional[str] = None
    draft_media_id: Optional[str] = None
    idempotency_key: Optional[str] = None
    # 若该版本尚未同步草稿，可一并传入 DraftSyncRequest 自动先准备草稿
    draft_payload: Optional[DraftSyncRequest] = None


def _hash_payload(data: Dict[str, Any]) -> str:
    encoded = json.dumps(data, sort_keys=True, ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _default_lock_owner() -> str:
    return f"{socket.gethostname()}:{os.getpid()}"


class WeChatPublishService:
    def __init__(
        self,
        *,
        settings: Optional[ServiceSettings] = None,
        client: Optional[WeChatClient] = None,
        store: Optional[OperationStore] = None,
    ):
        self.settings = settings or get_settings()
        self.client = client or WeChatClient(self.settings)
        self.store = store or OperationStore(self.settings.data_dir / "wechat_publisher.db")

    # ---- 账号权限与出口探测 ----

    def probe_account(self, account_key: Optional[str] = None) -> Dict[str, Any]:
        """只读探测目标公众号在当前出口下的凭据、素材、草稿与发表权限。"""
        account = get_account(account_key, self.settings)
        egress_ip = self.client.detect_egress_ip()

        checks: Dict[str, Dict[str, Any]] = {}

        # 1. stable_token
        try:
            tok = self.client.get_stable_token(account, force_refresh=False)
            checks["stable_token"] = {
                "ok": True,
                "cached": tok.get("cached", False),
                "expires_in": tok.get("expires_in"),
            }
        except WeChatAPIError as e:
            checks["stable_token"] = {
                "ok": False,
                "errcode": e.errcode,
                "errmsg": e.errmsg,
                "hint": "请检查微信公众平台 IP 白名单或 AppID/AppSecret" if e.errcode == 40164 else "",
            }
            report = {
                "account": account.public_dict(),
                "egress_ip": egress_ip,
                "checks": checks,
                "allowed_actions": [],
            }
            self.store.save_capabilities(account.key, egress_ip, report)
            return report

        # 2. 永久素材接口
        try:
            mat = self.client.get_material_count(account)
            checks["material"] = {
                "ok": True,
                "image_count": mat.get("image_count"),
                "news_count": mat.get("news_count"),
                "voice_count": mat.get("voice_count"),
                "video_count": mat.get("video_count"),
            }
        except WeChatAPIError as e:
            checks["material"] = {"ok": False, "errcode": e.errcode, "errmsg": e.errmsg}

        # 3. 草稿箱接口
        try:
            dc = self.client.get_draft_count(account)
            checks["draft"] = {"ok": True, "total_count": dc.get("total_count")}
        except WeChatAPIError as e:
            checks["draft"] = {"ok": False, "errcode": e.errcode, "errmsg": e.errmsg}

        # 4. 发表接口（只读列表探测）
        try:
            fp = self.client.batchget_freepublish(account, offset=0, count=1)
            checks["freepublish"] = {
                "ok": True,
                "total_count": fp.get("total_count"),
                "service_enabled": account.allow_free_publish,
            }
        except WeChatAPIError as e:
            checks["freepublish"] = {
                "ok": False,
                "errcode": e.errcode,
                "errmsg": e.errmsg,
                "service_enabled": False,
                "note": "48001 通常表示当前账号主体/认证类型无发表接口权限（个人或未认证账号属正常现象，请在微信后台手动发表）",
            }

        allowed_actions: List[str] = []
        if checks["stable_token"]["ok"] and checks["material"]["ok"] and checks["draft"]["ok"]:
            allowed_actions.extend(["draft_add", "draft_update"])
        if checks["freepublish"]["ok"] and account.allow_free_publish:
            allowed_actions.append("free_publish")

        report = {
            "account": account.public_dict(),
            "egress_ip": egress_ip,
            "checks": checks,
            "allowed_actions": allowed_actions,
            "publish_mode": "direct_and_draft" if "free_publish" in allowed_actions else "draft_only",
        }
        self.store.save_capabilities(account.key, egress_ip, report)
        return report

    # ---- 内部素材上传与正文渲染 ----

    def _upload_body_assets(self, account: AccountConfig, assets: List[AssetInput]) -> Dict[str, str]:
        url_map: Dict[str, str] = {}
        for asset in assets:
            raw, mime = asset.load_bytes()
            sha = hashlib.sha256(raw).hexdigest()
            cached = self.store.get_uploaded_asset(account.key, "content_image", sha)
            if cached and cached.get("wechat_url"):
                url_map[asset.asset_id] = str(cached["wechat_url"])
                continue
            wechat_url = self.client.upload_content_image(account, asset.filename, raw, mime)
            self.store.save_uploaded_asset(
                account_key=account.key,
                purpose="content_image",
                content_sha256=sha,
                wechat_url=wechat_url,
            )
            url_map[asset.asset_id] = wechat_url
        return url_map

    def _upload_cover_asset(self, account: AccountConfig, cover: AssetInput) -> Dict[str, str]:
        raw, mime = cover.load_bytes()
        sha = hashlib.sha256(raw).hexdigest()
        cached = self.store.get_uploaded_asset(account.key, "thumb_image", sha)
        if cached and cached.get("wechat_media_id"):
            return {
                "media_id": str(cached["wechat_media_id"]),
                "url": str(cached.get("wechat_url") or ""),
                "cached": True,
            }
        uploaded = self.client.upload_thumb_image(account, cover.filename, raw, mime)
        self.store.save_uploaded_asset(
            account_key=account.key,
            purpose="thumb_image",
            content_sha256=sha,
            wechat_media_id=uploaded["media_id"],
            wechat_url=uploaded.get("url"),
        )
        return {
            "media_id": uploaded["media_id"],
            "url": uploaded.get("url", ""),
            "cached": False,
        }

    def _prepare_article_payload(
        self, account: AccountConfig, req: DraftSyncRequest
    ) -> tuple[Dict[str, Any], Dict[str, Any]]:
        body_url_map = self._upload_body_assets(account, req.body_assets)
        cover_info = self._upload_cover_asset(account, req.cover)

        if req.html_content:
            html_content = replace_asset_placeholders(req.html_content, body_url_map)
        elif req.blocks is not None:
            html_content = render_blocks_to_wechat_html(
                req.blocks,
                asset_url_map=body_url_map,
                public_sources=req.public_sources,
            )
        elif req.markdown:
            rendered = render_markdown_with_skill(
                req.markdown,
                theme=req.theme or account.theme,
                skill_dir=self.settings.skill_dir,
            )
            if rendered is None:
                paragraphs = [
                    {"type": "paragraph", "text": p.strip()}
                    for p in req.markdown.split("\n\n")
                    if p.strip()
                ]
                rendered = render_blocks_to_wechat_html(
                    paragraphs,
                    asset_url_map=body_url_map,
                    public_sources=req.public_sources,
                )
            html_content = replace_asset_placeholders(rendered, body_url_map)
        else:
            raise ValueError("必须提供 blocks、markdown 或 html_content 之一")

        author = (req.author or account.author or "")[:8]
        digest = (req.digest or "")[:120]
        article_payload: Dict[str, Any] = {
            "title": req.title[:64],
            "author": author,
            "digest": digest,
            "content": html_content,
            "thumb_media_id": cover_info["media_id"],
            "need_open_comment": 0,
            "only_fans_can_comment": 0,
        }
        if req.content_source_url:
            article_payload["content_source_url"] = req.content_source_url

        content_hash = normalize_for_diff_hash(
            article_payload["title"],
            article_payload["digest"],
            article_payload["content"],
        )
        meta = {
            "cover": cover_info,
            "body_images": body_url_map,
            "content_hash": content_hash,
        }
        return article_payload, meta

    def _snapshot_remote_hash(
        self, account: AccountConfig, media_id: str, fallback_hash: str
    ) -> str:
        """写入草稿后立即回读 draft/get，以微信服务端规范化后的文本计算比对基线哈希
        （微信保存草稿时会对引号、部分 HTML 属性做规范化，如 ' -> &#39;）。
        """
        try:
            remote = self.client.get_draft(account, media_id)
            items = remote.get("news_item") or []
            if items:
                item = items[0]
                return normalize_for_diff_hash(
                    str(item.get("title") or ""),
                    str(item.get("digest") or ""),
                    str(item.get("content") or ""),
                )
        except Exception:
            pass
        return fallback_hash

    # ---- 存入微信草稿箱 ----

    @staticmethod
    def _handoff_hash(item: Dict[str, Any]) -> str:
        # Compare editable fields, not platform-generated URLs or update timestamps.
        content = normalize_for_diff_hash(item.get("title") or "", item.get("digest") or "", item.get("content") or "")
        fields = {k: str(item.get(k) or "") for k in (
            "author", "thumb_media_id", "show_cover_pic", "content_source_url", "need_open_comment", "only_fans_can_comment",
        )}
        return "handoff:" + _hash_payload({**fields, "content": content})

    def _handoff_snapshot(self, account: AccountConfig, media_id: str) -> tuple[Dict[str, Any], str]:
        items = self.client.get_draft(account, media_id).get("news_item") or []
        if len(items) != 1 or not items[0].get("title") or not items[0].get("content"):
            raise ValueError("未回读到单篇微信草稿")
        return items[0], self._handoff_hash(items[0])

    def _handoff_stop(self, op: Dict[str, Any], status: str, code: str, message: str, media_id: Optional[str] = None) -> Dict[str, Any]:
        return self.store.update_operation(op["id"], status=status, error_code=code, error_message=message,
                                           draft_media_id=media_id, result={"ui_status": message})

    def _finish_handoff(self, account: AccountConfig, media_id: str, payload: Dict[str, Any]) -> Optional[str]:
        # Do not report success or store a baseline derived only from the outbound request.
        try:
            item, snapshot = self._handoff_snapshot(account, media_id)
            if (item["title"] == payload["title"] and item.get("thumb_media_id") == payload["thumb_media_id"]
                    and "asset://" not in item["content"]):
                return snapshot
            return None
        except Exception:
            return None

    def sync_draft(self, req: DraftSyncRequest) -> Dict[str, Any]:
        account = get_account(req.account_key, self.settings)
        idem_key = req.idempotency_key or f"{account.key}:{req.article_id}:v{req.article_version}:draft_add"
        req_hash = _hash_payload({
            "account": account.key,
            "article_id": req.article_id,
            "version": req.article_version,
            "title": req.title,
            "digest": req.digest,
        })

        op, acquired = self.store.acquire_or_get_operation(
            idempotency_key=idem_key,
            account_key=account.key,
            article_id=req.article_id,
            article_version=req.article_version,
            action="draft_add",
            request_hash=req_hash,
            lock_owner=_default_lock_owner(),
            one_shot=req.check_current is not None,
        )
        if not acquired:
            return {**op, "idempotent_replay": True}

        write_started = False
        try:
            if req.check_current is not None and (op.get("draft_media_id") or self.store.get_draft_binding(account.key, req.article_id)):
                return self._handoff_stop(op, "needs_reconciliation", "LOCAL_DRAFT_EXISTS", "本机已记录草稿，停止新增，请人工核对。", op.get("draft_media_id"))
            # 若已有该次操作的 media_id（例如部分恢复场景），直接完成不重复创建
            if op.get("draft_media_id"):
                done = self.store.update_operation(
                    op["id"],
                    status="succeeded",
                    draft_media_id=op["draft_media_id"],
                    result={"message": "已同步到草稿箱（复用既有草稿 ID）"},
                )
                return {**done, "idempotent_replay": False}

            article_payload, meta = self._prepare_article_payload(account, req)
            if req.check_current is not None and not req.check_current():
                return self._handoff_stop(op, "failed", "HANDOFF_NOT_CURRENT", "任务已过期、版本已变化或无法确认，未写入草稿。")
            write_started = True
            media_id = self.client.add_draft(account, article_payload)
            if req.check_current is not None:
                canonical_hash = self._finish_handoff(account, media_id, article_payload)
                if canonical_hash is None:
                    return self._handoff_stop(op, "needs_reconciliation", "READBACK_UNVERIFIED", "微信已返回草稿 ID，但未能确认回读，请人工核对。", media_id)
            else:
                canonical_hash = self._snapshot_remote_hash(account, media_id, meta["content_hash"])

            self.store.save_draft_binding(
                account_key=account.key,
                article_id=req.article_id,
                draft_media_id=media_id,
                article_version=req.article_version,
                title=article_payload["title"],
                digest=article_payload["digest"],
                content_hash=canonical_hash,
            )
            done = self.store.update_operation(
                op["id"],
                status="succeeded",
                draft_media_id=media_id,
                content_hash=canonical_hash,
                result={
                    "ui_status": "已同步到草稿箱",
                    "media_id": media_id,
                    "cover": meta["cover"],
                    "body_images": meta["body_images"],
                    "title": article_payload["title"],
                    **({"readback_verified": True} if req.check_current is not None else {}),
                },
            )
            return {**done, "idempotent_replay": False}

        except WeChatAmbiguousTransportError as e:
            if req.check_current is not None:
                return self._handoff_stop(op, "needs_reconciliation", "TRANSPORT_AMBIGUOUS", "微信写入结果不确定，请人工核对。")
            return self.store.update_operation(
                op["id"],
                status="needs_reconciliation",
                error_code="TRANSPORT_AMBIGUOUS",
                error_message=str(e),
                result={
                    "ui_status": "结果待核对",
                    "hint": "提交草稿时网络中断，微信端可能已受理。请先核对微信公众号草稿箱记录，再决定是否重试。",
                },
            )
        except WeChatAPIError as e:
            return self.store.update_operation(
                op["id"],
                status="failed",
                error_code=str(e.errcode),
                error_message=e.errmsg,
                result={"endpoint": e.endpoint, "errcode": e.errcode, "errmsg": e.errmsg},
            )
        except Exception as e:
            if req.check_current is not None:
                return self._handoff_stop(op, "needs_reconciliation" if write_started else "failed",
                                          "WRITE_UNCONFIRMED" if write_started else "INTERNAL_ERROR", "草稿同步异常，请人工核对。")
            return self.store.update_operation(
                op["id"],
                status="failed",
                error_code="INTERNAL_ERROR",
                error_message=str(e),
            )

    # ---- 更新已同步草稿（含远端修改冲突检测） ----

    def update_draft(self, req: DraftSyncRequest) -> Dict[str, Any]:
        account = get_account(req.account_key, self.settings)
        binding = self.store.get_draft_binding(account.key, req.article_id)
        target_media_id = req.draft_media_id or (binding["draft_media_id"] if binding else None)
        if not target_media_id:
            raise ValueError(f"稿件 {req.article_id} 尚未同步过草稿，请先执行存入草稿箱")

        idem_key = (
            req.idempotency_key
            or f"{account.key}:{req.article_id}:v{req.article_version}:draft_update:{req.conflict_resolution}"
        )
        req_hash = _hash_payload({
            "account": account.key,
            "article_id": req.article_id,
            "version": req.article_version,
            "draft_media_id": target_media_id,
            "title": req.title,
            "conflict_resolution": req.conflict_resolution,
        })

        op, acquired = self.store.acquire_or_get_operation(
            idempotency_key=idem_key,
            account_key=account.key,
            article_id=req.article_id,
            article_version=req.article_version,
            action="draft_update",
            request_hash=req_hash,
            lock_owner=_default_lock_owner(),
            one_shot=req.check_current is not None,
        )
        if not acquired:
            return {**op, "idempotent_replay": True}

        write_started = False
        try:
            if req.check_current is not None:
                baseline = binding.get("last_synced_content_hash", "") if binding else ""
                if (req.conflict_resolution != "abort" or not binding or binding["draft_media_id"] != target_media_id
                        or not baseline.startswith("handoff:")):
                    return self._handoff_stop(op, "conflict", "BASELINE_UNAVAILABLE", "缺少同一草稿的可靠回读基线，请人工核对；未更新。", target_media_id)
                if self._handoff_snapshot(account, target_media_id)[1] != baseline:
                    return self._handoff_stop(op, "conflict", "REMOTE_DRAFT_MODIFIED", "微信草稿已有人工修改；未更新。", target_media_id)
            # 1. 拉取远端草稿与上次同步基线比对
            remote = self.client.get_draft(account, target_media_id) if req.check_current is None else {}
            news_items = remote.get("news_item") or []
            remote_item = news_items[0] if news_items else {}
            remote_title = str(remote_item.get("title") or "")
            remote_digest = str(remote_item.get("digest") or "")
            remote_content = str(remote_item.get("content") or "")
            remote_hash = normalize_for_diff_hash(remote_title, remote_digest, remote_content)
            if binding and binding["last_synced_content_hash"].startswith("handoff:"):
                remote_hash = self._handoff_hash(remote_item) if len(news_items) == 1 else ""

            if (
                binding
                and binding.get("last_synced_content_hash")
                and remote_hash != binding["last_synced_content_hash"]
                and req.conflict_resolution != "overwrite_remote"
                and req.check_current is None
            ):
                return self.store.update_operation(
                    op["id"],
                    status="conflict",
                    draft_media_id=target_media_id,
                    error_code="REMOTE_DRAFT_MODIFIED",
                    error_message="检测到微信草稿箱远端内容已被修改，请确认是否覆盖远端草稿。",
                    result={
                        "ui_status": "远端草稿有修改冲突",
                        "draft_media_id": target_media_id,
                        "last_synced_title": binding["last_synced_title"],
                        "remote_snapshot": {
                            "title": remote_title,
                            "digest": remote_digest,
                            "content_hash": remote_hash,
                        },
                        "next_action_hint": "如需覆盖远端草稿，请带 conflict_resolution='overwrite_remote' 再次提交。",
                    },
                )

            # 2. 上传新图并更新同一条草稿
            article_payload, meta = self._prepare_article_payload(account, req)
            if req.check_current is not None:
                if self._handoff_snapshot(account, target_media_id)[1] != baseline:
                    return self._handoff_stop(op, "conflict", "REMOTE_DRAFT_MODIFIED", "微信草稿已有人工修改；未更新。", target_media_id)
                if not req.check_current():
                    return self._handoff_stop(op, "failed", "HANDOFF_NOT_CURRENT", "任务已过期、版本已变化或无法确认，未更新草稿。")
            write_started = True
            self.client.update_draft(account, target_media_id, article_payload, index=0)
            if req.check_current is not None:
                canonical_hash = self._finish_handoff(account, target_media_id, article_payload)
                if canonical_hash is None:
                    return self._handoff_stop(op, "needs_reconciliation", "READBACK_UNVERIFIED", "微信已接受更新，但未能确认回读，请人工核对。", target_media_id)
            else:
                canonical_hash = self._snapshot_remote_hash(account, target_media_id, meta["content_hash"])

            self.store.save_draft_binding(
                account_key=account.key,
                article_id=req.article_id,
                draft_media_id=target_media_id,
                article_version=req.article_version,
                title=article_payload["title"],
                digest=article_payload["digest"],
                content_hash=canonical_hash,
            )
            done = self.store.update_operation(
                op["id"],
                status="succeeded",
                draft_media_id=target_media_id,
                content_hash=canonical_hash,
                result={
                    "ui_status": "已更新草稿箱",
                    "media_id": target_media_id,
                    "cover": meta["cover"],
                    "body_images": meta["body_images"],
                    "title": article_payload["title"],
                    **({"readback_verified": True} if req.check_current is not None else {}),
                },
            )
            return {**done, "idempotent_replay": False}

        except WeChatAmbiguousTransportError as e:
            if req.check_current is not None:
                return self._handoff_stop(op, "needs_reconciliation", "TRANSPORT_AMBIGUOUS", "微信写入结果不确定，请人工核对。", target_media_id)
            return self.store.update_operation(
                op["id"],
                status="needs_reconciliation",
                draft_media_id=target_media_id,
                error_code="TRANSPORT_AMBIGUOUS",
                error_message=str(e),
                result={
                    "ui_status": "结果待核对",
                    "draft_media_id": target_media_id,
                    "hint": "更新草稿时网络中断，请调用 draft/get 核对远端草稿内容。",
                },
            )
        except WeChatAPIError as e:
            return self.store.update_operation(
                op["id"],
                status="failed",
                draft_media_id=target_media_id,
                error_code=str(e.errcode),
                error_message=e.errmsg,
                result={"endpoint": e.endpoint, "errcode": e.errcode, "errmsg": e.errmsg},
            )
        except Exception as e:
            if req.check_current is not None:
                return self._handoff_stop(op, "needs_reconciliation" if write_started else "failed",
                                          "WRITE_UNCONFIRMED" if write_started else "INTERNAL_ERROR", "草稿同步异常，请人工核对。", target_media_id)
            return self.store.update_operation(
                op["id"],
                status="failed",
                draft_media_id=target_media_id,
                error_code="INTERNAL_ERROR",
                error_message=str(e),
            )

    # ---- 直接发表（预留：受账号权限与配置控制） ----

    def submit_free_publish(self, req: FreePublishRequest) -> Dict[str, Any]:
        account = get_account(req.account_key, self.settings)
        if not account.allow_free_publish:
            raise PermissionError(
                f"账号 '{account.key}' 未启用站内直接发表（当前策略为仅草稿箱，请在微信公众平台后台手动发表）。"
            )

        idem_key = req.idempotency_key or f"{account.key}:{req.article_id}:v{req.article_version}:free_publish"
        op, acquired = self.store.acquire_or_get_operation(
            idempotency_key=idem_key,
            account_key=account.key,
            article_id=req.article_id,
            article_version=req.article_version,
            action="free_publish",
            request_hash=_hash_payload({
                "account": account.key,
                "article_id": req.article_id,
                "version": req.article_version,
                "draft_media_id": req.draft_media_id,
            }),
            lock_owner=_default_lock_owner(),
        )
        if not acquired:
            return {**op, "idempotent_replay": True}

        try:
            draft_media_id = (
                req.draft_media_id
                or op.get("draft_media_id")
                or self.store.find_prepared_draft_for_version(account.key, req.article_id, req.article_version)
            )
            if not draft_media_id:
                if req.draft_payload is None:
                    raise ValueError("未找到该版本对应的已同步草稿 media_id，且未提供 draft_payload")
                draft_res = self.sync_draft(req.draft_payload)
                if draft_res["status"] != "succeeded" or not draft_res.get("draft_media_id"):
                    return self.store.update_operation(
                        op["id"],
                        status="failed",
                        error_code=draft_res.get("error_code") or "DRAFT_PREPARE_FAILED",
                        error_message=draft_res.get("error_message") or "准备草稿失败",
                        result={"draft_operation": draft_res},
                    )
                draft_media_id = str(draft_res["draft_media_id"])

            res = self.client.submit_freepublish(account, draft_media_id)
            publish_id = str(res.get("publish_id") or "")
            return self.store.update_operation(
                op["id"],
                status="processing",
                draft_media_id=draft_media_id,
                publish_id=publish_id,
                result={
                    "ui_status": "微信处理中",
                    "draft_media_id": draft_media_id,
                    "publish_id": publish_id,
                    "msg_data_id": res.get("msg_data_id"),
                },
            )
        except WeChatAmbiguousTransportError as e:
            return self.store.update_operation(
                op["id"],
                status="needs_reconciliation",
                error_code="TRANSPORT_AMBIGUOUS",
                error_message=str(e),
                result={"ui_status": "结果待核对"},
            )
        except WeChatAPIError as e:
            return self.store.update_operation(
                op["id"],
                status="failed",
                error_code=str(e.errcode),
                error_message=e.errmsg,
            )

    def poll_free_publish(self, operation_id: str) -> Dict[str, Any]:
        op = self.store.get_operation(operation_id)
        if not op:
            raise KeyError(f"未找到操作记录: {operation_id}")
        if not op.get("publish_id"):
            return op

        account = get_account(op["account_key"], self.settings)
        res = self.client.get_freepublish_status(account, str(op["publish_id"]))
        publish_status = int(res.get("publish_status", -1))

        # 微信 publish_status: 0=成功, 1=发布中, 2=原创失败, 3=常规失败, 4=平台审核不通过, 5=成功后删除, 6=成功后系统封禁
        if publish_status == 0:
            items = (res.get("article_detail") or {}).get("item") or []
            article_url = str(items[0].get("article_url") or "") if items else ""
            return self.store.update_operation(
                op["id"],
                status="succeeded",
                article_url=article_url,
                result={"ui_status": "发表成功", "article_url": article_url, "raw": res},
            )
        if publish_status == 1:
            return self.store.update_operation(
                op["id"],
                status="processing",
                result={"ui_status": "微信处理中", "raw": res},
            )
        return self.store.update_operation(
            op["id"],
            status="failed",
            error_code=f"PUBLISH_STATUS_{publish_status}",
            error_message=f"微信发表未通过或失败（publish_status={publish_status}）",
            result={"ui_status": "发表失败", "raw": res},
        )
