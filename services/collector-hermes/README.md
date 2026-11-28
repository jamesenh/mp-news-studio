# Hermes 采集端 (`services/collector-hermes`)

通过 HTTP 契约连接你的站点，定时领取并执行 `hermes / rss / atom` 类型的采集任务（OpenAI、Hugging Face、DeepMind、Claude Code Releases 等）。

## 快速运行

```bash
pip install requests

export MP_STUDIO_URL="https://mp.example.com"
export MP_AGENT_API_TOKEN="<你的 AGENT_API_TOKEN>"

python3 services/collector-hermes/collector.py --capabilities hermes,rss,atom
```

## 接入 Hermes 定时任务

在 Hermes 中配置每 15 分钟执行一次上述命令：
- 云端 Cloudflare Cron Trigger 未生成到期任务时，`/api/agent/jobs/claim` 返回 `204`，脚本直接退出，零 LLM 消耗；
- 有到期任务时，原子领取、解析 RSS/Atom、按确定性 `batch_id` 幂等回传并推进订阅游标；
- 默认传 `--capabilities hermes,rss,atom`，不会抢占分配给 ChatGPT Dot 的 `dot / x_platform` 任务。

完整自助安装手册见仓库根目录 [AGENTS.md](../../AGENTS.md)。
