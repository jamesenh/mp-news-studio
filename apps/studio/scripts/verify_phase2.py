#!/usr/bin/env python3
"""阶段 2 实测验收脚本（通过环境变量 MP_STUDIO_URL 指定站点地址）。

验收项：
1. 自定义域名健康检查（/health）
2. 角色权限隔离（agent 不可调 editor 接口，editor 不可调 agent 接口，无凭据访问 /mcp 返回 401）
3. 触发到期调度（模拟 Cron Trigger），为 AI 圈子 5 个来源生成任务
4. 运行真实 Hermes 采集端抓取 4 个真实 AI RSS/Atom 源 + 批次重复提交幂等验证 + 无任务返回 204
5. 通过 /mcp（ChatGPT Dot 接入路径）领取 X 平台任务，验证错误租约返回 409、URL 跟踪参数去重、
   两篇相关报道自动聚合为同一事件且各自保留原文链接、重复批次幂等、完成推进游标
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Dict

import requests


ROOT = Path(__file__).resolve().parent.parent.parent.parent
SECRETS_FILE = ROOT / "apps" / "studio" / ".env.secrets"
HERMES_SCRIPT = ROOT / "services" / "collector-hermes" / "collector.py"
BASE_URL = os.getenv("MP_STUDIO_URL", "https://mp.example.com").rstrip("/")


def load_secrets() -> Dict[str, str]:
    result: Dict[str, str] = {}
    for line in SECRETS_FILE.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        result[k.strip()] = v.strip()
    return result


def wait_for_health(url: str, timeout_sec: int = 45) -> Dict:
    deadline = time.time() + timeout_sec
    last_err = None
    while time.time() < deadline:
        try:
            r = requests.get(f"{url}/health", timeout=10)
            if r.status_code == 200:
                return r.json()
        except Exception as e:
            last_err = str(e)
        time.sleep(2)
    raise RuntimeError(f"Timed out waiting for {url}/health: {last_err}")


def main() -> int:
    secrets = load_secrets()
    agent_token = secrets["AGENT_API_TOKEN"]
    editor_token = secrets["EDITOR_API_TOKEN"]

    print("=== [1/5] 验证自定义域名健康检查 ===")
    health = wait_for_health(BASE_URL)
    print(json.dumps(health, ensure_ascii=False, indent=2))

    print("\n=== [2/5] 验证角色鉴权隔离 ===")
    r_no_auth = requests.post(f"{BASE_URL}/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, timeout=15)
    r_agent_to_editor = requests.get(
        f"{BASE_URL}/api/editor/circles",
        headers={"Authorization": f"Bearer {agent_token}"},
        timeout=15,
    )
    r_editor_to_agent = requests.post(
        f"{BASE_URL}/api/agent/jobs/claim",
        headers={"Authorization": f"Bearer {editor_token}"},
        json={"agent_id": "bad"},
        timeout=15,
    )
    auth_check = {
        "mcp_without_token_status": r_no_auth.status_code,
        "agent_calling_editor_status": r_agent_to_editor.status_code,
        "editor_calling_agent_status": r_editor_to_agent.status_code,
    }
    print(json.dumps(auth_check, ensure_ascii=False, indent=2))
    assert r_no_auth.status_code == 401
    assert r_agent_to_editor.status_code == 403
    assert r_editor_to_agent.status_code == 403

    print("\n=== [3/5] 触发到期调度（为 AI 圈子 5 个来源生成采集任务） ===")
    sched_resp = requests.post(
        f"{BASE_URL}/api/editor/schedule/run",
        headers={"Authorization": f"Bearer {editor_token}"},
        json={"force": True},
        timeout=20,
    )
    sched_resp.raise_for_status()
    sched = sched_resp.json()
    print(json.dumps(sched, ensure_ascii=False, indent=2))

    print("\n=== [4/5] 运行 Hermes 真实采集端（4 个真实 AI RSS/Atom 源 + 幂等回放校验） ===")
    proc = subprocess.run(
        [
            sys.executable,
            str(HERMES_SCRIPT),
            "--base-url",
            BASE_URL,
            "--token",
            agent_token,
            "--agent-id",
            "hermes-phase2-verify",
            "--capabilities",
            "hermes,rss,atom",
            "--verify-idempotency",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
    )
    if proc.returncode != 0:
        print("Hermes collector failed:", proc.stderr, file=sys.stderr)
        return 2
    hermes_out = json.loads(proc.stdout)
    hermes_summary = [
        {
            "source": r["source"],
            "accepted": (r.get("submit") or {}).get("accepted"),
            "created_items": (r.get("submit") or {}).get("created_items"),
            "replay_hit": (r.get("idempotency_replay_check") or {}).get("idempotent_replay"),
            "finish_status": (r.get("finish") or {}).get("status"),
            "error": r.get("error"),
        }
        for r in hermes_out["results"]
    ]
    print(json.dumps({"processed_jobs": hermes_out["processed"], "sources": hermes_summary}, ensure_ascii=False, indent=2))
    assert hermes_out["processed"] >= 4
    for s in hermes_summary:
        assert s["finish_status"] == "succeeded", f"Source failed: {s}"
        assert s["replay_hit"] is True, f"Idempotency replay failed: {s}"

    # 确认 Hermes 队列清空后返回 204（且不抢占 Dot 专属 X 任务）
    empty_claim = requests.post(
        f"{BASE_URL}/api/agent/jobs/claim",
        headers={"Authorization": f"Bearer {agent_token}"},
        json={"agent_id": "hermes-phase2-verify", "capabilities": ["hermes", "rss", "atom"]},
        timeout=15,
    )
    print("Hermes idle claim status (expect 204):", empty_claim.status_code)
    assert empty_claim.status_code == 204

    print("\n=== [5/5] 通过 /mcp（ChatGPT Dot 路径）领取 X 平台任务 + 409 租约冲突 + 两篇报道事件聚合验收 ===")
    mcp_headers = {
        "Authorization": f"Bearer {agent_token}",
        "Content-Type": "application/json",
    }

    def mcp_call(rpc_id: int, method: str, params: dict | None = None) -> dict:
        payload = {"jsonrpc": "2.0", "id": rpc_id, "method": method}
        if params is not None:
            payload["params"] = params
        resp = requests.post(f"{BASE_URL}/mcp", headers=mcp_headers, json=payload, timeout=20)
        resp.raise_for_status()
        return resp.json()

    init_res = mcp_call(1, "initialize", {"protocolVersion": "2025-03-26", "clientInfo": {"name": "chatgpt-dot-verify", "version": "1.0"}})
    tools_res = mcp_call(2, "tools/list", {})
    tool_names = [t["name"] for t in tools_res["result"]["tools"]]
    print("MCP tools:", tool_names)
    assert "claim_collection_job" in tool_names

    claim_res = mcp_call(
        3,
        "tools/call",
        {
            "name": "claim_collection_job",
            "arguments": {"agent_id": "chatgpt-dot-verify", "capabilities": ["dot", "x_platform"]},
        },
    )
    dot_job = claim_res["result"]["structuredContent"]["job"]
    assert dot_job is not None, "Expected Dot X-platform job to be claimable!"
    job_id = dot_job["job_id"]
    lease_token = dot_job["lease_token"]
    print("Dot claimed job:", job_id, "source:", dot_job["source"]["name"])

    # 验证错误 lease_token 返回 409
    bad_lease_resp = requests.post(
        f"{BASE_URL}/api/agent/jobs/{job_id}/items",
        headers={"Authorization": f"Bearer {agent_token}"},
        json={"lease_token": "lease_invalid_token", "batch_id": "bad-batch", "items": []},
        timeout=15,
    )
    print("Invalid lease HTTP status (expect 409):", bad_lease_resp.status_code)
    assert bad_lease_resp.status_code == 409

    # 提交两篇围绕同一事件的报道（含一条带跟踪参数的重复链接，用于校验 URL 规范化去重 + 2 篇聚合）
    x_items = [
        {
            "url": "https://x.com/AnthropicAI/status/202611280001?s=20&t=track123",
            "title": "Anthropic 发布 Claude Code 2.5，支持原生 MCP 定时任务与后台工作流",
            "published_at": "2026-11-28T08:00:00Z",
            "summary": "Anthropic 官方在 X 宣布 Claude Code 2.5 正式上线，带来原生 MCP 定时采集与跨端会话同步。",
            "coverage": "summary_only",
            "evidence": [{"quote": "Claude Code 2.5 brings native MCP scheduled tasks.", "locator": "x.com/AnthropicAI"}],
        },
        {
            "url": "https://twitter.com/AnthropicAI/status/202611280001?utm_source=share&s=46",
            "title": "Anthropic 发布 Claude Code 2.5（跟踪参数重复链接，应被规范化去重）",
            "published_at": "2026-11-28T08:00:00Z",
            "summary": "同一条推文的 twitter.com + utm 重复链接。",
        },
        {
            "url": "https://x.com/karpathy/status/202611280002?s=20",
            "title": "Karpathy 实测 Claude Code 2.5：MCP 定时工作流显著降低日常巡检成本",
            "published_at": None,  # 故意测试“发布时间未知”标注
            "summary": "Karpathy 分享使用 Claude Code 2.5 的第一手实测体验，认为 MCP 工具协议比传统脚本更易维护。",
            "coverage": "summary_only",
            "evidence": [{"quote": "Claude Code 2.5 with MCP workflows feels like a real shift.", "locator": "x.com/karpathy"}],
        },
    ]

    sub1 = mcp_call(
        4,
        "tools/call",
        {
            "name": "submit_collection_items",
            "arguments": {
                "job_id": job_id,
                "lease_token": lease_token,
                "batch_id": "dot-batch-001",
                "items": x_items,
            },
        },
    )["result"]["structuredContent"]

    # 重复回传同一批次 -> 必须幂等回放
    sub2 = mcp_call(
        5,
        "tools/call",
        {
            "name": "submit_collection_items",
            "arguments": {
                "job_id": job_id,
                "lease_token": lease_token,
                "batch_id": "dot-batch-001",
                "items": x_items,
            },
        },
    )["result"]["structuredContent"]

    fin = mcp_call(
        6,
        "tools/call",
        {
            "name": "finish_collection_job",
            "arguments": {
                "job_id": job_id,
                "lease_token": lease_token,
                "status": "succeeded",
                "cursor_token": "202611280002",
            },
        },
    )["result"]["structuredContent"]

    print(
        json.dumps(
            {
                "first_submit": sub1,
                "replay_submit_idempotent": sub2["idempotent_replay"],
                "finish": fin,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    assert sub1["created_items"] == 2  # 3 条里 1 条是 twitter.com/utm 重复链接，应被去重为 2 条材料！
    assert sub1["deduplicated"] == 1
    assert sub1["events_created"] == 1 and sub1["events_merged"] == 1  # 2 篇自动聚合进同 1 个事件！
    assert sub2["idempotent_replay"] is True
    assert fin["status"] == "succeeded"

    # 查询编辑台事件列表，确认聚合事件中可分别打开两篇原文且无日期材料被明确标注
    ev_resp = requests.get(
        f"{BASE_URL}/api/editor/events?q=Claude+Code+2.5",
        headers={"Authorization": f"Bearer {editor_token}"},
        timeout=15,
    )
    ev_resp.raise_for_status()
    ev_data = ev_resp.json()["events"]
    assert len(ev_data) >= 1
    agg_event = ev_data[0]
    assert len(agg_event["items"]) == 2
    urls = [it["original_url"] for it in agg_event["items"]]
    unknown_flags = [it["published_at_unknown"] for it in agg_event["items"]]
    print(
        "\n聚合事件核对:",
        json.dumps(
            {
                "event_id": agg_event["id"],
                "event_title": agg_event["title"],
                "item_count": len(agg_event["items"]),
                "original_urls": urls,
                "published_at_unknown_flags": unknown_flags,
            },
            ensure_ascii=False,
            indent=2,
        ),
    )
    assert True in unknown_flags and False in unknown_flags

    # 汇总总入库量
    all_ev = requests.get(
        f"{BASE_URL}/api/editor/events?limit=100",
        headers={"Authorization": f"Bearer {editor_token}"},
        timeout=15,
    ).json()["events"]
    total_items = sum(len(e["items"]) for e in all_ev)
    print(f"\n✅ 阶段 2 全部实测验收通过！当前 D1 已入库 {len(all_ev)} 个事件、共 {total_items} 篇新闻材料。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
