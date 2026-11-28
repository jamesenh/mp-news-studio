-- 新闻公众号发布站 D1 数据库初始化迁移 (UTC 时间戳存储)

PRAGMA foreign_keys = ON;

-- 1. 圈子、来源与订阅
CREATE TABLE IF NOT EXISTS circles (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  include_keywords_json TEXT NOT NULL DEFAULT '[]',
  exclude_keywords_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  source_type TEXT NOT NULL,            -- rss | atom | web | x_platform | api
  collector_capability TEXT NOT NULL DEFAULT 'any', -- hermes | dot | any
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  circle_id TEXT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  include_keywords_json TEXT NOT NULL DEFAULT '[]',
  exclude_keywords_json TEXT NOT NULL DEFAULT '[]',
  interval_minutes INTEGER NOT NULL DEFAULT 60,
  enabled INTEGER NOT NULL DEFAULT 1,
  cursor_window_end TEXT,               -- 已完成处理的时间窗口末尾 (UTC ISO)
  cursor_token TEXT,                    -- 来源自定义游标（如 ETag / tweet_id）
  last_success_at TEXT,
  last_error TEXT,
  last_error_at TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(circle_id, source_id)
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_due
  ON subscriptions (enabled, next_run_at);

-- 2. 采集任务与批次幂等记录
CREATE TABLE IF NOT EXISTS collection_jobs (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | claimed | succeeded | failed
  claimed_by TEXT,
  lease_token TEXT,
  lease_expires_at TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  items_ingested INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(subscription_id, window_start, window_end)
);

CREATE INDEX IF NOT EXISTS idx_collection_jobs_status
  ON collection_jobs (status, lease_expires_at, created_at);

CREATE TABLE IF NOT EXISTS collection_batches (
  job_id TEXT NOT NULL REFERENCES collection_jobs(id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (job_id, batch_id)
);

-- 3. 新闻材料与订阅命中关联
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  canonical_url TEXT NOT NULL UNIQUE,
  original_url TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES sources(id),
  source_name TEXT NOT NULL,
  title TEXT NOT NULL,
  published_at TEXT,                    -- 可空；缺失时 published_at_unknown = 1
  published_at_unknown INTEGER NOT NULL DEFAULT 0,
  discovered_at TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  coverage TEXT NOT NULL DEFAULT 'summary_only', -- full | summary_only | title_only
  raw_meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_items_published ON items (published_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_discovered ON items (discovered_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_source ON items (source_id, discovered_at DESC);

CREATE TABLE IF NOT EXISTS item_subscriptions (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  circle_id TEXT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  job_id TEXT REFERENCES collection_jobs(id) ON DELETE SET NULL,
  matched_at TEXT NOT NULL,
  PRIMARY KEY (item_id, subscription_id)
);

CREATE INDEX IF NOT EXISTS idx_item_subscriptions_circle
  ON item_subscriptions (circle_id, matched_at DESC);

-- 4. 事件与事件关联材料
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  circle_id TEXT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  occurred_at TEXT NOT NULL,
  occurred_at_unknown INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_circle_time
  ON events (circle_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS event_items (
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  added_by TEXT NOT NULL DEFAULT 'auto', -- auto | editor
  created_at TEXT NOT NULL,
  PRIMARY KEY (event_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_event_items_item ON event_items (item_id);

-- 5. 阶段 3 & 4 预置表（选题快照、稿件版本、生成任务、素材与微信操作）
CREATE TABLE IF NOT EXISTS topics (
  id TEXT PRIMARY KEY,
  circle_id TEXT REFERENCES circles(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  angle TEXT NOT NULL DEFAULT '',
  audience TEXT NOT NULL DEFAULT '',
  article_type TEXT NOT NULL DEFAULT 'analysis', -- analysis | roundup | deep_dive
  image_requirements TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS topic_inputs (
  id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id),
  snapshot_title TEXT NOT NULL,
  snapshot_url TEXT NOT NULL,
  snapshot_source_name TEXT NOT NULL,
  snapshot_published_at TEXT,
  snapshot_summary TEXT NOT NULL DEFAULT '',
  snapshot_evidence_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  UNIQUE(topic_id, item_id)
);

CREATE TABLE IF NOT EXISTS articles (
  id TEXT PRIMARY KEY,
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  current_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS article_versions (
  id TEXT PRIMARY KEY,
  article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  base_version INTEGER,
  is_candidate INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  digest TEXT NOT NULL DEFAULT '',
  cover_asset_id TEXT,
  blocks_json TEXT NOT NULL DEFAULT '[]',
  public_sources_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL DEFAULT 'editor',
  created_at TEXT NOT NULL,
  UNIQUE(article_id, version)
);

CREATE TABLE IF NOT EXISTS generation_jobs (
  id TEXT PRIMARY KEY,
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  article_id TEXT REFERENCES articles(id) ON DELETE SET NULL,
  base_version INTEGER,
  job_type TEXT NOT NULL, -- full_draft | rewrite_block | generate_image
  status TEXT NOT NULL DEFAULT 'queued',
  current_step TEXT NOT NULL DEFAULT 'init',
  workflow_instance_id TEXT,
  result_json TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  article_id TEXT REFERENCES articles(id) ON DELETE SET NULL,
  purpose TEXT NOT NULL, -- cover | body
  r2_key TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  content_sha256 TEXT NOT NULL,
  prompt TEXT,
  status TEXT NOT NULL DEFAULT 'ready',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wechat_operations (
  id TEXT PRIMARY KEY,
  account_key TEXT NOT NULL,
  article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  article_version INTEGER NOT NULL,
  action TEXT NOT NULL, -- draft_add | draft_update | free_publish
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  draft_media_id TEXT,
  publish_id TEXT,
  article_url TEXT,
  error_code TEXT,
  error_message TEXT,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
