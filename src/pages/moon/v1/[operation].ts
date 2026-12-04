import type { APIContext, APIRoute } from "astro";
import { json } from "../../../lib/control-route";
import type { MoonAction } from "../../../lib/moon-relay";
import { runtimeEnv } from "../../../lib/runtime-env";

const actions: readonly MoonAction[] = ["list", "save", "preview", "publish"];
const validID = /^[a-f0-9-]{36}$/;
const validCode = /^[a-f0-9]{32}$/;
const validToken = /^[a-f0-9]{64}$/;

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

    if (op === "pull" || op === "result" || op === "unlink") {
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
        await db.prepare("UPDATE moon_nodes SET last_seen_at=? WHERE id=? AND token_hash=?").bind(now, node.id, hash).run();
        const command = await stub.take();
        if (!command) return new Response(null, {status: 204});
        // A disconnected device cannot claim a command from a pending poll.
        const stillPaired = await db.prepare("SELECT id FROM moon_nodes WHERE id=? AND token_hash=?")
          .bind(node.id, hash).first();
        return stillPaired ? json({...command, body: JSON.parse(command.body)}) : fail(401, "Moon credential revoked.");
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
    if (op === "nodes") {
      const nodes = await db.prepare(`SELECT id, label, token_hash IS NOT NULL AS paired, last_seen_at
        FROM moon_nodes WHERE owner_id=? AND (token_hash IS NOT NULL OR pair_expires_at>?) ORDER BY label`)
        .bind(owner, now).all<{ id: string; label: string; paired: number; last_seen_at: number | null }>();
      return json({ nodes: nodes.results.map((node) => ({
        id: node.id, label: node.label, paired: Boolean(node.paired),
        online: Boolean(node.paired && node.last_seen_at && node.last_seen_at > now - 65_000),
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
    if (op !== "revoke" && op !== "command") return fail(404, "Unknown Moon operation.");
    const { id, action, body } = await readJSON(request, 48 << 10);
    if (typeof id !== "string" || !validID.test(id)) return fail(400, "Invalid Moon ID.");
    const node = await db.prepare("SELECT id, token_hash, last_seen_at FROM moon_nodes WHERE id=? AND owner_id=?")
      .bind(id, owner).first<{ id: string; token_hash: string | null; last_seen_at: number | null }>();
    if (!node) return fail(404, "Moon not found.");
    const stub = relay.getByName(node.id);
    if (op === "revoke") {
      await db.prepare("DELETE FROM moon_nodes WHERE id=? AND owner_id=?").bind(id, owner).run();
      await stub.revoke();
      return new Response(null, {status: 204});
    }
    if (!node.token_hash || !node.last_seen_at || node.last_seen_at <= now - 65_000) return fail(503, "Moon is offline.");
    if (typeof action !== "string" || !actions.includes(action as MoonAction)) return fail(400, "Unsupported Studio action.");
    const result = await stub.dispatch(action as MoonAction, JSON.stringify(body ?? null));
    if (result.status === 204 || result.status === 205 || result.status === 304) return fail(502, "Unexpected Moon response.");
    return json(JSON.parse(result.body), {status: result.status});
  } catch (error) {
    if (error instanceof MoonRequestError) return json({error: error.message}, {status: error.status});
    console.error("Moon request failed", error instanceof Error ? error.name : "Unknown");
    return json({error: "Moon service temporarily unavailable."}, {status: 503});
  }
}

export const POST: APIRoute = handleMoonOperation;
