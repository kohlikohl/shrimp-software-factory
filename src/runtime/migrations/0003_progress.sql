-- Reporting is independent of implementation state and survives workflow retries.
CREATE TABLE IF NOT EXISTS run_progress (
  run_id TEXT PRIMARY KEY REFERENCES runs(run_id),
  state_json TEXT NOT NULL,
  lock_owner TEXT,
  lock_until INTEGER NOT NULL DEFAULT 0
);
