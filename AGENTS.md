# AGENTS.md — Agent 接入与运行手册

Cloudflare Studio 提供圈子配置、新闻入库、写稿协作和微信草稿同步队列。Hermes、ChatGPT Dot 和其他 Agent 在各自环境里搜索并回传新闻。

## 连接 Studio

- `MP_STUDIO_URL` 是站点地址。先访问 `/health` 确认连通。
- `MP_AGENT_API_TOKEN` 对应站点的 `AGENT_API_TOKEN`。访问 Agent HTTP 接口或 Streamable HTTP MCP `/mcp` 时使用 `Authorization: Bearer <token>`。
- 只询问缺失的连接信息。用环境变量或密钥库保存 token，禁止提交 `.env`、`.env.local`、`.env.secrets`、`wechat-publisher.yaml` 或 `*.db`。采集端只使用 `AGENT_API_TOKEN`，编辑和微信发布凭据分别由对应角色使用。

## 自主搜索与新闻回传

1. 调用 MCP `list_active_subscriptions` 或 HTTP `GET /api/agent/subscriptions`，确认目标圈子的 `id`、描述和关键词。启用的订阅来源、账号清单及附加说明可作为搜索参考。
2. 根据用户指定的主题、时段和频率，在 Agent 自己的环境里搜索。可用网页搜索、浏览器、社交平台、RSS、新闻 API 或其他可用能力，也可以组合使用。需要定时采集时，在 Agent 侧安排运行。
3. 选取相关报道。回传可核查的原文 URL 和事实标题，有条件时附上简短摘要及原文证据。发布时间用 ISO 8601 UTC，无法确认时填 `null`。证据须为原文摘录，`locator` 写出出处。
4. 调用 MCP `submit_news_items` 或 HTTP `POST /api/agent/news/items`，提交 `circle_id` 和 `items`。搜索结束即可回传，整个流程无需领任务、租约或续期。没有相关结果时可以结束本次运行。

示例请求体：

```json
{
  "circle_id": "<从圈子列表取得的 id>",
  "items": [
    {
      "url": "https://example.org/news/project-release",
      "title": "项目发布新版开发工具",
      "summary": "新版加入命令行调试功能。",
      "published_at": null,
      "coverage": "summary_only",
      "evidence": [{"quote": "This release adds CLI debugging.", "locator": "Release notes"}]
    }
  ]
}
```

每条必填 `url` 和 `title`。`coverage` 可用 `full`、`summary_only`、`title_only`。Studio 根据目标圈子的规则筛选标题和摘要，按原文 URL 规范化去重并聚合同一事件。同一材料可出现在多个圈子，重复提交会复用已有材料。

已有定时采集配置应切换到上述流程。Hermes 如需读取 RSS，可选用 [RSS/Atom 脚本](services/collector-hermes/README.md)。Dot 可直接使用自己的浏览器和搜索工具。

## 按需写稿与配图

1. 调用 `list_writing_jobs({"status":"awaiting_agent"})` 查看待写任务，或通过 `get_topic_snapshot({"article_id":"..."})` 读取指定稿件。
2. 按冻结选题写稿。以冻结材料中的原文链接、日期、摘要和摘录为事实依据，为事实段落附上 `citation_item_ids`，把待核实或矛盾的说法放进 `needs_verification`。
3. 按需调用 `upload_article_asset` 上传 PNG/JPEG，使用返回的 `asset_id`。
4. 调用 `submit_article_draft` 提交 `article_id`、`base_version`、`title`、`digest`、`blocks`，有封面时附 `cover_asset_id`，有写稿任务时附 `job_id`。遇到并发编辑，站点会保存候选版本供编辑选择。

HTTP 对应接口为 `GET /api/agent/writing/jobs`、`GET /api/agent/articles/{id}/snapshot`、`POST /api/agent/articles/{id}/assets`、`POST /api/agent/articles/{id}/draft`。

## 可选的微信草稿同步服务

仅在用户要求配置微信同步时使用 `services/wechat-publisher`。服务运行在微信 MP IP 白名单内，通过独立的 `PUBLISHER_API_TOKEN` 连接 Studio，微信 AppID 和 AppSecret 保存在本地发布端。配置后运行 `python -m app.cli probe`，再按[发布服务指南](services/wechat-publisher/README.md)启动监听。
