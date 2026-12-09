import { expect, it, vi } from "vitest";
import { parse } from "yaml";
import { exportStudioArchive } from "../src/lib/studio-pack";
import { readProductionSourceDraft } from "../src/lib/studio-source-client";
import { generateSourceDraft, readSourceRequest, reviseNativeDraft, reviseSourceDraft, streamProductionSourceDraft } from "../src/lib/studio-source";

it("authors a trusted production draft from the request and leaves scheduling to the Moon", async () => {
  const go = 'package main\nfunc main() { println("fixture") }';
  const run = vi.fn().mockResolvedValue({choices: [{finish_reason: "stop", message: {content: go}}]});
  const env = {AI: {run} as unknown as Ai} as PortalEnv;
  const input = {name: "nightly", version: "0.1.0", description: "Production report", instruction: "Count requests.",
    profile: "trusted-moon-v1", at: "07:00", zone: "Asia/Shanghai"};
  const draft = await generateSourceDraft(env, readSourceRequest(input), new AbortController().signal);
  const manifest = parse(draft.files["soyapack.yaml"]);
  expect(manifest).toMatchObject({
    affinity: "moon", determinism: "stateful",
    source: {profile: "trusted-moon-v1", capabilities: ["kubernetes.logs", "dingtalk.send"]},
  });
  expect(manifest).not.toHaveProperty("schedules");
  expect(manifest).not.toHaveProperty("expose");
  expect(draft.files["main.go"]).toBe(go + "\n");
  expect(draft.files).not.toHaveProperty("source.sig");
  expect(run.mock.calls[0][1].messages[1].content).toBe(input.instruction);
  for (const mode of ["dry-run", "check-delivery", "deliver"]) {
    expect(run.mock.calls[0][1].messages[0].content).toContain(mode);
  }
  expect(() => readSourceRequest({...input, profile: "arbitrary-native"})).toThrow();
  run.mockResolvedValueOnce({choices: [{finish_reason: "length", message: {content: go}}]});
  await expect(generateSourceDraft(env, readSourceRequest(input), new AbortController().signal)).rejects.toThrow(/before finishing/);
  const output = `data: ${JSON.stringify({choices: [{delta: {content: go}}]})}\n\ndata: [DONE]\n\n`;
  run.mockResolvedValueOnce(new ReadableStream({
    start(controller) {
      for (const piece of [output.slice(0, 29), output.slice(29)]) controller.enqueue(new TextEncoder().encode(piece));
      controller.close();
    },
  }));
  const streamed = await streamProductionSourceDraft(env, readSourceRequest(input), new AbortController().signal);
  const headers = streamed.headers;
  await expect(readProductionSourceDraft(streamed)).resolves.toEqual(draft);
  await expect(readProductionSourceDraft(new Response(output.split("data: [DONE]")[0], {headers})))
    .rejects.toThrow(/ended before/);
  expect(run.mock.lastCall?.[1].stream).toBe(true);
  expect(run.mock.lastCall?.[1].chat_template_kwargs).toEqual({enable_thinking: false});
  run.mockResolvedValueOnce(new Response(output).body);
  const followUp = readSourceRequest({...input, instruction: "Keep the report, add a status ranking.", previousSource: go});
  await expect(readProductionSourceDraft(await streamProductionSourceDraft(env, followUp, new AbortController().signal)))
    .resolves.toEqual(draft);
  expect(JSON.parse(run.mock.lastCall?.[1].messages[1].content)).toMatchObject({
    request: followUp.instruction, currentSource: go,
  });
  expect(() => readSourceRequest({...input, profile: "offline-v1", previousSource: go})).toThrow();
});

it("uses only parsed run codes and binds a proposed revision to the active signed source", async () => {
  const run = vi.fn().mockResolvedValue({response: "package main\nfunc main() { println(2) }"});
  const env = {AI: {run} as unknown as Ai} as PortalEnv;
  const archive = exportStudioArchive({
    "soyapack.yaml": "name: daily\nversion: 0.1.0\nsource:\n  profile: offline-v1\n",
    "main.go": "package main\nfunc main() { println(1) }\n",
    "source.sig": "excluded-signature",
  });
  const bytes = new Uint8Array(await new Response(archive).arrayBuffer());
  const base = "a".repeat(64);
  const diagnostics = {runs: [{id: "2026-12-09", status: "collection_failed", failure_code: "report_missing",
    artifact: "/private/path", raw: "excluded-diagnostic"}]};
  const result = await reviseSourceDraft(env, "daily", btoa(String.fromCharCode(...bytes)), base, "Print 2", diagnostics,
    new AbortController().signal);
  const prompt = JSON.stringify(run.mock.calls[0]);
  expect(prompt).toContain("report_missing");
  for (const value of ["excluded-signature", "/private/path", "excluded-diagnostic"]) expect(prompt).not.toContain(value);
  expect(result.base).toBe(base);
  expect(result.files["soyapack.yaml"]).toContain("version: 0.1.1");
  expect(result.files["soyapack.yaml"]).toContain("x-studio-base: " + base);
  expect(result.files["main.go"]).toContain("println(2)");
});

it("returns a native candidate and fixture tests without exposing production diagnostics", async () => {
  const run = vi.fn().mockResolvedValue({response: JSON.stringify({
    source: "package daily\nfunc report() string { return \"report\" }",
    test: "package daily\nimport \"testing\"\nfunc TestReport(t *testing.T) {}",
  })});
  const env = {AI: {run} as unknown as Ai} as PortalEnv;
  const result = await reviseNativeDraft(env, "daily", "package daily\nfunc report() string { return \"old\" }",
    "Fix a parser", {runs: [{status: "collection_failed", failure_code: "report_missing", artifact: "secret-path"}]},
    new AbortController().signal);
  expect(result).toMatchObject({kind: "native", name: "daily", source: expect.stringContaining("report"),
    test: expect.stringContaining("TestReport")});
  expect(JSON.stringify(run.mock.calls)).not.toContain("secret-path");
  expect(result).not.toHaveProperty("files");
  expect(result).not.toHaveProperty("digest");
});
