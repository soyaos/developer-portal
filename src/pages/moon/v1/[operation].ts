import type { APIContext, APIRoute } from "astro";
import { json } from "../../../lib/control-route";
import type { MoonAction } from "../../../lib/moon-relay";
import { runtimeEnv } from "../../../lib/runtime-env";
import { exportStudioPack, importStudioPack, readStudioDraft, type StudioDraft } from "../../../lib/studio-pack";
import { moonHeartbeatTimeout, readStudioOverview, recordMoonInventory } from "../../../lib/studio-overview";
import { recordPreview } from "../../../lib/studio-preview";

const actions: readonly MoonAction[] = ["list", "save", "preview", "publish"];
const validID = /^[a-f0-9-]{36}$/;
const validCode = /^[a-f0-9]{32}$/;
const validToken = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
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
    const { DB: db, MOON_RELAY: relay } = runtimeEnv();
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
        const command = await stub.take(request.headers.get("X-Soya-Moon-Preview") === "sse");
        if (!command) return new Response(null, {status: 204});
        // A disconnected device cannot claim a command from a pending poll.
        const stillPaired = await db.prepare("SELECT id FROM moon_nodes WHERE id=? AND token_hash=?")
          .bind(node.id, hash).first();
        if (!stillPaired) return fail(401, "Moon credential revoked.");
        const body = JSON.parse(command.body);
        if (command.action === "preview") {
          await db.prepare(`INSERT INTO studio_events(id,owner_id,node_id,kind,created_at,agent)
            SELECT ?,owner_id,id,'preview-started',?,? FROM moon_nodes WHERE id=? AND token_hash=?
            ON CONFLICT(id) DO NOTHING`)
            .bind(command.id, Date.now(), body.draft.name, node.id, hash).run();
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

    if (!locals.user) return fail(401, "Sign in to Cloud Studio.");
    if (request.headers.get("Origin") !== url.origin) return fail(403, "Cross-origin request blocked.");
    const owner = "github:" + locals.user.githubId;
    if (op === "overview") {
      const { cursor = null } = await readJSON(request, 1024);
      if (cursor !== null && (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0)) {
        return fail(400, "Invalid event cursor.");
      }
      return json(await readStudioOverview(db, owner, now, cursor));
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
        FROM moon_nodes WHERE owner_id=? AND (token_hash IS NOT NULL OR pair_expires_at>?) ORDER BY label`)
        .bind(owner, now).all<{ id: string; label: string; paired: number; last_seen_at: number | null }>();
      return json({ nodes: nodes.results.map((node) => ({
        id: node.id, label: node.label, paired: Boolean(node.paired),
        online: Boolean(node.paired && node.last_seen_at && node.last_seen_at > now - moonHeartbeatTimeout),
      })) });
    }
    if (op === "create") {
      const { label } = await readJSON(request, 1024);
      if (typeof label !== "string" || !label.trim() || label.trim().length > 60) return fail(400, "Enter a Moon name.");
      const id = crypto.randomUUID();
      const code = randomHex(16);
      await db.prepare("DELETE FROM moon_nodes WHERE owner_id=? AND token_hash IS NULL AND pair_expires_at<=?")
        .bind(owner, now).run();
      const created = await db.prepare(`INSERT INTO moon_nodes(id,owner_id,label,pair_hash,pair_expires_at)
        SELECT ?,?,?,?,? WHERE (SELECT count(*) FROM moon_nodes WHERE owner_id=?) < 20 RETURNING id`)
        .bind(id, owner, label.trim(), await digest(code), now + 10 * 60_000, owner).first<{ id: string }>();
      if (!created) return fail(409, "Remove an unused Moon before adding another.");
      return json({ id: created.id, code }, { status: 201 });
    }
    if (op !== "revoke" && op !== "command" && op !== "inventory") return fail(404, "Unknown Moon operation.");
    const { id, action: requestedAction, body, stream } = await readJSON(request, 224 << 10);
    const action = op === "inventory" ? "list" : requestedAction;
    if (typeof id !== "string" || !validID.test(id)) return fail(400, "Invalid Moon ID.");
    const node = await db.prepare("SELECT id, label, token_hash, last_seen_at FROM moon_nodes WHERE id=? AND owner_id=?")
      .bind(id, owner).first<{ id: string; label: string; token_hash: string | null; last_seen_at: number | null }>();
    if (!node) return fail(404, "Moon not found.");
    const stub = relay.getByName(node.id);
    if (op === "revoke") {
      await db.prepare("DELETE FROM moon_nodes WHERE id=? AND owner_id=?").bind(id, owner).run();
      await stub.revoke();
      return new Response(null, {status: 204});
    }
    if (!node.token_hash || !node.last_seen_at || node.last_seen_at <= now - moonHeartbeatTimeout) return fail(503, "Moon is offline.");
    if (typeof action !== "string" || !actions.includes(action as MoonAction)) return fail(400, "Unsupported Studio action.");
    let draft: StudioDraft | null = null;
    let sample: string | undefined;
    let payload = body;
    if (action === "preview") {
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
    if (preview && stream === true) return await stub.dispatchPreview(serialized, preview);
    const result = await stub.dispatch(action as MoonAction, serialized);
    if (result.status === 204 || result.status === 205 || result.status === 304) return fail(502, "Unexpected Moon response.");
    const response = JSON.parse(result.body);
    if (op === "inventory") {
      if (result.status >= 300) return fail(result.status, "Moon inventory unavailable.");
      if (!await recordMoonInventory(db, owner, node.id, now, response?.published)) {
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
          SELECT ?,owner_id,id,'deployed',?,?,? FROM moon_nodes WHERE id=? AND owner_id=?
          AND NOT EXISTS (SELECT 1 FROM studio_deployments WHERE owner_id=? AND node_id=? AND name=? AND digest=?)`)
          .bind(crypto.randomUUID(), publishedAt, draft.name, digest, node.id, owner, owner, node.id, draft.name, digest),
        db.prepare(`INSERT INTO studio_deployments(owner_id,node_id,name,digest,updated_at)
          SELECT owner_id,id,?,?,? FROM moon_nodes WHERE id=? AND owner_id=?
          ON CONFLICT(owner_id,node_id,name) DO UPDATE SET digest=excluded.digest,updated_at=excluded.updated_at`)
          .bind(draft.name, digest, publishedAt, node.id, owner),
      ]);
    }
    return json(response, {status: result.status});
  } catch (error) {
    if (error instanceof MoonRequestError) return json({error: error.message}, {status: error.status});
    console.error("Moon request failed", error instanceof Error ? error.name : "Unknown");
    return json({error: "Moon service temporarily unavailable."}, {status: 503});
  }
}

export const POST: APIRoute = handleMoonOperation;
