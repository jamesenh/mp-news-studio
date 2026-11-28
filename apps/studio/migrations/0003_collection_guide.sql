CREATE TABLE collection_methods (
  id TEXT PRIMARY KEY,
  source_name TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('feed', 'api', 'browser', 'web_search')),
  endpoint TEXT NOT NULL,
  query_template_json TEXT NOT NULL
);

CREATE TABLE collection_observations (
  circle_id TEXT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  method_id TEXT NOT NULL REFERENCES collection_methods(id),
  agent_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('found', 'no_updates', 'access_blocked', 'error')),
  query_used TEXT,
  result_url TEXT,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (circle_id, run_id, method_id)
);

CREATE INDEX idx_collection_observations_circle_time
  ON collection_observations (circle_id, observed_at);
