-- Private, bounded built-in smoke fixture; not arbitrary repository browsing.
CREATE TABLE IF NOT EXISTS browser_runs (
  run_id TEXT PRIMARY KEY,
  sandbox_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'passed', 'failed')),
  cleanup_pending INTEGER NOT NULL DEFAULT 1,
  preview_digest TEXT,
  preview_expires_at INTEGER NOT NULL,
  browser_session_id TEXT,
  launch_started INTEGER NOT NULL DEFAULT 0,
  preview_requests INTEGER NOT NULL DEFAULT 0,
  preview_inflight INTEGER NOT NULL DEFAULT 0 CHECK (preview_inflight >= 0),
  preview_bytes_reserved INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  artifact_expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS browser_runs_cleanup ON browser_runs(cleanup_pending, preview_expires_at);
