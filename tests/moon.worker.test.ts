import { expect, it } from "vitest";
import { handleMoonOperation } from "../src/pages/moon/v1/[operation]";
import { createSession } from "../src/lib/session";

const origin = "https://developer.soyaos.ai";
const owner = createSession({id: 3101, login: "moon-owner", name: null, avatarUrl: null}, Date.now());
const other = createSession({id: 3102, login: "other-owner", name: null, avatarUrl: null}, Date.now());

function post(operation: string, body: unknown, user = owner, token = "", clientOrigin = origin) {
  const url = new URL("/moon/v1/" + operation, origin);
  return handleMoonOperation({
    url, params: {operation}, locals: {user},
    request: new Request(url, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, Origin: clientOrigin, "Content-Type": "application/json" },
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
