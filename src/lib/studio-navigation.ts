import type { StudioProject } from "./studio-projects";

export function studioProjectUrl(current: URL, project: string | null, panel = current.hash.slice(1)) {
  const url = new URL(current);
  if (project === null) url.searchParams.delete("project");
  else url.searchParams.set("project", project);
  if (url.searchParams.get("project") !== current.searchParams.get("project")) {
    for (const param of ["source", "moon", "candidate"]) url.searchParams.delete(param);
  }
  url.hash = panel;
  return url;
}

export function studioWorkspaceUrl(
  current: URL,
  projects: StudioProject[],
  workspaceId: string,
  recentId: string | null,
  projectPanel: string,
) {
  const currentId = current.searchParams.get("project");
  const available = projects.filter((project) => project.workspaceId === workspaceId);
  const project = available.find((item) => item.id === currentId)
    ?? available.find((item) => item.id === recentId)
    ?? available[0];
  if (project) return studioProjectUrl(current, project.id, projectPanel);
}

type AgentViewLink = Pick<HTMLAnchorElement, "dataset" | "getAttribute"> & {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
};

export function selectStudioAgentView(links: AgentViewLink[], hash: string) {
  const view = links.find((link) => link.getAttribute("href") === hash)?.dataset.agentViewLink ?? "conversation";
  for (const link of links) {
    if (link.dataset.agentViewLink === view) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
  return view;
}

export function bindStudioBreadcrumb(root: HTMLElement) {
  const crumbs = [...root.querySelectorAll<HTMLButtonElement>(".studio-crumb-trigger")];
  function setOpen(button: HTMLButtonElement, open: boolean) {
    button.setAttribute("aria-expanded", String(open));
    const drawer = document.getElementById(button.getAttribute("aria-controls")!);
    if (drawer) drawer.inert = !open;
  }
  function close(except?: HTMLButtonElement) {
    for (const button of crumbs) {
      if (button !== except) setOpen(button, false);
    }
  }
  for (const button of crumbs) {
    button.addEventListener("click", () => {
      const open = button.getAttribute("aria-expanded") !== "true";
      close(button);
      setOpen(button, open);
    });
  }
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest(".studio-crumb") || target.closest(".studio-drawer a")) close();
  });
  document.addEventListener("focusin", (event) => {
    if (!(event.target instanceof Element) || !event.target.closest(".studio-crumb")) close();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const open = crumbs.find((button) => button.getAttribute("aria-expanded") === "true");
    if (!open) return;
    event.preventDefault();
    close();
    open.focus();
  });
  return close;
}
