CREATE TABLE studio_channel_chat_receipts (
  scope TEXT NOT NULL,
  event_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (scope, event_id)
);
CREATE INDEX studio_channel_chat_receipts_expiry ON studio_channel_chat_receipts(expires_at);

CREATE TABLE studio_channel_chat_threads (
  scope TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  history TEXT NOT NULL DEFAULT '[]',
  lease_until INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX studio_channel_chat_threads_expiry ON studio_channel_chat_threads(expires_at);
