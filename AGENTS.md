# AGENTS.md — Agent 接入与运行手册

Cloudflare Studio 提供圈子配置、新闻入库、写稿协作和微信草稿同步队列。Hermes、ChatGPT Dot 和其他 Agent 在各自环境里搜索并回传新闻。

## 连接 Studio

- `MP_STUDIO_URL` 是站点地址。先访问 `/health` 确认连通。
- `MP_AGENT_API_TOKEN` 对应站点的 `AGENT_API_TOKEN`。访问 Agent HTTP 接口或 Streamable HTTP MCP `/mcp` 时使用 `Authorization: Bearer <token>`。
- 只询问缺失的连接信息。用环境变量或密钥库保存 token，禁止提交 `.env`、`.env.local`、`.env.secrets`、`wechat-publisher.yaml` 或 `*.db`。采集端只使用 `AGENT_API_TOKEN`，编辑和微信发布凭据分别由对应角色使用。

## 自主搜索与新闻回传

1. 调用 MCP `list_active_subscriptions` 或 HTTP `GET /api/agent/subscriptions`，确认目标圈子的 `id`。每轮先调用 `get_collection_guide({"circle_id":"..."})` 或 HTTP `GET /api/agent/circles/{id}/collection-guide`，读取圈子规则、回传要求（`submission_guidance`）、已验证的采集方式和备用订阅。返回默认最多 6 条采集方式，可用 `methods` 按 `feed`、`api`、`browser`、`web_search` 筛选（HTTP 示例 `?methods=feed,api&limit=6`），`limit` 最大为 8。
2. 根据用户指定的主题、时段和频率，在 Agent 自己的环境里搜索。按自身能力选用指南。遇到 `query_template` 时，将 `{topic}` 替换为本轮关键词。也可以主动寻找指南之外的来源。需要定时采集时，在 Agent 侧安排运行。
3. 选取相关报道。回传可核查的原文 URL 和事实标题，有条件时附上简短摘要及原文证据。回传的标题、摘要等自行撰写的内容优先使用简体中文，技术术语、产品名、项目名等可保留原文。发布时间用 ISO 8601 UTC，无法确认时填 `null`。证据 `quote` 按原文摘录，`locator` 写出出处。
4. 调用 MCP `submit_news_items` 或 HTTP `POST /api/agent/news/items`，提交 `circle_id` 和 `items`。把这轮实际试过且值得复用或更新的采集方式放入 `source_observations`，每轮最多 12 条。为本轮生成唯一 `run_id`，网络重试时沿用。只回传观测时使用 `items: []`。

示例请求体：

```json
{
  "circle_id": "<从圈子列表取得的 id>",
  "run_id": "run-20261128-82ad0887",
  "items": [
    {
      "url": "https://example.org/news/project-release",
      "title": "项目发布新版开发工具",
      "summary": "新版加入命令行调试功能。",
      "published_at": null,
      "coverage": "summary_only",
      "evidence": [{"quote": "This release adds CLI debugging.", "locator": "Release notes"}]
    }
  ],
  "source_observations": [
    {
      "source_name": "Hacker News",
      "method": "api",
      "endpoint": "https://hn.algolia.com/api/v1/search_by_date",
      "query_template": {"query": "{topic}", "tags": "story"},
      "query_used": "CLI debugging",
      "outcome": "found",
      "result_url": "https://example.org/news/project-release"
    }
  ]
}
```

每条必填 `url` 和 `title`。`coverage` 可用 `full`、`summary_only`、`title_only`。Studio 根据目标圈子的规则筛选标题和摘要，按原文 URL 规范化去重并聚合同一事件。同一材料可出现在多个圈子，重复提交会复用已有材料。

每条观测必填 `source_name`、`method`、`endpoint`、`outcome`。`found` 表示找到相关线索，`no_updates` 表示入口可用但本轮无相关更新，`access_blocked` 表示当前环境无法访问，`error` 表示尝试失败。`query_template` 写固定参数和可替换的 `{topic}`，`query_used` 写本轮实际关键词。入口、参数及结果 URL 只填可共享的信息，凭据留在 Agent 环境。可用 `X-Agent-Id` 请求头标注调用方。

Studio 按圈子、运行 ID 和采集方式去重观测，从最近 30 天的验证生成指南。相同入口、采集方式和查询模板会累积到同一条采集方式。请求返回 `source_observations.recorded` 和 `source_observations.duplicates`。单独回传新闻时可省略 `run_id` 和 `source_observations`。

已有定时采集配置应切换到上述流程。Hermes 如需读取 RSS，可选用 [RSS/Atom 脚本](services/collector-hermes/README.md)。Dot 可直接使用自己的浏览器和搜索工具。

## 按需写稿与配图

1. 调用 `list_writing_jobs({"status":"awaiting_agent"})` 查看待写任务，或通过 `get_topic_snapshot({"article_id":"..."})` 读取指定稿件。
2. 按冻结选题和 `topic.writing_requirements` 写稿。以冻结材料中的原文链接、日期、摘要和摘录为事实依据，为事实段落附上 `citation_item_ids`，把待核实或矛盾的说法放进 `needs_verification`。
3. 按需调用 `upload_article_asset` 上传 PNG/JPEG，使用返回的 `asset_id`。
4. 调用 `submit_article_draft` 提交 `article_id`、`base_version`、`title`、`digest`、`blocks`，有封面时附 `cover_asset_id`，有写稿任务时附 `job_id`。遇到并发编辑，站点会保存候选版本供编辑选择。

HTTP 对应接口为 `GET /api/agent/writing/jobs`、`GET /api/agent/articles/{id}/snapshot`、`POST /api/agent/articles/{id}/assets`、`POST /api/agent/articles/{id}/draft`。

## 按审稿建议改稿

1. 根据 Studio 生成的改稿指令，调用 `get_topic_snapshot({"article_id":"...","version":2})` 读取 `requested_draft`。以该版本为底稿，并按本轮明确调整的要求执行。
2. 用正文块的 `block_id` 和块序号定位段落或图片。需要查看原图时调用 `get_article_asset({"article_id":"...","asset_id":"..."})`。需要换图时上传新图，并更新对应的素材 ID。
3. 用 `submit_article_draft` 回传完整稿件，传入指令指定的 `base_version` 和 `as_candidate: true`，供编辑预览和采纳。

HTTP 读取指定版本使用 `GET /api/agent/articles/{id}/snapshot?version=2`，查看原图使用 `GET /api/agent/articles/{id}/assets/{asset_id}`。

## 可选的微信草稿同步服务

仅在用户要求配置微信同步时使用 `services/wechat-publisher`。服务运行在微信 MP IP 白名单内，通过独立的 `PUBLISHER_API_TOKEN` 连接 Studio，微信 AppID 和 AppSecret 保存在本地发布端。配置后运行 `python -m app.cli probe`，再按[发布服务指南](services/wechat-publisher/README.md)启动监听。
