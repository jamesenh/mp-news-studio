"""独立微信发布服务 HTTP API（FastAPI）。"""

from __future__ import annotations

import hmac
from typing import Any, Dict, List, Optional

from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

from .config import ConfigError, get_settings, list_public_accounts
from .service import AssetInput, DraftSyncRequest, FreePublishRequest, WeChatPublishService


settings = get_settings()
service = WeChatPublishService(settings=settings)

app = FastAPI(
    title="新闻公众号发布站 · 微信发布服务",
    version="0.1.0",
    description="运行在已加微信白名单出口的最小发布服务：stable_token、草稿同步/更新、幂等锁与权限探测。",
)


def verify_auth(authorization: Optional[str] = Header(default=None)) -> None:
    expected = settings.auth_token
    if not expected:
        return
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing Bearer token")
    provided = authorization[len("Bearer "):].strip()
    if not hmac.compare_digest(provided, expected):
        raise HTTPException(status_code=403, detail="Invalid Bearer token")


class AssetPayload(BaseModel):
    asset_id: str
    filename: str
    mime_type: Optional[str] = None
    content_base64: Optional[str] = None
    local_path: Optional[str] = None

    def to_input(self) -> AssetInput:
        return AssetInput(
            asset_id=self.asset_id,
            filename=self.filename,
            mime_type=self.mime_type,
            content_base64=self.content_base64,
            local_path=self.local_path,
        )


class DraftRequestBody(BaseModel):
    account_key: Optional[str] = None
    article_id: str
    article_version: int = Field(ge=1)
    title: str = Field(min_length=1, max_length=64)
    author: str = ""
    digest: str = ""
    content_source_url: str = ""
    blocks: Optional[List[Dict[str, Any]]] = None
    markdown: Optional[str] = None
    html_content: Optional[str] = None
    cover: AssetPayload
    body_assets: List[AssetPayload] = Field(default_factory=list)
    public_sources: Optional[List[Dict[str, str]]] = None
    theme: Optional[str] = None
    idempotency_key: Optional[str] = None
    draft_media_id: Optional[str] = None
    conflict_resolution: str = "abort"

    def to_request(self) -> DraftSyncRequest:
        return DraftSyncRequest(
            account_key=self.account_key,
            article_id=self.article_id,
            article_version=self.article_version,
            title=self.title,
            author=self.author,
            digest=self.digest,
            content_source_url=self.content_source_url,
            blocks=self.blocks,
            markdown=self.markdown,
            html_content=self.html_content,
            cover=self.cover.to_input(),
            body_assets=[a.to_input() for a in self.body_assets],
            public_sources=self.public_sources,
            theme=self.theme,
            idempotency_key=self.idempotency_key,
            draft_media_id=self.draft_media_id,
            conflict_resolution=self.conflict_resolution,
        )


class FreePublishBody(BaseModel):
    account_key: Optional[str] = None
    article_id: str
    article_version: int = Field(ge=1)
    draft_media_id: Optional[str] = None
    idempotency_key: Optional[str] = None
    draft_payload: Optional[DraftRequestBody] = None


@app.get("/health")
def health() -> Dict[str, Any]:
    return {"ok": True, "service": "wechat-publisher", "version": "0.1.0"}


@app.get("/api/accounts", dependencies=[Depends(verify_auth)])
def get_accounts() -> Dict[str, Any]:
    try:
        accounts = list_public_accounts(settings)
        for acc in accounts:
            acc["capabilities"] = service.store.get_capabilities(acc["key"])
        return {"accounts": accounts}
    except ConfigError as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/accounts/{account_key}/probe", dependencies=[Depends(verify_auth)])
def probe_account(account_key: str) -> Dict[str, Any]:
    try:
        return service.probe_account(account_key)
    except ConfigError as e:
        raise HTTPException(status_code=404, detail=str(e))


@app.post("/api/operations/draft-add", dependencies=[Depends(verify_auth)])
def op_draft_add(body: DraftRequestBody) -> Dict[str, Any]:
    try:
        return service.sync_draft(body.to_request())
    except (ConfigError, ValueError) as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/operations/draft-update", dependencies=[Depends(verify_auth)])
def op_draft_update(body: DraftRequestBody) -> Dict[str, Any]:
    try:
        return service.update_draft(body.to_request())
    except (ConfigError, ValueError) as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/operations/free-publish", dependencies=[Depends(verify_auth)])
def op_free_publish(body: FreePublishBody) -> Dict[str, Any]:
    try:
        req = FreePublishRequest(
            account_key=body.account_key,
            article_id=body.article_id,
            article_version=body.article_version,
            draft_media_id=body.draft_media_id,
            idempotency_key=body.idempotency_key,
            draft_payload=body.draft_payload.to_request() if body.draft_payload else None,
        )
        return service.submit_free_publish(req)
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e))
    except (ConfigError, ValueError) as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.get("/api/operations", dependencies=[Depends(verify_auth)])
def list_ops(limit: int = 30) -> Dict[str, Any]:
    return {"operations": service.store.list_operations(limit=min(max(limit, 1), 100))}


@app.get("/api/operations/{operation_id}", dependencies=[Depends(verify_auth)])
def get_op(operation_id: str) -> Dict[str, Any]:
    op = service.store.get_operation(operation_id)
    if not op:
        raise HTTPException(status_code=404, detail="Operation not found")
    return op


@app.post("/api/operations/{operation_id}/poll", dependencies=[Depends(verify_auth)])
def poll_op(operation_id: str) -> Dict[str, Any]:
    try:
        return service.poll_free_publish(operation_id)
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e))
