# Hermes 新闻采集

Hermes 可用网页搜索、浏览器、RSS/Atom、新闻 API 或其他可用工具自行采集。按仓库的 [Agent 接入手册](../../AGENTS.md) 选择圈子，每轮读取共享采集指南，再通过 MCP `submit_news_items` 或 HTTP `POST /api/agent/news/items` 回传新闻和采集观测。

需要定时运行时，在 Hermes 侧配置搜索范围、频率和回传步骤。

## 可选的 RSS/Atom 脚本

适用于已经确定 feed 地址的采集。使用 Python 3.10+，安装 `requests`，并在 Hermes 的环境变量中配置 `MP_STUDIO_URL`、`MP_AGENT_API_TOKEN` 和 `MP_CIRCLE_ID`。通过 `list_active_subscriptions` 或 `GET /api/agent/subscriptions` 查询圈子 ID。

```bash
pip install requests
python3 services/collector-hermes/collector.py \
  --feed https://example.org/news/rss.xml \
  --feed https://example.com/releases.atom
```

脚本逐个读取 feed，回传标题、链接、可确认的时间和摘要。可以重复传入 `--feed`，用 `--max-items` 调整每个 feed 读取的条数，默认 15 条。重跑时 Studio 按 URL 去重。
