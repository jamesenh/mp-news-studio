-- 种子数据：AI 圈子新闻 + 5 个真实信息源（4 个 RSS/Atom 给 Hermes，1 个 X 平台清单给 ChatGPT Dot）

INSERT OR IGNORE INTO circles (
  id, slug, name, description, include_keywords_json, exclude_keywords_json, enabled, created_at, updated_at
) VALUES (
  'circle_ai_news',
  'ai-news',
  'AI 圈子新闻',
  '聚焦大模型发布、Agent 工具、开源生态、AI 工程实践与 X 平台一线动态',
  '[]',
  '["招聘","hire","hiring","podcast episode"]',
  1,
  '2026-11-28T00:00:00Z',
  '2026-11-28T00:00:00Z'
);

INSERT OR IGNORE INTO sources (id, slug, name, url, source_type, collector_capability, config_json, created_at, updated_at) VALUES
(
  'src_openai_news',
  'openai-news-rss',
  'OpenAI 官方新闻',
  'https://openai.com/news/rss.xml',
  'rss',
  'hermes',
  '{"max_items": 15}',
  '2026-11-28T00:00:00Z',
  '2026-11-28T00:00:00Z'
),
(
  'src_huggingface_blog',
  'huggingface-blog-rss',
  'Hugging Face Blog',
  'https://huggingface.co/blog/feed.xml',
  'rss',
  'hermes',
  '{"max_items": 15}',
  '2026-11-28T00:00:00Z',
  '2026-11-28T00:00:00Z'
),
(
  'src_deepmind_blog',
  'deepmind-blog-rss',
  'Google DeepMind Blog',
  'https://deepmind.google/blog/rss.xml',
  'rss',
  'hermes',
  '{"max_items": 15}',
  '2026-11-28T00:00:00Z',
  '2026-11-28T00:00:00Z'
),
(
  'src_claude_code_releases',
  'claude-code-releases-atom',
  'Anthropic Claude Code Releases',
  'https://github.com/anthropics/claude-code/releases.atom',
  'atom',
  'hermes',
  '{"max_items": 15}',
  '2026-11-28T00:00:00Z',
  '2026-11-28T00:00:00Z'
),
(
  'src_x_ai_watchlist',
  'x-ai-watchlist',
  'X 平台 AI 一线动态',
  'https://x.com/search?q=(from%3AOpenAI%20OR%20from%3AAnthropicAI%20OR%20from%3AGoogleDeepMind%20OR%20from%3Akarpathy%20OR%20from%3Asama)&f=live',
  'x_platform',
  'dot',
  '{"handles":["@OpenAI","@AnthropicAI","@GoogleDeepMind","@karpathy","@sama","@huggingface","@ClaudeAI"],"instructions":"采集窗口内高信号新品发布、技术公告、模型评测与一线开发者关键发言，保留原始 x.com 状态链接、发布时间（UTC）和原文关键摘录。"}',
  '2026-11-28T00:00:00Z',
  '2026-11-28T00:00:00Z'
);

INSERT OR IGNORE INTO subscriptions (
  id, circle_id, source_id, include_keywords_json, exclude_keywords_json,
  interval_minutes, enabled, next_run_at, created_at, updated_at
) VALUES
  ('sub_ai_openai',      'circle_ai_news', 'src_openai_news',          '[]', '[]',  60, 1, '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z'),
  ('sub_ai_huggingface', 'circle_ai_news', 'src_huggingface_blog',     '[]', '[]', 120, 1, '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z'),
  ('sub_ai_deepmind',    'circle_ai_news', 'src_deepmind_blog',        '[]', '[]', 120, 1, '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z'),
  ('sub_ai_claudecode',  'circle_ai_news', 'src_claude_code_releases', '[]', '[]',  60, 1, '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z'),
  ('sub_ai_x_watchlist', 'circle_ai_news', 'src_x_ai_watchlist',       '[]', '[]',  60, 1, '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z');
