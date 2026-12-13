import type { APIContext, APIRoute } from "astro";
import { ControlPlaneError, createApiKey, ensureTenant, verifyApiKey } from "../../../lib/control-plane";
import { json } from "../../../lib/control-route";
import type { MoonAction } from "../../../lib/moon-relay";
import { runtimeEnv } from "../../../lib/runtime-env";
import { exportStudioPack, importStudioPack, readStudioDraft, type StudioDraft } from "../../../lib/studio-pack";
import { moonHeartbeatTimeout, readStudioOverview, recordMoonInventory } from "../../../lib/studio-overview";
import { ensurePersonalProject, findStudioProject, listStudioProjects, projectMoonFilter, reserveStudioModelRequest, studioProjectOwner, studioWorkspaceMoonOwner } from "../../../lib/studio-projects";
import { generateSourceDraft, productionSourceProfile, readSourceRequest, reviseNativeDraft, reviseSourceDraft, streamProductionSourceDraft, studioAgentName } from "../../../lib/studio-source";
import { findStudioChatMoon, studioChatModelAllowed, studioChatMoonOnline, studioChatPayload } from "../../../lib/studio-chat";
import { recordPreview } from "../../../lib/studio-preview";

const actions: readonly MoonAction[] = ["list", "save", "preview", "publish"];
const validID = /^[a-f0-9-]{36}$/;
const validCode = /^[a-f0-9]{32}$/;
const validToken = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
// During an outage, paired nodes repeatedly hit the same pull failure.
let nextPullErrorLogAt = 0;
const validName = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.trim().length <= 80;
const validSample = (value: unknown): value is string => typeof value === "string" && encoder.encode(value).length <= 8192;

class MoonRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function readJSON(request: Request, max: number): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw new MoonRequestError(400, "Missing request body.");
  const buffer = new Uint8Array(max);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > max) {
        await reader.cancel();
        throw new MoonRequestError(413, "Request too large.");
      }
      buffer.set(value, size);
      size += value.byteLength;
    }
    const data: unknown = JSON.parse(new TextDecoder().decode(buffer.subarray(0, size)));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    return data as Record<string, unknown>;
  } catch (error) {
    if (error instanceof MoonRequestError) throw error;
    throw new MoonRequestError(400, "Invalid JSON.");
  } finally {
    reader.releaseLock();
  }
}

function randomHex(size: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(size)), (n) => n.toString(16).padStart(2, "0")).join("");
}

async function digest(secret: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))),
    (n) => n.toString(16).padStart(2, "0")).join("");
}

function fail(status: number, message: string): never {
  throw new MoonRequestError(status, message);
}

type MoonContext = Pick<APIContext, "request" | "params" | "url"> & { locals: Pick<App.Locals, "user"> };

export async function handleMoonOperation({ request, locals, params, url }: MoonContext): Promise<Response> {
  try {
    const env = runtimeEnv();
    const { DB: db, MOON_RELAY: relay, API_KEY_PEPPER } = env;
    if (!db || !relay) return fail(503, "Moon service unavailable.");
    const op = params.operation;
    const now = Date.now();

    if (op === "pair") {
      const { code } = await readJSON(request, 1024);
      if (typeof code !== "string" || !validCode.test(code)) return fail(400, "Invalid pairing code.");
      const token = randomHex(32);
      const node = await db.prepare(`UPDATE moon_nodes
        SET pair_hash=NULL, token_hash=?, last_seen_at=?
        WHERE pair_hash=? AND pair_expires_at>? AND token_hash IS NULL RETURNING id`)
        .bind(await digest(token), now, await digest(code), now).first<{ id: string }>();
      if (!node) return fail(404, "Pairing code expired or already used.");
      return json({ id: node.id, token });
    }

    if (op === "pull" || op === "result" || op === "delta" || op === "unlink") {
      const token = request.headers.get("Authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      if (!token || !validToken.test(token)) return fail(401, "Moon credentials required.");
      const hash = await digest(token);
      const node = await db.prepare("SELECT id FROM moon_nodes WHERE token_hash=?")
        .bind(hash).first<{ id: string }>();
      if (!node) {
        if (op === "unlink") return new Response(null, {status: 204});
        return fail(401, "Moon credential revoked.");
      }
      const stub = relay.getByName(node.id);
      if (op === "unlink") {
        await db.prepare("DELETE FROM moon_nodes WHERE id=? AND token_hash=?").bind(node.id, hash).run();
        await stub.revoke();
        return new Response(null, {status: 204});
      }
      if (op === "pull") {
        await db.prepare("UPDATE moon_nodes SET last_seen_at=MAX(COALESCE(last_seen_at,0),?) WHERE id=? AND token_hash=?").bind(now, node.id, hash).run();
        const command = await stub.take(request.headers.get("X-Soya-Moon-Preview") === "sse",
          request.headers.get("X-Soya-Moon-Projects") === "v1",
          request.headers.get("X-Soya-Moon-Agent-Chat") === "v1",
          request.headers.get("X-Soya-Moon-Studio-Source") === "v1");
        if (!command) return new Response(null, {status: 204});
        // A disconnected device cannot claim a command from a pending poll.
        const stillPaired = await db.prepare("SELECT id FROM moon_nodes WHERE id=? AND token_hash=?")
          .bind(node.id, hash).first();
        if (!stillPaired) return fail(401, "Moon credential revoked.");
        const body = JSON.parse(command.body);
        if (command.project && !await db.prepare(`SELECT 1 FROM studio_project_moons
          WHERE project_id=? AND node_id=? AND (?=0 OR use_model=1)`)
          .bind(command.project, node.id, Number(command.action === "preview" || (command.action === "agent-chat" && body.mode === "ask"))).first()) {
          await stub.complete(command.id, {status: 404, body: '{"error":"Moon authorization revoked."}'});
          return new Response(null, {status: 204});
        }
        if (command.action === "preview") {
          await db.prepare(`INSERT INTO studio_events(id,owner_id,node_id,kind,created_at,agent)
            SELECT ?,COALESCE(?,owner_id),id,'preview-started',?,? FROM moon_nodes WHERE id=? AND token_hash=?
            ON CONFLICT(id) DO NOTHING`)
            .bind(command.id, command.project ? "project:" + command.project : null, Date.now(), body.draft.name, node.id, hash).run();
        }
        return json({...command, body});
      }
      if (op === "delta") {
        const { id, content } = await readJSON(request, 160 << 10);
        if (typeof id !== "string" || !validID.test(id) || typeof content !== "string" ||
            !content || encoder.encode(content).length > 24 << 10) return fail(400, "Invalid preview delta.");
        if (!await stub.appendDelta(id, content)) return fail(409, "Preview is no longer active.");
        return new Response(null, {status: 204});
      }
      const { id, status, body } = await readJSON(request, 528 << 10);
      if (typeof id !== "string" || !validID.test(id) || typeof status !== "number" ||
          !Number.isInteger(status) || status < 200 || status > 599 || body === undefined) {
        return fail(400, "Invalid Moon result.");
      }
      await stub.complete(id, { status, body: JSON.stringify(body) });
      return new Response(null, {status: 204});
    }

    const pepper = API_KEY_PEPPER?.trim() ?? "";
    let subject: string;
    let chatKeyId: string | null = null;
    let revisionKeyId: string | null = null;
    if (locals.user) {
      if (request.headers.get("Origin") !== url.origin) return fail(403, "Cross-origin request blocked.");
      subject = "github:" + locals.user.githubId;
      if (op === "cli-key") {
        const tenant = await ensureTenant(db, locals.user);
        const key = await createApiKey(db, tenant.id, "Studio CLI", pepper, now, ["studio:draft"]);
        return json({ key: key.rawKey }, {status: 201});
      }
    } else {
      const raw = request.headers.get("Authorization")?.match(/^Bearer (sk-soya-[A-Za-z0-9_.-]+)$/)?.[1];
      if (!raw || !pepper || (op !== "projects" && op !== "save-draft" && op !== "agent-chat" && op !== "source-generate" && op !== "source-operation")) {
        return fail(401, "Sign in to Cloud Studio.");
      }
      const key = await verifyApiKey(db, raw, pepper, now);
      const identity = key?.tenantId.match(/^tenant_github_(\d+)$/)?.[1];
      const scopedRevision = op === "source-operation" && key?.scopes.includes("studio:source-revise");
      if (!identity || !key || (!scopedRevision && !key.scopes.includes(op === "agent-chat" ? "studio:agent-chat" : "studio:draft"))) {
        return fail(403, "A key with the requested Studio scope is required.");
      }
      if (op === "agent-chat") chatKeyId = key.keyId;
      if (scopedRevision && !key.scopes.includes("studio:draft")) revisionKeyId = key.keyId;
      subject = "github:" + identity;
    }
    const projectId = url.searchParams.get("project");
    if (projectId !== null && !validID.test(projectId)) return fail(400, "Invalid project ID.");
    if (projectId === null || op === "projects") await ensurePersonalProject(db, subject);
    if (op === "projects") return json({ projects: await listStudioProjects(db, subject) });
    if (op === "create-workspace") {
      const { name } = await readJSON(request, 1024);
      if (!validName(name)) return fail(400, "Enter a workspace name of up to 80 characters.");
      const workspaceId = crypto.randomUUID();
      const id = crypto.randomUUID();
      await db.batch([
        db.prepare("INSERT INTO studio_workspaces(id,name) VALUES (?,?)").bind(workspaceId, name.trim()),
        db.prepare("INSERT INTO studio_workspace_members(workspace_id,subject,role) VALUES (?,?,'owner')")
          .bind(workspaceId, subject),
        db.prepare("INSERT INTO studio_projects(id,workspace_id,name) VALUES (?,?,'Default project')")
          .bind(id, workspaceId),
      ]);
      return json({ id, workspaceId }, {status: 201});
    }
    const project = await findStudioProject(db, subject, projectId);
    if (!project) return fail(404, "Project not found.");
    const owner = studioProjectOwner(project);
    const moonOwner = await studioWorkspaceMoonOwner(db, project);
    const moonFilter = projectMoonFilter(project, moonOwner);
    if (op === "source-generate") {
      const draft = readSourceRequest(await readJSON(request, 128 << 10));
      if (draft.profile === productionSourceProfile && (!locals.user || project.role !== "owner")) {
        return fail(403, "A project owner must author the production Agent in Studio.");
      }
      if (!await reserveStudioModelRequest(db, project.workspaceId, now)) return fail(429, "Workspace daily authoring quota reached.");
      if (draft.profile === productionSourceProfile) return streamProductionSourceDraft(env, draft, request.signal);
      return json(await generateSourceDraft(env, draft, request.signal));
    }
    if (op === "source-operation") {
      const {id, agent, mode, pack, sample, expected, digest, base, confirmed, reason, message, nativeSource} = await readJSON(request, 460 << 10);
      if (typeof id !== "string" || !validID.test(id) || typeof agent !== "string" || !studioAgentName.test(agent)) {
        return fail(400, "Invalid Moon or Agent ID.");
      }
      if (mode !== "trial" && mode !== "publish" && mode !== "download" && mode !== "status" && mode !== "validate" && mode !== "review" && mode !== "revise" && mode !== "rollback") {
        return fail(400, "Invalid source operation.");
      }
      if (revisionKeyId && (mode !== "revise" || !await db.prepare(`SELECT 1 FROM studio_agent_chat_keys
        WHERE key_id=? AND project_id=? AND node_id=? AND agent=?`)
        .bind(revisionKeyId, project.id, id, agent).first())) return fail(404, "Agent not found.");
      if ((mode === "publish" || mode === "rollback") && (!locals.user || project.role !== "owner" || confirmed !== true)) {
        return fail(403, "Review and confirm the release as a project owner in Studio.");
      }
      if (((mode === "trial" || mode === "validate") && (typeof pack !== "string" || pack.length > 436_908)) ||
          (mode === "trial" && (!validSample(sample) || !validSample(expected)))) {
        return fail(400, "Select a signed source pack and supply a fixture.");
      }
      if ((mode === "publish" || mode === "rollback") && (typeof digest !== "string" || !validToken.test(digest) ||
          typeof base !== "string" || (base !== "" && !validToken.test(base)))) {
        return fail(400, "A reviewed source package digest is required.");
      }
      if ((mode === "review" || (mode === "download" && digest !== undefined)) && (typeof digest !== "string" || !validToken.test(digest))) {
        return fail(400, "Invalid source package digest.");
      }
      const node = await db.prepare(`SELECT id,token_hash,last_seen_at FROM moon_nodes n WHERE id=? AND ${moonFilter.sql}`)
        .bind(id, ...moonFilter.args).first<{token_hash: string | null; last_seen_at: number | null}>();
      if (!node) return fail(404, "Moon not found.");
      if (!node.token_hash || (node.last_seen_at ?? 0) <= now - moonHeartbeatTimeout) return fail(503, "Moon is offline.");
      const stub = relay.getByName(id);
      const moonProject = project.legacyOwner ? undefined : project.id;
      if (mode === "revise") {
        if ((reason !== "request" && reason !== "failure") || !validSample(message) || !message.trim()) {
          return fail(400, "Select a reason and describe the requested change.");
        }
        if (moonProject && !await db.prepare(`SELECT 1 FROM studio_project_moons
          WHERE project_id=? AND node_id=? AND use_model=1`).bind(moonProject, id).first()) {
          return fail(403, "This project cannot use a model to revise this Agent.");
        }
        const context = await stub.dispatch("studio-source", JSON.stringify({
          project: project.id, agent, mode: "revision-context", reason,
        }), moonProject);
        if (context.status !== 200) return json(JSON.parse(context.body), {status: context.status});
        const revision = JSON.parse(context.body) as {kind: string; digest: string; diagnostics: unknown};
        if (revision.kind === "native") {
          if (typeof nativeSource !== "string" || !nativeSource.trim() || encoder.encode(nativeSource).length > 16 << 10) {
            return fail(400, "Provide one sanitized Go source file under 16 KiB for local review.");
          }
          if (!await reserveStudioModelRequest(db, project.workspaceId, now, "chat")) {
            return fail(429, "Workspace daily Chat quota reached.");
          }
          return json(await reviseNativeDraft(env, agent, nativeSource, message, revision.diagnostics, request.signal));
        }
        if (revision.kind !== "source" || !validToken.test(revision.digest)) return fail(502, "Moon source revision context is invalid.");
        const archive = await stub.dispatch("studio-source", JSON.stringify({
          project: project.id, agent, mode: "download", digest: revision.digest,
        }), moonProject);
        if (archive.status !== 200) return json(JSON.parse(archive.body), {status: archive.status});
        const {pack} = JSON.parse(archive.body) as {pack: string};
        if (!await reserveStudioModelRequest(db, project.workspaceId, now, "chat")) {
          return fail(429, "Workspace daily Chat quota reached.");
        }
        return json(await reviseSourceDraft(env, agent, pack, revision.digest, message, revision.diagnostics, request.signal));
      }
      const body = JSON.stringify({project: project.id, agent, mode, pack, sample, expected, digest, base});
      const result = await stub.dispatch("studio-source", body, moonProject);
      return json(JSON.parse(result.body), {status: result.status});
    }
    if (op === "agent-chat" || op === "agent-chat-key") {
      const {id, agent, mode = "ask", message = "", session = null, history = [], allowRevision = false} = await readJSON(request, 64 << 10);
      if (typeof id !== "string" || !validID.test(id) || typeof agent !== "string" ||
          !studioAgentName.test(agent)) return fail(400, "Invalid Moon or Agent ID.");
      if (chatKeyId && !await db.prepare(`SELECT 1 FROM studio_agent_chat_keys
        WHERE key_id=? AND project_id=? AND node_id=? AND agent=?`)
        .bind(chatKeyId, project.id, id, agent).first()) return fail(404, "Agent not found.");
      const node = await findStudioChatMoon(db, project, id, moonFilter);
      if (!node) return fail(404, "Moon not found.");
      if (op === "agent-chat-key") {
        if (typeof allowRevision !== "boolean") return fail(400, "Invalid Agent Chat key scope.");
        if (!locals.user || project.role !== "owner") return fail(403, "Project owner required.");
        const tenant = await ensureTenant(db, locals.user);
        const key = await createApiKey(db, tenant.id, "Agent Chat: " + agent, pepper, now,
          allowRevision ? ["studio:agent-chat", "studio:source-revise"] : ["studio:agent-chat"]);
        await db.prepare("INSERT INTO studio_agent_chat_keys VALUES (?,?,?,?)")
          .bind(key.id, project.id, id, agent).run();
        return json({key: key.rawKey, project: project.id, node: id, agent}, {status: 201});
      }
      if (!studioChatMoonOnline(node, now)) return fail(503, "Moon is offline.");
      if (mode !== "ask" && mode !== "status" && mode !== "report" && mode !== "run") return fail(400, "Invalid Chat action.");
      if (mode === "run" && (chatKeyId || project.role !== "owner")) return fail(403, "Project owner session required.");
      if (!validSample(message) || (mode === "ask" && !message.trim()) ||
          !Array.isArray(history) || history.length > 8 || history.length % 2 !== 0 ||
          !history.every((item, index) => item && item.role === (index % 2 ? "assistant" : "user") && validSample(item.content))) {
        return fail(400, "Invalid Chat message or history.");
      }
      if (mode === "ask" && !await studioChatModelAllowed(db, project, id)) {
        return fail(403, "This project cannot use the Moon model.");
      }
      const caller = chatKeyId ? "key:" + chatKeyId : subject;
      if (session !== null) {
        if (typeof session !== "string" || !validID.test(session)) return fail(400, "Invalid Chat session.");
        if (!await db.prepare(`SELECT 1 FROM studio_agent_chat_sessions
          WHERE id=? AND project_id=? AND node_id=? AND agent=? AND caller=? AND expires_at>?`)
          .bind(session, project.id, id, agent, caller, now).first()) return fail(404, "Chat session not found.");
      }
      const payload = studioChatPayload(project, agent, mode, message,
        history.map(({role, content}) => ({role, content})));
      if (encoder.encode(payload).length > 48 << 10) return fail(413, "Chat input is too large.");
      if (mode === "ask" && !await reserveStudioModelRequest(db, project.workspaceId, now, "chat")) {
        return fail(429, "Workspace daily Chat quota reached.");
      }
      const sessionId = session ?? crypto.randomUUID();
      if (!session) {
        await db.batch([
          db.prepare("DELETE FROM studio_agent_chat_sessions WHERE expires_at<=?").bind(now),
          db.prepare("INSERT INTO studio_agent_chat_sessions VALUES (?,?,?,?,?,?)")
            .bind(sessionId, project.id, id, agent, caller, now + 86_400_000),
        ]);
      }
      const response = await relay.getByName(id).dispatchAgentChat(payload, project.legacyOwner ? undefined : project.id);
      const headers = new Headers(response.headers);
      headers.set("X-Soya-Chat-Session", sessionId);
      headers.set("cache-control", "private, no-store, no-transform");
      return new Response(response.body, {status: response.status, headers});
    }
    if (op === "settings") {
      if (project.role !== "owner") return fail(403, "Workspace owner required.");
      const { workspaceName, projectName, dailyPreviewLimit } = await readJSON(request, 2048);
      if ((workspaceName === undefined && projectName === undefined) ||
          (workspaceName !== undefined && !validName(workspaceName)) ||
          (projectName !== undefined && !validName(projectName))) {
        return fail(400, "Enter names of up to 80 characters.");
      }
      if (dailyPreviewLimit !== undefined && dailyPreviewLimit !== null && (typeof dailyPreviewLimit !== "number" ||
          !Number.isSafeInteger(dailyPreviewLimit) || dailyPreviewLimit < 1)) {
        return fail(400, "Enter a positive daily preview quota.");
      }
      if (workspaceName === undefined && dailyPreviewLimit !== undefined) {
        return fail(400, "Set the preview quota in workspace settings.");
      }
      const changes: D1PreparedStatement[] = [];
      if (typeof workspaceName === "string") {
        changes.push(db.prepare(`UPDATE studio_workspaces SET name=?,
          daily_preview_limit=CASE WHEN ? THEN ? ELSE daily_preview_limit END WHERE id=?`)
          .bind(workspaceName.trim(), dailyPreviewLimit !== undefined, dailyPreviewLimit ?? null, project.workspaceId));
      }
      if (typeof projectName === "string") {
        changes.push(db.prepare("UPDATE studio_projects SET name=? WHERE id=?").bind(projectName.trim(), project.id));
      }
      await db.batch(changes);
      return new Response(null, {status: 204});
    }
    if (op === "create-project") {
      if (project.role !== "owner") return fail(403, "Workspace owner required.");
      const { name } = await readJSON(request, 1024);
      if (!validName(name)) return fail(400, "Enter a project name of up to 80 characters.");
      const id = crypto.randomUUID();
      await db.prepare("INSERT INTO studio_projects(id,workspace_id,name) VALUES (?,?,?)")
        .bind(id, project.workspaceId, name.trim()).run();
      return json({ id }, {status: 201});
    }
    if (op === "project-admin") {
      if (project.role !== "owner") return fail(403, "Workspace owner required.");
      const [members, moons] = await db.batch([
        db.prepare(`SELECT m.subject,m.role,a.subject IS NOT NULL AS granted
          FROM studio_workspace_members m LEFT JOIN studio_project_members a
          ON a.subject=m.subject AND a.project_id=? WHERE m.workspace_id=? ORDER BY m.subject`)
          .bind(project.id, project.workspaceId),
        db.prepare(`SELECT n.id,n.label,g.node_id IS NOT NULL AS granted,g.use_model AS useModel
          FROM moon_nodes n LEFT JOIN studio_project_moons g ON g.node_id=n.id AND g.project_id=?
          WHERE n.owner_id=? AND (n.token_hash IS NOT NULL OR n.pair_expires_at>?) ORDER BY n.label,n.id`)
          .bind(project.id, moonOwner, now),
      ]);
      return json({ members: members.results, moons: moons.results });
    }
    if (op === "project-member") {
      if (project.role !== "owner" || project.legacyOwner) return fail(403, "Team project owner required.");
      const { githubId, granted, removeFromWorkspace = false } = await readJSON(request, 1024);
      if (typeof githubId !== "number" || !Number.isSafeInteger(githubId) || githubId <= 0 ||
          (typeof granted !== "boolean" || typeof removeFromWorkspace !== "boolean")) {
        return fail(400, "Enter a GitHub numeric user ID and authorization.");
      }
      const member = "github:" + githubId;
      if (removeFromWorkspace) {
        if (granted || member === subject) return fail(400, "Select a workspace member to remove.");
        await db.batch([
          db.prepare(`DELETE FROM studio_project_members WHERE subject=? AND project_id IN
            (SELECT id FROM studio_projects WHERE workspace_id=?)`).bind(member, project.workspaceId),
          db.prepare("DELETE FROM studio_workspace_members WHERE workspace_id=? AND subject=? AND role='member'")
            .bind(project.workspaceId, member),
        ]);
      } else if (granted) {
        await db.batch([
          db.prepare(`INSERT INTO studio_workspace_members(workspace_id,subject,role) VALUES (?,?,'member')
            ON CONFLICT(workspace_id,subject) DO NOTHING`).bind(project.workspaceId, member),
          db.prepare(`INSERT INTO studio_project_members(project_id,subject) VALUES (?,?)
            ON CONFLICT(project_id,subject) DO NOTHING`).bind(project.id, member),
        ]);
      } else {
        await db.prepare("DELETE FROM studio_project_members WHERE project_id=? AND subject=?")
          .bind(project.id, member).run();
      }
      return new Response(null, {status: 204});
    }
    if (op === "project-moon") {
      if (project.role !== "owner" || project.legacyOwner) return fail(403, "Project owner required.");
      const { id, granted, useModel = false } = await readJSON(request, 1024);
      if (typeof id !== "string" || !validID.test(id) || typeof granted !== "boolean" || typeof useModel !== "boolean") {
        return fail(400, "Enter a Moon ID and authorization.");
      }
      const node = await db.prepare("SELECT id FROM moon_nodes WHERE id=? AND owner_id=?").bind(id, moonOwner).first();
      if (!node) return fail(404, "Moon not found.");
      if (granted) {
        await db.prepare(`INSERT INTO studio_project_moons(project_id,node_id,use_model) VALUES (?,?,?)
          ON CONFLICT(project_id,node_id) DO UPDATE SET use_model=excluded.use_model`).bind(project.id, id, Number(useModel)).run();
      } else {
        await db.prepare("DELETE FROM studio_project_moons WHERE project_id=? AND node_id=?").bind(project.id, id).run();
      }
      return new Response(null, {status: 204});
    }
    if (op === "overview") {
      const { cursor = null } = await readJSON(request, 1024);
      if (cursor !== null && (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0)) {
        return fail(400, "Invalid event cursor.");
      }
      const scopes = projectId === null && url.searchParams.get("all") === "1"
        ? (await listStudioProjects(db, subject)).map((item) => ({
          id: item.id, owner: studioProjectOwner(item), workspaceId: item.workspaceId,
        }))
        : undefined;
      return json(await readStudioOverview(db, owner, now, cursor, moonFilter, project.legacyOwner ? undefined : project.id, scopes));
    }
    if (op === "workspace") {
      const [drafts, runs, publications] = await db.batch([
        db.prepare("SELECT name,description,prompt,sample FROM studio_drafts WHERE owner_id=? ORDER BY updated_at DESC").bind(owner),
        db.prepare(`SELECT id,name,node_label,sample,output,status,duration_ms,created_at
          FROM studio_runs WHERE owner_id=? ORDER BY created_at DESC LIMIT 20`).bind(owner),
        db.prepare(`SELECT id,name,node_label,digest,created_at
          FROM studio_publications WHERE owner_id=? ORDER BY created_at DESC LIMIT 100`).bind(owner),
      ]);
      return json({ drafts: drafts.results, runs: runs.results, publications: publications.results });
    }
    if (op === "save-draft") {
      const { draft: input, sample } = await readJSON(request, 224 << 10);
      const draft = readStudioDraft(input);
      if (!draft || !validSample(sample)) return fail(400, "Enter a valid draft and a test message of up to 8 KiB.");
      const saved = await db.prepare(`INSERT INTO studio_drafts(owner_id,name,description,prompt,sample,updated_at)
        SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM studio_drafts WHERE owner_id=? AND name=?)
          OR (SELECT count(*) FROM studio_drafts WHERE owner_id=?) < 100
        ON CONFLICT(owner_id,name) DO UPDATE SET description=excluded.description,prompt=excluded.prompt,
          sample=excluded.sample,updated_at=excluded.updated_at
        RETURNING name`).bind(owner, draft.name, draft.description, draft.prompt, sample, now, owner, draft.name, owner).first();
      if (!saved) return fail(409, "The workspace can hold up to 100 drafts.");
      return json({ ...draft, sample });
    }
    if (op === "import-pack") {
      const { pack } = await readJSON(request, 132 << 10);
      if (typeof pack !== "string") return fail(400, "Select a SoyaPack file.");
      try { return json(await importStudioPack(pack)); }
      catch { return fail(400, "Choose a valid single-prompt SoyaPack v0 agent under 96 KiB."); }
    }
    if (op === "download-pack") {
      const { id } = await readJSON(request, 1024);
      if (typeof id !== "string" || !validID.test(id)) return fail(400, "Invalid publication ID.");
      const draft = await db.prepare("SELECT name,description,prompt FROM studio_publications WHERE id=? AND owner_id=?")
        .bind(id, owner).first<StudioDraft>();
      if (!draft) return fail(404, "Publication not found.");
      return new Response(exportStudioPack(draft), { headers: {
        "content-type": "application/gzip",
        "content-disposition": `attachment; filename="${draft.name}.spk"`,
        "cache-control": "private, no-store",
      } });
    }
    if (op === "nodes") {
      const nodes = await db.prepare(`SELECT id, label, token_hash IS NOT NULL AS paired, last_seen_at
        FROM moon_nodes n WHERE ${moonFilter.sql} AND (token_hash IS NOT NULL OR pair_expires_at>?) ORDER BY label`)
        .bind(...moonFilter.args, now).all<{ id: string; label: string; paired: number; last_seen_at: number | null }>();
      return json({ nodes: nodes.results.map((node) => ({
        id: node.id, label: node.label, paired: Boolean(node.paired),
        online: Boolean(node.paired && node.last_seen_at && node.last_seen_at > now - moonHeartbeatTimeout),
      })) });
    }
    if (op === "create") {
      if (project.role !== "owner") return fail(403, "Workspace owner required.");
      const { label } = await readJSON(request, 1024);
      if (typeof label !== "string" || !label.trim() || label.trim().length > 60) return fail(400, "Enter a Moon name.");
      const id = crypto.randomUUID();
      const code = randomHex(16);
      await db.prepare("DELETE FROM moon_nodes WHERE owner_id=? AND token_hash IS NULL AND pair_expires_at<=?")
        .bind(moonOwner, now).run();
      const [created] = await db.batch([db.prepare(`INSERT INTO moon_nodes(id,owner_id,label,pair_hash,pair_expires_at)
        SELECT ?,?,?,?,? WHERE (SELECT count(*) FROM moon_nodes WHERE owner_id=?) < 20 RETURNING id`)
        .bind(id, moonOwner, label.trim(), await digest(code), now + 10 * 60_000, moonOwner),
        db.prepare(`INSERT INTO studio_project_moons(project_id,node_id)
          SELECT ?,id FROM moon_nodes WHERE id=?`).bind(project.id, id),
      ]);
      if (!created.results.length) return fail(409, "Remove an unused Moon before adding another.");
      return json({ id, code }, { status: 201 });
    }
    if (op !== "revoke" && op !== "command" && op !== "inventory") return fail(404, "Unknown Moon operation.");
    const { id, action: requestedAction, body, stream } = await readJSON(request, 224 << 10);
    const action = op === "inventory" ? "list" : requestedAction;
    if (typeof id !== "string" || !validID.test(id)) return fail(400, "Invalid Moon ID.");
    const node = await db.prepare(`SELECT id, label, token_hash, last_seen_at FROM moon_nodes n WHERE id=? AND ${moonFilter.sql}`)
      .bind(id, ...moonFilter.args).first<{ id: string; label: string; token_hash: string | null; last_seen_at: number | null }>();
    if (!node) return fail(404, "Moon not found.");
    const stub = relay.getByName(node.id);
    if (op === "revoke") {
      if (project.role !== "owner") return fail(403, "Workspace owner required.");
      await db.prepare("DELETE FROM moon_nodes WHERE id=? AND owner_id=?").bind(id, moonOwner).run();
      await stub.revoke();
      return new Response(null, {status: 204});
    }
    const moonProject = project.legacyOwner ? undefined : project.id;
    if (!node.token_hash || !node.last_seen_at || node.last_seen_at <= now - moonHeartbeatTimeout) return fail(503, "Moon is offline.");
    if (typeof action !== "string" || !actions.includes(action as MoonAction)) return fail(400, "Unsupported Studio action.");
    let draft: StudioDraft | null = null;
    let sample: string | undefined;
    let payload = body;
    if (action === "preview") {
      if (moonProject && !await db.prepare("SELECT 1 FROM studio_project_moons WHERE project_id=? AND node_id=? AND use_model=1")
        .bind(moonProject, node.id).first()) return fail(403, "This project cannot use the Moon model.");
      const input = body as { draft?: unknown; message?: unknown } | null | undefined;
      draft = readStudioDraft(input?.draft);
      if (!draft || !validSample(input?.message) || !input.message.trim()) return fail(400, "Enter a valid draft and test message.");
      sample = input.message;
      payload = { draft, message: sample };
    }
    if (action === "publish") {
      draft = readStudioDraft(body);
      if (!draft) return fail(400, "Enter a valid draft.");
      payload = draft;
    }
    const serialized = JSON.stringify(payload ?? null);
    if (encoder.encode(serialized).length > 48 << 10) return fail(413, "This request is too large for Moon.");
    const preview = draft && sample !== undefined
      ? {owner, name: draft.name, nodeId: node.id, nodeLabel: node.label, sample, started: now}
      : null;
    if (preview && project.dailyPreviewLimit !== null && !await reserveStudioModelRequest(db, project.workspaceId, now)) {
      return fail(429, "Workspace daily preview quota reached.");
    }
    if (preview && stream === true) return await stub.dispatchPreview(serialized, preview, moonProject);
    const result = await stub.dispatch(action as MoonAction, serialized, moonProject);
    if (result.status === 204 || result.status === 205 || result.status === 304) return fail(502, "Unexpected Moon response.");
    const response = JSON.parse(result.body);
    if (op === "inventory") {
      if (result.status >= 300) return fail(result.status, "Moon inventory unavailable.");
      if (!await recordMoonInventory(db, owner, node.id, now, response?.published, moonProject)) {
        return fail(502, "Moon did not return a valid inventory.");
      }
      return json({ updated: true });
    }
    if (preview) {
      const output = result.status < 300 ? response?.content : response?.error;
      await recordPreview(db, preview, result.status, typeof output === "string" ? output : "");
    }
    if (draft && action === "publish" && result.status < 300) {
      const digest = response?.digest;
      if (typeof digest !== "string" || !validToken.test(digest)) return fail(502, "Moon did not return a publication digest.");
      const publishedAt = Date.now();
      await db.batch([
        db.prepare(`INSERT INTO studio_publications(id,owner_id,node_id,node_label,name,description,prompt,digest,created_at)
          VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,node_id,name,digest) DO NOTHING`)
          .bind(crypto.randomUUID(), owner, node.id, node.label, draft.name, draft.description, draft.prompt, digest, publishedAt),
        db.prepare(`INSERT INTO studio_events(id,owner_id,node_id,kind,created_at,agent,detail)
          SELECT ?,?,id,'deployed',?,?,? FROM moon_nodes n WHERE id=? AND ${moonFilter.sql}
          AND NOT EXISTS (SELECT 1 FROM studio_deployments WHERE owner_id=? AND node_id=? AND name=? AND digest=?)`)
          .bind(crypto.randomUUID(), owner, publishedAt, draft.name, digest, node.id, ...moonFilter.args, owner, node.id, draft.name, digest),
        db.prepare(`INSERT INTO studio_deployments(owner_id,node_id,name,digest,updated_at)
          SELECT ?,id,?,?,? FROM moon_nodes n WHERE id=? AND ${moonFilter.sql}
          ON CONFLICT(owner_id,node_id,name) DO UPDATE SET digest=excluded.digest,updated_at=excluded.updated_at`)
          .bind(owner, draft.name, digest, publishedAt, node.id, ...moonFilter.args),
      ]);
    }
    return json(response, {status: result.status});
  } catch (error) {
    if (error instanceof MoonRequestError || error instanceof ControlPlaneError) {
      return json({error: error.message}, {status: error.status});
    }
    const now = Date.now();
    if (params.operation !== "pull" || now >= nextPullErrorLogAt) {
      if (params.operation === "pull") nextPullErrorLogAt = now + 60_000;
      console.error("Moon request failed", error instanceof Error ? error.name : "Unknown");
    }
    return json({error: "Moon service temporarily unavailable."}, {status: 503});
  }
}

export const POST: APIRoute = handleMoonOperation;
