import { studioAgentName } from "./studio-source";

const platforms = ["dingtalk", "feishu", "slack"] as const;
type Platform = typeof platforms[number];
type Binding = {
  platform: Platform;
  project: string;
  moon: string;
  agent: string;
  tenant: string;
  app: string;
  byRobotCode: boolean;
  secret: string;
  token?: string;
  encryptKey?: string;
  members: Record<string, string>;
};

type Message = {
  id: string;
  sender: string;
  conversation: string;
  thread: string;
  text: string;
  reply: (text: string) => Promise<void>;
};

type Callback = {message: Message} | {challenge: string} | {ignored: true} | null;
type JSONObject = Record<string, unknown>;

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();
const ignored = {ignored: true} as const;
const object = (value: unknown): JSONObject =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JSONObject : {};
const string = (value: unknown, limit = 256): string => typeof value === "string" && value.length <= limit ? value : "";

export function channelChatBinding(config: string | undefined, id: string): Binding | undefined {
  if (!config || !uuid.test(id)) return;
  const root = object(JSON.parse(config));
  if (!Object.hasOwn(root, id)) return;
  const value = object(root[id]);
  const platform = platforms.find((item) => item === value.platform);
  const project = string(value.project);
  const moon = string(value.moon);
  const agent = string(value.agent);
  const tenant = string(value.tenant);
  const byRobotCode = value.robotCode !== undefined;
  const app = string(byRobotCode ? value.robotCode : value.app);
  const secret = string(value.secret, 4096);
  const token = string(value.token, 4096);
  const encryptKey = string(value.encryptKey, 4096);
  if (!platform || !uuid.test(project) || !uuid.test(moon) || !studioAgentName.test(agent) ||
      !tenant || !app || !secret || (platform !== "dingtalk" && !token) ||
      (byRobotCode && (platform !== "dingtalk" || value.app !== undefined)) ||
      (value.encryptKey !== undefined && (platform !== "feishu" || !encryptKey))) {
    throw new Error("Invalid channel Chat binding");
  }
  const members: Record<string, string> = Object.create(null);
  for (const [sender, subject] of Object.entries(object(value.members))) {
    if (typeof subject !== "string" || !/^github:\d+$/.test(subject)) throw new Error("Invalid channel Chat member");
    members[sender] = subject;
  }
  return {platform, project, moon, agent, tenant, app, byRobotCode, secret, token, encryptKey, members};
}

function equal(expected: string, actual: unknown): boolean {
  if (typeof actual !== "string") return false;
  const left = encoder.encode(expected);
  const right = encoder.encode(actual);
  // Workers exposes timingSafeEqual as a SubtleCrypto extension.
  const subtle = crypto.subtle as SubtleCrypto & {timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean};
  return left.length === right.length && subtle.timingSafeEqual(left, right);
}

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (value) => value.toString(16).padStart(2, "0")).join("");
}

export async function channelChatHash(bytes: Uint8Array<ArrayBuffer>) {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

function prefixed(prefix: string, body: Uint8Array<ArrayBuffer>) {
  const start = encoder.encode(prefix);
  const bytes = new Uint8Array(start.length + body.length);
  bytes.set(start);
  bytes.set(body, start.length);
  return bytes;
}

async function sign(secret: string, bytes: Uint8Array<ArrayBuffer>) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
  return crypto.subtle.sign("HMAC", key, bytes);
}

function fresh(timestamp: unknown, multiplier: number, now: number): timestamp is string {
  return typeof timestamp === "string" && /^\d{10,13}$/.test(timestamp) &&
    Math.abs(now - Number(timestamp) * multiplier) <= 5 * 60_000;
}

async function post(url: string, body: object, token?: string): Promise<JSONObject> {
  const headers = new Headers({"content-type": "application/json"});
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(url, {method: "POST", headers, body: JSON.stringify(body),
    redirect: "error", signal: AbortSignal.timeout(2500)});
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Channel Chat reply rejected");
  }
  return object(JSON.parse(new TextDecoder().decode(await readChannelBody(response, 32 << 10))));
}

export async function readChannelBody(input: Request | Response, limit = 64 << 10): Promise<Uint8Array<ArrayBuffer>> {
  const reader = input.body?.getReader();
  if (!reader) throw new Error("Missing callback payload");
  const buffer = new Uint8Array(limit);
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) return buffer.subarray(0, size);
      if (size + value.length > limit) {
        await reader.cancel();
        throw new Error("Channel payload too large");
      }
      buffer.set(value, size);
      size += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

async function dingtalk(binding: Binding, headers: Headers, raw: Uint8Array<ArrayBuffer>, now: number): Promise<Callback> {
  const timestamp = headers.get("timestamp");
  if (!fresh(timestamp, 1, now)) return null;
  const signature = new Uint8Array(await sign(binding.secret, encoder.encode(`${timestamp}\n${binding.secret}`)));
  if (!equal(btoa(String.fromCharCode(...signature)), headers.get("sign"))) return null;
  const body = object(JSON.parse(new TextDecoder().decode(raw)));
  const identity = binding.byRobotCode ? body.robotCode : body.chatbotUserId;
  if (identity !== binding.app ||
      (body.chatbotCorpId !== undefined && body.chatbotCorpId !== binding.tenant) ||
      (body.senderCorpId !== undefined && body.senderCorpId !== binding.tenant)) return null;
  if ((body.conversationType !== "1" && body.conversationType !== 1) || body.msgtype !== "text") return ignored;
  const endpoint = URL.parse(string(body.sessionWebhook, 4096));
  if (!endpoint || endpoint.origin !== "https://oapi.dingtalk.com" || endpoint.pathname !== "/robot/sendBySession" ||
      endpoint.username || endpoint.password || endpoint.hash || !endpoint.search ||
      typeof body.sessionWebhookExpiredTime !== "number" || body.sessionWebhookExpiredTime <= now) return ignored;
  const conversation = string(body.conversationId);
  const senderId = string(body.senderId);
  const sender = (body.senderCorpId === binding.tenant && string(body.senderStaffId)) || (senderId && `sender:${senderId}`);
  return {message: {id: string(body.msgId), sender, conversation, thread: conversation,
    text: string(object(body.text).content, 8192),
    async reply(text) {
      const result = await post(endpoint.href, {msgtype: "text", text: {content: text}});
      if (result.errcode !== 0) throw new Error("DingTalk reply rejected");
    },
  }};
}

async function feishu(binding: Binding, headers: Headers, raw: Uint8Array<ArrayBuffer>, now: number): Promise<Callback> {
  let body = object(JSON.parse(new TextDecoder().decode(raw)));
  let signed = false;
  if (binding.encryptKey) {
    if (typeof body.encrypt !== "string") return null;
    const ts = headers.get("X-Lark-Request-Timestamp");
    const nonce = headers.get("X-Lark-Request-Nonce");
    const signature = headers.get("X-Lark-Signature");
    signed = !!nonce && fresh(ts, 1000, now) && equal(await channelChatHash(prefixed(ts + nonce + binding.encryptKey, raw)), signature);
    if (signature && !signed) return null;
    const data = Uint8Array.from(atob(body.encrypt), (character) => character.charCodeAt(0));
    if (data.length < 32) return null;
    const key = await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", encoder.encode(binding.encryptKey)),
      "AES-CBC", false, ["decrypt"]);
    try {
      const plain = await crypto.subtle.decrypt({name: "AES-CBC", iv: data.subarray(0, 16)},
        key, data.subarray(16));
      body = object(JSON.parse(new TextDecoder().decode(plain)));
    } catch {
      return null;
    }
  }
  if (body.type === "url_verification") {
    const challenge = string(body.challenge);
    return challenge && equal(binding.secret, body.token) ? {challenge} : null;
  }
  const header = object(body.header);
  if (body.schema !== "2.0" || !equal(binding.secret, header.token) || header.app_id !== binding.app ||
      header.tenant_key !== binding.tenant || (binding.encryptKey && !signed)) return null;
  if (header.event_type !== "im.message.receive_v1" || typeof header.create_time !== "string" ||
      !/^\d{13}$/.test(header.create_time) || Number(header.create_time) > now + 300_000 ||
      Number(header.create_time) <= now - 86_400_000) return ignored;
  const event = object(body.event);
  const sender = object(event.sender);
  const message = object(event.message);
  if (sender.sender_type !== "user" || sender.tenant_key !== binding.tenant || message.chat_type !== "p2p" ||
      message.message_type !== "text") return ignored;
  const messageId = string(message.message_id);
  if (!/^om_[A-Za-z0-9]+$/.test(messageId)) return ignored;
  const conversation = string(message.chat_id);
  const thread = string(message.thread_id) || string(message.root_id);
  const content = object(JSON.parse(string(message.content, 48 << 10)));
  return {message: {id: messageId, sender: string(object(sender.sender_id).open_id), conversation,
    thread: thread || conversation, text: string(content.text, 8192),
    async reply(text) {
      const auth = await post("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
        app_id: binding.app, app_secret: binding.token,
      });
      const access = string(auth.tenant_access_token, 4096);
      if (auth.code !== 0 || !access) throw new Error("Feishu token unavailable");
      const result = await post(`https://open.feishu.cn/open-apis/im/v1/messages/${messageId}/reply`, {
        msg_type: "text", content: JSON.stringify({text}), reply_in_thread: !!thread,
      }, access);
      if (result.code !== 0) throw new Error("Feishu reply rejected");
    },
  }};
}

async function slack(binding: Binding, headers: Headers, raw: Uint8Array<ArrayBuffer>, now: number): Promise<Callback> {
  const timestamp = headers.get("X-Slack-Request-Timestamp");
  if (!fresh(timestamp, 1000, now) || !equal("v0=" + hex(await sign(binding.secret, prefixed(`v0:${timestamp}:`, raw))),
    headers.get("X-Slack-Signature"))) return null;
  const body = object(JSON.parse(new TextDecoder().decode(raw)));
  if (body.type === "url_verification") {
    const challenge = string(body.challenge);
    return challenge ? {challenge} : null;
  }
  if (body.team_id !== binding.tenant || body.api_app_id !== binding.app) return null;
  const event = object(body.event);
  if (body.type !== "event_callback" || event.type !== "message" || event.channel_type !== "im" ||
      event.bot_id || event.subtype || event.team !== undefined && event.team !== binding.tenant) return ignored;
  const conversation = string(event.channel);
  const thread = string(event.thread_ts);
  const timestampId = string(event.ts);
  if (!/^D[A-Z0-9]+$/.test(conversation) || !/^\d+\.\d+$/.test(timestampId) ||
      thread && !/^\d+\.\d+$/.test(thread)) return ignored;
  return {message: {id: string(body.event_id), sender: string(event.user), conversation, thread: thread || timestampId,
    text: string(event.text, 8192),
    async reply(text) {
      const result = await post("https://slack.com/api/chat.postMessage", {channel: conversation, thread_ts: thread || timestampId,
        text, mrkdwn: false, unfurl_links: false, unfurl_media: false}, binding.token);
      if (result.ok !== true) throw new Error("Slack reply rejected");
    },
  }};
}

export const channelChatAdapters = {dingtalk, feishu, slack};
