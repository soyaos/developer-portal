import type { StudioDraft } from "./studio-pack";
import type { StudioExample } from "./studio-examples";

type Moon = { id: string; label: string; online: boolean; paired: boolean };
type Draft = StudioDraft & { sample: string };
type HistoryRun = { name: string; node_label: string; sample: string; output: string; status: number; duration_ms: number; created_at: number };
type Publication = { id: string; name: string; node_label: string; digest: string; created_at: number };
type Workspace = { drafts: Draft[]; runs: HistoryRun[]; publications: Publication[] };
const draftFields = ["name", "description", "prompt", "sample"] as const;

function element<T = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error("Missing Studio control " + id);
  return node as unknown as T;
}

const workspace = element("moon-workspace");
const copy = JSON.parse(workspace.dataset.copy ?? "{}") as Record<string, string>;
const target = element<HTMLSelectElement>("moon-target");
const draftSelect = element<HTMLSelectElement>("moon-drafts");
const moonDraftSelect = element<HTMLSelectElement>("moon-existing-drafts");
const editor = element<HTMLFormElement>("moon-editor");
const examplePicker = element<HTMLFieldSetElement>("studio-examples");
const examples = JSON.parse(examplePicker.dataset.examples ?? "[]") as StudioExample[];
const pair = element<HTMLFormElement>("moon-pair");
const message = element("moon-message");
const answer = element("moon-answer");
const date = new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: "medium", timeStyle: "short" });
const preview = element<HTMLButtonElement>("studio-preview");
const publish = element<HTMLButtonElement>("studio-publish");
const load = element<HTMLButtonElement>("moon-load-drafts");
let nodes: Moon[] = [];
let drafts: Draft[] = [];
let moonDrafts: Draft[] = [];
let working = false;
let refreshInProgress = false;
let editorBaseline = readDraft();

async function request(operation: string, body: unknown): Promise<Response> {
  const response = await fetch("/moon/v1/" + operation, {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const data = await response.json<{ error?: unknown }>().catch(() => null);
    throw new Error(typeof data?.error === "string" ? data.error : copy.failed);
  }
  return response;
}

async function api<T = unknown>(operation: string, body: unknown = {}): Promise<T> {
  const response = await request(operation, body);
  return response.status === 204 ? undefined as T : response.json();
}

function command<T>(action: string, body?: unknown): Promise<T> {
  return api<T>("command", { id: target.value, action, body });
}

async function runPreview(draft: StudioDraft, sample: string) {
  answer.textContent = "";
  answer.hidden = true;
  if (!sample.trim()) throw new Error(copy.emptySample);
  message.textContent = copy.previewWaiting;
  const response = await request("command", { id: target.value, action: "preview", body: {draft, message: sample}, stream: true });
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    await response.body?.cancel();
    throw new Error(copy.previewInterrupted);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const output = document.createTextNode("");
  answer.appendChild(output);
  let buffer = "";
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) throw new Error(copy.previewInterrupted);
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [event, data] = frame.split("\n");
        if (event === "event: done") {
          message.textContent = "";
          return;
        }
        if (event === "event: delta" && data?.startsWith("data: ")) {
          const {content} = JSON.parse(data.slice(6)) as {content: string};
          if (answer.hidden) message.textContent = copy.previewReceiving;
          output.appendData(content);
          answer.hidden = false;
        }
        if (event === "event: error" && data?.startsWith("data: ")) {
          const {error, status} = JSON.parse(data.slice(6)) as {error: string; status: number};
          throw new Error(status === 426 ? copy.previewUpgrade : error || copy.previewInterrupted);
        }
      }
      if (buffer.length > 160 << 10) throw new Error(copy.previewInterrupted);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function showPanel() {
  const panels = [...workspace.querySelectorAll<HTMLElement>("[data-studio-panel]")];
  const requested = location.hash.slice(1);
  const active = panels.some((panel) => panel.dataset.studioPanel === requested) ? requested : "overview";
  element("studio-agent-tools").hidden = active !== "agents";
  for (const panel of panels) panel.hidden = panel.dataset.studioPanel !== active;
  for (const link of workspace.querySelectorAll<HTMLElement>("[data-panel]")) {
    if (link.dataset.panel === active) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
}

function empty(text: string) {
  const item = document.createElement("li");
  item.textContent = text;
  return item;
}

function renderDrafts(selected: string) {
  draftSelect.replaceChildren(new Option(copy.new, ""), ...drafts.map((draft) => new Option(draft.name, draft.name)));
  draftSelect.value = selected;
}

function readDraft(): Draft {
  const { name, description, prompt, sample } = Object.fromEntries(new FormData(editor)) as Record<string, string>;
  return { name, description, prompt, sample };
}

function loadDraft(draft?: Draft) {
  for (const field of draftFields) {
    (editor.elements.namedItem(field) as HTMLInputElement | HTMLTextAreaElement).value = draft?.[field] ?? "";
  }
  editorBaseline = readDraft();
  answer.hidden = true;
}

function loadExample(example: StudioExample) {
  const current = readDraft();
  if (draftFields.some((field) => current[field] !== editorBaseline[field]) &&
      !window.confirm(copy.discardEdits)) return;

  let name = example.name;
  for (let suffix = 2; drafts.some((draft) => draft.name === name); suffix += 1) {
    name = `${example.name}-${suffix}`;
  }
  draftSelect.value = "";
  loadDraft({ ...example, name });
  message.textContent = copy.loaded;
  (editor.elements.namedItem("name") as HTMLInputElement).focus();
}

function importDraft(draft: Draft) {
  if (drafts.some(({ name }) => name === draft.name) && !window.confirm(copy.replaceDraft)) return;
  draftSelect.value = "";
  loadDraft(draft);
  message.textContent = copy.loaded;
}

function runRow(run: HistoryRun) {
  const item = document.createElement("li");
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  const ok = run.status < 300;
  summary.textContent = [run.name, run.node_label, ok ? copy.passed : copy.failedRun, (run.duration_ms / 1000).toFixed(1) + " s", date.format(run.created_at)].join(" · ");
  summary.className = "cursor-pointer font-medium";
  details.appendChild(summary);
  for (const [label, value] of [[copy.test, run.sample], [ok ? copy.passed : copy.failedRun, run.output]]) {
    const heading = document.createElement("p");
    heading.className = "mt-3 font-semibold";
    heading.textContent = label;
    const content = document.createElement("pre");
    content.className = "mt-1 whitespace-pre-wrap break-words";
    content.textContent = value;
    details.appendChild(heading);
    details.appendChild(content);
  }
  item.className = "rounded-lg border border-soya-ink/15 p-4";
  item.appendChild(details);
  return item;
}

function publicationRow(version: Publication) {
  const item = document.createElement("li");
  const description = document.createElement("span");
  description.textContent = [version.name, version.node_label, version.digest.slice(0, 12), date.format(version.created_at)].join(" · ");
  const button = document.createElement("button");
  button.textContent = copy.download;
  button.className = "font-medium underline";
  button.addEventListener("click", () => void run(button, async () => {
    const response = await request("download-pack", {id: version.id});
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = version.name + ".spk";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }));
  item.className = "flex flex-wrap items-center justify-between gap-3 rounded-lg border border-soya-ink/15 p-4";
  item.appendChild(description);
  item.appendChild(button);
  return item;
}

async function refreshWorkspace() {
  const result = await api<Workspace>("workspace");
  drafts = result.drafts;
  renderDrafts(draftSelect.value);
  element("studio-runs").replaceChildren(...(result.runs.length ? result.runs.map(runRow) : [empty(copy.noRuns)]));
  element("moon-published").replaceChildren(...(result.publications.length
    ? result.publications.map(publicationRow) : [empty(copy.noPublications)]));
}

function onlineActions() {
  const disabled = working || !nodes.some((node) => node.id === target.value && node.online);
  for (const button of [preview, publish, load]) button.disabled = disabled;
}

function renderNodes() {
  const selected = target.value;
  target.replaceChildren(new Option(copy.select, ""), ...nodes.map((node) => {
    const option = new Option(node.label, node.id);
    option.disabled = !node.online;
    return option;
  }));
  const online = nodes.filter((node) => node.online);
  target.value = online.some((node) => node.id === selected) ? selected : online.length === 1 ? online[0].id : "";
  if (selected !== target.value) moonDraftSelect.hidden = true;
  element("moon-nodes").replaceChildren(...(nodes.length ? nodes.map((node) => {
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = node.label + " · " + (node.online ? copy.online : node.paired ? copy.offline : copy.pending);
    const button = document.createElement("button");
    button.textContent = copy.revoke;
    button.className = "underline";
    button.addEventListener("click", () => {
      if (working || !window.confirm(copy.confirm)) return;
      void run(button, async () => {
        await api("revoke", {id: node.id});
        element("moon-code").textContent = "";
        element("moon-code-box").hidden = true;
        await refreshNodes();
      });
    });
    item.className = "flex flex-wrap items-center justify-between gap-3 rounded-lg border border-soya-ink/15 p-4";
    item.appendChild(label);
    if (node.online) {
      const installed = document.createElement("button");
      const listing = document.createElement("p");
      installed.textContent = copy.installed;
      installed.className = "underline";
      listing.className = "w-full break-words";
      listing.hidden = true;
      installed.addEventListener("click", () => void run(installed, async () => {
        const result = await api<{published: StudioDraft[]}>("command", {id: node.id, action: "list"});
        listing.textContent = result.published.map((agent) => "soya:" + agent.name).join(" · ") || copy.noInstalled;
        listing.hidden = false;
      }));
      item.appendChild(installed);
      item.appendChild(listing);
    }
    item.appendChild(button);
    return item;
  }) : [empty(copy.noNodes)]));
  onlineActions();
}

async function refreshNodes() {
  const updated = (await api<{ nodes: Moon[] }>("nodes")).nodes;
  if (JSON.stringify(nodes) === JSON.stringify(updated)) return;
  nodes = updated;
  renderNodes();
}

async function run(button: HTMLButtonElement | null, fn: () => Promise<void>) {
  if (working) return;
  working = true;
  message.textContent = "";
  if (button) button.disabled = true;
  onlineActions();
  try { await fn(); }
  catch (error) { message.textContent = error instanceof Error ? error.message : copy.failed; }
  finally {
    if (button) button.disabled = false;
    working = false;
    onlineActions();
  }
}

pair.addEventListener("submit", (event) => {
  event.preventDefault();
  const label = new FormData(pair).get("label");
  void run(event.submitter as HTMLButtonElement | null, async () => {
    const created = await api<{ code: string }>("create", {label});
    element("moon-code").textContent = created.code;
    element("moon-code-box").hidden = false;
    await refreshNodes();
  });
});
target.addEventListener("change", () => {
  moonDraftSelect.hidden = true;
  onlineActions();
});
element<HTMLButtonElement>("moon-refresh").addEventListener("click", (event) => {
  void run(event.currentTarget as HTMLButtonElement, refreshNodes);
});
draftSelect.addEventListener("change", () => {
  loadDraft(drafts.find((draft) => draft.name === draftSelect.value));
});
for (const button of examplePicker.querySelectorAll<HTMLButtonElement>("button")) {
  button.addEventListener("click", () => {
    const example = examples.find(({ name }) => name === button.value);
    if (example && !working) loadExample(example);
  });
}
element<HTMLInputElement>("studio-import").addEventListener("change", (event) => {
  const input = event.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  input.value = "";
  void run(null, async () => {
    if (file.size > 96 * 1024) throw new Error(copy.importInfo + " (96 KiB)");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const pack = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
    importDraft({...await api<StudioDraft>("import-pack", {pack}), sample: ""});
  });
});
load.addEventListener("click", () => void run(load, async () => {
  const result = await command<{ drafts: StudioDraft[] }>("list");
  moonDrafts = result.drafts.map((draft) => ({...draft, sample: ""}));
  moonDraftSelect.replaceChildren(new Option(copy.chooseDraft, ""), ...moonDrafts.map((draft) => new Option(draft.name, draft.name)));
  moonDraftSelect.hidden = !moonDrafts.length;
  if (!moonDrafts.length) message.textContent = copy.noMoonDrafts;
}));
moonDraftSelect.addEventListener("change", () => {
  const draft = moonDrafts.find((item) => item.name === moonDraftSelect.value);
  if (draft && !working) importDraft(draft);
  moonDraftSelect.value = "";
});

editor.addEventListener("submit", (event) => {
  event.preventDefault();
  const button = event.submitter as HTMLButtonElement | null;
  const {name, description, prompt, sample} = readDraft();
  const draft = {name, description, prompt};
  void run(button, async () => {
    if (button?.value === "preview") {
      try {
        await runPreview(draft, sample);
      } finally {
        await refreshWorkspace().catch(() => {});
      }
      return;
    }
    if (button?.value === "publish") {
      await command("publish", draft);
      message.textContent = copy.deployed;
      await refreshWorkspace();
      return;
    }
    const saved = await api<Draft>("save-draft", {draft, sample});
    drafts = [saved, ...drafts.filter((item) => item.name !== saved.name)];
    editorBaseline = saved;
    renderDrafts(saved.name);
    message.textContent = copy.saved;
  });
});

showPanel();
window.addEventListener("hashchange", showPanel);
void run(null, async () => {
  const results = await Promise.allSettled([refreshWorkspace(), refreshNodes()]);
  const failure = results.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
});
setInterval(() => {
  if (!working && !refreshInProgress && !document.hidden) {
    refreshInProgress = true;
    void refreshNodes().catch(() => {}).finally(() => { refreshInProgress = false; });
  }
}, 8000);
