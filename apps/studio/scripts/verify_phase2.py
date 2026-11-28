#!/usr/bin/env python3
"""Verify Agent news discovery and direct submission against a Studio test instance."""

import os
from pathlib import Path
from uuid import uuid4

import requests


ROOT = Path(__file__).resolve().parents[3]
SECRETS_FILE = ROOT / "apps" / "studio" / ".env.secrets"


def token(name):
    if os.getenv(name):
        return os.environ[name]
    if SECRETS_FILE.exists():
        for line in SECRETS_FILE.read_text(encoding="utf-8").splitlines():
            key, _, value = line.partition("=")
            if key.strip() == name:
                return value.strip()
    raise RuntimeError(f"Set {name} for the Studio test instance")


def main():
    base_url = os.environ["MP_STUDIO_URL"].rstrip("/")
    agent = {"Authorization": f"Bearer {token('AGENT_API_TOKEN')}"}
    editor = {"Authorization": f"Bearer {token('EDITOR_API_TOKEN')}"}
    suffix = uuid4().hex[:10]

    def call(method, path, status=200, **kwargs):
        response = requests.request(method, base_url + path, timeout=20, **kwargs)
        assert response.status_code == status, (path, response.status_code, response.text)
        return response.json()

    def mcp(method, params=None):
        body = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}
        return call("POST", "/mcp", headers=agent, json=body)["result"]

    call("GET", "/health")
    call("GET", "/api/agent/subscriptions", 401)
    call("GET", "/api/agent/subscriptions", 403, headers=editor)
    call("GET", "/api/editor/circles", 403, headers=agent)
    call("POST", "/api/editor/schedule/run", 404, headers=editor, json={"force": True})
    circle = call("POST", "/api/editor/circles", 201, headers=editor, json={
        "name": f"News smoke test {suffix}",
        "slug": f"news-smoke-{suffix}",
        "include_keywords": ["Claude Code"],
        "exclude_keywords": ["hiring"],
    })
    circle_id = circle["id"]

    # A fresh circle has no configured sources or collection jobs.
    circles = call("GET", "/api/agent/subscriptions", headers=agent)["circles"]
    listed = next(item for item in circles if item["id"] == circle_id)
    assert listed["subscriptions"] == [] and listed["include_keywords"] == ["Claude Code"]
    tools = {tool["name"] for tool in mcp("tools/list")["tools"]}
    assert {"submit_news_items", "list_active_subscriptions"} <= tools
    assert "claim_collection_job" not in tools
    discovered = mcp("tools/call", {"name": "list_active_subscriptions"})["structuredContent"]
    assert listed in discovered["circles"]

    news_path = "/api/agent/news/items"
    first_url = f"https://example.org/releases/{suffix}"
    second_url = f"https://example.net/articles/{suffix}"
    title = "Anthropic 发布 Claude Code 2.5，支持原生 MCP 定时任务与后台工作流"
    first = {
        "url": first_url,
        "title": title,
        "published_at": "2026-11-28T08:00:00Z",
        "summary": "Claude Code 2.5 带来原生 MCP 定时采集与跨端会话同步。",
        "evidence": [{"quote": "Claude Code 2.5 brings native MCP scheduled tasks."}],
    }
    second = {
        "url": second_url,
        "title": title,
        "published_at": None,
    }
    items = [first, {"url": f"{first_url}?utm_source=share", "title": title}, {
        "url": f"https://example.org/careers/{suffix}", "title": "Claude Code is hiring",
    }]
    call("POST", news_path, 400, headers=agent, json={
        "circle_id": circle_id, "items": [{"url": "file:///tmp/news", "title": title}],
    })
    call("POST", news_path, 404, headers=agent, json={"circle_id": suffix, "items": [first]})
    received = call("POST", news_path, headers=agent, json={"circle_id": circle_id, "items": items})
    assert received["received"] == 3 and received["accepted"] == 2
    assert received["created_items"] == received["deduplicated"] == received["filtered_out"] == 1

    submitted = mcp("tools/call", {
        "name": "submit_news_items",
        "arguments": {"circle_id": circle_id, "items": [first, second]},
    })
    assert not submitted["isError"], submitted
    result = submitted["structuredContent"]
    assert result["created_items"] == result["deduplicated"] == result["events_merged"] == 1

    events = call("GET", "/api/editor/events", headers=editor, params={"circle_id": circle_id})["events"]
    assert len(events) == 1
    articles = events[0]["items"]
    assert {article["original_url"] for article in articles} == {first_url, second_url}
    assert {article["source_name"] for article in articles} == {"example.org", "example.net"}
    assert {article["published_at_unknown"] for article in articles} == {True, False}
    print("Agent direct news submission passed via HTTP and MCP")


if __name__ == "__main__":
    main()
