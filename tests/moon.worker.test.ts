import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { handleMoonOperation } from "../src/pages/moon/v1/[operation]";
import { createSession } from "../src/lib/session";
import type { StudioOverview } from "../src/lib/studio-overview";
import { studioExamples } from "../src/lib/studio-examples";

const origin = "https://developer.soyaos.ai";
const owner = createSession({id: 3101, login: "moon-owner", name: null, avatarUrl: null}, Date.now());
const other = createSession({id: 3102, login: "other-owner", name: null, avatarUrl: null}, Date.now());

function post(operation: string, body: unknown, user = owner, token = "", clientOrigin = origin, streaming = false) {
  const url = new URL("/moon/v1/" + operation, origin);
  return handleMoonOperation({
    url, params: {operation}, locals: {user},
    request: new Request(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token, Origin: clientOrigin, "Content-Type": "application/json",
        ...(streaming ? {"X-Soya-Moon-Preview": "sse"} : {}),
      },
      body: JSON.stringify(body),
    }),
  });
}

it("pairs once, relays a Studio command only for the owner, and revokes remote access", async () => {
  expect((await post("create", {label: "Office"}, owner, "", "https://untrusted.example")).status).toBe(403);
  const created = await post("create", {label: "Office"});
  expect(created.status).toBe(201);
  const { code, id } = await created.json() as { code: string; id: string };
  const paired = await post("pair", {code});
  expect(paired.status).toBe(200);
  const { token } = await paired.json() as { token: string };
  expect((await post("pair", {code})).status).toBe(404);
  expect((await post("command", {id, action: "list"}, other)).status).toBe(404);
  expect((await post("command", {id, action: "unlink"})).status).toBe(400);
  const response = post("command", {id, action: "list"});
  const delivery = await post("pull", null, owner, token);
  const cmd = await delivery.json() as {id: string; action: string};
  expect(cmd.action).toBe("list");
  expect((await post("result", {id: cmd.id, status: 200, body: {drafts: []}}, owner, token)).status).toBe(204);
  expect(await (await response).json()).toEqual({drafts: []});
  expect((await post("revoke", {id}, other)).status).toBe(404);
  expect((await post("revoke", {id})).status).toBe(204);
  expect((await post("pull", null, owner, token)).status).toBe(401);
});

it("streams live Moon deltas before completion and records the combined output", async () => {
  const {code, id} = await (await post("create", {label: "Streaming Moon"})).json() as {code: string; id: string};
  const {token} = await (await post("pair", {code})).json() as {token: string};
  const {name, description, prompt, sample} = studioExamples.zh[0];
  const response = await post("command", {
    id, action: "preview", stream: true, body: {draft: {name, description, prompt}, message: sample},
  });
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frame = async () => decoder.decode((await reader.read()).value);
  expect(await frame()).toBe("event: ready\ndata: {}\n\n");

  const delivery = await post("pull", {}, owner, token, origin, true);
  const cmd = await delivery.json() as {id: string; action: string; stream: boolean};
  expect(cmd).toMatchObject({action: "preview", stream: true});
  expect((await post("delta", {id: cmd.id, content: "wrong node"}, owner, "a".repeat(64))).status).toBe(401);
  expect((await post("delta", {id: cmd.id, content: "第一段"}, owner, token)).status).toBe(204);
  expect(await frame()).toBe('event: delta\ndata: {"content":"第一段"}\n\n');
  expect((await post("delta", {id: cmd.id, content: "\n第二段"}, owner, token)).status).toBe(204);
  expect(await frame()).toBe('event: delta\ndata: {"content":"\\n第二段"}\n\n');
  expect((await post("result", {id: cmd.id, status: 200, body: {}}, owner, token)).status).toBe(204);
  expect(await frame()).toBe("event: done\ndata: {}\n\n");
  expect((await reader.read()).done).toBe(true);
  expect((await post("delta", {id: cmd.id, content: "late"}, owner, token)).status).toBe(409);
  const workspace = await (await post("workspace", {})).json();
  expect(workspace).toMatchObject({runs: expect.arrayContaining([
    expect.objectContaining({name, sample, output: "第一段\n第二段", status: 200}),
  ])});

  const oldPoll = post("pull", {}, owner, token);
  const unsupported = await post("command", {
    id, action: "preview", stream: true, body: {draft: {name, description, prompt}, message: sample},
  });
  expect(await unsupported.text()).toContain('"status":426');
  await post("revoke", {id});
  expect((await oldPoll).status).toBe(204);
});

it("saves Cloud Studio drafts without a Moon and keeps each account's workspace private", async () => {
  const draft = {name: "cloud-draft", description: "Research", prompt: "Explain the topic."};
  expect((await post("save-draft", {draft, sample: "First sample"})).status).toBe(200);
  const updated = await post("save-draft", {draft, sample: "Second sample"});
  expect(await updated.json()).toEqual({...draft, sample: "Second sample"});
  expect(await (await post("workspace", {})).json()).toMatchObject({
    drafts: expect.arrayContaining([{...draft, sample: "Second sample"}]),
  });
  expect(await (await post("workspace", {}, other)).json()).toEqual({drafts: [], runs: [], publications: []});
  expect((await post("import-pack", {pack: btoa("invalid")})).status).toBe(400);
});

it("records preview results and publishes a downloadable SoyaPack only for the Moon owner", async () => {
  const { code, id } = await (await post("create", {label: "Studio workshop"})).json() as {code: string; id: string};
  const { token } = await (await post("pair", {code})).json() as {token: string};
  const {name, description, prompt, sample} = studioExamples.zh[1];
  const draft = {name, description, prompt};
  const content = '{"items":[{"task":"更新帮助中心","owner":"陈宁","due":null}]}';
  const preview = post("command", {id, action: "preview", body: {draft, message: sample}});
  let command = await (await post("pull", {}, owner, token)).json() as {id: string; action: string; body: unknown};
  expect(command.action).toBe("preview");
  expect(command.body).toEqual({draft, message: sample});
  expect((await post("result", {id: command.id, status: 200, body: {content}}, owner, token)).status).toBe(204);
  expect((await preview).status).toBe(200);

  const digest = "a".repeat(64);
  for (let retry = 0; retry < 2; retry++) {
    const published = post("command", {id, action: "publish", body: draft});
    command = await (await post("pull", {}, owner, token)).json() as typeof command;
    expect(command.action).toBe("publish");
    expect((await post("result", {id: command.id, status: 200, body: {...draft, digest}}, owner, token)).status).toBe(204);
    expect((await published).status).toBe(200);
  }

  const data = await (await post("workspace", {})).json() as {runs: unknown[]; publications: {id: string}[]};
  expect(data.runs).toEqual(expect.arrayContaining([expect.objectContaining({
    name: draft.name, node_label: "Studio workshop", sample, output: content, status: 200,
  })]));
  expect(data.publications.filter((publication) => (publication as {digest?: string}).digest === digest)).toHaveLength(1);
  const publication = data.publications.find((item) => (item as {digest?: string}).digest === digest)!;
  expect((await post("download-pack", {id: publication.id}, other)).status).toBe(404);
  const download = await post("download-pack", {id: publication.id});
  expect(download.headers.get("content-disposition")).toBe('attachment; filename="action-items.spk"');
  const pack = btoa(String.fromCharCode(...new Uint8Array(await download.arrayBuffer())));
  expect(await (await post("import-pack", {pack})).json()).toEqual(draft);
  await post("revoke", {id});
});

it("reports paired Moons and current deployments, with owner-scoped events and stable offline IDs", async () => {
  const operator = createSession({id: 3103, login: "overview-owner", name: null, avatarUrl: null});
  const db = (env as PortalEnv).DB!;
  async function addMoon(label: string, user = operator) {
    const {id, code} = await (await post("create", {label}, user)).json() as {id: string; code: string};
    const {token} = await (await post("pair", {code}, user)).json() as {token: string};
    return {id, token};
  }
  async function publishTo(id: string, token: string, digest: string) {
    const {name, description, prompt} = studioExamples.en[0];
    const publication = post("command", {id, action: "publish", body: {name, description, prompt}}, operator);
    const command = await (await post("pull", {}, operator, token)).json() as {id: string};
    await post("result", {id: command.id, status: 200, body: {digest}}, operator, token);
    expect((await publication).status).toBe(200);
  }
  const first = await addMoon("First Moon");
  const second = await addMoon("Second Moon");
  await post("create", {label: "Pending"}, operator);
  const foreign = await addMoon("Other owner's Moon", other);
  const version = "a".repeat(64);
  await publishTo(first.id, first.token, version);
  await publishTo(second.id, second.token, version);
  await publishTo(first.id, first.token, "b".repeat(64));
  await publishTo(first.id, first.token, version);
  await publishTo(first.id, first.token, version);

  const response = await post("overview", {}, operator);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const snapshot = await response.json() as StudioOverview;
  const deployment = {name: studioExamples.en[0].name, digest: version};
  expect(snapshot.nodes).toEqual([
    expect.objectContaining({id: first.id, online: true, deployments: [deployment]}),
    expect.objectContaining({id: second.id, online: true, deployments: [deployment]}),
  ]);
  expect(snapshot.events.filter((event) => event.kind === "deployed")).toHaveLength(4);
  expect(JSON.stringify(snapshot)).not.toContain(foreign.id);
  expect(JSON.stringify(snapshot)).not.toContain(studioExamples.en[0].prompt);
  expect((await post("overview", {cursor: -1}, operator)).status).toBe(400);
  expect((await post("overview", {}, operator, "", "https://untrusted.example")).status).toBe(403);

  expect((await post("inventory", {id: foreign.id}, operator)).status).toBe(404);
  const inventory = post("inventory", {id: second.id}, operator);
  const list = await (await post("pull", {}, operator, second.token)).json() as {id: string; action: string};
  expect(list.action).toBe("list");
  await post("result", {id: list.id, status: 200, body: {
    published: [deployment, {name: "local-agent", digest: version, prompt: "Private Moon prompt"}],
  }}, operator, second.token);
  expect(await (await inventory).json()).toEqual({updated: true});
  const verified = await (await post("overview", {cursor: snapshot.cursor}, operator)).json() as StudioOverview;
  expect(verified.nodes[1]).toMatchObject({
    inventoryAt: expect.any(Number),
    deployments: expect.arrayContaining([deployment, {name: "local-agent", digest: version}]),
  });
  expect(JSON.stringify(verified)).not.toContain("Private Moon prompt");

  const lastSeen = Date.now() - 70_000;
  await db.prepare("UPDATE moon_nodes SET last_seen_at=? WHERE id=?").bind(lastSeen, first.id).run();
  const offline = await (await post("overview", {cursor: snapshot.cursor}, operator)).json() as StudioOverview;
  expect(offline.nodes[0]).toMatchObject({online: false, lastSeenAt: lastSeen, deployments: [deployment]});
  expect(offline.events).toEqual([expect.objectContaining({kind: "offline", node_id: first.id, projected: true})]);
  expect(offline.cursor).toBe(snapshot.cursor);

  const pull = post("pull", {}, operator, first.token);
  const next = await vi.waitFor(async () => {
    const data = await (await post("overview", {cursor: offline.cursor}, operator)).json() as StudioOverview;
    expect(data.nodes[0].online).toBe(true);
    return data;
  });
  expect(next.events).toEqual([
    expect.objectContaining({id: offline.events[0].id, kind: "offline", node_id: first.id}),
    expect.objectContaining({kind: "online", node_id: first.id}),
  ]);
  const replay = await (await post("overview", {cursor: next.cursor}, operator)).json() as StudioOverview;
  expect(replay.events).toEqual([]);

  await db.batch(Array.from({length: 55}, (_, index) => db.prepare(
    "INSERT INTO studio_events(id,owner_id,node_id,kind,created_at) VALUES (?,?,?,?,?)",
  ).bind("backlog-" + index, "github:3103", second.id, "online", Date.now() + index)));
  const backlog = await (await post("overview", {cursor: replay.cursor}, operator)).json() as StudioOverview;
  expect(backlog.events).toHaveLength(50);
  expect(backlog.hasMore).toBe(true);
  const tail = await (await post("overview", {cursor: backlog.cursor}, operator)).json() as StudioOverview;
  expect(tail.events.map(({id}) => id)).toEqual(Array.from({length: 5}, (_, index) => "backlog-" + (index + 50)));
  expect(tail.hasMore).toBe(false);

  await post("revoke", {id: first.id}, operator);
  expect((await pull).status).toBe(204);
  const revoked = await (await post("overview", {}, operator)).json() as StudioOverview;
  expect(revoked.nodes.map(({id}) => id)).toEqual([second.id]);
  expect(revoked.events.every(({node_id}) => node_id === second.id)).toBe(true);
});
