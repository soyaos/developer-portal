import { expect, it } from "vitest";
import { handleMoonOperation } from "../src/pages/moon/v1/[operation]";
import { createSession } from "../src/lib/session";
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
