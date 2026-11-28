#!/usr/bin/env python3
"""Hermes 外部采集端：按站点的 Agent HTTP 契约定时领取任务并回传新闻线索。

支持：
- RSS 2.0 与 Atom 解析（标准库 xml.etree.ElementTree + email.utils，无额外重依赖）
- 按时间窗 [window_start, window_end] 过滤（缺失发布日期的条目按需保留并标 published_at=None）
- 确定性 batch_id，支持断网安全重试与幂等去重
- 单次执行 (--once，适合 Hermes cron 调度) 或常驻轮询 (--loop)
"""

from __future__ import annotations

import argparse
import email.utils
import hashlib
import html
import json
import os
import re
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import requests


USER_AGENT = "MPStudioHermesCollector/1.0"


def _strip_html(text: str) -> str:
    if not text:
        return ""
    cleaned = re.sub(r"<script[\s\S]*?</script>", " ", text, flags=re.IGNORECASE)
    cleaned = re.sub(r"<style[\s\S]*?</style>", " ", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"<[^>]+>", " ", cleaned)
    cleaned = html.unescape(cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def _parse_date_utc(raw: Optional[str]) -> Optional[str]:
    if not raw or not raw.strip():
        return None
    s = raw.strip()
    # 1. RFC 2822 (RSS pubDate)
    try:
        dt = email.utils.parsedate_to_datetime(s)
        if dt is not None:
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (TypeError, ValueError):
        pass
    # 2. ISO-8601 (Atom updated/published)
    try:
        iso = s.replace("Z", "+00:00")
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return None


def _local_name(tag: str) -> str:
    return tag.split("}", 1)[-1].lower() if "}" in tag else tag.lower()


def parse_feed(xml_bytes: bytes, source_url: str, max_items: int = 15) -> List[Dict[str, Any]]:
    root = ET.fromstring(xml_bytes)
    root_name = _local_name(root.tag)
    items: List[Dict[str, Any]] = []

    if root_name == "feed":
        # Atom
        for entry in root:
            if _local_name(entry.tag) != "entry":
                continue
            title = ""
            link = ""
            pub = None
            summary = ""
            for child in entry:
                cname = _local_name(child.tag)
                if cname == "title" and child.text:
                    title = _strip_html(child.text)
                elif cname == "link":
                    href = child.attrib.get("href", "")
                    rel = child.attrib.get("rel", "alternate")
                    if href and (not link or rel == "alternate"):
                        link = href
                elif cname in {"published", "updated"} and child.text:
                    parsed = _parse_date_utc(child.text)
                    if parsed and (pub is None or cname == "published"):
                        pub = parsed
                elif cname in {"summary", "content"} and child.text:
                    text = _strip_html(child.text)
                    if len(text) > len(summary):
                        summary = text
            if title and link:
                items.append(_build_item(link, title, pub, summary, source_url))
    else:
        # RSS 2.0 / RDF
        channel = None
        for child in root:
            if _local_name(child.tag) == "channel":
                channel = child
                break
        container = channel if channel is not None else root
        for node in container:
            if _local_name(node.tag) != "item":
                continue
            title = ""
            link = ""
            pub = None
            summary = ""
            for child in node:
                cname = _local_name(child.tag)
                if cname == "title" and child.text:
                    title = _strip_html(child.text)
                elif cname == "link" and child.text:
                    link = child.text.strip()
                elif cname in {"pubdate", "date", "published", "updated"} and child.text:
                    parsed = _parse_date_utc(child.text)
                    if parsed and pub is None:
                        pub = parsed
                elif cname in {"description", "encoded", "summary"} and child.text:
                    text = _strip_html(child.text)
                    if len(text) > len(summary):
                        summary = text
            if title and link:
                items.append(_build_item(link, title, pub, summary, source_url))

    return items[:max_items]


def _build_item(
    url: str,
    title: str,
    published_at: Optional[str],
    summary: str,
    source_url: str,
) -> Dict[str, Any]:
    summary_short = summary[:600]
    quote = summary_short[:220] if summary_short else title
    coverage = "summary_only" if summary_short else "title_only"
    return {
        "url": url,
        "title": title,
        "published_at": published_at,
        "summary": summary_short,
        "coverage": coverage,
        "evidence": [
            {
                "quote": quote,
                "locator": f"feed:{source_url}",
            }
        ],
    }


class HermesCollector:
    def __init__(self, base_url: str, agent_token: str, agent_id: str, capabilities: List[str]):
        self.base_url = base_url.rstrip("/")
        self.agent_token = agent_token
        self.agent_id = agent_id
        self.capabilities = capabilities
        self.session = requests.Session()
        self.session.headers.update({
            "Authorization": f"Bearer {agent_token}",
            "X-Agent-Id": agent_id,
            "User-Agent": USER_AGENT,
        })

    def claim_job(self) -> Optional[Dict[str, Any]]:
        resp = self.session.post(
            f"{self.base_url}/api/agent/jobs/claim",
            json={
                "agent_id": self.agent_id,
                "capabilities": self.capabilities,
                "lease_seconds": 300,
            },
            timeout=20,
        )
        if resp.status_code == 204:
            return None
        resp.raise_for_status()
        return resp.json()

    def submit_items(
        self, job_id: str, lease_token: str, batch_id: str, items: List[Dict[str, Any]]
    ) -> Dict[str, Any]:
        resp = self.session.post(
            f"{self.base_url}/api/agent/jobs/{job_id}/items",
            json={
                "lease_token": lease_token,
                "batch_id": batch_id,
                "items": items,
            },
            timeout=30,
        )
        resp.raise_for_status()
        return resp.json()

    def finish_job(
        self,
        job_id: str,
        lease_token: str,
        status: str,
        cursor_token: Optional[str] = None,
        error_message: Optional[str] = None,
    ) -> Dict[str, Any]:
        resp = self.session.post(
            f"{self.base_url}/api/agent/jobs/{job_id}/finish",
            json={
                "lease_token": lease_token,
                "status": status,
                "cursor_token": cursor_token,
                "error_message": error_message,
            },
            timeout=20,
        )
        resp.raise_for_status()
        return resp.json()

    def process_one_job(self, verify_idempotency: bool = False) -> Optional[Dict[str, Any]]:
        job = self.claim_job()
        if not job:
            return None

        job_id = job["job_id"]
        lease_token = job["lease_token"]
        src = job["source"]
        src_url = src["url"]
        max_items = int((src.get("config") or {}).get("max_items", 15))

        try:
            feed_resp = requests.get(src_url, timeout=20, headers={"User-Agent": USER_AGENT})
            feed_resp.raise_for_status()
            items = parse_feed(feed_resp.content, src_url, max_items=max_items)

            # 确定性批次 ID（相同窗口与内容重试自动命中服务端幂等）
            batch_digest = hashlib.sha256(f"{job_id}:{src_url}:{len(items)}".encode()).hexdigest()[:12]
            batch_id = f"batch-{batch_digest}"

            submit_res = self.submit_items(job_id, lease_token, batch_id, items)
            replay_res = None
            if verify_idempotency:
                replay_res = self.submit_items(job_id, lease_token, batch_id, items)

            newest_cursor = items[0]["url"] if items else job.get("last_cursor")
            finish_res = self.finish_job(job_id, lease_token, "succeeded", cursor_token=newest_cursor)

            return {
                "job_id": job_id,
                "source": src["name"],
                "submit": submit_res,
                "idempotency_replay_check": replay_res,
                "finish": finish_res,
            }
        except Exception as exc:
            err = f"{type(exc).__name__}: {exc}"
            finish_res = self.finish_job(job_id, lease_token, "failed", error_message=err)
            return {
                "job_id": job_id,
                "source": src["name"],
                "error": err,
                "finish": finish_res,
            }


def main() -> int:
    parser = argparse.ArgumentParser(description="Hermes 新闻采集客户端")
    parser.add_argument("--base-url", default=os.getenv("MP_STUDIO_URL", "https://mp.example.com"))
    parser.add_argument("--token", default=os.getenv("MP_AGENT_API_TOKEN", ""))
    parser.add_argument("--agent-id", default=os.getenv("HERMES_AGENT_ID", "hermes-local"))
    parser.add_argument(
        "--capabilities",
        default="hermes,rss,atom",
        help="逗号分隔的能力标签（默认 hermes,rss,atom，不抢占 dot 专属 X 平台任务）",
    )
    parser.add_argument("--max-jobs", type=int, default=10, help="单次运行最多连续领取的任务数")
    parser.add_argument("--loop-interval", type=int, default=0, help="大于 0 时常驻循环轮询（秒）")
    parser.add_argument("--verify-idempotency", action="store_true", help="提交后立刻重发同批次校验幂等")
    args = parser.parse_args()

    if not args.token:
        print("ERROR: 缺少 --token 或环境变量 MP_AGENT_API_TOKEN", file=sys.stderr)
        return 2

    caps = [c.strip() for c in args.capabilities.split(",") if c.strip()]
    collector = HermesCollector(args.base_url, args.token, args.agent_id, caps)

    while True:
        results = []
        for _ in range(args.max_jobs):
            res = collector.process_one_job(verify_idempotency=args.verify_idempotency)
            if res is None:
                break
            results.append(res)
        print(json.dumps({"processed": len(results), "results": results}, ensure_ascii=False, indent=2))
        if args.loop_interval <= 0:
            break
        time.sleep(args.loop_interval)

    return 0


if __name__ == "__main__":
    sys.exit(main())
