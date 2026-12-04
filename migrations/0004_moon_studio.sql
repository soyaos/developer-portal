CREATE TABLE moon_nodes (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  label TEXT NOT NULL,
  pair_hash TEXT UNIQUE,
  pair_expires_at INTEGER NOT NULL,
  token_hash TEXT UNIQUE,
  last_seen_at INTEGER
);

CREATE INDEX moon_nodes_by_owner ON moon_nodes(owner_id);
