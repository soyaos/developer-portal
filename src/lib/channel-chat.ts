import { channelChatAdapters, channelChatBinding, channelChatHash, readChannelBody } from "./channel-chat-adapters";
import { json } from "./control-route";
import { consumeMoonStream } from "./moon-stream";
import { findStudioChatMoon, studioChatModelAllowed, studioChatMoonOnline, studioChatPayload, type ChatHistory } from "./studio-chat";
import { findStudioProject, reserveStudioModelRequest } from "./studio-projects";

type Binding = NonNullable<ReturnType<typeof channelChatBinding>>;
type Callback = NonNullable<Awaited<ReturnType<typeof channelChatAdapters[Binding["platform"]]>>>;
type Message = Extract<Callback, {message: unknown}>["message"];
const encoder = new TextEncoder();
const day = 86_400_000;
const denied = "Access denied. Ask a Soya Studio project owner to check your Chat access.";
const unavailable = "Agent Chat is unavailable. Try again or open Soya Studio.";

function scope(...parts: string[]) {
  return channelChatHash(encoder.encode(JSON.stringify(parts)));
}

async function processMessage(db: D1Database, relay: NonNullable<PortalEnv["MOON_RELAY"]>, binding: Binding,
    receiptScope: string, message: Message, now: number) {
  const subject = binding.members[message.sender];
  const project = subject && await findStudioProject(db, subject, binding.project);
  if (!project) return denied;
  const text = message.text.trim();
  // Slack treats a leading slash as a native command instead of a message.im event.
  const command = binding.platform === "slack" && (text === "status" || text === "report") ? `/${text}` : text;
  const mode = command === "/status" ? "status" : command === "/report" ? "report" : "ask";
  if (mode === "ask" && text.startsWith("/")) return "This channel supports questions, /status and /report. Use Soya Studio for actions and approvals.";
  const node = await findStudioChatMoon(db, project, binding.moon);
  if (!node) return denied;
  if (!studioChatMoonOnline(node, now)) return unavailable;
  if (mode === "ask" && !await studioChatModelAllowed(db, project, node.id)) return denied;

  const thread = await scope(receiptScope, project.id, node.id, binding.agent, message.conversation, message.thread, message.sender, subject);
  const lease = Date.now() + 30_000;
  const session = await db.prepare(`INSERT INTO studio_channel_chat_threads(scope,project_id,lease_until,expires_at)
    VALUES (?,?,?,?) ON CONFLICT(scope) DO UPDATE SET lease_until=excluded.lease_until,
      history=CASE WHEN expires_at<=? THEN '[]' ELSE history END, expires_at=excluded.expires_at
    WHERE lease_until<=? RETURNING history`).bind(thread, project.id, lease, now + day, now, now).first<{history: string}>();
  if (!session) return "This Chat thread is busy. Try again in a moment.";
  try {
    const history: ChatHistory = mode === "ask" ? JSON.parse(session.history) : [];
    if (mode === "ask" && !await reserveStudioModelRequest(db, project.workspaceId, now, "chat")) {
      return "The workspace daily Chat quota has been reached.";
    }
    const payload = studioChatPayload(project, binding.agent, mode, command, history);
    const response = await relay.getByName(node.id).dispatchAgentChat(payload, project.legacyOwner ? undefined : project.id, 18_000);
    let answer = "";
    try {
      await consumeMoonStream(response, unavailable, (chunk) => { answer += chunk; });
    } catch {
      return unavailable;
    }
    if (!answer.trim()) return unavailable;
    // A reply can outlive membership or Moon grants revoked while the Agent was running.
    const current = await findStudioProject(db, subject, project.id);
    if (!current || !await findStudioChatMoon(db, current, node.id) ||
        (mode === "ask" && !await studioChatModelAllowed(db, current, node.id))) return denied;
    const reply = encoder.encode(answer).length <= 1600 ? answer :
      new TextDecoder().decode(encoder.encode(answer).subarray(0, 1550)).replace(/\uFFFD$/, "") + "\n… Open Soya Studio for the full result.";
    await message.reply(reply);
    if (mode === "ask") {
      // Keep the last two exchanges at most, within Moon's 48 KiB payload limit even after JSON escaping.
      const turns: ChatHistory = [...history, {role: "user", content: text}, {role: "assistant", content: reply}];
      while (turns.length > 4 || encoder.encode(JSON.stringify(turns)).length > 16 << 10) turns.splice(0, 2);
      await db.prepare("UPDATE studio_channel_chat_threads SET history=? WHERE scope=? AND lease_until=?")
        .bind(JSON.stringify(turns), thread, lease).run();
    }
  } finally {
    await db.prepare("UPDATE studio_channel_chat_threads SET lease_until=0 WHERE scope=? AND lease_until=?").bind(thread, lease).run();
  }
}

export async function handleChannelChat(env: PortalEnv, request: Request, id: string, context: Pick<ExecutionContext, "waitUntil">) {
  const {DB: db, MOON_RELAY: relay} = env;
  try {
    const binding = channelChatBinding(env.STUDIO_CHAT_BINDINGS, id);
    if (!binding) return json({error: "Channel not found."}, {status: 404});
    if (!db || !relay) return json({error: "Channel service unavailable."}, {status: 503});
    const now = Date.now();
    let result;
    try {
      result = await channelChatAdapters[binding.platform](binding, request.headers, await readChannelBody(request), now);
    } catch {
      return json({error: "Invalid channel callback."}, {status: 400});
    }
    if (!result) return json({error: "Channel authentication failed."}, {status: 401});
    if ("challenge" in result) return json({challenge: result.challenge});
    if ("ignored" in result) return json({ok: true});
    const {message} = result;
    if (!message.id || !message.conversation || !message.thread || !message.sender || !message.text.trim() ||
        encoder.encode(message.text).length > 4096) return json({ok: true});
    const receiptScope = await scope(id, binding.platform, binding.tenant, binding.app);
    const [claim] = await db.batch([
      db.prepare(`INSERT INTO studio_channel_chat_receipts(scope,event_id,expires_at) VALUES (?,?,?)
        ON CONFLICT(scope,event_id) DO UPDATE SET expires_at=excluded.expires_at WHERE expires_at<=? RETURNING event_id`)
        .bind(receiptScope, await scope(message.id), now + day, now),
      db.prepare("DELETE FROM studio_channel_chat_receipts WHERE expires_at<=?").bind(now),
      db.prepare("DELETE FROM studio_channel_chat_threads WHERE expires_at<=? AND lease_until<=?").bind(now, now),
    ]);
    if (claim.results.length) {
      context.waitUntil(processMessage(db, relay, binding, receiptScope, message, now).then(async (notice) => {
        if (notice) await message.reply(notice);
      }).catch(() => {
        console.warn("studio_channel_chat_delivery_failed", {platform: binding.platform});
      }));
    }
    return json({ok: true});
  } catch {
    console.warn("studio_channel_chat_unavailable");
    return json({error: "Channel service unavailable."}, {status: 503});
  }
}
