"""微信兼容内联 HTML 渲染器。

设计原则（对应方案第 5 节）：
- 统一处理 HTML 转义、段落、标题、引用、图注与图片占位符（asset://<asset_id>）。
- 审稿阶段的证据标记（evidence / unverified）默认剥离，不写入正式微信稿；
  仅当编辑明确提供公开来源说明（public_sources）时才作为文末参考来源渲染。
- 优先复用本机 wechat-publisher skill 的 html_converter（处理 Markdown + 主题），
  同时内置零外部依赖的结构化正文块渲染器，保证服务迁移到任意主机都可直接运行。
"""

from __future__ import annotations

import hashlib
import html
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional


def render_blocks_to_wechat_html(
    blocks: List[Dict[str, Any]],
    *,
    asset_url_map: Optional[Dict[str, str]] = None,
    public_sources: Optional[List[Dict[str, str]]] = None,
    accent_color: str = "#1d4ed8",
) -> str:
    """将结构化正文块渲染为微信兼容的内联样式 HTML。"""
    asset_url_map = asset_url_map or {}
    parts: List[str] = [
        '<section style="font-family:-apple-system,BlinkMacSystemFont,\'PingFang SC\',\'Helvetica Neue\',sans-serif;'
        'font-size:15px;line-height:1.8;color:#1f2937;letter-spacing:0.3px;">'
    ]

    for block in blocks:
        btype = str(block.get("type") or "paragraph").lower()
        if btype == "heading":
            level = int(block.get("level") or 2)
            text = html.escape(str(block.get("text") or ""))
            if level <= 2:
                parts.append(
                    f'<h2 style="margin:26px 0 12px;padding-left:10px;border-left:4px solid {accent_color};'
                    f'font-size:18px;font-weight:700;color:#111827;line-height:1.4;">{text}</h2>'
                )
            else:
                parts.append(
                    f'<h3 style="margin:20px 0 8px;font-size:16px;font-weight:700;color:#1f2937;'
                    f'line-height:1.45;">{text}</h3>'
                )
        elif btype == "paragraph":
            text = html.escape(str(block.get("text") or ""))
            parts.append(f'<p style="margin:0 0 16px;text-align:justify;">{text}</p>')
        elif btype == "quote":
            text = html.escape(str(block.get("text") or ""))
            parts.append(
                f'<blockquote style="margin:18px 0;padding:12px 16px;background:#f8fafc;'
                f'border-left:3px solid {accent_color};color:#374151;font-size:14px;line-height:1.7;">'
                f"{text}</blockquote>"
            )
        elif btype == "list":
            items = block.get("items") or []
            li_html = "".join(
                f'<li style="margin:6px 0;">{html.escape(str(item))}</li>' for item in items
            )
            parts.append(f'<ul style="margin:12px 0 16px;padding-left:22px;">{li_html}</ul>')
        elif btype == "image":
            asset_id = str(block.get("asset_id") or "")
            raw_src = str(block.get("url") or (f"asset://{asset_id}" if asset_id else ""))
            resolved_src = asset_url_map.get(asset_id, raw_src)
            caption = html.escape(str(block.get("caption") or ""))
            alt = html.escape(str(block.get("alt") or caption or "配图"))
            img_tag = (
                f'<img src="{html.escape(resolved_src, quote=True)}" alt="{alt}" '
                'style="display:block;max-width:100%;height:auto;margin:0 auto;border-radius:6px;" />'
            )
            cap_tag = (
                f'<p style="margin:8px 0 0;text-align:center;font-size:12px;color:#6b7280;">{caption}</p>'
                if caption
                else ""
            )
            parts.append(f'<section style="margin:20px 0;text-align:center;">{img_tag}{cap_tag}</section>')
        elif btype == "divider":
            parts.append(
                '<p style="margin:22px 0;text-align:center;color:#9ca3af;letter-spacing:6px;">● ● ●</p>'
            )

    if public_sources:
        source_rows = []
        for idx, src in enumerate(public_sources, start=1):
            label = html.escape(str(src.get("title") or src.get("source") or f"来源 {idx}"))
            url = html.escape(str(src.get("url") or ""))
            line = f"[{idx}] {label}" + (f" ({url})" if url else "")
            source_rows.append(f'<p style="margin:4px 0;font-size:12px;color:#6b7280;word-break:break-all;">{line}</p>')
        parts.append(
            '<section style="margin-top:28px;padding-top:14px;border-top:1px solid #e5e7eb;">'
            '<p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#4b5563;">公开参考来源</p>'
            + "".join(source_rows)
            + "</section>"
        )

    parts.append("</section>")
    return "\n".join(parts)


def render_markdown_with_skill(
    markdown_text: str,
    *,
    theme: str = "refined-blue",
    skill_dir: Optional[Path] = None,
) -> Optional[str]:
    """如本机存在 wechat-publisher skill，尝试复用其 html_converter。"""
    if not skill_dir:
        return None
    scripts_dir = skill_dir / "scripts"
    converter_file = scripts_dir / "html_converter.py"
    if not converter_file.exists():
        return None

    scripts_str = str(scripts_dir)
    if scripts_str not in sys.path:
        sys.path.insert(0, scripts_str)
    try:
        import html_converter  # type: ignore

        return str(html_converter.convert_markdown_to_wechat_html(markdown_text, theme=theme))
    except Exception:
        return None


def replace_asset_placeholders(html_content: str, asset_url_map: Dict[str, str]) -> str:
    """将 HTML 中的 asset://<id> 替换为微信 CDN URL。"""
    if not asset_url_map:
        return html_content

    def _sub(match: re.Match[str]) -> str:
        asset_id = match.group(1)
        return asset_url_map.get(asset_id, match.group(0))

    return re.sub(r"asset://([A-Za-z0-9._-]+)", _sub, html_content)


def normalize_for_diff_hash(title: str, digest: str, content_html: str) -> str:
    """对标题、摘要与正文做规范化哈希，用于检测微信草稿箱远端是否被人工改过。"""
    compact_html = re.sub(r"\s+", " ", (content_html or "").strip())
    canonical = f"{(title or '').strip()}\n{(digest or '').strip()}\n{compact_html}"
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()
