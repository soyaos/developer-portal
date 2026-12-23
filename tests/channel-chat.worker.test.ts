import { Buffer } from "node:buffer";
import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { handleChannelChat } from "../src/lib/channel-chat";

const db = env.DB!;
const secret = "test-signing-key";
const token = "test-reply-token";
const tenant = "TTEST";
const app = "ATEST";
const thread = "1700000000.000001";
const subject = "github:94201";
type Platform = "dingtalk" | "feishu" | "slack";

afterEach(() => vi.unstubAllGlobals());

async function setup(platform: Platform, options: {encryptKey?: string; app?: string; robotCode?: string; members?: Record<string, string>} = {}) {
  const workspace = crypto.randomUUID();
  const project = crypto.randomUUID();
  const moon = crypto.randomUUID();
  const binding = crypto.randomUUID();
  await db.batch([
    db.prepare("INSERT INTO studio_workspaces(id,name,daily_preview_limit) VALUES (?,'Workspace',20)").bind(workspace),
    db.prepare("INSERT INTO studio_projects(id,workspace_id,name) VALUES (?,?,'Project')").bind(project, workspace),
    db.prepare("INSERT INTO studio_workspace_members VALUES (?,?,'member')").bind(workspace, subject),
    db.prepare("INSERT INTO studio_project_members VALUES (?,?)").bind(project, subject),
    db.prepare("INSERT INTO moon_nodes(id,owner_id,label,pair_expires_at,token_hash,last_seen_at) VALUES (?,?,'Test Moon',0,?,?)").bind(moon, `workspace:${workspace}`, moon, Date.now()),
    db.prepare("INSERT INTO studio_project_moons(project_id,node_id,use_model) VALUES (?,?,1)").bind(project, moon),
  ]);
  const dispatch = vi.fn(async (_payload: string, _project?: string, _timeout?: number) => new Response(
    'event: ready\ndata: {}\n\nevent: delta\ndata: {"content":"授权回复"}\n\nevent: done\ndata: {}\n\n',
    {headers: {"content-type": "text/event-stream"}},
  ));
  const relay = {getByName: vi.fn(() => ({dispatchAgentChat: dispatch}))};
  const server: PortalEnv = {DB: db, MOON_RELAY: relay as unknown as PortalEnv["MOON_RELAY"], STUDIO_CHAT_BINDINGS: JSON.stringify({
    [binding]: {platform, project, moon, agent: "daily-report", tenant, app, secret, token,
      members: {U1: subject, U2: subject, ou_user: subject, staff01: subject, "sender:opaque": subject}, ...options},
  })};
  const fetcher = vi.fn(async (url: string, _init: RequestInit) => Response.json(url.includes("tenant_access_token") ?
    {code: 0, tenant_access_token: "mock-tenant-token"} : {ok: true, errcode: 0, code: 0}));
  vi.stubGlobal("fetch", fetcher);
  const pending: Promise<unknown>[] = [];
  const handle = (request: Request) => handleChannelChat(server, request, binding, {waitUntil: (work) => pending.push(work)});
  const settled = () => Promise.all(pending.splice(0));
  return {project, moon, dispatch, fetcher, handle, settled};
}

function fixture(platform: Platform, message: string, n = 1): Record<string, unknown> {
  if (platform === "slack") return {type: "event_callback", event_id: `E${n}`, team_id: tenant, api_app_id: app,
    event: {type: "message", channel_type: "im", channel: "DCHAT", user: "U1", text: message, ts: `1700000001.00000${n}`, thread_ts: thread}};
  if (platform === "feishu") return {schema: "2.0", header: {event_id: `E${n}`, event_type: "im.message.receive_v1", tenant_key: tenant,
    app_id: app, token: secret, create_time: String(Date.now())}, event: {sender: {sender_type: "user", tenant_key: tenant, sender_id: {open_id: "ou_user"}},
    message: {message_id: `om_123${n}`, chat_id: "oc_conversation", chat_type: "p2p", message_type: "text", content: JSON.stringify({text: message})}}};
  return {msgId: `msg${n}`, chatbotCorpId: tenant, senderCorpId: tenant, chatbotUserId: app, conversationType: "1", conversationId: "conversation-1",
    senderStaffId: "staff01", senderId: "opaque", msgtype: "text", text: {content: message}, sessionWebhookExpiredTime: Date.now() + 60_000,
    sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=mock"};
}

function callback(platform: Platform, payload: unknown, timestamp = Date.now(), signingKey = secret, encryptKey?: string) {
  const ts = String(platform === "dingtalk" ? timestamp : Math.floor(timestamp / 1000));
  let body = JSON.stringify(payload);
  const headers = new Headers({"content-type": "application/json"});
  if (platform === "dingtalk") {
    headers.set("timestamp", ts);
    headers.set("sign", createHmac("sha256", signingKey).update(`${ts}\n${signingKey}`).digest("base64"));
  } else if (platform === "slack") {
    headers.set("X-Slack-Request-Timestamp", ts);
    headers.set("X-Slack-Signature", "v0=" + createHmac("sha256", signingKey).update(`v0:${ts}:${body}`).digest("hex"));
  } else if (encryptKey) {
    const iv = randomBytes(16);
    const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(encryptKey).digest(), iv);
    body = JSON.stringify({encrypt: Buffer.concat([iv, cipher.update(Buffer.from(body)), cipher.final()]).toString("base64")});
    const nonce = "mock-nonce";
    headers.set("X-Lark-Request-Timestamp", ts);
    headers.set("X-Lark-Request-Nonce", nonce);
    headers.set("X-Lark-Signature", createHash("sha256").update(ts + nonce + signingKey + body).digest("hex"));
  }
  return new Request("https://developer.example/moon/v1/channels/test", {method: "POST", headers, body});
}

it.each<Platform>(["dingtalk", "feishu", "slack"])("%s authenticates, deduplicates and replies with project-scoped Chat", async (platform) => {
  const {handle, settled, dispatch, fetcher, project} = await setup(platform);
  const body = fixture(platform, "你好");
  const bad = platform === "feishu" ? {...body, header: {...body.header as object, token: "wrong"}} : body;
  expect((await handle(callback(platform, bad, Date.now(), "wrong"))).status).toBe(401);
  if (platform !== "feishu") expect((await handle(callback(platform, body, Date.now() - 360_000))).status).toBe(401);
  const duplicate = platform === "feishu" ? {...body, header: {...body.header as object, event_id: "new-event-id"}} : body;
  const events = await Promise.all([handle(callback(platform, body)), handle(callback(platform, duplicate))]);
  expect(events.map((event) => event.status)).toEqual([200, 200]);
  await settled();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(JSON.parse(dispatch.mock.calls[0][0])).toEqual({project, agent: "daily-report", mode: "ask", message: "你好", history: []});
  expect(dispatch.mock.calls[0][1]).toBe(project);
  expect(fetcher).toHaveBeenCalledTimes(platform === "feishu" ? 2 : 1);
  const [url, init] = fetcher.mock.calls.at(-1)!;
  expect(JSON.stringify(JSON.parse(String(init.body)))).toContain("授权回复");
  expect(init.redirect).toBe("error");
  if (platform === "dingtalk") expect(url).toBe(body.sessionWebhook);
  if (platform === "feishu") expect(url).toBe("https://open.feishu.cn/open-apis/im/v1/messages/om_1231/reply");
  if (platform === "slack") expect(JSON.parse(String(init.body))).toMatchObject({channel: "DCHAT", thread_ts: thread, mrkdwn: false});
  await handle(callback(platform, fixture(platform, "第二句", 2)));
  await settled();
  expect(JSON.parse(dispatch.mock.calls[1][0]).history).toEqual([
    {role: "user", content: "你好"}, {role: "assistant", content: "授权回复"},
  ]);
});

it.each<Platform>(["dingtalk", "feishu", "slack"])("%s denies unmapped private reports once and ignores groups", async (platform) => {
  const {handle, settled, dispatch, fetcher} = await setup(platform, {members: {other: subject}});
  const report = platform === "slack" ? "report" : "/report";
  const body = fixture(platform, report);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await handle(callback(platform, body))).status).toBe(200);
    await settled();
  }
  expect(fetcher).toHaveBeenCalledTimes(platform === "feishu" ? 2 : 1);
  expect(String(fetcher.mock.calls.at(-1)![1].body)).toContain("Access denied");

  fetcher.mockClear();
  const group = fixture(platform, report, 2);
  if (platform === "dingtalk") group.conversationType = "2";
  if (platform === "feishu") Object.assign((group.event as {message: object}).message, {chat_type: "group"});
  if (platform === "slack") Object.assign(group.event as object, {channel_type: "channel"});
  expect((await handle(callback(platform, group))).status).toBe(200);
  await settled();
  expect(fetcher).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it("isolates separate threads and senders and denies revoked project access and mutation commands", async () => {
  const {handle, settled, dispatch, fetcher, project} = await setup("slack");
  async function send(n: number, text: string, fields: object = {}) {
    const body = fixture("slack", text, n);
    await handle(callback("slack", {...body, event: {...body.event as object, ...fields}}));
    await settled();
  }
  await send(1, "private history");
  await send(2, "other person", {user: "U2"});
  await send(3, "other thread", {thread_ts: "1700000000.000013"});
  await send(4, "/run");
  await send(5, "/report", {channel_type: "channel"});
  await send(6, "/report", {user: "U404"});
  await db.prepare("DELETE FROM studio_project_members WHERE project_id=? AND subject=?").bind(project, subject).run();
  await send(7, "/report");
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(dispatch.mock.calls.map(([payload]) => JSON.parse(payload).history)).toEqual([[], [], []]);
  expect(fetcher).toHaveBeenCalledTimes(6);
  expect(String(fetcher.mock.calls.at(-1)![1].body)).toContain("Access denied");
  expect(String(fetcher.mock.calls[3][1].body)).toContain("Soya Studio for actions and approvals");
});

it("accepts an encrypted Feishu callback and rejects an invalid signature", async () => {
  const encryptKey = "mock-encrypt-key";
  const {handle, settled, dispatch} = await setup("feishu", {encryptKey});
  const body = fixture("feishu", "/status");
  expect((await handle(callback("feishu", body, Date.now(), "wrong", encryptKey))).status).toBe(401);
  expect((await handle(callback("feishu", body))).status).toBe(401);
  const verification = callback("feishu", {type: "url_verification", challenge: "verify-me", token: secret}, Date.now(), encryptKey, encryptKey);
  verification.headers.delete("X-Lark-Signature");
  expect(await (await handle(verification)).json()).toEqual({challenge: "verify-me"});
  expect((await handle(callback("feishu", body, Date.now(), encryptKey, encryptKey))).status).toBe(200);
  await settled();
  expect(JSON.parse(dispatch.mock.calls[0][0]).mode).toBe("status");
});

it("checks only the configured DingTalk identity and keeps signature, tenant and member checks", async () => {
  const robotCode = "ding-test";
  const {handle, settled, dispatch, fetcher} = await setup("dingtalk", {app: undefined, robotCode});
  const payload = {...fixture("dingtalk", "/status"), robotCode};
  for (const change of [{robotCode: undefined, chatbotUserId: robotCode}, {robotCode: "other"},
    {chatbotCorpId: "other"}, {senderCorpId: "other"}]) {
    expect((await handle(callback("dingtalk", {...payload, ...change}))).status).toBe(401);
  }
  expect((await handle(callback("dingtalk", payload, Date.now(), "wrong"))).status).toBe(401);
  expect((await handle(callback("dingtalk", {...payload, senderStaffId: "other", msgId: "unknown"}))).status).toBe(200);
  await settled();
  expect(dispatch).not.toHaveBeenCalled();
  expect(String(fetcher.mock.calls[0][1].body)).toContain("Access denied");
  expect((await handle(callback("dingtalk", payload))).status).toBe(200);
  await settled();
  expect(dispatch).toHaveBeenCalledOnce();

  const legacy = await setup("dingtalk");
  expect((await legacy.handle(callback("dingtalk", {...payload, chatbotUserId: "other", robotCode: app}))).status).toBe(401);
});

it("rejects ambiguous or non-DingTalk robotCode bindings", async () => {
  for (const platform of ["dingtalk", "slack", "feishu"] as const) {
    const {handle} = await setup(platform, {app: platform === "dingtalk" ? app : undefined, robotCode: "ding-test"});
    expect((await handle(callback(platform, fixture(platform, "test")))).status).toBe(503);
  }
});

it("does not dispatch or forward to an untrusted DingTalk reply URL", async () => {
  const {handle, settled, dispatch, fetcher} = await setup("dingtalk");
  const payload = fixture("dingtalk", "test");
  expect((await handle(callback("dingtalk", {...payload, sessionWebhook: "https://oapi.dingtalk.com.untrusted.example/robot/sendBySession?session=mock"}))).status).toBe(200);
  await settled();
  expect(dispatch).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});

it("maps a DingTalk direct-message sender without enterprise staff fields", async () => {
  const {handle, settled, dispatch, fetcher} = await setup("dingtalk");
  const payload = fixture("dingtalk", "/status");
  delete payload.senderCorpId;
  delete payload.senderStaffId;

  expect((await handle(callback("dingtalk", payload))).status).toBe(200);
  await settled();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(JSON.parse(dispatch.mock.calls[0][0]).mode).toBe("status");
  expect(fetcher).toHaveBeenCalledOnce();
});

it("checks current model and Moon grants for the configured project", async () => {
  const {handle, settled, dispatch, fetcher, project, moon} = await setup("slack");
  await db.prepare("UPDATE studio_project_moons SET use_model=0 WHERE project_id=? AND node_id=?").bind(project, moon).run();
  await handle(callback("slack", fixture("slack", "Use the model")));
  await settled();
  expect(dispatch).not.toHaveBeenCalled();
  expect(String(fetcher.mock.calls[0][1].body)).toContain("Access denied");
  await handle(callback("slack", fixture("slack", "status", 2)));
  await settled();
  expect(JSON.parse(dispatch.mock.calls[0][0])).toMatchObject({project, mode: "status", message: "/status"});
  await handle(callback("slack", fixture("slack", "report", 3)));
  await settled();
  expect(JSON.parse(dispatch.mock.calls[1][0])).toMatchObject({project, mode: "report", message: "/report"});
  await db.prepare("DELETE FROM studio_project_moons WHERE project_id=? AND node_id=?").bind(project, moon).run();
  await handle(callback("slack", fixture("slack", "report", 4)));
  await settled();
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(String(fetcher.mock.calls[3][1].body)).toContain("Access denied");
});
