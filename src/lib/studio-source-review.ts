// What the source form says about the files it holds and about the pack it downloaded, and how an
// import that did not work is named. None of it needs a page, so it is tested directly.

export type SourceFileView = { name: string; bytes: number; lines: number; sha256: string };

export type DigestVerdict =
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "match" }
  | { kind: "prefix"; digits: number }
  | { kind: "mismatch" };

export type ImportFailure = "tooLarge" | "broken" | "notSource" | "notOwner" | "unknown";

export class SourcePackError extends Error {
  constructor(readonly reason: ImportFailure) {
    super(reason);
    this.name = "SourcePackError";
  }
}

const encoder = new TextEncoder();

export function countLines(text: string): number {
  if (text === "") return 0;
  let lines = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) lines++;
  }
  return text.endsWith("\n") ? lines : lines + 1;
}

export async function sha256Bytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256(text: string): Promise<string> {
  return sha256Bytes(encoder.encode(text));
}

export async function describeSourceFiles(files: Record<string, string>): Promise<SourceFileView[]> {
  const names = Object.keys(files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return Promise.all(
    names.map(async (name) => {
      const content = files[name] ?? "";
      return { name, bytes: encoder.encode(content).length, lines: countLines(content), sha256: await sha256(content) };
    }),
  );
}

// What was typed counts as the digest it means when it is the whole digest or a leading part of at
// least eight characters. The marks that abbreviate a digest are not hexadecimal, so they end the part.
export function compareDigest(typed: string, actual: string): DigestVerdict {
  const part = typed.toLowerCase().match(/[0-9a-f]{8,}/)?.[0];
  if (!part) return typed.trim() === "" ? { kind: "empty" } : { kind: "invalid" };
  if (part === actual) return { kind: "match" };
  if (part.length < actual.length && actual.startsWith(part)) return { kind: "prefix", digits: part.length };
  return { kind: "mismatch" };
}

export function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (hole: string, key: string) => String(values[key] ?? hole));
}

export function failureText(error: unknown, texts: Record<ImportFailure, string>): string {
  return texts[error instanceof SourcePackError ? error.reason : "unknown"];
}

export function clockTime(at: Date): string {
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}
