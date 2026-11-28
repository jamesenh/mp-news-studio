"""阶段 1 验收脚本：生成 1 张封面图 (900x383) + 1 张正文图 (800x450)，
走完整的最小微信发布服务，验证：
1. 当前出口 IP 与账号权限探测（stable_token / material / draft / freepublish）
2. 含 1 张封面图 + 1 张正文图的测试稿同步到微信草稿箱（draft/add）
3. 相同幂等键重复调用不产生重复草稿（idempotent_replay=True）
4. 通过 draft/get 回读远端草稿，校验标题与微信正文图片 URL 已正确替换写入
"""

from __future__ import annotations

import argparse
import io
import json
import sys
from datetime import datetime, timezone, timedelta
from pathlib import Path

from PIL import Image, ImageDraw

SERVICE_ROOT = Path(__file__).resolve().parent.parent
if str(SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVICE_ROOT))

from app.config import get_account, get_settings
from app.service import AssetInput, DraftSyncRequest, WeChatPublishService


def _make_test_image(width: int, height: int, bg_rgb: tuple[int, int, int], accent_rgb: tuple[int, int, int], lines: list[str], fmt: str) -> bytes:
    img = Image.new("RGB", (width, height), bg_rgb)
    draw = ImageDraw.Draw(img)

    # 简洁几何装饰框，保证纯 ASCII 渲染清晰无字体缺失问题
    draw.rectangle([24, 24, width - 24, height - 24], outline=accent_rgb, width=4)
    draw.rectangle([42, 42, width - 42, 110], fill=accent_rgb)

    y = 68
    for idx, text in enumerate(lines):
        color = (255, 255, 255) if idx == 0 else (30, 41, 59)
        draw.text((64, y), text, fill=color)
        y += 56 if idx == 0 else 36

    buf = io.BytesIO()
    if fmt.upper() == "JPEG":
        img.save(buf, format="JPEG", quality=90)
    else:
        img.save(buf, format="PNG")
    return buf.getvalue()


def main() -> int:
    parser = argparse.ArgumentParser(description="阶段 1 微信草稿箱链路验收测试")
    parser.add_argument("--account", default=None, help="账号 key，默认读配置 default")
    parser.add_argument("--tag", default=None, help="自定义测试标签（默认按北京时间生成）")
    args = parser.parse_args()

    settings = get_settings()
    svc = WeChatPublishService(settings=settings)
    account = get_account(args.account, settings)

    bj_now = datetime.now(timezone(timedelta(hours=8)))
    tag = args.tag or bj_now.strftime("%Y%m%d-%H%M%S")

    print("=== [1/4] 探测出口 IP 与账号接口权限 ===")
    probe = svc.probe_account(account.key)
    print(json.dumps(probe, ensure_ascii=False, indent=2))
    if "draft_add" not in probe.get("allowed_actions", []):
        print("ERROR: 当前账号未通过草稿箱权限探测，终止验收。", file=sys.stderr)
        return 2

    print("\n=== [2/4] 生成测试封面 (900x383 JPEG) 与正文图 (800x450 PNG) 并同步草稿箱 ===")
    cover_bytes = _make_test_image(
        900,
        383,
        bg_rgb=(241, 245, 249),
        accent_rgb=(29, 78, 216),
        lines=[
            f"MP STUDIO PHASE-1 COVER  [{tag}]",
            "Target: MP News Studio  |  Mode: WeChat Draft Sync",
            "Verification: 900x383 Permanent Thumb Material + Inline Image",
        ],
        fmt="JPEG",
    )
    body_img_bytes = _make_test_image(
        800,
        450,
        bg_rgb=(248, 250, 252),
        accent_rgb=(15, 118, 110),
        lines=[
            f"INLINE BODY IMAGE  [{tag}]",
            "Uploaded via /cgi-bin/media/uploadimg (WeChat CDN HTTPS)",
            "Placeholder asset://img-smoke-01 replaced automatically",
        ],
        fmt="PNG",
    )

    article_id = f"smoke-phase1-{tag}"
    title = f"[阶段1验收] 微信草稿链路连通测试 ({bj_now.strftime('%m-%d %H:%M')})"
    digest = "验证 stable_token、封面永久素材、正文图 uploadimg 与草稿写入及幂等保护。"

    req = DraftSyncRequest(
        account_key=account.key,
        article_id=article_id,
        article_version=1,
        title=title,
        author=account.author or account.name,
        digest=digest,
        cover=AssetInput(
            asset_id="cover-smoke",
            filename=f"cover-{tag}.jpg",
            mime_type="image/jpeg",
            content_bytes=cover_bytes,
        ),
        body_assets=[
            AssetInput(
                asset_id="img-smoke-01",
                filename=f"body-{tag}.png",
                mime_type="image/png",
                content_bytes=body_img_bytes,
            )
        ],
        blocks=[
            {"type": "heading", "level": 2, "text": "阶段 1 微信发布链路验收说明"},
            {
                "type": "paragraph",
                "text": f"本测试草稿由新闻公众号发布站独立微信发布服务生成，用于核对标题、正文排版、封面图与正文插图是否完整同步到目标公众号草稿箱。测试批次：{tag}。",
            },
            {
                "type": "image",
                "asset_id": "img-smoke-01",
                "caption": "图 1：通过 /cgi-bin/media/uploadimg 上传并自动替换的正文测试配图",
            },
            {
                "type": "quote",
                "text": "当前账号按阶段 1 策略仅写入草稿箱，不会触发直接发表或粉丝群发。",
            },
        ],
        public_sources=[
            {"title": "新闻公众号发布站阶段 1 验收测试", "url": "https://example.com"}
        ],
    )

    first_res = svc.sync_draft(req)
    print(json.dumps(first_res, ensure_ascii=False, indent=2))
    if first_res.get("status") != "succeeded" or not first_res.get("draft_media_id"):
        print("ERROR: 首次同步草稿箱失败。", file=sys.stderr)
        return 3

    media_id = first_res["draft_media_id"]

    print("\n=== [3/4] 验证同幂等键重复提交（应命中 idempotent_replay 且返回同一 media_id） ===")
    second_res = svc.sync_draft(req)
    replay_ok = (
        second_res.get("idempotent_replay") is True
        and second_res.get("draft_media_id") == media_id
        and second_res.get("id") == first_res.get("id")
    )
    print(
        json.dumps(
            {
                "replay_ok": replay_ok,
                "first_op_id": first_res.get("id"),
                "second_op_id": second_res.get("id"),
                "draft_media_id": second_res.get("draft_media_id"),
                "idempotent_replay": second_res.get("idempotent_replay"),
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    if not replay_ok:
        print("ERROR: 幂等回放校验未通过。", file=sys.stderr)
        return 4

    print("\n=== [4/4] 调用 draft/get 回读远端草稿，校验标题与微信图片 URL ===")
    remote = svc.client.get_draft(account, media_id)
    item = (remote.get("news_item") or [{}])[0]
    remote_content = str(item.get("content") or "")
    body_wechat_url = (first_res.get("result") or {}).get("body_images", {}).get("img-smoke-01", "")
    readback_summary = {
        "draft_media_id": media_id,
        "remote_title": item.get("title"),
        "title_matches": item.get("title") == title,
        "thumb_media_id_present": bool(item.get("thumb_media_id")),
        "body_image_url_present": bool(body_wechat_url) and ("mmbiz.qpic.cn" in remote_content or body_wechat_url in remote_content),
        "no_unresolved_asset_placeholder": "asset://" not in remote_content,
        "remote_content_length": len(remote_content),
    }
    print(json.dumps(readback_summary, ensure_ascii=False, indent=2))

    if not (
        readback_summary["title_matches"]
        and readback_summary["thumb_media_id_present"]
        and readback_summary["body_image_url_present"]
        and readback_summary["no_unresolved_asset_placeholder"]
    ):
        print("ERROR: 远端草稿回读校验失败。", file=sys.stderr)
        return 5

    print("\n✅ 阶段 1 验收通过！请登录微信公众平台草稿箱查看并核对测试稿。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
