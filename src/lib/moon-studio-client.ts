import { consumeMoonStream } from "./moon-stream";
import type { StudioDraft } from "./studio-pack";
import { bindStudioBreadcrumb, studioProjectUrl, workspaceProject } from "./studio-navigation";
import type { StudioProject } from "./studio-projects";
import { bindStudioSource } from "./studio-source-client";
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
const chat = element<HTMLFormElement>("studio-agent-chat");
const chatTarget = element<HTMLSelectElement>("studio-chat-moon");
const chatAgent = chat.elements.namedItem("agent") as HTMLInputElement;
const chatMessage = chat.elements.namedItem("message") as HTMLTextAreaElement;
const chatOutput = element("studio-chat-output");
const chatStatus = element("studio-chat-status");
const chatKey = element("studio-chat-key");
const chatCopy = JSON.parse(chat.dataset.copy ?? "{}") as Record<string, string>;
let chatSession: string | null = null;
let chatHistory: {role: "user" | "assistant"; content: string}[] = [];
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
const projectId = new URLSearchParams(location.search).get("project");
const projectQuery = projectId ? "?project=" + encodeURIComponent(projectId) : "";
let workspaceOwner = false;
let projectCatalogLoaded = false;
let currentProject: StudioProject | undefined;
const closeBreadcrumb = bindStudioBreadcrumb(workspace);
let productionProject: string | undefined;
let refreshInProgress = false;
let editorBaseline = readDraft();

async function request(operation: string, body: unknown): Promise<Response> {
  const response = await fetch("/moon/v1/" + operation + projectQuery, {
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

const sourceAuthor = bindStudioSource(request);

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
  const output = document.createTextNode("");
  answer.appendChild(output);
  await consumeMoonStream(response, copy.previewInterrupted, (content) => {
    if (answer.hidden) message.textContent = copy.previewReceiving;
    output.appendData(content);
    answer.hidden = false;
  }, copy.previewUpgrade);
  message.textContent = "";
}

function showPanel() {
  const panels = [...workspace.querySelectorAll<HTMLElement>("[data-studio-panel]")];
  const hash = location.hash.slice(1);
  const agentLinks = [...workspace.querySelectorAll<HTMLElement>("[data-agent-view-link]")];
  const agentView = agentLinks.find((link) => link.getAttribute("href") === location.hash)?.dataset.agentView ?? "conversation";
  const requested = agentView !== "conversation" ? "agents" : hash.startsWith("project-settings-") ? "project-settings" : hash;
  const ownerRoute = ["workspace-settings", "workspace-members", "create-project"].includes(requested);
  const active = panels.some((panel) => panel.dataset.studioPanel === requested)
    && (!ownerRoute || !projectCatalogLoaded || workspaceOwner) ? requested : "overview";
  const current = panels.find((panel) => panel.dataset.studioPanel === active);
  const workspaceRoute = active.startsWith("workspace-") || active === "create-workspace";
  element("studio-crumb-project").hidden = workspaceRoute;
  const managementPage = workspaceRoute || active === "project-settings" || active === "create-project";
  const heading = managementPage ? current?.querySelector("h2")?.textContent : "";
  element("studio-crumb-page").textContent = heading || (active === "overview" && !projectId ? copy.all : "");
  for (const panel of panels) panel.hidden = panel !== current;
  for (const view of workspace.querySelectorAll<HTMLElement>("[data-agent-view]")) {
    view.hidden = view.dataset.agentView !== agentView;
  }
  for (const link of agentLinks) {
    if (link.dataset.agentView === agentView) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
  element("studio-prompt-target").hidden = agentView !== "prompt" && agentView !== "drafts";
  const settingsLinks = [...workspace.querySelectorAll<HTMLElement>("[data-project-view-link]:not([hidden])")];
  const settingsView = (settingsLinks.find((link) => link.getAttribute("href") === "#" + hash) ?? settingsLinks[0])?.dataset.projectViewLink;
  for (const link of settingsLinks) {
    const selected = link.dataset.projectViewLink === settingsView;
    if (selected) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
  for (const id of ["general", "members", "moon", "cli"]) {
    element("studio-project-section-" + id).hidden = id !== settingsView;
  }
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

function editorHasChanges() {
  const current = readDraft();
  return draftFields.some((field) => current[field] !== editorBaseline[field]);
}

function loadExample(example: StudioExample) {
  if (editorHasChanges() && !window.confirm(copy.discardEdits)) return;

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
  if (editorHasChanges() && !window.confirm(copy.discardEdits)) return;
  if (drafts.some(({ name }) => name === draft.name) && !window.confirm(copy.replaceDraft)) return;
  draftSelect.value = "";
  loadDraft(draft);
  location.hash = "agents-prompt";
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

function projectLink(id: string | null, panel?: string) {
  return studioProjectUrl(new URL(location.href), id, panel);
}

function setRecentProject(project: StudioProject) {
  try {
    localStorage.setItem("studio-recent-project:" + project.workspaceId, project.id);
  } catch {
    // Browsing without local storage still allows project switching.
  }
}

function recentProject(workspaceId: string) {
  try {
    return localStorage.getItem("studio-recent-project:" + workspaceId);
  } catch {
    return null;
  }
}

function scopeRow(list: HTMLElement, url: URL, label: string, selected = false) {
  const item = document.createElement("li");
  const link = document.createElement("a");
  link.href = url.href;
  link.dataset.studioScope = "";
  link.className = list.dataset.rowClass ?? "block rounded-lg border border-soya-ink/15 px-4 py-3 hover:bg-soya-accent/15";
  link.textContent = label;
  if (selected) {
    link.setAttribute("aria-current", "true");
    link.classList.add("bg-soya-accent/15", "font-semibold");
    const check = document.createElement("span");
    check.className = "float-end ms-2";
    check.setAttribute("aria-hidden", "true");
    check.textContent = "✓";
    link.insertBefore(check, link.firstChild);
  }
  item.appendChild(link);
  return item;
}

function renderBreadcrumb(projects: StudioProject[], project: StudioProject | undefined) {
  for (const [scope, name] of [["workspace", project?.workspaceName], ["project", project?.name]] as const) {
    const button = element("studio-crumb-" + scope).querySelector("button")!;
    const label = name ?? copy[scope];
    button.querySelector("span")!.textContent = label;
    button.setAttribute("aria-label", name ? copy[scope] + " · " + name : label);
    button.disabled = scope === "project" && !project;
  }
  const workspaceChoices = element("studio-choices-workspace");
  const workspaceHashes = new Set(["workspace-projects", "workspace-members", "workspace-settings"]);
  const panel = location.hash.slice(1);
  const keepPage = ["agents", "agents-prompt", "agents-drafts", "agents-deployed-chat", "runs", "releases", "nodes"].includes(panel);
  const nextPanel = keepPage ? panel : "overview";
  const workspaces = new Map(projects.map((item) => [item.workspaceId, item.workspaceName]));
  workspaceChoices.replaceChildren(...[...workspaces].map(([id, name]) => {
    const selected = id === project?.workspaceId;
    const next = workspaceProject(projects, id, recentProject(id));
    return scopeRow(workspaceChoices, projectLink(selected ? projectId : next?.id ?? null,
      selected && workspaceHashes.has(panel) ? panel : nextPanel), name, selected);
  }));
  const projectChoices = element("studio-choices-project");
  const projectList = element("studio-workspace-project-list");
  const scoped = projects.filter((item) => item.workspaceId === project?.workspaceId);
  projectChoices.replaceChildren(...scoped.map((item) =>
    scopeRow(projectChoices, projectLink(item.id, nextPanel), item.name, item.id === project?.id)));
  projectList.replaceChildren(...scoped.map((item) =>
    scopeRow(projectList, projectLink(item.id, "overview"), item.name, item.id === project?.id)));
  for (const link of workspace.querySelectorAll<HTMLAnchorElement>("[data-studio-destination]")) {
    const destination = link.dataset.studioDestination;
    link.hidden = (link.hasAttribute("data-studio-owner") && !workspaceOwner) ||
      (destination === "workspace-projects" && !project);
    if (destination === "project-overview" && project) link.href = projectLink(project.id, "overview").href;
    if (destination === "all-overview") link.href = projectLink(null, "overview").href;
  }
}

let catalog: StudioProject[] = [];

async function refreshProjects() {
  const {projects} = await api<{projects: StudioProject[]}>("projects");
  catalog = projects;
  const project = projects.find((item) => projectId ? item.id === projectId : item.legacyOwner);
  currentProject = project;
  workspaceOwner = project?.role === "owner";
  productionProject = workspaceOwner ? project?.id : undefined;
  projectCatalogLoaded = true;
  if (project && (projectId || !["", "#overview"].includes(location.hash))) setRecentProject(project);
  renderBreadcrumb(projects, project);
  element("studio-chat-key-revision").hidden = !workspaceOwner;
  for (const button of chat.querySelectorAll<HTMLButtonElement>('button[value="run"],button[value="key"]')) {
    button.hidden = !workspaceOwner;
  }
  pair.hidden = !workspaceOwner;
  const projectSettings = element<HTMLFormElement>("studio-project-settings");
  const workspaceSettings = element<HTMLFormElement>("studio-workspace-settings");
  const teamOwner = workspaceOwner && !project?.legacyOwner;
  for (const [id, allowed] of [
    ["studio-workspace-settings", workspaceOwner],
    ["studio-project-settings", workspaceOwner],
    ["studio-create-project", workspaceOwner],
    ["studio-project-member", teamOwner],
    ["studio-workspace-member", teamOwner],
    ["studio-project-moon", teamOwner],
  ] as const) element(id).hidden = !allowed;
  for (const link of workspace.querySelectorAll<HTMLElement>("[data-project-view-link]")) {
    const id = link.dataset.projectViewLink;
    link.hidden = id === "cli" ? !project : id === "general" ? !workspaceOwner : !teamOwner;
  }
  showPanel();
  if (project) {
    (workspaceSettings.elements.namedItem("workspaceName") as HTMLInputElement).value = project.workspaceName;
    (workspaceSettings.elements.namedItem("dailyPreviewLimit") as HTMLInputElement).value = project.dailyPreviewLimit?.toString() ?? "";
    (projectSettings.elements.namedItem("projectName") as HTMLInputElement).value = project.name;
  }
  renderNodes();
  if (workspaceOwner) await refreshProjectAdmin();
  if (!project) message.textContent = copy.noProject;
}

async function refreshProjectAdmin() {
  const {members, moons} = await api<{
    members: {subject: string; role: "owner" | "member"; granted: number}[];
    moons: {id: string; label: string; granted: number; useModel: number | null}[];
  }>("project-admin");
  element("studio-project-members").replaceChildren(...members.map(({subject, granted}) => {
    const value = subject.slice("github:".length);
    return new Option(granted ? copy.grant : "", value);
  }));
  element("studio-workspace-member-list").replaceChildren(...members.map(({subject, role}) =>
    empty(subject + " · " + copy[role])));
  element("studio-workspace-members").replaceChildren(...members
    .filter(({role}) => role === "member")
    .map(({subject}) => new Option("", subject.slice("github:".length))));
  const form = element<HTMLFormElement>("studio-project-moon");
  const select = element<HTMLSelectElement>("studio-project-moon-id");
  const selected = select.value;
  select.replaceChildren(...moons.map(({id, label, granted}) => new Option(
    granted ? label + " ✓" : label, id,
  )));
  if (moons.some(({id}) => id === selected)) select.value = selected;
  const model = form.elements.namedItem("useModel") as HTMLInputElement;
  const updateModel = () => {
    model.checked = !!moons.find(({id}) => id === select.value)?.useModel;
  };
  select.onchange = updateModel;
  updateModel();
}

for (const [id, operation] of [
  ["studio-workspace-settings", "settings"],
  ["studio-project-settings", "settings"],
  ["studio-create-workspace", "create-workspace"],
  ["studio-create-project", "create-project"],
  ["studio-project-member", "project-member"],
  ["studio-workspace-member", "project-member"],
  ["studio-project-moon", "project-moon"],
]) {
  const form = element<HTMLFormElement>(id);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const button = form.querySelector("button")!;
    void run(button, async () => {
      const data = new FormData(form);
      const payload = {
        ...Object.fromEntries(data),
        ...(data.has("githubId") ? {githubId: Number(data.get("githubId"))} : {}),
        ...(data.has("granted") ? {
          granted: data.get("granted") === "true",
        } : {}),
        ...(operation === "project-moon" ? {useModel: data.has("useModel")} : {}),
        ...(id === "studio-workspace-member" ? {granted: false, removeFromWorkspace: true} : {}),
        ...(data.has("dailyPreviewLimit") ? {dailyPreviewLimit: data.get("dailyPreviewLimit") ? Number(data.get("dailyPreviewLimit")) : null} : {}),
      };
      const result = await api<{id: string} | undefined>(operation, payload);
      if (result?.id) location.assign(projectLink(result.id, "overview"));
      else if (operation === "settings") {
        await refreshProjects();
        message.textContent = copy.settingsSaved;
      }
      else if (operation === "project-moon") location.reload();
      else {
        await refreshProjectAdmin();
        message.textContent = copy.accessSaved;
      }
    });
  });
}

element<HTMLButtonElement>("studio-cli-key").addEventListener("click", (event) => {
  void run(event.currentTarget as HTMLButtonElement, async () => {
    const {key} = await api<{key: string}>("cli-key");
    element("studio-cli-key-output").textContent = key;
  });
});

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
  sourceAuthor.targets(nodes, workspaceOwner);
  const selected = target.value;
  target.replaceChildren(new Option(copy.select, ""), ...nodes.map((node) => {
    const option = new Option(node.label, node.id);
    option.disabled = !node.online;
    return option;
  }));
  const selectedChatMoon = chatTarget.value;
  chatTarget.replaceChildren(...Array.from(target.options, (option) => option.cloneNode(true) as HTMLOptionElement));
  const online = nodes.filter((node) => node.online);
  const production = element<HTMLSelectElement>("studio-production-moon");
  const productionMoon = production.value;
  production.replaceChildren(...Array.from(target.options, (option) => option.cloneNode(true) as HTMLOptionElement));
  production.value = online.some(({id}) => id === productionMoon) ? productionMoon : online.length === 1 ? online[0].id : "";
  element("studio-production").hidden = !productionProject;
  const updateProduction = () => {
    const link = element<HTMLAnchorElement>("studio-production-open");
    if (!productionProject || !production.value) {
      link.hidden = true;
      link.removeAttribute("href");
      return;
    }
    const local = new URL("http://localhost:7474/");
    local.searchParams.set("project", productionProject);
    local.searchParams.set("moon", production.value);
    local.hash = "production-source";
    link.href = local.href;
    link.hidden = false;
  };
  production.onchange = updateProduction;
  updateProduction();
  chatTarget.value = online.some(({id}) => id === selectedChatMoon) ? selectedChatMoon : online.length === 1 ? online[0].id : "";
  if (selectedChatMoon && selectedChatMoon !== chatTarget.value) resetChat();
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
    if (workspaceOwner) {
      const id = document.createElement("code");
      id.textContent = node.id;
      id.className = "w-full break-all text-xs";
      item.appendChild(id);
      item.appendChild(button);
    }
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
element("studio-open-draft").addEventListener("click", () => {
  if (working) return;
  if (editorHasChanges() && !window.confirm(copy.discardEdits)) return;
  loadDraft(drafts.find((draft) => draft.name === draftSelect.value));
  location.hash = "agents-prompt";
});
for (const button of examplePicker.querySelectorAll<HTMLButtonElement>("button")) {
  button.addEventListener("click", () => {
    const example = examples.find(({ name }) => name === button.value);
    if (example && !working) loadExample(example);
  });
}
element("studio-import-action").addEventListener("click", () => {
  location.hash = "agents-drafts";
  element<HTMLInputElement>("studio-import").click();
});
element("studio-new-source").addEventListener("click", () => {
  if (!sourceAuthor.startDraft()) return;
  location.hash = "agents";
  showPanel();
  (element<HTMLFormElement>("studio-source-form").elements.namedItem("instruction") as HTMLTextAreaElement).focus();
});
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

workspace.addEventListener("click", (event) => {
  if (!(event instanceof MouseEvent) || event.defaultPrevented || event.metaKey
      || event.ctrlKey || event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
  const link = event.target.closest<HTMLAnchorElement>("a[data-studio-scope],a[data-studio-destination]");
  if (!link || new URL(link.href).searchParams.get("project") === projectId) return;
  if ((editorHasChanges() || sourceAuthor.hasDraft()) && !window.confirm(copy.discardScope)) event.preventDefault();
});

showPanel();
window.addEventListener("hashchange", () => {
  closeBreadcrumb();
  if (projectCatalogLoaded) renderBreadcrumb(catalog, currentProject);
  showPanel();
});
void run(null, async () => {
  const results = await Promise.allSettled([refreshProjects(), refreshWorkspace(), refreshNodes()]);
  const failure = results.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
});
setInterval(() => {
  if (!working && !refreshInProgress && !document.hidden) {
    refreshInProgress = true;
    void refreshNodes().catch(() => {}).finally(() => { refreshInProgress = false; });
  }
}, 8000);

function resetChat() {
  chatSession = null;
  chatHistory = [];
  chatOutput.replaceChildren();
  chatStatus.textContent = "";
  chatKey.textContent = "";
}

chatTarget.addEventListener("change", resetChat);
chatAgent.addEventListener("input", resetChat);
element("studio-chat-reset").addEventListener("click", resetChat);
chat.addEventListener("submit", (event) => {
  event.preventDefault();
  const mode = (event.submitter as HTMLButtonElement | null)?.value || "ask";
  if ((mode === "ask" || mode === "revise") && !chatMessage.value.trim()) {
    chatMessage.focus();
    return;
  }
  if (mode === "run" && !window.confirm(chatCopy.confirmRun)) return;
  const fields = new FormData(chat);
  const data = {id: chatTarget.value, agent: chatAgent.value, mode, message: chatMessage.value,
    reason: fields.get("reason"), allowRevision: fields.has("allowRevision")};
  const controls = element<HTMLFieldSetElement>("studio-chat-controls");
  controls.disabled = true;
  chatStatus.textContent = chatCopy.waiting;
  void (async () => {
    try {
      if (mode === "revise") {
        type Revision = {kind: "source"; name: string; files: Record<string, string>; diagnostics: unknown; base: string} |
          {kind: "native"; name: string; source: string; test: string; diagnostics: unknown};
        const revision = await api<Revision>("source-operation", {...data, nativeSource: fields.get("nativeSource")});
        if (revision.kind === "source") {
          location.hash = "agents";
          showPanel();
          sourceAuthor.revision(data.id, revision);
        } else {
          for (const [title, name, content] of [
            [chatCopy.candidate, revision.name + "-candidate.go", revision.source],
            [chatCopy.candidateTests, revision.name + "-candidate_test.go", revision.test],
          ]) {
            const details = document.createElement("details");
            const summary = document.createElement("summary");
            summary.textContent = title;
            const code = document.createElement("pre");
            code.className = "whitespace-pre-wrap break-words rounded-lg bg-soya-accent/10 p-4";
            code.textContent = content;
            const button = document.createElement("button");
            button.type = "button";
            button.className = "underline";
            button.textContent = name;
            button.onclick = () => {
              const url = URL.createObjectURL(new Blob([content], {type: "text/plain"}));
              const link = document.createElement("a");
              link.href = url;
              link.download = name;
              link.click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            };
            details.appendChild(summary);
            details.appendChild(code);
            details.appendChild(button);
            chatOutput.appendChild(details);
          }
          chatStatus.textContent = chatCopy.localReview;
        }
        return;
      }
      if (mode === "key") {
        const {key} = await api<{key: string}>("agent-chat-key", data);
        chatKey.textContent = key;
        return;
      }
      const response = await request("agent-chat", {...data, session: chatSession, history: mode === "ask" ? chatHistory : []});
      chatSession = response.headers.get("X-Soya-Chat-Session");
      const output = document.createElement("pre");
      output.className = "whitespace-pre-wrap break-words rounded-lg bg-soya-accent/10 p-4";
      if (mode === "ask") {
        const question = document.createElement("p");
        question.textContent = data.message;
        chatOutput.appendChild(question);
      }
      chatOutput.appendChild(output);
      const text = output.appendChild(document.createTextNode(""));
      await consumeMoonStream(response, chatCopy.interrupted, (content) => text.appendData(content));
      if (mode === "ask") {
        if (new TextEncoder().encode(text.data).length <= 8192) {
          chatHistory = [...chatHistory, {role: "user" as const, content: data.message},
            {role: "assistant" as const, content: text.data}].slice(-4);
        }
        chatMessage.value = "";
      }
    } catch (error) {
      chatStatus.textContent = error instanceof Error ? error.message : chatCopy.interrupted;
      return;
    } finally {
      controls.disabled = false;
      if (chatStatus.textContent === chatCopy.waiting) chatStatus.textContent = "";
    }
  })();
});
