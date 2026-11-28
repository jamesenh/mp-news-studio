# ChatGPT Dot / MCP 接入指南（采集 + 写稿配图双能力）

站点在同一个 Cloudflare Worker 上暴露标准 **Streamable HTTP MCP** 端点（`<MP_STUDIO_URL>/mcp`），供 **ChatGPT Dot** 与 **Hermes** 直接接入：
- 定时采集 **X 平台 AI 动态** 等需要云端浏览器 / 联网理解的来源；
- 读取你在手机/电脑上勾选并冻结的选题快照，完成写稿与配图并回传至网站。

## 1. MCP 连接参数

- **MCP Server URL**：`https://<你的域名>/mcp`
- **认证 Header**：`Authorization: Bearer <AGENT_API_TOKEN>`（独立 Agent 角色密钥，仅具采集与写稿协作权限）

## 2. 暴露的 8 个 MCP 工具

### 新闻采集
1. `claim_collection_job`：原子领取一个待采集任务（Dot 传 `capabilities: ["dot", "x_platform"]`）
2. `submit_collection_items`：按 `batch_id` 幂等回传线索，自动链接规范化去重与事件聚合
3. `finish_collection_job`：确认任务成功（推进时间窗游标）或失败（保留可恢复进度）
4. `list_active_subscriptions`：只读查看当前圈子与来源配置

### 写稿与配图协作
5. `list_writing_jobs`：查看等待外部 Agent 执笔的选题（`status: "awaiting_agent"`）
6. `get_topic_snapshot`：读取指定稿件（`article_id`）的冻结角度、原文链接与证据摘录快照
7. `upload_article_asset`：上传 Base64 封面或正文配图到私有 R2 桶，返回稳定 `asset_id`
8. `submit_article_draft`：回传结构化正文块（保留 `citation_item_ids`）；若期间编辑手工改稿，自动存为**候选版本**绝不覆盖人工修改

完整自动化提示词与操作规范见仓库根目录 [AGENTS.md](../../AGENTS.md)。
