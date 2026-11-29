# 微信发布服务 (`services/wechat-publisher`)

新闻公众号发布站的独立微信发布服务，运行在已加入微信公众号 IP 白名单的出口主机上。

## 职责与边界
- **凭据安全**：微信 `AppSecret` 仅存于本服务；统一使用微信稳定版凭据接口 `POST /cgi-bin/stable_token`。
- **操作能力**：
  - `draft_add`：正文图 `media/uploadimg` 上传替换 → 封面 `material/add_material` 上传 → `draft/add` 写入草稿箱。
  - `draft_update`：先 `draft/get` 校验远端草稿是否被平台端人工修改，无冲突（或确认覆盖）后调用 `draft/update` 更新同一草稿。
  - `free_publish`：预留接口，仅当账号具备微信发表接口权限且显式启用 `WECHAT_ALLOW_FREE_PUBLISH=true` 时放行。
- **幂等与容错**：所有操作持久化到 SQLite（`data/wechat_publisher.db`），防重复点击；网络超时导致结果不确定时标记为 `needs_reconciliation`（结果待核对）。

## 快速使用

### 按 Studio 提示词只执行一条草稿任务

在稿件预览点击「存入微信草稿箱」或「更新微信草稿」，复制指令后自行交给有权限的 Agent。打开、复制、关闭不创建任何任务；执行才在 Studio 建立该稿的操作记录，不进入公共队列。

在此前已获授权、出口 IP 已在微信白名单的主机上，将 `services/wechat-publisher` 更新至与 Studio 同一提交，保留原本的账号配置和 `WECHAT_SERVICE_DATA_DIR`（默认 `data/`），尤其是原有 `wechat_publisher.db`。不要用新空目录执行更新。由运维通过本机安全环境提供 `MP_STUDIO_URL`（生产为 `https://mp.jamesenh.online`）和独立的 `PUBLISHER_API_TOKEN`；不要把 token 放进提示词、命令行、代码库或聊天。先运行 `python -m app.cli draft-handoff --help` 确认 CLI 版本，然后只执行一次 Studio 提示词中的 `python -m app.cli draft-handoff --ticket …`。

票据绑定签发站点、文章 ID、已保存版本、默认公众号和操作，30 分钟失效；票据本身没有发布权限。命令只定向处理本稿，不领取旧队列、不发表、不强制覆盖。成功以 `draft/get` 回读并回报 Studio 为准；刷新文章查看发布状态。已成功的同版本返回既有记录；冲突、版本已变化、缺少可核验的历史草稿基线、写入或回报不确定时，停止并人工核对，不重复建稿。旧版同步可能只有正文哈希，没有足够的草稿回读基线；这类历史草稿不能自动更新。更新前会再次核对微信草稿与 Studio 版本，微信接口没有条件写入，执行期间不要同时在两端编辑该稿。

### 旧的维护命令（不用于 Studio 单稿交接）

```bash
cd services/wechat-publisher
pip install fastapi uvicorn requests pyyaml pillow
cp .env.example .env
# 在 .env 中填入 WECHAT_APP_ID / WECHAT_APP_SECRET 或 WECHAT_ACCOUNTS_YAML

# 1. 探测当前出口 IP 与公众号接口权限（只读）
python3 -m app.cli probe

# 2. 运行阶段 1 实测验收（1 张封面 + 1 张正文图同步草稿箱 + 幂等回放 + draft/get 回读校验）
python3 scripts/smoke_test.py

# 3. 旧队列维护入口（仅由运维处理历史队列；--once 也不是定向命令）
python3 -m app.cli worker --help

# 4. 启动本地 HTTP API（可选）
python3 -m app.cli serve --host 127.0.0.1 --port 8788

# 5. 运行单元测试
python3 -m unittest discover -s tests -v
```
