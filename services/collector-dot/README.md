# ChatGPT Dot / MCP 接入

使用 Streamable HTTP 连接 `<MP_STUDIO_URL>/mcp`，并配置 `Authorization: Bearer <AGENT_API_TOKEN>`。通过 `tools/list` 可以查看新闻和写稿工具。

## 新闻搜索与回传

1. 调用 `list_active_subscriptions` 查圈子 ID，每轮用 `get_collection_guide({circle_id})` 读取采集指南。
2. 自主选择网页搜索、X 浏览、官方站点、RSS 或其他可用搜索方式，按用户指定范围查找新闻。指南中的方式可作为起点。
3. 用 `submit_news_items({circle_id, items, run_id, source_observations})` 回传新闻及采集观测，让后续 Agent 复用已验证的方式。请求字段见 [Agent 接入手册](../../AGENTS.md#自主搜索与新闻回传)。

如需定时，使用 Dot 自己的自动化按用户指定频率执行以上步骤。

## 写稿配图

用 `list_writing_jobs` 查看待写选题，或用 `get_topic_snapshot` 读取指定稿件的冻结材料。用 `upload_article_asset` 上传配图，用 `submit_article_draft` 提交带来源引用的稿件。

字段与完整操作见 [Agent 接入手册](../../AGENTS.md)。
