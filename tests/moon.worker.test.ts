import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { handleMoonOperation } from "../src/pages/moon/v1/[operation]";
import { createSession } from "../src/lib/session";
import type { StudioOverview } from "../src/lib/studio-overview";
import { studioExamples } from "../src/lib/studio-examples";

const origin = "https://developer.soyaos.ai";
const owner = createSession({id: 3101, login: "moon-owner", name: null, avatarUrl: null}, Date.now());
const other = createSession({id: 3102, login: "other-owner", name: null, avatarUrl: null}, Date.now());

function post(operation: string, body: unknown, user = owner, token = "", clientOrigin = origin, streaming = false, project?: string, projects = false) {
  const url = new URL("/moon/v1/" + operation, origin);
  if (project) url.searchParams.set("project", project);
  if (operation === "overview-all") {
    url.searchParams.set("all", "1");
    operation = "overview";
  }
  return handleMoonOperation({
    url, params: {operation}, locals: {user},
    request: new Request(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token, Origin: clientOrigin, "Content-Type": "application/json",
        ...(streaming ? {"X-Soya-Moon-Preview": "sse"} : {}),
        ...(projects ? {"X-Soya-Moon-Projects": "v1"} : {}),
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


it("provisions one personal project concurrently and keeps its resource IDs across renames", async () => {
  const user = createSession({id: 3110, login: "new-studio-user", name: null, avatarUrl: null}, Date.now());
  const requests = await Promise.all(Array.from({length: 6}, () => post("projects", {}, user)));
  const catalogs = await Promise.all(requests.map((response) => response.json()));
  expect(catalogs.every((catalog) => JSON.stringify(catalog) === JSON.stringify(catalogs[0]))).toBe(true);
  const {projects: [project]} = catalogs[0] as {projects: [{id: string; workspaceId: string}]};
  expect((await post("settings", {workspaceName: "My workspace", projectName: "My agents"}, user, "", origin, false, project.id)).status).toBe(204);
  const after = await (await post("projects", {}, user)).json();
  expect(after).toMatchObject({projects: [{...project, workspaceName: "My workspace", name: "My agents"}]});
});

it("keeps members, publications and runtime events scoped when two projects share a Moon", async () => {
  const first = await (await post("create-workspace", {name: "Team"})).json() as {id: string};
  const inProject = (op: string, body: unknown, project = first.id, user = owner) =>
    post(op, body, user, "", origin, false, project);
  const second = await (await inProject("create-project", {name: "Private"})).json() as {id: string};
  expect((await inProject("project-member", {githubId: 3102, granted: true})).status).toBe(204);
  expect((await inProject("workspace", {}, first.id, other)).status).toBe(200);
  expect((await inProject("workspace", {}, second.id, other)).status).toBe(404);

  const {id, code} = await (await inProject("create", {label: "Shared"})).json() as {id: string; code: string};
  const {token} = await (await post("pair", {code})).json() as {token: string};
  expect((await inProject("project-moon", {id, granted: true}, second.id)).status).toBe(204);
  expect((await inProject("command", {id, action: "preview"}, first.id, other)).status).toBe(403);
  const publish = inProject("command", {id, action: "publish", body: {name: "agent", description: "Secret", prompt: "Private prompt"}}, second.id);
  const command = await (await post("pull", {}, owner, token, origin, false, undefined, true)).json() as {id: string};
  expect(command).toMatchObject({project: second.id, action: "publish"});
  const digest = "a".repeat(64);
  await post("result", {id: command.id, status: 201, body: {digest}}, owner, token);
  expect((await publish).status).toBe(201);

  const privateOverview = await (await inProject("overview", {}, second.id)).json() as StudioOverview;
  expect(privateOverview.nodes[0].deployments).toEqual([{name: "agent", digest}]);
  expect(privateOverview.events.some((event) => event.agent === "agent")).toBe(true);
  const overview = await (await inProject("overview", {}, first.id, other)).json();
  expect(overview).toMatchObject({nodes: [{id, deployments: []}], events: []});
  const aggregate = await (await post("overview-all", {}, other)).json() as StudioOverview;
  expect(aggregate.nodes.find((node) => node.id === id)?.deployments).toEqual([]);
  expect(aggregate.events.some((event) => event.projectId === second.id)).toBe(false);
  const ownerAggregate = await (await post("overview-all", {}, owner)).json() as StudioOverview;
  expect(ownerAggregate.nodes.find((node) => node.id === id)?.deployments)
    .toEqual([{name: "agent", digest, projectId: second.id}]);
  expect(await (await inProject("workspace", {}, first.id, other)).json()).toMatchObject({publications: []});
  const privateWorkspace = await (await inProject("workspace", {}, second.id)).json() as {publications: [{id: string}]};
  expect((await inProject("download-pack", {id: privateWorkspace.publications[0].id}, first.id, other)).status).toBe(404);

  const oldPoll = post("pull", {}, owner, token);
  expect((await inProject("command", {id, action: "list"}, first.id, other)).status).toBe(426);
  expect(ownerAggregate.nodes.find((node) => node.id === id)?.projectIds?.sort()).toEqual([first.id, second.id].sort());
  expect((await inProject("project-moon", {id, granted: false}, second.id)).status).toBe(204);
  const after = await (await post("overview-all", {}, owner)).json() as StudioOverview;
  expect(after.projectIds).toContain(second.id);
  expect(after.nodes.find((node) => node.id === id)).toMatchObject({projectIds: [first.id], deployments: []});
  expect(after.events.some((event) => event.projectId === second.id && event.node_id === id)).toBe(false);
  await inProject("revoke", {id});
  expect((await oldPoll).status).toBe(204);
});


it("limits Studio CLI keys to project discovery and authorized draft writes", async () => {
  const {key} = await (await post("cli-key", {})).json() as {key: string};
  function cli(operation: string, body: unknown) {
    const url = new URL("/moon/v1/" + operation, origin);
    return handleMoonOperation({
      url, params: {operation}, locals: {user: null},
      request: new Request(url, {method: "POST",
        headers: {Authorization: "Bearer " + key, "Content-Type": "application/json"},
        body: JSON.stringify(body),
      }),
    });
  }
  expect((await cli("projects", {})).status).toBe(200);
  expect((await cli("save-draft", {
    draft: {name: "terminal-draft", description: "CLI draft", prompt: "Explain the topic."}, sample: "Example",
  })).status).toBe(200);
  expect((await cli("workspace", {})).status).toBe(401);
  expect((await cli("create-workspace", {name: "Team"})).status).toBe(401);
});


it("reserves a workspace preview quota once across concurrent requests", async () => {
  const {id} = await (await post("create-workspace", {name: "Quota team"})).json() as {id: string};
  const scope = (operation: string, body: unknown) => post(operation, body, owner, "", origin, false, id);
  expect((await scope("settings", {workspaceName: "Quota team", projectName: "Agent project", dailyPreviewLimit: 1})).status).toBe(204);
  const {id: nodeId, code} = await (await scope("create", {label: "Preview Moon"})).json() as {id: string; code: string};
  const {token} = await (await post("pair", {code})).json() as {token: string};
  await scope("project-moon", {id: nodeId, granted: true, useModel: true});
  const {name, description, prompt, sample} = studioExamples.zh[0];
  const preview = {id: nodeId, action: "preview", body: {draft: {name, description, prompt}, message: sample}};
  const requests = [scope("command", preview), scope("command", preview)];
  const command = await (await post("pull", {}, owner, token, origin, false, undefined, true)).json() as {id: string};
  await post("result", {id: command.id, status: 200, body: {content: "OK"}}, owner, token);
  expect((await Promise.all(requests)).map(({status}) => status).sort()).toEqual([200, 429]);
});

it("scopes Agent Chat keys and sessions and streams only authorized Moon responses", async () => {
  const {projects} = await (await post("projects", {})).json<{projects: {id: string}[]}>();
  const project = projects[0].id;
  const {code, id} = await (await post("create", {label: "Agent Chat Moon"})).json<{code: string; id: string}>();
  const {token} = await (await post("pair", {code})).json<{token: string}>();
  const input = {id, agent: "daily-report", mode: "report"};
  const keyResponse = await post("agent-chat-key", input, owner, "", origin, false, project);
  expect(keyResponse.status).toBe(201);
  const {key} = await keyResponse.json<{key: string}>();
  const external = (body: unknown, raw = key) => {
    const url = new URL("/moon/v1/agent-chat?project=" + project, origin);
    return handleMoonOperation({url, params: {operation: "agent-chat"}, locals: {user: null},
      request: new Request(url, {method: "POST", headers: {Authorization: "Bearer " + raw}, body: JSON.stringify(body)})});
  };
  expect((await post("agent-chat", input, other, "", origin, false, project)).status).toBe(404);
  expect((await external({...input, agent: "another-agent"})).status).toBe(404);
  expect((await external({...input, mode: "run"})).status).toBe(403);

  const response = await external(input);
  const session = response.headers.get("X-Soya-Chat-Session");
  expect(session).toBeTruthy();
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect((await post("agent-chat", {...input, session}, owner, "", origin, false, project)).status).toBe(404);

  const url = new URL("/moon/v1/pull", origin);
  const delivery = await handleMoonOperation({url, params: {operation: "pull"}, locals: {user: null},
    request: new Request(url, {method: "POST", headers: {
      Authorization: "Bearer " + token, "X-Soya-Moon-Preview": "sse", "X-Soya-Moon-Agent-Chat": "v1",
    }})});
  const command = await delivery.json<{id: string}>();
  expect(command).toMatchObject({action: "agent-chat", stream: true, body: {project, agent: input.agent, mode: "report"}});
  await post("delta", {id: command.id, content: "Authorized project report"}, owner, token);
  await post("result", {id: command.id, status: 200, body: {}}, owner, token);
  expect(await response.text()).toContain('event: delta\ndata: {"content":"Authorized project report"}');
  expect(await (await post("workspace", {})).json()).not.toMatchObject({runs: expect.arrayContaining([expect.objectContaining({name: input.agent})])});
});

it("accounts for model Chat separately from Studio previews and rejects an old Moon", async () => {
  const user = createSession({id: 91402, login: "chat-quota", name: null, avatarUrl: null}, Date.now());
  const {projects} = await (await post("projects", {}, user)).json<{projects: {id: string; workspaceId: string}[]}>();
  const project = projects[0];
  expect((await post("settings", {workspaceName: "Chat", projectName: "Default", dailyPreviewLimit: 1}, user)).status).toBe(204);
  const {code, id} = await (await post("create", {label: "Old Moon"}, user)).json<{code: string; id: string}>();
  const {token} = await (await post("pair", {code}, user)).json<{token: string}>();
  const {name, description, prompt, sample} = studioExamples.zh[0];
  const poll = post("pull", {}, user, token, origin, true);
  const first = await post("agent-chat", {id, agent: name, message: sample}, user);
  expect(await first.text()).toContain('"status":426');
  expect((await post("agent-chat", {id, agent: name, message: sample}, user)).status).toBe(429);
  const preview = await post("command", {id, action: "preview", body: {draft: {name, description, prompt}, message: sample}, stream: true}, user);
  expect(preview.status).toBe(200);
  const command = await (await poll).json<{id: string}>();
  await post("result", {id: command.id, status: 200, body: {}}, user, token);
  expect(await preview.text()).toContain("event: done");
  expect(await env.DB.prepare("SELECT requests FROM studio_workspace_chat_usage WHERE workspace_id=?")
    .bind(project.workspaceId).first()).toEqual({requests: 1});
});

it("keeps source authoring scoped to the selected project and requires browser approval to publish", async () => {
  const user = createSession({id: 91403, login: "source-owner", name: null, avatarUrl: null}, Date.now());
  const {projects: [project]} = await (await post("projects", {}, user)).json<{projects: {id: string}[]}>();
  const {code, id} = await (await post("create", {label: "Source Moon"}, user)).json<{code: string; id: string}>();
  const {token} = await (await post("pair", {code}, user)).json<{token: string}>();
  const {key} = await (await post("cli-key", {}, user)).json<{key: string}>();
  const agent = "offline-daily";
  const archive = {id, agent, mode: "trial", pack: btoa("signed source archive"), sample: "two items", expected: "2"};
  const release = {id, agent, mode: "publish", digest: "1".repeat(64), base: "", confirmed: true};
  const external = (body: unknown) => {
    const url = new URL("/moon/v1/source-operation?project=" + project.id, origin);
    return handleMoonOperation({url, params: {operation: "source-operation"}, locals: {user: null},
      request: new Request(url, {method: "POST", headers: {Authorization: "Bearer " + key}, body: JSON.stringify(body)})});
  };
  expect((await post("source-operation", archive, other, "", origin, false, project.id)).status).toBe(404);
  expect((await external(release)).status).toBe(403);
  expect((await post("source-operation", {...release, confirmed: false}, user)).status).toBe(403);
  const pending = external(archive);
  const url = new URL("/moon/v1/pull", origin);
  const delivered = async () => (await handleMoonOperation({url, params: {operation: "pull"},
    locals: {user: null}, request: new Request(url, {method: "POST", headers: {
      Authorization: "Bearer " + token, "X-Soya-Moon-Studio-Source": "v1",
    }})})).json<{id: string}>();
  const command = await delivered();
  expect(command).toMatchObject({action: "studio-source", body: {
    project: project.id, agent, mode: "trial", pack: archive.pack, sample: archive.sample, expected: archive.expected,
  }});
  await post("result", {id: command.id, status: 200, body: {passed: true, digest: release.digest, base: ""}}, user, token);
  expect(await (await pending).json()).toMatchObject({passed: true, digest: release.digest});
  const publish = post("source-operation", release, user);
  const approval = await delivered();
  expect(approval).toMatchObject({action: "studio-source", body: {mode: "publish", agent, digest: release.digest}});
  await post("result", {id: approval.id, status: 200, body: {digest: release.digest}}, user, token);
  expect((await publish).status).toBe(200);
});

it("permits only explicitly scoped Chat keys to request a revision for their Agent", async () => {
  const user = createSession({id: 91404, login: "revision-owner", name: null, avatarUrl: null}, Date.now());
  const {projects: [project]} = await (await post("projects", {}, user)).json<{projects: {id: string}[]}>();
  const {code, id} = await (await post("create", {label: "Revision Moon"}, user)).json<{code: string; id: string}>();
  const {token} = await (await post("pair", {code}, user)).json<{token: string}>();
  const agent = "revision-daily";
  const mint = async (allowRevision: boolean) => (await post("agent-chat-key", {id, agent, allowRevision}, user))
    .json<{key: string}>();
  const {key: ordinary} = await mint(false);
  const {key: revisionKey} = await mint(true);
  const input = {id, agent, mode: "revise", message: "Handle the changed schema.", reason: "failure"};
  const external = (key: string, body: object) => {
    const url = new URL("/moon/v1/source-operation?project=" + project.id, origin);
    return handleMoonOperation({url, params: {operation: "source-operation"}, locals: {user: null},
      request: new Request(url, {method: "POST", headers: {Authorization: "Bearer " + key}, body: JSON.stringify(body)})});
  };
  expect((await external(ordinary, input)).status).toBe(403);
  expect((await external(revisionKey, {...input, agent: "another-agent"})).status).toBe(404);
  expect((await external(revisionKey, {...input, mode: "rollback", confirmed: true})).status).toBe(404);
  expect((await post("source-operation", {...input, mode: "rollback", confirmed: false}, user)).status).toBe(403);
  const response = external(revisionKey, input);
  const url = new URL("/moon/v1/pull", origin);
  const poll = await handleMoonOperation({url, params: {operation: "pull"}, locals: {user: null},
    request: new Request(url, {method: "POST", headers: {
      Authorization: "Bearer " + token, "X-Soya-Moon-Studio-Source": "v1",
    }})});
  const command = await poll.json<{id: string}>();
  expect(command).toMatchObject({action: "studio-source", body: {mode: "revision-context", agent, reason: "failure"}});
  await post("result", {id: command.id, status: 409, body: {error: "The latest failures have not repeated."}}, user, token);
  expect((await response).status).toBe(409);
});

it("keeps Workspace and Project settings independent and owner-only", async () => {
  const {id} = await (await post("create-workspace", {name: "Before workspace"})).json() as {id: string};
  const settings = (body: unknown, user = owner) => post("settings", body, user, "", origin, false, id);
  expect((await post("project-member", {githubId: 3102, granted: true}, owner, "", origin, false, id)).status).toBe(204);
  expect((await settings({workspaceName: "Unauthorized"}, other)).status).toBe(403);
  const updates = await Promise.all([
    settings({workspaceName: "After workspace", dailyPreviewLimit: 12}),
    settings({projectName: "After project"}),
  ]);
  expect(updates.map(({status}) => status)).toEqual([204, 204]);
  expect((await settings({workspaceName: "Renamed workspace"})).status).toBe(204);
  const {projects} = await (await post("projects", {})).json() as {projects: {id: string}[]};
  expect(projects.find((project) => project.id === id)).toMatchObject({
    workspaceName: "Renamed workspace", name: "After project", dailyPreviewLimit: 12,
  });
});
