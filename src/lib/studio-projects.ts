export type StudioProject = {
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  legacyOwner: string | null;
  role: "owner" | "member";
  dailyPreviewLimit: number | null;
};

const projectFields = `p.id, p.name, w.id AS workspaceId, w.name AS workspaceName,
  p.legacy_owner AS legacyOwner, m.role,w.daily_preview_limit AS dailyPreviewLimit`;
const projectAccess = `FROM studio_projects p
  JOIN studio_workspaces w ON w.id=p.workspace_id
  JOIN studio_workspace_members m ON m.workspace_id=w.id AND m.subject=?
  WHERE (m.role='owner' OR EXISTS (
    SELECT 1 FROM studio_project_members a WHERE a.project_id=p.id AND a.subject=m.subject
  ))`;

export async function ensurePersonalProject(db: D1Database, subject: string) {
  // D1 executes the batch atomically. Every statement looks up the winning
  // workspace by its immutable owner, even when two requests initialize it.
  await db.batch([
    db.prepare(`INSERT INTO studio_workspaces(id,name,personal_owner) VALUES (?,'Personal workspace',?)
      ON CONFLICT(personal_owner) DO NOTHING`).bind(crypto.randomUUID(), subject),
    db.prepare(`INSERT INTO studio_workspace_members(workspace_id,subject,role)
      SELECT id,personal_owner,'owner' FROM studio_workspaces WHERE personal_owner=?
      ON CONFLICT(workspace_id,subject) DO NOTHING`).bind(subject),
    db.prepare(`INSERT INTO studio_projects(id,workspace_id,name,legacy_owner)
      SELECT ?,id,'Default project',personal_owner FROM studio_workspaces WHERE personal_owner=?
      ON CONFLICT(legacy_owner) DO NOTHING`).bind(crypto.randomUUID(), subject),
  ]);
}

export async function listStudioProjects(db: D1Database, subject: string) {
  const projects = await db.prepare(`SELECT ${projectFields} ${projectAccess}
    ORDER BY w.name,p.name,p.id`).bind(subject).all<StudioProject>();
  return projects.results;
}

export function findStudioProject(db: D1Database, subject: string, id: string | null) {
  const filter = id === null ? "p.legacy_owner=?" : "p.id=?";
  return db.prepare(`SELECT ${projectFields} ${projectAccess} AND ${filter}`)
    .bind(subject, id ?? subject).first<StudioProject>();
}

export function studioProjectOwner(project: StudioProject) {
  return project.legacyOwner ?? "project:" + project.id;
}

export async function studioWorkspaceMoonOwner(db: D1Database, project: StudioProject) {
  const workspace = await db.prepare("SELECT personal_owner FROM studio_workspaces WHERE id=?")
    .bind(project.workspaceId).first<{ personal_owner: string | null }>();
  return workspace?.personal_owner ?? "workspace:" + project.workspaceId;
}

export function projectMoonFilter(project: StudioProject, workspaceOwner: string) {
  return project.legacyOwner
    ? { sql: "n.owner_id=?", args: [workspaceOwner] }
    : {
      sql: `n.owner_id=? AND EXISTS (
        SELECT 1 FROM studio_project_moons g WHERE g.node_id=n.id AND g.project_id=?
      )`,
      args: [workspaceOwner, project.id],
    };
}


export async function reserveStudioModelRequest(db: D1Database, workspaceId: string, now: number, usage: "preview" | "chat" = "preview") {
  const table = usage === "chat" ? "studio_workspace_chat_usage" : "studio_workspace_preview_usage";
  const day = Math.floor(now / 86_400_000);
  const [reservation] = await db.batch([
    db.prepare(`INSERT INTO ${table}(workspace_id,day,requests)
      SELECT id,?,1 FROM studio_workspaces WHERE id=?
      ON CONFLICT(workspace_id,day) DO UPDATE SET requests=requests+1
      WHERE requests < COALESCE((SELECT daily_preview_limit FROM studio_workspaces WHERE id=?), requests+1)
      RETURNING requests`).bind(day, workspaceId, workspaceId),
    db.prepare(`DELETE FROM ${table} WHERE workspace_id=? AND day<?`)
      .bind(workspaceId, day - 1),
  ]);
  return !!reservation.results.length;
}
