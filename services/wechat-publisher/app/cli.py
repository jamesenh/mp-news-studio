"""微信发布服务命令行入口。

用法（在 services/wechat-publisher 目录下）：
  python -m app.cli probe [--account default]
  python -m app.cli serve [--host 127.0.0.1] [--port 8788]
  python -m app.cli ops [--limit 20]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys

import uvicorn

from .config import get_settings
from .service import WeChatPublishService


def main() -> int:
    parser = argparse.ArgumentParser(description="新闻公众号发布站 — 微信发布服务 CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_probe = sub.add_parser("probe", help="探测当前出口 IP 与公众号接口权限（只读）")
    p_probe.add_argument("--account", default=None, help="公众号配置 key（默认使用 default 账号）")

    p_serve = sub.add_parser("serve", help="启动 HTTP 发布服务")
    p_serve.add_argument("--host", default=None)
    p_serve.add_argument("--port", type=int, default=None)

    p_ops = sub.add_parser("ops", help="查看最近的持久化操作记录")
    p_ops.add_argument("--limit", type=int, default=20)

    p_worker = sub.add_parser("worker", help="连接云端站点拉取并执行微信草稿同步任务")
    p_worker.add_argument("--studio-url", required=True, help="站点地址，例如 https://mp.example.com")
    p_worker.add_argument("--token", required=True, help="PUBLISHER_API_TOKEN")
    p_worker.add_argument("--once", action="store_true", help="仅拉取执行一次即退出")
    p_worker.add_argument("--interval", type=int, default=5, help="常驻轮询间隔（秒）")

    p_handoff = sub.add_parser("draft-handoff", help="执行一个 Studio 微信草稿交接，不处理队列")
    p_handoff.add_argument("--ticket", required=True, help="Studio 提供的单稿交接票据")

    args = parser.parse_args()
    if args.command == "draft-handoff":
        from .bridge import CloudPublishBridge

        site = os.getenv("MP_STUDIO_URL", "").strip()
        token = os.getenv("PUBLISHER_API_TOKEN", "").strip()
        if not site or not token:
            result = {"status": "blocked", "error_code": "PUBLISHER_HOST_NOT_CONFIGURED"}
        elif len(args.ticket) > 4096 or not re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}", args.ticket):
            result = {"status": "blocked", "error_code": "INVALID_HANDOFF_FORMAT"}
        else:
            try:
                result = CloudPublishBridge(studio_url=site, publisher_token=token, require_existing_store=True).run_handoff(args.ticket)
            except FileNotFoundError:
                result = {"status": "blocked", "error_code": "EXISTING_PUBLISHER_STORE_REQUIRED"}
            except Exception:
                result = {"status": "unconfirmed", "error_code": "STUDIO_RESULT_UNCONFIRMED_DO_NOT_RETRY"}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0 if result.get("status") == "succeeded" else 1

    settings = get_settings()

    if args.command == "worker":
        from .bridge import CloudPublishBridge

        bridge = CloudPublishBridge(studio_url=args.studio_url, publisher_token=args.token)
        if args.once:
            res = bridge.run_once()
            print(json.dumps(res or {"idle": True}, ensure_ascii=False, indent=2))
        else:
            bridge.run_loop(interval_sec=args.interval)
        return 0

    if args.command == "probe":
        svc = WeChatPublishService(settings=settings)
        report = svc.probe_account(args.account)
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0

    if args.command == "ops":
        svc = WeChatPublishService(settings=settings)
        print(json.dumps(svc.store.list_operations(limit=args.limit), ensure_ascii=False, indent=2))
        return 0

    if args.command == "serve":
        host = args.host or settings.host
        port = args.port or settings.port
        uvicorn.run("app.server:app", host=host, port=port, reload=False)
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
