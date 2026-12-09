import { parse, stringify } from "yaml";

export type StudioDraft = { name: string; description: string; prompt: string };

const utf8 = new TextEncoder();
const text = new TextDecoder("utf-8", { fatal: true });
const tarBlock = 512;
const maxArchive = 128 * 1024;
const draftFields = ["name", "description", "prompt"] as const;

export function readStudioDraft(value: unknown): StudioDraft | null {
  if (!value || typeof value !== "object") return null;
  const draft = value as Partial<StudioDraft>;
  if (draftFields.some((key) => typeof draft[key] !== "string" || !draft[key]?.trim())) return null;
  const { name, description, prompt } = draft as StudioDraft;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(name) || name === "echo" ||
      utf8.encode(description).length > 500 || utf8.encode(prompt).length > 24 * 1024) return null;
  return { name, description, prompt };
}

async function boundedBytes(input: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
  const stream = input.getReader();
  const result = new Uint8Array(limit);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await stream.read();
      if (done) return result.slice(0, length);
      if (length + value.length > maxArchive) {
        await stream.cancel();
        throw new Error("SoyaPack is too large for Studio.");
      }
      result.set(value, length);
      length += value.length;
    }
  } finally {
    stream.releaseLock();
  }
}

function tarText(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return text.decode(end < 0 ? bytes : bytes.subarray(0, end));
}

function tarChecksum(header: Uint8Array): number {
  return header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
}

const acceptedManifest = new Set([
  "spec_version", "kind", "name", "version", "description", "authors",
  "license", "runtime", "determinism", "affinity", "entry", "expose",
]);

export async function importStudioPack(encoded: string): Promise<StudioDraft> {
  if (encoded.length > maxArchive) throw new Error("SoyaPack is too large for Studio.");
  const files = await readStudioArchive(Uint8Array.from(atob(encoded), (value) => value.charCodeAt(0)), maxArchive);
  const manifestBytes = files.get("soyapack.yaml");
  if (!manifestBytes) throw new Error("SoyaPack manifest is missing.");
  const manifest = parse(text.decode(manifestBytes), { maxAliasCount: 0 }) as Record<string, unknown> | null;
  if (!manifest || manifest.kind !== "Agent" || manifest.spec_version !== "soyapack.v0" ||
      typeof manifest.entry !== "string" || Object.keys(manifest).some((key) => !acceptedManifest.has(key)) ||
      (manifest.determinism !== undefined && manifest.determinism !== "read-only") ||
      (manifest.affinity !== undefined && manifest.affinity !== "any")) {
    throw new Error("Studio imports single-prompt SoyaPack v0 agents. Keep packs with tools or multiple steps in their original file.");
  }
  const expose = manifest.expose;
  if (expose !== undefined && (!expose || typeof expose !== "object" ||
      Object.keys(expose).some((key) => key !== "openai_compat" && key !== "virtual_model_id") ||
      ("openai_compat" in expose && expose.openai_compat !== "chat") ||
      ("virtual_model_id" in expose && expose.virtual_model_id !== `soya:${manifest.name}`))) {
    throw new Error("Studio can import agents with standard chat exposure.");
  }
  if (files.size !== 2 || manifest.entry === "soyapack.yaml" || !manifest.entry.endsWith(".md")) {
    throw new Error("Studio can import a pack containing a manifest and a Markdown prompt.");
  }
  const entry = files.get(manifest.entry);
  const draft = readStudioDraft({ name: manifest.name, description: manifest.description, prompt: entry && text.decode(entry) });
  if (!draft) throw new Error("The SoyaPack must include a valid name, description and system prompt.");
  return draft;
}

export async function readStudioArchive(compressed: Uint8Array<ArrayBuffer>, limit: number) {
  const archive = await boundedBytes(new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip")), limit);
  const files = new Map<string, Uint8Array>();
  let finished = false;
  for (let offset = 0; offset + tarBlock <= archive.length;) {
    const header = archive.subarray(offset, offset + tarBlock);
    if (header.every((byte) => byte === 0)) {
      finished = true;
      break;
    }
    const name = tarText(header.subarray(0, 100));
    const prefix = tarText(header.subarray(345, 500));
    const path = prefix ? prefix + "/" + name : name;
    const sizeValue = tarText(header.subarray(124, 136)).trim();
    const size = /^[0-7]+$/.test(sizeValue) ? Number.parseInt(sizeValue, 8) : -1;
    const checksum = Number.parseInt(tarText(header.subarray(148, 156)).trim(), 8);
    offset += tarBlock;
    if (size < 0 || offset + size > archive.length || checksum !== tarChecksum(header) ||
        !/^[A-Za-z0-9._/-]+$/.test(path) || path.startsWith("/") ||
        path.split("/").some((part) => part === "." || part === "..") || files.has(path)) {
      throw new Error("Invalid SoyaPack archive.");
    }
    if (header[156] === 0 || header[156] === 48) {
      files.set(path, archive.subarray(offset, offset + size));
    } else if (header[156] !== 53 || size !== 0) {
      throw new Error("Studio accepts SoyaPack archives with regular files and directories.");
    }
    offset += Math.ceil(size / tarBlock) * tarBlock;
  }
  if (!finished) throw new Error("Incomplete SoyaPack archive.");
  return files;
}

function tarEntry(name: string, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(tarBlock + Math.ceil(body.length / tarBlock) * tarBlock);
  header.set(utf8.encode(name), 0);
  header.set(utf8.encode("0000644"), 100);
  header.set(utf8.encode("0000000"), 108);
  header.set(utf8.encode("0000000"), 116);
  header.set(utf8.encode(body.length.toString(8).padStart(11, "0")), 124);
  header.set(utf8.encode("00000000000"), 136);
  header[156] = 48;
  header.set(utf8.encode("ustar\0" + "00"), 257);
  header.set(utf8.encode(tarChecksum(header.subarray(0, tarBlock)).toString(8).padStart(6, "0") + "\0 "), 148);
  header.set(body, tarBlock);
  return header;
}

export function exportStudioArchive(files: Record<string, string>): ReadableStream<Uint8Array> {
  const entries = Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return new Blob([
    ...entries.map(([name, content]) => {
      if (!/^[A-Za-z0-9._/-]{1,100}$/.test(name) || name.split("/").some((part) => !part || part === "." || part === "..")) {
        throw new Error("Invalid SoyaPack path.");
      }
      return tarEntry(name, utf8.encode(content));
    }),
    new Uint8Array(tarBlock * 2),
  ]).stream().pipeThrough(new CompressionStream("gzip"));
}

export function exportStudioPack(draft: StudioDraft): ReadableStream<Uint8Array> {
  const manifest = stringify({
    spec_version: "soyapack.v0", kind: "Agent", name: draft.name, version: "0.1.0",
    description: draft.description, authors: [{ name: "Moon owner" }], license: "UNLICENSED",
    runtime: { compat: ">=0.1.0 <0.2.0" }, determinism: "read-only", entry: "prompt.md",
    expose: { openai_compat: "chat", virtual_model_id: `soya:${draft.name}` },
  });
  return exportStudioArchive({"prompt.md": draft.prompt, "soyapack.yaml": manifest});
}
