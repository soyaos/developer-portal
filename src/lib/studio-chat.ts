import { moonHeartbeatTimeout } from "./studio-overview";
import { projectMoonFilter, studioWorkspaceMoonOwner, type StudioProject } from "./studio-projects";

export type ChatHistory = {role: "user" | "assistant"; content: string}[];
export type ChatMode = "ask" | "status" | "report" | "run";

export async function findStudioChatMoon(db: D1Database, project: StudioProject, id: string,
    moonFilter?: ReturnType<typeof projectMoonFilter>) {
  const filter = moonFilter ?? projectMoonFilter(project, await studioWorkspaceMoonOwner(db, project));
  return db.prepare(`SELECT id,token_hash,last_seen_at FROM moon_nodes n
    WHERE id=? AND ${filter.sql}`).bind(id, ...filter.args)
    .first<{id: string; token_hash: string | null; last_seen_at: number | null}>();
}

export function studioChatMoonOnline(node: {token_hash: string | null; last_seen_at: number | null}, now: number) {
  return Boolean(node.token_hash && (node.last_seen_at ?? 0) > now - moonHeartbeatTimeout);
}

export async function studioChatModelAllowed(db: D1Database, project: StudioProject, node: string) {
  return !!project.legacyOwner || !!await db.prepare(`SELECT 1 FROM studio_project_moons
    WHERE project_id=? AND node_id=? AND use_model=1`).bind(project.id, node).first();
}

export function studioChatPayload(project: StudioProject, agent: string, mode: ChatMode, message: string, history: ChatHistory) {
  return JSON.stringify({project: project.id, agent, mode, message, history});
}
