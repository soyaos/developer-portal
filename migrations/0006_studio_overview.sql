ALTER TABLE studio_runs ADD COLUMN node_id TEXT;
ALTER TABLE moon_nodes ADD COLUMN studio_inventory_at INTEGER;

CREATE TABLE studio_deployments (
  owner_id TEXT NOT NULL,
  node_id TEXT NOT NULL REFERENCES moon_nodes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  digest TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, node_id, name)
);

INSERT INTO studio_deployments(owner_id, node_id, name, digest, updated_at)
SELECT owner_id, node_id, name, digest, created_at
FROM (
  SELECT p.*, ROW_NUMBER() OVER (
    PARTITION BY p.owner_id, p.node_id, p.name ORDER BY p.created_at DESC, p.rowid DESC
  ) AS rank
  FROM studio_publications p JOIN moon_nodes n ON n.id = p.node_id AND n.owner_id = p.owner_id
  WHERE n.token_hash IS NOT NULL
)
WHERE rank = 1;

CREATE TABLE studio_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL,
  node_id TEXT NOT NULL REFERENCES moon_nodes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  agent TEXT,
  detail TEXT
);
CREATE INDEX studio_events_by_owner ON studio_events(owner_id, seq);
CREATE INDEX studio_events_by_node ON studio_events(node_id);

INSERT INTO studio_events(id, owner_id, node_id, kind, created_at, agent, detail)
SELECT p.id, p.owner_id, p.node_id, 'deployed', p.created_at, p.name, p.digest
FROM studio_publications p JOIN moon_nodes n ON n.id = p.node_id AND n.owner_id = p.owner_id
WHERE n.token_hash IS NOT NULL
ORDER BY p.created_at, p.rowid;

CREATE TRIGGER studio_moon_connection AFTER UPDATE OF last_seen_at ON moon_nodes
WHEN NEW.token_hash IS NOT NULL AND NEW.last_seen_at IS NOT NULL
  AND (OLD.last_seen_at IS NULL OR NEW.last_seen_at - OLD.last_seen_at >= 65000)
BEGIN
  INSERT INTO studio_events(id, owner_id, node_id, kind, created_at)
  SELECT 'offline:' || OLD.id || ':' || OLD.last_seen_at, OLD.owner_id, OLD.id, 'offline', OLD.last_seen_at + 65000
  WHERE OLD.last_seen_at IS NOT NULL;

  INSERT INTO studio_events(id, owner_id, node_id, kind, created_at)
  VALUES ('online:' || NEW.id || ':' || NEW.last_seen_at, NEW.owner_id, NEW.id, 'online', NEW.last_seen_at);
END;

CREATE TRIGGER studio_preview_event AFTER INSERT ON studio_runs
WHEN NEW.node_id IS NOT NULL
BEGIN
  INSERT INTO studio_events(id, owner_id, node_id, kind, created_at, agent, detail)
  SELECT NEW.id, NEW.owner_id, NEW.node_id, 'preview', NEW.created_at, NEW.name, CAST(NEW.status AS TEXT)
  FROM moon_nodes WHERE id = NEW.node_id AND owner_id = NEW.owner_id AND token_hash IS NOT NULL;
END;

-- Publications made by the existing Worker during rollout still update the index.
CREATE TRIGGER studio_new_publication AFTER INSERT ON studio_publications
WHEN EXISTS (
  SELECT 1 FROM moon_nodes WHERE id = NEW.node_id AND owner_id = NEW.owner_id AND token_hash IS NOT NULL
)
BEGIN
  INSERT INTO studio_events(id, owner_id, node_id, kind, created_at, agent, detail)
  VALUES (NEW.id, NEW.owner_id, NEW.node_id, 'deployed', NEW.created_at, NEW.name, NEW.digest);

  INSERT INTO studio_deployments(owner_id, node_id, name, digest, updated_at)
  VALUES (NEW.owner_id, NEW.node_id, NEW.name, NEW.digest, NEW.created_at)
  ON CONFLICT(owner_id,node_id,name) DO UPDATE SET digest=excluded.digest,updated_at=excluded.updated_at;
END;
