CREATE TABLE studio_workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  personal_owner TEXT UNIQUE,
  daily_preview_limit INTEGER CHECK(daily_preview_limit > 0)
);

CREATE TABLE studio_workspace_preview_usage (
  workspace_id TEXT NOT NULL REFERENCES studio_workspaces(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  requests INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, day)
);

CREATE TABLE studio_projects (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES studio_workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  legacy_owner TEXT UNIQUE
);

CREATE INDEX studio_projects_by_workspace ON studio_projects(workspace_id);

CREATE TABLE studio_workspace_members (
  workspace_id TEXT NOT NULL REFERENCES studio_workspaces(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  PRIMARY KEY (workspace_id, subject)
);

CREATE TABLE studio_project_members (
  project_id TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  PRIMARY KEY (project_id, subject)
);

CREATE TABLE studio_project_moons (
  project_id TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES moon_nodes(id) ON DELETE CASCADE,
  inventory_at INTEGER,
  use_model INTEGER NOT NULL DEFAULT 0 CHECK(use_model IN (0,1)),
  PRIMARY KEY (project_id, node_id)
);

CREATE TRIGGER studio_project_preview_event AFTER INSERT ON studio_runs
WHEN NEW.node_id IS NOT NULL AND substr(NEW.owner_id,1,8)='project:'
BEGIN
  INSERT INTO studio_events(id, owner_id, node_id, kind, created_at, agent, detail)
  SELECT NEW.id, NEW.owner_id, NEW.node_id, 'preview', NEW.created_at, NEW.name, CAST(NEW.status AS TEXT)
  FROM studio_project_moons WHERE project_id=substr(NEW.owner_id,9) AND node_id=NEW.node_id;
END;
