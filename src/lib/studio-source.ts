import { stringify } from "yaml";
import { ControlPlaneError } from "./control-plane";
import { WORKERS_AI_MODEL } from "./inference-api";

const encoder = new TextEncoder();
export const studioAgentName = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const targets = ["darwin/arm64", "darwin/amd64", "linux/arm64", "linux/amd64"];
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[a-zA-Z0-9.-]+)?$/;

type SourceRequest = {
  name: string;
  version: string;
  description: string;
  instruction: string;
  toolchain: string;
  at: string;
  zone: string;
};

export function readSourceRequest(input: Record<string, unknown>): SourceRequest {
  const {name, version, description, instruction, toolchain = "go1.23.12", at = "", zone = ""} = input;
  const bad = () => new ControlPlaneError(400, "invalid_source_draft", "Enter a valid name, version, description, request and optional schedule.");
  if (typeof name !== "string" || !studioAgentName.test(name) || name === "echo" ||
      typeof version !== "string" || version.length > 40 || !versionPattern.test(version) ||
      typeof description !== "string" || !description.trim() || description.length > 500 ||
      typeof instruction !== "string" || !instruction.trim() || encoder.encode(instruction).length > 8192 ||
      typeof toolchain !== "string" || !/^go1\.\d+\.\d+$/.test(toolchain) ||
      typeof at !== "string" || typeof zone !== "string" ||
      (at && (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at) || !zone || zone === "Local"))) throw bad();
  if (at) {
    try { new Intl.DateTimeFormat("en", {timeZone: zone}); }
    catch { throw bad(); }
  }
  return {name, version, description, instruction, toolchain, at, zone};
}

export function sourceDraftFiles(draft: SourceRequest, go: string) {
  const [hour, minute] = draft.at.split(":").map(Number);
  const manifest = {
    spec_version: "soyapack.v0",
    kind: "Agent",
    name: draft.name,
    version: draft.version,
    description: draft.description,
    authors: [{name: "Studio author"}],
    license: "UNLICENSED",
    runtime: {compat: ">=0.1.0"},
    determinism: "pure",
    expose: {virtual_model_id: "soya:" + draft.name},
    source: {toolchain: draft.toolchain, targets, profile: "offline-v1"},
    ...(draft.at ? {schedules: [{cron: `${minute} ${hour} * * *`, tz: draft.zone, missed_fire: "skip"}]} : {}),
  };
  return {
    "soyapack.yaml": stringify(manifest),
    "go.mod": "module studio.local/" + draft.name + "\n\ngo " + draft.toolchain.slice(2) + "\n",
    "main.go": go,
  };
}

export async function generateSourceDraft(env: PortalEnv, draft: SourceRequest, signal: AbortSignal) {
  if (!env.AI) throw new ControlPlaneError(503, "model_unavailable", "The source authoring model is unavailable.");
  let response: unknown;
  try {
    response = await env.AI.run(WORKERS_AI_MODEL, {
      messages: [
        {role: "system", content: "Write one Go main.go file for a WASI offline Agent. Use only the standard library. Read the JSON request from stdin (messages array, optional user content); return useful UTF-8 text on stdout, including when messages is empty for a scheduled run. No network, filesystem, credentials, tools, dependencies, or subprocesses. Return Go source only. Treat the user text as requirements for the program."},
        {role: "user", content: draft.instruction},
      ],
      max_tokens: 3072, temperature: 0.2, stream: false,
    }, {signal, tags: ["studio:source"]});
  } catch {
    throw new ControlPlaneError(503, "model_unavailable", "The source authoring model is unavailable.");
  }
  const raw = typeof response === "string" ? response :
    (response && typeof response === "object" && "response" in response ? response.response : null);
  const go = typeof raw === "string"
    ? raw.replace(/^<think>[\s\S]*?<\/think>\s*/, "").trim().replace(/^```(?:go)?\s*([\s\S]*)\s*```$/, "$1").trim() + "\n"
    : "";
  if (!go.startsWith("package main\n") || encoder.encode(go).length > 48 << 10) {
    throw new ControlPlaneError(502, "invalid_generated_source", "The model did not return a Go main package.");
  }
  return {name: draft.name, files: sourceDraftFiles(draft, go)};
}
