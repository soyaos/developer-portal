import { describe, expect, it } from "vitest";
import { studioProjectUrl, workspaceProject } from "../src/lib/studio-navigation";
import type { StudioProject } from "../src/lib/studio-projects";

const projects: StudioProject[] = [
  {id: "personal", name: "Default", workspaceId: "home", workspaceName: "Home", legacyOwner: "github:1", role: "owner", dailyPreviewLimit: null},
  {id: "first", name: "First", workspaceId: "team", workspaceName: "Team", legacyOwner: null, role: "owner", dailyPreviewLimit: null},
  {id: "recent", name: "Recent", workspaceId: "team", workspaceName: "Team", legacyOwner: null, role: "member", dailyPreviewLimit: null},
];

describe("Studio scope navigation", () => {
  it("restores a recent project only if it is accessible in the destination workspace", () => {
    expect(workspaceProject(projects, "team", "recent")?.id).toBe("recent");
    expect(workspaceProject(projects, "team", "personal")?.id).toBe("first");
    expect(workspaceProject(projects, "team", "revoked")?.id).toBe("first");
    expect(workspaceProject(projects, "missing", "recent")).toBeUndefined();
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
