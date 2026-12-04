type NodeInfo = { id: string; label: string; online: boolean; paired: boolean };
type Draft = { name: string; description: string; prompt: string };

function element(id: string): HTMLElement;
function element<T>(id: string): T;
function element(id: string): unknown {
  const node = document.getElementById(id);
  if (!node) throw new Error("Missing Studio control");
  return node;
}

const copy = JSON.parse(element("moon-workspace").dataset.copy ?? "{}") as Record<string, string>;
const select = element<HTMLSelectElement>("moon-node");
const draftSelect = element<HTMLSelectElement>("moon-drafts");
const editor = element<HTMLFormElement>("moon-editor");
const pair = element<HTMLFormElement>("moon-pair");
const revoke = element<HTMLButtonElement>("moon-revoke");
const message = element("moon-message");
let nodes: NodeInfo[] = [];
let drafts: Draft[] = [];
let working = false;

async function api<T>(operation: string, body: unknown = {}): Promise<T> {
  const response = await fetch("/moon/v1/" + operation, {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(body),
  });
  if (response.status === 204) return undefined as T;
  const data = await response.json();
  if (!response.ok) {
    const error = data && typeof data === "object" && "error" in data ? data.error : undefined;
    throw new Error(typeof error === "string" ? error : copy.failed);
  }
  return data as T;
}

function command<T>(action: string, body?: unknown): Promise<T> {
  return api<T>("command", {id: select.value, action, body});
}

async function refreshAgents() {
  const id = select.value;
  revoke.disabled = !id;
  const visible = nodes.some((node) => node.id === id && node.online);
  element("moon-agents").hidden = !visible;
  if (!visible) return;
  const result = await command<{ drafts: Draft[]; published: Draft[] }>("list");
  if (select.value !== id) return;
  drafts = result.drafts;
  draftSelect.replaceChildren(new Option(copy.new, ""), ...drafts.map((draft) => new Option(draft.name, draft.name)));
  const published = result.published.map((agent) => {
    const item = document.createElement("li");
    item.textContent = "soya:" + agent.name;
    return item;
  });
  element("moon-published").replaceChildren(...published);
}

async function refreshNodes(agents: boolean) {
  const previous = select.value;
  nodes = (await api<{ nodes: NodeInfo[] }>("nodes")).nodes;
  select.replaceChildren(new Option(copy.select, ""), ...nodes.map((node) => {
    const state = node.online ? copy.online : node.paired ? copy.offline : copy.pending;
    return new Option(node.label + " · " + state, node.id);
  }));
  select.value = nodes.some((node) => node.id === previous) ? previous : "";
  const selectedOnline = nodes.some((node) => node.id === previous && node.online);
  if (agents || !selectedOnline || element("moon-agents").hidden) await refreshAgents();
}

async function run(button: HTMLButtonElement | null, fn: () => Promise<void>) {
  if (working) return;
  working = true;
  message.textContent = "";
  if (button) button.disabled = true;
  try { await fn(); }
  catch (error) { message.textContent = error instanceof Error ? error.message : copy.failed; }
  finally {
    if (button) button.disabled = false;
    if (!select.value) revoke.disabled = true;
    working = false;
  }
}

pair.addEventListener("submit", (event) => {
  event.preventDefault();
  const label = new FormData(pair).get("label");
  void run(event.submitter as HTMLButtonElement, async () => {
    const created = await api<{ code: string }>("create", {label});
    element("moon-code").textContent = created.code;
    element("moon-code-box").hidden = false;
    await refreshNodes(false);
  });
});

select.addEventListener("change", () => void run(null, refreshAgents));
element<HTMLButtonElement>("moon-refresh").addEventListener("click", (event) => {
  void run(event.currentTarget as HTMLButtonElement, () => refreshNodes(true));
});
revoke.addEventListener("click", () => {
  if (!window.confirm(copy.confirm)) return;
  void run(revoke, async () => {
    await api("revoke", {id: select.value});
    await refreshNodes(true);
  });
});
draftSelect.addEventListener("change", () => {
  const draft = drafts.find((item) => item.name === draftSelect.value);
  for (const field of ["name", "description", "prompt"] as const) {
    (editor.elements.namedItem(field) as HTMLInputElement).value = draft?.[field] ?? "";
  }
});
editor.addEventListener("submit", (event) => {
  event.preventDefault();
  const button = event.submitter as HTMLButtonElement;
  const {name, description, prompt, message: input} = Object.fromEntries(new FormData(editor));
  const draft = {name, description, prompt};
  void run(button, async () => {
    if (button.value === "preview") {
      const output = await command<{ content: string }>("preview", {draft, message: input});
      element("moon-answer").textContent = output.content;
      element("moon-answer").hidden = false;
    } else {
      await command(button.value, draft);
      message.textContent = button.value === "save" ? copy.saved : copy.deployed;
      await refreshAgents();
    }
  });
});

void run(null, () => refreshNodes(true));
setInterval(() => {
  if (!working) {
    working = true;
    void refreshNodes(false).catch(() => {}).finally(() => { working = false; });
  }
}, 8000);
