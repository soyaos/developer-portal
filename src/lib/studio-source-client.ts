import { parse } from "yaml";
import { exportStudioArchive, readStudioArchive } from "./studio-pack";

type Released = {digest: string; previous?: string};
type Review = {
  digest: string; base: string; passed: boolean; output: string; expected: string;
  agent: string; version: string; at?: string; time_zone?: string;
};
type SourceFiles = Record<string, string>;
type SourceRequest = (operation: string, body: unknown) => Promise<Response>;
type MoonChoice = {id: string; label: string; online: boolean};

const utf8 = new TextEncoder();
const decoder = new TextDecoder("utf-8", {fatal: true});
const maxArchive = 320 << 10;
const productionProfile = "trusted-moon-v1";

function encodeBase64(bytes: Uint8Array) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x4000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x4000));
  }
  return btoa(binary);
}

function decodeBase64(text: string) {
  return Uint8Array.from(atob(text), (value) => value.charCodeAt(0));
}

export async function readProductionSourceDraft(response: Response) {
  const metadata = response.headers.get("x-soya-source-draft");
  if (!metadata || !response.body) throw new Error("Studio did not receive a source stream.");
  const draft = JSON.parse(decodeURIComponent(metadata)) as {name: string; files: SourceFiles};
  const reader = response.body.getReader();
  const streamDecoder = new TextDecoder();
  let partial = "";
  let source = "";
  let complete = false;
  try {
    while (!complete) {
      const {done, value} = await reader.read();
      if (done) throw new Error("The Studio source stream ended before the draft was complete.");
      const lines = (partial + streamDecoder.decode(value, {stream: true})).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === "[DONE]") {
          complete = true;
          break;
        }
        const frame = JSON.parse(data);
        const choice = frame.choices?.[0];
        const delta = choice?.delta?.content ?? frame.response;
        if (typeof delta === "string") source += delta;
        if (choice?.finish_reason === "length") throw new Error("The model stopped before finishing the source.");
        if (choice?.finish_reason === "stop") {
          complete = true;
          break;
        }
      }
      if (partial.length > 128 << 10 || source.length > 48 << 10) throw new Error("The generated source exceeds the size limit.");
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  source = source.trim().replace(/^```(?:go)?\s*([\s\S]*)\s*```$/, "$1").trim() + "\n";
  if (!source.startsWith("package main\n") || utf8.encode(source).length > 48 << 10) {
    throw new Error("The model did not return a complete Go main package.");
  }
  draft.files["main.go"] = source;
  return draft;
}

async function unpack(bytes: Uint8Array<ArrayBuffer>) {
  const archived = await readStudioArchive(bytes, 4 << 20);
  const files = Object.fromEntries([...archived].map(([path, content]) => [path, decoder.decode(content)]));
  const manifest = parse(files["soyapack.yaml"] ?? "", {maxAliasCount: 0});
  const profile = manifest?.source?.profile;
  if (manifest?.kind !== "Agent" || (profile !== "offline-v1" && profile !== productionProfile) || typeof manifest.name !== "string") {
    throw new Error("Choose a source SoyaPack.");
  }
  return {name: manifest.name as string, profile, files};
}

async function sign(files: SourceFiles, keyFile: File): Promise<Uint8Array<ArrayBuffer>> {
  if (keyFile.size > 4096) throw new Error("Invalid Ed25519 key file.");
  const pem = /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----$/.exec((await keyFile.text()).trim());
  if (!pem) throw new Error("Choose a PKCS#8 Ed25519 PEM key.");
  const key = await crypto.subtle.importKey("pkcs8", decodeBase64(pem[1].replace(/\s/g, "")), "Ed25519", false, ["sign"]);
  const entries = Object.entries(files).filter(([name]) => name !== "source.sig")
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const rows = await Promise.all(entries.map(async ([name, content]) => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(content)));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("") + "  " + name + "\n";
  }));
  const signature = await crypto.subtle.sign("Ed25519", key, utf8.encode("soyapack.source.v1\n" + rows.join("")));
  const stream = exportStudioArchive({...files, "source.sig": encodeBase64(new Uint8Array(signature)) + "\n"});
  const archive = new Uint8Array(await new Response(stream).arrayBuffer());
  if (archive.length > maxArchive) throw new Error("The signed package is too large for Studio.");
  return archive;
}

function downloadPack(name: string, archive: Uint8Array<ArrayBuffer>, suffix = ".spk") {
  const link = document.createElement("a");
  const blob = new Blob([archive], {type: "application/gzip"});
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = name + suffix;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function bindStudioSource(request: SourceRequest) {
  const element = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
  const form = element<HTMLFormElement>("studio-source-form");
  const controls = element<HTMLFieldSetElement>("studio-source-controls");
  const target = element<HTMLSelectElement>("studio-source-moon");
  const profile = element<HTMLSelectElement>("studio-source-profile");
  const agent = element<HTMLInputElement>("studio-source-agent");
  const archive = element<HTMLInputElement>("studio-source-archive");
  const signer = element<HTMLInputElement>("studio-source-signer");
  const manifest = element<HTMLTextAreaElement>("studio-source-manifest");
  const go = element<HTMLTextAreaElement>("studio-source-go");
  const instruction = form.elements.namedItem("instruction") as HTMLTextAreaElement;
  const conversation = element<HTMLOListElement>("studio-source-conversation");
  const generate = element<HTMLButtonElement>("studio-source-generate");
  const status = element("studio-source-status");
  const reviewDraft = element<HTMLButtonElement>("studio-source-review-draft");
  const reviewPanel = element("studio-source-review");
  const publish = element<HTMLButtonElement>("studio-source-publish");
  const rollback = element<HTMLButtonElement>("studio-source-rollback");
  const copy = JSON.parse(form.dataset.copy ?? "{}") as Record<string, string>;
  let files: SourceFiles | null = null;
  let draftAgent = "";
  let imported: Uint8Array<ArrayBuffer> | null = null;
  let reviewed: Review | null = null;
  let owner = false;
  let choseProfile = false;
  const locationState = new URLSearchParams(location.search);
  const linkedMoon = locationState.get("moon");
  const linkedAgent = locationState.get("source");
  const linkedDigest = locationState.get("candidate");
  let openedReview = false;
  const api = async <T>(targetBody: object, body: object) =>
    (await request("source-operation", {...targetBody, ...body})).json<T>();

  function resetReview() {
    reviewed = null;
    reviewPanel.replaceChildren();
    publish.hidden = true;
  }

  function renderProfile() {
    const production = profile.value === productionProfile;
    for (const id of ["schedule", "fixture", "trial", "download"]) element("studio-source-" + id).hidden = production;
    element("studio-source-unsigned").hidden = !production;
    element("studio-source-permissions").textContent = production ? copy.production : copy.offline;
    rollback.hidden = production || !owner;
    reviewDraft.disabled = !files;
    const continuing = Boolean(draftAgent) && draftAgent === agent.value.trim();
    conversation.hidden = !production || !continuing || !conversation.childElementCount;
    generate.textContent = production ? (continuing ? copy.followUp : copy.send) : copy.generate;
  }

  function setFiles(name: string, content: SourceFiles) {
    files = content;
    draftAgent = name;
    agent.value = name;
    manifest.value = files["soyapack.yaml"] ?? "";
    profile.value = parse(manifest.value, {maxAliasCount: 0})?.source?.profile ?? "offline-v1";
    renderProfile();
    go.value = files["main.go"] ?? "";
    element("studio-source-files").hidden = false;
    resetReview();
  }

  function addDraftTurn(message: string, previous: boolean) {
    if (!previous) conversation.replaceChildren();
    for (const [label, content] of [[copy.you, message], ["Studio", previous ? copy.revised : copy.drafted]]) {
      const entry = document.createElement("li");
      entry.className = "whitespace-pre-wrap break-words rounded-lg bg-soya-accent/10 p-3";
      const speaker = document.createElement("strong");
      speaker.textContent = label + " ";
      entry.appendChild(speaker);
      entry.appendChild(document.createTextNode(content));
      conversation.appendChild(entry);
    }
    instruction.value = "";
    renderProfile();
  }

  function appendText(label: string, text: string, parent = reviewPanel) {
    const title = document.createElement("p");
    title.className = "text-sm font-medium";
    title.textContent = label;
    const output = document.createElement("pre");
    output.className = "overflow-auto whitespace-pre-wrap break-words rounded-lg bg-soya-accent/10 p-3 text-xs";
    output.textContent = text;
    parent.appendChild(title);
    parent.appendChild(output);
  }

  function candidateFiles() {
    if (!files || parse(manifest.value, {maxAliasCount: 0})?.source?.profile !== profile.value) {
      throw new Error(copy.missing);
    }
    const candidate: SourceFiles = {...files, "soyapack.yaml": manifest.value};
    if (files["main.go"] || go.value) candidate["main.go"] = go.value;
    return candidate;
  }

  async function packageCandidate() {
    if (imported) return imported;
    const key = signer.files?.[0];
    if (!key) throw new Error(copy.missing);
    const signed = await sign(candidateFiles(), key);
    signer.value = "";
    imported = signed;
    return signed;
  }

  async function showReview(targetBody: object, result: Review, bytes: Uint8Array<ArrayBuffer>) {
    resetReview();
    const next = (await unpack(bytes)).files;
    const previous = result.base
      ? (await unpack(decodeBase64((await api<{pack: string}>(targetBody, {mode: "download", digest: result.base})).pack))).files
      : {};
    appendText(copy.changes, [result.version, target.selectedOptions[0]?.text,
      [result.at, result.time_zone].filter(Boolean).join(" "), copy.offline].filter(Boolean).join(" · "));
    for (const file of new Set([...Object.keys(previous), ...Object.keys(next)])) {
      if (file === "source.sig" || previous[file] === next[file]) continue;
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = file;
      details.appendChild(summary);
      if (previous[file] !== undefined) appendText(copy.previous, previous[file], details);
      if (next[file] !== undefined) appendText(copy.candidate, next[file], details);
      reviewPanel.appendChild(details);
    }
    appendText(copy.expected, result.expected);
    appendText(copy.actual, result.output);
    reviewed = result;
    publish.hidden = !owner || !result.passed;
    status.textContent = result.passed ? copy.passed : copy.failed;
  }

  archive.addEventListener("change", () => {
    const file = archive.files?.[0];
    if (!file) return;
    controls.disabled = true;
    void (async () => {
      try {
        if (file.size > maxArchive) throw new Error(copy.missing);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const result = await unpack(bytes);
        if (result.profile === productionProfile && !owner) throw new Error(copy.unavailable);
        conversation.replaceChildren();
        imported = result.profile === productionProfile && !result.files["source.sig"] ? null : bytes;
        setFiles(result.name, result.files);
        status.textContent = "";
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : copy.unavailable;
      } finally {
        archive.value = "";
        controls.disabled = false;
      }
    })();
  });

  form.addEventListener("input", (event) => {
    if (event.target === manifest || event.target === go) imported = null;
    if (event.target !== archive) resetReview();
  });
  function clearDraft() {
    files = null;
    draftAgent = "";
    imported = null;
    conversation.replaceChildren();
    manifest.value = "";
    go.value = "";
    element("studio-source-files").hidden = true;
    resetReview();
    renderProfile();
  }

  profile.addEventListener("change", () => {
    choseProfile = true;
    clearDraft();
  });
  reviewDraft.addEventListener("click", () => go.focus());
  instruction.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!controls.disabled && instruction.value.trim()) form.requestSubmit(generate);
  });
  agent.addEventListener("input", renderProfile);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const mode = (event.submitter as HTMLButtonElement | null)?.value ?? "generate";
    if (mode === "publish" && (!reviewed?.passed || !window.confirm(copy.confirm))) return;
    const data = Object.fromEntries(new FormData(form));
    const production = profile.value === productionProfile;
    const previous = production && draftAgent === agent.value.trim() && files ? go.value : "";
    if (production) {
      if (!owner || !["generate", "export", "unsigned"].includes(mode)) return;
      data.at = "";
      data.zone = "";
      if (mode === "generate" && previous) data.previousSource = previous;
    }
    const targetBody = {id: target.value, agent: agent.value.trim()};
    controls.disabled = true;
    status.textContent = copy.waiting;
    void (async () => {
      try {
        if (mode === "generate") {
          const response = await request("source-generate", data);
          const result = response.headers.has("x-soya-source-draft")
            ? await readProductionSourceDraft(response)
            : await response.json<{name: string; files: SourceFiles}>();
          imported = null;
          const content = previous && files
            ? {...files, "soyapack.yaml": manifest.value, "main.go": result.files["main.go"]}
            : result.files;
          setFiles(result.name, content);
          if (production) addDraftTurn(String(data.instruction), Boolean(previous));
        } else if (mode === "export") {
          downloadPack(targetBody.agent, await packageCandidate());
        } else if (mode === "unsigned" && profile.value === productionProfile) {
          const candidate = candidateFiles();
          delete candidate["source.sig"];
          const bytes = new Uint8Array(await new Response(exportStudioArchive(candidate)).arrayBuffer());
          downloadPack(targetBody.agent, bytes, "-draft.spk");
        } else if (mode === "download") {
          const {pack} = await api<{pack: string}>(targetBody, {mode});
          downloadPack(targetBody.agent, decodeBase64(pack));
        } else if (mode === "trial") {
          resetReview();
          const bytes = await packageCandidate();
          const result = await api<Review>(targetBody, {mode, pack: encodeBase64(bytes), sample: data.sample, expected: data.expected});
          await showReview(targetBody, result, bytes);
        } else if (mode === "publish" && reviewed) {
          const release = await api<Released>(targetBody, {mode, digest: reviewed.digest, base: reviewed.base, confirmed: true});
          status.textContent = copy.published + " · " + release.digest;
          resetReview();
        } else if (mode === "rollback") {
          const current = await api<Released>(targetBody, {mode: "status"});
          if (!current.previous) throw new Error(copy.noRollback);
          if (!window.confirm(copy.confirmRollback + "\n" + current.previous)) return;
          const release = await api<Released>(targetBody, {mode, digest: current.previous, base: current.digest, confirmed: true});
          resetReview();
          status.textContent = copy.rolledBack + " · " + release.digest;
        }
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : copy.unavailable;
      } finally {
        if (status.textContent === copy.waiting) status.textContent = "";
        controls.disabled = false;
      }
    })();
  });

  function targets(nodes: MoonChoice[], isOwner: boolean) {
    owner = isOwner;
    profile.options[1].disabled = !owner;
    if (owner && !choseProfile && !files && !linkedDigest) {
      profile.value = productionProfile;
      choseProfile = true;
    }
    renderProfile();
    const selected = target.value;
    const online = nodes.filter((node) => node.online);
    target.replaceChildren(new Option(copy.choose, ""), ...online.map((node) => new Option(node.label, node.id)));
    target.value = online.some(({id}) => id === selected) ? selected : online.length === 1 ? online[0].id : "";
    if (selected && selected !== target.value) resetReview();
    if (openedReview || !linkedAgent || !linkedDigest || !linkedMoon || !online.some(({id}) => id === linkedMoon)) return;
    openedReview = true;
    target.value = linkedMoon;
    const targetBody = {id: linkedMoon, agent: linkedAgent};
    controls.disabled = true;
    status.textContent = copy.waiting;
    void (async () => {
      try {
        const result = await api<Review>(targetBody, {mode: "review", digest: linkedDigest});
        const archive = await api<{pack: string}>(targetBody, {mode: "download", digest: linkedDigest});
        const bytes = decodeBase64(archive.pack);
        const unpacked = await unpack(bytes);
        imported = bytes;
        setFiles(unpacked.name, unpacked.files);
        await showReview(targetBody, result, bytes);
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : copy.unavailable;
      } finally {
        controls.disabled = false;
      }
    })();
  }

  function revision(moon: string, draft: {name: string; files: SourceFiles; diagnostics: unknown; base: string}) {
    imported = null;
    const section = element("studio-source");
    target.value = moon;
    setFiles(draft.name, draft.files);
    appendText(copy.diagnostics, JSON.stringify(draft.diagnostics, null, 2));
    section.scrollIntoView({block: "start"});
  }

  function hasDraft() {
    return !!(files || instruction.value.trim() || agent.value.trim());
  }

  function startDraft() {
    if (controls.disabled) return false;
    if (hasDraft() && !window.confirm(copy.resetDraft)) return false;
    const selectedMoon = target.value;
    form.reset();
    target.value = selectedMoon;
    profile.value = owner ? productionProfile : "offline-v1";
    status.textContent = "";
    clearDraft();
    return true;
  }

  return {targets, revision, startDraft, hasDraft};
}
