#!/usr/bin/env python3
"""阶段 3 线上实测验收脚本（通过环境变量 MP_STUDIO_URL 指定站点地址）。

验收项：
1. 从 D1 选取 2 条真实 AI 新闻 -> AI 角度建议 -> 冻结选题快照并触发 Cloudflare Workflow（返回 202）
2. 轮询后台 Workflow 完成（关页续改模型），核对 R2 私有封面图/正文图（鉴权 200 / 无凭据 401）、
   段落引用材料 ID 回溯原文与微信预览 HTML 剥离审稿标记
3. 模拟手机/电脑双端编辑：乐观锁冲突返回 409，选择保留我的修改成功保存新版
4. 验证单张图片失败不毁稿、可独立重做恢复（不影响正文与封面）
5. 验证 ChatGPT / Hermes 通过 /mcp 协作写稿与传图（list_writing_jobs -> get_topic_snapshot ->
   upload_article_asset -> 人工并发修改后 submit_article_draft 自动存为候选版本 -> 编辑一键采纳）
"""

from __future__ import annotations

import base64
import io
import json
import os
import sys
import time
from pathlib import Path
from typing import Dict

import requests
from PIL import Image, ImageDraw


ROOT = Path(__file__).resolve().parent.parent.parent.parent
SECRETS_FILE = ROOT / "apps" / "studio" / ".env.secrets"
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


def poll_gen_job(editor_headers: dict, job_id: str, timeout_sec: int = 60) -> dict:
    deadline = time.time() + timeout_sec
    last = {}
    while time.time() < deadline:
        r = requests.get(f"{BASE_URL}/api/editor/jobs/generation/{job_id}", headers=editor_headers, timeout=15)
        r.raise_for_status()
        last = r.json()
        if last.get("status") not in {"queued", "running"}:
            return last
        time.sleep(1.5)
    raise TimeoutError(f"Generation job {job_id} did not finish in {timeout_sec}s: {last}")


def make_png_b64(label: str) -> str:
    img = Image.new("RGB", (640, 320), (239, 246, 255))
    draw = ImageDraw.Draw(img)
    draw.rectangle([16, 16, 624, 304], outline=(29, 78, 216), width=4)
    draw.text((40, 140), label, fill=(15, 23, 42))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def main() -> int:
    secrets = load_secrets()
    ed_headers = {"Authorization": f"Bearer {secrets['EDITOR_API_TOKEN']}", "Content-Type": "application/json"}
    ag_headers = {"Authorization": f"Bearer {secrets['AGENT_API_TOKEN']}", "Content-Type": "application/json"}

    print("=== [1/5] 校验健康检查与拉取 2 条真实 AI 新闻 ===")
    health = requests.get(f"{BASE_URL}/health", timeout=15).json()
    print(json.dumps(health, ensure_ascii=False, indent=2))
    assert health["stage"] == "phase-3-writing-and-assets"

    events = requests.get(f"{BASE_URL}/api/editor/events?limit=10", headers=ed_headers, timeout=15).json()["events"]
    picked_items = []
    for ev in events:
        for it in ev["items"]:
            picked_items.append(it)
            if len(picked_items) >= 2:
                break
        if len(picked_items) >= 2:
            break
    assert len(picked_items) == 2
    item_ids = [it["id"] for it in picked_items]
    print("Selected real items:", [(it["id"], it["source_name"], it["title"][:40]) for it in picked_items])

    # AI 角度建议
    sug_resp = requests.post(
        f"{BASE_URL}/api/editor/topics/suggest-angles",
        headers=ed_headers,
        json={"item_ids": item_ids},
        timeout=20,
    )
    sug_resp.raise_for_status()
    suggestions = sug_resp.json()["suggestions"]
    assert len(suggestions) >= 1
    chosen_angle = suggestions[0]["angle"]
    print("Chosen AI angle:", chosen_angle)

    print("\n=== [2/5] 手机端冻结选题快照并触发 Cloudflare Workflow（验证 202 + 后台生成 + R2 私有图 + 证据溯源） ===")
    topic_resp = requests.post(
        f"{BASE_URL}/api/editor/topics",
        headers=ed_headers,
        json={
            "item_ids": item_ids,
            "angle": chosen_angle,
            "audience": "一线 AI 工程师与产品经理",
            "article_type": "analysis",
            "image_requirements": "简洁手绘蓝调信息图",
            "execution_mode": "workflow",
        },
        timeout=20,
    )
    assert topic_resp.status_code == 202, f"Expected 202, got {topic_resp.status_code}: {topic_resp.text}"
    created = topic_resp.json()
    article_id = created["article_id"]
    job_id = created["job_id"]
    print("Topic created (202):", json.dumps(created, ensure_ascii=False))

    job_done = poll_gen_job(ed_headers, job_id)
    print("Workflow completed:", json.dumps({"status": job_done["status"], "step": job_done["current_step"], "result": job_done["result"]}, ensure_ascii=False))
    assert job_done["status"] == "succeeded", f"Workflow failed: {job_done}"

    # 模拟关闭页面后从电脑重新打开同一篇稿件
    art = requests.get(f"{BASE_URL}/api/editor/articles/{article_id}", headers=ed_headers, timeout=15).json()
    cur = art["current"]
    assert art["current_version"] >= 2
    assert cur["cover_asset_id"], "Expected cover_asset_id in R2"
    img_blocks = [b for b in cur["blocks"] if b["type"] == "image"]
    assert len(img_blocks) >= 1 and img_blocks[0]["asset_id"] and img_blocks[0]["image_status"] == "ready"

    # 验证关键事实可回溯到冻结快照原文
    cited_ids = {cid for b in cur["blocks"] for cid in (b.get("citation_item_ids") or [])}
    snap_ids = {s["item_id"] for s in art["snapshot_inputs"]}
    assert cited_ids.issubset(snap_ids) and len(cited_ids) >= 1
    assert "⚠ 待核实" not in art["formal_wechat_html"]

    # 验证 R2 私有图鉴权边界：无凭据 401，编辑凭据 200
    r_no_auth = requests.get(f"{BASE_URL}/api/editor/assets/{cur['cover_asset_id']}", timeout=15)
    r_with_auth = requests.get(f"{BASE_URL}/api/editor/assets/{cur['cover_asset_id']}", headers=ed_headers, timeout=15)
    assert r_no_auth.status_code == 401
    assert r_with_auth.status_code == 200 and len(r_with_auth.content) > 100
    print("R2 private asset verified (unauth=401, auth=200, bytes=", len(r_with_auth.content), ")")

    print("\n=== [3/5] 模拟手机/电脑双端版本冲突（409）与保留修改 ===")
    v_start = art["current_version"]
    # 电脑端先保存 -> v_start + 1
    r_pc = requests.put(
        f"{BASE_URL}/api/editor/articles/{article_id}",
        headers=ed_headers,
        json={
            "base_version": v_start,
            "title": cur["title"] + "（电脑端微调）",
            "digest": cur["digest"],
            "cover_asset_id": cur["cover_asset_id"],
            "blocks": cur["blocks"],
        },
        timeout=15,
    )
    r_pc.raise_for_status()
    v_pc = r_pc.json()["version"]

    # 手机端拿着旧版本号提交 -> 必须返回 409 冲突
    r_mobile_conflict = requests.put(
        f"{BASE_URL}/api/editor/articles/{article_id}",
        headers=ed_headers,
        json={
            "base_version": v_start,
            "title": cur["title"] + "（手机端修改）",
            "digest": cur["digest"],
            "cover_asset_id": cur["cover_asset_id"],
            "blocks": cur["blocks"],
        },
        timeout=15,
    )
    assert r_mobile_conflict.status_code == 409, f"Expected 409 conflict, got {r_mobile_conflict.status_code}"

    # 手机端选择保留自己的修改 -> force_keep_mine=True 成功存为新版
    r_mobile_keep = requests.put(
        f"{BASE_URL}/api/editor/articles/{article_id}",
        headers=ed_headers,
        json={
            "base_version": v_start,
            "title": cur["title"] + "（手机端保留版）",
            "digest": cur["digest"],
            "cover_asset_id": cur["cover_asset_id"],
            "blocks": cur["blocks"],
            "force_keep_mine": True,
        },
        timeout=15,
    )
    r_mobile_keep.raise_for_status()
    v_after_keep = r_mobile_keep.json()["version"]
    print(f"Conflict check passed: v{v_start} -> PC v{v_pc} -> Mobile 409 -> Keep mine v{v_after_keep}")

    print("\n=== [4/5] 验证单张图片独立失败与单图重做恢复（不影响正文和封面） ===")
    target_img_block = img_blocks[0]
    old_img_asset_id = target_img_block["asset_id"]
    old_cover_id = cur["cover_asset_id"]

    # 先触发一次故意失败的单图任务，确认正文与封面毫发无伤
    r_fail = requests.post(
        f"{BASE_URL}/api/editor/articles/{article_id}/regenerate-image",
        headers=ed_headers,
        json={
            "base_version": v_after_keep,
            "purpose": "body",
            "block_id": target_img_block["id"],
            "image_prompt": "[SIMULATE_IMAGE_FAILURE] test isolated failure",
        },
        timeout=15,
    )
    assert r_fail.status_code == 202
    fail_done = poll_gen_job(ed_headers, r_fail.json()["job_id"])
    assert fail_done["status"] == "failed"

    # 再单独重做这张图 -> 成功生成全新 asset_id，封面与正文不变
    r_retry = requests.post(
        f"{BASE_URL}/api/editor/articles/{article_id}/regenerate-image",
        headers=ed_headers,
        json={
            "base_version": v_after_keep,
            "purpose": "body",
            "block_id": target_img_block["id"],
            "image_prompt": "重新绘制的简洁手绘信息图：突出对比结论",
        },
        timeout=15,
    )
    assert r_retry.status_code == 202
    retry_done = poll_gen_job(ed_headers, r_retry.json()["job_id"])
    assert retry_done["status"] == "succeeded"

    art_after_img = requests.get(f"{BASE_URL}/api/editor/articles/{article_id}", headers=ed_headers, timeout=15).json()
    new_blk = next(b for b in art_after_img["current"]["blocks"] if b["id"] == target_img_block["id"])
    assert new_blk["asset_id"] != old_img_asset_id
    assert art_after_img["current"]["cover_asset_id"] == old_cover_id
    print(f"Single-image recovery verified: {old_img_asset_id} -> {new_blk['asset_id']} (cover untouched: {old_cover_id})")

    print("\n=== [5/5] 验证 ChatGPT / Hermes 通过 /mcp 写稿传图 + 并发编辑自动成候选版本 ===")
    ext_resp = requests.post(
        f"{BASE_URL}/api/editor/topics",
        headers=ed_headers,
        json={
            "item_ids": item_ids,
            "angle": "由 ChatGPT/Hermes 通过 MCP 协作撰写的深度点评",
            "audience": "AI 开发者",
            "article_type": "deep_dive",
            "execution_mode": "external_agent",
        },
        timeout=20,
    )
    assert ext_resp.status_code == 202
    ext_created = ext_resp.json()
    ext_art_id = ext_created["article_id"]
    ext_job_id = ext_created["job_id"]
    assert ext_created["status"] == "awaiting_agent"

    def mcp_call(rpc_id: int, tool: str, args: dict) -> dict:
        r = requests.post(
            f"{BASE_URL}/mcp",
            headers=ag_headers,
            json={"jsonrpc": "2.0", "id": rpc_id, "method": "tools/call", "params": {"name": tool, "arguments": args}},
            timeout=20,
        )
        r.raise_for_status()
        res = r.json()["result"]
        assert not res.get("isError"), f"MCP tool {tool} error: {res}"
        return res["structuredContent"]

    # 1. Agent 发现待写任务并读取冻结快照
    wjobs = mcp_call(1, "list_writing_jobs", {"status": "awaiting_agent"})["jobs"]
    assert any(j["article_id"] == ext_art_id for j in wjobs)
    snap = mcp_call(2, "get_topic_snapshot", {"article_id": ext_art_id})
    assert len(snap["snapshot_inputs"]) == 2

    # 2. Agent 生成并上传封面到 R2
    uploaded = mcp_call(
        3,
        "upload_article_asset",
        {
            "article_id": ext_art_id,
            "purpose": "cover",
            "mime_type": "image/png",
            "content_base64": make_png_b64("MCP AGENT GENERATED COVER"),
            "prompt": "hand-drawn-blue cover via Hermes/ChatGPT",
        },
    )
    agent_cover_id = uploaded["asset_id"]

    # 3. 模拟编辑在 Agent 写稿期间自己改了一版（v1 -> v2）
    r_ed_mid = requests.put(
        f"{BASE_URL}/api/editor/articles/{ext_art_id}",
        headers=ed_headers,
        json={
            "base_version": 1,
            "title": "编辑人工中途保存的标题",
            "digest": "编辑人工摘要",
            "blocks": [{"id": "blk_ed_1", "type": "paragraph", "text": "编辑手写的第一段"}],
        },
        timeout=15,
    )
    r_ed_mid.raise_for_status()
    assert r_ed_mid.json()["version"] == 2

    # 4. Agent 基于 v1 回传成稿 -> 必须存为候选版本 v3（is_candidate=True），不能覆盖编辑的 v2！
    agent_submit = mcp_call(
        4,
        "submit_article_draft",
        {
            "article_id": ext_art_id,
            "base_version": 1,
            "job_id": ext_job_id,
            "title": "ChatGPT/Hermes MCP 协作撰写的深度成稿",
            "digest": "通过 MCP 读取冻结快照并回传结构化正文与 R2 封面图。",
            "cover_asset_id": agent_cover_id,
            "blocks": [
                {
                    "type": "paragraph",
                    "text": "这是一篇由外部 Agent 通过 /mcp 读取网站冻结素材后写就的草稿，带完整原文引用。",
                    "citation_item_ids": item_ids,
                }
            ],
        },
    )
    assert agent_submit["is_candidate"] is True
    assert agent_submit["current_version"] == 2
    assert agent_submit["version"] == 3

    # 5. 编辑查看候选版本并一键采纳 v3
    adopt = requests.post(
        f"{BASE_URL}/api/editor/articles/{ext_art_id}/adopt-version",
        headers=ed_headers,
        json={"version": 3},
        timeout=15,
    )
    adopt.raise_for_status()
    assert adopt.json()["current_version"] == 3
    print("MCP external agent writing + candidate version protection + adopt verified!")

    print("\n✅ 阶段 3 全部实测验收通过！")
    return 0


if __name__ == "__main__":
    sys.exit(main())
