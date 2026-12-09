import { expect, it, vi } from "vitest";
import { exportStudioArchive } from "../src/lib/studio-pack";
import { reviseNativeDraft, reviseSourceDraft } from "../src/lib/studio-source";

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
