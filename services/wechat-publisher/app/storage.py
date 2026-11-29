"""SQLite 持久化存储：微信操作幂等锁、草稿绑定、素材上传去重与权限探测记录。"""

from __future__ import annotations

import json
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def utc_after_seconds_iso(seconds: int) -> str:
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).strftime("%Y-%m-%dT%H:%M:%SZ")


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS wechat_operations (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    account_key TEXT NOT NULL,
    article_id TEXT NOT NULL,
    article_version INTEGER NOT NULL,
    action TEXT NOT NULL,
    status TEXT NOT NULL,
    lock_owner TEXT,
    lock_expires_at TEXT,
    draft_media_id TEXT,
    publish_id TEXT,
    article_url TEXT,
    request_hash TEXT,
    content_hash TEXT,
    error_code TEXT,
    error_message TEXT,
    result_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ops_article
    ON wechat_operations (account_key, article_id, article_version, action);

CREATE TABLE IF NOT EXISTS article_draft_bindings (
    account_key TEXT NOT NULL,
    article_id TEXT NOT NULL,
    draft_media_id TEXT NOT NULL,
    last_synced_version INTEGER NOT NULL,
    last_synced_title TEXT NOT NULL,
    last_synced_digest TEXT NOT NULL,
    last_synced_content_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account_key, article_id)
);

CREATE TABLE IF NOT EXISTS asset_uploads (
    account_key TEXT NOT NULL,
    purpose TEXT NOT NULL,
    content_sha256 TEXT NOT NULL,
    wechat_url TEXT,
    wechat_media_id TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (account_key, purpose, content_sha256)
);

CREATE TABLE IF NOT EXISTS account_capabilities (
    account_key TEXT PRIMARY KEY,
    egress_ip TEXT,
    report_json TEXT NOT NULL,
    probed_at TEXT NOT NULL
);
"""


class OperationStore:
    def __init__(self, db_path: Path):
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with self._conn() as conn:
            conn.executescript(SCHEMA_SQL)

    @contextmanager
    def _conn(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=15, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA busy_timeout=10000;")
        try:
            yield conn
        finally:
            conn.close()

    @staticmethod
    def _row_to_dict(row: Optional[sqlite3.Row]) -> Optional[Dict[str, Any]]:
        if row is None:
            return None
        d = dict(row)
        if d.get("result_json"):
            try:
                d["result"] = json.loads(d["result_json"])
            except json.JSONDecodeError:
                d["result"] = None
        else:
            d["result"] = None
        return d

    # ---- 操作幂等锁 ----

    def acquire_or_get_operation(
        self,
        *,
        idempotency_key: str,
        account_key: str,
        article_id: str,
        article_version: int,
        action: str,
        request_hash: str,
        lock_owner: str,
        lock_ttl_seconds: int = 120,
        one_shot: bool = False,
    ) -> Tuple[Dict[str, Any], bool]:
        """原子获取或创建操作记录。

        返回 (operation_dict, acquired_execution_lock)：
        - 若操作已存在且处于 succeeded / processing / needs_reconciliation / running(租约未过期)：
          不重复执行，返回 (existing, False)。
        - 若操作不存在，或之前处于 failed / conflict / running(租约已过期)：
          获取单执行者锁并置为 running，返回 (op, True)。
        """
        now = utc_now_iso()
        lock_expires = utc_after_seconds_iso(lock_ttl_seconds)

        with self._conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                row = conn.execute(
                    "SELECT * FROM wechat_operations WHERE idempotency_key = ?",
                    (idempotency_key,),
                ).fetchone()

                if row is not None:
                    existing = self._row_to_dict(row)
                    assert existing is not None
                    status = existing["status"]
                    lease_active = (
                        status == "running"
                        and existing.get("lock_expires_at")
                        and existing["lock_expires_at"] > now
                    )
                    if one_shot or status in {"succeeded", "processing", "needs_reconciliation"} or lease_active:
                        conn.execute("COMMIT")
                        return existing, False

                    # 允许从 failed / conflict / 过期 running 恢复执行
                    conn.execute(
                        """
                        UPDATE wechat_operations
                        SET status = 'running',
                            lock_owner = ?,
                            lock_expires_at = ?,
                            request_hash = ?,
                            error_code = NULL,
                            error_message = NULL,
                            updated_at = ?
                        WHERE id = ?
                        """,
                        (lock_owner, lock_expires, request_hash, now, existing["id"]),
                    )
                    updated = conn.execute(
                        "SELECT * FROM wechat_operations WHERE id = ?",
                        (existing["id"],),
                    ).fetchone()
                    conn.execute("COMMIT")
                    return self._row_to_dict(updated), True

                op_id = f"wxop_{uuid.uuid4().hex[:16]}"
                conn.execute(
                    """
                    INSERT INTO wechat_operations (
                        id, idempotency_key, account_key, article_id, article_version,
                        action, status, lock_owner, lock_expires_at, request_hash,
                        created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)
                    """,
                    (
                        op_id,
                        idempotency_key,
                        account_key,
                        article_id,
                        article_version,
                        action,
                        lock_owner,
                        lock_expires,
                        request_hash,
                        now,
                        now,
                    ),
                )
                created = conn.execute(
                    "SELECT * FROM wechat_operations WHERE id = ?",
                    (op_id,),
                ).fetchone()
                conn.execute("COMMIT")
                return self._row_to_dict(created), True
            except Exception:
                conn.execute("ROLLBACK")
                raise

    def update_operation(
        self,
        op_id: str,
        *,
        status: str,
        draft_media_id: Optional[str] = None,
        publish_id: Optional[str] = None,
        article_url: Optional[str] = None,
        content_hash: Optional[str] = None,
        error_code: Optional[str] = None,
        error_message: Optional[str] = None,
        result: Optional[Dict[str, Any]] = None,
        release_lock: bool = True,
    ) -> Dict[str, Any]:
        now = utc_now_iso()
        fields: Dict[str, Any] = {"status": status, "updated_at": now}
        if draft_media_id is not None:
            fields["draft_media_id"] = draft_media_id
        if publish_id is not None:
            fields["publish_id"] = publish_id
        if article_url is not None:
            fields["article_url"] = article_url
        if content_hash is not None:
            fields["content_hash"] = content_hash
        if error_code is not None:
            fields["error_code"] = str(error_code)
        if error_message is not None:
            fields["error_message"] = error_message
        if result is not None:
            fields["result_json"] = json.dumps(result, ensure_ascii=False)
        if release_lock:
            fields["lock_owner"] = None
            fields["lock_expires_at"] = None

        set_clause = ", ".join(f"{k} = ?" for k in fields)
        values = list(fields.values()) + [op_id]

        with self._conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(f"UPDATE wechat_operations SET {set_clause} WHERE id = ?", values)
            row = conn.execute("SELECT * FROM wechat_operations WHERE id = ?", (op_id,)).fetchone()
            conn.execute("COMMIT")
            res = self._row_to_dict(row)
            assert res is not None
            return res

    def get_operation(self, op_id: str) -> Optional[Dict[str, Any]]:
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM wechat_operations WHERE id = ?", (op_id,)).fetchone()
            return self._row_to_dict(row)

    def find_prepared_draft_for_version(
        self, account_key: str, article_id: str, article_version: int
    ) -> Optional[str]:
        """草稿同步与直接发表共用同一版本的草稿准备记录。"""
        with self._conn() as conn:
            row = conn.execute(
                """
                SELECT draft_media_id FROM wechat_operations
                WHERE account_key = ? AND article_id = ? AND article_version = ?
                  AND draft_media_id IS NOT NULL AND draft_media_id != ''
                ORDER BY updated_at DESC LIMIT 1
                """,
                (account_key, article_id, article_version),
            ).fetchone()
            return str(row["draft_media_id"]) if row else None

    def list_operations(self, limit: int = 50) -> List[Dict[str, Any]]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM wechat_operations ORDER BY created_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
            return [self._row_to_dict(r) for r in rows if r is not None]

    # ---- 草稿绑定（更新前冲突比对基准） ----

    def save_draft_binding(
        self,
        *,
        account_key: str,
        article_id: str,
        draft_media_id: str,
        article_version: int,
        title: str,
        digest: str,
        content_hash: str,
    ) -> None:
        now = utc_now_iso()
        with self._conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                INSERT INTO article_draft_bindings (
                    account_key, article_id, draft_media_id, last_synced_version,
                    last_synced_title, last_synced_digest, last_synced_content_hash, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(account_key, article_id) DO UPDATE SET
                    draft_media_id = excluded.draft_media_id,
                    last_synced_version = excluded.last_synced_version,
                    last_synced_title = excluded.last_synced_title,
                    last_synced_digest = excluded.last_synced_digest,
                    last_synced_content_hash = excluded.last_synced_content_hash,
                    updated_at = excluded.updated_at
                """,
                (
                    account_key,
                    article_id,
                    draft_media_id,
                    article_version,
                    title,
                    digest,
                    content_hash,
                    now,
                ),
            )
            conn.execute("COMMIT")

    def get_draft_binding(self, account_key: str, article_id: str) -> Optional[Dict[str, Any]]:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM article_draft_bindings WHERE account_key = ? AND article_id = ?",
                (account_key, article_id),
            ).fetchone()
            return dict(row) if row else None

    # ---- 素材上传去重缓存 ----

    def get_uploaded_asset(
        self, account_key: str, purpose: str, content_sha256: str
    ) -> Optional[Dict[str, Any]]:
        with self._conn() as conn:
            row = conn.execute(
                """
                SELECT * FROM asset_uploads
                WHERE account_key = ? AND purpose = ? AND content_sha256 = ?
                """,
                (account_key, purpose, content_sha256),
            ).fetchone()
            return dict(row) if row else None

    def save_uploaded_asset(
        self,
        *,
        account_key: str,
        purpose: str,
        content_sha256: str,
        wechat_url: Optional[str] = None,
        wechat_media_id: Optional[str] = None,
    ) -> None:
        now = utc_now_iso()
        with self._conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                INSERT INTO asset_uploads (
                    account_key, purpose, content_sha256, wechat_url, wechat_media_id, created_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(account_key, purpose, content_sha256) DO UPDATE SET
                    wechat_url = COALESCE(excluded.wechat_url, asset_uploads.wechat_url),
                    wechat_media_id = COALESCE(excluded.wechat_media_id, asset_uploads.wechat_media_id)
                """,
                (account_key, purpose, content_sha256, wechat_url, wechat_media_id, now),
            )
            conn.execute("COMMIT")

    # ---- 账号权限探测缓存 ----

    def save_capabilities(self, account_key: str, egress_ip: Optional[str], report: Dict[str, Any]) -> None:
        now = utc_now_iso()
        with self._conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                INSERT INTO account_capabilities (account_key, egress_ip, report_json, probed_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(account_key) DO UPDATE SET
                    egress_ip = excluded.egress_ip,
                    report_json = excluded.report_json,
                    probed_at = excluded.probed_at
                """,
                (account_key, egress_ip, json.dumps(report, ensure_ascii=False), now),
            )
            conn.execute("COMMIT")

    def get_capabilities(self, account_key: str) -> Optional[Dict[str, Any]]:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM account_capabilities WHERE account_key = ?",
                (account_key,),
            ).fetchone()
            if not row:
                return None
            return {
                "account_key": row["account_key"],
                "egress_ip": row["egress_ip"],
                "report": json.loads(row["report_json"]),
                "probed_at": row["probed_at"],
            }
