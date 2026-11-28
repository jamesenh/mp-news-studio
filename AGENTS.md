# AGENTS.md — AI Agent Self-Installation & Operations Playbook

> This file is written specifically for autonomous agents (**Hermes**, **ChatGPT Dot**, MCP clients, and coding agents) given this repository URL to install, configure, and operate the news collection, article drafting, and WeChat draft sync pipelines.

## 1. System Overview & Role Boundaries

This repository has three independent components:

| Component | Path | Responsibility | Auth Role |
| --- | --- | --- | --- |
| **Cloudflare Studio & API** | `apps/studio/` | Web reader & light editor, Cron scheduler, D1 storage, private R2 image store, Workflows, HTTP Agent API (`/api/agent/*`), Streamable HTTP MCP (`/mcp`), Publisher Queue (`/api/publisher/*`) | Separate `EDITOR_API_TOKEN`, `AGENT_API_TOKEN`, `PUBLISHER_API_TOKEN` |
| **Hermes Collector** | `services/collector-hermes/` | Lightweight RSS/Atom collector claiming `hermes,rss,atom` jobs via HTTP | `AGENT_API_TOKEN` |
| **WeChat Publisher Bridge** | `services/wechat-publisher/` | Runs on a host whose public IP is whitelisted in WeChat MP; pulls submitted draft sync jobs, downloads authorized R2 assets, calls WeChat `stable_token` + `draft/add` / `draft/update` | `PUBLISHER_API_TOKEN` + local WeChat `AppID`/`AppSecret` |

**Security Rules for Agents:**
- Never request or store `EDITOR_API_TOKEN` or `PUBLISHER_API_TOKEN` inside a collector agent. Collectors ONLY need `AGENT_API_TOKEN`.
- Never commit `.env`, `.env.local`, `.env.secrets`, `wechat-publisher.yaml`, or `*.db` files.
- Never hardcode secrets in scripts or cron commands if environment variables or secret stores are available.

---

## 2. Self-Setup Runbook for **Hermes**

When the user asks Hermes to set up news collection (and optionally article writing / WeChat publishing) using this repository:

### Required Inputs from User
Ask the user only for what is missing:
1. `MP_STUDIO_URL` (e.g. `https://mp.example.com`)
2. `MP_AGENT_API_TOKEN` (the `AGENT_API_TOKEN` from `apps/studio/.env.secrets`)
3. *(Optional, only if Hermes also runs the local WeChat draft bridge)* `MP_PUBLISHER_API_TOKEN` and WeChat `AppID`/`AppSecret` (plus confirming the host public IP is in the WeChat MP IP whitelist).

### Step-by-Step Installation (Hermes)
1. **Clone or locate the repo** and ensure Python 3.10+ with `requests` is installed:
   ```bash
   python3 -c "import requests" || pip install requests
   ```
2. **Verify connectivity** to the studio site:
   ```bash
   curl -fsS "$MP_STUDIO_URL/health"
   ```
3. **Verify agent auth & claim contract** (dry run — returns `204` if no pending job, or processes due RSS/Atom jobs):
   ```bash
   python3 services/collector-hermes/collector.py \
     --base-url "$MP_STUDIO_URL" \
     --token "$MP_AGENT_API_TOKEN" \
     --agent-id "hermes-collector" \
     --capabilities "hermes,rss,atom"
   ```
   - Do **NOT** pass `dot` or `x_platform` in `--capabilities` unless the user explicitly wants Hermes to handle X platform tasks (otherwise keep `hermes,rss,atom` so ChatGPT Dot owns `dot,x_platform`).
4. **Register a recurring 15-minute Hermes cron job** that runs the command in step 3.
   - Because the site's Cloudflare Cron Trigger enqueues due jobs on schedule and returns HTTP `204` when idle, running every 15 minutes consumes zero LLM tokens when idle.
5. **Collaborating on Writing & Illustration (via MCP or HTTP)**:
   - Register the Studio MCP server at `$MP_STUDIO_URL/mcp` with header `Authorization: Bearer $MP_AGENT_API_TOKEN` (or call `/api/agent/writing/jobs`, `/api/agent/articles/{id}/snapshot`, `/api/agent/articles/{id}/assets`, `/api/agent/articles/{id}/draft`).
   - When asked to write an article frozen by the user on the website:
     1. Call `list_writing_jobs({"status":"awaiting_agent"})` or `get_topic_snapshot({"article_id":"..."})`.
     2. Write the article grounded strictly in the frozen sources; attach `citation_item_ids` to factual paragraphs and flag missing/contradictory claims in `needs_verification`.
     3. Upload cover/inline images via `upload_article_asset` (base64 PNG/JPEG) to obtain stable `asset_id`s.
     4. Call `submit_article_draft` with `article_id`, `base_version`, `title`, `digest`, `cover_asset_id`, `blocks`, and `job_id`.
6. *(Optional)* **Start the local WeChat Draft Sync Worker** on a WeChat-whitelisted IP host:
   ```bash
   cd services/wechat-publisher
   pip install fastapi uvicorn requests pyyaml pillow
   python3 -m app.cli probe
   python3 -m app.cli worker --studio-url "$MP_STUDIO_URL" --token "$MP_PUBLISHER_API_TOKEN"
   ```

---

## 3. Self-Setup Runbook for **ChatGPT Dot**

When the user hands this repository URL + `MP_STUDIO_URL` + `AGENT_API_TOKEN` to **ChatGPT Dot**:

### Step 1: Connect Streamable HTTP MCP Server
- **Endpoint**: `<MP_STUDIO_URL>/mcp`
- **Transport**: Streamable HTTP (JSON-RPC 2.0 via `POST /mcp`)
- **Authentication Header**: `Authorization: Bearer <AGENT_API_TOKEN>`
- Verify connection by calling `tools/list`. Expected 8 tools:
  - Collection: `claim_collection_job`, `submit_collection_items`, `finish_collection_job`, `list_active_subscriptions`
  - Writing & Assets: `list_writing_jobs`, `get_topic_snapshot`, `upload_article_asset`, `submit_article_draft`

### Step 2: Configure Hourly X-Platform Collection Automation
Create a recurring hourly task in Dot following this exact loop:
1. Call `claim_collection_job({"agent_id": "chatgpt-dot", "capabilities": ["dot", "x_platform"], "lease_seconds": 600})`.
2. If `job` is `null`, stop immediately.
3. Inspect `job.source.config.handles`, `job.source.config.instructions`, `job.window_start`, `job.window_end`, and `job.keywords`.
4. Browse X for high-signal AI announcements, releases, benchmarks, and developer posts from those accounts within the window.
5. For each item, prepare:
   - `url`: canonical `https://x.com/<handle>/status/<id>`
   - `title`: concise factual headline (Chinese preferred)
   - `published_at`: exact ISO-8601 UTC timestamp, or `null` if unknown (never fabricate dates)
   - `summary`: 1–2 factual sentences
   - `evidence`: `[{"quote": "<exact excerpt>", "locator": "x.com/<handle>"}]`
   - `coverage`: `"summary_only"` or `"full"`
6. Call `submit_collection_items` with a deterministic `batch_id` (e.g. `dot-<job_id>-01`). Safe to retry on network errors.
7. Call `finish_collection_job` with `status: "succeeded"` (or `status: "failed"` + `error_message` if blocked/unavailable so the window cursor stays recoverable).

### Step 3: On-Demand Article Writing & Illustration
When the user pastes an `article_id` (or asks Dot to check pending writing jobs):
1. Call `list_writing_jobs({"status": "awaiting_agent"})` or `get_topic_snapshot({"article_id": "<id>"})`.
2. Read the frozen `topic` brief and `snapshot_inputs` (original URLs, dates, summaries, quotes).
3. Draft structured `blocks` (`heading`, `paragraph`, `quote`, `list`, `image`) preserving `citation_item_ids` on factual paragraphs.
4. Generate cover / inline images if requested and upload via `upload_article_asset` (`purpose: "cover" | "body"`, `mime_type`, `content_base64`).
5. Submit via `submit_article_draft` (passing `base_version` from `current_version` and optional `job_id`). If the user edited concurrently, the site safely saves your draft as a candidate version without overwriting user edits.

---

## 4. Contract Summary (HTTP + MCP Parity)

- `POST /api/agent/jobs/claim` -> `200` with lease & source config, or `204` when idle
- `POST /api/agent/jobs/{id}/items` -> `200` idempotent by `batch_id`, or `409` on expired/stolen lease
- `POST /api/agent/jobs/{id}/finish` -> `200` idempotent; advances window cursor only on `succeeded`
- `GET /api/agent/writing/jobs` / `GET /api/agent/articles/{id}/snapshot` / `POST /api/agent/articles/{id}/assets` / `POST /api/agent/articles/{id}/draft`
