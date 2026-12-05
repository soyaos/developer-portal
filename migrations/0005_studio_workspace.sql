CREATE TABLE studio_drafts (
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  prompt TEXT NOT NULL,
  sample TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, name)
);

CREATE TABLE studio_runs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  node_label TEXT NOT NULL,
  sample TEXT NOT NULL,
  output TEXT NOT NULL,
  status INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX studio_runs_by_owner ON studio_runs(owner_id, created_at DESC);

CREATE TABLE studio_publications (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  node_label TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  prompt TEXT NOT NULL,
  digest TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(owner_id, node_id, name, digest)
);
CREATE INDEX studio_publications_by_owner ON studio_publications(owner_id, created_at DESC);
