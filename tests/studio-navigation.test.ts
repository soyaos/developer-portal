import { describe, expect, it } from "vitest";
import { selectStudioAgentView, studioProjectUrl, studioWorkspaceUrl } from "../src/lib/studio-navigation";
import type { StudioProject } from "../src/lib/studio-projects";

const projects: StudioProject[] = [
  {id: "personal", name: "Default", workspaceId: "home", workspaceName: "Home", legacyOwner: "github:1", role: "owner", dailyPreviewLimit: null},
  {id: "first", name: "First", workspaceId: "team", workspaceName: "Team", legacyOwner: null, role: "owner", dailyPreviewLimit: null},
  {id: "recent", name: "Recent", workspaceId: "team", workspaceName: "Team", legacyOwner: null, role: "member", dailyPreviewLimit: null},
];

describe("Studio scope navigation", () => {
  it("enters a concrete project when choosing the personal workspace from all-projects overview", () => {
    const globalOverview = new URL("https://developer.soyaos.ai/studio#overview");
    const destination = studioWorkspaceUrl(globalOverview, projects, "home", null, "overview");
    expect(destination?.href).toBe("https://developer.soyaos.ai/studio?project=personal#overview");
  });

  it("switches to a recent accessible project and falls back within the destination workspace", () => {
    const origin = new URL("https://developer.soyaos.ai/studio?project=personal#workspace-settings");
    expect(studioWorkspaceUrl(origin, projects, "team", "recent", "overview")?.href)
      .toBe("https://developer.soyaos.ai/studio?project=recent#overview");
    expect(studioWorkspaceUrl(origin, projects, "team", "personal", "overview")?.searchParams.get("project")).toBe("first");
    expect(studioWorkspaceUrl(origin, projects, "team", "revoked", "overview")?.searchParams.get("project")).toBe("first");
    expect(studioWorkspaceUrl(origin, projects, "missing", "recent", "overview")).toBeUndefined();
  });

  it("keeps the current explicit project when reselecting its workspace from a management page", () => {
    const origin = new URL("https://developer.soyaos.ai/studio?project=recent#workspace-projects");
    expect(studioWorkspaceUrl(origin, projects, "team", "first", "overview")?.href)
      .toBe("https://developer.soyaos.ai/studio?project=recent#overview");
  });

  it("keeps review links inside their original project scope", () => {
    const current = new URL("https://developer.soyaos.ai/studio?project=first&source=daily&moon=local&candidate=abc#agents");
    const sameScope = studioProjectUrl(current, "first", "project-settings");
    expect(sameScope.searchParams.get("candidate")).toBe("abc");
    const next = studioProjectUrl(current, "recent");
    expect(next.href).toBe("https://developer.soyaos.ai/studio?project=recent#agents");
    expect(studioProjectUrl(next, null, "overview").href).toBe("https://developer.soyaos.ai/studio#overview");
  });
});

it("resolves each Agent tab from its link and marks only that tab current", () => {
  const routes = [
    ["conversation", "#agents"],
    ["prompt", "#agents-prompt"],
    ["drafts", "#agents-drafts"],
    ["deployed-chat", "#agents-deployed-chat"],
  ];
  const links = routes.map(([view, hash]) => {
    const attributes = new Map([["href", hash]]);
    return {
      dataset: {agentViewLink: view},
      getAttribute: (name: string) => attributes.get(name) ?? null,
      setAttribute: (name: string, value: string) => { attributes.set(name, value); },
      removeAttribute: (name: string) => { attributes.delete(name); },
    };
  });
  for (const [view, hash] of routes) {
    expect(selectStudioAgentView(links, hash)).toBe(view);
    expect(links.filter((link) => link.getAttribute("aria-current") === "location")
      .map((link) => link.dataset.agentViewLink)).toEqual([view]);
  }
});
