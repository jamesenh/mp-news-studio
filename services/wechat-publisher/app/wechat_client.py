"""微信公众号 API 客户端（使用 stable_token）。

能力覆盖：
- POST /cgi-bin/stable_token（稳定版凭据 + 本地 0600 缓存 + 40001/42001 自动刷新）
- POST /cgi-bin/media/uploadimg（正文图片，不占永久素材配额）
- POST /cgi-bin/material/add_material?type=image（封面永久素材）
- POST /cgi-bin/draft/add（新建草稿）
- POST /cgi-bin/draft/get（获取草稿，用于更新前冲突检测）
- POST /cgi-bin/draft/update（更新已有草稿）
- GET  /cgi-bin/draft/count（只读探测草稿接口权限）
- GET  /cgi-bin/material/get_materialcount（只读探测素材接口权限）
- POST /cgi-bin/freepublish/batchget（只读探测发表接口权限）
- POST /cgi-bin/freepublish/submit（提交直接发表，受账号权限控制）
- POST /cgi-bin/freepublish/get（查询直接发表状态）
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any, Dict, Optional

import requests

from .config import AccountConfig, ServiceSettings, get_account, get_settings


API_BASE = "https://api.weixin.qq.com/cgi-bin"
TOKEN_SAFETY_MARGIN_SEC = 300
DEFAULT_TIMEOUT_SEC = 30
TOKEN_EXPIRED_ERRCODES = {40001, 40014, 42001}


class WeChatAPIError(RuntimeError):
    """微信返回明确业务错误（errcode != 0）。"""

    def __init__(self, errcode: int, errmsg: str, endpoint: str, http_status: int = 200):
        self.errcode = errcode
        self.errmsg = errmsg
        self.endpoint = endpoint
        self.http_status = http_status
        super().__init__(f"微信接口错误 [{endpoint}] errcode={errcode}: {errmsg}")


class WeChatAmbiguousTransportError(RuntimeError):
    """写操作发出后发生网络超时或连接中断，远端可能已受理但本地未收到 ID。"""

    def __init__(self, endpoint: str, detail: str):
        self.endpoint = endpoint
        self.detail = detail
        super().__init__(f"微信写操作结果不确定 [{endpoint}]: {detail}")


def _parse_json_utf8(resp: requests.Response) -> Dict[str, Any]:
    """微信部分接口返回 text/plain 且不带 charset，requests 会默认按 ISO-8859-1 解码导致中文乱码。
    统一显式按 UTF-8 解析原始字节。
    """
    return json.loads(resp.content.decode("utf-8"))


class WeChatClient:
    def __init__(self, settings: Optional[ServiceSettings] = None):
        self.settings = settings or get_settings()
        self._token_cache: Dict[str, Dict[str, Any]] = {}

    def _token_cache_path(self, account_key: str) -> Path:
        safe_key = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in account_key)
        return self.settings.data_dir / f".stable_token_{safe_key}.json"

    def _load_cached_token(self, account_key: str) -> Optional[str]:
        now = time.time()
        mem = self._token_cache.get(account_key)
        if mem and mem.get("expires_at", 0) > now + TOKEN_SAFETY_MARGIN_SEC:
            return mem["token"]

        path = self._token_cache_path(account_key)
        if path.exists():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if data.get("token") and data.get("expires_at", 0) > now + TOKEN_SAFETY_MARGIN_SEC:
                    self._token_cache[account_key] = data
                    return data["token"]
            except (OSError, json.JSONDecodeError):
                pass
        return None

    def _save_cached_token(self, account_key: str, token: str, expires_in: int) -> None:
        payload = {
            "token": token,
            "expires_at": time.time() + int(expires_in or 7200),
            "fetched_at": time.time(),
        }
        self._token_cache[account_key] = payload
        path = self._token_cache_path(account_key)
        try:
            fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(payload, f)
        except OSError:
            pass

    def get_stable_token(self, account: AccountConfig, force_refresh: bool = False) -> Dict[str, Any]:
        if not force_refresh:
            cached = self._load_cached_token(account.key)
            if cached:
                return {"access_token": cached, "cached": True}

        url = f"{API_BASE}/stable_token"
        body = {
            "grant_type": "client_credential",
            "appid": account.app_id,
            "secret": account.app_secret,
            "force_refresh": bool(force_refresh),
        }
        resp = requests.post(url, json=body, timeout=15)
        resp.raise_for_status()
        data = _parse_json_utf8(resp)
        if "access_token" not in data:
            raise WeChatAPIError(
                errcode=int(data.get("errcode", -1)),
                errmsg=str(data.get("errmsg", "unknown error")),
                endpoint="stable_token",
                http_status=resp.status_code,
            )
        self._save_cached_token(account.key, data["access_token"], int(data.get("expires_in", 7200)))
        return {
            "access_token": data["access_token"],
            "expires_in": int(data.get("expires_in", 7200)),
            "cached": False,
        }

    def _call_json(
        self,
        account: AccountConfig,
        method: str,
        endpoint: str,
        payload: Optional[Dict[str, Any]] = None,
        mutating: bool = False,
        extra_params: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """带 stable_token 注入及过期自动重试的 JSON 调用。"""
        for attempt in range(2):
            token = self.get_stable_token(account, force_refresh=(attempt > 0))["access_token"]
            params = {"access_token": token}
            if extra_params:
                params.update(extra_params)
            url = f"{API_BASE}/{endpoint}"

            req_kwargs: Dict[str, Any] = {
                "params": params,
                "timeout": DEFAULT_TIMEOUT_SEC,
            }
            if payload is not None:
                req_kwargs["data"] = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                req_kwargs["headers"] = {"Content-Type": "application/json; charset=utf-8"}

            try:
                resp = requests.request(method, url, **req_kwargs)
                resp.raise_for_status()
                data = _parse_json_utf8(resp)
            except (requests.exceptions.Timeout, requests.exceptions.ConnectionError) as exc:
                if mutating:
                    raise WeChatAmbiguousTransportError(endpoint, str(exc)) from exc
                raise

            errcode = int(data.get("errcode", 0) or 0)
            if errcode == 0:
                return data
            if errcode in TOKEN_EXPIRED_ERRCODES and attempt == 0:
                continue
            raise WeChatAPIError(
                errcode=errcode,
                errmsg=str(data.get("errmsg", "unknown error")),
                endpoint=endpoint,
                http_status=resp.status_code,
            )

        raise RuntimeError(f"调用微信接口失败: {endpoint}")

    def _call_upload(
        self,
        account: AccountConfig,
        endpoint: str,
        filename: str,
        content: bytes,
        mime_type: str,
        extra_params: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        for attempt in range(2):
            token = self.get_stable_token(account, force_refresh=(attempt > 0))["access_token"]
            params = {"access_token": token}
            if extra_params:
                params.update(extra_params)
            url = f"{API_BASE}/{endpoint}"
            files = {"media": (filename, content, mime_type)}
            resp = requests.post(url, params=params, files=files, timeout=DEFAULT_TIMEOUT_SEC)
            resp.raise_for_status()
            data = _parse_json_utf8(resp)
            errcode = int(data.get("errcode", 0) or 0)
            if errcode == 0:
                return data
            if errcode in TOKEN_EXPIRED_ERRCODES and attempt == 0:
                continue
            raise WeChatAPIError(
                errcode=errcode,
                errmsg=str(data.get("errmsg", "unknown error")),
                endpoint=endpoint,
                http_status=resp.status_code,
            )
        raise RuntimeError(f"上传微信素材失败: {endpoint}")

    # ---- 图片与素材 ----

    def upload_content_image(
        self,
        account: AccountConfig,
        filename: str,
        content: bytes,
        mime_type: str = "image/png",
    ) -> str:
        data = self._call_upload(account, "media/uploadimg", filename, content, mime_type)
        img_url = str(data.get("url") or "")
        if not img_url:
            raise WeChatAPIError(-1, "uploadimg 未返回 url", "media/uploadimg")
        if img_url.startswith("http://"):
            img_url = "https://" + img_url[len("http://"):]
        return img_url

    def upload_thumb_image(
        self,
        account: AccountConfig,
        filename: str,
        content: bytes,
        mime_type: str = "image/jpeg",
    ) -> Dict[str, str]:
        data = self._call_upload(
            account,
            "material/add_material",
            filename,
            content,
            mime_type,
            extra_params={"type": "image"},
        )
        media_id = str(data.get("media_id") or "")
        if not media_id:
            raise WeChatAPIError(-1, "add_material 未返回 media_id", "material/add_material")
        img_url = str(data.get("url") or "")
        if img_url.startswith("http://"):
            img_url = "https://" + img_url[len("http://"):]
        return {"media_id": media_id, "url": img_url}

    # ---- 草稿箱 ----

    def add_draft(self, account: AccountConfig, article: Dict[str, Any]) -> str:
        data = self._call_json(
            account,
            "POST",
            "draft/add",
            payload={"articles": [article]},
            mutating=True,
        )
        media_id = str(data.get("media_id") or "")
        if not media_id:
            raise WeChatAPIError(-1, "draft/add 未返回 media_id", "draft/add")
        return media_id

    def get_draft(self, account: AccountConfig, media_id: str) -> Dict[str, Any]:
        return self._call_json(
            account,
            "POST",
            "draft/get",
            payload={"media_id": media_id},
            mutating=False,
        )

    def update_draft(
        self,
        account: AccountConfig,
        media_id: str,
        article: Dict[str, Any],
        index: int = 0,
    ) -> Dict[str, Any]:
        return self._call_json(
            account,
            "POST",
            "draft/update",
            payload={
                "media_id": media_id,
                "index": index,
                "articles": article,
            },
            mutating=True,
        )

    # ---- 直接发表（按权限开启） ----

    def submit_freepublish(self, account: AccountConfig, media_id: str) -> Dict[str, Any]:
        return self._call_json(
            account,
            "POST",
            "freepublish/submit",
            payload={"media_id": media_id},
            mutating=True,
        )

    def get_freepublish_status(self, account: AccountConfig, publish_id: str) -> Dict[str, Any]:
        return self._call_json(
            account,
            "POST",
            "freepublish/get",
            payload={"publish_id": publish_id},
            mutating=False,
        )

    # ---- 只读权限探测 ----

    def get_material_count(self, account: AccountConfig) -> Dict[str, Any]:
        return self._call_json(account, "GET", "material/get_materialcount", mutating=False)

    def get_draft_count(self, account: AccountConfig) -> Dict[str, Any]:
        return self._call_json(account, "GET", "draft/count", mutating=False)

    def batchget_freepublish(self, account: AccountConfig, offset: int = 0, count: int = 1) -> Dict[str, Any]:
        return self._call_json(
            account,
            "POST",
            "freepublish/batchget",
            payload={"offset": offset, "count": count, "no_content": 1},
            mutating=False,
        )

    @staticmethod
    def detect_egress_ip() -> Optional[str]:
        for url in ("https://api.ipify.org?format=json", "https://ifconfig.me/ip"):
            try:
                resp = requests.get(url, timeout=8)
                if resp.ok:
                    text = resp.text.strip()
                    if text.startswith("{"):
                        return str(resp.json().get("ip") or "")
                    return text
            except requests.RequestException:
                continue
        return None
