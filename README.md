# 新闻公众号发布站 (MP News Studio)

面向个人编辑与 AI Agent 协作的开源新闻情报阅读台与微信公众号发布工作站：
**Cloudflare Workers + D1 + R2 + Workflows** 负责情报聚合、跨端阅读、选题快照与版本管理；**Hermes / ChatGPT Dot** 通过 HTTP 与 **MCP** 负责新闻采集、写稿与配图；独立本地服务负责在微信白名单 IP 出口完成草稿箱同步与更新。

```mermaid
flowchart LR
    Agent["Hermes / ChatGPT Dot 等 Agent"] -->|自主搜索| Sources["网页、RSS、社交平台、新闻 API"]
    Agent -->|HTTP / MCP 回传新闻| Studio["Cloudflare Studio"]
    Editor["编辑"] <-->|阅读、选题、审稿| Studio
    Studio --> D1["D1 新闻与稿件"]
    Studio --> Workflows["Workflows 写稿与配图"]
    Workflows --> R2["R2 私有素材库"]
    Bridge["微信发布服务"] -->|读取草稿同步请求| Studio
    Bridge --> MP["微信公众号草稿箱"]
```

## 核心特性

- **情报流阅读与事件聚合（PC & 手机端 + 浅色/暗色模式）**：按圈子、时间、来源类型筛选，自动清理链接跟踪参数去重、聚合多源报道、标注「发布时间未知」，支持手动合并与拆分事件。
- **Agent 自主搜索与新闻回传**：Hermes、ChatGPT Dot 等 Agent 每轮读取圈子的共享采集指南，自行选择网页搜索、浏览器、RSS / Atom 或新闻 API。提交新闻时可附上采集观测，验证过的方式会自动进入指南，供下一轮 Agent 复用。
- **Agent 协作写稿 + 站内 Workflows 双引擎**：
  - 手机刷新闻勾选素材 → 一键**冻结原文快照**交给 Hermes / ChatGPT Dot 写稿配图，并回传至私有 R2 与版本库；
  - 也支持接入任意 **OpenAI 兼容文字/生图接口**，通过 Cloudflare Workflows 在后台一键生成、单段重写与单图独立重做；
  - 内置**乐观锁冲突保护**与**候选版本机制**（后台或 Agent 写稿期间你手工改过稿，回传结果自动成为候选版本，绝不覆盖人工修改）。
- **安全隔离与微信草稿箱同步**：
  - 三组独立角色密钥（`EDITOR_API_TOKEN` / `AGENT_API_TOKEN` / `PUBLISHER_API_TOKEN`），可叠加 Cloudflare Access；
  - 微信 `AppSecret` 仅保存在独立发布服务（`services/wechat-publisher/`），使用 `stable_token`、支持原草稿更新冲突检测与幂等防重。

---

## 直接丢给 Hermes / ChatGPT Dot 的自助配置提示词

把本仓库地址与你的站点地址、Token 发给对应 Agent，它们会读取 [AGENTS.md](./AGENTS.md) 自动完成安装与配置：

### 给 Hermes 的安装提示词
```text
请阅读仓库 <你的 GitHub 仓库地址> 中的 AGENTS.md 和 services/collector-hermes/README.md，帮我完成新闻公众号发布站的 Hermes 采集端与 MCP 协作配置：
1. 站点地址 MP_STUDIO_URL=<https://你的域名>
2. 采集身份令牌 MP_AGENT_API_TOKEN=<你的 AGENT_API_TOKEN>
请查询可用圈子和关键词，选择合适的搜索方式采集新闻并直接回传，先验证一轮入库。需要定时运行时按我指定的频率配置 Hermes 定时任务，写稿和传图可接入 <https://你的域名>/mcp。
回传的标题和摘要优先使用简体中文，技术术语、产品名和项目名可保留原文。证据摘录保持原文。
```

### 给 ChatGPT Dot 的安装提示词
```text
请阅读仓库 <你的 GitHub 仓库地址> 中的 AGENTS.md 和 services/collector-dot/README.md，为我配置新闻公众号发布站接入：
1. 连接 Streamable HTTP MCP Server：<https://你的域名>/mcp
2. 认证 Header：Authorization: Bearer <你的 AGENT_API_TOKEN>
3. 调用 list_active_subscriptions 查圈子 ID，每轮用 get_collection_guide 读取共享采集指南；
4. 用可用工具自主搜索指定圈子的新闻，通过 submit_news_items 回传新闻和采集观测。标题和摘要优先使用简体中文，技术术语、产品名和项目名可保留原文。证据摘录保持原文。需要定时运行时按我指定的频率创建 Dot 自动化；
5. 当我给你发送某个 article_id 时，通过 get_topic_snapshot 读取冻结素材，写稿配图后用 upload_article_asset 和 submit_article_draft 回传网站。
```

---

## 自部署快速开始（5 分钟上线到自己的 Cloudflare 账号）

### 1. 环境准备
- Node.js >= 22.18、`pnpm`、Cloudflare 官方 `cf` CLI（`npm i -g cf && cf auth login`）
- Python 3.10+（运行可选的 RSS/Atom 脚本与本地微信发布服务）

### 2. 创建 Cloudflare D1 与 R2 资源
```bash
cf d1 create --name mp-studio-db --primary-location-hint apac
cf r2 buckets create --name mp-studio-assets --location-hint apac
```

### 3. 配置部署参数与角色密钥
```bash
cd apps/studio
pnpm install
cp .env.local.example .env.local
# 编辑 .env.local，填入你的自定义域名 MP_STUDIO_DOMAIN 与上一步返回的 MP_STUDIO_D1_ID
```

生成角色隔离密钥 `.env.secrets`（已被 `.gitignore` 忽略，切勿提交）：
```bash
python3 -c "import secrets; open('.env.secrets','w').write(f'AGENT_API_TOKEN=ag_{secrets.token_urlsafe(32)}\nEDITOR_API_TOKEN=ed_{secrets.token_urlsafe(32)}\nPUBLISHER_API_TOKEN=pb_{secrets.token_urlsafe(32)}\nLLM_API_KEY=\nIMAGE_API_KEY=\n')"
```

### 4. 执行 D1 迁移并部署
```bash
cf d1 migrations apply <你的 D1 UUID>
cf deploy --secrets-file .env.secrets
```

部署完成后访问你的域名，输入 `.env.secrets` 中的 `EDITOR_API_TOKEN` 即可进入情报台。

### 5. 启动独立微信发布服务（需在已加微信 IP 白名单的主机运行）
```bash
cd services/wechat-publisher
pip install fastapi uvicorn requests pyyaml pillow
cp .env.example .env
# 在 .env 中填入 WECHAT_APP_ID / WECHAT_APP_SECRET（或 WECHAT_ACCOUNTS_YAML）

# 1) 探测出口 IP 与公众号接口权限
python3 -m app.cli probe

# 2) 验证单稿交接命令。执行时只使用 Studio 预览弹窗中的具体指令。
python3 -m app.cli draft-handoff --help
```

Studio 预览的微信草稿按钮只生成可复制的任务提示词。配置授权主机与单次执行方式见[微信发布服务指南](services/wechat-publisher/README.md)。

---

## 目录结构

```text
├── AGENTS.md                        # 给 Hermes / ChatGPT Dot 阅读的自助安装与操作手册
├── 公众号发布站实现方案.md           # 详细系统设计与验收方案
├── 公众号发布站架构图.png            # 初版架构图
├── apps/studio/                     # Cloudflare Worker（编辑台 UI + API + Workflows + MCP）
│   ├── cloudflare.config.ts         # 声明式资源配置（从 .env.local 读取个人域名与 D1 ID）
│   ├── migrations/                  # D1 数据库表结构与 AI 圈子初始种子数据
│   └── src/                         # Worker 路由、MCP、Workflows 与浅/暗色响应式前端
├── services/collector-hermes/       # Hermes 接入说明与可选 RSS/Atom 脚本
├── services/collector-dot/          # ChatGPT Dot MCP 接入说明
└── services/wechat-publisher/       # 独立微信发布服务（stable_token、草稿同步/更新、冲突检测）
```

## License

[MIT](./LICENSE)
