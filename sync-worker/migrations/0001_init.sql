-- Initial schema for PWA sync storage and login rate limiting

CREATE TABLE IF NOT EXISTS sync_chunks (
  user_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  encrypted INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, app_id, chunk_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_chunks_pull
  ON sync_chunks (user_id, app_id, updated_at);

CREATE TABLE IF NOT EXISTS login_attempts (
  attempt_key TEXT PRIMARY KEY,
  fail_count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);
