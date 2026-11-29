-- Apply with wrangler d1 migrations apply <database> --remote.
CREATE TABLE IF NOT EXISTS runtime_schema (version INTEGER PRIMARY KEY);
INSERT OR IGNORE INTO runtime_schema(version) VALUES (1);

-- Provisioning owns registrations; webhook payloads never create or change them.
CREATE TABLE IF NOT EXISTS repositories (
  repository_id INTEGER PRIMARY KEY,
  installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  max_concurrency INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrency BETWEEN 1 AND 10),
  registered_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE TABLE IF NOT EXISTS deliveries (
  delivery_id TEXT PRIMARY KEY,
  repository_id INTEGER NOT NULL REFERENCES repositories(repository_id),
  issue_number INTEGER NOT NULL,
  event_type TEXT NOT NULL DEFAULT 'issues',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'queued', 'done')),
  created_at INTEGER NOT NULL,
  queued_at INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS deliveries_recovery ON deliveries(status, queued_at, created_at);
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL UNIQUE REFERENCES deliveries(delivery_id),
  repository_id INTEGER NOT NULL REFERENCES repositories(repository_id),
  issue_number INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'starting', 'running', 'completed', 'failed', 'skipped', 'blocked', 'cancelled')),
  workflow_instance_id TEXT NOT NULL UNIQUE,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  cleanup_pending INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_pending IN (0, 1)),
  error TEXT,
  UNIQUE(repository_id, issue_number)
);
CREATE INDEX IF NOT EXISTS runs_admission ON runs(repository_id, status, created_at);
