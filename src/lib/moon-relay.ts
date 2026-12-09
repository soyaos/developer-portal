import { DurableObject } from "cloudflare:workers";
import { recordPreview, type PreviewRun } from "./studio-preview";

export type MoonAction = "list" | "save" | "preview" | "publish" | "agent-chat" | "studio-source";
export type MoonCommand = { id: string; action: MoonAction; body: string; stream?: true; project?: string; capability?: "agent-chat" | "studio-source" };
export type MoonResult = { status: number; body: string };

type Pending = {
  command: MoonCommand;
  sent: boolean;
  finish: (result: MoonResult) => void | Promise<void>;
  delta?: (text: string) => boolean;
};
type Poll = { streaming: boolean; projects: boolean; chat: boolean; source: boolean; finish: (command: MoonCommand | null) => void };

function supports(command: MoonCommand, poll: Pick<Poll, "streaming" | "projects" | "chat" | "source">): boolean {
  return (!command.stream || poll.streaming) && (!command.project || poll.projects) &&
    (command.capability !== "agent-chat" || poll.chat) && (command.capability !== "studio-source" || poll.source);
}

const busy = { status: 409, body: '{"error":"Moon is busy."}' };
const upgrade = { status: 426, body: '{"error":"Update Moon to a version that supports this Studio operation."}' };
const timeout = { status: 504, body: '{"error":"Moon did not finish the preview in time."}' };
const disconnected = { status: 410, body: '{"error":"Moon was disconnected."}' };
const encoder = new TextEncoder();

// There is one relay per paired node. D1 owns credentials and node ownership.
// An in-flight request is ephemeral and never re-executed after a relay restart.
export class MoonRelay extends DurableObject<PortalEnv> {
  private pending?: Pending;
  private poll?: Poll;

  dispatch(action: MoonAction, body: string, project?: string): Promise<MoonResult> {
    if (this.pending) return Promise.resolve(busy);
    const command: MoonCommand = {id: crypto.randomUUID(), action, body, project,
      ...(action === "studio-source" ? { capability: "studio-source" } : {})};
    return new Promise((resolve) => {
      this.start(command, resolve, action === "studio-source" ? 250_000 : 48_000);
    });
  }

  private start(command: MoonCommand, resolve: Pending["finish"], milliseconds: number, delta?: Pending["delta"]) {
    const finish: Pending["finish"] = (result) => {
      if (this.pending?.command.id !== command.id) return;
      clearTimeout(timer);
      this.pending = undefined;
      return resolve(result);
    };
    const timer = setTimeout(() => void finish(timeout), milliseconds);
    const poll = this.poll;
    const supported = Boolean(poll && supports(command, poll));
    this.pending = {command, sent: Boolean(poll && supported), finish, delta};
    if (poll && supported) poll.finish(command);
    else if (poll) void finish(upgrade);
  }

  dispatchPreview(body: string, run: PreviewRun, project?: string): Response {
    return this.dispatchStream({id: crypto.randomUUID(), action: "preview", body, stream: true, project}, run);
  }

  dispatchAgentChat(body: string, project?: string, timeoutMs = 55_000): Response {
    return this.dispatchStream({id: crypto.randomUUID(), action: "agent-chat", body, stream: true, project, capability: "agent-chat"}, undefined, timeoutMs);
  }

  private dispatchStream(command: MoonCommand, run?: PreviewRun, timeoutMs = 55_000): Response {
    if (this.pending) return new Response(busy.body, {status: busy.status, headers: {"content-type": "application/json"}});
    const db = this.env.DB;
    if (!db) return new Response('{"error":"Moon storage is unavailable."}', {status: 503, headers: {"content-type": "application/json"}});
    let canceled = false;
    let output = "";
    let bytes = 0;
    let heartbeat: ReturnType<typeof setInterval>;
    const relay = this;
    const stream = new ReadableStream({
      type: "bytes",
      start(controller) {
        const send = (event: string, data: object) =>
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        send("ready", {});
        heartbeat = setInterval(() => {
          if (!canceled) controller.enqueue(encoder.encode(": keepalive\n\n"));
        }, 8000);
        relay.start(command, async (result) => {
          clearInterval(heartbeat);
          const description: unknown = JSON.parse(result.body)?.error;
          const error = result.status >= 300 ? (typeof description === "string" && description || "Moon preview failed.") : "";
          try {
            if (run) await recordPreview(db, run, result.status, [output, error].filter(Boolean).join("\n"));
            if (!canceled) send(error ? "error" : "done", error ? {error, status: result.status} : {});
          } catch {
            if (!canceled) send("error", {error: "Could not save the preview history.", status: 503});
          } finally {
            if (!canceled) controller.close();
          }
        }, timeoutMs, (text) => {
          const size = encoder.encode(text).length;
          if (bytes + size > 128 << 10) {
            void relay.complete(command.id, {status: 413, body: '{"error":"Moon preview output is too large."}'});
            return false;
          }
          bytes += size;
          if (run) output += text;
          if (!canceled) send("delta", {content: text});
          return !canceled;
        });
      },
      cancel() {
        canceled = true;
        clearInterval(heartbeat);
        return relay.complete(command.id, {status: 499, body: '{"error":"Preview canceled."}'}, true);
      },
    });
    return new Response(stream, {headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "private, no-store, no-transform",
    }});
  }

  take(streaming = false, projects = false, chat = false, source = false): Promise<MoonCommand | null> {
    if (this.pending && !this.pending.sent) {
      if (supports(this.pending.command, {streaming, projects, chat, source})) {
        this.pending.sent = true;
        return Promise.resolve(this.pending.command);
      }
      void this.pending.finish(upgrade);
    }
    this.poll?.finish(null);
    return new Promise((resolve) => {
      const finish = (command: MoonCommand | null) => {
        clearTimeout(timer);
        if (this.poll?.finish === finish) this.poll = undefined;
        resolve(command);
      };
      const timer = setTimeout(() => finish(null), 18_000);
      this.poll = {streaming, projects, chat, source, finish};
    });
  }

  appendDelta(id: string, content: string): boolean {
    if (this.pending?.command.id !== id || !this.pending.sent) return false;
    return this.pending.delta?.(content) ?? false;
  }

  async complete(id: string, result: MoonResult, canceled = false): Promise<void> {
    if (this.pending?.command.id === id && (this.pending.sent || canceled)) await this.pending.finish(result);
  }

  async revoke(): Promise<void> {
    this.poll?.finish(null);
    await this.pending?.finish(disconnected);
  }
}
