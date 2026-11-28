#!/usr/bin/env python3
"""Optional RSS/Atom helper for direct news submission to a Studio circle."""

from __future__ import annotations

import argparse
import email.utils
import html
import json
import os
import re
import sys
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from urllib.parse import urljoin, urlsplit

import requests


USER_AGENT = "MPStudioHermesCollector/2.0"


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
                url = urljoin(source_url, link)
                if urlsplit(url).scheme in {"http", "https"}:
                    items.append(_build_item(url, title, pub, summary, source_url))
    elif root_name in {"rss", "rdf"}:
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
                url = urljoin(source_url, link)
                if urlsplit(url).scheme in {"http", "https"}:
                    items.append(_build_item(url, title, pub, summary, source_url))
    else:
        raise ValueError("URL did not return an RSS or Atom feed")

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


def main() -> int:
    parser = argparse.ArgumentParser(description="读取指定 RSS/Atom，并将新闻直接回传给 Studio")
    parser.add_argument("--base-url", default=os.getenv("MP_STUDIO_URL"))
    parser.add_argument("--token", default=os.getenv("MP_AGENT_API_TOKEN"))
    parser.add_argument("--circle-id", default=os.getenv("MP_CIRCLE_ID"))
    parser.add_argument("--feed", action="append", required=True, help="RSS / Atom URL，可重复指定")
    parser.add_argument("--max-items", type=int, default=15, help="每个 feed 读取的最大条数")
    args = parser.parse_args()
    if not args.base_url or not args.token or not args.circle_id:
        parser.error("请设置 MP_STUDIO_URL、MP_AGENT_API_TOKEN 和 MP_CIRCLE_ID，或传入对应参数")
    if args.max_items < 1:
        parser.error("--max-items 必须大于零")

    upload_url = f"{args.base_url.rstrip('/')}/api/agent/news/items"
    feed_headers = {"User-Agent": USER_AGENT}
    studio_headers = {**feed_headers, "Authorization": f"Bearer {args.token}"}
    results = []
    failed = False
    for feed in args.feed:
        try:
            response = requests.get(feed, headers=feed_headers, timeout=20)
            response.raise_for_status()
            items = parse_feed(response.content, response.url, max_items=args.max_items)
            if items:
                upload = requests.post(
                    upload_url,
                    headers=studio_headers,
                    json={"circle_id": args.circle_id, "items": items},
                    timeout=30,
                )
                upload.raise_for_status()
                results.append({"feed": feed, "submission": upload.json()})
            else:
                results.append({"feed": feed, "received": 0})
        except (requests.RequestException, ET.ParseError, ValueError) as exc:
            print(f"{feed}: {exc}", file=sys.stderr)
            failed = True

    print(json.dumps({"results": results}, ensure_ascii=False, indent=2))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
