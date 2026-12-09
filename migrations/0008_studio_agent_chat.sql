CREATE TABLE studio_agent_chat_keys (
  key_id TEXT PRIMARY KEY REFERENCES api_keys(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES moon_nodes(id) ON DELETE CASCADE,
  agent TEXT NOT NULL
);

CREATE TABLE studio_agent_chat_sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES moon_nodes(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  caller TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX studio_agent_chat_sessions_by_expiry ON studio_agent_chat_sessions(expires_at);

CREATE TABLE studio_workspace_chat_usage (
  workspace_id TEXT NOT NULL REFERENCES studio_workspaces(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  requests INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, day)
);
