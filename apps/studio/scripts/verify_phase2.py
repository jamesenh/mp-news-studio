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

    def mcp(method, params=None, agent_headers=None):
        body = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}
        return call("POST", "/mcp", headers=agent_headers or agent, json=body)["result"]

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
    assert {"submit_news_items", "list_active_subscriptions", "get_collection_guide"} <= tools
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

    hermes = {**agent, "X-Agent-Id": "hermes-smoke"}
    dot = {**agent, "X-Agent-Id": "dot-smoke"}
    guide_path = f"/api/agent/circles/{circle_id}/collection-guide"
    guide_call = {"name": "get_collection_guide", "arguments": {"circle_id": circle_id}}
    call("GET", guide_path, 401)
    call("GET", guide_path, 403, headers=editor)
    call("GET", guide_path, 400, headers=agent, params={"limit": 9})
    call("GET", f"/api/agent/circles/{suffix}/collection-guide", 404, headers=agent)
    assert call("GET", guide_path, headers=hermes)["methods"] == []
    seed_guide = "/api/agent/circles/circle_ai_news/collection-guide"
    assert call("GET", seed_guide, headers=hermes, params={"methods": "feed", "limit": 1})["methods"][0]["origin"] == "subscription"

    third = {"url": f"https://example.org/releases/observed-{suffix}", "title": "Claude Code adds tool call tracing"}
    observation = {
        "source_name": "Hacker News",
        "method": "api",
        "endpoint": "https://hn.algolia.com/api/v1/search_by_date",
        "query_template": {"tags": "story", "query": "{topic}"},
        "query_used": "Claude Code tracing",
        "outcome": "found",
        "result_url": third["url"],
    }
    report = {"circle_id": circle_id, "items": [third], "source_observations": [observation]}
    call("POST", news_path, 400, headers=hermes, json=report)
    report["run_id"] = f"smoke-{suffix}-1"
    invalid_observation = {**observation, "endpoint": "https://example.org/search?api_key=not-a-real-key"}
    call("POST", news_path, 400, headers=hermes, json={**report, "source_observations": [invalid_observation]})
    assert call("GET", guide_path, headers=hermes)["methods"] == []
    result = call("POST", news_path, headers=hermes, json=report)
    assert result["created_items"] == 1
    assert result["source_observations"] == {"recorded": 1, "duplicates": 0}

    # Another Agent can read the learned method immediately. The guide omits run-specific text.
    guide = mcp("tools/call", guide_call, dot)["structuredContent"]
    assert guide["circle"]["id"] == circle_id and len(guide["methods"]) == 1
    learned = guide["methods"][0]
    assert learned["origin"] == "agent" and learned["endpoint"] == observation["endpoint"]
    assert learned["query_template"] == observation["query_template"]
    assert learned["found_runs"] == learned["verified_runs"] == 1
    assert "query_used" not in learned and "result_url" not in learned
    assert call("GET", seed_guide, headers=dot, params={"methods": "api"})["methods"] == []

    # Retry the first run through the other transport and reorder the template keys.
    reordered = {**observation, "query_template": {"query": "{topic}", "tags": "story"}}
    replay = mcp("tools/call", {
        "name": "submit_news_items",
        "arguments": {**report, "source_observations": [reordered]},
    }, hermes)["structuredContent"]
    assert replay["deduplicated"] == 1 and replay["source_observations"] == {"recorded": 0, "duplicates": 1}

    no_updates = {**reordered, "outcome": "no_updates", "query_used": "Claude Code releases"}
    no_updates.pop("result_url")
    blocked = {**no_updates, "method": "browser", "outcome": "access_blocked"}
    feedback = mcp("tools/call", {
        "name": "submit_news_items",
        "arguments": {
            "circle_id": circle_id, "items": [], "run_id": f"smoke-{suffix}-2",
            "source_observations": [no_updates, blocked],
        },
    }, dot)["structuredContent"]
    assert feedback["received"] == 0 and feedback["source_observations"] == {"recorded": 2, "duplicates": 0}
    assert call("GET", guide_path, headers=hermes, params={"methods": "browser"})["methods"] == []
    next_guide = call("GET", guide_path, headers=hermes, params={"methods": "api", "limit": 1})
    learned_again, = next_guide["methods"]
    assert learned_again["id"] == learned["id"]
    assert learned_again["found_runs"] == 1 and learned_again["verified_runs"] == 2
    print("Shared collection guide passed: Hermes HTTP report → Dot MCP read and feedback → Hermes HTTP read")


if __name__ == "__main__":
    main()
