#!/usr/bin/env python3
"""阶段 4 线上端到端验收脚本：
1. 验证新版前端（浅色/暗色模式、双主视图、无顶部密码框）已上线
2. 验证发布者最小权限隔离（PUBLISHER_API_TOKEN 不可调编辑接口，AGENT_API_TOKEN 不可领发布操作）
3. 端到端闭环：
   - 编辑端提交 draft_add + 重复点击幂等防重（只产生 1 笔操作）
   - 本地微信发布服务 worker (--once) 拉取操作、下载 R2 私有图、真实同步到目标微信草稿箱并回写 media_id
   - 编辑改稿保存新版本后提交 draft_update -> 本地 worker 原地更新同一草稿 media_id 并回写成功
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Dict

import requests


ROOT = Path(__file__).resolve().parent.parent.parent.parent
SECRETS_FILE = ROOT / "apps" / "studio" / ".env.secrets"
PUBLISHER_DIR = ROOT / "services" / "wechat-publisher"
BASE_URL = os.getenv("MP_STUDIO_URL", "https://mp.example.com").rstrip("/")
ACCOUNT_KEY = os.getenv("MP_DEFAULT_WECHAT_ACCOUNT", "default")


def load_secrets() -> Dict[str, str]:
    out: Dict[str, str] = {}
    for line in SECRETS_FILE.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = v.strip()
    return out


def run_local_worker_once(pub_token: str) -> dict:
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "app.cli",
            "worker",
            "--studio-url",
            BASE_URL,
            "--token",
            pub_token,
            "--once",
        ],
        cwd=str(PUBLISHER_DIR),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Local publisher worker failed: {proc.stderr}\n{proc.stdout}")
    return json.loads(proc.stdout)


def main() -> int:
    secrets = load_secrets()
    ed_headers = {"Authorization": f"Bearer {secrets['EDITOR_API_TOKEN']}", "Content-Type": "application/json"}
    ag_headers = {"Authorization": f"Bearer {secrets['AGENT_API_TOKEN']}", "Content-Type": "application/json"}
    pub_headers = {"Authorization": f"Bearer {secrets['PUBLISHER_API_TOKEN']}", "Content-Type": "application/json"}

    print("=== [1/4] 校验新版 UI 与健康检查 ===")
    health = requests.get(f"{BASE_URL}/health", timeout=15).json()
    html = requests.get(f"{BASE_URL}/", timeout=15).text
    assert health["stage"] == "phase-4-full-loop"
    assert 'data-theme' in html and "情报流" in html and "稿件与预览" in html and "存入微信草稿箱" in html
    print("Health & new UI verified:", json.dumps(health, ensure_ascii=False))

    print("\n=== [2/4] 校验发布者角色最小权限隔离 ===")
    r1 = requests.get(f"{BASE_URL}/api/editor/circles", headers=pub_headers, timeout=15)
    r2 = requests.post(f"{BASE_URL}/api/publisher/operations/claim", headers=ag_headers, json={}, timeout=15)
    assert r1.status_code == 403 and r2.status_code == 403
    print("Role isolation verified: publisher->editor=403, agent->publisher=403")

    print("\n=== [3/4] 网页提交存入草稿箱 + 防重点击 + 本地发布服务拉取同步到微信草稿箱 ===")
    articles = requests.get(f"{BASE_URL}/api/editor/articles?limit=10", headers=ed_headers, timeout=15).json()["articles"]
    assert len(articles) >= 1
    target = articles[0]
    article_id = target["id"]
    ver = target["current_version"]
    print(f"Target article: {article_id} (v{ver}) - {target.get('title')}")

    op1 = requests.post(
        f"{BASE_URL}/api/editor/articles/{article_id}/publish",
        headers=ed_headers,
        json={"account_key": ACCOUNT_KEY, "article_version": ver, "action": "draft_add"},
        timeout=15,
    )
    assert op1.status_code == 202
    op1_data = op1.json()

    # 重复点击：必须命中 idempotent_replay=True，且返回同一笔操作 ID
    op2 = requests.post(
        f"{BASE_URL}/api/editor/articles/{article_id}/publish",
        headers=ed_headers,
        json={"account_key": ACCOUNT_KEY, "article_version": ver, "action": "draft_add"},
        timeout=15,
    )
    assert op2.status_code == 202
    op2_data = op2.json()
    assert op2_data["idempotent_replay"] is True and op2_data["id"] == op1_data["id"]
    print(f"Idempotency verified: op_id={op1_data['id']}, replay={op2_data['idempotent_replay']}")

    # 启动本机微信发布服务拉取执行一次
    w1 = run_local_worker_once(secrets["PUBLISHER_API_TOKEN"])
    print("Local worker draft_add report:", json.dumps(w1, ensure_ascii=False, indent=2))
    assert w1["reported"]["status"] == "succeeded"
    media_id = w1["reported"]["draft_media_id"]
    assert media_id

    print("\n=== [4/4] 修改稿件保存新版本 -> 提交更新已同步草稿 -> 验证更新同一 media_id ===")
    detail = requests.get(f"{BASE_URL}/api/editor/articles/{article_id}", headers=ed_headers, timeout=15).json()
    cur = detail["current"]
    upd_art = requests.put(
        f"{BASE_URL}/api/editor/articles/{article_id}",
        headers=ed_headers,
        json={
            "base_version": detail["current_version"],
            "title": (cur["title"][:44] + "（已修订）"),
            "digest": cur["digest"],
            "cover_asset_id": cur["cover_asset_id"],
            "blocks": cur["blocks"],
        },
        timeout=15,
    )
    upd_art.raise_for_status()
    new_ver = upd_art.json()["version"]

    op_upd = requests.post(
        f"{BASE_URL}/api/editor/articles/{article_id}/publish",
        headers=ed_headers,
        json={"account_key": ACCOUNT_KEY, "article_version": new_ver, "action": "draft_update"},
        timeout=15,
    )
    assert op_upd.status_code == 202

    w2 = run_local_worker_once(secrets["PUBLISHER_API_TOKEN"])
    print("Local worker draft_update report:", json.dumps(w2, ensure_ascii=False, indent=2))
    assert w2["reported"]["status"] == "succeeded"
    assert w2["reported"]["draft_media_id"] == media_id

    print(f"\n✅ 阶段 4 全链路闭环验收通过！同一微信草稿 media_id={media_id} 已完成首次同步与修订更新。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
