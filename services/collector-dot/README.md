# ChatGPT Dot / MCP 接入

使用 Streamable HTTP 连接 `<MP_STUDIO_URL>/mcp`，并配置 `Authorization: Bearer <AGENT_API_TOKEN>`。通过 `tools/list` 可以查看新闻和写稿工具。

## 新闻搜索与回传

1. 调用 `list_active_subscriptions` 读取可用圈子、关键词和参考来源。
2. 自主选择网页搜索、X 浏览、官方站点、RSS 或其他可用搜索方式，按用户指定范围查找新闻。
3. 将原文 URL、标题、摘要、可确认的 UTC 时间和原文证据整理为 `items`。用 `submit_news_items({circle_id, items})` 直接回传。Studio 按圈子规则筛选、按原文链接去重并聚合事件。

如需定时，使用 Dot 自己的自动化按用户指定频率执行以上步骤。

## 写稿配图

用 `list_writing_jobs` 查看待写选题，或用 `get_topic_snapshot` 读取指定稿件的冻结材料。用 `upload_article_asset` 上传配图，用 `submit_article_draft` 提交带来源引用的稿件。

字段与完整操作见 [Agent 接入手册](../../AGENTS.md)。
