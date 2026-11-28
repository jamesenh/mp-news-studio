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

```bash
cd services/wechat-publisher
pip install fastapi uvicorn requests pyyaml pillow
cp .env.example .env
# 在 .env 中填入 WECHAT_APP_ID / WECHAT_APP_SECRET 或 WECHAT_ACCOUNTS_YAML

# 1. 探测当前出口 IP 与公众号接口权限（只读）
python3 -m app.cli probe

# 2. 运行阶段 1 实测验收（1 张封面 + 1 张正文图同步草稿箱 + 幂等回放 + draft/get 回读校验）
python3 scripts/smoke_test.py

# 3. 启动云端队列监听（将网站提交的草稿同步到微信公众号草稿箱）
python3 -m app.cli worker --studio-url https://<你的域名> --token <PUBLISHER_API_TOKEN>

# 4. 启动本地 HTTP API（可选）
python3 -m app.cli serve --host 127.0.0.1 --port 8788

# 5. 运行单元测试
python3 -m unittest discover -s tests -v
```
